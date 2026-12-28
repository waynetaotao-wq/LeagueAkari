import { LANE_ORDER, type LaneName } from '@shared/utils/lane-assignment'

import type { SpecialistRiotId } from './registry'

export * from './registry'

export const SPECIALIST_BUILDS_MAIN_NAMESPACE = 'specialist-builds-main'

export type SpecialistLane = LaneName

/** Used for the guess only when neither the matchup panel nor the client names a lane. */
export const SPECIALIST_FALLBACK_LANE: SpecialistLane = 'middle'

/** Client spellings such as `MIDDLE` or `utility`. Anything else, `NONE` included, is unknown. */
export function specialistLane(value: unknown): SpecialistLane | null {
  const lane = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return (LANE_ORDER as readonly string[]).includes(lane) ? (lane as SpecialistLane) : null
}

/** Local, match-scoped viewing state. Never sent to either history provider. */
export interface SpecialistMatch {
  gameId: number
  /** The local player's champion: one that has a specialist. */
  championId: number
  enemies: number[]
  /** The local player's lane in this game. Null while the client names none. */
  lane: SpecialistLane | null
  opponent: number | null
  reason: 'assigned' | 'pending' | 'preview'
  startedAt: number | null
}

export interface SpecialistReference {
  gameId: number
  opponent: number
  startedAt: number | null
}

export type SpecialistSource = 'opgg' | 'deeplol' | 'both'

export interface SpecialistPurchase {
  minute: number
  itemId: number
  action: 'buy' | 'sell'
}

/** One finished KR solo-queue game. Times are Unix seconds, never inferred purchase times. */
export interface SpecialistGame {
  startedAt: number
  duration: number
  patch: string | null
  source: SpecialistSource
  /** The lane the tracked player held in that game. Records stored before 2026-12-24 are mid. */
  lane: SpecialistLane
  /** The one enemy in that same lane. */
  opponentId: number
  side: 'BLUE' | 'RED'
  won: boolean
  kills: number
  deaths: number
  assists: number
  spells: number[]
  primaryStyle: number
  secondaryStyle: number
  keystone: number
  runes: { primary: number[]; secondary: number[]; shards: number[] } | null
  purchases: SpecialistPurchase[] | null
  skills: number[] | null
  finalItems: number[]
}

export interface SpecialistCatalogue {
  patch: string
  /** Published minor releases, newest first. Includes season transitions. */
  recentPatches?: string[]
  updatedAt: number
  champions: Record<number, string>
  items: Record<number, string>
  perks: Record<number, string>
  spells: Record<number, string>
  largeItems: number[]
  boots: number[]
  styles: Record<number, number[][]>
}

export interface SpecialistHistory {
  catalogue: SpecialistCatalogue | null
  games: SpecialistGame[]
  refreshing: boolean
  checkedAt: number | null
  opgg: boolean
  deeplol: boolean
  unavailable: boolean
  partial: boolean
  /** Provider disagreement for these specific games. Display only until resolved. */
  conflicts?: number[]
  /**
   * Set while a history that is read on demand is not yet as deep as it gets while its champion
   * stays shown: older pages are still on their way, so a game that is not in it may be on one
   * of them. Never set for a history that is read ahead (Zed99).
   */
  filling?: boolean
  /**
   * The Riot ID a source answers to with the account now, when that is no longer the
   * registry's: the account changed its name and is followed by its identifier. The details
   * name it and the profile links use it. Never a Riot ID that was only read from a record.
   */
  account?: SpecialistRiotId
  /**
   * The account is followed by its identifier, but both sources have said that none of the Riot
   * IDs known for it is its own: it changed its name, and no source has confirmed the new one
   * yet. The details then name no Riot ID and link nowhere.
   */
  unnamed?: boolean
  /**
   * Both sources answered that they know no account, or only somebody else, under every Riot ID
   * this installation has for it, and it never read the account before: most likely it changed
   * its name before its first reading here. Only a release that names it again can read it.
   */
  lost?: boolean
}

/**
 * Whether a history may still bring a game it does not hold: no answer yet, a reading under
 * way, or older pages on their way. Until this is false the card says that it is reading, not
 * that there is no game against the opponent.
 */
export function historyPending(history: SpecialistHistory | null) {
  return !history || history.refreshing || !!history.filling
}

export type SpecialistHistoryUpdate = Omit<SpecialistHistory, 'catalogue' | 'games'> & {
  revision: number
  snapshot?: Pick<SpecialistHistory, 'catalogue' | 'games'>
}
