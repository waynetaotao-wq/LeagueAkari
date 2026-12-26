import type { OpggHttpApiAxiosHelper } from '@shared/http-api-axios-helper/opgg'
import type {
  BzGuideParams,
  BzGuideResult,
  CounterIntelParams,
  CounterIntelResult,
  CounterIntelRow,
  MatchupBuildParams,
  MatchupBuildResult,
  MatchupPopulation,
  MatchupWidenReason,
  RolePriors
} from '@shared/types/counter-intel'
import type { PositionType, RegionType, TierType } from '@shared/types/opgg'
import type { LaneName } from '@shared/utils/lane-assignment'
import type { AxiosInstance } from 'axios'

import type { AkariIpcMain } from '../ipc'
import type { AkariLogger } from '../logger-factory'
import { getBzKnownChampionSlug, getBzZedMatchup } from './bz-guide'
import {
  type ChampionSlugInfo,
  LANE_KILL_TARGET_COUNT,
  fetchChampionSlugMap,
  fetchLaneKillRates
} from './counter-intel-web'
import {
  estimateBuildSampleGames,
  isCompleteMatchupLoadout,
  smallestListedCounterGames,
  verifyMatchupBuild
} from './matchup-build'
import {
  MATCHUP_WIDEN_MIN_GAMES,
  compareMatchupPatches,
  isUsableWidenedBuild,
  matchupWideningLadder,
  previousMatchupPatch,
  resolveMatchupLadderRung
} from './matchup-population'

/**
 * 对位克制助手（Counter Intel）
 *
 * 混合数据架构：
 *   - 整体胜率：OP.GG JSON 接口（champion 详情的 counters 字段），按补丁校验并定时刷新
 *   - 单杀率：OP.GG 网页 RSC 通道（见 counter-intel-web.ts），失败时优雅降级
 *   - 分路先验：OP.GG 官方梯队接口的各位置场次占比，用于全队分路指派推断
 *
 * 挂载在 champion-data 模块内，复用其 IPC 命名空间与 HTTP 客户端体系。
 */

const INTEL_CACHE_TTL = 8 * 60 * 1000
/** 单杀率没取全（阶段失败、到点截断或个别对手没取到）的克制表只留这么久，来源一恢复就能补上。 */
const INTEL_DEGRADED_CACHE_TTL = 60 * 1000
const MATCHUP_CACHE_TTL = 10 * 60 * 1000
/** 未通过校验的对位结果记这么久：期间同一请求原样返回，不再打外网，也不重复记日志。 */
const MATCHUP_REJECT_TTL = 60 * 1000
const PRIORS_CACHE_TTL = 10 * 60 * 1000
/** 改看上个补丁前要看一眼版本列表（每个大区各一份）；列表只在出新补丁时才变，记这么久。 */
const MATCHUP_VERSIONS_CACHE_TTL = 10 * 60 * 1000
/** 对位结果最多记这么多份。一组对位会占两到三份（所选人群加一到两档别的人群）。 */
const MATCHUP_CACHE_LIMIT = 120
/**
 * 改看别的人群整段最多等这么久（通常一两秒）。选人时自动写入在等这次答复，来源变慢时不能陪着等：
 * 到点就按所选人群自己的答复处理，没发完的请求照常收尾并进缓存，下次直接可用。
 */
const MATCHUP_WIDEN_DEADLINE = 6 * 1000
const SLUG_CACHE_TTL = 6 * 60 * 60 * 1000
/** 单杀率阶段（slug 映射 + 逐个对手抓网页）整体最多等这么久；到点用已取到的，胜率表不再陪着等。 */
const LANE_KILL_STAGE_DEADLINE = 10 * 1000

const UNIFIED_TO_OPGG_POSITION: Readonly<Record<LaneName, PositionType>> = {
  top: 'top',
  jungle: 'jungle',
  middle: 'mid',
  bottom: 'adc',
  utility: 'support'
}

const OPGG_POSITION_TO_UNIFIED: Readonly<Record<string, LaneName>> = {
  TOP: 'top',
  JUNGLE: 'jungle',
  MID: 'middle',
  ADC: 'bottom',
  SUPPORT: 'utility'
}

interface CacheEntry<T> {
  expiresAt: number
  value: T
}

