/**
 * [lolps] 选人助手的成绩单：把存下来的选人记录数一数，看建议到底准不准。
 *
 * 只数数，不调任何权重。样本不到门槛时不给百分比（界面写「样本不足」），只给原始的次数：
 * 二十次里对几次，上下差二十个点都可能只是运气。
 */
import type { DraftRole } from '../ongoing-game/draft-history'
import {
  DRAFT_ADVICE_SHOWN,
  type DraftAdviceRecordDto,
  type DraftOpponentGuess,
  type DraftOutcomeResult,
  type DraftRecordStatus,
  trustedLockGuess
} from './index'

/**
 * A hit rate (guess right, pick in the list, …) is shown as a percentage from this many
 * champion selects.
 */
export const SCOREBOARD_MIN_RATE_SAMPLE = 20
/** A win rate needs this many decided games on its own side of the comparison. */
export const SCOREBOARD_MIN_WIN_SAMPLE = 30
/** How many of the latest champion selects are listed one by one. */
export const SCOREBOARD_RECENT = 8

export interface DraftRate {
  hits: number
  total: number
  /** Null below the honest sample size. */
  rate: number | null
}

export interface DraftScoreboardRow {
  id: number
  createdAt: number
  queueId: number
  status: DraftRecordStatus
  role: DraftRole | null
  ownPick: number
  /** Null when no pick list was shown or nothing was locked. */
  pickInList: boolean | null
  /** My (first) ban, and whether it was one of the cards of its own turn. */
  ownBan: number
  banInList: boolean | null
  /** The guess that stood when I locked in (0 = nobody could be guessed yet). */
  guess: number
  guessRight: boolean | null
  /** The last guess of the champion select. */
  finalGuess: number
  finalGuessRight: boolean | null
  actual: number
  result: DraftOutcomeResult | null
}

export interface DraftScoreboard {
  /** Champion selects on record. */
  selects: number
  /** Of those, games with a result read from match history. */
  completed: number
  /**
   * The guessed lane opponent was the real one, judged by the guess that stood when I locked
   * in: that is the one my pick advice relied on.
   */
  opponent: DraftRate
  /** The same for the last guess of the select, which may have come after my pick. */
  opponentFinal: DraftRate
  /** What I locked in was one of the advisor's own suggestions. */
  pickInList: DraftRate
  /** Wins among decided games (remakes left out) with the pick in / not in the list. */
  inside: DraftRate
  outside: DraftRate
  /**
   * Listed ban champions nobody banned: how many the other side then picked. `selects` is how
   * many champion selects these come from; the percentage waits for enough of those.
   */
  openBans: DraftRate & { selects: number }
  recent: DraftScoreboardRow[]
}

const rate = (hits: number, total: number, sample: number, minimum: number): DraftRate => ({
  hits,
  total,
  rate: sample >= minimum ? hits / total : null
})

/**
 * The advisor's own suggestions when my pick turn began (when it missed the turn, the last
 * ones): the first cards after leaving out a champion that was on the list only because I was
 * showing it. Such a card says what I meant to pick, not what was advised.
 */
function suggestedPicks(record: DraftAdviceRecordDto) {
  const list = record.advice.pick.atTurn ?? record.advice.pick.final
  return list
    ? list
        .filter((pick) => pick.kind !== 'shown')
        .slice(0, DRAFT_ADVICE_SHOWN)
        .map((pick) => pick.championId)
    : null
}

/** The ban cards I last saw before my last ban; the ones at the start of the turn otherwise. */
function shownBans(record: DraftAdviceRecordDto) {
  const list = record.advice.ban.final ?? record.advice.ban.atTurn
  return list ? list.slice(0, DRAFT_ADVICE_SHOWN).map((ban) => ban.championId) : null
}

