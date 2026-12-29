import type { OngoingGameProviderValue } from '@renderer-shared/providers/ongoing-game/types'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { draftKeyForSession } from '@shared/shards/draft-journal'
import {
  DRAFT_ROLES,
  type DraftRole,
  ONGOING_GAME_BLIND_DRAFT_QUEUES,
  ONGOING_GAME_DRAFT_HISTORY_QUEUES,
  ONGOING_GAME_DRAFT_SUPPLEMENT_BELOW_GAMES,
  ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES,
  draftRole,
  validDraftGames
} from '@shared/shards/ongoing-game'
import type {
  Action,
  ChampSelectSession,
  ChampSelectTeam
} from '@shared/types/league-client/champ-select'

import { planBanSequence } from './ban-planner'
import type { DraftLearning } from './learning'

export { DRAFT_ROLES, type DraftRole, draftRole }
export const MAX_CANDIDATES = 10
const DAY = 86_400_000
const MISSING_MATCHUP_RISK_EDGE = -0.08
/** A tenth of a win rate point in expectation: below that a matchup is not "the one to watch". */
const MIN_WATCH_OUT_IMPACT = 0.001
// LCU identifies 积分对战 五排 as RANKED_PREMADE_5x5 (710), separate from Ranked Flex (440).
const PREMADE_FIVE_QUEUE_ID = 710
const CLASH_QUEUE_ID = 700
const SOLO_DUO_QUEUE_ID = 420
const FLEX_QUEUE_ID = 440
export type DraftQueueId =
  | typeof PREMADE_FIVE_QUEUE_ID
  | typeof CLASH_QUEUE_ID
  | typeof SOLO_DUO_QUEUE_ID
  | typeof FLEX_QUEUE_ID
/**
 * [lolps] Queues whose champion select shows the opponents' identities, so their own histories
 * can be read ("scouted"). In the other supported queues the opponents stay anonymous and only the
 * champions they lock in are known ("blind"): advice there rests on public statistics, the
 * local player's own pool and whatever both teams have shown.
 */
export const SCOUTED_DRAFT_QUEUES: readonly number[] = [PREMADE_FIVE_QUEUE_ID, CLASH_QUEUE_ID]
export const BLIND_DRAFT_QUEUES = ONGOING_GAME_BLIND_DRAFT_QUEUES
/**
 * Which queues count as evidence for a player's champion pool, and how much one game counts.
 * A team mode is thinly played, so solo queue games may fill in at half weight; in the anonymous
 * queues the local player's pool is simply their ranked play.
 */
export const DRAFT_HISTORY_QUEUES = ONGOING_GAME_DRAFT_HISTORY_QUEUES

export interface PoolChampion {
  championId: number
  games: number
  wins: number
  /** Thirty-day half-life evidence; raw games/wins remain the displayed counts. */
  recencyGames?: number
  recencyWins?: number
  /** Suggested from the lane's statistics because the player's own pool there is too small. */
  suggested?: boolean
  /**
   * [lolps] Practice that the recent games do not show: what the client's champion mastery says
   * about older games on the champion, in recent games' worth (see masteryExperience).
   */
  experience?: number
  /** The client's mastery points on the champion, to tell the user why it is listed. */
  masteryPoints?: number
  /** Listed for its mastery: an older main the recent ranked games of this lane do not contain. */
  fromMastery?: boolean
}

/** What the advisor reads from the client's champion mastery. */
export interface ChampionMastery {
  championPoints: number
  /** Epoch milliseconds of the last game on the champion, in any queue. */
  lastPlayTime: number
}

/**
 * A game earns some hundreds of mastery points, more for a win and a good grade. 750 is taken as
 * the usual amount; it only has to be right to within a factor, since practice saturates.
 */
const MASTERY_POINTS_PER_GAME = 750
/** Beyond this many older games nothing more is learnt that still counts. */
const MASTERY_MAX_OLDER_GAMES = 300
/** One game from before the recent record is worth this much of a recent one. */
const OLDER_GAME_WORTH = 0.15
/** What was learnt fades when the champion is left alone: half of it in a year. */
const MASTERY_RUST_HALF_LIFE_DAYS = 365

/**
 * [lolps] How much practice the champion mastery adds to the recent record, in recent games'
 * worth. The recent games (the last fifty ranked ones) say nothing about a main of last season
 * or a champion played in normal games; the mastery points do. Older games count for less than
 * recent ones and fade while the champion is not played. An estimate, not a measurement.
 */
export function masteryExperience(
  mastery: ChampionMastery | undefined,
  recentGames: number,
  now = Date.now()
) {
  if (!mastery || !Number.isFinite(mastery.championPoints) || mastery.championPoints <= 0) return 0
  const older = Math.max(
    0,
    Math.min(MASTERY_MAX_OLDER_GAMES, mastery.championPoints / MASTERY_POINTS_PER_GAME) -
      Math.max(0, recentGames)
  )
  // No date: assume one half-life rather than "played yesterday".
  const idleDays =
    Number.isFinite(mastery.lastPlayTime) && mastery.lastPlayTime > 0
      ? Math.max(0, (now - mastery.lastPlayTime) / DAY)
      : MASTERY_RUST_HALF_LIFE_DAYS
  return OLDER_GAME_WORTH * older * 0.5 ** (idleDays / MASTERY_RUST_HALF_LIFE_DAYS)
}

/**
 * [lolps] One person's champion mastery over several of their own accounts ("these are mine
 * too"). Points are earned per game whichever account it was played on, so they add up to the
 * person's games on the champion; what was learnt starts to fade from the last game on any of
 * the accounts, so the latest date counts. The cap on older games (MASTERY_MAX_OLDER_GAMES) is
 * applied to the sum afterwards, exactly as for one account. Null when no account has answered.
 */
export function combineMastery(
  accounts: Array<Readonly<Record<number, ChampionMastery>> | null | undefined>
): Record<number, ChampionMastery> | null {
  const known = accounts.filter((account) => account !== null && account !== undefined)
  if (!known.length) return null
  const result: Record<number, ChampionMastery> = {}
  for (const account of known)
    for (const [id, entry] of Object.entries(account)) {
      const points = Number.isFinite(entry?.championPoints) ? Math.max(0, entry.championPoints) : 0
      const played =
        Number.isFinite(entry?.lastPlayTime) && entry.lastPlayTime > 0 ? entry.lastPlayTime : 0
      const previous = result[Number(id)]
      result[Number(id)] = {
        championPoints: (previous?.championPoints ?? 0) + points,
        lastPlayTime: Math.max(previous?.lastPlayTime ?? 0, played)
      }
    }
  return result
}

export interface DraftPlayer {
  puuid: string
  name: string
  cellId: number
  position: DraftRole | null
  lockedChampionId: number
  hoverChampionId: number
}

export interface DraftContext {
  key: string
  queueId: DraftQueueId
  /** scouted: opponents are identified and their histories are read. blind: they are anonymous. */
  mode: 'scouted' | 'blind'
  self: DraftPlayer
  allies: DraftPlayer[]
  /** Blind drafts list anonymous slots here: only a locked champion is ever known about them. */
  enemies: DraftPlayer[]
  banned: Set<number>
  locked: Set<number>
  allyIntents: Set<number>
  /** Champions teammates have selected for a ban they have not confirmed yet. */
  allyBanIntents: Set<number>
  banState: 'active' | 'waiting' | 'finished'
  banBudget: number
  banFinished: boolean
  /**
   * How many opposing picks are scheduled before and after the local player's own pick; null
   * once that pick is done or when the client does not say.
   */
  pickOrder: { enemyBefore: number; enemyAfter: number } | null
}

export interface PlayerHistory {
  games: number
  champions: PoolChampion[]
  roles: Partial<Record<DraftRole, number>>
  /** Queue-weighted games for inference only. The displayed sample and its roles stay raw. */
  roleEvidence?: { games: number; roles: Partial<Record<DraftRole, number>> }
  byRole: Partial<Record<DraftRole, PoolChampion[]>>
  unknownRoleGames: number
  /** Valid games per queue, for telling the user what the pool is made of. */
  gamesByQueue?: Record<number, number>
  /**
   * [lolps] How much of the sample came from the user's ticked other accounts: how many of them
   * contributed, how many games, and the games of each in the order they were given. Absent
   * for a single account.
   */
  linked?: { accounts: number; games: number; byAccount: number[] }
}

