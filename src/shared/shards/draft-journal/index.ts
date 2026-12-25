/**
 * [lolps] 选人记录：选人助手每一局给了什么建议、你实际怎么禁怎么选、赛后结果如何，
 * 以及「这几个号都是我」。
 *
 * - 一次选人一条记录，只有英雄编号、分数和固定的几个代码，不含任何人的名字或标识
 *   （本人账号的标识只留在主进程的数据库里，不进这份内容）。
 * - 主进程收到界面报来的内容后一律先过 `sanitizeDraftAdviceSnapshot`：只认数字、固定代码和
 *   版本号这类格式固定的文字，别的东西进不了数据库。
 * - 这里全是类型和纯计算，主进程和界面共用。
 */
import { type DraftRole, draftRole } from '../ongoing-game/draft-history'

export const DRAFT_JOURNAL_MAIN_NAMESPACE = 'draft-journal-main'
export const DRAFT_JOURNAL_RENDERER_NAMESPACE = 'draft-journal-renderer'

/** The queues the draft advisor works in. */
export const DRAFT_JOURNAL_QUEUES = [420, 440, 700, 710] as const
export type DraftJournalQueueId = (typeof DRAFT_JOURNAL_QUEUES)[number]

/** How many champion selects are kept on this PC, all accounts together. */
export const DRAFT_JOURNAL_MAX_RECORDS = 300
/** The cards a list shows: a ban or a pick is "in the list" when it is one of these. */
export const DRAFT_ADVICE_SHOWN = 3
/** Ranked pick candidates kept per record, the shown cards first. */
export const DRAFT_ADVICE_MAX_PICKS = 10
/** A lane opponent is named from this likelihood on (the same line the panel draws). */
export const DRAFT_OPPONENT_MIN_PROBABILITY = 0.1
/** How many bans of one player a record keeps (a Clash captain bans five times). */
const MAX_OWN_BANS = 5

/** One of the user's other accounts that has been logged in here, on the same server. */
export interface DraftOwnAccount {
  puuid: string
  /** The Riot ID the account had when it was last logged in on this PC. */
  displayName: string
  lastSeenAt: number
  /** Ticked by the user as "this is me too" for the logged-in account. */
  linked: boolean
}

/** What the client's champion mastery says about one champion of a linked account. */
export interface DraftLinkedMastery {
  championPoints: number
  lastPlayTime: number
}

export type DraftAdviceMode = 'blind' | 'scouted'
/**
 * lane: common in my lane and bad for my pool. strength: strong this patch.
 * scout: what the identified opponents play (five-stack and Clash).
 */
export type DraftBanReason = 'lane' | 'strength' | 'scout'
/**
 * own: played recently (or put on the list by hand). mastery: an older main. suggested: the
 * lane's strong picks. shown: on the list only because I am showing it (hover / declared
 * intent) — the advisor would not have listed it, so it is not one of its suggestions.
 */
export type DraftPickKind = 'own' | 'mastery' | 'suggested' | 'shown'
export type DraftOpponentSource =
  'manual' | 'client' | 'assignment' | 'history' | 'unresolved' | 'locked' | 'lane' | 'mixed'
export type DraftStatisticsState = 'loading' | 'ready' | 'partial' | 'failed' | 'none'

const BAN_REASONS: readonly DraftBanReason[] = ['lane', 'strength', 'scout']
const PICK_KINDS: readonly DraftPickKind[] = ['own', 'mastery', 'suggested', 'shown']
const OPPONENT_SOURCES: readonly DraftOpponentSource[] = [
  'manual',
  'client',
  'assignment',
  'history',
  'unresolved',
  'locked',
  'lane',
  'mixed'
]
const STATISTICS_STATES: readonly DraftStatisticsState[] = [
  'loading',
  'ready',
  'partial',
  'failed',
  'none'
]

export interface DraftAdviceBan {
  championId: number
  reason: DraftBanReason
  score: number
}

