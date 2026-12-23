import { EMPTY_PUUID } from '@shared/constants/common'
import type { SpecialistMatch, SpecialistReference } from '@shared/shards/specialist-builds'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type {
  GameflowPhase,
  GameflowSession,
  TeamPlayer
} from '@shared/types/league-client/gameflow'
import { parseSelectedRole } from '@shared/utils/ranked'
import { observable, observableStruct, runInAction } from 'mobx'

import type { LeagueClientMain } from '../league-client'
import type { MobxUtilsMain } from '../mobx-utils'

type Seat = Pick<TeamPlayer, 'puuid' | 'championId' | 'selectedPosition' | 'selectedRole'>
type MatchInput = {
  player: string | undefined
  phase: GameflowPhase | null
  flow: GameflowSession | null
  draft: ChampSelectSession | null
}
type Roster = { gameId: number; enemies: number[]; mid: number | null; excluded?: number[] }

function validId(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

function playing(phase: GameflowPhase | null) {
  return phase === 'GameStart' || phase === 'InProgress' || phase === 'Reconnect'
}

function lane(seat: Seat) {
  const position = seat.selectedPosition?.trim().toUpperCase()
  if (position && position !== 'NONE' && position !== 'UNSELECTED') return position
  // Only the current assignment counts. Primary/secondary are queue preferences.
  return parseSelectedRole(seat.selectedRole).current.trim().toUpperCase()
}

function opponentIds(ids: number[]) {
  return [...new Set(ids.filter((id) => validId(id) && id !== 238))]
}

// A hover, trade away from Zed or unfinished enemy pick must not survive champ select.
function lockedRoster(draft: ChampSelectSession, player: string): Roster | null {
  const me = draft.myTeam.find((seat) => seat.cellId === draft.localPlayerCellId)
  if (
    !me ||
    me.championId !== 238 ||
    (me.puuid && me.puuid !== player) ||
    me.assignedPosition?.trim().toLowerCase() !== 'middle'
  )
    return null
  const picks = draft.actions.flat().filter((action) => action.type === 'pick')
  const locked = (cell: number) =>
    picks.some((action) => action.actorCellId === cell && action.completed && !action.isInProgress)
  const final = draft.timer?.phase === 'FINALIZATION'
  if (!locked(me.cellId) && (!final || picks.some((action) => action.actorCellId === me.cellId)))
    return null
  const noEnemyActions = !picks.some((action) =>
    draft.theirTeam.some((seat) => seat.cellId === action.actorCellId)
  )
  const seats = draft.theirTeam.filter((seat) => locked(seat.cellId) || (final && noEnemyActions))
  const enemies = opponentIds(seats.map((seat) => seat.championId))
  const mids = draft.theirTeam.filter(
    (seat) => seat.assignedPosition?.trim().toLowerCase() === 'middle'
  )
  const mid =
    mids.length === 1 && seats.includes(mids[0]) && enemies.includes(mids[0].championId)
      ? mids[0].championId
      : null
  const excluded =
    mids.length && !mid
      ? enemies
      : seats
          .filter((seat) =>
            ['top', 'jungle', 'bottom', 'utility'].includes(
              seat.assignedPosition?.trim().toLowerCase()
            )
          )
          .map((seat) => seat.championId)
  return { gameId: draft.gameId, enemies, mid, excluded }
}

// Only the local PUUID identifies our team. Champion ids alone are ambiguous in blind pick.
function liveRoster(flow: GameflowSession, player: string, previous: Roster | null): Roster | null {
  const { gameId, teamOne = [], teamTwo = [], playerChampionSelections = [] } = flow.gameData
  const teamSize = flow.gameData.queue.numPlayersPerTeam || 5
  const one = teamOne.filter((seat) => seat.puuid === player)
  const two = teamTwo.filter((seat) => seat.puuid === player)
  if (one.length + two.length > 1) return null
  const me = one[0] ?? two[0]
  const allies = one.length ? teamOne : teamTwo
  const opponents = one.length ? teamTwo : teamOne
  const choices = new Map(
    playerChampionSelections
      .filter((p) => p.puuid && p.puuid !== EMPTY_PUUID)
      .map((p) => [p.puuid, p.championId])
  )
  const champion = (seat: Seat) =>
    validId(seat.championId) ? seat.championId : (choices.get(seat.puuid) ?? 0)
  const mine = me ? champion(me) : choices.get(player)
  if (mine && mine !== 238) return null
  // GameStart and Reconnect can briefly omit one or both rosters.
  if (!me) {
    const full = teamOne.length >= teamSize && teamTwo.length >= teamSize
    return previous && !full ? { ...previous, mid: null } : null
  }
  const position = lane(me)
  if (!['MIDDLE', 'NONE', 'UNSELECTED'].includes(position)) return null
  if (allies.some((seat) => seat !== me && lane(seat) === 'MIDDLE')) return null
  if (!previous && (!mine || position !== 'MIDDLE')) return null

  const enemies = opponentIds(opponents.map(champion))
  const mids = opponents.filter((seat) => lane(seat) === 'MIDDLE')
  const mid = mids.length === 1 && enemies.includes(champion(mids[0])) ? champion(mids[0]) : null
  const incomplete = opponents.length < teamSize || opponents.some((seat) => !champion(seat))
  const merged = incomplete && previous ? opponentIds([...enemies, ...previous.enemies]) : enemies
  const candidates = merged.length > teamSize ? enemies : merged
  // A single mid seat with its champion still loading is not evidence of a swap.
  const excluded =
    mids.length > 1 || (mids.length === 1 && champion(mids[0]) && !mid)
      ? candidates
      : opponents
          .filter((seat) => ['TOP', 'JUNGLE', 'BOTTOM', 'UTILITY'].includes(lane(seat)))
          .map(champion)
  return { gameId, enemies: candidates, mid, excluded }
}

/** [lolps] Ephemeral, read-only game companion shared by the three windows. */
export class SpecialistMatchController {
  readonly state = observable(
    { current: null as SpecialistMatch | null },
    { current: observableStruct }
  )
  private _player = ''
  private _roster: Roster | null = null
  private _hint: number | null = null
  private _preview: number | null = null
  private _selection: SpecialistReference | null = null
  private _dispose?: () => void

  watch(client: LeagueClientMain, mobx: MobxUtilsMain, enabled: () => boolean) {
    this._dispose = mobx.reaction(
      () => ({
        player:
          enabled() && client.state.connectionState === 'connected'
            ? client.data.summoner.me?.puuid
            : undefined,
        phase: client.data.gameflow.phase,
        flow: client.data.gameflow.session,
        draft: client.data.champSelect.session
      }),
      (input) => this.update(input),
      { fireImmediately: true }
    )
  }

  dispose() {
    this._dispose?.()
    this._clear()
  }

  private _clear() {
    this._player = ''
    this._roster = null
    this._hint = null
    this._preview = null
    this._selection = null
    runInAction(() => {
      this.state.current = null
    })
  }

  update({ player, phase, flow, draft }: MatchInput) {
    if (
      !player ||
      player === EMPTY_PUUID ||
      draft?.isSpectating ||
      !(phase === 'ChampSelect' || playing(phase))
    )
      return this._clear()
    if (player !== this._player) this._clear()
    this._player = player
    if (!flow) {
      if (phase === 'ChampSelect' && this.state.current) return this._clear()
      if (draft && (draft.gameId !== this._roster?.gameId || !lockedRoster(draft, player)))
        return this._clear()
      if (playing(phase) && this._roster) this._show({ ...this._roster, mid: null })
      return
    }
    const { gameId, queue } = flow.gameData
    const mapId = flow.map?.id
    if (
      queue.gameMode !== 'CLASSIC' ||
      (queue.mapId || mapId) !== 11 ||
      (mapId > 0 && mapId !== 11) ||
      (flow.phase !== 'ChampSelect' && !playing(flow.phase))
    )
      return this._clear()

    // Session deletion, the last champion trade and the two phase notifications can arrive
    // in any order. A positive, different game id always invalidates the handoff.
    if (gameId > 0 && draft?.gameId && gameId !== draft.gameId) return this._clear()
    const reportedId = gameId || draft?.gameId
    if (reportedId && this._roster && reportedId !== this._roster.gameId) this._clear()
    if (phase === 'ChampSelect' && this.state.current) this._clear()
    this._player = player
    if (draft && validId(draft.gameId)) {
      const finalDraft = lockedRoster(draft, player)
      if (phase === 'ChampSelect' || flow.phase === 'ChampSelect' || flow.phase === 'GameStart') {
        if (!finalDraft) return this._clear()
        this._roster = finalDraft
        if (finalDraft.mid) this._hint = finalDraft.mid
        if (this._hint && !finalDraft.enemies.includes(this._hint)) this._hint = null
        if (this._selection && !finalDraft.enemies.includes(this._selection.opponent))
          this._selection = null
      } else if (!this._roster && finalDraft) {
        this._roster = finalDraft
      }
    }
    if (phase === 'ChampSelect') return
    if (flow.phase === 'ChampSelect' || !validId(gameId)) {
      if (this._roster) this._show({ ...this._roster, mid: null })
      return
    }
    const next = liveRoster(flow, player, this._roster)
    if (!next) return this._clear()
    this._show(next)
  }

  private _show(roster: Roster) {
    const { gameId, enemies, mid } = roster
    this._hint = mid ?? this._hint ?? this._roster?.mid ?? null
    if (this._hint && (!enemies.includes(this._hint) || roster.excluded?.includes(this._hint)))
      this._hint = null
    if (this._preview && !enemies.includes(this._preview)) this._preview = null
    this._roster = roster
    const opponent = this._preview ?? this._hint
    if (
      this._selection &&
      (this._selection.gameId !== gameId || this._selection.opponent !== opponent)
    )
      this._selection = null
    runInAction(() => {
      this.state.current = {
        gameId,
        enemies,
        opponent,
        reason: this._preview ? 'preview' : mid ? 'assigned' : 'pending',
        startedAt: this._selection?.startedAt ?? null
      }
    })
  }

  rememberDraft(gameId: number, opponent: number, startedAt: number | null = null) {
    if (this.state.current || !this._roster || this._roster.gameId !== gameId) return
    if (opponent !== 0 && !this._roster.enemies.includes(opponent)) return
    this._hint = opponent || null
    this._selection =
      opponent && startedAt !== null && validId(startedAt) ? { gameId, opponent, startedAt } : null
  }

  preview(gameId: number, opponent: number) {
    if (!this.state.current || !this._roster || gameId !== this._roster.gameId) return
    if (opponent !== 0 && !this._roster.enemies.includes(opponent)) return
    this._preview = opponent || null
    this._show(this._roster)
  }

  select(gameId: number, opponent: number, startedAt: number | null) {
    const current = this.state.current
    if (
      !current ||
      !this._roster ||
      gameId !== current.gameId ||
      current.opponent !== opponent ||
      !opponent
    )
      return
    if (startedAt !== null && !validId(startedAt)) return
    this._selection = { gameId, opponent, startedAt }
    this._show(this._roster)
  }
}
