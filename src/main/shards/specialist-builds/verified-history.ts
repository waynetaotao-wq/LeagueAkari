import {
  type Specialist,
  type SpecialistGame,
  ZED_CHAMPION_ID
} from '@shared/shards/specialist-builds'

import { catalogueSchema } from './catalogue-loader'
import { HISTORY_CACHE_VERSION, type HistoryCache } from './history-cache'
import { gameSchemaFor, recentGames } from './records'
import snapshot from './verified-games.json'
import labels from './verified-labels.json'

// Offline Chinese names and item classes for the bundled matches. Keep this subset
// out of the live catalogue cache, even when both use the same Data Dragon version.
export const offlineLabels = catalogueSchema.safeParse(labels).data ?? null

/**
 * 2026-12-12, KR Zed#99KR1. Numerical match facts only, no player identifiers or remote content.
 * Each shop row is [minute, ...itemIds]. Negative IDs are sales. Preserve repeated IDs and order.
 * The bundled sample ages out under exactly the same rule as the online cache.
 *
 * The sample was filtered to mid games before other lanes were accepted, so its rows carry no
 * lane (they read as mid) and its page index cannot stand for a complete reading of the source:
 * the first online check always starts from the first page.
 */
export function verifiedHistory(now: number): HistoryCache | null {
  if (snapshot.checkedAt > now + 60000) return null
  const schema = gameSchemaFor(ZED_CHAMPION_ID)
  const games: SpecialistGame[] = []
  for (const { shop, ...row } of snapshot.games) {
    const purchases = shop.flatMap(([minute, ...ids]) =>
      ids.map((id) => ({
        minute,
        itemId: Math.abs(id),
        action: id < 0 ? 'sell' : 'buy'
      }))
    )
    const parsed = schema.safeParse({ ...row, purchases })
    if (parsed.success) games.push(parsed.data)
  }
  const recent = recentGames(games, now)
  if (!recent.length) return null
  return {
    version: HISTORY_CACHE_VERSION,
    catalogue: null,
    games: recent,
    checkedAt: snapshot.checkedAt,
    checked: [],
    nextPage: 1
  }
}

/**
 * The games shipped with the application for a specialist. Only Zed99 has any: every other
 * history starts empty and is read from the two sources the first time its card is shown.
 */
export function bundledHistory(specialist: Specialist, now: number): HistoryCache | null {
  return specialist.championId === ZED_CHAMPION_ID ? verifiedHistory(now) : null
}