export interface DraftAdvicePick {
  championId: number
  kind: DraftPickKind
  /** Null while the matchup statistics do not allow a ranking. */
  score: number | null
}

export interface DraftOpponentGuess {
  championId: number
  source: DraftOpponentSource
  /** 0..1 */
  probability: number
}

/** Whose games the statistics were: the source's own region, rank and patch names. */
export interface DraftAdvicePopulation {
  region: string
  tier: string
  bracket: string
  /** What the lanes' statistics were really read for (a thin server falls back to 'global'). */
  laneRegion: string | null
  lanePatch: string | null
  matchupPatch: string | null
  pooledPatch: string | null
}

/**
 * How much of the own pool came from the user's ticked other accounts: how many of them added
 * games, how many games, and how many added nothing but champion mastery.
 */
export interface DraftLinkedEvidence {
  accounts: number
  games: number
  masteryOnly: number
}

/** One champion select as the advisor saw it. Champion ids, numbers and fixed codes only. */
export interface DraftAdviceSnapshot {
  v: 1
  queueId: DraftJournalQueueId
  mode: DraftAdviceMode
  role: DraftRole | null
  /** 0 while the client has not said. */
  gameId: number
  population: DraftAdvicePopulation | null
  statistics: { lanes: DraftStatisticsState; matchups: DraftStatisticsState }
  linked: DraftLinkedEvidence
  ban: {
    /** When my (first) ban turn began; null when the advisor never saw it begin. */
    turnAt: number | null
    /** The list on screen when that turn began, or the first one shown during it. */
    atTurn: DraftAdviceBan[] | null
    /** How long after the turn began that list appeared. */
    atTurnDelayMs: number | null
    /** The list on screen right before my last ban was confirmed. */
    final: DraftAdviceBan[] | null
    /** What I banned, in order. */
    own: number[]
    /**
     * For each of my bans, the cards on screen right before it was confirmed: what that ban is
     * judged against. Null where no list was shown, or the record began after the ban.
     */
    ownSeen: Array<DraftAdviceBan[] | null>
    done: boolean
  }
  pick: {
    turnAt: number | null
    atTurn: DraftAdvicePick[] | null
    atTurnDelayMs: number | null
    /** The champion I was showing (hover / declared intent) when that list was taken; 0 = none. */
    showingAtTurn: number
    /** The list on screen right before I locked in. */
    final: DraftAdvicePick[] | null
    /** What I locked in; 0 before. */
    own: number
    lockedAt: number | null
  }
  opponent: {
    /** The guessed lane opponent at the moment I locked in; null when there was none yet. */
    atLock: DraftOpponentGuess | null
    /** The last guess of the champion select. */
    final: DraftOpponentGuess | null
  }
  /** The other side's locked champions and every banned champion, at the last look. */
  enemyPicks: number[]
  allBans: number[]
}

/** What is on screen at one moment: the input of the record. */
export interface DraftAdviceLook {
  queueId: number
  mode: DraftAdviceMode
  role: DraftRole | null
  gameId: number
  population: DraftAdvicePopulation | null
  statistics: { lanes: DraftStatisticsState; matchups: DraftStatisticsState }
  linked: DraftLinkedEvidence
  /** My ban action is the one in progress. */
  banTurn: boolean
  banDone: boolean
  /** Null while no list is on screen (not the ban phase, or still loading). */
  bansShown: DraftAdviceBan[] | null
  ownBans: number[]
  pickTurn: boolean
  /** Null while the own pool is still being read. */
  picksShown: DraftAdvicePick[] | null
  /** The champion I am showing without having locked it in; 0 = none. */
  showing: number
  opponent: DraftOpponentGuess | null
  ownPick: number
  enemyPicks: number[]
  allBans: number[]
}

export type DraftOutcomeResult = 'win' | 'loss' | 'remake'

