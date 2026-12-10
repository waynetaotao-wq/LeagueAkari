import {
  AI_COACH_REDIRECT_MESSAGE,
  type AiCoachChatRequest,
  type AiCoachChatResult,
  type AiCoachErrorCode,
  type AiCoachProvider,
  readAiCoachOrigin,
  resolveAiCoachBaseUrl,
  validateAiCoachRequest
} from '@shared/shards/ai-coach'

import {
  AI_COACH_CONNECT_TIMEOUT_MS,
  AI_COACH_DELTA_FLUSH_MS,
  AI_COACH_REQUEST_TIMEOUT_MS,
  type AiCoachExecutor,
  type AiCoachFetch,
  type AiCoachMainContext
} from './context'
import type { AiCoachCredentialLoader } from './credential-loader'

const failed = (code: AiCoachErrorCode, message = ''): AiCoachChatResult => ({
  result: 'failed',
  code,
  message,
  text: ''
})

/** Whether a fetch that was told not to follow redirects failed because the address sent one. */
function isBlockedRedirect(error: unknown) {
  // Electron 把原因写在错误本身，Node 写在它的 cause 里。
  const cause = error instanceof Error ? error.cause : undefined
  return [error, cause].some((value) => value instanceof Error && /redirect/i.test(value.message))
}

export type AiCoachChatContext = Pick<AiCoachMainContext, 'logger' | 'settings'>

/**
 * Runs one conversation at a time: checks the request, picks the provider the user chose,
 * hands the answer back piece by piece, and ends it on cancel or when it takes too long.
 */
export class AiCoachChatController {
  private _active: { requestId: string; controller: AbortController } | null = null

  constructor(
    private readonly _context: AiCoachChatContext,
    private readonly _credentialLoader: Pick<
      AiCoachCredentialLoader,
      'get' | 'has' | 'looksLikeKey'
    >,
    private readonly _executors: Record<AiCoachProvider, AiCoachExecutor>,
    private readonly _fetch: AiCoachFetch
  ) {}

  dispose() {
    this._active?.controller.abort()
    this._active = null
  }

  /**
   * Stops the answer being written. Without an id it stops whichever one is running, which a
   * freshly loaded window uses to end a request its previous page left behind.
   *
   * @returns whether an answer was stopped
   */
  cancel(requestId?: unknown) {
    if (!this._active) {
      return false
    }
    if (requestId !== undefined && requestId !== null && this._active.requestId !== requestId) {
      return false
    }

    this._active.controller.abort()
    return true
  }

  async chat(
    request: AiCoachChatRequest,
    onDelta: (text: string) => void
  ): Promise<AiCoachChatResult> {
    const { logger, settings } = this._context
    const problem = validateAiCoachRequest(request)
    if (problem) {
      return failed('invalid-request', problem)
    }
    if (this._active) {
      return failed('busy')
    }

    const provider = settings.provider
    const model = (provider === 'anthropic' ? settings.anthropicModel : settings.openaiModel).trim()
    const baseUrl = resolveAiCoachBaseUrl(provider, settings)
    const origin = readAiCoachOrigin(baseUrl)
    // 模型一栏里存的其实是密钥：当作没填，它也就不会出现在下面的日志里。
    if (!model || !baseUrl || !origin || this._credentialLoader.looksLikeKey(model)) {
      return failed('not-configured')
    }

    // 密钥只发往填写它时的那个地址：地址换过就什么都不发，让用户重新填。
    const apiKey = this._credentialLoader.get(provider, origin)
    if (!apiKey) {
      return failed(this._credentialLoader.has(provider) ? 'key-mismatch' : 'no-key')
    }

    const controller = new AbortController()
    this._active = { requestId: request.requestId, controller }

    let timedOut = false
    const expire = () => {
      timedOut = true
      controller.abort()
    }
    const totalTimer = setTimeout(expire, AI_COACH_REQUEST_TIMEOUT_MS)
    let redirected = false
    // 每次连接（含自动重试的那几次）都单独限时：服务迟迟不回应就不再等。
    const connectTimers = new Set<NodeJS.Timeout>()
    const fetchWithConnectTimeout: AiCoachFetch = async (input, init) => {
      const timer = setTimeout(expire, AI_COACH_CONNECT_TIMEOUT_MS)
      connectTimers.add(timer)
      try {
        // 不跟随跳转：跟过去就把密钥和对局资料带到了另一个地址。
        return await this._fetch(input, { ...init, redirect: 'error' })
      } catch (error) {
        if (isBlockedRedirect(error)) {
          // 地址每次都会跳转，重试没有意义：直接结束这次请求。
          redirected = true
          controller.abort()
        }
        throw error
      } finally {
        clearTimeout(timer)
        connectTimers.delete(timer)
      }
    }

    // 片段攒一小会儿再发，界面不用逐字处理。
    let pending = ''
    let flushTimer: NodeJS.Timeout | null = null
    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (pending) {
        const text = pending
        pending = ''
        onDelta(text)
      }
    }

    const startedAt = Date.now()
    logger.info(
      `Chat started: provider=${provider} model=${model} messages=${request.messages.length}`
    )
    try {
      let result = await this._executors[provider]({
        apiKey,
        model,
        baseUrl,
        system: request.system,
        messages: request.messages,
        signal: controller.signal,
        fetch: fetchWithConnectTimeout,
        onDelta: (text) => {
          pending += text
          flushTimer ??= setTimeout(flush, AI_COACH_DELTA_FLUSH_MS)
        }
      })
      flush()

      if (result.result === 'failed' && redirected) {
        // 会跳转的多半是服务的网站而不是接口：按地址填错来提示，并说明是跳转。
        result = { ...result, code: 'not-found', message: AI_COACH_REDIRECT_MESSAGE }
      } else if (result.result === 'failed' && result.code === 'cancelled' && timedOut) {
        result = { ...result, code: 'timeout' }
      }

      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
      if (result.result === 'ok') {
        logger.info(
          `Chat finished in ${seconds}s: input=${result.usage.inputTokens ?? '?'} cached=${
            result.usage.cachedInputTokens ?? '?'
          } output=${result.usage.outputTokens ?? '?'} truncated=${result.truncated}`
        )
      } else if (result.code === 'cancelled') {
        logger.info(`Chat stopped after ${seconds}s`)
      } else {
        // 只记错误类别：服务商返回的原文可能带着请求里的内容。
        logger.warn(`Chat failed after ${seconds}s: ${result.code}`)
      }
      return result
    } catch (error) {
      flush()
      logger.warn(`Chat failed unexpectedly: ${error instanceof Error ? error.name : 'error'}`)
      return redirected ? failed('not-found', AI_COACH_REDIRECT_MESSAGE) : failed('unknown')
    } finally {
      clearTimeout(totalTimer)
      connectTimers.forEach((timer) => clearTimeout(timer))
      // 这次请求已经有了结果：还没断开的连接（比如说完了却不挂断的服务）一并关掉。
      controller.abort()
      if (this._active?.controller === controller) {
        this._active = null
      }
    }
  }
}
