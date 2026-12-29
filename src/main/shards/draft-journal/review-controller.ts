import { draftKeyForSession } from '@shared/shards/draft-journal'
import type { DraftReviewGame } from '@shared/shards/draft-journal/review'
import {
  ONGOING_GAME_DRAFT_HISTORY_DAYS,
  draftRole
} from '@shared/shards/ongoing-game/draft-history'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'

import {
  type DraftJournalMainContext,
  type DraftJournalOwner,
  currentDraftJournalOwner,
  currentDraftSession,
  linkedDraftOwners
} from './context'
import type { DraftJournalEntityLoader } from './journal-entity-loader'

interface ReviewScope {
  key: string
  queueId: DraftReviewGame['queueId']
  gameId: number
  owners: DraftJournalOwner[]
  champions: Record<number, { id: number }>
}

// Only the fields used by this reader, in the order projected by listReviewRows. The v1 writer
// stores one snapshot slot per minute even when it could not recover the underlying frame.
const seat = z.int().min(1).max(10)
const identity = z.object({
  gameId: z.int().positive(),
  sgpServerId: z.string(),
  puuid: z.string()
})
const projection = z.tuple([
  z.int().positive(),
  identity.extend({
    gameCreation: z.int().positive(),
    gameDuration: z.int().min(300).max(86_400),
    queueId: z.literal([420, 440]),
    patch: z.string().max(100),
    championId: z.int().positive(),
    position: z.enum(['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']),
    participantId: seat,
    teamId: z.literal([100, 200]),
    opponentId: seat,
    opponentChampionId: z.int().positive(),
    win: z.boolean()
  }),
  z
    .array(
      z.object({
        minute: z.literal([10, 15, 20]),
        timestamp: z.int().nonnegative().nullable(),
        personalGoldDiff: z.int().nullable(),
        personalCsDiff: z.int().nullable(),
        teamGoldDiff: z.int().nullable()
      })
    )
    .length(3),
  z.object({
    expectedFrames: z.int().positive(),
    missingFrames: z.int().nonnegative(),
    timelineCoverage: z.number().min(0).max(1),
    validGoldSnapshots: z.int().nonnegative(),
    validCsSnapshots: z.int().nonnegative(),
    validTeamSnapshots: z.int().nonnegative(),
    eventCoverage: z.enum(['complete', 'partial']),
    warnings: z.array(z.string().max(1000)).max(100)
  })
])

function reviewGame(
  row: unknown,
  owner: DraftJournalOwner,
  scope: ReviewScope,
  now: number
): DraftReviewGame | null {
  const parsed = projection.safeParse(row)
  if (!parsed.success) return null
  const [savedAt, meta, snapshots, quality] = parsed.data
  const created = meta.gameCreation
  const duration = meta.gameDuration * 1000
  const endedAt = created + duration
  const role = draftRole(meta.position)
  const own = meta.championId
  const opponent = meta.opponentChampionId
  if (
    meta.puuid !== owner.puuid ||
    meta.sgpServerId !== owner.sgpServerId ||
    meta.queueId !== scope.queueId ||
    meta.gameId === scope.gameId ||
    created < now - ONGOING_GAME_DRAFT_HISTORY_DAYS * 86_400_000 ||
    savedAt < endedAt ||
    savedAt > now ||
    !role ||
    meta.participantId === meta.opponentId ||
    own === opponent ||
    scope.champions[own]?.id !== own ||
    scope.champions[opponent]?.id !== opponent
  )
    return null

  const { expectedFrames, missingFrames } = quality
  if (
    expectedFrames !== Math.floor(meta.gameDuration / 60) + 1 ||
    missingFrames > expectedFrames ||
    Math.abs(quality.timelineCoverage - (expectedFrames - missingFrames) / expectedFrames) > 1e-9 ||
    new Set(snapshots.map((s) => s.minute)).size !== 3 ||
    quality.validGoldSnapshots !== snapshots.filter((s) => s.personalGoldDiff !== null).length ||
    quality.validCsSnapshots !== snapshots.filter((s) => s.personalCsDiff !== null).length ||
    quality.validTeamSnapshots !== snapshots.filter((s) => s.teamGoldDiff !== null).length
  )
    return null

  let gold10: number | null = null
  for (const { minute, timestamp, personalGoldDiff, personalCsDiff, teamGoldDiff } of snapshots) {
    if (timestamp === null) {
      if (personalGoldDiff !== null || personalCsDiff !== null || teamGoldDiff !== null) return null
      continue
    }
    const target = minute * 60_000
    // Same clock units, tolerance and final-frame rounding as review-studio/analysis.
    if (duration < target || timestamp > duration + 1000 || Math.abs(timestamp - target) > 10_000)
      return null
    if (minute === 10) {
      if (personalGoldDiff !== null && Math.abs(personalGoldDiff) > 20_000) return null
      gold10 = personalGoldDiff
    }
  }
  return {
    gameId: meta.gameId,
    queueId: meta.queueId,
    role,
    created,
    endedAt,
    own,
    opponent,
    won: meta.win,
    gold10
  }
}

