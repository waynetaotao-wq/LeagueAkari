import type { LaneName } from '@shared/utils/lane-assignment'
import type { AxiosInstance } from 'axios'

import { isWebRecord, readOpggFlightRoots, walkOpggObjects } from './opgg-web-data'

/**
 * 对位克制助手 —— OP.GG 网页数据通道（纯逻辑模块）
 *
 * 整体胜率走官方 JSON 接口（见 counter-intel.ts），与原版软件同级稳定；
 * 本文件只负责「单杀率（Lane kill rate）」：该数据 OP.GG 仅在网页端提供
 * （官方接口中不存在，2026-08-26 已逐一核实），因此这里抓取
 * https://op.gg/lol/champions/{slug}/counters/{pos}?target_champion={opp}
 * 的 RSC 增量响应并做多策略解析。
 *
 * ⚠ 站点改版防护（三层）：
 *   1. 多解析策略互为备份（RSC 结构锚定 → 渲染 HTML 结构 → 放弃该条）
 *   2. 全部可变点集中在下方「可调区」，改版后只需调整此处
 *   3. 全部解析失败时优雅降级：单杀列显示"暂不可用"，胜率列不受影响
 */

// ==================================================================
// ======================== 可调区（集中配置） ========================
// ==================================================================

export const OPGG_WEB_BASE = 'https://op.gg'

/** Riot 官方 Data Dragon（英雄 id ↔ 英文名/别名映射来源，稳定公开） */
export const DDRAGON_VERSIONS_URL = 'https://ddragon.leagueoflegends.com/api/versions.json'
export const ddragonChampionUrl = (version: string) =>
  `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/champion.json`

/** 统一分路名 → OP.GG 网页路径段 */
export const POSITION_TO_WEB_SEGMENT: Readonly<Record<LaneName, string>> = {
  top: 'top',
  jungle: 'jungle',
  middle: 'mid',
  bottom: 'adc',
  utility: 'support'
}

/** 名称规整后仍与 OP.GG slug 不一致的特例（key 为规整结果） */
export const SLUG_OVERRIDES: Readonly<Record<string, string>> = {
  nunuwillump: 'nunu',
  renataglasc: 'renata',
  monkeyking: 'wukong'
}

/** 单杀率标签候选（请求固定带 Accept-Language: en，首项即命中；保留扩展位以防站点改动） */
export const LANE_KILL_LABELS: readonly string[] = ['Lane kill rate']

/** 单杀率抓取覆盖的候选对手数量上限（按样本场次取前 N） */
export const LANE_KILL_TARGET_COUNT = 16

/** 单杀率抓取并发数 */
export const LANE_KILL_CONCURRENCY = 5

/** 连续这么多次网络失败就不再抓其余对手（站点不通时不必把剩下的逐个试完） */
export const LANE_KILL_MAX_CONSECUTIVE_FAILURES = 3

/** 抓取网页时使用的请求头 */
export const WEB_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  RSC: '1',
  Accept: 'text/x-component,text/html;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
}

// ==================================================================
// ========================== 工具与映射 =============================
// ==================================================================

/** 英雄英文名 → OP.GG slug：小写并去掉非字母数字，再套用特例表 */
export function toOpggSlug(englishName: string): string {
  const normalized = englishName.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SLUG_OVERRIDES[normalized] ?? normalized
}

/** 段位筛选 → 网页 tier 参数（字符串透传；数字就近折算） */
export function toWebTier(tier: string | number | undefined): string {
  if (tier === undefined || tier === null || tier === '') return 'emerald_plus'
  if (typeof tier === 'number') {
    if (tier >= 3) return 'diamond_plus'
    if (tier <= 1) return 'all'
    return 'emerald_plus'
  }
  return tier
}

/** 区服 → 网页 region 参数（同名透传，空值回退 global） */
export function toWebRegion(region: string | undefined): string {
  return region && region.length > 0 ? region : 'global'
}

export function buildCounterPageUrl(args: {
  slug: string
  position: LaneName
  region: string
  tier: string | number
  patch?: string | null
  targetSlug?: string
}): string {
  const segment = POSITION_TO_WEB_SEGMENT[args.position]
  const params = new URLSearchParams()
  params.set('region', toWebRegion(args.region))
  params.set('tier', toWebTier(args.tier))
  if (args.patch?.trim()) {
    params.set('patch', args.patch.trim())
  }
  if (args.targetSlug) {
    params.set('target_champion', args.targetSlug)
  }
  return `${OPGG_WEB_BASE}/lol/champions/${args.slug}/counters/${segment}?${params.toString()}`
}

