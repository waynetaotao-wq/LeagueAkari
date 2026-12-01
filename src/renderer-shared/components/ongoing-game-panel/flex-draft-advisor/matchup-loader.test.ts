import type {
  ChampionDataDetails,
  ChampionDataLoadResult,
  ChampionDataOverview
} from '@shared/data-adapter/champion-data'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DraftMatchupLoader,
  poolMatchupSamples,
  readDraftMeta,
  readMatchupSamples,
  usableShare
} from './matchup-loader'

function success<T>(data: T): ChampionDataLoadResult<T> {
  return {
    status: 'success',
    data,
    preferredSource: 'opgg',
    effectiveSource: 'opgg',
    fallbackReason: null,
    attempts: []
  }
}

function details(championId = 13, patch = '16.18'): ChampionDataDetails {
  return {
    metadata: { source: 'opgg', mode: 'ranked', patch },
    championId,
    summary: { championId, position: 'middle' },
    sections: {
      positions: [{ position: 'middle' }],
      matchups: [{ championId: 105, performance: { games: 1000, wins: 530, winRate: 0.53 } }]
    }
  } as ChampionDataDetails
}

const LANES = ['top', 'jungle', 'middle', 'bottom', 'utility'] as const
/** Thirty champions, six per lane, each with `games` games there. */
function overview(patch: string, games: number, perLane = 6): ChampionDataOverview {
  return {
    metadata: { source: 'opgg', mode: 'ranked', patch, dataDate: null, updatedAt: null },
    sections: {
      champions: Array.from({ length: perLane * 5 }, (_, index) => ({
        championId: index + 1,
        position: 'all',
        counterChampionIds: [],
        performance: {},
        positions: [
          {
            position: LANES[index % 5],
            share: 0.9,
            performance: {
              games,
              wins: games / 2,
              winRate: 0.5 + (index % 3) * 0.01,
              pickRate: 0.1 + index * 0.001,
              banRate: 0.05,
              strengthTier: (index % 3) + 1
            }
          }
        ]
      }))
    }
  } as unknown as ChampionDataOverview
}

function source(overrides: Record<string, unknown> = {}) {
  return {
    loadPatches: vi.fn(async () => success(['16.18'])),
    loadDetails: vi.fn(async (_query, id: number) => success(details(id))),
    loadOverview: vi.fn(async (query) => success(overview(query.patch, 30_000))),
    ...overrides
  } as any
}

afterEach(() => vi.useRealTimers())

