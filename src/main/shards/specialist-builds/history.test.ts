import type { SpecialistCatalogue, SpecialistGame } from '@shared/shards/specialist-builds'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadCatalogue, verifyRuneRows } from './catalogue-loader'
import { DeeplolLoader } from './deeplol-loader'
import { type HistoryCache, HistoryCacheLoader } from './history-cache'
import { SpecialistHistoryController } from './history-controller'
import { loadLatest, mergeGames } from './history-loader'
import { type OpggEntry, OpggLoader } from './opgg-loader'
import { gameSchema, recentGames } from './records'
import { SourceError } from './transport'
import { offlineLabels, verifiedHistory } from './verified-history'

const now = Date.parse('2026-12-12T22:00:00Z')
const base = verifiedHistory(now)!
const game = base.games.find((g) => g.startedAt === 1797097531)!
const {
  startedAt,
  duration,
  lane,
  side,
  won,
  kills,
  deaths,
  assists,
  spells,
  finalItems,
  primaryStyle,
  secondaryStyle,
  keystone
} = game
const entry: OpggEntry = {
  gameId: 'example',
  endedAt: '2026-12-13T03:20:33+09:00',
  summary: {
    startedAt,
    duration,
    lane,
    side,
    won,
    kills,
    deaths,
    assists,
    spells,
    finalItems,
    primaryStyle,
    secondaryStyle,
    keystone
  }
}
const opOnly: SpecialistGame = {
  ...entry.summary,
  opponentId: 13,
  source: 'opgg',
  patch: null,
  purchases: null,
  skills: null,
  runes: null
}
const deep: SpecialistGame = { ...game, source: 'deeplol' }
const catalogue: SpecialistCatalogue = {
  patch: '16.24.1',
  recentPatches: ['16.24', '16.23'],
  updatedAt: now,
  champions: {},
  items: {},
  perks: {},
  spells: {},
  largeItems: [],
  boots: [],
  styles: { 8300: [[8369], [8321], [8313], [8347]], 8000: [[8010], [8009], [9105, 9104], [8017]] }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('verified history and cross-source matching', () => {
  it('restores the dated starter set with valid event order and never serves expired or future games', () => {
    expect(base.games).toHaveLength(117)
    expect(new Set(base.games.map((g) => g.opponentId)).size).toBe(49)
    expect(base.games.every((g) => g.runes && g.purchases && gameSchema.safeParse(g).success)).toBe(
      true
    )
    expect(game.purchases?.filter((e) => e.minute === 35).map((e) => [e.action, e.itemId])).toEqual(
      [
        ['sell', 6697],
        ['buy', 6676],
        ['buy', 2140],
        ['sell', 3171],
        ['buy', 3111]
      ]
    )
    expect(verifiedHistory(now + 91 * 86400000)).toBeNull()
    expect(verifiedHistory(now - 86400000)).toBeNull()
    expect(recentGames([{ ...game, startedAt: now / 1000 + 100 }, game, game], now)).toEqual([game])
  })

  it('reads the bundled games as mid games and reads the source again for the other lanes', () => {
    expect(base.games.every((g) => g.lane === 'middle')).toBe(true)
    // The sample was filtered to mid: its page index cannot stand for a complete reading.
    expect(base).toMatchObject({ version: 2, checked: [], nextPage: 1 })
  })

  it('never joins two records that disagree on the lane he played', async () => {
    const top: SpecialistGame = { ...deep, lane: 'top', opponentId: 86 }
    expect(mergeGames([opOnly], [{ ...deep, lane: 'top' }], now)).toEqual([opOnly])
    expect(mergeGames([game], [top], now)).toEqual([game])
    const page = { games: [top], checked: [startedAt], count: 1, incomplete: false }
    const result = await loadLatest(
      {
        opgg: { history: async () => [entry], game: vi.fn(async () => opOnly) },
        deep: { page: async () => page }
      },
      [],
      [],
      now
    )
    // OP.GG calls the same game a mid game. Neither lane opponent is proven.
    expect(result).toMatchObject({ partial: true, conflicts: [startedAt] })
    expect(result.checked).not.toContain(startedAt)
    expect(result.games.every((g) => g.source !== 'both')).toBe(true)
    const agreed = await loadLatest(
      {
        opgg: {
          history: async () => [{ ...entry, summary: { ...entry.summary, lane: 'top' as const } }],
          game: vi.fn()
        },
        deep: { page: async () => page }
      },
      [],
      [],
      now
    )
    expect(agreed.games).toEqual([{ ...top, source: 'both' }])
    expect(agreed.conflicts).toEqual([])
  })

  it('keeps Chinese labels available before the first successful online lookup', () => {
    const c = offlineLabels!
    for (const g of base.games) {
      expect(c.champions[g.opponentId]).toBeTruthy()
      for (const id of [...g.finalItems, ...g.purchases!.map((p) => p.itemId)])
        expect(c.items[id]).toBeTruthy()
      for (const id of [
        ...g.runes!.primary,
        ...g.runes!.secondary,
        g.primaryStyle,
        g.secondaryStyle
      ])
        expect(c.perks[id]).toBeTruthy()
      for (const id of g.spells) expect(c.spells[id]).toBeTruthy()
      expect(verifyRuneRows(g, c).runes).toEqual(g.runes)
    }
    expect(c.champions[13]).toBe('瑞兹')
    expect(c.largeItems).toContain(6699)
    expect(c.boots).toContain(3158)
  })

  it('upgrades the previous release cache with a deduplicated patch list without downloading all labels again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const fetch = vi.fn(
      async () => new Response(JSON.stringify(['16.24.1', '16.23.2', '16.23.1', '16.22.1']))
    )
    const updated = await loadCatalogue(fetch, new AbortController().signal, {
      ...catalogue,
      recentPatches: undefined
    })
    expect(updated.recentPatches).toEqual(['16.24', '16.23', '16.22'])
    await loadCatalogue(fetch, new AbortController().signal, updated)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('checks primary and secondary slot placement against the matching patch', () => {
    expect(verifyRuneRows(game, catalogue)).toEqual(game)
    const malformed = { ...game, runes: { ...game.runes!, secondary: [9105, 9104] } }
    expect(verifyRuneRows(malformed, catalogue).runes).toBeNull()
    expect(
      verifyRuneRows(
        { ...game, runes: { ...game.runes!, primary: [8369, 8313, 8321, 8347] } },
        catalogue
      ).runes
    ).toBeNull()
    expect(verifyRuneRows(malformed, { ...catalogue, patch: '16.25.1' })).toBe(malformed)
  })

  it('joins a unique rounded timestamp only after comparing score, spells, final slots and rune trees', async () => {
    const detail = vi.fn(async () => opOnly)
    const earlier = {
      ...entry,
      summary: { ...entry.summary, duration: duration + 1, startedAt: startedAt - 1 }
    }
    const page = { games: [deep], checked: [startedAt], count: 1, incomplete: false }
    const result = await loadLatest(
      { opgg: { history: async () => [earlier], game: detail }, deep: { page: async () => page } },
      [],
      [],
      now
    )
    expect(result.games).toEqual([game])
    expect(detail).not.toHaveBeenCalled()
    const conflict = { ...deep, spells: [4, 12] }
    const mismatch = await loadLatest(
      {
        opgg: { history: async () => [entry], game: detail },
        deep: { page: async () => ({ ...page, games: [conflict] }) }
      },
      [],
      [],
      now
    )
    expect(mismatch.games).toEqual([opOnly])
    expect(mismatch.partial).toBe(true)
    expect(mismatch.checked).not.toContain(startedAt)
    expect(mergeGames([opOnly], [{ ...deep, opponentId: 105 }], now)).toEqual([opOnly])
    expect(mergeGames([opOnly], [{ ...deep, kills: 0 }], now)).toEqual([opOnly])
    expect(mergeGames([opOnly], [deep], now)).toEqual([game])
    expect(mergeGames([game], [opOnly], now)).toEqual([game])
  })

  it('retries corrected games without restoring stale cross-source labels after a restart', async () => {
    const page = { games: [deep], checked: [startedAt], count: 1, incomplete: false }
    const conflict = { ...entry, summary: { ...entry.summary, deaths: deaths + 1 } }
    const result = await loadLatest(
      {
        opgg: { history: async () => [conflict], game: vi.fn() },
        deep: { page: async () => page }
      },
      [game],
      [],
      now
    )
    expect(result).toMatchObject({
      games: [deep],
      partial: true,
      checked: [],
      conflicts: [startedAt]
    })
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const controller = new SpecialistHistoryController({
      version: 'test',
      enabled: () => true,
      cache: {
        load: async () => ({
          ...base,
          games: result.games,
          checked: result.checked,
          conflicts: result.conflicts
        }),
        save: vi.fn()
      },
      notify: vi.fn(),
      warn: vi.fn(),
      fetch: vi.fn()
    })
    const restored = await controller.read(false)
    expect(restored.games.find((g) => g.startedAt === startedAt)?.source).toBe('deeplol')
    expect(restored.catalogue?.items[6699]).toBeTruthy()
    expect(restored.conflicts).toEqual([startedAt])
    expect(restored.partial).toBe(true)
    controller.dispose()
    const single = await loadLatest(
      {
        opgg: {
          history: async () => {
            throw new SourceError()
          },
          game: vi.fn()
        },
        deep: { page: async () => ({ ...page, checked: [startedAt + 1] }) }
      },
      result.games,
      result.checked,
      now,
      restored.conflicts
    )
    expect(single).toMatchObject({ conflicts: [startedAt], checked: [], partial: true })
    const summaryOnly = await loadLatest(
      {
        opgg: { history: async () => [entry], game: vi.fn() },
        deep: { page: async () => ({ ...page, games: [] }) }
      },
      single.games,
      single.checked,
      now,
      single.conflicts
    )
    expect(summaryOnly).toMatchObject({ conflicts: [startedAt], partial: true, games: [deep] })
    const corrected = await loadLatest(
      {
        opgg: { history: async () => [entry], game: vi.fn() },
        deep: { page: async () => ({ ...page, checked: [startedAt] }) }
      },
      single.games,
      single.checked,
      now,
      single.conflicts
    )
    expect(corrected).toMatchObject({
      games: [game],
      partial: false,
      checked: [startedAt],
      conflicts: []
    })
  })

  it('refreshes corrected runes even if the score and keystone are unchanged', () => {
    const changed = { ...deep, runes: { ...deep.runes!, secondary: [9104, 8017] } }
    const [updated] = mergeGames([game], [changed], now)
    expect(updated.runes).not.toEqual(game.runes)
    expect(updated).toEqual({ ...changed, source: 'both' })
    expect(mergeGames([updated], [deep], now, true)).toEqual([updated])
    expect(
      mergeGames([updated], [{ ...deep, patch: '16.23', runes: null }], now)[0].runes
    ).toBeNull()
  })

  it('upgrades a fallback to complete details in stages, and only replaces conflicting scores after both sources agree', async () => {
    const get = vi.fn(async () => opOnly)
    const run = (rows: SpecialistGame[], incoming: SpecialistGame[], summary = entry) =>
      loadLatest(
        {
          opgg: { history: async () => [summary], game: get },
          deep: {
            page: async () => ({ games: incoming, checked: [], count: 1, incomplete: false })
          }
        },
        rows,
        [],
        now
      )
    const brief = await run([], [])
    expect(brief).toMatchObject({ partial: true, games: [opOnly] })
    const runesOnly = await run(brief.games, [{ ...deep, purchases: null }])
    expect(runesOnly).toMatchObject({ partial: true, games: [{ ...game, purchases: null }] })
    const complete = await run(runesOnly.games, [{ ...deep, runes: null }])
    expect(complete.games).toEqual([game])
    const correction = { ...deep, kills: 22, purchases: null }
    const changed = await run(complete.games, [correction], {
      ...entry,
      summary: { ...entry.summary, kills: 22 }
    })
    expect(changed).toMatchObject({ partial: true, games: [{ ...correction, source: 'both' }] })
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('bounds fallback requests, does not erase cached games on outages, and signals a rate limit', async () => {
    const detail = vi.fn(async (e: OpggEntry) => ({ ...opOnly, startedAt: e.summary.startedAt }))
    const history = async () =>
      Array.from({ length: 10 }, (_, index) => ({
        ...entry,
        summary: { ...entry.summary, startedAt: startedAt - 3000 * index }
      }))
    const offline = async () => {
      throw new SourceError(true)
    }
    const fallback = await loadLatest(
      { opgg: { history, game: detail }, deep: { page: offline } },
      [],
      [],
      now
    )
    expect(fallback).toMatchObject({ limited: true, opgg: true, deeplol: false, partial: true })
    expect(detail).toHaveBeenCalledTimes(4)
    const cache = await loadLatest(
      { opgg: { history: offline, game: detail }, deep: { page: offline } },
      [game],
      [startedAt],
      now
    )
    expect(cache).toMatchObject({
      limited: true,
      opgg: false,
      deeplol: false,
      games: [game],
      checked: [startedAt]
    })
  })
})

describe('cache and lifecycle', () => {
  it('round trips a sanitized snapshot and ignores corrupt data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'akari-specialist-'))
    try {
      const path = join(dir, 'history.json')
      const loader = new HistoryCacheLoader(path)
      const data: HistoryCache = { ...base, games: [game], catalogue, conflicts: [startedAt] }
      await loader.save({
        ...data,
        games: [{ ...game, extraPlayer: 'should-not-leak' } as SpecialistGame]
      })
      expect(await loader.load(now)).toEqual(data)
      expect(await readFile(path, 'utf8')).not.toContain('should-not-leak')
      await expect(loader.save({ ...data, games: [{ ...game, duration: -1 }] })).rejects.toThrow()
      expect(await loader.load(now)).toEqual(data)
      await writeFile(path, '{broken')
      expect(await loader.load(now)).toBeNull()
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  })

  it('loads a cache written before lanes were recorded as mid games and reads the source again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'akari-specialist-'))
    try {
      const path = join(dir, 'history.json')
      const loader = new HistoryCacheLoader(path)
      const { lane: _, ...stored } = game
      await writeFile(
        path,
        JSON.stringify({
          version: 1,
          catalogue,
          games: [stored],
          checked: [startedAt],
          checkedAt: now,
          nextPage: 10
        })
      )
      // Its index skipped every game outside mid, so it cannot be resumed.
      expect(await loader.load(now)).toEqual({
        version: 2,
        catalogue,
        games: [game],
        checked: [],
        checkedAt: now,
        nextPage: 1
      })
      const top: SpecialistGame = { ...game, lane: 'top', startedAt: startedAt - 4000 }
      const current: HistoryCache = {
        version: 2,
        catalogue,
        games: [game, top],
        checked: [startedAt],
        checkedAt: now,
        nextPage: 10
      }
      await loader.save(current)
      expect(await loader.load(now)).toEqual(current)
      // A build that only knows the first format must refuse this file, not read it as mid games.
      expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(2)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  })

  it('reopens cached rune slots that fail catalogue validation so the next check can repair them', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const bad = { ...game, runes: { ...game.runes!, secondary: [9105, 9104] } }
    const cache = {
      load: async () => ({ ...base, catalogue, games: [bad], checked: [startedAt] }),
      save: vi.fn()
    }
    const controller = new SpecialistHistoryController({
      version: 'test',
      cache,
      enabled: () => true,
      notify: vi.fn(),
      warn: vi.fn(),
      fetch: vi.fn()
    })
    const page = vi
      .spyOn(DeeplolLoader.prototype, 'page')
      .mockResolvedValue({ games: [deep], count: 1, checked: [startedAt], incomplete: false })
    vi.spyOn(OpggLoader.prototype, 'history').mockResolvedValue([entry])
    const first = await controller.read(true)
    expect(first.games.find((g) => g.startedAt === startedAt)?.runes).toBeNull()
    await vi.advanceTimersByTimeAsync(5)
    expect(page).toHaveBeenCalledWith(0, [])
    expect((await controller.read(false)).games.find((g) => g.startedAt === startedAt)).toEqual(
      game
    )
    expect(cache.save).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it('sends only status for the same snapshot, but invalidates corrected, expired or disabled data', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    let enabled = true
    const controller = new SpecialistHistoryController({
      version: 'test',
      enabled: () => enabled,
      warn: vi.fn(),
      notify: vi.fn(),
      fetch: vi.fn(),
      cache: { load: async () => ({ ...base, catalogue }), save: vi.fn() }
    })
    const first = await controller.readUpdate(false, undefined)
    expect(first.snapshot?.games.length).toBe(117)
    expect((await controller.readUpdate(false, first.revision)).snapshot).toBeUndefined()
    const status = await controller.read(false)
    vi.spyOn(controller, 'read')
      .mockResolvedValueOnce({ ...status, refreshing: true })
      .mockResolvedValueOnce({
        ...status,
        games: status.games.map((row, i) => (i === 0 ? { ...row, kills: row.kills + 1 } : row))
      })
    const checking = await controller.readUpdate(false, first.revision)
    expect(checking.refreshing).toBe(true)
    expect(checking.snapshot).toBeUndefined()
    const fixed = await controller.readUpdate(false, first.revision)
    expect(fixed.snapshot?.games[0].kills).toBe(status.games[0].kills + 1)
    vi.setSystemTime(now + 91 * 86400000)
    const expired = await controller.readUpdate(false, fixed.revision)
    expect(expired.snapshot?.games).toEqual([])
    enabled = false
    const disabled = await controller.readUpdate(true, expired.revision)
    expect(disabled).toMatchObject({ unavailable: true, snapshot: { catalogue: null, games: [] } })
    controller.dispose()
  })

  it('serves cache immediately, coalesces readers, respects gates, backs off, and cancels on disposal', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    let enabled = false
    const signals: AbortSignal[] = []
    const cache = { load: vi.fn(async () => ({ ...base, catalogue })), save: vi.fn() }
    const pending: ((v: Response) => void)[] = []
    const notify = vi.fn()
    const controller = new SpecialistHistoryController({
      version: 'test',
      cache,
      enabled: () => enabled,
      notify,
      warn: vi.fn(),
      fetch: async (_, init) => {
        signals.push(init.signal!)
        return new Promise((resolve) => pending.push(resolve))
      }
    })
    controller.start()
    await vi.advanceTimersByTimeAsync(3000)
    expect((await controller.read(true)).unavailable).toBe(true)
    expect(cache.load).not.toHaveBeenCalled()
    enabled = true
    const [first, second] = await Promise.all([controller.read(true), controller.read(true)])
    expect(first.games).toEqual(second.games)
    expect(first.games.length).toBeGreaterThan(0)
    expect(first.refreshing).toBe(true)
    expect(cache.load).toHaveBeenCalledTimes(1)
    expect(pending).toHaveLength(2)
    pending.splice(0).forEach((resolve) => resolve(new Response(null, { status: 429 })))
    await vi.advanceTimersByTimeAsync(200000)
    expect((await controller.read(true)).refreshing).toBe(false)
    expect(cache.save).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(401000)
    expect((await controller.read(true)).refreshing).toBe(true)
    controller.dispose()
    expect(signals.slice(-2).every((signal) => signal.aborted)).toBe(true)
    pending.splice(0).forEach((resolve) => resolve(new Response(null, { status: 500 })))
    await vi.advanceTimersByTimeAsync(5)
    expect(notify).toHaveBeenCalledOnce()
  })
})
