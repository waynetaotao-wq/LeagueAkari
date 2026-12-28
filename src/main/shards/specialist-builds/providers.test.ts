import { SPECIALISTS, type Specialist, specialistFor } from '@shared/shards/specialist-builds'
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
  vi.useRealTimers()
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

    it('takes the pinned account under whatever name or tag it answers with, on each source', async () => {
      testIdentity()
      // The pinned account, renamed: it is the same account, and it goes by what the source
      // calls it.
      for (const [name, tag] of [
        ['Renamed', specialist.tagLine],
        [specialist.gameName, 'other']
      ]) {
        const fetch = vi.fn(async (url: string) =>
          Response.json(
            new URL(url).pathname === '/summoner/summoner'
              ? profile(name, tag)
              : { match_id_list: [], match_json_list: [] }
          )
        )
        const loader = new DeeplolLoader(fetch, server(), specialist)
        // Before anything was asked, nothing is known and nothing was answered.
        expect(loader.id).toBeUndefined()
        expect(loader.answers()).toEqual({ refused: [], complete: false })
        await expect(loader.page(20)).resolves.toMatchObject({ games: [], count: 0 })
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(loader.id).toBe(puuid)
        expect(loader.answers()).toEqual({
          confirmed: { gameName: name, tagLine: tag },
          refused: [],
          complete: true
        })
        expect(loader.missing).toBe(false)
      }
      const renamed = {
        ...listed,
        participants: [{ ...self, summoner: { ...self.summoner, game_name: 'Renamed' } }]
      }
      expect(readOpggHistory({ data: { game_history: [renamed] } }, specialist)).toHaveLength(1)
      // A row that carries no Riot ID at all counts the same way: by its identifier.
      const bare = { ...listed, participants: [{ ...self, summoner: { puuid } }] }
      expect(readOpggHistory({ data: { game_history: [bare] } }, specialist)).toHaveLength(1)
    })

    it('keeps the games the account played under an earlier Riot ID, and notes the one on its newest record', async () => {
      testIdentity()
      const newer = fixture()
      const older = fixture()
      const earlier = {
        match_id: 'KR_7654321',
        match_creation_time: ref.match_creation_time - 9000
      }
      older.basic.match_id = earlier.match_id
      older.basic.creation_timestamp = earlier.match_creation_time + 0.2
      Object.assign(older.player, { riot_id_name: 'Before', riot_id_tag_line: 'old' })
      // Read by itself, a game under the earlier name is his game: the seat carries his identifier.
      expect(readDeepGame(older.raw, earlier, puuid, specialist)).toMatchObject({
        startedAt: earlier.match_creation_time,
        opponentId: 13
      })
      const loader = new DeeplolLoader(
        async (url) =>
          Response.json(
            new URL(url).pathname === '/summoner/summoner'
              ? profile()
              : // The older record comes first: what counts is the time of the game, not the order.
                { match_id_list: [earlier, ref], match_json_list: [older.raw, newer.raw] }
          ),
        server(),
        specialist
      )
      expect(loader.newest).toBeUndefined()
      const page = await loader.page(0)
      expect(page.games.map((game) => game.startedAt).sort()).toEqual(
        [earlier.match_creation_time, ref.match_creation_time].sort()
      )
      expect(loader.newest).toEqual({
        gameName: specialist.gameName,
        tagLine: specialist.tagLine,
        at: ref.match_creation_time
      })
      // A record that claims a time far in the future says nothing about the name.
      const future = fixture()
      const ahead = { match_id: 'KR_5555555', match_creation_time: 4102444800 }
      future.basic.match_id = ahead.match_id
      future.basic.creation_timestamp = ahead.match_creation_time
      Object.assign(future.player, { riot_id_name: 'Never', riot_id_tag_line: 'was' })
      const second = new DeeplolLoader(
        async (url) =>
          Response.json(
            new URL(url).pathname === '/summoner/summoner'
              ? profile()
              : { match_id_list: [ahead, earlier], match_json_list: [future.raw, older.raw] }
          ),
        server(),
        specialist
      )
      await second.page(0)
      expect(second.newest).toEqual({
        gameName: 'Before',
        tagLine: 'old',
        at: earlier.match_creation_time
      })
    })

    it('goes on by the identifier it remembers once no Riot ID it knows leads to the account, and asks for the Riot ID its newest record carries', async () => {
      testIdentity()
      const renamed = fixture()
      Object.assign(renamed.player, { riot_id_name: 'After', riot_id_tag_line: 'new' })
      const urls: URL[] = []
      const profiles = new Map<string, () => Response>()
      const make = () =>
        new DeeplolLoader(
          async (url) => {
            const target = new URL(url)
            urls.push(target)
            // The Riot ID of the registry is nobody's any more.
            if (target.pathname === '/summoner/summoner')
              return (
                profiles.get(target.searchParams.get('riot_id_name')!) ??
                (() => new Response(null, { status: 404 }))
              )()
            return Response.json({ match_id_list: [ref], match_json_list: [renamed.raw] })
          },
          server(),
          specialist,
          { id: puuid }
        )
      const lookups = () =>
        urls
          .filter((url) => url.pathname === '/summoner/summoner')
          .map((url) => url.searchParams.get('riot_id_name'))
      let loader = make()
      const page = await loader.page(0)
      expect(page.games.map((game) => game.opponentId)).toEqual([13])
      // One question by name, then the history by the identifier.
      expect(urls.map((url) => url.pathname)).toEqual(['/summoner/summoner', '/match/matches'])
      expect(urls[1].searchParams.get('puu_id')).toBe(puuid)
      expect(loader.missing).toBe(false)
      expect(loader.id).toBe(puuid)
      // Nothing answered by name: the source knew nobody under the registry's Riot ID. The
      // newest record carries another one.
      const refusedRegistry = {
        gameName: specialist.gameName,
        tagLine: specialist.tagLine,
        taken: false
      }
      expect(loader.answers()).toEqual({ refused: [refusedRegistry], complete: true })
      expect(loader.newest).toEqual({
        gameName: 'After',
        tagLine: 'new',
        at: ref.match_creation_time
      })
      // That one is asked for: what a record carries is the account's name only if the account
      // answers to it. Here the source does not know it (yet).
      await loader.settle()
      expect(lookups()).toEqual([specialist.gameName, 'After'])
      expect(loader.answers()).toEqual({
        refused: [refusedRegistry, { gameName: 'After', tagLine: 'new', taken: false }],
        complete: true
      })
      // Older pages ask nothing by name.
      await loader.page(20)
      await loader.settle()
      expect(lookups()).toHaveLength(2)

      // The account answers to it: that is its name.
      urls.length = 0
      profiles.set('After', () => Response.json(profile('After', 'new')))
      loader = make()
      await loader.page(0)
      await loader.settle()
      expect(lookups()).toEqual([specialist.gameName, 'After'])
      expect(loader.answers()).toEqual({
        confirmed: { gameName: 'After', tagLine: 'new' },
        refused: [refusedRegistry],
        complete: true
      })
    })

    it('asks for the Riot IDs it knows from the newest evidence to the registry’s, and stops at the first that is the account', async () => {
      testIdentity()
      const asked: string[] = []
      const answers = new Map<string, () => Response>()
      const make = (known: ConstructorParameters<typeof DeeplolLoader>[3]) =>
        new DeeplolLoader(
          async (url) => {
            const target = new URL(url)
            if (target.pathname !== '/summoner/summoner')
              return Response.json({ match_id_list: [], match_json_list: [] })
            const name = target.searchParams.get('riot_id_name')!
            asked.push(`${name}#${target.searchParams.get('riot_id_tag_line')}`)
            return (answers.get(name) ?? (() => new Response(null, { status: 404 })))()
          },
          server(),
          specialist,
          known
        )
      // A game was played under the one (200) after the other first answered (100).
      const known = {
        confirmed: { gameName: 'Older', tagLine: 'one', since: 100, at: 900 },
        seen: { gameName: 'Newer', tagLine: 'two', at: 200 }
      }
      const registry = `${specialist.gameName}#${specialist.tagLine}`
      const nobody = (id: string) => ({
        gameName: id.split('#')[0],
        tagLine: id.split('#')[1],
        taken: false
      })
      // Nobody answers to any of them, and nothing else is remembered: the account is lost.
      let loader = make(known)
      await expect(loader.page(20)).rejects.toThrow(SourceError)
      expect(asked).toEqual(['Newer#two', 'Older#one', registry])
      expect(loader.missing).toBe(true)
      expect(loader.id).toBeUndefined()
      // Nothing was found. What is reported is that nobody goes by any of the three.
      expect(loader.answers()).toEqual({
        refused: ['Newer#two', 'Older#one', registry].map(nobody),
        complete: true
      })
      // Somebody else holds the newest one now. The next one is still the account.
      asked.length = 0
      answers.set('Newer', () =>
        Response.json({
          summoner_basic_info_dict: {
            puu_id: 'somebody-else',
            riot_id_name: 'Newer',
            riot_id_tag_line: 'two'
          }
        })
      )
      answers.set('Older', () => Response.json(profile('Older', 'one')))
      loader = make(known)
      await loader.page(20)
      expect(asked).toEqual(['Newer#two', 'Older#one'])
      expect(loader.id).toBe(puuid)
      expect(loader.answers()).toEqual({
        confirmed: { gameName: 'Older', tagLine: 'one' },
        refused: [{ gameName: 'Newer', tagLine: 'two', taken: true }],
        complete: true
      })
      // A source that is down is not a source that knows nobody: the account is not lost, and
      // its answers are not all there.
      asked.length = 0
      answers.set('Newer', () => new Response(null, { status: 500 }))
      answers.delete('Older')
      loader = make(known)
      await expect(loader.page(20)).rejects.toThrow()
      expect(asked).toEqual(['Newer#two', 'Older#one', registry])
      expect(loader.missing).toBe(false)
      expect(loader.answers()).toEqual({
        refused: ['Older#one', registry].map(nobody),
        complete: false
      })
      // Told to slow down: no further Riot ID is asked for, and nothing follows from the rest.
      asked.length = 0
      answers.set('Newer', () => new Response(null, { status: 429 }))
      loader = make(known)
      await expect(loader.page(20)).rejects.toMatchObject({ limited: true })
      expect(asked).toEqual(['Newer#two'])
      expect(loader.answers()).toEqual({ refused: [], complete: false })
      // An identifier that is not the pinned account's is no way to the account.
      asked.length = 0
      answers.clear()
      loader = make({ id: 'somebody-else' })
      await expect(loader.page(20)).rejects.toThrow(SourceError)
      expect(asked).toEqual([registry])
      expect(loader.missing).toBe(true)
      expect(loader.id).toBeUndefined()
    })

    it('takes the name on a record from the one seat that carries the account’s identifier, and from no record in which two seats do', async () => {
      testIdentity()
      const serve = (raw: unknown) => async (url: string) =>
        Response.json(
          new URL(url).pathname === '/summoner/summoner'
            ? profile()
            : { match_id_list: [ref], match_json_list: [raw] }
        )
      // Every seat carries a Riot ID, as real records do, and the account's seat is not the first.
      const named = () => {
        const f = fixture()
        f.seats.forEach((seat, i) =>
          Object.assign(seat, { riot_id_name: `Player${i}`, riot_id_tag_line: 'KR1' })
        )
        Object.assign(f.player, { riot_id_name: 'Mine', riot_id_tag_line: 'me' })
        f.seats.push(f.seats.shift()!)
        return f
      }
      const loader = new DeeplolLoader(serve(named().raw), server(), specialist)
      expect((await loader.page(0)).games).toHaveLength(1)
      expect(loader.newest).toEqual({
        gameName: 'Mine',
        tagLine: 'me',
        at: ref.match_creation_time
      })
      // A second seat claims the identifier, and comes first. The game reader refuses such a
      // record, and no name is learnt from it either: not the planted one, not the real one.
      const planted = named()
      Object.assign(planted.seats[0], {
        puu_id: puuid,
        riot_id_name: 'Planted',
        riot_id_tag_line: 'x1'
      })
      const second = new DeeplolLoader(serve(planted.raw), server(), specialist)
      expect((await second.page(0)).games).toEqual([])
      expect(second.newest).toBeUndefined()
    })

    it('asks for the Riot ID on the newest record too when another one answered, and goes by it if the account answers to it as well', async () => {
      testIdentity()
      const renamed = fixture()
      Object.assign(renamed.player, { riot_id_name: 'After', riot_id_tag_line: 'new' })
      const asked: string[] = []
      const answers = new Map<string, () => Response>()
      const make = (signal = server()) =>
        new DeeplolLoader(
          async (url) => {
            const target = new URL(url)
            if (target.pathname !== '/summoner/summoner')
              return Response.json({ match_id_list: [ref], match_json_list: [renamed.raw] })
            const name = target.searchParams.get('riot_id_name')!
            asked.push(name)
            return (answers.get(name) ?? (() => new Response(null, { status: 404 })))()
          },
          signal,
          specialist
        )
      const registry = { gameName: specialist.gameName, tagLine: specialist.tagLine }
      // The source still answers to the registry's Riot ID, and it answers to the new one too.
      answers.set(specialist.gameName, () => Response.json(profile()))
      answers.set('After', () => Response.json(profile('After', 'new')))
      let loader = make()
      // Before the newest page there is nothing to settle.
      await loader.settle()
      await loader.page(0)
      expect(loader.answers().confirmed).toEqual(registry)
      await loader.settle()
      expect(asked).toEqual([specialist.gameName, 'After'])
      expect(loader.answers()).toEqual({
        confirmed: { gameName: 'After', tagLine: 'new' },
        refused: [],
        complete: true
      })
      // Settled: nothing more is asked.
      await loader.settle()
      expect(asked).toHaveLength(2)

      // The source does not know the record's Riot ID (yet): the one that answered stays, and
      // the other is reported as unknown there, not as somebody else's.
      asked.length = 0
      answers.delete('After')
      loader = make()
      await loader.page(0)
      await loader.settle()
      expect(asked).toEqual([specialist.gameName, 'After'])
      expect(loader.answers()).toEqual({
        confirmed: registry,
        refused: [{ gameName: 'After', tagLine: 'new', taken: false }],
        complete: true
      })
      // Asked once in a reading, however often it is settled.
      await loader.settle()
      expect(asked).toHaveLength(2)

      // Somebody else answers to it.
      answers.set('After', () =>
        Response.json({
          summoner_basic_info_dict: {
            puu_id: 'somebody-else',
            riot_id_name: 'After',
            riot_id_tag_line: 'new'
          }
        })
      )
      loader = make()
      await loader.page(0)
      await loader.settle()
      expect(loader.answers()).toEqual({
        confirmed: registry,
        refused: [{ gameName: 'After', tagLine: 'new', taken: true }],
        complete: true
      })

      // Told to slow down: that is passed on, and the answers are not all there. A source that
      // fails otherwise is not passed on, but its answers are not all there either.
      answers.set('After', () => new Response(null, { status: 429 }))
      loader = make()
      await loader.page(0)
      await expect(loader.settle()).rejects.toMatchObject({ limited: true })
      expect(loader.answers()).toEqual({ confirmed: registry, refused: [], complete: false })
      answers.set('After', () => new Response(null, { status: 500 }))
      loader = make()
      await loader.page(0)
      await expect(loader.settle()).resolves.toBeUndefined()
      expect(loader.answers()).toEqual({ confirmed: registry, refused: [], complete: false })

      // A reading that was ended asks nothing more.
      asked.length = 0
      const ended = new AbortController()
      loader = make(ended.signal)
      await loader.page(0)
      ended.abort()
      await loader.settle()
      expect(asked).toEqual([specialist.gameName])

      // The record carries the Riot ID that answered: nothing to settle.
      asked.length = 0
      Object.assign(renamed.player, {
        riot_id_name: specialist.gameName,
        riot_id_tag_line: specialist.tagLine
      })
      loader = make()
      await loader.page(0)
      await loader.settle()
      expect(asked).toEqual([specialist.gameName])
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
        'a game he left',
        (f: ReturnType<typeof fixture>) => {
          f.player.is_runaway = true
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
      // `mine`: the seat that carries the account's identifier.
      const seat = (team_key: string, champion_id: number, position: string, mine = false) => ({
        team_key,
        champion_id,
        position,
        summoner: { puuid: mine ? puuid : `other-${team_key}-${champion_id}` }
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
      // No seat carries his identifier, or two do: nobody is taken for him.
      teams[0].participants[0].champion_id = own
      expect(readOpggGame(detail, entry, specialist)).not.toBeNull()
      teams[0].participants[0].summoner.puuid = 'somebody-else'
      expect(readOpggGame(detail, entry, specialist)).toBeNull()
      teams[0].participants[0].summoner.puuid = puuid
      teams[1].participants[4].summoner.puuid = puuid
      expect(readOpggGame(detail, entry, specialist)).toBeNull()
    })

    it('negotiates the public protocol, asks for this account, filters to its champion in a known position and refuses to guess absent build fields', async () => {
      testIdentity()
      const teams = ['BLUE', 'RED'].map((key, i) => ({
        key,
        participants: [0, 1, 2, 3, 4].map((j) => ({
          team_key: key,
          summoner: { puuid: i === 0 && j === 0 ? puuid : `other-${i}-${j}` },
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
      // The list is asked for by the Riot ID of the registry and no other. The game is asked for
      // by its own id: that request names no Riot ID at all, and his seat is found by identifier.
      expect(asked[0]).toMatchObject({
        game_name: specialist.gameName,
        tag_line: specialist.tagLine
      })
      expect(asked[1]).toMatchObject({ game_id: meta.id, created_at: meta.created_at })
      expect(Object.keys(asked[1]).sort()).toEqual(
        ['client_app', 'created_at', 'desired_output_fields', 'game_id', 'region'].sort()
      )
      expect(JSON.stringify(asked[1])).not.toContain(specialist.gameName)
      expect(asked[1].desired_output_fields).toContain(
        'data.game_detail.teams[].participants[].summoner.{puuid}'
      )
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

  it('tells "the source knows nobody under that" apart from every other refusal', async () => {
    const refusal = (message: unknown) =>
      JSON.stringify({ jsonrpc: '2.0', id: 4, error: { code: -32600, message } })
    const thrown = (body: string) => {
      try {
        readRpcResult(body, 4)
      } catch (error) {
        return error
      }
      return null
    }
    // OP.GG's own answer for a Riot ID nobody holds, as text or inside an event stream.
    for (const body of [
      refusal('Summoner not found'),
      `event: message\ndata: ${refusal('summoner NOT FOUND in KR')}\n\n`
    ])
      expect(thrown(body)).toMatchObject({ unknown: true, limited: false, status: undefined })
    // Any other refusal, a refusal without a text, and one meant for another request.
    for (const body of [
      refusal('Internal error'),
      refusal('notfound'),
      // Something else that was not found: not an answer about a Riot ID.
      refusal('Method not found'),
      refusal('Tool lol_list_summoner_matches not found'),
      refusal(404),
      refusal(undefined),
      JSON.stringify({ jsonrpc: '2.0', id: 5, error: { code: 1, message: 'Summoner not found' } })
    ]) {
      expect(thrown(body)).toBeInstanceOf(SourceError)
      expect(thrown(body)).toMatchObject({ unknown: false })
    }
    // Over HTTP only 404 says so.
    for (const [status, unknown] of [
      [404, true],
      [400, false],
      [403, false],
      [422, false],
      [500, false],
      [503, false]
    ] as const)
      await expect(
        request(async () => new Response('gone', { status }), 'https://example.invalid', server())
      ).rejects.toMatchObject({ unknown, status, limited: false })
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

  it('is the account on DEEPLOL by its identifier alone: a look-alike name with it is noted as written, the exact name without it is refused', async () => {
    testIdentity()
    const answers = [
      ...lookalikes.map((name) => profile(name)),
      profile(specialist.gameName, specialist.tagLine + ' '),
      profile(specialist.gameName, specialist.tagLine.toLowerCase() + '1')
    ]
    const serve = (answer: unknown) => async (url: string) =>
      Response.json(new URL(url).pathname === '/summoner/summoner' ? answer : emptyPage)
    for (const answer of answers) {
      const loader = new DeeplolLoader(serve(answer), server(), specialist)
      await loader.page(20)
      // What the source calls the account is kept character for character, never tidied up.
      const { riot_id_name, riot_id_tag_line } = answer.summoner_basic_info_dict
      expect(loader.answers().confirmed).toEqual({
        gameName: riot_id_name,
        tagLine: riot_id_tag_line
      })
    }
    // The exact name is not enough: the account behind it has to be the pinned one.
    vi.restoreAllMocks()
    const loader = new DeeplolLoader(serve(profile()), server(), specialist)
    await expect(loader.page(20)).rejects.toThrow(SourceError)
    expect(loader.id).toBeUndefined()
    expect(loader.answers()).toEqual({
      refused: [{ gameName: specialist.gameName, tagLine: specialist.tagLine, taken: true }],
      complete: true
    })
    expect(loader.missing).toBe(true)
  })

  it('is asked for on OP.GG by its name as written, and a row counts by its identifier, whatever name stands next to it', async () => {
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
    // One game is asked for by its own id: no Riot ID travels with that request.
    await loader.game(history[0]).catch(() => null)
    expect(asked[1]).toMatchObject({ game_id: meta.id })
    expect(JSON.stringify(asked[1])).not.toContain(specialist.gameName)

    // The same account under a name that only looks the same is the same account.
    for (const name of lookalikes)
      expect(readOpggHistory({ data: { game_history: [row(name)] } }, specialist)).toHaveLength(1)
    const renamed = {
      ...row(lookalikes[0]),
      id: 'other=',
      created_at: '2026-12-12T03:20:33+09:00'
    }
    const mixed = { data: { game_history: [row(specialist.gameName), renamed] } }
    expect(readOpggHistory(mixed, specialist)).toHaveLength(2)
    // A row of another account refuses the whole list, under whatever name it comes.
    const stranger = structuredClone(renamed)
    stranger.participants[0].summoner.puuid = 'somebody-else'
    for (const name of [lookalikes[0], specialist.gameName]) {
      stranger.participants[0].summoner.game_name = name
      expect(() =>
        readOpggHistory(
          { data: { game_history: [row(specialist.gameName), stranger] } },
          specialist
        )
      ).toThrow(SourceError)
    }
    // And the right name does not vouch for another account.
    vi.restoreAllMocks()
    expect(() =>
      readOpggHistory({ data: { game_history: [row(specialist.gameName)] } }, specialist)
    ).toThrow(SourceError)
  })

  it('asks OP.GG for the Riot IDs it knows in turn, and takes the first list that is the account’s', async () => {
    testIdentity()
    const asked: string[] = []
    const answers = new Map<string, (id: number) => Response>()
    const make = (known: { gameName: string; tagLine: string }[]) =>
      new OpggLoader(
        async (_url, init) => {
          const { method, id, params } = JSON.parse(String(init.body))
          const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
          if (method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
          if (method === 'notifications/initialized') return new Response(null, { status: 202 })
          const { game_name, tag_line } = params.arguments
          asked.push(`${game_name}#${tag_line}`)
          const answer = answers.get(game_name)
          if (answer) return answer(id)
          // What the source says when nobody goes by that Riot ID.
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32600, message: 'Summoner not found' }
          })
        },
        server(),
        '1.0',
        specialist,
        known
      )
    const list = (rows: unknown[]) => (id: number) =>
      Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ data: { game_history: rows } }) }]
        }
      })
    const known = [
      { gameName: 'Newer', tagLine: 'two' },
      { gameName: 'Older', tagLine: 'one' }
    ]
    // Nobody goes by the newest one any more. Somebody else took the one before it. The Riot ID
    // of the registry still lists the account.
    const stranger = row('Older', 'one')
    stranger.participants[0].summoner.puuid = 'somebody-else'
    answers.set('Older', list([stranger]))
    answers.set(specialist.gameName, list([row(specialist.gameName)]))
    expect(await make(known).history()).toHaveLength(1)
    expect(asked).toEqual(['Newer#two', 'Older#one', label])
    // The newest one lists the account: nothing else is asked for.
    asked.length = 0
    answers.set('Newer', list([row('Newer', 'two')]))
    expect(await make(known).history()).toHaveLength(1)
    expect(asked).toEqual(['Newer#two'])
    // Told to slow down: no further Riot ID is asked for.
    asked.length = 0
    answers.set('Newer', () => new Response(null, { status: 429 }))
    await expect(make(known).history()).rejects.toMatchObject({ limited: true })
    expect(asked).toEqual(['Newer#two'])
    // None of them lists the account.
    asked.length = 0
    answers.clear()
    await expect(make(known).history()).rejects.toThrow(SourceError)
    expect(asked).toEqual(['Newer#two', 'Older#one', label])
  })

  it('says that OP.GG knows nobody only when the server itself said so for every Riot ID it was asked for', async () => {
    testIdentity()
    const answers = new Map<string, (id: number) => Response>()
    const make = () =>
      new OpggLoader(
        async (_url, init) => {
          const { method, id, params } = JSON.parse(String(init.body))
          const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
          if (method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
          if (method === 'notifications/initialized') return new Response(null, { status: 202 })
          const answer = answers.get(params.arguments.game_name)
          if (answer) return answer(id)
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32600, message: 'Summoner not found' }
          })
        },
        server(),
        '1.0',
        specialist,
        [{ gameName: 'Newer', tagLine: 'two' }]
      )
    const list = (rows: unknown[]) => (id: number) =>
      Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ data: { game_history: rows } }) }]
        }
      })
    // Nobody goes by either Riot ID.
    let loader = make()
    expect(loader.missing).toBe(false)
    await expect(loader.history()).rejects.toMatchObject({ unknown: true })
    expect(loader.missing).toBe(true)
    // Somebody else goes by one of them: that is no more the account than nobody.
    const stranger = row('Newer', 'two')
    stranger.participants[0].summoner.puuid = 'somebody-else'
    answers.set('Newer', list([stranger]))
    loader = make()
    await expect(loader.history()).rejects.toThrow(SourceError)
    expect(loader.missing).toBe(true)
    // For one of them the server failed, was not there, or answered something that is not an
    // answer to the question: then nothing is known about the account.
    for (const failing of [
      () => new Response(null, { status: 500 }),
      () => new Response(null, { status: 404 }),
      (id: number) =>
        Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } }),
      // A list without a single solo queue game says nothing about whose it is.
      list([{ ...row('Newer', 'two'), game_type: 'ARAM' }]),
      list([])
    ]) {
      answers.set('Newer', failing)
      loader = make()
      await expect(loader.history()).rejects.toThrow()
      expect(loader.missing).toBe(false)
    }
    // Told to slow down: nothing further is asked, and nothing is concluded.
    answers.set('Newer', () => new Response(null, { status: 429 }))
    loader = make()
    await expect(loader.history()).rejects.toMatchObject({ limited: true })
    expect(loader.missing).toBe(false)
    // The account's own list: nothing is missing.
    answers.set('Newer', list([row('Newer', 'two')]))
    loader = make()
    expect(await loader.history()).toHaveLength(1)
    expect(loader.missing).toBe(false)
  })

  it('reports what OP.GG answered for each Riot ID, and asks for one more in the same session when told to', async () => {
    testIdentity()
    const calls: string[] = []
    const answers = new Map<string, (id: number) => Response>()
    const make = (signal = server()) =>
      new OpggLoader(
        async (_url, init) => {
          const { method, id, params } = JSON.parse(String(init.body))
          const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
          calls.push(method === 'tools/call' ? params.arguments.game_name : method)
          if (method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
          if (method === 'notifications/initialized') return new Response(null, { status: 202 })
          const answer = answers.get(params.arguments.game_name)
          if (answer) return answer(id)
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32600, message: 'Summoner not found' }
          })
        },
        signal,
        '1.0',
        specialist,
        [{ gameName: 'Newer', tagLine: 'two' }]
      )
    const list = (rows: unknown[]) => (id: number) =>
      Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ data: { game_history: rows } }) }]
        }
      })
    const registry = { gameName: specialist.gameName, tagLine: specialist.tagLine }
    const newer = { gameName: 'Newer', tagLine: 'two' }
    const record = { gameName: 'Record', tagLine: 'r1' }
    const handshake = ['initialize', 'notifications/initialized']

    // Before anything was asked nothing was answered.
    let loader = make()
    expect(loader.answers()).toEqual({ refused: [], complete: false })
    // Somebody else goes by the first Riot ID (whatever that person played: none of the rows is
    // a solo queue game), nobody by the registry's.
    const stranger = { ...row('Newer', 'two'), game_type: 'ARAM', game_map: 'HOWLING_ABYSS' }
    stranger.participants[0].summoner.puuid = 'somebody-else'
    answers.set('Newer', list([stranger]))
    await expect(loader.history()).rejects.toMatchObject({ unknown: true, taken: true })
    expect(loader.answers()).toEqual({
      refused: [
        { ...newer, taken: true },
        { ...registry, taken: false }
      ],
      complete: true
    })
    expect(loader.missing).toBe(true)
    // One more Riot ID, the one the other source's newest record carries: asked in the same
    // session, without a second handshake, and it is the account's.
    answers.set('Record', list([row('Record', 'r1')]))
    expect(await loader.retry(record)).toHaveLength(1)
    expect(calls).toEqual([...handshake, 'Newer', specialist.gameName, 'Record'])
    expect(loader.answers()).toEqual({
      confirmed: record,
      refused: [
        { ...newer, taken: true },
        { ...registry, taken: false }
      ],
      complete: true
    })
    expect(loader.missing).toBe(false)
    // Nothing more is asked once a Riot ID was the account's, or for one that was asked already.
    await expect(loader.retry({ gameName: 'Else', tagLine: 'e1' })).rejects.toThrow(SourceError)
    expect(calls).toHaveLength(5)
    calls.length = 0
    answers.delete('Record')
    loader = make()
    await expect(loader.history()).rejects.toThrow(SourceError)
    await expect(loader.retry(newer)).rejects.toThrow(SourceError)
    await expect(loader.retry(registry)).rejects.toThrow(SourceError)
    expect(calls).toEqual([...handshake, 'Newer', specialist.gameName])
    // The one more is nobody's too.
    await expect(loader.retry(record)).rejects.toMatchObject({ unknown: true })
    expect(loader.answers().refused).toHaveLength(3)
    expect(loader.missing).toBe(true)

    // A list that confirms: nothing was refused after it, and the answers are all there.
    answers.set('Newer', list([row('Newer', 'two')]))
    loader = make()
    await loader.history()
    expect(loader.answers()).toEqual({ confirmed: newer, refused: [], complete: true })
    // A source that fails for one Riot ID has not answered for all of them.
    answers.set('Newer', () => new Response(null, { status: 500 }))
    loader = make()
    await expect(loader.history()).rejects.toThrow()
    expect(loader.answers()).toEqual({ refused: [{ ...registry, taken: false }], complete: false })
    // Nor has one that could not be reached at all.
    loader = new OpggLoader(
      async () => new Response(null, { status: 503 }),
      server(),
      '1.0',
      specialist
    )
    await expect(loader.history()).rejects.toThrow()
    expect(loader.answers()).toEqual({ refused: [], complete: false })
    expect(loader.missing).toBe(false)
    // An answer that arrives for a reading that was ended meanwhile is no answer.
    answers.delete('Newer')
    const ended = new AbortController()
    loader = make(ended.signal)
    ended.abort()
    await expect(loader.history()).rejects.toThrow()
    expect(loader.answers()).toEqual({ refused: [], complete: false })
  })
})
