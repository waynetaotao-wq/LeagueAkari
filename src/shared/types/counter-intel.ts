import type { LaneName } from '@shared/utils/lane-assignment'

// 对位克制助手（Counter Intel）主进程 ↔ 渲染端共享类型

export interface CounterIntelParams {
  /** 敌方对位英雄 id */
  championId: number
  /** 我方分路（统一命名） */
  position: LaneName
  /** OP.GG 区服（'global' | 'kr' | ...） */
  region: string
  /** OP.GG 段位筛选（'all' | 'emerald_plus' | ... 或数字） */
  tier: string | number
  /** 当前筛选补丁；null 表示 OP.GG 最新补丁。 */
  version: string | null
  /** 用户主动刷新时绕过 8 分钟缓存。 */
  force?: boolean
}

export interface CounterIntelRow {
  /** 我方候选英雄 id */
  championId: number
  /** 该对位的样本场次 */
  games: number
  /** 候选英雄打「对位英雄」的胜率（0~1） */
  myWinRate: number
  /** 候选英雄单杀「对位英雄」的比率（0~1）；抓取失败为 null */
  laneKillRate: number | null
  /** 「对位英雄」单杀候选英雄的比率（0~1）；抓取失败为 null */
  enemyLaneKillRate: number | null
}

export interface CounterIntelResult {
  championId: number
  position: LaneName
  region: string
  tier: string | number
  /** 本次胜率与单杀率共同绑定的补丁。 */
  version: string | null
  /** JSON 实际补丁，网页单杀率必须与其一致。 */
  sourceVersion?: string | null
  updatedAt: string
  /** 单杀率通道整体是否可用（网页改版导致全部解析失败时为 false） */
  laneKillAvailable: boolean
  rows: CounterIntelRow[]
}

/** 英雄 id → 分路 → 出场占比（0~1），用于全队分路指派推断 */
export type RolePriors = Record<number, Partial<Record<LaneName, number>>>

/* ================= [lolps] Bz 对线攻略 ================= */

export interface BzGuideParams {
  /** 敌方对位英雄 id */
  opponentChampionId: number
  /** 是否解析核心装备；纯文字消费者同时关闭 includeImages 才跳过资源库请求。 */
  includeCoreItems?: boolean
  /** false 仅取 CSV 文字；默认同时读取在线图片。 */
  includeImages?: boolean
  force?: boolean
}

export type BzImageIssueCode =
  | 'source-unavailable'
  | 'unknown-image'
  | 'ambiguous-position'
  | 'overlapping-images'
  | 'missing-spells'
  | 'missing-starter'
  | 'ambiguous-spells'
  | 'ambiguous-starter'
  | 'catalog-unavailable'
  | 'unavailable-in-patch'

export interface BzImageIssue {
  code: BzImageIssueCode
  field: 'spells' | 'starter' | 'both'
}

/** 同一份在线工作簿中的图片识别结果；缺失/冲突字段不生成推荐。 */
export interface BzImageLoadout {
  status: 'ready' | 'partial' | 'unavailable'
  spellIds?: [number, number]
  starterItemId?: number
  /** 已核对这些 id 的 Data Dragon 补丁。 */
  catalogVersion?: string
  /** 内容摘要覆盖图像及其实际位置，不能用导出时会变化的 imageN 文件名。 */
  fingerprint?: string
  issues: BzImageIssue[]
  /** 经解码验证并缩小的源图预览，供查看未知/冲突图标；禁止外部 URL。 */
  previews?: string[]
}

export interface BzMatchupRow {
  /** 表内英雄英文名（原文） */
  champion: string
  rune: string
  difficulty: string
  coreBuild: string
  summary: string
  sourceFormat?: 'xlsx' | 'csv'
  sourceSheet?: string
  sourceRow?: number
  imageLoadout?: BzImageLoadout
  /** 自动展示的已识别记录；仅供阅读，不能参与构筑或自动写入。 */
  imageReference?: {
    loadout: BzImageLoadout
    fetchedAt: number
    sourceSheet?: string
    sourceRow?: number
    reason: 'refreshing' | 'source-unavailable' | 'catalog-unavailable'
  }
  /** 后台正在刷新工作簿；完成后通过 bz-guide-updated 事件通知消费者。 */
  refreshing?: boolean
  /** 成功读取表格的时间；不是作者最后编辑时间。 */
  fetchedAt?: number
  stale?: boolean
  itemCatalogStale?: boolean
  unresolvedItems?: string[]
  /** 兼容旧消费者：单条核心装方案 */
  coreItemIds?: number[]
  /** 核心装的并列方案（例如「星蚀/亵渎九头蛇 → ...」） */
  coreItemBuilds?: number[][]
  /** Bz 推荐基石 perkId；无法识别为 null */
  keystonePerkId: number | null
}

