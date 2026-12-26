import {
  DRAFT_JOURNAL_QUEUES,
  type DraftAdviceRecordDto,
  type DraftAdviceSnapshot,
  type DraftOutcome,
  type DraftOutcomeGame,
  draftKeyForSession,
  isDraftAccountId,
  isSameDraft,
  matchDraftGame,
  mergeDraftAdvice,
  plausibleDraftStart,
  readDraftOutcome,
  sanitizeDraftAdviceSnapshot,
  sanitizeDraftAdviceSummary,
  sanitizeDraftKey,
  sanitizeDraftManualChoices
} from '@shared/shards/draft-journal'
import { describeDraftRequestFailure, draftRole } from '@shared/shards/ongoing-game/draft-history'
import { isInActiveGame } from '@shared/types/league-client/gameflow'
import { compareStructural } from 'mobx'

import { DraftAdviceRecordEntity } from '../storage/entities/DraftAdviceRecord'
import type { DraftJournalClientDataLoader } from './client-data-loader'
import {
  DRAFT_OUTCOME_FOLLOW_UP_DELAYS_MS,
  DRAFT_OUTCOME_GIVE_UP_MS,
  DRAFT_OUTCOME_HISTORY_COUNT,
  DRAFT_OUTCOME_HISTORY_COUNT_OLD,
  DRAFT_OUTCOME_MIN_INTERVAL_MS,
  DRAFT_OUTCOME_OLD_ROW_MS,
  DRAFT_OUTCOME_READ_TIMEOUT_MS,
  DRAFT_RECORD_LATE_REPORT_MS,
  DRAFT_RECORD_NO_GAME_AFTER_MS,
  DRAFT_RECORD_REOPEN_MS,
  DRAFT_RECORD_STALE_MS,
  type DraftJournalMainContext,
  type DraftJournalOwner,
  currentDraftJournalOwner,
  currentDraftSession,
  draftOutcomeBackoff,
  linkedDraftOwners,
  withTimeLimit
} from './context'
import type { DraftJournalEntityLoader } from './journal-entity-loader'

/** The champion select the client is in, as the main process follows it. */
interface DraftSelect {
  owner: DraftJournalOwner
  queueId: number
  recordId: number | null
  draftKey: string | null
  /** What was reported last, whether or not it could be stored: the log line is written from it. */
  last: DraftAdviceSnapshot | null
  endedAt: number | null
  /** Only the uninterrupted playing phases that immediately followed this select can fill a blank id. */
  awaitingGameId: boolean
  /** Zero until the first playing session, null after conflicting ids. */
  startedGameId: number | null
  /** A client session went away while the gameflow phase still said ChampSelect. */
  interrupted: boolean
}

interface ClientDraftState {
  owner: string
  phase: string | null
  flowPhase: string | null
  matchingPlayer: boolean
  queueId: number
  gameId: number
  sessionKey: string | null
  sessionGameId: number
}

function playing(phase: string | null) {
  return phase === 'GameStart' || phase === 'InProgress' || phase === 'Reconnect'
}

function selectFor(owner: DraftJournalOwner, queueId: number): DraftSelect {
  return {
    owner,
    queueId,
    recordId: null,
    draftKey: null,
    last: null,
    endedAt: null,
    awaitingGameId: false,
    startedGameId: 0,
    interrupted: false
  }
}

/** A placeholder is shared across unrelated drafts. Reopen it only on positive progress evidence. */
function canResume(key: string, stored: DraftAdviceSnapshot, next: DraftAdviceSnapshot) {
  if (!isSameDraft(stored, next)) return false
  return (
    key !== `${stored.queueId}:0` ||
    stored.enemyPicks.length > 0 ||
    stored.allBans.length > 0 ||
    (stored.pick.own > 0 && stored.pick.own === next.pick.own)
  )
}

const END_OF_GAME_PHASES = ['WaitingForStats', 'PreEndOfGame', 'EndOfGame']

function readAdvice(text: string): DraftAdviceSnapshot | null {
  try {
    return sanitizeDraftAdviceSnapshot(JSON.parse(text))
  } catch {
    return null
  }
}

