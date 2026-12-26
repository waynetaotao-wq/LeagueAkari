import type { DraftLinkedMastery, DraftOutcomeGame } from '@shared/shards/draft-journal'

import type { DraftJournalMainContext } from './context'

/**
 * Reads what the journal needs from the client and the match history service. Read-only, and
 * only ever about the user's own accounts.
 */
export class DraftJournalClientDataLoader {
  constructor(private readonly _context: DraftJournalMainContext) {}

  /** Match history through the regional service needs its address and the login tokens. */
  private get _sgpReady() {
    const { sgp } = this._context
    return sgp.state.isTokenReady && sgp.state.availability.serversSupported.matchHistory
  }

  canLoadHistory() {
    return this._sgpReady || this._context.leagueClient.state.isConnected
  }

  /**
   * An account's latest games, through the same match history the rest of the app reads. The
   * regional service lists all ten players with their positions; the client's own list names
   * only the account itself, which is enough for the result but not for the lane opponent.
   */
  async loadHistory(
    puuid: string,
    count: number,
    signal?: AbortSignal
  ): Promise<DraftOutcomeGame[]> {
    const { sgp, leagueClient } = this._context
    if (this._sgpReady) {
      const { data } = await sgp.api.matchHistoryQuery.getMatchHistorySummaryByPlayerPuuid(puuid, {
        startIndex: 0,
        count,
        signal
      })
      return data.games.flatMap((game) => (game?.json ? [game.json] : []))
    }
    const { data } = await leagueClient.api.matchHistory.getMatchHistory(puuid, 0, count - 1, {
      signal
    })
    return data.games.games.flatMap((game) => {
      // An LCU match list normally has just the requesting participant. The two
      // arrays are joined by participantId, never by index or the first match.
      if (!Array.isArray(game?.participants) || !Array.isArray(game.participantIdentities))
        return []
      const identities = new Map<number, string>()
      for (const identity of game.participantIdentities) {
        const id = identity?.participantId
        if (!Number.isSafeInteger(id) || id <= 0 || identities.has(id)) return []
        identities.set(id, identity.player?.puuid)
      }
      if ([...identities.values()].filter((account) => account === puuid).length !== 1) return []
      const ids = game.participants.map((player) => player?.participantId)
      if (
        ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(ids).size !== ids.length ||
        !ids.some((id) => identities.get(id) === puuid)
      )
        return []
      return [
        {
          gameId: game.gameId,
          queueId: game.queueId,
          gameCreation: game.gameCreation,
          gameDuration: game.gameDuration,
          endOfGameResult: game.endOfGameResult,
          participants: game.participants.map((participant) => ({
            puuid: identities.get(participant.participantId),
            championId: participant.championId,
            teamId: participant.teamId,
            teamPosition: null,
            win: participant.stats?.win,
            gameEndedInEarlySurrender: participant.stats?.gameEndedInEarlySurrender
          }))
        }
      ]
    })
  }

  /** Champion mastery of one of the user's ticked accounts, as the client reports it. */
  async loadMastery(
    puuid: string,
    signal?: AbortSignal
  ): Promise<Record<number, DraftLinkedMastery>> {
    const { data } = await this._context.leagueClient.api.championMastery.getPlayerChampionMastery(
      puuid,
      { signal }
    )
    const result: Record<number, DraftLinkedMastery> = {}
    for (const row of data) {
      if (!Number.isInteger(row?.championId) || !(row.championPoints > 0)) continue
      result[row.championId] = {
        championPoints: row.championPoints,
        lastPlayTime: row.lastPlayTime
      }
    }
    return result
  }
}
