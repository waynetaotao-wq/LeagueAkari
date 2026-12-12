import { type AggregatedAnalysis, analyzeGames } from '@shared/data-adapter/analysis/player'
import { type AggregatedTeamAnalysis, analyzePlayers } from '@shared/data-adapter/analysis/team'
import { toIdentities } from '@shared/data-adapter/match-history/identities'
import type { LcuOrSgpGameDetails } from '@shared/data-adapter/wrapper'
import { combinations } from '@shared/utils/team-up-calc'
import { compareShallow } from 'mobx'

import { type OngoingGameMainContext, uniquePlayerSides } from './context'

type History = OngoingGameMainContext['state']['matchHistory'][string]
type PlayerResult = {
  puuid: string
  details: Array<LcuOrSgpGameDetails | undefined>
  analysis: AggregatedAnalysis | null
}

export class OngoingGameAnalysisController {
  // Pages and timelines are shallow observables: replacing a row can change its
  // contents even if the server continues to report the very same game IDs.
  private readonly _analyses = new WeakMap<History, PlayerResult>()

  constructor(private readonly _context: OngoingGameMainContext) {}

  watch() {
    const { mobxUtils, settings, state } = this._context
    const roster = () => [state.teams, ...Object.entries(state.matchHistory).flat()]
    mobxUtils.reaction(
      () => [...roster(), ...Object.entries(state.gameDetails).flat()],
      () => state.setAnalysis(this._computeAnalysis()),
      { delay: 300, equals: compareShallow, fireImmediately: true }
    )

    mobxUtils.reaction(
      () => [...roster(), settings.premadeTeamInferMatchCountThreshold],
      () => state.setInferredPremadeTeams(this._inferPremadeTeams()),
      { delay: 300, equals: compareShallow, fireImmediately: true }
    )
  }

  private _analyzePlayer(puuid: string, history: History) {
    const { state } = this._context
    const details = history.data.map((row) => {
      const timeline = state.gameDetails[row.gameId]
      return timeline?.source === row.source ? timeline : undefined
    })
    const cached = this._analyses.get(history)
    const previous = cached?.puuid === puuid ? cached : undefined
    if (previous && compareShallow(previous.details, details)) return previous.analysis

    const pairs = history.data.map((summary, index) => ({
      gameId: summary.gameId,
      summary,
      details: details[index]
    }))
    // The incremental analyzer already handles an arriving or removed timeline.
    // It cannot detect a correction to an existing one by game ID alone.
    const replaced =
      previous &&
      details.some((row, i) => row && previous.details[i] && row !== previous.details[i])
    const analysis = analyzeGames(pairs, puuid, {
      previous: replaced ? undefined : (previous?.analysis ?? undefined)
    })
    this._analyses.set(history, { puuid, details, analysis })
    return analysis
  }

  private _computeAnalysis() {
    const { logger, state } = this._context
    if (!Object.keys(state.matchHistory).length) return null
    const players: Record<string, AggregatedAnalysis> = {}
    for (const [puuid, history] of Object.entries(state.matchHistory)) {
      try {
        const analysis = this._analyzePlayer(puuid, history)
        if (analysis) players[puuid] = analysis
      } catch (error) {
        logger.warn('Error calculating player history', error)
      }
    }
    const teams: Record<string, AggregatedTeamAnalysis> = {}
    for (const [id, members] of Object.entries(state.teams)) {
      const team = analyzePlayers(
        [...new Set(members)].map((player) => players[player]).filter(Boolean)
      )
      if (team) teams[id] = team
    }
    return { players, teams }
  }

  private _inferPremadeTeams() {
    const { settings, state } = this._context
    const current = uniquePlayerSides(state.teams)
    if (current.size < 2) return []
    const order = new Map([...current.keys()].map((player, index) => [player, index]))

    // A game can appear on several cards. Keep BOTH sides, count a player only
    // once and discard contradictory team assignments rather than guessing.
    const games = new Map<number, Map<string, number | null>>()
    for (const history of Object.values(state.matchHistory)) {
      for (const row of history.data) {
        const raw = row.source === 'sgp' ? row.data.json : row.data
        if (
          !raw ||
          !Number.isSafeInteger(row.gameId) ||
          row.gameId <= 0 ||
          row.gameId !== raw.gameId
        )
          continue
        const players = games.get(row.gameId) ?? new Map<string, number | null>()
        try {
          for (const identity of toIdentities(row)) {
            const id = identity.puuid
            if (!current.has(id)) continue
            const side = raw.gameMode === 'CHERRY' ? identity.playerSubteamId : identity.teamId
            if (!side || !Number.isSafeInteger(side) || side < 1) continue
            players.set(id, players.has(id) && players.get(id) !== side ? null : side)
          }
        } catch {
          // A malformed historical card is not evidence of a party.
          continue
        }
        games.set(row.gameId, players)
      }
    }
    // Enumerate only teammates actually observed together, never all subsets
    // of an entire 16/18-player Arena lobby. A+B and B+C do not prove A+B+C.
    const counts = new Map<string, { players: string[]; games: number }>()
    for (const game of games.values()) {
      const sides = new Map<string, string[]>()
      for (const [id, side] of game) {
        if (!side) continue
        const key = JSON.stringify([current.get(id), side])
        const members = sides.get(key) ?? []
        members.push(id)
        sides.set(key, members)
      }
      for (const members of sides.values()) {
        // Reject malformed oversized sides before expanding their subsets.
        if (members.length < 2 || members.length > 8) continue
        for (const players of combinations(members.sort((a, b) => order.get(a)! - order.get(b)!))) {
          if (players.length < 2) continue
          const key = JSON.stringify(players)
          const entry = counts.get(key) ?? { players, games: 0 }
          entry.games++
          counts.set(key, entry)
        }
      }
    }
    const candidates = [...counts.values()]
      .filter((row) => row.games >= settings.premadeTeamInferMatchCountThreshold)
      .sort(
        (a, b) =>
          b.players.length - a.players.length ||
          b.games - a.games ||
          order.get(a.players[0])! - order.get(b.players[0])!
      )
    const assigned = new Set<string>()
    const parties: string[][] = []
    for (const { players } of candidates) {
      if (players.some((player) => assigned.has(player))) continue
      players.forEach((player) => assigned.add(player))
      parties.push(players)
    }
    return parties
  }
}