function readOutcome(text: string | null): DraftOutcome | null {
  if (!text) return null
  try {
    const value = JSON.parse(text) as Partial<DraftOutcome> | null
    if (!value || !['win', 'loss', 'remake'].includes(value.result as string)) return null
    const id = (input: unknown) =>
      typeof input === 'number' && Number.isInteger(input) && input > 0 ? input : 0
    return {
      result: value.result!,
      ...(typeof value.endedAt === 'number' &&
      Number.isSafeInteger(value.endedAt) &&
      value.endedAt > 0
        ? { endedAt: value.endedAt }
        : {}),
      ownChampionId: id(value.ownChampionId),
      playedRole: draftRole(typeof value.playedRole === 'string' ? value.playedRole : null),
      laneOpponentChampionId: id(value.laneOpponentChampionId) || null,
      enemyChampionIds: (Array.isArray(value.enemyChampionIds) ? value.enemyChampionIds : [])
        .map(id)
        .filter(Boolean)
        .slice(0, 5)
    }
  } catch {
    return null
  }
}

/**
 * Follows the champion select the client is in and keeps what belongs to it:
 *
 * - one row per select: what the advisor showed (reported by the window that runs it), then,
 *   after the game, what match history says happened;
 * - what the other windows are told while it runs: the first cards, and the choices the user
 *   made by hand. These live in memory only and need no table.
 *
 * Which select a report belongs to, and whose it is, is decided here from the client's own
 * state; a window only supplies the content, which is rebuilt field by field before it is kept.
 */
export class DraftAdviceRecordController {
  /** Database work, one piece at a time. Nothing in it waits for the network. */
  private _queue: Promise<unknown> = Promise.resolve()
  /** Looks at match history, one at a time, beside the queue. */
  private _completion: Promise<void> = Promise.resolve()
  private _select: DraftSelect | null = null
  private _login = 0
  private _historyRequest?: AbortController
  private _lastCompletionAt = 0
  /** The game whose end the planned looks were scheduled for. */
  private _followUpsFor = ''
  private readonly _followUpTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly _lifetime = new AbortController()

  constructor(
    private readonly _context: DraftJournalMainContext,
    private readonly _entities: DraftJournalEntityLoader,
    private readonly _client: DraftJournalClientDataLoader
  ) {}

  watch() {
    const { mobxUtils, leagueClient } = this._context
    mobxUtils.reaction(
      () => {
        const owner = currentDraftJournalOwner(this._context)
        const { phase, session } = leagueClient.data.gameflow
        const selection = currentDraftSession(this._context)
        const queueId = session?.gameData?.queue?.id || selection?.queueId || 0
        const game = session?.gameData
        const seatsMatch = (slots: { puuid: string }[]) => {
          const seats = slots.map((slot) => slot?.puuid).filter(isDraftAccountId)
          return !seats.length || seats.filter((puuid) => puuid === owner?.puuid).length === 1
        }
        return {
          owner: owner ? `${owner.sgpServerId}:${owner.puuid}` : '',
          phase: phase ?? null,
          flowPhase: session?.phase ?? null,
          matchingPlayer:
            !game?.isCustomGame &&
            !game?.queue?.isCustom &&
            (!leagueClient.data.champSelect.session || !!selection) &&
            seatsMatch([...(game?.teamOne ?? []), ...(game?.teamTwo ?? [])]) &&
            seatsMatch(game?.playerChampionSelections ?? []),
          queueId,
          gameId: session?.gameData?.gameId ?? 0,
          sessionKey:
            selection && queueId && (!selection.queueId || selection.queueId === queueId)
              ? sanitizeDraftKey(draftKeyForSession(queueId, selection))
              : null,
          sessionGameId: selection?.gameId ?? 0
        }
      },
      (now, before) => this._follow(now, before ?? null),
      { fireImmediately: true, equals: compareStructural }
    )
  }

  dispose() {
    this._lifetime.abort()
    this._historyRequest?.abort()
    for (const timer of this._followUpTimers) clearTimeout(timer)
    this._followUpTimers.clear()
  }

  /** Resolves once every write queued so far is made and no look at match history is under way. */
  async whenIdle() {
    let queue: Promise<unknown>
    let completion: Promise<void>
    do {
      queue = this._queue
      completion = this._completion
      await queue
      await completion
    } while (queue !== this._queue || completion !== this._completion)
  }

