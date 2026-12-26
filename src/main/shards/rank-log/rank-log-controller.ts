import {
  RANK_LOG_CLOCK_TOLERANCE_MS,
  type RankLogGameFacts,
  type RankLogQueueType,
  type RankLogSyncResult,
  type RankSnapshot,
  pickRankLogGame,
  readRankLogTrackedGame,
  reconcileRankSnapshots,
  toAbsoluteLp
} from '@shared/shards/rank-log'
import { RANK_LOG_SESSION_GAP_MS } from '@shared/shards/rank-log/stats'
import { compareShallow } from 'mobx'

import { RankLogEntry } from '../storage/entities/RankLogEntry'
import type { RankLogClientDataLoader } from './client-data-loader'
import {
  RANK_LOG_FOLLOW_UP_DELAYS_MS,
  RANK_LOG_HISTORY_FULL_COUNT,
  RANK_LOG_HISTORY_RECENT_COUNT,
  RANK_LOG_TRACKED_GAME_TTL_MS,
  type RankLogMainContext,
  type RankLogOwner
} from './context'
import type { RankLogEntryLoader } from './entry-loader'
import {
  EMPTY_RANK,
  type RankFields,
  createEntry,
  rankFieldsOf,
  readPendingGames
} from './entry-values'
import { RankLogLpNotificationController } from './lp-notification-controller'

/** A ranked game this client was seen playing, waiting for its rank change. */
interface TrackedGame {
  gameId: number
  queueType: RankLogQueueType
  /** Until a roster or history confirms the player, an empty roster is only a hint. */
  confirmed: boolean
  /** null while the game is still running. */
  endedAt: number | null
}

const PLAYING_PHASES: ReadonlySet<string> = new Set(['GameStart', 'InProgress', 'Reconnect'])

function hasOwnRankRoster(session: unknown, puuid?: string) {
  const data = (session as { gameData?: { teamOne?: unknown; teamTwo?: unknown } } | null)?.gameData
  if (!puuid || !data) return false
  return (
    [data.teamOne, data.teamTwo]
      .flatMap((team) => (Array.isArray(team) ? team : []))
      .filter((player) => player?.puuid === puuid).length === 1
  )
}

function rankOf(snapshot: RankSnapshot, observedAt: number, lpDelta: number | null): RankFields {
  return {
    observedAt,
    lpDelta,
    tier: snapshot.tier,
    division: snapshot.division,
    leaguePoints: snapshot.leaguePoints,
    absoluteLp: snapshot.absoluteLp,
    provisional: snapshot.provisional,
    wins: snapshot.wins,
    losses: snapshot.losses
  }
}

function factsOf(facts: RankLogGameFacts) {
  return {
    queueType: facts.queueType,
    occurredAt: facts.gameEnd,
    gameCreation: facts.gameCreation,
    gameDuration: facts.gameDuration,
    championId: facts.championId,
    position: facts.position,
    win: facts.win,
    remake: facts.remake,
    kills: facts.kills,
    deaths: facts.deaths,
    assists: facts.assists,
    cs: facts.cs
  }
}

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Turns rank readings and match history into rank log rows.
 *
 * 一次胜点变化认领对局的顺序：先认本机亲眼看着打完的那一局（打完还没认领的不止一局时不认）；
 * 没有的话（程序当时没开），再到战绩里找「上一次读数之后结束、胜负相同」的唯一一局；
 * 都认不出来就先记成未识别，以后读到战绩再补。认不准时宁可留空，不往错的对局上记。
 * 客户端自己的胜点变动通知只当证据（见 lp-notification-controller.ts）：读数和战绩都认不出是哪一局时，
 * 通知与读数完全相等的那一局才认领；读数已有主时只核对、写日志，数值始终以读数为准。
 */
export class RankLogController {
  private _trackedGames: TrackedGame[] = []
  private _generation = 0
  private _ownerKey = ''
  private _queue: Promise<unknown> = Promise.resolve()
  private _queuedObservation: number | null = null
  private _followUpGeneration = 0
  private readonly _timers = new Set<NodeJS.Timeout>()
  private readonly _disposers: Array<() => void> = []
  private readonly _lpNotifications: RankLogLpNotificationController

