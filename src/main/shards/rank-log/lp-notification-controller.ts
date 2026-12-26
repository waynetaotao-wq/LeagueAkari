import { RANK_LOG_CLOCK_TOLERANCE_MS, type RankLogQueueType } from '@shared/shards/rank-log'
import {
  type RankLpNotification,
  type RankLpNotificationRejection,
  type RankLpReading,
  compareRankLpNotification,
  rankLpNotificationConfirms,
  readRankLpNotification
} from '@shared/shards/rank-log/lp-notification'

import type { RankLogEntry } from '../storage/entities/RankLogEntry'
import {
  RANK_LOG_LP_NOTIFICATION_MAX,
  RANK_LOG_LP_NOTIFICATION_TTL_MS,
  type RankLogMainContext,
  type RankLogOwner
} from './context'
import type { RankLogEntryLoader } from './entry-loader'
import { rankFieldsOf, readPendingGames } from './entry-values'

/** One notification, kept as evidence about one game of one account. */
interface Evidence {
  ownerKey: string
  notification: RankLpNotification
  receivedAt: number
  /** 每局各写一行日志：认出了是哪一局、和读数比下来怎么样。 */
  isMatchLogged: boolean
  isVerdictLogged: boolean
  /** It already decided which game a reading belongs to and cannot decide another. */
  isSettled: boolean
}

const REJECTIONS: Record<Exclude<RankLpNotificationRejection, 'empty'>, string> = {
  malformed: 'not readable',
  'no-game': 'not about a game',
  'other-queue': 'another queue'
}

const ownerKeyOf = (owner: RankLogOwner) => `${owner.sgpServerId}:${owner.puuid}`

function readingOf(entry: RankLogEntry): RankLpReading {
  return {
    lpDelta: entry.lpDelta,
    tier: entry.tier,
    division: entry.division,
    leaguePoints: entry.leaguePoints,
    wins: entry.wins,
    losses: entry.losses,
    provisional: entry.provisional
  }
}

/**
 * [lolps] 客户端自己的胜点变动通知，只当证据用。
 *
 * 通知按「账号 + 对局编号 + 队列」记在内存里。它做两件事：一次读数变化认不出是哪一局时
 * （打完没认领的不止一局、重启或换号后没有跟踪名单），如果某一局的通知和这次读数在胜负场数、
 * 段位、胜点变化上全部相等，而且战绩已经说明这一局是真打完的一局（不是重开、胜负相同），
 * 就把读数记到这一局上；读数已经有主时，只核对并写一行日志。
 * 通知里的数值不进日志表，两边对不上时以读数为准。日志里不写胜点和任何人的标识。
 */
export class RankLogLpNotificationController {
  private readonly _evidence = new Map<string, Evidence>()
  private readonly _loggedRejections = new Set<string>()

  constructor(
    private readonly _context: Pick<RankLogMainContext, 'logger'>,
    private readonly _entryLoader: RankLogEntryLoader,
    private readonly _now: () => number
  ) {}

  /** Keeps a notification of the logged-in account. @returns whether there is new evidence */
  receive(owner: RankLogOwner, data: unknown) {
    const result = readRankLpNotification(data)
    if (!result.ok) {
      if (result.reason !== 'empty' && !this._loggedRejections.has(result.reason)) {
        // 每种原因本次运行只写一次：别的排位队列（如云顶）每局都会来一份。
        this._loggedRejections.add(result.reason)
        this._context.logger.info(`LP change notification ignored: ${REJECTIONS[result.reason]}`)
      }
      return false
    }

    const { notification } = result
    const ownerKey = ownerKeyOf(owner)
    const key = `${ownerKey}|${notification.queueType}|${notification.gameId}`
    const known = this._evidence.get(key)
    // 客户端一局会连着推两三次同样的内容。
    if (
      known &&
      (Object.keys(notification) as (keyof RankLpNotification)[]).every(
        (field) => known.notification[field] === notification[field]
      )
    )
      return false

    this._evidence.delete(key)
    this._evidence.set(key, {
      ownerKey,
      notification,
      receivedAt: this._now(),
      isMatchLogged: known?.isMatchLogged ?? false,
      isVerdictLogged: known?.isVerdictLogged ?? false,
      isSettled: known?.isSettled ?? false
    })
    this._prune()
    return true
  }

