import type { SpecialistGame } from '@shared/shards/specialist-builds'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'

import { catalogueSchema } from './catalogue-loader'
import { MAX_GAMES, gameSchemaFor, recentGames } from './records'

/**
 * 1: mid games only, no lane field. 2 (2026-12-24): each game names its lane.
 * A build that only knows 1 rejects a 2 file and starts again from its bundled games,
 * so it can never show another lane's game as a mid game.
 * 3 (2026-12-28): a game counts by the account's identifier, whatever Riot ID its record
 * carries. A 2 file was filled while games the account played under an earlier name were
 * left out, so the source is read again from the first page to find them.
 */
export const HISTORY_CACHE_VERSION = 3

const createSchema = (championId: number) =>
  z.object({
    version: z.literal([1, 2, HISTORY_CACHE_VERSION]),
    catalogue: catalogueSchema.nullable().catch(null),
    games: z.array(gameSchemaFor(championId)).max(MAX_GAMES),
    checked: z.array(z.int().positive()).max(20),
    conflicts: z.array(z.int().positive()).max(MAX_GAMES).optional(),
    checkedAt: z.int().positive(),
    nextPage: z.int().min(1).max(10)
  })
export type HistoryCache = Omit<z.infer<ReturnType<typeof createSchema>>, 'games' | 'version'> & {
  version: typeof HISTORY_CACHE_VERSION
  games: SpecialistGame[]
}

/**
 * One specialist's games, in a file of its own. All data is replaceable. Never block
 * application startup on disk I/O or a broken cache.
 */
export class HistoryCacheLoader {
  private readonly _schema: ReturnType<typeof createSchema>

  /** `championId`: the specialist's champion, which no stored game may name as the opponent. */
  constructor(
    private readonly _file: string,
    championId: number
  ) {
    this._schema = createSchema(championId)
  }

  async load(now: number): Promise<HistoryCache | null> {
    try {
      if ((await stat(this._file)).size > 5 * 1024 * 1024) return null
      const parsed = this._schema.parse(JSON.parse(await readFile(this._file, 'utf8')))
      if (parsed.checkedAt > now + 60000) return null
      // A version 1 file skipped every game outside mid, a version 2 file every game the account
      // played under an earlier Riot ID. Their games stay (a version 1 game as a mid game), but
      // the source has to be read again from the first page to find the others.
      const rescan =
        now - parsed.checkedAt > 7 * 86400000 || parsed.version !== HISTORY_CACHE_VERSION
      return {
        ...parsed,
        version: HISTORY_CACHE_VERSION,
        games: recentGames(parsed.games, now),
        checked: rescan ? [] : parsed.checked,
        nextPage: rescan ? 1 : parsed.nextPage
      }
    } catch {
      return null
    }
  }

  async save(data: HistoryCache) {
    await mkdir(dirname(this._file), { recursive: true })
    const tmp = this._file + '.tmp'
    try {
      await writeFile(tmp, JSON.stringify(this._schema.parse(data)), 'utf8')
      await rename(tmp, this._file)
    } finally {
      await unlink(tmp).catch(() => {})
    }
  }
}
