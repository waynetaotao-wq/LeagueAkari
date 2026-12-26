import { type RankLogGameFacts, type RankSnapshot, toAbsoluteLp } from '@shared/shards/rank-log'
import { summarizeRankLog } from '@shared/shards/rank-log/stats'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { StorageMain } from '../storage'
import { RankLogEntry } from '../storage/entities/RankLogEntry'
import { createTestDataSource, isSqliteAvailable } from '../storage/test-database'
import {
  RANK_LOG_FOLLOW_UP_DELAYS_MS,
  RANK_LOG_HISTORY_FULL_COUNT,
  RANK_LOG_HISTORY_RECENT_COUNT,
  RANK_LOG_TRACKED_GAME_TTL_MS,
  type RankLogMainContext
} from './context'
import { RankLogEntryLoader } from './entry-loader'
import { RankLogController } from './rank-log-controller'
import { RankLogSettings, RankLogState } from './state'

const START = 1_700_000_000_000
const MINUTE = 60_000
const cleanups: Array<() => unknown> = []

const rank = (values: Partial<RankSnapshot> = {}): RankSnapshot => {
  const base = {
    queueType: 'RANKED_SOLO_5x5' as const,
    tier: 'GOLD',
    division: 'II',
    leaguePoints: 40,
    wins: 10,
    losses: 8,
    provisional: false,
    ...values
  }
  return {
    ...base,
    absoluteLp: base.provisional ? null : toAbsoluteLp(base.tier, base.division, base.leaguePoints)
  }
}

const game = (gameId: number, gameEnd: number, values: Partial<RankLogGameFacts> = {}) => ({
  gameId,
  queueType: 'RANKED_SOLO_5x5' as const,
  gameCreation: gameEnd - 30 * MINUTE,
  gameEnd,
  gameDuration: 1700,
  championId: 103,
  position: 'MIDDLE',
  win: true,
  remake: false,
  kills: 5,
  deaths: 3,
  assists: 8,
  cs: 190,
  ...values
})

const session = (gameId: number, queueId = 420, puuid = 'self') => ({
  gameData: {
    gameId,
    isCustomGame: false,
    queue: { id: queueId },
    teamOne: [{ puuid }],
    teamTwo: [{ puuid: 'enemy' }]
  }
})

const LP_NOTIFICATION_URI = '/lol-ranked/v1/current-lp-change-notification'

/** The client's notification about one game: its point change and the rank after it. Made-up values. */
const lpNotice = (
  gameId: number,
  { delta, ...after }: Partial<RankSnapshot> & { delta: number }
) => {
  const standing = rank(after)
  return {
    data: {
      gameId,
      queueType: standing.queueType as string,
      leaguePointsDelta: delta,
      tier: standing.tier,
      division: standing.division,
      leaguePoints: standing.leaguePoints,
      wins: standing.wins,
      losses: standing.losses,
      provisionalGamesRemaining: standing.provisional ? 2 : 0,
      changeReason: 'GAME',
      notifyReason: 'LEAGUE_POINTS_UPDATE',
      winStreak: 0,
      wasAfkOrLeaver: false
    }
  }
}

async function createHarness() {
  const dataSource = await createTestDataSource()
  cleanups.push(() => dataSource.destroy())

  const client = observable({
    puuid: 'self' as string | null,
    connected: true,
    sgpServerId: 'NA1',
    isTokenReady: true,
    phase: null as string | null,
    session: null as unknown
  })
  const remote = {
    snapshots: [rank()] as RankSnapshot[],
    history: [] as RankLogGameFacts[],
    isHistoryAvailable: true,
    isRankReadable: true,
    isHistoryReadable: true
  }
  const clock = { now: START }
  const listeners = new Map<string, (event: unknown) => void>()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const settings = new RankLogSettings()
  const state = new RankLogState()
  state.setAvailable(true)

  const context = {
    namespace: 'rank-log-main',
    logger,
    ipc: {},
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    },
    leagueClient: {
      state: {
        get isConnected() {
          return client.connected
        }
      },
      data: {
        summoner: {
          get me() {
            return client.puuid ? { puuid: client.puuid } : null
          }
        },
        gameflow: {
          get phase() {
            return client.phase
          },
          get session() {
            return client.session
          }
        }
      },
      events: {
        on: (uri: string, listener: (event: unknown) => void) => {
          listeners.set(uri, listener)
          return () => listeners.delete(uri)
        }
      }
    },
    sgp: {
      state: {
        get isTokenReady() {
          return client.isTokenReady
        },
        get availability() {
          return { sgpServerId: client.puuid ? client.sgpServerId : '' }
        }
      }
    },
    storage: { dataSource } as unknown as StorageMain,
    settings,
    state
  } as unknown as RankLogMainContext

  const loadSnapshots = vi.fn(async () => {
    if (!remote.isRankReadable) throw new Error('client is not connected')
    return remote.snapshots
  })
  const loadHistory = vi.fn(async (_owner: unknown, count: number) => {
    if (!remote.isHistoryReadable) throw new Error('history request failed')
    return remote.history.slice(0, count)
  })
  const entryLoader = new RankLogEntryLoader(context.storage)
  const createController = () => {
    const controller = new RankLogController(
      context,
      entryLoader,
      { loadSnapshots, loadHistory, canLoadHistory: () => remote.isHistoryAvailable },
      () => clock.now
    )
    cleanups.push(() => controller.dispose())
    return controller
  }

  const rows = (puuid = 'self') =>
    dataSource.manager.find(RankLogEntry, { where: { puuid }, order: { id: 'ASC' } })
  const gameRow = async (gameId: number) =>
    (await dataSource.manager.findOneBy(RankLogEntry, { gameId, puuid: 'self' }))!

  return {
    dataSource,
    client,
    remote,
    clock,
    listeners,
    logger,
    settings,
    state,
    entryLoader,
    loadSnapshots,
    loadHistory,
    controller: createController(),
    createController,
    rows,
    gameRow,
    /** Plays one tracked ranked game to its end on this client. */
    play(controller: RankLogController, gameId: number, queueId = 420) {
      controller.trackGameflow('InProgress', session(gameId, queueId))
      controller.trackGameflow('EndOfGame', session(gameId, queueId))
    },
    /** The client pushes an LP change notification; needs a controller that is watching. */
    notify(event: unknown) {
      listeners.get(LP_NOTIFICATION_URI)!(event)
    }
  }
}

type Harness = Awaited<ReturnType<typeof createHarness>>

/**
 * A harness that listens to the client like the running program, with its first reading taken.
 * @param initial the rank of that first reading, where the default does not fit
 */
async function watching(initial: Partial<RankSnapshot> = {}) {
  const harness = await createHarness()
  harness.remote.snapshots = [rank(initial)]
  await harness.controller.sync()
  harness.controller.watch()
  await harness.controller.observe()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  return harness
}

/**
 * Two watched games are over, and match history has both as wins, before the first change is
 * read (a win worth 20 points): neither the readings nor history can tell whose it is, so it is
 * stored without a game.
 */
async function twoFinishedGames(h: Harness, first: number, second: number) {
  h.clock.now += 25 * MINUTE
  h.play(h.controller, first)
  h.clock.now += 30 * MINUTE
  h.play(h.controller, second)
  h.clock.now += 5 * MINUTE
  h.remote.history = [game(second, START + 54 * MINUTE), game(first, START + 24 * MINUTE)]
  h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
  await h.controller.observe()
}

