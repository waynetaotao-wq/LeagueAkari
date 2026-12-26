// [lolps] 上分日志：客户端自己的胜点变动通知（/lol-ranked/v1/current-lp-change-notification）。
//
// 这份通知的字段名来自真实客户端的日志（北美服，12 次，字段表完全一致），但数值从未被记录过，
// 各字段的含义只是按名字推测的：leaguePointsDelta 是 gameId 这一局的胜点变化，tier / division /
// leaguePoints / wins / losses 是这一局之后的段位和胜负场数。所以它在这里只是「证据」：
// 用来认出一次读数变化属于哪一局，以及和读数互相核对；它的数值不写进日志表。
import { RANK_LOG_QUEUE_TYPES, type RankLogQueueType, isApexTier } from './index'

/** 超出这些范围的数值不可能是一局排位的结果，整份通知按异常处理。 */
export const RANK_LP_NOTIFICATION_MAX_DELTA = 500
export const RANK_LP_NOTIFICATION_MAX_POINTS = 10_000
export const RANK_LP_NOTIFICATION_MAX_GAMES = 100_000

/** 通知与读数的胜点变化不相等时，日志里只写差了多少的档位，不写数值。 */
export const RANK_LP_NOTIFICATION_SIZE_BUCKETS = [2, 5, 10] as const

/** What the client pushed about one game, as far as the field names tell. */
export interface RankLpNotification {
  gameId: number
  queueType: RankLogQueueType
  /** Assumed: the point change of this game. */
  lpDelta: number
  /** Assumed: the rank after this game. Upper case. */
  tier: string
  division: string
  leaguePoints: number
  /** Assumed: the season counters after this game. */
  wins: number
  losses: number
  provisional: boolean
}

export type RankLpNotificationRejection =
  /** Nothing to read: the client clears the notification with an empty event. */
  | 'empty'
  /** A field is missing, has another type or an impossible value. */
  | 'malformed'
  /** Not tied to a game: decay, a dodge penalty and the like. */
  | 'no-game'
  /** A ranked queue the log does not follow. */
  | 'other-queue'

export type RankLpNotificationResult =
  | { ok: true; notification: RankLpNotification }
  | { ok: false; reason: RankLpNotificationRejection }

const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

const label = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value)

/**
 * Reads the notification. Every field that is used is checked; one odd field rejects the whole
 * notification, because a half-read notification could tie a change to the wrong game.
 */
export function readRankLpNotification(data: unknown): RankLpNotificationResult {
  if (data === null || data === undefined) return { ok: false, reason: 'empty' }
  if (typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'malformed' }
  const raw = data as Record<string, unknown>
  if (typeof raw.queueType !== 'string' || !raw.queueType) return { ok: false, reason: 'malformed' }
  const queueType = RANK_LOG_QUEUE_TYPES.find((type) => type === raw.queueType)
  if (!queueType) return { ok: false, reason: 'other-queue' }
  if (raw.gameId === 0) return { ok: false, reason: 'no-game' }
  if (
    !integer(raw.gameId, 1, Number.MAX_SAFE_INTEGER) ||
    !integer(
      raw.leaguePointsDelta,
      -RANK_LP_NOTIFICATION_MAX_DELTA,
      RANK_LP_NOTIFICATION_MAX_DELTA
    ) ||
    !integer(raw.leaguePoints, 0, RANK_LP_NOTIFICATION_MAX_POINTS) ||
    !integer(raw.wins, 0, RANK_LP_NOTIFICATION_MAX_GAMES) ||
    !integer(raw.losses, 0, RANK_LP_NOTIFICATION_MAX_GAMES) ||
    !integer(raw.provisionalGamesRemaining, 0, 100) ||
    !label(raw.tier, /^[A-Za-z_]{0,24}$/) ||
    !label(raw.division, /^[A-Za-z]{0,8}$/)
  )
    return { ok: false, reason: 'malformed' }
  return {
    ok: true,
    notification: {
      gameId: raw.gameId,
      queueType,
      // 0 和 -0 是同一个结果。
      lpDelta: raw.leaguePointsDelta || 0,
      tier: raw.tier.toUpperCase(),
      division: raw.division.toUpperCase(),
      leaguePoints: raw.leaguePoints,
      wins: raw.wins,
      losses: raw.losses,
      provisional: raw.provisionalGamesRemaining > 0
    }
  }
}

/** The rank reading of one log row, the side a notification is compared with. */
export interface RankLpReading {
  lpDelta: number | null
  tier: string | null
  division: string | null
  leaguePoints: number | null
  wins: number | null
  losses: number | null
  provisional: boolean | null
}

/**
 * One respect in which a notification and a reading disagree: the direction of the change, its
 * size (as a bucket of the difference), the rank after it, or the season counters after it.
 */
export type RankLpNotificationDifference =
  'sign' | `size:${string}` | 'tier' | 'division' | 'points' | 'counters' | 'placements'

function sizeBucket(difference: number) {
  let from = 1
  for (const to of RANK_LP_NOTIFICATION_SIZE_BUCKETS) {
    if (difference <= to) return `${from}-${to}`
    from = to + 1
  }
  return `${from}+`
}

/**
 * Where a notification disagrees with the reading of the same game; empty when every respect
 * both sides carry is equal. A side that carries nothing for a respect (no point change during
 * placements, no rank) is not a disagreement.
 */
export function compareRankLpNotification(
  notification: RankLpNotification,
  reading: RankLpReading
): RankLpNotificationDifference[] {
  const differences: RankLpNotificationDifference[] = []
  if (reading.lpDelta !== null && notification.lpDelta !== reading.lpDelta) {
    // 一边涨一边跌才算方向不同；有一边是 0 只算大小不同。
    differences.push(
      notification.lpDelta * reading.lpDelta < 0
        ? 'sign'
        : `size:${sizeBucket(Math.abs(notification.lpDelta - reading.lpDelta))}`
    )
  }
  // 两边都在定位时才跳过段位核对。单边定位会让本来不同的段位看似相等。
  if (reading.provisional !== null && reading.provisional !== notification.provisional) {
    differences.push('placements')
  } else if (!notification.provisional && reading.tier) {
    const tier = reading.tier.toUpperCase()
    if (notification.tier !== tier) differences.push('tier')
    else if (!isApexTier(tier) && notification.division !== (reading.division ?? '').toUpperCase())
      differences.push('division')
    else if (reading.leaguePoints !== null && notification.leaguePoints !== reading.leaguePoints)
      differences.push('points')
  }
  if (
    reading.wins !== null &&
    reading.losses !== null &&
    (notification.wins !== reading.wins || notification.losses !== reading.losses)
  )
    differences.push('counters')
  return differences
}

/**
 * Whether a notification may settle which game a reading belongs to. Strict on purpose: the
 * counters after the game have to be equal (they number the games of a season, so no other game
 * can carry them), and nothing else both sides carry may differ.
 */
export function rankLpNotificationConfirms(
  notification: RankLpNotification,
  reading: RankLpReading
) {
  return (
    reading.wins !== null &&
    reading.losses !== null &&
    reading.provisional !== null &&
    compareRankLpNotification(notification, reading).length === 0
  )
}