export interface TargetPool {
  /** Top locked opponent's original weight, when it was recalibrated. */
  originalProbability?: number
  /**
   * Scouted drafts: manual / client / assignment / history / unresolved (about a player).
   * Blind drafts: locked (the lane opponent has locked in), lane (nobody there yet: the lane's
   * usual picks), mixed (some of both), manual (the user named the champion).
   */
  source:
    'manual' | 'client' | 'assignment' | 'history' | 'unresolved' | 'locked' | 'lane' | 'mixed'
  players: Array<{ player: DraftPlayer; weight: number }>
  champions: Array<{ championId: number; weight: number }>
  unknownRole: boolean
}

export interface MatchupSample {
  championId: number
  games: number
  wins: number
}

export interface PickAdvice extends PoolChampion {
  personalShift?: number
  score: number | null
  outlook: 'favorable' | 'even' | 'unfavorable' | 'unknown'
  coverage: number
  favorableCoverage: number
  rows: Array<{
    championId: number
    weight: number
    games: number | null
    winRate: number | null
  }>
  worst: { championId: number; winRate: number } | null
  matchupScore: number | null
  familiarityScore: number
  composition: CompositionAdvice
}

export type CompositionSignal =
  | 'adds-frontline'
  | 'frontline-needed'
  | 'adds-backline'
  | 'backline-needed'
  | 'adds-utility'
  | 'utility-needed'
  | 'enemy-frontline'
  | 'enemy-backline'
  | 'limited-data'

export interface CompositionAdvice {
  score: number
  signals: CompositionSignal[]
  knownAllies: number
}

export interface DraftRankingOptions {
  learning?: DraftLearning | null
  context?: DraftContext
  selfRole?: DraftRole | null
  /** Client champion classes, not lane assignments or measured synergy statistics. */
  championRoles?: Record<number, string[]>
  /**
   * 0..1: how likely the lane opponent still picks after the local player and can answer the
   * pick. It raises the weight of the bad matchups; 0 keeps the plain ranking.
   */
  counterExposure?: number
  /**
   * For bans: the local player's own candidates with their matchup tables, and how likely each
   * opponent is the lane opponent. A champion that is bad for the whole pool is worth more as a
   * ban, one the pool handles well is worth less. Absent = not considered.
   */
  laneThreat?: {
    candidates: PoolChampion[]
    samples: Record<number, MatchupSample[]>
    opponents: Array<{ puuid: string; weight: number }>
  }
  /** Public win rates per champion, as the neutral expectation for a thin personal record. */
  championWinRates?: Record<number, number>
}

export interface BanAdvice extends PoolChampion {
  personalShift?: number
  player: DraftPlayer
  otherPlayers: DraftPlayer[]
  poolGames: number
  score: number
  replacementGap: number
  allyCost: number
  compositionScore: number
}

function visibleMember(member: ChampSelectTeam) {
  // Never use obfuscated identities or another feature's deobfuscation results here.
  return (
    member.nameVisibilityType !== 'HIDDEN' &&
    Boolean(member.puuid && !/^0+(?:-0+)*$/.test(member.puuid)) &&
    Boolean(member.gameName?.trim())
  )
}

function draftBanPlan(
  session: ChampSelectSession
): Pick<DraftContext, 'banState' | 'banBudget' | 'banFinished'> {
  const waiting = { banState: 'waiting' as const, banBudget: 0, banFinished: false }
  const finished = { banState: 'finished' as const, banBudget: 0, banFinished: true }
  if (['FINALIZATION', 'GAME_STARTING'].includes(session.timer.phase)) return finished

  const unique = new Map<number, Action>()
  for (const action of session.actions.flat()) {
    const previous = unique.get(action.id)
    if (previous) {
      if (
        previous.type !== action.type ||
        previous.actorCellId !== action.actorCellId ||
        previous.isAllyAction !== action.isAllyAction ||
        previous.completed !== action.completed
      )
        return waiting
      previous.isInProgress ||= action.isInProgress
    } else unique.set(action.id, { ...action })
  }
  const actions = [...unique.values()]
  const alliedCells = new Set(session.myTeam.map((player) => player.cellId))
  const enemyCells = new Set(session.theirTeam.map((player) => player.cellId))
  const ownAction = (action: Action) => {
    const allied = alliedCells.has(action.actorCellId)
    if (allied === enemyCells.has(action.actorCellId) || allied !== action.isAllyAction) return null
    return allied
  }
  const bans = actions.filter((action) => action.type === 'ban')
  const completedOwn = bans.filter(
    (action) => action.completed && ownAction(action) === true
  ).length
  // Both supported queues give each side five slots. A completed empty ban consumes its slot.
  if (completedOwn >= 5) return finished
  if (bans.some((action) => ownAction(action) === null)) return waiting

  let current = actions.findIndex((action) => !action.completed && action.isInProgress)
  if (current < 0) current = actions.findIndex((action) => !action.completed)
  if (current < 0 || actions[current].type !== 'ban') return waiting
  let start = current
  let end = current + 1
  while (start > 0 && actions[start - 1].type === 'ban') start--
  while (end < actions.length && actions[end].type === 'ban') end++
  const banBudget = Math.min(
    5 - completedOwn,
    actions.slice(start, end).filter((action) => !action.completed && ownAction(action) === true)
      .length
  )
  // Do not plan across intervening picks, or assume missing Clash rounds have already ended.
  return banBudget > 0 ? { banState: 'active', banBudget, banFinished: false } : waiting
}

/**
 * The local player's single ban in the anonymous queues, where everyone bans for themselves at
 * the same time. Advice is useful from the planning seconds until that ban is confirmed.
 */
function ownBanPlan(
  session: ChampSelectSession
): Pick<DraftContext, 'banState' | 'banBudget' | 'banFinished'> {
  const waiting = { banState: 'waiting' as const, banBudget: 0, banFinished: false }
  const finished = { banState: 'finished' as const, banBudget: 0, banFinished: true }
  if (['FINALIZATION', 'GAME_STARTING'].includes(session.timer.phase)) return finished
  const own = session.actions
    .flat()
    .filter((action) => action.type === 'ban' && action.actorCellId === session.localPlayerCellId)
  if (!own.length) return waiting
  return own.every((action) => action.completed)
    ? finished
    : { banState: 'active', banBudget: 1, banFinished: false }
}

/** Opposing picks scheduled before and after the local player's own unfinished pick. */
function pickOrder(session: ChampSelectSession): DraftContext['pickOrder'] {
  // Whoever is not on the local player's team is on the other: the client may not have listed
  // the other side's seats yet.
  const alliedCells = new Set(session.myTeam.map((player) => player.cellId))
  let ownTurn = -1
  session.actions.forEach((turn, index) => {
    if (
      turn.some(
        (action) =>
          action.type === 'pick' &&
          !action.completed &&
          action.actorCellId === session.localPlayerCellId
      )
    )
      ownTurn = index
  })
  if (ownTurn < 0) return null
  const result = { enemyBefore: 0, enemyAfter: 0 }
  const seen = new Set<number>()
  session.actions.forEach((turn, index) => {
    for (const action of turn) {
      if (action.type !== 'pick' || alliedCells.has(action.actorCellId) || seen.has(action.id))
        continue
      seen.add(action.id)
      if (index < ownTurn) result.enemyBefore++
      else if (index > ownTurn) result.enemyAfter++
    }
  })
  return result
}

