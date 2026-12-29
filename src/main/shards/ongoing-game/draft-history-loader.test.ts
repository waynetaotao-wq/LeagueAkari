import { QueueKeeper } from '@shared/utils/queue-keeper'
import { AxiosError } from 'axios'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LogMessageFormatter } from '../logger-factory/log-message-formatter'
import { getLiveQueryStage } from './computed-state'
import type { OngoingGameMainContext } from './context'
import { DraftOwnAccountLinks, OngoingGameDraftHistoryLoader } from './draft-history-loader'
import { OngoingHistoryPages } from './history-pages'
import { OngoingGameMatchHistoryLoader } from './match-history-loader'

vi.mock('@main/native', () => ({ magic: vi.fn() }))

const cleanups: Array<() => void> = []
afterEach(async () => {
  cleanups.splice(0).forEach((dispose) => dispose())
  await Promise.resolve()
  vi.useRealTimers()
})

function harness(source: 'sgp' | 'lcu' = 'sgp') {
  vi.useFakeTimers()
  const member = (index: number) => ({
    puuid: `player-${index}`,
    gameName: `Player ${index}`,
    tagLine: 'TEST',
    cellId: index,
    nameVisibilityType: 'VISIBLE',
    obfuscatedPuuid: '',
    championId: 0
  })
  const data = observable({
    champSelect: {
      session: {
        id: 'draft-one',
        gameId: 0,
        queueId: 710,
        isSpectating: false,
        isCustomGame: false,
        localPlayerCellId: 0,
        myTeam: Array.from({ length: 5 }, (_, i) => member(i)),
        theirTeam: Array.from({ length: 5 }, (_, i) => member(i + 5))
      }
    },
    summoner: { me: { puuid: 'player-0' } },
    lobby: { lobby: { gameConfig: { queueId: 440 } } },
    gameflow: {
      session: {
        phase: 'ChampSelect',
        gameData: {
          gameId: 0,
          queue: { id: 710, gameMode: 'CLASSIC', type: 'RANKED_PREMADE_5x5' }
        }
      }
    }
  })
  const settings = observable({
    enabled: true,
    queryInLobbyPhase: true,
    matchHistoryTagPreference: 'all',
    matchHistoryLoadCount: 1
  })
  const state = observable({
    draft: null as unknown,
    apiShouldUse: source,
    get queryStage() {
      return getLiveQueryStage({ data: data as any, settings })
    },
    draftMatchHistory: {} as OngoingGameMainContext['state']['draftMatchHistory'],
    draftMatchHistoryLoadingState:
      {} as OngoingGameMainContext['state']['draftMatchHistoryLoadingState'],
    matchHistory: {
      unrelated: { data: ['preserve'] }
    } as unknown as OngoingGameMainContext['state']['matchHistory'],
    matchHistoryLoadingState: {} as Record<string, string>,
    setMatchHistoryLoadingState(id: string, status: string) {
      this.matchHistoryLoadingState[id] = status
    },
    matchHistoryTagParams: { tag: undefined }
  })
  const sgpApi = vi.fn().mockResolvedValue({ data: { games: [] } })
  const lcuApi = vi.fn().mockResolvedValue({ data: { games: { games: [] } } })
  const queueKeeper = new QueueKeeper([{ id: 'match-history', options: { concurrency: 2 } }])
  const connection = observable({ isConnected: true, auth: { region: 'NA', rsoPlatformId: 'NA1' } })
  const token = observable({ isTokenReady: true, availability: { sgpServerId: 'NA1' } })
  const links = new DraftOwnAccountLinks()
  const sendEvent = vi.fn()
  const warn = vi.fn()
  const disposers: Array<() => void> = []
  const context = {
    settings,
    state,
    queueKeeper,
    leagueClient: { data, state: connection, api: { matchHistory: { getMatchHistory: lcuApi } } },
    sgp: {
      state: token,
      api: { matchHistoryQuery: { getMatchHistorySummaryByPlayerPuuid: sgpApi } }
    },
    ipc: { sendEvent },
    logger: { warn },
    draftOwnAccountLinks: links,
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => disposers.push(reaction(...args))
    }
  } as unknown as OngoingGameMainContext
  const pages = new OngoingHistoryPages(context)
  const cards = new OngoingGameMatchHistoryLoader(context, pages)
  const loader = new OngoingGameDraftHistoryLoader(context, pages)
  cleanups.push(() => {
    disposers.forEach((dispose) => dispose())
    runInAction(() => {
      connection.isConnected = false
    })
    loader.update()
    queueKeeper.cancelAll()
  })
  return {
    loader,
    cards,
    settings,
    state,
    data,
    sgpApi,
    lcuApi,
    queueKeeper,
    connection,
    token,
    links,
    warn,
    sendEvent
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const flush = () => vi.advanceTimersByTimeAsync(0)

// [lolps] The champion-select stage's game id is the client's game-flow game id, which during a
// champion select is 0 (the first select of a client run) or still the id of the game before
// (every later one; the client's own logs of 2026-12-28). It never is the select's own id.
describe('the game id the game-flow session still carries during a champion select', () => {
  const entering = (flowGameId: number, selectGameId: number, queueId = 710) => {
    const h = harness()
    runInAction(() => {
      h.data.champSelect.session.gameId = selectGameId
      h.data.champSelect.session.queueId = queueId
      h.data.gameflow.session.gameData.gameId = flowGameId
      h.data.gameflow.session.gameData.queue.id = queueId
    })
    return h
  }

  it('is what the stage publishes', () => {
    const h = entering(100, 101)
    expect(h.state.queryStage).toMatchObject({ phase: 'champ-select', gameInfo: { gameId: 100 } })
  })

  it.each([
    ['0, the first champion select of a client run', 0],
    ['the id of the game before, every later champion select', 100]
  ])('histories are read when it is %s', async (_what, flowGameId) => {
    const h = entering(flowGameId, 101)
    h.loader.watch()
    await flush()
    const asked = h.sgpApi.mock.calls.filter((call) => call[1].tag === 'q_710')
    expect(asked.map((call) => call[0])).toContain('player-0')
    expect(asked).toHaveLength(10)
  })

  it('my own history is read in an anonymous ranked champion select that follows a game', async () => {
    const h = entering(100, 101, 420)
    h.loader.watch()
    await flush()
    const asked = h.sgpApi.mock.calls.map((call) => call[0])
    expect(asked.length).toBeGreaterThan(0)
    expect(new Set(asked)).toEqual(new Set(['player-0']))
  })
})

describe('visible premade draft history flow', () => {
  it('loads the self and all five visible enemies before picks, despite all-mode card filters and a stale lobby queue', async () => {
    const h = harness()
    h.loader.watch()
    await flush()
    const modeCalls = h.sgpApi.mock.calls.filter((call) => call[1].tag === 'q_710')
    expect(modeCalls.map((call) => call[0])).toEqual([
      'player-0',
      'player-5',
      'player-6',
      'player-7',
      'player-8',
      'player-9',
      'player-1',
      'player-2',
      'player-3',
      'player-4'
    ])
    expect(modeCalls.every((call) => call[1].count === 50)).toBe(true)
    // Nobody has twenty games of the mode here, so each also gets a look at solo queue.
    const supplementCalls = h.sgpApi.mock.calls.filter((call) => call[1].tag !== 'q_710')
    expect(supplementCalls).toHaveLength(10)
    expect(supplementCalls.every((call) => call[1].tag === 'q_420' && call[1].count === 30)).toBe(
      true
    )
    expect(Object.keys(h.state.draftMatchHistory)).toHaveLength(10)
    expect(
      Object.values(h.state.draftMatchHistory).every(
        (history) => history.queueId === 710 && history.scanLimit === 80
      )
    ).toBe(true)
    expect(h.settings.matchHistoryTagPreference).toBe('all')
    expect(h.settings.matchHistoryLoadCount).toBe(1)
    expect(h.state.matchHistory).toEqual({ unrelated: { data: ['preserve'] } })
    expect(h.state.matchHistoryTagParams).toEqual({ tag: undefined })
  })

  it('downloads one shared 50-game page per player, keeping solo supplements off the cards', async () => {
    const h = harness()
    const created = Date.now() - 1_000_000
    h.sgpApi.mockImplementation(async (puuid, options) => ({
      data: {
        games: Array.from({ length: options.tag === 'q_710' ? 19 : 30 }, (_, i) => ({
          json: {
            gameId: (options.tag === 'q_710' ? 100 : 200) + i,
            queueId: options.tag === 'q_710' ? 710 : 420,
            gameCreation: created,
            gameDuration: 1200,
            gameMode: 'CLASSIC',
            mapId: 11,
            participants: [{ puuid, championId: 1, win: true }]
          }
        }))
      }
    }))
    h.loader.watch()
    const ids = Array.from({ length: 10 }, (_, i) => 'player-' + i)
    h.cards.updateMatchHistories(ids, { startIndex: 0, count: 50, tag: 'q_710' }, 'sgp')
    await flush()
    expect(h.sgpApi.mock.calls.filter(([, params]) => params.tag === 'q_710')).toHaveLength(10)
    expect(h.sgpApi.mock.calls.filter(([, params]) => params.tag === 'q_420')).toHaveLength(10)
    for (const id of ids) {
      expect(h.state.draftMatchHistory[id].data).toHaveLength(49)
      expect(h.state.matchHistory[id].data).toHaveLength(19)
      expect(h.state.matchHistoryLoadingState[id]).toBe('loaded')
    }
    expect(h.queueKeeper.tasks.size).toBe(0)
  })

  it('releases only the reader that changed filters or exited draft and cancels after both leave', async () => {
    const h = harness()
    const pending = deferred<any>()
    h.sgpApi.mockImplementation((id, params) =>
      id === 'player-0' && params.tag === 'q_710'
        ? pending.promise
        : Promise.resolve({ data: { games: [] } })
    )
    const params = { startIndex: 0, count: 50, tag: 'q_710' }
    h.cards.updateMatchHistories(['player-0'], params, 'sgp')
    h.loader.watch()
    await flush()
    const signal = h.sgpApi.mock.calls[0][1].signal
    h.cards.updateMatchHistories(['player-0'], { ...params, tag: 'q_420' }, 'sgp')
    await flush()
    expect(signal.aborted).toBe(false)
    expect(h.state.matchHistory['player-0'].params.tag).toBe('q_420')
    h.cards.updateMatchHistories(['player-0'], params, 'sgp')
    runInAction(() => {
      h.data.champSelect.session.isSpectating = true
    })
    await flush()
    expect(
      h.sgpApi.mock.calls.filter(([id, p]) => id === 'player-0' && p.tag === 'q_710')
    ).toHaveLength(1)
    expect(signal.aborted).toBe(false)
    h.cards.updateMatchHistories([], params, 'sgp')
    expect(signal.aborted).toBe(true)
    pending.resolve({ data: { games: [{ json: { gameId: 7, queueId: 710 } }] } })
    await flush()
    expect(h.state.matchHistory).toEqual({})
    expect(h.state.draftMatchHistory).toEqual({})
  })

  it('does not share a forced refresh or a different sample size with a pending draft', async () => {
    const h = harness()
    const pending = deferred<any>()
    h.sgpApi
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ data: { games: [{ json: { gameId: 25, queueId: 710 } }] } })
    const params = { startIndex: 0, count: 50, tag: 'q_710' }
    h.loader.watch()
    h.cards.updateMatchHistories(['player-0'], { ...params, count: 20 }, 'sgp')
    await flush()
    h.cards.updateMatchHistories(['player-0'], params, 'sgp', true)
    await flush()
    expect(
      h.sgpApi.mock.calls.filter(([id, p]) => id === 'player-0' && p.tag === 'q_710')
    ).toHaveLength(3)
    pending.resolve({ data: { games: [{ json: { gameId: 7, queueId: 710 } }] } })
    await flush()
    expect(h.state.matchHistory['player-0'].data[0].gameId).toBe(25)
    expect(h.state.draftMatchHistory['player-0'].data[0].gameId).toBe(7)
  })

  it('waits for public identity and token, then reads it without using obfuscated identities', async () => {
    const h = harness()
    runInAction(() => {
      h.data.champSelect.session.theirTeam[0].nameVisibilityType = 'HIDDEN'
      h.data.champSelect.session.theirTeam[1].puuid = ''
      h.token.isTokenReady = false
    })
    h.loader.watch()
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
    expect(h.state.draftMatchHistoryLoadingState['player-0']).toBe('waiting')
    runInAction(() => {
      h.token.isTokenReady = true
    })
    await flush()
    expect(h.sgpApi.mock.calls.map((c) => c[0])).not.toContain('player-5')
    expect(h.sgpApi.mock.calls.map((c) => c[0])).not.toContain('player-6')
    runInAction(() => {
      h.data.champSelect.session.theirTeam[1].puuid = 'player-6'
    })
    await flush()
    const requests = (puuid: string) =>
      h.sgpApi.mock.calls.filter((c) => c[0] === puuid).map((c) => c[1].tag)
    expect(requests('player-6')).toEqual(['q_710', 'q_420'])
    expect(requests('player-0')).toEqual(['q_710', 'q_420'])
  })

  it('does not restart successful pages after a short token interruption', async () => {
    const h = harness()
    h.loader.watch()
    await flush()
    expect(h.state.draftMatchHistoryLoadingState['player-0']).toBe('loaded')
    h.sgpApi.mockClear()
    runInAction(() => {
      h.token.isTokenReady = false
    })
    await flush()
    runInAction(() => {
      h.token.isTokenReady = true
    })
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
  })

  it('retries only the failed supplement when SGP already supplied the mode page', async () => {
    const h = harness()
    let fail = true
    h.sgpApi.mockImplementation(async (player, params) => {
      if (player === 'player-5' && params.tag === 'q_420' && fail) throw Error('timeout')
      return {
        data: {
          games: [
            {
              json: {
                queueId: params.tag === 'q_710' ? 710 : 420,
                gameId: params.tag === 'q_710' ? 7 : 9
              }
            }
          ]
        }
      }
    })
    h.loader.watch()
    await flush()
    expect(h.state.draftMatchHistoryLoadingState['player-5']).toBe('error')
    expect(h.state.draftMatchHistory['player-5'].data.map((row) => row.gameId)).toEqual([7])
    fail = false
    h.sgpApi.mockClear()
    h.loader.update(true)
    await flush()
    expect(h.sgpApi.mock.calls.map(([id, params]) => [id, params.tag])).toEqual([
      ['player-5', 'q_420']
    ])
    expect(h.state.draftMatchHistory['player-5'].data.map((row) => row.gameId)).toEqual([7, 9])
  })

  it('cancels in-flight reads when authorization becomes unavailable and ignores their late results after recovery', async () => {
    const h = harness()
    const stale = deferred<any>()
    h.sgpApi.mockImplementation(() => stale.promise)
    h.loader.watch()
    await flush()
    const oldSignal = h.sgpApi.mock.calls[0][1].signal
    runInAction(() => {
      h.token.isTokenReady = false
    })
    await flush()
    expect(oldSignal.aborted).toBe(true)
    expect(h.state.draftMatchHistoryLoadingState['player-0']).toBe('waiting')

    h.sgpApi.mockResolvedValue({ data: { games: [] } })
    runInAction(() => {
      h.token.isTokenReady = true
    })
    await flush()
    stale.resolve({ data: { games: [{ json: { gameId: 99, queueId: 710 } }] } })
    await flush()
    expect(Object.keys(h.state.draftMatchHistory)).toHaveLength(10)
    expect(
      Object.values(h.state.draftMatchHistory).every((history) => history.data.length === 0)
    ).toBe(true)
    expect(h.state.draftMatchHistoryLoadingState['player-0']).toBe('loaded')
  })

  it.each([400, 430, 450, 720])('does not scout unsupported queue %s', async (queue) => {
    const h = harness()
    runInAction(() => {
      h.data.gameflow.session.gameData.queue.id = queue
      h.data.champSelect.session.queueId = queue
    })
    h.loader.watch()
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
  })

  it('clears the old queue and ignores late responses when entering Clash or leaving selection', async () => {
    const h = harness()
    const pending = deferred<any>()
    h.sgpApi.mockImplementation((_id, options) =>
      options.tag === 'q_710' ? pending.promise : Promise.resolve({ data: { games: [] } })
    )
    h.loader.watch()
    await flush()
    const oldSignal = h.sgpApi.mock.calls[0][1].signal
    runInAction(() => {
      h.data.champSelect.session.queueId = 700
      h.data.gameflow.session.gameData.queue.id = 700
    })
    await flush()
    expect(oldSignal.aborted).toBe(true)
    expect(
      Object.values(h.state.draftMatchHistory).every((history) => history.queueId === 700)
    ).toBe(true)
    pending.resolve({ data: { games: [{ json: { gameId: 99, queueId: 710 } }] } })
    await flush()
    expect(
      Object.values(h.state.draftMatchHistory).every((history) => history.data.length === 0)
    ).toBe(true)
    runInAction(() => {
      h.data.gameflow.session.phase = 'InProgress'
    })
    await flush()
    expect(h.state.draftMatchHistory).toEqual({})
    expect(h.state.draftMatchHistoryLoadingState).toEqual({})
    expect(h.sendEvent).toHaveBeenCalledWith('ongoing-game-main', 'draft-match-history-clear')
  })

  it('removes an identity that becomes hidden and excludes it from retries', async () => {
    const h = harness()
    h.loader.watch()
    await flush()
    runInAction(() => {
      h.data.champSelect.session.theirTeam[0].nameVisibilityType = 'HIDDEN'
    })
    await flush()
    h.sgpApi.mockClear()
    h.loader.update(true)
    await flush()
    expect(h.state.draftMatchHistory['player-5']).toBeUndefined()
    expect(h.sgpApi).not.toHaveBeenCalled()
    expect(h.sendEvent).toHaveBeenCalledWith(
      'ongoing-game-main',
      'draft-match-history-removed',
      'player-5'
    )
  })

  it('invalidates pending results on an account/server change and disables the channel with the feature', async () => {
    const h = harness()
    const old = deferred<any>()
    h.sgpApi.mockImplementation(() => old.promise)
    h.loader.watch()
    await flush()
    h.sgpApi.mockResolvedValue({ data: { games: [] } })
    runInAction(() => {
      h.connection.auth.rsoPlatformId = 'EUW1'
    })
    await flush()
    expect(Object.keys(h.state.draftMatchHistory)).toHaveLength(10)
    old.resolve({ data: { games: [{ json: { gameId: 999, queueId: 710 } }] } })
    await flush()
    expect(
      Object.values(h.state.draftMatchHistory).every((history) => history.data.length === 0)
    ).toBe(true)
    runInAction(() => {
      h.settings.enabled = false
    })
    await flush()
    expect(h.state.draftMatchHistory).toEqual({})
    h.sgpApi.mockClear()
    h.loader.update(true)
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
  })

  it('bounds queue waiting to 30 seconds and allows retry without accepting a timed-out response', async () => {
    const h = harness()
    h.queueKeeper.setConcurrency('match-history', 1)
    const blocker = deferred<void>()
    const task = h.queueKeeper.add('match-history', 'busy', () => blocker.promise)
    h.loader.watch()
    await vi.advanceTimersByTimeAsync(30_001)
    expect(h.sgpApi).not.toHaveBeenCalled()
    expect(
      Object.values(h.state.draftMatchHistoryLoadingState).every((status) => status === 'error')
    ).toBe(true)
    blocker.resolve()
    await task
    await flush()
    const late = deferred<any>()
    h.sgpApi.mockImplementation(() => late.promise)
    h.loader.update(true)
    await flush()
    await vi.advanceTimersByTimeAsync(30_001)
    late.resolve({ data: { games: [{ json: { gameId: 99, queueId: 710 } }] } })
    await flush()
    expect(h.state.draftMatchHistory).toEqual({})
    h.sgpApi.mockResolvedValue({ data: { games: [] } })
    h.loader.update(true)
    await flush()
    expect(
      Object.values(h.state.draftMatchHistoryLoadingState).every((status) => status === 'loaded')
    ).toBe(true)
  })

  it('pages LCU in groups of 20, preserves partial results on failure and retries only the failed player', async () => {
    const h = harness('lcu')
    h.lcuApi.mockImplementation((id, start) => {
      if (id !== 'player-5') return Promise.resolve({ data: { games: { games: [] } } })
      if (start === 20) return Promise.reject(new Error('network'))
      return Promise.resolve({
        data: {
          games: {
            games: Array.from({ length: 20 }, (_, i) => ({
              gameId: i + 1,
              queueId: i === 0 ? 710 : 450
            }))
          }
        }
      })
    })
    h.loader.watch()
    await flush()
    expect(h.state.draftMatchHistory['player-5']).toMatchObject({
      source: 'lcu',
      scannedCount: 20,
      scanLimit: 200,
      data: [{ gameId: 1 }]
    })
    expect(h.state.draftMatchHistoryLoadingState['player-5']).toBe('error')
    expect(
      h.lcuApi.mock.calls.filter((c) => c[0] === 'player-5').map((c) => c.slice(1, 3))
    ).toEqual([
      [0, 19],
      [20, 39]
    ])
    expect(
      h.sendEvent.mock.calls.some(
        (c) => c[1] === 'draft-match-history-loaded' && c[2] === 'player-5'
      )
    ).toBe(true)
    h.lcuApi.mockClear()
    h.lcuApi.mockResolvedValue({ data: { games: { games: [] } } })
    h.loader.update(true)
    await flush()
    expect(h.lcuApi).toHaveBeenCalledTimes(1)
    expect(h.lcuApi.mock.calls[0][0]).toBe('player-5')
  })

  it('stops LCU scanning after 200 records and never takes an unrelated queue as the player pool', async () => {
    const h = harness('lcu')
    h.lcuApi.mockImplementation((_id, start) =>
      Promise.resolve({
        data: {
          games: {
            games: Array.from({ length: 20 }, (_, i) => ({ gameId: start + i + 1, queueId: 450 }))
          }
        }
      })
    )
    h.loader.watch()
    await flush()
    expect(h.lcuApi.mock.calls.filter((c) => c[0] === 'player-5')).toHaveLength(10)
    expect(h.state.draftMatchHistory['player-5']).toMatchObject({ scannedCount: 200, data: [] })
  })

  it('continues within the LCU scan budget when early mode records are unusable for the hero pool', async () => {
    const h = harness('lcu')
    h.lcuApi.mockImplementation((id, start) =>
      Promise.resolve({
        data: {
          games: {
            games:
              id !== 'player-5' || start >= 80
                ? []
                : Array.from({ length: 20 }, (_, index) => ({
                    gameId: start + index + 1,
                    queueId: 710,
                    mapId: 11,
                    gameMode: 'CLASSIC',
                    gameCreation: Date.now() - 86_400_000,
                    gameDuration: start < 60 ? 180 : 1800,
                    endOfGameResult: start < 60 ? 'Remake' : 'GameComplete',
                    participantIdentities: [{ participantId: 1, player: { puuid: id } }],
                    participants: [{ participantId: 1, championId: 103, stats: { win: true } }]
                  }))
          }
        }
      })
    )
    h.loader.watch()
    await flush()
    expect(h.state.draftMatchHistory['player-5'].data.some((row) => row.gameId === 61)).toBe(true)
    expect(h.state.draftMatchHistory['player-5'].scannedCount).toBe(80)
    expect(h.state.draftMatchHistoryLoadingState['player-5']).toBe('loaded')
  })

  it('resumes failed LCU pages without replacing the previously read pool with an earlier page', async () => {
    const h = harness('lcu')
    const page = (start: number) => ({
      data: {
        games: {
          games: Array.from({ length: 20 }, (_, index) => ({
            gameId: start + index + 1,
            queueId: 710
          }))
        }
      }
    })
    h.lcuApi.mockImplementation((id, start) => {
      if (id !== 'player-5') return Promise.resolve({ data: { games: { games: [] } } })
      return start === 40 ? Promise.reject(new Error('network')) : Promise.resolve(page(start))
    })
    h.loader.watch()
    await flush()
    expect(h.state.draftMatchHistory['player-5'].data).toHaveLength(40)

    h.lcuApi.mockClear()
    h.lcuApi.mockImplementation((_id, start) =>
      start === 0 ? Promise.resolve(page(0)) : Promise.reject(new Error('still unavailable'))
    )
    h.loader.update(true)
    await flush()
    expect(h.state.draftMatchHistory['player-5'].data).toHaveLength(40)
    expect(h.state.draftMatchHistory['player-5'].scannedCount).toBe(40)
    expect(h.lcuApi.mock.calls.map((call) => call.slice(1, 3))).toEqual([[40, 59]])
    expect(h.state.draftMatchHistoryLoadingState['player-5']).toBe('error')

    h.lcuApi.mockClear()
    h.lcuApi.mockImplementation((_id, start) =>
      Promise.resolve(start === 40 ? page(40) : { data: { games: { games: [] } } })
    )
    h.loader.update(true)
    await flush()
    expect(h.state.draftMatchHistory['player-5'].data).toHaveLength(60)
    expect(h.state.draftMatchHistory['player-5'].scannedCount).toBe(60)
    expect(h.lcuApi.mock.calls.map((call) => call.slice(1, 3))).toEqual([
      [40, 59],
      [60, 79]
    ])
    expect(h.state.draftMatchHistoryLoadingState['player-5']).toBe('loaded')
  })

  it('preserves conflicting evidence from a repeated LCU page without requesting more pages', async () => {
    // Load the actual renderer parser through Vitest without adding renderer aliases to main TS.
    const { readPlayerHistory } = await vi.importActual<{
      readPlayerHistory: (
        puuid: string,
        history: OngoingGameMainContext['state']['draftMatchHistory'][string]['data'],
        now: number
      ) => unknown
    }>('@renderer-shared/components/ongoing-game-panel/flex-draft-advisor/model')
    const h = harness('lcu')
    const now = Date.now()
    h.lcuApi.mockImplementation((puuid, start) =>
      Promise.resolve({
        data: {
          games: {
            games:
              puuid !== 'player-5'
                ? []
                : Array.from({ length: 20 }, (_, index) => ({
                    gameId: index + 1,
                    queueId: 710,
                    mapId: 11,
                    gameMode: 'CLASSIC',
                    gameCreation: now - (index + 1) * 1000,
                    gameDuration: 1800,
                    participantIdentities: [{ participantId: 1, player: { puuid } }],
                    participants: [
                      {
                        participantId: 1,
                        championId: start === 20 && index === 0 ? 105 : 13,
                        stats: { win: true }
                      }
                    ]
                  }))
          }
        }
      })
    )
    h.loader.watch()
    await flush()
    const history = readPlayerHistory('player-5', h.state.draftMatchHistory['player-5'].data, now)
    expect(history).toMatchObject({
      games: 19,
      champions: [{ championId: 13, games: 19, wins: 19 }]
    })
    expect(h.state.draftMatchHistory['player-5'].scannedCount).toBe(40)
    expect(
      h.lcuApi.mock.calls.filter((call) => call[0] === 'player-5').map((call) => call.slice(1, 3))
    ).toEqual([
      [0, 19],
      [20, 39]
    ])
    expect(h.state.draftMatchHistoryLoadingState['player-5']).toBe('loaded')
  })

  it('keeps solo queue rows of an LCU scan as supplement evidence for a team mode', async () => {
    const h = harness('lcu')
    h.lcuApi.mockImplementation((id, start) =>
      Promise.resolve({
        data: {
          games: {
            games:
              id !== 'player-5' || start > 0
                ? []
                : [
                    { gameId: 1, queueId: 710 },
                    { gameId: 2, queueId: 420 },
                    { gameId: 3, queueId: 440 },
                    { gameId: 4, queueId: 700 }
                  ]
          }
        }
      })
    )
    h.loader.watch()
    await flush()
    // Flex and Clash games are not evidence for premade five; how much a solo queue game
    // counts, and whether it is needed at all, is decided where the pool is read.
    expect(h.state.draftMatchHistory['player-5'].data.map((row) => row.gameId)).toEqual([1, 2])
  })

  it('asks SGP for solo queue only when the mode itself has fewer than twenty games', async () => {
    const h = harness()
    const day = 86_400_000
    const rows = (queueId: number, count: number, offset = 0, ageInDays = 1) => ({
      data: {
        games: Array.from({ length: count }, (_, i) => ({
          json: {
            gameId: offset + i + 1,
            queueId,
            mapId: 11,
            gameMode: 'CLASSIC',
            gameCreation: Date.now() - ageInDays * day,
            gameDuration: 1800,
            participants: [5, 6, 7].map((id) => ({
              puuid: 'player-' + id,
              championId: id,
              win: true
            })),
            endOfGameResult: 'GameComplete'
          }
        }))
      }
    })
    h.sgpApi.mockImplementation((puuid, options) => {
      if (options.tag !== 'q_710')
        // An answer may hold games of other queues; only the queue asked for is kept.
        return Promise.resolve({
          data: { games: [...rows(420, 3, 1000).data.games, ...rows(440, 2, 2000).data.games] }
        })
      if (puuid === 'player-5') return Promise.resolve(rows(710, 20))
      if (puuid === 'player-6') return Promise.resolve(rows(710, 19))
      // Twenty-two games on record, but only four of them recent enough to count.
      if (puuid === 'player-7')
        return Promise.resolve({
          data: { games: [...rows(710, 4).data.games, ...rows(710, 18, 100, 120).data.games] }
        })
      return Promise.resolve(rows(710, 0))
    })
    h.loader.watch()
    await flush()
    const tags = (puuid: string) =>
      h.sgpApi.mock.calls.filter((call) => call[0] === puuid).map((call) => call[1].tag)
    expect(tags('player-5')).toEqual(['q_710'])
    expect(tags('player-6')).toEqual(['q_710', 'q_420'])
    expect(tags('player-7')).toEqual(['q_710', 'q_420'])
    expect(h.state.draftMatchHistory['player-7']).toMatchObject({ scannedCount: 27, scanLimit: 80 })
    expect(h.state.draftMatchHistory['player-5']).toMatchObject({
      scannedCount: 20,
      scanLimit: 50
    })
    expect(h.state.draftMatchHistory['player-5'].data).toHaveLength(20)
    expect(h.state.draftMatchHistory['player-6']).toMatchObject({
      scannedCount: 24,
      scanLimit: 80
    })
    expect(
      h.state.draftMatchHistory['player-6'].data.map(
        (row) => (row.data as { json: { queueId: number } }).json.queueId
      )
    ).toEqual([...Array(19).fill(710), 420, 420, 420])
    expect(h.state.draftMatchHistoryLoadingState['player-6']).toBe('loaded')
  })

  it.each([710, 700])(
    'counts distinct usable games of the requested player before supplementing %i',
    async (queueId) => {
      const h = harness()
      runInAction(() => {
        h.data.gameflow.session.gameData.queue.id = queueId
        h.data.champSelect.session.queueId = queueId
      })
      h.sgpApi.mockImplementation(async (puuid: string, { tag }) => {
        const game = (gameId: number, change = {}, endOfGameResult = 'GameComplete') => ({
          json: {
            gameId,
            endOfGameResult,
            queueId: tag === 'q_420' ? 420 : queueId,
            gameCreation: Date.now() - 60_000,
            gameDuration: 1800,
            mapId: 11,
            gameMode: 'CLASSIC',
            participants: [{ puuid, championId: 105, win: true, ...change }]
          }
        })
        if (tag === 'q_420') return { data: { games: [game(100)] } }
        const games = Array.from({ length: 19 }, (_, i) => game(i + 1))
        switch (puuid) {
          case 'player-0':
            games.push(game(19))
            break
          case 'player-1':
            games.push(game(20, { win: undefined }))
            break
          case 'player-2':
            games.push(game(20, { puuid: 'someone-else' }))
            break
          case 'player-3':
            games.push(game(20, { gameEndedInEarlySurrender: true }))
            break
          case 'player-4':
            games.push(game(20), game(20, { win: false }))
            break
          case 'player-5':
            games.push(game(20, { championId: 0 }))
            break
          case 'player-6': {
            const early = game(20)
            const teammate = {
              puuid: 'other',
              championId: 86,
              win: false,
              gameEndedInEarlySurrender: true
            }
            early.json.participants.push(teammate)
            games.push(early)
            break
          }
          case 'player-7':
            games.push(game(20, {}, 'REMAKE'))
            break
          default:
            games.push(game(20), game(20))
        }
        return { data: { games } }
      })
      h.loader.watch()
      await flush()
      const supplemented = h.sgpApi.mock.calls
        .filter(([, options]) => options.tag === 'q_420')
        .map(([id]) => id)
      expect(supplemented.sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => 'player-' + i))
      expect(h.state.draftMatchHistory['player-0'].data.at(-1)?.gameId).toBe(100)
    }
  )
})

