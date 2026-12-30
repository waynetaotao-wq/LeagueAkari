import { SUMMONER_SPELL_FLASH_ID } from '@shared/constants/summoner-spells'
import {
  type SpecialistGame,
  type SpecialistLane,
  specialistLane
} from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { Style, SummonerSpell } from '@shared/types/league-client/game-data'
import type { GameflowSession } from '@shared/types/league-client/gameflow'

import {
  MATCHUP_AUTO_APPLY_MIN_PROBABILITY,
  matchupSessionIdentityKey,
  resolveMatchupSessionIdentity
} from '../../matchup-lifecycle'
import { spellsFitPositions } from '../../utils/position-spells'
import { type Opponent, type SpecialistDraft, resolvePrediction } from './draft'

export type Slot = 'runes' | 'spells'
export type FlashPosition = 'recorded' | 'auto' | 'd' | 'f'
export type ImportOutcome =
  | 'applied'
  | 'same'
  | 'personal'
  | 'edited'
  | 'invalid'
  | 'noRoom'
  | 'pageConflict'
  | 'unconfirmed'
  | 'failed'
  | 'wrongPatch'
  | 'unknownPatch'
  | 'changed'
  | 'pending'
  | 'resources'
  | 'newer'
  | 'conflict'
  | 'otherLane'
export type ImportReport = Partial<Record<Slot, ImportOutcome>>
export const slots: Slot[] = ['runes', 'spells']

/**
 * A jungle game and a lane game are different jobs. A jungle page is built around clearing
 * camps and a jungle pair around Smite, in ways the opponent does not explain, so neither
 * supplies runes or spells for the other. The card still shows the game, with its lane.
 */
export function acrossJungle(game: Pick<SpecialistGame, 'lane'>, lane: SpecialistLane) {
  return (game.lane === 'jungle') !== (lane === 'jungle')
}

/** Whether a game can supply the rune page of a player in `lane`: any lane on its own side. */
export function runesFromGame(game: Pick<SpecialistGame, 'lane'>, lane: SpecialistLane) {
  return !acrossJungle(game, lane)
}

/**
 * Between lanes the spells may be copied too. Measured on Zed99's public records of 2026-12-24:
 * his lane games use the same pairs in every lane (Flash with Teleport or Ignite in 92 of 101
 * mid and 24 of 29 top games), his jungle games Flash with Smite in 7 of 7. Set to false to
 * take spells from same-lane games only.
 */
export const SPELLS_ACROSS_LANES = true

/** Whether a game can supply the summoner spells of a player in `lane`. */
export function spellsFromGame(game: Pick<SpecialistGame, 'lane'>, lane: SpecialistLane) {
  if (game.lane === lane) return true
  return SPELLS_ACROSS_LANES && !acrossJungle(game, lane)
}

/** How long a reason to hand a slot back has to hold before it is acted on. */
export const HAND_BACK_SETTLE_MS = 600

/** How long one import may take from the start of its requests before it is ended. */
export const IMPORT_LIMIT_MS = 4500

/** Why the specialist's import gave a slot back to the general auto-config. */
export type HandBack =
  | 'lane'
  | 'noSample'
  | 'conflict'
  | 'prediction'
  | 'preview'
  | 'unavailable'
  | 'wrongPatch'
  | 'unknownPatch'
  | 'invalid'
  | 'otherLane'
  | 'noRoom'
  | 'pageConflict'
  | 'failed'
  | 'newer'

/**
 * The two hand-backs the card itself tells the user how to undo, and the choice made by hand in
 * the matchup panel that undoes each: an unknown lane is settled by choosing the lane, an unsure
 * opponent by naming the opponent or by choosing another lane (whose opponent may be certain).
 * The import then looks at the slot once more. Every other hand-back stays until 重新导入.
 */
const REVOKED_BY: Partial<Record<HandBack, readonly ('lane' | 'opponent')[]>> = {
  lane: ['lane'],
  prediction: ['lane', 'opponent']
}

export function revokedByHand(reason: HandBack, chosen: { lane: boolean; opponent: boolean }) {
  return !!REVOKED_BY[reason]?.some((choice) => chosen[choice])
}