/** What match history says about the game a champion select led to. */
export interface DraftOutcome {
  result: DraftOutcomeResult
  ownChampionId: number
  /** The lane I really played. */
  playedRole: DraftRole | null
  /** The opposing champion in that lane; null when the positions do not single one out. */
  laneOpponentChampionId: number | null
  enemyChampionIds: number[]
}

/**
 * open: the champion select is (or was, when the app closed) under way.
 * pending: a game followed; its result has not been read yet.
 * done: completed from match history. no-game: someone dodged. unknown: the game was not found.
 */
export type DraftRecordStatus = 'open' | 'pending' | 'done' | 'no-game' | 'unknown'

/** A record as the scoreboard reads it. No account is named. */
export interface DraftAdviceRecordDto {
  id: number
  createdAt: number
  queueId: number
  gameId: number | null
  status: DraftRecordStatus
  advice: DraftAdviceSnapshot
  outcome: DraftOutcome | null
}

/** The compact advice other windows show: what the panel's first cards say. */
export interface DraftAdviceSummary {
  queueId: DraftJournalQueueId
  mode: DraftAdviceMode
  role: DraftRole | null
  /** active: lists are meant for now. waiting / finished: no ban to advise on. */
  banState: 'active' | 'waiting' | 'finished'
  /** Null while the ban list is still being worked out. */
  bans: Array<{
    championId: number
    reason: DraftBanReason
    /** Share of the lane's picks (0..1) and public win rate, when the reason has them. */
    laneShare: number | null
    winRate: number | null
  }> | null
  picks: Array<{
    championId: number
    kind: DraftPickKind
    ranked: boolean
    outlook: 'favorable' | 'even' | 'unfavorable' | 'unknown'
    /** The matchup against the settled lane opponent. */
    versus: { championId: number; winRate: number; games: number } | null
  }>
  /** My locked champion; 0 before. */
  ownPick: number
  /** Likely lane opponents among the locked champions, the most likely first (at most two). */
  opponents: Array<{ championId: number; probability: number }>
  opponentSource: DraftOpponentSource
  statistics: DraftStatisticsState
}

/**
 * What the user set by hand in the advisor of one champion select: their lane, their lane
 * opponent and the champions they play. Shared between the windows through the main process, so
 * every advisor (and with it the record and the short strip) follows the same choices.
 *
 * The lane opponent is a champion the other side has locked in (`champion:<id>`) or a seat of
 * the champion select (`cell:<n>`): a player id never passes through here.
 */
export interface DraftManualChoices {
  draftKey: string
  role: DraftRole | null
  opponent: string | null
  /** Null = the automatic pool. */
  pool: number[] | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function championIdOf(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 100_000
    ? value
    : 0
}

function championIds(value: unknown, limit: number) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(championIdOf).filter((id) => id > 0))].slice(0, limit)
}

const finite = (value: unknown, fallback = 0) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback
const count = (value: unknown, limit: number) =>
  Math.min(limit, Math.max(0, Math.trunc(finite(value))))
const time = (value: unknown) => {
  const at = finite(value, -1)
  return at > 0 && at < 8.64e15 ? Math.trunc(at) : null
}
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  values.includes(value as T) ? (value as T) : fallback
/** Text is kept only when it has the fixed shape of a code: nothing free-form gets through. */
const code = (value: unknown, pattern: RegExp) =>
  typeof value === 'string' && pattern.test(value) ? value : null
const CODE = /^[a-z][a-z0-9_]{0,15}$/
const PATCH = /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/

function banList(value: unknown): DraftAdviceBan[] | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<number>()
  const result: DraftAdviceBan[] = []
  for (const row of value) {
    const championId = isRecord(row) ? championIdOf(row.championId) : 0
    if (!isRecord(row) || !championId || seen.has(championId)) continue
    seen.add(championId)
    result.push({
      championId,
      reason: oneOf(BAN_REASONS, row.reason, 'scout'),
      score: finite(row.score)
    })
    if (result.length >= DRAFT_ADVICE_SHOWN) break
  }
  return result
}

