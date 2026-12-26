import {
  DRAFT_JOURNAL_MAX_RECORDS,
  type DraftAdviceLook,
  type DraftOutcomeGame,
  advanceDraftAdvice,
  readDraftOutcome
} from '@shared/shards/draft-journal'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DraftOwnAccountLinks } from '../ongoing-game/draft-history-loader'
import type { StorageMain } from '../storage'
import { DraftAdviceRecordEntity } from '../storage/entities/DraftAdviceRecord'
import { DraftOwnAccountEntity } from '../storage/entities/DraftOwnAccount'
import { createTestDataSource, isSqliteAvailable } from '../storage/test-database'
import { DraftAdviceRecordController } from './advice-record-controller'
import { DraftJournalClientDataLoader } from './client-data-loader'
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
    flowPhase: null as string | null,
    selectId: 'select-1' as string | null,
    selectGameId: 0,
    localPuuid: null as string | null,
    spectating: false,
    playingSeats: [] as string[],
    enemySeats: [] as string[],
    localPick: null as number | null,
    seated: [] as string[],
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
        champSelect: {
          get session() {
            return client.selectId === null
              ? null
              : {
                  id: client.selectId,
                  queueId: client.queueId,
                  gameId: client.selectGameId,
                  localPlayerCellId: 0,
                  isSpectating: client.spectating,
                  ...(client.localPick !== null
                    ? {
                        actions: [
                          [{ actorCellId: 0, type: 'pick', completed: client.localPick > 0 }]
                        ]
                      }
                    : {}),
                  myTeam: Array.from({ length: 5 }, (_, cellId) => ({
                    cellId,
                    puuid: cellId
                      ? (client.seated[cellId - 1] ?? '')
                      : (client.localPuuid ?? client.account?.puuid)
                  })),
                  theirTeam: Array.from({ length: 5 }, (_, index) => ({
                    puuid: client.enemySeats[index] ?? '',
                    cellId: 5 + index
                  }))
                }
          }
        },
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
              ? {
                  phase: client.flowPhase ?? client.phase,
                  gameData: {
                    gameId: client.gameId,
                    queue: { id: client.queueId },
                    teamOne: client.playingSeats.map((puuid) => ({ puuid }))
                  }
                }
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
  await h.set({ phase: 'ChampSelect', queueId: 420, gameId: 0, selectId: key.split(':')[1] })
  await h.records.report(key, advice({ pick: { own: 103 } }))
  await h.set({ phase: 'GameStart', gameId })
  await h.set({ phase: 'InProgress' })
}

const ticked = (h: Harness) =>
  h.state.accounts
    .filter((account) => account.linked)
    .map((account) => account.puuid)
    .toSorted()

describe('draft outcomes from the local match-history fallback', () => {
  it('requires an unambiguous participant id and uses game duration without inventing a lane', async () => {
    const identity = { participantId: 7, player: { puuid: 'acc-a' } }
    const participant = { participantId: 7, championId: 103, teamId: 100, stats: { win: true } }
    const game = {
      gameId: 42,
      queueId: 420,
      gameCreation: START,
      gameDuration: 1200,
      participantIdentities: [identity],
      participants: [participant]
    }
    const games = [
      game,
      { ...game, gameId: 43, gameDuration: 120 },
      { ...game, gameId: 44, gameDuration: 120, endOfGameResult: 'Abort_TooFewPlayers' },
      {
        ...game,
        gameId: 45,
        participantIdentities: [identity, { ...identity, player: { puuid: 'acc-b' } }]
      },
      { ...game, gameId: 46, participantIdentities: [identity, { ...identity, participantId: 8 }] },
      {
        ...game,
        gameId: 47,
        participants: [participant, { ...participant, stats: { win: false } }]
      },
      { ...game, gameId: 48, participants: [{ ...participant, participantId: 8 }] },
      {
        ...game,
        gameId: 49,
        participants: [{ ...participant, participantId: 0 }],
        participantIdentities: [{ ...identity, participantId: 0 }]
      },
      { ...game, gameId: 50, participants: null },
      { ...game, gameId: 51, participantIdentities: null }
    ]
    const getMatchHistory = vi.fn(async () => ({ data: { games: { games } } }))
    const loader = new DraftJournalClientDataLoader({
      sgp: { state: { isTokenReady: false } },
      leagueClient: { api: { matchHistory: { getMatchHistory } } }
    } as unknown as DraftJournalMainContext)
    const rows = await loader.loadHistory('acc-a', 20)
    expect(rows.map((row) => row.gameId)).toEqual([42, 43, 44])
    expect(rows.map((row) => readDraftOutcome(row, 'acc-a'))).toMatchObject([
      {
        result: 'win',
        ownChampionId: 103,
        playedRole: null,
        laneOpponentChampionId: null,
        endedAt: START + 1200 * SECOND
      },
      null,
      { result: 'remake' }
    ])
  })
})