describe('Flex draft matchup source contract', () => {
  it('keeps the queried champion perspective and rejects mismatched patch, position or source', () => {
    expect(readMatchupSamples(details(), 13, 'middle', '16.18')).toEqual([
      { championId: 105, games: 1000, wins: 530 }
    ])
    expect(readMatchupSamples(details(), 13, 'middle', '16.17')).toBeNull()
    expect(readMatchupSamples(details(), 13, 'top', '16.18')).toBeNull()
    expect(readMatchupSamples(details(), 103, 'middle', '16.18')).toBeNull()
    const missingRole = details()
    missingRole.sections.positions = []
    expect(readMatchupSamples(missingRole, 13, 'middle', '16.18')).toBeNull()
    const wrongSource = details()
    wrongSource.metadata.source = 'qq101'
    expect(readMatchupSamples(wrongSource, 13, 'middle', '16.18')).toBeNull()
  })

  it('rejects invalid and duplicate matchup records without inventing rates', () => {
    const data = details()
    data.sections.matchups!.push(
      data.sections.matchups![0],
      { championId: 7, relationship: 'unknown', performance: { games: 100, wins: 120 } as never },
      { championId: 238, relationship: 'unknown', performance: { games: 100, wins: null } as never }
    )
    expect(readMatchupSamples(data, 13, 'middle', '16.18')).toEqual([])
  })

  it('reads worldwide tables of one patch and rank range, bounds concurrency and reuses only successful cached samples', async () => {
    let active = 0
    let maxActive = 0
    const data = source({
      loadDetails: vi.fn(async (_query, id: number) => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 2))
        active--
        if (id === 238) throw new Error('offline')
        return success(details(id))
      })
    })
    const loader = new DraftMatchupLoader(data)
    const signal = new AbortController().signal
    expect(await loader.load('middle', [13, 103, 238], signal)).toMatchObject({
      patch: '16.18',
      bracket: 'emerald_plus',
      failed: [238]
    })
    await loader.load('middle', [13, 103, 238], signal)
    expect(maxActive).toBe(2)
    expect(data.loadPatches).toHaveBeenCalledTimes(1)
    expect(data.loadPatches.mock.calls[0][0]).toMatchObject({ region: 'global', mode: 'ranked' })
    expect(data.loadDetails).toHaveBeenCalledTimes(4)
    expect(
      data.loadDetails.mock.calls.every(
        ([q]: any) =>
          q.patch === '16.18' &&
          q.source === 'opgg' &&
          q.region === 'global' &&
          q.tier === 'emerald_plus' &&
          q.mode === 'ranked' &&
          q.position === 'middle'
      )
    ).toBe(true)
    loader.clear()
    await loader.load('middle', [13], signal)
    expect(data.loadPatches).toHaveBeenCalledTimes(2)
  })

  it('reads the rank range it is asked for and keeps the ranges apart in the cache', async () => {
    const data = source()
    const loader = new DraftMatchupLoader(data)
    const signal = new AbortController().signal
    const low = await loader.load('middle', [13], signal, undefined, 'ibsg')
    expect(low.bracket).toBe('ibsg')
    expect(data.loadDetails.mock.calls[0][0]).toMatchObject({ region: 'global', tier: 'ibsg' })
    // The same champion for another range is another table, not the cached one.
    const all = await loader.load('middle', [13], signal, undefined, 'all')
    expect(all.bracket).toBe('all')
    expect(data.loadDetails).toHaveBeenCalledTimes(2)
    expect(data.loadDetails.mock.calls[1][0]).toMatchObject({ region: 'global', tier: 'all' })
    await loader.load('middle', [13], signal, undefined, 'ibsg')
    expect(data.loadDetails).toHaveBeenCalledTimes(2)
  })

  it('discards a response arriving after cancellation instead of caching it for the next draft', async () => {
    let complete!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    const data = source({
      loadDetails: vi.fn(
        () =>
          new Promise<ChampionDataLoadResult<ChampionDataDetails>>((resolve) => {
            complete = resolve
          })
      )
    })
    const loader = new DraftMatchupLoader(data)
    const controller = new AbortController()
    const request = loader.load('middle', [13], controller.signal)
    const rejected = expect(request).rejects.toThrow()
    await vi.waitFor(() => expect(data.loadDetails).toHaveBeenCalledOnce())
    controller.abort()
    complete(success(details()))
    await rejected
    data.loadDetails.mockImplementation(async () => success(details()))
    const next = await loader.load('middle', [13], new AbortController().signal)
    expect(next.samples[13]).toHaveLength(1)
    expect(data.loadDetails).toHaveBeenCalledTimes(2)
  })

  it('returns completed results at the deadline even when another IPC call ignores cancellation', async () => {
    vi.useFakeTimers()
    let finish!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    const data = source({
      loadDetails: vi.fn(async (_query, id: number) =>
        id === 13
          ? success(details(id))
          : new Promise<ChampionDataLoadResult<ChampionDataDetails>>(
              (resolve) => (finish = resolve)
            )
      )
    })
    const loader = new DraftMatchupLoader(data)
    const request = loader.load('middle', [13, 103], new AbortController().signal)
    await vi.advanceTimersByTimeAsync(30_001)
    expect(await request).toMatchObject({
      patch: '16.18',
      samples: { 13: [{ championId: 105 }] },
      failed: [103]
    })
    finish(success(details(103)))
    data.loadDetails.mockImplementation(async (_query: unknown, id: number) => success(details(id)))
    const retry = await loader.load('middle', [13, 103], new AbortController().signal)
    expect(retry.failed).toEqual([])
    expect(data.loadDetails).toHaveBeenCalledTimes(3)
  })

  it('never lets cached statistics of an older patch stand in for a new patch', async () => {
    vi.useFakeTimers()
    const data = source()
    const loader = new DraftMatchupLoader(data)
    const signal = new AbortController().signal
    await loader.load('middle', [13, 103], signal)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    data.loadPatches.mockResolvedValue(success(['16.19']))
    data.loadDetails.mockImplementation(async (_query: unknown, id: number) => {
      const loaded = details(id)
      if (id === 13) loaded.metadata.patch = '16.19'
      return success(loaded)
    })
    const progress = vi.fn()
    const next = await loader.load('middle', [13, 103], signal, progress)
    expect(next.patch).toBe('16.19')
    expect(next.pooledPatch).toBeNull()
    expect(next.failed).toEqual([103])
    expect(next.samples[103]).toBeUndefined()
    expect(progress.mock.calls.every(([r]) => r.patch === '16.19' && !r.samples[103])).toBe(true)
    expect(data.loadPatches).toHaveBeenCalledTimes(2)
  })
})