const unidentified = async (h: Harness) =>
  (await h.rows()).filter((row) => row.kind === 'game' && row.gameId === null)

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe.skipIf(!isSqliteAvailable)('RankLogController', () => {
  describe('first contact', () => {
    it('records a starting point and refills the ranked games already in history', async () => {
      const harness = await createHarness()
      harness.remote.snapshots = [
        rank(),
        rank({ queueType: 'RANKED_FLEX_SR', provisional: true, wins: 2, losses: 1 })
      ]
      harness.remote.history = [
        game(12, START - 60 * MINUTE, { win: false }),
        game(11, START - 120 * MINUTE)
      ]

      await expect(harness.controller.sync()).resolves.toEqual({
        result: 'ok',
        historyLoaded: true
      })

      const rows = await harness.rows()
      expect(rows.map((row) => [row.kind, row.queueType, row.gameId])).toEqual([
        ['game', 'RANKED_SOLO_5x5', 12],
        ['game', 'RANKED_SOLO_5x5', 11],
        ['baseline', 'RANKED_SOLO_5x5', null],
        ['baseline', 'RANKED_FLEX_SR', null]
      ])
      expect(rows[0]).toMatchObject({
        occurredAt: START - 60 * MINUTE,
        observedAt: null,
        win: false,
        championId: 103,
        lpDelta: null,
        tier: null
      })
      expect(rows[2]).toMatchObject({
        occurredAt: START,
        observedAt: START,
        tier: 'GOLD',
        division: 'II',
        leaguePoints: 40,
        absoluteLp: 1440,
        wins: 10,
        losses: 8,
        lpDelta: null
      })
      expect(rows[3]).toMatchObject({
        tier: 'GOLD',
        provisional: true,
        absoluteLp: null,
        wins: 2,
        losses: 1
      })
      expect(harness.loadHistory).toHaveBeenCalledWith(
        { puuid: 'self', sgpServerId: 'NA1' },
        RANK_LOG_HISTORY_FULL_COUNT
      )
      expect(harness.state.revision).toBeGreaterThan(0)
      expect(harness.state.lastSyncedAt).toBe(START)
      expect(harness.state.syncing).toBe(false)
    })

    it('writes nothing new when nothing changed', async () => {
      const harness = await createHarness()
      harness.remote.history = [game(11, START - 120 * MINUTE)]
      await harness.controller.sync()
      const revision = harness.state.revision

      harness.clock.now += 5 * MINUTE
      await harness.controller.sync()
      await harness.controller.observe()

      expect(await harness.rows()).toHaveLength(2)
      expect(harness.state.revision).toBe(revision)
    })

    it('never ties a game from before the starting point to a later change', async () => {
      const harness = await createHarness()
      harness.remote.history = [game(11, START - 120 * MINUTE)]
      await harness.controller.sync()

      harness.clock.now += 40 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()

      expect(await harness.gameRow(11)).toMatchObject({ observedAt: null, lpDelta: null })
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        win: true,
        lpDelta: 21
      })
    })

    it('counts a game once when the first reading fell between its end and the rank update', async () => {
      const harness = await createHarness()
      // 这一局在程序启动前两分钟结束，客户端这时显示的还是旧段位。
      harness.remote.history = [game(13, START - 2 * MINUTE)]
      await harness.controller.sync()
      harness.clock.now += 10_000
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await harness.controller.observe()
      harness.clock.now += 60 * MINUTE
      await harness.controller.sync()

      // 这一局结束在起点之前，变化认不到它头上；但统计里它只能算一局。
      expect(await harness.gameRow(13)).toMatchObject({ observedAt: null, lpDelta: null })
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        win: true,
        lpDelta: 21
      })
      const summary = summarizeRankLog(
        await harness.entryLoader.query({ puuid: 'self', sgpServerId: 'NA1' }),
        { queueType: 'RANKED_SOLO_5x5', now: harness.clock.now, timezoneOffsetMinutes: 0 }
      )
      expect(summary.total).toMatchObject({ games: 1, wins: 1, losses: 0 })
      expect(summary.streak).toEqual({ win: true, length: 1 })
    })
  })

  describe('a game played with the program running', () => {
    it('ties the rank change to the game it watched, then fills in the match details', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      harness.play(harness.controller, 501)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 62 })]
      await harness.controller.observe()

      expect(await harness.gameRow(501)).toMatchObject({
        kind: 'game',
        queueType: 'RANKED_SOLO_5x5',
        win: true,
        lpDelta: 22,
        tier: 'GOLD',
        division: 'II',
        leaguePoints: 62,
        absoluteLp: 1462,
        wins: 11,
        losses: 8,
        observedAt: START + 30 * MINUTE,
        championId: null
      })

      harness.remote.history = [game(501, START + 29 * MINUTE, { championId: 238, kills: 11 })]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      const rows = await harness.rows()
      expect(rows.filter((row) => row.kind === 'game')).toHaveLength(1)
      expect(await harness.gameRow(501)).toMatchObject({
        occurredAt: START + 29 * MINUTE,
        championId: 238,
        kills: 11,
        win: true,
        lpDelta: 22,
        absoluteLp: 1462
      })
    })

    it('finds the same row when history arrives before the rank changes', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      harness.play(harness.controller, 502)
      harness.clock.now += 30 * MINUTE
      harness.remote.history = [game(502, START + 29 * MINUTE, { win: false })]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)
      expect(await harness.gameRow(502)).toMatchObject({ observedAt: null, win: false })

      harness.clock.now += MINUTE
      harness.remote.snapshots = [rank({ division: 'III', leaguePoints: 81, losses: 9 })]
      await harness.controller.observe()

      expect(await harness.gameRow(502)).toMatchObject({
        win: false,
        lpDelta: -59,
        division: 'III',
        leaguePoints: 81,
        observedAt: START + 31 * MINUTE,
        championId: 103
      })
      expect((await harness.rows()).filter((row) => row.kind === 'game')).toHaveLength(1)
    })

    it('keeps the result but no points during placements', async () => {
      const harness = await createHarness()
      harness.remote.snapshots = [rank({ provisional: true, wins: 1, losses: 1 })]
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      harness.play(harness.controller, 503)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ provisional: true, wins: 2, losses: 1 })]
      await harness.controller.observe()

      expect(await harness.gameRow(503)).toMatchObject({
        win: true,
        lpDelta: null,
        absoluteLp: null,
        provisional: true,
        tier: 'GOLD'
      })
    })

    it('keeps solo and flex games apart', async () => {
      const harness = await createHarness()
      harness.remote.snapshots = [rank(), rank({ queueType: 'RANKED_FLEX_SR', tier: 'SILVER' })]
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      harness.play(harness.controller, 504, 440)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [
        rank(),
        rank({ queueType: 'RANKED_FLEX_SR', tier: 'SILVER', losses: 9, leaguePoints: 22 })
      ]
      await harness.controller.observe()

      expect(await harness.gameRow(504)).toMatchObject({
        queueType: 'RANKED_FLEX_SR',
        win: false,
        lpDelta: -18,
        tier: 'SILVER'
      })
    })

    it('does not hand a change to a game that is still running', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.controller.trackGameflow('InProgress', session(505))

      harness.clock.now += 10 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()

      expect(await harness.gameRow(505)).toBeNull()
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        lpDelta: 20
      })
    })

    it('treats a reconnect as the same unfinished game', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.controller.trackGameflow('InProgress', session(506))
      harness.controller.trackGameflow('None', null)
      harness.controller.trackGameflow('Reconnect', session(506))

      harness.clock.now += 10 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()
      expect(await harness.gameRow(506)).toBeNull()

      harness.controller.trackGameflow('EndOfGame', session(506))
      harness.clock.now += 20 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, losses: 9, leaguePoints: 40 })]
      await harness.controller.observe()
      expect(await harness.gameRow(506)).toMatchObject({ win: false, lpDelta: -20 })
    })

    it.each([
      ['a normal game', session(507, 430)],
      ['a game somebody else is playing', session(507, 420, 'stranger')],
      ['a session without a game', null]
    ])('does not track %s', async (_, gameSession) => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.controller.trackGameflow('InProgress', gameSession)
      harness.controller.trackGameflow('EndOfGame', gameSession)

      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()

      expect(await harness.gameRow(507)).toBeNull()
      expect(harness.loadSnapshots).toHaveBeenCalledTimes(2)
    })

    it('does not guess between two finished games and lets history settle the first change', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.clock.now += 25 * MINUTE
      harness.play(harness.controller, 508)
      harness.clock.now += 30 * MINUTE
      harness.play(harness.controller, 509)

      // 两局都打完了才等到第一次变化：说不准是哪一局的，谁也不认。
      harness.clock.now += 5 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await harness.controller.observe()
      expect(await harness.gameRow(508)).toBeNull()
      expect(await harness.gameRow(509)).toBeNull()
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        win: true,
        lpDelta: 20
      })

      // 变化按对局先后到来，接下来这一次只可能是后一局的。
      harness.clock.now += MINUTE
      harness.remote.snapshots = [rank({ wins: 11, losses: 9, leaguePoints: 41 })]
      await harness.controller.observe()
      expect(await harness.gameRow(509)).toMatchObject({ win: false, lpDelta: -19 })
      expect(await harness.gameRow(508)).toBeNull()

      // 战绩读到以后，没认出来的那次变化归到前一局。
      harness.remote.history = [
        game(509, START + 54 * MINUTE, { win: false }),
        game(508, START + 24 * MINUTE)
      ]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)
      expect(await harness.gameRow(508)).toMatchObject({ win: true, lpDelta: 20 })
      expect(await harness.gameRow(509)).toMatchObject({ win: false, lpDelta: -19 })
      expect((await harness.rows()).filter((row) => row.kind === 'game')).toHaveLength(2)
    })

    it.each([true, false])(
      'never gives the second late change to game three (second win=%s)',
      async (middleWin) => {
        const h = await createHarness()
        await h.controller.sync()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const results = [true, middleWin, true]
        const history = results.map((win, i) => {
          h.clock.now += 30 * MINUTE
          h.play(h.controller, 520 + i)
          return game(520 + i, h.clock.now - 1000, { win })
        })
        h.remote.isHistoryAvailable = false
        const second = middleWin
          ? { wins: 12, losses: 8, leaguePoints: 81 }
          : { wins: 11, losses: 9, leaguePoints: 40 }
        for (const changes of [{ wins: 11, leaguePoints: 59 }, second]) {
          h.clock.now += MINUTE
          h.remote.snapshots = [rank(changes)]
          await h.controller.observe()
        }
        expect(await h.gameRow(522)).toBeNull()
        expect(
          (await h.rows()).filter((row) => row.kind === 'game' && row.gameId === null)
        ).toHaveLength(2)
        h.remote.isHistoryAvailable = true
        h.remote.history = history.toReversed()
        h.clock.now += MINUTE
        h.remote.snapshots = [
          rank({ ...second, wins: second.wins + 1, leaguePoints: second.leaguePoints + 15 })
        ]
        await h.controller.sync()
        await h.controller.sync()
        expect((await h.rows()).filter((row) => row.kind === 'game')).toHaveLength(3)
        expect(await h.gameRow(520)).toMatchObject({ lpDelta: 19 })
        expect(await h.gameRow(521)).toMatchObject({ lpDelta: middleWin ? 22 : -19 })
        expect(await h.gameRow(522)).toMatchObject({ lpDelta: 15 })
      }
    )

    it('does not give a partial last page of three watched games the first change', async () => {
      const h = await createHarness()
      await h.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      for (let i = 1; i <= 3; i++) {
        h.clock.now += 30 * MINUTE
        h.play(h.controller, 530 + i)
      }
      h.remote.history = [game(533, h.clock.now - 1000)]
      h.clock.now += MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.sync()
      await h.controller.sync()
      expect(await h.gameRow(533)).toMatchObject({ lpDelta: null })
      expect((await h.rows()).find((r) => r.kind === 'game' && r.gameId === null)).toMatchObject({
        lpDelta: 21
      })
      h.remote.history.push(
        game(532, START + 59 * MINUTE, { remake: true }),
        game(531, START + 29 * MINUTE)
      )
      h.remote.snapshots = [rank({ wins: 12, leaguePoints: 78 })]
      h.clock.now += MINUTE
      await h.controller.sync()
      expect(await h.gameRow(531)).toMatchObject({ lpDelta: 21 })
      expect(await h.gameRow(532)).toMatchObject({ remake: true, lpDelta: null })
      expect(await h.gameRow(533)).toMatchObject({ lpDelta: 17 })
    })

    it('keeps the unresolved candidates across a restart when only the last of three games is visible', async () => {
      const h = await createHarness()
      await h.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      for (let i = 0; i < 3; i++) {
        h.clock.now += 30 * MINUTE
        h.play(h.controller, 570 + i)
      }
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 59 })]
      h.remote.history = [game(572, h.clock.now - 1000)]
      await h.controller.sync()
      expect((await h.gameRow(572)).lpDelta).toBeNull()
      const pending = await h.entryLoader.query({ puuid: 'self', sgpServerId: 'NA1' })
      expect(pending.some((entry) => 'pendingGames' in entry)).toBe(false)
      h.controller.dispose()
      const restarted = h.createController()
      await restarted.sync()
      expect((await h.gameRow(572)).lpDelta).toBeNull()
      h.remote.history.push(
        game(571, START + 59 * MINUTE, { remake: true }),
        game(570, START + 29 * MINUTE)
      )
      h.remote.snapshots = [rank({ wins: 12, leaguePoints: 80 })]
      h.clock.now += MINUTE
      await restarted.sync()
      expect((await h.gameRow(570)).lpDelta).toBe(19)
      expect((await h.gameRow(571)).lpDelta).toBeNull()
      expect((await h.gameRow(572)).lpDelta).toBe(21)
      const rows = await h.entryLoader.query({ puuid: 'self', sgpServerId: 'NA1' })
      const summary = summarizeRankLog(rows, { queueType: 'RANKED_SOLO_5x5', now: h.clock.now })
      expect(summary.total).toMatchObject({ games: 2, wins: 2, lpDelta: 40 })
    })

    it('recovers a run of same-result changes after restarting with the history service back', async () => {
      const h = await createHarness()
      await h.controller.sync()
      h.remote.isHistoryAvailable = false
      h.clock.now += 95 * MINUTE
      for (const wins of [11, 12, 13]) {
        h.remote.snapshots = [rank({ wins, leaguePoints: 40 + (wins - 10) * (wins - 3) })]
        h.clock.now += MINUTE
        await h.controller.observe()
      }
      h.remote.isHistoryAvailable = true
      h.remote.history = [
        game(543, START + 90 * MINUTE),
        game(541, START + 30 * MINUTE),
        game(542, START + 60 * MINUTE)
      ]
      const fresh = h.createController()
      await fresh.sync()
      await fresh.sync()
      expect(
        (await h.rows())
          .filter((r) => r.kind === 'game')
          .sort((a, b) => a.occurredAt - b.occurredAt)
          .map((r) => [r.gameId, r.lpDelta])
      ).toEqual([
        [541, 8],
        [542, 10],
        [543, 12]
      ])
    })

    it('does not mistake three consecutive long games for separate sessions on a partial response', async () => {
      const h = await createHarness()
      await h.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      for (let i = 0; i < 3; i++) {
        h.clock.now += 50 * MINUTE
        h.play(h.controller, 600 + i)
      }
      h.remote.history = [game(602, h.clock.now - 1000, { gameCreation: START + 101 * MINUTE })]
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.sync()
      expect(await h.gameRow(602)).toMatchObject({ lpDelta: null })
    })

    it.each([
      ['WLL', 'first'],
      ['LWW', 'first'],
      ['WLLW', 'last'],
      ['WRLL', 'partial'],
      ['LLLW', 'partial'],
      ['RWWW', 'last'],
      ['LWWL', 'first'],
      ['WWWLW', 'events']
    ])(
      'attributes late readings in order for %s with history available %s',
      async (pattern, timing) => {
        const h = await createHarness()
        await h.controller.sync()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const facts = Array.from(pattern, (result, i) => {
          h.clock.now += (result === 'R' ? 4 : 50) * MINUTE
          h.play(h.controller, 620 + i)
          return game(620 + i, h.clock.now - 1000, { win: result === 'W', remake: result === 'R' })
        })
        const counted = facts.filter((f) => !f.remake)
        let wins = 10,
          losses = 8,
          leaguePoints = 40
        const changes = counted.map((f, i) => (f.win ? 7 + i : -7 - i))
        for (const [i, f] of counted.entries()) {
          h.clock.now += MINUTE
          if (f.win) wins++
          else losses++
          leaguePoints += changes[i]
          h.remote.snapshots = [rank({ wins, losses, leaguePoints })]
          h.remote.history =
            timing === 'first'
              ? facts.toReversed()
              : timing === 'last'
                ? []
                : facts.toReversed().slice(0, i + 1)
          if (timing === 'events') await h.controller.observe()
          else await h.controller.sync()
          const rows = await h.rows()
          for (const row of rows.filter((r) => r.gameId !== null && r.lpDelta !== null)) {
            expect(row.lpDelta).toBe(changes[counted.findIndex((g) => g.gameId === row.gameId)])
          }
        }
        h.remote.history = facts.toReversed()
        await h.controller.sync()
        await h.controller.sync()
        const rows = (await h.rows()).filter((row) => row.kind === 'game')
        expect(rows).toHaveLength(facts.length)
        expect(
          rows
            .filter((r) => !r.remake)
            .sort((a, b) => a.occurredAt - b.occurredAt)
            .map((r) => r.lpDelta)
        ).toEqual(changes)
      }
    )

    it('uses the known results to match two finished games', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.play(harness.controller, 510)
      harness.clock.now += 30 * MINUTE
      harness.play(harness.controller, 511)
      harness.remote.history = [
        game(511, START + 29 * MINUTE),
        game(510, START - MINUTE, { win: false })
      ]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      // 先到的是一场胜利的变化：只能属于 511。
      harness.clock.now += MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await harness.controller.observe()

      expect(await harness.gameRow(511)).toMatchObject({ win: true, lpDelta: 20 })
      expect(await harness.gameRow(510)).toMatchObject({
        win: false,
        lpDelta: null,
        observedAt: null
      })
    })

    it('forgets a finished game that never got a change', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.play(harness.controller, 512)

      harness.clock.now += RANK_LOG_TRACKED_GAME_TTL_MS + MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()

      expect(await harness.gameRow(512)).toBeNull()
      expect((await harness.rows()).at(-1)).toMatchObject({ kind: 'game', gameId: null })
    })

    it('does not let a game that never got a change take the points of the games after it', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      // 看着 513 结束却一直没等到变化，战绩里也始终没有它。
      harness.clock.now += 10 * MINUTE
      harness.play(harness.controller, 513)

      // 两个多小时后打完 514，变化到了，战绩里暂时还没有这一局。
      harness.clock.now += 150 * MINUTE
      harness.play(harness.controller, 514)
      harness.clock.now += MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await harness.controller.observe()
      expect(await harness.gameRow(513)).toBeNull()
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        win: true,
        lpDelta: 21
      })

      // 战绩到了：变化归到真正打的那一局。
      harness.remote.history = [game(514, START + 160 * MINUTE)]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)
      expect(await harness.gameRow(514)).toMatchObject({ win: true, lpDelta: 21 })

      // 再下一局的变化还是它自己的，没有被前面的对局顺走。
      harness.clock.now += 10 * MINUTE
      harness.play(harness.controller, 515)
      harness.clock.now += MINUTE
      harness.remote.snapshots = [rank({ wins: 11, losses: 9, leaguePoints: 43 })]
      await harness.controller.observe()
      expect(await harness.gameRow(515)).toMatchObject({ win: false, lpDelta: -18 })
      expect(await harness.gameRow(513)).toBeNull()
      expect(
        (await harness.rows()).filter((row) => row.kind === 'game' && row.gameId === null)
      ).toEqual([])
    })
  })

  describe('remakes', () => {
    it('drops a remade game so the next change goes to the real game', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.play(harness.controller, 601)
      harness.clock.now += 5 * MINUTE
      harness.remote.history = [game(601, START + 4 * MINUTE, { remake: true, win: false })]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      harness.play(harness.controller, 602)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ losses: 9, leaguePoints: 20 })]
      await harness.controller.observe()

      expect(await harness.gameRow(601)).toMatchObject({
        remake: true,
        lpDelta: null,
        observedAt: null
      })
      expect(await harness.gameRow(602)).toMatchObject({ win: false, lpDelta: -20 })
    })

    it('moves a change off a remake once history shows what it was', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.remote.isHistoryAvailable = false
      harness.play(harness.controller, 603)
      // 下一局（604）这台电脑没有看着打完：变化到的时候，名单里只有其实是重开的 603。
      harness.clock.now += 35 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await harness.controller.observe()
      expect(await harness.gameRow(603)).toMatchObject({ win: true, lpDelta: 21 })

      harness.remote.isHistoryAvailable = true
      harness.remote.history = [
        game(604, START + 34 * MINUTE),
        game(603, START + 4 * MINUTE, { remake: true, win: false })
      ]
      harness.clock.now += MINUTE
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      expect(await harness.gameRow(603)).toMatchObject({
        remake: true,
        win: false,
        lpDelta: null,
        observedAt: null,
        tier: null
      })
      expect(await harness.gameRow(604)).toMatchObject({
        win: true,
        lpDelta: 21,
        leaguePoints: 61,
        observedAt: START + 35 * MINUTE
      })
      expect(
        (await harness.rows()).filter((row) => row.gameId === null && row.kind === 'game')
      ).toEqual([])
      expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('603'))
    })

    it('does not put a change on a remake when the game after it was watched too', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.remote.isHistoryAvailable = false
      harness.play(harness.controller, 606)
      harness.clock.now += 5 * MINUTE
      harness.play(harness.controller, 607)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ losses: 9, leaguePoints: 22 })]
      await harness.controller.observe()
      // 战绩读不到时，分不清这次变化是 606（其实是重开）的还是 607 的：两局都不认。
      expect(await harness.gameRow(606)).toBeNull()
      expect(await harness.gameRow(607)).toBeNull()
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        win: false,
        lpDelta: -18
      })

      harness.remote.isHistoryAvailable = true
      harness.remote.history = [
        game(607, START + 34 * MINUTE, { win: false }),
        game(606, START + 4 * MINUTE, { remake: true, win: false })
      ]
      harness.clock.now += MINUTE
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      expect(await harness.gameRow(606)).toMatchObject({
        remake: true,
        lpDelta: null,
        observedAt: null
      })
      expect(await harness.gameRow(607)).toMatchObject({
        win: false,
        lpDelta: -18,
        observedAt: START + 35 * MINUTE
      })
      expect(
        (await harness.rows()).filter((row) => row.gameId === null && row.kind === 'game')
      ).toEqual([])
    })

    it('detaches a change when history reports the opposite result', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.remote.isHistoryAvailable = false
      harness.play(harness.controller, 605)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await harness.controller.observe()

      harness.remote.isHistoryAvailable = true
      harness.remote.history = [game(605, START + 29 * MINUTE, { win: false })]
      await harness.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      expect(await harness.gameRow(605)).toMatchObject({
        win: false,
        lpDelta: null,
        observedAt: null
      })
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        win: true,
        lpDelta: 21,
        observedAt: START + 30 * MINUTE,
        occurredAt: START + 30 * MINUTE
      })
    })
  })

  describe('games played while the program was closed', () => {
    it('recognises the single game that ended since the last reading', async () => {
      const harness = await createHarness()
      await harness.controller.sync()

      // 重新启动：没有任何亲眼看到的对局。
      const restarted = harness.createController()
      harness.clock.now += 3 * 60 * MINUTE
      harness.remote.history = [game(701, START + 40 * MINUTE, { win: false })]
      harness.remote.snapshots = [rank({ losses: 9, leaguePoints: 19 })]
      await restarted.sync()

      expect(await harness.gameRow(701)).toMatchObject({
        win: false,
        lpDelta: -21,
        leaguePoints: 19,
        occurredAt: START + 40 * MINUTE,
        observedAt: START + 3 * 60 * MINUTE
      })
      expect(harness.loadHistory).toHaveBeenCalledTimes(2)
    })

    it('reads history before deciding when the change arrives on its own', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.clock.now += 60 * MINUTE
      harness.remote.history = [game(702, START + 40 * MINUTE)]
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]

      await harness.controller.observe()

      expect(await harness.gameRow(702)).toMatchObject({ win: true, lpDelta: 23 })
      expect(harness.loadHistory).toHaveBeenLastCalledWith(
        expect.anything(),
        RANK_LOG_HISTORY_RECENT_COUNT
      )
    })

    it('keeps the change unidentified until history can be read, then merges it', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.clock.now += 60 * MINUTE
      harness.remote.isHistoryReadable = false
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]
      await harness.controller.observe()

      const pending = (await harness.rows()).at(-1)!
      expect(pending).toMatchObject({ kind: 'game', gameId: null, win: true, lpDelta: 23 })
      expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('history'))

      harness.remote.isHistoryReadable = true
      harness.remote.history = [game(703, START + 40 * MINUTE)]
      harness.clock.now += 10 * MINUTE
      await harness.controller.sync()

      const rows = await harness.rows()
      expect(rows.find((row) => row.id === pending.id)).toBeUndefined()
      expect(rows.filter((row) => row.kind === 'game')).toHaveLength(1)
      expect(await harness.gameRow(703)).toMatchObject({
        win: true,
        lpDelta: 23,
        leaguePoints: 63,
        observedAt: START + 60 * MINUTE,
        occurredAt: START + 40 * MINUTE,
        championId: 103
      })
    })

    it('refuses to guess between two games that both fit', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.clock.now += 3 * 60 * MINUTE
      harness.remote.history = [game(705, START + 90 * MINUTE), game(704, START + 40 * MINUTE)]
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]
      await harness.controller.sync()

      expect(await harness.gameRow(704)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(await harness.gameRow(705)).toMatchObject({ lpDelta: null, observedAt: null })
      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'game',
        gameId: null,
        lpDelta: 23
      })
    })

    it('ignores a game with the other result and a remake when picking', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.clock.now += 3 * 60 * MINUTE
      harness.remote.history = [
        game(708, START + 120 * MINUTE, { remake: true }),
        game(707, START + 90 * MINUTE, { win: false }),
        game(706, START + 40 * MINUTE)
      ]
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]
      await harness.controller.sync()

      expect(await harness.gameRow(706)).toMatchObject({ lpDelta: 23 })
      expect(await harness.gameRow(707)).toMatchObject({ lpDelta: null })
      expect(await harness.gameRow(708)).toMatchObject({ lpDelta: null })
    })

    it('folds several unseen games into one gap and leaves each game without points', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.play(harness.controller, 709)
      harness.clock.now += 5 * 60 * MINUTE
      harness.remote.history = [
        game(710, START + 4 * 60 * MINUTE),
        game(709, START + 60 * MINUTE, { win: false })
      ]
      harness.remote.snapshots = [rank({ wins: 11, losses: 9, leaguePoints: 43 })]
      await harness.controller.sync()

      const rows = await harness.rows()
      expect(rows.at(-1)).toMatchObject({
        kind: 'gap',
        games: 2,
        lpDelta: 3,
        gameId: null,
        wins: 11,
        losses: 9,
        leaguePoints: 43
      })
      expect(await harness.gameRow(709)).toMatchObject({ lpDelta: null, observedAt: null })

      // 之后新的一局不会被漏记里的旧对局抢走。
      harness.play(harness.controller, 711)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 12, losses: 9, leaguePoints: 64 })]
      await harness.controller.observe()
      expect(await harness.gameRow(711)).toMatchObject({ win: true, lpDelta: 21 })
      expect(await harness.gameRow(709)).toMatchObject({ lpDelta: null })
    })
  })

  describe('changes without a game', () => {
    it('records a dodge penalty or decay as an adjustment', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.clock.now += 10 * MINUTE
      harness.remote.snapshots = [rank({ leaguePoints: 35 })]
      await harness.controller.observe()

      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'adjustment',
        lpDelta: -5,
        leaguePoints: 35,
        wins: 10,
        losses: 8,
        games: null,
        gameId: null,
        occurredAt: START + 10 * MINUTE
      })
      expect(harness.loadHistory).toHaveBeenCalledTimes(1)
    })

    it('starts over once the counters of a new season show up', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.clock.now += 10 * MINUTE
      // 新赛季第一局定位赛之后：计数比之前小。
      harness.play(harness.controller, 802)
      harness.remote.snapshots = [rank({ provisional: true, wins: 1, losses: 0 })]
      await harness.controller.observe()

      expect((await harness.rows()).at(-1)).toMatchObject({
        kind: 'baseline',
        lpDelta: null,
        provisional: true,
        absoluteLp: null,
        wins: 1,
        losses: 0
      })

      // 起点之后的下一局照常逐局记录，之前打完的那一局不再认领。
      harness.play(harness.controller, 803)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ provisional: true, wins: 1, losses: 1 })]
      await harness.controller.observe()
      expect(await harness.gameRow(803)).toMatchObject({ win: false, lpDelta: null })
      expect(await harness.gameRow(802)).toBeNull()
    })

    // 客户端对「未定级」的写法不止一种：别处的界面代码把空、NONE 和 NA 都当成未定级。
    it.each([
      ['no tier', ''],
      ['the placeholder NONE', 'NONE'],
      ['the placeholder NA', 'NA']
    ])('neither records nor trusts an all-empty reading with %s', async (_, tier) => {
      const harness = await createHarness()
      const empty = rank({ tier, division: 'NA', leaguePoints: 0, wins: 0, losses: 0 })

      // 客户端刚启动：先是空的，然后才是真数据。
      harness.remote.snapshots = [empty]
      await harness.controller.sync()
      expect(await harness.rows()).toEqual([])
      harness.remote.snapshots = [rank()]
      await harness.controller.observe()
      expect((await harness.rows()).map((row) => row.kind)).toEqual(['baseline'])

      // 之后闪回一次空数据：不记录，也不打断后面这一局的胜点。
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.play(harness.controller, 804)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [empty]
      await harness.controller.observe()
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await harness.controller.observe()

      const rows = await harness.rows()
      expect(rows.map((row) => row.kind)).toEqual(['baseline', 'game'])
      expect(await harness.gameRow(804)).toMatchObject({ win: true, lpDelta: 21 })
    })

    it('uses the adjustment as the reference for the next game', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.clock.now += 10 * MINUTE
      harness.remote.snapshots = [rank({ leaguePoints: 35 })]
      await harness.controller.observe()

      harness.play(harness.controller, 801)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 57 })]
      await harness.controller.observe()

      expect(await harness.gameRow(801)).toMatchObject({ lpDelta: 22 })
    })
  })

  describe('guards', () => {
    it.each([
      { sgpServerId: 'TENCENT_' },
      { puuid: '00000000-0000-0000-0000-000000000000' },
      { connected: false }
    ])('leaves no rank data under a provisional identity %o', async (temporary) => {
      const h = await createHarness()
      runInAction(() => Object.assign(h.client, temporary))
      h.controller.watch()
      await h.controller.observe()
      expect(h.loadSnapshots).not.toHaveBeenCalled()
      expect(h.loadHistory).not.toHaveBeenCalled()
      expect(await h.dataSource.manager.count(RankLogEntry)).toBe(0)
      runInAction(() =>
        Object.assign(h.client, { connected: true, puuid: 'self', sgpServerId: 'NA1' })
      )
      await h.controller.observe()
      expect(await h.rows()).toMatchObject([{ kind: 'baseline' }])
    })

    it('rolls the pending LP reading back if the database rejects the second half of a merge', async () => {
      const h = await createHarness()
      await h.controller.sync()
      h.clock.now += 40 * MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]
      await h.controller.observe()
      h.remote.history = [game(880, START + 35 * MINUTE)]
      await h.dataSource.query(
        "CREATE TRIGGER fail_merge BEFORE UPDATE ON RankLogEntries WHEN NEW.gameId=880 AND NEW.observedAt IS NOT NULL BEGIN SELECT RAISE(ABORT, 'merge rejected'); END"
      )
      await expect(h.controller.sync()).rejects.toThrow('merge rejected')
      expect((await h.rows()).filter((r) => r.gameId === null && r.kind === 'game')).toMatchObject([
        { lpDelta: 23 }
      ])
      await h.dataSource.query('DROP TRIGGER fail_merge')
      await h.controller.sync()
      expect(await h.gameRow(880)).toMatchObject({ lpDelta: 23 })
      expect(await h.rows()).toHaveLength(2)
    })

    it('does nothing while switched off', async () => {
      const harness = await createHarness()
      harness.settings.setEnabled(false)

      await expect(harness.controller.sync()).resolves.toEqual({
        result: 'failed',
        reason: 'disabled',
        historyLoaded: false
      })
      await harness.controller.observe()
      harness.controller.trackGameflow('InProgress', session(901))

      expect(await harness.rows()).toEqual([])
      expect(harness.loadSnapshots).not.toHaveBeenCalled()
      expect(harness.loadHistory).not.toHaveBeenCalled()
    })

    it('reports an unavailable table and a missing account', async () => {
      const harness = await createHarness()
      harness.state.setAvailable(false)
      await expect(harness.controller.sync()).resolves.toMatchObject({ reason: 'unavailable' })

      harness.state.setAvailable(true)
      runInAction(() => (harness.client.puuid = null))
      await expect(harness.controller.sync()).resolves.toMatchObject({ reason: 'not-connected' })
      expect(harness.loadSnapshots).not.toHaveBeenCalled()
    })

    it('still refills history when the rank cannot be read', async () => {
      const harness = await createHarness()
      harness.remote.isRankReadable = false
      harness.remote.history = [game(902, START - 60 * MINUTE)]

      await expect(harness.controller.sync()).resolves.toEqual({
        result: 'failed',
        reason: 'rank-unreadable',
        historyLoaded: true
      })

      expect((await harness.rows()).map((row) => row.gameId)).toEqual([902])
      expect(harness.state.syncing).toBe(false)
    })

    it('reads the rank even when the region has no history service', async () => {
      const harness = await createHarness()
      harness.remote.isHistoryAvailable = false

      await expect(harness.controller.sync()).resolves.toEqual({
        result: 'ok',
        historyLoaded: false
      })

      expect((await harness.rows()).map((row) => row.kind)).toEqual(['baseline'])
      expect(harness.loadHistory).not.toHaveBeenCalled()
      expect(harness.state.lastSyncedAt).toBe(0)
    })

    it('throws away a reading that came back after the account changed', async () => {
      const harness = await createHarness()
      harness.loadSnapshots.mockImplementationOnce(async () => {
        runInAction(() => (harness.client.puuid = 'second'))
        return [rank()]
      })

      await harness.controller.observe()

      expect(await harness.rows()).toEqual([])
      expect(await harness.rows('second')).toEqual([])
    })

    it('does not publish the old account’s sync after a switch during reconciliation', async () => {
      const h = await createHarness()
      await h.controller.sync()
      h.clock.now += 31 * MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.observe()
      h.remote.history = [game(902, h.clock.now - MINUTE)]
      h.clock.now += MINUTE
      const lastSync = h.state.lastSyncedAt
      const revision = h.state.revision
      const merge = h.entryLoader.mergeReadings.bind(h.entryLoader)
      vi.spyOn(h.entryLoader, 'mergeReadings').mockImplementationOnce(async (pairs) => {
        await merge(pairs)
        runInAction(() => (h.client.puuid = 'second'))
      })
      expect(await h.controller.sync()).toMatchObject({ result: 'failed' })
      expect(h.state.lastSyncedAt).toBe(lastSync)
      expect(h.state.revision).toBe(revision)
      expect(await h.gameRow(902)).toMatchObject({ lpDelta: 21 })
      expect(await h.rows('second')).toEqual([])
    })

    it('keeps every account in its own log', async () => {
      const harness = await createHarness()
      harness.remote.history = [game(903, START - 60 * MINUTE)]
      await harness.controller.sync()

      runInAction(() => (harness.client.puuid = 'second'))
      harness.remote.history = []
      harness.remote.snapshots = [rank({ tier: 'SILVER', wins: 3, losses: 3 })]
      await harness.controller.sync()

      expect((await harness.rows()).map((row) => row.kind)).toEqual(['game', 'baseline'])
      expect(await harness.rows('second')).toMatchObject([{ kind: 'baseline', tier: 'SILVER' }])
      expect(await harness.entryLoader.query({ puuid: 'second', sgpServerId: 'NA1' })).toHaveLength(
        1
      )
      expect(await harness.entryLoader.query({ puuid: 'self', sgpServerId: 'EUW1' })).toEqual([])
    })

    it('runs overlapping requests one after another', async () => {
      const harness = await createHarness()
      harness.remote.history = [game(904, START - 60 * MINUTE)]

      await Promise.all([
        harness.controller.sync(),
        harness.controller.observe(),
        harness.controller.observe(),
        harness.controller.sync()
      ])

      expect((await harness.rows()).map((row) => row.kind)).toEqual(['game', 'baseline'])
      // 两次同步各读一次，排队中的两次读数合并成一次。
      expect(harness.loadSnapshots).toHaveBeenCalledTimes(3)
    })

    it('keeps working after one step failed', async () => {
      const harness = await createHarness()
      harness.loadSnapshots.mockImplementationOnce(async () => {
        throw new Error('boom')
      })
      await harness.controller.observe()
      expect(await harness.rows()).toEqual([])

      await harness.controller.observe()
      expect((await harness.rows()).map((row) => row.kind)).toEqual(['baseline'])
    })

    it('records a game once after the system clock was set back behind the last reading', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      // 上一条读数是时钟快了 8 小时的时候记下的；之后系统对时，把时钟调了回去。
      harness.clock.now = START - 8 * 60 * MINUTE
      harness.play(harness.controller, 905)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 62 })]
      await harness.controller.observe()

      // 段位没有再变，只是又读了两次。
      harness.clock.now += MINUTE
      await harness.controller.observe()
      harness.clock.now += MINUTE
      await harness.controller.observe()

      const rows = await harness.rows()
      expect(rows.map((row) => [row.kind, row.gameId])).toEqual([
        ['baseline', null],
        ['game', 905]
      ])
      expect(rows[1]).toMatchObject({
        win: true,
        lpDelta: 22,
        occurredAt: START - 8 * 60 * MINUTE
      })
      expect(rows[1].observedAt).toBeGreaterThan(START)

      // 下一局接着这次读数算，不再去和调回之前的那一条比。
      harness.play(harness.controller, 906)
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, losses: 9, leaguePoints: 44 })]
      await harness.controller.observe()
      expect(await harness.gameRow(906)).toMatchObject({ win: false, lpDelta: -18 })
      expect(await harness.rows()).toHaveLength(3)
    })
  })

  describe('after a game ends', () => {
    it('keeps following the earlier pending change if a later remake is the only visible game', async () => {
      const h = await watching()
      h.clock.now += 30 * MINUTE
      h.play(h.controller, 1002)
      h.clock.now += 4 * MINUTE
      h.play(h.controller, 1003)
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.observe()
      expect(await unidentified(h)).toHaveLength(1)

      h.remote.history = [game(1003, h.clock.now - 1000, { remake: true })]
      await vi.advanceTimersByTimeAsync(RANK_LOG_FOLLOW_UP_DELAYS_MS[0])
      await h.controller.observe()
      expect(await h.gameRow(1003)).toMatchObject({ remake: true, lpDelta: null })
      h.remote.history.push(game(1002, START + 29 * MINUTE))
      await vi.advanceTimersByTimeAsync(
        RANK_LOG_FOLLOW_UP_DELAYS_MS[1] - RANK_LOG_FOLLOW_UP_DELAYS_MS[0]
      )
      await h.controller.observe()
      expect(await h.gameRow(1002)).toMatchObject({ lpDelta: 21 })
      expect(await unidentified(h)).toHaveLength(0)
    })

    it('does not let an older delayed reading jump past the next identified game', async () => {
      const h = await watching()
      h.clock.now += 90 * MINUTE
      h.remote.isHistoryAvailable = false
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.observe()
      expect(await unidentified(h)).toHaveLength(1)
      h.play(h.controller, 1005)
      h.clock.now += MINUTE
      h.remote.snapshots = [rank({ wins: 12, leaguePoints: 82 })]
      await h.controller.observe()

      h.remote.isHistoryAvailable = true
      h.remote.history = [game(1006, START + 89 * MINUTE), game(1005, START + 59 * MINUTE)]
      await h.controller.sync()
      h.notify(lpNotice(1006, { wins: 11, leaguePoints: 61, delta: 21 }))
      await h.controller.observe()
      expect(await h.gameRow(1006)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(await unidentified(h)).toHaveLength(1)
      h.remote.history.push(game(1004, START + 29 * MINUTE))
      await h.controller.sync()
      expect(await h.gameRow(1004)).toMatchObject({ wins: 11, lpDelta: 21 })
      expect(await h.gameRow(1005)).toMatchObject({ wins: 12, lpDelta: 21 })
      expect(await unidentified(h)).toHaveLength(0)
    })

    it('keeps reading until the change and the match details are both in', async () => {
      const harness = await createHarness()
      await harness.controller.sync()
      harness.loadSnapshots.mockClear()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.play(harness.controller, 1001)

      // 第一次：段位还没更新。
      await vi.advanceTimersByTimeAsync(RANK_LOG_FOLLOW_UP_DELAYS_MS[0])
      await harness.controller.observe()
      expect(harness.loadSnapshots).toHaveBeenCalledTimes(2)
      expect(await harness.gameRow(1001)).toBeNull()

      // 第二次：段位更新了，战绩还没有。
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await vi.advanceTimersByTimeAsync(
        RANK_LOG_FOLLOW_UP_DELAYS_MS[1] - RANK_LOG_FOLLOW_UP_DELAYS_MS[0]
      )
      await harness.controller.observe()
      expect(await harness.gameRow(1001)).toMatchObject({ lpDelta: 20, championId: null })

      // 第三次：战绩也到了，之后不再读。
      harness.remote.history = [game(1001, START)]
      await vi.advanceTimersByTimeAsync(
        RANK_LOG_FOLLOW_UP_DELAYS_MS[2] - RANK_LOG_FOLLOW_UP_DELAYS_MS[1]
      )
      await harness.controller.observe()
      expect(await harness.gameRow(1001)).toMatchObject({ lpDelta: 20, championId: 103 })
      const calls = harness.loadSnapshots.mock.calls.length

      await vi.advanceTimersByTimeAsync(RANK_LOG_FOLLOW_UP_DELAYS_MS.at(-1)!)
      await harness.controller.observe()
      expect(harness.loadSnapshots).toHaveBeenCalledTimes(calls + 1)
    })
  })

  describe('wiring', () => {
    it.each(['WatchInProgress', 'ChampSelect'])(
      'does not assign a delayed change to an overlapping %s session',
      async (phase) => {
        const h = await watching()
        h.remote.isHistoryAvailable = false
        runInAction(() => {
          h.client.phase = 'InProgress'
          h.client.session = { ...session(1112), phase }
        })
        runInAction(() => {
          h.client.phase = phase
          h.client.session = null
        })
        h.clock.now += MINUTE
        h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
        await h.controller.observe()
        expect(await h.gameRow(1112)).toBeNull()
        expect(await unidentified(h)).toMatchObject([{ lpDelta: 20 }])
      }
    )

    it('does not misattribute a change to an anonymous session which ended before its roster arrived', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = { gameData: { gameId: 1113, queue: { id: 420 } } }
      })
      runInAction(() => {
        h.client.phase = 'EndOfGame'
        h.client.session = null
      })
      h.clock.now += MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.observe()
      expect(await h.gameRow(1113)).toBeNull()
      expect(await unidentified(h)).toMatchObject([{ lpDelta: 20 }])
      h.remote.history = [game(1114, START + 30_000)]
      h.remote.isHistoryAvailable = true
      await h.controller.sync()
      expect(await h.gameRow(1114)).toMatchObject({ lpDelta: 20 })
    })

    it('recognizes a still-playing session when the roster and phase finally confirm the local player', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = { ...session(1115), phase: 'ChampSelect' }
      })
      runInAction(() => {
        h.client.session = { gameData: { gameId: 1115, queue: { id: 420 } }, phase: 'InProgress' }
      })
      runInAction(() => {
        h.client.session = { ...session(1115), phase: 'InProgress' }
      })
      runInAction(() => {
        h.client.phase = 'EndOfGame'
        h.client.session = null
      })
      h.clock.now += 30 * MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.observe()
      expect(await h.gameRow(1115)).toMatchObject({ lpDelta: 20 })
    })

    it('recognizes the local player when the first complete roster arrives at settlement', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = { gameData: { gameId: 1116, queue: { id: 420 } } }
      })
      runInAction(() => {
        h.client.phase = 'WaitingForStats'
        h.client.session = session(1116)
      })
      runInAction(() => {
        h.client.phase = 'EndOfGame'
        h.client.session = null
      })
      h.clock.now += 30 * MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.observe()
      expect(await h.gameRow(1116)).toMatchObject({ lpDelta: 20 })
    })

    it('does not let a missing earlier roster shift a delayed win onto the next game', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      h.clock.now += 30 * MINUTE
      h.controller.trackGameflow('InProgress', { gameData: { gameId: 1117, queue: { id: 420 } } })
      h.controller.trackGameflow('EndOfGame', null)
      h.clock.now += 30 * MINUTE
      h.play(h.controller, 1118)
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.observe()
      expect(await h.gameRow(1118)).toBeNull()
      expect(await unidentified(h)).toMatchObject([{ lpDelta: 20 }])
      h.remote.isHistoryAvailable = true
      h.remote.history = [game(1118, START + 59 * MINUTE), game(1117, START + 29 * MINUTE)]
      h.clock.now += MINUTE
      h.remote.snapshots = [rank({ wins: 12, leaguePoints: 82 })]
      await h.controller.sync()
      expect(await h.gameRow(1117)).toMatchObject({ lpDelta: 20 })
      expect(await h.gameRow(1118)).toMatchObject({ lpDelta: 22 })
    })

    it('notices a new game even when the previous end-of-game event was skipped', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = session(1108)
      })
      h.clock.now += 30 * MINUTE
      runInAction(() => (h.client.session = session(1109)))
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.observe()
      expect(await h.gameRow(1108)).toMatchObject({ lpDelta: 21 })
      expect(await h.gameRow(1109)).toBeNull()
      h.clock.now += 20 * MINUTE
      runInAction(() => (h.client.phase = 'EndOfGame'))
      h.remote.snapshots = [rank({ wins: 11, losses: 9, leaguePoints: 41 })]
      await h.controller.observe()
      expect(await h.gameRow(1109)).toMatchObject({ lpDelta: -20 })
    })

    it('does not start writing history when recording stopped during the row lookup', async () => {
      const h = await watching()
      h.remote.history = [game(1107, START - MINUTE)]
      vi.spyOn(h.entryLoader, 'findGame').mockImplementationOnce(async () => {
        h.settings.setEnabled(false)
        return null
      })
      await expect(h.controller.sync()).resolves.toMatchObject({ result: 'failed' })
      expect(await h.gameRow(1107)).toBeNull()
    })

    it('picks up the ranked queue when the rest of the same session arrives later', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = session(1110, 0)
      })
      runInAction(() => (h.client.session = session(1110)))
      h.clock.now += 25 * MINUTE
      runInAction(() => (h.client.phase = 'WaitingForStats'))
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.observe()
      expect(await h.gameRow(1110)).toMatchObject({ lpDelta: 21, win: true })
    })

    it('withdraws a tentative game once its roster turns out to be somebody else’s', async () => {
      const h = await watching()
      h.remote.isHistoryAvailable = false
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = { gameData: { gameId: 1111, queue: { id: 420 } } }
      })
      runInAction(() => (h.client.session = session(1111, 420, 'someone-else')))
      h.clock.now += 25 * MINUTE
      runInAction(() => (h.client.phase = 'EndOfGame'))
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 61 })]
      await h.controller.observe()
      expect(await h.gameRow(1111)).toBeNull()
      expect(await unidentified(h)).toMatchObject([{ lpDelta: 21 }])
    })

    it('drops a queued sync after disposal instead of starting another client read', async () => {
      const h = await watching()
      h.loadSnapshots.mockClear()
      h.loadHistory.mockClear()
      const pending = h.controller.sync()
      h.controller.dispose()
      await expect(pending).resolves.toMatchObject({ result: 'failed' })
      expect(h.loadHistory).not.toHaveBeenCalled()
      expect(h.loadSnapshots).not.toHaveBeenCalled()
    })

    it('tracks a game when recording is enabled during play and stops following up once disabled', async () => {
      const h = await createHarness()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      h.settings.setEnabled(false)
      h.remote.isHistoryAvailable = false
      h.controller.watch()
      runInAction(() => {
        h.client.phase = 'InProgress'
        h.client.session = session(1104)
      })
      h.settings.setEnabled(true)
      await h.controller.observe()
      h.clock.now += 20 * MINUTE
      runInAction(() => {
        h.client.phase = 'EndOfGame'
      })
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.observe()
      expect(await h.gameRow(1104)).toMatchObject({ lpDelta: 20 })
      h.settings.setEnabled(false)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('ignores a rank read that comes back after automatic recording was disabled', async () => {
      const h = await createHarness()
      h.loadSnapshots.mockImplementationOnce(async () => {
        h.settings.setEnabled(false)
        return [rank()]
      })
      await h.controller.observe()
      expect(await h.rows()).toEqual([])
    })

    it('syncs when an account is ready and follows the client by itself', async () => {
      const harness = await createHarness()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.controller.watch()
      await harness.controller.observe()
      expect((await harness.rows()).map((row) => row.kind)).toEqual(['baseline'])

      runInAction(() => {
        harness.client.session = session(1101)
        harness.client.phase = 'InProgress'
      })
      runInAction(() => (harness.client.phase = 'WaitingForStats'))
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.listeners.get('/lol-ranked/v1/current-ranked-stats')!({ data: {} })
      await harness.controller.observe()

      expect(await harness.gameRow(1101)).toMatchObject({ win: true, lpDelta: 20 })
    })

    it('watches a game that was already running when the account became known', async () => {
      const harness = await createHarness()
      runInAction(() => (harness.client.puuid = null))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.controller.watch()

      // 程序在对局中途才连上客户端：对局阶段先到，账号晚一步。
      runInAction(() => {
        harness.client.session = session(1103)
        harness.client.phase = 'InProgress'
      })
      runInAction(() => (harness.client.puuid = 'self'))
      await harness.controller.observe()
      expect((await harness.rows()).map((row) => row.kind)).toEqual(['baseline'])

      runInAction(() => (harness.client.phase = 'WaitingForStats'))
      harness.clock.now += 20 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()

      expect(await harness.gameRow(1103)).toMatchObject({ win: true, lpDelta: 20 })
    })

    it('forgets watched games when the account changes', async () => {
      const harness = await createHarness()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      harness.controller.watch()
      await harness.controller.observe()
      runInAction(() => {
        harness.client.session = session(1102)
        harness.client.phase = 'InProgress'
      })
      runInAction(() => (harness.client.phase = 'EndOfGame'))

      runInAction(() => (harness.client.puuid = 'second'))
      await harness.controller.observe()
      harness.clock.now += 30 * MINUTE
      harness.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      harness.remote.isHistoryAvailable = false
      await harness.controller.observe()

      expect((await harness.rows('second')).map((row) => [row.kind, row.gameId])).toEqual([
        ['baseline', null],
        ['game', null]
      ])
    })

    it('logs that an LP change notification was matched and agrees, once per game and without values', async () => {
      const h = await watching()
      h.play(h.controller, 1201)
      h.clock.now += 30 * MINUTE
      h.logger.info.mockClear()

      // 客户端一局会连着推两三次，中间还会清空一次。
      h.notify(lpNotice(1201, { wins: 11, leaguePoints: 62, delta: 22 }))
      h.notify({ data: null })
      h.notify(lpNotice(1201, { wins: 11, leaguePoints: 62, delta: 22 }))
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 62 })]
      await h.controller.observe()
      h.notify(lpNotice(1201, { wins: 11, leaguePoints: 62, delta: 22 }))
      await h.controller.observe()

      expect(await h.gameRow(1201)).toMatchObject({ win: true, lpDelta: 22, leaguePoints: 62 })
      const messages = h.logger.info.mock.calls.map(([message]) => String(message))
      expect(messages.filter((message) => message.includes('notification'))).toEqual([
        'LP change notification matched game 1201 (RANKED_SOLO_5x5)',
        'LP change notification agrees with the rank reading of game 1201'
      ])
      expect(messages.join()).not.toMatch(/\b(22|62|1462|GOLD|II)\b/)
      expect(h.logger.warn).not.toHaveBeenCalled()
    })
  })

  describe('the client’s own LP change notification', () => {
    it('never assigns a later change to a stale notification from before the baseline', async () => {
      const h = await watching()
      h.remote.history = [game(1198, START - 30 * MINUTE)]
      h.clock.now += 30 * MINUTE
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.sync()
      h.notify(lpNotice(1198, { wins: 11, leaguePoints: 60, delta: 20 }))
      await h.controller.observe()
      expect(await h.gameRow(1198)).toMatchObject({ observedAt: null, lpDelta: null })
      expect(await unidentified(h)).toMatchObject([{ lpDelta: 20 }])

      h.remote.history.unshift(game(1199, START + 29 * MINUTE))
      await h.controller.sync()
      expect(await h.gameRow(1199)).toMatchObject({ lpDelta: 20 })
      expect(await unidentified(h)).toHaveLength(0)
    })

    it('keeps a new region’s same-numbered game when switching during settlement', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1196, 1197)
      const merge = h.entryLoader.mergeReadings.bind(h.entryLoader)
      vi.spyOn(h.entryLoader, 'mergeReadings').mockImplementationOnce(async (pairs) => {
        await merge(pairs)
        h.remote.history = []
        h.remote.snapshots = [rank()]
        runInAction(() => {
          h.client.sgpServerId = 'EUW1'
          h.client.phase = 'InProgress'
          h.client.session = session(1196)
        })
      })
      h.notify(lpNotice(1196, { wins: 11, leaguePoints: 60, delta: 20 }))
      await h.controller.observe()
      await h.controller.sync()
      h.clock.now += 30 * MINUTE
      runInAction(() => (h.client.phase = 'WaitingForStats'))
      h.remote.snapshots = [rank({ losses: 9, leaguePoints: 22 })]
      await h.controller.observe()
      const read = (sgpServerId: string) =>
        h.entryLoader.findGame({ puuid: 'self', sgpServerId }, 1196)
      expect(await read('NA1')).toMatchObject({ lpDelta: 20, win: true })
      expect(await read('EUW1')).toMatchObject({ lpDelta: -18, win: false })
    })

    it('keeps the reading and logs only in which respect the notification differs', async () => {
      const h = await watching()
      h.play(h.controller, 1202)
      h.clock.now += 30 * MINUTE
      h.logger.info.mockClear()

      h.notify(lpNotice(1202, { wins: 11, tier: 'PLATINUM', leaguePoints: 58, delta: 18 }))
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 62 })]
      await h.controller.observe()

      expect(await h.gameRow(1202)).toMatchObject({
        win: true,
        lpDelta: 22,
        tier: 'GOLD',
        leaguePoints: 62,
        absoluteLp: 1462
      })
      const messages = h.logger.info.mock.calls.map(([message]) => String(message))
      expect(messages).toContain(
        'LP change notification differs from the rank reading of game 1202: size:3-5, tier'
      )
      expect(messages.join()).not.toMatch(/\b(18|22|58|62|PLATINUM|GOLD)\b/)
    })

    it('settles which of two finished games a change belongs to', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1210, 1211)
      expect(await unidentified(h)).toMatchObject([{ win: true, lpDelta: 20 }])
      const revision = h.state.revision

      // 两局战绩里都是胜利，读数和战绩分不出第一次变化是谁的；晚到的通知说是前一局的。
      h.notify(lpNotice(1210, { wins: 11, leaguePoints: 60, delta: 20 }))
      await h.controller.observe()

      expect(await h.gameRow(1210)).toMatchObject({
        kind: 'game',
        queueType: 'RANKED_SOLO_5x5',
        win: true,
        lpDelta: 20,
        leaguePoints: 60,
        absoluteLp: 1460,
        wins: 11,
        championId: 103,
        occurredAt: START + 24 * MINUTE,
        observedAt: START + 60 * MINUTE
      })
      expect(await h.gameRow(1211)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(await unidentified(h)).toEqual([])
      expect(h.state.revision).toBeGreaterThan(revision)
      expect(h.logger.info).toHaveBeenCalledWith(
        'LP change notification settled the rank change of game 1210'
      )

      // 后一局的变化随后读到：照常记在后一局上，前一局的没有被再动过。
      h.clock.now += MINUTE
      h.remote.snapshots = [rank({ wins: 12, leaguePoints: 81 })]
      await h.controller.observe()
      expect(await h.gameRow(1211)).toMatchObject({ win: true, lpDelta: 21, leaguePoints: 81 })
      expect(await h.gameRow(1210)).toMatchObject({ lpDelta: 20, leaguePoints: 60 })
      expect((await h.rows()).filter((row) => row.kind === 'game')).toHaveLength(2)
    })

    it('settles at once when the notification came before the reading', async () => {
      const h = await watching()
      h.clock.now += 25 * MINUTE
      h.play(h.controller, 1212)
      h.clock.now += 30 * MINUTE
      h.play(h.controller, 1213)
      h.clock.now += 5 * MINUTE
      h.remote.history = [
        game(1213, START + 54 * MINUTE, { win: false }),
        game(1212, START + 24 * MINUTE, { win: false })
      ]

      h.notify(lpNotice(1212, { losses: 9, leaguePoints: 21, delta: -19 }))
      await h.controller.observe()
      expect(await h.rows()).toHaveLength(1)

      h.remote.snapshots = [rank({ losses: 9, leaguePoints: 21 })]
      await h.controller.observe()

      expect(await h.gameRow(1212)).toMatchObject({ win: false, lpDelta: -19, leaguePoints: 21 })
      expect(await h.gameRow(1213)).toMatchObject({ win: false, lpDelta: null, observedAt: null })
      expect(await unidentified(h)).toEqual([])
    })

    it.each([
      [
        'for another queue',
        lpNotice(1221, { queueType: 'RANKED_FLEX_SR', wins: 11, leaguePoints: 60, delta: 20 })
      ],
      ['for a game it never saw', lpNotice(1299, { wins: 11, leaguePoints: 60, delta: 20 })],
      ['with another change', lpNotice(1221, { wins: 11, leaguePoints: 60, delta: 19 })],
      [
        'from placements',
        lpNotice(1221, { wins: 11, provisional: true, leaguePoints: 60, delta: 20 })
      ],
      ['with another rank after it', lpNotice(1221, { wins: 11, leaguePoints: 59, delta: 20 })],
      ['with other counters', lpNotice(1221, { wins: 12, leaguePoints: 60, delta: 20 })]
    ])('leaves the change open on a notification %s', async (_, notice) => {
      const h = await watching()
      await twoFinishedGames(h, 1220, 1221)

      h.notify(notice)
      await h.controller.observe()

      expect(await unidentified(h)).toMatchObject([{ win: true, lpDelta: 20, leaguePoints: 60 }])
      // 战绩里的两局都还没有读数。
      expect(
        (await h.rows()).filter((row) => row.gameId !== null).map((row) => row.observedAt)
      ).toEqual([null, null])
      expect(h.logger.info).not.toHaveBeenCalledWith(expect.stringContaining('settled'))
    })

    // 重开的对局自己也可能推一份通知：变化是 0，带的是当时的段位和场数。前一局的变化如果
    // 正好也是 0（0 胜点时输掉、定位赛期间没有胜点），它就和读数处处相等。
    it.each([
      [
        'a loss that cost no points',
        { leaguePoints: 0 },
        { losses: 9, leaguePoints: 0 },
        { win: false, lpDelta: 0 }
      ],
      [
        'a placement game',
        { provisional: true, wins: 1, losses: 1 },
        { provisional: true, wins: 1, losses: 2 },
        { win: false, lpDelta: null }
      ]
    ])(
      'does not settle %s on a watched game match history has not confirmed, such as a remake',
      async (_, before, after, change) => {
        const h = await watching(before)
        h.clock.now += 30 * MINUTE
        h.play(h.controller, 1320)
        h.clock.now += 5 * MINUTE
        h.play(h.controller, 1321)

        // 1321 其实是重开；它的通知先到，真正输掉的 1320 的变化这时才读到。
        h.notify(lpNotice(1321, { ...after, delta: 0 }))
        h.remote.snapshots = [rank(after)]
        await h.controller.observe()

        expect(await unidentified(h)).toMatchObject([change])
        expect(await h.gameRow(1321)).toBeNull()
        expect(await h.gameRow(1320)).toBeNull()
        expect(h.logger.info).not.toHaveBeenCalledWith(expect.stringContaining('settled'))

        // 战绩到了：变化归真正打完的那一局，重开那一局没有胜点。
        h.remote.history = [
          game(1321, h.clock.now - 1000, { remake: true, win: false }),
          game(1320, h.clock.now - 6 * MINUTE, { win: false })
        ]
        await h.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)
        expect(await h.gameRow(1320)).toMatchObject({ ...change, remake: false })
        expect(await h.gameRow(1321)).toMatchObject({
          remake: true,
          lpDelta: null,
          observedAt: null
        })
        expect(await unidentified(h)).toEqual([])
        expect(h.logger.warn).not.toHaveBeenCalled()
      }
    )

    it('never uses the notification of one account for another', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1230, 1231)
      const history = h.remote.history

      // 换了账号以后才到的通知，编号和数字正好对得上前一个账号没认出来的变化。
      h.remote.history = []
      runInAction(() => (h.client.puuid = 'second'))
      await h.controller.observe()
      h.notify(lpNotice(1230, { wins: 11, leaguePoints: 60, delta: 20 }))
      await h.controller.observe()
      h.remote.history = history
      runInAction(() => (h.client.puuid = 'self'))
      await h.controller.sync()

      expect(await unidentified(h)).toMatchObject([{ win: true, lpDelta: 20 }])
      expect(await h.gameRow(1230)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(await h.gameRow(1231)).toMatchObject({ lpDelta: null, observedAt: null })
      expect((await h.rows('second')).map((row) => [row.kind, row.gameId])).toEqual([
        ['baseline', null]
      ])
    })

    it('keeps the evidence of an account while another one is logged in', async () => {
      const h = await watching()
      h.clock.now += 3 * 60 * MINUTE
      h.notify(lpNotice(1241, { wins: 11, leaguePoints: 63, delta: 23 }))
      await h.controller.observe()

      // 段位还没更新就换了号；切回来时跟踪名单已经没有了，战绩里有两局都对得上。
      runInAction(() => (h.client.puuid = 'second'))
      await h.controller.observe()
      runInAction(() => (h.client.puuid = 'self'))
      h.remote.history = [game(1241, START + 90 * MINUTE), game(1240, START + 40 * MINUTE)]
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]
      await h.controller.sync()

      expect(await h.gameRow(1241)).toMatchObject({ win: true, lpDelta: 23, leaguePoints: 63 })
      expect(await h.gameRow(1240)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(await unidentified(h)).toEqual([])
    })

    it('settles a change kept across a restart from its stored candidates', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1250, 1251)
      h.controller.dispose()

      // 重启：内存里的跟踪名单没有了，候选对局只剩数据库里那一份。
      const restarted = h.createController()
      restarted.watch()
      await restarted.observe()
      expect(await unidentified(h)).toHaveLength(1)

      h.notify(lpNotice(1250, { wins: 11, leaguePoints: 60, delta: 20 }))
      await restarted.observe()

      expect(await h.gameRow(1250)).toMatchObject({
        win: true,
        lpDelta: 20,
        occurredAt: START + 24 * MINUTE,
        observedAt: START + 60 * MINUTE
      })
      expect(await h.gameRow(1251)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(await unidentified(h)).toEqual([])
    })

    it('puts a change kept with candidates only on one of them', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1255, 1256)
      // 战绩里还有一局不在候选名单里的胜利（这台电脑没有看着打）。
      h.remote.history = [game(1257, START + 58 * MINUTE), ...h.remote.history]
      await h.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)

      h.notify(lpNotice(1257, { wins: 11, leaguePoints: 60, delta: 20 }))
      await h.controller.observe()

      expect(await unidentified(h)).toHaveLength(1)
      expect(await h.gameRow(1257)).toMatchObject({ lpDelta: null, observedAt: null })
    })

    it('does not guess for a reading whose stored candidates are damaged', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1260, 1261)
      const [reading] = await unidentified(h)
      await h.dataSource.manager.update(RankLogEntry, reading.id, { pendingGames: '[{"gameId":' })

      h.notify(lpNotice(1260, { wins: 11, leaguePoints: 60, delta: 20 }))
      await h.controller.observe()

      expect(await unidentified(h)).toHaveLength(1)
      expect(await h.gameRow(1260)).toMatchObject({ lpDelta: null, observedAt: null })
    })

    it.each([
      ['a remake', { remake: true }],
      ['a loss', { win: false }]
    ])('never puts a won change on a game that history shows as %s', async (_, facts) => {
      const h = await watching()
      h.clock.now += 3 * 60 * MINUTE
      h.remote.history = [game(1270, START + 40 * MINUTE, facts)]
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 63 })]
      await h.controller.sync()
      expect(await unidentified(h)).toHaveLength(1)

      h.notify(lpNotice(1270, { wins: 11, leaguePoints: 63, delta: 23 }))
      await h.controller.observe()

      expect(await unidentified(h)).toMatchObject([{ win: true, lpDelta: 23 }])
      expect(await h.gameRow(1270)).toMatchObject({ lpDelta: null, observedAt: null })
    })

    it.each([
      ['text', 'leaguePointsDelta: 22'],
      ['a number', 22],
      ['a list', [{ gameId: 1280 }]],
      ['an empty object', {}],
      ['a change that is not a number', lpNotice(1280, { delta: Number.NaN }).data],
      [
        'a game id that is not an integer',
        { ...lpNotice(1280, { delta: 22 }).data, gameId: '1280' }
      ],
      [
        'a field that throws when read',
        Object.defineProperty({}, 'queueType', {
          enumerable: true,
          get() {
            throw new Error('broken payload')
          }
        })
      ]
    ])('goes on reading the rank after a notification that is %s', async (_, data) => {
      const h = await watching()
      h.play(h.controller, 1280)
      h.clock.now += 30 * MINUTE
      h.logger.info.mockClear()

      expect(() => {
        h.notify({ data })
        h.notify({ data })
        h.notify(undefined)
      }).not.toThrow()
      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 62 })]
      await h.controller.observe()

      expect(await h.gameRow(1280)).toMatchObject({ win: true, lpDelta: 22 })
      const messages = h.logger.info.mock.calls.map(([message]) => String(message))
      expect(messages.filter((message) => message.includes('matched'))).toEqual([])
      // 同一种读不了的情况本次运行只写一行。
      expect(messages.filter((message) => message.includes('ignored')).length).toBeLessThanOrEqual(
        1
      )
    })

    it('says once that a notification is about another queue or about no game', async () => {
      const h = await watching()
      h.logger.info.mockClear()

      for (let index = 0; index < 3; index++) {
        h.notify({ data: { ...lpNotice(1290, { delta: 30 }).data, queueType: 'RANKED_TFT' } })
        h.notify({ data: { ...lpNotice(1290, { delta: -5 }).data, gameId: 0 } })
      }
      await h.controller.observe()

      expect(
        h.logger.info.mock.calls
          .map(([message]) => String(message))
          .filter((message) => message.includes('notification'))
      ).toEqual([
        'LP change notification ignored: another queue',
        'LP change notification ignored: not about a game'
      ])
    })

    it('leaves the reading as recorded when applying a notification fails', async () => {
      const h = await watching()
      h.clock.now += 25 * MINUTE
      h.play(h.controller, 1300)
      h.clock.now += 30 * MINUTE
      h.play(h.controller, 1301)
      h.clock.now += 5 * MINUTE
      h.remote.history = [game(1301, START + 54 * MINUTE), game(1300, START + 24 * MINUTE)]
      h.notify(lpNotice(1300, { wins: 11, leaguePoints: 60, delta: 20 }))
      vi.spyOn(h.entryLoader, 'mergeReadings').mockRejectedValueOnce(new Error('disk is full'))

      h.remote.snapshots = [rank({ wins: 11, leaguePoints: 60 })]
      await h.controller.observe()

      expect(await unidentified(h)).toMatchObject([{ win: true, lpDelta: 20 }])
      expect(await h.gameRow(1300)).toMatchObject({ lpDelta: null, observedAt: null })
      expect(h.logger.warn).toHaveBeenCalledWith(
        'LP change notification was not applied: disk is full'
      )

      // 下一次再核对时补上。
      await h.controller.sync(RANK_LOG_HISTORY_RECENT_COUNT)
      expect(await h.gameRow(1300)).toMatchObject({ win: true, lpDelta: 20 })
      expect(await unidentified(h)).toEqual([])
    })

    it('ignores notifications while recording is switched off', async () => {
      const h = await watching()
      await twoFinishedGames(h, 1310, 1311)
      h.settings.setEnabled(false)

      h.notify(lpNotice(1310, { wins: 11, leaguePoints: 60, delta: 20 }))
      h.settings.setEnabled(true)
      await h.controller.sync()

      expect(await unidentified(h)).toHaveLength(1)
      expect(await h.gameRow(1310)).toMatchObject({ lpDelta: null, observedAt: null })
    })
  })
})

