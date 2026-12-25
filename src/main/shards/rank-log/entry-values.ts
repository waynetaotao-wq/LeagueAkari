import { RankLogEntry } from '../storage/entities/RankLogEntry'
import type { RankLogOwner } from './context'

// [lolps] 上分日志：拼装和读取日志行的小工具，记录流程和胜点通知核对共用。

export type RankFields = Pick<
  RankLogEntry,
  | 'observedAt'
  | 'lpDelta'
  | 'tier'
  | 'division'
  | 'leaguePoints'
  | 'absoluteLp'
  | 'provisional'
  | 'wins'
  | 'losses'
>

export const EMPTY_RANK: RankFields = {
  observedAt: null,
  lpDelta: null,
  tier: null,
  division: null,
  leaguePoints: null,
  absoluteLp: null,
  provisional: null,
  wins: null,
  losses: null
}

/** null is a legacy or unwatched reading. An invalid list cannot prove an attribution. */
export function readPendingGames(raw: string | null) {
  if (raw === null) return null
  try {
    const rows: unknown = JSON.parse(raw)
    if (
      Array.isArray(rows) &&
      rows.every(
        (row) =>
          Number.isSafeInteger(row?.gameId) &&
          row.gameId > 0 &&
          Number.isSafeInteger(row?.endedAt) &&
          row.endedAt > 0
      )
    ) {
      return rows as Array<{ gameId: number; endedAt: number }>
    }
  } catch {
    /* Preserve a damaged reading in the LP curve without guessing its match. */
  }
  return []
}

export function createEntry(
  owner: RankLogOwner,
  values: Pick<RankLogEntry, 'kind' | 'queueType' | 'occurredAt'> & Partial<RankLogEntry>
) {
  return Object.assign(
    new RankLogEntry(),
    {
      puuid: owner.puuid,
      sgpServerId: owner.sgpServerId,
      gameId: null,
      pendingGames: null,
      gameCreation: null,
      gameDuration: null,
      championId: null,
      position: null,
      win: null,
      remake: null,
      kills: null,
      deaths: null,
      assists: null,
      cs: null,
      games: null,
      ...EMPTY_RANK
    },
    values
  )
}

export function rankFieldsOf(entry: RankLogEntry): RankFields {
  return {
    observedAt: entry.observedAt,
    lpDelta: entry.lpDelta,
    tier: entry.tier,
    division: entry.division,
    leaguePoints: entry.leaguePoints,
    absoluteLp: entry.absoluteLp,
    provisional: entry.provisional,
    wins: entry.wins,
    losses: entry.losses
  }
}
