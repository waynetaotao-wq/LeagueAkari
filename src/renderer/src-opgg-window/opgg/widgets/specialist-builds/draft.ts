import {
  SPECIALIST_FALLBACK_LANE,
  type SpecialistLane,
  specialistFor,
  specialistLane,
  specialistLogTag
} from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { Queue } from '@shared/types/league-client/gameflow'
import { resolveLaneOpponent } from '@shared/utils/lane-assignment'
import {
  type ComputedRef,
  type InjectionKey,
  type ShallowRef,
  inject,
  onBeforeUnmount,
  provide,
  shallowRef
} from 'vue'

import {
  type MatchupTargetResolution,
  areSameMatchupSession,
  matchupSessionIdentityKey,
  resolveAssignedLaneOpponent,
  resolveMatchupSessionIdentity,
  resolveScopedMatchupTarget
} from '../../matchup-lifecycle'

interface DraftObservation {
  key: string
  lane: string
  target: MatchupTargetResolution | null
  priors: RolePriors | null
}

type Observation = ShallowRef<ComputedRef<DraftObservation> | null>
const observation: InjectionKey<Observation> = Symbol('specialist-draft-observation')

export function provideDraftObservation() {
  provide(observation, shallowRef(null))
}

// One-way observation. Browsing a different matchup never changes the panel target.
export function publishDraftObservation(value: ComputedRef<DraftObservation>) {
  const holder = inject(observation, null)
  if (!holder) return
  holder.value = value
  onBeforeUnmount(() => {
    if (holder.value === value) holder.value = null
  })
}

export function useDraftObservation() {
  return inject(observation, null)
}

type DraftSession = Pick<
  ChampSelectSession,
  'id' | 'gameId' | 'isSpectating' | 'localPlayerCellId'
> & {
  actions: Pick<
    ChampSelectSession['actions'][number][number],
    'type' | 'actorCellId' | 'championId' | 'completed' | 'isInProgress'
  >[][]
  myTeam: Pick<
    ChampSelectSession['myTeam'][number],
    'cellId' | 'assignedPosition' | 'championId' | 'championPickIntent'
  >[]
  theirTeam: Pick<
    ChampSelectSession['theirTeam'][number],
    'cellId' | 'assignedPosition' | 'championId'
  >[]
}

/**
 * A champion that has a specialist (registry), on Summoner's Rift, in any lane: shown, hovered
 * or held by the player. Null for every other champion. The opponent is the enemy of the
 * player's own lane: the lane the matchup panel uses (it follows a manual lane switch there),
 * else the lane the client assigned. When neither names one, the guess falls back to
 * SPECIALIST_FALLBACK_LANE and `assumedLane` marks every opponent found that way as a guess.
 */
export function specialistDraft(
  phase: string | null,
  session: DraftSession | null,
  queue: Pick<Queue, 'gameMode' | 'mapId'> | undefined,
  observed?: DraftObservation
) {
  if (
    phase !== 'ChampSelect' ||
    !session ||
    session.isSpectating ||
    queue?.gameMode !== 'CLASSIC' ||
    (queue.mapId > 0 && queue.mapId !== 11)
  )
    return null
  const identity = resolveMatchupSessionIdentity({
    phase,
    champSelectSession: session,
    gameflowSession: null
  })
  const key = matchupSessionIdentityKey(identity)
  if (!identity || !key) return null
  const me = session.myTeam.find((member) => member.cellId === session.localPlayerCellId)
  if (!me) return null
  const shared = observed?.key === key ? observed : null
  const seatLane = specialistLane(me.assignedPosition)
  const knownLane = specialistLane(shared?.lane) ?? seatLane
  const lane = knownLane ?? SPECIALIST_FALLBACK_LANE
  const picks = session.actions.flat().filter((action) => action.type === 'pick')
  const mine = picks.filter((action) => action.actorCellId === me.cellId)
  // A seat reflects swaps. Never let an earlier completed pick override the current champion.
  const champion =
    me.championId ||
    mine.find((a) => a.isInProgress && !a.completed)?.championId ||
    (mine.some((a) => a.completed) ? 0 : me.championPickIntent)
  const specialist = specialistFor(champion)
  if (!specialist) return null
  const championId = specialist.championId
  const enemies = new Set(session.theirTeam.map((p) => p.cellId))
  const theirPicks = picks.filter((a) => enemies.has(a.actorCellId))
  const locked = new Set(theirPicks.filter((a) => a.completed).map((a) => a.actorCellId))
  const seats = session.theirTeam.map((p) =>
    theirPicks.length && !locked.has(p.cellId) ? { ...p, championId: 0 } : p
  )
  // An enemy on my own champion (blind pick) is no matchup the specialist has a record of.
  const ids = [
    ...new Set(
      seats
        .map((p) => p.championId)
        .filter((id) => Number.isInteger(id) && id > 0 && id !== championId)
    )
  ]
  const assigned = resolveAssignedLaneOpponent(seats, lane)
  // Once an enemy seat in my lane is known, wait for its lock. Never substitute a different
  // lane just because the real opponent is still hovering or the seat claims conflict.
  const laners = seats.filter((p) => specialistLane(p.assignedPosition) === lane)
  const pendingLane = laners.length === 1 && !laners[0].championId
  const eligible = laners.length
    ? []
    : ids.filter(
        (id) =>
          !seats.some((p) => p.championId === id && specialistLane(p.assignedPosition) !== null)
      )
  const observedTarget = shared?.target
  const known =
    observedTarget &&
    (observedTarget.source === 'manual' ? ids : eligible).includes(observedTarget.championId)
      ? observedTarget
      : null
  return {
    key,
    identity,
    /** The player's champion, and the fixed public account its games come from. */
    championId,
    specialist,
    ids,
    eligible,
    lane,
    assumedLane: !knownLane,
    /** The lane of the player's own seat as the client names it, if it names one. */
    seatLane,
    pendingLane,
    assigned: assigned && ids.includes(assigned) ? assigned : null,
    known,
    shared
  }
}

