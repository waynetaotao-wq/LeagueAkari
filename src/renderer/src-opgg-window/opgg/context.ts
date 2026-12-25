import { OpggRenderer } from '@opgg-window/shards/opgg'
import { useOpggStore } from '@opgg-window/shards/opgg/store'
import { useStableComputed } from '@renderer-shared/composables/useStableComputed'
import { useInstance } from '@renderer-shared/shards'
import { useAutoChampConfigStore } from '@renderer-shared/shards/auto-champ-config/store'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useOpggWindowStore } from '@renderer-shared/shards/window-manager/store'
import type {
  ChampionDataFallbackReason,
  ChampionDataLoadResult,
  ChampionDataMode,
  ChampionDataOverview,
  ChampionDataPosition,
  ChampionDataQuery,
  ChampionDataSourceId
} from '@shared/data-adapter/champion-data'
import {
  CHAMPION_DATA_CAPABILITIES,
  LOLPS_REGIONS,
  LOLPS_TIERS,
  getChampionDataCapability
} from '@shared/data-adapter/champion-data'
import {
  ModeType,
  OpggAramMayhemChampionAugmentsResponse,
  OpggChampionBuildResponse,
  OpggChampionsResponse,
  PositionType,
  RegionType,
  TierType
} from '@shared/types/opgg'
import { QueueKeeper, isAbortError } from '@shared/utils/queue-keeper'
import { watchDebounced } from '@vueuse/core'
import { useTranslation } from 'i18next-vue'
import { useMessage } from 'naive-ui'
import {
  InjectionKey,
  Ref,
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  shallowRef,
  watch
} from 'vue'

import { type LatestWinsAsyncQueue, createLatestWinsAsyncQueue } from './auto-loadout-queue'
import {
  toOpggChampionDetailsViewModel,
  toOpggChampionOverviewViewModel,
  toOpggMayhemAugmentsViewModel
} from './champion-data-view-model'
import {
  applyMatchupOverlay,
  getMatchupLoadoutIdentity,
  hasCompleteMatchupLoadout,
  matchesMatchupOverlayIdentity,
  matchupOverlay,
  matchupOverlayIdentity,
  opggPositionToMatchupLane,
  requestMatchupRefresh
} from './matchup-overlay'
import { hasItemsSets, useLoadout } from './utils/loadout'

// 对齐 auto champ config (暂定)
const AUTO_CHAMP_CONFIG_GAME_MODE_MAP: Record<string, string> = {
  CLASSIC: 'normal',
  URF: 'urf',
  ARAM: 'aram',
  NEXUSBLITZ: 'nexusblitz',
  ULTBOOK: 'ultbook'
}

const OPGG_TO_UNIFIED_POSITION: Readonly<Record<string, ChampionDataPosition>> = {
  all: 'all',
  top: 'top',
  jungle: 'jungle',
  mid: 'middle',
  adc: 'bottom',
  support: 'utility',
  none: 'none'
}

const UNIFIED_TO_OPGG_POSITION: Readonly<Record<ChampionDataPosition, PositionType>> = {
  all: 'all',
  top: 'top',
  jungle: 'jungle',
  middle: 'mid',
  bottom: 'adc',
  utility: 'support',
  none: 'none'
}

const OPGG_TO_CHAMPION_DATA_MODE: Readonly<Record<string, ChampionDataMode>> = {
  ranked: 'ranked',
  classic: 'classic',
  aram: 'aram',
  aram_mayhem: 'aram_mayhem',
  arena: 'arena',
  nexus_blitz: 'nexus_blitz',
  urf: 'urf'
}

function toChampionDataMode(mode: ModeType): ChampionDataMode {
  const unifiedMode = OPGG_TO_CHAMPION_DATA_MODE[mode]
  if (unifiedMode) return unifiedMode
  throw new Error(`Unsupported champion data mode: ${mode}`)
}

function toChampionDataPosition(position: PositionType) {
  return OPGG_TO_UNIFIED_POSITION[position] ?? 'none'
}

function resolveSupportedMode(source: ChampionDataSourceId, requestedMode: ModeType): ModeType {
  const supportedModes = CHAMPION_DATA_CAPABILITIES[source]
  return supportedModes.some((item) => item.mode === requestedMode)
    ? requestedMode
    : (supportedModes[0]?.mode ?? 'ranked')
}

export const OpggContextKey: InjectionKey<OpggContext> = Symbol('OpggContext')

