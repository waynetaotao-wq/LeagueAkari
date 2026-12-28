import type { Specialist, SpecialistGame, SpecialistLane } from '@shared/shards/specialist-builds'
import { z } from 'zod'

import {
  gameSchemaFor,
  id,
  isSpecialist,
  purchasesSchema,
  runesSchema,
  side,
  skillsSchema
} from './records'
import { SourceError, type SpecialistFetch, request } from './transport'

// Every specialist is a KR account (registry): the platform is fixed in the requests and schemas.
const host = 'https://b2c-api-cdn.deeplol.gg'
// This provider's names for the five positions.
const positions = new Map<string, SpecialistLane>([
  ['Top', 'top'],
  ['Jungle', 'jungle'],
  ['Middle', 'middle'],
  ['Bot', 'bottom'],
  ['Supporter', 'utility']
])
const gameId = z.string().regex(/^KR_\d{6,16}$/)
// The profile has to repeat the Riot ID exactly as the registry spells it.
const profile = (specialist: Specialist) =>
  z.object({
    summoner_basic_info_dict: z.object({
      puu_id: z.string().min(1).max(160),
      riot_id_name: z.literal(specialist.gameName),
      riot_id_tag_line: z.literal(specialist.tagLine)
    })
  })
const reference = z.object({ match_id: gameId, match_creation_time: z.int().positive() })
type GameReference = z.infer<typeof reference>
const index = z.object({ match_id_list: z.array(reference).max(20) })
const participant = z.object({
  puu_id: z.string().max(160),
  champion_id: id,
  side,
  position: z.string(),
  stats_position: z.string().nullish(),
  is_win: z.boolean()
})
const match = z.object({
  match_basic_dict: z.object({
    match_id: gameId,
    creation_timestamp: z.number(),
    region: z.literal('KR'),
    queue_id: z.int(),
    map_id: z.int(),
    game_duration: z.int(),
    is_remake: z.boolean(),
    blue_win: z.boolean(),
    game_version: z.string()
  }),
  participants_list: z.array(z.unknown()).max(20)
})
const player = participant.extend({
  riot_id_name: z.string(),
  riot_id_tag_line: z.string(),
  is_runaway: z.boolean(),
  final_stat_dict: z.object({ kills: z.int(), deaths: z.int(), assists: z.int() }),
  spell_id_dict: z.object({ spell_1: id, spell_2: id }),
  final_item_dict: z.record(z.string(), z.int().min(0)),
  // Validate each optional feed separately. A missing shard or empty shop
  // should not hide the other fields while the provider is still indexing.
  rune_detail_dict: z.record(z.string(), z.unknown()),
  item_seq_list: z.unknown().optional(),
  skill_seq_list: z.unknown().optional()
})
const purchases = z
  .array(
    z.object({
      minute: z.int(),
      item_id: id,
      type: z.enum(['ITEM_PURCHASED', 'ITEM_SOLD'])
    })
  )
  .max(240)
  .transform((events) =>
    events.map((event) => ({
      minute: event.minute,
      itemId: event.item_id,
      action: event.type === 'ITEM_SOLD' ? ('sell' as const) : ('buy' as const)
    }))
  )
  .pipe(purchasesSchema)
const skills = z
  .array(z.object({ type: z.literal('NORMAL'), skill_id: z.int() }))
  .max(18)
  .transform((events) => events.map((event) => event.skill_id))
  .pipe(skillsSchema)

/** Project only the tracked player and the opposing champion. Keep unrelated players out of IPC/cache. */
export function readDeepGame(
  raw: unknown,
  ref: GameReference,
  puuid: string,
  specialist: Specialist
): SpecialistGame | null {
  const { match_basic_dict: b, participants_list: roster } = match.parse(raw)
  const startedAt = Math.floor(b.creation_timestamp)
  if (b.match_id !== ref.match_id || startedAt !== ref.match_creation_time) throw new SourceError()
  if (
    b.queue_id !== 420 ||
    b.map_id !== 11 ||
    b.is_remake ||
    b.game_duration < 300 ||
    roster.length !== 10
  )
    return null
  const seats = roster.map((p) => participant.parse(p))
  const ownIndex = seats.findIndex((p) => p.puu_id === puuid)
  if (ownIndex < 0 || !isSpecialist(specialist, 'deeplol', puuid)) throw new SourceError()
  const own = seats[ownIndex]
  // His lane in that game. Both position fields have to agree on who held it.
  const held = own.position
  const lane = positions.get(held)
  if (own.champion_id !== specialist.championId || !lane) return null
  // Older pages omit stats_position for every participant. In that format require
  // a complete, unambiguous 1:1 lane assignment for both teams.
  if (seats.every((p) => p.stats_position == null)) {
    for (const side of ['BLUE', 'RED']) {
      const roles = new Set(seats.filter((p) => p.side === side).map((p) => p.position))
      if (![...positions.keys()].every((name) => roles.has(name))) return null
    }
  } else if (
    seats.some(
      (p) => p.stats_position == null || (p.position === held) !== (p.stats_position === held)
    )
  )
    return null
  if (
    seats.filter((p) => p.side === 'BLUE').length !== 5 ||
    new Set(seats.map((p) => p.puu_id)).size !== 10 ||
    new Set(seats.map((p) => p.champion_id)).size !== 10 ||
    seats.some((p) => p.is_win !== (p.side === 'BLUE' ? b.blue_win : !b.blue_win))
  )
    return null
  const laners = seats.filter((p) => p.position === held || p.stats_position === held)
  const enemy = laners.find((p) => p.side !== own.side)
  if (laners.length !== 2 || !enemy || enemy.position !== held) return null
  const p = player.parse(roster[ownIndex])
  if (
    p.is_runaway ||
    p.riot_id_name !== specialist.gameName ||
    p.riot_id_tag_line !== specialist.tagLine
  )
    return null
  const r = p.rune_detail_dict
  // This provider serializes stat slots from defense to offense. LoL's UI uses the opposite order.
  const runes = runesSchema.safeParse({
    primary: [r.perk_0, r.perk_1, r.perk_2, r.perk_3],
    secondary: [r.perk_4, r.perk_5],
    shards: [r.stat_perk_2, r.stat_perk_1, r.stat_perk_0]
  })
  const timeline = purchases.safeParse(p.item_seq_list)
  const levels = skills.safeParse(p.skill_seq_list)
  const items = Array.from({ length: 6 }, (_, i) => p.final_item_dict[`item_${i}`])
  const result = gameSchemaFor(specialist.championId).safeParse({
    startedAt,
    duration: b.game_duration,
    patch: b.game_version,
    source: 'deeplol',
    lane,
    opponentId: enemy.champion_id,
    side: p.side,
    won: p.is_win,
    kills: p.final_stat_dict.kills,
    deaths: p.final_stat_dict.deaths,
    assists: p.final_stat_dict.assists,
    spells: [p.spell_id_dict.spell_1, p.spell_id_dict.spell_2],
    primaryStyle: r.perk_primary_style,
    secondaryStyle: r.perk_sub_style,
    keystone: r.perk_0,
    runes: runes.success ? runes.data : null,
    purchases:
      timeline.success && timeline.data.at(-1)!.minute <= Math.ceil(b.game_duration / 60)
        ? timeline.data
        : null,
    skills: levels.success ? levels.data : null,
    finalItems: items.filter((item) => item !== 0)
  })
  if (!result.success) throw new SourceError()
  return result.data
}

