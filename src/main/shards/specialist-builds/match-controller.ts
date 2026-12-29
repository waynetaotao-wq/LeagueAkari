import { EMPTY_PUUID } from '@shared/constants/common'
import {
  type SpecialistLane,
  type SpecialistMatch,
  type SpecialistReference,
  specialistFor,
  specialistLane,
  specialistLogTag
} from '@shared/shards/specialist-builds'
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
type Roster = {
  gameId: number
  /** The local player's champion. Always one that has a specialist. */
  championId: number
  enemies: number[]
  /** The lane the client names for the local seat. */
  seat: SpecialistLane | null
  /** The player's lane: the one chosen in champion select, else `seat`. Null when unknown. */
  lane: SpecialistLane | null
  /** The one enemy the client places in that lane. */
  opponent: number | null
  excluded?: number[]
}
/** The lane the champion select card followed, and what the client called the seat then. */
type Chosen = { gameId: number; lane: SpecialistLane; seat: SpecialistLane | null }

/**
 * A lane the player picked by hand (the matchup panel's lane switch) holds for as long as the
 * client still names the seat it named then: its assignment does not move when two players
 * trade lanes by word. A seat that differs from that one is the client's own data saying
 * something new, and from then on the client's lane is followed again.
 */
function ownLane(seat: SpecialistLane | null, chosen: Chosen | null) {
  return chosen && chosen.lane !== chosen.seat && (seat === null || seat === chosen.seat)
    ? chosen.lane
    : null
}