export type OpggContext = {
  currentTab: Ref<'champions' | 'champion'>

  setTab: (tab: 'champions' | 'champion', championId?: number) => void

  flashPosition: Ref<'auto' | 'd' | 'f'>

  preferredSource: Readonly<Ref<ChampionDataSourceId>>
  championId: Ref<number | null>
  mode: Ref<ModeType>
  position: Ref<PositionType>
  region: Ref<RegionType>
  tier: Ref<TierType>
  version: Ref<string | null>
  queueKeeper: Readonly<QueueKeeper>

  versions: Ref<string[]>
  champions: Ref<OpggChampionsResponse | null>
  overview: Ref<ChampionDataOverview | null>
  champion: Ref<OpggChampionBuildResponse | null>

  kiwiAugments: Ref<OpggAramMayhemChampionAugmentsResponse | null>

  effectiveSource: Ref<ChampionDataSourceId | null>
  fallbackReason: Ref<ChampionDataFallbackReason | null>
  isDataUnavailable: Ref<boolean>

  isLoading: Ref<boolean>

  setFlashPosition: (flashPosition: 'auto' | 'd' | 'f') => void

  changeSource: (source: ChampionDataSourceId) => Promise<void>
  changeMode: (mode: ModeType) => Promise<void>
  changePosition: (position: PositionType) => Promise<void>
  changeRegion: (region: RegionType) => Promise<void>
  changeTier: (tier: TierType) => Promise<void>
  changeVersion: (version: string) => Promise<void>
  changeChampion: (championId: number) => Promise<void>

  refresh: () => Promise<void>

  /** Serializes imports with the usual writes without tying them to statistics requests. */
  runLoadoutTask: LatestWinsAsyncQueue['runExclusive']
  /** 按当前有效的通用/对位构筑重新同步自动配置。 */
  syncAutomaticLoadout: () => void
  /** 对位请求进行中时暂缓通用构筑写入，避免随后重复通知和选人聊天。 */
  setMatchupLoadoutPending: (pending: boolean) => void
  /** 对位部件里手选的分路；自动写入与界面按同一分路取构筑，null 表示跟随客户端指派。 */
  setAutomaticLoadoutLane: (lane: string | null) => void
  /** 窗口是否正展示给用户（未隐藏、未最小化）；定时刷新只在展示时进行。 */
  windowShown: Readonly<Ref<boolean>>
  /**
   * [lolps] Zed99 卡片报告它在当前选人里已交回的项目（null 表示卡片不在了）。交回的项目
   * 立即按通用自动配置处理；没有报告时勾选的项目仍为 Zed99 保留。
   */
  handBackZed99: (state: Zed99HandBack | null) => void

  cancel: () => void
}

/** Zed99 自己不会再写入、交还给通用自动配置的项目，按选人会话记。 */
export type Zed99HandBack = {
  sessionId: string
  gameId: number
  runes: boolean
  spells: boolean
}

type AutoChampConfigCheckOptions = {
  championId: number | null
  gameMode: string
  queueType: string
  assignedPosition?: string | null
}

type AutoChampConfigCheckResult = {
  hasRunesConfig: boolean
  hasSummonerSpellsConfig: boolean
}

type AutoChampConfigCheckFn = (options: AutoChampConfigCheckOptions) => AutoChampConfigCheckResult

class ChampionDataUnavailableError extends Error {
  constructor(readonly hasRequestFailure: boolean) {
    super('Champion data is unavailable')
  }
}

const LOADOUT_LANES = ['top', 'jungle', 'middle', 'bottom', 'utility']

/**
 * [lolps] 版本列表和英雄列表最多沿用这么久，超过后下一次取数时重取，窗口显示与否都一样
 * （窗口不显示时没有 10 分钟一次的定时刷新，只靠这一条和下面那一条）。
 */
export const CHAMPION_LISTS_MAX_AGE_MS = 10 * 60_000

/**
 * [lolps] 每一局选人开始时两张列表都要是新的：不是这么久以内取的就重取一次。出了新补丁、
 * 列表里新收录了英雄，最迟到下一局选人就能用上。同一局里之后换英雄不再重取。
 */
export const CHAMPION_LISTS_FRESH_AT_SESSION_START_MS = 60_000

/**
 * [lolps] 本局选人里自动写入过的内容，按种类各记一份。内容相同就不再写：重复写入会新建
 * 符文页、重发提示与选人聊天，还会覆盖用户随后在客户端里的手动调整。
 */
type AutoLoadoutRecord = {
  sessionId: string
  gameId: number
  spells?: string
  runes?: string
  items?: string
}

/** 物品方案里真正写进客户端的装备；不含胜率、场次这类每次刷新都会浮动的统计。 */
function itemSetContentKey(build: OpggChampionBuildResponse) {
  const { starter_items, boots, prism_items, core_items, last_items } = build.data
  return JSON.stringify(
    [starter_items, boots, prism_items, core_items, last_items].map((rows) =>
      (rows ?? []).map((row) => row.ids)
    )
  )
}

export function useHasAutoChampConfig(): AutoChampConfigCheckFn {
  const acs = useAutoChampConfigStore()

  const resolveConfigKeys = (options: AutoChampConfigCheckOptions): string[] => {
    if (options.gameMode === 'CLASSIC') {
      if (options.queueType.startsWith('RANKED_')) {
        const rankedKey = `ranked-${options.assignedPosition ?? 'undefined'}`
        return [rankedKey, 'ranked-default']
      }

      return ['normal']
    }

    const mappedKey = AUTO_CHAMP_CONFIG_GAME_MODE_MAP[options.gameMode]
    return mappedKey ? [mappedKey] : []
  }

  return (options) => {
    if (!options.championId) {
      return {
        hasRunesConfig: false,
        hasSummonerSpellsConfig: false
      }
    }

    const configKeys = resolveConfigKeys(options)
    if (configKeys.length === 0) {
      return {
        hasRunesConfig: false,
        hasSummonerSpellsConfig: false
      }
    }

    const runesConfig = acs.settings.runesV2[options.championId]
    const spellsConfig = acs.settings.summonerSpells[options.championId]

    return {
      hasRunesConfig: configKeys.some((key) => Boolean(runesConfig?.[key])),
      hasSummonerSpellsConfig: configKeys.some((key) => Boolean(spellsConfig?.[key]))
    }
  }
}