/**
 * Whether role statistics that are missing can still arrive from this data source. OP.GG and
 * LOL.PS have them; while the source is still being read (null) it may turn out to be either.
 */
export function suppliesRoleStatistics(source: string | null | undefined) {
  return !source || source === 'opgg' || source === 'lolps'
}

// Results after which the import does not write the slot again by itself. `newer`: the slot was not
// written yet and another slot holds an older game, so the newer one waits for 重新导入.
const FINAL_OUTCOMES: readonly ImportOutcome[] = [
  'wrongPatch',
  'unknownPatch',
  'invalid',
  'otherLane',
  'noRoom',
  'pageConflict',
  'failed',
  'newer'
]

export interface HandBackFacts {
  /** Nothing names the player's lane: the card is only guessing. */
  assumedLane: boolean
  /** The specialist's record has been read and its sources are not both down. */
  ready: boolean
  /** There is a lane opponent, and it may be imported for (seat, manual target, firm prediction). */
  opponent: boolean
  reliable: boolean
  /** A game against that opponent exists, and whether the two sources disagree about it. */
  record: boolean
  conflict: boolean
  /** The history is being read again: a missing or disputed game may still be settled. */
  refreshing: boolean
  /**
   * Older pages of an on-demand history are still on their way: a game that is missing may be
   * on one of them. Never so for Zed99, whose history is read ahead.
   */
  filling?: boolean
  /** All five enemy picks are locked. A prediction cannot get firmer after that. */
  enemiesLocked: boolean
  /** The picks are over. What cannot be written now will not be written in time. */
  finalization: boolean
  /** An import can run now: both locks, the client ready. */
  writable: boolean
  /** The opponent has to be guessed and the role statistics for it have not arrived yet. */
  awaitingStatistics: boolean
  /** The card shows another enemy for a moment. That pauses the import. */
  previewing: boolean
  /** This slot when an import can run: what blocks it, or the result of its last import. */
  outcome: ImportOutcome | null
}

/**
 * [lolps] A slot is reserved for the specialist's import ("绝活实战") only while that import can
 * still deliver it. This names the reason it certainly will not, or null while it still may. A
 * slot handed back stays with the general auto-config for the rest of the champion select
 * unless the user takes it back (重新导入, or the choice `revokedByHand` names), so every reason
 * here is a settled fact, not a state that is merely pending. A slot the import has written is
 * never handed back.
 */
export function handBack(facts: HandBackFacts): HandBack | null {
  // A preview only pauses the import. Still on when the picks end, it has cost the slot.
  return settled(facts) ?? (facts.previewing && facts.finalization ? 'preview' : null)
}

function settled(facts: HandBackFacts): HandBack | null {
  if (facts.assumedLane) return 'lane'
  if (!facts.ready) return facts.finalization ? 'unavailable' : null
  if (!facts.opponent || !facts.reliable) {
    if (facts.finalization) return 'prediction'
    // Statistics still on their way may make the guess firm: wait for them, as for the history.
    return facts.enemiesLocked && !facts.awaitingStatistics ? 'prediction' : null
  }
  if (!facts.record || facts.conflict) {
    if (facts.refreshing && !facts.finalization) return null
    // "No game against this opponent" is not a settled fact while pages are still coming in.
    if (!facts.record && facts.filling && !facts.finalization) return null
    return facts.record ? 'conflict' : 'noSample'
  }
  if (!facts.writable) return facts.finalization ? 'unavailable' : null
  if (facts.outcome && FINAL_OUTCOMES.includes(facts.outcome)) return facts.outcome as HandBack
  // Local data still loading, or the draft moved under a request: only the end decides.
  if (facts.outcome === 'resources' || facts.outcome === 'changed')
    return facts.finalization ? 'unavailable' : null
  return null
}

export interface ImportTarget {
  key: string
  /** The player's champion: the one whose specialist's game is imported. */
  championId: number
  cell: number
  /** The lane the opponent was found for: the matchup panel's lane, else the client's. */
  lane: SpecialistLane
  /** The seat's own position as the client wrote it. Personal presets are keyed by it. */
  seat: string
  opponent: Opponent
  enemyCell: number
  lockedIds: string
  queue: number
  player: string
}

