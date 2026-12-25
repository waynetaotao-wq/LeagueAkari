import {
  type ReviewBaselineRow,
  type ReviewBaselineScope,
  type ReviewMetricUnit,
  compareToReviewBaseline,
  selectReviewBaseline
} from '@renderer-shared/components/review-studio/baseline'
import type { ReviewDigestMetricKey } from '@renderer-shared/components/review-studio/match-digest'
import type { ReviewMatch } from '@renderer-shared/components/review-studio/types'

// [lolps] 赛后小结弹窗里「和你平时比」的一句话。
// 基线怎么选、每项要多少局、什么时候算「明显」，全部用复盘台个人基线模块（baseline.ts）自己的规则；
// 这里只做一件事：从它给出的各项对比里挑最突出的一项。

/**
 * 只在这些指标里挑：复盘台「与你平时的对比」列出的常用项（文案共用），去掉了
 * 「到 6 级相对对位」——它是两个时间之差，写成一句话容易读反。
 */
export const POST_GAME_BASELINE_KEYS: readonly ReviewDigestMetricKey[] = [
  'cs10',
  'csDiff10',
  'goldDiff10',
  'xpDiff10',
  'csDiff15',
  'goldDiff15',
  'csPerMinute',
  'goldPerMinute',
  'damagePerMinute',
  'damageShare',
  'killParticipation',
  'deaths',
  'soloDeaths',
  'deathsOutsideFights',
  'deadShare',
  'firstRecallAt',
  'firstCoreAt',
  'secondCoreAt',
  'visionPerMinute',
  'controlWardsBought',
  'wardsCleared',
  'fightsWon',
  'fightsDiedFirst',
  'epicCredited',
  'towersCredited',
  'enemyObjectivesAfterDeath'
]

/** 只和同英雄同位置的对局比（同对位是其中更窄的一档）；只有「同位置、不同英雄」的基线时不说话。 */
export const POST_GAME_BASELINE_SCOPES: readonly ReviewBaselineScope[] = ['matchup', 'champion']

export interface PostGameBaselineSentence {
  key: ReviewDigestMetricKey
  unit: ReviewMetricUnit
  value: number
  /** The player's usual value: the median of the baseline games. */
  usual: number
  /** `value - usual`; never 0. */
  difference: number
  /** Beyond more than nine in ten of at least twenty earlier games: the only case called 「明显」. */
  extreme: boolean
  /** Good, bad, or no judgement (fewer than ten games, or a metric without a direction). */
  tone: 'better' | 'worse' | 'neutral'
  scope: ReviewBaselineScope
  /** Earlier games that carry this metric. */
  samples: number
}

/**
 * The single most notable difference between this game and the player's usual numbers on the
 * same champion and position; null when there is no such baseline or nothing stands out.
 */
export function pickPostGameBaseline(
  match: ReviewMatch,
  archive: readonly ReviewMatch[]
): PostGameBaselineSentence | null {
  if (!match.digest) return null
  const baseline = selectReviewBaseline(match, archive)
  if (!baseline || !POST_GAME_BASELINE_SCOPES.includes(baseline.scope)) return null

  const order = (row: ReviewBaselineRow) => POST_GAME_BASELINE_KEYS.indexOf(row.key)
  const [row] = compareToReviewBaseline(match.digest, baseline)
    // 落在平时中间一半以内的不算差别。
    .filter((row) => order(row) >= 0 && row.band !== 'typical' && row.value !== row.median)
    .sort(
      (a, b) =>
        Number(b.extreme) - Number(a.extreme) ||
        Math.abs(b.deviation) - Math.abs(a.deviation) ||
        order(a) - order(b)
    )
  if (!row) return null

  return {
    key: row.key,
    unit: row.unit,
    value: row.value,
    usual: row.median,
    difference: row.value - row.median,
    extreme: row.extreme,
    tone: row.verdict === 'better' || row.verdict === 'worse' ? row.verdict : 'neutral',
    scope: baseline.scope,
    samples: row.samples
  }
}