/** Ban choices teammates have made but not confirmed: banning the same champion wastes a ban. */
function allyBanIntents(session: ChampSelectSession) {
  const alliedCells = new Set(session.myTeam.map((player) => player.cellId))
  return new Set(
    session.actions
      .flat()
      .filter(
        (action) =>
          action.type === 'ban' &&
          !action.completed &&
          action.championId > 0 &&
          alliedCells.has(action.actorCellId) &&
          action.actorCellId !== session.localPlayerCellId
      )
      .map((action) => action.championId)
  )
}

/**
 * [lolps] Solo/duo and flex: nobody on the other side is identified, and in solo/duo neither are
 * the teammates. Slots are kept by cell so that locked champions, positions and pick intents the
 * client does show can be used; no identity is looked up or recovered.
 */
function blindDraftContext(
  game: Pick<OngoingGameProviderValue, 'selfPuuid'>,
  session: ChampSelectSession,
  queueId: DraftQueueId
): DraftContext | null {
  const self = session.myTeam.find((member) => member.cellId === session.localPlayerCellId)
  if (!self || !game.selfPuuid) return null
  const actions = session.actions.flat()
  const lockedCells = new Set(
    actions
      .filter((action) => action.type === 'pick' && action.completed)
      .map((action) => action.actorCellId)
  )
  const alliedSlot = (member: ChampSelectTeam): DraftPlayer => ({
    puuid: member.cellId === self.cellId ? game.selfPuuid! : `ally-slot:${member.cellId}`,
    name: '',
    cellId: member.cellId,
    position: draftRole(member.assignedPosition),
    lockedChampionId: lockedCells.has(member.cellId) ? member.championId : 0,
    hoverChampionId: member.championPickIntent || member.championId || 0
  })
  // The client never tells which lane an opponent plays, and shows a champion only once locked.
  const opposingSlot = (member: ChampSelectTeam): DraftPlayer => ({
    puuid: `enemy-slot:${member.cellId}`,
    name: '',
    cellId: member.cellId,
    position: null,
    lockedChampionId: lockedCells.has(member.cellId) ? member.championId : 0,
    hoverChampionId: lockedCells.has(member.cellId) ? member.championId : 0
  })
  const roster = [...session.myTeam, ...session.theirTeam]
  return {
    key: `${draftKeyForSession(queueId, session)}:${game.selfPuuid}`,
    queueId,
    mode: 'blind',
    self: alliedSlot(self),
    allies: session.myTeam.map(alliedSlot),
    enemies: session.theirTeam.map(opposingSlot),
    banned: new Set(
      [
        ...session.bans.myTeamBans,
        ...session.bans.theirTeamBans,
        ...actions
          .filter((action) => action.type === 'ban' && action.completed)
          .map((action) => action.championId)
      ].filter((id) => id > 0)
    ),
    locked: new Set(
      roster
        .filter((member) => lockedCells.has(member.cellId))
        .map((member) => member.championId)
        .filter((id) => id > 0)
    ),
    allyIntents: new Set(
      session.myTeam
        .filter((member) => member.cellId !== self.cellId && !lockedCells.has(member.cellId))
        .map((member) => member.championPickIntent || member.championId)
        .filter((id) => id > 0)
    ),
    allyBanIntents: allyBanIntents(session),
    pickOrder: pickOrder(session),
    ...ownBanPlan(session)
  }
}

export function getDraftContext(
  game: Pick<
    OngoingGameProviderValue,
    'settings' | 'queryStage' | 'draft' | 'isConnected' | 'isSpectating' | 'selfPuuid'
  >,
  session: ChampSelectSession | null
): DraftContext | null {
  if (
    !game.settings.enabled ||
    !game.isConnected ||
    game.isSpectating ||
    game.draft ||
    game.queryStage.phase !== 'champ-select'
  )
    return null
  const blind = BLIND_DRAFT_QUEUES.includes(game.queryStage.gameInfo.queueId)
  if (
    (!blind && !SCOUTED_DRAFT_QUEUES.includes(game.queryStage.gameInfo.queueId)) ||
    game.queryStage.gameInfo.gameMode !== 'CLASSIC' ||
    !session ||
    // Gameflow is authoritative; some LCU versions omit queueId on the selection session.
    (session.queueId > 0 && session.queueId !== game.queryStage.gameInfo.queueId) ||
    session.isSpectating ||
    session.isCustomGame ||
    session.myTeam.length !== 5 ||
    // Identified opponents are all five or the draft is not what it seems. An anonymous draft
    // needs nothing from them, so seats the client has not listed yet are no obstacle.
    (blind ? session.theirTeam.length > 5 : session.theirTeam.length !== 5)
  )
    return null
  // [lolps] The stage's `gameInfo.gameId` is the client's game-flow game id, and during a
  // champion select that is not this game's: the client writes it when a game starts and leaves
  // it until the next one starts (0 before the first game of a client run, the id of the game
  // before in every later champion select; the client's own logs of 2026-12-28, 26 selects).
  // It was compared with `session.gameId` here from the first version on, which left the
  // advisor without a context from the second game of a client run on: in the log of that
  // evening 12 of 16 champion selects got no advice at all. The champion select names its own
  // game; the stage says that a champion select is running and for which queue.

  if (blind)
    return blindDraftContext(game, session, game.queryStage.gameInfo.queueId as DraftQueueId)

  const visible = [...session.myTeam, ...session.theirTeam].filter(visibleMember)
  const uniqueMember = (member: ChampSelectTeam) =>
    visibleMember(member) && visible.filter((other) => other.puuid === member.puuid).length === 1
  const self = session.myTeam.find(
    (member) => member.puuid === game.selfPuuid && member.cellId === session.localPlayerCellId
  )
  if (!self || !uniqueMember(self)) return null
  const actions = session.actions.flat()
  const lockedCells = new Set(
    actions
      .filter((action) => action.type === 'pick' && action.completed)
      .map((action) => action.actorCellId)
  )
  const player = (member: ChampSelectTeam): DraftPlayer => ({
    puuid: member.puuid,
    name: member.tagLine?.trim()
      ? `${member.gameName.trim()}#${member.tagLine.trim()}`
      : member.gameName.trim(),
    cellId: member.cellId,
    position: draftRole(member.assignedPosition),
    // The member's current champion reflects trades; the original completed action does not.
    lockedChampionId: lockedCells.has(member.cellId) ? member.championId : 0,
    hoverChampionId: member.championPickIntent || member.championId || 0
  })
  const allies = session.myTeam.filter(uniqueMember).map(player)
  const enemies = session.theirTeam.filter(uniqueMember).map(player)
  if (!enemies.length) return null
  const roster = [...session.myTeam, ...session.theirTeam]
  const bans = actions.filter((action) => action.type === 'ban')
  const queueId = game.queryStage.gameInfo.queueId as DraftQueueId
  return {
    // Identities arrive incrementally within one session; they must not reset manual choices.
    key: `${draftKeyForSession(queueId, session)}:${self.puuid}`,
    queueId,
    mode: 'scouted',
    self: player(self),
    allies,
    enemies,
    banned: new Set(
      [
        ...session.bans.myTeamBans,
        ...session.bans.theirTeamBans,
        ...bans.filter((action) => action.completed).map((action) => action.championId)
      ].filter((id) => id > 0)
    ),
    locked: new Set(
      roster
        .filter((m) => lockedCells.has(m.cellId))
        .map((m) => m.championId)
        .filter((id) => id > 0)
    ),
    allyIntents: new Set(
      session.myTeam
        .filter((m) => m.puuid !== self.puuid && !lockedCells.has(m.cellId))
        .map((m) => m.championPickIntent || m.championId)
        .filter((id) => id > 0)
    ),
    allyBanIntents: allyBanIntents(session),
    pickOrder: pickOrder(session),
    ...draftBanPlan(session)
  }
}

/**
 * Only valid, recent games of the given queue(s). A missing identity/result is not a loss.
 * `queues` is one queue, or several with how much a game of each counts as evidence
 * (see DRAFT_HISTORY_QUEUES); the displayed game counts stay real counts either way.
 */