export function importTarget(
  draft: SpecialistDraft,
  opponent: Opponent,
  session: ChampSelectSession,
  player: string
): ImportTarget | null {
  const me = session.myTeam.find((p) => p.cellId === session.localPlayerCellId)
  const enemies = session.theirTeam.filter((p) => p.championId === opponent.id)
  if (
    !me ||
    !player ||
    draft.assumedLane ||
    enemies.length !== 1 ||
    !draft.ids.includes(opponent.id)
  )
    return null
  return {
    key: draft.key,
    championId: draft.championId,
    cell: me.cellId,
    lane: draft.lane,
    seat: me.assignedPosition,
    opponent,
    enemyCell: enemies[0].cellId,
    lockedIds:
      opponent.reason === 'predicted'
        ? draft.ids
            .slice()
            .sort((a, b) => a - b)
            .join(',')
        : '',
    queue: session.queueId,
    player
  }
}

// Low-confidence guesses are useful for reading. Wait for the complete enemy team to import
// a prediction, and require the actual position data to support that particular champion.
// Nothing is imported for a lane the player is only assumed to hold.
export function reliableOpponent(
  draft: SpecialistDraft,
  opponent: Opponent,
  priors: RolePriors | null
) {
  if (opponent.reason === 'preview' || draft.assumedLane) return false
  if (opponent.reason === 'assigned') return draft.assigned === opponent.id
  if (opponent.reason === 'manual')
    return draft.known?.source === 'manual' && draft.known.championId === opponent.id
  if (draft.ids.length !== 5 || !draft.eligible.length) return false
  const rates = draft.shared ? draft.shared.priors : priors
  if (
    !rates ||
    !draft.eligible.every((id) => Object.values(rates[id] ?? {}).some((n) => n && n > 0)) ||
    !(Number(rates[opponent.id]?.[draft.lane]) > 0)
  )
    return false
  const guess = resolvePrediction(draft, priors)
  return (
    guess?.championId === opponent.id &&
    (guess.probability ?? 0) >= MATCHUP_AUTO_APPLY_MIN_PROBABILITY &&
    (!draft.known || (draft.known.probability ?? 0) >= MATCHUP_AUTO_APPLY_MIN_PROBABILITY)
  )
}

/**
 * What in the client's own state stands between a decided target and a write. One word, also
 * for the log (`blocked=lock:<word>`), so that a log of a real champion select says which lock
 * was missing:
 *   session    another champion select, seat or queue than the one decided for
 *   flow       the client is not in an ordinary champion select on Summoner's Rift
 *   phase      the picks have not begun, or the champion select is over
 *   seat       my seat or the opponent's no longer holds what was decided for
 *   myPick     my own pick is not locked
 *   enemyPick  the opponent's pick is not locked (a prediction: any of the five)
 *   lane       the enemy lanes no longer support this opponent
 *   preview    the target is only a look at another matchup
 */
export type DraftObstacle =
  'session' | 'flow' | 'phase' | 'seat' | 'myPick' | 'enemyPick' | 'lane' | 'preview'

