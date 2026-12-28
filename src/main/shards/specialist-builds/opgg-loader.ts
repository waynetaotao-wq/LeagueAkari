import {
  type Specialist,
  type SpecialistGame,
  type SpecialistLane,
  specialistRiotId
} from '@shared/shards/specialist-builds'
import { z } from 'zod'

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
// Each listed game has to repeat the Riot ID exactly as the registry spells it.
const summary = (specialist: Specialist) =>
  basic.extend({
    participants: z.tuple([
      z.object({
        summoner: z.object({
          puuid: z.string().max(160),
          game_name: z.literal(specialist.gameName),
          tagline: z.literal(specialist.tagLine)
        }),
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
              is_target: z.boolean(),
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

export interface OpggEntry {
  gameId: string
  endedAt: string
  summary: GameSummary
}

export function readOpggHistory(data: unknown, specialist: Specialist): OpggEntry[] {
  const rows = z
    .object({ data: z.object({ game_history: z.array(z.unknown()).min(1).max(20) }) })
    .parse(data).data.game_history
  const listed = summary(specialist)
  let verified = false
  const entries: OpggEntry[] = []
  for (const row of rows) {
    const parsed = listed.safeParse(row)
    if (!parsed.success) continue
    const game = parsed.data
    const [p] = game.participants
    if (!isSpecialist(specialist, 'opgg', p.summoner.puuid)) throw new SourceError()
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
  const targets = players.filter((p) => p.is_target)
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

/** One short-lived MCP session per refresh. No OAuth, website HTML or client credentials. */
export class OpggLoader {
  private readonly _headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  }
  private _sequence = 0
  constructor(
    private readonly _fetch: SpecialistFetch,
    private readonly _signal: AbortSignal,
    private readonly _version: string,
    private readonly _specialist: Specialist
  ) {}

  async history() {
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
    return readOpggHistory(
      await this._call('lol_list_summoner_matches', {
        game_name: this._specialist.gameName,
        tag_line: this._specialist.tagLine,
        limit: 20,
        desired_output_fields: [
          'data.game_history[].{id,created_at,game_length_second,game_type,game_map}',
          'data.game_history[].participants[].summoner.{puuid,game_name,tagline}',
          'data.game_history[].participants[].{champion_id,position,team_key,items[],spells[]}',
          'data.game_history[].participants[].rune.{primary_page_id,primary_rune_id,secondary_page_id}',
          'data.game_history[].participants[].stats.{kill,death,assist,result}'
        ]
      }),
      this._specialist
    )
  }

  async game(entry: OpggEntry) {
    const data = await this._call('lol_get_summoner_game_detail', {
      game_id: entry.gameId,
      created_at: entry.endedAt,
      focus_riot_id: specialistRiotId(this._specialist),
      desired_output_fields: [
        'data.game_detail.{id,created_at,game_length_second,game_map,game_type}',
        'data.game_detail.teams[].{key}',
        'data.game_detail.teams[].participants[].{champion_id,position,team_key,is_target}'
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
