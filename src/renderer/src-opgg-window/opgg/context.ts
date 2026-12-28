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
  type PresetTarget,
  canConfigureSeat,
  personalPresets
} from '@shared/shards/auto-champ-config'
import { specialistFor } from '@shared/shards/specialist-builds'
import {
  ModeType,
  OpggAramMayhemChampionAugmentsResponse,
  OpggChampionBuildResponse,
  OpggChampionsResponse,
  type OpggRuneBuild,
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
import { areSameMatchupSession } from './matchup-lifecycle'
import {
  applyMatchupOverlay,
  getMatchupLoadoutIdentity,
  hasCompleteMatchupLoadout,
  matchesMatchupOverlayIdentity,
  matchupOverlay,
  matchupOverlayIdentity,
  matchupOverlayPopulation,
  opggPositionToMatchupLane,
  requestMatchupRefresh
} from './matchup-overlay'
import { type ManualSlot, hasItemsSets, itemSetContentKey, useLoadout } from './utils/loadout'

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
   * [lolps] 绝活实战卡片报告它在当前选人里、为当前英雄已交回的项目（null 表示卡片不在了）。
   * 交回的项目立即按通用自动配置处理；没有报告时勾选的项目仍为绝活实战保留。
   */
  handBackSpecialist: (state: SpecialistHandBack | null, held?: HeldSlots) => void

  cancel: () => void
}

/** 绝活实战自己不会再写入、交还给通用自动配置的项目，按选人会话和本人英雄记。 */
export type SpecialistHandBack = {
  sessionId: string
  gameId: number
  /** 这份报告是为哪个英雄做的判断。换了英雄，上一个英雄的报告就不算数。 */
  championId: number
  runes: boolean
  spells: boolean
}

type HeldSlots = Partial<Record<'runes' | 'spells', true>>

/**
 * [lolps] 绝活实战的两个导入开关（符文、召唤师技能），对每个有绝活账号的英雄都生效。
 * 设置键沿用只有 Zed99 时的名字，用户已保存的选择原样继续生效。
 */
type SpecialistSwitch = 'autoZed99Runes' | 'autoZed99Spells'

type AutoChampConfigCheckResult = {
  hasRunesConfig: boolean
  hasSummonerSpellsConfig: boolean
}

type AutoChampConfigCheckFn = (options: PresetTarget) => AutoChampConfigCheckResult

class ChampionDataUnavailableError extends Error {
  constructor(readonly hasRequestFailure: boolean) {
    super('Champion data is unavailable')
  }
}

const LOADOUT_LANES = ['top', 'jungle', 'middle', 'bottom', 'utility']

function runeIds(runes: OpggRuneBuild) {
  return [
    runes.primary_page_id,
    runes.secondary_page_id,
    ...runes.primary_rune_ids,
    ...runes.secondary_rune_ids,
    ...runes.stat_mod_ids
  ].join(',')
}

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
  player: string
  championId: number
  spells?: string
  runes?: string
  spellSelection?: string
  runeSelection?: string
  items?: string
}

