import {
  ReviewMatchCache,
  createReviewDataLoader
} from '@renderer-shared/components/review-studio/data-loader'
import { createReviewFixture } from '@renderer-shared/components/review-studio/test-fixtures'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { SavedPlayerRenderer } from '@renderer-shared/shards/saved-player'
import type { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { SavedSettingWatcher } from '@renderer-shared/shards/setting-utils/saved-setting-watcher'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import lcuGameFixture from '@shared/test-fixtures/api/snapshots/2026-05-16-tencent-hn10/lcu/match-history/games/q_420.json'
import lcuTimelineFixture from '@shared/test-fixtures/api/snapshots/2026-05-16-tencent-hn10/lcu/match-history/timelines/q_420.json'
import sgpHistoryFixture from '@shared/test-fixtures/api/snapshots/2026-05-16-tencent-hn10/sgp/match-history-query/q_420.json'
import type { SummonerInfo } from '@shared/types/league-client/summoner'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, nextTick, ref } from 'vue'

import type { MatchHistoryInitParams } from '@main-window/shards/player-tabs/context'
import { syncPlayerTabsSettings } from '@main-window/shards/player-tabs/settings-sync'
import { usePlayerTabsStore } from '@main-window/shards/player-tabs/store'

import { createEmptyState } from '../widgets/match-history-filters/filter-state'
import { provideEncounteredGames } from './encountered-games'
import { type MatchHistoryContext, provideMatchHistory } from './match-history'

const mocks = vi.hoisted(() => ({
  useInstance: vi.fn(),
  getSgpMatchHistory: vi.fn(),
  getSgpGame: vi.fn(),
  encounters: vi.fn(),
  getSgpDetails: vi.fn(),
  getLcuMatchHistory: vi.fn(),
  getLcuGame: vi.fn(),
  getLcuTimeline: vi.fn(),
  getReplayConfiguration: vi.fn(),
  logWarn: vi.fn(),
  notificationError: vi.fn()
}))

vi.mock('@renderer-shared/shards', () => ({ useInstance: mocks.useInstance }))
vi.mock('@renderer-shared/shards/league-client', () => ({
  LeagueClientRenderer: class {}
}))
vi.mock('@renderer-shared/shards/sgp', () => ({ SgpRenderer: class {} }))
vi.mock('@renderer-shared/shards/saved-player', () => ({ SavedPlayerRenderer: class {} }))
vi.mock('@renderer-shared/shards/logger', () => ({ LoggerRenderer: class {} }))
vi.mock('i18next-vue', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', () => ({
  useNotification: () => ({ error: mocks.notificationError }),
  useMessage: () => ({ error: vi.fn(), success: vi.fn() })
}))

// Mount the data provider without a DOM; the API boundary is the observable result.
const renderer = createRenderer<object, object>({
  patchProp: () => {},
  insert: () => {},
  remove: () => {},
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText: () => {},
  setElementText: () => {},
  parentNode: () => null,
  nextSibling: () => null
})

const cleanups: (() => void)[] = []

function mountMatchHistory(
  options: {
    ready?: boolean
    source?: 'lcu' | 'sgp'
    initParams?: MatchHistoryInitParams
  } = {}
) {
  const status = ref({ canUse: true, isReady: options.ready ?? true })
  const source = ref(options.source ?? 'sgp')
  const puuid = ref('player-1')
  const serverId = ref('HN10')
  let context!: MatchHistoryContext
  const app = renderer.createApp({
    setup() {
      context = provideMatchHistory(
        {
          puuid,
          preferredSource: source,
          sgpServerId: serverId,
          isCrossRegion: false,
          sgpApiStatus: status,
          filterState: createEmptyState(),
          syncCollectFilterState: vi.fn()
        },
        {
          pendingInitParams: ref({}),
          consumeMatchHistoryInitParams: () => options.initParams ?? null,
          onMatchHistoryInitParamsUpdate: () => {}
        }
      )
      return () => null
    }
  })
  app.mount({})
  let mounted = true
  const unmount = () => {
    if (mounted) app.unmount()
    mounted = false
  }
  cleanups.push(unmount)
  return { context, status, source, puuid, serverId, unmount }
}