/** 到点后让等待中的一方放手；被放下的请求自己收尾，结果和错误都不再有人接。 */
function createDeadline(ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  expired.catch(() => {})
  return {
    race<T>(work: Promise<T>): Promise<T> {
      work.catch(() => {})
      return Promise.race([work, expired])
    },
    clear: () => clearTimeout(timer)
  }
}

/** 一组对位是谁打谁、在哪一路；与取哪个人群的数据无关。 */
type MatchupIdentity = Pick<MatchupBuildParams, 'myChampionId' | 'opponentChampionId' | 'position'>

/** 请求里的一个人群；version 为 null 表示来源的最新补丁。 */
interface RequestedMatchupPopulation {
  region: string
  tier: string | number
  version: string | null
}

export class ChampionDataCounterIntel {
  private _slugCache: CacheEntry<Map<number, ChampionSlugInfo>> | null = null
  private _priorsCache = new Map<string, CacheEntry<RolePriors>>()
  private _intelCache = new Map<string, CacheEntry<CounterIntelResult>>()
  private _matchupCache = new Map<
    string,
    CacheEntry<MatchupBuildResult> & { rejectLoggedAt?: number }
  >()
  private _matchupInflight = new Map<string, Promise<MatchupBuildResult>>()
  /**
   * 走过一遍人群阶梯后的结论：换来的那份结果，或 null（没有一档够格 / 半路断了）。期间同一请求
   * 不再重走阶梯；所选人群仍然每次先问，它自己有了六项齐全的构筑就用它。
   */
  private _widenMemo = new Map<
    string,
    CacheEntry<MatchupBuildResult | null> & { selected: MatchupBuildResult }
  >()
  private _widenInflight = new Map<string, Promise<MatchupBuildResult>>()
  private _versionsCache = new Map<string, CacheEntry<string[]> & { requested: string }>()
  private _versionsInflight = new Map<string, Promise<string[]>>()
  private _inflight = new Map<number, AbortController>()
  private _disposed = false

  constructor(
    private readonly _deps: {
      logger: AkariLogger
      opggApi: OpggHttpApiAxiosHelper
      web: AxiosInstance
      bzSnapshotFile?: string
    }
  ) {}

  register(ipc: AkariIpcMain, namespace: string) {
    ipc.onCall(namespace, 'counterIntel/get', (event: any, params: CounterIntelParams) =>
      this.get(event?.sender?.id ?? 0, params)
    )
    ipc.onCall(
      namespace,
      'counterIntel/rolePriors',
      (
        _event: any,
        region: string,
        tier: string | number,
        version: string | null,
        force?: boolean
      ) => this.getRolePriors(region, tier, version, force === true)
    )
    ipc.onCall(namespace, 'counterIntel/bzGuide', async (_event: any, params: BzGuideParams) => {
      const opponentChampionId = Number(params?.opponentChampionId)
      if (!Number.isFinite(opponentChampionId) || opponentChampionId <= 0) {
        return {
          found: false,
          row: null,
          reason: 'invalid-opponent'
        } satisfies BzGuideResult
      }
      const slug =
        getBzKnownChampionSlug(opponentChampionId) ??
        (await this.getChampionSlug(opponentChampionId))
      if (!slug) {
        this._deps.logger.warn(`[BzGuide] 未找到英雄 ${opponentChampionId} 的 slug`)
        return {
          found: false,
          row: null,
          reason: 'slug-unavailable'
        } satisfies BzGuideResult
      }
      try {
        const row = await getBzZedMatchup(slug, {
          httpClient: this._deps.web,
          includeCoreItems: params?.includeCoreItems !== false,
          includeImages: params?.includeImages !== false,
          force: params?.force === true,
          backgroundRefresh: true,
          snapshotFile: this._deps.bzSnapshotFile,
          onUpdated: () => {
            if (!this._disposed) ipc.sendEvent(namespace, 'bz-guide-updated')
          },
          onWarn: (message) => this._deps.logger.warn(`[BzGuide] ${message}`)
        })
        return {
          found: !!row,
          row,
          reason: row ? undefined : 'not-found'
        } satisfies BzGuideResult
      } catch (error: any) {
        this._deps.logger.warn(
          `[BzGuide] 获取 ${slug} 攻略失败: ${error?.message ?? String(error)}`
        )
        return {
          found: false,
          row: null,
          reason: 'source-unavailable'
        } satisfies BzGuideResult
      }
    })

    ipc.onCall(namespace, 'counterIntel/matchupBuild', (_event: any, params: MatchupBuildParams) =>
      this.getMatchupBuild(params)
    )
  }

