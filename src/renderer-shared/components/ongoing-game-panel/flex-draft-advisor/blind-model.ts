/**
 * [lolps] 单双排位 / 灵活排位的选人助手：对面身份不可见时怎么给建议。
 *
 * 这些模式里读不到对手的战绩，能用的只有三样：
 * - 公开统计（各路的登场率、胜率，英雄常出现在哪条路，英雄之间的对位胜率）；
 * - 本人自己的排位战绩（会玩什么、玩了多少）；
 * - 选人界面上双方已经亮出来的东西（禁用、队友的预选、对面锁定的英雄、选人顺序）。
 *
 * 这里全部是纯计算，不读任何人的身份，也不发出任何操作。
 */
import {
  type ChampionMastery,
  DRAFT_ROLES,
  type DraftContext,
  type DraftRole,
  type MatchupSample,
  type PoolChampion,
  type TargetPool,
  createPoolOutlook,
  masteryExperience,
  pickCandidates
} from './model'

/** One champion in one lane, from the public statistics of the current patch. */
export interface LaneChampion {
  championId: number
  /** Games with this champion in this lane, per game played (both teams together). */
  pickRate: number
  winRate: number | null
  banRate: number | null
  games: number | null
  /** How much of the champion's play is in this lane (0..1). */
  share: number | null
  /** The source's own strength tier, 1 = strongest. */
  tier: number | null
}

export interface DraftMeta {
  patch: string
  /** Whose games these are: the source's region name ('global' = worldwide) and rank. */
  region: string
  tier: string
  /** Games in the thinnest lane: how much the pick and win rates can be trusted. */
  games: number
  lanes: Record<DraftRole, LaneChampion[]>
}

export interface BlindBanAdvice {
  personalShift?: number
  championId: number
  score: number
  /**
   * lane: common in the local player's lane and bad for their pool.
   * strength: strong in the current patch wherever it is played.
   */
  reason: 'lane' | 'strength'
  /** The lane the reason is about. */
  role: DraftRole
  /** Share of that lane's picks among the champions still available (0..1). */
  laneShare: number
  winRate: number | null
  banRate: number | null
  /** For a lane reason: the pool champion it was measured against, with the real numbers. */
  answer: { championId: number; winRate: number; games: number } | null
  /** For a lane reason: how the usually played champions do against it (real win rate). */
  usualWinRate: number | null
}

/**
 * In an anonymous draft nobody can be named as the lane opponent, only a champion the other side
 * has locked in. The manual choice is kept as this string next to the player ids of the other
 * drafts.
 */
export const championOpponent = (championId: number) => `champion:${championId}`
export function opponentChampionId(value: string | null | undefined) {
  return Number(/^champion:(\d+)$/.exec(value ?? '')?.[1] ?? 0)
}

/** A lane the source does not list for a champion is still possible, just very unlikely. */
const UNLISTED_LANE_SHARE = 0.005

/**
 * "Strong in this patch" starts here. Measured on the source (Korea, Emerald+, patch 16.23): the
 * middle half of all lane picks wins between 49.2% and 51.1%, one in twenty wins more than 51.9%.
 */
const STRONG_WIN_RATE = 0.51
/** Only half of a strong champion's value is denied by a ban: the own team loses it too. */
const STRENGTH_BAN_WEIGHT = 0.5
/**
 * A champion has to be in one of fifty games of a lane before "strong" is a reason to ban it,
 * and what it wins above the threshold counts up to three points. Measured on the source (NA,
 * Gold, 16.23): a pick seen in 1.4% of a lane's games won 57.7%. Numbers like that belong to the
 * few specialists who play it, not to the champion, and would otherwise lead every list.
 */
const STRONG_MIN_LANE_SHARE = 0.02
const STRONG_MAX_EXCESS = 0.03
/** Nine of the ten bans of a game are other people's. */
const OTHERS_BANS = 0.9

/**
 * How likely nobody else bans the champion in this game, from how often it is banned at all.
 * Everyone bans at the same moment, so a ban on what somebody else takes out anyway is wasted;
 * a ban is worth only as much as the chance that it is the one that removes the champion.
 */
function leftUnbanned(banRate: number | null) {
  return banRate !== null && banRate > 0 ? (1 - Math.min(banRate, 1)) ** OTHERS_BANS : 1
}

/**
 * How a champion's play divides over the five lanes. The source lists only the lanes a champion
 * is really played in; what those leave over is spread across the others. A champion the source
 * does not list at all could be anywhere.
 */