/** The caller never supplies an account, queue, archive key or region. */
export class DraftReviewController {
  private _disposed = false
  private _pending?: { scope: ReviewScope; result: Promise<DraftReviewGame[]> }

  constructor(
    private readonly _context: DraftJournalMainContext,
    private readonly _entities: DraftJournalEntityLoader,
    private readonly _enabled: () => boolean
  ) {}

  watch() {
    // Revoke an in-flight read even on A -> B -> A or off -> on before SQLite returns.
    this._context.mobxUtils.reaction(
      () => this._scope(),
      () => {
        this._pending = undefined
      },
      { equals: (a, b) => a?.key === b?.key && a?.champions === b?.champions }
    )
  }

  dispose() {
    this._disposed = true
    this._pending = undefined
  }

  private _scope(): ReviewScope | null {
    if (this._disposed || !this._context.state.available || !this._enabled()) return null
    const { gameflow, gameData } = this._context.leagueClient.data
    const flow = gameflow.session
    const game = flow?.gameData
    const queue = game?.queue
    const owner = currentDraftJournalOwner(this._context)
    const session = currentDraftSession(this._context)
    if (
      !owner ||
      !session ||
      !game ||
      !queue ||
      gameflow.phase !== 'ChampSelect' ||
      flow?.phase !== 'ChampSelect' ||
      game.isCustomGame ||
      queue.isCustom ||
      (queue.id !== 420 && queue.id !== 440) ||
      (queue.gameMode && queue.gameMode !== 'CLASSIC') ||
      (queue.mapId > 0 && queue.mapId !== 11) ||
      (flow.map?.id > 0 && flow.map.id !== 11) ||
      (session.queueId > 0 && session.queueId !== queue.id) ||
      session.theirTeam?.length > 5 ||
      !gameData?.champions ||
      !Object.keys(gameData.champions).length
    )
      return null

    // [lolps] The game being drafted, whose own archive entry is left out. Only the champion
    // select names it. The game-flow session's `gameData.gameId` is neither compared with it nor
    // used in its place: during a champion select that number is still the id of the game
    // before (0 before the first game of a client run; the client's own logs of 2026-12-28).
    // Compared, it kept the archive from being read at all from the second game on; used in
    // its place, it would leave out the game that was just played.
    const gameId = session.gameId > 0 ? session.gameId : 0
    const owners = [owner, ...linkedDraftOwners(this._context)]
    return {
      key: JSON.stringify([draftKeyForSession(queue.id, session), gameId, owners]),
      queueId: queue.id,
      gameId,
      owners,
      champions: gameData.champions
    }
  }

  query(): Promise<DraftReviewGame[]> {
    const scope = this._scope()
    if (!scope) return Promise.resolve([])
    if (this._pending?.scope.key === scope.key && this._pending.scope.champions === scope.champions)
      return this._pending.result
    const result = this._read(scope).finally(() => {
      if (this._pending?.scope === scope) this._pending = undefined
    })
    this._pending = { scope, result }
    return result
  }

  private async _read(scope: ReviewScope): Promise<DraftReviewGame[]> {
    const games: DraftReviewGame[] = []
    const seen = new Set<number>()
    const disputed = new Set<number>()
    for (const owner of scope.owners) {
      // better-sqlite3 executes synchronously. Yield between indexed reads, including before
      // the first, so that queued account/seat changes and simultaneous windows get a turn.
      await setImmediate()
      if (this._pending?.scope !== scope) return []
      try {
        const rows = await this._entities.listReviewRows(owner)
        if (this._pending?.scope !== scope) return []
        const now = this._context.now()
        for (const row of rows) {
          // Even if the other account had no identifiable lane or opponent, its participation
          // still rules out treating the same game as uncontested personal evidence.
          const meta = Array.isArray(row) ? identity.safeParse(row[1]).data : null
          if (!meta || meta.puuid !== owner.puuid || meta.sgpServerId !== owner.sgpServerId)
            continue
          if (seen.has(meta.gameId)) disputed.add(meta.gameId)
          seen.add(meta.gameId)
          const game = reviewGame(row, owner, scope, now)
          if (game) games.push(game)
        }
      } catch {
        // Query errors can include the key, which contains the account. Never log them.
        this._context.logger.warn('Local review archive could not be read')
        return []
      }
    }
    const current = this._scope()
    if (current?.key !== scope.key || current.champions !== scope.champions) return []
    for (const game of games) if (disputed.has(game.gameId)) game.disputed = true
    return games
  }
}