  constructor(
    private readonly _context: RankLogMainContext,
    private readonly _entryLoader: RankLogEntryLoader,
    private readonly _clientDataLoader: Pick<
      RankLogClientDataLoader,
      'loadSnapshots' | 'canLoadHistory' | 'loadHistory'
    >,
    private readonly _now: () => number = Date.now
  ) {
    this._lpNotifications = new RankLogLpNotificationController(_context, _entryLoader, _now)
  }

  watch() {
    const { leagueClient, mobxUtils, settings, sgp } = this._context

    // 账号、开关、登录凭据任一就绪或变化：读一次段位，并把战绩里已有的排位对局补录进来。
    this._disposers.push(
      mobxUtils.reaction(
        () => [this._readOwnerKey(), settings.enabled, sgp.state.isTokenReady] as const,
        ([ownerKey, enabled]) => {
          if (!enabled || ownerKey !== this._ownerKey) {
            this._generation++
            this._ownerKey = ownerKey
            this._trackedGames = []
            this._clearTimers()
          }
          // 通知按账号分开保留，换号不丢（切回来时还能用）；关掉记录就全部丢掉。
          if (!enabled) {
            this._lpNotifications.clear()
          }
          if (ownerKey && enabled) {
            this._syncInBackground()
          }
        },
        { equals: compareShallow, fireImmediately: true }
      )
    )

    // 账号也要盯着：程序或客户端在对局中途才连上时，对局阶段可能比账号先到，账号认出来之后
    // 要回头把正在打的这一局记上。上面的监听先建立，换账号时由它先清空旧名单，这里再记。
    this._disposers.push(
      mobxUtils.reaction(
        () =>
          [
            leagueClient.data.gameflow.phase,
            leagueClient.data.gameflow.session?.phase,
            leagueClient.data.gameflow.session?.gameData?.gameId ?? 0,
            hasOwnRankRoster(
              leagueClient.data.gameflow.session,
              leagueClient.data.summoner.me?.puuid
            ),
            // 同一局号下队列和名单可能分批到达。名单补全时要撤掉观战局，也要补上本人局。
            readRankLogTrackedGame(
              leagueClient.data.gameflow.session,
              leagueClient.data.summoner.me?.puuid ?? ''
            )?.queueType ?? null,
            this._readOwnerKey(),
            settings.enabled
          ] as const,
        ([phase]) => this.trackGameflow(phase, leagueClient.data.gameflow.session),
        { equals: compareShallow, fireImmediately: true }
      )
    )

    this._disposers.push(
      leagueClient.events.on('/lol-ranked/v1/current-ranked-stats', () => {
        void this.observe()
      }),
      leagueClient.events.on('/lol-ranked/v1/current-lp-change-notification', (event) => {
        this._onLpNotification(event?.data)
      })
    )
  }

  dispose() {
    this._generation++
    this._clearTimers()
    this._trackedGames = []
    this._lpNotifications.clear()
    this._disposers.splice(0).forEach((dispose) => dispose())
  }

  /**
   * The client's own notification about a game that just ended. It is kept as evidence and
   * applied in the queue like every other step; whatever it contains, the readings go on.
   */
  private _onLpNotification(data: unknown) {
    try {
      const owner = this._readOwner()
      if (!owner || !this._context.settings.enabled || !this._context.state.available) return
      if (!this._lpNotifications.receive(owner, data)) return

      const generation = this._generation
      void this._enqueue(async () => {
        if (!this._isCurrentOwner(owner, generation)) return
        if (await this._applyLpNotifications(owner)) this._context.state.bumpRevision()
      }).catch(() => undefined)
    } catch (error) {
      this._context.logger.warn(`LP change notification was not read: ${describeError(error)}`)
    }
  }

  /**
   * Lets the notifications settle what the readings left open and logs how the two compare.
   * Never fails the step it runs in: the readings stay as they were recorded.
   * @returns whether a reading was moved onto its game
   */
  private async _applyLpNotifications(owner: RankLogOwner) {
    const generation = this._generation
    try {
      const settled = await this._lpNotifications.apply(
        owner,
        (gameId, queueType) =>
          this._trackedGames.some((game) => game.gameId === gameId && game.queueType === queueType),
        () => this._isCurrentOwner(owner, generation)
      )
      if (!this._isCurrentOwner(owner, generation)) return false
      settled.forEach((gameId) => this._untrack(gameId))
      return settled.length > 0
    } catch (error) {
      this._context.logger.warn(`LP change notification was not applied: ${describeError(error)}`)
      return false
    }
  }