  private _enqueue<T>(task: () => Promise<T>): Promise<T | undefined> {
    const run = this._queue.then(task).catch((error) => {
      this._context.logger.warn(
        `Draft record could not be updated: ${describeDraftRequestFailure(error)}`
      )
      return undefined
    })
    this._queue = run
    return run
  }

  private _follow(now: ClientDraftState, before: ClientDraftState | null) {
    const owner = currentDraftJournalOwner(this._context)
    const selecting = now.phase === 'ChampSelect' && owner !== null
    const current = this._liveSelect()
    if (now.owner !== before?.owner) {
      this._login++
      this._historyRequest?.abort()
      this._lastCompletionAt = 0
      this._followUpsFor = ''
      for (const timer of this._followUpTimers) clearTimeout(timer)
      this._followUpTimers.clear()
    }

    if (current && (!selecting || now.owner !== before?.owner)) {
      // Phase and session are separate feeds. A transient lobby contradicting the
      // very same playing session is not proof of a dodge. Let history decide.
      const uncertain =
        now.phase === 'Lobby' &&
        playing(now.flowPhase) &&
        now.matchingPlayer &&
        now.queueId === current.queueId &&
        now.gameId > 0 &&
        now.gameId === current.last?.gameId
      this._end(current, {
        ...now,
        // The account or the client went away mid-select: nothing can be concluded from that.
        lost: uncertain || now.phase === null || !owner || now.owner !== before?.owner
      })
    }
    if (now.owner !== before?.owner) this._select = null
    if (selecting) {
      const live = this._liveSelect()
      if (!live) this._select = selectFor(owner, now.queueId)
      else if (!live.draftKey) live.queueId = now.queueId
      else if (!now.sessionKey) live.interrupted = true
      else if (
        (live.queueId && now.queueId !== live.queueId) ||
        (live.last?.gameId && now.sessionGameId > 0 && now.sessionGameId !== live.last.gameId) ||
        (live.draftKey !== now.sessionKey &&
          live.draftKey !== `${now.queueId}:0` &&
          !(live.last?.gameId && live.last.gameId === now.sessionGameId))
      ) {
        // A replacement session may arrive without an intermediate Matchmaking event.
        this._end(live, { phase: 'Matchmaking', lost: false })
        this._select = selectFor(owner, now.queueId)
      } else if (live.draftKey !== now.sessionKey) {
        // The provisional id of a five-stack became known. This is still one row.
        const held = this._context.live.choices
        if (held?.draftKey === live.draftKey)
          this._context.live.setChoices({ ...held, draftKey: now.sessionKey })
      }
    }

    // The game id of a five-stack only shows up once the game has started.
    const ended = this._select && this._select.endedAt !== null ? this._select : null
    if (
      ended &&
      (!playing(now.phase) || now.owner !== before?.owner || now.flowPhase === 'WatchInProgress')
    )
      ended.awaitingGameId = false
    if (
      ended?.awaitingGameId &&
      now.matchingPlayer &&
      now.queueId === ended.queueId &&
      Number.isSafeInteger(now.gameId) &&
      now.gameId > 0 &&
      playing(now.flowPhase) &&
      now.gameId !== ended.startedGameId &&
      !ended.last?.gameId
    ) {
      // A first GameStart event can still carry the previous match. A conflicting
      // playing event withdraws the hint; only a unique history match can replace it.
      const previous = ended.startedGameId
      const next = previous ? null : now.gameId
      ended.startedGameId = next
      if (!next) ended.awaitingGameId = false
      void this._enqueue(async () => {
        if (!ended.recordId) return
        const row = await this._entities.findRecord(ended.recordId)
        if (!row || row.gameId !== (previous || null) || row.status !== 'pending') return
        if (readAdvice(row.advice)?.gameId) return
        row.gameId = next
        await this._entities.saveRecord(row)
        this._context.state.bumpRevision()
      })
    }

    if (owner && now.phase && END_OF_GAME_PHASES.includes(now.phase)) {
      // A game ends in several phases a few seconds apart: the looks are planned once for it.
      const game = `${now.gameId}:${ended?.recordId ?? 0}`
      if (game !== this._followUpsFor) {
        this._followUpsFor = game
        for (const timer of this._followUpTimers) clearTimeout(timer)
        this._followUpTimers.clear()
        for (const delay of DRAFT_OUTCOME_FOLLOW_UP_DELAYS_MS) {
          const timer = setTimeout(() => {
            this._followUpTimers.delete(timer)
            void this.complete(true)
          }, delay)
          this._followUpTimers.add(timer)
        }
      }
    } else if (
      (now.phase !== before?.phase || now.owner !== before?.owner) &&
      owner &&
      !selecting &&
      !isInActiveGame(now.phase)
    )
      void this.complete()
  }

