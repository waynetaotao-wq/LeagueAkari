import {
  type AiCoachChatResult,
  type AiCoachErrorCode,
  type AiCoachUsage,
  createSseDataParser,
  readOpenAiStreamChunk,
  readOpenAiUsage,
  redactAiCoachSecret,
  resolveOpenAiChatUrl
} from '@shared/shards/ai-coach'

import { AI_COACH_MAX_ERROR_MESSAGE_LENGTH, type AiCoachExecuteInput } from './context'

function classifyStatus(status: number): AiCoachErrorCode {
  if (status === 401) return 'auth'
  if (status === 402) return 'billing'
  if (status === 403) return 'permission'
  // 405 多半是地址填成了别的页面，和 404 一样提示检查地址与模型名。
  if (status === 404 || status === 405) return 'not-found'
  if (status === 408) return 'timeout'
  if (status === 413) return 'too-large'
  if (status === 429) return 'rate-limit'
  if (status >= 500) return 'server'
  if (status >= 400) return 'bad-request'
  return 'unknown'
}

/** A whole (non-streamed) reply or an error body: only the fields read here. */
interface OpenAiReplyBody {
  choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]
  usage?: unknown
  model?: unknown
  message?: unknown
  error?: { message?: unknown } | string | null
}

const parseBody = (body: string): OpenAiReplyBody | null => {
  try {
    const value = JSON.parse(body)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** The service's own words from an error body, whatever shape it uses. */
function readErrorMessage(body: string) {
  const value = parseBody(body)
  const failure = value?.error
  const message =
    (failure && typeof failure === 'object' ? failure.message : null) ?? value?.message ?? failure
  // 不是 JSON 或没有说明文字：直接取原文的开头。
  return typeof message === 'string' ? message : body.trim()
}

/**
 * Sends one conversation to a service that speaks the OpenAI chat-completions format
 * (DeepSeek, OpenAI, Moonshot, DashScope, OpenRouter, a local Ollama and so on) and streams
 * the answer. Only fields every such service accepts are sent.
 */
export async function executeOpenAiCompatibleChat(
  input: AiCoachExecuteInput
): Promise<AiCoachChatResult> {
  let text = ''
  const failed = (code: AiCoachErrorCode, message = ''): AiCoachChatResult => ({
    result: 'failed',
    code,
    message: redactAiCoachSecret(message, input.apiKey).slice(0, AI_COACH_MAX_ERROR_MESSAGE_LENGTH),
    text
  })

  const url = resolveOpenAiChatUrl(input.baseUrl)
  if (!url) {
    return failed('not-configured')
  }

  try {
    const response = await input.fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        authorization: `Bearer ${input.apiKey}`
      },
      body: JSON.stringify({
        model: input.model,
        messages: [
          ...(input.system.trim() ? [{ role: 'system', content: input.system }] : []),
          ...input.messages
        ],
        stream: true
      }),
      signal: input.signal
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      return failed(classifyStatus(response.status), readErrorMessage(body))
    }

    let finishReason: string | null = null
    let usage: AiCoachUsage | null = null
    let model = input.model
    let streamError: string | null = null
    // 服务有没有说回答到此为止（[DONE]，或者整段一次给完）。
    let finished = false
    // 流里一个事件也读不懂时，它开头的原文：多半是中间的代理返回的一句说明。
    let unreadable = ''

    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('text/html')) {
      // 返回的是网页：地址指到了网站而不是接口。
      return failed('not-found')
    }

    if (contentType.includes('application/json')) {
      // 有的服务不理会流式开关，一次性把整段回答放在 JSON 里返回。
      const body = await response.text()
      const value = parseBody(body)
      if (!value) {
        return failed('server', body.trim())
      }

      const choice = Array.isArray(value.choices) ? value.choices[0] : undefined
      const content = choice?.message?.content
      if (typeof content === 'string') {
        text = content
        input.onDelta(text)
      }
      finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null
      usage = readOpenAiUsage(value.usage)
      if (typeof value.model === 'string') model = value.model
      if (value.error) streamError = readErrorMessage(body)
      finished = true
    } else {
      if (!response.body) {
        return failed('empty')
      }

      let understood = false
      let head = ''
      const parser = createSseDataParser((data) => {
        const chunk = readOpenAiStreamChunk(data)
        if (!chunk) return
        understood = true
        if (chunk.done) {
          finished = true
          return
        }
        if (chunk.error) {
          streamError = chunk.error
          return
        }
        if (chunk.text) {
          text += chunk.text
          input.onDelta(chunk.text)
        }
        finishReason = chunk.finishReason ?? finishReason
        usage = chunk.usage ?? usage
      })
      const decoder = new TextDecoder()
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const piece = decoder.decode(value, { stream: true })
        if (!understood && head.length < AI_COACH_MAX_ERROR_MESSAGE_LENGTH) head += piece
        parser.push(piece)
        if (finished) {
          // 服务说了 [DONE] 却不断开连接：回答已经完整，不再等它。
          void reader.cancel().catch(() => {})
          break
        }
      }
      parser.push(decoder.decode())
      parser.flush()
      if (!understood) {
        // 空行和以冒号开头的保活注释不算服务说的话。
        unreadable = head
          .split(/\r\n|\n|\r/)
          .filter((line) => line.trim() && !line.startsWith(':'))
          .join('\n')
      }
    }

    if (streamError) {
      return failed('server', streamError)
    }
    if (finishReason === 'content_filter') {
      return failed('refused')
    }
    if (!text.trim()) {
      return unreadable ? failed('server', unreadable) : failed('empty')
    }
    return {
      result: 'ok',
      text,
      // 没有结束原因也没有 [DONE] 就断了的流，多半是被中途掐断的：不能当成完整的回答。
      truncated: finishReason === 'length' || (!finished && finishReason === null),
      usage: usage ?? { inputTokens: null, outputTokens: null, cachedInputTokens: null },
      model
    }
  } catch (error) {
    if (input.signal.aborted) {
      return failed('cancelled')
    }
    return failed('network', error instanceof Error ? error.message : String(error))
  }
}