export function readPlayerHistory(
  puuid: string,
  history: LcuOrSgpGameSummary[] = [],
  now = Date.now(),
  queues: number | Readonly<Record<number, number>> = PREMADE_FIVE_QUEUE_ID
): PlayerHistory {
  const evidence: Readonly<Record<number, number>> =
    typeof queues === 'number' ? { [queues]: 1 } : queues
  const { ownMode, supplement } = recentDraftGames(puuid, history, now, evidence)
  return summarizeDraftGames(withSupplement(ownMode, supplement), now, evidence)
}

type DraftGame = ReturnType<typeof validDraftGames>[number]
const latestFirst = (a: DraftGame, b: DraftGame) => b.created - a.created || a.gameId - b.gameId

/**
 * One account's part of a pool: its latest fifty games of the mode itself, and at most thirty of
 * the queues that count for less than a full game.
 */
function recentDraftGames(
  puuid: string,
  history: LcuOrSgpGameSummary[],
  now: number,
  evidence: Readonly<Record<number, number>>
) {
  const valid = validDraftGames(puuid, history, now, evidence)
  return {
    ownMode: valid
      .filter((record) => evidence[record.queueId] >= 1)
      .sort(latestFirst)
      .slice(0, 50),
    supplement: valid
      .filter((record) => evidence[record.queueId] < 1)
      .sort(latestFirst)
      .slice(0, ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES)
  }
}

/**
 * A queue that counts for less than a full game only fills in for a thin record of the mode
 * itself; with enough of the mode's own games it is left out altogether. The fill-in never takes
 * the place of a game of the mode: however many solo queue games a scan brought along, the mode's
 * own latest fifty all stay, and at most thirty of the others join them.
 */
function withSupplement(ownMode: DraftGame[], supplement: DraftGame[]) {
  return [
    ...ownMode,
    ...(ownMode.length >= ONGOING_GAME_DRAFT_SUPPLEMENT_BELOW_GAMES ? [] : supplement)
  ].sort(latestFirst)
}

/**
 * [lolps] The local player's pool over the logged-in account and the other accounts the user
 * ticked as their own ("these are mine too"); the logged-in account comes first.
 *
 * Every account is read exactly as a single one is: the same valid games, the same ninety days,
 * its own latest fifty of the mode and thirty fill-ins, each game weighed by its own age. The
 * games are then put together as one person's: linking can only add evidence to what the
 * logged-in account shows on its own, never push it out. Whether the mode's own record is thin
 * (and solo queue fills in) is a question about the person, so it is asked of all accounts
 * together. A game listed by two accounts counts once, for the earlier one in the list.
 */
export function readOwnHistory(
  accounts: Array<{ puuid: string; history?: LcuOrSgpGameSummary[] }>,
  now = Date.now(),
  queues: number | Readonly<Record<number, number>> = PREMADE_FIVE_QUEUE_ID
): PlayerHistory {
  const evidence: Readonly<Record<number, number>> =
    typeof queues === 'number' ? { [queues]: 1 } : queues
  const account = new Map<number, number>()
  const ownMode: DraftGame[] = []
  const supplement: DraftGame[] = []
  accounts.forEach(({ puuid, history }, index) => {
    const part = recentDraftGames(puuid, history ?? [], now, evidence)
    for (const [list, rows] of [
      [ownMode, part.ownMode],
      [supplement, part.supplement]
    ] as const)
      for (const row of rows) {
        if (account.has(row.gameId)) continue
        account.set(row.gameId, index)
        list.push(row)
      }
  })
  const recent = withSupplement(ownMode, supplement)
  const result = summarizeDraftGames(recent, now, evidence)
  if (accounts.length > 1) {
    const byAccount = accounts
      .slice(1)
      .map((_, index) => recent.filter((row) => account.get(row.gameId) === index + 1).length)
    result.linked = {
      accounts: byAccount.filter((games) => games > 0).length,
      games: byAccount.reduce((sum, games) => sum + games, 0),
      byAccount
    }
  }
  return result
}

function summarizeDraftGames(
  recent: DraftGame[],
  now: number,
  evidence: Readonly<Record<number, number>>
): PlayerHistory {
  const pool = (rows: typeof recent): PoolChampion[] => {
    const champions = new Map<number, PoolChampion>()
    for (const row of rows) {
      const item = champions.get(row.championId) ?? {
        championId: row.championId,
        games: 0,
        wins: 0,
        recencyGames: 0,
        recencyWins: 0
      }
      item.games += 1
      item.wins += Number(row.win)
      const weight = 2 ** (-(now - row.created) / (30 * DAY)) * evidence[row.queueId]
      item.recencyGames! += weight
      item.recencyWins! += weight * Number(row.win)
      champions.set(row.championId, item)
    }
    return [...champions.values()].sort(
      (a, b) =>
        effectiveGames(b) - effectiveGames(a) || b.games - a.games || a.championId - b.championId
    )
  }
  const roles: Partial<Record<DraftRole, number>> = Object.fromEntries(
    DRAFT_ROLES.map((role) => [role, 0])
  )
  const roleEvidence = { games: 0, roles: { ...roles } }
  for (const { role, queueId } of recent) {
    // Unknown positions still contribute to the denominator.
    roleEvidence.games += evidence[queueId]
    if (role) {
      roles[role]!++
      roleEvidence.roles[role]! += evidence[queueId]
    }
  }
  return {
    games: recent.length,
    champions: pool(recent),
    roles,
    roleEvidence,
    byRole: Object.fromEntries(
      DRAFT_ROLES.map((role) => [role, pool(recent.filter((row) => row.role === role))])
    ),
    unknownRoleGames: recent.filter((row) => !row.role).length,
    gamesByQueue: recent.reduce<Record<number, number>>((counts, row) => {
      counts[row.queueId] = (counts[row.queueId] ?? 0) + 1
      return counts
    }, {})
  }
}

export function inferRole(history?: PlayerHistory): DraftRole | null {
  const evidence = history?.roleEvidence ?? history
  const roles = DRAFT_ROLES.map((role) => ({ role, count: evidence?.roles[role] ?? 0 })).sort(
    (a, b) => b.count - a.count
  )
  return roles[0].count >= 3 &&
    roles[0].count > roles[1].count &&
    roles[0].count >= (evidence?.games ?? 0) * 0.5
    ? roles[0].role
    : null
}

function rolePool(history: PlayerHistory | undefined, role: DraftRole) {
  if (!history) return []
  // All-position fallback is explicit in the UI; never combine it with known other-lane games.
  return history.unknownRoleGames === history.games
    ? history.champions
    : (history.byRole[role] ?? [])
}

function clientRoleAssignments(players: DraftPlayer[]): Map<string, DraftRole> | null {
  const assigned = new Map<string, DraftRole>()
  const occupied = new Set<DraftRole>()
  for (const player of players) {
    if (!player.position) continue
    // Conflicting client positions cannot prove a unique remaining position.
    if (occupied.has(player.position)) return null
    occupied.add(player.position)
    assigned.set(player.puuid, player.position)
  }
  // Missing visible players leave unknown slots; never infer who occupies a hidden slot.
  if (players.length === DRAFT_ROLES.length && occupied.size === DRAFT_ROLES.length - 1) {
    const player = players.find((player) => !player.position)!
    assigned.set(
      player.puuid,
      DRAFT_ROLES.find((role) => !occupied.has(role))!
    )
  }
  return assigned
}