function pickList(value: unknown): DraftAdvicePick[] | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<number>()
  const result: DraftAdvicePick[] = []
  for (const row of value) {
    const championId = isRecord(row) ? championIdOf(row.championId) : 0
    if (!isRecord(row) || !championId || seen.has(championId)) continue
    seen.add(championId)
    result.push({
      championId,
      kind: oneOf(PICK_KINDS, row.kind, 'own'),
      score: typeof row.score === 'number' && Number.isFinite(row.score) ? row.score : null
    })
    if (result.length >= DRAFT_ADVICE_MAX_PICKS) break
  }
  return result
}

function opponentGuess(value: unknown): DraftOpponentGuess | null {
  if (!isRecord(value)) return null
  const championId = championIdOf(value.championId)
  if (!championId) return null
  return {
    championId,
    source: oneOf(OPPONENT_SOURCES, value.source, 'unresolved'),
    probability: Math.min(1, Math.max(0, finite(value.probability)))
  }
}

function population(value: unknown): DraftAdvicePopulation | null {
  if (!isRecord(value)) return null
  const region = code(value.region, CODE)
  const tier = code(value.tier, CODE)
  const bracket = code(value.bracket, CODE)
  if (!region || !tier || !bracket) return null
  return {
    region,
    tier,
    bracket,
    laneRegion: code(value.laneRegion, CODE),
    lanePatch: code(value.lanePatch, PATCH),
    matchupPatch: code(value.matchupPatch, PATCH),
    pooledPatch: code(value.pooledPatch, PATCH)
  }
}

function statistics(value: unknown): DraftAdviceSnapshot['statistics'] {
  const source = isRecord(value) ? value : {}
  return {
    lanes: oneOf(STATISTICS_STATES, source.lanes, 'none'),
    matchups: oneOf(STATISTICS_STATES, source.matchups, 'none')
  }
}

function linkedEvidence(value: unknown): DraftLinkedEvidence {
  const source = isRecord(value) ? value : {}
  return {
    accounts: count(source.accounts, 50),
    games: count(source.games, 10_000),
    masteryOnly: count(source.masteryOnly, 50)
  }
}

const queueOf = (value: unknown): DraftJournalQueueId | null =>
  DRAFT_JOURNAL_QUEUES.find((queueId) => queueId === value) ?? null

/**
 * Rebuilds a snapshot from whatever arrived, field by field. Only numbers, the fixed codes above
 * and patch-shaped text survive, so no name or player id can be stored through it.
 */
export function sanitizeDraftAdviceSnapshot(value: unknown): DraftAdviceSnapshot | null {
  if (!isRecord(value)) return null
  const queueId = queueOf(value.queueId)
  if (!queueId || (value.mode !== 'blind' && value.mode !== 'scouted')) return null
  const ban = isRecord(value.ban) ? value.ban : {}
  const pick = isRecord(value.pick) ? value.pick : {}
  const opponent = isRecord(value.opponent) ? value.opponent : {}
  const delay = (at: unknown) => (time(at) === null && at !== 0 ? null : count(at, 3_600_000))
  const ownBans = championIds(ban.own, MAX_OWN_BANS)
  const ownSeen = Array.isArray(ban.ownSeen) ? ban.ownSeen : []
  return {
    v: 1,
    queueId,
    mode: value.mode,
    role: draftRole(typeof value.role === 'string' ? value.role : null),
    gameId:
      typeof value.gameId === 'number' && Number.isSafeInteger(value.gameId) && value.gameId > 0
        ? value.gameId
        : 0,
    population: population(value.population),
    statistics: statistics(value.statistics),
    linked: linkedEvidence(value.linked),
    ban: {
      turnAt: time(ban.turnAt),
      atTurn: banList(ban.atTurn),
      atTurnDelayMs: delay(ban.atTurnDelayMs),
      final: banList(ban.final),
      own: ownBans,
      // One entry per ban of mine, whatever arrived.
      ownSeen: ownBans.map((_, index) => banList(ownSeen[index])),
      done: ban.done === true
    },
    pick: {
      turnAt: time(pick.turnAt),
      atTurn: pickList(pick.atTurn),
      atTurnDelayMs: delay(pick.atTurnDelayMs),
      showingAtTurn: championIdOf(pick.showingAtTurn),
      final: pickList(pick.final),
      own: championIdOf(pick.own),
      lockedAt: time(pick.lockedAt)
    },
    opponent: { atLock: opponentGuess(opponent.atLock), final: opponentGuess(opponent.final) },
    enemyPicks: championIds(value.enemyPicks, 5),
    allBans: championIds(value.allBans, 10)
  }
}

