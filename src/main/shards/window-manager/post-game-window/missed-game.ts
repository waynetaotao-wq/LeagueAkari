// [lolps] 赛后小结弹窗：没走到结算阶段就结束的对局。
//
// 正常的一局以 PreEndOfGame / EndOfGame 收尾，弹窗就在那时出现。客户端在对局末尾被关掉、
// 掉线或出错（TerminatedInError）时这两个阶段不会来，弹窗也就一直不出现。这里只负责认出
// 「本人的一局匹配对局没走结算就没了」，以及它是否还值得补弹；纯逻辑，不碰窗口。

/** 认出对局「没走结算就没了」之后最多等这么久，超过就不再为它弹窗（隔了很久才回来不弹旧对局）。 */
export const POST_GAME_MISSED_GAME_MAX_AGE_MS = 15 * 60_000
/** 战绩里还读不到这一局时，隔这么久再问一次客户端。 */
export const POST_GAME_MISSED_GAME_POLL_MS = 10_000

const PLAYING_PHASES: ReadonlySet<string> = new Set(['GameStart', 'InProgress', 'Reconnect'])
const END_PHASES: ReadonlySet<string> = new Set(['PreEndOfGame', 'EndOfGame'])
/** 对局已经打完、客户端在等结算数据：结算阶段还可能来。 */
const WAITING_PHASES: ReadonlySet<string> = new Set(['WaitingForStats'])
/** 客户端连着、不在对局里也不在选人：只有这时才补弹。 */
export const POST_GAME_IDLE_PHASES: ReadonlySet<string> = new Set(['Lobby', 'None', 'Matchmaking'])

const gameIdOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** The game id the gameflow session carries, whatever kind of game it is. */
function readSessionGameId(session: unknown) {
  const data = (session as { gameData?: { gameId?: unknown } } | null)?.gameData
  return data && typeof data === 'object' ? gameIdOf(data.gameId) : null
}

/**
 * The logged-in player's own matchmade game out of the gameflow session. null for custom games
 * and the practice tool, for games somebody else is playing, and for anything unreadable.
 */
export function readOwnMatchmadeGame(session: unknown, puuid: string | null | undefined) {
  const data = (session as { gameData?: Record<string, unknown> } | null)?.gameData
  if (!puuid || !data || typeof data !== 'object' || data.isCustomGame === true) return null
  const queue = data.queue as Record<string, unknown> | null | undefined
  const queueId = queue?.id
  const kinds = [queue?.gameMode, queue?.type].map((kind) => String(kind ?? '').toUpperCase())
  if (
    !queue ||
    typeof queueId !== 'number' ||
    !Number.isSafeInteger(queueId) ||
    queueId <= 0 ||
    queue.isCustom === true ||
    kinds.includes('PRACTICETOOL') ||
    // 云顶之弈的对局不在英雄联盟的战绩里，问多久也读不到
    kinds.some((kind) => kind.includes('TFT'))
  )
    return null
  const players = [data.teamOne, data.teamTwo].flatMap((team) => (Array.isArray(team) ? team : []))
  // 名单为空说明客户端还没把阵容填进来；有名单却没有自己，则是在看别人的对局。
  if (players.length && !players.some((player) => player?.puuid === puuid)) return null
  return gameIdOf(data.gameId)
}

/**
 * Follows the client through its games and remembers the one that ended without an
 * end-of-game phase, together with the account that played it. It also keeps the record of the
 * games the popup already came up for, whichever way. In memory only: after the program is
 * started again nothing is pending.
 */
export class MissedGameTracker {
  private _game: { gameId: number; puuid: string; leftAt: number | null } | null = null
  private readonly _shown = new Set<number>()

  /**
   * @param phase the gameflow phase; null while the client is not connected
   * @param puuid the signed-in account; empty while it is not known (yet)
   * @param now epoch milliseconds
   */
  observe(phase: string | null, session: unknown, puuid: string | null | undefined, now: number) {
    // 登录的换成了另一个账号：前一个账号没弹的那一局不再补（弹出来也读不到本人）。
    // 账号暂时未知（断开、刚连上）不算换号。
    if (this._game && puuid && puuid !== this._game.puuid) this._game = null

    if (phase !== null && PLAYING_PHASES.has(phase)) {
      const own = readOwnMatchmadeGame(session, puuid)
      const running = readSessionGameId(session)
      if (own !== null && puuid) {
        // 同一局重连回来：它还没结束。
        this._game = { gameId: own, puuid, leftAt: null }
      } else if (running !== null && running !== this._game?.gameId) {
        // 开了另一局，而且不是本人的匹配对局：之前那一局不再补弹。
        this._game = null
      } else if (this._game) {
        this._game.leftAt = null
      }
      return
    }

    if (phase !== null && END_PHASES.has(phase)) {
      // 正常结算：弹窗由结算阶段自己负责（它用 claim 登记），这一局不需要再补。
      this._game = null
      return
    }

    if (phase !== null && WAITING_PHASES.has(phase)) return
    if (this._game && this._game.leftAt === null) this._game.leftAt = now
  }

  /**
   * The game a summary is still owed for, for the account that is signed in now. null when
   * there is none, it has become too old, or it is not known (yet) that the same account is
   * signed in.
   */
  candidate(now: number, puuid: string | null | undefined) {
    const game = this._game
    if (!game || game.leftAt === null) return null
    if (this._shown.has(game.gameId) || now - game.leftAt > POST_GAME_MISSED_GAME_MAX_AGE_MS) {
      this._game = null
      return null
    }
    return puuid && puuid === game.puuid ? game.gameId : null
  }

  /**
   * Registers that the popup comes up for a game. Both ways of showing it ask here first:
   * false means it already came up for this game and must not come up again.
   */
  claim(gameId: number) {
    if (this._shown.has(gameId)) return false
    this._shown.add(gameId)
    // 只需要记住最近的几局。
    if (this._shown.size > 20) this._shown.delete(this._shown.values().next().value!)
    return true
  }
}
