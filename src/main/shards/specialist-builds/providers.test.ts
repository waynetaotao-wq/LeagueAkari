import {
  SPECIALISTS,
  type Specialist,
  specialistFor,
  specialistRiotId
} from '@shared/shards/specialist-builds'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeeplolLoader, readDeepGame } from './deeplol-loader'
import { OpggLoader, readOpggGame, readOpggHistory } from './opgg-loader'
import { decodeRecords, readRpcResult } from './opgg-protocol'
import * as records from './records'
import { SourceError, request } from './transport'

// Zed99, the first specialist, and one of those added with the registry. The same rules hold
// for every entry: only the account and the champion differ.
const SUBJECTS = [specialistFor(238)!, specialistFor(61)!]

const puuid = 'test-account'
const ref = { match_id: 'KR_1234567', match_creation_time: 1797097531 }
const stats = { kill: 21, death: 4, assist: 4, result: 'LOSE' }
const meta = {
  id: 'example=',
  created_at: '2026-12-13T03:20:33+09:00',
  game_map: 'SUMMONERS_RIFT',
  game_type: 'SOLORANKED',
  game_length_second: 2102
}
const server = () => new AbortController().signal

// Replace only the identity pin. Tests never include production player identifiers.
function testIdentity() {
  vi.spyOn(records, 'isSpecialist').mockImplementation((_specialist, _source, value) => {
    return value === puuid
  })
}
afterEach(() => {
  vi.restoreAllMocks()
})