  dispose() {
    this._disposed = true
    for (const controller of this._inflight.values()) {
      controller.abort()
    }
    this._inflight.clear()
  }

  private _toApiRegion(region: string): RegionType {
    return (region && region.length > 0 ? region : 'global') as RegionType
  }

  private _toApiTier(tier: string | number): TierType | undefined {
    return typeof tier === 'string' && tier.length > 0 ? (tier as TierType) : undefined
  }

  private _assertRequestedVersion(
    requestedVersion: string | null,
    sourceVersion: string | null | undefined,
    context: string
  ) {
    if (requestedVersion && sourceVersion !== requestedVersion) {
      throw new Error(
        `OP.GG ${context}补丁不匹配 (expected=${requestedVersion}, actual=${sourceVersion ?? '?'})`
      )
    }
  }

  private async _ensureSlugMap(signal?: AbortSignal): Promise<Map<number, ChampionSlugInfo>> {
    const now = Date.now()
    if (this._slugCache && this._slugCache.expiresAt > now) {
      return this._slugCache.value
    }
    const map = await fetchChampionSlugMap(this._deps.web, signal)
    this._slugCache = { expiresAt: now + SLUG_CACHE_TTL, value: map }
    return map
  }

  /** [lolps] 对外暴露：查某英雄的 OP.GG slug（英文名同源），Bz 攻略匹配用 */
  async getChampionSlug(championId: number, signal?: AbortSignal): Promise<string | null> {
    try {
      const map = await this._ensureSlugMap(signal)
      return map.get(championId)?.slug ?? null
    } catch (error: any) {
      // 调用方只会看到“找不到 slug”；真正的原因（多半是 Data Dragon 不通）在这里留痕。取消不算故障。
      if (!signal?.aborted) {
        this._deps.logger.warn(
          `[CounterIntel] 英雄 slug 映射获取失败 (champion=${championId}): ${error?.message ?? error}`
        )
      }
      return null
    }
  }

  async getRolePriors(
    region: string,
    tier: string | number,
    version: string | null = null,
    force = false
  ): Promise<RolePriors> {
    const requestedVersion = version?.trim() || null
    const key = `${region}|${tier}|${requestedVersion ?? 'latest'}`
    const now = Date.now()
    const cached = this._priorsCache.get(key)
    if (!force && cached && cached.expiresAt > now) {
      return cached.value
    }
    const response = await this._deps.opggApi.getChampions(this._toApiRegion(region), 'ranked', {
      tier: this._toApiTier(tier),
      version: requestedVersion ?? undefined
    })
    this._assertRequestedVersion(requestedVersion, response.data.meta?.version, '分路先验')
    const priors: RolePriors = {}
    for (const item of response.data.data) {
      const plays: Partial<Record<LaneName, number>> = {}
      let total = 0
      for (const position of item.positions ?? []) {
        const lane = OPGG_POSITION_TO_UNIFIED[position.name]
        if (!lane) continue
        const play = position.stats?.play ?? 0
        if (!Number.isSafeInteger(play) || play < 0 || plays[lane] !== undefined) continue
        plays[lane] = play
        total += play
      }
      if (total <= 0) continue
      const shares: Partial<Record<LaneName, number>> = {}
      for (const [lane, play] of Object.entries(plays) as [LaneName, number][]) {
        shares[lane] = play / total
      }
      priors[item.id] = shares
    }
    // 空表不是“已加载”：窗口会把它当作每个英雄各路均等，再按选人顺序猜出一个对位。不缓存，让调用方重试。
    if (Object.keys(priors).length === 0) {
      throw new Error('OP.GG 分路先验为空（没有任何可用的位置场次）')
    }
    this._priorsCache.set(key, { expiresAt: now + PRIORS_CACHE_TTL, value: priors })
    return priors
  }

