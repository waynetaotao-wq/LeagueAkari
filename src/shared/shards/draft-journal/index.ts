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
import { EMPTY_PUUID } from '@shared/constants/common'

import { type DraftRole, draftRole } from '../ongoing-game/draft-history'

export const DRAFT_JOURNAL_MAIN_NAMESPACE = 'draft-journal-main'
export const DRAFT_JOURNAL_RENDERER_NAMESPACE = 'draft-journal-renderer'

/** The queues the draft advisor works in. */
export const DRAFT_JOURNAL_QUEUES = [420, 440, 700, 710] as const
export type DraftJournalQueueId = (typeof DRAFT_JOURNAL_QUEUES)[number]

/** How many champion selects are kept on this PC, all accounts together. */
export const DRAFT_JOURNAL_MAX_RECORDS = 300

/** The client sometimes returns an empty UUID while restoring the local profile. */
export function isDraftAccountId(puuid: unknown): puuid is string {
  return (
    typeof puuid === 'string' &&
    Boolean(puuid.trim()) &&
    puuid.trim() === puuid &&
    !/^0+(?:-0+)*$/.test(puuid)
  )
}

/** An anonymous seat cannot confirm identity. Reject any explicit contradiction
 * or duplicate seat before associating personal games with a selection. */
export function matchesDraftSeat(
  session:
    | {
        localPlayerCellId: number
        myTeam: { cellId: number; puuid?: string }[]
        theirTeam?: { puuid?: string }[]
      }
    | null
    | undefined,
  owner: string | null | undefined
) {
  if (!isDraftAccountId(owner) || !session || session.myTeam?.length !== 5) return false
  const local = session.myTeam.filter((slot) => slot.cellId === session.localPlayerCellId)
  return (
    local.length === 1 &&
    (!isDraftAccountId(local[0].puuid) || local[0].puuid === owner) &&
    !session.myTeam.some((slot) => slot !== local[0] && slot.puuid === owner) &&
    !session.theirTeam?.some((slot) => slot.puuid === owner)
  )
}

/** The cards a list shows: a ban or a pick is "in the list" when it is one of these. */
export const DRAFT_ADVICE_SHOWN = 3
/** Ranked pick candidates kept per record, the shown cards first. */
export const DRAFT_ADVICE_MAX_PICKS = 10
/** A lane opponent is named from this likelihood on (the same line the panel draws). */
export const DRAFT_OPPONENT_MIN_PROBABILITY = 0.1
/** A locked opponent with this much weight can be the subject of a matchup card. */
export const SETTLED_OPPONENT_PROBABILITY = 0.9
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

/** A draft inference can remain wrong even with only one plausible assignment.
 * Keep its displayed confidence below certainty and below 90 until settled. */
