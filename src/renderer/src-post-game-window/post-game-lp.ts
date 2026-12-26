import {
  RANK_LOG_QUEUE_IDS,
  type RankLogEntryDto,
  type RankLogQueueType,
  isApexTier
} from '@shared/shards/rank-log'
import { rankLogDay, summarizeRankLog } from '@shared/shards/rank-log/stats'

// [lolps] 赛后小结弹窗的胜点一行：这一局的涨跌、之后的段位、今天的净胜点和当前连胜连败。
// 全部来自上分日志；日志还没把这一局的胜点记上时先显示「结算中」。纯计算。

/** 弹窗打开后等上分日志这么久；还没等到就不再显示「结算中」（多半是这次变化没能认到这一局头上）。 */
export const POST_GAME_LP_PENDING_MAX_MS = 90_000
/** 连胜 / 连败至少这么多场才显示，一场不算「连」。 */
export const POST_GAME_LP_MIN_STREAK = 2

const TIER_ORDER = [
  'IRON',
  'BRONZE',
  'SILVER',
  'GOLD',
  'PLATINUM',
  'EMERALD',
  'DIAMOND',
  'MASTER',
  'GRANDMASTER',
  'CHALLENGER'
]
const DIVISION_ORDER = ['IV', 'III', 'II', 'I']

export type PostGameLp =
  /** The rank log has not tied a rank reading to this game yet. */
  | { state: 'pending' }
  | {
      state: 'known'
      /** null during placements and right after a starting point: the result without points. */
      lpDelta: number | null
      /** Rank after the game. */
      tier: string
      division: string
      leaguePoints: number
      isApex: boolean
      provisional: boolean
      /** The game moved the player to another division or tier. */
      move: 'promoted' | 'demoted' | null
      /** Net change of every reading today (the day starts at five in the morning); null when none is known. */
      todayNet: number | null
      streak: { win: boolean; length: number } | null
    }

/** The rank log queue of a game queue; null for everything that is not ranked Rift. */
export function postGameLpQueue(queueId: number | null | undefined): RankLogQueueType | null {
  return typeof queueId === 'number' ? (RANK_LOG_QUEUE_IDS[queueId] ?? null) : null
}

/** A step on the ladder for comparing two ranks; null when the tier is unknown. */
function rankStep(tier: string | null, division: string | null) {
  const tierIndex = TIER_ORDER.indexOf((tier ?? '').toUpperCase())
  if (tierIndex < 0) return null
  if (isApexTier(tier)) return tierIndex * DIVISION_ORDER.length
  const divisionIndex = DIVISION_ORDER.indexOf((division ?? '').toUpperCase())
  return divisionIndex < 0 ? null : tierIndex * DIVISION_ORDER.length + divisionIndex
}

/**
 * The LP line of one game out of the rank log of its queue.
 *
 * @param entries the logged-in account's rank log, any order; other queues are ignored
 * @param options.shownSince when the popup started showing this game
 * @returns null when there is nothing to show: a remake, or the log never got the change
 */
export function buildPostGameLp(
  entries: readonly RankLogEntryDto[],
  options: {
    gameId: number
    win?: boolean
    queueType: RankLogQueueType
    now: number
    shownSince: number
    /** Minutes east of UTC; the machine's own zone when omitted. */
    timezoneOffsetMinutes?: number
  }
): PostGameLp | null {
  const own = entries.filter((entry) => entry.queueType === options.queueType)
  const game = own.find((entry) => entry.kind === 'game' && entry.gameId === options.gameId)
  // 重开不动胜点。
  if (game?.remake) return null
  if (
    !game ||
    (options.win !== undefined && game.win !== options.win) ||
    game.observedAt === null ||
    game.tier === null ||
    game.leaguePoints === null
  ) {
    return options.now - options.shownSince <= POST_GAME_LP_PENDING_MAX_MS
      ? { state: 'pending' }
      : null
  }

  const observedAt = game.observedAt
  const before = own
    .filter(
      (entry) =>
        entry.id !== game.id &&
        entry.observedAt !== null &&
        (entry.observedAt < observedAt || (entry.observedAt === observedAt && entry.id < game.id))
    )
    .sort((a, b) => b.observedAt! - a.observedAt! || b.id - a.id)[0]
  const provisional = game.provisional === true
  const step = rankStep(game.tier, game.division)
  const stepBefore =
    before && before.provisional !== true ? rankStep(before.tier, before.division) : null
  const summary = summarizeRankLog(own, {
    queueType: options.queueType,
    now: options.now,
    timezoneOffsetMinutes: options.timezoneOffsetMinutes
  })
  const today = rankLogDay(options.now, options.timezoneOffsetMinutes)

  return {
    state: 'known',
    lpDelta: game.lpDelta,
    tier: game.tier.toUpperCase(),
    division: (game.division ?? '').toUpperCase(),
    leaguePoints: game.leaguePoints,
    isApex: isApexTier(game.tier),
    provisional,
    move:
      provisional || step === null || stepBefore === null || step === stepBefore
        ? null
        : step > stepBefore
          ? 'promoted'
          : 'demoted',
    todayNet: summary.days.find((day) => day.day === today)?.net ?? null,
    streak:
      summary.streak && summary.streak.length >= POST_GAME_LP_MIN_STREAK ? summary.streak : null
  }
}