function inferredOpponents(
  context: DraftContext,
  histories: Record<string, PlayerHistory>,
  role: DraftRole
): Pick<TargetPool, 'source' | 'players'> | null {
  const assignments = clientRoleAssignments(context.enemies)
  // Conflicting client assignments are not evidence for a unique lane opponent.
  if (!assignments) return null
  const assignedRoles = [...assignments.values()]
  const assigned = context.enemies.find((player) => assignments.get(player.puuid) === role)
  if (assigned)
    return {
      source: assigned.position ? 'client' : 'assignment',
      players: [{ player: assigned, weight: 1 }]
    }

  const roles = DRAFT_ROLES.filter((position) => !assignedRoles.includes(position))
  const players: Array<DraftPlayer | null> = context.enemies
    .filter((player) => !assignments.has(player.puuid))
    .sort((a, b) => a.puuid.localeCompare(b.puuid))
  // Keep invisible slots in every assignment; do not recover their identities or history.
  while (players.length < roles.length) players.push(null)
  const evidence = players.map((player) => {
    const history = player ? histories[player.puuid] : undefined
    return history?.roleEvidence ?? history
  })
  if (!evidence.some((sample) => roles.some((position) => (sample?.roles[position] ?? 0) >= 3)))
    return null

  let total = 0
  const weights = new Map<DraftPlayer, number>()
  const visit = (
    index: number,
    remaining: DraftRole[],
    weight: number,
    opponent: DraftPlayer | null
  ) => {
    if (index === players.length) {
      total += weight
      if (opponent) weights.set(opponent, (weights.get(opponent) ?? 0) + weight)
      return
    }
    const player = players[index]
    const history = evidence[index]
    for (const position of remaining) {
      const affinity = ((history?.roles[position] ?? 0) + 1) / ((history?.games ?? 0) + 5)
      visit(
        index + 1,
        remaining.filter((other) => other !== position),
        weight * affinity,
        position === role ? player : opponent
      )
    }
  }
  // At most 5! assignments. Lane affinities remain heuristics, not calibrated probabilities.
  visit(0, roles, 1, null)
  return {
    source: 'history',
    players: [...weights].map(([player, weight]) => ({ player, weight: weight / total }))
  }
}

export function buildTargetPool(
  context: DraftContext,
  histories: Record<string, PlayerHistory>,
  role: DraftRole | null,
  manualPuuid: string | null,
  disabled: Set<number> = new Set()
): TargetPool {
  const result: TargetPool = {
    source: 'unresolved',
    players: [],
    champions: [],
    unknownRole: false
  }
  if (!role) return result
  const manual = context.enemies.find((p) => p.puuid === manualPuuid)
  if (manual) {
    result.source = 'manual'
    result.players = [{ player: manual, weight: 1 }]
  } else {
    const inferred = inferredOpponents(context, histories, role)
    if (!inferred) return result
    result.source = inferred.source
    result.players = inferred.players
  }
  const available = (row: PoolChampion) =>
    !context.banned.has(row.championId) &&
    !context.locked.has(row.championId) &&
    !disabled.has(row.championId)
  const weighted = new Map<number, number>()
  for (const { player, weight } of result.players) {
    if (player.lockedChampionId > 0) {
      weighted.set(player.lockedChampionId, (weighted.get(player.lockedChampionId) ?? 0) + weight)
      continue
    }
    const history = histories[player.puuid]
    if (history?.games && history.unknownRoleGames === history.games) result.unknownRole = true
    const pool = rolePool(history, role).filter(available)
    let total = pool.reduce((sum, row) => sum + effectiveGames(row), 0)
    if (history && history.unknownRoleGames > 0 && history.unknownRoleGames < history.games) {
      const knownPositionGames = new Map<number, number>()
      for (const position of DRAFT_ROLES)
        for (const row of history.byRole[position] ?? [])
          knownPositionGames.set(
            row.championId,
            (knownPositionGames.get(row.championId) ?? 0) + effectiveGames(row)
          )
      // Unknown-position games remain uncovered evidence, not invented lane champions.
      // Use the same recency weights and availability rules as the known-position pool.
      for (const row of history.champions.filter(available))
        total += Math.max(0, effectiveGames(row) - (knownPositionGames.get(row.championId) ?? 0))
    }
    for (const row of pool) {
      // A singleton remains unknown mass; removing other mains must not turn it into certainty.
      if (row.games < 2) continue
      weighted.set(
        row.championId,
        (weighted.get(row.championId) ?? 0) + (weight * effectiveGames(row)) / total
      )
    }
  }
  // Analyze every known target; missing evidence retains its mass independently of UI limits.
  result.champions = [...weighted]
    .map(([championId, weight]) => ({ championId, weight }))
    .sort((a, b) => b.weight - a.weight || a.championId - b.championId)
  return result
}

export function pickCandidates(
  context: DraftContext,
  history: PlayerHistory | undefined,
  role: DraftRole | null,
  manual: number[] | null,
  pickable: Set<number>,
  disabled: Set<number>
): PoolChampion[] {
  if (!role) return []
  const pool = rolePool(history, role)
  const hover = context.self.hoverChampionId
  const ids =
    context.self.lockedChampionId > 0
      ? [context.self.lockedChampionId]
      : [
          // [lolps] The champion being shown is a candidate whatever the record says about it:
          // it is the one most likely to be picked, and the one the bans have to protect.
          ...(hover > 0 ? [hover] : []),
          ...(manual ?? pool.filter((p) => p.games >= 2).map((p) => p.championId))
        ]
  return [...new Set(ids)]
    .filter(
      (id) =>
        id === context.self.lockedChampionId ||
        (pickable.has(id) &&
          !disabled.has(id) &&
          !context.banned.has(id) &&
          !context.locked.has(id) &&
          !context.allyIntents.has(id))
    )
    .slice(0, MAX_CANDIDATES)
    .map(
      (championId) =>
        pool.find((p) => p.championId === championId) ?? { championId, games: 0, wins: 0 }
    )
}

export function effectiveGames(champion: PoolChampion) {
  return champion.recencyGames ?? champion.games
}

function effectiveWins(champion: PoolChampion) {
  return champion.recencyWins ?? champion.wins
}

/**
 * [lolps] What knowing a champion is worth, in the same unit as a matchup edge (win rate points).
 *
 * Practice: published learning curves put a champion's first games some four to seven points
 * below the same player's well-practised ones, most of the gap closing within ten to twenty
 * games. The upper part of that is players dropping champions that do not suit them, so 4.5
 * points is taken, half of it reached after eight games.
 *
 * Own results: a record is a noisy sign of how good the player really is on the champion. It is
 * held against 120 games' worth of doubt (a real spread of four to five points between one
 * player's champions): 18 wins in 30 count for about two points, 3 in 5 for almost nothing.
 *
 * An assumption taken from public figures, not something measured in this app's games.
 */
export function familiarity(champion: PoolChampion) {
  const games = effectiveGames(champion)
  // Older games known from the champion mastery add to the practice, never to the results.
  const practised = games + Math.max(0, champion.experience ?? 0)
  return (
    (0.045 * practised) / (practised + 8) + (effectiveWins(champion) - games / 2) / (games + 120)
  )
}

/**
 * One matchup as evidence: the win rate's distance from even, shrunk toward even for small
 * samples. Null when the pair has too few games or impossible numbers; that is "unknown",
 * never "even".
 */
export function matchupEdge(pair: MatchupSample | undefined) {
  if (
    !pair ||
    !Number.isSafeInteger(pair.games) ||
    !Number.isSafeInteger(pair.wins) ||
    pair.games < 50 ||
    pair.wins < 0 ||
    pair.wins > pair.games
  )
    return null
  const rate = pair.wins / pair.games
  return { edge: ((rate - 0.5) * pair.games) / (pair.games + 200), rate, games: pair.games }
}

export interface PoolOutlook {
  /** Expected edge of the local player's side of the lane against this champion. */
  edge: number
  /** False when no candidate has a usable matchup against it: the edge is then just neutral. */
  known: boolean
  /**
   * The matchup of the champion the player mostly plays (the shown one when there is one), with
   * its real numbers: what a card can point at as an example.
   */
  answer: { championId: number; winRate: number; games: number } | null
  /**
   * The real win rate of the usually played champions against it, weighed by how much each is
   * played (the hovered champion alone when there is one). Null when none of them has the numbers.
   */
  usualWinRate: number | null
}

/**
 * [lolps] How the local player's candidates fare against one opposing champion.
 *
 * Two situations are mixed: picking first, the usual champion meets whatever comes (the hovered
 * champion if there is one, otherwise the pool by how much each is played); picking second, the
 * best answer in the pool is available, discounted for being less practised. How much the second
 * counts is `seeFirst`, the chance that the opponent's pick is on the table before the local
 * player chooses, scaled down by how one-sided the pool is: a player who shows one champion, or
 * plays one champion most of the time, rarely switches for a matchup.
 */