/** RSC 响应本身是明文引号；嵌在整页 HTML 的 script 里则被 JS 字符串转义。统一还原后再解析。 */
export function normalizeFlightText(text: string): string {
  return text.replace(/\\"/g, '"')
}

// ==================================================================
// ======================= 解析策略（多层兜底） =======================
// ==================================================================

export interface FlightCounterEntry {
  name: string
  slug: string
  play: number
  win: number
  /** 页面口径：基准英雄对该对手的胜率（百分数） */
  winRatePercent: number
}

/**
 * 从 flight 数据中提取克制表条目（{"play":..,"win":..,"win_rate":..,"champion":{"name":..,"key":..}}）。
 * 用途：① 兜底校验 slug 映射；② 官方接口异常时的胜率备胎。
 */
export function parseFlightCounters(rawText: string): FlightCounterEntry[] {
  const text = normalizeFlightText(rawText)
  const out: FlightCounterEntry[] = []
  const re =
    /\{"play":(\d+),"win":(\d+),"win_rate":([0-9.]+),"champion":\{[^{}]*?"name":"([^"]+)","key":"([a-z0-9]+)"\}\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    out.push({
      play: Number(m[1]),
      win: Number(m[2]),
      winRatePercent: Number(m[3]),
      name: m[4],
      slug: m[5]
    })
  }
  return out
}

export interface LaneKillPair {
  /** 左值：页面基准英雄（敌方对位）的单杀率（百分数） */
  leftPercent: number
  /** 右值：target_champion（我方候选）的单杀率（百分数） */
  rightPercent: number
}

function validatePair(left: number, right: number): LaneKillPair | null {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return null
  if (left < 0 || right < 0 || left > 100 || right > 100) return null
  const sum = left + right
  if (sum < 98.5 || sum > 101.5) return null
  return { leftPercent: left, rightPercent: right }
}

/** 命中给出数值对；未命中给出原因（写进日志，好区分站点改版、该对位没有数据和数值异常） */
type LaneKillRead = { pair: LaneKillPair } | { pair: null; miss: string }

const LANE_KILL_LABEL_MISSING = '页面没有单杀率标签'

/** RSC 序列化元素 ["$", type, key, { children: "文本" }] 的文本；其余形状返回 null */
function readElementText(value: unknown): string | null {
  if (!Array.isArray(value) || value[0] !== '$' || !isWebRecord(value[3])) return null
  const children = value[3].children
  return typeof children === 'string' ? children : null
}

/**
 * 策略一：在 RSC 记录里找到标签节点，只认与它同一行（同一个 children 数组）的两个百分数兄弟节点。
 * 这一行没有成对的数就算未命中，绝不到相邻行去找：相邻的胜率、参团率同样是两个加起来接近 100 的百分数。
 */
function readLaneKillFromFlight(roots: unknown[], label: string): LaneKillRead {
  const seen = { label: false }
  const percents = (siblings: unknown[]) =>
    siblings.flatMap((item) => {
      const match = /^(\d{1,3}(?:\.\d+)?)%$/.exec(readElementText(item) ?? '')
      return match ? [Number(match[1])] : []
    })
  const visit = (value: unknown): LaneKillRead | null => {
    if (Array.isArray(value)) {
      const labelIndex = value.findIndex((item) => readElementText(item) === label)
      if (labelIndex >= 0) {
        seen.label = true
        const left = percents(value.slice(0, labelIndex))
        const right = percents(value.slice(labelIndex + 1))
        if (left.length === 1 && right.length === 1) {
          const pair = validatePair(left[0], right[0])
          return pair
            ? { pair }
            : { pair: null, miss: `单杀率两侧之和不在 98.5–101.5（${left[0]}% + ${right[0]}%）` }
        }
      }
    }
    const children = Array.isArray(value) ? value : isWebRecord(value) ? Object.values(value) : []
    for (const child of children) {
      const read = visit(child)
      if (read) return read
    }
    return null
  }
  for (const root of roots) {
    const read = visit(root)
    if (read) return read
  }
  return {
    pair: null,
    miss: seen.label ? '单杀率一行没有成对的百分数' : LANE_KILL_LABEL_MISSING
  }
}