describe.skipIf(!isSqliteAvailable)('RankLogEntryLoader.query', () => {
  it('returns the newest rows first, filtered by queue and capped', async () => {
    const harness = await createHarness()
    harness.remote.snapshots = [rank(), rank({ queueType: 'RANKED_FLEX_SR' })]
    harness.remote.history = [
      game(13, START - 10 * MINUTE),
      game(12, START - 60 * MINUTE, { queueType: 'RANKED_FLEX_SR' }),
      game(11, START - 120 * MINUTE)
    ]
    await harness.controller.sync()
    const owner = { puuid: 'self', sgpServerId: 'NA1' }

    const all = await harness.entryLoader.query(owner)
    expect(all.map((entry) => [entry.kind, entry.gameId])).toEqual([
      ['baseline', null],
      ['baseline', null],
      ['game', 13],
      ['game', 12],
      ['game', 11]
    ])
    expect(all[0]).not.toHaveProperty('puuid')
    expect(all[0]).not.toHaveProperty('sgpServerId')

    const flex = await harness.entryLoader.query({ ...owner, queueType: 'RANKED_FLEX_SR' })
    expect(flex.map((entry) => entry.gameId)).toEqual([null, 12])
    expect(await harness.entryLoader.query({ ...owner, limit: 2 })).toHaveLength(2)
  })
})