export function createPoolOutlook(
  candidates: PoolChampion[],
  samples: Record<number, MatchupSample[]>,
  hoverChampionId: number,
  seeFirst: number
): (championId: number) => PoolOutlook {
  const tables = new Map<number, Map<number, NonNullable<ReturnType<typeof matchupEdge>>>>()
  for (const candidate of candidates) {
    const rows = samples[candidate.championId]
    if (!rows) continue
    const counts = new Map<number, number>()
    for (const row of rows) counts.set(row.championId, (counts.get(row.championId) ?? 0) + 1)
    const table = new Map<number, NonNullable<ReturnType<typeof matchupEdge>>>()
    for (const row of rows) {
      const known = counts.get(row.championId) === 1 ? matchupEdge(row) : null
      if (known) table.set(row.championId, known)
    }
    tables.set(candidate.championId, table)
  }
  const usable = candidates
    .filter((candidate) => tables.has(candidate.championId))
    .sort(
      (a, b) =>
        effectiveGames(b) - effectiveGames(a) || b.games - a.games || a.championId - b.championId
    )
  const hovered = usable.find((candidate) => candidate.championId === hoverChampionId)
  const total = usable.reduce((sum, candidate) => sum + Math.max(effectiveGames(candidate), 0.5), 0)
  const first = usable.map((candidate) => ({
    candidate,
    weight: hovered
      ? Number(candidate === hovered)
      : Math.max(effectiveGames(candidate), 0.5) / (total || 1)
  }))
  const best = Math.max(0, ...usable.map(familiarity))
  // Half of the play on one champion or less: free to answer. All of it on one: no answer at all.
  const flexibility = hovered
    ? 0
    : Math.min(1, 2 * (1 - Math.max(0, ...first.map((row) => row.weight))))
  const mix =
    Math.min(1, Math.max(0, Number.isFinite(seeFirst) ? seeFirst : 0.5)) * Math.max(0, flexibility)

  return (championId) => {
    let blind = 0
    let counter = -Infinity
    let usual: PoolOutlook['answer'] = null
    let usualWeight = 0
    let ratedWeight = 0
    let ratedWins = 0
    for (const { candidate, weight } of first) {
      const known = tables.get(candidate.championId)!.get(championId)
      if (!known) continue
      const shown = { championId: candidate.championId, winRate: known.rate, games: known.games }
      blind += weight * known.edge
      ratedWeight += weight
      ratedWins += weight * known.rate
      if (weight > usualWeight) {
        usual = shown
        usualWeight = weight
      }
      counter = Math.max(counter, known.edge + familiarity(candidate) - best)
    }
    // Known only through a champion that counts here. With a champion shown the others weigh
    // nothing: their numbers against this opponent say nothing about the game being drafted.
    if (!(ratedWeight > 0) || !Number.isFinite(counter))
      return { edge: 0, known: false, answer: null, usualWinRate: null }
    return {
      edge: mix * counter + (1 - mix) * blind,
      known: true,
      answer: usual,
      usualWinRate: ratedWeight > 0 ? ratedWins / ratedWeight : null
    }
  }
}

function championStructure(roles: string[] | undefined) {
  if (!roles) return null
  const tags = new Set(roles.map((role) => role.toLowerCase()))
  if (!['tank', 'fighter', 'mage', 'marksman', 'support', 'assassin'].some((tag) => tags.has(tag)))
    return null
  return {
    frontline: tags.has('tank') ? 1 : tags.has('fighter') ? 0.6 : 0,
    // Hybrid mage tags do not establish range (e.g. both Ahri and Sylas are mage/assassin).
    backline: tags.has('marksman')
      ? 1
      : tags.has('mage')
        ? ['tank', 'fighter', 'assassin'].some((tag) => tags.has(tag))
          ? null
          : 1
        : 0,
    utility: tags.has('support') ? 1 : 0
  }
}

/** Broad class coverage only: no invented damage types, CC, or champion-combo win rates. */
function compositionAdvice(
  candidateId: number,
  players: DraftPlayer[],
  selfPuuid: string,
  championRoles: Record<number, string[]> = {},
  enemies: DraftPlayer[] = [],
  unavailable: ReadonlySet<number> = new Set()
): CompositionAdvice {
  const result: CompositionAdvice = { score: 0, signals: [], knownAllies: 0 }
  const candidate = championStructure(championRoles[candidateId])
  const totals = { frontline: 0, backline: 0, utility: 0 }
  let ambiguousBackline = false
  let unknownSelectedAlly = false
  let knownWeight = 0
  const reserved = new Set([
    candidateId,
    ...unavailable,
    ...[...players, ...enemies].map((player) => player.lockedChampionId).filter((id) => id > 0)
  ])
  const counted = new Set<number>()
  for (const player of players) {
    if (player.puuid === selfPuuid) continue
    const championId = player.lockedChampionId || player.hoverChampionId
    if ((!player.lockedChampionId && reserved.has(championId)) || counted.has(championId)) continue
    counted.add(championId)
    const structure = championStructure(championRoles[championId])
    if (!structure) {
      unknownSelectedAlly ||= championId > 0
      continue
    }
    const weight = player.lockedChampionId ? 1 : 0.5
    result.knownAllies++
    knownWeight += weight
    ambiguousBackline ||= structure.backline === null
    for (const key of ['frontline', 'backline', 'utility'] as const)
      totals[key] += weight * (structure[key] ?? 0)
  }
  if (!candidate) {
    result.signals.push('limited-data')
    return result
  }
  const enoughAllies = result.knownAllies >= 2 && knownWeight >= 1 && !unknownSelectedAlly
  if (!enoughAllies) result.signals.push('limited-data')
  const factors = [
    {
      key: 'frontline',
      target: 0.8,
      bonus: 0.018,
      added: 'adds-frontline',
      missing: 'frontline-needed'
    },
    {
      key: 'backline',
      target: 1,
      bonus: 0.012,
      added: 'adds-backline',
      missing: 'backline-needed'
    },
    { key: 'utility', target: 0.5, bonus: 0.006, added: 'adds-utility', missing: 'utility-needed' }
  ] as const
  // Hovered picks contribute half as much and do not make a partial draft look complete.
  const certainty = Math.min(1, knownWeight / 3)
  for (const factor of enoughAllies ? factors : []) {
    if (factor.key === 'utility' && result.knownAllies < 3) continue
    if (factor.key === 'backline' && (ambiguousBackline || candidate.backline === null)) continue
    const deficit = Math.max(0, factor.target - totals[factor.key])
    if (!deficit) continue
    const contribution = candidate[factor.key] ?? 0
    if (contribution > 0) {
      result.score += deficit * contribution * factor.bonus * certainty
      result.signals.push(factor.added)
    } else {
      result.signals.push(factor.missing)
    }
  }
  const enemyStructures = enemies
    .filter((player) => player.lockedChampionId > 0)
    .map((player) => championStructure(championRoles[player.lockedChampionId]))
    .filter((row) => row !== null)
  const candidateTags = new Set(
    (championRoles[candidateId] ?? []).map((role) => role.toLowerCase())
  )
  if (enemyStructures.length >= 2) {
    if (
      enemyStructures.reduce((sum, row) => sum + row.frontline, 0) >= 1.5 &&
      candidateTags.has('marksman')
    ) {
      result.score += 0.004
      result.signals.push('enemy-frontline')
    }
    if (
      enemyStructures.reduce((sum, row) => sum + (row.backline ?? 0), 0) >= 2 &&
      (candidateTags.has('assassin') || candidateTags.has('fighter'))
    ) {
      result.score += 0.003
      result.signals.push('enemy-backline')
    }
  }
  result.score = Math.min(0.02, result.score)
  const signalPriority = (signal: CompositionSignal) =>
    signal.startsWith('adds-') || signal.startsWith('enemy-')
      ? 0
      : signal === 'limited-data'
        ? 2
        : 1
  result.signals.sort((a, b) => signalPriority(a) - signalPriority(b))
  return result
}