  /** The champion select is over: a game follows, or somebody left. */
  private _end(select: DraftSelect, now: { phase: string | null; lost: boolean }) {
    const { logger, live } = this._context
    select.endedAt = this._context.now()
    live.setSummary(null)
    live.setChoices(null)
    const started = !now.lost && playing(now.phase)
    select.awaitingGameId = started && !!select.draftKey && !select.last?.gameId
    // What became of a select the client left open is found out from match history later.
    const unknown = now.lost
    const end = started ? 'game' : unknown ? 'client-closed' : 'left'
    const advice = select.last
    if (DRAFT_JOURNAL_QUEUES.some((queueId) => queueId === select.queueId) || advice) {
      // One line per champion select, so real use can be checked from the log. No names, no ids.
      logger.info(
        advice
          ? `Draft advisor: queue=${advice.queueId} mode=${advice.mode} lane=${advice.role ?? 'unknown'} ` +
              `bans=${(advice.ban.atTurn ?? advice.ban.final)?.length ?? 0} ` +
              `picks=${(advice.pick.atTurn ?? advice.pick.final)?.length ?? 0} ` +
              `statistics=lanes:${advice.statistics.lanes},matchups:${advice.statistics.matchups} ` +
              `linkedAccounts=${advice.linked.accounts + advice.linked.masteryOnly} end=${end}`
          : `Draft advisor: queue=${select.queueId} no advice was reported end=${end}`
      )
    }
    if (!select.draftKey || unknown) return
    void this._enqueue(async () => {
      // The first report may still be waiting for its database id when the game starts.
      if (!select.recordId) return
      const row = await this._entities.findRecord(select.recordId)
      if (!row || row.status !== 'open') return
      row.status = started ? 'pending' : 'no-game'
      row.updatedAt = this._context.now()
      await this._entities.saveRecord(row)
      this._context.state.bumpRevision()
    })
  }

  /** The select a window may speak about right now: the one the client is in. */
  private _liveSelect() {
    return this._select && this._select.endedAt === null ? this._select : null
  }

  /** Only a current client session may authorize the key a window supplies. */
  private _matchesSession(queueId: number, key?: string, snapshot?: DraftAdviceSnapshot) {
    const live = this._liveSelect()
    const session = currentDraftSession(this._context)
    if (
      !live ||
      !session ||
      !queueId ||
      (live.queueId && live.queueId !== queueId) ||
      (session.queueId > 0 && session.queueId !== queueId)
    )
      return false
    if (key && key !== sanitizeDraftKey(draftKeyForSession(queueId, session))) return false
    if (!snapshot) return true
    if (
      snapshot.gameId &&
      (session.gameId > 0 || key === `${queueId}:0`) &&
      session.gameId !== snapshot.gameId
    )
      return false
    // With a reused provisional key, a late report from the previous draft cannot
    // describe a lock while the current client's pick is still pending.
    if (snapshot.pick.own && key === `${queueId}:0`) {
      const picks = (session.actions ?? [])
        .flat()
        .filter(
          (action) => action.actorCellId === session.localPlayerCellId && action.type === 'pick'
        )
      if (picks.length && !picks.some((action) => action.completed)) return false
    }
    return true
  }

