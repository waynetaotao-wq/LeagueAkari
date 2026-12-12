import { useComponentName } from '@renderer-shared/composables/useComponentName'
import type { SgpApiStatus } from '@renderer-shared/composables/useSgpApiStatus'
import { useInstance } from '@renderer-shared/shards'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { SavedPlayerRenderer } from '@renderer-shared/shards/saved-player'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { EncounteredGame } from '@shared/shards/saved-player'
import {
  InjectionKey,
  Ref,
  computed,
  inject,
  markRaw,
  provide,
  reactive,
  ref,
  shallowRef,
  toRef,
  watch
} from 'vue'
import { MaybeRefOrGetter } from 'vue'

import { gameSummaryCacheKey, usePlayerTabsStore } from '@main-window/shards/player-tabs/store'

import { ENCOUNTERED_GAMES_PAGE_SIZE } from '../constants'
import { type PlayerTabDataSourceDecision, toLoadStatus } from './source-selection'

export type EncounteredGameContext = {
  pagedGames: Ref<PagedEncounteredGames | null>
  gameMap: Readonly<Record<number, LcuOrSgpGameSummary>>
  isLoading: Ref<boolean>
  loadGames: (page?: number) => Promise<void>
  deleteGame: (recordId: number) => Promise<void>
}

export const EncounteredGameContextKey: InjectionKey<EncounteredGameContext> = Symbol(
  'PlayerTabEncounteredGameContext'
)

export interface PagedEncounteredGames {
  data: EncounteredGame[]
  page: number
  pageSize: number
  total: number
}

/**
 * 加載 encountered games
 *
 * 此特性只会在非自己 tab 且同区的环境下生效
 */