/**
 * The record of one champion select, one look later.
 *
 * - The list "when my turn began" is fixed once: the list on screen at that moment, or, when the
 *   advice was still being worked out, the first one shown during the turn (with the delay).
 * - The "final" list keeps following the screen until my last ban is confirmed / I lock in.
 * - Every ban of mine keeps the cards that were on screen right before it.
 * - The lane opponent "at lock" is what was guessed in the look in which my lock first showed.
 */
export function advanceDraftAdvice(
  previous: DraftAdviceSnapshot | null,
  look: DraftAdviceLook,
  now: number
): DraftAdviceSnapshot | null {
  const queueId = queueOf(look.queueId)
  if (!queueId) return null
  const base =
    previous && previous.queueId === queueId && previous.mode === look.mode ? previous : null

  const banTurnAt = base?.ban.turnAt ?? (look.banTurn && !look.banDone ? now : null)
  const banListNow = look.banDone ? null : look.bansShown
  const banAtTurn = base?.ban.atTurn ?? (banTurnAt !== null && banListNow ? banListNow : null)
  const ownBans = look.ownBans.length ? look.ownBans : (base?.ban.own ?? [])
  // A ban that is new in this look was made with the previous look's cards on screen.
  const ownSeen = ownBans.map((championId) => {
    const before = base ? base.ban.own.indexOf(championId) : -1
    return before >= 0 ? (base!.ban.ownSeen[before] ?? null) : (base?.ban.final ?? null)
  })

  const locked = look.ownPick > 0
  const pickTurnAt = base?.pick.turnAt ?? (look.pickTurn && !locked ? now : null)
  const pickListNow = locked ? null : look.picksShown
  const pickAtTurn = base?.pick.atTurn ?? (pickTurnAt !== null && pickListNow ? pickListNow : null)
  const lockedAt = base?.pick.lockedAt ?? (locked ? now : null)
  const guess = look.opponent && look.opponent.championId > 0 ? look.opponent : null

  return sanitizeDraftAdviceSnapshot({
    v: 1,
    queueId,
    mode: look.mode,
    role: look.role ?? base?.role ?? null,
    gameId: look.gameId > 0 ? look.gameId : (base?.gameId ?? 0),
    population: look.population ?? base?.population ?? null,
    statistics: look.statistics,
    linked: look.linked,
    ban: {
      turnAt: banTurnAt,
      atTurn: banAtTurn,
      atTurnDelayMs:
        base?.ban.atTurn || !banAtTurn ? (base?.ban.atTurnDelayMs ?? null) : now - banTurnAt!,
      final: banListNow ?? base?.ban.final ?? null,
      own: ownBans,
      ownSeen,
      // Not sticky: a Clash captain's second round opens the list again.
      done: look.banDone
    },
    pick: {
      turnAt: pickTurnAt,
      atTurn: pickAtTurn,
      atTurnDelayMs:
        base?.pick.atTurn || !pickAtTurn ? (base?.pick.atTurnDelayMs ?? null) : now - pickTurnAt!,
      showingAtTurn: base?.pick.atTurn
        ? base.pick.showingAtTurn
        : pickAtTurn && !locked
          ? look.showing
          : 0,
      final: pickListNow ?? base?.pick.final ?? null,
      own: look.ownPick || (base?.pick.own ?? 0),
      lockedAt
    },
    opponent: {
      atLock: base?.pick.lockedAt ? base.opponent.atLock : locked ? guess : null,
      final: guess ?? base?.opponent.final ?? null
    },
    enemyPicks: look.enemyPicks.length ? look.enemyPicks : (base?.enemyPicks ?? []),
    allBans: look.allBans.length ? look.allBans : (base?.allBans ?? [])
  })
}