export type SpecialistDraft = NonNullable<ReturnType<typeof specialistDraft>>
export type Opponent = { id: number; reason: 'manual' | 'assigned' | 'predicted' | 'preview' }

/**
 * What the user set by hand in the matchup panel between two readings of one champion select:
 * the opponent, the lane, or neither. A new automatic guess, the panel merely starting to show
 * the client's own seat, and a seat the client names later are none of that. Neither is a
 * reading taken for another champion: what was settled then was settled for that champion.
 */
export function chosenByHand(
  previous: SpecialistDraft | null | undefined,
  next: SpecialistDraft | null
) {
  const chosen = { opponent: false, lane: false }
  if (
    !previous ||
    !next ||
    previous.championId !== next.championId ||
    !areSameMatchupSession(previous.identity, next.identity)
  )
    return chosen
  const named = (draft: SpecialistDraft) =>
    draft.known?.source === 'manual' ? draft.known.championId : 0
  chosen.opponent = named(next) > 0 && named(next) !== named(previous)
  // The panel shows the client's seat until the user picks a lane there. So its lane is the
  // user's own choice wherever the seat does not explain it, and when it returns to the seat.
  const lane = specialistLane(next.shared?.lane)
  const before = specialistLane(previous.shared?.lane)
  chosen.lane =
    !!lane &&
    lane !== before &&
    next.seatLane === previous.seatLane &&
    (lane !== next.seatLane || before !== null)
  return chosen
}

export function resolvePrediction(draft: SpecialistDraft, priors: RolePriors | null) {
  const rates = draft.shared ? draft.shared.priors : priors
  if (!rates || !draft.eligible.length) return null
  const inputs = draft.eligible
    .filter((id) => Object.values(rates[id] ?? {}).some((v) => v && v > 0))
    .map((championId) => ({ championId, roleRates: rates[championId] }))
  return resolveScopedMatchupTarget({
    currentSession: draft.identity,
    manualTarget: null,
    enemyChampionIds: draft.eligible,
    automaticResolution: resolveLaneOpponent(inputs, draft.lane)
  })
}

export function selectOpponent(
  draft: SpecialistDraft,
  manual: number,
  priors: RolePriors | null
): Opponent | null {
  if (draft.ids.includes(manual)) return { id: manual, reason: 'preview' }
  if (draft.known?.source === 'manual') return { id: draft.known.championId, reason: 'manual' }
  // A seat can only be "the client's lane" for a lane the player is known to hold.
  if (draft.assigned)
    return { id: draft.assigned, reason: draft.assumedLane ? 'predicted' : 'assigned' }
  if (draft.known) return { id: draft.known.championId, reason: 'predicted' }
  const target = resolvePrediction(draft, priors)
  return target ? { id: target.championId, reason: 'predicted' } : null
}

/**
 * How a log line names the champion select it is about: the game, the player's champion and the
 * label of that champion's fixed public account (quoted, it may hold spaces). Numbers and that
 * label only.
 */
export function describeDraft(draft: SpecialistDraft) {
  return (
    `game=${draft.identity.gameId ?? 'unknown'} ${specialistLogTag(draft.specialist)} ` +
    `lane=${draft.lane}${draft.assumedLane ? '(assumed)' : ''}`
  )
}

/** One line for the log. */
export function describeCard(
  draft: SpecialistDraft | null,
  target: Opponent | null,
  records: { lane: SpecialistLane }[]
) {
  if (!draft) return ''
  const reason = target?.reason ?? (draft.pendingLane ? 'pending' : 'none')
  const sameLane = records.filter((game) => game.lane === draft.lane).length
  return (
    `Card: ${describeDraft(draft)} ` +
    `opponent=${target?.id ?? 'none'} reason=${reason} records=${records.length} sameLane=${sameLane}`
  )
}