export function draftObstacle(
  session: ChampSelectSession,
  flow: GameflowSession,
  expected: ImportTarget
): DraftObstacle | null {
  if (expected.opponent.reason === 'preview') return 'preview'
  const phase = session.timer?.phase
  const queue = flow.gameData.queue
  const identity = resolveMatchupSessionIdentity({
    phase: 'ChampSelect',
    champSelectSession: session,
    gameflowSession: flow
  })
  if (
    !identity ||
    matchupSessionIdentityKey(identity) !== expected.key ||
    session.localPlayerCellId !== expected.cell ||
    session.queueId !== expected.queue
  )
    return 'session'
  // [lolps] `flow.gameData.gameId` is not compared with the champion select's game. The client
  // writes that number when a game starts and leaves it until the next one starts: through the
  // next lobby and champion select it is still the game before (0 only until the first game of
  // a client run). Measured 2026-12-28 in the client's own logs: eleven champion selects in a
  // row carried the previous game's number from the first second to the last. Comparing the two
  // refused every import after the first game. The champion select names its game itself
  // (`expected.key`); the game-flow session only says that a champion select is running, for
  // which queue and on which map.
  if (
    (flow.phase && flow.phase !== 'ChampSelect') ||
    flow.gameClient?.running ||
    session.isSpectating ||
    session.skipChampionSelect ||
    session.benchEnabled ||
    (queue.id > 0 && session.queueId > 0 && queue.id !== session.queueId) ||
    queue.mapId !== 11 ||
    queue.gameMode !== 'CLASSIC' ||
    (flow.map?.id > 0 && flow.map.id !== 11)
  )
    return 'flow'
  if (
    !['BAN_PICK', 'FINALIZATION'].includes(phase) ||
    (phase === 'FINALIZATION' &&
      !session.timer.isInfinite &&
      session.timer.adjustedTimeLeftInPhase <= 0)
  )
    return 'phase'
  const me = session.myTeam.find((p) => p.cellId === expected.cell)
  const enemy = session.theirTeam.find((p) => p.cellId === expected.enemyCell)
  if (
    me?.championId !== expected.championId ||
    (me.puuid && me.puuid !== expected.player) ||
    me.assignedPosition !== expected.seat ||
    enemy?.championId !== expected.opponent.id
  )
    return 'seat'
  const picks = session.actions.flat().filter((a) => a.type === 'pick')
  const locked = (cellId: number) =>
    picks.some((a) => a.actorCellId === cellId && a.completed && !a.isInProgress)
  // Some variants omit an entire team's action list. Only finalization can prove a lock there.
  const complete = (cellId: number, team: ChampSelectSession['myTeam']) =>
    locked(cellId) ||
    (phase === 'FINALIZATION' && !picks.some((a) => team.some((p) => p.cellId === a.actorCellId)))
  if (!complete(me.cellId, session.myTeam)) return 'myPick'
  if (!complete(enemy.cellId, session.theirTeam)) return 'enemyPick'
  // "Assigned" is the one enemy seat the client places in my lane. A prediction is only
  // written while no enemy seat carries my lane and the predicted seat carries none at all.
  const laners = session.theirTeam.filter(
    (p) => specialistLane(p.assignedPosition) === expected.lane
  )
  if (expected.opponent.reason === 'assigned')
    return laners.length === 1 && laners[0] === enemy ? null : 'lane'
  if (expected.opponent.reason === 'predicted') {
    if (!session.theirTeam.every((p) => complete(p.cellId, session.theirTeam))) return 'enemyPick'
    const ids = session.theirTeam.map((p) => p.championId).sort((a, b) => a - b)
    return !laners.length &&
      ids.length === 5 &&
      ids.join(',') === expected.lockedIds &&
      specialistLane(enemy.assignedPosition) === null
      ? null
      : 'lane'
  }
  return expected.opponent.reason === 'manual' ? null : 'preview'
}

export function canWriteDraft(
  session: ChampSelectSession,
  flow: GameflowSession,
  expected: ImportTarget
) {
  return draftObstacle(session, flow, expected) === null
}

/**
 * The patch ("16.24") of a version string the client reports.
 *
 * [lolps] The game version is not a bare number. Measured 2026-12-29 in the client's own log,
 * the release it runs is named
 * `16.24.8469498+branch.releases-16-24.code.public.content.release.cpuarch.x86.platform.windows`
 * and the same build is written `16.24.846.9498` elsewhere. A reader that accepted digits and
 * dots only answered "patch unknown" for every import of a real evening. So: the two leading
 * numbers, then nothing, more dotted numbers, and optionally build information after a `+`.
 * Every release that information names ("releases-16-24", in whatever spelling) has to be the
 * release of the two numbers, or the string is not trusted. Anything else after the numbers is
 * still refused.
 */
