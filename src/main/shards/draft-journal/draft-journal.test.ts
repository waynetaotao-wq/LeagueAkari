import {
  DRAFT_JOURNAL_MAX_RECORDS,
  type DraftAdviceLook,
  type DraftOutcomeGame,
  advanceDraftAdvice
} from '@shared/shards/draft-journal'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DraftOwnAccountLinks } from '../ongoing-game/draft-history-loader'
import type { StorageMain } from '../storage'
import { DraftAdviceRecordEntity } from '../storage/entities/DraftAdviceRecord'
import { DraftOwnAccountEntity } from '../storage/entities/DraftOwnAccount'
import { createTestDataSource, isSqliteAvailable } from '../storage/test-database'
import { DraftAdviceRecordController } from './advice-record-controller'
import type { DraftJournalClientDataLoader } from './client-data-loader'
import {
  DRAFT_LINKED_MASTERY_TTL_MS,
  DRAFT_OUTCOME_FOLLOW_UP_DELAYS_MS,
  DRAFT_OUTCOME_GIVE_UP_MS,
  DRAFT_OUTCOME_MIN_INTERVAL_MS,
  DRAFT_OUTCOME_READ_TIMEOUT_MS,
  DRAFT_RECORD_NO_GAME_AFTER_MS,
  DRAFT_RECORD_STALE_MS,
  type DraftJournalMainContext
} from './context'
import { DraftJournalEntityLoader } from './journal-entity-loader'
import { DraftOwnAccountsController } from './own-accounts-controller'
import { DraftJournalLiveState, DraftJournalState } from './state'

vi.mock('@main/native', () => ({ magic: vi.fn() }))

const START = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
})

/** Made-up accounts: A, B and C are one person's, D belongs to somebody else. */
const ACCOUNTS = {
  a: { puuid: 'acc-a', gameName: 'Alpha', tagLine: 'NA1' },
  b: { puuid: 'acc-b', gameName: 'Bravo', tagLine: 'NA1' },
  c: { puuid: 'acc-c', gameName: 'Charlie', tagLine: 'NA1' },
  d: { puuid: 'acc-d', gameName: 'Delta', tagLine: 'NA1' }
}

/**
 * The two controllers over a real in-memory database and a made-up client.
 * `timers`: the clock and the timers are vitest's (for everything that is scheduled).
 * `available: false`: the journal's tables could not be installed.
 */
async function createHarness(options: { timers?: boolean; available?: boolean } = {}) {
  if (options.timers) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(START)
  }
  const dataSource = await createTestDataSource()
  cleanups.push(() => dataSource.destroy())

  const client = observable({
    account: null as { puuid: string; gameName: string; tagLine: string } | null,
    sgpServerId: 'NA1',
    tokenReady: true,
    phase: null as string | null,
    queueId: 0,
    gameId: 0
  })
  const clock = { now: START }
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const state = new DraftJournalState()
  state.setAvailable(options.available !== false)
  const live = new DraftJournalLiveState()
  const links = new DraftOwnAccountLinks()
  const context = {
    namespace: 'draft-journal-main',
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
          return client.account !== null
        }
      },
      data: {
        summoner: {
          get me() {
            return client.account
          }
        },
        gameflow: {
          get phase() {
            return client.phase
          },
          get session() {
            return client.phase
              ? { gameData: { gameId: client.gameId, queue: { id: client.queueId } } }
              : null
          }
        }
      }
    },
    sgp: {
      state: {
        get isTokenReady() {
          return client.tokenReady
        },
        get availability() {
          return { sgpServerId: client.account ? client.sgpServerId : '' }
        }
      }
    },
    storage: { dataSource } as unknown as StorageMain,
    state,
    live,
    ownAccountLinks: links,
    now: () => (options.timers ? Date.now() : clock.now)
  } as unknown as DraftJournalMainContext

  const histories = new Map<string, DraftOutcomeGame[]>()
  const loadHistory = vi.fn(
    async (puuid: string, _count: number, _signal?: AbortSignal) => histories.get(puuid) ?? []
  )
  const loadMastery = vi.fn(async (_puuid: string, _signal?: AbortSignal) => ({
    103: { championPoints: 60_000, lastPlayTime: START }
  }))
  const clientData = {
    canLoadHistory: () => client.tokenReady,
    loadHistory,
    loadMastery
  } as unknown as DraftJournalClientDataLoader
  const entities = new DraftJournalEntityLoader(context.storage)
  const accounts = new DraftOwnAccountsController(context, entities, clientData)
  const records = new DraftAdviceRecordController(context, entities, clientData)
  cleanups.push(() => records.dispose())
  cleanups.push(() => accounts.dispose())
  // As the shard does it: accounts need the tables, following the champion select does not.
  if (state.available) accounts.watch()
  records.watch()

  const settle = async () => {
    await accounts.whenIdle()
    await accounts.whenMasteryRead()
    await records.whenIdle()
  }
  /** Changes the client without waiting for what follows from it. */
  const change = (values: Partial<typeof client>) =>
    runInAction(() => Object.assign(client, values))
  const set = async (values: Partial<typeof client>) => {
    change(values)
    await settle()
  }
  const login = (account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS] | null, sgpServerId = 'NA1') =>
    set({ account, sgpServerId })
  const rows = () =>
    dataSource.manager.find(DraftAdviceRecordEntity, { order: { createdAt: 'ASC', id: 'ASC' } })
  /** Lets the given time pass (vitest's clock), with everything it sets off. */
  const tick = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }

  return {
    dataSource,
    client,
    clock,
    logger,
    state,
    live,
    links,
    histories,
    loadHistory,
    loadMastery,
    entities,
    accounts,
    records,
    settle,
    change,
    set,
    login,
    rows,
    tick
  }
}