describe.each(SUBJECTS)('$label ($championId)', (specialist) => {
  const own = specialist.championId
  // A champion that is not this account's: another specialist's, to show that it does not count.
  const other = SPECIALISTS.find((entry) => entry.championId !== own)!.championId
  const self = {
    summoner: { puuid, game_name: specialist.gameName, tagline: specialist.tagLine },
    champion_id: own,
    team_key: 'BLUE',
    position: 'MID',
    items: [3173, 3036, 3814, 6699],
    spells: [12, 4],
    stats,
    rune: { primary_page_id: 8300, primary_rune_id: 8369, secondary_page_id: 8000 }
  }
  const listed = { ...meta, participants: [self] }
  const gameHistory = { data: { game_history: [listed] } }
  const profile = (name = specialist.gameName, tag = specialist.tagLine) => ({
    summoner_basic_info_dict: { puu_id: puuid, riot_id_name: name, riot_id_tag_line: tag }
  })

  function fixture() {
    const seats = [own, 2, 3, 4, 5, 6, 7, 13, 9, 10].map((champion_id, i) => {
      const position = [
        'Middle',
        'Top',
        'Bot',
        'Supporter',
        'Jungle',
        'Top',
        'Bot',
        'Middle',
        'Supporter',
        'Jungle'
      ][i]
      return {
        puu_id: i ? `test-${i}` : puuid,
        champion_id,
        side: i < 5 ? 'BLUE' : 'RED',
        position,
        stats_position: position as string | null,
        is_win: i >= 5
      }
    })
    const player = {
      ...seats[0],
      riot_id_name: specialist.gameName,
      riot_id_tag_line: specialist.tagLine,
      is_runaway: false,
      final_stat_dict: { kills: 21, deaths: 4, assists: 4 },
      spell_id_dict: { spell_1: 12, spell_2: 4 },
      final_item_dict: {
        item_0: 3173,
        item_1: 3036,
        item_2: 0,
        item_3: 3814,
        item_4: 0,
        item_5: 6699,
        item_6: 3363
      },
      rune_detail_dict: {
        perk_primary_style: 8300,
        perk_sub_style: 8000,
        perk_0: 8369,
        perk_1: 8321,
        perk_2: 8313,
        perk_3: 8347,
        perk_4: 9105,
        perk_5: 8017,
        stat_perk_0: 5011,
        stat_perk_1: 5008,
        stat_perk_2: 5008
      },
      item_seq_list: [
        [1, 1054],
        [1, 2003],
        [8, 1036],
        [8, 1036],
        [9, 6699],
        [25, -1054],
        [25, 3814]
      ].map(([minute, id]) => ({
        minute,
        item_id: Math.abs(id),
        type: id > 0 ? 'ITEM_PURCHASED' : 'ITEM_SOLD'
      })),
      skill_seq_list: [1, 3, 2, 1, 1, 4].map((skill_id) => ({ skill_id, type: 'NORMAL' }))
    }
    seats[0] = player
    const basic = {
      match_id: ref.match_id,
      creation_timestamp: ref.match_creation_time + 0.492,
      region: 'KR',
      map_id: 11,
      queue_id: 420,
      game_duration: 2102,
      blue_win: false,
      is_remake: false,
      game_version: '16.24'
    }
    const raw = { match_basic_dict: basic, participants_list: seats }
    return { raw, basic, seats, player }
  }
  const read = (raw: unknown, reference = ref) => readDeepGame(raw, reference, puuid, specialist)

  describe('KR matchup identification and shop sequence', () => {
    it('rejects a recycled Riot ID on each source', async () => {
      // The names match, the account behind them is not the pinned one.
      expect(() => readOpggHistory(gameHistory, specialist)).toThrow(SourceError)
      const fetch = vi.fn(async () => Response.json(profile()))
      await expect(new DeeplolLoader(fetch, server(), specialist).page(0)).rejects.toThrow(
        SourceError
      )
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('rejects an account that answers under another name or tag, on each source', async () => {
      testIdentity()
      // The pinned account, renamed: nothing is read until the registry is confirmed again.
      for (const renamed of [profile('Renamed'), profile(specialist.gameName, 'other')]) {
        const fetch = vi.fn(async () => Response.json(renamed))
        await expect(new DeeplolLoader(fetch, server(), specialist).page(0)).rejects.toThrow()
        expect(fetch).toHaveBeenCalledTimes(1)
      }
      const renamed = {
        ...listed,
        participants: [{ ...self, summoner: { ...self.summoner, game_name: 'Renamed' } }]
      }
      expect(() => readOpggHistory({ data: { game_history: [renamed] } }, specialist)).toThrow(
        SourceError
      )
    })

    it('refuses ambiguous OP.GG summaries for the same game or time', () => {
      testIdentity()
      for (const duplicate of [
        { ...listed, id: 'another-id' },
        { ...listed, created_at: '2026-12-13T02:00:00+09:00' }
      ]) {
        expect(() =>
          readOpggHistory({ data: { game_history: [listed, duplicate] } }, specialist)
        ).toThrow(SourceError)
      }
    })

    it('resolves both feeds to one game and preserves shard and shop order, sales, duplicates and slots', () => {
      testIdentity()
      const game = read(fixture().raw)!
      const [entry] = readOpggHistory(gameHistory, specialist)
      expect(records.matches(entry.summary, game)).toBe(true)
      expect(game).toMatchObject({
        opponentId: 13,
        won: false,
        finalItems: [3173, 3036, 3814, 6699],
        spells: [12, 4],
        runes: {
          primary: [8369, 8321, 8313, 8347],
          secondary: [9105, 8017],
          shards: [5008, 5008, 5011]
        },
        skills: [1, 3, 2, 1, 1, 4]
      })
      expect(game.purchases?.map((p) => [p.minute, p.itemId, p.action])).toEqual([
        [1, 1054, 'buy'],
        [1, 2003, 'buy'],
        [8, 1036, 'buy'],
        [8, 1036, 'buy'],
        [9, 6699, 'buy'],
        [25, 1054, 'sell'],
        [25, 3814, 'buy']
      ])
      expect(JSON.stringify(game)).not.toContain(puuid)
    })

    it.each([
      [
        'remake',
        (f: ReturnType<typeof fixture>) => {
          f.basic.is_remake = true
        }
      ],
      [
        'flex',
        (f: ReturnType<typeof fixture>) => {
          f.basic.queue_id = 440
        }
      ],
      [
        'a game on a champion that is not this account’s, even one another specialist stands for',
        (f: ReturnType<typeof fixture>) => {
          f.player.champion_id = other
        }
      ],
      [
        'two position fields that disagree on his own lane',
        (f: ReturnType<typeof fixture>) => {
          f.player.position = 'Top'
        }
      ],
      [
        'a position that is not a lane',
        (f: ReturnType<typeof fixture>) => {
          f.player.position = 'Roam'
          f.player.stats_position = 'Roam'
        }
      ],
      [
        'two enemy mids',
        (f: ReturnType<typeof fixture>) => {
          f.seats[9].position = 'Middle'
        }
      ],
      [
        'lane conflict',
        (f: ReturnType<typeof fixture>) => {
          f.seats[7].stats_position = 'Top'
        }
      ],
      [
        'account mismatch',
        (f: ReturnType<typeof fixture>) => {
          f.player.riot_id_tag_line = 'other'
        }
      ],
      [
        'missing seat',
        (f: ReturnType<typeof fixture>) => {
          f.seats.pop()
        }
      ],
      [
        'duplicate participant',
        (f: ReturnType<typeof fixture>) => {
          f.seats[2].puu_id = puuid
        }
      ],
      [
        'side conflict',
        (f: ReturnType<typeof fixture>) => {
          f.seats[7].is_win = false
        }
      ],
      [
        'a mirror: the enemy of his lane on his own champion',
        (f: ReturnType<typeof fixture>) => {
          f.seats[7].champion_id = own
        }
      ]
    ] as const)('omits %s', (_, change) => {
      testIdentity()
      const f = fixture()
      change(f)
      expect(read(f.raw)).toBeNull()
    })

    it.each([
      ['Top', 'top', 6],
      ['Jungle', 'jungle', 10],
      ['Bot', 'bottom', 7],
      ['Supporter', 'utility', 9]
    ] as const)(
      'accepts the champion outside mid (%s) with the lane he held and the one enemy of that lane',
      (position, lane, enemy) => {
        testIdentity()
        expect(read(fixture().raw)?.lane).toBe('middle')
        const f = fixture()
        // He trades places with the ally who held that position.
        const ally = f.seats.slice(1, 5).find((p) => p.position === position)!
        ally.position = ally.stats_position = 'Middle'
        f.player.position = f.player.stats_position = position
        expect(read(f.raw)).toMatchObject({ lane, opponentId: enemy })
        // A second enemy claiming that lane leaves no single opponent.
        f.seats[7].stats_position = position
        expect(read(f.raw)).toBeNull()
      }
    )

    it('accepts older records only with complete 5v5 positions and consistent index identity', () => {
      testIdentity()
      const f = fixture()
      f.seats.forEach((p) => (p.stats_position = null))
      expect(read(f.raw)?.opponentId).toBe(13)
      expect(() => read(f.raw, { ...ref, match_id: 'KR_9876543' })).toThrow(SourceError)
      f.seats[6].position = 'Supporter'
      expect(read(f.raw)).toBeNull()
    })

    it('withholds malformed sequences and fragments instead of deriving purchases from final slots', () => {
      testIdentity()
      const f = fixture()
      f.player.item_seq_list[4].type = 'ITEM_UNDO'
      f.player.rune_detail_dict.stat_perk_2 = 5011
      f.player.skill_seq_list[1].skill_id = 4
      expect(read(f.raw)).toMatchObject({
        purchases: null,
        runes: null,
        skills: null,
        keystone: 8369,
        finalItems: [3173, 3036, 3814, 6699]
      })
      f.player.item_seq_list[4].type = 'ITEM_PURCHASED'
      f.player.item_seq_list[4].minute = 7
      expect(read(f.raw)?.purchases).toBeNull()
    })

    it('keeps the other fields of a game while the shop, level or rune feed is incomplete', () => {
      testIdentity()
      const { raw, player } = fixture()
      player.item_seq_list = []
      const partial = read(raw)
      expect(partial).toMatchObject({
        opponentId: 13,
        purchases: null,
        skills: [1, 3, 2, 1, 1, 4],
        runes: { primary: [8369, 8321, 8313, 8347] }
      })
      expect(records.gameSchemaFor(own).safeParse({ ...partial, purchases: [] }).success).toBe(
        false
      )
      Reflect.deleteProperty(player, 'item_seq_list')
      Reflect.deleteProperty(player, 'skill_seq_list')
      expect(read(raw)).toMatchObject({
        purchases: null,
        skills: null,
        runes: partial?.runes
      })
      const fresh = fixture()
      Object.assign(fresh.player.rune_detail_dict, { perk_3: null, stat_perk_2: null })
      expect(read(fresh.raw)).toMatchObject({
        runes: null,
        keystone: 8369,
        purchases: expect.any(Array),
        skills: expect.any(Array)
      })
    })

    it('retries an incomplete player payload and still retains other valid rows', async () => {
      testIdentity()
      const { raw, player } = fixture()
      const first = structuredClone(raw)
      first.match_basic_dict.match_id = 'KR_9876543'
      first.match_basic_dict.creation_timestamp -= 4000
      const earlier = {
        match_id: 'KR_9876543',
        match_creation_time: ref.match_creation_time - 4000
      }
      const complete = structuredClone(raw)
      player.final_item_dict.item_5 = Number.NaN
      const loader = new DeeplolLoader(
        async (url) => {
          const target = new URL(url)
          if (target.pathname === '/summoner/summoner') return Response.json(profile())
          if (target.pathname === '/match/match-cached') return Response.json(complete)
          return Response.json({ match_id_list: [ref, earlier], match_json_list: [raw, first] })
        },
        server(),
        specialist
      )
      const page = await loader.page(0)
      expect(page).toMatchObject({
        checked: [earlier.match_creation_time],
        incomplete: true,
        games: [{ startedAt: earlier.match_creation_time }]
      })
      expect(await loader.page(0, page.checked)).toMatchObject({
        incomplete: false,
        games: [{ startedAt: ref.match_creation_time }]
      })
    })

    it('asks the fixed host for this account by its own Riot ID, rechecks the small index and downloads only the missing match', async () => {
      testIdentity()
      const { raw } = fixture()
      const urls: URL[] = []
      const deep = new DeeplolLoader(
        async (url, init) => {
          const target = new URL(url)
          urls.push(target)
          expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })
          if (target.pathname === '/summoner/summoner') return Response.json(profile())
          if (target.pathname === '/match/match-cached') return Response.json(raw)
          return Response.json({
            match_id_list: [ref, { match_id: 'KR_3333333', match_creation_time: 100 }]
          })
        },
        server(),
        specialist
      )
      const page = await deep.page(0, [100])
      expect(page.games.map((g) => g.opponentId)).toEqual([13])
      expect((await deep.page(0, page.checked)).games).toEqual([])
      expect(urls.every((url) => url.origin === 'https://b2c-api-cdn.deeplol.gg')).toBe(true)
      // The profile is asked for once, by the Riot ID of the registry and nothing else.
      const lookups = urls.filter((url) => url.pathname === '/summoner/summoner')
      expect(lookups.map((url) => Object.fromEntries(url.searchParams))).toEqual([
        {
          riot_id_name: specialist.gameName,
          riot_id_tag_line: specialist.tagLine,
          platform_id: 'KR'
        }
      ])
      expect(
        urls
          .filter((u) => u.pathname === '/match/match-cached')
          .map((u) => u.searchParams.get('match_id'))
      ).toEqual([ref.match_id])
    })
  })

  describe('OP.GG public MCP', () => {
    it('joins a game outside mid only through the one enemy of the same position', () => {
      testIdentity()
      const jungle = {
        ...listed,
        participants: [{ ...self, position: 'JUNGLE', spells: [11, 4] }]
      }
      const [entry] = readOpggHistory({ data: { game_history: [jungle] } }, specialist)
      expect(entry.summary).toMatchObject({ lane: 'jungle', spells: [11, 4] })
      const seat = (
        team_key: string,
        champion_id: number,
        position: string,
        is_target = false
      ) => ({
        team_key,
        champion_id,
        position,
        is_target
      })
      const teams = [
        {
          key: 'BLUE',
          participants: [
            seat('BLUE', own, 'JUNGLE', true),
            seat('BLUE', 2, 'TOP'),
            seat('BLUE', 3, 'MID'),
            seat('BLUE', 4, 'ADC'),
            seat('BLUE', 5, 'SUPPORT')
          ]
        },
        {
          key: 'RED',
          participants: [
            seat('RED', 64, 'JUNGLE'),
            seat('RED', 7, 'TOP'),
            seat('RED', 13, 'MID'),
            seat('RED', 9, 'ADC'),
            seat('RED', 10, 'SUPPORT')
          ]
        }
      ]
      const detail = { data: { game_detail: { ...meta, teams } } }
      expect(readOpggGame(detail, entry, specialist)).toMatchObject({
        lane: 'jungle',
        opponentId: 64,
        source: 'opgg'
      })
      // The detail places him in another position, or two enemies in his: no opponent is named.
      teams[0].participants[0].position = 'MID'
      expect(readOpggGame(detail, entry, specialist)).toBeNull()
      teams[0].participants[0].position = 'JUNGLE'
      teams[1].participants[1].position = 'JUNGLE'
      expect(readOpggGame(detail, entry, specialist)).toBeNull()
      // The detail shows the target on another champion than the summary's.
      teams[1].participants[1].position = 'TOP'
      teams[0].participants[0].champion_id = other
      expect(readOpggGame(detail, entry, specialist)).toBeNull()
    })

    it('negotiates the public protocol, asks for this account, filters to its champion in a known position and refuses to guess absent build fields', async () => {
      testIdentity()
      const teams = ['BLUE', 'RED'].map((key, i) => ({
        key,
        participants: [0, 1, 2, 3, 4].map((j) => ({
          team_key: key,
          is_target: i === 0 && j === 0,
          champion_id: j ? i * 5 + j : i ? 13 : own,
          position: j ? 'OTHER' : 'MID',
          stats
        }))
      }))
      const detail = { data: { game_detail: { ...meta, teams } } }
      const calls: string[] = []
      const asked: Record<string, unknown>[] = []
      const loader = new OpggLoader(
        async (url, init) => {
          expect(url).toBe('https://mcp-api.op.gg/mcp')
          expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', method: 'POST' })
          const { method, id, params } = JSON.parse(String(init.body))
          calls.push(params.name ?? method)
          const reply = (result: unknown) =>
            Response.json(
              { jsonrpc: '2.0', id, result },
              { headers: { 'mcp-session-id': 'test-session' } }
            )
          if (method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
          expect(new Headers(init.headers).get('mcp-session-id')).toBe('test-session')
          if (method === 'notifications/initialized') return new Response(null, { status: 202 })
          expect(params.arguments.region).toBe('KR')
          asked.push(params.arguments)
          const list = {
            data: {
              game_history: [
                listed,
                {
                  ...listed,
                  id: 'top=',
                  created_at: '2026-12-13T01:00:00+09:00',
                  participants: [{ ...self, position: 'TOP' }]
                },
                {
                  ...listed,
                  id: 'none=',
                  created_at: '2026-12-12T23:00:00+09:00',
                  participants: [{ ...self, position: 'NONE' }]
                },
                {
                  ...listed,
                  id: 'other=',
                  created_at: '2026-12-12T21:00:00+09:00',
                  participants: [{ ...self, champion_id: other }]
                },
                { ...listed, game_type: 'FLEXRANKED' }
              ]
            }
          }
          return reply({
            content: [
              {
                type: 'text',
                text: JSON.stringify(params.name === 'lol_list_summoner_matches' ? list : detail)
              }
            ]
          })
        },
        server(),
        '1.0',
        specialist
      )
      const history = await loader.history()
      expect(history.map((entry) => entry.summary.lane)).toEqual(['middle', 'top'])
      expect(await loader.game(history[0])).toMatchObject({
        lane: 'middle',
        opponentId: 13,
        runes: null,
        purchases: null,
        skills: null,
        source: 'opgg'
      })
      expect(calls).toEqual([
        'initialize',
        'notifications/initialized',
        'lol_list_summoner_matches',
        'lol_get_summoner_game_detail'
      ])
      // Both tools are asked about the account of the registry and no other.
      expect(asked[0]).toMatchObject({
        game_name: specialist.gameName,
        tag_line: specialist.tagLine
      })
      expect(asked[1]).toMatchObject({ focus_riot_id: specialistRiotId(specialist) })
      teams[1].participants[3].position = 'MID'
      expect(readOpggGame(detail, history[0], specialist)).toBeNull()
    })
  })
})

describe('the identity of each specialist', () => {
  it('pins every account on both sources, and no pin answers for another account', () => {
    const pins = SPECIALISTS.flatMap((specialist) => Object.values(specialist.identity))
    expect(pins.every((pin) => /^[0-9a-f]{64}$/.test(pin))).toBe(true)
    expect(new Set(pins).size).toBe(SPECIALISTS.length * 2)
    for (const specialist of SPECIALISTS as Specialist[])
      for (const source of ['opgg', 'deeplol'] as const)
        expect(records.isSpecialist(specialist, source, puuid)).toBe(false)
  })
})

describe('transport and protocol', () => {
  it('accepts compact records and matching SSE responses, rejects unrelated IDs and executable syntax', () => {
    const source = 'class List: data\nclass Row: id,values\n\nList([Row("abc",[1,2,true,null])])'
    expect(decodeRecords(source)).toEqual({ data: [{ id: 'abc', values: [1, 2, true, null] }] })
    expect(() => decodeRecords(source + ';run()')).toThrow()
    expect(() => decodeRecords('class List: constructor\n\nList("bad")')).toThrow()
    const frame = 'event: message\ndata: {"jsonrpc":"2.0","id":4,"result":{"ok":true}}\n\n'
    expect(readRpcResult(frame, 4)).toEqual({ ok: true })
    expect(() => readRpcResult(frame, 3)).toThrow()
  })

  it('bounds untrusted response sizes and identifies 429 without echoing bodies', async () => {
    await expect(
      request(async () => new Response('123456'), 'https://example.invalid', server(), {}, 5)
    ).rejects.toThrow('invalid-response')
    await expect(
      request(
        async () => new Response('hidden', { status: 429 }),
        'https://example.invalid',
        server()
      )
    ).rejects.toMatchObject({ limited: true, message: 'rate-limited' })
  })
})

// Two of the accounts have names that are not plain Latin: one with a space in it, one in
// Chinese with a tag that mixes digits and Chinese. Both are asked for and compared exactly as
// the registry writes them.
describe.each([
  {
    specialist: specialistFor(268)!,
    label: '지 훈#KJH',
    encodedName: '%EC%A7%80%20%ED%9B%88',
    encodedTag: 'KJH',
    lookalikes: ['지훈', '지\u00a0훈', '지  훈']
  },
  {
    specialist: specialistFor(101)!,
    label: '抖音王纪超#26号首秀',
    encodedName: '%E6%8A%96%E9%9F%B3%E7%8E%8B%E7%BA%AA%E8%B6%85',
    encodedTag: '26%E5%8F%B7%E9%A6%96%E7%A7%80',
    lookalikes: ['抖音王紀超', '抖音王纪超 ', '抖音 王纪超']
  }
])('the account $label', ({ specialist, label, encodedName, encodedTag, lookalikes }) => {
  const profile = (name = specialist.gameName, tag = specialist.tagLine) => ({
    summoner_basic_info_dict: { puu_id: puuid, riot_id_name: name, riot_id_tag_line: tag }
  })
  const emptyPage = { match_id_list: [], match_json_list: [] }
  const row = (name: string, tag = specialist.tagLine) => ({
    ...meta,
    participants: [
      {
        summoner: { puuid, game_name: name, tagline: tag },
        champion_id: specialist.championId,
        team_key: 'BLUE',
        position: 'MID',
        items: [3173],
        spells: [12, 4],
        stats,
        rune: { primary_page_id: 8300, primary_rune_id: 8369, secondary_page_id: 8000 }
      }
    ]
  })

  it('is the account the registry names', () => {
    expect(`${specialist.gameName}#${specialist.tagLine}`).toBe(label)
  })

  it('is asked for on DEEPLOL by an address that carries the name percent-encoded', async () => {
    testIdentity()
    const urls: string[] = []
    const loader = new DeeplolLoader(
      async (url) => {
        urls.push(url)
        return Response.json(new URL(url).pathname === '/summoner/summoner' ? profile() : emptyPage)
      },
      server(),
      specialist
    )
    await loader.page(20)
    expect(urls[0]).toBe(
      `https://b2c-api-cdn.deeplol.gg/summoner/summoner?riot_id_name=${encodedName}&riot_id_tag_line=${encodedTag}&platform_id=KR`
    )
    // No raw space and no character outside ASCII reaches an address.
    expect(urls.every((url) => /^[\x21-\x7e]+$/.test(url))).toBe(true)
    const asked = new URL(urls[0]).searchParams
    expect([asked.get('riot_id_name'), asked.get('riot_id_tag_line')]).toEqual([
      specialist.gameName,
      specialist.tagLine
    ])
  })

  it('refuses a DEEPLOL profile under a name or tag that only looks the same', async () => {
    testIdentity()
    const answers = [
      ...lookalikes.map((name) => profile(name)),
      profile(specialist.gameName, specialist.tagLine + ' '),
      profile(specialist.gameName, specialist.tagLine.toLowerCase() + '1')
    ]
    for (const answer of answers) {
      const loader = new DeeplolLoader(async () => Response.json(answer), server(), specialist)
      await expect(loader.page(20)).rejects.toThrow()
    }
    // The exact name alone is not enough either: the account behind it has to be the pinned one.
    vi.restoreAllMocks()
    const loader = new DeeplolLoader(async () => Response.json(profile()), server(), specialist)
    await expect(loader.page(20)).rejects.toThrow(SourceError)
  })

  it('is asked for on OP.GG by its name as written, and only rows that repeat it exactly count', async () => {
    testIdentity()
    const asked: Record<string, unknown>[] = []
    const bodies: string[] = []
    const loader = new OpggLoader(
      async (_url, init) => {
        bodies.push(String(init.body))
        const { method, id, params } = JSON.parse(String(init.body))
        const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
        if (method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
        if (method === 'notifications/initialized') return new Response(null, { status: 202 })
        asked.push(params.arguments)
        const list = { data: { game_history: [row(specialist.gameName)] } }
        return reply({ content: [{ type: 'text', text: JSON.stringify(list) }] })
      },
      server(),
      '1.0',
      specialist
    )
    const history = await loader.history()
    expect(history).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      game_name: specialist.gameName,
      tag_line: specialist.tagLine,
      region: 'KR'
    })
    // The message is JSON: the name travels as text, whatever characters it has.
    expect(JSON.parse(bodies.at(-1)!).params.arguments.game_name).toBe(specialist.gameName)
    await loader.game(history[0]).catch(() => null)
    expect(asked[1]).toMatchObject({ focus_riot_id: label })

    for (const name of lookalikes)
      expect(() => readOpggHistory({ data: { game_history: [row(name)] } }, specialist)).toThrow(
        SourceError
      )
    // A row under another name among rows under the right one is left out, not taken along.
    const stranger = {
      ...row(lookalikes[0]),
      id: 'other=',
      created_at: '2026-12-12T03:20:33+09:00'
    }
    const mixed = { data: { game_history: [row(specialist.gameName), stranger] } }
    expect(readOpggHistory(mixed, specialist)).toHaveLength(1)
    // And the right name does not vouch for another account.
    vi.restoreAllMocks()
    expect(() =>
      readOpggHistory({ data: { game_history: [row(specialist.gameName)] } }, specialist)
    ).toThrow(SourceError)
  })
})
