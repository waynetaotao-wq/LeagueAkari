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
export const POST_GAME_END_PHASES: ReadonlySet<string> = new Set(['PreEndOfGame', 'EndOfGame'])
/** 对局已经打完、客户端在等结算数据：结算阶段还可能来。 */
const WAITING_PHASES: ReadonlySet<string> = new Set(['WaitingForStats'])
/** 客户端连着、不在对局里也不在选人：只有这时才补弹。 */
export const POST_GAME_IDLE_PHASES: ReadonlySet<string> = new Set(['Lobby', 'None', 'Matchmaking'])

/** Phase and session are independent streams. A newer select or spectator session can
 * already be present while the old gameflow-phase event still says EndOfGame. */
export function postGamePhase(phase: string | null, sessionPhase?: string) {
  if (!phase) return null
  if (sessionPhase === 'WatchInProgress' || phase === 'WatchInProgress') return 'WatchInProgress'
  if (phase === 'ChampSelect' || sessionPhase === 'ChampSelect') return 'ChampSelect'
  if (POST_GAME_END_PHASES.has(phase) && sessionPhase && PLAYING_PHASES.has(sessionPhase))
    return sessionPhase
  return phase
}

const gameIdOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** The game id the gameflow session carries, whatever kind of game it is. */
export function readSessionGameId(session: unknown) {
  const data = (session as { gameData?: { gameId?: unknown } } | null)?.gameData
  return data && typeof data === 'object' ? gameIdOf(data.gameId) : null
}

/** 没填阵容时先跟踪；明确给出非本人阵容的会话不能触发结算弹窗。 */
export function postGameRoster(session: unknown, puuid: string | null | undefined) {
  const data = (session as { gameData?: Record<string, unknown> } | null)?.gameData
  if (!puuid || !data) return 'unknown'
  const players = [data.teamOne, data.teamTwo].flatMap((team) => (Array.isArray(team) ? team : []))
  if (!players.length) return 'unknown'
  return players.filter((player) => player?.puuid === puuid).length === 1 ? 'self' : 'other'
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
  if (postGameRoster(session, puuid) === 'other') return null
  return gameIdOf(data.gameId)
}

/**
 * Follows the client through its games and remembers the one that ended without an
 * end-of-game phase, together with the account that played it. It also keeps the record of the
 * games the popup already came up for, whichever way. In memory only: after the program is
 * started again nothing is pending.
 */
export class MissedGameTracker {
  private _game: { gameId: number; owner: string; leftAt: number | null } | null = null
  private readonly _shown = new Set<string>()
  private _lastOwner = ''
  private _blocked = false

  get blocked() {
    return this._blocked
  }

  /**
   * @param phase the gameflow phase; null while the client is not connected
   * @param owner current server and signed-in account; empty while not known (yet)
   * @param now epoch milliseconds
   */
  observe(
    phase: string | null,
    running: number | null,
    own: number | null,
    owner: string,
    now: number,
    roster: ReturnType<typeof postGameRoster>
  ) {
    // 登录的换成了另一个账号：前一个账号没弹的那一局不再补（弹出来也读不到本人）。
    // 账号暂时未知（断开、刚连上）不算换号。
    if (owner && this._lastOwner && owner !== this._lastOwner) {
      this._game = null
      this._blocked = true
    }
    if (owner) this._lastOwner = owner
    if (phase === 'WatchInProgress' || roster === 'other') {
      this._blocked = true
      this._game = null
      return
    }
    // Session and roster may arrive separately. A later explicit personal roster can correct
    // an incomplete one; losing the roster after spectating does not prove a personal game.
    if (phase === 'ChampSelect' || (owner && roster === 'self')) this._blocked = false
    if (this._blocked) return

    if (phase !== null && PLAYING_PHASES.has(phase)) {
      if (own !== null && owner) {
        // 同一局重连回来：它还没结束。
        this._game = { gameId: own, owner, leftAt: null }
      } else if (running !== null && (owner || running !== this._game?.gameId)) {
        // 另一局，或同一局的名单补全后发现本人在观战。
        this._game = null
      } else if (this._game) {
        this._game.leftAt = null
      }
      return
    }

    // 到达结算阶段不表示窗口就绪。实际弹出时才由 claim 登记，漏过整个阶段仍能回大厅补弹。
    if (
      phase &&
      POST_GAME_END_PHASES.has(phase) &&
      running &&
      running !== this._game?.gameId &&
      !this._shown.has(`${owner}:${running}`)
    )
      this._game = own && owner ? { gameId: own, owner, leftAt: now } : null
    if (phase !== null && WAITING_PHASES.has(phase)) return
    if (this._game && this._game.leftAt === null) this._game.leftAt = now
  }

  /** The session may disappear just before the end phase. Keep the id even after a claim so
   * returning to that phase without the session cannot bring up the same popup again. */
  ended(now: number, owner: string) {
    const game = this._game
    if (!game || game.leftAt === null) return null
    if (now - game.leftAt > POST_GAME_MISSED_GAME_MAX_AGE_MS) {
      this._game = null
      return null
    }
    return owner === game.owner ? game.gameId : null
  }

  /**
   * The game a summary is still owed for, for the account that is signed in now. null when
   * there is none, it has become too old, or it is not known (yet) that the same account is
   * signed in.
   */
  candidate(now: number, owner: string) {
    const id = this.ended(now, owner)
    return id && !this._shown.has(`${owner}:${id}`) ? id : null
  }

  /**
   * Registers that the popup comes up for a game. Both ways of showing it ask here first:
   * false means it already came up for this game and must not come up again.
   */
  claim(gameId: number, owner: string) {
    const key = `${owner}:${gameId}`
    if (this._shown.has(key)) return false
    this._shown.add(key)
    // 只需要记住最近的几局。
    if (this._shown.size > 20) this._shown.delete(this._shown.values().next().value!)
    return true
  }
}