async function waitForLoad(context: MatchHistoryContext) {
  await vi.waitFor(() => {
    expect(context.page.value).not.toBeNull()
    expect(context.isLoading.value).toBe(false)
  })
}

describe('match history loading', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetAllMocks()
    mocks.getSgpMatchHistory.mockResolvedValue({ data: { games: [] } })
    mocks.getLcuMatchHistory.mockResolvedValue({ data: { games: { games: [] } } })
    mocks.getLcuGame.mockImplementation(async (gameId: number) => ({
      data: { ...lcuGameFixture, gameId }
    }))
    mocks.getLcuTimeline.mockResolvedValue({ data: lcuTimelineFixture })
    mocks.getReplayConfiguration.mockResolvedValue({ data: { isReplaysEnabled: false } })
    const instances = new Map<unknown, unknown>([
      [SavedPlayerRenderer, { queryEncounteredGames: mocks.encounters }],
      [
        SgpRenderer,
        {
          api: {
            matchHistoryQuery: {
              getMatchHistorySummaryByPlayerPuuid: mocks.getSgpMatchHistory,
              getGameSummaryByGameId: mocks.getSgpGame,
              getGameDetailsByGameId: mocks.getSgpDetails
            }
          }
        }
      ],
      [
        LeagueClientRenderer,
        {
          api: {
            matchHistory: {
              getMatchHistory: mocks.getLcuMatchHistory,
              getGame: mocks.getLcuGame,
              getTimeline: mocks.getLcuTimeline
            },
            replays: { getConfiguration: mocks.getReplayConfiguration }
          },
          onLcuEventVue: () => {}
        }
      ],
      [LoggerRenderer, { info: vi.fn(), warn: mocks.logWarn, error: vi.fn() }]
    ])
    mocks.useInstance.mockImplementation((shard) => instances.get(shard))
  })

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    expect(mocks.notificationError).not.toHaveBeenCalled()
  })

  it('loads the saved mode after recreating the renderer store', async () => {
    const saved = new Map<string, unknown>()
    let watcher: SavedSettingWatcher
    const settings = {
      get: async (namespace: string, key: string, fallback: unknown) =>
        saved.get(`${namespace}/${key}`) ?? fallback,
      set: async (namespace: string, key: string, value: unknown) => {
        saved.set(`${namespace}/${key}`, value)
      },
      savedPropVue: (...args: Parameters<SavedSettingWatcher['savedPropVue']>) =>
        watcher.savedPropVue(...args)
    } as unknown as SettingUtilsRenderer
    watcher = new SavedSettingWatcher(settings)
    cleanups.push(() => watcher.dispose())
    await syncPlayerTabsSettings(settings)
    usePlayerTabsStore().frontendSettings.defaultMatchHistoryTag = 'q_420'
    await nextTick()
    watcher.dispose()

    setActivePinia(createPinia())
    await syncPlayerTabsSettings(settings)
    const { context } = mountMatchHistory()
    await waitForLoad(context)

    expect(mocks.getSgpMatchHistory).toHaveBeenCalledWith('player-1', {
      tag: 'q_420',
      startIndex: 0,
      count: 20,
      __sgpServerId: 'HN10',
      signal: expect.any(AbortSignal)
    })
    expect(context.page.value?.queryParams.tag).toBe('q_420')
  })

  it('keeps all modes unfiltered for a new installation', async () => {
    const { context } = mountMatchHistory()
    await waitForLoad(context)

    expect(mocks.getSgpMatchHistory.mock.calls[0][1].tag).toBeUndefined()
  })

  function linkedStudio(gameId = 88501) {
    const game = createReviewFixture({ gameId })
    const identity = {
      puuid: 'player-1',
      sgpServerId: 'HN10',
      ownerPuuid: 'owner',
      ownerServerId: 'HN10'
    }
    useLeagueClientStore().summoner.me = { puuid: identity.ownerPuuid } as SummonerInfo
    useSgpStore().availability.sgpServerId = identity.ownerServerId
    mocks.getSgpMatchHistory.mockResolvedValue({ data: { games: [game.summary] } })
    mocks.getSgpDetails.mockResolvedValue({ data: game.details })
    const fetchDetails = vi.fn(async () => game.details)
    const fetchSummary = vi.fn(async () => game.summary)
    const loader = createReviewDataLoader(
      {
        details: fetchDetails,
        summary: fetchSummary,
        history: async () => [game.summary]
      },
      undefined,
      new ReviewMatchCache(0)
    )
    const read = (target = identity, signal = new AbortController().signal, refresh = false) =>
      loader.loadMatch(target, gameId, signal, structuredClone(game.summary), refresh)
    return { game, identity, read, fetchDetails, fetchSummary }
  }

  it('reuses a matching open SGP page for a review, but never for another login, server, target or a manual refresh', async () => {
    const { read, identity, fetchDetails, fetchSummary } = linkedStudio()
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    expect((await read()).ok).toBe(true)
    expect(mocks.getSgpDetails).toHaveBeenCalledTimes(1)
    expect(fetchDetails).not.toHaveBeenCalled()
    for (const other of [
      { ownerPuuid: 'new' },
      { ownerServerId: 'HN1' },
      { puuid: 'player-3' },
      { sgpServerId: 'HN1' }
    ]) {
      expect((await read({ ...identity, ...other })).ok).toBe(true)
    }
    expect(fetchDetails).toHaveBeenCalledTimes(4)
    expect((await read(identity, undefined, true)).ok).toBe(true)
    expect(fetchSummary).toHaveBeenCalledTimes(1)
    expect(fetchDetails).toHaveBeenCalledTimes(5)
    expect((await read()).ok).toBe(true)
    expect(fetchDetails).toHaveBeenCalledTimes(6)
  })

  it('leaves a loading tab intact on review cancellation, then lets a second review finish with that tab', async () => {
    const { read, identity, game, fetchDetails } = linkedStudio()
    const pending = Promise.withResolvers<{ data: typeof game.details }>()
    mocks.getSgpDetails.mockReturnValueOnce(pending.promise)
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    const controller = new AbortController()
    const first = read(identity, controller.signal)
    await nextTick()
    const check = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await check
    expect(mocks.getSgpDetails.mock.calls[0][1].signal.aborted).toBe(false)
    const next = read()
    await nextTick()
    pending.resolve({ data: game.details })
    expect((await next).ok).toBe(true)
    expect(fetchDetails).not.toHaveBeenCalled()
    expect(context.page.value?.details[game.summary.json.gameId]?.source).toBe('sgp')
  })

  it('continues a waiting review on its own when the tab turns the page', async () => {
    const { read, game, fetchDetails } = linkedStudio()
    const pending = Promise.withResolvers<{ data: typeof game.details }>()
    mocks.getSgpDetails.mockReturnValueOnce(pending.promise)
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    const review = read()
    await nextTick()
    expect(fetchDetails).not.toHaveBeenCalled()
    mocks.getSgpMatchHistory.mockResolvedValue({ data: { games: [] } })
    await context.loadMatchHistory({ startIndex: 20 })
    expect((await review).ok).toBe(true)
    pending.resolve({ data: game.details })
    await nextTick()
    expect(fetchDetails).toHaveBeenCalledTimes(1)
    await read()
    expect(fetchDetails).toHaveBeenCalledTimes(2)
    expect(context.page.value?.details).toEqual({})
  })

  it('rechecks a partial timeline and discards an old page when the owner changes', async () => {
    const { read, game, fetchDetails } = linkedStudio()
    const partial = structuredClone(game.details)
    partial.json.frames.pop()
    mocks.getSgpDetails.mockResolvedValueOnce({ data: partial })
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    const result = await read()
    expect(result.ok && result.match.quality.timelineCoverage).toBe(1)
    expect(fetchDetails).toHaveBeenCalledTimes(1)
    useLeagueClientStore().summoner.me = { puuid: 'new-owner' } as SummonerInfo
    await nextTick()
    await waitForLoad(context)
    expect(mocks.getSgpDetails).toHaveBeenCalledTimes(2)
    await read()
    expect(fetchDetails).toHaveBeenCalledTimes(2)
  })

  it('propagates an in-flight access refusal instead of immediately repeating it', async () => {
    const { read, game, fetchDetails } = linkedStudio()
    const pending = Promise.withResolvers<{ data: typeof game.details }>()
    mocks.getSgpDetails.mockReturnValueOnce(pending.promise)
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    const review = read()
    await nextTick()
    pending.reject({ response: { status: 429 } })
    expect(await review).toMatchObject({ ok: false, failure: { kind: 'rateLimited' } })
    expect(fetchDetails).not.toHaveBeenCalled()
    expect((await read()).ok).toBe(true)
    expect(fetchDetails).toHaveBeenCalledTimes(1)
  })

  it('refreshes only the timeline whose summary changed, dropping mismatched game IDs', async () => {
    const { game } = linkedStudio()
    const other = createReviewFixture({ gameId: 88502 })
    mocks.getSgpMatchHistory.mockResolvedValue({ data: { games: [game.summary, other.summary] } })
    mocks.getSgpDetails
      .mockResolvedValueOnce({ data: game.details })
      .mockResolvedValueOnce({ data: other.details })
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    expect(Object.keys(context.page.value!.details)).toHaveLength(2)
    const changed = structuredClone(other.summary)
    changed.json.participants[0].kills = 9
    mocks.getSgpMatchHistory.mockResolvedValue({
      data: { games: [structuredClone(game.summary), changed] }
    })
    mocks.getSgpDetails.mockResolvedValueOnce({ data: game.details })
    await context.loadMatchHistory()
    await vi.waitFor(() => expect(context.page.value?.detailsLoading[88502]).toBe(false))
    expect(mocks.getSgpDetails.mock.calls.map((c) => c[0])).toEqual([88501, 88502, 88502])
    expect(context.page.value?.details[88502]).toBeUndefined()
    mocks.getSgpDetails.mockResolvedValueOnce({ data: other.details })
    await context.loadDetails(88502)
    expect(context.page.value?.details[88502]?.gameId).toBe(88502)
  })

  it('expires a completed timeline even when the profile tab stays open', async () => {
    const { read, fetchDetails } = linkedStudio()
    const { context } = mountMatchHistory()
    await waitForLoad(context)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 121_000)
    try {
      expect((await read()).ok).toBe(true)
      expect(fetchDetails).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps each page mode through pagination, explicit clearing, and new tabs', async () => {
    const store = usePlayerTabsStore()
    store.frontendSettings.defaultMatchHistoryTag = 'q_420'
    const { context } = mountMatchHistory()
    await waitForLoad(context)

    // Another tab changes the shared preference; this tab retains its own mode.
    store.frontendSettings.defaultMatchHistoryTag = 'q_450'
    await context.loadMatchHistory({ startIndex: 20 })
    expect(mocks.getSgpMatchHistory.mock.lastCall?.[1]).toMatchObject({
      tag: 'q_420',
      startIndex: 20
    })

    const nextTab = mountMatchHistory()
    await waitForLoad(nextTab.context)
    expect(nextTab.context.page.value?.queryParams.tag).toBe('q_450')

    store.frontendSettings.defaultMatchHistoryTag = '<akari:all>'
    await context.loadMatchHistory({ tag: undefined, startIndex: 0 })
    await context.loadMatchHistory({ startIndex: 20 })
    expect(mocks.getSgpMatchHistory.mock.lastCall?.[1].tag).toBeUndefined()
    const allModesTab = mountMatchHistory()
    await waitForLoad(allModesTab.context)
    expect(allModesTab.context.page.value?.queryParams.tag).toBeUndefined()
  })

  it('restores the mode when SGP tokens become ready', async () => {
    usePlayerTabsStore().frontendSettings.defaultMatchHistoryTag = 'q_420'
    const { context, status } = mountMatchHistory({ ready: false })
    expect(mocks.getSgpMatchHistory).not.toHaveBeenCalled()

    status.value.isReady = true
    await waitForLoad(context)
    expect(context.page.value?.queryParams.tag).toBe('q_420')
  })

  it('does not apply an SGP mode to LCU history', async () => {
    usePlayerTabsStore().frontendSettings.defaultMatchHistoryTag = 'q_420'
    const { context } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)

    expect(mocks.getSgpMatchHistory).not.toHaveBeenCalled()
    expect(mocks.getLcuMatchHistory).toHaveBeenCalledWith('player-1', 0, 19, {
      signal: expect.any(AbortSignal)
    })
    expect(context.page.value?.queryParams.tag).toBeUndefined()
  })

  it('keeps explicit champion collection independent of the saved mode', async () => {
    usePlayerTabsStore().frontendSettings.defaultMatchHistoryTag = 'q_420'
    const { context } = mountMatchHistory({ initParams: { collectByChampionId: 103 } })
    await waitForLoad(context)

    expect(context.page.value?.isLoadedByCollectMode).toBe(true)
    expect(mocks.getSgpMatchHistory.mock.calls[0][1].tag).toBeUndefined()
  })

  it.each(['old-first', 'new-first'])('switches source during a slow query (%s)', async (order) => {
    const oldRequest = Promise.withResolvers<{ data: { games: [] } }>()
    const newRequest = Promise.withResolvers<{ data: { games: { games: [] } } }>()
    mocks.getSgpMatchHistory.mockReturnValueOnce(oldRequest.promise)
    mocks.getLcuMatchHistory.mockReturnValueOnce(newRequest.promise)
    const { context, source } = mountMatchHistory()
    source.value = 'lcu'
    await nextTick()

    expect(mocks.getLcuMatchHistory).toHaveBeenCalledTimes(1)
    expect(mocks.getSgpMatchHistory.mock.calls[0][1].signal.aborted).toBe(true)
    expect(mocks.getLcuMatchHistory.mock.calls[0][3].signal.aborted).toBe(false)
    if (order === 'old-first') {
      oldRequest.resolve({ data: { games: [] } })
      await nextTick()
      await nextTick()
      expect(context.page.value).toBeNull()
      expect(context.isLoading.value).toBe(true)
    }
    newRequest.resolve({ data: { games: { games: [] } } })
    await waitForLoad(context)
    const currentPage = context.page.value
    // A late failure from the previous source must not replace the page or show an error.
    if (order === 'new-first') oldRequest.reject(new Error('old SGP request failed'))
    await nextTick()
    await nextTick()
    expect(context.page.value).toBe(currentPage)
    expect(context.isLoading.value).toBe(false)
  })

  it('discards an old player/server query and starts the new target immediately', async () => {
    const oldRequest = Promise.withResolvers<{ data: { games: [] } }>()
    mocks.getSgpMatchHistory.mockReturnValueOnce(oldRequest.promise)
    const { context, puuid, serverId } = mountMatchHistory()
    puuid.value = 'player-2'
    serverId.value = 'HN1'
    await waitForLoad(context)
    expect(mocks.getSgpMatchHistory).toHaveBeenLastCalledWith(
      'player-2',
      expect.objectContaining({ __sgpServerId: 'HN1' })
    )
    const currentPage = context.page.value
    oldRequest.resolve({ data: { games: [] } })
    await nextTick()
    await nextTick()
    expect(context.page.value).toBe(currentPage)
  })

  it('switches to SGP while LCU summaries are still being completed', async () => {
    const pending = Promise.withResolvers<{ data: typeof lcuGameFixture }>()
    mocks.getLcuMatchHistory.mockResolvedValue({ data: { games: { games: [lcuGameFixture] } } })
    mocks.getLcuGame.mockReturnValueOnce(pending.promise)
    const { context, source } = mountMatchHistory({ source: 'lcu' })
    await vi.waitFor(() => expect(mocks.getLcuGame).toHaveBeenCalledTimes(1))
    source.value = 'sgp'
    await waitForLoad(context)
    const currentPage = context.page.value
    pending.resolve({ data: lcuGameFixture })
    await nextTick()
    await nextTick()
    expect(context.page.value).toBe(currentPage)
    expect(mocks.getLcuTimeline).not.toHaveBeenCalled()
    expect(usePlayerTabsStore().gameSummaryLruMap.size).toBe(0)
  })

  function signedIn() {
    const league = useLeagueClientStore()
    league.summoner.me = { puuid: 'owner' } as SummonerInfo
    league.auth = { region: 'TENCENT', rsoPlatformId: 'HN10' } as NonNullable<typeof league.auth>
    return league
  }

  it('retries a failed LCU expansion, preserves newer list statistics and separates owners and servers', async () => {
    const league = signedIn()
    const summary = structuredClone(lcuGameFixture)
    summary.participants = summary.participants.slice(0, 1)
    summary.participantIdentities = summary.participantIdentities.filter(
      (p) => p.participantId === summary.participants[0].participantId
    )
    mocks.getLcuMatchHistory.mockImplementation(async () => ({
      data: { games: { games: [structuredClone(summary)] } }
    }))
    mocks.getLcuGame.mockRejectedValueOnce(new Error('busy'))
    const { context, serverId } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)
    const players = () => {
      const value = context.page.value!.games[0]
      if (value.source !== 'lcu') throw Error('expected LCU')
      return value.data.participants
    }
    expect(players()).toHaveLength(1)
    await context.loadMatchHistory()
    expect(players()).toHaveLength(10)
    await context.loadMatchHistory()
    expect(mocks.getLcuGame).toHaveBeenCalledTimes(2)
    summary.participants[0].stats.kills += 2
    await context.loadMatchHistory()
    expect(players()).toHaveLength(1)
    expect(players()[0].stats.kills).toBe(summary.participants[0].stats.kills)
    const corrected = structuredClone(lcuGameFixture)
    corrected.participants[0].stats.kills = summary.participants[0].stats.kills
    mocks.getLcuGame.mockResolvedValue({ data: corrected })
    await context.loadMatchHistory()
    expect(players()).toHaveLength(10)
    expect(mocks.getLcuGame).toHaveBeenCalledTimes(4)
    league.summoner.me = { puuid: 'new-owner' } as SummonerInfo
    await nextTick()
    await waitForLoad(context)
    serverId.value = 'HN1'
    league.auth = { ...league.auth!, rsoPlatformId: 'HN1' }
    await nextTick()
    await waitForLoad(context)
    expect(mocks.getLcuGame).toHaveBeenCalledTimes(6)
  })

  function mountEncounters() {
    const league = signedIn()
    const puuid = ref('player-1'),
      cross = ref(false),
      serverId = ref('HN10')
    const ready = ref({ canUse: true, isReady: true })
    let context!: ReturnType<typeof provideEncounteredGames>
    const app = renderer.createApp({
      setup() {
        context = provideEncounteredGames({
          puuid,
          preferredSource: 'sgp',
          sgpServerId: serverId,
          sgpApiStatus: ready,
          isSelfTab: false,
          isCrossRegion: cross
        })
        return () => null
      }
    })
    app.mount({})
    cleanups.push(() => app.unmount())
    return { context, league, puuid, cross, serverId, ready }
  }

  it('rejects stale encounter lists and summaries when changing player, account or region', async () => {
    const pending = Promise.withResolvers<unknown>()
    const game = createReviewFixture({ gameId: 221 })
    const detail = Promise.withResolvers<unknown>()
    const current = { data: [{ gameId: 221 }], page: 1, pageSize: 10, total: 1 }
    mocks.encounters.mockReturnValueOnce(pending.promise).mockResolvedValue(current)
    mocks.getSgpGame.mockReturnValueOnce(detail.promise).mockResolvedValue({ data: game.summary })
    const { context, league, puuid, cross, serverId } = mountEncounters()
    expect(mocks.encounters).toHaveBeenCalledWith(
      expect.objectContaining({
        puuid: 'player-1',
        selfPuuid: 'owner',
        region: 'TENCENT',
        rsoPlatformId: 'HN10'
      })
    )
    puuid.value = 'player-2'
    await vi.waitFor(() => expect(mocks.getSgpGame).toHaveBeenCalledTimes(1))
    pending.resolve({ data: [{ gameId: 222 }], total: 1 })
    await nextTick()
    expect(context.pagedGames.value).toBe(current)
    cross.value = true
    await nextTick()
    expect(mocks.getSgpGame.mock.calls[0][1].signal.aborted).toBe(true)
    detail.resolve({ data: game.summary })
    await nextTick()
    expect(context.pagedGames.value).toBeNull()
    expect(context.gameMap).toEqual({})
    cross.value = false
    await vi.waitFor(() => expect(context.gameMap[221]?.source).toBe('sgp'))
    await context.loadGames()
    expect(mocks.getSgpGame).toHaveBeenCalledTimes(2)
    league.summoner.me = { puuid: 'other' } as SummonerInfo
    await vi.waitFor(() => expect(mocks.getSgpGame).toHaveBeenCalledTimes(3))
    league.auth = { ...league.auth!, rsoPlatformId: 'HN1' }
    serverId.value = 'HN1'
    await vi.waitFor(() => expect(mocks.getSgpGame).toHaveBeenCalledTimes(4))
    expect(mocks.encounters).toHaveBeenLastCalledWith(
      expect.objectContaining({ selfPuuid: 'other', puuid: 'player-2', rsoPlatformId: 'HN1' })
    )
    expect(mocks.getSgpGame).toHaveBeenLastCalledWith(
      221,
      expect.objectContaining({ __sgpServerId: 'HN1' })
    )
  })

  it('discards a late encounter summary on the next page and never accepts a different match ID', async () => {
    const first = Promise.withResolvers<unknown>()
    const data = (gameId: number) => ({ data: [{ gameId }], page: gameId, pageSize: 10, total: 15 })
    mocks.encounters.mockResolvedValueOnce(data(1)).mockResolvedValue(data(2))
    mocks.getSgpGame
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ data: createReviewFixture({ gameId: 3 }).summary })
    const { context } = mountEncounters()
    await vi.waitFor(() => expect(mocks.getSgpGame).toHaveBeenCalledTimes(1))
    await context.loadGames(2)
    first.resolve({ data: createReviewFixture({ gameId: 1 }).summary })
    await nextTick()
    expect(context.pagedGames.value?.page).toBe(2)
    expect(context.gameMap).toEqual({})
    expect(usePlayerTabsStore().gameSummaryLruMap.size).toBe(0)
  })

  it("preserves this tab's SGP queue through a source switch, including an explicit all-modes choice", async () => {
    const store = usePlayerTabsStore()
    store.frontendSettings.defaultMatchHistoryTag = 'q_420'
    const { context, source } = mountMatchHistory()
    await waitForLoad(context)
    for (const tag of ['q_450', undefined]) {
      await context.loadMatchHistory({ tag })
      // A different tab may have changed the shared preference in the meantime.
      store.frontendSettings.defaultMatchHistoryTag = 'q_1700'
      source.value = 'lcu'
      await nextTick()
      await waitForLoad(context)
      expect(context.page.value?.queryParams.tag).toBeUndefined()
      source.value = 'sgp'
      await nextTick()
      await waitForLoad(context)
      expect(context.page.value?.queryParams.tag).toBe(tag)
    }
  })

  it('shares the in-flight detail load with manual expansion and clears its loading state', async () => {
    const details = Promise.withResolvers<{ data: typeof lcuTimelineFixture }>()
    mocks.getLcuMatchHistory.mockResolvedValue({ data: { games: { games: [lcuGameFixture] } } })
    mocks.getLcuTimeline.mockReturnValue(details.promise)
    const { context } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)
    expect(context.page.value?.detailsLoading[lcuGameFixture.gameId]).toBe(true)
    await context.loadDetails(lcuGameFixture.gameId)
    expect(mocks.getLcuTimeline).toHaveBeenCalledTimes(1)
    details.resolve({ data: lcuTimelineFixture })
    await vi.waitFor(() => {
      expect(context.page.value?.details[lcuGameFixture.gameId]?.source).toBe('lcu')
      expect(context.page.value?.detailsLoading[lcuGameFixture.gameId]).toBe(false)
    })
  })

  it('does not attach late details to a different page', async () => {
    const details = Promise.withResolvers<{ data: typeof lcuTimelineFixture }>()
    mocks.getLcuMatchHistory.mockResolvedValueOnce({ data: { games: { games: [lcuGameFixture] } } })
    mocks.getLcuTimeline.mockReturnValueOnce(details.promise)
    const { context } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)
    await context.loadMatchHistory({ startIndex: 20 })
    details.resolve({ data: lcuTimelineFixture })
    await nextTick()
    await nextTick()
    expect(context.page.value?.details).toEqual({})
    expect(context.page.value?.detailsLoading).toEqual({})
  })

  it('deduplicates queued details and cancels them when turning the page', async () => {
    const pending = Promise.withResolvers<{ data: typeof lcuTimelineFixture }>()
    const games = Array.from({ length: 6 }, (_, index) => ({
      ...lcuGameFixture,
      gameId: 100 + index
    }))
    mocks.getLcuMatchHistory.mockResolvedValueOnce({ data: { games: { games } } })
    mocks.getLcuTimeline.mockReturnValue(pending.promise)
    const { context } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)
    expect(mocks.getLcuTimeline).toHaveBeenCalledTimes(5)
    expect(context.page.value?.detailsLoading[105]).toBe(true)
    await context.loadDetails(105)
    await context.loadMatchHistory({ startIndex: 20 })
    expect(mocks.getLcuTimeline.mock.calls.every((call) => call[1].signal.aborted)).toBe(true)
    pending.resolve({ data: lcuTimelineFixture })
    await nextTick()
    await nextTick()
    expect(mocks.getLcuTimeline).toHaveBeenCalledTimes(5)
    expect(context.page.value?.details).toEqual({})
    expect(context.page.value?.detailsLoading).toEqual({})
  })

  it('allows a failed detail request to be retried without losing the summary', async () => {
    mocks.getLcuMatchHistory.mockResolvedValue({ data: { games: { games: [lcuGameFixture] } } })
    mocks.getLcuTimeline.mockRejectedValueOnce(new Error('timeline unavailable'))
    const { context } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)
    expect(context.page.value?.games).toHaveLength(1)
    await context.loadDetails(lcuGameFixture.gameId)
    expect(mocks.getLcuTimeline).toHaveBeenCalledTimes(2)
    expect(context.page.value?.details[lcuGameFixture.gameId]?.source).toBe('lcu')
  })

  it('keeps history usable when optional replay configuration fails', async () => {
    mocks.getLcuMatchHistory.mockResolvedValue({ data: { games: { games: [lcuGameFixture] } } })
    mocks.getReplayConfiguration.mockRejectedValue(new Error('replays unavailable'))
    const { context } = mountMatchHistory({ source: 'lcu' })
    await waitForLoad(context)
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('replay'),
      expect.any(Error)
    )
  })

  it('ignores a pending collection after the data source changes', async () => {
    const { context, source } = mountMatchHistory()
    await waitForLoad(context)
    const pending = Promise.withResolvers<{ data: typeof sgpHistoryFixture }>()
    mocks.getSgpMatchHistory.mockReturnValueOnce(pending.promise)
    const collecting = context.collectMatchHistory({
      countPerIteration: 20,
      maxIteration: 2,
      expectedCount: 40,
      filterState: createEmptyState()
    })
    source.value = 'lcu'
    await nextTick()
    expect(mocks.getLcuMatchHistory).toHaveBeenCalledTimes(1)
    await waitForLoad(context)
    const currentPage = context.page.value
    pending.resolve({ data: sgpHistoryFixture })
    await collecting
    expect(context.page.value).toBe(currentPage)
    expect(context.page.value?.isLoadedByCollectMode).toBe(false)
    expect(context.page.value?.games).toEqual([])
    expect(mocks.getSgpMatchHistory).toHaveBeenCalledTimes(2)
  })

  it('does not publish a result after the player tab has been closed', async () => {
    const pending = Promise.withResolvers<{ data: { games: [] } }>()
    mocks.getSgpMatchHistory.mockReturnValueOnce(pending.promise)
    const { context, unmount } = mountMatchHistory()
    unmount()
    expect(mocks.getSgpMatchHistory.mock.calls[0][1].signal.aborted).toBe(true)
    pending.resolve({ data: { games: [] } })
    await nextTick()
    await nextTick()
    expect(context.page.value).toBeNull()
    expect(mocks.getReplayConfiguration).not.toHaveBeenCalled()
  })
})