  /** Follows the client through a game so the rank change after it can be tied to that game. */
  trackGameflow(phase: string | null, session: unknown) {
    const owner = this._readOwner()
    if (!owner || !this._context.settings.enabled) return
    const game = readRankLogTrackedGame(session, owner.puuid)
    const sessionPhase = (session as { phase?: string } | null)?.phase
    const data = (session as { gameData?: { gameId?: number; queue?: { id?: number } } } | null)
      ?.gameData
    // 会话缺数据时仍可等下一次更新；明确是别人的对局、自定义或其他队列时不要认领。
    const spectating = phase === 'WatchInProgress' || sessionPhase === 'WatchInProgress'
    if (data?.gameId && (spectating || (!game && data.queue?.id))) {
      this._untrack(data.gameId)
    }
    if (phase !== null && PLAYING_PHASES.has(phase)) {
      if (!game || spectating || (sessionPhase && !PLAYING_PHASES.has(sessionPhase))) return
      const confirmed = hasOwnRankRoster(session, owner.puuid)

      // 客户端也可能跳过结算，直接给下一局的会话。只有旧的那一局已经打完。
      this._finishGamesExcept(game.gameId)
      const tracked = this._trackedGames.find((candidate) => candidate.gameId === game.gameId)
      if (tracked) {
        // 重连回到同一局：这一局还没结束。
        tracked.queueType = game.queueType
        tracked.confirmed ||= confirmed
        tracked.endedAt = null
      } else {
        this._trackedGames.push({ ...game, confirmed, endedAt: null })
        this._context.logger.info(`Tracking ranked game ${game.gameId} (${game.queueType})`)
      }
      return
    }

    // The first complete roster may arrive together with the settlement. This can confirm
    // a game we saw running, but cannot by itself create a new watched game.
    if (game && !spectating && hasOwnRankRoster(session, owner.puuid)) {
      const tracked = this._trackedGames.find(
        (candidate) => candidate.gameId === game.gameId && candidate.queueType === game.queueType
      )
      if (tracked) tracked.confirmed = true
    }
    // 结算、回到大厅、客户端退出：对这台电脑来说这一局结束了，开始等胜点变化。
    this._finishGamesExcept()
  }

  private _finishGamesExcept(runningId?: number) {
    const running = this._trackedGames.filter(
      (game) => game.endedAt === null && game.gameId !== runningId
    )
    if (!running.length) {
      return
    }

    const now = this._now()
    running.forEach((game) => (game.endedAt = now))
    this._scheduleFollowUps()
  }

  /**
   * Reads the rank now and records whatever changed since the last reading. Never rejects: a
   * failed step is logged by the queue and the next reading starts from the stored rows again.
   */
  observe(): Promise<void> {
    const generation = this._generation
    if (this._queuedObservation === generation) {
      return this._queue.then(() => undefined)
    }

    this._queuedObservation = generation
    return this._enqueue(async () => {
      if (this._queuedObservation === generation) this._queuedObservation = null
      if (generation !== this._generation) return
      await this._observe()
    }).catch(() => undefined)
  }

  /** Reads match history first and the rank after it, so one unseen game can be recognised. */
  sync(historyCount = RANK_LOG_HISTORY_FULL_COUNT): Promise<RankLogSyncResult> {
    const generation = this._generation
    return this._enqueue(async () => {
      const { settings, state } = this._context
      if (!state.available || generation !== this._generation) {
        return { result: 'failed', reason: 'unavailable', historyLoaded: false }
      }
      if (!settings.enabled) {
        return { result: 'failed', reason: 'disabled', historyLoaded: false }
      }

      const owner = this._readOwner()
      if (!owner) {
        return { result: 'failed', reason: 'not-connected', historyLoaded: false }
      }

      state.setSyncing(true)
      try {
        const historyLoaded = await this._loadHistory(owner, historyCount)
        if (!this._isCurrentOwner(owner, generation))
          return { result: 'failed', reason: 'unavailable', historyLoaded: false }
        const rankRead = await this._observe(historyLoaded)
        return rankRead
          ? { result: 'ok', historyLoaded }
          : { result: 'failed', reason: 'rank-unreadable', historyLoaded }
      } finally {
        state.setSyncing(false)
      }
    })
  }

  /** A sync nobody waits for; its failure is already logged by the queue. */
  private _syncInBackground(historyCount?: number) {
    return this.sync(historyCount).then(
      () => undefined,
      () => undefined
    )
  }