export function useHasAutoChampConfig(): AutoChampConfigCheckFn {
  const acs = useAutoChampConfigStore()

  return (options) => {
    const { runes, spells } = personalPresets(acs.settings, options)
    return { hasRunesConfig: !!runes, hasSummonerSpellsConfig: !!spells }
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

  // A manual choice in one section outranks even an unfinished first automatic read.
  // Keep the other sections independent and let a trade or another draft start afresh.
  const manualSlots = new Map<ManualSlot, symbol>()
  const { setSummonerSpells, setRunes, writeItemSets } = useLoadout((slot) => {
    const selection = Symbol()
    const player = lcs.summoner.me?.puuid
    const phase = lcs.gameflow.phase
    manualSlots.set(slot, selection)
    return () =>
      manualSlots.get(slot) === selection &&
      lcs.isConnected &&
      lcs.summoner.me?.puuid === player &&
      lcs.gameflow.phase === phase
  })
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
    const sessionAtRequest = activeSession.value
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
      loadedForSession = targetChampionId ? sessionAtRequest : null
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
      queue.gameMode === 'KIWI' || self.championId > 0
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

    const player = lcs.summoner?.me?.puuid ?? ''
    const currentChampion = lcs.champSelect.currentChampion ?? 0
    return {
      sessionId: lcs.champSelect.session.id,
      gameId: lcs.champSelect.session.gameId,
      player,
      selfCellId,
      writable:
        lcs.isConnected &&
        ows.settings.enabled === true &&
        lcs.gameflow.phase === 'ChampSelect' &&
        !!queue.type &&
        (queue.gameMode !== 'CLASSIC' || currentChampion <= 0 || currentChampion === championId) &&
        !lcs.champSelect.disabledChampionIds.has(championId) &&
        canConfigureSeat(lcs.champSelect.session, lcs.gameflow.session, player, championId),
      championId,
      assignedPosition: self.assignedPosition,
      gameMode: queue.gameMode,
      hasAutoRunesConfig: autoChampConfig.hasRunesConfig,
      hasAutoSpellsConfig: autoChampConfig.hasSummonerSpellsConfig
    }
  })

  // A new draft can have the same champion and lane as the last one. The previous page
  // stays visible during the debounce, but only a page loaded for this seat can be applied.
  let loadedForSession: typeof activeSession.value = null

  // The matchup may be replaced or lose eligibility independently of the champion page.
  // A preview is not a change to the general loadout currently in use.
  const approvedMatchup = computed(() =>
    (!matchupOverlayPopulation.value ||
      championDataStore.settings.widenMatchupPopulation !== false) &&
    hasCompleteMatchupLoadout(matchupOverlay.value)
      ? matchupOverlay.value
      : null
  )
  // A background refresh can publish a new object with unchanged choices. While a
  // client read is pending, compare the actual target and choices, not the win rates.
  const approvedSlots = computed(() => {
    const patch = approvedMatchup.value
    if (!patch) return null
    const { runes, summoner_spells } = patch as Partial<OpggChampionBuildResponse['data']>
    return JSON.stringify([
      getMatchupLoadoutIdentity(patch),
      runes?.[0] && runeIds(runes[0]),
      summoner_spells?.[0].ids
    ])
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

  // [lolps] A slot belongs to the specialist's import ("绝活实战") only while that import can
  // still deliver it, and only for a champion that has a specialist (registry): any other
  // champion is never reserved, whatever the two switches say. The card reports the slots it has
  // handed back, for the champion select it is watching and the champion it decided for: no game
  // against the lane opponent, a game it may not use, no firm opponent once the enemy picks are
  // in. Those follow the general rules below exactly like any other champion. A slot the import
  // has written is never reported, so it is never overwritten here.
  const specialistHandBack = shallowRef<(SpecialistHandBack & { held: HeldSlots }) | null>(null)
  // The card's report, if it is about this champion select and the champion I hold now.
  const reportedBySpecialist = () => {
    const state = specialistHandBack.value
    const active = activeSession.value
    return state &&
      active &&
      state.championId === active.championId &&
      areSameMatchupSession(state, active)
      ? state
      : null
  }
  const handedBackBySpecialist = (kind: SpecialistSwitch) => {
    const state = reportedBySpecialist()
    return !!state && (kind === 'autoZed99Runes' ? state.runes : state.spells)
  }

  // The card decides when a missing lane is settled. A provisional map ID or a late
  // assignment must not let the general writer slip in just before that decision.
  const reservedBySpecialist = (kind: SpecialistSwitch) => {
    const active = activeSession.value
    if (!active || !specialistFor(active.championId) || active.gameMode !== 'CLASSIC') return false
    // A switch stops future imports. It does not undo an import, a manual edit or an
    // unconfirmed submission that may already have reached the client.
    if (reportedBySpecialist()?.held[kind === 'autoZed99Runes' ? 'runes' : 'spells']) return true
    const mapId = lcs.gameflow.session?.gameData.queue.mapId
    return (
      ogs.frontendSettings[kind] === true &&
      championDataStore.availability.sources.opgg.enabled &&
      !!(active.sessionId || active.gameId) &&
      (!mapId || mapId === 11) &&
      !handedBackBySpecialist(kind)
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
      player: string
      selfCellId: number
    }
  ) => {
    if (!build || build.data.summary.id !== expected.championId) {
      autoLoadoutQueue.invalidate()
      return
    }

    const generation = updateGeneration
    const matchupAtRequest = approvedSlots.value
    void autoLoadoutQueue.enqueue(async () => {
      // 排队期间选人、英雄、模式或真实分路可能已变化；执行前必须用最新状态复验。
      const active = activeSession.value
      if (
        !active?.writable ||
        active !== loadedForSession ||
        active.sessionId !== expected.sessionId ||
        active.gameId !== expected.gameId ||
        active.player !== expected.player ||
        active.selfCellId !== expected.selfCellId ||
        active.championId !== expected.championId ||
        active.gameMode !== expected.gameMode
      ) {
        return
      }
      const current = () => {
        const session = lcs.champSelect.session
        return (
          generation === updateGeneration &&
          (active.gameMode !== 'CLASSIC' || matchupAtRequest === approvedSlots.value) &&
          !isLoading.value &&
          !!effectiveSource.value &&
          !matchupLoadoutPending.value &&
          ows.settings.enabled === true &&
          lcs.isConnected &&
          String(lcs.gameflow.phase) === 'ChampSelect' &&
          activeSession.value === active &&
          resolveLoadoutLane(active) === expected.lane &&
          expected.selfCellId === session?.localPlayerCellId &&
          expected.sessionId === session.id &&
          expected.gameId === session.gameId &&
          expected.player === lcs.summoner.me?.puuid &&
          !lcs.champSelect.disabledChampionIds.has(active.championId) &&
          canConfigureSeat(session, lcs.gameflow.session, expected.player, active.championId)
        )
      }
      if (!current()) return

      // [lolps] 换了选人会话就从头记；同一局里每种内容只在与上次自动写入不同时才写。
      if (
        !lastAutoLoadout ||
        lastAutoLoadout.player !== active.player ||
        lastAutoLoadout.championId !== active.championId ||
        !areSameMatchupSession(lastAutoLoadout, active)
      ) {
        lastAutoLoadout = {
          sessionId: active.sessionId,
          gameId: active.gameId,
          player: active.player,
          championId: active.championId
        }
      } else {
        // The game ID may arrive late. Do not turn a new identifier into a second write.
        lastAutoLoadout.sessionId ||= active.sessionId
        lastAutoLoadout.gameId ||= active.gameId
      }
      const written = lastAutoLoadout
      const matchup = getMatchupLoadoutIdentity(build.data)
      const matchupKey = matchup ? `${matchup.opponentChampionId}:${matchup.source}` : ''

      const writes: Promise<unknown>[] = []
      const canWrite = (slot: 'runes' | 'spells') =>
        current() &&
        !manualSlots.has(slot) &&
        !reservedBySpecialist(slot === 'runes' ? 'autoZed99Runes' : 'autoZed99Spells') &&
        (slot === 'runes'
          ? ogs.frontendSettings.autoApplyRunes
          : ogs.frontendSettings.autoApplySpells) === true
      const summonerSpells = build.data.summoner_spells
      const runes = build.data.runes

      if (!isMayhem && !active.hasAutoSpellsConfig && summonerSpells?.[0] && canWrite('spells')) {
        const spellKey = (preference: typeof flashPosition.value) =>
          [active.championId, summonerSpells[0].ids.join(','), preference].join('|')
        if (written.spells !== spellKey(flashPosition.value)) {
          writes.push(
            setSummonerSpells(summonerSpells[0].ids, () => flashPosition.value, {
              current: () => canWrite('spells'),
              matches: (selection) =>
                (selection.cellId == null || selection.cellId === active.selfCellId) &&
                (selection.championId == null || selection.championId === active.championId) &&
                (!selection.puuid || selection.puuid === active.player),
              previous: written.spellSelection,
              remember: (value, preference) => {
                written.spellSelection = value
                written.spells = spellKey(preference)
              }
            })
          )
        }
      }

      if (!isMayhem && !active.hasAutoRunesConfig && runes?.[0] && canWrite('runes')) {
        const key = [active.championId, position0, matchupKey, runeIds(runes[0])].join('|')
        if (written.runes !== key) {
          writes.push(
            setRunes(
              runes[0],
              {
                championId: active.championId,
                position: position0,
                matchup
              },
              {
                current: () => canWrite('runes'),
                previous: written.runeSelection,
                remember: (value) => {
                  written.runeSelection = value
                  written.runes = key
                }
              }
            )
          )
        }
      }

      if (
        !manualSlots.has('items') &&
        hasItemsSets(build) &&
        ogs.frontendSettings.autoApplyItems === true
      ) {
        const key = [
          active.championId,
          mode0,
          position0,
          matchupKey,
          itemSetContentKey(build)
        ].join('|')
        if (written.items !== key) {
          writes.push(
            writeItemSets(
              build,
              {
                position: position0,
                mode: mode0,
                region: region.value,
                tier: tier.value
              },
              () =>
                current() &&
                !manualSlots.has('items') &&
                ogs.frontendSettings.autoApplyItems === true
            ).then((ok) => {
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
    const patch = approvedMatchup.value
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
      player: active.player,
      selfCellId: active.selfCellId,
      championId: active.championId,
      gameMode: active.gameMode,
      lane
    })
  }

  // [lolps] A slot that has just been handed back is written now, from the build in effect, not
  // at the next change of that build. The queue still writes only what differs from its last write.
  const handBackSpecialist = (state: SpecialistHandBack | null, held: HeldSlots = {}) => {
    const wasRunes = handedBackBySpecialist('autoZed99Runes')
    const wasSpells = handedBackBySpecialist('autoZed99Spells')
    specialistHandBack.value = state ? { ...state, held } : null
    if (
      (!wasRunes && handedBackBySpecialist('autoZed99Runes')) ||
      (!wasSpells && handedBackBySpecialist('autoZed99Spells'))
    )
      syncAutomaticLoadout()
  }

  // Once the matchup has settled there may be no further draft event. Apply a newly
  // enabled slot, or one that is no longer waiting for the specialist import, from the current build.
  watch(
    [
      () => ogs.frontendSettings.autoApplyRunes,
      () => ogs.frontendSettings.autoApplySpells,
      () => ogs.frontendSettings.autoApplyItems,
      () => ogs.frontendSettings.autoZed99Runes,
      () => ogs.frontendSettings.autoZed99Spells
    ],
    (
      [runes, spells, items, zedRunes, zedSpells],
      [wasRunes, wasSpells, wasItems, reservedRunes, reservedSpells]
    ) => {
      if (
        (runes && (!wasRunes || (reservedRunes && !zedRunes))) ||
        (spells && (!wasSpells || (reservedSpells && !zedSpells))) ||
        (items && !wasItems)
      )
        syncAutomaticLoadout()
    }
  )

  // 在 500ms 的数据防抖之前同步淘汰旧选人快照，队列任务随后还会复验完整身份。
  watch(
    activeSession,
    (next, previous) => {
      autoLoadoutQueue.invalidate()
      if (
        !next ||
        !previous ||
        !areSameMatchupSession(next, previous) ||
        next.championId !== previous.championId ||
        next.player !== previous.player
      )
        manualSlots.clear()
    },
    { flush: 'sync' }
  )

  watch(
    () => lcs.gameflow.phase,
    (phase) => {
      if (String(phase) !== 'ChampSelect') {
        autoLoadoutQueue.invalidate()
        manualSlots.clear()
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

        if (!updated || active !== activeSession.value) return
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
          !!approvedMatchup.value &&
          active.championId === identity.myChampionId &&
          position0 === laneToPosition(identity.lane) &&
          matchesMatchupOverlayIdentity(active.championId, identity, viewIdentity)
        const effectiveBuild = applyMatchupOverlay(
          champion.value,
          approvedMatchup.value,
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
            player: active.player,
            selfCellId: active.selfCellId,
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
    handBackSpecialist,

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