  async get(senderId: number, params: CounterIntelParams): Promise<CounterIntelResult> {
    const requestedVersion = params.version?.trim() || null
    const key = `${params.championId}|${params.position}|${params.region}|${params.tier}|${requestedVersion ?? 'latest'}`
    const now = Date.now()
    const cached = this._intelCache.get(key)
    if (!params.force && cached && cached.expiresAt > now) {
      return cached.value
    }

    this._inflight.get(senderId)?.abort()
    const controller = new AbortController()
    this._inflight.set(senderId, controller)
    const signal = controller.signal

    try {
      const apiPosition = UNIFIED_TO_OPGG_POSITION[params.position]
      const response = await this._deps.opggApi.getChampion(
        this._toApiRegion(params.region),
        'ranked',
        params.championId,
        apiPosition,
        {
          tier: this._toApiTier(params.tier),
          version: requestedVersion ?? undefined,
          signal
        }
      )
      this._assertRequestedVersion(requestedVersion, response.data.meta?.version, '克制表')
      if (response.data.data.summary?.id !== params.championId) {
        throw new Error('OP.GG 克制表英雄不匹配')
      }
      const sourceVersion = response.data.meta?.version?.trim() || null
      const counters = response.data.data.counters ?? []
      const rowsBase = counters
        .filter(
          (item) =>
            Number.isSafeInteger(item.play) &&
            item.play > 0 &&
            Number.isSafeInteger(item.win) &&
            item.win >= 0 &&
            item.win <= item.play &&
            Number.isSafeInteger(item.champion_id) &&
            item.champion_id > 0
        )
        .map((item) => ({
          championId: item.champion_id,
          games: item.play,
          // counters 中 win 为「对位英雄」的胜场 → 我方候选胜率取补
          myWinRate: 1 - item.win / item.play
        }))

      let laneKillAvailable = false
      // 单杀率没取全：阶段失败、到点截断，或个别对手没取到。
      let laneKillDegraded = false
      const laneKillByChampion = new Map<
        number,
        { enemyPercent: number; minePercent: number } | null
      >()

      const loadLaneKill = async (stageSignal: AbortSignal) => {
        if (!sourceVersion) throw new Error('胜率接口未返回补丁，无法核对单杀率口径')
        const slugMap = await this._ensureSlugMap(stageSignal)
        const baseSlug = slugMap.get(params.championId)?.slug
        if (!baseSlug) {
          throw new Error(`未找到英雄 ${params.championId} 的 OP.GG slug`)
        }
        const targets = [...rowsBase]
          .sort((a, b) => b.games - a.games)
          .slice(0, LANE_KILL_TARGET_COUNT)
          .map((row) => ({ championId: row.championId, slug: slugMap.get(row.championId)?.slug }))
          .filter((t): t is { championId: number; slug: string } => Boolean(t.slug))

        await fetchLaneKillRates(this._deps.web, {
          baseSlug,
          position: params.position,
          region: params.region,
          tier: params.tier,
          patch: sourceVersion,
          targets,
          signal: stageSignal,
          // 逐条落表：到点不再等时，已取到的照样用。
          onResult: (championId, pair) => laneKillByChampion.set(championId, pair),
          onWarn: (message) => this._deps.logger.warn(`[CounterIntel] ${message}`)
        })
      }

      // 没有对手行（OP.GG 对没有数据的分路回的就是空表）就没有单杀率可取，整段跳过。
      if (rowsBase.length > 0) {
        const deadline = new AbortController()
        const deadlineTimer = setTimeout(() => deadline.abort(), LANE_KILL_STAGE_DEADLINE)
        try {
          // 到点即放手：即使个别请求不理会取消，胜率表也不会多等。
          await Promise.race([
            loadLaneKill(AbortSignal.any([signal, deadline.signal])),
            new Promise<never>((_, reject) =>
              deadline.signal.addEventListener('abort', () => reject(deadline.signal.reason), {
                once: true
              })
            )
          ])
        } catch (error: any) {
          if (signal.aborted) {
            throw error
          }
          laneKillDegraded = true
          this._deps.logger.warn(
            deadline.signal.aborted
              ? `[CounterIntel] 单杀率阶段超过 ${LANE_KILL_STAGE_DEADLINE / 1000} 秒, 已取完 ${laneKillByChampion.size} 个对手, 其余本次不再等`
              : `[CounterIntel] 单杀率通道整体失败, 已降级为仅胜率: ${error?.message ?? error}`
          )
        } finally {
          clearTimeout(deadlineTimer)
        }
      }
      for (const pair of laneKillByChampion.values()) {
        if (pair) {
          laneKillAvailable = true
        } else {
          laneKillDegraded = true
        }
      }

      const rows: CounterIntelRow[] = rowsBase.map((row) => {
        const pair = laneKillByChampion.get(row.championId)
        return {
          championId: row.championId,
          games: row.games,
          myWinRate: row.myWinRate,
          laneKillRate: pair ? pair.minePercent / 100 : null,
          enemyLaneKillRate: pair ? pair.enemyPercent / 100 : null
        }
      })

      const result: CounterIntelResult = {
        championId: params.championId,
        position: params.position,
        region: params.region,
        tier: params.tier,
        version: requestedVersion,
        sourceVersion,
        updatedAt: new Date().toISOString(),
        laneKillAvailable,
        rows
      }
      this._intelCache.set(key, {
        expiresAt: Date.now() + (laneKillDegraded ? INTEL_DEGRADED_CACHE_TTL : INTEL_CACHE_TTL),
        value: result
      })
      return result
    } finally {
      if (this._inflight.get(senderId) === controller) {
        this._inflight.delete(senderId)
      }
    }
  }