/** 策略二：整页 HTML 已渲染结构（label 两侧相邻 span） */
function parseLaneKillFromHtml(text: string, label: string): LaneKillPair | null {
  const re = new RegExp(
    '>(\\d{1,3}(?:\\.\\d+)?)%<\\/span><span[^>]*>' +
      label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
      '<\\/span><span[^>]*>(\\d{1,3}(?:\\.\\d+)?)%',
    'i'
  )
  const m = re.exec(text)
  if (!m) return null
  return validatePair(Number(m[1]), Number(m[2]))
}

/** 多标签 × 多策略；全部失败时带上原因（见到过标签的那一种优先） */
function readLaneKillPair(roots: unknown[], rawText: string): LaneKillRead {
  const text = normalizeFlightText(rawText)
  let missed: LaneKillRead = { pair: null, miss: LANE_KILL_LABEL_MISSING }
  for (const label of LANE_KILL_LABELS) {
    const fromFlight = readLaneKillFromFlight(roots, label)
    if (fromFlight.pair) return fromFlight
    const fromHtml = parseLaneKillFromHtml(text, label)
    if (fromHtml) return { pair: fromHtml }
    if (fromFlight.miss !== LANE_KILL_LABEL_MISSING) missed = fromFlight
  }
  return missed
}

/** 多标签 × 多策略解析单杀率对；全部失败返回 null（调用方按"该条不可用"处理） */
export function parseLaneKillPair(rawText: string): LaneKillPair | null {
  return readLaneKillPair(readOpggFlightRoots(rawText), rawText).pair
}

// ==================================================================
// ====================== Data Dragon 英雄映射 =======================
// ==================================================================

export interface ChampionSlugInfo {
  slug: string
  name: string
}

export async function fetchChampionSlugMap(
  web: AxiosInstance,
  signal?: AbortSignal
): Promise<Map<number, ChampionSlugInfo>> {
  const versionsRes = await web.get<string[]>(DDRAGON_VERSIONS_URL, { signal })
  const version = Array.isArray(versionsRes.data) ? versionsRes.data[0] : undefined
  if (!version) {
    throw new Error('Data Dragon versions 响应异常')
  }
  const champRes = await web.get<{ data: Record<string, { key: string; name: string }> }>(
    ddragonChampionUrl(version),
    { signal }
  )
  const map = new Map<number, ChampionSlugInfo>()
  const data = champRes.data?.data ?? {}
  for (const entry of Object.values(data)) {
    const id = Number(entry.key)
    if (!Number.isFinite(id)) continue
    map.set(id, { slug: toOpggSlug(entry.name), name: entry.name })
  }
  if (map.size === 0) {
    throw new Error('Data Dragon champion.json 响应异常')
  }
  return map
}

// ==================================================================
// ======================= 单杀率批量抓取 ============================
// ==================================================================

export interface LaneKillTarget {
  championId: number
  slug: string
}

export interface LaneKillFetchArgs {
  /** 敌方对位英雄的 slug（页面基准英雄） */
  baseSlug: string
  position: LaneName
  region: string
  tier: string | number
  /** 与胜率 JSON 相同的补丁；null 表示网页最新补丁。 */
  patch?: string | null
  targets: LaneKillTarget[]
  signal?: AbortSignal
  /** 每取完一条就回报一次；调用方到点不再等时，已回报的照样可用。 */
  onResult?: (
    championId: number,
    rates: { enemyPercent: number; minePercent: number } | null
  ) => void
  onWarn?: (message: string) => void
}

/** Bind the rendered statistics to the JSON scope, not just the requested URL. */
export function isCounterPageScope(
  raw: string,
  args: LaneKillFetchArgs,
  target: LaneKillTarget
): boolean {
  return findCounterPageMismatch(readOpggFlightRoots(raw), args, target) === null
}

