import {
  type Specialist,
  type SpecialistGame,
  type SpecialistLane,
  type SpecialistRiotId,
  sameRiotId,
  specialistRiotIds
} from '@shared/shards/specialist-builds'
import { z } from 'zod'

import type { NameAnswers, RefusedRiotId } from './account-memory'
import { readRpcResult, readToolResult } from './opgg-protocol'
import { type GameSummary, gameSchemaFor, id, isSpecialist, sameSlot, side } from './records'
import { SourceError, type SpecialistFetch, request } from './transport'

// Every specialist is a KR account (registry): the region is fixed in the requests.
const endpoint = 'https://mcp-api.op.gg/mcp'
const protocolVersion = '2025-06-18'
// This provider's names for the five positions.
const positions = new Map<string, SpecialistLane>([
  ['TOP', 'top'],
  ['JUNGLE', 'jungle'],
  ['MID', 'middle'],
  ['ADC', 'bottom'],
  ['SUPPORT', 'utility']
])
const stats = z.object({
  kill: z.int(),
  death: z.int(),
  assist: z.int(),
  result: z.enum(['WIN', 'LOSE'])
})
const basic = z.object({
  id: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[\w=%-]+$/),
  created_at: z.iso.datetime({ offset: true }),
  game_map: z.literal('SUMMONERS_RIFT'),
  game_type: z.literal('SOLORANKED'),
  game_length_second: z.int().min(300).max(10800)
})
// Whose game a listed row is is decided by the identifier it carries (the pin), not by the Riot
// ID next to it: the account keeps the one and may change the other.
const summary = basic.extend({
  participants: z.tuple([
    z.object({
      summoner: z.object({ puuid: z.string().max(160) }),
      champion_id: id,
      position: z.string(),
      team_key: side,
      items: z.array(id).max(6),
      spells: z.array(id).length(2),
      rune: z.object({ primary_page_id: id, secondary_page_id: id, primary_rune_id: id }),
      stats
    })
  ])
})
const detail = basic.extend({
  teams: z
    .array(
      z.object({
        key: side,
        participants: z
          .array(
            z.object({
              summoner: z.object({ puuid: z.string().max(160) }),
              champion_id: id,
              team_key: side,
              position: z.string(),
              stats: stats.optional()
            })
          )
          .length(5)
      })
    )
    .length(2)
})

// A listed row of any queue and map, read only for whose it is.
const owner = z.object({
  participants: z.tuple([z.object({ summoner: z.object({ puuid: z.string().max(160) }) })])
})

export interface OpggEntry {
  gameId: string
  endedAt: string
  summary: GameSummary
}

export function readOpggHistory(data: unknown, specialist: Specialist): OpggEntry[] {
  const rows = z
    .object({ data: z.object({ game_history: z.array(z.unknown()).min(1).max(20) }) })
    .parse(data).data.game_history
  // Whose list it is comes first, whatever was played: a row of another account means that the
  // Riot ID that was asked for is somebody else's, also when none of the rows is a solo queue game.
  for (const row of rows) {
    const whose = owner.safeParse(row)
    if (
      whose.success &&
      !isSpecialist(specialist, 'opgg', whose.data.participants[0].summoner.puuid)
    )
      throw new SourceError(false, undefined, true, true)
  }
  let verified = false
  const entries: OpggEntry[] = []
  for (const row of rows) {
    const parsed = summary.safeParse(row)
    if (!parsed.success) continue
    const game = parsed.data
    const [p] = game.participants
    verified = true
    const lane = positions.get(p.position)
    if (!lane || p.champion_id !== specialist.championId) continue
    entries.push({
      gameId: game.id,
      endedAt: game.created_at,
      summary: {
        startedAt: Math.floor(Date.parse(game.created_at) / 1000) - game.game_length_second,
        duration: game.game_length_second,
        lane,
        side: p.team_key,
        won: p.stats.result === 'WIN',
        kills: p.stats.kill,
        deaths: p.stats.death,
        assists: p.stats.assist,
        spells: p.spells,
        finalItems: p.items,
        primaryStyle: p.rune.primary_page_id,
        secondaryStyle: p.rune.secondary_page_id,
        keystone: p.rune.primary_rune_id
      }
    })
  }
  if (!verified) throw new SourceError()
  entries.sort((a, b) => b.summary.startedAt - a.summary.startedAt)
  if (
    new Set(entries.map((e) => e.gameId)).size !== entries.length ||
    entries.some((e, i) => i > 0 && sameSlot(e.summary, entries[i - 1].summary))
  )
    throw new SourceError()
  return entries
}