  /**
   * A window reports what its advisor shows in the champion select the client is in.
   * @returns whether it was stored
   */
  report(draftKey: unknown, advice: unknown): Promise<boolean> {
    const key = sanitizeDraftKey(draftKey)
    const snapshot = sanitizeDraftAdviceSnapshot(advice)
    const owner = currentDraftJournalOwner(this._context)
    let select = this._select
    const now = this._context.now()
    if (
      !snapshot ||
      !key ||
      !owner ||
      !select ||
      (select.endedAt === null && !this._matchesSession(snapshot.queueId, key, snapshot)) ||
      (select.queueId > 0 && select.queueId !== snapshot.queueId) ||
      (snapshot.mode === 'blind') !== (snapshot.queueId === 420 || snapshot.queueId === 440) ||
      (select.last?.gameId && snapshot.gameId && select.last.gameId !== snapshot.gameId) ||
      (select.startedGameId !== 0 && snapshot.gameId && select.startedGameId !== snapshot.gameId) ||
      select.owner.puuid !== owner.puuid ||
      select.owner.sgpServerId !== owner.sgpServerId ||
      // After the select only a last word about the same one is taken.
      (select.endedAt !== null &&
        (select.draftKey !== key || now - select.endedAt > DRAFT_RECORD_LATE_REPORT_MS))
    )
      return Promise.resolve(false)
    if (
      select.endedAt === null &&
      select.last &&
      select.draftKey &&
      ((select.interrupted && !canResume(select.draftKey, select.last, snapshot)) ||
        (select.draftKey === key &&
          key === `${snapshot.queueId}:0` &&
          !isSameDraft(select.last, snapshot)))
    ) {
      // Same queue and same provisional key, but a different set of completed actions.
      this._end(select, { phase: 'Matchmaking', lost: false })
      select = this._select = selectFor(owner, snapshot.queueId)
    }
    select.interrupted = false
    select.queueId = snapshot.queueId
    select.draftKey = key
    // Kept for the log line whether or not there is a table to store it in.
    const latest = mergeDraftAdvice(select.last, snapshot)
    select.last = latest
    if (!this._context.state.available) return Promise.resolve(false)

    return this._enqueue(async () => {
      let row = select.recordId ? await this._entities.findRecord(select.recordId) : null
      if (!row) {
        // The same select taken up again (the app was restarted, the client reconnected):
        // only when everything the open row holds can still be part of this select.
        const open = await this._entities.findOpenRecord(owner, key, now - DRAFT_RECORD_REOPEN_MS)
        const kept = open ? readAdvice(open.advice) : null
        if (open && kept && canResume(key, kept, snapshot)) row = open
      }
      const created = !row
      row ??= Object.assign(new DraftAdviceRecordEntity(), {
        ...owner,
        draftKey: key,
        createdAt: now,
        status: 'open',
        gameId: null,
        outcome: null,
        attempts: 0,
        lookedAt: null
      })
      // What is fixed once (the lists of my turns, the guess at my lock) is never overwritten
      // by a window that has started over and only knows how things stand now.
      const merged = mergeDraftAdvice(created ? null : readAdvice(row.advice), snapshot)
      if ((row.gameId && merged.gameId && row.gameId !== merged.gameId) || row.status === 'done')
        return false
      row.draftKey = key
      row.updatedAt = now
      row.queueId = merged.queueId
      row.gameId = merged.gameId || row.gameId || null
      row.advice = JSON.stringify(merged)
      const saved = await this._entities.saveRecord(row)
      // A provisional key can change while its first insert is in flight. Keep this
      // select's id, without overwriting a newer report or a replacement select.
      select.recordId = saved.id
      if (select.last === latest) select.last = merged
      if (created) {
        await this._entities.pruneRecords()
        this._context.state.bumpRevision()
      }
      return true
    }).then((done) => done === true)
  }

  /** What the advisor's first cards say, for the other windows; only during a champion select. */
  publishSummary(summary: unknown) {
    const clean = sanitizeDraftAdviceSummary(summary)
    if (
      clean &&
      (!this._matchesSession(clean.queueId) ||
        (clean.mode === 'blind') !== (clean.queueId === 420 || clean.queueId === 440))
    )
      return
    this._context.live.setSummary(clean)
  }

  /**
   * The lane, lane opponent and pool the user set by hand in one window, for the advisors of
   * all windows; only during a champion select.
   * @returns whether they were taken
   */
  setManualChoices(draftKey: unknown, choices: unknown) {
    const taken = this._liveSelect() ? sanitizeDraftManualChoices(draftKey, choices) : null
    if (!taken || !this._matchesSession(Number(taken.draftKey.split(':')[0]), taken.draftKey))
      return false
    this._context.live.setChoices(taken)
    return true
  }

