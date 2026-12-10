import { describe, expect, it, vi } from 'vitest'

import { AkariManager, ExternalShardConstructor } from './manager'

class FastShard {
  static id = 'fast-shard'
  static priority = 0
  static dependencies: string[] = []

  async onInit() {}
}

class SlowShard {
  static id = 'slow-shard'
  static priority = 0
  static dependencies = [FastShard.id]

  async onInit() {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

class FailingShard {
  static id = 'failing-shard'
  static priority = 0
  static dependencies: string[] = []

  async onInit() {
    await new Promise((resolve) => setTimeout(resolve, 5))
    throw new Error('init failed')
  }
}

describe('AkariManager init timing', () => {
  it('records per-shard init durations without producing logs', async () => {
    const manager = new AkariManager()
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    ;(manager.global as any).logger = logger

    manager.useExternal(FastShard as ExternalShardConstructor)
    manager.useExternal(SlowShard as ExternalShardConstructor)

    await manager.setup()

    const report = manager._getInitializationReport()
    const { timings } = report
    const fastTiming = timings.find((timing) => timing.id === FastShard.id)
    const slowTiming = timings.find((timing) => timing.id === SlowShard.id)

    expect(report.order).toEqual([FastShard.id, SlowShard.id, AkariManager.INTERNAL_RUNNER_ID])
    expect(fastTiming).toMatchObject({ id: FastShard.id, ok: true })
    expect(slowTiming).toMatchObject({ id: SlowShard.id, ok: true })
    expect(fastTiming!.durationMs).toBeGreaterThanOrEqual(0)
    expect(slowTiming!.durationMs).toBeGreaterThanOrEqual(0)
    expect(report.summary.totalDurationMs).toBeGreaterThanOrEqual(
      fastTiming!.durationMs + slowTiming!.durationMs
    )
    expect(logger.info).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('records timing summary when shard init fails without producing logs', async () => {
    const manager = new AkariManager()
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    ;(manager.global as any).logger = logger

    manager.useExternal(FailingShard as ExternalShardConstructor)

    await expect(manager.setup()).rejects.toThrow('Failed to initialize shard failing-shard')

    const report = manager._getInitializationReport()
    const { timings } = report
    expect(timings).toHaveLength(1)
    expect(timings[0]).toMatchObject({
      id: FailingShard.id,
      ok: false,
      error: 'init failed'
    })
    expect(report.summary).toMatchObject({
      shardCount: 1,
      slowestShard: null
    })
    expect(logger.info).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('AkariManager dispose', () => {
  function createShards(disposed: string[]) {
    class FirstShard {
      static id = 'first-shard'
      static priority = 0
      static dependencies: string[] = []

      async onDispose() {
        disposed.push(FirstShard.id)
      }
    }

    class BrokenShard {
      static id = 'broken-shard'
      static priority = 0
      static dependencies = [FirstShard.id]

      async onDispose() {
        disposed.push(BrokenShard.id)
        throw new Error('cleanup failed')
      }
    }

    class AlsoBrokenShard {
      static id = 'also-broken-shard'
      static priority = 0
      static dependencies = [BrokenShard.id]

      async onDispose() {
        disposed.push(AlsoBrokenShard.id)
        throw new Error('still running')
      }
    }

    class LastShard {
      static id = 'last-shard'
      static priority = 0
      static dependencies = [AlsoBrokenShard.id]

      async onDispose() {
        disposed.push(LastShard.id)
      }
    }

    return [FirstShard, BrokenShard, AlsoBrokenShard, LastShard] as ExternalShardConstructor[]
  }

  it('lets every shard clean up even when some of them fail, then reports all failures', async () => {
    const disposed: string[] = []
    const manager = new AkariManager()
    createShards(disposed).forEach((shard) => manager.useExternal(shard))
    await manager.setup()

    const failure = await manager.dispose().then(
      () => null,
      (error: Error) => error
    )

    // 后初始化的先清理；坏掉的两个没有挡住排在它们后面的模块
    expect(disposed).toEqual(['last-shard', 'also-broken-shard', 'broken-shard', 'first-shard'])
    expect(failure?.message).toContain('also-broken-shard (still running)')
    expect(failure?.message).toContain('broken-shard (cleanup failed)')
    expect(failure?.cause).toMatchObject({ message: 'still running' })
    // 清理已经做完：管理器回到未启动状态
    expect(manager.getInstance('first-shard')).toBeUndefined()
    await expect(manager.dispose()).rejects.toThrow('Not setup yet')
  })

  it('resolves when every shard cleans up', async () => {
    const manager = new AkariManager()
    manager.useExternal(FastShard as ExternalShardConstructor)
    await manager.setup()

    await expect(manager.dispose()).resolves.toBeUndefined()
  })
})