type Harness = Awaited<ReturnType<typeof createHarness>>

const look = (values: Partial<DraftAdviceLook> = {}): DraftAdviceLook => ({
  queueId: 420,
  mode: 'blind',
  role: 'middle',
  gameId: 0,
  population: null,
  statistics: { lanes: 'ready', matchups: 'ready' },
  linked: { accounts: 0, games: 0, masteryOnly: 0 },
  banTurn: true,
  banDone: false,
  bansShown: [4, 84, 55].map((championId) => ({ championId, reason: 'lane', score: 1 })),
  ownBans: [],
  pickTurn: false,
  picksShown: [103, 238].map((championId) => ({ championId, kind: 'own', score: 0.02 })),
  showing: 0,
  opponent: null,
  ownPick: 0,
  enemyPicks: [],
  allBans: [],
  ...values
})

/** What a window would report: a mid lane solo queue select, optionally with more on top. */
const advice = (values: Record<string, unknown> = {}) => ({
  ...advanceDraftAdvice(null, look(), START)!,
  ...values
})

const playedGame = (
  gameId: number,
  puuid: string,
  values: Partial<DraftOutcomeGame> = {}
): DraftOutcomeGame => ({
  gameId,
  queueId: 420,
  gameCreation: START + 5 * MINUTE,
  endOfGameResult: 'GameComplete',
  participants: [
    { puuid, teamId: 100, teamPosition: 'MIDDLE', championId: 103, win: true },
    { puuid: 'somebody', teamId: 200, teamPosition: 'MIDDLE', championId: 4, win: false },
    { puuid: 'somebody-else', teamId: 200, teamPosition: 'TOP', championId: 54, win: false }
  ],
  ...values
})

/** A champion select of the logged-in account that reported once and then went into a game. */
async function playSelect(h: Harness, gameId: number, key = `420:select-${gameId}`) {
  await h.set({ phase: 'ChampSelect', queueId: 420, gameId: 0 })
  await h.records.report(key, advice({ pick: { own: 103 } }))
  await h.set({ phase: 'GameStart', gameId })
  await h.set({ phase: 'InProgress' })
}

const ticked = (h: Harness) =>
  h.state.accounts
    .filter((account) => account.linked)
    .map((account) => account.puuid)
    .toSorted()

