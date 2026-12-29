import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { isDraftAccountId, matchesDraftSeat } from '@shared/shards/draft-journal'
import {
  ONGOING_GAME_BLIND_DRAFT_QUEUES,
  ONGOING_GAME_DRAFT_HISTORY_QUEUES,
  ONGOING_GAME_DRAFT_SUPPLEMENT_BELOW_GAMES,
  ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES,
  type OngoingGameDraftHistory,
  type OngoingGameDraftQueueId,
  describeDraftRequestFailure,
  validDraftGames
} from '@shared/shards/ongoing-game'
import { isAbortError } from '@shared/utils/queue-keeper'
import { compareStructural, makeAutoObservable, observableRef, runInAction } from 'mobx'

import { ONGOING_GAME_MAIN_NAMESPACE, type OngoingGameMainContext } from './context'
import type { OngoingHistoryPages } from './history-pages'

type DraftHistoryContext = {
  key: string
  queueId: OngoingGameDraftQueueId
  /** Opponents are anonymous: only the local player's own history can be read. */
  blind: boolean
  source: 'sgp' | 'lcu'
  ready: boolean
  players: string[]
}

/**
 * [lolps] 「这些也是我的号」：用户亲手勾选的本人其他账号。
 *
 * 选人助手把这些账号的排位战绩和登录账号的一起读，算作本人的英雄池。这里只是一张名单：
 * 由选人记录（draft-journal）在用户勾选或取消时写入，默认是空的。没有被勾选的账号永远不会
 * 出现在这里，也就不会被读取；名单里和当前登录大区不同的账号同样不读。
 */
export class DraftOwnAccountLinks {
  accounts: ReadonlyArray<{ puuid: string; sgpServerId: string }> = []

  set(accounts: ReadonlyArray<{ puuid: string; sgpServerId: string }>) {
    this.accounts = accounts
  }

  constructor() {
    makeAutoObservable(this, { accounts: observableRef })
  }
}

/** A mode-specific scouting sample, independent of the match-card filter and load count. */
export class OngoingGameDraftHistoryLoader {
  private _key: string | null = null
  private _requests = new Map<string, AbortController>()

  constructor(
    private readonly _context: OngoingGameMainContext,
    private readonly _pages: OngoingHistoryPages
  ) {}

  watch() {
    this._context.mobxUtils.reaction(
      () => this._getContext(),
      () => this.update(),
      { fireImmediately: true, equals: compareStructural }
    )
  }

  private _getContext(): DraftHistoryContext | null {
    const { state, leagueClient, sgp, settings } = this._context
    const stage = state.queryStage
    const session = leagueClient.data.champSelect.session
    const self = leagueClient.data.summoner.me?.puuid
    if (
      !settings.enabled ||
      !leagueClient.state.isConnected ||
      state.draft ||
      stage.phase !== 'champ-select' ||
      !Object.hasOwn(ONGOING_GAME_DRAFT_HISTORY_QUEUES, stage.gameInfo.queueId) ||
      stage.gameInfo.gameMode !== 'CLASSIC' ||
      !session ||
      session.isSpectating ||
      session.isCustomGame ||
      !self ||
      !matchesDraftSeat(session, self) ||
      // An anonymous draft reads nobody on the other side, so their seats need not be listed.
      (ONGOING_GAME_BLIND_DRAFT_QUEUES.includes(stage.gameInfo.queueId)
        ? session.theirTeam.length > 5
        : session.theirTeam.length !== 5) ||
      (session.queueId > 0 && session.queueId !== stage.gameInfo.queueId)
    )
      return null
    // [lolps] `stage.gameInfo.gameId` is not compared with `session.gameId`: during a champion
    // select it is the client's game-flow game id, which is still the id of the game before
    // (or 0 before the first game of a client run), never this champion select's. Comparing the
    // two stopped every history request from the second game on (see getDraftContext).

    const queueId = stage.gameInfo.queueId as OngoingGameDraftQueueId
    const blind = ONGOING_GAME_BLIND_DRAFT_QUEUES.includes(queueId)
    let players: string[]
    if (blind) {
      // Solo/duo and flex: the opponents are anonymous (and in solo/duo the teammates too).
      // Only the local player's own history is read; no hidden identity is looked up.
      players = [self]
    } else {
      const visible = [...session.myTeam, ...session.theirTeam].filter(
        (member) =>
          member.nameVisibilityType !== 'HIDDEN' &&
          member.gameName?.trim() &&
          member.puuid &&
          !/^0+(?:-0+)*$/.test(member.puuid)
      )
      if (
        !visible.some(
          (member) => member.puuid === self && member.cellId === session.localPlayerCellId
        )
      )
        return null
      const publicIds = visible
        .map((member) => member.puuid)
        .filter((puuid, _, all) => all.indexOf(puuid) === all.lastIndexOf(puuid))
      if (!publicIds.includes(self)) return null
      players = [
        self,
        ...session.theirTeam.map((member) => member.puuid),
        ...session.myTeam.filter((member) => member.puuid !== self).map((member) => member.puuid)
      ].filter((puuid) => publicIds.includes(puuid))
    }
    // [lolps] The user's own other accounts, ticked by the user, on the server logged in to.
    // They are read exactly like the logged-in account. An account that sits in this very
    // champion select is being played by somebody else right now and is left alone.
    const server = sgp.state.availability?.sgpServerId
    const seated = new Set([...session.myTeam, ...session.theirTeam].map((member) => member.puuid))
    const linked =
      server && !/^TENCENT_?$/i.test(server.trim())
        ? (this._context.draftOwnAccountLinks?.accounts ?? [])
            .filter(
              (account) =>
                account.sgpServerId === server &&
                isDraftAccountId(account.puuid) &&
                account.puuid !== self &&
                !seated.has(account.puuid)
            )
            .map((account) => account.puuid)
        : []
    players = [...new Set([...players, ...linked.toSorted()])]
    const source = state.apiShouldUse
    const auth = leagueClient.state.auth
    return {
      key: `${auth?.region}:${auth?.rsoPlatformId}:${self}:${queueId}:${session.id || session.gameId}:${source}`,
      queueId,
      blind,
      source,
      ready: source !== 'sgp' || sgp.state.isTokenReady,
      players
    }
  }