export function rankBans(
  context: DraftContext,
  histories: Record<string, PlayerHistory>,
  bannable: Set<number>,
  disabled: Set<number>,
  comfortable: number[],
  options: DraftRankingOptions = {}
): BanAdvice[] {
  if (context.banState !== 'active' || context.banFinished) return []
  return planBanSequence(context.banBudget, (removed) => {
    const banned = new Set([...context.banned, ...removed])
    return rankAvailableBans(
      { ...context, banned },
      histories,
      bannable,
      disabled,
      comfortable,
      options
    )
  })
}

function championStrength(champion: PoolChampion) {
  const games = effectiveGames(champion)
  return (Math.sqrt(games / (games + 4)) * (effectiveWins(champion) + 5)) / (games + 10)
}

function teamFamiliarity(pools: PoolChampion[][], excludedChampion?: number) {
  const choices = new Map<number, Array<{ player: number; strength: number }>>()
  pools.forEach((pool, player) => {
    // Only P-1 other players can occupy heroes: one of this player's top P is always free.
    // Filter the excluded hero first, and prune only this matching problem, never ban candidates.
    const candidates = pool
      .filter((champion) => champion.championId !== excludedChampion)
      .map((champion) => ({ champion, strength: championStrength(champion) }))
      .sort((a, b) => b.strength - a.strength || a.champion.championId - b.champion.championId)
      .slice(0, pools.length)
    for (const { champion, strength } of candidates) {
      const users = choices.get(champion.championId) ?? []
      users.push({ player, strength })
      choices.set(champion.championId, users)
    }
  })
  // Each player has a private unknown replacement. Known champions may be assigned only once.
  let values = Array<number>(1 << pools.length).fill(-Infinity)
  values[0] = pools.length * 0.2
  for (const [, users] of [...choices].sort(([a], [b]) => a - b)) {
    const next = [...values]
    for (let mask = 0; mask < values.length; mask++) {
      if (!Number.isFinite(values[mask])) continue
      for (const { player, strength } of users) {
        const bit = 1 << player
        if (mask & bit) continue
        next[mask | bit] = Math.max(next[mask | bit], values[mask] + strength - 0.2)
      }
    }
    values = next
  }
  return Math.max(...values)
}

function teamReplacementGap(pools: PoolChampion[][]) {
  const before = teamFamiliarity(pools)
  const gaps = new Map<number, number>()
  return (championId: number) => {
    if (!gaps.has(championId)) {
      const gap = Math.max(0, before - teamFamiliarity(pools, championId))
      // Equivalent assignments can differ only in floating-point addition order.
      gaps.set(championId, gap <= Number.EPSILON * Math.max(1, before) * 2 ? 0 : gap)
    }
    return gaps.get(championId)!
  }
}

function rankAvailableBans(
  context: DraftContext,
  histories: Record<string, PlayerHistory>,
  bannable: Set<number>,
  disabled: Set<number>,
  comfortable: number[],
  options: DraftRankingOptions
): BanAdvice[] {
  const available = (champion: PoolChampion) =>
    !context.banned.has(champion.championId) &&
    !context.locked.has(champion.championId) &&
    !disabled.has(champion.championId)
  const enemyPositions = clientRoleAssignments(context.enemies)
  const allyPositions = clientRoleAssignments(context.allies)
  const pools = context.enemies
    .filter((player) => !player.lockedChampionId)
    .sort((a, b) => a.puuid.localeCompare(b.puuid))
    .map((player) => {
      const history = histories[player.puuid]
      const role = enemyPositions?.get(player.puuid) ?? player.position
      const pool = (role ? rolePool(history, role) : (history?.champions ?? [])).filter(available)
      return { player, history, pool }
    })
  const replacementGapFor = teamReplacementGap(pools.map(({ pool }) => pool))
  const alliedPools = context.allies
    .filter((player) => !player.lockedChampionId)
    .sort((a, b) => a.puuid.localeCompare(b.puuid))
    .map((player) => {
      const history = histories[player.puuid]
      const clientRole = allyPositions?.get(player.puuid) ?? player.position
      const role =
        player.puuid === context.self.puuid ? (options.selfRole ?? clientRole) : clientRole
      // Keep the existing two-game allied evidence gate; smaller samples use the unknown floor.
      return (role ? rolePool(history, role) : (history?.champions ?? [])).filter(
        (champion) => champion.games >= 2 && available(champion)
      )
    })
  const allyCostFor = teamReplacementGap(alliedPools)
  const withoutBannedHover = (players: DraftPlayer[]) =>
    players.map((player) =>
      context.banned.has(player.hoverChampionId) ? { ...player, hoverChampionId: 0 } : player
    )
  const enemies = withoutBannedHover(context.enemies)
  const allies = withoutBannedHover(context.allies)
  const unavailable = new Set([...context.banned, ...context.locked])
  // [lolps] A champion that is bad for the local player's whole pool is worth more as a ban, one
  // the pool handles well is worth less; only as far as its player is the likely lane opponent.
  const outlook = options.laneThreat
    ? createPoolOutlook(
        options.laneThreat.candidates,
        options.laneThreat.samples,
        context.self.lockedChampionId || context.self.hoverChampionId,
        context.self.lockedChampionId
          ? 0
          : context.pickOrder
            ? context.pickOrder.enemyBefore / 5
            : 0.5
      )
    : null
  const laneWeights = new Map(
    (options.laneThreat?.opponents ?? []).map(({ puuid, weight }) => [puuid, weight])
  )
  const rows = new Map<number, Array<Omit<BanAdvice, 'otherPlayers'>>>()
  for (const { player, history, pool } of pools) {
    if (!history) continue
    const total = pool.reduce((sum, champion) => sum + effectiveGames(champion), 0)
    if (!total) continue
    for (const champion of pool) {
      const id = champion.championId
      if (
        champion.games < 2 ||
        !bannable.has(id) ||
        disabled.has(id) ||
        context.banned.has(id) ||
        context.locked.has(id) ||
        context.allyIntents.has(id) ||
        context.allyBanIntents.has(id) ||
        comfortable.includes(id)
      )
        continue
      const replacementGap = replacementGapFor(id)
      const compositionScore = compositionAdvice(
        id,
        enemies,
        player.puuid,
        options.championRoles,
        allies,
        unavailable
      ).score
      const games = effectiveGames(champion)
      const lane = outlook && (laneWeights.get(player.puuid) ?? 0) > 0 ? outlook(id) : null
      const laneThreat = lane?.known
        ? laneWeights.get(player.puuid)! * Math.min(0.6, Math.max(-0.3, -lane.edge * 6))
        : 0
      // A thin personal record leans on how the champion does in general, not on a flat 50%.
      const expected = options.championWinRates?.[id]
      const prior = Number.isFinite(expected) ? Math.min(0.6, Math.max(0.4, expected!)) : 0.5
      const value =
        (games / total) *
        (total / (total + 10)) *
        ((effectiveWins(champion) + 10 * prior) / (games + 10)) *
        (1 + replacementGap + compositionScore * 4 + laneThreat)
      // Keep each contribution bounded before combining shared mains. This is utility,
      // not pick probability; the monotone transform preserves each player's ordering.
      const personalShift =
        lane?.known && options.learning
          ? options.learning.ban(
              id,
              context.self.lockedChampionId || context.self.hoverChampionId
            ) * laneWeights.get(player.puuid)!
          : 0
      const calibrated = value * (1 + personalShift)
      const score = calibrated / (1 + calibrated)
      const row = {
        ...champion,
        ...(personalShift ? { personalShift } : {}),
        player,
        poolGames: history.games,
        score,
        replacementGap,
        allyCost: 0,
        compositionScore
      }
      const group = rows.get(id) ?? []
      group.push(row)
      rows.set(id, group)
    }
  }
  return [...rows.values()]
    .map((group) => {
      group.sort(
        (a, b) =>
          b.score - a.score || b.games - a.games || a.player.puuid.localeCompare(b.player.puuid)
      )
      const championId = group[0].championId
      const allyCost = allyCostFor(championId)
      const calibrated = group.find((row) => row.personalShift)
      const advice: BanAdvice = {
        ...group[0],
        ...(calibrated ? { personalShift: calibrated.personalShift } : {}),
        // One unique champion can only be picked once: shared mains add bounded coverage.
        score: 1 - group.reduce((remaining, row) => remaining * (1 - row.score), 1),
        allyCost,
        otherPlayers: group.slice(1).map((row) => row.player)
      }
      advice.score *= 1 - 0.6 * allyCost
      return advice
    })
    .sort((a, b) => b.score - a.score || b.games - a.games || a.championId - b.championId)
}