  /**
   * [lolps] 对位构筑 v3：OP.GG target_champion JSON 一次返回完整对位数据。
   * 请求、缓存和结果同时绑定地区/段位/位置/补丁；未经样本校验绝不下发 overlay。
   */
  async getMatchupBuild(params: MatchupBuildParams): Promise<MatchupBuildResult> {
    const requestedVersion = params.version?.trim() || null
    const selected = await this._getPopulationMatchupBuild(
      params,
      { region: params.region, tier: params.tier, version: requestedVersion },
      params.force === true
    )
    // 没有要求放宽的调用方（复盘教练按本人段位取数，并把人群写进资料；对位面板关掉了开关）只要
    // 所选人群自己的答复，一个多余的请求都不发。
    if (!params.widen) return selected
    // 所选人群自己的构筑能直接交给自动配置（通过校验且六项齐全）就用它，同样不再多发请求。
    if (selected.targetVerified && isCompleteMatchupLoadout(selected.parsedSections)) {
      return selected
    }
    return this._widenMatchupBuild(params, requestedVersion, selected)
  }

  private _matchupKey(identity: MatchupIdentity, population: RequestedMatchupPopulation) {
    return `${identity.myChampionId}|${identity.opponentChampionId}|${identity.position}|${population.region}|${population.tier}|${population.version ?? 'latest'}`
  }

