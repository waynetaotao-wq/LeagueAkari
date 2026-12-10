import type { OpggHttpApiAxiosHelper } from '@shared/http-api-axios-helper/opgg'
import type {
  BzGuideParams,
  BzGuideResult,
  CounterIntelParams,
  CounterIntelResult,
  CounterIntelRow,
  MatchupBuildParams,
  MatchupBuildResult,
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
  type UnanchoredMatchupEstimate,
  buildVerifiedMatchupOverlay,
  estimateBuildSampleGames,
  estimateUnanchoredMatchup,
  isPlausibleMatchupBuild,
  resolveComparableMatchupGames,
  smallestListedCounterGames
} from './matchup-build'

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

export class ChampionDataCounterIntel {
  private _slugCache: CacheEntry<Map<number, ChampionSlugInfo>> | null = null
  private _priorsCache = new Map<string, CacheEntry<RolePriors>>()
  private _intelCache = new Map<string, CacheEntry<CounterIntelResult>>()
  private _matchupCache = new Map<
    string,
    CacheEntry<MatchupBuildResult> & { rejectLoggedAt?: number }
  >()
  private _matchupInflight = new Map<string, Promise<MatchupBuildResult>>()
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
    const key = `${params.myChampionId}|${params.opponentChampionId}|${params.position}|${params.region}|${params.tier}|${requestedVersion ?? 'latest'}`
    const cached = this._matchupCache.get(key)
    if (!params.force && cached && cached.expiresAt > Date.now()) {
      return cached.value
    }
    // 同一口径同时来的请求共用一次外网往返（选人阶段会有几处同时问同一个对位）。
    let pending = this._matchupInflight.get(key)
    if (!pending) {
      pending = this._loadMatchupBuild(params, requestedVersion, key).finally(() => {
        this._matchupInflight.delete(key)
      })
      this._matchupInflight.set(key, pending)
    }
    return pending
  }

  /** 实际取数与校验；并发合并与缓存读取在 getMatchupBuild。 */
  private async _loadMatchupBuild(
    params: MatchupBuildParams,
    requestedVersion: string | null,
    key: string
  ): Promise<MatchupBuildResult> {
    const apiPosition = UNIFIED_TO_OPGG_POSITION[params.position]
    const commonOptions = {
      tier: this._toApiTier(params.tier),
      version: requestedVersion ?? undefined
    }
    // target 响应本身不回显目标 id；同口径取一份无 target 基线，防止服务端忽略参数却仍 200。
    const [response, genericResponse] = await Promise.all([
      this._deps.opggApi.getChampion(
        this._toApiRegion(params.region),
        'ranked',
        params.myChampionId,
        apiPosition,
        { ...commonOptions, targetChampion: params.opponentChampionId }
      ),
      this._deps.opggApi.getChampion(
        this._toApiRegion(params.region),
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

    const readCounters = (source: typeof data) => {
      const positionCounters = source.summary.positions?.find(
        (position) => position.name.toLowerCase() === apiPosition.toLowerCase()
      )?.counters
      return source.counters?.length ? source.counters : (positionCounters ?? [])
    }
    // counters[].win 始终是“被请求的基准英雄”胜场；这里基准就是我方英雄，不能取补。
    const readMatchupMeta = (source: typeof data): MatchupBuildResult['meta'] => {
      const hit = readCounters(source).find(
        (item) => item.champion_id === params.opponentChampionId
      )
      return hit && hit.play > 0 && hit.win >= 0 && hit.win <= hit.play
        ? { play: hit.play, win: hit.win }
        : null
    }
    const meta = readMatchupMeta(data)
    const genericMeta = readMatchupMeta(genericData)
    let matchupGames =
      meta && genericMeta ? resolveComparableMatchupGames(meta.play, genericMeta.play) : null

    // 对手不在两份 counters 里（OP.GG 只收前 60 个对手，冷门对位天然无锚点）：
    // 改用"区块母体互证"——各区母体彼此对齐且相对通用显著缩小，同样能证明 target 生效；
    // 估计场次还不能超过基线 counters 榜上最少的一项（榜外的对手不该比榜上的多）。
    let unanchored: UnanchoredMatchupEstimate | null = null
    if (!meta && !genericMeta) {
      unanchored = estimateUnanchoredMatchup(data, genericData, readCounters(genericData))
      if (unanchored) matchupGames = unanchored.games
    }

    let overlay: MatchupBuildResult['overlay'] = null
    let parsedSections: string[] = []
    let targetVerified = false
    if (matchupGames && isPlausibleMatchupBuild(data, matchupGames)) {
      const built = buildVerifiedMatchupOverlay(data, genericData, matchupGames)
      parsedSections = built.parsedSections
      targetVerified = parsedSections.length >= 2
      overlay = targetVerified ? (built.overlay as unknown as Record<string, unknown>) : null
    }

    if (targetVerified) {
      this._deps.logger.info(
        `[MatchupBuild] ${params.myChampionId} vs ${params.opponentChampionId}@${params.position} region=${params.region} tier=${params.tier} version=${sourceVersion ?? 'latest'}: sections=[${parsedSections.join(', ')}]${unanchored ? ` (冷门对位，无 counters 锚点，母体互证约 ${Math.round(unanchored.games)} 场)` : ''}`
      )
    }

    const result: MatchupBuildResult = {
      myChampionId: params.myChampionId,
      opponentChampionId: params.opponentChampionId,
      position: params.position,
      region: params.region,
      tier: params.tier,
      version: requestedVersion,
      sourceVersion,
      // 冷门对位无 counters 胜负时，用召唤师技能区块的汇总胜负作为对位元信息（同一母体的划分）
      meta: meta ?? (targetVerified ? (unanchored?.meta ?? null) : null),
      overlay,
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
          `[MatchupBuild] 拒绝未验证对位数据（counters 锚点不可比、不足两区与通用 cohort 显著分离，或冷门对位估计场次超过 counters 榜最少的一项）: my=${params.myChampionId} opp=${params.opponentChampionId} lane=${params.position} region=${params.region} tier=${params.tier} version=${sourceVersion ?? 'latest'} games=${games(meta?.play)} baselineGames=${games(genericMeta?.play)} estimate=${games(estimateBuildSampleGames(data))} baselineEstimate=${games(estimateBuildSampleGames(genericData))} listedMin=${games(smallestListedCounterGames(readCounters(genericData)))}`
        )
      }
      this._matchupCache.set(key, {
        expiresAt: now + MATCHUP_REJECT_TTL,
        value: result,
        rejectLoggedAt: logNow ? now : lastLoggedAt
      })
    }
    if (this._matchupCache.size > 40) {
      const oldest = this._matchupCache.keys().next().value
      if (oldest !== undefined) {
        this._matchupCache.delete(oldest)
      }
    }
    return result
  }
}
