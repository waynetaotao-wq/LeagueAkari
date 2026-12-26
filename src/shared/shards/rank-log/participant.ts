import type { Game } from '../../types/league-client/match-history'

/** A partial LCU game can include the identity before the matching result row.
 * Both the popup opener and its provisional summary must wait for a unique join. */
export function hasPostGameParticipant(
  game: Pick<Game, 'participantIdentities' | 'participants'> | null | undefined,
  puuid: string | null | undefined
) {
  if (!puuid || !Array.isArray(game?.participantIdentities) || !Array.isArray(game.participants))
    return false
  const identities = game.participantIdentities.filter((row) => row?.player?.puuid === puuid)
  if (identities.length !== 1) return false
  const id = identities[0].participantId
  return (
    Number.isSafeInteger(id) &&
    id > 0 &&
    game.participantIdentities.filter((row) => row?.participantId === id).length === 1 &&
    game.participants.filter((row) => row?.participantId === id).length === 1
  )
}