  /** 一个人群自己的答复：10 分钟 / 60 秒的缓存和并发合并都按人群记。 */
  private _getPopulationMatchupBuild(
    identity: MatchupIdentity,
    population: RequestedMatchupPopulation,
    force: boolean
  ): Promise<MatchupBuildResult> {
    const key = this._matchupKey(identity, population)
    const cached = this._matchupCache.get(key)
    if (!force && cached && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.value)
    }
    // 同一口径同时来的请求共用一次外网往返（选人阶段会有几处同时问同一个对位）。
    let pending = this._matchupInflight.get(key)
    if (!pending) {
      pending = this._loadMatchupBuild(identity, population, key).finally(() => {
        this._matchupInflight.delete(key)
      })
      this._matchupInflight.set(key, pending)
    }
    return pending
  }

  /**
   * [lolps] 所选人群给不出能直接交给自动配置的对位构筑（没有已验证的样本，或通过了校验但六项
   * 不全）：按 matchup-population.ts 的阶梯改问别的人群。每一档走与所选人群相同的取数和校验
   * （_loadMatchupBuild），结果整份取自一个人群并标明是哪个、为什么；只用够格的一档（六项齐全
   * 且不少于 MATCHUP_WIDEN_MIN_GAMES 场，先遇到的那一档），没有够格的就仍是所选人群自己的答复。
   * 任何一步出错（断网、来源答非所问）立即停下，不重试、不往下试。
   */
  private _widenMatchupBuild(
    params: MatchupBuildParams,
    requestedVersion: string | null,
    selected: MatchupBuildResult
  ): Promise<MatchupBuildResult> {
    // 「最新」跨补丁后，请求参数不变，但绝不能继承前一个补丁的阶梯结论或在途请求。
    const requestKey = this._matchupKey(params, {
      region: params.region,
      tier: params.tier,
      version: requestedVersion
    })
    const key = `${requestKey}|${selected.sourceVersion}`
    // 原因按这一次所选人群的答复写：记下来的那份可能是它还被拒绝时换来的，现在它已有了半套。
    const reason: MatchupWidenReason = selected.targetVerified ? 'incomplete' : 'refused'
    const labelled = (chosen: MatchupBuildResult) => {
      // 缓存中的构筑可以复用，但本次所选人群可能刚补齐了新的区块。
      const cached = this._widenMemo.get(key)
      if (cached?.selected === selected && cached.value === chosen) return chosen
      return {
        ...chosen,
        widenedBecause: reason,
        patchComparison: compareMatchupPatches(selected, chosen)
      }
    }
    const memo = this._widenMemo.get(key)
    if (!params.force && memo && memo.expiresAt > Date.now()) {
      return Promise.resolve(memo.value ? labelled(memo.value) : selected)
    }
    let pending = this._widenInflight.get(key)
    if (!pending) {
      pending = this._walkMatchupLadder(params, requestedVersion, selected, key).finally(() => {
        this._widenInflight.delete(key)
      })
      this._widenInflight.set(key, pending)
    }
    return pending.then((result) => (result.population ? labelled(result) : selected))
  }

  private async _walkMatchupLadder(
    params: MatchupBuildParams,
    requestedVersion: string | null,
    selected: MatchupBuildResult,
    key: string
  ): Promise<MatchupBuildResult> {
    // 所选人群实际答的补丁；阶梯上的「上个补丁」以它为准，不会悄悄换成别的补丁。
    const currentVersion = selected.sourceVersion
    if (!currentVersion) return selected
    const reason: MatchupWidenReason = selected.targetVerified ? 'incomplete' : 'refused'
    let chosen: MatchupBuildResult | null = null
    /** 通过了校验却不够格（没凑齐六项，或场次不到下限）的各档，只进日志。 */
    const passedOver: string[] = []
    const deadline = createDeadline(
      MATCHUP_WIDEN_DEADLINE,
      `超过 ${MATCHUP_WIDEN_DEADLINE / 1000} 秒未答复`
    )
    for (const rung of matchupWideningLadder(params)) {
      let population: MatchupPopulation | null
      let result: MatchupBuildResult
      try {
        population = resolveMatchupLadderRung(
          rung,
          currentVersion,
          rung.patch === 'previous'
            ? await deadline.race(this._getPreviousMatchupPatch(rung.region, currentVersion))
            : null
        )
        if (!population) continue
        result = await deadline.race(
          this._getPopulationMatchupBuild(params, population, params.force === true)
        )
      } catch (error: any) {
        this._deps.logger.warn(
          `[MatchupBuild] 改看 region=${rung.region} tier=${rung.tier}（${rung.patch === 'same' ? '同补丁' : '上个补丁'}）时出错，本次不再往下试: my=${params.myChampionId} opp=${params.opponentChampionId} lane=${params.position}: ${error?.message ?? error}`
        )
        break
      }
      if (!result.targetVerified) continue
      // 半套构筑或样本太少的不拿来顶替：窗口会把其余区块清空，而自动写入仍用通用构筑。
      if (!isUsableWidenedBuild(result)) {
        passedOver.push(
          `region=${population.region} tier=${population.tier} version=${result.sourceVersion ?? '?'}（${result.parsedSections.length} 项，${result.meta?.play ?? '?'} 场）`
        )
        continue
      }
      chosen = {
        ...result,
        // 身份三项仍是请求的口径；数据实际属于哪个人群写在 population 里。
        region: params.region,
        tier: params.tier,
        version: requestedVersion,
        population: {
          region: population.region,
          tier: population.tier,
          version: result.sourceVersion
        },
        widenedBecause: reason
      }
      const comparison = compareMatchupPatches(selected, chosen)
      if (comparison) chosen.patchComparison = comparison
      break
    }
    deadline.clear()

    if (chosen?.population) {
      this._deps.logger.info(
        `[MatchupBuild] ${params.myChampionId} vs ${params.opponentChampionId}@${params.position} 所选人群 region=${params.region} tier=${params.tier} version=${currentVersion} ${reason === 'refused' ? '无已验证对位构筑' : `的对位构筑不全（${selected.parsedSections.length} 项）`}，改用 region=${chosen.population.region} tier=${chosen.population.tier} version=${chosen.population.version ?? '?'}: sections=[${chosen.parsedSections.join(', ')}]`
      )
    } else if (passedOver.length > 0) {
      this._deps.logger.info(
        `[MatchupBuild] ${params.myChampionId} vs ${params.opponentChampionId}@${params.position} 别的人群的答复不够格（需六项齐全且不少于 ${MATCHUP_WIDEN_MIN_GAMES} 场），仍按所选人群处理: ${passedOver.join('；')}`
      )
    }
    // 够格的结果和普通结果一样只用到它取回后 10 分钟；没有够格的（或半路出错）记 60 秒，
    // 期间不再重走阶梯，过后重新来过。
    const now = Date.now()
    const loadedAt = chosen ? Date.parse(chosen.updatedAt) : Number.NaN
    this._widenMemo.set(key, {
      expiresAt: chosen
        ? (Number.isFinite(loadedAt) ? Math.min(loadedAt, now) : now) + MATCHUP_CACHE_TTL
        : now + MATCHUP_REJECT_TTL,
      value: chosen,
      selected
    })
    if (this._widenMemo.size > MATCHUP_CACHE_LIMIT) {
      const oldest = this._widenMemo.keys().next().value
      if (oldest !== undefined) this._widenMemo.delete(oldest)
    }
    return chosen ?? selected
  }

  /** 某大区排位数据里紧挨着 current 的上个补丁（同赛季）；没有返回 null。版本列表记 10 分钟。 */
  private async _getPreviousMatchupPatch(region: string, current: string): Promise<string | null> {
    const cached = this._versionsCache.get(region)
    if (
      cached &&
      cached.expiresAt > Date.now() &&
      (cached.requested === current || cached.value.includes(current))
    ) {
      return previousMatchupPatch(cached.value, current)
    }
    let pending = this._versionsInflight.get(region)
    if (!pending) {
      pending = this._deps.opggApi
        .getVersions(this._toApiRegion(region), 'ranked')
        .then((response) => {
          const listed: unknown = response.data?.data
          // 坏条目占住原来的位置，不能删去后把隔了几版的两项拼成相邻。
          const versions = Array.isArray(listed)
            ? listed.map((item) => (typeof item === 'string' ? item : ''))
            : []
          // 空列表不是答复，不记；下次需要时再问。
          if (versions.some(Boolean)) {
            this._versionsCache.set(region, {
              // 版本列表有时比对位接口更新晚，不能把漏掉新版本的结果锁十分钟。
              expiresAt:
                Date.now() +
                (versions.includes(current) ? MATCHUP_VERSIONS_CACHE_TTL : MATCHUP_REJECT_TTL),
              value: versions,
              requested: current
            })
          }
          return versions
        })
        .finally(() => {
          this._versionsInflight.delete(region)
        })
      this._versionsInflight.set(region, pending)
    }
    return previousMatchupPatch(await pending, current)
  }

  /** 一个人群的实际取数与校验；并发合并与缓存读取在 _getPopulationMatchupBuild。 */
  private async _loadMatchupBuild(
    params: MatchupIdentity,
    population: RequestedMatchupPopulation,
    key: string
  ): Promise<MatchupBuildResult> {
    const requestedVersion = population.version
    const apiPosition = UNIFIED_TO_OPGG_POSITION[params.position]
    const commonOptions = {
      tier: this._toApiTier(population.tier),
      version: requestedVersion ?? undefined
    }
    // target 响应本身不回显目标 id；同口径取一份无 target 基线，防止服务端忽略参数却仍 200。
    const [response, genericResponse] = await Promise.all([
      this._deps.opggApi.getChampion(
        this._toApiRegion(population.region),
        'ranked',
        params.myChampionId,
        apiPosition,
        { ...commonOptions, targetChampion: params.opponentChampionId }
      ),
      this._deps.opggApi.getChampion(
        this._toApiRegion(population.region),
        'ranked',
        params.myChampionId,
        apiPosition,
        commonOptions
      )
    ])
    const data = response.data.data
    const genericData = genericResponse.data.data
    const sourceVersion = response.data.meta?.version || null
    if (data.summary.id !== params.myChampionId) {
      throw new Error(
        `OP.GG 返回英雄不匹配 (expected=${params.myChampionId}, actual=${data.summary.id})`
      )
    }
    this._assertRequestedVersion(requestedVersion, sourceVersion, '对位构筑')
    if (genericData.summary.id !== params.myChampionId) {
      throw new Error(
        `OP.GG 基线英雄不匹配 (expected=${params.myChampionId}, actual=${genericData.summary.id})`
      )
    }
    this._assertRequestedVersion(
      requestedVersion,
      genericResponse.data.meta?.version,
      '对位构筑基线'
    )
    const genericSourceVersion = genericResponse.data.meta?.version || null
    if (!sourceVersion || !genericSourceVersion || sourceVersion !== genericSourceVersion) {
      throw new Error(
        `OP.GG 对位与基线补丁不一致 (target=${sourceVersion ?? '?'}, baseline=${genericSourceVersion ?? '?'})`
      )
    }

    // 样本校验的全部规则在 matchup-build.ts；所选人群和放宽后的每一档人群走的都是这一处。
    const verification = verifyMatchupBuild(data, genericData, {
      opponentChampionId: params.opponentChampionId,
      apiPosition
    })
    const { parsedSections, targetVerified, unanchored } = verification

    if (targetVerified) {
      this._deps.logger.info(
        `[MatchupBuild] ${params.myChampionId} vs ${params.opponentChampionId}@${params.position} region=${population.region} tier=${population.tier} version=${sourceVersion ?? 'latest'}: sections=[${parsedSections.join(', ')}]${unanchored ? ` (冷门对位，无 counters 锚点，母体互证约 ${Math.round(unanchored.games)} 场)` : ''}`
      )
    }

    const result: MatchupBuildResult = {
      myChampionId: params.myChampionId,
      opponentChampionId: params.opponentChampionId,
      position: params.position,
      region: population.region,
      tier: population.tier,
      version: requestedVersion,
      sourceVersion,
      meta: verification.meta,
      overlay: verification.overlay as unknown as Record<string, unknown> | null,
      parsedSections,
      targetVerified,
      updatedAt: new Date().toISOString()
    }
    const now = Date.now()
    if (targetVerified) {
      this._matchupCache.set(key, { expiresAt: now + MATCHUP_CACHE_TTL, value: result })
    } else {
      // 拒绝只记 MATCHUP_REJECT_TTL：期间同一请求原样返回、不再打外网；过后重新取，
      // 免得第三方短暂异常把诚实回退固定十分钟。日志同一 key 每分钟至多一条（强制刷新也不重复）。
      const lastLoggedAt = this._matchupCache.get(key)?.rejectLoggedAt
      const logNow = lastLoggedAt === undefined || now - lastLoggedAt >= MATCHUP_REJECT_TTL
      if (logNow) {
        // 猜错对位时这是预期内的回退，不是故障；带上口径和实际估计，便于区分“没样本”与“target 被忽略”。
        const games = (value: number | null | undefined) =>
          value == null ? '无' : String(Math.round(value))
        this._deps.logger.info(
          `[MatchupBuild] 拒绝未验证对位数据（counters 锚点不可比、不足两区与通用 cohort 显著分离，或冷门对位估计场次超过 counters 榜最少的一项）: my=${params.myChampionId} opp=${params.opponentChampionId} lane=${params.position} region=${population.region} tier=${population.tier} version=${sourceVersion ?? 'latest'} games=${games(verification.targetAnchor?.play)} baselineGames=${games(verification.baselineAnchor?.play)} estimate=${games(estimateBuildSampleGames(data))} baselineEstimate=${games(estimateBuildSampleGames(genericData))} listedMin=${games(smallestListedCounterGames(verification.baselineCounters))}`
        )
      }
      this._matchupCache.set(key, {
        expiresAt: now + MATCHUP_REJECT_TTL,
        value: result,
        rejectLoggedAt: logNow ? now : lastLoggedAt
      })
    }
    if (this._matchupCache.size > MATCHUP_CACHE_LIMIT) {
      const oldest = this._matchupCache.keys().next().value
      if (oldest !== undefined) {
        this._matchupCache.delete(oldest)
      }
    }
    return result
  }
}
