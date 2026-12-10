import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'

const SUMMONERS_RIFT_MAP_ID = 11

/**
 * [lolps] The games whose details (timeline) are worth loading for the lobby analysis: the
 * latest `count` games of each player's history, and of those only the ones played on
 * Summoner's Rift.
 *
 * The details feed the jungle-pathing and early-gank analysis alone, and both exist on that map
 * only. In ARAM, Arena and similar modes they were downloaded for nothing, which was over half of
 * all detail requests in real use and kept the load running through the loading screen.
 */
export function gameIdsWorthDetails(
  histories: Iterable<{ data: readonly LcuOrSgpGameSummary[] }>,
  count: number
) {
  const gameIds: number[] = []
  for (const history of histories) {
    for (const game of history.data.slice(0, count)) {
      const mapId = game.source === 'sgp' ? game.data.json?.mapId : game.data.mapId
      if (mapId === SUMMONERS_RIFT_MAP_ID) {
        gameIds.push(game.gameId)
      }
    }
  }
  return gameIds
}
