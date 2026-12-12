import type { Game } from '@shared/types/league-client/match-history'
import _ from 'lodash'

/** The list may only identify one participant. Never replace it with an older or unrelated game. */
export function matchesLcuPage(full: Game, page: Game) {
  if (!full || full.gameId !== page.gameId) return false
  for (const key of [
    'gameCreation',
    'gameDuration',
    'gameMode',
    'mapId',
    'queueId',
    'endOfGameResult'
  ] as const) {
    if (page[key] !== undefined && page[key] !== full[key]) return false
  }
  if (page.platformId && full.platformId && page.platformId !== full.platformId) return false
  for (const row of page.participantIdentities ?? []) {
    if (!row?.player?.puuid) continue
    const peer = full.participantIdentities?.find((p) => p?.participantId === row.participantId)
    if (peer?.player?.puuid !== row.player.puuid) return false
  }
  if (!Array.isArray(page.participants)) return true
  return page.participants.every((player) => {
    const peer = full.participants?.find((p) => p?.participantId === player?.participantId)
    if (!peer || !player || peer.championId !== player.championId || peer.teamId !== player.teamId)
      return false
    for (const key of ['spell1Id', 'spell2Id'] as const) {
      if (player[key] !== undefined && peer[key] !== undefined && player[key] !== peer[key])
        return false
    }
    if (!player.stats) return true
    if (!peer.stats) return false
    for (const key of Object.keys(player.stats) as Array<keyof typeof player.stats>) {
      if (Object.hasOwn(peer.stats, key) && !_.isEqual(player.stats[key], peer.stats[key]))
        return false
    }
    return true
  })
}