describe('thin matchup tables early in a patch', () => {
  it('measures how much of a table is in matchups large enough to use', () => {
    expect(usableShare([])).toBe(0)
    expect(
      usableShare([
        { championId: 1, games: 150, wins: 80 },
        { championId: 2, games: 49, wins: 20 },
        { championId: 3, games: 1, wins: 1 }
      ])
    ).toBeCloseTo(0.75, 12)
  })

  it('adds the patch before, moved by the change of the champion’s own win rate', () => {
    const current = [{ championId: 1, games: 40, wins: 22 }]
    const previous = [
      { championId: 1, games: 1000, wins: 480 },
      { championId: 2, games: 200, wins: 110 }
    ]
    // Two points stronger this patch, on enough games to say so.
    expect(
      poolMatchupSamples(current, previous, { current: 0.52, currentGames: 5000, previous: 0.5 })
    ).toEqual([
      { championId: 1, games: 1040, wins: 22 + 500 },
      { championId: 2, games: 200, wins: 114 }
    ])
    // Too few games on the new patch to know its win rate: the older games come as they are.
    expect(
      poolMatchupSamples(current, previous, { current: 0.58, currentGames: 300, previous: 0.5 })
    ).toEqual([
      { championId: 1, games: 1040, wins: 502 },
      { championId: 2, games: 200, wins: 110 }
    ])
    // A missing win rate is no reason to guess one either.
    expect(
      poolMatchupSamples(current, previous, { current: null, currentGames: 5000, previous: 0.5 })
    ).toEqual([
      { championId: 1, games: 1040, wins: 502 },
      { championId: 2, games: 200, wins: 110 }
    ])
  })

  it('never moves the older games by more than three points, nor past all or no wins', () => {
    const previous = [
      { championId: 1, games: 1000, wins: 500 },
      { championId: 2, games: 100, wins: 99 },
      { championId: 3, games: 100, wins: 1 }
    ]
    expect(
      poolMatchupSamples([], previous, { current: 0.6, currentGames: 9000, previous: 0.5 })
    ).toEqual([
      { championId: 1, games: 1000, wins: 530 },
      { championId: 2, games: 100, wins: 100 },
      { championId: 3, games: 100, wins: 4 }
    ])
    expect(
      poolMatchupSamples([], previous, { current: 0.4, currentGames: 9000, previous: 0.5 })
    ).toEqual([
      { championId: 1, games: 1000, wins: 470 },
      { championId: 2, games: 100, wins: 96 },
      { championId: 3, games: 100, wins: 0 }
    ])
  })

  it('fills a thin table from the patch before and says so, and leaves a full table alone', async () => {
    const thin = (id: number) => {
      const data = details(id, '16.19')
      data.summary.performance = { games: 4000, winRate: 0.51 } as never
      data.sections.matchups = [
        { championId: 105, relationship: 'unknown', performance: { games: 30, wins: 18 } as never },
        { championId: 7, relationship: 'unknown', performance: { games: 60, wins: 30 } as never }
      ]
      return data
    }
    const older = (id: number) => {
      const data = details(id, '16.18')
      data.summary.performance = { games: 90_000, winRate: 0.5 } as never
      data.sections.matchups = [
        {
          championId: 105,
          relationship: 'unknown',
          performance: { games: 900, wins: 500 } as never
        }
      ]
      return data
    }
    const data = source({
      loadPatches: vi.fn(async () => success(['16.19', '16.18'])),
      loadDetails: vi.fn(async (query, id: number) =>
        // Champion 103 has a full table on the new patch.
        success(query.patch === '16.18' ? older(id) : id === 103 ? details(id, '16.19') : thin(id))
      )
    })
    const loader = new DraftMatchupLoader(data)
    const result = await loader.load('middle', [13, 103], new AbortController().signal)
    expect(result).toMatchObject({ patch: '16.19', pooledPatch: '16.18', failed: [] })
    // 30 games alone were unusable; with the older 900 (moved one point) the pair counts.
    expect(result.samples[13]).toEqual([
      { championId: 105, games: 930, wins: 18 + 509 },
      { championId: 7, games: 60, wins: 30 }
    ])
    expect(result.samples[103]).toEqual([{ championId: 105, games: 1000, wins: 530 }])
    expect(data.loadDetails.mock.calls.map(([q, id]: any) => `${id}@${q.patch}`).sort()).toEqual([
      '103@16.19',
      '13@16.18',
      '13@16.19'
    ])
    // A second look uses the cache and still says where the numbers came from.
    const again = await loader.load('middle', [13], new AbortController().signal)
    expect(again.pooledPatch).toBe('16.18')
    expect(data.loadDetails).toHaveBeenCalledTimes(3)
  })

  it('keeps the thin table when the patch before cannot be read', async () => {
    const data = source({
      loadPatches: vi.fn(async () => success(['16.19', '16.18'])),
      loadDetails: vi.fn(async (query, id: number) => {
        if (query.patch === '16.18') throw new Error('offline')
        const loaded = details(id, '16.19')
        loaded.sections.matchups![0].performance.games = 20
        loaded.sections.matchups![0].performance.wins = 10
        return success(loaded)
      })
    })
    const result = await new DraftMatchupLoader(data).load(
      'middle',
      [13],
      new AbortController().signal
    )
    expect(result).toMatchObject({ patch: '16.19', pooledPatch: null, failed: [] })
    expect(result.samples[13]).toEqual([{ championId: 105, games: 20, wins: 10 }])
  })

  it('asks again for a fill-in that could not be read, instead of keeping the thin table', async () => {
    let previousAvailable = false
    const data = source({
      loadPatches: vi.fn(async () => success(['16.19', '16.18'])),
      loadDetails: vi.fn(async (query, id: number) => {
        if (query.patch === '16.18') {
          if (!previousAvailable) throw new Error('offline')
          const older = details(id, '16.18')
          older.sections.matchups![0].performance.games = 900
          older.sections.matchups![0].performance.wins = 500
          return success(older)
        }
        const loaded = details(id, '16.19')
        loaded.sections.matchups![0].performance.games = 20
        loaded.sections.matchups![0].performance.wins = 10
        return success(loaded)
      })
    })
    const loader = new DraftMatchupLoader(data)
    const first = await loader.load('middle', [13], new AbortController().signal)
    expect(first.samples[13]).toEqual([{ championId: 105, games: 20, wins: 10 }])
    previousAvailable = true
    const second = await loader.load('middle', [13], new AbortController().signal)
    expect(second).toMatchObject({ pooledPatch: '16.18', failed: [] })
    expect(second.samples[13]).toEqual([{ championId: 105, games: 920, wins: 510 }])
    // Now it is complete and kept.
    await loader.load('middle', [13], new AbortController().signal)
    expect(data.loadDetails).toHaveBeenCalledTimes(4)
  })

  it('does not join a patch list request that has gone unanswered for long', async () => {
    vi.useFakeTimers()
    let answer!: (value: unknown) => void
    const data = source({
      loadPatches: vi
        .fn()
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
        .mockImplementation(async () => success(['16.18']))
    })
    const loader = new DraftMatchupLoader(data)
    const stuck = loader.load('middle', [13], new AbortController().signal)
    stuck.catch(() => {})
    // A second look shortly after shares the request…
    await vi.advanceTimersByTimeAsync(2000)
    const sharing = loader.load('middle', [13], new AbortController().signal)
    sharing.catch(() => {})
    await vi.advanceTimersByTimeAsync(1)
    expect(data.loadPatches).toHaveBeenCalledTimes(1)
    // …a later one starts its own and is answered at once.
    await vi.advanceTimersByTimeAsync(9000)
    const late = await loader.load('middle', [13], new AbortController().signal)
    expect(data.loadPatches).toHaveBeenCalledTimes(2)
    expect(late).toMatchObject({ patch: '16.18', failed: [] })
    answer(success(['16.18']))
    await vi.advanceTimersByTimeAsync(1)
    expect((await sharing).patch).toBe('16.18')
  })
})

