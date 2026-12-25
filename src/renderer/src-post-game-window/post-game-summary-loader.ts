import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'

/** 一次 SGP 请求最多等这么久；还没回来就当这一轮没取到，下一轮再问。 */
export const POST_GAME_SGP_ATTEMPT_TIMEOUT_MS = 8_000

interface PostGameSummaryOptions {
  getSgpSummary?: () => Promise<LcuOrSgpGameSummary | null>
  getLcuSummary: () => Promise<LcuOrSgpGameSummary | null>
  onSummary: (summary: LcuOrSgpGameSummary) => void
  onAttempt?: (attempt: number) => void
  signal: AbortSignal
  attempts?: number
  intervalMs?: number
  sgpTimeoutMs?: number
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

/** The answer of a request, or null when it fails, takes too long or loading was cancelled. */
function settleWithin<T>(
  request: () => Promise<T>,
  ms: number,
  signal: AbortSignal
): Promise<T | null> {
  return new Promise((resolve) => {
    const finish = (value: T | null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      resolve(value)
    }
    const cancel = () => finish(null)
    const timer = setTimeout(cancel, ms)
    signal.addEventListener('abort', cancel, { once: true })
    Promise.resolve()
      .then(request)
      .then(finish, () => finish(null))
  })
}

/**
 * 客户端自己的 LCU 摘要和 SGP 同时去取：LCU 一到就先显示（暂评），SGP 到了再升级，
 * 只有 SGP 到达才提前结束。SGP 慢或者卡住都不挡着 LCU，一次 SGP 请求超时后下一轮重新问。
 * 超时保留 LCU，取消后不再发布结果，也不接受其它对局或错误来源的响应。
 */
export async function loadPostGameSummary(
  gameId: number,
  options: PostGameSummaryOptions
): Promise<LcuOrSgpGameSummary | null> {
  const { signal } = options
  const attempts = Math.max(1, options.attempts ?? 20)
  const intervalMs = options.intervalMs ?? 3000
  const sgpTimeoutMs = options.sgpTimeoutMs ?? POST_GAME_SGP_ATTEMPT_TIMEOUT_MS
  // 这三个变量在回调里赋值，声明时不让类型收窄成字面量。
  let latest = null as LcuOrSgpGameSummary | null
  let isComplete = false as boolean
  let lcuRequest = null as Promise<void> | null
  const matches = (summary: LcuOrSgpGameSummary | null, source: 'sgp' | 'lcu') => {
    if (!summary || summary.source !== source || summary.gameId !== gameId) return false
    const rawId = summary.source === 'sgp' ? summary.data.json?.gameId : summary.data.gameId
    return rawId === gameId
  }

  // 同一时间只有一个 LCU 请求；失败了下一轮再问，取到以后不再问。
  const requestLcu = () => {
    if (latest || lcuRequest) return
    const request = Promise.resolve()
      .then(() => options.getLcuSummary())
      .then(
        (fallback) => {
          if (signal.aborted || isComplete || !matches(fallback, 'lcu')) return
          latest = fallback
          options.onSummary(fallback!)
        },
        () => {
          // 两个来源都失败时留给下一轮重试，最终由调用方显示未入库。
        }
      )
      .finally(() => {
        if (lcuRequest === request) lcuRequest = null
      })
    lcuRequest = request
  }

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal.aborted) return null
    options.onAttempt?.(attempt)
    requestLcu()

    if (options.getSgpSummary) {
      // SGP 可能尚未入库、暂时不可用或迟迟不回：都只算这一轮没取到。
      const preferred = await settleWithin(options.getSgpSummary, sgpTimeoutMs, signal)
      if (signal.aborted) return null
      if (matches(preferred, 'sgp')) {
        isComplete = true
        options.onSummary(preferred!)
        return preferred
      }
    } else {
      await lcuRequest
      if (signal.aborted) return null
      if (latest) return latest
    }
    if (attempt < attempts) await waitForRetry(intervalMs, signal)
  }

  // 最后一轮问出去的 LCU 请求可能还在路上，再等它一个间隔。
  if (lcuRequest && !signal.aborted) {
    await Promise.race([lcuRequest, waitForRetry(intervalMs, signal)])
  }
  return signal.aborted ? null : latest
}
