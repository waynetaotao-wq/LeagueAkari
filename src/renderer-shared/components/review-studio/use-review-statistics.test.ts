import type { RankedStats } from '@shared/types/league-client/ranked'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import type { ReviewLoadoutStatistics } from './coach-statistics'
import type { ReviewStatisticsRequest } from './coach-statistics-loader'
import { REVIEW_RANK_WAIT_MS, useReviewStatistics } from './use-review-statistics'

const cleanups: (() => void)[] = []
const stats = {
  queueMap: { RANKED_SOLO_5x5: { tier: 'GOLD' }, RANKED_FLEX_SR: { tier: 'DIAMOND' } }
} as RankedStats
function setup(
  changes: { puuid?: string; sgpServerId?: string; queueId?: number } = {},
  read = async () => stats
) {
  const scope = effectScope()
  cleanups.push(() => scope.stop())
  const input = ref({
    active: true,
    connected: true,
    owner: 'self',
    server: 'NA1',
    platform: 'NA1',
    meta: {
      queueId: 420,
      championId: 238,
      opponentChampionId: 103,
      position: 'MIDDLE' as const,
      patch: '16.22',
      puuid: 'self',
      sgpServerId: 'NA1',
      ...changes
    }
  })
  const readRank = vi.fn((_id: string, _self: boolean, _signal: AbortSignal) => read())
  const load = vi.fn(
    async (req: ReviewStatisticsRequest, _signal: AbortSignal) =>
      ({ ...req }) as unknown as ReviewLoadoutStatistics
  )
  const fields = scope.run(() =>
    useReviewStatistics(() => ({ ...input.value, meta: { ...input.value.meta } }), readRank, {
      load
    })
  )!
  return { input, scope, readRank, load, ...fields }
}
afterEach(() => {
  cleanups.splice(0).forEach((f) => f())
  vi.useRealTimers()
})
const flush = async () => {
  await nextTick()
  await new Promise<void>((done) => queueMicrotask(() => queueMicrotask(done)))
}
describe('coach statistics for the reviewed player', () => {
  it('reads flex rank for a flex game and does not transmit either player identity', async () => {
    const h = setup({ queueId: 440 })
    await flush()
    expect(h.readRank).toHaveBeenCalledWith('self', true, expect.any(AbortSignal))
    expect(h.load.mock.calls[0][0]).toEqual({
      championId: 238,
      opponentChampionId: 103,
      patch: '16.22',
      position: 'MIDDLE',
      region: 'na',
      tier: 'diamond'
    })
    expect(h.statistics.value).toMatchObject({ rankSource: 'flex' })
  })
  it('reads the target in this region and takes their last season when both queues are unranked', async () => {
    const h = setup(
      { puuid: 'other' },
      async () => ({ highestPreviousSeasonEndTier: 'MASTER' }) as RankedStats
    )
    await flush()
    expect(h.readRank).toHaveBeenCalledWith('other', false, expect.any(AbortSignal))
    expect(h.statistics.value).toMatchObject({
      region: 'na',
      tier: 'master_plus',
      rankSource: 'previous'
    })
  })
  it.each([
    ['EUW', 'euw'],
    ['TENCENT_HN1', 'global'],
    ['UNKNOWN', 'global']
  ])('never uses local rank or server for an archive from %s', async (sgpServerId, region) => {
    const h = setup({ sgpServerId })
    await flush()
    expect(h.readRank).not.toHaveBeenCalled()
    expect(h.statistics.value).toMatchObject({ region, tier: 'all', rankSource: 'all' })
  })
  it('uses all ranks when a local rank never arrives', async () => {
    vi.useFakeTimers()
    const h = setup({}, () => new Promise<RankedStats>(() => {}))
    await vi.advanceTimersByTimeAsync(REVIEW_RANK_WAIT_MS)
    expect(h.readRank.mock.calls[0][2].aborted).toBe(true)
    expect(h.statistics.value).toMatchObject({ region: 'na', tier: 'all', rankSource: 'all' })
  })
  it('ignores old rank answers and cancels previous statistics on switching players or leaving', async () => {
    let resolve!: (value: RankedStats) => void
    const h = setup({}, () => new Promise<RankedStats>((done) => (resolve = done)))
    h.input.value.meta.sgpServerId = 'KR'
    await flush()
    resolve(stats)
    await flush()
    expect(h.readRank.mock.calls[0][2].aborted).toBe(true)
    expect(h.load).toHaveBeenCalledTimes(1)
    expect(h.statistics.value).toMatchObject({ region: 'kr', tier: 'all' })
    h.input.value.active = false
    await flush()
    expect(h.load.mock.calls[0][1].aborted).toBe(true)
    expect(h.statistics.value).toBeNull()
  })
})