function laneShares(meta: DraftMeta, championId: number) {
  const listed = new Map<DraftRole, number>()
  for (const role of DRAFT_ROLES) {
    const share = meta.lanes[role].find((champion) => champion.championId === championId)?.share
    if (share !== null && share !== undefined && share > 0) listed.set(role, share)
  }
  const unlisted = DRAFT_ROLES.length - listed.size
  const total = [...listed.values()].reduce((sum, share) => sum + share, 0)
  const rest = unlisted ? Math.max(UNLISTED_LANE_SHARE, (1 - total) / unlisted) : 0
  const shares = {} as Record<DraftRole, number>
  for (const role of DRAFT_ROLES) shares[role] = listed.get(role) ?? rest
  return shares
}

/**
 * Which locked opposing champion is in the given lane. The client does not say, so every way of
 * putting the locked champions into different lanes is weighed by how often each champion is
 * played there. Returns a share per champion and `open`: how likely that lane is still unpicked.
 */
export function inferEnemyLane(
  lockedChampionIds: number[],
  meta: DraftMeta,
  role: DraftRole
): { champions: Array<{ championId: number; weight: number }>; open: number } {
  const champions = [...new Set(lockedChampionIds.filter((id) => id > 0))]
    .sort((a, b) => a - b)
    .slice(0, DRAFT_ROLES.length)
  if (!champions.length) return { champions: [], open: 1 }
  const shares = champions.map((id) => laneShares(meta, id))
  const weights = new Map<number, number>()
  let total = 0
  let open = 0
  const visit = (index: number, taken: DraftRole[], weight: number, inLane: number | null) => {
    if (index === champions.length) {
      total += weight
      if (inLane === null) open += weight
      else weights.set(inLane, (weights.get(inLane) ?? 0) + weight)
      return
    }
    for (const lane of DRAFT_ROLES) {
      if (taken.includes(lane)) continue
      visit(
        index + 1,
        [...taken, lane],
        weight * shares[index][lane],
        lane === role ? champions[index] : inLane
      )
    }
  }
  // At most 5! arrangements.
  visit(0, [], 1, null)
  return {
    champions: champions
      .map((championId) => ({ championId, weight: (weights.get(championId) ?? 0) / total }))
      .filter((row) => row.weight > 0)
      .sort((a, b) => b.weight - a.weight || a.championId - b.championId),
    open: open / total
  }
}

/** Champions the opposing lane can still bring: not banned, not taken, not disabled. */
function openLane(
  context: DraftContext,
  meta: DraftMeta,
  role: DraftRole,
  disabled: ReadonlySet<number>
) {
  const rows = meta.lanes[role].filter(
    (champion) =>
      champion.pickRate > 0 &&
      !context.banned.has(champion.championId) &&
      !context.locked.has(champion.championId) &&
      !disabled.has(champion.championId)
  )
  const total = rows.reduce((sum, champion) => sum + champion.pickRate, 0)
  return rows.map((champion) => ({ champion, share: total ? champion.pickRate / total : 0 }))
}

/**
 * Who the local player's candidates are measured against. Once the lane opponent has locked in,
 * that champion; before that, the lane's usual picks by how often each appears; in between
 * (some opponents locked, none surely in this lane), both by their likelihood.
 */
export function buildBlindTargetPool(
  context: DraftContext,
  role: DraftRole | null,
  meta: DraftMeta | null,
  manualChampionId: number | null,
  disabled: ReadonlySet<number> = new Set()
): TargetPool {
  const result: TargetPool = {
    source: 'unresolved',
    players: [],
    champions: [],
    unknownRole: false
  }
  if (!role) return result
  const locked = context.enemies.map((slot) => slot.lockedChampionId).filter((id) => id > 0)
  if (manualChampionId && locked.includes(manualChampionId)) {
    result.source = 'manual'
    result.champions = [{ championId: manualChampionId, weight: 1 }]
    return result
  }
  if (!meta) return result

  // With all five locked every arrangement fills this lane, so nothing is left open.
  const lane = inferEnemyLane(locked, meta, role)
  const weights = new Map<number, number>()
  for (const row of lane.champions) weights.set(row.championId, row.weight)
  if (lane.open > 0)
    for (const { champion, share } of openLane(context, meta, role, disabled))
      weights.set(champion.championId, (weights.get(champion.championId) ?? 0) + lane.open * share)
  const open = lane.open

  result.champions = [...weights]
    .map(([championId, weight]) => ({ championId, weight }))
    .filter((row) => row.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.championId - b.championId)
  if (!result.champions.length) return result
  result.source = open >= 0.95 ? 'lane' : open <= 0.05 ? 'locked' : 'mixed'
  return result
}

/** A champion needs some twenty older games before its mastery alone makes it a candidate. */
const MASTERY_PICK_MIN_POINTS = 15_000
/** Played in the lane often enough to be a pick of that lane. */
const MASTERY_PICK_LANE_SHARE = 0.3
/** How many candidates the player's own champions make up before anything is suggested. */
const OWN_CANDIDATES = 5