export type BzGuideUnavailableReason =
  'invalid-opponent' | 'slug-unavailable' | 'source-unavailable' | 'not-found'

export interface BzGuideResult {
  found: boolean
  row: BzMatchupRow | null
  reason?: BzGuideUnavailableReason
}

/* ================= [lolps] 对位构筑（Matchup Build v3） ================= */

/**
 * 自动写入客户端要求齐全的六个对位区块（技能加点不写进客户端，不在其列）。主进程用它判断
 * 所选人群自己的构筑、以及别的人群的构筑是否「完整」，窗口用它决定能否自动写入，两边必须是
 * 同一张表。
 */
export const MATCHUP_LOADOUT_SECTIONS = [
  'summoner_spells',
  'runes',
  'starter_items',
  'boots',
  'core_items',
  'last_items'
] as const

/** 一份对位统计所属的人群：大区、段位档和补丁。一次结果只属于一个人群。 */
export interface MatchupPopulation {
  region: string
  tier: string
  /** 这份数据实际所在的补丁。 */
  version: string | null
}

/**
 * 所选人群自己的答复为什么没用上：`refused` 没有通过校验的样本；`incomplete` 通过了校验，但凑不齐
 * 自动配置要的六项（MATCHUP_LOADOUT_SECTIONS）。
 */
export type MatchupWidenReason = 'refused' | 'incomplete'

/** 两版各自通过对位样本校验的热门选择。只比较选择，不比较胜率或推断强弱。 */
export type MatchupChoice = 'runes' | 'boots' | 'core_items' | 'summoner_spells' | 'starter_items'

export interface MatchupChoiceChange {
  section: MatchupChoice
  /** 所选补丁的热门组合。符文只标基石和副系，不推断整页。 */
  ids: number[]
  pickRate: number
  runnerUpRate?: number
}

export interface MatchupPatchComparison {
  /** 所选人群实际返回的补丁（请求 latest 时也写出版本号）。 */
  version: string
  same: MatchupChoice[]
  changed: MatchupChoiceChange[]
}

export interface MatchupBuildParams {
  /** 我的英雄 id */
  myChampionId: number
  /** 对位（敌方）英雄 id */
  opponentChampionId: number
  position: LaneName
  region: string
  tier: string | number
  /** 当前筛选补丁；null 表示 OP.GG 最新补丁。 */
  version: string | null
  /** 手动刷新时绕过 10 分钟缓存。 */
  force?: boolean
  /**
   * 所选人群拿不到能直接交给自动配置的对位构筑（没有已验证的样本，或通过了校验但六项不全）时，
   * 允许按固定顺序改用别的人群（见主进程 matchup-population.ts）。只有会把实际人群标出来的调用方
   * 才能打开；不传则只答所选人群，一个多余的请求都不发。
   */
  widen?: boolean
}

export interface MatchupBuildResult {
  myChampionId: number
  opponentChampionId: number
  position: LaneName
  region: string
  tier: string | number
  /** 请求绑定的补丁；用于渲染层拒绝异步旧结果。 */
  version: string | null
  /** OP.GG 实际返回的补丁；指定历史版本时必须与请求一致。放宽到上个补丁时是那个补丁。 */
  sourceVersion: string | null
  /**
   * 只在这份数据不是来自所请求的人群时出现：meta、overlay、parsedSections 全部属于这里写的
   * 人群（region / tier / version 三个字段仍是请求的口径，供调用方核对身份）。
   */
  population?: MatchupPopulation
  /** 与 population 同时出现：所选人群自己的答复为什么没用上。 */
  widenedBecause?: MatchupWidenReason
  /** 仅供界面提示。两版同地区、段位、对位且可比较时才有，不向旧构筑补入所选补丁的行。 */
  patchComparison?: MatchupPatchComparison
  /** 对位元信息（官方接口 counters 字段：play=对局数, win=我的胜场） */
  meta: { play: number; win: number } | null
  /**
   * 官方形状 data 子集（键名与 OP.GG 官方接口一致：
   * runes / summoner_spells / skill_masteries / starter_items / boots /
   * core_items / last_items）。缺失区块显式为空数组，避免通用数据混入。
   */
  overlay: Record<string, unknown> | null
  /** 有真实对位样本的区块键名（真机排障用） */
  parsedSections: string[]
  /** 已通过英雄、补丁和样本规模校验；false 时 overlay 必为 null。 */
  targetVerified: boolean
  updatedAt: string
}
