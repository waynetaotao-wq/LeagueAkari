import type { DraftReviewGame } from '@shared/shards/draft-journal/review'
import type { SgpGameDetailsLol, SgpGameSummaryLol } from '@shared/types/sgp/match-history'
import { observable, reaction, runInAction } from 'mobx'
import { DataSource } from 'typeorm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DraftOwnAccountLinks } from '../ongoing-game/draft-history-loader'
import { StorageDatabaseLifecycle } from '../storage/database-lifecycle'
import { EncounteredGame } from '../storage/entities/EncounteredGame'
import { Setting } from '../storage/entities/Settings'
import { createStorageTestContext, isSqliteAvailable } from '../storage/test-database'
import type { DraftJournalMainContext } from './context'
import { DraftJournalIpcHandlers } from './ipc-handlers'
import { DraftJournalEntityLoader } from './journal-entity-loader'
import { DraftReviewController } from './review-controller'

vi.mock('@main/native', () => ({ magic: vi.fn() }))

const NOW = 1_800_000_000_000
const CREATED = NOW - 3_600_000
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
})

async function setup() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  const database = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [Setting, EncounteredGame]
  })
  await new StorageDatabaseLifecycle(createStorageTestContext().context).initialize(database)
  cleanups.push(() => database.destroy())

  // Use the same parser, normalized archive and TypeORM JSON column as the app. Load the
  // renderer-only writer through Vitest, without importing the renderer into the main build.
  const { createReviewFixture } = await vi.importActual<{
    createReviewFixture(options: { gameId: number; duration?: number }): {
      summary: SgpGameSummaryLol
      details: SgpGameDetailsLol
    }
  }>('@renderer-shared/components/review-studio/test-fixtures')
  const { parseReviewMatch } = await vi.importActual<{
    parseReviewMatch(
      summary: SgpGameSummaryLol,
      details: SgpGameDetailsLol,
      target: string,
      server: string
    ): { ok: true; match: unknown } | { ok: false; reason: string }
  }>('@renderer-shared/components/review-studio/analysis')
  const { writeReviewArchive } = await vi.importActual<{
    writeReviewArchive(storage: unknown, scope: unknown, matches: unknown[]): Promise<unknown>
  }>('@renderer-shared/components/review-studio/archive')
  const storage = {
    async get(namespace: string, name: string) {
      return (await database.manager.findOneBy(Setting, { key: `${namespace}/${name}` }))?.value
    },
    async set(namespace: string, name: string, value: unknown) {
      await database.manager.save(Setting.create(`${namespace}/${name}`, value))
    }
  }
  async function archive(
    gameId: number,
    options: {
      owner?: string
      target?: string
      server?: string
      queueId?: number
      duration?: number
      noTen?: boolean
    } = {}
  ) {
    const owner = options.owner ?? 'player-8'
    const target = options.target ?? owner
    const server = options.server ?? 'TEST'
    const { summary, details } = createReviewFixture({ gameId, duration: options.duration })
    summary.json.gameCreation = CREATED
    summary.json.gameStartTimestamp = CREATED
    summary.json.gameEndTimestamp = CREATED + summary.json.gameDuration * 1000
    summary.json.queueId = options.queueId ?? 420
    if (options.noTen)
      details.json.frames = details.json.frames.filter((frame) => frame.timestamp !== 600_000)
    const result = parseReviewMatch(summary, details, target, server)
    if (!result.ok) throw new Error(result.reason)
    await writeReviewArchive(
      storage,
      {
        ownerPuuid: owner,
        ownerServerId: server,
        targetPuuid: target,
        targetServerId: server
      },
      [result.match]
    )
  }

  const control = observable({
    enabled: true,
    puuid: 'player-8',
    server: 'TEST',
    queueId: 420,
    phase: 'ChampSelect',
    selecting: true,
    spectating: false,
    local: 'player-8',
    enemy: '',
    ally: '',
    sessionId: 'draft-a',
    // As in a real champion select: the game-flow session still carries the id of the game
    // before, the champion select names the game being drafted.
    gameId: 998,
    selectedGameId: 999,
    champions: { 103: { id: 103 }, 238: { id: 238 } } as Record<number, { id: number }>
  })
  const update = (values: Partial<typeof control>) =>
    runInAction(() => Object.assign(control, values))
  const links = new DraftOwnAccountLinks()
  const warn = vi.fn()
  const calls = new Map<string, (...args: unknown[]) => Promise<DraftReviewGame[]>>()
  const context = {
    namespace: 'draft-journal-main',
    ipc: {
      onCall: (_: string, key: string, fn: (...args: unknown[]) => Promise<DraftReviewGame[]>) =>
        calls.set(key, fn)
    },
    state: { available: true },
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => {
        const stop = reaction(...args)
        cleanups.push(stop)
        return stop
      }
    },
    now: () => Date.now(),
    storage: { dataSource: database },
    logger: { warn },
    leagueClient: {
      state: { isConnected: true },
      data: {
        gameData: {
          get champions() {
            return control.champions
          }
        },
        summoner: {
          get me() {
            return { puuid: control.puuid }
          }
        },
        gameflow: {
          get phase() {
            return control.phase
          },
          get session() {
            return {
              phase: control.selecting ? 'ChampSelect' : 'InProgress',
              gameData: {
                gameId: control.gameId,
                queue: { id: control.queueId, gameMode: 'CLASSIC', mapId: 11 }
              }
            }
          }
        },
        champSelect: {
          get session() {
            return {
              gameId: control.selectedGameId,
              id: control.sessionId,
              localPlayerCellId: 0,
              isSpectating: control.spectating,
              myTeam: Array.from({ length: 5 }, (_, cellId) => ({
                cellId,
                puuid: [control.local, control.ally][cellId] ?? ''
              })),
              theirTeam: control.enemy ? [{ cellId: 5, puuid: control.enemy }] : []
            }
          }
        }
      }
    },
    ownAccountLinks: links,
    sgp: {
      state: {
        get availability() {
          return { sgpServerId: control.server }
        }
      }
    }
  } as unknown as DraftJournalMainContext
  const entities = new DraftJournalEntityLoader(context.storage)
  const reviews = new DraftReviewController(context, entities, () => control.enabled)
  reviews.watch()
  cleanups.push(() => reviews.dispose())
  new DraftJournalIpcHandlers(context, {} as never, {} as never, reviews).register()
  const query = (...args: unknown[]) => calls.get('queryReviewGames')!({}, ...args)
  return { database, archive, control, update, links, entities, reviews, query, warn }
}