/** What separates the page from the request, worded for the log; null when both scope and matchup hold. */
function findCounterPageMismatch(
  roots: unknown[],
  args: LaneKillFetchArgs,
  target: LaneKillTarget
): string | null {
  let matched = false
  let mismatched = false
  let reverseMatchup = false
  for (const root of roots)
    walkOpggObjects(root, (entry) => {
      if (entry.sub === 'ranked' && entry.detail === 'counters' && isWebRecord(entry.params)) {
        const p = entry.params
        // Every scope record has to agree with the request. Letting the last one decide made the
        // verdict depend on the order in which the page happens to list them.
        if (
          p.game_region === toWebRegion(args.region) &&
          p.game_tier === toWebTier(args.tier) &&
          p.game_patch_version === args.patch &&
          p.game_position === POSITION_TO_WEB_SEGMENT[args.position]
        )
          matched = true
        else mismatched = true
      }
      if (isWebRecord(entry.href) && isWebRecord(entry.href.query)) {
        const q = entry.href.query
        // Electron Session may return a localized page even for the canonical English URL.
        // Strip only its locale prefix; keep every matchup and statistics scope check below.
        const pathname =
          typeof entry.href.pathname === 'string'
            ? entry.href.pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/lol\/)/i, '')
            : ''
        if (
          pathname ===
            `/lol/champions/${target.slug}/counters/${POSITION_TO_WEB_SEGMENT[args.position]}` &&
          q.target_champion === args.baseSlug &&
          q.patch === args.patch &&
          q.region === toWebRegion(args.region) &&
          q.tier === toWebTier(args.tier)
        )
          reverseMatchup = true
      }
    })
  if (mismatched) return '页面统计口径（地区/段位/补丁/分路）与请求不同'
  if (!matched) return '页面没有统计口径记录'
  if (!reverseMatchup) return '页面没有指回本对位的链接'
  return null
}

/**
 * 并行抓取各候选对手的单杀率。
 * 返回：championId → { enemyPercent, minePercent } | null（该条没取到：解析未命中、抓取失败，
 * 或连续网络失败后不再抓取）。
 */
export async function fetchLaneKillRates(
  web: AxiosInstance,
  args: LaneKillFetchArgs
): Promise<Map<number, { enemyPercent: number; minePercent: number } | null>> {
  const results = new Map<number, { enemyPercent: number; minePercent: number } | null>()
  const queue = [...args.targets]
  let consecutiveFailures = 0
  const record = (
    championId: number,
    rates: { enemyPercent: number; minePercent: number } | null
  ) => {
    results.set(championId, rates)
    args.onResult?.(championId, rates)
  }

  const worker = async () => {
    for (;;) {
      const target = queue.shift()
      if (!target) return
      args.signal?.throwIfAborted()
      const url = buildCounterPageUrl({
        slug: args.baseSlug,
        position: args.position,
        region: args.region,
        tier: args.tier,
        patch: args.patch,
        targetSlug: target.slug
      })
      try {
        const res = await web.get<string>(url, {
          signal: args.signal,
          headers: { ...WEB_REQUEST_HEADERS },
          responseType: 'text',
          transformResponse: [(d: any) => d]
        })
        consecutiveFailures = 0
        const raw = String(res.data ?? '')
        const roots = readOpggFlightRoots(raw)
        const mismatch = findCounterPageMismatch(roots, args, target)
        const read: LaneKillRead = mismatch
          ? { pair: null, miss: mismatch }
          : readLaneKillPair(roots, raw)
        if (read.pair) {
          record(target.championId, {
            enemyPercent: read.pair.leftPercent,
            minePercent: read.pair.rightPercent
          })
        } else {
          record(target.championId, null)
          // 带上原因：口径不符、页面没有这一块（样本太少时整块不渲染）和数值异常要分得开。
          args.onWarn?.(`单杀率解析未命中 (target=${target.slug}): ${read.miss}`)
        }
      } catch (error: any) {
        if (args.signal?.aborted) {
          throw error
        }
        record(target.championId, null)
        args.onWarn?.(`单杀率抓取失败 (target=${target.slug}): ${error?.message ?? error}`)
        consecutiveFailures++
        if (consecutiveFailures >= LANE_KILL_MAX_CONSECUTIVE_FAILURES && queue.length > 0) {
          // 站点整体不通时不再把剩下的逐个试完；清空队列后其余 worker 也随之收工。
          const skipped = queue.splice(0)
          for (const rest of skipped) record(rest.championId, null)
          args.onWarn?.(
            `单杀率连续 ${LANE_KILL_MAX_CONSECUTIVE_FAILURES} 次抓取失败，其余 ${skipped.length} 个对手本次不再抓取`
          )
        }
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(LANE_KILL_CONCURRENCY, Math.max(1, args.targets.length)) },
    () => worker()
  )
  await Promise.all(workers)
  return results
}