function readRow(record: DraftAdviceRecordDto): DraftScoreboardRow {
  const { advice, outcome } = record
  const ownPick = outcome?.ownChampionId || advice.pick.own
  const locked = advice.pick.atLock
  // A traded champion was not the one chosen from these cards. Keep the real pick
  // in the row, while leaving it out of the suggested/not-suggested comparison.
  const changed =
    (locked && (locked.championId !== ownPick || locked.role !== advice.role)) ||
    (advice.pick.own > 0 && advice.pick.own !== ownPick)
  const picks = suggestedPicks(record)
  // A ban is judged against the cards of its own turn: a Clash captain's first ban against the
  // first list, not against the list before the last ban.
  const ownBan = advice.ban.own[0] ?? 0
  const banCards = ownBan
    ? (advice.ban.ownSeen[0]?.slice(0, DRAFT_ADVICE_SHOWN).map((ban) => ban.championId) ?? null)
    : null
  // A guess is about the lane I was given; it can only be judged when I also played there.
  const comparable =
    record.status === 'done' &&
    outcome !== null &&
    outcome.result !== 'remake' &&
    outcome.laneOpponentChampionId !== null &&
    outcome.enemyChampionIds.includes(outcome.laneOpponentChampionId) &&
    advice.role !== null &&
    outcome.playedRole === advice.role
  const judge = (guess: DraftOpponentGuess | null) =>
    guess &&
    comparable &&
    !['manual', 'client', 'unresolved', 'lane'].includes(guess.source) &&
    outcome.enemyChampionIds.includes(guess.championId)
      ? guess.championId === outcome.laneOpponentChampionId
      : null
  return {
    id: record.id,
    createdAt: record.createdAt,
    queueId: record.queueId,
    status: record.status,
    role: advice.role,
    ownPick,
    pickInList: !changed && picks && picks.length && ownPick ? picks.includes(ownPick) : null,
    ownBan,
    banInList: banCards && banCards.length ? banCards.includes(ownBan) : null,
    guess: advice.opponent.atLock?.championId ?? 0,
    guessRight: judge(trustedLockGuess(record)),
    finalGuess: advice.opponent.final?.championId ?? 0,
    finalGuessRight: judge(advice.opponent.final),
    actual: outcome?.laneOpponentChampionId ?? 0,
    result: outcome?.result ?? null
  }
}

export function computeDraftScoreboard(records: DraftAdviceRecordDto[]): DraftScoreboard {
  const ordered = [...records].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
  // Keep the journal visible even when two drafts claim one game. As in learning,
  // neither can establish whose prediction it was, so neither may move the rates.
  const games = new Map<number, number>()
  for (const { gameId } of ordered) {
    if (gameId) games.set(gameId, (games.get(gameId) ?? 0) + 1)
  }
  const samples = ordered.filter(
    ({ gameId, queueId, advice }) =>
      (!gameId || (games.get(gameId) === 1 && (!advice.gameId || advice.gameId === gameId))) &&
      queueId === advice.queueId
  )
  const rows = samples.map(readRow)
  const guessed = rows.filter((row) => row.guessRight !== null)
  const guessedFinal = rows.filter((row) => row.finalGuessRight !== null)
  const picked = rows.filter((row) => row.pickInList !== null)
  const decided = picked.filter(
    (row) => row.status === 'done' && (row.result === 'win' || row.result === 'loss')
  )
  const inside = decided.filter((row) => row.pickInList)
  const outside = decided.filter((row) => !row.pickInList)
  const wins = (list: DraftScoreboardRow[]) => list.filter((row) => row.result === 'win').length

  let openListed = 0
  let openPicked = 0
  let openSelects = 0
  for (const record of samples) {
    const bans = shownBans(record)
    // The other side's five picks: from the game when it is known, else a finished select.
    const enemyPicks =
      record.outcome?.enemyChampionIds.length === 5
        ? record.outcome.enemyChampionIds
        : record.advice.enemyPicks.length === 5
          ? record.advice.enemyPicks
          : null
    if (!bans || !enemyPicks) continue
    const open = bans.filter((championId) => !record.advice.allBans.includes(championId))
    if (!open.length) continue
    openSelects++
    openListed += open.length
    openPicked += open.filter((championId) => enemyPicks.includes(championId)).length
  }

  const hitRate = (list: DraftScoreboardRow[], hit: (row: DraftScoreboardRow) => boolean | null) =>
    rate(list.filter(hit).length, list.length, list.length, SCOREBOARD_MIN_RATE_SAMPLE)
  return {
    selects: ordered.length,
    completed: rows.filter((row) => row.status === 'done' && row.result !== null).length,
    opponent: hitRate(guessed, (row) => row.guessRight),
    opponentFinal: hitRate(guessedFinal, (row) => row.finalGuessRight),
    pickInList: hitRate(picked, (row) => row.pickInList),
    inside: rate(wins(inside), inside.length, inside.length, SCOREBOARD_MIN_WIN_SAMPLE),
    outside: rate(wins(outside), outside.length, outside.length, SCOREBOARD_MIN_WIN_SAMPLE),
    // Three listed champions per select are not three independent cases: the percentage waits
    // for enough champion selects, not for enough champions.
    openBans: {
      ...rate(openPicked, openListed, openSelects, SCOREBOARD_MIN_RATE_SAMPLE),
      selects: openSelects
    },
    recent: ordered.slice(0, SCOREBOARD_RECENT).map(readRow)
  }
}
