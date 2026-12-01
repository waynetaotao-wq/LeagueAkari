import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import {
  ONGOING_GAME_BLIND_DRAFT_QUEUES,
  ONGOING_GAME_DRAFT_HISTORY_QUEUES,
  ONGOING_GAME_DRAFT_SUPPLEMENT_BELOW_GAMES,
  ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES,
  type OngoingGameDraftHistory,
  type OngoingGameDraftQueueId,
  isDraftHistoryGame
} from '@shared/shards/ongoing-game'
import { isAbortError } from '@shared/utils/queue-keeper'
import { compareStructural, runInAction } from 'mobx'

import { ONGOING_GAME_MAIN_NAMESPACE, type OngoingGameMainContext } from './context'

type DraftHistoryContext = {
  key: string
  queueId: OngoingGameDraftQueueId
  /** Opponents are anonymous: only the local player's own history can be read. */
  blind: boolean
  source: 'sgp' | 'lcu'
  ready: boolean
  players: string[]
}

/** A mode-specific scouting sample, independent of the match-card filter and load count. */
export class OngoingGameDraftHistoryLoader {
  private _key: string | null = null
  private _requests = new Map<string, symbol>()
  private _sequence = 0

  constructor(private readonly _context: OngoingGameMainContext) {}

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
      session.myTeam.length !== 5 ||
      // An anonymous draft reads nobody on the other side, so their seats need not be listed.
      (ONGOING_GAME_BLIND_DRAFT_QUEUES.includes(stage.gameInfo.queueId)
        ? session.theirTeam.length > 5
        : session.theirTeam.length !== 5) ||
      (session.queueId > 0 && session.queueId !== stage.gameInfo.queueId) ||
      (session.gameId > 0 && stage.gameInfo.gameId > 0 && session.gameId !== stage.gameInfo.gameId)
    )
      return null

    const queueId = stage.gameInfo.queueId as OngoingGameDraftQueueId
    const blind = ONGOING_GAME_BLIND_DRAFT_QUEUES.includes(queueId)
    let players: string[]
    if (blind) {
      // Solo/duo and flex: the opponents are anonymous (and in solo/duo the teammates too).
      // Only the local player's own history is read; no hidden identity is looked up.
      if (!self || !session.myTeam.some((member) => member.cellId === session.localPlayerCellId))
        return null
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
      if (!publicIds.includes(self!)) return null
      players = [
        self!,
        ...session.theirTeam.map((member) => member.puuid),
        ...session.myTeam.filter((member) => member.puuid !== self).map((member) => member.puuid)
      ].filter((puuid) => publicIds.includes(puuid))
    }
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
    const { state, queueKeeper, ipc } = this._context
    if (context?.key !== this._key) {
      this._requests.clear()
      queueKeeper.cancelByTags('draft-history')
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
      this._requests.delete(puuid)
      queueKeeper.cancelByTags(['draft-history', puuid], 'and')
      runInAction(() => {
        delete state.draftMatchHistory[puuid]
        state.draftMatchHistoryLoadingState = Object.fromEntries(
          Object.entries(state.draftMatchHistoryLoadingState).filter(([id]) => id !== puuid)
        )
      })
      ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'draft-match-history-removed', puuid)
    }
    for (const puuid of context.players) {
      if (!context.ready) {
        this._requests.delete(puuid)
        queueKeeper.cancelByTags(['draft-history', puuid], 'and')
        this._setStatus(puuid, 'waiting')
      } else if (!this._requests.has(puuid)) {
        const status = state.draftMatchHistoryLoadingState[puuid]
        if (status === 'loaded' || (status === 'error' && !retry)) continue
        void this._load(puuid, context)
      }
    }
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
    const token = Symbol()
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
    const { state, leagueClient, sgp, queueKeeper, logger, ipc } = this._context
    // Completed pages are stable within this draft. Retry from the failed LCU page so a second
    // failure cannot replace a larger, already visible sample with only the first page.
    const previous = context.source === 'lcu' ? state.draftMatchHistory[puuid] : undefined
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
      ...(context.blind ? otherQueues.map((queueId) => ({ queueId, count: 50 })) : [])
    ]
    let scanLimit =
      context.source === 'sgp' ? sgpRequests.reduce((sum, request) => sum + request.count, 0) : 200
    let scannedCount = previous?.scannedCount ?? 0
    const deadline = AbortSignal.timeout(30_000)
    this._setStatus(puuid, 'loading')
    const timeout = setTimeout(() => {
      if (!isCurrent()) return
      this._requests.delete(puuid)
      queueKeeper.cancelByTags(['draft-history', puuid], 'and')
      this._setStatus(puuid, 'error')
    }, 30_000)
    try {
      for (let start = scannedCount, step = 0; start < scanLimit; start += 20, step++) {
        if (!isCurrent()) return
        const sgpRequest = context.source === 'sgp' ? sgpRequests[step] : undefined
        if (context.source === 'sgp' && !sgpRequest) break
        const pageSize = sgpRequest?.count ?? 20
        const rows = await queueKeeper.add(
          'match-history',
          `draft-history:${++this._sequence}`,
          async ({ signal }) => {
            const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
            combinedSignal.throwIfAborted()
            if (sgpRequest) {
              const response = await sgp.api.matchHistoryQuery.getMatchHistorySummaryByPlayerPuuid(
                puuid,
                {
                  startIndex: 0,
                  count: sgpRequest.count,
                  tag: `q_${sgpRequest.queueId}`,
                  signal: combinedSignal
                }
              )
              return response.data.games
                .filter((game) => game.json)
                .map((game) => ({
                  source: 'sgp' as const,
                  gameId: game.json.gameId,
                  data: game
                }))
            }
            const response = await leagueClient.api.matchHistory.getMatchHistory(
              puuid,
              start,
              start + pageSize - 1,
              { signal: combinedSignal }
            )
            return response.data.games.games.map((game) => ({
              source: 'lcu' as const,
              gameId: game.gameId,
              data: game
            }))
          },
          { priority: 26, tags: ['draft-history', puuid] }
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
          const now = Date.now()
          const usable = rows.filter((row) => {
            const game = row.source === 'sgp' ? row.data.json : row.data
            return game.queueId === context.queueId && isDraftHistoryGame(game, now)
          }).length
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
      if (!isAbortError(error))
        logger.warn('Draft history query failed', context.source, puuid, error)
    } finally {
      clearTimeout(timeout)
      if (this._requests.get(puuid) === token) this._requests.delete(puuid)
    }
  }
}