describe.skipIf(!isSqliteAvailable)('local draft review evidence', () => {
  it('reads only this account’s self-target archive for this ranked queue, without leaking identity or inventing a missing gold gap', async () => {
    const h = await setup()
    await h.archive(11)
    await h.archive(12, { noTen: true })
    await h.archive(13, { duration: 540 })
    await h.archive(14, { queueId: 440 })
    await h.archive(15, { queueId: 430 })
    await h.archive(16, { target: 'player-3' })
    await h.archive(17, { owner: 'player-3', target: 'player-8' })
    await h.archive(18, { server: 'OTHER' })
    await h.archive(999)
    const expected = {
      gameId: 11,
      queueId: 420,
      role: 'middle',
      created: CREATED,
      endedAt: CREATED + 1_500_000,
      own: 238,
      opponent: 103,
      won: true,
      gold10: 600
    }
    const games = await h.query({
      ownerPuuid: 'player-3',
      targetPuuid: 'player-8',
      server: 'OTHER'
    })
    expect(games.sort((a, b) => a.gameId - b.gameId)).toEqual([
      expected,
      { ...expected, gameId: 12, gold10: null },
      { ...expected, gameId: 13, endedAt: CREATED + 540_000, gold10: null }
    ])
    h.update({ queueId: 440 })
    expect(await h.query()).toEqual([{ ...expected, gameId: 14, queueId: 440 }])
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('keeps duplicate games visible to the learner, and withdraws both allied and enemy seats from linked accounts', async () => {
    const h = await setup()
    await h.archive(21)
    await h.archive(21, { owner: 'player-3' })
    await h.archive(22, { owner: 'player-3' })
    await h.archive(23, { owner: 'player-3', server: 'OTHER' })
    const ids = async () => (await h.query()).map((row) => row.gameId).sort()
    h.links.set([{ sgpServerId: 'OTHER', puuid: 'player-3' }])
    expect(await ids()).toEqual([21])
    h.links.set([{ sgpServerId: 'TEST', puuid: 'player-3' }])
    expect(await ids()).toEqual([21, 21, 22])
    expect(await h.query()).toContainEqual(
      expect.objectContaining({
        gameId: 21,
        own: 103,
        opponent: 238,
        gold10: -600,
        won: false,
        disputed: true
      })
    )
    await h.archive(21, { owner: 'player-2' })
    // This account played top, with no verified champion dictionary entry in this fixture.
    h.links.set([{ sgpServerId: 'TEST', puuid: 'player-2' }])
    expect(await h.query()).toEqual([expect.objectContaining({ gameId: 21, disputed: true })])
    h.links.set([{ sgpServerId: 'TEST', puuid: 'player-3' }])
    h.update({ enemy: 'player-3' })
    expect(await ids()).toEqual([21])
    h.update({ enemy: '', ally: 'player-3' })
    expect(await ids()).toEqual([21])
  })

  // [lolps] The client writes the game-flow game id when a game starts and leaves it until the
  // next one starts: during a champion select it is 0 (the first select of a client run) or the
  // id of the game before (every later one; the client's own logs of 2026-12-28), never the id
  // of the champion select. The archive is read whichever it is; the game left out is the one
  // the champion select names, and the game before is an ordinary finished game.
  it.each([
    ['0, the first champion select of a client run', 0],
    ['the id of the game before, every later champion select', 998],
    ['this game’s id, in the moment the game starts', 999]
  ])('reads the archive when the game-flow session carries %s', async (_what, flowGameId) => {
    const h = await setup()
    await h.archive(41)
    await h.archive(998)
    await h.archive(999)
    h.update({ gameId: flowGameId, selectedGameId: 999 })
    expect((await h.query()).map((row) => row.gameId).sort()).toEqual([41, 998])
    // A champion select that does not name its game leaves nothing out, and certainly not the
    // game the game-flow session happens to carry.
    h.update({ selectedGameId: 0 })
    expect((await h.query()).map((row) => row.gameId).sort()).toEqual([41, 998, 999])
  })

  it('does no database work outside a live authorized selection, and reevaluates champion IDs on catalogue change', async () => {
    const h = await setup()
    await h.archive(31)
    const read = vi.spyOn(h.entities, 'listReviewRows')
    for (const override of [
      { enabled: false },
      { phase: 'InProgress' },
      { selecting: false },
      { queueId: 710 },
      { queueId: 700 },
      { spectating: true },
      { server: 'TENCENT_' },
      { puuid: 'player-3' },
      { ally: 'player-8' },
      { champions: {} }
    ]) {
      const previous = { ...h.control }
      h.update(override)
      expect(await h.query()).toEqual([])
      h.update(previous)
    }
    expect(read).not.toHaveBeenCalled()
    const champions = h.control.champions
    h.update({ champions: { ...champions, 103: { id: 999 } } })
    expect(await h.query()).toEqual([])
    h.update({ champions })
    expect(await h.query()).toHaveLength(1)
  })

  it('rejects malformed rows, invalid timing, mismatched identities, duplicated snapshots and unknown versions', async () => {
    const h = await setup()
    await h.archive(41)
    const [entry] = await h.database.manager.find(Setting)
    const record = entry.value.records[0]
    const malformed = [
      { puuid: 'player-3' },
      { sgpServerId: 'OTHER' },
      { opponentId: 8 },
      { opponentId: null },
      { opponentChampionId: 238 },
      { position: 'UNKNOWN' },
      { win: 1 },
      { gameDuration: 299 },
      { gameCreation: NOW - 91 * 86_400_000 },
      { gameCreation: NOW }
    ].map((overrides, i) => ({
      ...record,
      match: { ...record.match, meta: { ...record.match.meta, gameId: i + 50, ...overrides } }
    }))
    const corrupt = [
      { minute: 15 },
      { timestamp: 610_001 },
      { timestamp: null },
      { personalGoldDiff: 0.4 },
      { personalGoldDiff: 999_999 },
      { personalGoldDiff: null }
    ].map((overrides, i) => {
      const clone = structuredClone(record)
      clone.match.meta.gameId = i + 60
      Object.assign(clone.match.snapshots[0], overrides)
      return clone
    })
    record.match.snapshots[0].personalGoldDiff = 0
    const payload = { version: 1, records: [null, {}, ...malformed, ...corrupt, record] }
    await h.database.manager.save(Setting.create(entry.key, payload))
    expect(await h.query()).toEqual([expect.objectContaining({ gameId: 41, gold10: 0 })])
    await h.database.manager.save(Setting.create(entry.key, { ...payload, version: 2 }))
    expect(await h.query()).toEqual([])
    await h.database.query('UPDATE Settings SET value=?', ['not JSON'])
    expect(await h.query()).toEqual([])
  })

  it('projects a full archive without passing stored events to the learner or writing anything back', async () => {
    const h = await setup()
    await h.archive(80)
    const [entry] = await h.database.manager.find(Setting)
    const record = entry.value.records[0]
    const events = Array.from({ length: 100 }, (_, i) => ({
      id: 'kill-' + i,
      timestamp: i * 60,
      type: 'kill',
      killerId: 3,
      victimId: 8,
      assistingParticipantIds: [],
      teamId: 200,
      position: null,
      shutdownBounty: 0,
      buildingType: null,
      laneType: null,
      monsterType: null,
      monsterSubType: null
    }))
    const records = Array.from({ length: 200 }, (_, i) => ({
      ...record,
      match: { ...record.match, events, meta: { ...record.match.meta, gameId: 100 + i } }
    }))
    const payload = JSON.stringify({ version: 1, records })
    await h.database.query('UPDATE Settings SET value=?', [payload])
    const games = await h.query()
    expect(games).toHaveLength(200)
    expect(JSON.stringify(games)).not.toContain('kill-')
    expect((await h.database.query('SELECT value FROM Settings'))[0].value).toBe(payload)
  })

  it('interrupts an in-flight read before the next account if the linked account takes a seat', async () => {
    const h = await setup()
    await h.archive(81)
    h.links.set([{ sgpServerId: 'TEST', puuid: 'player-3' }])
    const read = h.entities.listReviewRows.bind(h.entities)
    const requests = vi
      .spyOn(h.entities, 'listReviewRows')
      .mockImplementationOnce(async (owner) => {
        const rows = await read(owner)
        h.update({ enemy: 'player-3' })
        return rows
      })
    expect(await h.query()).toEqual([])
    expect(requests).toHaveBeenCalledTimes(1)
    expect(await h.query()).toEqual([expect.objectContaining({ gameId: 81 })])
  })

  it('coalesces simultaneous windows and cancels a pending read when an account changes even if it immediately returns', async () => {
    const h = await setup()
    await h.archive(71)
    const read = vi.spyOn(h.entities, 'listReviewRows')
    const pair = await Promise.all([h.query(), h.query()])
    expect(read).toHaveBeenCalledTimes(1)
    expect(pair.map((rows) => rows.length)).toEqual([1, 1])
    const pending = h.query()
    h.update({ puuid: 'player-3', local: 'player-3' })
    h.update({ puuid: 'player-8', local: 'player-8' })
    expect(await pending).toEqual([])
    expect(read).toHaveBeenCalledTimes(1)
    const current = h.query()
    h.update({ enabled: false })
    h.update({ enabled: true })
    expect(await current).toEqual([])
    const last = h.query()
    h.reviews.dispose()
    expect(await last).toEqual([])
  })
})
