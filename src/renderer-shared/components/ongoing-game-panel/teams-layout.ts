/**
 * [lolps] 对局页里两队式、每队一排时，装着队伍卡片的那块区域有多高（2026-12-29）。
 *
 * 原来的算法是：区域至少 500 像素，只有一队时（选人阶段）这一队只占上半边，下半边留空。上面再
 * 压一块三百多像素的选人助手，队友的卡片就只剩两百来像素高，战绩几乎看不到，窗口下半截却是
 * 空的。现在只有一队时这一队用满整个区域：卡片的高度就是窗口里剩下的全部高度。
 *
 * 两队都在时和原来一样：各占一半，区域至少 500、至多 1200 像素。
 */
export const TEAMS_MIN_HEIGHT = 500
export const TEAMS_MAX_HEIGHT = 1200
/** One team alone: its cards never need to be squeezed below this, nor stretched past that. */
export const SINGLE_TEAM_MIN_HEIGHT = 380
export const SINGLE_TEAM_MAX_HEIGHT = 720

export function teamsContainerSize(contentHeight: number, aboveHeight: number, teams: number) {
  const single = teams === 1
  const min = single ? SINGLE_TEAM_MIN_HEIGHT : TEAMS_MIN_HEIGHT
  const max = single ? SINGLE_TEAM_MAX_HEIGHT : TEAMS_MAX_HEIGHT
  const free = Math.max(0, contentHeight - Math.max(0, aboveHeight))
  return {
    height: Math.max(min, free) + 'px',
    maxHeight: max + 'px',
    minHeight: min + 'px'
  }
}