describe('anonymous ranked drafts: only the local player’s own history', () => {
  function anonymous(queueId: 420 | 440, source: 'sgp' | 'lcu' = 'sgp') {
    const h = harness(source)
    runInAction(() => {
      h.data.gameflow.session.gameData.queue.id = queueId
      h.data.champSelect.session.queueId = queueId
      h.data.summoner.me.puuid = 'player-2'
      h.data.champSelect.session.localPlayerCellId = 2
      for (const member of [
        ...h.data.champSelect.session.myTeam,
        ...h.data.champSelect.session.theirTeam
      ]) {
        const opponent = member.cellId >= 5
        if (!opponent && (queueId === 440 || member.cellId === 2)) continue
        member.puuid = ''
        member.gameName = ''
        member.nameVisibilityType = 'HIDDEN'
        member.obfuscatedPuuid = `obfuscated-${member.cellId}`
      }
    })
    return h
  }

  it.each([420, 440] as const)(
    'reads both ranked queues of the local player and nobody else in queue %s',
    async (queueId) => {
      const h = anonymous(queueId)
      h.sgpApi.mockImplementation((_puuid, options) =>
        Promise.resolve({
          data: {
            games: [
              {
                json: {
                  gameId: options.tag === 'q_420' ? 1 : 2,
                  queueId: Number(options.tag.slice(2))
                }
              }
            ]
          }
        })
      )
      h.loader.watch()
      await flush()
      expect(h.sgpApi.mock.calls.map((call) => [call[0], call[1].tag, call[1].count])).toEqual([
        ['player-2', `q_${queueId}`, 50],
        ['player-2', `q_${queueId === 420 ? 440 : 420}`, 50]
      ])
      expect(Object.keys(h.state.draftMatchHistory)).toEqual(['player-2'])
      expect(h.state.draftMatchHistory['player-2']).toMatchObject({
        source: 'sgp',
        queueId,
        scannedCount: 2,
        scanLimit: 100
      })
      expect(h.state.draftMatchHistory['player-2'].data).toHaveLength(2)
      expect(h.state.draftMatchHistoryLoadingState).toEqual({ 'player-2': 'loaded' })
      // Not one request named a hidden player, in any form.
      expect(JSON.stringify(h.sgpApi.mock.calls.map((call) => call[0]))).not.toContain('obfuscated')
      expect(h.lcuApi).not.toHaveBeenCalled()
    }
  )

  it('reads the own history even before the client lists the other side', async () => {
    const h = anonymous(420)
    runInAction(() => {
      h.data.champSelect.session.theirTeam = []
    })
    h.loader.watch()
    await flush()
    expect(h.sgpApi.mock.calls.map((call) => call[0])).toEqual(['player-2', 'player-2'])
  })

  it('does not read the teammates either, although flex shows who they are', async () => {
    const h = anonymous(440)
    h.loader.watch()
    await flush()
    expect(h.data.champSelect.session.myTeam[0].puuid).toBe('player-0')
    expect(new Set(h.sgpApi.mock.calls.map((call) => call[0]))).toEqual(new Set(['player-2']))
  })

  it('keeps both ranked queues of an LCU scan and nothing else', async () => {
    const h = anonymous(420, 'lcu')
    h.lcuApi.mockImplementation((_id, start) =>
      Promise.resolve({
        data: {
          games: {
            games:
              start > 0
                ? []
                : [420, 440, 450, 710, 400, 420].map((queueId, index) => ({
                    gameId: index + 1,
                    queueId
                  }))
          }
        }
      })
    )
    h.loader.watch()
    await flush()
    expect(h.lcuApi.mock.calls.map((call) => call[0])).toEqual(['player-2'])
    expect(h.state.draftMatchHistory['player-2'].data.map((row) => row.gameId)).toEqual([1, 2, 6])
    expect(h.sgpApi).not.toHaveBeenCalled()
  })

  it('waits for the local player’s own identity and seat', async () => {
    const h = anonymous(420)
    runInAction(() => {
      h.data.summoner.me.puuid = ''
    })
    h.loader.watch()
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
    runInAction(() => {
      h.data.summoner.me.puuid = 'player-2'
      h.data.champSelect.session.localPlayerCellId = 12
    })
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
    runInAction(() => {
      h.data.champSelect.session.localPlayerCellId = 2
    })
    await flush()
    expect(h.sgpApi.mock.calls.map((call) => call[0])).toEqual(['player-2', 'player-2'])
  })

  it('does not start a personal history read on someone else’s stale seat after a login switch', async () => {
    const h = anonymous(440)
    runInAction(() => {
      h.data.champSelect.session.myTeam[2].puuid = 'previous-account'
      h.links.set([{ puuid: 'also-me', sgpServerId: 'NA1' }])
    })
    h.loader.watch()
    await flush()
    expect(h.sgpApi).not.toHaveBeenCalled()
    runInAction(() => {
      h.data.champSelect.session.myTeam[2].puuid = ''
    })
    await flush()
    expect(new Set(h.sgpApi.mock.calls.map((call) => call[0]))).toEqual(
      new Set(['player-2', 'also-me'])
    )
  })

  it('starts over with the right people when the queue changes between drafts', async () => {
    const h = anonymous(420)
    h.loader.watch()
    await flush()
    expect(Object.keys(h.state.draftMatchHistory)).toEqual(['player-2'])
    h.sgpApi.mockClear()
    runInAction(() => {
      h.data.gameflow.session.gameData.queue.id = 440
      h.data.champSelect.session.queueId = 440
    })
    await flush()
    expect(h.sendEvent).toHaveBeenCalledWith('ongoing-game-main', 'draft-match-history-clear')
    expect(h.state.draftMatchHistory['player-2'].queueId).toBe(440)
    expect(h.sgpApi.mock.calls.map((call) => call[1].tag)).toEqual(['q_440', 'q_420'])
  })

  describe('the user’s own other accounts ("these are mine too")', () => {
    it.each([420, 440] as const)(
      'reads a ticked account of this server exactly like the logged-in one in queue %s',
      async (queueId) => {
        const h = anonymous(queueId)
        h.links.set([
          { puuid: 'own-b', sgpServerId: 'NA1' },
          // Ticked while logged in elsewhere: another server's account is not read here.
          { puuid: 'own-euw', sgpServerId: 'EUW1' },
          { puuid: '', sgpServerId: 'NA1' },
          { puuid: 'player-2', sgpServerId: 'NA1' }
        ])
        h.loader.watch()
        await flush()
        const other = queueId === 420 ? 440 : 420
        expect(
          h.sgpApi.mock.calls.map((call) => `${call[0]} ${call[1].tag} ${call[1].count}`).toSorted()
        ).toEqual(
          [
            `own-b q_${queueId} 50`,
            `own-b q_${other} 50`,
            `player-2 q_${queueId} 50`,
            `player-2 q_${other} 50`
          ].toSorted()
        )
        expect(Object.keys(h.state.draftMatchHistory).toSorted()).toEqual(['own-b', 'player-2'])
        expect(h.state.draftMatchHistoryLoadingState).toEqual({
          'player-2': 'loaded',
          'own-b': 'loaded'
        })
        expect(JSON.stringify(h.sgpApi.mock.calls.map((call) => call[0]))).not.toContain(
          'obfuscated'
        )
      }
    )

    it('reads nobody else as long as nothing is ticked, whatever accounts were logged in here', async () => {
      const h = anonymous(420)
      h.loader.watch()
      await flush()
      expect(new Set(h.sgpApi.mock.calls.map((call) => call[0]))).toEqual(new Set(['player-2']))
    })

    it('starts reading the moment an account is ticked and drops it the moment it is unticked', async () => {
      const h = anonymous(420)
      h.loader.watch()
      await flush()
      h.sgpApi.mockClear()
      h.sendEvent.mockClear()

      h.links.set([{ puuid: 'own-b', sgpServerId: 'NA1' }])
      await flush()
      expect(h.sgpApi.mock.calls.map((call) => call[0])).toEqual(['own-b', 'own-b'])
      // The logged-in account's own record is left as it was: nothing is read twice.
      expect(h.sendEvent).not.toHaveBeenCalledWith('ongoing-game-main', 'draft-match-history-clear')

      const pending = deferred<any>()
      h.sgpApi.mockImplementation(() => pending.promise)
      h.links.set([
        { puuid: 'own-b', sgpServerId: 'NA1' },
        { puuid: 'own-c', sgpServerId: 'NA1' }
      ])
      await flush()
      expect(h.state.draftMatchHistoryLoadingState['own-c']).toBe('loading')
      h.links.set([])
      await flush()
      expect(Object.keys(h.state.draftMatchHistory)).toEqual(['player-2'])
      expect(h.state.draftMatchHistoryLoadingState).toEqual({ 'player-2': 'loaded' })
      for (const puuid of ['own-b', 'own-c'])
        expect(h.sendEvent).toHaveBeenCalledWith(
          'ongoing-game-main',
          'draft-match-history-removed',
          puuid
        )
      // An answer that arrives after the untick is not taken.
      pending.resolve({ data: { games: [{ json: { gameId: 9, queueId: 420 } }] } })
      await flush()
      expect(Object.keys(h.state.draftMatchHistory)).toEqual(['player-2'])
    })

    it('leaves alone a ticked account that somebody is playing in this very champion select', async () => {
      const h = anonymous(440)
      h.links.set([{ puuid: 'player-0', sgpServerId: 'NA1' }])
      h.loader.watch()
      await flush()
      expect(new Set(h.sgpApi.mock.calls.map((call) => call[0]))).toEqual(new Set(['player-2']))
    })

    it('reads no other account while the server is not known', async () => {
      const h = anonymous(420)
      runInAction(() => {
        h.token.availability.sgpServerId = ''
      })
      h.links.set([{ puuid: 'own-b', sgpServerId: '' }])
      h.loader.watch()
      await flush()
      expect(new Set(h.sgpApi.mock.calls.map((call) => call[0]))).toEqual(new Set(['player-2']))
    })

    it('writes no account id and no address to the log when a history request fails', async () => {
      const h = anonymous(420)
      const ticked = '11111111-2222-3333-4444-555555555555'
      h.links.set([{ puuid: ticked, sgpServerId: 'NA1' }])
      // Every request fails the way the regional service fails: the address names the account.
      h.sgpApi.mockImplementation(async (id: string) => {
        const error = new AxiosError(
          'Request failed with status code 503',
          'ERR_BAD_RESPONSE',
          {
            method: 'get',
            url: `https://example.invalid/match-history-query/v1/products/lol/player/${id}/SUMMARY`
          } as never,
          undefined,
          { status: 503, statusText: 'Service Unavailable', data: { puuid: id } } as never
        )
        throw error
      })
      h.loader.watch()
      await flush()
      await flush()
      expect(h.state.draftMatchHistoryLoadingState).toEqual({
        'player-2': 'error',
        [ticked]: 'error'
      })
      // The lines exactly as the app's own log formatter writes them.
      const lines = h.warn.mock.calls.map((call) =>
        new LogMessageFormatter().objectsToString(...call)
      )
      expect(lines).toHaveLength(2)
      for (const line of lines) {
        expect(line).toContain('sgp')
        expect(line).toContain('queue=420')
        expect(line).toContain('503')
        expect(line).not.toContain(ticked)
        expect(line).not.toContain('player-2')
        expect(line).not.toMatch(/https?:|match-history-query|\/player\//)
      }
    })

    it('adds the ticked accounts to a five-stack draft under the mode’s own queue rules', async () => {
      const h = harness()
      h.links.set([{ puuid: 'own-b', sgpServerId: 'NA1' }])
      h.loader.watch()
      await flush()
      const calls = h.sgpApi.mock.calls.filter((call) => call[0] === 'own-b')
      // The mode itself first; solo queue only because the account has no games of the mode.
      expect(calls.map((call) => [call[1].tag, call[1].count])).toEqual([
        ['q_710', 50],
        ['q_420', 30]
      ])
      expect(Object.keys(h.state.draftMatchHistory)).toHaveLength(11)
    })
  })
})