/**
 * [lolps] Completes the local player's candidates for a lane.
 *
 * - Every candidate learns what the champion mastery says about older practice.
 * - Older mains join: champions of this lane with a good deal of mastery that the recent ranked
 *   games of the lane do not contain (a main of last season, a champion played in normal games,
 *   a lane the player seldom gets). They are the player's own, so they come before suggestions
 *   and are kept out of the ban advice like any champion the player plays.
 * - With `suggest`, and only when the player still has fewer than three, the lane's strong
 *   common picks fill the list as a reference, marked as suggestions.
 *
 * A hand-picked list and a locked pick are left as they are.
 */
export function extendCandidates(
  own: PoolChampion[],
  context: DraftContext,
  role: DraftRole | null,
  manual: number[] | null,
  pickable: ReadonlySet<number>,
  disabled: ReadonlySet<number>,
  meta: DraftMeta | null,
  mastery: Readonly<Record<number, ChampionMastery>> | null | undefined,
  now: number,
  suggest: boolean
): PoolChampion[] {
  const practised = (champion: PoolChampion): PoolChampion => {
    const entry = mastery?.[champion.championId]
    return entry && entry.championPoints > 0
      ? {
          ...champion,
          experience: masteryExperience(entry, champion.games, now),
          masteryPoints: entry.championPoints
        }
      : champion
  }
  const result = own.map(practised)
  if (!role || !meta || manual || context.self.lockedChampionId > 0) return result
  const taken = new Set(result.map((champion) => champion.championId))
  const free = (championId: number) =>
    !taken.has(championId) &&
    pickable.has(championId) &&
    !disabled.has(championId) &&
    !context.banned.has(championId) &&
    !context.locked.has(championId) &&
    !context.allyIntents.has(championId)

  if (mastery && result.length < OWN_CANDIDATES) {
    const older = meta.lanes[role]
      .filter(
        (champion) =>
          free(champion.championId) &&
          (champion.share ?? 0) >= MASTERY_PICK_LANE_SHARE &&
          (mastery[champion.championId]?.championPoints ?? 0) >= MASTERY_PICK_MIN_POINTS
      )
      .map((champion) =>
        practised({ championId: champion.championId, games: 0, wins: 0, fromMastery: true })
      )
      .sort(
        (a, b) =>
          (b.experience ?? 0) - (a.experience ?? 0) ||
          (b.masteryPoints ?? 0) - (a.masteryPoints ?? 0) ||
          a.championId - b.championId
      )
      .slice(0, OWN_CANDIDATES - result.length)
    for (const champion of older) {
      taken.add(champion.championId)
      result.push(champion)
    }
  }

  if (!suggest || result.length >= 3) return result
  const suggestions = meta.lanes[role]
    .filter(
      (champion) =>
        free(champion.championId) &&
        // Really a pick of this lane, and one that at least holds its own there.
        champion.winRate !== null &&
        champion.winRate >= 0.5 &&
        (champion.share ?? 0) >= 0.5
    )
    .sort(
      (a, b) =>
        (a.tier ?? 9) - (b.tier ?? 9) || b.pickRate - a.pickRate || a.championId - b.championId
    )
    .slice(0, 5 - result.length)
    .map((champion) =>
      practised({ championId: champion.championId, games: 0, wins: 0, suggested: true })
    )
  return [...result, ...suggestions]
}

/**
 * The local player's candidates in an anonymous draft: their own pool for the lane, older mains
 * known from the champion mastery, and when that is still too little to choose from (an off-role
 * game), the lane's strongest common picks that they own, marked as suggestions.
 */
export function blindCandidates(
  context: DraftContext,
  history: Parameters<typeof pickCandidates>[1],
  role: DraftRole | null,
  manual: number[] | null,
  pickable: Set<number>,
  disabled: Set<number>,
  meta: DraftMeta | null,
  mastery: Readonly<Record<number, ChampionMastery>> | null = null,
  now = Date.now()
): PoolChampion[] {
  return extendCandidates(
    pickCandidates(context, history, role, manual, pickable, disabled),
    context,
    role,
    manual,
    pickable,
    disabled,
    meta,
    mastery,
    now,
    true
  )
}

/**
 * What to ban when the opponents are anonymous.
 *
 * Lane: a ban takes one champion out of the opposing lane's possible picks. Its worth is how
 * much the expected matchup of the local player's pool improves: how often the champion shows up
 * there, times how much worse than the lane's average it is for the pool.
 *
 * Only matchups the pool actually loses are lane reasons; "less good than usual" is not one.
 *
 * Strength: a champion that wins clearly more often than most is worth denying wherever it is
 * played, weighed by how often the opposing team would pick it. A ban takes it from both teams,
 * so this counts for less than a lane reason of the same size, and mostly fills the list when the
 * lane gives no reason.
 *
 * Either way the worth is scaled by the chance that nobody else bans the champion in the same
 * moment (see leftUnbanned).
 */