function validId(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

function playing(phase: GameflowPhase | null) {
  return phase === 'GameStart' || phase === 'InProgress' || phase === 'Reconnect'
}

function seatLane(seat: Seat) {
  // Only the current assignment counts. Primary/secondary are queue preferences.
  return (
    specialistLane(seat.selectedPosition) ??
    specialistLane(parseSelectedRole(seat.selectedRole).current)
  )
}

// An enemy on the player's own champion (blind pick) has no record to be compared with.
function opponentIds(ids: number[], own: number) {
  return [...new Set(ids.filter((id) => validId(id) && id !== own))]
}

// A hover, trade away from the champion or unfinished enemy pick must not survive champ select.
function lockedRoster(
  draft: ChampSelectSession,
  player: string,
  chosen: Chosen | null = null
): Roster | null {
  const me = draft.myTeam.find((seat) => seat.cellId === draft.localPlayerCellId)
  if (!me || !specialistFor(me.championId) || (me.puuid && me.puuid !== player)) return null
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
  const enemies = opponentIds(
    seats.map((seat) => seat.championId),
    me.championId
  )
  const own = specialistLane(me.assignedPosition)
  const lane = ownLane(own, chosen) ?? own
  const laners = lane
    ? draft.theirTeam.filter((seat) => specialistLane(seat.assignedPosition) === lane)
    : []
  const opponent =
    laners.length === 1 && seats.includes(laners[0]) && enemies.includes(laners[0].championId)
      ? laners[0].championId
      : null
  const excluded =
    laners.length && !opponent
      ? enemies
      : seats
          .filter((seat) => {
            const other = specialistLane(seat.assignedPosition)
            return lane !== null && other !== null && other !== lane
          })
          .map((seat) => seat.championId)
  return {
    gameId: draft.gameId,
    championId: me.championId,
    enemies,
    seat: own,
    lane,
    opponent,
    excluded
  }
}

// Only the local PUUID identifies our team. Champion ids alone are ambiguous in blind pick.
function liveRoster(
  flow: GameflowSession,
  player: string,
  previous: Roster | null,
  chosen: Chosen | null = null
): Roster | null {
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
  // The champion of the draft that was carried over, else one the roster itself names.
  if (mine && (previous ? mine !== previous.championId : !specialistFor(mine))) return null
  // GameStart and Reconnect can briefly omit one or both rosters.
  if (!me) {
    const full = teamOne.length >= teamSize && teamTwo.length >= teamSize
    return previous && !full ? { ...previous, opponent: null } : null
  }
  const own = seatLane(me)
  // The last lane the client named for this seat. Once it differs from the seat a lane was
  // chosen against, that choice stays dropped, also while the seat is loading again.
  const seat = own ?? previous?.seat ?? null
  // A lane chosen by hand in champion select is the player's word, not a claim of the client.
  const picked = ownLane(seat, chosen)
  // Otherwise the live seat wins. While it is still loading, keep the lane of the locked draft.
  const claimed = own ?? previous?.lane ?? null
  // Two allies in one lane: the client's data cannot say which of them holds it.
  const lane =
    picked ??
    (claimed && allies.some((seat) => seat !== me && seatLane(seat) === claimed) ? null : claimed)
  // Without this game's draft, the roster alone has to prove the champion in a known lane.
  const championId = previous?.championId ?? mine
  if (!championId || (!previous && !lane)) return null

  const enemies = opponentIds(opponents.map(champion), championId)
  const laners = lane ? opponents.filter((seat) => seatLane(seat) === lane) : []
  const opponent =
    laners.length === 1 && enemies.includes(champion(laners[0])) ? champion(laners[0]) : null
  const incomplete = opponents.length < teamSize || opponents.some((seat) => !champion(seat))
  const merged =
    incomplete && previous ? opponentIds([...enemies, ...previous.enemies], championId) : enemies
  const candidates = merged.length > teamSize ? enemies : merged
  // A single seat in my lane with its champion still loading is not evidence of a swap.
  const excluded =
    laners.length > 1 || (laners.length === 1 && champion(laners[0]) && !opponent)
      ? candidates
      : opponents
          .filter((seat) => {
            const other = seatLane(seat)
            return lane !== null && other !== null && other !== lane
          })
          .map(champion)
  return { gameId, championId, enemies: candidates, seat, lane, opponent, excluded }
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
  private _chosen: Chosen | null = null
  private _draft: ChampSelectSession | null = null
  private _logged = ''
  private _dispose?: () => void

  /**
   * `log` receives one line per change of the in-game card: game and champion numbers and the
   * label of the fixed public account, never a player.
   */
  constructor(private readonly _log: (message: string) => void = () => {}) {}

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
    this._chosen = null
    this._draft = null
    this._report(null)
    runInAction(() => {
      this.state.current = null
    })
  }

  private _report(match: SpecialistMatch | null) {
    const specialist = match && specialistFor(match.championId)
    const line =
      match && specialist
        ? `In-game card: game=${match.gameId} ${specialistLogTag(specialist)} lane=${match.lane ?? 'unknown'} opponent=${match.opponent ?? 'none'} reason=${match.reason}`
        : ''
    if (line === this._logged) return
    if (line || this._logged) this._log(line || 'In-game card hidden')
    this._logged = line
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
      if (
        draft &&
        (draft.gameId !== this._roster?.gameId ||
          lockedRoster(draft, player)?.championId !== this._roster.championId)
      )
        return this._clear()
      if (playing(phase) && this._roster) this._show({ ...this._roster, opponent: null })
      return
    }
    const { queue } = flow.gameData
    const mapId = flow.map?.id
    if (
      queue.gameMode !== 'CLASSIC' ||
      (queue.mapId || mapId) !== 11 ||
      (mapId > 0 && mapId !== 11) ||
      (flow.phase !== 'ChampSelect' && !playing(flow.phase))
    )
      return this._clear()
    // [lolps] The game-flow session names this game only from the game start on. While it still
    // says champion select, `gameData.gameId` is what the client wrote when the previous game
    // started (0 before the first game of a client run; the client's own logs of 2026-12-28, 26
    // champion selects, never the select's own id). Read as this game's id, it differed from the
    // champion select's in every select after the first game, which cleared the roster on each
    // update and silently dropped what the champion-select card handed over (`rememberDraft`).
    const gameId = flow.phase === 'ChampSelect' ? 0 : flow.gameData.gameId

    // Session deletion, the last champion trade and the two phase notifications can arrive
    // in any order. Once the game has started, a positive, different game id always
    // invalidates the handoff.
    if (gameId > 0 && draft?.gameId && gameId !== draft.gameId) return this._clear()
    const reportedId = gameId || draft?.gameId
    if (reportedId && this._roster && reportedId !== this._roster.gameId) this._clear()
    if (phase === 'ChampSelect' && this.state.current) this._clear()
    this._player = player
    if (draft && validId(draft.gameId)) {
      let finalDraft = lockedRoster(draft, player, this._chosen)
      if (phase === 'ChampSelect' || flow.phase === 'ChampSelect' || flow.phase === 'GameStart') {
        if (!finalDraft) return this._clear()
        if (this._roster && this._roster.championId !== finalDraft.championId) {
          // Traded to another champion that has a specialist: the opponent, the lane and the
          // game remembered so far belonged to the first one's card.
          this._clear()
          this._player = player
          finalDraft = lockedRoster(draft, player)!
        }
        this._roster = finalDraft
        this._draft = draft
        if (finalDraft.opponent) this._hint = finalDraft.opponent
        if (this._hint && !finalDraft.enemies.includes(this._hint)) this._hint = null
        if (this._selection && !finalDraft.enemies.includes(this._selection.opponent))
          this._selection = null
      } else if (!this._roster && finalDraft) {
        this._roster = finalDraft
        this._draft = draft
      }
    }
    if (phase === 'ChampSelect') return
    if (flow.phase === 'ChampSelect' || !validId(gameId)) {
      if (this._roster) this._show({ ...this._roster, opponent: null })
      return
    }
    let next = liveRoster(flow, player, this._roster, this._chosen)
    if (!next && this._roster) {
      // The game's own roster does not continue what was carried over from the draft (another
      // champion, for one). Nothing remembered applies: the roster alone has to prove the card.
      this._clear()
      this._player = player
      next = liveRoster(flow, player, null)
    }
    if (!next) return this._clear()
    this._show(next)
  }

  private _show(roster: Roster) {
    const { gameId, championId, enemies, lane, opponent: assigned } = roster
    this._hint = assigned ?? this._hint ?? this._roster?.opponent ?? null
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
    const match: SpecialistMatch = {
      gameId,
      championId,
      enemies,
      lane,
      opponent,
      reason: this._preview ? 'preview' : assigned ? 'assigned' : 'pending',
      startedAt: this._selection?.startedAt ?? null
    }
    this._report(match)
    runInAction(() => {
      this.state.current = match
    })
  }

  /**
   * What the champion select card settled on. `lane` is the lane it followed (null when it was
   * only guessing): when the player had switched it by hand, the game keeps following it.
   * `championId` is the champion that card was for: a card of another champion than the one
   * the player has locked says nothing about this game.
   */
  rememberDraft(
    gameId: number,
    opponent: number,
    startedAt: number | null,
    lane: unknown,
    championId: unknown
  ) {
    if (this.state.current || !this._roster || this._roster.gameId !== gameId) return
    if (championId !== this._roster.championId) return
    if (opponent !== 0 && !this._roster.enemies.includes(opponent)) return
    this._hint = opponent || null
    this._selection =
      opponent && startedAt !== null && validId(startedAt) ? { gameId, opponent, startedAt } : null
    const followed = specialistLane(lane)
    this._chosen = followed ? { gameId, lane: followed, seat: this._roster.seat } : null
    // Read the same draft again for that lane: no further session push may come before the game.
    const roster = this._draft && lockedRoster(this._draft, this._player, this._chosen)
    if (roster?.gameId === gameId && roster.championId === this._roster.championId)
      this._roster = roster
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
