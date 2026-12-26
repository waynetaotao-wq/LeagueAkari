/**
 * [lolps] 对位构筑的人群阶梯。
 *
 * 自动配置只写「六项齐全」的对位构筑（召唤师技能、符文、出门装、鞋、核心装、后续装备），不写
 * 半套。用户选的人群（默认韩国 · 翡翠以上）在两种情况下给不出这样的构筑：
 *   - 样本不足（refused）：偏门分路和冷门对位一个补丁只有三五场，通不过样本校验；
 *   - 数据不全（incomplete）：通过了校验，但只有符文、鞋、核心装这几项。补丁进行中时这是常态
 *     （见下面的实测），以前这种时候自动配置实际写的都是通用构筑。
 * 这里规定这两种情况下按什么顺序改看别的人群。每一档仍要通过与所选人群完全相同的校验
 * （matchup-build.ts 的 verifyMatchupBuild），一次结果只取一个人群，不同人群的区块不拼接。
 *
 * 阶梯两档，先看用户自己选的人群，段位始终不变：
 *   1. 所选大区 · 所选段位 · 上个补丁；
 *   2. 全球 · 所选段位 · 上个补丁（所选大区已经是全球时与第一档相同，只有一档）。
 *
 * 别的人群的答复要「值得拿出来」才用（isUsableWidenedBuild）：六项齐全，且对位场次不少于
 * MATCHUP_WIDEN_MIN_GAMES。只通过了几项的半套不用——窗口会把其余区块清空，而自动写入用的仍是通用
 * 构筑，界面和客户端就对不上了。按顺序走，先遇到够格的那一档就用它；没有够格的，结果就是所选人群
 * 自己的答复，与没有放宽时完全一样。
 *
 * 2026-12-24 用公开接口实测（OP.GG 排位，当前补丁 16.24，上个补丁 16.23；所选人群取韩国翡翠以上、
 * 北美翡翠以上、韩国大师以上；每组人群两个集合：80 组偏门 / 冷门对位〔大师以上 30 组〕，和 60 组
 * 常见对位〔上、中、下三路各取场次最多的两个英雄，各对该英雄最常遇到的 10 个对手〕，共 370 组）：
 *   - 所选人群自己在当前补丁：六项齐全 1 组，数据不全 335 组，样本不足 34 组。补丁进行中时来源的
 *     对位数据里召唤师技能、技能加点、出门装几个区块只统计了很小一部分对局（全球翡翠以上约为符文
 *     区块的 3%）。
 *   - 「全球 · 所选段位 · 同补丁」一组齐全的都没有（0 / 369），所以阶梯里没有这一档——以后来源
 *     在补丁进行中补全了这些区块，在 matchupWideningLadder 里加回一行即可（patch: 'same' 仍受支持）。
 *   - 按上面两档：自动配置能用上对位构筑的从 1 组变成 355 组（常见对位 180 / 180，偏门对位
 *     175 / 190）；其中第一档供给 277 组，第二档 77 组。
 *
 * 没有「更宽段位」的档：段位按用户选的来。
 */
import type {
  MatchupBuildResult,
  MatchupChoice,
  MatchupChoiceChange,
  MatchupPatchComparison,
  MatchupPopulation
} from '@shared/types/counter-intel'

import { isCompleteMatchupLoadout } from './matchup-build'

/** 第二档改看的大区：全球。 */
export const MATCHUP_WIDEN_REGION = 'global'

/**
 * 别的人群的对位构筑至少要有这么多场才用。定这个数时的实测（三组所选人群共 34 组样本不足的对位，
 * 看全球同段位）：六项齐全的答复有 28 组；要求 20 场剩 22 组，30 场剩 21 组，50 场只剩 9 组——
 * 样本集中在 30～70 场，19 场与 28 场之间是空档。取 30：比 20 只少 1 组，再高就把大半都挡掉了。
 */
export const MATCHUP_WIDEN_MIN_GAMES = 30

// last_items 是持有汇总，不能从排在第一位的装备推断购买顺序。
const COMPARABLE_CHOICES: MatchupChoice[] = [
  'runes',
  'boots',
  'core_items',
  'summoner_spells',
  'starter_items'
]

/** 仅在第一行有足够选择场次、确实排第一且无并列时对照。符文只比较基石和副系。 */
function leadingChoice(
  build: MatchupBuildResult,
  section: MatchupChoice
): MatchupChoiceChange | null {
  if (!build.parsedSections.includes(section)) return null
  const rows = build.overlay?.[section]
  if (!Array.isArray(rows)) return null
  const first = rows[0]
  if (
    !Number.isSafeInteger(first?.play) ||
    first.play < MATCHUP_WIDEN_MIN_GAMES ||
    !Number.isFinite(first.pick_rate) ||
    first.pick_rate <= 0 ||
    first.pick_rate > 1
  )
    return null
  let runnerUpRate: number | undefined
  for (const row of rows.slice(1)) {
    if (
      !Number.isFinite(row?.pick_rate) ||
      row.play >= first.play ||
      row.pick_rate >= first.pick_rate
    )
      return null
    runnerUpRate = Math.max(runnerUpRate ?? 0, row.pick_rate)
  }
  let ids: number[]
  if (section === 'runes') {
    // rune_pages 的统计是同一基石与副系的合计，runes 的细分页没有这个口径。
    if (!first.is_group_total || first.id !== first.primary_rune_ids?.[0]) return null
    ids = [first.id, first.secondary_page_id]
  } else {
    if (!Array.isArray(first.ids) || first.ids.length === 0) return null
    ids = [...first.ids]
    // 核心装保留出装顺序。D/F 对调、出门装换格不算变化，重复消耗品仍按件数区分。
    if (section !== 'core_items') ids.sort((a, b) => a - b)
  }
  return { section, ids, pickRate: first.pick_rate, runnerUpRate }
}