export interface DeepPage {
  games: SpecialistGame[]
  checked: number[]
  count: number
  incomplete: boolean
}

export class DeeplolLoader {
  private _puuid: string
  /** How many whole pages (about 2.6 MB each) this loader has asked for. */
  pages = 0
  constructor(
    private readonly _fetch: SpecialistFetch,
    private readonly _signal: AbortSignal,
    private readonly _specialist: Specialist
  ) {}

  async page(offset: number, checked: number[] = []): Promise<DeepPage> {
    if (!this._puuid) {
      const { gameName, tagLine } = this._specialist
      const data = await this._get(
        `/summoner/summoner?riot_id_name=${encodeURIComponent(gameName)}&riot_id_tag_line=${encodeURIComponent(tagLine)}&platform_id=KR`
      )
      const { puu_id } = profile(this._specialist).parse(data).summoner_basic_info_dict
      if (!isSpecialist(this._specialist, 'deeplol', puu_id)) throw new SourceError()
      this._puuid = puu_id
    }
    const path = `/match/matches?puu_id=${encodeURIComponent(this._puuid)}&platform_id=KR&offset=${offset}&count=20&queue_type=ALL&champion_id=0`
    if (checked.length) {
      const list = index.parse(
        await this._get(`${path}&only_list=1&last_updated_at=1`)
      ).match_id_list
      if (!list.length) throw new SourceError()
      const missing = list.filter((ref) => !checked.includes(ref.match_creation_time))
      if (missing.length <= 2) {
        const records: unknown[] = []
        for (const ref of missing) {
          records.push(
            await this._get(`/match/match-cached?match_id=${ref.match_id}&platform_id=KR`)
          )
        }
        return this._project(list, records, checked)
      }
    }
    this.pages++
    const result = index
      .extend({ match_json_list: z.array(z.unknown()).max(20) })
      .parse(await this._get(`${path}&only_list=0&last_updated_at=0`, 8 * 1024 * 1024))
    if (!offset && !result.match_id_list.length) throw new SourceError()
    return this._project(result.match_id_list, result.match_json_list, [])
  }

  private _project(list: GameReference[], records: unknown[], known: number[]): DeepPage {
    const page: DeepPage = { games: [], checked: [], count: list.length, incomplete: false }
    const refs = new Map(list.map((entry) => [entry.match_id, entry]))
    if (
      refs.size !== list.length ||
      new Set(list.map((ref) => ref.match_creation_time)).size !== list.length
    )
      throw new SourceError()
    for (const raw of records) {
      const basic = match.safeParse(raw)
      if (!basic.success) continue
      const ref = refs.get(basic.data.match_basic_dict.match_id)
      if (!ref || page.checked.includes(ref.match_creation_time)) continue
      try {
        const game = readDeepGame(raw, ref, this._puuid, this._specialist)
        if (game) page.games.push(game)
        if (!game || (game.purchases && game.runes && game.skills))
          page.checked.push(ref.match_creation_time)
      } catch {
        // Keep valid rows. Missing or malformed rows will be retried on the next refresh.
      }
    }
    page.checked.push(
      ...list
        .filter((ref) => known.includes(ref.match_creation_time))
        .map((ref) => ref.match_creation_time)
    )
    page.incomplete = page.checked.length !== list.length
    if (list.length && !page.checked.length && !page.games.length) throw new SourceError()
    return page
  }

  private async _get(path: string, maxBytes?: number): Promise<unknown> {
    const { body } = await request(this._fetch, host + path, this._signal, {}, maxBytes)
    return JSON.parse(body)
  }
}
