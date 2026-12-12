import { LcuOrSgpGameSummary } from '../wrapper'

export type MatchParticipantIdentity = {
  puuid: string
  gameName: string
  tagLine: string
  profileIconId: number
  participantId: number
  teamId: number // raw
  playerSubteamId: number // Arena squad, independent of the red/blue side
}

export function toIdentities(summary: LcuOrSgpGameSummary): MatchParticipantIdentity[] {
  if (summary.source === 'sgp') {
    return summary.data.json.participants.map((participant) => ({
      puuid: participant.puuid,
      gameName: participant.riotIdGameName,
      tagLine: participant.riotIdTagline,
      profileIconId: participant.profileIcon,
      participantId: participant.participantId,
      teamId: participant.teamId,
      playerSubteamId: participant.playerSubteamId
    }))
  }

  const players = new Map(summary.data.participants.map((player) => [player.participantId, player]))

  return summary.data.participantIdentities.map((identity) => ({
    puuid: identity.player.puuid,
    gameName: identity.player.gameName,
    tagLine: identity.player.tagLine,
    profileIconId: identity.player.profileIcon,
    participantId: identity.participantId,
    teamId: players.get(identity.participantId)?.teamId ?? 0,
    playerSubteamId: players.get(identity.participantId)?.stats?.playerSubteamId ?? 0
  }))
}