export function provideEncounteredGames(props: {
  puuid: MaybeRefOrGetter<string>
  preferredSource: MaybeRefOrGetter<'lcu' | 'sgp'>
  sgpServerId: MaybeRefOrGetter<string>
  sgpApiStatus: MaybeRefOrGetter<SgpApiStatus>
  isSelfTab: MaybeRefOrGetter<boolean>
  isCrossRegion: MaybeRefOrGetter<boolean>
}) {
  const puuid = toRef(props.puuid)
  const preferredSource = toRef(props.preferredSource)
  const sgpServerId = toRef(props.sgpServerId)
  const sgpApiStatus = toRef(props.sgpApiStatus)
  const isSelfTab = toRef(props.isSelfTab)
  const isCrossRegion = toRef(props.isCrossRegion)

  const lcs = useLeagueClientStore()
  const pts = usePlayerTabsStore()

  const lc = useInstance(LeagueClientRenderer)
  const sgp = useInstance(SgpRenderer)
  const log = useInstance(LoggerRenderer)
  const sp = useInstance(SavedPlayerRenderer)

  const componentName = useComponentName()

  const isLoading = ref(false)
  const pagedGames = shallowRef<PagedEncounteredGames | null>(null)
  const gameMap = reactive<Record<number, LcuOrSgpGameSummary>>({})

  const dataSourceStatus = computed<PlayerTabDataSourceDecision>(() =>
    toLoadStatus({
      preferredSource: preferredSource.value,
      isCrossRegion: isCrossRegion.value,
      sgpApiStatus: sgpApiStatus.value
    })
  )

  const logDataSourceStatus = (status: PlayerTabDataSourceDecision) => {
    if (status.type === 'unavailable') {
      log.warn(
        componentName,
        `Cannot load encountered game summaries: SGP API is unavailable for ${sgpServerId.value}`
      )
    } else if (status.type === 'wait') {
      log.info(
        componentName,
        `Waiting for SGP API token readiness before loading encountered game summaries from ${sgpServerId.value}`
      )
    } else if (status.fallbackReason === 'sgp-api-unavailable') {
      log.warn(
        componentName,
        `Falling back to LCU encountered game summaries: SGP API is unavailable for ${sgpServerId.value}`
      )
    }
  }

  let request: AbortController | undefined
  const resetPage = () => {
    request?.abort()
    request = undefined
    isLoading.value = false
    pagedGames.value = null
    for (const id of Object.keys(gameMap)) delete gameMap[Number(id)]
  }
  const scope = computed(() => {
    const owner = lcs.summoner.me?.puuid
    const auth = lcs.auth
    if (isSelfTab.value || isCrossRegion.value || !owner || !puuid.value || !auth) return null
    return {
      selfPuuid: owner,
      puuid: puuid.value,
      region: auth.region,
      rsoPlatformId: auth.rsoPlatformId,
      server: sgpServerId.value,
      status: dataSourceStatus.value
    }
  })

  const loadGames = async (page = 1) => {
    const target = scope.value
    if (isLoading.value || !target) return
    const { server, status, ...query } = target
    request?.abort()
    request = new AbortController()
    const { signal } = request
    const current = () => !signal.aborted && target === scope.value
    isLoading.value = true
    const task = async (gameId: number) => {
      if (status.type !== 'load' || !current()) return
      try {
        const key = gameSummaryCacheKey(
          status.source,
          gameId,
          query.selfPuuid,
          server,
          query.region,
          query.rsoPlatformId
        )
        const cached = key ? pts.gameSummaryLruMap.get(key) : undefined
        if (cached?.source === status.source) {
          gameMap[gameId] = cached
          return
        }
        let summary: LcuOrSgpGameSummary
        if (status.source === 'sgp') {
          const { data } = await sgp.api.matchHistoryQuery.getGameSummaryByGameId(gameId, {
            __sgpServerId: server,
            signal
          })
          if (data.json?.gameId !== gameId) return
          summary = { source: 'sgp', gameId, data }
        } else {
          const { data } = await lc.api.matchHistory.getGame(gameId, { signal })
          if (data.gameId !== gameId) return
          summary = { source: 'lcu', gameId, data }
        }
        if (!current()) return
        gameMap[gameId] = markRaw(summary)
        if (
          key &&
          (summary.source === 'sgp' ||
            (summary.data.participants?.length > 1 &&
              summary.data.participantIdentities?.length === summary.data.participants.length))
        )
          pts.gameSummaryLruMap.set(key, summary)
      } catch (error) {
        if (current()) log.warn(componentName, error)
      }
    }
    try {
      const data = await sp.queryEncounteredGames({
        ...query,
        pageSize: ENCOUNTERED_GAMES_PAGE_SIZE,
        page
      })
      if (!current()) return
      for (const id of Object.keys(gameMap)) delete gameMap[Number(id)]
      pagedGames.value = data
      if (status.type !== 'load') logDataSourceStatus(status)
      else for (const id of new Set(data.data.map((g) => g.gameId))) void task(id)
    } catch (error) {
      if (current()) log.warn(componentName, error)
    } finally {
      if (current()) isLoading.value = false
    }
  }

  const deleteGame = async (recordId: number) => {
    const target = scope.value
    const list = pagedGames.value
    if (!target || !list?.data.some((g) => g.id === recordId)) return
    await sp.deleteEncounteredGame(recordId)
    if (scope.value === target && pagedGames.value === list)
      await loadGames(list.data.length === 1 ? Math.max(1, list.page - 1) : list.page)
  }

  watch(
    scope,
    (target, _, onCleanup) => {
      onCleanup(resetPage)
      if (target) void loadGames()
    },
    { immediate: true }
  )

  provide(EncounteredGameContextKey, {
    pagedGames,
    gameMap,
    isLoading,
    loadGames,
    deleteGame
  })

  return { pagedGames, gameMap, isLoading, loadGames, deleteGame }
}

export function useEncounteredGames() {
  const context = inject(EncounteredGameContextKey)

  if (!context) {
    throw new Error('useEncounteredGames must be used within a player tab component')
  }

  return context
}