  /**
   * Uses the evidence of this account: settles readings no game could be found for, and checks
   * the readings that already have their game.
   *
   * @param isWatched whether this client saw this account play the game
   * @param isCurrent false once the account changed or recording was switched off
   * @returns the games whose rank change a notification settled
   */
  async apply(
    owner: RankLogOwner,
    isWatched: (gameId: number, queueType: RankLogQueueType) => boolean,
    isCurrent: () => boolean
  ) {
    const settled: number[] = []
    this._prune()
    const ownerKey = ownerKeyOf(owner)
    const own = [...this._evidence.values()].filter((item) => item.ownerKey === ownerKey)
    if (!own.length) return settled

    const { logger } = this._context
    const readings = (await this._entryLoader.findUnidentifiedGames(owner)).filter(
      (reading) => reading.observedAt !== null && reading.win !== null
    )
    if (!isCurrent()) return settled

    for (const reading of readings) {
      const watched = readPendingGames(reading.pendingGames)
      // 候选名单损坏的读数留在曲线里，不靠任何证据去猜。
      if (watched?.length === 0) continue

      const matches = own.filter(
        (item) =>
          !item.isSettled &&
          item.notification.queueType === reading.queueType &&
          rankLpNotificationConfirms(item.notification, readingOf(reading))
      )
      if (!matches.length) continue
      // 胜负计数可能随赛季重置。旧通知就算每项都对得上，也不能跨过上一个已知边界。
      const after = await this._entryLoader.attributionStart(
        owner,
        reading.queueType,
        reading.observedAt!
      )
      if (!isCurrent()) return settled
      if (after === null) continue
      const nextEnd = await this._entryLoader.nextGameEnd(
        owner,
        reading.queueType,
        reading.observedAt!
      )
      if (!isCurrent()) return settled
      const fits: { item: Evidence; game: RankLogEntry }[] = []
      for (const item of matches) {
        const game = await this._eligibleGame(owner, reading, watched, item.notification.gameId)
        if (!isCurrent()) return settled
        if (game && game.occurredAt > after && game.occurredAt < nextEnd) fits.push({ item, game })
      }
      if (fits.length !== 1) continue

      const [{ item, game }] = fits
      await this._entryLoader.mergeReadings([
        {
          reading,
          game: Object.assign(game, rankFieldsOf(reading), { win: game.win ?? reading.win })
        }
      ])
      item.isSettled = true
      item.isVerdictLogged = true
      settled.push(item.notification.gameId)
      logger.info(
        `LP change notification settled the rank change of game ${item.notification.gameId}`
      )
      if (!isCurrent()) return settled
    }

    for (const item of own) {
      if (item.isMatchLogged && item.isVerdictLogged) continue
      const { gameId, queueType } = item.notification
      const row = await this._entryLoader.findGame(owner, gameId)
      if (!isCurrent()) return settled
      const isSameGame = row?.kind === 'game' && row.queueType === queueType

      if (
        !item.isMatchLogged &&
        (isSameGame ||
          (!row &&
            (isWatched(gameId, queueType) ||
              readings.some(
                (reading) =>
                  reading.queueType === queueType &&
                  readPendingGames(reading.pendingGames)?.some((game) => game.gameId === gameId)
              ))))
      ) {
        item.isMatchLogged = true
        logger.info(`LP change notification matched game ${gameId} (${queueType})`)
      }

      if (!item.isVerdictLogged && isSameGame && row.observedAt !== null) {
        item.isVerdictLogged = true
        const differences = compareRankLpNotification(item.notification, readingOf(row))
        logger.info(
          differences.length
            ? `LP change notification differs from the rank reading of game ${gameId}: ${differences.join(', ')}`
            : `LP change notification agrees with the rank reading of game ${gameId}`
        )
      }
    }
    return settled
  }

  clear() {
    this._evidence.clear()
  }

  /**
   * The log row a reading may be put on for this game id, or null.
   *
   * Match history has to show the game first, as a real one: not a remake, with the result the
   * reading has. Having watched the game is not enough. A remade game can push a notification
   * of its own that carries the current rank and counters, and where the real game before it
   * changed nothing either (a loss at 0 LP, a placement game) that notification equals the
   * reading in every respect. So a notification never creates a game row, and a reading that
   * was stored with watched candidates is only ever put on one of them.
   */
  private async _eligibleGame(
    owner: RankLogOwner,
    reading: RankLogEntry,
    watched: ReturnType<typeof readPendingGames>,
    gameId: number
  ) {
    // 读数记下时有跟踪名单的，只在名单里找。
    if (watched && !watched.some((game) => game.gameId === gameId)) return null

    const row = await this._entryLoader.findGame(owner, gameId)
    return row &&
      row.kind === 'game' &&
      row.queueType === reading.queueType &&
      row.observedAt === null &&
      row.remake === false &&
      row.win === reading.win &&
      row.occurredAt <= reading.observedAt! + RANK_LOG_CLOCK_TOLERANCE_MS
      ? row
      : null
  }

  private _prune() {
    const now = this._now()
    for (const [key, item] of this._evidence) {
      if (now - item.receivedAt > RANK_LOG_LP_NOTIFICATION_TTL_MS) this._evidence.delete(key)
    }
    while (this._evidence.size > RANK_LOG_LP_NOTIFICATION_MAX) {
      this._evidence.delete(this._evidence.keys().next().value!)
    }
  }
}