export function readOpggGame(
  data: unknown,
  entry: OpggEntry,
  specialist: Specialist
): SpecialistGame | null {
  const game = z.object({ data: z.object({ game_detail: detail }) }).parse(data).data.game_detail
  const me = entry.summary
  if (
    game.id !== entry.gameId ||
    game.created_at !== entry.endedAt ||
    game.game_length_second !== me.duration ||
    game.teams[0].key === game.teams[1].key ||
    game.teams.some((team) => team.participants.some((p) => p.team_key !== team.key))
  )
    return null
  const players = game.teams.flatMap((t) => t.participants)
  // His seat is the one that carries the pinned identifier, whatever Riot ID stands next to it.
  const targets = players.filter((p) => isSpecialist(specialist, 'opgg', p.summoner.puuid))
  // The detail has to repeat the lane of the summary and hold exactly one enemy in it.
  const laners = players.filter((p) => positions.get(p.position) === me.lane)
  const [self] = targets
  const enemy = laners.find((p) => p.team_key !== me.side)
  if (
    targets.length !== 1 ||
    !self ||
    self.team_key !== me.side ||
    self.champion_id !== specialist.championId ||
    !laners.includes(self) ||
    laners.length !== 2 ||
    !enemy ||
    new Set(players.map((p) => p.champion_id)).size !== 10
  )
    return null
  if (
    self.stats &&
    (self.stats.kill !== me.kills ||
      self.stats.death !== me.deaths ||
      self.stats.assist !== me.assists ||
      (self.stats.result === 'WIN') !== me.won)
  )
    return null
  return gameSchemaFor(specialist.championId).parse({
    ...me,
    source: 'opgg',
    patch: null,
    opponentId: enemy.champion_id,
    runes: null,
    skills: null,
    purchases: null
  })
}

/**
 * One short-lived MCP session per refresh. No OAuth, website HTML or client credentials.
 *
 * This source lists an account's games by Riot ID only. `known` are the Riot IDs the account was
 * found under most recently, newest first: they are asked for before the registry's, so that an
 * account that changed its name is still listed. Every row has to carry the pinned identifier,
 * so a Riot ID that somebody else holds now is never taken for the account.
 */
