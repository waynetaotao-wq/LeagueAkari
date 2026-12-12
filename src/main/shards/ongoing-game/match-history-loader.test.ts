import { QueueKeeper } from '@shared/utils/queue-keeper'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { OngoingGameMainContext } from './context'
import { OngoingHistoryPages } from './history-pages'
import { OngoingGameMatchHistoryLoader } from './match-history-loader'
import { OngoingGamePlayerDataLoader } from './player-data-loader'

const disposers: Array<() => void> = []
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  vi.useRealTimers()
})

const page = (gameId: number) => ({ data: { games: [{ json: { gameId, mapId: 11 } }] } })
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const flush = () => vi.advanceTimersByTimeAsync(0)
function harness(apiShouldUse: 'sgp' | 'lcu' = 'sgp') {
  vi.useFakeTimers()
  const sgpRead = vi.fn().mockResolvedValue(page(1))
  const lcuRead = vi.fn().mockResolvedValue({ data: { games: { games: [{ gameId: 7 }] } } })
  const lcuGame = vi.fn().mockResolvedValue({ data: { gameId: 7, gameDuration: 1500 } })
  const sgpGame = vi.fn().mockResolvedValue({ data: { json: { gameId: 7 } } })
  const details = vi.fn().mockResolvedValue({ data: { json: { gameId: 1 } } })
  const summoner = vi.fn().mockResolvedValue({ data: { puuid: 'a' } })
  const ranked = vi.fn().mockResolvedValue({ data: {} })
  const mastery = vi.fn().mockResolvedValue({ data: [] })
  const saved = vi.fn().mockResolvedValue(null)
  const sendEvent = vi.fn()
  const queueKeeper = new QueueKeeper([
    { id: 'match-history', options: { concurrency: 3 } },
    { id: 'misc', options: { concurrency: 4 } }
  ])
  const state = observable({
    teams: { blue: ['a'] },
    queryStage: { phase: 'champ-select', gameInfo: { queueId: 710, gameId: 100 } },
    apiShouldUse,
    matchHistoryTagParams: {} as { tag?: string },
    matchHistory: {} as OngoingGameMainContext['state']['matchHistory'],
    matchHistoryLoadingState: {} as Record<string, string>,
    gameDetails: {} as OngoingGameMainContext['state']['gameDetails'],
    additionalGame: {} as OngoingGameMainContext['state']['additionalGame'],
    savedInfo: {} as OngoingGameMainContext['state']['savedInfo'],
    summoner: {},
    rankedStats: {},
    championMastery: {},
    rankedStatsLoadingState: {},
    summonerLoadingState: {},
    championMasteryLoadingState: {},
    setMatchHistoryTagParams(params: { tag?: string }) {
      this.matchHistoryTagParams = params
    },
    setMatchHistoryLoadingState(player: string, status: string) {
      this.matchHistoryLoadingState = { ...this.matchHistoryLoadingState, [player]: status }
    }
  })
  const auth = observable({ region: 'NA', rsoPlatformId: 'NA1' })
  const token = observable({ isTokenReady: true })
  const context = {
    state,
    queueKeeper,
    settings: {
      enabled: true,
      matchHistoryLoadCount: 20,
      gameDetailsLoadCount: 0,
      matchHistoryTagPreference: 'current'
    },
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => disposers.push(reaction(...args))
    },
    leagueClient: {
      state: { auth, isConnected: true },
      data: {
        summoner: { me: { puuid: 'self' } },
        gameflow: { session: { gameData: { queue: { id: 710 } } } },
        lobby: { lobby: { gameConfig: { queueId: 440 } } }
      },
      api: {
        matchHistory: { getMatchHistory: lcuRead, getGame: lcuGame },
        summoner: { getSummonerByPuuid: summoner },
        ranked: { getRankedStats: ranked },
        championMastery: { getPlayerChampionMastery: mastery }
      }
    },
    savedPlayer: { querySavedPlayerWithGames: saved },
    sgp: {
      state: token,
      api: {
        matchHistoryQuery: {
          getMatchHistorySummaryByPlayerPuuid: sgpRead,
          getGameSummaryByGameId: sgpGame,
          getGameDetailsByGameId: details
        }
      }
    },
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    ipc: { sendEvent }
  } as unknown as OngoingGameMainContext
  const loader = new OngoingGameMatchHistoryLoader(context, new OngoingHistoryPages(context))
  const players = new OngoingGamePlayerDataLoader(context)
  const update = (ids: string[], tag = 'q_710', force = false) => {
    runInAction(() => {
      state.teams = { blue: ids }
    })
    runInAction(() =>
      loader.updateMatchHistories(ids, { startIndex: 0, count: 20, tag }, apiShouldUse, force)
    )
  }
  disposers.push(() => queueKeeper.cancelAll())
  return {
    loader,
    players,
    context,
    update,
    state,
    token,
    auth,
    sgpRead,
    lcuRead,
    lcuGame,
    sgpGame,
    details,
    summoner,
    ranked,
    mastery,
    saved,
    sendEvent
  }
}