export function rankBlindBans(
  context: DraftContext,
  role: DraftRole | null,
  candidates: PoolChampion[],
  samples: Record<number, MatchupSample[]>,
  meta: DraftMeta | null,
  bannable: ReadonlySet<number>,
  disabled: ReadonlySet<number>,
  learning?: import('./learning').DraftLearning | null
): BlindBanAdvice[] {
  if (context.banState !== 'active' || context.banFinished || !meta) return []
  // What the player really plays (or is showing). Champions that were only suggested from the
  // lane's statistics say nothing about the player, so they neither shape the bans nor are
  // spared from them.
  const pool = candidates.filter((champion) => !champion.suggested)
  const hover = context.self.hoverChampionId
  const own = new Set([...pool.map((champion) => champion.championId), hover])
  const excluded = (id: number) =>
    !bannable.has(id) ||
    disabled.has(id) ||
    context.banned.has(id) ||
    context.locked.has(id) ||
    context.allyIntents.has(id) ||
    context.allyBanIntents.has(id) ||
    own.has(id)

  const laneReasons = new Map<number, BlindBanAdvice>()
  const measured = new Set<number>()
  if (role && pool.length) {
    const outlook = createPoolOutlook(
      pool,
      samples,
      hover,
      context.pickOrder ? context.pickOrder.enemyBefore / DRAFT_ROLES.length : 0.5
    )
    // The champion being shown is about to be taken by the player: the other side cannot have it.
    const available = openLane(context, meta, role, disabled).filter(
      (row) => row.champion.championId !== hover
    )
    const availableShare = available.reduce((sum, row) => sum + row.share, 0)
    const lane = available.map((row) => ({
      ...row,
      share: availableShare ? row.share / availableShare : 0,
      outlook: outlook(row.champion.championId)
    }))
    // Unknown matchups count as even: they neither earn nor cost a ban.
    const average = lane.reduce((sum, row) => sum + row.share * row.outlook.edge, 0)
    for (const { champion, share, outlook: against } of lane) {
      if (!against.known) continue
      measured.add(champion.championId)
      // A matchup the pool holds its own in is no reason for a ban, however common it is.
      if (excluded(champion.championId) || share >= 1 || against.edge >= 0) continue
      const score = (share / (1 - share)) * (average - against.edge)
      if (score <= 0) continue
      laneReasons.set(champion.championId, {
        championId: champion.championId,
        score,
        reason: 'lane',
        role,
        laneShare: share,
        winRate: champion.winRate,
        banRate: champion.banRate,
        answer: against.answer,
        usualWinRate: against.usualWinRate
      })
    }
  }

  // A champion played in several lanes adds up; the card names the lane where it weighs most.
  const strengthReasons = new Map<number, BlindBanAdvice>()
  const largestPart = new Map<number, number>()
  for (const lane of DRAFT_ROLES) {
    for (const { champion, share } of openLane(context, meta, lane, disabled)) {
      // The local player's own lane is judged by the matchups above wherever they are known.
      if (lane === role && measured.has(champion.championId)) continue
      if (
        excluded(champion.championId) ||
        champion.winRate === null ||
        share < STRONG_MIN_LANE_SHARE
      )
        continue
      const part =
        STRENGTH_BAN_WEIGHT *
        share *
        Math.min(STRONG_MAX_EXCESS, Math.max(0, champion.winRate - STRONG_WIN_RATE))
      if (part <= 0) continue
      const previous = strengthReasons.get(champion.championId)
      if (previous && (largestPart.get(champion.championId) ?? 0) >= part) {
        previous.score += part
        continue
      }
      largestPart.set(champion.championId, part)
      strengthReasons.set(champion.championId, {
        championId: champion.championId,
        score: (previous?.score ?? 0) + part,
        reason: 'strength',
        role: lane,
        laneShare: share,
        winRate: champion.winRate,
        banRate: champion.banRate,
        answer: null,
        usualWinRate: null
      })
    }
  }

  return [...new Set([...laneReasons.keys(), ...strengthReasons.keys()])]
    .map((championId): BlindBanAdvice => {
      const lane = laneReasons.get(championId)
      const strength = strengthReasons.get(championId)
      const main = lane && (!strength || lane.score >= strength.score) ? lane : strength!
      const personalShift =
        lane && learning ? learning.ban(championId, context.self.lockedChampionId || hover) : 0
      return {
        ...main,
        ...(personalShift ? { personalShift } : {}),
        score:
          ((lane?.score ?? 0) * (1 + personalShift) + (strength?.score ?? 0)) *
          leftUnbanned(main.banRate)
      }
    })
    .sort((a, b) => b.score - a.score || a.championId - b.championId)
}