/**
 * [lolps] How likely the lane opponent still picks after the local player and can answer the
 * pick: the chance that they have not locked in yet, times the share of the opponents still to
 * pick whose turn comes after the local player's. 0 once the local player has picked.
 */
export function pickCounterExposure(context: DraftContext, target: TargetPool): number {
  if (!context.pickOrder) return 0
  // Without the other side's seats nothing of theirs can be seen locked: all are still to come.
  const unlocked = context.enemies.length
    ? context.enemies.filter((slot) => !slot.lockedChampionId).length
    : context.pickOrder.enemyBefore + context.pickOrder.enemyAfter
  if (!unlocked) return 0
  let open: number
  if (context.mode === 'blind') {
    const lockedIds = new Set(
      context.enemies.map((slot) => slot.lockedChampionId).filter((id) => id > 0)
    )
    open =
      1 -
      target.champions
        .filter((row) => lockedIds.has(row.championId))
        .reduce((sum, row) => sum + row.weight, 0)
  } else {
    open = target.players
      .filter(({ player }) => !player.lockedChampionId)
      .reduce((sum, row) => sum + row.weight, 0)
  }
  return Math.min(1, Math.max(0, open)) * Math.min(1, context.pickOrder.enemyAfter / unlocked)
}

/** Heuristic ordering, not a predicted game win rate. Missing/small pairs remain unknown. */
export function rankPicks(
  candidates: PoolChampion[],
  target: TargetPool,
  samples: Record<number, MatchupSample[]>,
  options: DraftRankingOptions = {}
): PickAdvice[] {
  return candidates
    .map((candidate): PickAdvice => {
      const pairs = samples[candidate.championId] ?? []
      let coverage = 0
      let weightedEdge = 0
      let favorableCoverage = 0
      let uncertainty = 0
      const downside: Array<{ edge: number; weight: number }> = []
      let worst: PickAdvice['worst'] = null
      let worstImpact = 0
      let worstEdge = 0
      // [lolps] Once this champion is picked the opponent cannot have it: the rest of their
      // possible picks (known and unknown alike) grows by the share it held. Counting it as a
      // missing matchup instead would mark down exactly the champions everybody plays.
      const mirror = target.champions.find((enemy) => enemy.championId === candidate.championId)
      const scale =
        mirror && Number.isFinite(mirror.weight) && mirror.weight > 0 && mirror.weight < 1
          ? 1 / (1 - mirror.weight)
          : 1
      const opposing =
        scale === 1
          ? target.champions
          : target.champions
              .filter((enemy) => enemy !== mirror)
              .map((enemy) => ({ ...enemy, weight: enemy.weight * scale }))
      const rows = opposing.map((enemy) => {
        const matches = pairs.filter((p) => p.championId === enemy.championId)
        const pair = matches.length === 1 ? matches[0] : undefined
        const known = matchupEdge(pair)
        if (!pair || !known || !Number.isFinite(enemy.weight) || enemy.weight <= 0)
          return { ...enemy, games: pair?.games ?? null, winRate: null }
        // Shrink noisy pairs toward neutral; penalize a bad matchup as well as the mean.
        const { edge, rate } = known
        coverage += enemy.weight
        weightedEdge += enemy.weight * edge
        if (edge > 0.01) favorableCoverage += enemy.weight
        const posteriorRate = 0.5 + edge
        uncertainty +=
          enemy.weight * Math.sqrt((posteriorRate * (1 - posteriorRate)) / (pair.games + 201))
        downside.push({ edge: Math.min(0, edge), weight: enemy.weight })
        const impact = enemy.weight * -edge
        if (
          edge < -0.01 &&
          // [lolps] Worth a warning only when it costs something: a bad matchup against a
          // champion that will hardly be there is not what to look out for.
          impact >= MIN_WATCH_OUT_IMPACT &&
          (!worst ||
            impact > worstImpact ||
            (impact === worstImpact &&
              (edge < worstEdge || (edge === worstEdge && enemy.championId < worst.championId))))
        ) {
          worst = { championId: enemy.championId, winRate: rate }
          worstImpact = impact
          worstEdge = edge
        }
        return { ...enemy, games: pair.games, winRate: rate }
      })
      const missingMass = Math.max(0, 1 - coverage)
      // A conservative risk assumption, never a measured win rate or an evidence row.
      if (missingMass > 0) downside.push({ edge: MISSING_MATCHUP_RISK_EDGE, weight: missingMass })
      // Weighted lower tail: a rare bad pair matters, but does not dominate a common threat.
      let remaining = 0.2
      let tailEdge = 0
      for (const pair of downside.sort((a, b) => a.edge - b.edge)) {
        const weight = Math.min(remaining, pair.weight)
        tailEdge += (pair.edge * weight) / 0.2
        remaining -= weight
        if (remaining <= 0) break
      }
      // When the opponent still picks afterwards they can choose the bad matchups on purpose:
      // the lower tail then weighs up to twice as much.
      const exposure = Math.min(1, Math.max(0, options.counterExposure ?? 0))
      const matchupScore =
        coverage >= 0.6
          ? weightedEdge +
            tailEdge * (0.3 + 0.3 * exposure) +
            missingMass * MISSING_MATCHUP_RISK_EDGE -
            uncertainty * 0.35
          : null
      const familiarityScore = familiarity(candidate)
      // Change only ranked champions the player has actually played. Each known matchup
      // contributes in proportion to its draft weight. Missing evidence never earns a lift.
      const personalShift =
        matchupScore !== null &&
        candidate.games > 0 &&
        !candidate.suggested &&
        !options.context?.self.lockedChampionId &&
        options.learning
          ? rows.reduce(
              (sum, row) =>
                row.winRate !== null
                  ? sum + row.weight * options.learning!.pick(candidate.championId, row.championId)
                  : sum,
              0
            )
          : 0
      const composition = compositionAdvice(
        candidate.championId,
        options.context?.allies ?? [],
        options.context?.self.puuid ?? '',
        options.championRoles,
        options.context?.enemies,
        new Set([...(options.context?.banned ?? []), ...(options.context?.locked ?? [])])
      )
      return {
        ...candidate,
        rows,
        coverage,
        // Describe the known matchups independently of familiarity and ranking penalties.
        outlook:
          coverage < 0.6
            ? 'unknown'
            : weightedEdge / coverage > 0.01
              ? 'favorable'
              : weightedEdge / coverage < -0.01
                ? 'unfavorable'
                : 'even',
        favorableCoverage,
        worst,
        matchupScore,
        familiarityScore,
        composition,
        ...(personalShift ? { personalShift } : {}),
        score:
          matchupScore === null
            ? null
            : matchupScore + familiarityScore + composition.score + personalShift
      }
    })
    .sort(
      (a, b) =>
        // [lolps] A champion suggested from the lane's statistics is a reference for a player
        // who has too few of their own; it never goes before one the player actually plays.
        Number(Boolean(a.suggested)) - Number(Boolean(b.suggested)) ||
        Number(b.score !== null) - Number(a.score !== null) ||
        (b.score ?? 0) - (a.score ?? 0) ||
        b.games - a.games ||
        // [lolps] Neither has recent games: the one practised more in the past goes first.
        (b.experience ?? 0) - (a.experience ?? 0) ||
        a.championId - b.championId
    )
}
