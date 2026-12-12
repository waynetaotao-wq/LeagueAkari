import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import type { MatchHistoryQueryParams } from '@shared/http-api-axios-helper/sgp/match-history-query'

import {
  ONGOING_GAME_LOADING_PRIORITY,
  type OngoingGameMainContext,
  ongoingPlayerScope
} from './context'

type PendingPage = {
  id: string
  result: Promise<LcuOrSgpGameSummary[]>
  readers: number
}

/**
 * Cards and the draft advisor normally ask for exactly the same first page.
 * Share that transport only while it is in flight. Both consumers still apply
 * their own filtering, completion and timeout rules to the original rows.
 */
export class OngoingHistoryPages {
  private readonly _pending = new Map<string, PendingPage>()
  private _sequence = 0

  constructor(private readonly _context: OngoingGameMainContext) {}

  async read(
    puuid: string,
    source: 'sgp' | 'lcu',
    params: MatchHistoryQueryParams,
    signal: AbortSignal,
    options: { draft?: boolean; force?: boolean } = {}
  ) {
    signal.throwIfAborted()
    const { leagueClient, queueKeeper, sgp, state } = this._context
    const { startIndex = 0, count = 20 } = params
    const session = leagueClient.data.champSelect?.session
    const key = JSON.stringify([
      ongoingPlayerScope(this._context),
      session?.id,
      session?.gameId,
      state.queryStage.gameInfo?.queueId,
      puuid,
      source,
      startIndex,
      count,
      ...(source === 'sgp' ? [params.tag, params.tagsQueryType, params.__sgpServerId] : [])
    ])
    let page = options.force ? undefined : this._pending.get(key)
    if (!page || !queueKeeper.hasTask(page.id)) {
      const id = `history-page:${++this._sequence}`
      const result = queueKeeper.add(
        'match-history',
        id,
        async ({ signal: transport }) => {
          if (source === 'sgp') {
            const { data } = await sgp.api.matchHistoryQuery.getMatchHistorySummaryByPlayerPuuid(
              puuid,
              {
                ...params,
                startIndex,
                count,
                signal: transport
              }
            )
            return data.games
              .filter((game) => game.json)
              .map((game) => ({
                source: 'sgp' as const,
                gameId: game.json.gameId,
                data: game
              }))
          }
          const { data } = await leagueClient.api.matchHistory.getMatchHistory(
            puuid,
            startIndex,
            startIndex + count - 1,
            { signal: transport }
          )
          return data.games.games.map((game) => ({
            source: 'lcu' as const,
            gameId: game.gameId,
            data: game
          }))
        },
        {
          priority: ONGOING_GAME_LOADING_PRIORITY.MATCH_HISTORY + (options.draft ? 1 : 0),
          tags: [puuid, 'history-page', source]
        }
      )
      page = { id, result, readers: 0 }
      if (!options.force) this._pending.set(key, page)
    }
    const current = page
    current.readers++
    return new Promise<LcuOrSgpGameSummary[]>((resolve, reject) => {
      const release = () => {
        signal.removeEventListener('abort', cancel)
        if (--current.readers === 0) {
          if (this._pending.get(key) === current) this._pending.delete(key)
          queueKeeper.cancelById(current.id)
        }
      }
      const cancel = () => {
        release()
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      current.result.then(resolve, reject).finally(() => {
        if (!signal.aborted) release()
      })
    })
  }
}
