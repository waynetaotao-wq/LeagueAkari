import type { DraftAdviceSummary } from '@shared/shards/draft-journal'

/**
 * [lolps] 精简条里一个候选英雄后面那句话的颜色（2026-12-30）。
 *
 * 以前只有「对位已定且胜率过半」是绿色，其余（包括「对位偏不利」）一律灰色，要读字才分得出
 * 好坏。现在：偏向我的绿色，偏向对面的红色，说不准的灰色。颜色只跟这句话本身说的是同一件事——
 *
 * - 对位已定：按这个候选对那个英雄的公开胜率，50% 及以上绿、以下红；
 * - 对位未定、有排名：按整体倾向，偏有利绿、偏不利红，均势和数据不足灰；
 * - 没有排名（数据不足，或还在计算）：灰，不拿一个没有依据的倾向去上色。
 */
export type DraftPickTone = 'good' | 'bad' | 'muted'

export function draftPickTone(
  pick: Pick<DraftAdviceSummary['picks'][number], 'versus' | 'ranked' | 'outlook'>
): DraftPickTone {
  if (pick.versus) return pick.versus.winRate >= 0.5 ? 'good' : 'bad'
  if (!pick.ranked) return 'muted'
  if (pick.outlook === 'favorable') return 'good'
  if (pick.outlook === 'unfavorable') return 'bad'
  return 'muted'
}