describe.skipIf(!isSqliteAvailable)('own accounts ("these are mine too")', () => {
  it('remembers every login and lists the other accounts of the same server, none ticked', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    h.clock.now += MINUTE
    await h.login(ACCOUNTS.b)
    await h.login(ACCOUNTS.c, 'EUW1')
    h.clock.now += MINUTE
    await h.login(ACCOUNTS.a)

    expect(
      await h.dataSource.manager.find(DraftOwnAccountEntity, { order: { id: 'ASC' } })
    ).toMatchObject([
      {
        puuid: 'acc-a',
        sgpServerId: 'NA1',
        displayName: 'Alpha#NA1',
        lastSeenAt: START + 2 * MINUTE
      },
      { puuid: 'acc-b', sgpServerId: 'NA1', displayName: 'Bravo#NA1', lastSeenAt: START + MINUTE },
      { puuid: 'acc-c', sgpServerId: 'EUW1', displayName: 'Charlie#NA1' }
    ])
    // The account on another server is not offered; the logged-in one is not listed either.
    expect(h.state.accounts).toEqual([
      { puuid: 'acc-b', displayName: 'Bravo#NA1', lastSeenAt: START + MINUTE, linked: false }
    ])
    expect(h.links.accounts).toEqual([])
  })

  it('reads nothing for an account until the user ticks it, and stops at once when unticked', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.b)
    await h.login(ACCOUNTS.c)
    await h.login(ACCOUNTS.a)
    expect(h.links.accounts).toEqual([])

    await expect(h.accounts.setLinked('acc-b', true)).resolves.toBe(true)
    expect(h.links.accounts).toEqual([{ puuid: 'acc-b', sgpServerId: 'NA1' }])
    expect(h.state.accounts.map((account) => [account.puuid, account.linked])).toEqual([
      ['acc-b', true],
      ['acc-c', false]
    ])

    await expect(h.accounts.setLinked('acc-b', false)).resolves.toBe(true)
    expect(h.links.accounts).toEqual([])
    expect(h.state.accounts.every((account) => !account.linked)).toBe(true)
  })

  it('only ticks accounts that were themselves logged in here on this server', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.c, 'EUW1')
    await h.login(ACCOUNTS.a)
    for (const puuid of ['acc-c', 'never-seen', 'acc-a', ''])
      await expect(h.accounts.setLinked(puuid, true)).resolves.toBe(false)
    expect(h.links.accounts).toEqual([])
  })

  it('keeps what the user said about one person and never extends it to anybody else', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.c, ACCOUNTS.d, ACCOUNTS.a]) await h.login(account)
    await h.accounts.setLinked('acc-b', true)
    await h.accounts.setLinked('acc-c', true)

    // On B the same three accounts are one person; D was never said to be.
    await h.login(ACCOUNTS.b)
    expect(ticked(h)).toEqual(['acc-a', 'acc-c'])
    expect(h.links.accounts.map((account) => account.puuid).toSorted()).toEqual(['acc-a', 'acc-c'])

    // Somebody else's account sees nobody ticked.
    await h.login(ACCOUNTS.d)
    expect(h.links.accounts).toEqual([])
    expect(ticked(h)).toEqual([])
  })

  it('puts the groups together when an account is ticked from a third one', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.c, ACCOUNTS.d, ACCOUNTS.a]) await h.login(account)
    // "A is B", said on A. Then "C is B", said on C.
    await h.accounts.setLinked('acc-b', true)
    await h.login(ACCOUNTS.c)
    expect(ticked(h)).toEqual([])
    await h.accounts.setLinked('acc-b', true)
    // Nothing that was said before is taken back: all three are one person, on each of them.
    expect(ticked(h)).toEqual(['acc-a', 'acc-b'])
    await h.login(ACCOUNTS.a)
    expect(ticked(h)).toEqual(['acc-b', 'acc-c'])
    expect(h.links.accounts.map((account) => account.puuid).toSorted()).toEqual(['acc-b', 'acc-c'])
    await h.login(ACCOUNTS.b)
    expect(ticked(h)).toEqual(['acc-a', 'acc-c'])
    await h.login(ACCOUNTS.d)
    expect(ticked(h)).toEqual([])
  })

  it('takes exactly the unticked account out of the group, whichever side it is unticked on', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.c, ACCOUNTS.a]) await h.login(account)
    await h.accounts.setLinked('acc-b', true)
    await h.accounts.setLinked('acc-c', true)

    // Unticking C on B: A and B stay one person, C is alone.
    await h.login(ACCOUNTS.b)
    await h.accounts.setLinked('acc-c', false)
    expect(ticked(h)).toEqual(['acc-a'])
    await h.login(ACCOUNTS.c)
    expect(ticked(h)).toEqual([])
    await h.login(ACCOUNTS.a)
    expect(ticked(h)).toEqual(['acc-b'])

    // Ticking it again from C puts all three back together.
    await h.login(ACCOUNTS.c)
    await h.accounts.setLinked('acc-a', true)
    expect(ticked(h)).toEqual(['acc-a', 'acc-b'])

    // Unticking A on A's own partner B removes A and nothing else.
    await h.login(ACCOUNTS.b)
    await h.accounts.setLinked('acc-a', false)
    expect(ticked(h)).toEqual(['acc-c'])
    await h.login(ACCOUNTS.a)
    expect(ticked(h)).toEqual([])
  })

  it('joins two groups of accounts when one of each is ticked', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.d, ACCOUNTS.c, ACCOUNTS.a]) await h.login(account)
    await h.accounts.setLinked('acc-b', true)
    await h.login(ACCOUNTS.c)
    await h.accounts.setLinked('acc-d', true)
    expect(ticked(h)).toEqual(['acc-d'])
    // A says C is the same person: C's partner comes along.
    await h.login(ACCOUNTS.a)
    await h.accounts.setLinked('acc-c', true)
    expect(ticked(h)).toEqual(['acc-b', 'acc-c', 'acc-d'])
    await h.login(ACCOUNTS.d)
    expect(ticked(h)).toEqual(['acc-a', 'acc-b', 'acc-c'])
  })

  it('forgets the list when the client is gone and keeps accounts out of the log', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.b)
    await h.login(ACCOUNTS.a)
    await h.accounts.setLinked('acc-b', true)
    await h.login(null)
    expect(h.state.accounts).toEqual([])
    expect(h.links.accounts).toEqual([])
    const logged = JSON.stringify(
      [h.logger.info, h.logger.warn, h.logger.error].flatMap((log) => log.mock.calls)
    )
    expect(logged).not.toMatch(/acc-|Alpha|Bravo/)
  })

  it('reads the mastery of ticked accounts only, and only for a supported champion select', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.c, ACCOUNTS.a]) await h.login(account)
    await h.accounts.setLinked('acc-b', true)
    expect(h.loadMastery).not.toHaveBeenCalled()

    await h.set({ phase: 'ChampSelect', queueId: 450 })
    expect(h.loadMastery).not.toHaveBeenCalled()
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    expect(h.loadMastery.mock.calls.map((call) => call[0])).toEqual(['acc-b'])
    expect(h.state.linkedMastery).toEqual({
      'acc-b': { 103: { championPoints: 60_000, lastPlayTime: START } }
    })

    // The next select soon after does not ask again; a much later one does.
    await h.set({ phase: 'Lobby' })
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    expect(h.loadMastery).toHaveBeenCalledTimes(1)
    await h.set({ phase: 'Lobby' })
    h.clock.now += DRAFT_LINKED_MASTERY_TTL_MS + 1
    await h.set({ phase: 'ChampSelect', queueId: 440 })
    expect(h.loadMastery).toHaveBeenCalledTimes(2)

    await h.accounts.setLinked('acc-b', false)
    expect(h.state.linkedMastery).toEqual({})
  })

  it('still takes a tick while a mastery request does not come back', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.c, ACCOUNTS.a]) await h.login(account)
    await h.accounts.setLinked('acc-b', true)
    h.loadMastery.mockImplementation(() => new Promise<never>(() => {}))
    h.change({ phase: 'ChampSelect', queueId: 420 })
    await expect(h.accounts.setLinked('acc-c', true)).resolves.toBe(true)
    expect(ticked(h)).toEqual(['acc-b', 'acc-c'])
  })
})

