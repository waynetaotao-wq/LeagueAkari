import type { SpecialistCatalogue, SpecialistGame } from '@shared/shards/specialist-builds'
import { z } from 'zod'

import { id } from './records'
import { type SpecialistFetch, request } from './transport'

const name = z
  .string()
  .trim()
  .min(1)
  .max(90)
  .regex(/^[^\u0000-\u001f<>]+$/)
const key = z.string().regex(/^[1-9]\d{0,5}$/)
const names = z.record(key, name)
const version = z.string().regex(/^\d{1,2}\.\d{1,2}\.\d{1,3}$/)
export const catalogueSchema = z.object({
  patch: version,
  recentPatches: z
    .array(z.string().regex(/^\d{1,2}\.\d{1,2}$/))
    .max(5)
    .optional(),
  updatedAt: z.int().positive(),
  champions: names,
  items: names,
  perks: names,
  spells: names,
  largeItems: z.array(id).max(2000),
  boots: z.array(id).max(100),
  styles: z.record(key, z.array(z.array(id).max(12)).length(4))
})
const table = z.object({ data: z.record(z.string(), z.unknown()) })
const champion = z.object({ key, title: name })
const item = z.object({ name, gold: z.object({ total: z.int() }), tags: z.array(z.string()) })
const tree = z.object({
  id,
  name,
  slots: z.array(z.object({ runes: z.array(z.object({ id, name })) })).length(4)
})
const spell = z.object({ key, name })

/** Only plain Chinese labels and numeric classifications are cached. All images stay on the resource provider. */
export async function loadCatalogue(
  fetch: SpecialistFetch,
  signal: AbortSignal,
  old: SpecialistCatalogue | null
): Promise<SpecialistCatalogue> {
  const now = Date.now()
  if (old?.recentPatches?.length && old.updatedAt <= now && now - old.updatedAt < 12 * 3600000)
    return old
  async function read(path: string): Promise<unknown> {
    const { body } = await request(
      fetch,
      'https://ddragon.leagueoflegends.com/' + path,
      signal,
      {},
      2500000
    )
    return JSON.parse(body)
  }
  const versions = await read('api/versions.json')
  const patch = version.parse(Array.isArray(versions) ? versions[0] : null)
  const recentPatches = [
    ...new Set(
      (Array.isArray(versions) ? versions : [])
        .filter((v): v is string => typeof v === 'string' && version.safeParse(v).success)
        .map((v) => v.split('.').slice(0, 2).join('.'))
    )
  ].slice(0, 5)
  if (old?.patch === patch) return { ...old, recentPatches, updatedAt: now }
  const [champions, items, perks, spells] = await Promise.all(
    ['champion', 'item', 'runesReforged', 'summoner'].map((type) =>
      read(`cdn/${patch}/data/zh_CN/${type}.json`)
    )
  )
  const result: SpecialistCatalogue = {
    patch,
    recentPatches,
    updatedAt: now,
    champions: {},
    items: {},
    perks: {},
    spells: {},
    largeItems: [],
    boots: [],
    styles: {}
  }
  for (const raw of Object.values(table.parse(champions).data)) {
    const row = champion.safeParse(raw)
    if (row.success) result.champions[Number(row.data.key)] = row.data.title
  }
  for (const [code, raw] of Object.entries(table.parse(items).data)) {
    const row = item.safeParse(raw)
    if (!row.success || !key.safeParse(code).success) continue
    const itemId = Number(code)
    result.items[itemId] = row.data.name
    if (row.data.gold.total >= 2200) result.largeItems.push(itemId)
    if (row.data.tags.includes('Boots') && row.data.gold.total >= 700) result.boots.push(itemId)
  }
  for (const style of z.array(tree).min(5).max(8).parse(perks)) {
    result.perks[style.id] = style.name
    result.styles[style.id] = style.slots.map((slot) =>
      slot.runes.map((perk) => {
        result.perks[perk.id] = perk.name
        return perk.id
      })
    )
  }
  for (const raw of Object.values(table.parse(spells).data)) {
    const row = spell.safeParse(raw)
    if (row.success) result.spells[Number(row.data.key)] = row.data.name
  }
  if (!result.champions[238] || !result.items[1036] || !result.spells[4])
    throw new Error('Incomplete Data Dragon catalogue')
  return catalogueSchema.parse(result)
}

export function verifyRuneRows(game: SpecialistGame, catalogue: SpecialistCatalogue | null) {
  const runes = game.runes
  if (!runes || !catalogue || !game.patch || !catalogue.patch.startsWith(game.patch + '.'))
    return game
  const primary = catalogue.styles[game.primaryStyle]
  const secondary = catalogue.styles[game.secondaryStyle]
  const rows = runes.secondary.map((id) => secondary?.findIndex((slot) => slot.includes(id)) ?? -1)
  if (
    !runes.primary.every((id, i) => primary?.[i]?.includes(id)) ||
    rows.some((i) => i <= 0) ||
    rows[0] === rows[1]
  )
    return { ...game, runes: null }
  return game
}