  /** The logged-in account and the accounts the user ticked as their own, on this server. */
  private _owners(): DraftJournalOwner[] {
    const owner = currentDraftJournalOwner(this._context)
    if (!owner) return []
    return [owner, ...linkedDraftOwners(this._context)]
  }

  private _sameOwners(owners: DraftJournalOwner[]) {
    const live = this._owners()
    return (
      live.length === owners.length &&
      owners.every(
        (owner, index) =>
          owner.puuid === live[index].puuid && owner.sgpServerId === live[index].sgpServerId
      )
    )
  }

  /**
   * Reads match history for the rows that still wait for their game: the result, and who stood
   * in the lane. Lazy: at planned times after a game, when the client connects or changes
   * phase, and when the scoreboard is read. `force` is for the planned looks.
   */
  complete(force = false) {
    const run = this._completion
      .then(() => this._runCompletion(force))
      .catch((error) => {
        this._context.logger.warn(
          `Draft records could not be completed: ${describeDraftRequestFailure(error)}`
        )
      })
    this._completion = run
    return run
  }

  private async _runCompletion(force: boolean) {
    const login = this._login
    const { state, leagueClient, logger } = this._context
    const now = this._context.now()
    const owners = this._owners()
    if (
      this._lifetime.signal.aborted ||
      !state.available ||
      !owners.length ||
      !this._client.canLoadHistory() ||
      // The game being played has no result yet.
      isInActiveGame(leagueClient.data.gameflow.phase) ||
      (!force && now - this._lastCompletionAt < DRAFT_OUTCOME_MIN_INTERVAL_MS)
    )
      return
    const liveRecordId = this._liveSelect()?.recordId ?? null
    const due =
      (await this._enqueue(async () =>
        (await this._entities.findIncompleteRecords(owners, now - DRAFT_RECORD_STALE_MS)).filter(
          (row) =>
            row.id !== liveRecordId &&
            // Each look at a row has to wait longer than the one before it.
            (force ||
              row.lookedAt === null ||
              now - row.lookedAt >= draftOutcomeBackoff(row.attempts))
        )
      )) ?? []
    if (!due.length || this._login !== login) return
    this._lastCompletionAt = now

    for (const owner of owners) {
      if (
        login !== this._login ||
        !this._sameOwners(owners) ||
        this._lifetime.signal.aborted ||
        isInActiveGame(leagueClient.data.gameflow.phase)
      )
        return
      const own = due.filter((row) => row.puuid === owner.puuid)
      if (!own.length) continue
      const count = own.some((row) => now - row.createdAt > DRAFT_OUTCOME_OLD_ROW_MS)
        ? DRAFT_OUTCOME_HISTORY_COUNT_OLD
        : DRAFT_OUTCOME_HISTORY_COUNT
      let games: DraftOutcomeGame[]
      const request = new AbortController()
      this._historyRequest = request
      try {
        // The network is asked beside the queue, and not for ever: the record of a champion
        // select that runs meanwhile must not wait for an answer that does not come.
        games = await withTimeLimit(
          DRAFT_OUTCOME_READ_TIMEOUT_MS,
          (signal) => this._client.loadHistory(owner.puuid, count, signal),
          request.signal
        )
      } catch (error) {
        // Nothing was learnt, so this does not count as a look at any row.
        if (!request.signal.aborted)
          logger.warn(
            `Match history for draft records was not read: ${describeDraftRequestFailure(error)}`
          )
        continue
      } finally {
        this._historyRequest = undefined
      }
      await this._enqueue(async () => {
        if (login !== this._login || !this._sameOwners(owners) || this._lifetime.signal.aborted)
          return
        await this._applyHistory(
          owner,
          own.map((row) => row.id),
          games
        )
      })
    }
  }