describe('ongoing player history', () => {
  it('keeps a manual refresh running while teammates change, including a cached player', async () => {
    const h = harness()
    h.update(['a'])
    await flush()
    const read = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValueOnce(read.promise)
    h.update(['a'], 'q_710', true)
    h.update(['b', 'a'])
    h.update(['a', 'b', 'a'])
    read.resolve(page(12))
    await flush()
    expect(h.state.matchHistoryLoadingState).toEqual({ a: 'loaded', b: 'loaded' })
    expect(h.state.matchHistory.a.data[0].gameId).toBe(12)
    expect(h.sgpRead.mock.calls.map(([id]) => id)).toEqual(['a', 'a', 'b'])
  })

  it('removes a pending player without a previous result, cancels HTTP and ignores its late reply', async () => {
    const h = harness()
    const read = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValueOnce(read.promise)
    h.update(['a'])
    h.update(['b'])
    read.resolve(page(3))
    await flush()
    expect(h.state.matchHistoryLoadingState).toEqual({ b: 'loaded' })
    expect(Object.keys(h.state.matchHistory)).toEqual(['b'])
    expect(h.sgpRead.mock.calls[0][1].signal.aborted).toBe(true)
    expect(h.sendEvent).not.toHaveBeenCalledWith(
      'ongoing-game-main',
      'match-history-loaded',
      'a',
      expect.anything()
    )
  })

  it('drops the old pool while the new filter is loading and cannot publish a superseded query', async () => {
    const h = harness()
    h.update(['a'])
    await flush()
    const read = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValueOnce(read.promise).mockResolvedValueOnce(page(4))
    h.update(['a'], 'q_440')
    expect(h.state.matchHistory.a).toBeUndefined()
    h.update(['a'], 'q_700')
    read.resolve(page(3))
    await flush()
    expect(h.state.matchHistory.a).toMatchObject({
      params: { tag: 'q_700' },
      data: [{ gameId: 4 }]
    })
    expect(h.state.matchHistoryLoadingState.a).toBe('loaded')
    expect(h.state.matchHistory.a.params).not.toHaveProperty('signal')
  })

  it('keeps the same cards while GameStart temporarily reports no players and drops anyone missing afterward', async () => {
    const h = harness()
    const flow = observable({ phase: 'ChampSelect' })
    h.context.leagueClient.data.gameflow.session = flow as any
    h.loader.watch()
    h.players.watch()
    await flush()
    runInAction(() => {
      h.state.teams = { blue: [] }
      flow.phase = 'GameStart'
      h.state.queryStage.phase = 'in-game'
    })
    await vi.advanceTimersByTimeAsync(650)
    expect(h.state.matchHistory.a?.data[0].gameId).toBe(1)
    runInAction(() => {
      h.state.teams = { blue: ['a', 'b'] }
      flow.phase = 'InProgress'
    })
    await vi.advanceTimersByTimeAsync(650)
    expect(h.sgpRead.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
    expect(h.summoner.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
    runInAction(() => {
      h.state.teams = { blue: ['b'] }
    })
    await vi.advanceTimersByTimeAsync(650)
    expect(h.state.matchHistory.a).toBeUndefined()
  })

  it('updates a returning lobby even when it contains the exact same team and mode', async () => {
    const h = harness()
    h.loader.watch()
    await flush()
    runInAction(() => {
      h.state.queryStage.phase = 'in-game'
    })
    await flush()
    expect(h.sgpRead).toHaveBeenCalledTimes(1)
    h.sgpRead.mockResolvedValueOnce(page(99))
    runInAction(() => {
      h.state.queryStage.phase = 'lobby'
    })
    await flush()
    expect(h.state.matchHistory.a.data[0].gameId).toBe(99)
    expect(h.sgpRead).toHaveBeenCalledTimes(2)
  })

  it('starts with the current draft queue instead of a stale lobby, then recovers from a lost token', async () => {
    const h = harness()
    const read = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValueOnce(read.promise)
    h.loader.watch()
    await vi.advanceTimersByTimeAsync(310)
    expect(h.sgpRead.mock.calls.map(([, args]) => args.tag)).toEqual(['q_710'])
    runInAction(() => {
      h.token.isTokenReady = false
    })
    await vi.advanceTimersByTimeAsync(310)
    expect(h.state.matchHistoryLoadingState.a).not.toBe('loading')
    read.resolve(page(2))
    await flush()
    expect(h.state.matchHistory.a).toBeUndefined()
    runInAction(() => {
      h.token.isTokenReady = true
    })
    await vi.advanceTimersByTimeAsync(310)
    expect(h.state.matchHistory.a.data[0].gameId).toBe(1)
    expect(h.sgpRead).toHaveBeenCalledTimes(2)
  })

  it('retries only the interrupted refresh with a previous result after token recovery', async () => {
    const h = harness()
    h.loader.watch()
    runInAction(() => {
      h.state.teams = { blue: ['a', 'b'] }
    })
    await flush()
    const slow = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValueOnce(slow.promise)
    void h.loader.loadMatchHistory('a', {
      params: { startIndex: 0, count: 20, tag: 'q_710' },
      force: true,
      apiSource: 'sgp'
    })
    await flush()
    runInAction(() => {
      h.token.isTokenReady = false
    })
    await flush()
    expect(h.state.matchHistory.a.data[0].gameId).toBe(1)
    expect(h.state.matchHistoryLoadingState.a).not.toBe('loading')
    h.sgpRead.mockResolvedValueOnce(page(42))
    // A roster event while offline must not reset the stale refresh to 'loaded'.
    runInAction(() => {
      h.state.teams = { blue: ['b', 'a'] }
    })
    await flush()
    runInAction(() => {
      h.token.isTokenReady = true
    })
    await flush()
    slow.resolve(page(3))
    await flush()
    expect(h.state.matchHistory.a.data[0].gameId).toBe(42)
    expect(h.sgpRead.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a', 'a'])
  })

  it('refreshes only changed LCU details while retaining other fully loaded games', async () => {
    const h = harness('lcu')
    const game = (gameId: number, kills: number) => ({
      gameId,
      gameDuration: 1600,
      participants: [{ participantId: 3, championId: 103, stats: { kills } }]
    })
    let current = 6
    h.lcuRead.mockImplementation(async () => ({
      data: { games: { games: [game(7, current), game(8, 3)] } }
    }))
    h.lcuGame.mockImplementation(async (gameId: number) => ({
      data: game(gameId, gameId === 7 ? current : 3)
    }))
    h.update(['a'])
    await flush()
    expect(h.lcuGame).toHaveBeenCalledTimes(2)
    current = 8
    h.update(['a'], 'q_710', true)
    await flush()
    expect(h.state.matchHistory.a.data[0].data).toMatchObject({
      participants: [{ stats: { kills: 8 } }]
    })
    expect(h.lcuGame.mock.calls.map(([id]) => id)).toEqual([7, 8, 7])
    // A stale single-game endpoint must not override a more recent summary.
    h.lcuGame.mockResolvedValueOnce({ data: game(7, 8) })
    current = 9
    h.update(['a'], 'q_710', true)
    await flush()
    expect(h.state.matchHistory.a.data[0].data).toMatchObject({
      participants: [{ stats: { kills: 9 } }]
    })
  })

  it('deduplicates the LCU detail for two players, also when the first one leaves', async () => {
    const h = harness('lcu')
    const game = deferred<{ data: { gameId: number; gameDuration: number } }>()
    h.lcuGame.mockReturnValueOnce(game.promise)
    h.update(['a', 'b'])
    await flush()
    h.update(['b'])
    game.resolve({ data: { gameId: 7, gameDuration: 1900 } })
    await flush()
    expect(Object.keys(h.state.matchHistory)).toEqual(['b'])
    expect(h.state.matchHistory.b.data[0].data).toMatchObject({ gameDuration: 1900 })
    expect(h.lcuGame).toHaveBeenCalledTimes(1)
    expect(h.lcuRead).toHaveBeenCalledTimes(2)
  })

  it('will not revive LCU history after a clear during the detail pass', async () => {
    const h = harness('lcu')
    const game = deferred<{ data: { gameId: number } }>()
    h.lcuGame.mockReturnValueOnce(game.promise)
    h.update(['a'])
    await flush()
    h.context.queueKeeper.cancelAll()
    runInAction(() => {
      h.state.matchHistory = {}
      h.state.matchHistoryLoadingState = {}
    })
    game.resolve({ data: { gameId: 7 } })
    await flush()
    expect(h.state.matchHistory).toEqual({})
    expect(h.state.matchHistoryLoadingState).toEqual({})
  })

  it('does not restart four in-flight metadata reads for an unchanged player', async () => {
    const h = harness()
    h.players.watch()
    const pending = deferred<never>()
    for (const api of [h.summoner, h.ranked, h.saved, h.mastery])
      api.mockReturnValueOnce(pending.promise)
    runInAction(() => {
      h.state.teams = { blue: ['b', 'a'] }
    })
    await vi.advanceTimersByTimeAsync(310)
    runInAction(() => {
      h.state.teams = { blue: ['b', 'a', 'c'] }
    })
    await vi.advanceTimersByTimeAsync(310)
    for (const api of [h.summoner, h.ranked, h.saved, h.mastery])
      expect(api.mock.calls.filter(([id]) => (id.puuid ?? id) === 'b')).toHaveLength(1)
  })

  it('bounds a stalled card and allows a real retry, even if the old transport returns late', async () => {
    const h = harness()
    const read = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValueOnce(read.promise)
    h.update(['a'])
    await vi.advanceTimersByTimeAsync(60_001)
    expect(h.sgpRead.mock.calls[0][1].signal.aborted).toBe(true)
    expect(h.state.matchHistoryLoadingState.a).toBe('error')
    h.update(['a'], 'q_710', true)
    read.resolve(page(8))
    await flush()
    expect(h.state.matchHistoryLoadingState.a).toBe('loaded')
    expect(h.state.matchHistory.a.data[0].gameId).toBe(1)
  })

  it('shares the outstanding requests during 100 team changes without growing the queue', async () => {
    const h = harness()
    const read = deferred<ReturnType<typeof page>>()
    h.sgpRead.mockReturnValue(read.promise)
    const group = ['a', 'b', 'c', 'd', 'e']
    for (let i = 0; i < 100; i++) {
      h.update([...group, 'guest-' + i])
      await flush()
      expect(h.context.queueKeeper.tasks.size).toBe(6)
    }
    read.resolve(page(3))
    await flush()
    expect(h.sgpRead.mock.calls.map(([id]) => id)).toEqual([...group, 'guest-99'])
    expect(Object.values(h.state.matchHistoryLoadingState)).toEqual(Array(6).fill('loaded'))
    expect(h.context.queueKeeper.tasks.size).toBe(0)
    expect(h.context.queueKeeper.tags.size).toBe(0)
  })

  it('aborts an unused timeline on removal, and does not publish a late response', async () => {
    const h = harness()
    h.context.settings.gameDetailsLoadCount = 1
    const wait = deferred<{ data: { json: { gameId: number } } }>()
    h.details.mockReturnValueOnce(wait.promise)
    h.loader.watch()
    await vi.advanceTimersByTimeAsync(350)
    runInAction(() => {
      h.state.teams = { blue: [] }
    })
    await vi.advanceTimersByTimeAsync(350)
    expect(h.details.mock.calls[0][1].signal.aborted).toBe(true)
    wait.resolve({ data: { json: { gameId: 1 } } })
    await flush()
    expect(h.state.gameDetails).toEqual({})
  })
})

describe('previous encounters', () => {
  const recentlyEnded = (age = 10_000) => ({
    selfPuuid: 'self',
    region: 'NA',
    rsoPlatformId: 'NA1',
    gameId: 7,
    updateAt: new Date(Date.now() - age)
  })
  function encounter(h: ReturnType<typeof harness>, age?: number) {
    runInAction(() => {
      h.state.savedInfo.a = {
        encounteredGames: { data: [recentlyEnded(age)] }
      } as typeof h.state.savedInfo.a
    })
  }
  const missing = { isAxiosError: true, response: { status: 404 } }
  it('retries a recent 404 just once and never for another region or an old game', async () => {
    const h = harness()
    h.sgpGame.mockRejectedValue(missing)
    h.loader.watch()
    encounter(h)
    await flush()
    runInAction(() => {
      h.state.savedInfo.b = {
        encounteredGames: {
          data: [
            recentlyEnded(),
            { ...recentlyEnded(), gameId: 9, rsoPlatformId: 'EUW1' },
            { ...recentlyEnded(3_600_000), gameId: 10 }
          ]
        }
      } as typeof h.state.savedInfo.b
    })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(h.sgpGame.mock.calls.map(([id]) => id)).toEqual([7, 10])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.sgpGame.mock.calls.map(([id]) => id)).toEqual([7, 10, 7])
  })
  it('publishes the recovered game after the server has finished processing it', async () => {
    const h = harness()
    h.sgpGame.mockRejectedValueOnce(missing)
    h.loader.watch()
    encounter(h)
    await vi.advanceTimersByTimeAsync(30_100)
    expect(h.state.additionalGame[7]).toMatchObject({ source: 'sgp', gameId: 7 })
  })
  it('drops the retry on removal and ignores missing authorization', async () => {
    const h = harness()
    h.sgpGame.mockRejectedValueOnce(missing)
    runInAction(() => {
      h.token.isTokenReady = false
    })
    h.loader.watch()
    encounter(h)
    await flush()
    expect(h.sgpGame).not.toHaveBeenCalled()
    runInAction(() => {
      h.token.isTokenReady = true
    })
    await flush()
    runInAction(() => {
      h.state.savedInfo = {}
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.sgpGame).toHaveBeenCalledTimes(1)
    expect(h.state.additionalGame).toEqual({})
  })
})
