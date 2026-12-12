import type { OngoingGameDraftHistory } from '@shared/shards/ongoing-game'
import { markRaw } from 'vue'

import {
  type LcuOrSgpGameSummary,
  MAIN_SHARD_NAMESPACE,
  type OngoingGameAllData,
  type OngoingGameRendererContext
} from './context'
import { useOngoingGameStore } from './store'

export class OngoingGameStoreEventHandlers {
  // [lolps] Replay events received while getAll() was in flight over its initial snapshot.
  // Removals and a clear must take precedence over an older snapshot in a new window.
  private _initialEvents: Array<() => void> | null = []

  constructor(private readonly context: OngoingGameRendererContext) {}

  register() {
    const store = useOngoingGameStore()
    const { ipc } = this.context

    const listen = (event: string, apply: (...args: any[]) => void) => {
      ipc.onEvent(MAIN_SHARD_NAMESPACE, event, (...args) => {
        if (this._initialEvents) this._initialEvents.push(() => apply(...args))
        else apply(...args)
      })
    }

    listen('draft-match-history-clear', () => {
      store.draftMatchHistory = {}
    })
    listen('draft-match-history-removed', (puuid: string) => {
      const next = { ...store.draftMatchHistory }
      delete next[puuid]
      store.draftMatchHistory = next
    })
    listen('draft-match-history-loaded', (puuid: string, data: OngoingGameDraftHistory) => {
      store.draftMatchHistory = { ...store.draftMatchHistory, [puuid]: markRaw(data) }
    })

    listen('clear', () => {
      store.summoner = {}
      store.matchHistory = {}
      store.rankedStats = {}
      store.championMastery = {}
      store.savedInfo = {}
      store.cachedGames = {}
      store.gameDetails = {}
    })

    listen('clear-player', (puuid: string) => {
      delete store.summoner[puuid]
      delete store.matchHistory[puuid]
      delete store.rankedStats[puuid]
      delete store.championMastery[puuid]
      delete store.savedInfo[puuid]
    })

    listen('summoner-removed', (puuid: string) => {
      delete store.summoner[puuid]
    })

    listen('ranked-stats-removed', (puuid: string) => {
      delete store.rankedStats[puuid]
    })

    listen('champion-mastery-removed', (puuid: string) => {
      delete store.championMastery[puuid]
    })

    listen('match-history-removed', (puuid: string) => {
      delete store.matchHistory[puuid]
    })

    listen('saved-info-removed', (puuid: string) => {
      delete store.savedInfo[puuid]
    })

    listen('match-history-loaded', (puuid: string, data) => {
      store.matchHistory[puuid] = markRaw(data)

      const games = data.data as LcuOrSgpGameSummary[]
      games.forEach((game) => (store.cachedGames[game.gameId] = markRaw(game)))
    })

    listen('additional-game-loaded', (gameId: number, data) => {
      store.cachedGames[gameId] = markRaw(data)
    })

    listen('game-details-loaded', (gameId: number, data) => {
      store.gameDetails[gameId] = markRaw(data)
    })

    listen('game-details-removed', (gameId: number) => {
      delete store.gameDetails[gameId]
    })

    listen('summoner-loaded', (puuid: string, data) => {
      store.summoner[puuid] = markRaw(data)
    })

    listen('ranked-stats-loaded', (puuid: string, data) => {
      store.rankedStats[puuid] = markRaw(data)
    })

    listen('champion-mastery-loaded', (puuid: string, data) => {
      store.championMastery[puuid] = markRaw(data)
    })

    listen('saved-info-loaded', (puuid: string, data) => {
      store.savedInfo[puuid] = markRaw(data)
    })
  }

  async loadInitialData(data: OngoingGameAllData) {
    const store = useOngoingGameStore()
    const {
      championMastery,
      matchHistory,
      rankedStats,
      savedInfo,
      summoner,
      additionalGames,
      gameDetails
    } = data

    store.championMastery = this._toShallowedMarkRaw(championMastery)
    store.draftMatchHistory = this._toShallowedMarkRaw(data.draftMatchHistory)
    store.matchHistory = this._toShallowedMarkRaw(matchHistory)
    store.rankedStats = this._toShallowedMarkRaw(rankedStats)
    store.savedInfo = this._toShallowedMarkRaw(savedInfo)
    store.summoner = this._toShallowedMarkRaw(summoner)
    store.gameDetails = this._toShallowedMarkRaw(gameDetails)

    Object.values(matchHistory).forEach((entry) => {
      const games = entry.data as LcuOrSgpGameSummary[]
      games.forEach((game) => (store.cachedGames[game.gameId] = markRaw(game)))
    })

    // [lolps] 与上面的 additional-game-loaded 事件存成同一种形状、同一个键：整条记录按它的 gameId 存。
    // 以前这里存的是拆开后的内容、键取自内容里的 gameId（SGP 的记录在那一层没有这个字段），
    // 后打开的窗口因此找不到「见过的对局」。
    Object.values(additionalGames).forEach((entry) => {
      store.cachedGames[entry.gameId] = markRaw(entry)
    })
    const events = this._initialEvents
    this._initialEvents = null
    for (const apply of events ?? []) apply()
  }

  private _toShallowedMarkRaw<T extends object>(obj: T) {
    return Object.entries(obj).reduce(
      (acc, [key, value]) => {
        acc[key] = markRaw(value)
        return acc
      },
      {} as Record<keyof T, any>
    )
  }
}