/**
 * [lolps] Whether a record that is coming in can be the same champion select as the one stored
 * under the same key. Bans and locked champions never go away within one select, so everything
 * the stored record holds has to be in the new one as well.
 */
export function isSameDraft(stored: DraftAdviceSnapshot, incoming: DraftAdviceSnapshot) {
  const within = (part: number[], whole: number[]) => part.every((id) => whole.includes(id))
  return (
    stored.queueId === incoming.queueId &&
    stored.mode === incoming.mode &&
    within(stored.allBans, incoming.allBans) &&
    within(stored.enemyPicks, incoming.enemyPicks) &&
    within(stored.ban.own, incoming.ban.own)
  )
}

/**
 * [lolps] Puts a record that is coming in together with what is already stored for the same
 * champion select. The window that reports starts from nothing after a reconnect, a reload or
 * an app restart: what it reports then only knows how things stand now. So everything that is
 * fixed once (the lists of my turns, when they began, the cards before each ban, the guess at
 * my lock) is kept from the stored record, and everything that follows the select (the latest
 * lists, my bans and pick, the last guess, the other side's picks) is taken from the new one
 * wherever the new one has it.
 */
export function mergeDraftAdvice(
  stored: DraftAdviceSnapshot | null,
  incoming: DraftAdviceSnapshot
): DraftAdviceSnapshot {
  if (!stored || stored.queueId !== incoming.queueId || stored.mode !== incoming.mode)
    return incoming

  /** The list of a turn: the stored one, else the new one, timed from when the turn first began. */
  const turn = <T>(
    before: { turnAt: number | null; atTurn: T[] | null; atTurnDelayMs: number | null },
    after: { turnAt: number | null; atTurn: T[] | null; atTurnDelayMs: number | null }
  ) => {
    const turnAt = before.turnAt ?? after.turnAt
    if (before.atTurn) return { turnAt, atTurn: before.atTurn, atTurnDelayMs: before.atTurnDelayMs }
    const shownAt =
      after.atTurn && after.turnAt !== null && after.atTurnDelayMs !== null
        ? after.turnAt + after.atTurnDelayMs
        : null
    return {
      turnAt,
      atTurn: after.atTurn,
      atTurnDelayMs:
        shownAt !== null && turnAt !== null ? Math.max(0, shownAt - turnAt) : after.atTurnDelayMs
    }
  }
  const banTurn = turn(stored.ban, incoming.ban)
  const pickTurn = turn(stored.pick, incoming.pick)
  const ownBans =
    incoming.ban.own.length >= stored.ban.own.length ? incoming.ban.own : stored.ban.own
  const seenBefore = (championId: number, record: DraftAdviceSnapshot) => {
    const index = record.ban.own.indexOf(championId)
    return index >= 0 ? (record.ban.ownSeen[index] ?? null) : null
  }
  const lockedBefore = stored.pick.lockedAt !== null

  return {
    ...incoming,
    role: incoming.role ?? stored.role,
    gameId: incoming.gameId || stored.gameId,
    population: incoming.population ?? stored.population,
    ban: {
      ...banTurn,
      final: incoming.ban.final ?? stored.ban.final,
      own: ownBans,
      ownSeen: ownBans.map(
        (championId) => seenBefore(championId, stored) ?? seenBefore(championId, incoming)
      ),
      done: incoming.ban.done
    },
    pick: {
      ...pickTurn,
      showingAtTurn: stored.pick.atTurn ? stored.pick.showingAtTurn : incoming.pick.showingAtTurn,
      final: incoming.pick.final ?? stored.pick.final,
      own: incoming.pick.own || stored.pick.own,
      lockedAt: stored.pick.lockedAt ?? incoming.pick.lockedAt
    },
    opponent: {
      // "Nobody could be guessed when I locked in" is a fact of its own and is kept as well.
      atLock: lockedBefore ? stored.opponent.atLock : incoming.opponent.atLock,
      final: incoming.opponent.final ?? stored.opponent.final
    },
    enemyPicks: incoming.enemyPicks.length ? incoming.enemyPicks : stored.enemyPicks,
    allBans: incoming.allBans.length ? incoming.allBans : stored.allBans
  }
}

