import {
  type Specialist,
  type SpecialistGame,
  type SpecialistLane,
  type SpecialistRiotId,
  riotIdOf,
  sameRiotId
} from '@shared/shards/specialist-builds'
import { z } from 'zod'

import {
  type DatedRiotId,
  type KnownAccount,
  type NameAnswers,
  type RefusedRiotId,
  knownRiotIds
} from './account-memory'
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
// Whose profile it is is decided by its identifier alone (the pin). The Riot ID it answers
// with is the account's current one, whatever the registry calls it.
const profile = z.object({
  summoner_basic_info_dict: z.object({
    puu_id: z.string().min(1).max(160),
    riot_id_name: z.unknown(),
    riot_id_tag_line: z.unknown()
  })
})
// One seat of a record, read only for the Riot ID the account carried in that game.
const named = z.object({
  puu_id: z.string(),
  riot_id_name: z.string(),
  riot_id_tag_line: z.string()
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
  // The seat is his by its identifier, which was checked against the pin above. The Riot ID a
  // record carries is the one the account had when that game was played: a game from before a
  // change of name is his game all the same.
  if (p.is_runaway) return null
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

/**
 * One reading of the account's history. The account is found by Riot ID as long as one that is
 * known still leads to it (`known`: what earlier readings learnt, then the registry's), and by
 * the identifier remembered from an earlier reading once none does: an account that changed its
 * Riot ID is the same account under the same identifier. Whoever answers is checked against the
 * registry's pin either way.
 */
export class DeeplolLoader {
  private _puuid: string
  private _confirmed: SpecialistRiotId | undefined
  private _seen: DatedRiotId | undefined
  private readonly _asked: SpecialistRiotId[] = []
  private readonly _refused: RefusedRiotId[] = []
  private _failure: unknown
  // A question by name was cut off: the reading was ended, or the source asked for fewer requests.
  private _cut = false
  /** How many whole pages (about 2.6 MB each) this loader has asked for. */
  pages = 0
  /**
   * The source knows nobody, or only somebody else, under every Riot ID that was asked for, and
   * no identifier was remembered: this installation cannot find the account any more.
   */
  missing = false
  constructor(
    private readonly _fetch: SpecialistFetch,
    private readonly _signal: AbortSignal,
    private readonly _specialist: Specialist,
    private readonly _known: KnownAccount = {}
  ) {}

  /** The identifier the account was read by: the one the source gave, or the remembered one. */
  get id(): string | undefined {
    return this._puuid || undefined
  }

  /** The Riot ID on the newest record this reading returned, and when that game began. */
  get newest(): DatedRiotId | undefined {
    return this._seen
  }

  /** What the source answered about the Riot IDs it was asked for in this reading. */
  answers(): NameAnswers {
    return {
      ...(this._confirmed ? { confirmed: this._confirmed } : {}),
      refused: [...this._refused],
      complete: this._asked.length > 0 && !this._failure && !this._cut
    }
  }

  /**
   * Asks the source for one Riot ID. True: the pinned account answered, and the Riot ID the
   * source gave for it is the one it is confirmed under. Otherwise the Riot ID is noted as
   * refused when the source knows nobody under it, or somebody else.
   */
  private async _ask({ gameName, tagLine }: SpecialistRiotId) {
    this._asked.push({ gameName, tagLine })
    try {
      const data = await this._get(
        `/summoner/summoner?riot_id_name=${encodeURIComponent(gameName)}&riot_id_tag_line=${encodeURIComponent(tagLine)}&platform_id=KR`
      )
      const info = profile.parse(data).summoner_basic_info_dict
      if (isSpecialist(this._specialist, 'deeplol', info.puu_id)) {
        this._puuid = info.puu_id
        // The account goes by what the source calls it, which is what was asked for unless
        // the source led on from a Riot ID the account has left.
        this._confirmed = riotIdOf(info.riot_id_name, info.riot_id_tag_line) ?? {
          gameName,
          tagLine
        }
        return true
      }
      // Somebody else goes by that Riot ID now.
      this._refused.push({ gameName, tagLine, taken: true })
    } catch (error) {
      // Told to slow down, or the reading was ended: no further Riot ID is asked for.
      if (this._signal.aborted || (error instanceof SourceError && error.limited)) {
        this._cut = true
        throw error
      }
      if (error instanceof SourceError && error.unknown)
        this._refused.push({ gameName, tagLine, taken: false })
      else this._failure ??= error
    }
    return false
  }

  private async _find() {
    const candidates = knownRiotIds(this._specialist, this._known)
    for (const candidate of candidates) if (await this._ask(candidate)) return
    // No Riot ID that is known leads to the account. The identifier an earlier reading got for
    // it still does, and it is the pinned account's or it would not have been kept.
    const { id } = this._known
    if (id && isSpecialist(this._specialist, 'deeplol', id)) {
      this._puuid = id
      return
    }
    this.missing = this._refused.length === candidates.length
    throw this._failure ?? new SourceError()
  }

  /**
   * After the newest page: when its newest record carries a Riot ID the source has not answered
   * to in this reading (another one answered, or none did and the account was found by its
   * identifier), that one is asked for as well. What a record carries is only what the account
   * was called when that game began: it is the account's name only if the account answers to
   * it. Rejects only when the source asks for fewer requests.
   */
  async settle() {
    const carried = this._seen
    if (!this._puuid || !carried || sameRiotId(carried, this._confirmed)) return
    // Once in a reading, and never for a reading that was ended.
    if (this._signal.aborted || this._asked.some((asked) => sameRiotId(asked, carried))) return
    try {
      await this._ask(carried)
    } catch (error) {
      if (error instanceof SourceError && error.limited) throw error
    }
  }

  async page(offset: number, checked: number[] = []): Promise<DeepPage> {
    if (!this._puuid) await this._find()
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
      this._note(basic.data, ref)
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

  // Any record of the account says which Riot ID it carried when that game began, whatever the
  // game was: the newest one this reading saw is how a new name is learnt. Only a record in
  // which exactly one seat carries the account's identifier says so: the game reader refuses a
  // record with two, and a name must not be taken from what a game would not be.
  private _note(record: z.infer<typeof match>, ref: GameReference) {
    const at = ref.match_creation_time
    if (
      Math.floor(record.match_basic_dict.creation_timestamp) !== at ||
      at > Date.now() / 1000 + 86400 ||
      (this._seen && this._seen.at >= at)
    )
      return
    const own = record.participants_list.filter(
      (seat) => (seat as { puu_id?: unknown } | null)?.puu_id === this._puuid
    )
    if (own.length !== 1) return
    const seat = named.safeParse(own[0])
    const carried = seat.success && riotIdOf(seat.data.riot_id_name, seat.data.riot_id_tag_line)
    if (carried) this._seen = { ...carried, at }
  }

  private async _get(path: string, maxBytes?: number): Promise<unknown> {
    const { body } = await request(this._fetch, host + path, this._signal, {}, maxBytes)
    return JSON.parse(body)
  }
}