export function clientPatch(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,2})\.(\d{1,2})(?:\.\d+){0,3}(?:\+(\S+))?$/.exec(value.trim())
  if (!match || !(Number(match[1]) > 0) || !(Number(match[2]) > 0)) return null
  const patch = `${Number(match[1])}.${Number(match[2])}`
  for (const named of (match[3] ?? '').matchAll(/releases?[-_.](\d+)[-_.](\d+)/gi))
    if (`${Number(named[1])}.${Number(named[2])}` !== patch) return null
  return patch
}

export function allowedPatch(
  gamePatch: string | null,
  local: string,
  releases?: readonly string[]
) {
  if (!gamePatch) return false
  if (gamePatch === local) return true
  const [year, number] = local.split('.').map(Number)
  if (number > 1) return gamePatch === `${year}.${number - 1}`
  // No guessing the last release of a season.
  const index = releases?.indexOf(local) ?? -1
  return index >= 0 && releases?.[index + 1] === gamePatch && gamePatch.startsWith(`${year - 1}.`)
}

export function runePage(game: SpecialistGame, styles: Record<number, Style>) {
  const { primaryStyle, secondaryStyle, runes } = game
  const primary = styles[primaryStyle]
  const secondary = styles[secondaryStyle]
  if (
    !runes ||
    primary?.id !== primaryStyle ||
    secondary?.id !== secondaryStyle ||
    !primary.allowedSubStyles.includes(secondaryStyle) ||
    primaryStyle === secondaryStyle ||
    runes.primary.length !== 4 ||
    runes.secondary.length !== 2 ||
    runes.shards.length !== 3 ||
    runes.primary[0] !== game.keystone ||
    new Set([...runes.primary, ...runes.secondary]).size !== 6
  )
    return null
  const regular = (tree: Style) => tree.slots.filter((s) => s.type === 'kMixedRegularSplashable')
  const stat = primary.slots.filter((s) => s.type === 'kStatMod')
  const rows = [primary.slots.find((s) => s.type === 'kKeyStone'), ...regular(primary)]
  const secondaryRows = regular(secondary)
  const sub = runes.secondary.map((id) => secondaryRows.findIndex((row) => row.perks.includes(id)))
  if (
    !runes.primary.every((id, i) => rows[i]?.perks.includes(id)) ||
    sub.some((i) => i < 0) ||
    sub[0] === sub[1] ||
    !runes.shards.every((id, i) => stat[i]?.perks.includes(id))
  )
    return null
  return {
    primaryStyleId: primaryStyle,
    subStyleId: secondaryStyle,
    selectedPerkIds: [...runes.primary, ...runes.secondary, ...runes.shards]
  }
}

/**
 * The recorded pair, or null when it is not valid for the player's position. `position` is the
 * lane the opponent was found for plus the client's own seat: when the two differ (a manual
 * lane in the matchup panel) the pair has to satisfy the rules of both.
 */
export function spellPair(
  game: SpecialistGame,
  spells: Record<number, SummonerSpell>,
  level: number,
  map: GameflowSession['map'],
  current: { spell1Id: number; spell2Id: number },
  preference: FlashPosition,
  position: Pick<ImportTarget, 'lane' | 'seat'>
) {
  const ids = game.spells
  const seat = specialistLane(position.seat)
  const lanes = seat && seat !== position.lane ? [position.lane, seat] : [position.lane]
  if (
    ids.length !== 2 ||
    ids[0] === ids[1] ||
    !Number.isFinite(level) ||
    !spellsFitPositions(ids, lanes, map) ||
    ids.some(
      (id) =>
        spells[id]?.id !== id ||
        !spells[id].gameModes.includes('CLASSIC') ||
        !(spells[id].summonerLevel <= level)
    )
  )
    return null
  const flash = SUMMONER_SPELL_FLASH_ID
  // Preserve both recorded slots for non-Flash games. A Flash preference must never add Flash.
  if (preference !== 'recorded' && ids.includes(flash)) {
    const slot =
      preference === 'd'
        ? 0
        : preference === 'f'
          ? 1
          : current.spell1Id === flash
            ? 0
            : current.spell2Id === flash
              ? 1
              : ids.indexOf(flash)
    if (ids[slot] !== flash) return { spell1Id: ids[1], spell2Id: ids[0] }
  }
  return { spell1Id: ids[0], spell2Id: ids[1] }
}