export class OpggLoader {
  private readonly _headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  }
  private _sequence = 0
  private _open: Promise<void> | null = null
  private readonly _asked: SpecialistRiotId[] = []
  private readonly _refused: RefusedRiotId[] = []
  private _confirmed: SpecialistRiotId | undefined
  // A question failed for another reason than "that Riot ID is not the account's", or was cut off.
  private _incomplete = false
  constructor(
    private readonly _fetch: SpecialistFetch,
    private readonly _signal: AbortSignal,
    private readonly _version: string,
    private readonly _specialist: Specialist,
    private readonly _known: readonly SpecialistRiotId[] = []
  ) {}

  /** What the source answered about the Riot IDs it was asked for in this session. */
  answers(): NameAnswers {
    return {
      ...(this._confirmed ? { confirmed: this._confirmed } : {}),
      refused: [...this._refused],
      complete: this._asked.length > 0 && !this._incomplete
    }
  }

  /**
   * The source answered for every Riot ID that was asked for, and each answer was that it knows
   * nobody under it, or only somebody else. Not so when it was down, slow or cut off.
   */
  get missing() {
    return (
      !this._confirmed &&
      this._asked.length > 0 &&
      !this._incomplete &&
      this._refused.length === this._asked.length
    )
  }

  private _handshake() {
    return (this._open ??= (async () => {
      const response = await this._rpc('initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'LeagueAkari', version: this._version }
      })
      const hello = z
        .object({ protocolVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
        .parse(response)
      this._headers['MCP-Protocol-Version'] = hello.protocolVersion
      await this._rpc('notifications/initialized', {}, true)
    })())
  }

  // The account's newest games as listed for one Riot ID. Whose list it is is decided by the
  // identifier on its rows.
  private async _list(riotId: SpecialistRiotId) {
    const { gameName, tagLine } = riotId
    this._asked.push({ gameName, tagLine })
    try {
      const entries = readOpggHistory(
        await this._call('lol_list_summoner_matches', {
          game_name: gameName,
          tag_line: tagLine,
          limit: 20,
          desired_output_fields: [
            'data.game_history[].{id,created_at,game_length_second,game_type,game_map}',
            'data.game_history[].participants[].summoner.{puuid}',
            'data.game_history[].participants[].{champion_id,position,team_key,items[],spells[]}',
            'data.game_history[].participants[].rune.{primary_page_id,primary_rune_id,secondary_page_id}',
            'data.game_history[].participants[].stats.{kill,death,assist,result}'
          ]
        }),
        this._specialist
      )
      this._confirmed = { gameName, tagLine }
      return entries
    } catch (error) {
      // Nobody, or somebody else, goes by that Riot ID. Only the server's own answer says so,
      // not a status of the connection to it, and not a reading that was ended meanwhile.
      if (
        error instanceof SourceError &&
        error.unknown &&
        error.status === undefined &&
        !this._signal.aborted
      )
        this._refused.push({ gameName, tagLine, taken: error.taken })
      else this._incomplete = true
      throw error
    }
  }

  async history() {
    await this._handshake()
    let failure: unknown
    for (const candidate of specialistRiotIds(this._specialist, this._known)) {
      try {
        return await this._list(candidate)
      } catch (error) {
        // Told to slow down, or the reading was ended: no further Riot ID is tried.
        if (this._signal.aborted || (error instanceof SourceError && error.limited)) throw error
        failure ??= error
      }
    }
    throw failure ?? new SourceError()
  }

  /**
   * One more Riot ID in the same session, after none of the known ones was the account's: the
   * one the other source's newest record carries. Asked once, and only if it is a new one.
   */
  async retry(riotId: SpecialistRiotId) {
    if (this._confirmed || this._asked.some((asked) => sameRiotId(asked, riotId)))
      throw new SourceError()
    await this._handshake()
    return this._list(riotId)
  }

  /**
   * One game by its own id: the request names no Riot ID, and the account's seat is found by
   * the pinned identifier.
   */
  async game(entry: OpggEntry) {
    const data = await this._call('lol_get_summoner_game_detail', {
      game_id: entry.gameId,
      created_at: entry.endedAt,
      desired_output_fields: [
        'data.game_detail.{id,created_at,game_length_second,game_map,game_type}',
        'data.game_detail.teams[].{key}',
        'data.game_detail.teams[].participants[].{champion_id,position,team_key}',
        'data.game_detail.teams[].participants[].summoner.{puuid}'
      ]
    })
    return readOpggGame(data, entry, this._specialist)
  }

  private async _call(name: string, args: Record<string, unknown>) {
    const result = await this._rpc('tools/call', {
      name,
      arguments: { ...args, region: 'KR', client_app: `LeagueAkari/${this._version}` }
    })
    return readToolResult(result)
  }

  private async _rpc(method: string, params: Record<string, unknown>, notification = false) {
    const rpcId = notification ? undefined : ++this._sequence
    const { body, headers } = await request(this._fetch, endpoint, this._signal, {
      method: 'POST',
      headers: { ...this._headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params })
    })
    if (method === 'initialize') {
      const session = headers.get('mcp-session-id')
      if (session) {
        if (!/^[!-~]{1,512}$/.test(session)) throw new SourceError()
        this._headers['mcp-session-id'] = session
      }
    }
    return rpcId === undefined ? undefined : readRpcResult(body, rpcId)
  }
}