describe.skipIf(!isSqliteAvailable)('champion select records', () => {
  it('keeps one row per champion select, owned by the logged-in account, without anybody else in it', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })

    await expect(h.records.report('420:select-1', advice())).resolves.toBe(true)
    h.clock.now += 5000
    await expect(
      h.records.report(
        '420:select-1',
        advice({
          gameId: 9001,
          enemyNames: ['Enemy#NA1'],
          opponent: {
            final: { championId: 4, source: 'locked', probability: 0.9, puuid: 'enemy-puuid' }
          }
        })
      )
    ).resolves.toBe(true)

    const rows = await h.rows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      puuid: 'acc-a',
      sgpServerId: 'NA1',
      draftKey: '420:select-1',
      createdAt: START,
      updatedAt: START + 5000,
      queueId: 420,
      gameId: 9001,
      status: 'open'
    })
    expect(rows[0].advice).not.toMatch(/Enemy#|enemy-puuid|puuid|acc-/)
    expect(JSON.parse(rows[0].advice)).toMatchObject({
      opponent: { final: { championId: 4, source: 'locked', probability: 0.9 } }
    })
    // What the scoreboard reads names no account at all.
    const [dto] = await h.records.query()
    expect(JSON.stringify(dto)).not.toMatch(/acc-|puuid|NA1/)
    expect(dto).toMatchObject({ queueId: 420, gameId: 9001, status: 'open', outcome: null })
  })

  it('takes reports only for the champion select the client is in', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await expect(h.records.report('420:select-1', advice())).resolves.toBe(false)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    await expect(h.records.report('420:select-1', { queueId: 450, mode: 'blind' })).resolves.toBe(
      false
    )
    await expect(h.records.report('', advice())).resolves.toBe(false)
    expect(await h.rows()).toEqual([])
  })

  it('keeps what was recorded when the reporting window starts over in the middle of a select', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    // The select as it was recorded so far: my ban turn, my ban, my pick turn, my lock.
    let record = advanceDraftAdvice(null, look(), START)!
    for (const [index, next] of [
      look({ banDone: true, bansShown: null, ownBans: [84], allBans: [84, 9] }),
      look({
        banDone: true,
        bansShown: null,
        ownBans: [84],
        allBans: [84, 9],
        pickTurn: true,
        showing: 103,
        enemyPicks: [62]
      }),
      look({
        banDone: true,
        bansShown: null,
        ownBans: [84],
        allBans: [84, 9],
        ownPick: 103,
        enemyPicks: [62],
        opponent: { championId: 62, source: 'mixed', probability: 0.3 }
      })
    ].entries())
      record = advanceDraftAdvice(record, next, START + (index + 1) * 1000)!
    await h.records.report('420:select-1', record)

    // The main window is reloaded: its new record only knows how things stand now.
    const restarted = advanceDraftAdvice(
      null,
      look({
        banTurn: false,
        banDone: true,
        bansShown: null,
        ownBans: [84],
        allBans: [84, 9],
        ownPick: 103,
        enemyPicks: [62, 4],
        opponent: { championId: 4, source: 'locked', probability: 0.95 }
      }),
      START + 60_000
    )!
    h.clock.now += 60_000
    await expect(h.records.report('420:select-1', restarted)).resolves.toBe(true)
    // The whole app is restarted: the main process has forgotten which row was the select's.
    await h.login(null)
    await h.login(ACCOUNTS.a)
    h.clock.now += 30_000
    await expect(h.records.report('420:select-1', restarted)).resolves.toBe(true)

    const rows = await h.rows()
    expect(rows).toHaveLength(1)
    const stored = JSON.parse(rows[0].advice)
    expect(stored.ban).toMatchObject({ turnAt: START, atTurnDelayMs: 0, own: [84] })
    expect(stored.ban.atTurn.map((ban: { championId: number }) => ban.championId)).toEqual([
      4, 84, 55
    ])
    expect(stored.ban.ownSeen[0].map((ban: { championId: number }) => ban.championId)).toEqual([
      4, 84, 55
    ])
    expect(stored.pick).toMatchObject({
      turnAt: START + 2000,
      showingAtTurn: 103,
      own: 103,
      lockedAt: START + 3000
    })
    expect(stored.pick.atTurn).toHaveLength(2)
    expect(stored.opponent).toMatchObject({
      atLock: { championId: 62, source: 'mixed' },
      final: { championId: 4, source: 'locked' }
    })
    expect(stored.enemyPicks).toEqual([62, 4])
  })

  it('does not take up an old row for another champion select that carries the same key', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 710 })
    await h.records.report(
      '710:0',
      advice({ queueId: 710, mode: 'scouted', ban: { own: [13] }, allBans: [13, 1] })
    )
    // The client is closed during the select; five minutes later there is a new one.
    await h.login(null)
    h.clock.now += 5 * MINUTE
    await h.login(ACCOUNTS.a)
    await h.records.report('710:0', advice({ queueId: 710, mode: 'scouted', allBans: [5] }))
    const rows = await h.rows()
    expect(rows.map((row) => JSON.parse(row.advice).allBans)).toEqual([[13, 1], [5]])
  })

  it('completes the record after the game: who stood in the lane, and the result', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await playSelect(h, 9001)
    expect(await h.rows()).toMatchObject([{ status: 'pending', gameId: 9001 }])
    // While the game is being played nobody asks match history.
    await h.records.complete(true)
    expect(h.loadHistory).not.toHaveBeenCalled()

    h.histories.set('acc-a', [playedGame(9001, 'acc-a')])
    await h.set({ phase: 'EndOfGame' })
    await h.records.complete(true)

    expect(h.loadHistory.mock.calls[0].slice(0, 2)).toEqual(['acc-a', 20])
    const [dto] = await h.records.query()
    expect(dto).toMatchObject({
      status: 'done',
      gameId: 9001,
      outcome: {
        result: 'win',
        ownChampionId: 103,
        playedRole: 'middle',
        laneOpponentChampionId: 4,
        enemyChampionIds: [4, 54]
      }
    })
    expect((await h.rows())[0].outcome).not.toMatch(/somebody|acc-/)
  })

  it('records a remake as a remake and a dodged select as no game', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    await h.records.report('420:select-1', advice())
    await h.set({ phase: 'Matchmaking' })
    expect(await h.rows()).toMatchObject([{ status: 'no-game' }])

    h.clock.now += MINUTE
    await playSelect(h, 9002)
    h.histories.set('acc-a', [
      playedGame(9002, 'acc-a', {
        endOfGameResult: 'Abort_TooFewPlayers',
        gameCreation: h.clock.now
      })
    ])
    await h.set({ phase: 'Lobby' })
    await h.records.complete(true)
    expect(
      (await h.records.query()).map((row) => [row.status, row.outcome?.result ?? null])
    ).toEqual([
      ['done', 'remake'],
      ['no-game', null]
    ])
  })

  it('learns the game id of a five-stack only once the game has started', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 710 })
    await h.records.report('710:select-1', advice({ queueId: 710, mode: 'scouted' }))
    await h.set({ phase: 'GameStart', gameId: 0 })
    expect(await h.rows()).toMatchObject([{ status: 'pending', gameId: null }])
    await h.set({ phase: 'InProgress', gameId: 9003 })
    expect(await h.rows()).toMatchObject([{ status: 'pending', gameId: 9003 }])
  })

  it('finds the game of a select whose end it never saw', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    await h.records.report('420:select-1', advice({ pick: { own: 103 } }))
    // The client goes away mid-select: nothing is concluded yet.
    await h.login(null)
    await h.set({ phase: null })
    expect(await h.rows()).toMatchObject([{ status: 'open' }])

    h.clock.now += DRAFT_RECORD_STALE_MS + MINUTE
    h.histories.set('acc-a', [playedGame(9004, 'acc-a')])
    await h.login(ACCOUNTS.a)
    await h.records.complete(true)
    expect(await h.rows()).toMatchObject([{ status: 'done', gameId: 9004 }])
  })

  it('gives a select without a game id neither a later select’s game nor one another row holds', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    // A five-stack select (no game id during it) that the client was closed in.
    await h.set({ phase: 'ChampSelect', queueId: 710, gameId: 0 })
    await h.records.report(
      '710:select-1',
      advice({ queueId: 710, mode: 'scouted', pick: { own: 103 } })
    )
    await h.set({ account: null, phase: null })
    expect(await h.rows()).toMatchObject([{ status: 'open', gameId: null }])

    // Eight minutes later: a new select, the same champion, and this one is played.
    h.clock.now += 8 * MINUTE
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 710, gameId: 0 })
    await h.records.report(
      '710:select-2',
      advice({ queueId: 710, mode: 'scouted', pick: { own: 103 } })
    )
    h.clock.now += 4 * MINUTE
    await h.set({ phase: 'GameStart', gameId: 0 })
    await h.set({ phase: 'InProgress', gameId: 9002 })
    h.clock.now += 30 * MINUTE
    const game = playedGame(9002, 'acc-a', { queueId: 710, gameCreation: START + 12 * MINUTE })
    h.histories.set('acc-a', [game])
    await h.set({ phase: 'EndOfGame' })
    await h.records.complete(true)
    expect(
      (await h.rows()).map((row) => [row.draftKey, row.status, row.gameId, row.outcome !== null])
    ).toEqual([
      ['710:select-1', 'open', null, false],
      ['710:select-2', 'done', 9002, true]
    ])

    // Even with the second row's game id not learnt yet, the game is the later select's.
    const second = (await h.rows())[1]
    Object.assign(second, { status: 'pending', gameId: null, outcome: null })
    await h.entities.saveRecord(second)
    await h.records.complete(true)
    expect((await h.rows()).map((row) => [row.status, row.gameId])).toEqual([
      ['open', null],
      ['done', 9002]
    ])

    // A game created inside the first select's window that an earlier row holds is not free either.
    const earlier = Object.assign(new DraftAdviceRecordEntity(), second, {
      id: undefined,
      draftKey: '710:select-0',
      createdAt: START - 10 * MINUTE,
      updatedAt: START - 10 * MINUTE,
      status: 'pending',
      gameId: 9000,
      outcome: null
    })
    await h.entities.saveRecord(earlier)
    h.histories.set('acc-a', [
      game,
      playedGame(9000, 'acc-a', { queueId: 710, gameCreation: START - MINUTE })
    ])
    await h.records.complete(true)
    expect((await h.rows()).map((row) => [row.draftKey, row.status, row.gameId])).toEqual([
      ['710:select-0', 'done', 9000],
      ['710:select-1', 'open', null],
      ['710:select-2', 'done', 9002]
    ])

    // Long after a game would have been over, the first select is settled as not played.
    h.clock.now = START + DRAFT_RECORD_NO_GAME_AFTER_MS + MINUTE
    await h.set({ phase: 'Lobby' })
    await h.records.complete(true)
    expect((await h.rows()).map((row) => row.status)).toEqual(['done', 'no-game', 'done'])
  })

  it('shows the records of the ticked own accounts as well, and nobody else’s', async () => {
    const h = await createHarness()
    for (const account of [ACCOUNTS.b, ACCOUNTS.d]) {
      await h.login(account)
      h.clock.now += MINUTE
      await h.set({ phase: 'ChampSelect', queueId: 420 })
      await h.records.report(`420:${account.puuid}`, advice())
      await h.set({ phase: 'Lobby' })
    }
    await h.login(ACCOUNTS.a)
    expect(await h.records.query()).toEqual([])
    await h.accounts.setLinked('acc-b', true)
    expect(await h.records.query()).toHaveLength(1)
    expect(await h.rows()).toHaveLength(2)
  })

  it('keeps a bounded number of records, the newest ones', async () => {
    const h = await createHarness()
    for (let index = 0; index < 8; index++)
      await h.entities.saveRecord(
        Object.assign(new DraftAdviceRecordEntity(), {
          puuid: index % 2 ? 'acc-a' : 'acc-b',
          sgpServerId: 'NA1',
          draftKey: `420:${index}`,
          createdAt: START + index,
          updatedAt: START + index,
          queueId: 420,
          gameId: null,
          status: 'done',
          advice: JSON.stringify(advice()),
          outcome: null,
          attempts: 0
        })
      )
    await h.entities.pruneRecords(5)
    expect((await h.rows()).map((row) => row.draftKey)).toEqual(
      [3, 4, 5, 6, 7].map((i) => `420:${i}`)
    )
    // Fewer rows than the limit: nothing goes.
    await h.entities.pruneRecords(DRAFT_JOURNAL_MAX_RECORDS)
    expect(await h.rows()).toHaveLength(5)
  })

  it('writes one line per champion select to the log, with no names in it', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    await h.records.report(
      '420:select-1',
      advice({ linked: { accounts: 1, games: 86, masteryOnly: 1 } })
    )
    await h.set({ phase: 'GameStart', gameId: 9007 })
    await h.set({ phase: 'InProgress' })
    await h.set({ phase: 'EndOfGame' })
    // A supported select nothing was reported for is worth a line too; an ARAM one is not.
    await h.set({ phase: 'ChampSelect', queueId: 440 })
    await h.set({ phase: 'Lobby' })
    await h.set({ phase: 'ChampSelect', queueId: 450 })
    await h.set({ phase: 'Lobby' })

    const lines = h.logger.info.mock.calls.map((call) => String(call[0]))
    expect(lines).toEqual([
      'Draft advisor: queue=420 mode=blind lane=middle bans=3 picks=2 ' +
        'statistics=lanes:ready,matchups:ready linkedAccounts=2 end=game',
      'Draft advisor: queue=440 no advice was reported end=left'
    ])
    expect(lines.join(' ')).not.toMatch(/acc-|Alpha/)
  })
})

