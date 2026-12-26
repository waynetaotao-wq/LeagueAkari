import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { describe, expect, it, vi } from 'vitest'

import { loadPostGameSummary } from './post-game-summary-loader'

function summary(source: 'sgp' | 'lcu', gameId = 42): LcuOrSgpGameSummary {
  return {
    source,
    gameId,
    data: source === 'sgp' ? { json: { gameId } } : { gameId }
  } as LcuOrSgpGameSummary
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Lets every already settled promise run its continuations. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('post-game summary loading', () => {
  it('recovers from a stalled LCU-only request and cancels the timed-out attempt', async () => {
    vi.useFakeTimers()
    try {
      const answer = summary('lcu')
      const calls: AbortSignal[] = []
      const getLcuSummary = vi.fn((signal?: AbortSignal) => {
        calls.push(signal!)
        return calls.length === 1
          ? new Promise<LcuOrSgpGameSummary>(() => {})
          : Promise.resolve(answer)
      })
      const onSummary = vi.fn()
      const reading = loadPostGameSummary(42, {
        getLcuSummary,
        onSummary,
        intervalMs: 100,
        attempts: 2,
        signal: new AbortController().signal
      })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(getLcuSummary).toHaveBeenCalledTimes(2)
      expect(calls[0].aborted).toBe(true)
      expect(await reading).toBe(answer)
      expect(onSummary).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never publishes a late provisional answer after reporting that no source succeeded', async () => {
    const lcu = deferred<LcuOrSgpGameSummary | null>()
    const onSummary = vi.fn()
    const result = await loadPostGameSummary(42, {
      getSgpSummary: async () => null,
      getLcuSummary: () => lcu.promise,
      onSummary,
      signal: new AbortController().signal,
      intervalMs: 0,
      attempts: 1
    })
    expect(result).toBeNull()
    lcu.resolve(summary('lcu'))
    await flush()
    expect(onSummary).not.toHaveBeenCalled()
  })

  it('shows the LCU result immediately and upgrades the same game when SGP arrives', async () => {
    const lcu = summary('lcu')
    const sgp = summary('sgp')
    const getSgpSummary = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(sgp)
    const getLcuSummary = vi.fn().mockResolvedValue(lcu)
    const onSummary = vi.fn()
    const result = await loadPostGameSummary(42, {
      getSgpSummary,
      getLcuSummary,
      onSummary,
      signal: new AbortController().signal,
      intervalMs: 0,
      attempts: 3
    })
    expect(onSummary.mock.calls.map(([value]) => value.source)).toEqual(['lcu', 'sgp'])
    expect(result).toBe(sgp)
    expect(getLcuSummary).toHaveBeenCalledTimes(1)
    expect(getSgpSummary).toHaveBeenCalledTimes(2)
  })

  it('keeps the available LCU result after the bounded SGP retry window', async () => {
    const lcu = summary('lcu')
    const getSgpSummary = vi.fn().mockRejectedValue(new Error('not available'))
    const onSummary = vi.fn()
    expect(
      await loadPostGameSummary(42, {
        getSgpSummary,
        getLcuSummary: async () => lcu,
        onSummary,
        signal: new AbortController().signal,
        intervalMs: 0,
        attempts: 2
      })
    ).toBe(lcu)
    expect(getSgpSummary).toHaveBeenCalledTimes(2)
    expect(onSummary).toHaveBeenCalledTimes(1)
  })

  it('finishes as soon as LCU is available when SGP is unsupported', async () => {
    const lcu = summary('lcu')
    const onAttempt = vi.fn()
    expect(
      await loadPostGameSummary(42, {
        getLcuSummary: async () => lcu,
        onSummary: vi.fn(),
        onAttempt,
        signal: new AbortController().signal
      })
    ).toBe(lcu)
    expect(onAttempt).toHaveBeenCalledTimes(1)
  })

  it('discards both in-flight results after cancellation and asks nothing more', async () => {
    const controller = new AbortController()
    const sgp = deferred<LcuOrSgpGameSummary | null>()
    const lcu = deferred<LcuOrSgpGameSummary | null>()
    const getSgpSummary = vi.fn(() => sgp.promise)
    const getLcuSummary = vi.fn(() => lcu.promise)
    const onSummary = vi.fn()
    const result = loadPostGameSummary(42, {
      getSgpSummary,
      getLcuSummary,
      onSummary,
      signal: controller.signal,
      intervalMs: 0
    })
    await flush()
    controller.abort()
    sgp.resolve(summary('sgp'))
    lcu.resolve(summary('lcu'))
    expect(await result).toBeNull()
    await flush()
    expect(onSummary).not.toHaveBeenCalled()
    expect(getSgpSummary).toHaveBeenCalledTimes(1)
    expect(getLcuSummary).toHaveBeenCalledTimes(1)
  })

  // [lolps] SGP 慢的时候弹窗一直转圈：客户端自己的数据其实早就有了。
  it('shows the client’s own result while a slow SGP request is still pending', async () => {
    const sgp = deferred<LcuOrSgpGameSummary | null>()
    const onSummary = vi.fn()
    const result = loadPostGameSummary(42, {
      getSgpSummary: () => sgp.promise,
      getLcuSummary: async () => summary('lcu'),
      onSummary,
      signal: new AbortController().signal,
      intervalMs: 0
    })

    await flush()
    expect(onSummary.mock.calls.map(([value]) => value.source)).toEqual(['lcu'])

    // 同一次请求晚到的 SGP 结果照样升级。
    sgp.resolve(summary('sgp'))
    expect((await result)?.source).toBe('sgp')
    expect(onSummary.mock.calls.map(([value]) => value.source)).toEqual(['lcu', 'sgp'])
  })

  it('gives up on a hung SGP request and asks again', async () => {
    const answer = summary('sgp')
    const getSgpSummary = vi
      .fn<() => Promise<LcuOrSgpGameSummary | null>>()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(answer)
    const onSummary = vi.fn()

    const result = await loadPostGameSummary(42, {
      getSgpSummary,
      getLcuSummary: async () => summary('lcu'),
      onSummary,
      signal: new AbortController().signal,
      intervalMs: 0,
      sgpTimeoutMs: 20,
      attempts: 3
    })

    expect(result).toBe(answer)
    expect(getSgpSummary).toHaveBeenCalledTimes(2)
    expect(onSummary.mock.calls.map(([value]) => value.source)).toEqual(['lcu', 'sgp'])
  })

  it('never replaces the complete result with a provisional one that arrives later', async () => {
    const lcu = deferred<LcuOrSgpGameSummary | null>()
    const onSummary = vi.fn()
    const result = await loadPostGameSummary(42, {
      getSgpSummary: async () => summary('sgp'),
      getLcuSummary: () => lcu.promise,
      onSummary,
      signal: new AbortController().signal
    })
    lcu.resolve(summary('lcu'))
    await flush()

    expect(result?.source).toBe('sgp')
    expect(onSummary.mock.calls.map(([value]) => value.source)).toEqual(['sgp'])
  })

  it('asks the client again when its first answer failed, without waiting for SGP', async () => {
    const getLcuSummary = vi
      .fn<() => Promise<LcuOrSgpGameSummary | null>>()
      .mockRejectedValueOnce(new Error('404'))
      .mockResolvedValue(summary('lcu'))
    const onSummary = vi.fn()

    const result = await loadPostGameSummary(42, {
      getSgpSummary: async () => null,
      getLcuSummary,
      onSummary,
      signal: new AbortController().signal,
      intervalMs: 0,
      attempts: 3
    })

    expect(result?.source).toBe('lcu')
    expect(getLcuSummary).toHaveBeenCalledTimes(2)
    expect(onSummary).toHaveBeenCalledTimes(1)
  })

  it('accepts neither another game nor a mismatched raw game identity', async () => {
    const wrongRaw = summary('lcu', 99)
    wrongRaw.gameId = 42
    const onSummary = vi.fn()
    const result = await loadPostGameSummary(42, {
      getSgpSummary: async () => summary('sgp', 99),
      getLcuSummary: async () => wrongRaw,
      onSummary,
      signal: new AbortController().signal,
      attempts: 1
    })
    expect(result).toBeNull()
    expect(onSummary).not.toHaveBeenCalled()
  })

  it('does not fetch anything when cancelled before loading', async () => {
    const controller = new AbortController()
    controller.abort()
    const getLcuSummary = vi.fn()
    expect(
      await loadPostGameSummary(42, {
        getLcuSummary,
        onSummary: vi.fn(),
        signal: controller.signal
      })
    ).toBeNull()
    expect(getLcuSummary).not.toHaveBeenCalled()
  })
})
