import type { Specialist, SpecialistGame } from '@shared/shards/specialist-builds'
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const HISTORY_DAYS = 90
export const MAX_GAMES = 300

// Public, provider-specific identity pins (registry). A renamed or recycled Riot ID must fail closed.
export function isSpecialist(
  specialist: Specialist,
  source: keyof Specialist['identity'],
  puuid: string
) {
  return createHash('sha256').update(puuid).digest('hex') === specialist.identity[source]
}

export const id = z.int().positive().max(999999)
export const side = z.enum(['BLUE', 'RED'])
// Every record stored before other lanes were accepted (2026-12-24) is a mid game.
export const lane = z.enum(['top', 'jungle', 'middle', 'bottom', 'utility']).default('middle')
const style = z.literal([8000, 8100, 8200, 8300, 8400])
const distinct = (ids: number[]) => new Set(ids).size === ids.length
export const runesSchema = z
  .object({
    primary: z.array(id).length(4),
    secondary: z.array(id).length(2),
    shards: z.tuple([
      z.literal([5008, 5005, 5007]),
      z.literal([5008, 5010, 5001]),
      z.literal([5001, 5011, 5013])
    ])
  })
  .refine(
    ({ primary, secondary }) =>
      distinct([...primary, ...secondary]) &&
      [...primary, ...secondary].every((v) => v >= 8000 && v < 10000)
  )

export const purchasesSchema = z
  .array(
    z.object({
      minute: z.int().min(0).max(180),
      itemId: id,
      action: z.enum(['buy', 'sell'])
    })
  )
  .min(1)
  .max(240)
  .refine(
    (events) =>
      events[0]?.action === 'buy' &&
      events[0].minute <= 1 &&
      events.every((event, index) => !index || event.minute >= events[index - 1].minute)
  )
export const skillsSchema = z
  .array(z.int().min(1).max(4))
  .min(1)
  .max(18)
  .refine((skills) => {
    const ranks = [0, 0, 0, 0, 0]
    return skills.every(
      (skill, i) =>
        ++ranks[skill] <= (skill === 4 ? Math.floor(i / 5) : Math.min(5, Math.floor(i / 2) + 1))
    )
  })

function createGameSchema(championId: number) {
  return z
    .object({
      startedAt: z.int().positive(),
      duration: z.int().min(300).max(10800),
      patch: z
        .string()
        .regex(/^\d{1,2}\.\d{1,2}$/)
        .nullable(),
      source: z.enum(['opgg', 'deeplol', 'both']),
      lane,
      // The lane opponent is never the specialist's own champion.
      opponentId: id.refine((champion) => champion !== championId),
      side,
      won: z.boolean(),
      kills: z.int().min(0).max(999),
      deaths: z.int().min(0).max(999),
      assists: z.int().min(0).max(999),
      spells: z.array(id).length(2).refine(distinct),
      primaryStyle: style,
      secondaryStyle: style,
      keystone: id.min(8000).max(9999),
      runes: runesSchema.nullable(),
      purchases: purchasesSchema.nullable(),
      skills: skillsSchema.nullable(),
      finalItems: z.array(id).max(6)
    })
    .refine(
      (g) =>
        g.primaryStyle !== g.secondaryStyle &&
        (!g.runes || g.runes.primary[0] === g.keystone) &&
        (!g.purchases ||
          (g.purchases.length > 0 &&
            g.purchases[g.purchases.length - 1].minute <= Math.ceil(g.duration / 60))) &&
        (g.source !== 'opgg' || (!g.purchases && !g.runes && !g.skills && !g.patch))
    )
}

const gameSchemas = new Map<number, ReturnType<typeof createGameSchema>>()

/** One stored game of the specialist of `championId`. */
export function gameSchemaFor(championId: number) {
  let schema = gameSchemas.get(championId)
  if (!schema) gameSchemas.set(championId, (schema = createGameSchema(championId)))
  return schema
}

export type GameSummary = Omit<
  SpecialistGame,
  'opponentId' | 'source' | 'patch' | 'skills' | 'runes' | 'purchases'
>

function equalIds(a: number[], b: number[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

// OP.GG reports the end time and rounds duration differently by up to one second.
export function sameSlot(a: GameSummary, b: GameSummary) {
  return Math.abs(a.startedAt - b.startedAt) <= 2
}

export function matches(a: GameSummary, b: GameSummary) {
  return (
    sameSlot(a, b) &&
    Math.abs(a.duration - b.duration) <= 1 &&
    // The two sites assign lanes independently. A disagreement leaves the lane opponent unproven.
    a.lane === b.lane &&
    a.side === b.side &&
    a.won === b.won &&
    a.kills === b.kills &&
    a.deaths === b.deaths &&
    a.assists === b.assists &&
    a.keystone === b.keystone &&
    a.primaryStyle === b.primaryStyle &&
    a.secondaryStyle === b.secondaryStyle &&
    equalIds(a.spells, b.spells) &&
    equalIds(a.finalItems, b.finalItems)
  )
}

export function recentGames(games: SpecialistGame[], now: number) {
  const ordered = games
    .filter(
      (g) =>
        g.startedAt >= now / 1000 - HISTORY_DAYS * 86400 &&
        g.startedAt + g.duration <= now / 1000 + 120
    )
    .sort((a, b) => b.startedAt - a.startedAt)
  const recent: SpecialistGame[] = []
  for (const game of ordered) {
    if (!recent.length || !sameSlot(game, recent[recent.length - 1])) recent.push(game)
    if (recent.length >= MAX_GAMES) break
  }
  return recent
}