describe.skipIf(!isSqliteAvailable)('when match history is asked for a finished game', () => {
  /** One recorded solo queue game up to its last minute, on vitest's clock. */
  async function playGame(h: Harness) {
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420, gameId: 0 })
    await h.records.report('420:select-1', advice({ gameId: 9001, pick: { own: 103 } }))
    await h.set({ phase: 'GameStart', gameId: 9001 })
    await h.set({ phase: 'InProgress' })
    await h.tick(25 * MINUTE)
  }
  /** The usual end of a game: three phases a few seconds apart. */
  async function endGame(h: Harness) {
    await h.set({ phase: 'WaitingForStats' })
    await h.tick(2 * SECOND)
    await h.set({ phase: 'PreEndOfGame' })
    await h.tick(8 * SECOND)
    await h.set({ phase: 'EndOfGame' })
  }
  const first = async (h: Harness) => (await h.rows())[0]

  it('looks a few times after the game, once per game however many phases its end has', async () => {
    const h = await createHarness({ timers: true })
    await playGame(h)
    await endGame(h)
    const looks: number[] = []
    h.loadHistory.mockImplementation(async () => {
      looks.push(Math.round((Date.now() - START - 25 * MINUTE) / SECOND))
      return []
    })
    await h.tick(30 * SECOND)
    await h.set({ phase: 'Lobby' })
    await h.tick(20 * MINUTE)
    // Seconds after the first end phase: the planned looks, each once.
    expect(looks).toEqual(DRAFT_OUTCOME_FOLLOW_UP_DELAYS_MS.map((delay) => delay / SECOND))
    expect(await first(h)).toMatchObject({ status: 'pending', gameId: 9001 })
  })

  it('finds a game that match history lists six minutes late, without the user doing anything', async () => {
    const h = await createHarness({ timers: true })
    await playGame(h)
    await endGame(h)
    await h.tick(6 * MINUTE + 30 * SECOND)
    expect(await first(h)).toMatchObject({ status: 'pending' })
    h.histories.set('acc-a', [playedGame(9001, 'acc-a', { gameCreation: START + 4 * MINUTE })])
    await h.tick(10 * MINUTE)
    expect(await first(h)).toMatchObject({ status: 'done', gameId: 9001 })
  })

  it('is not worn out by the scoreboard being read all through the next champion select', async () => {
    const h = await createHarness({ timers: true })
    await playGame(h)
    await endGame(h)
    await h.tick(30 * SECOND)
    await h.set({ phase: 'Lobby' })
    await h.tick(10 * SECOND)
    await h.set({ phase: 'Matchmaking' })
    await h.tick(70 * SECOND)
    await h.set({ phase: 'ChampSelect', queueId: 420, gameId: 0 })
    // The panel reads the scoreboard whenever the record of the running select changes.
    for (let index = 0; index < 60; index++) {
      await h.records.report(
        '420:select-2',
        advice({ gameId: 9002, linked: { accounts: 0, games: index, masteryOnly: 0 } })
      )
      await h.records.query()
      await h.tick(10 * SECOND)
    }
    // Twelve minutes after the game: still waiting, and match history was not asked every time.
    expect(await first(h)).toMatchObject({ status: 'pending', gameId: 9001 })
    expect(h.loadHistory.mock.calls.length).toBeLessThanOrEqual(8)
    // The game is listed at last: the next look finds it.
    h.histories.set('acc-a', [playedGame(9001, 'acc-a', { gameCreation: START + 4 * MINUTE })])
    await h.set({ phase: 'GameStart', gameId: 9002 })
    await h.set({ phase: 'InProgress' })
    await h.tick(30 * MINUTE)
    await h.set({ phase: 'Lobby' })
    await h.tick(SECOND)
    expect(await first(h)).toMatchObject({ status: 'done', gameId: 9001 })
  })

  it('gives a played game up only after seven days', async () => {
    const h = await createHarness({ timers: true })
    await playGame(h)
    await endGame(h)
    await h.tick(30 * SECOND)
    // The app stays open for a week; something happens in the client every six hours.
    const startedAt = Date.now()
    while (Date.now() - startedAt < DRAFT_OUTCOME_GIVE_UP_MS - 12 * HOUR) {
      await h.set({ phase: 'Lobby' })
      await h.tick(3 * HOUR)
      await h.set({ phase: 'Matchmaking' })
      await h.tick(3 * HOUR)
    }
    expect(await first(h)).toMatchObject({ status: 'pending' })
    // Asked again and again, but ever more seldom: a few dozen requests in a week.
    expect(h.loadHistory.mock.calls.length).toBeGreaterThan(10)
    expect(h.loadHistory.mock.calls.length).toBeLessThan(40)

    await h.tick(24 * HOUR)
    await h.set({ phase: 'Lobby' })
    await h.tick(SECOND)
    expect(await first(h)).toMatchObject({ status: 'unknown' })
    // Given up for good.
    h.loadHistory.mockClear()
    await h.tick(24 * HOUR)
    await h.set({ phase: 'Matchmaking' })
    await h.tick(SECOND)
    expect(h.loadHistory).not.toHaveBeenCalled()
  })

  it('does not ask match history again right away', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await playSelect(h, 9006)
    await h.set({ phase: 'Lobby' })
    expect(h.loadHistory).toHaveBeenCalledTimes(1)
    for (let index = 0; index < 3; index++) {
      await h.records.query()
      await h.settle()
    }
    expect(h.loadHistory).toHaveBeenCalledTimes(1)
    h.clock.now += DRAFT_OUTCOME_MIN_INTERVAL_MS + 1
    await h.records.query()
    await h.settle()
    expect(h.loadHistory).toHaveBeenCalledTimes(2)
  })

  it('keeps recording the next champion select while a match history request hangs', async () => {
    const h = await createHarness({ timers: true })
    await playGame(h)
    h.loadHistory.mockImplementation(() => new Promise<never>(() => {}))
    // Back in the lobby the result is asked for, and the answer does not come.
    h.change({ phase: 'Lobby' })
    await vi.advanceTimersByTimeAsync(SECOND)
    expect(h.loadHistory).toHaveBeenCalledTimes(1)

    h.change({ phase: 'ChampSelect', queueId: 420, gameId: 0 })
    const stored = await Promise.all(
      [0, 1, 2].map((index) =>
        h.records.report(
          '420:select-2',
          advice({ gameId: 9002, linked: { accounts: 0, games: index, masteryOnly: 0 } })
        )
      )
    )
    expect(stored).toEqual([true, true, true])
    expect((await h.rows()).map((row) => row.draftKey)).toEqual(['420:select-1', '420:select-2'])
    // The scoreboard does not wait for it either.
    expect(await h.records.query()).toHaveLength(2)

    // The request is given up after its time limit; nothing was learnt, so no look is counted.
    await h.tick(DRAFT_OUTCOME_READ_TIMEOUT_MS + SECOND)
    expect(await first(h)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(h.loadHistory.mock.calls[0][2]?.aborted).toBe(true)

    // Once match history answers again the game is completed as usual.
    h.loadHistory.mockImplementation(async () => [
      playedGame(9001, 'acc-a', { gameCreation: START + 4 * MINUTE })
    ])
    await h.set({ phase: 'Lobby' })
    await h.tick(DRAFT_OUTCOME_MIN_INTERVAL_MS + SECOND)
    await h.records.complete(true)
    expect(await first(h)).toMatchObject({ status: 'done' })
  })
})

