import type {
  LcuGameSummary,
  LcuOrSgpGameDetails,
  LcuOrSgpGameSummary
} from '@shared/data-adapter/wrapper'
import type { MatchHistoryQueryParams } from '@shared/http-api-axios-helper/sgp/match-history-query'
import { isAbortError } from '@shared/utils/queue-keeper'
import { isAxiosError } from 'axios'
import { compareStructural, runInAction } from 'mobx'
import LRUMap from 'quick-lru'

import {
  ONGOING_GAME_LOADING_PRIORITY,
  ONGOING_GAME_MAIN_NAMESPACE,
  type OngoingGameMainContext,
  ongoingPlayerScope,
  ongoingRoster
} from './context'
import { gameIdsWorthDetails } from './game-details-selection'
import type { OngoingHistoryPages } from './history-pages'

type Source = 'sgp' | 'lcu'
type HistoryQuery = { source: Source; params: MatchHistoryQueryParams }
type HistoryRequest = HistoryQuery & { summaries: Set<number>; controller: AbortController }
type SharedSummary = { readers: Set<HistoryRequest>; result: Promise<LcuGameSummary | undefined> }

function matchesQuery(query: HistoryQuery, source: Source, params: MatchHistoryQueryParams) {
  return (
    query.source === source &&
    query.params.startIndex === params.startIndex &&
    query.params.count === params.count &&
    (source === 'lcu' ||
      (query.params.tag === params.tag &&
        query.params.tagsQueryType === params.tagsQueryType &&
        query.params.__sgpServerId === params.__sgpServerId))
  )
}

/** LCU history often contains only the requested participant. Compare shared facts
 * by participant ID so an older full game cannot hide a corrected result. */
function matchesLcuPage(full: LcuGameSummary['data'], page: LcuGameSummary['data']) {
  for (const key of ['gameCreation', 'gameDuration', 'queueId', 'endOfGameResult'] as const) {
    if (page[key] !== undefined && page[key] !== full[key]) return false
  }
  if (!Array.isArray(page.participants)) return true
  return page.participants.every((player) => {
    const peer = full.participants?.find((p) => p?.participantId === player?.participantId)
    if (!peer || !player || peer.championId !== player.championId || peer.teamId !== player.teamId)
      return false
    if (!player.stats) return true
    if (!peer.stats) return false
    // The list and the full response do not always have the same optional fields.
    for (const key of Object.keys(player.stats) as Array<keyof typeof player.stats>) {
      if (Object.hasOwn(peer.stats, key) && !compareStructural(player.stats[key], peer.stats[key]))
        return false
    }
    return true
  })
}

