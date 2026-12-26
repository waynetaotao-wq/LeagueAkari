import type { DraftRole } from '../ongoing-game/draft-history'

/** 本人本区复盘台归档的最小投影。不得经 IPC 返回账号、原始存档或时间线。 */
export interface DraftReviewGame {
  gameId: number
  queueId: 420 | 440
  role: DraftRole
  created: number
  /** 由开局毫秒时间与时长（秒）推算。 */
  endedAt: number
  own: number
  opponent: number
  won: boolean
  /** 本人相对同位置对手的 10 分钟经济差。缺少有效快照时为 null。 */
  gold10: number | null
  /** 还有另一份本人该局存档，可能缺失对位。合并时整局排除。 */
  disputed?: true
}