describe('the lanes’ statistics for the local player’s server and rank', () => {
  it('reads each lane’s champions with their rates and says whose games they are', () => {
    const meta = readDraftMeta(overview('16.18', 30_000), '16.18', { region: 'na', tier: 'gold' })!
    expect(meta).toMatchObject({ patch: '16.18', region: 'na', tier: 'gold', games: 180_000 })
    expect(Object.keys(meta.lanes)).toEqual(['top', 'jungle', 'middle', 'bottom', 'utility'])
    // Most picked first.
    expect(meta.lanes.top.map((champion) => champion.championId)).toEqual([26, 21, 16, 11, 6, 1])
    expect(meta.lanes.top[5]).toEqual({
      championId: 1,
      pickRate: 0.1,
      winRate: 0.5,
      banRate: 0.05,
      games: 30_000,
      share: 0.9,
      tier: 1
    })
  })

  it('refuses another patch or source, a lane with too few champions and impossible numbers', () => {
    expect(readDraftMeta(overview('16.17', 30_000), '16.18')).toBeNull()
    const other = overview('16.18', 30_000)
    other.metadata.source = 'qq101'
    expect(readDraftMeta(other, '16.18')).toBeNull()
    expect(readDraftMeta(overview('16.18', 30_000, 4), '16.18')).toBeNull()

    const odd = overview('16.18', 30_000, 7)
    const first = odd.sections.champions[0].positions![0]
    first.performance.winRate = 1.4
    first.performance.banRate = Number.NaN
    odd.sections.champions[5].positions![0].performance.pickRate = 0
    odd.sections.champions[10].positions!.push(odd.sections.champions[10].positions![0])
    const meta = readDraftMeta(odd, '16.18')!
    expect(meta.lanes.top.find((champion) => champion.championId === 1)).toMatchObject({
      winRate: null,
      banRate: null
    })
    // Never played there: not listed. Listed twice: counted once.
    expect(meta.lanes.top.some((champion) => champion.championId === 6)).toBe(false)
    expect(meta.lanes.top.filter((champion) => champion.championId === 11)).toHaveLength(1)
  })

  it('uses the own server when it has enough games of the rank', async () => {
    const data = source({ loadOverview: vi.fn(async (q) => success(overview(q.patch, 20_000))) })
    const loader = new DraftMatchupLoader(data)
    const signal = new AbortController().signal
    const meta = await loader.loadMeta(signal, { region: 'na', tier: 'gold' })
    expect(meta).toMatchObject({ region: 'na', tier: 'gold', patch: '16.18', games: 120_000 })
    expect(data.loadOverview).toHaveBeenCalledTimes(1)
    expect(data.loadOverview.mock.calls[0][0]).toMatchObject({
      source: 'opgg',
      mode: 'ranked',
      region: 'na',
      tier: 'gold',
      patch: '16.18',
      position: 'all'
    })
    expect(data.loadPatches.mock.calls.map(([q]: any) => q.region)).toEqual(['na'])
    // Cached for the next look.
    await loader.loadMeta(signal, { region: 'na', tier: 'gold' })
    expect(data.loadOverview).toHaveBeenCalledTimes(1)
    // Another rank is another list.
    await loader.loadMeta(signal, { region: 'na', tier: 'silver' })
    expect(data.loadOverview).toHaveBeenCalledTimes(2)
  })

  it('reads the same rank worldwide when the own server has too few games', async () => {
    const data = source({
      loadOverview: vi.fn(async (q) =>
        success(overview(q.patch, q.region === 'global' ? 50_000 : 2_000))
      )
    })
    const meta = await new DraftMatchupLoader(data).loadMeta(new AbortController().signal, {
      region: 'oce',
      tier: 'iron'
    })
    expect(meta).toMatchObject({ region: 'global', tier: 'iron', patch: '16.18', games: 300_000 })
    expect(data.loadOverview.mock.calls.map(([q]: any) => `${q.region}/${q.tier}`)).toEqual([
      'oce/iron',
      'global/iron'
    ])
  })

  it('falls back to the patch before in the first days of a patch', async () => {
    const data = source({
      loadPatches: vi.fn(async () => success(['16.19', '16.18'])),
      loadOverview: vi.fn(async (q) =>
        success(overview(q.patch, q.patch === '16.19' ? 500 : 40_000))
      )
    })
    const meta = await new DraftMatchupLoader(data).loadMeta(new AbortController().signal, {
      region: 'na',
      tier: 'gold'
    })
    expect(meta).toMatchObject({ region: 'global', tier: 'gold', patch: '16.18' })
    expect(data.loadOverview.mock.calls.map(([q]: any) => `${q.region}@${q.patch}`)).toEqual([
      'na@16.19',
      'global@16.19',
      'global@16.18'
    ])
  })

  it('takes the largest list found when none is large enough', async () => {
    const sizes: Record<string, number> = {
      'na@16.19': 300,
      'global@16.19': 900,
      'global@16.18': 600
    }
    const data = source({
      loadPatches: vi.fn(async () => success(['16.19', '16.18'])),
      loadOverview: vi.fn(async (q) => success(overview(q.patch, sizes[`${q.region}@${q.patch}`])))
    })
    const meta = await new DraftMatchupLoader(data).loadMeta(new AbortController().signal, {
      region: 'na',
      tier: 'gold'
    })
    expect(meta).toMatchObject({ region: 'global', patch: '16.19', games: 5400 })
  })

  it('does not ask twice when the player has no server of their own', async () => {
    const data = source({ loadOverview: vi.fn(async (q) => success(overview(q.patch, 300))) })
    const meta = await new DraftMatchupLoader(data).loadMeta(new AbortController().signal, {
      region: 'global',
      tier: 'all'
    })
    // One patch only, so there is no patch before to try either.
    expect(meta).toMatchObject({ region: 'global', tier: 'all' })
    expect(data.loadOverview).toHaveBeenCalledTimes(1)
  })

  it('still answers when the own server’s list cannot be read, and with nothing when none can', async () => {
    const data = source({
      loadOverview: vi.fn(async (q) => {
        if (q.region === 'na') throw new Error('offline')
        return success(overview(q.patch, 40_000))
      })
    })
    const loader = new DraftMatchupLoader(data)
    expect(
      await loader.loadMeta(new AbortController().signal, { region: 'na', tier: 'gold' })
    ).toMatchObject({ region: 'global', tier: 'gold' })

    const nothing = source({
      loadOverview: vi.fn(async () => ({
        status: 'unavailable',
        data: null,
        preferredSource: 'opgg',
        effectiveSource: null,
        fallbackReason: 'request-failed',
        attempts: []
      }))
    })
    expect(
      await new DraftMatchupLoader(nothing).loadMeta(new AbortController().signal, {
        region: 'na',
        tier: 'gold'
      })
    ).toBeNull()
    const noPatches = source({ loadPatches: vi.fn(async () => success([])) })
    expect(
      await new DraftMatchupLoader(noPatches).loadMeta(new AbortController().signal)
    ).toBeNull()
    expect(noPatches.loadOverview).not.toHaveBeenCalled()
  })

  it('stops waiting when the draft is over', async () => {
    const data = source({ loadOverview: vi.fn(() => new Promise(() => {})) })
    const controller = new AbortController()
    const request = new DraftMatchupLoader(data).loadMeta(controller.signal, {
      region: 'na',
      tier: 'gold'
    })
    const rejected = expect(request).rejects.toThrow()
    await vi.waitFor(() => expect(data.loadOverview).toHaveBeenCalledOnce())
    controller.abort()
    await rejected
    expect(data.loadOverview).toHaveBeenCalledOnce()
  })
})