describe.skipIf(!isSqliteAvailable)('what the other windows are told', () => {
  const summary = {
    queueId: 420,
    mode: 'blind',
    role: 'middle',
    banState: 'active',
    bans: [{ championId: 4, reason: 'lane', laneShare: 0.12, winRate: 0.516 }],
    picks: [],
    ownPick: 0,
    opponents: [],
    opponentSource: 'lane',
    statistics: 'ready'
  }

  it('hands the advice on only during the champion select', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    h.records.publishSummary(summary)
    expect(h.live.summary).toBeNull()
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    h.records.publishSummary(summary)
    expect(h.live.summary).toMatchObject({ queueId: 420, bans: [{ championId: 4 }] })
    await h.set({ phase: 'GameStart', gameId: 9008 })
    expect(h.live.summary).toBeNull()
    h.records.publishSummary(summary)
    expect(h.live.summary).toBeNull()
  })

  it('keeps the advice, the choices and the log line when only the tables are unavailable', async () => {
    const h = await createHarness({ available: false })
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    h.records.publishSummary(summary)
    expect(h.live.summary).toMatchObject({ queueId: 420, bans: [{ championId: 4 }] })
    expect(h.records.setManualChoices('420:select-1', { role: 'top' })).toBe(true)
    expect(h.live.choices).toMatchObject({ role: 'top' })
    // Nothing can be stored, and nothing is.
    await expect(h.records.report('420:select-1', advice())).resolves.toBe(false)
    expect(await h.records.query()).toEqual([])
    await h.set({ phase: 'Lobby' })
    expect(await h.rows()).toEqual([])
    expect(h.live.summary).toBeNull()
    expect(h.logger.info.mock.calls.map((call) => String(call[0]))).toEqual([
      'Draft advisor: queue=420 mode=blind lane=middle bans=3 picks=2 ' +
        'statistics=lanes:ready,matchups:ready linkedAccounts=0 end=left'
    ])
  })

  it('shares the manual choices of the running select, and never a player id', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    const choices = { role: 'TOP', opponent: 'champion:103', pool: [103, 238] }
    expect(h.records.setManualChoices('420:select-1', choices)).toBe(false)
    expect(h.live.choices).toBeNull()

    await h.set({ phase: 'ChampSelect', queueId: 420 })
    expect(h.records.setManualChoices('420:select-1', choices)).toBe(true)
    expect(h.live.choices).toEqual({
      draftKey: '420:select-1',
      role: 'top',
      opponent: 'champion:103',
      pool: [103, 238]
    })
    // A seat is passed, an id is not.
    h.records.setManualChoices('420:select-1', { role: null, opponent: 'cell:7', pool: null })
    expect(h.live.choices).toMatchObject({ opponent: 'cell:7' })
    h.records.setManualChoices('420:select-1', { opponent: '11111111-2222-3333-4444-555555555555' })
    expect(h.live.choices).toMatchObject({ opponent: null })

    // The next select starts without them.
    h.records.setManualChoices('420:select-1', choices)
    await h.set({ phase: 'Matchmaking' })
    expect(h.live.choices).toBeNull()
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    expect(h.live.choices).toBeNull()
  })
})
