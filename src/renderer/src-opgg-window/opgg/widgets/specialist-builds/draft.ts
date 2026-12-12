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

export function zedDraft(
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
  if ((shared?.lane || me.assignedPosition)?.toLowerCase() !== 'middle') return null
  const picks = session.actions.flat().filter((action) => action.type === 'pick')
  const mine = picks.filter((action) => action.actorCellId === me.cellId)
  // A seat reflects swaps. Never let an earlier completed pick override the current champion.
  const champion =
    me.championId ||
    mine.find((a) => a.isInProgress && !a.completed)?.championId ||
    (mine.some((a) => a.completed) ? 0 : me.championPickIntent)
  if (champion !== 238) return null
  const enemies = new Set(session.theirTeam.map((p) => p.cellId))
  const theirPicks = picks.filter((a) => enemies.has(a.actorCellId))
  const locked = new Set(theirPicks.filter((a) => a.completed).map((a) => a.actorCellId))
  const seats = session.theirTeam.map((p) =>
    theirPicks.length && !locked.has(p.cellId) ? { ...p, championId: 0 } : p
  )
  const ids = [
    ...new Set(
      seats.map((p) => p.championId).filter((id) => Number.isInteger(id) && id > 0 && id !== 238)
    )
  ]
  const assigned = resolveAssignedLaneOpponent(seats, 'middle')
  // Once a mid seat is known, wait for its lock. Never substitute a different lane
  // just because the real opponent is still hovering or the seat claims conflict.
  const lane = (value: string) =>
    String(value ?? '')
      .trim()
      .toLowerCase()
  const midSeats = seats.filter((p) => lane(p.assignedPosition) === 'middle')
  const pendingMid = midSeats.length === 1 && !midSeats[0].championId
  const eligible = midSeats.length
    ? []
    : ids.filter(
        (id) =>
          !seats.some(
            (p) =>
              p.championId === id &&
              ['top', 'jungle', 'bottom', 'utility'].includes(lane(p.assignedPosition))
          )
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
    ids,
    eligible,
    pendingMid,
    assigned: assigned && ids.includes(assigned) ? assigned : null,
    known,
    shared
  }
}

export type ZedDraft = NonNullable<ReturnType<typeof zedDraft>>
export type Opponent = { id: number; reason: 'manual' | 'assigned' | 'predicted' | 'preview' }

export function resolvePrediction(draft: ZedDraft, priors: RolePriors | null) {
  const rates = draft.shared ? draft.shared.priors : priors
  if (!rates || !draft.eligible.length) return null
  const inputs = draft.eligible
    .filter((id) => Object.values(rates[id] ?? {}).some((v) => v && v > 0))
    .map((championId) => ({ championId, roleRates: rates[championId] }))
  return resolveScopedMatchupTarget({
    currentSession: draft.identity,
    manualTarget: null,
    enemyChampionIds: draft.eligible,
    automaticResolution: resolveLaneOpponent(inputs, 'middle')
  })
}

export function selectOpponent(
  draft: ZedDraft,
  manual: number,
  priors: RolePriors | null
): Opponent | null {
  if (draft.ids.includes(manual)) return { id: manual, reason: 'preview' }
  if (draft.known?.source === 'manual') return { id: draft.known.championId, reason: 'manual' }
  if (draft.assigned) return { id: draft.assigned, reason: 'assigned' }
  if (draft.known) return { id: draft.known.championId, reason: 'predicted' }
  const target = resolvePrediction(draft, priors)
  return target ? { id: target.championId, reason: 'predicted' } : null
}