export function sanitizeDraftAdviceSummary(value: unknown): DraftAdviceSummary | null {
  if (!isRecord(value)) return null
  const queueId = queueOf(value.queueId)
  if (!queueId || (value.mode !== 'blind' && value.mode !== 'scouted')) return null
  const rate = (input: unknown) =>
    typeof input === 'number' && Number.isFinite(input) && input >= 0 && input <= 1 ? input : null
  const rows = <T>(input: unknown, read: (row: Record<string, unknown>, id: number) => T) => {
    const seen = new Set<number>()
    const result: T[] = []
    for (const row of Array.isArray(input) ? input : []) {
      const championId = isRecord(row) ? championIdOf(row.championId) : 0
      if (!isRecord(row) || !championId || seen.has(championId)) continue
      seen.add(championId)
      result.push(read(row, championId))
      if (result.length >= DRAFT_ADVICE_SHOWN) break
    }
    return result
  }
  return {
    queueId,
    mode: value.mode,
    role: draftRole(typeof value.role === 'string' ? value.role : null),
    banState: oneOf(['active', 'waiting', 'finished'] as const, value.banState, 'waiting'),
    bans: Array.isArray(value.bans)
      ? rows(value.bans, (row, championId) => ({
          championId,
          reason: oneOf(BAN_REASONS, row.reason, 'scout'),
          laneShare: rate(row.laneShare),
          winRate: rate(row.winRate)
        }))
      : null,
    picks: rows(value.picks, (row, championId) => {
      const versus = isRecord(row.versus) ? row.versus : null
      const against = versus ? championIdOf(versus.championId) : 0
      const winRate = versus ? rate(versus.winRate) : null
      return {
        championId,
        kind: oneOf(PICK_KINDS, row.kind, 'own'),
        ranked: row.ranked === true,
        outlook: oneOf(
          ['favorable', 'even', 'unfavorable', 'unknown'] as const,
          row.outlook,
          'unknown'
        ),
        versus:
          versus && against && winRate !== null
            ? { championId: against, winRate, games: count(versus.games, 100_000_000) }
            : null
      }
    }),
    ownPick: championIdOf(value.ownPick),
    opponents: rows(value.opponents, (row, championId) => ({
      championId,
      probability: Math.min(1, Math.max(0, finite(row.probability)))
    })).slice(0, 2),
    opponentSource: oneOf(OPPONENT_SOURCES, value.opponentSource, 'unresolved'),
    statistics: oneOf(STATISTICS_STATES, value.statistics, 'none')
  }
}

/** The key of a champion select as it may be stored and passed on: letters, digits, `:_-`. */
export function sanitizeDraftKey(value: unknown) {
  return typeof value === 'string' ? value.replace(/[^A-Za-z0-9:_-]/g, '').slice(0, 80) : ''
}

/**
 * Rebuilds the manual choices a window sends. The lane opponent passes only as a locked
 * champion or a seat; anything else, a player id above all, is dropped.
 */
export function sanitizeDraftManualChoices(
  draftKey: unknown,
  value: unknown
): DraftManualChoices | null {
  const key = sanitizeDraftKey(draftKey)
  if (!key || !isRecord(value)) return null
  return {
    draftKey: key,
    role: draftRole(typeof value.role === 'string' ? value.role : null),
    opponent: code(value.opponent, /^(?:champion|cell):\d{1,6}$/),
    pool: Array.isArray(value.pool) ? championIds(value.pool, DRAFT_ADVICE_MAX_PICKS) : null
  }
}