export function provideOpgg() {
  const og = useInstance(OpggRenderer)
  const championData = useInstance(ChampionDataRenderer)

  const lcs = useLeagueClientStore()
  const ogs = useOpggStore()
  const ows = useOpggWindowStore()
  const championDataStore = useChampionDataStore()
  const resolveAutoChampConfig = useHasAutoChampConfig()

  const message = useMessage()

  const { setSummonerSpells, setRunes, writeItemSets } = useLoadout()
  const autoLoadoutQueue = createLatestWinsAsyncQueue()
  const matchupLoadoutPending = ref(false)
  let lastAutoLoadout: AutoLoadoutRecord | null = null

  const setMatchupLoadoutPending = (pending: boolean) => {
    matchupLoadoutPending.value = pending
    if (pending) autoLoadoutQueue.invalidate()
  }

  // [lolps] 对位部件里用户手选的分路，优先于客户端指派（换线后客户端仍显示原分路）。
  const manualLoadoutLane = ref<string | null>(null)

  const setAutomaticLoadoutLane = (lane: string | null) => {
    manualLoadoutLane.value = lane && LOADOUT_LANES.includes(lane) ? lane : null
  }

  // 窗口关闭了后台节流，隐藏时 document.visibilityState 仍是 visible，只能看窗口管理器的状态。
  const windowShown = computed(() => ows.show && ows.status !== 'minimized')

  const { t } = useTranslation()

  const currentTab = ref<'champions' | 'champion'>('champions')

  const flashPosition = ref<'auto' | 'd' | 'f'>(ogs.savedPreferences.flashPosition)

  const setFlashPosition = (flashPosition0: 'auto' | 'd' | 'f') => {
    flashPosition.value = flashPosition0
  }

  const preferredSource = computed(() => championDataStore.settings.preferredSource)
  const savedMode = championDataStore.settings.preferences.mode
  const mode = ref<ModeType>(resolveSupportedMode(preferredSource.value, savedMode))
  const position = ref<PositionType>(
    UNIFIED_TO_OPGG_POSITION[championDataStore.settings.preferences.position]
  )
  const region = ref<RegionType>(championDataStore.settings.preferences.region)
  const tier = ref<TierType>(String(championDataStore.settings.preferences.tier))
  const version = ref<string | null>(null)

  const championId = ref<number | null>(null)
  const versions = shallowRef<string[]>([])
  const champions = shallowRef<OpggChampionsResponse | null>(null)
  const overview = shallowRef<ChampionDataOverview | null>(null)
  const champion = shallowRef<OpggChampionBuildResponse | null>(null)

  const kiwiAugments = shallowRef<OpggAramMayhemChampionAugmentsResponse | null>(null)
  const effectiveSource = ref<ChampionDataSourceId | null>(null)
  // 界面上现有数据所属的来源；数据被清空时为 null。update 期间 effectiveSource 暂为 null，
  // 没有提交就结束（取消、无可用版本）时据此恢复。
  let committedSource: ChampionDataSourceId | null = null
  const fallbackReason = ref<ChampionDataFallbackReason | null>(null)
  const isDataUnavailable = ref(false)

  const queueKeeper = new QueueKeeper([{ id: 'default' }])

  const isLoading = ref(false)
  let updateGeneration = 0
  let loadedPatchContext: string | null = null
  // [lolps] 版本列表是什么时候取的（见 CHAMPION_LISTS_MAX_AGE_MS）。
  let patchListLoadedAt = 0
  // [lolps] 界面上这张英雄列表是按哪一组筛选条件、什么时候取的。只换英雄（选人里交换、重随）时
  // 条件没变，列表不必重取；列表被清空时对应的记录随对象一起失效，清空的地方不用另外维护。
  const overviewQueryKeys = new WeakMap<ChampionDataOverview, { key: string; loadedAt: number }>()
  // [lolps] 已经按「选人开始时列表要新」检查过的那一局（选人会话 + 对局编号）。
  let listsCheckedForSession: string | null = null
  let sourceChangeInProgress = false

  const unwrapResult = <T>(result: ChampionDataLoadResult<T>, generation: number) => {
    // 包括失败结果在内，过期请求均不得影响新一轮筛选。
    if (generation !== updateGeneration) throw new DOMException('Superseded request', 'AbortError')
    if (result.status === 'unavailable') {
      effectiveSource.value = null
      committedSource = null
      fallbackReason.value = result.fallbackReason
      isDataUnavailable.value = true
      champions.value = null
      overview.value = null
      champion.value = null
      kiwiAugments.value = null
      throw new ChampionDataUnavailableError(
        result.attempts.some((attempt) => attempt.outcome === 'failed')
      )
    }
    return result.data
  }

  const ensureVersionFor = async (
    source: ChampionDataSourceId,
    region0: RegionType,
    mode0: ModeType,
    opts: {
      reload: boolean
      preferredVersion?: string | null
    },
    generation: number
  ): Promise<string | null> => {
    const preferred = opts.preferredVersion ?? version.value
    const followLatest =
      opts.preferredVersion === undefined && (!version.value || version.value === versions.value[0])
    const capability = getChampionDataCapability(source, toChampionDataMode(mode0))
    const patchContext = `${source}:${region0}:${mode0}`

    if (!capability?.filters.includes('patch')) {
      versions.value = []
      loadedPatchContext = patchContext
      return null
    }

    if (opts.reload || loadedPatchContext !== patchContext) {
      const result = await queueKeeper.add(
        'default',
        'champion-data-load-patches',
        ({ signal }) =>
          championData.loadPatches(
            {
              source,
              mode: toChampionDataMode(mode0),
              ...(capability.filters.includes('region') ? { region: region0 } : {})
            },
            { signal }
          ),
        { tags: ['opgg-group'] }
      )

      const patches = unwrapResult(result, generation)
      if (generation !== updateGeneration) return null
      versions.value = patches
      loadedPatchContext = patchContext
      patchListLoadedAt = Date.now()
    }

    if (versions.value.length === 0) {
      return null
    }

    let nextVersion =
      !followLatest && preferred && versions.value.includes(preferred)
        ? preferred
        : versions.value[0]

    if (!versions.value.includes(nextVersion)) {
      nextVersion = versions.value[0]
    }

    return nextVersion
  }

  const update = async (opts: {
    source?: ChampionDataSourceId
    region?: RegionType
    mode?: ModeType
    tier?: TierType
    version?: string
    championId?: number
    position?: PositionType
    force?: boolean
    /** 两张列表超过这个年龄就重取；不给时按 CHAMPION_LISTS_MAX_AGE_MS。 */
    maxListAgeMs?: number
  }) => {
    const generation = ++updateGeneration
    queueKeeper.cancelAll()
    autoLoadoutQueue.invalidate()
    const maxListAgeMs = opts.maxListAgeMs ?? CHAMPION_LISTS_MAX_AGE_MS
    const isListTooOld = (loadedAt: number) => Date.now() - loadedAt >= maxListAgeMs

    isLoading.value = true
    // 更新期间暂停对位统计/自动配置；有效来源只能与最终数据一起提交。
    effectiveSource.value = null

    try {
      const targetSource = opts.source ?? preferredSource.value
      const targetMode = opts.mode ?? mode.value
      let targetRegion = opts.region ?? region.value
      let targetTier = opts.tier ?? tier.value
      // 切换数据源时保留共有选项；独有选项回到该源的真实默认值并同步显示。
      if (targetSource === 'lolps') {
        if (!Object.hasOwn(LOLPS_REGIONS, targetRegion)) targetRegion = 'kr'
        if (!Object.hasOwn(LOLPS_TIERS, targetTier)) targetTier = 'emerald_plus'
      } else if (targetTier === 'bronze_plat') {
        targetTier = 'emerald_plus'
      }
      let targetChampionId = opts.championId ?? championId.value
      let targetPosition = opts.position ?? position.value
      const capability = getChampionDataCapability(targetSource, toChampionDataMode(targetMode))

      if (!capability) {
        effectiveSource.value = null
        committedSource = null
        fallbackReason.value = 'mode-unsupported'
        isDataUnavailable.value = true
        champions.value = null
        overview.value = null
        champion.value = null
        kiwiAugments.value = null
        return false
      }

      const nextVersion = await ensureVersionFor(
        targetSource,
        targetRegion,
        targetMode,
        {
          // 指定版本、强制刷新或列表太旧时重取版本列表。模式（或来源、大区）变了也要重取，那由
          // ensureVersionFor 比较 patchContext 负责；选人里每次换英雄都会带上同一个模式，
          // 不能因此每次重取。
          reload: opts.force || opts.version !== undefined || isListTooOld(patchListLoadedAt),
          preferredVersion: opts.version
        },
        generation
      )

      if (generation !== updateGeneration) return false

      if (capability.filters.includes('patch') && !nextVersion) {
        message.warning(() => t('opgg.view.noVersionFound'))
        return false
      }

      // 不支持位置筛选的模式会在下面的 query 中直接忽略 position。
      // 这里保留用户上一个排位位置，避免从海克斯乱斗切回排位时丢失筛选状态。
      if (capability.filters.includes('position')) {
        if (targetPosition === 'none') {
          targetPosition = 'mid'
        }
      }

      const query: ChampionDataQuery = {
        source: targetSource,
        mode: toChampionDataMode(targetMode),
        ...(capability.filters.includes('region') ? { region: targetRegion } : {}),
        ...(capability.filters.includes('position')
          ? { position: toChampionDataPosition(targetPosition) }
          : {}),
        ...(capability.filters.includes('tier') ? { tier: targetTier } : {}),
        ...(capability.filters.includes('patch') && nextVersion ? { patch: nextVersion } : {})
      }

      let updatedChampionsData: OpggChampionsResponse | null = null
      let updatedOverviewData: ChampionDataOverview | null = null
      let shouldShowChampionList = false

      // [lolps] 英雄列表只由筛选条件决定。条件与界面上这张列表完全相同（选人里只是换了英雄：
      // 交换、重随、换人）就沿用它，只取新英雄的详情；强制刷新、条件有变、列表太旧或没有列表时
      // 才重取。
      const overviewKey = JSON.stringify(query)
      const listed = overview.value ? overviewQueryKeys.get(overview.value) : undefined
      const listedOverview =
        !opts.force && listed?.key === overviewKey && !isListTooOld(listed.loadedAt)
          ? overview.value
          : null

      if (!listedOverview) {
        const result = await queueKeeper.add(
          'default',
          'champion-data-load-overview',
          ({ signal }) => championData.loadOverview(query, { signal }),
          { tags: ['opgg-group'] }
        )

        updatedOverviewData = unwrapResult(result, generation)
        updatedChampionsData = toOpggChampionOverviewViewModel(updatedOverviewData)
      }

      if (targetChampionId && !capability.features.includes('champion-summary')) {
        targetChampionId = null
        shouldShowChampionList = true
      }

      // 切换模式、数据源或筛选条件后，原英雄可能不在新数据集中；选人里换到的英雄也可能不在
      // 这张列表里。此时回到英雄列表，不要让一个缺失的详情把已成功加载的整个模式判定为不可用。
      const currentOverview = updatedOverviewData ?? listedOverview
      if (
        targetChampionId &&
        currentOverview &&
        !currentOverview.sections.champions.some((item) => item.championId === targetChampionId)
      ) {
        targetChampionId = null
        shouldShowChampionList = true
      }

      let updatedChampionData: OpggChampionBuildResponse | null = null
      let updatedKiwiAugmentsData: OpggAramMayhemChampionAugmentsResponse | null = null

      if (targetChampionId) {
        const result = await queueKeeper.add(
          'default',
          'champion-data-load-details',
          ({ signal }) => championData.loadDetails(query, targetChampionId, { signal }),
          { tags: ['opgg-group'] }
        )
        const details = unwrapResult(result, generation)
        updatedChampionData = toOpggChampionDetailsViewModel(details)
        updatedKiwiAugmentsData = toOpggMayhemAugmentsViewModel(
          details,
          toChampionDataMode(targetMode)
        )
      }

      if (generation !== updateGeneration) return false

      // commit：筛选、来源和数据始终属于同一轮请求。
      fallbackReason.value = null
      isDataUnavailable.value = false
      version.value = nextVersion
      region.value = targetRegion
      mode.value = targetMode
      tier.value = targetTier
      position.value = targetPosition
      championId.value = targetChampionId
      if (shouldShowChampionList) currentTab.value = 'champions'

      if (updatedChampionsData && updatedOverviewData) {
        champions.value = updatedChampionsData
        overview.value = updatedOverviewData
        overviewQueryKeys.set(updatedOverviewData, { key: overviewKey, loadedAt: Date.now() })
      }

      if (updatedChampionData) {
        champion.value = updatedChampionData
      } else if (!targetChampionId) {
        champion.value = null
      }

      // 会在模式不匹配时主动清空
      kiwiAugments.value = updatedKiwiAugmentsData
      effectiveSource.value = targetSource
      committedSource = targetSource
      return true
    } catch (error) {
      if (generation !== updateGeneration || isAbortError(error)) {
        return false
      }

      if (error instanceof ChampionDataUnavailableError) {
        if (error.hasRequestFailure) message.error(() => t('opgg.view.dataUnavailable'))
        return false
      }

      isDataUnavailable.value = true
      committedSource = null
      champions.value = null
      overview.value = null
      champion.value = null
      kiwiAugments.value = null
      const err = error as Error
      message.error(err.message || String(error))
      return false
    } finally {
      if (generation === updateGeneration) {
        isLoading.value = false
        // 没有提交就结束时界面仍是上一轮数据；不恢复来源，对位与自动配置会一直停在“等待基础数据”。
        if (!effectiveSource.value) effectiveSource.value = committedSource
      }
    }
  }

  const changeSource = async (source: ChampionDataSourceId) => {
    if (
      source === preferredSource.value ||
      !championDataStore.availability.sources[source].enabled
    ) {
      return
    }

    const nextMode = resolveSupportedMode(source, mode.value)
    sourceChangeInProgress = true
    effectiveSource.value = null
    committedSource = null
    champion.value = null
    champions.value = null
    overview.value = null
    kiwiAugments.value = null
    try {
      await championData.setPreferredSource(source)
      loadedPatchContext = null
      await update({ source, mode: nextMode, force: true })
    } finally {
      sourceChangeInProgress = false
    }
  }

  const changeMode = async (mode0: ModeType) => {
    if (!getChampionDataCapability(preferredSource.value, toChampionDataMode(mode0))) {
      return
    }

    await update({ mode: mode0 })
  }

  const changePosition = async (position0: PositionType) => {
    const capability = getChampionDataCapability(
      preferredSource.value,
      toChampionDataMode(mode.value)
    )
    if (!capability?.filters.includes('position')) {
      return
    }

    await update({ position: position0 })
  }

  const changeRegion = async (region0: RegionType) => {
    await update({ region: region0 })
  }

  const changeTier = async (tier0: TierType) => {
    await update({ tier: tier0 })
  }

  const changeVersion = async (version0: string) => {
    await update({ version: version0 })
  }

  const changeChampion = async (championId0: number) => {
    await update({ championId: championId0 })
  }

  const cancel = () => {
    updateGeneration++
    queueKeeper.cancelAll()
    autoLoadoutQueue.invalidate()
    isLoading.value = false
    // 被取消的那一轮没有提交，界面仍是上一轮数据。
    effectiveSource.value = committedSource
  }

  const setTab = (tab: 'champions' | 'champion', championId0?: number) => {
    if (tab === 'champion') {
      const targetChampionId = championId0 ?? championId.value
      const capability = getChampionDataCapability(
        preferredSource.value,
        toChampionDataMode(mode.value)
      )
      const hasChampionDetails =
        targetChampionId !== null &&
        targetChampionId !== undefined &&
        capability?.features.includes('champion-summary') &&
        overview.value?.sections.champions.some((item) => item.championId === targetChampionId)

      if (!hasChampionDetails) return
    }

    currentTab.value = tab

    if (championId0) {
      void changeChampion(championId0)
    }
  }

  const refresh = async () => {
    const updated = await update({ force: true })
    if (updated) requestMatchupRefresh()
  }

  // The window can stay open across a patch release. Refresh only while shown and idle; a
  // refresh that came due while the window was hidden is made up for once when it is shown again.
  let dataRefreshMissed = false
  const dataRefreshTimer = setInterval(() => {
    if (!windowShown.value) dataRefreshMissed = true
    else if (!isLoading.value) void refresh()
  }, 10 * 60_000)
  watch(windowShown, (shown) => {
    if (!shown || !dataRefreshMissed) return
    dataRefreshMissed = false
    if (!isLoading.value) void refresh()
  })
  onBeforeUnmount(() => {
    clearInterval(dataRefreshTimer)
    cancel()
  })

  onMounted(() => {
    if (mode.value !== savedMode) {
      void championData.setPreferences({ mode: toChampionDataMode(mode.value) })
    }
    refresh()
  })

  // persistent
  watch(
    [flashPosition, mode, position, region, tier],
    ([flashPosition, mode, position, region, tier]) => {
      void og.updatePreferences({
        flashPosition,
        mode,
        position,
        region,
        tier
      })
      void championData.setPreferences({
        mode: toChampionDataMode(mode),
        position: toChampionDataPosition(position),
        region,
        tier
      })
    }
  )

  watch(
    () =>
      [
        championDataStore.settings.preferredSource,
        championDataStore.availability.sources.opgg.enabled,
        championDataStore.availability.sources.qq101.enabled,
        championDataStore.availability.sources.lolps.enabled
      ] as const,
    ([source], [previousSource]) => {
      if (sourceChangeInProgress) return

      loadedPatchContext = null
      if (source !== previousSource) {
        const nextMode = resolveSupportedMode(source, mode.value)
        committedSource = null
        champion.value = null
        champions.value = null
        overview.value = null
        kiwiAugments.value = null
        void update({ mode: nextMode, force: true })
      } else {
        void refresh()
      }
    }
  )

  // sync game
  const activeSession = useStableComputed(() => {
    if (!lcs.champSelect.session || !lcs.gameflow.session) {
      return null
    }

    const selfCellId = lcs.champSelect.session.localPlayerCellId
    const self = lcs.champSelect.session.myTeam.find((p) => p.cellId === selfCellId)
    const selfActionChampionId = lcs.champSelect.session.actions
      .flat(1)
      .find((a) => a.actorCellId === selfCellId && a.type === 'pick' && a.championId)?.championId

    if (!self) {
      return null
    }

    const queue = lcs.gameflow.session.gameData.queue
    // A trade changes the seat but leaves the completed pick action on the old champion.
    const championId =
      queue.gameMode === 'KIWI'
        ? self.championId
        : queue.gameMode === 'CLASSIC' && self.championId > 0
          ? self.championId
          : (selfActionChampionId ?? self.championId)

    if (!championId) {
      return null
    }

    // 避免和 auto champ config 冲突，优先按照那边的来
    const autoChampConfig = resolveAutoChampConfig({
      championId,
      gameMode: queue.gameMode,
      queueType: queue.type,
      assignedPosition: self.assignedPosition
    })

    return {
      sessionId: lcs.champSelect.session.id,
      gameId: lcs.champSelect.session.gameId,
      championId,
      assignedPosition: self.assignedPosition,
      gameMode: queue.gameMode,
      hasAutoRunesConfig: autoChampConfig.hasRunesConfig,
      hasAutoSpellsConfig: autoChampConfig.hasSummonerSpellsConfig
    }
  })

  const assignedPositionToLane = (assignedPosition?: string | null) => {
    const lane = assignedPosition?.toLowerCase()
    return lane && LOADOUT_LANES.includes(lane) ? lane : null
  }

  // 自动写入采用的分路：有分路的召唤师峡谷模式里，部件手选分路优先于客户端指派，
  // 这样对位区显示的分路与写进客户端的构筑是同一条。
  const resolveLoadoutLane = (active: { gameMode: string; assignedPosition?: string | null }) =>
    (active.gameMode === 'CLASSIC' ? manualLoadoutLane.value : null) ??
    assignedPositionToLane(active.assignedPosition)

  const laneToPosition = (lane: string | null): PositionType => {
    switch (lane) {
      case 'top':
        return 'top'
      case 'jungle':
        return 'jungle'
      case 'middle':
        return 'mid'
      case 'bottom':
        return 'adc'
      case 'utility':
        return 'support'
      default:
        return position.value
    }
  }

  // [lolps] A slot is Zed99's only while Zed99 can still deliver it. The Zed99 card reports the
  // slots it has handed back for the champion select it is watching: no game against the lane
  // opponent, a game it may not use, no firm opponent once the enemy picks are in. Those follow
  // the general rules below exactly like any other champion. A slot Zed99 has written is never
  // reported, so it is never overwritten here.
  const zed99HandBack = shallowRef<Zed99HandBack | null>(null)
  const handedBackByZed99 = (kind: 'autoZed99Runes' | 'autoZed99Spells') => {
    const state = zed99HandBack.value
    const active = activeSession.value
    if (!state || !active) return false
    const sameDraft = state.sessionId
      ? state.sessionId === active.sessionId
      : state.gameId > 0 && state.gameId === active.gameId
    return sameDraft && (kind === 'autoZed99Runes' ? state.runes : state.spells)
  }

  // [lolps] Only reserve the opted-in slots on Zed in a known lane: Zed99 imports for any
  // lane the panel or the client names, and for none that is only assumed. Never change
  // recommendations, personal presets, item sets, or the user's ordinary auto-apply preferences.
  const reservedByZed99 = (kind: 'autoZed99Runes' | 'autoZed99Spells') => {
    const active = activeSession.value
    return (
      ogs.frontendSettings[kind] === true &&
      championDataStore.availability.sources.opgg.enabled &&
      active?.championId === 238 &&
      active.gameMode === 'CLASSIC' &&
      resolveLoadoutLane(active) !== null &&
      lcs.gameflow.session?.gameData.queue.mapId === 11 &&
      !handedBackByZed99(kind)
    )
  }

  const enqueueAutomaticLoadout = (
    build: OpggChampionBuildResponse | null,
    position0: PositionType,
    mode0: ModeType,
    isMayhem: boolean,
    expected: {
      sessionId: string
      gameId: number
      championId: number
      gameMode: string
      lane: string | null
    }
  ) => {
    if (!build || build.data.summary.id !== expected.championId) {
      autoLoadoutQueue.invalidate()
      return
    }

    const generation = updateGeneration
    void autoLoadoutQueue.enqueue(async () => {
      // 排队期间选人、英雄、模式或真实分路可能已变化；执行前必须用最新状态复验。
      const active = activeSession.value
      if (
        generation !== updateGeneration ||
        isLoading.value ||
        !effectiveSource.value ||
        matchupLoadoutPending.value ||
        !active ||
        String(lcs.gameflow.phase) !== 'ChampSelect'
      ) {
        return
      }
      if (
        active.sessionId !== expected.sessionId ||
        active.gameId !== expected.gameId ||
        active.championId !== expected.championId ||
        active.gameMode !== expected.gameMode ||
        active.championId === -3 ||
        lcs.champSelect.disabledChampionIds.has(active.championId)
      ) {
        return
      }
      if (resolveLoadoutLane(active) !== expected.lane) return

      // [lolps] 换了选人会话就从头记；同一局里每种内容只在与上次自动写入不同时才写。
      if (
        lastAutoLoadout?.sessionId !== active.sessionId ||
        lastAutoLoadout.gameId !== active.gameId
      ) {
        lastAutoLoadout = { sessionId: active.sessionId, gameId: active.gameId }
      }
      const written = lastAutoLoadout
      const matchup = getMatchupLoadoutIdentity(build.data)
      const matchupKey = matchup ? `${matchup.opponentChampionId}:${matchup.source}` : ''

      const writes: Promise<unknown>[] = []
      const canWrite = (kind: 'autoZed99Runes' | 'autoZed99Spells') =>
        !reservedByZed99(kind) &&
        String(lcs.gameflow.phase) === 'ChampSelect' &&
        activeSession.value === active &&
        resolveLoadoutLane(active) === expected.lane
      const summonerSpells = build.data.summoner_spells
      const runes = build.data.runes

      if (
        !isMayhem &&
        !active.hasAutoSpellsConfig &&
        summonerSpells?.[0] &&
        ogs.frontendSettings.autoApplySpells &&
        !reservedByZed99('autoZed99Spells')
      ) {
        const key = [active.championId, summonerSpells[0].ids.join(','), flashPosition.value].join(
          '|'
        )
        if (written.spells !== key) {
          writes.push(
            setSummonerSpells(summonerSpells[0].ids, flashPosition.value, () =>
              canWrite('autoZed99Spells')
            ).then((ok) => {
              if (ok === true) written.spells = key
            })
          )
        }
      }

      if (
        !isMayhem &&
        !active.hasAutoRunesConfig &&
        runes?.[0] &&
        ogs.frontendSettings.autoApplyRunes &&
        !reservedByZed99('autoZed99Runes')
      ) {
        const key = [
          active.championId,
          position0,
          matchupKey,
          runes[0].primary_page_id,
          runes[0].secondary_page_id,
          runes[0].primary_rune_ids.join(','),
          runes[0].secondary_rune_ids.join(','),
          runes[0].stat_mod_ids.join(',')
        ].join('|')
        if (written.runes !== key) {
          writes.push(
            setRunes(
              runes[0],
              {
                championId: active.championId,
                position: position0,
                matchup
              },
              () => canWrite('autoZed99Runes')
            ).then((ok) => {
              if (ok === true) written.runes = key
            })
          )
        }
      }

      if (hasItemsSets(build) && ogs.frontendSettings.autoApplyItems) {
        const key = [
          active.championId,
          mode0,
          position0,
          matchupKey,
          itemSetContentKey(build)
        ].join('|')
        if (written.items !== key) {
          writes.push(
            writeItemSets(build, {
              position: position0,
              mode: mode0,
              region: region.value,
              tier: tier.value
            }).then((ok) => {
              if (ok === true) written.items = key
            })
          )
        }
      }

      await Promise.all(writes)
    })
  }

  /**
   * 对位请求与通用英雄请求并行：任何一方后到都按当前有效状态排入 latest-wins
   * 队列。清空对位版时同一入口会恢复通用配置，避免 UI 与客户端残留不一致。
   */
  const syncAutomaticLoadout = () => {
    const active = activeSession.value
    // [lolps] 大乱斗、无限火力、斗魂竞技场等模式没有对位构筑：通用构筑由下方的选人监听在
    // 英雄数据就绪后排队写入，对位部件的任何同步都不得把那次排队作废。
    if (active && String(lcs.gameflow.phase) === 'ChampSelect' && active.gameMode !== 'CLASSIC') {
      return
    }
    if (
      !active ||
      String(lcs.gameflow.phase) !== 'ChampSelect' ||
      mode.value !== 'ranked' ||
      isLoading.value ||
      !effectiveSource.value ||
      matchupLoadoutPending.value
    ) {
      autoLoadoutQueue.invalidate()
      return
    }

    const identity = matchupOverlayIdentity.value
    const patch = matchupOverlay.value
    const lane = resolveLoadoutLane(active)
    const viewIdentity = {
      gameId: active.gameId,
      lane: lane ?? opggPositionToMatchupLane(position.value),
      region: region.value,
      tier: tier.value,
      version: version.value,
      mode: mode.value,
      source: effectiveSource.value ?? 'unknown'
    }
    const canUseMatchup =
      !!identity &&
      !!patch &&
      hasCompleteMatchupLoadout(patch) &&
      active.championId === identity.myChampionId &&
      matchesMatchupOverlayIdentity(active.championId, identity, viewIdentity)
    const requiredLane = canUseMatchup && identity ? identity.lane : lane
    if (requiredLane && position.value !== laneToPosition(requiredLane)) {
      autoLoadoutQueue.invalidate()
      return
    }
    const build = canUseMatchup
      ? applyMatchupOverlay(champion.value, patch, identity, viewIdentity)
      : champion.value
    const effectiveLane = canUseMatchup && identity ? identity.lane : lane
    enqueueAutomaticLoadout(build, laneToPosition(effectiveLane), mode.value, false, {
      sessionId: active.sessionId,
      gameId: active.gameId,
      championId: active.championId,
      gameMode: active.gameMode,
      lane
    })
  }

  // [lolps] A slot that has just been handed back is written now, from the build in effect, not
  // at the next change of that build. The queue still writes only what differs from its last write.
  const handBackZed99 = (state: Zed99HandBack | null) => {
    const wasRunes = handedBackByZed99('autoZed99Runes')
    const wasSpells = handedBackByZed99('autoZed99Spells')
    zed99HandBack.value = state
    if (
      (!wasRunes && handedBackByZed99('autoZed99Runes')) ||
      (!wasSpells && handedBackByZed99('autoZed99Spells'))
    )
      syncAutomaticLoadout()
  }

  // 在 500ms 的数据防抖之前同步淘汰旧选人快照，队列任务随后还会复验完整身份。
  watch(activeSession, () => autoLoadoutQueue.invalidate(), { flush: 'sync' })

  watch(
    () => lcs.gameflow.phase,
    (phase) => {
      if (String(phase) !== 'ChampSelect') {
        autoLoadoutQueue.invalidate()
        // 选人结束后不再沿用“已写过”的记录：对局结束会清掉物品方案，下一局必须重新写。
        lastAutoLoadout = null
      }
    }
  )

  // handle to champion (if supported)
  // and auto
  watchDebounced(
    activeSession,
    async (active) => {
      if (!active) {
        autoLoadoutQueue.invalidate()
        return
      }

      let mode0 = mode.value
      let isUnsupportedMode = false
      let isMayhem = false

      switch (active.gameMode) {
        case 'CLASSIC':
          mode0 = 'ranked'
          break
        case 'ARAM':
          mode0 = 'aram'
          position.value = 'none'
          break
        case 'KIWI':
          isMayhem = true
          mode0 = 'aram_mayhem'
          position.value = 'none'
          break
        case 'CHERRY':
          mode0 = 'arena'
          break
        case 'NEXUSBLITZ':
          mode0 = 'nexus_blitz'
          break
        case 'URF':
        case 'ARURF':
          mode0 = 'urf'
          break
        default:
          isUnsupportedMode = true
          break
      }

      if (isUnsupportedMode) {
        return
      }

      const lane = resolveLoadoutLane(active)
      const position0 = lane ? laneToPosition(lane) : position.value

      if (
        active.championId &&
        active.championId !== -3 /* cherry bravery */ &&
        !lcs.champSelect.disabledChampionIds.has(active.championId)
      ) {
        currentTab.value = 'champion'
        championId.value = active.championId

        // [lolps] 新一局选人的第一次取数：两张列表不是刚取的就重取一次（窗口没显示时没有定时
        // 刷新，列表可能是几小时前的）。取成了才算检查过；被后一次取数顶掉的话下一次接着查。
        const listsSession = `${active.sessionId}|${active.gameId}`
        const updated = await update({
          championId: active.championId,
          mode: mode0,
          position: position0,
          ...(listsSession !== listsCheckedForSession
            ? { maxListAgeMs: CHAMPION_LISTS_FRESH_AT_SESSION_START_MS }
            : {})
        })

        if (!updated) return
        listsCheckedForSession = listsSession

        // 处理自动化。若对位 overlay 已先返回，这里直接排入对位版；否则在
        // overlay 后到时由 syncAutomaticLoadout 再排一次，latest-wins 保证最终一致。
        const identity = matchupOverlayIdentity.value
        const viewIdentity = {
          gameId: active.gameId,
          lane: lane ?? opggPositionToMatchupLane(position0),
          region: region.value,
          tier: tier.value,
          version: version.value,
          mode: mode.value,
          source: effectiveSource.value ?? 'unknown'
        }
        const canUseMatchup =
          active.gameMode === 'CLASSIC' &&
          !!identity &&
          !!matchupOverlay.value &&
          hasCompleteMatchupLoadout(matchupOverlay.value) &&
          active.championId === identity.myChampionId &&
          position0 === laneToPosition(identity.lane) &&
          matchesMatchupOverlayIdentity(active.championId, identity, viewIdentity)
        const effectiveBuild = applyMatchupOverlay(
          champion.value,
          matchupOverlay.value,
          canUseMatchup ? identity : null,
          viewIdentity
        )
        const effectiveLane = canUseMatchup && identity ? identity.lane : lane
        enqueueAutomaticLoadout(
          effectiveBuild,
          canUseMatchup ? laneToPosition(effectiveLane) : position0,
          mode0,
          isMayhem,
          {
            sessionId: active.sessionId,
            gameId: active.gameId,
            championId: active.championId,
            gameMode: active.gameMode,
            lane
          }
        )
      }
    },
    { immediate: true, debounce: 500 }
  )

  provide(OpggContextKey, {
    currentTab,

    setTab,

    flashPosition,
    setFlashPosition,

    preferredSource,
    championId,
    mode,
    position,
    region,
    tier,
    version,
    queueKeeper,

    versions,
    champions,
    overview,
    champion,

    kiwiAugments,

    effectiveSource,
    fallbackReason,
    isDataUnavailable,

    isLoading,

    changeSource,
    changeMode,
    changePosition,
    changeRegion,
    changeTier,
    changeVersion,
    changeChampion,
    refresh,

    runLoadoutTask: autoLoadoutQueue.runExclusive,
    syncAutomaticLoadout,
    setMatchupLoadoutPending,
    setAutomaticLoadoutLane,
    windowShown,
    handBackZed99,

    cancel
  })
}

export function useOpgg() {
  const context = inject(OpggContextKey)

  if (!context) {
    throw new Error('no opgg context found')
  }

  return context
}