export class OngoingGameMatchHistoryLoader {
  private readonly _gameSummaryLruMap = new LRUMap<string, LcuOrSgpGameSummary>({ maxSize: 256 })
  private readonly _gameDetailsLruMap = new LRUMap<string, LcuOrSgpGameDetails>({ maxSize: 256 })
  private readonly _requests = new Map<string, HistoryRequest>()
  private readonly _summaries = new Map<number, SharedSummary>()
  private readonly _details = new Map<number, { source: Source }>()
  private readonly _retryTimers = new Map<number, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly _context: OngoingGameMainContext,
    private readonly _pages: OngoingHistoryPages
  ) {}

  watch() {
    const { mobxUtils, settings, sgp, state } = this._context
    // [lolps] Use the same live stage as the cards. A lobby can persist through another draft.
    // Set the initial filter before requesting anything, and keep a manual filter across a phase change.
    mobxUtils.reaction(
      () => ({
        queueId:
          ongoingPlayerScope(this._context) === null
            ? undefined
            : state.queryStage.gameInfo?.queueId,
        preference: settings.matchHistoryTagPreference
      }),
      ({ queueId, preference }) =>
        state.setMatchHistoryTagParams({
          tag: preference === 'current' && queueId && queueId > 0 ? `q_${queueId}` : undefined
        }),
      { fireImmediately: true, equals: compareStructural }
    )

    mobxUtils.reaction(
      () => ({
        ...ongoingRoster(this._context),
        source: state.apiShouldUse,
        ready: state.apiShouldUse === 'lcu' || sgp.state.isTokenReady,
        count: settings.matchHistoryLoadCount,
        params: state.matchHistoryTagParams
      }),
      ({ players, phase, starting, count, params, source }, previous) => {
        if (starting) return
        const finished = previous?.phase === 'in-game' && phase !== 'in-game'
        this.updateMatchHistories(players, { startIndex: 0, count, ...params }, source, finished)
      },
      { equals: compareStructural, fireImmediately: true }
    )

    mobxUtils.reaction(
      () => ({
        apiSource: state.apiShouldUse,
        ready: state.apiShouldUse === 'lcu' || sgp.state.isTokenReady,
        gameIds: gameIdsWorthDetails(
          Object.values(state.matchHistory).filter((row) => row.source === state.apiShouldUse),
          settings.gameDetailsLoadCount
        )
      }),
      ({ apiSource, gameIds, ready }) => {
        const wanted = new Set(gameIds)
        for (const [id, { source }] of this._details) {
          if (!ready || source !== apiSource || !wanted.has(id)) {
            this._details.delete(id)
            this._context.queueKeeper.cancelById(`${source}-game-details:${id}`)
          }
        }
        for (const m of Object.values(state.gameDetails)) {
          if (!wanted.has(m.gameId) || m.source !== apiSource) {
            delete state.gameDetails[m.gameId]
            this._context.ipc.sendEvent(
              ONGOING_GAME_MAIN_NAMESPACE,
              'game-details-removed',
              m.gameId
            )
          }
        }
        if (ready) void this.loadGameDetails([...wanted], { apiSource })
      },
      { delay: 300, equals: compareStructural, fireImmediately: true }
    )

    mobxUtils.reaction(
      () => ({
        source: state.apiShouldUse,
        ready: state.apiShouldUse === 'lcu' || sgp.state.isTokenReady,
        games: this._encounters().map((row) => row.gameId)
      }),
      ({ source, ready, games }, previous) => {
        const wanted = new Set(games)
        const sameSource = previous?.source === source
        for (const id of previous?.games ?? []) {
          if (!sameSource || !ready || !wanted.has(id))
            this._context.queueKeeper.cancelById(
              `${previous?.source}-additional-game-summary:${id}`
            )
        }
        for (const [id, timer] of this._retryTimers) {
          if (!sameSource || !ready || !wanted.has(id)) {
            clearTimeout(timer)
            this._retryTimers.delete(id)
          }
        }
        if (ready) {
          const existing = new Set(sameSource && previous?.ready ? previous.games : [])
          void this.loadAdditionalGame(
            [...wanted].filter((id) => !existing.has(id)),
            { apiSource: source }
          )
        }
      },
      { equals: compareStructural, fireImmediately: true }
    )
  }

  reset() {
    for (const timer of this._retryTimers.values()) clearTimeout(timer)
    this._retryTimers.clear()
    for (const request of this._requests.values()) request.controller.abort()
    this._requests.clear()
    this._summaries.clear()
    this._details.clear()
    this._context.queueKeeper.cancelByTags([
      'game-summary',
      'game-details',
      'additional-game-summary'
    ])
    this._gameDetailsLruMap.clear()
    this._gameSummaryLruMap.clear()
  }

  updateMatchHistories(
    puuids: string[],
    params: MatchHistoryQueryParams,
    apiSource: Source,
    force = false
  ) {
    const { state, ipc } = this._context
    const wanted = new Set(puuids)
    const previous = new Set([
      ...Object.keys(state.matchHistory),
      ...Object.keys(state.matchHistoryLoadingState),
      ...this._requests.keys()
    ])
    for (const puuid of previous) {
      if (wanted.has(puuid)) continue
      this._cancelHistory(puuid)
      delete state.matchHistory[puuid]
      const loading = { ...state.matchHistoryLoadingState }
      delete loading[puuid]
      state.matchHistoryLoadingState = loading
      ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'match-history-removed', puuid)
    }

    for (const puuid of wanted) {
      void this.loadMatchHistory(puuid, { params, force, apiSource })
    }
  }

  private _cancelHistory(puuid: string) {
    const request = this._requests.get(puuid)
    if (!request) return
    this._requests.delete(puuid)
    const { queueKeeper } = this._context
    request.controller.abort()
    // A second card may be waiting for the exact same LCU summary.
    for (const gameId of request.summaries) {
      const pending = this._summaries.get(gameId)
      if (!pending?.readers.delete(request) || pending.readers.size) continue
      this._summaries.delete(gameId)
      queueKeeper.cancelById(`lcu-game-summary:${gameId}`)
    }
  }

  async loadMatchHistory(
    puuid: string,
    options: { params: MatchHistoryQueryParams; force?: boolean; apiSource: Source } = {
      params: { startIndex: 0, count: 20 },
      apiSource: 'lcu'
    }
  ) {
    const { params, force, apiSource } = options
    const { ipc, logger, sgp, state } = this._context
    const current = state.matchHistory[puuid]
    const pending = this._requests.get(puuid)
    const ready = apiSource === 'lcu' || sgp.state.isTokenReady
    if (pending && ready && !force && matchesQuery(pending, apiSource, params)) return
    this._cancelHistory(puuid)

    if (current && !matchesQuery(current, apiSource, params)) {
      delete state.matchHistory[puuid]
      ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'match-history-removed', puuid)
    } else if (
      current &&
      !force &&
      !pending &&
      state.matchHistoryLoadingState[puuid] === 'loaded'
    ) {
      return
    }

    if (!ready) {
      state.setMatchHistoryLoadingState(puuid, 'error')
      return
    }

    const request: HistoryRequest = {
      source: apiSource,
      params,
      summaries: new Set(),
      controller: new AbortController()
    }
    this._requests.set(puuid, request)
    state.setMatchHistoryLoadingState(puuid, 'loading')
    const scope = state.matchHistory
    const isCurrent = () => this._requests.get(puuid) === request && state.matchHistory === scope
    // Includes time spent waiting for the queue. A stuck request must not own a slot forever.
    const timeout = setTimeout(() => {
      if (!isCurrent()) return
      this._cancelHistory(puuid)
      state.setMatchHistoryLoadingState(puuid, 'error')
    }, 60_000)
    try {
      const games = await this._readHistory(puuid, request, force)
      if (!isCurrent()) return
      if (apiSource === 'sgp' && !sgp.state.isTokenReady) {
        state.setMatchHistoryLoadingState(puuid, 'error')
        return
      }
      const result = { data: games, params, source: apiSource }
      runInAction(() => {
        state.matchHistory[puuid] = result
        state.setMatchHistoryLoadingState(puuid, 'loaded')
      })
      ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'match-history-loaded', puuid, result)
    } catch (error) {
      if (!isCurrent()) return
      state.setMatchHistoryLoadingState(puuid, 'error')
      if (!isAbortError(error)) logger.warn('Error loading player match history', error, puuid)
    } finally {
      clearTimeout(timeout)
      if (this._requests.get(puuid) === request) this._requests.delete(puuid)
    }
  }

  private async _readHistory(
    puuid: string,
    request: HistoryRequest,
    force?: boolean
  ): Promise<LcuOrSgpGameSummary[]> {
    const rows = await this._pages.read(
      puuid,
      request.source,
      request.params,
      request.controller.signal,
      { force }
    )
    if (this._requests.get(puuid) !== request) return []
    if (request.source === 'sgp') return rows
    return Promise.all(
      rows.map(async (row) => {
        if (row.source !== 'lcu') return row
        const full = await this._completeGame(row, request)
        return full && matchesLcuPage(full.data, row.data) ? full : row
      })
    )
  }

  private _completeGame(page: LcuGameSummary, request: HistoryRequest) {
    const { gameId } = page
    const { queueKeeper, leagueClient, logger } = this._context
    const key = `lcu:${gameId}`
    const cached = this._gameSummaryLruMap.get(key)
    if (cached?.source === 'lcu') {
      if (matchesLcuPage(cached.data, page.data)) return cached
      this._gameSummaryLruMap.delete(key)
    }
    request.summaries.add(gameId)
    const pending = this._summaries.get(gameId)
    if (pending) {
      pending.readers.add(request)
      return pending.result
    }
    const readers = new Set([request])
    const result = queueKeeper
      .add(
        'misc',
        `lcu-game-summary:${gameId}`,
        ({ signal }) => leagueClient.api.matchHistory.getGame(gameId, { signal }),
        { priority: Infinity, tags: ['game-summary', 'lcu', `part-of:${gameId}`] }
      )
      .then(({ data }) => {
        if (data.gameId !== gameId || this._summaries.get(gameId)?.readers !== readers) return
        const row: LcuGameSummary = { gameId, source: 'lcu', data }
        this._gameSummaryLruMap.set(key, row)
        return row
      })
      .catch((error) => {
        if (!isAbortError(error)) logger.warn('Error loading game summary', error, gameId)
        return undefined
      })
      .finally(() => {
        if (this._summaries.get(gameId)?.readers === readers) this._summaries.delete(gameId)
      })
    this._summaries.set(gameId, { readers, result })
    return result
  }

  async loadGameDetails(
    gameIds: number[],
    options: { force?: boolean; apiSource: Source; priority?: number } = { apiSource: 'lcu' }
  ) {
    const { force, apiSource, priority } = options
    const { ipc, leagueClient, logger, queueKeeper, sgp, state } = this._context
    const scope = state.gameDetails
    await Promise.allSettled(
      gameIds.map(async (gameId) => {
        if ((scope[gameId]?.source === apiSource && !force) || this._details.has(gameId)) return
        const key = `${apiSource}:${gameId}`
        const request = { source: apiSource }
        this._details.set(gameId, request)
        const taskId = `${apiSource}-game-details:${gameId}`
        const taskOptions = {
          priority: priority ?? ONGOING_GAME_LOADING_PRIORITY.GAME_DETAILS,
          tags: [String(gameId), 'game-details', apiSource]
        }
        try {
          let row = this._gameDetailsLruMap.get(key)
          if (!row) {
            if (apiSource === 'sgp') {
              const { data } = await queueKeeper.add(
                'match-history',
                taskId,
                ({ signal }) =>
                  sgp.api.matchHistoryQuery.getGameDetailsByGameId(gameId, { signal }),
                taskOptions
              )
              if (data.json?.gameId !== gameId || !sgp.state.isTokenReady) return
              row = { data, gameId, source: 'sgp' }
            } else {
              const { data } = await queueKeeper.add(
                'misc',
                taskId,
                ({ signal }) => leagueClient.api.matchHistory.getTimeline(gameId, { signal }),
                taskOptions
              )
              row = { data, gameId, source: 'lcu' }
            }
          }
          if (
            this._details.get(gameId) !== request ||
            scope !== state.gameDetails ||
            state.apiShouldUse !== apiSource
          )
            return
          this._gameDetailsLruMap.set(key, row)
          runInAction(() => {
            scope[gameId] = row
          })
          ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'game-details-loaded', gameId, row)
        } catch (error) {
          if (!isAbortError(error)) logger.warn('Error loading game details', error, gameId)
        } finally {
          if (this._details.get(gameId) === request) this._details.delete(gameId)
        }
      })
    )
  }

  private _encounters() {
    const { leagueClient, state } = this._context
    const auth = leagueClient.state.auth
    const self = leagueClient.data.summoner.me?.puuid
    return Object.values(state.savedInfo).flatMap((info) =>
      info.encounteredGames.data.filter(
        (row) =>
          row.selfPuuid === self &&
          row.region === auth?.region &&
          row.rsoPlatformId === auth?.rsoPlatformId
      )
    )
  }

  /** A just-ended match may still be propagating. Retry a recent 404 once, only while needed. */
  private _retryRecent(gameId: number, apiSource: Source) {
    const { state } = this._context
    const scope = state.additionalGame
    const recent = this._encounters().some(
      (game) =>
        game.gameId === gameId &&
        Date.now() - game.updateAt.getTime() >= 0 &&
        Date.now() - game.updateAt.getTime() < 120_000
    )
    if (!recent || this._retryTimers.has(gameId)) return
    const timer = setTimeout(() => {
      this._retryTimers.delete(gameId)
      if (
        scope === state.additionalGame &&
        apiSource === state.apiShouldUse &&
        this._encounters().some((game) => game.gameId === gameId)
      ) {
        void this.loadAdditionalGame([gameId], { apiSource, retry: true })
      }
    }, 30_000)
    this._retryTimers.set(gameId, timer)
  }

  async loadAdditionalGame(gameIds: number[], options: { apiSource: Source; retry?: boolean }) {
    const { apiSource, retry } = options
    const { ipc, leagueClient, logger, queueKeeper, sgp, state } = this._context
    if (apiSource === 'sgp' && !sgp.state.isTokenReady) return
    const scope = state.additionalGame
    await Promise.allSettled(
      gameIds.map(async (gameId) => {
        const taskId = `${apiSource}-additional-game-summary:${gameId}`
        const key = `${apiSource}:${gameId}`
        if (
          scope[gameId]?.source === apiSource ||
          queueKeeper.hasTask(taskId) ||
          this._retryTimers.has(gameId)
        )
          return
        const taskOptions = {
          priority: Infinity,
          tags: [String(gameId), 'additional-game-summary', apiSource]
        }
        try {
          let row = this._gameSummaryLruMap.get(key)
          if (!row) {
            if (apiSource === 'sgp') {
              const { data } = await queueKeeper.add(
                'misc',
                taskId,
                ({ signal }) =>
                  sgp.api.matchHistoryQuery.getGameSummaryByGameId(gameId, { signal }),
                taskOptions
              )
              if (data.json?.gameId !== gameId || !sgp.state.isTokenReady) return
              row = { data, gameId, source: 'sgp' }
            } else {
              const { data } = await queueKeeper.add(
                'misc',
                taskId,
                ({ signal }) => leagueClient.api.matchHistory.getGame(gameId, { signal }),
                taskOptions
              )
              if (data.gameId !== gameId) return
              row = { data, gameId, source: 'lcu' }
            }
          }
          if (
            scope !== state.additionalGame ||
            state.apiShouldUse !== apiSource ||
            !this._encounters().some((game) => game.gameId === gameId)
          )
            return
          this._gameSummaryLruMap.set(key, row)
          runInAction(() => {
            scope[gameId] = row
          })
          ipc.sendEvent(ONGOING_GAME_MAIN_NAMESPACE, 'additional-game-loaded', gameId, row)
        } catch (error) {
          if (
            isAbortError(error) ||
            scope !== state.additionalGame ||
            state.apiShouldUse !== apiSource
          )
            return
          if (!retry && isAxiosError(error) && error.response?.status === 404)
            this._retryRecent(gameId, apiSource)
          else logger.warn('Error loading additional game', error, gameId)
        }
      })
    )
  }
}
