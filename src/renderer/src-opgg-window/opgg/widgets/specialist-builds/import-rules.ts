import { SUMMONER_SPELL_FLASH_ID, SUMMONER_SPELL_SMITE_ID } from '@shared/constants/summoner-spells'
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
import { type Opponent, type ZedDraft, resolvePrediction } from './draft'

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
export const pageName = '[League Akari] Zed99'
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
 * Between lanes the spells may be copied too. Measured on the public records of 2026-12-24:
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

/** Why Zed99 gave a slot back to the general auto-config. */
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
 * Zed99 then looks at the slot once more. Every other hand-back stays until 重新导入.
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

// Results after which Zed99 does not write the slot again by itself. `newer`: the slot was not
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
  /** The window is shown and the history has been read. */
  ready: boolean
  /** There is a lane opponent, and it may be imported for (seat, manual target, firm prediction). */
  opponent: boolean
  reliable: boolean
  /** A game against that opponent exists, and whether the two sources disagree about it. */
  record: boolean
  conflict: boolean
  /** The history is being read again: a missing or disputed game may still be settled. */
  refreshing: boolean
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
 * [lolps] A slot is reserved for Zed99 only while Zed99 can still deliver it. This names the
 * reason it certainly will not, or null while it still may. A slot handed back stays with the
 * general auto-config for the rest of the champion select unless the user takes it back
 * (重新导入, or the choice `revokedByHand` names), so every reason here is a settled fact, not
 * a state that is merely pending. A slot Zed99 has written is never handed back.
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
  draft: ZedDraft,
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
export function reliableOpponent(draft: ZedDraft, opponent: Opponent, priors: RolePriors | null) {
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

export function canWriteDraft(
  session: ChampSelectSession,
  flow: GameflowSession,
  expected: ImportTarget
) {
  if (expected.opponent.reason === 'preview') return false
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
    (flow.phase && flow.phase !== 'ChampSelect') ||
    flow.gameClient?.running ||
    session.isSpectating ||
    session.skipChampionSelect ||
    session.benchEnabled ||
    session.localPlayerCellId !== expected.cell ||
    session.queueId !== expected.queue ||
    (queue.id > 0 && session.queueId > 0 && queue.id !== session.queueId) ||
    (flow.gameData.gameId > 0 && session.gameId > 0 && flow.gameData.gameId !== session.gameId) ||
    queue.mapId !== 11 ||
    queue.gameMode !== 'CLASSIC' ||
    (flow.map?.id > 0 && flow.map.id !== 11) ||
    !['BAN_PICK', 'FINALIZATION'].includes(phase) ||
    (phase === 'FINALIZATION' &&
      !session.timer.isInfinite &&
      session.timer.adjustedTimeLeftInPhase <= 0)
  )
    return false
  const me = session.myTeam.find((p) => p.cellId === expected.cell)
  const enemy = session.theirTeam.find((p) => p.cellId === expected.enemyCell)
  if (
    me?.championId !== 238 ||
    (me.puuid && me.puuid !== expected.player) ||
    me.assignedPosition !== expected.seat ||
    enemy?.championId !== expected.opponent.id
  )
    return false
  const picks = session.actions.flat().filter((a) => a.type === 'pick')
  const locked = (cellId: number) =>
    picks.some((a) => a.actorCellId === cellId && a.completed && !a.isInProgress)
  // Some variants omit an entire team's action list. Only finalization can prove a lock there.
  const complete = (cellId: number, team: ChampSelectSession['myTeam']) =>
    locked(cellId) ||
    (phase === 'FINALIZATION' && !picks.some((a) => team.some((p) => p.cellId === a.actorCellId)))
  if (!complete(me.cellId, session.myTeam) || !complete(enemy.cellId, session.theirTeam))
    return false
  // "Assigned" is the one enemy seat the client places in my lane. A prediction is only
  // written while no enemy seat carries my lane and the predicted seat carries none at all.
  const laners = session.theirTeam.filter(
    (p) => specialistLane(p.assignedPosition) === expected.lane
  )
  if (expected.opponent.reason === 'assigned') return laners.length === 1 && laners[0] === enemy
  if (expected.opponent.reason === 'predicted') {
    const ids = session.theirTeam.map((p) => p.championId).sort((a, b) => a - b)
    return (
      !laners.length &&
      ids.length === 5 &&
      ids.join(',') === expected.lockedIds &&
      session.theirTeam.every((p) => complete(p.cellId, session.theirTeam)) &&
      specialistLane(enemy.assignedPosition) === null
    )
  }
  return expected.opponent.reason === 'manual'
}

export function clientPatch(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,2})\.(\d{1,2})(?:\.\d+){0,3}$/.exec(value.trim())
  return match && Number(match[1]) > 0 && Number(match[2]) > 0
    ? `${Number(match[1])}.${Number(match[2])}`
    : null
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

// How the client's map data may name each position, lower-cased.
const POSITION_KEYS: Record<SpecialistLane, readonly string[]> = {
  top: ['top'],
  jungle: ['jungle'],
  middle: ['middle', 'mid'],
  bottom: ['bottom', 'bot'],
  utility: ['utility', 'support']
}

function positionSpells(
  map: object | undefined,
  lanes: readonly SpecialistLane[]
): number[] | null {
  if (!map) return []
  const keys = lanes.flatMap((lane) => POSITION_KEYS[lane])
  const result: number[] = []
  for (const [key, value] of Object.entries(map)) {
    if (!keys.includes(key.toLowerCase())) continue
    if (!Array.isArray(value?.spells) || !value.spells.every(Number.isInteger)) return null
    result.push(...value.spells)
  }
  return result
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
  const banned = positionSpells(map?.perPositionDisallowedSummonerSpells, lanes)
  const required = positionSpells(map?.perPositionRequiredSummonerSpells, lanes)
  if (
    !banned ||
    !required ||
    ids.length !== 2 ||
    ids[0] === ids[1] ||
    !Number.isFinite(level) ||
    ids.some(
      (id) =>
        spells[id]?.id !== id ||
        !spells[id].gameModes.includes('CLASSIC') ||
        !(spells[id].summonerLevel <= level) ||
        banned.includes(id)
    ) ||
    required.some((id) => !ids.includes(id)) ||
    // Whatever the map data lists: Smite goes to a jungle seat only, and a jungle seat needs it.
    (ids.includes(SUMMONER_SPELL_SMITE_ID)
      ? lanes.some((lane) => lane !== 'jungle')
      : lanes.includes('jungle'))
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