describe.skipIf(!isSqliteAvailable)('own accounts ("these are mine too")', () => {
  it('never groups logins under missing platforms or placeholder identities', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a, 'TENCENT_')
    await h.login(ACCOUNTS.b, 'TENCENT_')
    expect(await h.accounts.setLinked('acc-a', true)).toBe(false)
    await h.login({ ...ACCOUNTS.b, puuid: '00000000-0000-0000-0000-000000000000' })
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    expect(await h.records.report('420:select-1', advice())).toBe(false)
    await h.login(ACCOUNTS.a, '  ')
    expect(await h.dataSource.manager.find(DraftOwnAccountEntity)).toEqual([])
    await h.login(ACCOUNTS.a, 'TENCENT_HN1')
    expect(await h.records.report('420:select-1', advice())).toBe(true)
    expect(await h.rows()).toMatchObject([{ sgpServerId: 'TENCENT_HN1' }])
  })

  it('waits for seats and excludes linked accounts when gameflow-session precedes gameflow-phase', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.b)
    await playSelect(h, 100)
    await h.set({ phase: 'Lobby', gameId: 0, selectId: null })
    await h.login(ACCOUNTS.a)
    await h.accounts.setLinked('acc-b', true)
    await h.set({
      phase: 'ReadyCheck',
      flowPhase: 'ChampSelect',
      queueId: 420,
      selectId: 'draft',
      enemySeats: ['acc-b']
    })
    expect(await h.records.query()).toEqual([])
    await h.set({ phase: 'ChampSelect', selectId: null })
    expect(await h.records.query()).toEqual([])
    await h.set({ selectId: 'draft' })
    expect(h.loadMastery).not.toHaveBeenCalled()
    await h.set({ enemySeats: [] })
    expect(await h.records.query()).toHaveLength(1)
    expect(h.loadMastery).toHaveBeenCalledTimes(1)
  })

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
  it('aborts the previous login’s outstanding look, including a round trip through another server', async () => {
    const h = await createHarness({ timers: true })
    await h.login(ACCOUNTS.a)
    await playSelect(h, 9002)
    const pending = Promise.withResolvers<DraftOutcomeGame[]>()
    h.loadHistory.mockReturnValueOnce(pending.promise)
    h.change({ phase: 'Lobby' })
    await vi.advanceTimersByTimeAsync(1)
    const signal = h.loadHistory.mock.calls[0][2]
    expect(signal?.aborted).toBe(false)
    const stale = h.records.query()
    h.change({ sgpServerId: 'EUW' })
    h.change({ sgpServerId: 'NA1' })
    expect(signal?.aborted).toBe(true)
    pending.resolve([playedGame(9002, 'acc-a')])
    expect(await stale).toEqual([])
    await h.settle()
    expect(await h.rows()).toMatchObject([{ gameId: 9002, status: 'pending' }])
  })

  it('does not revive the last draft when a new zero id arrives without an intermediate phase', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420, selectId: '' })
    await h.records.report('420:0', advice({ pick: { own: 103 }, allBans: [99] }))
    await h.records.report('420:0', advice({ allBans: [23] }))
    expect(await h.records.query()).toMatchObject([
      { status: 'open', advice: { pick: { own: 0 }, allBans: [23] } },
      { status: 'no-game', advice: { pick: { own: 103 }, allBans: [99] } }
    ])
  })

  it('still accepts the last matching report on the way into the game, only for one minute', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await playSelect(h, 9001, '420:select-1')
    await h.set({ selectId: null })
    expect(await h.records.report('420:select-2', advice())).toBe(false)
    expect(await h.records.report('420:select-1', advice({ gameId: 123 }))).toBe(false)
    expect(
      await h.records.report('420:select-1', advice({ gameId: 9001, pick: { own: 84 } }))
    ).toBe(true)
    h.clock.now += MINUTE + 1
    expect(await h.records.report('420:select-1', advice({ pick: { own: 33 } }))).toBe(false)
    expect(await h.records.query()).toMatchObject([
      { gameId: 9001, status: 'pending', advice: { pick: { own: 84 } } }
    ])
  })

  it('accepts a corrected queue, but not the last account’s session or its late reports', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 440, selectId: 'old', localPuuid: 'acc-a' })
    await h.set({ queueId: 420, selectGameId: 40 })
    expect(await h.records.report('420:old', advice({ gameId: 40 }))).toBe(true)
    await h.login(ACCOUNTS.b, 'EUW')
    expect(await h.records.report('420:old', advice({ gameId: 40 }))).toBe(false)
    await h.set({ localPuuid: 'acc-b', selectId: 'new', selectGameId: 41 })
    expect(await h.records.report('420:old', advice({ gameId: 40 }))).toBe(false)
    expect(await h.records.report('420:new', advice({ gameId: 40 }))).toBe(false)
    expect(h.records.setManualChoices('420:old', { role: 'top' })).toBe(false)
    expect(await h.records.report('420:new', advice({ gameId: 41 }))).toBe(true)
    expect(await h.records.query()).toMatchObject([{ gameId: 41 }])
    expect(await h.rows()).toMatchObject([
      { puuid: 'acc-a', sgpServerId: 'NA1', draftKey: '420:old' },
      { puuid: 'acc-b', sgpServerId: 'EUW', draftKey: '420:new' }
    ])
  })

  it('upgrades a provisional key during the first insert and preserves its bans and manual choices', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 710, selectId: '000' })
    h.records.setManualChoices('710:0', { role: 'jungle' })
    const scout = { mode: 'scouted', queueId: 710, allBans: [55] }
    const first = h.records.report('710:0', advice({ ...scout, ban: { own: [55] } }))
    h.change({ selectId: ' ', selectGameId: 725 })
    const last = h.records.report('710:725', advice({ ...scout, gameId: 725, pick: { own: 103 } }))
    expect(h.live.choices).toMatchObject({ draftKey: '710:725', role: 'jungle' })
    expect(await h.records.report('710:0', advice(scout))).toBe(false)
    h.change({ phase: 'GameStart', gameId: 724 })
    expect(await Promise.all([first, last])).toEqual([true, true])
    await h.set({ phase: 'InProgress', gameId: 725 })
    expect(await h.rows()).toMatchObject([{ draftKey: '710:725', gameId: 725, status: 'pending' }])
    expect(await h.records.query()).toMatchObject([
      { advice: { ban: { own: [55] }, pick: { own: 103 } } }
    ])
  })

  it('distinguishes same-queue replacements without a phase change and a restart with the same provisional key', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420, selectId: 'one' })
    const first = h.records.report('420:one', advice({ gameId: 1 }))
    h.change({ selectId: 'two', selectGameId: 2 })
    const second = h.records.report('420:two', advice({ gameId: 2 }))
    expect(await Promise.all([first, second])).toEqual([true, true])
    await h.set({ phase: 'Matchmaking' })
    await h.set({ phase: 'ChampSelect', selectId: '', selectGameId: 0 })
    await h.records.report('420:0', advice({ pick: { own: 103 }, allBans: [22] }))
    await h.set({ selectId: null })
    await h.set({ selectId: '0', localPick: 0 })
    expect(await h.records.report('420:0', advice({ pick: { own: 103 }, allBans: [22] }))).toBe(
      false
    )
    await h.records.report('420:0', advice({ allBans: [84] }))
    expect(
      (await h.rows()).map((row) => [row.draftKey, row.status, JSON.parse(row.advice).pick.own])
    ).toEqual([
      ['420:one', 'no-game', 0],
      ['420:two', 'no-game', 0],
      ['420:0', 'no-game', 103],
      ['420:0', 'open', 0]
    ])
  })

  it('attaches only a matching playing session and never a later spectated game', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 710, selectId: '' })
    const scout = advice({ queueId: 710, mode: 'scouted', pick: { own: 103 } })
    await h.records.report('710:0', scout)
    await h.set({ phase: 'GameStart', flowPhase: 'ChampSelect', gameId: 777 })
    expect(await h.rows()).toMatchObject([{ gameId: null, status: 'pending' }])
    await h.set({ phase: 'InProgress', flowPhase: null, gameId: 0 })
    await h.set({ phase: 'EndOfGame' })
    await h.set({ phase: 'Lobby' })
    await h.set({ phase: 'WatchInProgress', gameId: 77 })
    expect(await h.rows()).toMatchObject([{ gameId: null, status: 'pending' }])
    h.histories.set('acc-a', [playedGame(88, 'acc-a', { queueId: 710 })])
    await h.set({ phase: 'Lobby' })
    await h.records.complete(true)
    expect(await h.rows()).toMatchObject([{ gameId: 88, status: 'done' }])
  })

  it('finishes the last report even when game start arrives during the first save', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420, selectId: 'quick' })
    const previous = advanceDraftAdvice(
      null,
      look({
        pickTurn: true,
        enemyPicks: [4],
        opponent: { championId: 4, source: 'mixed', probability: 0.72, originalProbability: 0.65 }
      }),
      START
    )!
    const atLock = advanceDraftAdvice(
      previous,
      look({
        ownPick: 103,
        opponent: { championId: 4, source: 'mixed', probability: 0.72, originalProbability: 0.65 }
      }),
      START + 100
    )!
    const changed = advanceDraftAdvice(atLock, look({ ownPick: 61, role: 'top' }), START + 500)!
    const first = h.records.report('420:quick', atLock)
    const last = h.records.report('420:quick', changed)
    h.change({ phase: 'GameStart', gameId: 9001 })
    await Promise.all([first, last, h.settle()])
    const rows = await h.records.query()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      status: 'pending',
      gameId: 9001,
      advice: {
        pick: { own: 61, atLock: { championId: 103, role: 'middle' } },
        opponent: { atLock: { championId: 4, originalProbability: 0.65 } }
      }
    })
    expect(await h.records.report('420:quick', advice({ gameId: 9999 }))).toBe(false)
    expect((await h.rows())[0].gameId).toBe(9001)
  })

  it('does not query a seated linked account or retain its subscription after switching accounts', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.b)
    await playSelect(h, 9001)
    await h.set({ phase: 'Lobby' })
    await h.login(ACCOUNTS.a)
    await h.accounts.setLinked('acc-b', true)
    expect(await h.records.query()).toHaveLength(1)
    await h.set({ phase: 'ChampSelect', queueId: 420, seated: ['acc-b'] })
    expect(await h.records.query()).toEqual([])
    expect(h.loadMastery).not.toHaveBeenCalled()
    h.loadHistory.mockClear()
    await h.records.complete(true)
    expect(h.loadHistory).not.toHaveBeenCalled()
    await h.set({ seated: [] })
    expect(await h.records.query()).toHaveLength(1)
    expect(h.loadMastery).toHaveBeenCalledTimes(1)
    const stale = h.records.query()
    h.change({ account: ACCOUNTS.d })
    expect(h.links.accounts).toEqual([])
    expect(await stale).toEqual([])
    await h.settle()
    expect(await h.records.query()).toEqual([])
  })

  it('rejects mismatched queues and defers a contradictory result rather than training on it', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420 })
    expect(await h.records.report('710:test', advice({ mode: 'scouted', queueId: 710 }))).toBe(
      false
    )
    expect(await h.records.report('420:test', advice({ mode: 'scouted' }))).toBe(false)
    await playSelect(h, 9010)
    h.histories.set('acc-a', [playedGame(9010, 'acc-a', { queueId: 440 })])
    await h.set({ phase: 'Lobby' })
    await h.records.complete(true)
    expect((await h.rows())[0].status).toBe('pending')
    h.histories.set('acc-a', [playedGame(9010, 'acc-a')])
    await h.records.complete(true)
    expect((await h.rows())[0].status).toBe('done')
  })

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
        enemyPicks: [62],
        opponent: { championId: 62, source: 'mixed', probability: 0.3 }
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
    await h.set({ phase: 'ChampSelect', queueId: 710, selectId: '0' })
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

  it('withdraws a conflicting start id and waits for one unclaimed game of the locked champion', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 710, selectId: '0' })
    await h.records.report('710:0', advice({ queueId: 710, mode: 'scouted', pick: { own: 103 } }))
    h.clock.now += 4 * MINUTE
    h.change({ phase: 'GameStart', gameId: 111 })
    await h.set({ phase: 'InProgress', gameId: 222 })
    expect(await h.rows()).toMatchObject([{ status: 'pending', gameId: null }])
    h.clock.now += 30 * MINUTE
    const previous = playedGame(111, 'acc-a', { queueId: 710, gameCreation: START - 33 * MINUTE })
    const actual = playedGame(222, 'acc-a', { queueId: 710 })
    h.histories.set('acc-a', [previous, actual, { ...actual, gameId: 333 }])
    await h.set({ phase: 'EndOfGame' })
    await h.records.complete(true)
    expect(await h.rows()).toMatchObject([{ status: 'pending', gameId: null }])
    h.histories.set('acc-a', [previous, actual])
    await h.records.complete(true)
    expect(await h.rows()).toMatchObject([{ status: 'done', gameId: 222 }])
  })

  it('repairs stale inferred ids on restart without double claiming an older game or overriding a trade', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await h.set({ phase: 'ChampSelect', queueId: 420, selectGameId: 101 })
    await h.records.report('420:select-1', advice({ gameId: 101, pick: { own: 238 } }))
    await h.set({ phase: 'InProgress', gameId: 100 })
    h.clock.now += 32 * MINUTE
    h.histories.set('acc-a', [playedGame(101, 'acc-a')])
    await h.set({ phase: 'Lobby', selectGameId: 0 })
    await h.records.complete(true)
    const [old] = await h.rows()
    expect(old).toMatchObject({ gameId: 101, status: 'done' })
    // Earlier builds persisted an id from the first playing event even when it was stale.
    for (const gameId of [101, 102]) {
      await h.entities.saveRecord(
        Object.assign(new DraftAdviceRecordEntity(), old, {
          id: undefined,
          draftKey: '420:0',
          createdAt: h.clock.now,
          updatedAt: h.clock.now,
          gameId,
          advice: JSON.stringify(advice({ pick: { own: 103 } })),
          status: 'pending',
          outcome: null
        })
      )
      h.clock.now += 32 * MINUTE
    }
    const games = [101, 102, 103].map((id, index) =>
      playedGame(id, 'acc-a', { gameCreation: START + (5 + index * 32) * MINUTE })
    )
    h.histories.set('acc-a', games)
    await h.records.complete(true)
    expect((await h.rows()).map((row) => [row.gameId, row.status])).toEqual([
      [101, 'done'],
      [102, 'done'],
      [103, 'done']
    ])
  })

  it('does not replace a still-uncorroborated transition id with another match during a delayed update', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    await playSelect(h, 99)
    const actual = playedGame(99, 'acc-a')
    h.histories.set('acc-a', [playedGame(98, 'acc-a'), { ...actual, gameCreation: undefined }])
    await h.set({ phase: 'EndOfGame' })
    await h.records.complete(true)
    expect(await h.rows()).toMatchObject([{ status: 'pending', gameId: 99 }])
    h.histories.set('acc-a', [playedGame(98, 'acc-a'), actual])
    await h.records.complete(true)
    expect(await h.rows()).toMatchObject([{ status: 'done', gameId: 99 }])
  })

  it('lets history resolve a transient lobby only when the playing session corroborates this select', async () => {
    const h = await createHarness()
    await h.login(ACCOUNTS.a)
    for (const [index, entry] of [
      { gameId: 199, playingSeats: ['acc-a'] },
      { gameId: 201, playingSeats: ['acc-b'] },
      { gameId: 202, playingSeats: ['acc-a'], spectating: true },
      { gameId: 203, playingSeats: ['acc-a'] }
    ].entries()) {
      const id = 200 + index
      await h.set({
        phase: 'ChampSelect',
        queueId: 420,
        selectGameId: id,
        flowPhase: null,
        spectating: false
      })
      await h.records.report('420:select-1', advice({ gameId: id }))
      await h.set({ phase: 'Lobby', flowPhase: 'InProgress', ...entry })
      h.clock.now += MINUTE
    }
    expect((await h.rows()).map((row) => row.status)).toEqual([
      'no-game',
      'no-game',
      'no-game',
      'open'
    ])
    await h.set({ phase: 'InProgress' })
    h.clock.now += 30 * MINUTE
    h.histories.set('acc-a', [playedGame(203, 'acc-a')])
    await h.set({ phase: 'EndOfGame', flowPhase: null })
    await h.records.complete(true)
    expect((await h.rows())[3]).toMatchObject({ gameId: 203, status: 'done' })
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
    await h.set({ phase: 'ChampSelect', queueId: 710, gameId: 0, selectId: 'select-2' })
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
      await h.set({ phase: 'ChampSelect', queueId: 420, selectId: account.puuid })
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
    await h.set({ phase: 'ChampSelect', queueId: 420, gameId: 0, selectId: 'select-2' })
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

    h.change({ phase: 'ChampSelect', queueId: 420, gameId: 0, selectId: 'select-2' })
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