  /** One operation at a time: every step reads rows, decides, then writes. */
  private _enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this._queue.then(task)
    this._queue = result.catch((error) => {
      this._context.logger.warn(`Rank log step failed: ${describeError(error)}`)
    })
    return result
  }

  private _readOwner(): RankLogOwner | null {
    if (!this._context.leagueClient.state.isConnected) return null
    const puuid = this._context.leagueClient.data.summoner.me?.puuid
    const sgpServerId = this._context.sgp.state.availability.sgpServerId
    if (
      !puuid?.trim() ||
      puuid !== puuid.trim() ||
      /^0+(?:-0+)*$/.test(puuid) ||
      !sgpServerId?.trim() ||
      /^TENCENT_?$/i.test(sgpServerId.trim())
    )
      return null
    return { puuid, sgpServerId }
  }

  private _readOwnerKey() {
    const owner = this._readOwner()
    return owner ? `${owner.sgpServerId}:${owner.puuid}` : ''
  }

  private _isCurrentOwner(owner: RankLogOwner, generation: number) {
    const current = this._readOwner()
    return (
      generation === this._generation &&
      this._context.settings.enabled &&
      this._context.state.available &&
      current?.puuid === owner.puuid &&
      current.sgpServerId === owner.sgpServerId
    )
  }

  /** @param isHistoryFresh match history was refilled just before this reading */
  private async _observe(isHistoryFresh = false) {
    const { logger, settings, state } = this._context
    const owner = this._readOwner()
    if (!owner || !settings.enabled || !state.available) {
      return false
    }

    const generation = this._generation
    let snapshots: RankSnapshot[]
    try {
      snapshots = await this._clientDataLoader.loadSnapshots()
    } catch (error) {
      logger.warn(`Rank is not readable right now: ${describeError(error)}`)
      return false
    }

    // 读数回来时账号已经换了：这份读数不属于现在的账号。
    if (!this._isCurrentOwner(owner, generation)) {
      return false
    }

    let isChanged = false
    for (const snapshot of snapshots) {
      if (!this._isCurrentOwner(owner, generation)) break
      isChanged = (await this._applySnapshot(owner, snapshot, isHistoryFresh)) || isChanged
    }
    if (!this._isCurrentOwner(owner, generation)) return false
    if (isChanged) {
      state.bumpRevision()
    }
    return true
  }

  private async _applySnapshot(
    owner: RankLogOwner,
    snapshot: RankSnapshot,
    isHistoryFresh: boolean
  ) {
    // 客户端刚启动或重连时，可能先给出一份全空的段位（没有段位、0 胜 0 负），随后才是真数据。
    // 全空的读数既不记录也不当参照，否则会凭空多出「漏记了上百局」。
    // 「没有段位」看的是胜点刻度认不认得：除了空字符串，NONE 这类占位值也算。
    if (
      toAbsoluteLp(snapshot.tier, snapshot.division, snapshot.leaguePoints) === null &&
      snapshot.wins + snapshot.losses === 0
    ) {
      return false
    }

    const generation = this._generation
    const previous = await this._entryLoader.findLatestSnapshot(owner, snapshot.queueType)
    if (!this._isCurrentOwner(owner, generation)) return false
    const change = reconcileRankSnapshots(
      previous && {
        tier: previous.tier ?? '',
        division: previous.division ?? '',
        leaguePoints: previous.leaguePoints ?? 0,
        wins: previous.wins ?? 0,
        losses: previous.losses ?? 0,
        provisional: previous.provisional ?? false,
        absoluteLp: previous.absoluteLp
      },
      snapshot
    )
    if (!change) {
      return false
    }

    const now = this._now()
    // 读数的先后靠 observedAt 排。系统时钟被往回调过的话，新读数也得排在上一条之后，
    // 否则「最新读数」一直是调回之前的那一条，同一次变化每读一次就会再记一遍。
    const observedAt = Math.max(now, (previous?.observedAt ?? 0) + 1)
    this._context.logger.info(`Rank reading changed in ${snapshot.queueType}: ${change.kind}`)

    if (change.kind === 'game') {
      await this._recordGame(
        owner,
        snapshot,
        change,
        { previous: previous!.observedAt!, current: observedAt },
        now,
        isHistoryFresh
      )
      return true
    }

    await this._entryLoader.save(
      createEntry(owner, {
        kind: change.kind,
        queueType: snapshot.queueType,
        occurredAt: now,
        games: change.kind === 'gap' ? change.games : null,
        ...rankOf(snapshot, observedAt, change.kind === 'baseline' ? null : change.lpDelta)
      })
    )
    if (!this._isCurrentOwner(owner, generation)) return false
    if (change.kind !== 'adjustment') {
      // 起点和漏记已经把之前打完的对局算进去了，它们不能再去认领以后的变化。
      this._trackedGames = this._trackedGames.filter(
        (game) => game.queueType !== snapshot.queueType || game.endedAt === null
      )
    }
    return true
  }

  /**
   * @param observedAt when the rank before this game and the rank after it were read
   * @param now the wall clock; unlike `observedAt.current` it may lie before the previous reading
   */
  private async _recordGame(
    owner: RankLogOwner,
    snapshot: RankSnapshot,
    change: { win: boolean; lpDelta: number | null },
    observedAt: { previous: number; current: number },
    now: number,
    isHistoryFresh: boolean
  ) {
    const generation = this._generation
    const rank = rankOf(snapshot, observedAt.current, change.lpDelta)
    const candidates = await this._trackedCandidates(owner, snapshot.queueType, change.win, now)
    if (!this._isCurrentOwner(owner, generation)) return
    const only = candidates.length === 1 && candidates[0].confirmed ? candidates[0] : null
    let row = only
      ? (only.row ??
        createEntry(owner, {
          kind: 'game',
          queueType: snapshot.queueType,
          occurredAt: only.endedAt,
          gameId: only.gameId
        }))
      : null
    if (!row) {
      if (!isHistoryFresh) {
        await this._loadHistory(owner, RANK_LOG_HISTORY_RECENT_COUNT)
      }
      if (candidates.length <= 1)
        row = await this._pickHistoryRow(owner, snapshot.queueType, {
          after: observedAt.previous,
          before: observedAt.current,
          win: change.win
        })
    }

    if (!this._isCurrentOwner(owner, generation)) return
    await this._entryLoader.save(
      row
        ? Object.assign(row, rank, { win: row.win ?? change.win })
        : createEntry(owner, {
            kind: 'game',
            queueType: snapshot.queueType,
            occurredAt: now,
            win: change.win,
            pendingGames:
              candidates.length > 1
                ? JSON.stringify(candidates.map(({ gameId, endedAt }) => ({ gameId, endedAt })))
                : null,
            ...rank
          })
    )
    if (!this._isCurrentOwner(owner, generation)) return
    // One increment of the counters accounts for at most one watched game. With three or
    // more endings outstanding, the second increment is still ambiguous.
    if (candidates.length) this._untrack(candidates[0].gameId)
    await this._resolveUnidentifiedGames(owner)
    if (!this._isCurrentOwner(owner, generation)) return
    // [lolps] 读数和战绩都认不出是哪一局时，再看客户端自己的胜点通知。
    await this._applyLpNotifications(owner)
  }

  /**
   * Finished games in play order that could own this change. A single reading can only
   * advance the lower bound on the next possible game by one.
   */
  private async _trackedCandidates(
    owner: RankLogOwner,
    queueType: RankLogQueueType,
    win: boolean,
    now: number
  ) {
    this._trackedGames = this._trackedGames.filter(
      (game) => game.endedAt === null || now - game.endedAt <= RANK_LOG_TRACKED_GAME_TTL_MS
    )

    const generation = this._generation
    const candidates: Array<{
      gameId: number
      endedAt: number
      row: RankLogEntry | null
      confirmed: boolean
    }> = []
    for (const game of [...this._trackedGames]) {
      if (game.queueType !== queueType || game.endedAt === null) {
        continue
      }

      const row = await this._entryLoader.findGame(owner, game.gameId)
      if (!this._isCurrentOwner(owner, generation)) return []
      if (
        !this._trackedGames.includes(game) ||
        game.endedAt === null ||
        game.queueType !== queueType
      )
        continue
      if (row && row.observedAt !== null) {
        this._untrack(game.gameId)
        continue
      }
      // 战绩已经说明这一局是重开或胜负不同：这次变化不是它的。
      if (
        row &&
        (row.queueType !== queueType || row.remake || (row.win !== null && row.win !== win))
      ) {
        continue
      }

      // An unnamed game cannot own points on its own, but removing it from an ambiguous
      // sequence would incorrectly promote the next game to the sole remaining candidate.
      candidates.push({
        gameId: game.gameId,
        endedAt: game.endedAt,
        row,
        confirmed: game.confirmed || !!row?.championId
      })
    }

    return candidates
  }

  private async _pickHistoryRow(
    owner: RankLogOwner,
    queueType: RankLogQueueType,
    change: { after: number; before: number; win: boolean }
  ) {
    const rows = await this._entryLoader.findUnattributedGames(owner, queueType)
    const picked = pickRankLogGame(
      rows.map((row) => ({
        gameId: row.gameId!,
        gameEnd: row.occurredAt,
        win: row.win === true,
        remake: row.remake === true
      })),
      change
    )
    return (picked && rows.find((row) => row.gameId === picked.gameId)) ?? null
  }

  /** Refills ranked games from match history; false when history cannot be read right now. */
  private async _loadHistory(owner: RankLogOwner, count: number) {
    const { logger, state } = this._context
    if (!this._clientDataLoader.canLoadHistory()) {
      return false
    }

    const generation = this._generation
    let games: RankLogGameFacts[]
    try {
      games = await this._clientDataLoader.loadHistory(owner, count)
    } catch (error) {
      logger.warn(`Match history is not readable right now: ${describeError(error)}`)
      return false
    }

    if (!this._isCurrentOwner(owner, generation)) {
      return false
    }

    let isChanged = false
    for (const facts of games) {
      if (!this._isCurrentOwner(owner, generation)) return false
      isChanged = (await this._applyFacts(owner, facts)) || isChanged
    }
    if (!this._isCurrentOwner(owner, generation)) return false
    isChanged = (await this._resolveUnidentifiedGames(owner)) || isChanged
    if (!this._isCurrentOwner(owner, generation)) return false
    isChanged = (await this._applyLpNotifications(owner)) || isChanged

    if (!this._isCurrentOwner(owner, generation)) return false
    state.setLastSyncedAt(this._now())
    if (isChanged) {
      state.bumpRevision()
    }
    return true
  }

  private async _applyFacts(owner: RankLogOwner, facts: RankLogGameFacts) {
    const generation = this._generation
    if (facts.remake) {
      // 重开不动胜点，不会再有变化来认领它。
      this._untrack(facts.gameId)
    }

    const row = await this._entryLoader.findGame(owner, facts.gameId)
    if (!this._isCurrentOwner(owner, generation)) return false
    if (!row) {
      await this._entryLoader.save(
        createEntry(owner, { kind: 'game', gameId: facts.gameId, ...factsOf(facts) })
      )
      return true
    }

    let isChanged = false
    if (
      row.observedAt !== null &&
      (facts.queueType !== row.queueType ||
        facts.remake ||
        (row.win !== null && row.win !== facts.win))
    ) {
      // 战绩和当时按胜负计数推出的结果对不上：那次胜点变化不属于这一局，拆出来重新认领。
      this._context.logger.warn(
        `Game ${facts.gameId} contradicts the rank change recorded for it, the change was detached`
      )
      await this._entryLoader.detachReading(
        Object.assign(new RankLogEntry(), row, EMPTY_RANK, factsOf(facts)),
        createEntry(owner, {
          kind: 'game',
          queueType: row.queueType,
          occurredAt: row.observedAt,
          win: row.win,
          ...rankFieldsOf(row)
        })
      )
      return true
    }

    const values = factsOf(facts)
    const keys = Object.keys(values) as (keyof typeof values)[]
    if (keys.some((key) => row[key] !== values[key])) {
      Object.assign(row, values)
      isChanged = true
    }
    if (isChanged) {
      await this._entryLoader.save(row)
    }
    return isChanged
  }

  /** [lolps] Delayed changes can all arrive after the last game ended. Resolve a contiguous
   * run together, bounded by the preceding reading, never across a gap, adjustment or reset.
   * A single change may still use the ordinary unique-result rule.
   */
  private async _resolveUnidentifiedGames(owner: RankLogOwner) {
    const generation = this._generation
    const pending = await this._entryLoader.findUnidentifiedGames(owner)
    const runs: { after: number; changes: RankLogEntry[] }[] = []
    const byLastId = new Map<number, (typeof runs)[number]>()
    for (const entry of pending) {
      const previous = await this._entryLoader.findSnapshotBefore(entry)
      if (!previous || entry.observedAt === null || entry.win === null) continue
      // The preceding rank reading can itself have arrived several games late.
      const after = previous.gameId !== null ? previous.occurredAt : previous.observedAt!
      const run = byLastId.get(previous.id) ?? { after, changes: [] }
      if (!run.changes.length) runs.push(run)
      run.changes.push(entry)
      byLastId.set(entry.id, run)
    }

    let resolved = false
    for (const { after, changes } of runs) {
      const { queueType } = changes[0]
      const before = changes.at(-1)!.observedAt!
      const games = (await this._entryLoader.findUnattributedGames(owner, queueType))
        .filter(
          (game) =>
            !game.remake &&
            game.win !== null &&
            game.occurredAt > after &&
            game.occurredAt <= before + RANK_LOG_CLOCK_TOLERANCE_MS
        )
        .sort((a, b) => a.occurredAt - b.occurredAt)
      const matching =
        changes.length === 1 ? games.filter((game) => game.win === changes[0].win) : games
      if (matching.length < changes.length) continue
      const nextEnd = await this._entryLoader.nextGameEnd(owner, queueType, before)
      const inOrder = matching.filter((game) => game.occurredAt < nextEnd)
      if (inOrder.length !== changes.length) continue
      const pairs = changes.map((reading, i) => ({
        reading,
        game: inOrder[i],
        watched: readPendingGames(reading.pendingGames)
      }))
      if (
        pairs.some(
          ({ reading, game, watched }, i) =>
            watched?.length === 0 ||
            reading.win !== game.win ||
            game.occurredAt > reading.observedAt! + RANK_LOG_CLOCK_TOLERANCE_MS ||
            (i > 0 && game.occurredAt === inOrder[i - 1].occurredAt)
        )
      )
        continue
      // A partial page isn't proof that its last game owns the first change. An older
      // missing game may only be skipped if there was a real gap before the *first* known
      // game, never just because several consecutive games took more than an hour.
      const watchedIds = new Set(
        pairs.flatMap(({ watched }) => watched?.map((g) => g.gameId) ?? [])
      )
      if (watchedIds.size) {
        const known = await this._entryLoader.findGames(owner, [...watchedIds])
        const confirmed = new Set(known.map((g) => g.gameId))
        const firstStart = Math.min(...known.map((g) => g.gameCreation ?? g.occurredAt))
        if (
          pairs.some(({ watched, game }) => {
            return (
              watched &&
              (!watched.some((g) => g.gameId === game.gameId) ||
                watched.some(
                  (g) =>
                    !confirmed.has(g.gameId) && g.endedAt >= firstStart - RANK_LOG_SESSION_GAP_MS
                ))
            )
          })
        )
          continue
      }
      if (!this._isCurrentOwner(owner, generation)) return resolved
      await this._entryLoader.mergeReadings(
        pairs.map(({ reading, game }) => ({
          reading,
          game: Object.assign(game, rankFieldsOf(reading))
        }))
      )
      if (!this._isCurrentOwner(owner, generation)) return resolved
      for (const { game } of pairs) {
        this._untrack(game.gameId!)
      }
      resolved = true
    }
    return resolved
  }

  private _untrack(gameId: number) {
    this._trackedGames = this._trackedGames.filter((game) => game.gameId !== gameId)
  }

  /** After a game ends the client needs a moment to update the rank, and history even longer. */
  private _scheduleFollowUps() {
    this._clearTimers()
    for (const delay of RANK_LOG_FOLLOW_UP_DELAYS_MS) {
      const timer = setTimeout(() => {
        this._timers.delete(timer)
        void this._followUp()
      }, delay)
      this._timers.add(timer)
    }
  }

  private async _followUp() {
    const generation = this._followUpGeneration
    await this._syncInBackground(RANK_LOG_HISTORY_RECENT_COUNT)
    if (generation !== this._followUpGeneration) return

    try {
      const owner = this._readOwner()
      const isWaiting =
        this._trackedGames.some((game) => game.endedAt !== null) ||
        (owner !== null &&
          (await this._entryLoader.hasGamesWithoutFacts(
            owner,
            this._now() - RANK_LOG_TRACKED_GAME_TTL_MS
          )))
      if (!isWaiting && generation === this._followUpGeneration) {
        this._clearTimers()
      }
    } catch (error) {
      this._context.logger.warn(`Rank log follow-up failed: ${describeError(error)}`)
    }
  }

  private _clearTimers() {
    this._followUpGeneration++
    this._timers.forEach((timer) => clearTimeout(timer))
    this._timers.clear()
  }
}