  update(retry = false) {
    const context = this._getContext()
    const { state, ipc } = this._context
    if (context?.key !== this._key) {
      for (const request of this._requests.values()) request.abort()
      this._requests.clear()
      this._key = context?.key ?? null
      runInAction(() => {
        state.draftMatchHistory = {}
        state.draftMatchHistoryLoadingState = {}
      })
      ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'draft-match-history-clear')
    }
    if (!context) return

    const previous = new Set([
      ...Object.keys(state.draftMatchHistoryLoadingState),
      ...this._requests.keys()
    ])
    for (const puuid of previous) {
      if (context.players.includes(puuid)) continue
      this._cancel(puuid)
      runInAction(() => {
        delete state.draftMatchHistory[puuid]
        state.draftMatchHistoryLoadingState = Object.fromEntries(
          Object.entries(state.draftMatchHistoryLoadingState).filter(([id]) => id !== puuid)
        )
      })
      ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'draft-match-history-removed', puuid)
    }
    for (const puuid of context.players) {
      if (state.draftMatchHistoryLoadingState[puuid] === 'loaded') continue
      if (!context.ready) {
        this._cancel(puuid)
        this._setStatus(puuid, 'waiting')
      } else if (!this._requests.has(puuid)) {
        if (state.draftMatchHistoryLoadingState[puuid] === 'error' && !retry) continue
        void this._load(puuid, context)
      }
    }
  }

  private _cancel(puuid: string) {
    this._requests.get(puuid)?.abort()
    this._requests.delete(puuid)
  }

  private _setStatus(puuid: string, status: 'waiting' | 'loading' | 'loaded' | 'error') {
    runInAction(() => {
      this._context.state.draftMatchHistoryLoadingState = {
        ...this._context.state.draftMatchHistoryLoadingState,
        [puuid]: status
      }
    })
  }

  private async _load(puuid: string, context: DraftHistoryContext) {
    const token = new AbortController()
    this._requests.set(puuid, token)
    const isCurrent = () => {
      const live = this._getContext()
      return (
        this._requests.get(puuid) === token &&
        live?.key === context.key &&
        live.ready &&
        live.players.includes(puuid)
      )
    }
    const { state, logger, ipc } = this._context
    // Completed pages are stable within this draft. Resume LCU by offset, SGP by queue.
    // Even an empty first page is a valid response: only its supplement needs a retry.
    const previous = state.draftMatchHistory[puuid]
    const data: LcuOrSgpGameSummary[] = [...(previous?.data ?? [])]
    const seen = new Set(data.map((row) => row.gameId))
    // [lolps] Which queues are evidence in this mode (the mode itself first), see the shared table.
    const evidence = ONGOING_GAME_DRAFT_HISTORY_QUEUES[context.queueId]
    const otherQueues = Object.keys(evidence)
      .map(Number)
      .filter((queueId) => queueId !== context.queueId)
    // SGP is asked queue by queue. In the anonymous queues the other ranked queue always belongs
    // to the pool; in a team mode solo queue is added below only when the mode itself is thin.
    const sgpRequests = [
      { queueId: context.queueId as number, count: 50 },
      ...(context.blind || previous
        ? otherQueues.map((queueId) => ({
            queueId,
            count: context.blind ? 50 : ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES
          }))
        : [])
    ]
    let scanLimit =
      context.source === 'sgp' ? sgpRequests.reduce((sum, request) => sum + request.count, 0) : 200
    let scannedCount = previous?.scannedCount ?? 0
    this._setStatus(puuid, 'loading')
    const timeout = setTimeout(() => {
      if (!isCurrent()) return
      this._cancel(puuid)
      this._setStatus(puuid, 'error')
    }, 30_000)
    try {
      const firstStep = context.source === 'sgp' && previous ? 1 : 0
      for (let start = scannedCount, step = firstStep; start < scanLimit; start += 20, step++) {
        if (!isCurrent()) return
        const sgpRequest = context.source === 'sgp' ? sgpRequests[step] : undefined
        if (context.source === 'sgp' && !sgpRequest) break
        const pageSize = sgpRequest?.count ?? 20
        const rows = await this._pages.read(
          puuid,
          context.source,
          sgpRequest
            ? { startIndex: 0, count: sgpRequest.count, tag: `q_${sgpRequest.queueId}` }
            : { startIndex: start, count: pageSize },
          token.signal,
          { draft: true }
        )
        if (!isCurrent()) return
        scannedCount += rows.length
        const hasFresh = rows.some((row) => !seen.has(row.gameId))
        for (const row of rows) {
          seen.add(row.gameId)
          const game = row.source === 'sgp' ? row.data.json : row.data
          // Preserve repeated evidence across pages so the renderer can reject conflicts,
          // merge compatible positions, and then select its latest 50 valid unique games.
          // An SGP answer is kept only for the queue it was asked for.
          if (
            sgpRequest ? game.queueId === sgpRequest.queueId : Object.hasOwn(evidence, game.queueId)
          )
            data.push(row)
        }
        // [lolps] A team mode is thinly played. When a player has few games of the mode itself
        // that can count (old games and remakes cannot), their recent solo queue games are read
        // as well; they count for less (see the shared queue table).
        if (sgpRequest && !context.blind && step === 0) {
          // Only the requested mode is in data at this step. Duplicates, missing players,
          // remakes and conflicting results cannot fill the threshold for this player.
          const usable = validDraftGames(puuid, data, Date.now(), evidence).length
          if (usable < ONGOING_GAME_DRAFT_SUPPLEMENT_BELOW_GAMES)
            for (const queueId of otherQueues) {
              sgpRequests.push({ queueId, count: ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES })
              scanLimit += ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES
            }
        }
        const result: OngoingGameDraftHistory = {
          source: context.source,
          queueId: context.queueId,
          scannedCount,
          scanLimit,
          data: [...data]
        }
        runInAction(() => {
          state.draftMatchHistory[puuid] = result
        })
        ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'draft-match-history-loaded', puuid, result)
        // Queue matches may still be remakes/invalid samples. The renderer selects its latest
        // 50 valid games; keep scanning LCU within the 200-record budget instead of stopping at
        // 50 raw queue matches. No per-game details/timelines are needed.
        if (sgpRequest ? step >= sgpRequests.length - 1 : rows.length < pageSize || !hasFresh) break
      }
      if (isCurrent()) this._setStatus(puuid, 'loaded')
    } catch (error) {
      if (!isCurrent()) return
      // Explicit retries retain any pages already read; never label transport errors as no history.
      this._setStatus(puuid, 'error')
      // [lolps] The source, the queue and how the request failed. Not whose history it was, and
      // not the error itself: its address names the account.
      if (!isAbortError(error))
        logger.warn(
          `Draft history query failed: source=${context.source} queue=${context.queueId} ${describeDraftRequestFailure(error)}`
        )
    } finally {
      clearTimeout(timeout)
      if (this._requests.get(puuid) === token) this._requests.delete(puuid)
    }
  }
}