type OutcomeParticipant = {
  puuid?: unknown
  championId?: unknown
  teamId?: unknown
  teamPosition?: unknown
  win?: unknown
  gameEndedInEarlySurrender?: unknown
} | null

export interface DraftOutcomeGame {
  gameId?: unknown
  queueId?: unknown
  gameCreation?: unknown
  endOfGameResult?: unknown
  participants?: OutcomeParticipant[] | null
}

/**
 * [lolps] The result of a game and who stood in my lane, from a match history summary. The lane
 * opponent is the one opposing player with my own team position; anything less clear is null.
 */
export function readDraftOutcome(
  game: DraftOutcomeGame | null | undefined,
  puuid: string
): DraftOutcome | null {
  const participants = Array.isArray(game?.participants) ? game.participants : null
  if (!participants || !puuid) return null
  const own = participants.filter((player) => player?.puuid === puuid)
  if (own.length !== 1) return null
  const me = own[0]!
  const ownChampionId = championIdOf(me.championId)
  if (!ownChampionId) return null
  const remake =
    participants.some((player) => player?.gameEndedInEarlySurrender === true) ||
    /abort|remake/i.test(String(game?.endOfGameResult ?? ''))
  if (!remake && typeof me.win !== 'boolean') return null
  const playedRole = draftRole(typeof me.teamPosition === 'string' ? me.teamPosition : null)
  const enemies = participants.filter(
    (player) => player && player.teamId !== me.teamId && championIdOf(player.championId) > 0
  )
  const inLane = playedRole
    ? enemies.filter(
        (player) =>
          draftRole(typeof player!.teamPosition === 'string' ? player!.teamPosition : null) ===
          playedRole
      )
    : []
  return {
    result: remake ? 'remake' : me.win ? 'win' : 'loss',
    ownChampionId,
    playedRole,
    laneOpponentChampionId: inLane.length === 1 ? championIdOf(inLane[0]!.championId) : null,
    enemyChampionIds: championIds(
      enemies.map((player) => player!.championId),
      5
    )
  }
}

/** A champion select runs a few minutes; its game is created right after it. */
const DRAFT_GAME_EARLIEST_MS = -2 * 60_000
const DRAFT_GAME_LATEST_MS = 25 * 60_000

/**
 * [lolps] The game a champion select led to: by its id when the client told it, otherwise the
 * one game of that queue created right after the select in which I played what I locked in.
 *
 * A select without an id is held to two more rules, so that it cannot take a game that is not
 * its own: the game must not have been created after a later select of the same account began
 * (`before`: then it is that select's game), and it must not be a game another record already
 * holds (`taken`).
 */
export function matchDraftGame<T extends DraftOutcomeGame>(
  record: { gameId: number | null; queueId: number; createdAt: number; ownPick: number },
  games: T[],
  puuid: string,
  limits: { before?: number | null; taken?: ReadonlySet<number> } = {}
): T | null {
  if (record.gameId) return games.find((game) => game.gameId === record.gameId) ?? null
  if (!record.ownPick) return null
  const latest = Math.min(
    record.createdAt + DRAFT_GAME_LATEST_MS,
    limits.before ?? Number.POSITIVE_INFINITY
  )
  const candidates = games.filter((game) => {
    const created = typeof game.gameCreation === 'number' ? game.gameCreation : NaN
    return (
      game.queueId === record.queueId &&
      created >= record.createdAt + DRAFT_GAME_EARLIEST_MS &&
      created <= latest &&
      !(typeof game.gameId === 'number' && limits.taken?.has(game.gameId)) &&
      game.participants?.some(
        (player) => player?.puuid === puuid && player.championId === record.ownPick
      )
    )
  })
  return candidates.length === 1 ? candidates[0] : null
}
