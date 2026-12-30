/**
 * [lolps] 对位克制面板折叠时，标题行里那一句短状态（2026-12-30）。
 *
 * 以前折叠着也占三四行：一句被截断的长摘要、一行「自动判定：…（客户端分路） 敌方已选 1/5」、
 * 一两行橙色的人群说明。英雄数据窗口只有 688 像素高，这一块加上上面的筛选和绝活卡片，第一条
 * 真正的数据要到窗口三分之二的位置才出现。现在折叠时只留一行：
 *
 *   对位克制  客户端分路：九尾妖狐  [Bz 推荐已就绪]  [对位 599 场 · 48.4%]        展开
 *
 * - 第一句：对手是谁、怎么认定的（手动指定 / 客户端分路 / 按分路倾向推测的百分比）。
 * - Bz 标记：原摘要里 Bz 那半句的原话，Bz 的数据和判断都不在这里。
 * - 构筑标记：自动配置这时会不会用上对位构筑。用得上是绿色，带场次和胜率；用不上是琥珀色，
 *   写明原因，并且都以「自动配置暂用通用构筑」结尾。
 *
 * 没有认定出对手时（等待对面亮英雄、对局中）不压缩，返回原来的整句，下面的状态行也照旧。
 * 这里只决定「显示哪几个字」，不碰任何判定。
 */
export type CollapsedBuildTone = 'good' | 'warn' | 'muted'

/** What auto-config does instead, in the words the panel has always used. */
export const GENERAL_BUILD_NOTE = '自动配置暂用通用构筑'

export interface CollapsedBriefInput {
  /** The sentence the title row used to show (Bz state, build state ...). */
  summary: string
  /** The settled lane opponent of the champion select on screen, or null. */
  opponent: {
    name: string
    source: 'manual' | 'exact' | 'estimate'
    /** The lane tendency behind an estimate, 0..100. */
    percent: number
    /** An estimate too weak to hand to auto-config: shown as a first guess. */
    preview: boolean
  } | null
  /** `ready`: the Bz recommendation is in use. `record`: the last checked record is shown. */
  bz: 'ready' | 'record' | null
  build: 'complete' | 'incomplete' | 'none'
  /** How many of the build's sections the matchup data filled. */
  sections: { have: number; total: number }
  /** Games and wins of the matchup the build comes from, when known. */
  stats: { games: number; wins: number } | null
  /** The build is shown but did not pass the check against this client's data: not applied. */
  unchecked: boolean
  /** The matchup build's own status sentence, used when there is no build to describe. */
  status: string
}

export interface CollapsedBrief {
  /** True: the short form stands for the status row, which is then hidden while collapsed. */
  compact: boolean
  headline: string
  /** The headline is a first guess (amber, like the status row it stands for). */
  preview: boolean
  bz: string
  build: { tone: CollapsedBuildTone; text: string } | null
}

export function collapsedBrief(input: CollapsedBriefInput): CollapsedBrief {
  const { opponent } = input
  if (!opponent)
    return { compact: false, headline: input.summary, preview: false, bz: '', build: null }

  const tendency = opponent.percent < 1 ? '<1' : String(Math.round(opponent.percent))
  const guess = opponent.source === 'estimate' && opponent.preview
  const headline =
    opponent.source === 'manual'
      ? `手动指定：${opponent.name}`
      : opponent.source === 'exact'
        ? `客户端分路：${opponent.name}`
        : `${guess ? '初步推测' : '推测对位'}：${opponent.name}（${tendency}%）`

  return {
    compact: true,
    headline,
    preview: guess,
    bz: input.bz === 'ready' ? 'Bz 推荐已就绪' : input.bz === 'record' ? 'Bz 记录已自动展示' : '',
    build: buildMark(input, opponent.preview)
  }
}

function buildMark(input: CollapsedBriefInput, previewOnly: boolean): CollapsedBrief['build'] {
  // A first guess is only looked at: auto-config keeps the general build whatever was loaded.
  // The flag decides, not the wording of the headline: it is what auto-config itself goes by.
  if (previewOnly) return { tone: 'warn', text: GENERAL_BUILD_NOTE }
  if (input.build === 'none') return input.status ? { tone: 'muted', text: input.status } : null
  // Shown, but held back from auto-config (not checked yet, or the client lacks one of its ids).
  if (input.unchecked) return { tone: 'warn', text: `对位仅展示 · ${GENERAL_BUILD_NOTE}` }
  if (input.build === 'incomplete')
    return {
      tone: 'warn',
      text: `对位仅 ${input.sections.have}/${input.sections.total} 项 · ${GENERAL_BUILD_NOTE}`
    }
  const { stats } = input
  if (!stats || !(stats.games > 0)) return { tone: 'good', text: '对位构筑' }
  const rate = ((stats.wins / stats.games) * 100).toFixed(1)
  return { tone: 'good', text: `对位 ${stats.games} 场 · ${rate}%` }
}
