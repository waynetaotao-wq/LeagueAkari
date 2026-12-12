import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useRankLogStore } from '@renderer-shared/shards/rank-log/store'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import type { SummonerInfo } from '@shared/types/league-client/summoner'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'

import { readReviewArchive } from './archive'
import { shareHistoryPage } from './history-timelines'
import { createReviewFixture } from './test-fixtures'
import { useReviewAutoArchive } from './use-review-auto-archive'

const mock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  api: {
    matchHistoryQuery: {
      getMatchHistorySummaryByPlayerPuuid: vi.fn(),
      getGameDetailsByGameId: vi.fn()
    }
  }
}))
vi.mock('@renderer-shared/shards', () => ({ useInstance: () => mock }))
vi.mock('@renderer-shared/shards/sgp', () => ({ SgpRenderer: class {} }))
vi.mock('@renderer-shared/shards/setting-utils', () => ({ SettingUtilsRenderer: class {} }))
vi.mock('@renderer-shared/shards/logger', () => ({ LoggerRenderer: class {} }))

function setup(start: number, n: number) {
  const games = Array.from({ length: n }, (_, index) =>
    createReviewFixture({ gameId: start + index })
  )
  const api = mock.api.matchHistoryQuery
  api.getMatchHistorySummaryByPlayerPuuid.mockImplementation(async (_, params) => ({
    data: { games: games.slice(0, params.count).map((game) => game.summary) }
  }))
  api.getGameDetailsByGameId.mockImplementation(async (id) => ({ data: games[id - start].details }))
  const state = new Map()
  mock.get.mockImplementation(async (_, key) => state.get(key))
  mock.set.mockImplementation(async (_, key, value) => state.set(key, structuredClone(value)))
  const lc = useLeagueClientStore()
  lc.summoner.me = { puuid: 'player-8' } as SummonerInfo
  lc.gameData.items = { 1: { id: 1 } as (typeof lc.gameData.items)[number] }
  const sgp = useSgpStore()
  sgp.availability.sgpServerId = 'TEST'
  sgp.isTokenReady = true
  sgp.leagueServers = {
    updatedAt: '',
    serverNames: {},
    servers: { TEST: { matchHistory: 'https://example.test', common: '', isTencent: false } }
  }
  const scope = effectScope()
  scope.run(() => useReviewAutoArchive())
  return {
    lc,
    scope,
    rank: useRankLogStore(),
    history: api.getMatchHistorySummaryByPlayerPuuid,
    details: api.getGameDetailsByGameId
  }
}
beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
  vi.resetAllMocks()
})
afterEach(() => {
  vi.useRealTimers()
})
describe('automatic review catch-up', () => {
  it('uses only verified timelines of the signed-in player from the open history page', async () => {
    const { scope, details } = setup(540001, 3)
    const page = new AbortController()
    const share = shareHistoryPage(
      { ownerPuuid: 'player-8', ownerServerId: 'TEST', puuid: 'player-8', sgpServerId: 'TEST' },
      page.signal
    )!
    for (const id of [540001, 540002, 540003]) {
      const game = createReviewFixture({ gameId: id })
      if (id === 540002) game.summary.json.gameDuration++
      if (id === 540003) game.details.json.frames.pop()
      share(game.summary, Promise.resolve({ data: game.details }))
    }
    try {
      await vi.advanceTimersByTimeAsync(8000)
      expect(details.mock.calls.map((c) => c[0])).toEqual([540003, 540002])
      const stored = await readReviewArchive(mock, {
        ownerPuuid: 'player-8',
        targetPuuid: 'player-8',
        ownerServerId: 'TEST',
        targetServerId: 'TEST'
      })
      expect(stored.map((entry) => entry.match.meta.gameId).sort()).toEqual([
        540001, 540002, 540003
      ])
    } finally {
      page.abort()
      scope.stop()
    }
  })
  it('covers the complete startup window in bounded batches and switches to the recent window afterwards', async () => {
    const { history, details, scope, rank } = setup(510001, 61)
    await vi.advanceTimersByTimeAsync(8000)
    expect(details).toHaveBeenCalledTimes(12)
    await vi.advanceTimersByTimeAsync(8000 * 6)
    expect(history.mock.calls.map((c) => c[1].count)).toEqual([60, 60, 60, 60, 60])
    expect(details).toHaveBeenCalledTimes(60)
    expect(new Set(details.mock.calls.map((c) => c[0])).size).toBe(60)
    expect(
      await readReviewArchive(mock, {
        ownerPuuid: 'player-8',
        targetPuuid: 'player-8',
        ownerServerId: 'TEST',
        targetServerId: 'TEST'
      })
    ).toHaveLength(60)
    rank.state.revision++
    await nextTick()
    await vi.advanceTimersByTimeAsync(8000)
    expect(history.mock.calls.at(-1)?.[1].count).toBe(20)
    expect(details).toHaveBeenCalledTimes(60)
    scope.stop()
  })
  it('aborts on entering the game and keeps the startup window until a later successful run', async () => {
    const { lc, scope, rank, details, history } = setup(520001, 16)
    details.mockImplementationOnce(
      (_, params) =>
        new Promise((_, reject) =>
          params.signal.addEventListener('abort', () => reject(new Error('stopped')))
        )
    )
    await vi.advanceTimersByTimeAsync(8000)
    lc.gameflow.phase = 'InProgress'
    await nextTick()
    await vi.advanceTimersByTimeAsync(60000)
    expect(details.mock.calls[0][1].signal.aborted).toBe(true)
    expect(history).toHaveBeenCalledTimes(1)
    rank.settings.enabled = false
    lc.gameflow.phase = 'Lobby'
    await nextTick()
    await vi.advanceTimersByTimeAsync(60000)
    expect(history).toHaveBeenCalledTimes(1)
    rank.settings.enabled = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(24000)
    expect(history.mock.calls.map((c) => c[1].count)).toEqual([60, 60, 60])
    expect(details).toHaveBeenCalledTimes(17)
    expect(mock.warn).not.toHaveBeenCalled()
    scope.stop()
  })
  it('continues past a whole batch of permanently missing games, but stops at access loss', async () => {
    const { scope, details, history, rank } = setup(530001, 24)
    for (let i = 0; i < 12; i++) details.mockRejectedValueOnce({ response: { status: 404 } })
    details.mockRejectedValueOnce({ response: { status: 429 } })
    await vi.advanceTimersByTimeAsync(80000)
    expect(history).toHaveBeenCalledTimes(2)
    expect(details).toHaveBeenCalledTimes(13)
    rank.state.revision++
    await nextTick()
    await vi.advanceTimersByTimeAsync(24000)
    expect(details).toHaveBeenCalledTimes(25)
    expect(mock.warn).not.toHaveBeenCalled()
    scope.stop()
  })
})