  /** Completes the given rows of one account from its match history, or counts the look. */
  private async _applyHistory(owner: DraftJournalOwner, ids: number[], games: DraftOutcomeGame[]) {
    const now = this._context.now()
    // Every select of the account in order: when the next one began, and which games are held.
    const all = (await this._entities.listRecords([owner])).toSorted(
      (a, b) => a.createdAt - b.createdAt || a.id - b.id
    )
    let changed = false
    // Older versions stored the first playing id as if the select itself had supplied
    // it. Validate these hints before reserving games: a stale hint in a later row
    // must not keep the preceding row from finding its own game.
    const claims = new Map<number, number>()
    for (const { gameId } of all) {
      if (gameId) claims.set(gameId, (claims.get(gameId) ?? 0) + 1)
    }
    const waiting = new Set<number>()
    for (const [index, row] of all.entries()) {
      if (!ids.includes(row.id) || !row.gameId || row.status !== 'pending') continue
      const advice = readAdvice(row.advice)
      if (!advice || advice.gameId) continue
      const matches = games.filter((game) => game.gameId === row.gameId)
      const created = matches[0]?.gameCreation ?? matches[0]?.gameStartTimestamp
      const dated = typeof created === 'number' && Number.isSafeInteger(created) && created > 0
      if (
        (claims.get(row.gameId) ?? 0) > 1 ||
        (matches.length === 1 &&
          dated &&
          (!plausibleDraftStart(created, row.createdAt) ||
            created >= (all[index + 1]?.createdAt ?? Infinity)))
      ) {
        row.gameId = null
        changed = true
      } else if (!dated) {
        // No corroborating start yet. Never use a different game just because the
        // service hasn't published the expected one.
        waiting.add(row.id)
      }
    }
    const held = new Set(all.flatMap((row) => (row.gameId ? [row.gameId] : [])))
    for (const [index, row] of all.entries()) {
      if (!ids.includes(row.id) || (row.status !== 'pending' && row.status !== 'open')) continue
      const advice = readAdvice(row.advice)
      const game = matchDraftGame(
        {
          gameId: row.gameId,
          queueId: row.queueId,
          createdAt: row.createdAt,
          ownPick: advice?.pick.own ?? 0
        },
        games,
        owner.puuid,
        // A select without an id may take neither a game created after the account's next
        // select began (that one's game) nor a game another row already holds.
        { before: all[index + 1]?.createdAt ?? null, taken: held }
      )
      const originalId = advice?.gameId
      const outcome =
        game && !waiting.has(row.id) && (!originalId || game.gameId === originalId)
          ? readDraftOutcome(game, owner.puuid)
          : null
      if (game && outcome) {
        row.status = 'done'
        row.outcome = JSON.stringify(outcome)
        if (typeof game.gameId === 'number') {
          row.gameId = game.gameId
          held.add(game.gameId)
        }
        row.updatedAt = now
        changed = true
      } else {
        // Only time ends the search: a played game is given up after a week, a select nobody
        // saw lead to a game once a game would long have been over and listed.
        const age = now - row.createdAt
        const limit =
          row.status === 'open' ? DRAFT_RECORD_NO_GAME_AFTER_MS : DRAFT_OUTCOME_GIVE_UP_MS
        if (age > limit) {
          row.status = row.status === 'open' ? 'no-game' : 'unknown'
          row.updatedAt = now
          changed = true
        }
      }
      row.attempts++
      row.lookedAt = now
      await this._entities.saveRecord(row)
    }
    if (changed) this._context.state.bumpRevision()
  }

  /**
   * Newest first, for the scoreboard. Accounts are not named in what is returned. Rows that
   * still wait for their game are looked up beside it; the answer does not wait for that.
   */
  async query(): Promise<DraftAdviceRecordDto[]> {
    if (!this._context.state.available) return []
    void this.complete()
    const login = this._login
    const owners = this._owners()
    const rows = (await this._enqueue(() => this._entities.listRecords(owners))) ?? []
    if (login !== this._login || !this._sameOwners(owners)) return []
    return rows.flatMap((row) => {
      const advice = readAdvice(row.advice)
      return advice
        ? [
            {
              id: row.id,
              createdAt: row.createdAt,
              ...(row.status === 'done' ? { completedAt: row.updatedAt } : {}),
              queueId: row.queueId,
              gameId: row.gameId,
              status: row.status,
              advice,
              outcome: readOutcome(row.outcome)
            }
          ]
        : []
    })
  }
}