/** 两版先各自通过原有的对位与区块校验。对照结果不参与选档或写入，也不混用两版数据。 */
export function compareMatchupPatches(
  selected: MatchupBuildResult,
  chosen: MatchupBuildResult
): MatchupPatchComparison | undefined {
  const version = selected.sourceVersion
  const previous = chosen.population
  if (
    !selected.targetVerified ||
    !chosen.targetVerified ||
    !version ||
    !previous?.version ||
    previousPatchNumber(version) !== previous.version ||
    chosen.sourceVersion !== previous.version ||
    selected.myChampionId !== chosen.myChampionId ||
    selected.opponentChampionId !== chosen.opponentChampionId ||
    selected.position !== chosen.position ||
    (selected.region || MATCHUP_WIDEN_REGION) !== previous.region ||
    selected.tier !== previous.tier ||
    (selected.meta?.play ?? 0) < MATCHUP_WIDEN_MIN_GAMES ||
    (chosen.meta?.play ?? 0) < MATCHUP_WIDEN_MIN_GAMES
  )
    return undefined
  const comparison: MatchupPatchComparison = { version, same: [], changed: [] }
  for (const section of COMPARABLE_CHOICES) {
    const before = leadingChoice(chosen, section)
    const now = leadingChoice(selected, section)
    if (!before || !now) continue
    if (before.ids.join(',') === now.ids.join(',')) comparison.same.push(section)
    else comparison.changed.push(now)
  }
  return comparison.same.length || comparison.changed.length ? comparison : undefined
}

/** 别的人群的一份答复够不够格顶替所选人群：通过校验、六项齐全、对位场次不少于下限。 */
export function isUsableWidenedBuild(result: {
  targetVerified: boolean
  overlay: unknown
  parsedSections: readonly string[]
  meta: { play: number } | null
}): boolean {
  return (
    result.targetVerified &&
    !!result.overlay &&
    isCompleteMatchupLoadout(result.parsedSections) &&
    (result.meta?.play ?? 0) >= MATCHUP_WIDEN_MIN_GAMES
  )
}

/**
 * 一组对位最多再试这么多档。每档两次请求（带对手一次、基线一次），每个大区的版本列表各看一次
 * （10 分钟内复用）：一组对位的额外请求不超过 2 × 2 + 2 = 6 次，连同所选人群自己的 2 次最多 8 次。
 */
export const MATCHUP_WIDEN_MAX_RUNGS = 2

export interface MatchupLadderRung {
  region: string
  tier: string
  /** same：与所选人群同一补丁；previous：同赛季的上一个补丁（没有就跳过这一档）。 */
  patch: 'same' | 'previous'
}

/**
 * 所选人群对应的阶梯，按尝试顺序排列。所选大区已经是全球（或没填）时两档是同一个人群，只留一档；
 * 段位不是 OP.GG 的段位代号（空值或数字）时不放宽。
 */
export function matchupWideningLadder(selected: {
  region: string
  tier: string | number
}): MatchupLadderRung[] {
  if (typeof selected.tier !== 'string' || !selected.tier) return []
  const tier = selected.tier
  const ownRegion = selected.region || MATCHUP_WIDEN_REGION
  const rungs: MatchupLadderRung[] = [{ region: ownRegion, tier, patch: 'previous' }]
  if (ownRegion !== MATCHUP_WIDEN_REGION) {
    rungs.push({ region: MATCHUP_WIDEN_REGION, tier, patch: 'previous' })
  }
  return rungs.slice(0, MATCHUP_WIDEN_MAX_RUNGS)
}

/**
 * 必须既在列表里紧挨着、又是同赛季前一个补丁。缺档或乱序时不能把前两版甚至新版当成上一版。
 */
function previousPatchNumber(current: string): string | null {
  const match = /^(\d+)\.(\d+)$/.exec(current)
  if (!match || Number(match[2]) <= 1) return null
  return `${match[1]}.${Number(match[2]) - 1}`
}

export function previousMatchupPatch(versions: readonly unknown[], current: string): string | null {
  const index = versions.indexOf(current)
  const expected = previousPatchNumber(current)
  return index >= 0 && versions[index + 1] === expected ? expected : null
}

/** 阶梯上的一档落到具体补丁；previous 档没有可用的上个补丁时返回 null。 */
export function resolveMatchupLadderRung(
  rung: MatchupLadderRung,
  currentVersion: string,
  previousVersion: string | null
): MatchupPopulation | null {
  const version = rung.patch === 'same' ? currentVersion : previousVersion
  return version ? { region: rung.region, tier: rung.tier, version } : null
}