export function draftOpponentPercent(weight: number, source: DraftOpponentSource) {
  if (source === 'client' || source === 'manual') return Math.round(weight * 100)
  const cap = weight < SETTLED_OPPONENT_PROBABILITY ? SETTLED_OPPONENT_PROBABILITY * 100 - 1 : 99
  return Math.min(cap, Math.round(weight * 100))
}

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
  /** Before personal calibration, so later replays never train on their own adjustment. */
  originalProbability?: number
  /** Runner-up among locked opponents, even below the display threshold. */
  runnerUp?: number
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
    /** Before a late lane change or champion trade. Absent on older snapshots. */
    atLock?: { championId: number; role: DraftRole | null }
  }
  opponent: {
    /** The guess last displayed before I locked. Never taken from the lock-in update. */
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
  /** When the game finished, when provided by the history service. */
  endedAt?: number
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
  /** Date the journal acquired the result. Used if no game end is available. */
  completedAt?: number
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
  /** The first cards or opponent estimate include a personal correction. */
  personalized?: boolean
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
  const probability = Math.min(1, Math.max(0, finite(value.probability)))
  const original = value.originalProbability
  // Do not turn a malformed calibrated forecast into a seemingly raw training label.
  if (
    original !== undefined &&
    (typeof original !== 'number' ||
      !Number.isFinite(original) ||
      original < DRAFT_OPPONENT_MIN_PROBABILITY ||
      original >= 0.9 ||
      Math.abs(original - probability) > 0.080001)
  )
    return null
  const first = original ?? probability
  const second = value.runnerUp
  if (
    second !== undefined &&
    (typeof second !== 'number' ||
      !Number.isFinite(second) ||
      second < 0 ||
      second > first + 1e-8 ||
      first + second > 1 + 1e-8)
  )
    return null
  return {
    championId,
    source: oneOf(OPPONENT_SOURCES, value.source, 'unresolved'),
    ...(second ? { runnerUp: second } : {}),
    probability,
    ...(original !== undefined ? { originalProbability: original } : {})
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
      lockedAt: time(pick.lockedAt),
      ...(isRecord(pick.atLock) && championIdOf(pick.atLock.championId)
        ? {
            atLock: {
              championId: championIdOf(pick.atLock.championId),
              role: draftRole(typeof pick.atLock.role === 'string' ? pick.atLock.role : null)
            }
          }
        : {})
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
 * - The guess shown right before the first lock is frozen, even when the lock arrives
 *   together with the other team's next picks. A missing guess is frozen as missing.
 */
export function advanceDraftAdvice(
  previous: DraftAdviceSnapshot | null,
  look: DraftAdviceLook,
  now: number
): DraftAdviceSnapshot | null {
  const queueId = queueOf(look.queueId)
  if (!queueId) return null
  const base =
    previous &&
    previous.queueId === queueId &&
    previous.mode === look.mode &&
    (!previous.gameId || !look.gameId || previous.gameId === look.gameId)
      ? previous
      : null

  const banTurnAt = base?.ban.turnAt ?? (look.banTurn && !look.banDone ? now : null)
  const banListNow = look.banDone ? null : look.bansShown
  const banAtTurn = base?.ban.atTurn ?? (banTurnAt !== null && banListNow ? banListNow : null)
  const ownBans = look.ownBans.length ? look.ownBans : (base?.ban.own ?? [])
  // A ban that is new in this look was made with the previous look's cards on screen.
  const ownSeen = ownBans.map((championId) => {
    const before = base ? base.ban.own.indexOf(championId) : -1
    return before >= 0 ? (base!.ban.ownSeen[before] ?? null) : (base?.ban.final ?? null)
  })

  const alreadyLocked = base?.pick.lockedAt != null
  const locked = alreadyLocked || look.ownPick > 0
  const pickTurnAt = base?.pick.turnAt ?? (look.pickTurn && !locked ? now : null)
  const pickListNow = locked ? null : look.picksShown
  const pickAtTurn = base?.pick.atTurn ?? (pickTurnAt !== null && pickListNow ? pickListNow : null)
  const lockedAt = base?.pick.lockedAt ?? (locked ? now : null)
  const guess = look.opponent && look.opponent.championId > 0 ? look.opponent : null
  const priorGuess = base?.opponent.final
  const lockGuess = alreadyLocked
    ? base.opponent.atLock
    : locked &&
        base &&
        priorGuess &&
        base.role &&
        base.role === look.role &&
        base.enemyPicks.includes(priorGuess.championId)
      ? priorGuess
      : null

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
      atLock: alreadyLocked
        ? base.pick.atLock
        : locked
          ? { championId: look.ownPick, role: look.role }
          : undefined,
      lockedAt
    },
    opponent: {
      atLock: lockGuess,
      // A cleared estimate must not be resurrected by the next lock or a role change.
      final: guess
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
    (!stored.gameId || !incoming.gameId || stored.gameId === incoming.gameId) &&
    stored.mode === incoming.mode &&
    (!stored.pick.own || !!incoming.pick.own) &&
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
  if (
    !stored ||
    stored.queueId !== incoming.queueId ||
    stored.mode !== incoming.mode ||
    (stored.gameId && incoming.gameId && stored.gameId !== incoming.gameId)
  )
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
  const lockedBefore = stored.pick.lockedAt !== null
  const fixedPick = lockedBefore ? stored.pick : incoming.pick
  const pickTurn = turn(stored.pick, fixedPick)
  const ownBans =
    incoming.ban.own.length >= stored.ban.own.length ? incoming.ban.own : stored.ban.own
  const seenBefore = (championId: number, record: DraftAdviceSnapshot) => {
    const index = record.ban.own.indexOf(championId)
    return index >= 0 ? (record.ban.ownSeen[index] ?? null) : null
  }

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
      showingAtTurn: stored.pick.atTurn ? stored.pick.showingAtTurn : fixedPick.showingAtTurn,
      final: fixedPick.final ?? stored.pick.final,
      own: incoming.pick.own || stored.pick.own,
      ...(fixedPick.atLock ? { atLock: fixedPick.atLock } : {}),
      lockedAt: stored.pick.lockedAt ?? incoming.pick.lockedAt
    },
    opponent: {
      // "Nobody could be guessed when I locked in" is a fact of its own and is kept as well.
      atLock: lockedBefore ? stored.opponent.atLock : incoming.opponent.atLock,
      final: incoming.opponent.final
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
    ...(value.personalized === true ? { personalized: true } : {}),
    statistics: oneOf(STATISTICS_STATES, value.statistics, 'none')
  }
}

/** A missing or zero session id can occur until the gameflow id arrives. Never add
 * a summoner identifier here: ownership is resolved separately in the main process. */
export function draftKeyForSession(
  queueId: number,
  session: { id?: string; gameId?: number } | null | undefined
) {
  const id = typeof session?.id === 'string' ? session.id.trim() : ''
  const gameId = session?.gameId
  const fallback = gameId && Number.isSafeInteger(gameId) && gameId > 0 ? gameId : 0
  return `${queueId}:${id && !/^[0-]+$/.test(id) ? id : fallback}`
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
  gameDuration?: unknown
  gameStartTimestamp?: unknown
  gameEndTimestamp?: unknown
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
  if (!game || !Array.isArray(game.participants) || !puuid || puuid === EMPTY_PUUID) return null
  const participants = game.participants
  const own = participants.filter((player) => player?.puuid === puuid)
  if (own.length !== 1) return null
  const me = own[0]!
  const ownChampionId = championIdOf(me.championId)
  if (!ownChampionId) return null
  const remake =
    participants.some((player) => player?.gameEndedInEarlySurrender === true) ||
    /abort|remake/i.test(String(game.endOfGameResult ?? ''))
  const endedAt = draftGameEndedAt(game)
  const startedAt = time(game.gameStartTimestamp) ?? time(game.gameCreation)
  // Match the minimum duration of validDraftGames. A short incomplete summary isn't
  // proof of a remake either: leave the result pending until it has a reliable flag.
  if (
    !remake &&
    (typeof me.win !== 'boolean' ||
      (game.gameDuration != null && finite(game.gameDuration) < 300) ||
      (startedAt && endedAt && endedAt - startedAt < 300_000))
  )
    return null
  const enemyTeam = me.teamId === 100 ? 200 : me.teamId === 200 ? 100 : null
  const enemies = participants.filter(
    (player): player is NonNullable<OutcomeParticipant> =>
      !!player && enemyTeam !== null && player.teamId === enemyTeam
  )
  const position = (player: OutcomeParticipant) =>
    draftRole(typeof player?.teamPosition === 'string' ? player.teamPosition : null)
  const role = position(me)
  // An LCU summary with only the local participant can still give the result. Never
  // invent an opponent from an invalid team, duplicated seat or ambiguous position.
  const playedRole =
    role &&
    enemyTeam !== null &&
    !participants.some(
      (player) =>
        player && player !== me && player.teamId === me.teamId && position(player) === role
    )
      ? role
      : null
  const ids = championIds(
    enemies.map((player) => player.championId),
    5
  )
  const identities = enemies.flatMap((player) =>
    typeof player.puuid === 'string' && player.puuid && player.puuid !== EMPTY_PUUID
      ? [player.puuid]
      : []
  )
  const consistent =
    enemies.length === ids.length &&
    !ids.includes(ownChampionId) &&
    new Set(identities).size === identities.length
  const inLane =
    playedRole && consistent ? enemies.filter((player) => position(player) === playedRole) : []
  return {
    ...(endedAt ? { endedAt } : {}),
    result: remake ? 'remake' : me.win ? 'win' : 'loss',
    ownChampionId,
    playedRole,
    laneOpponentChampionId: inLane.length === 1 ? championIdOf(inLane[0].championId) : null,
    enemyChampionIds: consistent ? ids : []
  }
}

/** A champion select runs a few minutes; its game is created right after it. */
const DRAFT_GAME_EARLIEST_MS = -2 * 60_000
const DRAFT_GAME_LATEST_MS = 25 * 60_000

export function draftGameEndedAt(game: DraftOutcomeGame) {
  const start = time(game.gameStartTimestamp) ?? time(game.gameCreation)
  const end = time(game.gameEndTimestamp)
  if (end && end > (start ?? 0)) return end
  const duration = finite(game.gameDuration)
  return start && duration > 0 ? time(Math.round(start + duration * 1000)) : null
}

export function plausibleDraftStart(created: number, select: number) {
  return created >= select + DRAFT_GAME_EARLIEST_MS && created <= select + DRAFT_GAME_LATEST_MS
}

/**
 * Use the same evidence for the headline and for calibration. Old records still have
 * useful results and final guesses, but lack the lock's champion and role. A reconnect
 * after the lock cannot supply that missing evidence, even if the guess later agrees.
 */
export function trustedLockGuess(record: DraftAdviceRecordDto): DraftOpponentGuess | null {
  const { advice, outcome, createdAt, completedAt, gameId } = record
  const { atLock, turnAt, lockedAt, own } = advice.pick
  const guess = advice.opponent.atLock
  const blind = record.queueId === 420 || record.queueId === 440
  if (!guess || !atLock || !atLock.role || !own || !outcome || !gameId || !turnAt || !lockedAt)
    return null
  const sameGame =
    record.status === 'done' &&
    outcome.result !== 'remake' &&
    Number.isSafeInteger(gameId) &&
    gameId > 0 &&
    advice.queueId === record.queueId &&
    (!advice.gameId || advice.gameId === gameId) &&
    advice.mode === (blind ? 'blind' : 'scouted')
  const sameLane =
    atLock.championId === own &&
    own === outcome.ownChampionId &&
    atLock.role === advice.role &&
    atLock.role === outcome.playedRole &&
    outcome.laneOpponentChampionId !== null &&
    outcome.enemyChampionIds.includes(outcome.laneOpponentChampionId)
  const inTurn =
    time(createdAt) !== null &&
    plausibleDraftStart(turnAt, createdAt) &&
    lockedAt > turnAt &&
    plausibleDraftStart(lockedAt, createdAt) &&
    lockedAt < (outcome.endedAt ?? Infinity) &&
    lockedAt < (completedAt ?? Infinity)
  const automatic =
    guess.probability >= DRAFT_OPPONENT_MIN_PROBABILITY &&
    guess.probability <= 1 &&
    (blind ? ['mixed', 'locked'] : ['assignment', 'history']).includes(guess.source)
  const seen =
    advice.enemyPicks.includes(guess.championId) &&
    advice.enemyPicks.every((id) => outcome.enemyChampionIds.includes(id)) &&
    !outcome.enemyChampionIds.includes(own) &&
    !advice.allBans.some((id) => id === own || outcome.enemyChampionIds.includes(id))
  return sameGame && sameLane && inTurn && automatic && seen ? guess : null
}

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
  if (!puuid || puuid === EMPTY_PUUID || !queueOf(record.queueId)) return null
  const seat = (game: T) => {
    const own = Array.isArray(game.participants)
      ? game.participants.filter((player) => player?.puuid === puuid)
      : []
    return own.length === 1 ? own[0] : null
  }
  if (record.gameId !== null) {
    if (!Number.isSafeInteger(record.gameId) || record.gameId <= 0) return null
    const matches = games.filter((game) => game.gameId === record.gameId)
    const game = matches[0]
    // The id remains authoritative across champion trades, but an id alone cannot
    // attach a match belonging to somebody else or a conflicting queue.
    return matches.length === 1 &&
      (game.queueId === undefined || game.queueId === record.queueId) &&
      seat(game)
      ? game
      : null
  }
  if (!championIdOf(record.ownPick) || !time(record.createdAt)) return null
  const candidates = games.filter((game) => {
    const created = time(game.gameCreation)
    return (
      typeof game.gameId === 'number' &&
      Number.isSafeInteger(game.gameId) &&
      game.gameId > 0 &&
      game.queueId === record.queueId &&
      created !== null &&
      plausibleDraftStart(created, record.createdAt) &&
      created < (limits.before ?? Number.POSITIVE_INFINITY) &&
      !limits.taken?.has(game.gameId) &&
      seat(game)?.championId === record.ownPick
    )
  })
  return candidates.length === 1 &&
    games.filter((game) => game.gameId === candidates[0].gameId).length === 1
    ? candidates[0]
    : null
}
