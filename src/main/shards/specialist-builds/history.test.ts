import {
  SPECIALISTS,
  type SpecialistCatalogue,
  type SpecialistGame,
  type SpecialistHistoryUpdate,
  specialistCacheFile,
  specialistFor
} from '@shared/shards/specialist-builds'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AkariIpcMain } from '../ipc'
import { ACCOUNT_MEMORY_FILE, AccountMemory } from './account-memory'
import { CatalogueLoader, loadCatalogue, verifyRuneRows } from './catalogue-loader'
import { DeeplolLoader } from './deeplol-loader'
import { HISTORY_CACHE_VERSION, type HistoryCache, HistoryCacheLoader } from './history-cache'
import {
  FILL_PAUSE_MS,
  FIRST_DEPTH_PAGES,
  SpecialistHistories,
  SpecialistHistoryController,
  VIEWER_TTL_MS
} from './history-controller'
import { loadLatest, mergeGames } from './history-loader'
import { registerSpecialistBuildsIpc } from './ipc-handlers'
import type { SpecialistMatchController } from './match-controller'
import { type OpggEntry, OpggLoader } from './opgg-loader'
import * as records from './records'
import { gameSchemaFor, recentGames } from './records'
import { SourceError } from './transport'
import { bundledHistory, offlineLabels, verifiedHistory } from './verified-history'

// Zed99, the first specialist, and one of those added with the registry.
const ZED = specialistFor(238)!
const ADDED = specialistFor(61)!
const SUBJECTS = [ZED, ADDED]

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
    expect(
      base.games.every((g) => g.runes && g.purchases && gameSchemaFor(238).safeParse(g).success)
    ).toBe(true)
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
    expect(base).toMatchObject({ version: HISTORY_CACHE_VERSION, checked: [], nextPage: 1 })
  })

  it('ships games for Zed99 only: every other specialist starts from an empty history', () => {
    expect(bundledHistory(ZED, now)?.games).toHaveLength(117)
    for (const specialist of SPECIALISTS)
      if (specialist !== ZED) expect(bundledHistory(specialist, now)).toBeNull()
  })

  it('never stores a game against the specialist’s own champion', () => {
    for (const specialist of SUBJECTS) {
      const schema = gameSchemaFor(specialist.championId)
      const opponent = specialist === ZED ? ADDED.championId : ZED.championId
      expect(schema.safeParse({ ...game, opponentId: opponent }).success).toBe(true)
      expect(schema.safeParse({ ...game, opponentId: specialist.championId }).success).toBe(false)
    }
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
    // The same labels name every specialist's champion before its first online lookup.
    for (const specialist of SPECIALISTS) expect(c.champions[specialist.championId]).toBeTruthy()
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

  it('shares one request for the labels, and lets a reader that joined ask by itself when that request was ended', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const versions = () => new Response(JSON.stringify(['16.24.1', '16.23.2']))
    const old = { ...catalogue, recentPatches: undefined }
    // Two histories read at the same time: the labels are asked for once.
    const shared = new CatalogueLoader()
    const once = vi.fn(async () => versions())
    const both = await Promise.all([
      shared.load(once, new AbortController().signal, old),
      shared.load(once, new AbortController().signal, old)
    ])
    expect(once).toHaveBeenCalledOnce()
    expect(both[1]).toBe(both[0])

    // The request belongs to the reading that began it, and that reading is ended (an on-demand
    // reading stops when its champion is no longer shown). The one that joined still gets its
    // labels: it asks by itself.
    const loader = new CatalogueLoader()
    const ended = new AbortController()
    const first = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('The request was ended.', 'AbortError'))
          )
        )
    )
    const second = vi.fn(async () => versions())
    const cut = loader.load(first, ended.signal, old)
    const joined = loader.load(second, new AbortController().signal, old)
    expect(second).not.toHaveBeenCalled()
    ended.abort()
    await expect(cut).rejects.toThrow()
    expect((await joined).recentPatches).toEqual(['16.24', '16.23'])
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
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
      specialist: ZED,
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

describe('cache file', () => {
  it('round trips a sanitized snapshot and ignores corrupt data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'akari-specialist-'))
    try {
      const path = join(dir, 'history.json')
      const loader = new HistoryCacheLoader(path, 238)
      const data: HistoryCache = { ...base, games: [game], catalogue, conflicts: [startedAt] }
      await loader.save({
        ...data,
        games: [{ ...game, extraPlayer: 'should-not-leak' } as SpecialistGame]
      })
      expect(await loader.load(now)).toEqual(data)
      expect(await readFile(path, 'utf8')).not.toContain('should-not-leak')
      await expect(loader.save({ ...data, games: [{ ...game, duration: -1 }] })).rejects.toThrow()
      expect(await loader.load(now)).toEqual(data)
      // A file that names the specialist's own champion as an opponent is not this one's file.
      expect(await new HistoryCacheLoader(path, game.opponentId).load(now)).toBeNull()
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
      const loader = new HistoryCacheLoader(path, 238)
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
        version: HISTORY_CACHE_VERSION,
        catalogue,
        games: [game],
        checked: [],
        checkedAt: now,
        nextPage: 1
      })
      const top: SpecialistGame = { ...game, lane: 'top', startedAt: startedAt - 4000 }
      const current: HistoryCache = {
        version: HISTORY_CACHE_VERSION,
        catalogue,
        games: [game, top],
        checked: [startedAt],
        checkedAt: now,
        nextPage: 10
      }
      await loader.save(current)
      expect(await loader.load(now)).toEqual(current)
      // A build that only knows the first format must refuse this file, not read it as mid games.
      expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(HISTORY_CACHE_VERSION)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  })

  it('reads the source again from the first page for a cache that was filled while games under an earlier Riot ID did not count', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'akari-specialist-'))
    try {
      const path = join(dir, 'history.json')
      const loader = new HistoryCacheLoader(path, 238)
      const filled = { catalogue, games: [game], checked: [startedAt], checkedAt: now, nextPage: 7 }
      // The version before: its games stay, its place in the source's pages does not.
      await writeFile(path, JSON.stringify({ version: 2, ...filled }))
      expect(await loader.load(now)).toEqual({
        ...filled,
        version: HISTORY_CACHE_VERSION,
        checked: [],
        nextPage: 1
      })
      // The current version goes on where it stopped.
      expect(HISTORY_CACHE_VERSION).toBe(3)
      await writeFile(path, JSON.stringify({ version: HISTORY_CACHE_VERSION, ...filled }))
      expect(await loader.load(now)).toEqual({ ...filled, version: HISTORY_CACHE_VERSION })
      // A version this build does not know is not read at all.
      await writeFile(path, JSON.stringify({ version: HISTORY_CACHE_VERSION + 1, ...filled }))
      expect(await loader.load(now)).toBeNull()
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  })
})

describe.each(SUBJECTS)('lifecycle of the history of $label ($championId)', (specialist) => {
  it('reopens cached rune slots that fail catalogue validation so the next check can repair them', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const bad = { ...game, runes: { ...game.runes!, secondary: [9105, 9104] } }
    const cache = {
      load: async () => ({ ...base, catalogue, games: [bad], checked: [startedAt] }),
      save: vi.fn()
    }
    const controller = new SpecialistHistoryController({
      specialist,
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
      specialist,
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
    const urls: string[] = []
    const cache = { load: vi.fn(async () => ({ ...base, catalogue })), save: vi.fn() }
    const pending: ((v: Response) => void)[] = []
    const notify = vi.fn()
    const controller = new SpecialistHistoryController({
      specialist,
      version: 'test',
      cache,
      enabled: () => enabled,
      notify,
      warn: vi.fn(),
      fetch: async (url, init) => {
        urls.push(url)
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
    // The two sources, and the second one asked about this specialist's account only.
    const profile = new URL(urls.find((url) => url.includes('/summoner/summoner'))!)
    expect(Object.fromEntries(profile.searchParams)).toEqual({
      riot_id_name: specialist.gameName,
      riot_id_tag_line: specialist.tagLine,
      platform_id: 'KR'
    })
    expect(urls.filter((url) => url !== profile.href)).toEqual(['https://mcp-api.op.gg/mcp'])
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

// The histories of all specialists together, as the application holds them: one per champion,
// each with its own file, each read from its two sources only when it is asked for.
describe('one history per specialist, read on demand', () => {
  // Who a request to either source is about. Requests that name nobody (the MCP handshake, the
  // label catalogue) are not listed.
  const about = (url: string, init: RequestInit) => {
    const name = new URL(url).searchParams.get('riot_id_name')
    if (name) return name
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    return (body?.params?.arguments?.game_name as string | undefined) ?? null
  }

  async function world(answer: () => Response = () => new Response(null, { status: 500 })) {
    const directory = await mkdtemp(join(tmpdir(), 'akari-specialists-'))
    const asked: string[] = []
    const notified: number[] = []
    const make = () =>
      new SpecialistHistories({
        directory,
        version: 'test',
        enabled: () => true,
        notify: (championId) => notified.push(championId),
        warn: vi.fn(),
        fetch: async (url, init) => {
          const who = about(url, init)
          if (who) asked.push(who)
          return answer()
        }
      })
    return { directory, asked, notified, make, histories: make() }
  }
  const settle = () => vi.advanceTimersByTimeAsync(200)

  it('reads ahead Zed99 only, and another account only when its champion is asked for', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const w = await world()
    try {
      w.histories.start()
      await vi.advanceTimersByTimeAsync(3000)
      await vi.waitFor(() => expect(w.notified).toEqual([ZED.championId]))
      // The start-up read is Zed99's. Nobody else's account has been contacted.
      expect(new Set(w.asked)).toEqual(new Set([ZED.gameName]))
      w.asked.length = 0

      // Looking at what is on disk asks nobody. There is nothing yet, and no bundled sample.
      const stored = await w.histories.read(ADDED.championId, false)
      expect(stored).toMatchObject({ games: [], checkedAt: null, unavailable: false })
      await settle()
      expect(w.asked).toEqual([])

      // Its card is shown: now its two sources are asked, about this account and no other.
      expect((await w.histories.read(ADDED.championId, true)).refreshing).toBe(true)
      await vi.waitFor(() => expect(w.notified.at(-1)).toBe(ADDED.championId))
      expect(new Set(w.asked)).toEqual(new Set([ADDED.gameName]))
      // The other four accounts were never contacted.
      for (const specialist of SPECIALISTS)
        if (!SUBJECTS.includes(specialist)) expect(w.asked).not.toContain(specialist.gameName)
    } finally {
      w.histories.dispose()
      await rm(w.directory, { force: true, recursive: true })
    }
  })

  it('has no history for a champion without a specialist, and asks nobody about it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const w = await world()
    try {
      // Ahri (103) has no entry in the registry.
      for (const champion of [103, 0, -1, '238', null, undefined]) {
        expect(await w.histories.read(champion, true)).toMatchObject({
          unavailable: true,
          games: []
        })
        expect(await w.histories.readUpdate(champion, true, undefined)).toMatchObject({
          unavailable: true,
          snapshot: { games: [], catalogue: null }
        })
      }
      await settle()
      expect(w.asked).toEqual([])
      expect(await readdir(w.directory)).toEqual([])
    } finally {
      w.histories.dispose()
      await rm(w.directory, { force: true, recursive: true })
    }
  })

  it('keeps each specialist’s games in a file of its own, and Zed99’s under the name it always had', async () => {
    // Only the clock is fixed: the files are written by real disk operations.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    const w = await world()
    // Each source reader answers for the specialist it was made for.
    const own = (loader: unknown) => (loader as { _specialist: typeof ZED })._specialist
    // The added account's one game is told apart by a score no game of Zed99's sample has.
    const MARK = 77
    const gameOf = (specialist: typeof ZED): SpecialistGame =>
      specialist === ZED ? deep : { ...deep, opponentId: 103, kills: MARK }
    vi.spyOn(OpggLoader.prototype, 'history').mockResolvedValue([])
    vi.spyOn(DeeplolLoader.prototype, 'page').mockImplementation(async function (
      this: DeeplolLoader
    ) {
      return { games: [gameOf(own(this))], checked: [startedAt], count: 1, incomplete: false }
    })
    try {
      for (const specialist of SUBJECTS) await w.histories.read(specialist.championId, true)
      const expected = SUBJECTS.map(specialistCacheFile).sort()
      await vi.waitFor(async () => expect((await readdir(w.directory)).sort()).toEqual(expected))
      expect(expected).toContain('zed-kr-v1.json')
      const stored = async (specialist: typeof ZED) =>
        JSON.parse(await readFile(join(w.directory, specialistCacheFile(specialist)), 'utf8'))
      // The added account's file holds its own game and none of the games shipped for Zed99.
      const added = await stored(ADDED)
      expect(added.version).toBe(HISTORY_CACHE_VERSION)
      expect(added.games.map((row: SpecialistGame) => row.kills)).toEqual([MARK])
      const kept = await stored(ZED)
      expect(kept.version).toBe(HISTORY_CACHE_VERSION)
      expect(kept.games.length).toBeGreaterThan(100)
      expect(kept.games.some((row: SpecialistGame) => row.kills === MARK)).toBe(false)
      w.histories.dispose()

      // After a restart each history comes back from its own file, without asking anybody.
      w.asked.length = 0
      const restarted = w.make()
      const again = await restarted.read(ADDED.championId, false)
      expect(again.games.map((row) => row.kills)).toEqual([MARK])
      expect(again.checkedAt).toBeGreaterThanOrEqual(now)
      const zed = await restarted.read(ZED.championId, false)
      expect(zed.games.some((row) => row.kills === MARK)).toBe(false)
      expect(zed.games.length).toBeGreaterThan(100)
      expect(w.asked).toEqual([])
      restarted.dispose()
    } finally {
      await rm(w.directory, { force: true, recursive: true })
    }
  })

  it('tells the windows which champion’s history changed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const w = await world()
    try {
      await w.histories.read(ADDED.championId, true)
      await vi.waitFor(() => expect(w.notified).toContain(ADDED.championId))
      expect(new Set(w.notified)).toEqual(new Set([ADDED.championId]))
      // Each history has revisions of its own.
      const first = await w.histories.readUpdate(ADDED.championId, false, undefined)
      expect(first.snapshot?.games).toEqual([])
      expect(
        (await w.histories.readUpdate(ADDED.championId, false, first.revision)).snapshot
      ).toBeUndefined()
      // Zed99's history is another one: its games, never the added account's (empty) snapshot.
      const zed = await w.histories.readUpdate(ZED.championId, false, undefined)
      expect(zed.snapshot?.games.length).toBeGreaterThan(100)
      expect((await w.histories.readUpdate(ADDED.championId, false, undefined)).snapshot).toEqual(
        first.snapshot
      )
    } finally {
      w.histories.dispose()
      await rm(w.directory, { force: true, recursive: true })
    }
  })

  it('reads nothing after it was disposed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const w = await world()
    try {
      w.histories.dispose()
      expect(await w.histories.read(ADDED.championId, true)).toMatchObject({ unavailable: true })
      await settle()
      expect(w.asked).toEqual([])
    } finally {
      await rm(w.directory, { force: true, recursive: true })
    }
  })
})

// Reading a history on demand costs a page of about 2.6 MB per request. It is read only for a
// champion a window shows: the newest page first, then older pages one at a time, with a pause
// before each, while the champion stays shown, until the history is as deep as Zed99's first
// reading (five pages). After that each check adds one older page. Nothing is started once the
// window says the champion is no longer shown.
describe('on-demand reading follows what the windows show', () => {
  const LATENCY = 300
  type Reference = { match_id: string; match_creation_time: number }
  // The account's records, newest first. Record 0 is the newest when a test begins, record 20
  // the first of the second page, and a negative number a game played since.
  const reference = (k: number): Reference => ({
    match_id: `KR_${1000000 + k}`,
    match_creation_time: 1797000000 - k * 3000
  })
  // A record that is not a solo queue game of the champion: it parses, counts as read, and
  // leaves the page worth continuing from.
  const filler = (ref: Reference) => ({
    match_basic_dict: {
      match_id: ref.match_id,
      creation_timestamp: ref.match_creation_time,
      region: 'KR',
      queue_id: 440,
      map_id: 11,
      game_duration: 1800,
      is_remake: false,
      blue_win: true,
      game_version: '16.24'
    },
    participants_list: []
  })
  // A solo queue game of the specialist's champion in the middle lane against champion 13, as
  // DEEPLOL reports it. The stand-in profile gives the account's name as its identifier.
  const soloGame = (specialist: typeof ZED, ref: Reference) => {
    const positions = ['Middle', 'Top', 'Bot', 'Supporter', 'Jungle']
    const seats: Record<string, unknown>[] = [
      specialist.championId,
      2,
      3,
      4,
      5,
      13,
      6,
      7,
      9,
      10
    ].map((champion_id, i) => ({
      puu_id: i ? `test-${i}` : specialist.gameName,
      champion_id,
      side: i < 5 ? 'BLUE' : 'RED',
      position: positions[i % 5],
      stats_position: positions[i % 5],
      is_win: i >= 5
    }))
    seats[0] = {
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
    return {
      match_basic_dict: {
        match_id: ref.match_id,
        creation_timestamp: ref.match_creation_time + 0.492,
        region: 'KR',
        map_id: 11,
        queue_id: 420,
        game_duration: 2102,
        blue_win: false,
        is_remake: false,
        game_version: '16.24'
      },
      participants_list: seats
    }
  }
  type Sent = {
    at: number
    /** When the answer arrived, if it did. */
    end?: number
    who: string | null
    kind: string
    signal: AbortSignal
    done: boolean
  }

  // The histories of all specialists over two stand-in sources that take `latency` to answer.
  // The cache is kept in memory, so that nothing here waits for a disk. OP.GG is down unless
  // `opggLatency` is given: then it lists one game of the champion, after that long per message.
  // `deeplolStatus`: what DEEPLOL answers with in place of its data.
  function demand(latency = LATENCY, loadDelay = 0, opggLatency?: number, deeplolStatus?: number) {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    vi.spyOn(records, 'isSpecialist').mockReturnValue(true)
    const sent: Sent[] = []
    const stored = new Map<number, HistoryCache>()
    let played = 0
    // Records that are games of a specialist's champion, and requests that fail.
    const games = new Map<number, typeof ZED>()
    const failing = new Map<string, number>()
    const hanging = new Set<string>()
    const record = (k: number) =>
      games.has(k) ? soloGame(games.get(k)!, reference(k)) : filler(reference(k))
    const histories = new SpecialistHistories({
      directory: 'unused',
      // Kept in memory like the cache below: nothing here waits for a disk.
      accounts: new AccountMemory(null),
      version: 'test',
      enabled: () => true,
      notify: vi.fn(),
      warn: vi.fn(),
      cache: (specialist) => ({
        load: async () => {
          if (loadDelay) await new Promise((resolve) => setTimeout(resolve, loadDelay))
          return stored.get(specialist.championId) ?? null
        },
        save: async (data) => void stored.set(specialist.championId, data)
      }),
      fetch: async (url, init) => {
        const target = new URL(url)
        const query = target.searchParams
        const deeplol = target.hostname === 'b2c-api-cdn.deeplol.gg'
        const message =
          target.hostname === 'mcp-api.op.gg' && opggLatency !== undefined
            ? JSON.parse(String(init.body))
            : null
        const tool = { lol_list_summoner_matches: 'list', lol_get_summoner_game_detail: 'detail' }
        const entry: Sent = {
          at: Date.now(),
          // The stand-in profile gives the account's name as its identifier, so that a page
          // request can be told apart by account.
          who: deeplol
            ? (query.get('riot_id_name') ?? query.get('puu_id'))
            : (message?.params?.arguments?.game_name ?? null),
          kind: message
            ? `opgg ${tool[message.params?.name as keyof typeof tool] ?? message.method}`
            : !deeplol
              ? target.hostname
              : target.pathname === '/summoner/summoner'
                ? 'profile'
                : target.pathname === '/match/match-cached'
                  ? 'game'
                  : query.get('only_list') === '1'
                    ? 'index'
                    : `page ${query.get('offset')}`,
          signal: init.signal!,
          done: false
        }
        sent.push(entry)
        await new Promise<void>((resolve, reject) => {
          // A request that hangs is answered by nobody: only its being ended finishes it.
          const timer = hanging.has(entry.kind)
            ? undefined
            : setTimeout(resolve, message ? opggLatency : latency)
          init.signal!.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new DOMException('The request was ended.', 'AbortError'))
          })
        })
        entry.done = true
        entry.end = Date.now()
        if (message) {
          const reply = (result: unknown) =>
            Response.json({ jsonrpc: '2.0', id: message.id, result })
          if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
          if (message.method !== 'tools/call') return new Response(null, { status: 202 })
          if (entry.kind !== 'opgg list') return new Response(null, { status: 500 })
          const { game_name, tag_line } = message.params.arguments
          const listed = {
            id: 'example=',
            created_at: '2026-12-11T03:20:33+09:00',
            game_map: 'SUMMONERS_RIFT',
            game_type: 'SOLORANKED',
            game_length_second: 2102,
            participants: [
              {
                summoner: { puuid: 'p', game_name, tagline: tag_line },
                champion_id: SPECIALISTS.find((entry) => entry.gameName === game_name)!.championId,
                team_key: 'BLUE',
                position: 'MID',
                items: [3173],
                spells: [12, 4],
                stats: { kill: 1, death: 1, assist: 1, result: 'WIN' },
                rune: { primary_page_id: 8300, primary_rune_id: 8369, secondary_page_id: 8000 }
              }
            ]
          }
          const text = JSON.stringify({ data: { game_history: [listed] } })
          return reply({ content: [{ type: 'text', text }] })
        }
        if (!deeplol) return new Response(null, { status: 500 })
        const status = failing.get(entry.kind) ?? deeplolStatus
        if (status) return new Response(null, { status })
        if (entry.kind === 'profile')
          return Response.json({
            summoner_basic_info_dict: {
              puu_id: query.get('riot_id_name'),
              riot_id_name: query.get('riot_id_name'),
              riot_id_tag_line: query.get('riot_id_tag_line')
            }
          })
        if (entry.kind === 'game')
          return Response.json(record(Number(query.get('match_id')!.slice(3)) - 1000000))
        const first = (entry.kind === 'index' ? 0 : Number(query.get('offset'))) - played
        const list = Array.from({ length: 20 }, (_, i) => reference(first + i))
        if (entry.kind === 'index') return Response.json({ match_id_list: list })
        return Response.json({
          match_id_list: list,
          match_json_list: list.map((_, i) => record(first + i))
        })
      }
    })
    const of = (specialist: typeof ZED) => sent.filter((entry) => entry.who === specialist.gameName)
    /** The whole pages asked for, for one account or for all. */
    const whole = (specialist?: typeof ZED) =>
      (specialist ? of(specialist) : sent).filter((entry) => entry.kind.startsWith('page'))
    const pages = (specialist: typeof ZED) => whole(specialist).map((entry) => entry.kind)
    // The main process's own handlers, reached as a window reaches them: every call carries the
    // page it came from.
    type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown
    const handlers = new Map<string, Handler>()
    registerSpecialistBuildsIpc(
      {
        onCall: (_namespace: string, name: string, fn: Handler) => void handlers.set(name, fn)
      } as unknown as AkariIpcMain,
      histories,
      {} as SpecialistMatchController
    )
    const update = (id: number, refresh: boolean, champion: number) =>
      handlers.get('getHistoryUpdate')!(
        { sender: { id } },
        refresh,
        undefined,
        champion
      ) as Promise<SpecialistHistoryUpdate>
    /** What the card in window `id` calls: a look at what is there, a fresh reading, the notice. */
    const windowOf = (id: number) => ({
      look: (champion: number) => update(id, false, champion),
      ask: (champion: number) => update(id, true, champion),
      leave: (champion: number) => void handlers.get('stopShowing')!({ sender: { id } }, champion)
    })
    return {
      histories,
      sent,
      stored,
      of,
      whole,
      pages,
      windowOf,
      /** The account plays that many more games. */
      play: (count: number) => void (played += count),
      /** Record `k` of the account is a game of this specialist's champion. */
      record: (specialist: typeof ZED, k: number) => void games.set(k, specialist),
      /** DEEPLOL answers requests of this kind with `status`, or as usual again. */
      fail: (kind: string, status?: number) =>
        void (status ? failing.set(kind, status) : failing.delete(kind)),
      /** DEEPLOL never answers requests of this kind. */
      hang: (kind: string) => void hanging.add(kind)
    }
  }
  const ON_DEMAND = SPECIALISTS.filter((specialist) => !specialist.prefetch)
  const FIVE_PAGES = ['page 0', 'page 20', 'page 40', 'page 60', 'page 80']
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  it('starts nothing for an account once the window said its champion is no longer shown', async () => {
    const w = demand()
    const WINDOW = 7
    const left = new Map<number, number>()
    // The player rests half a second on each champion that has an on-demand specialist…
    for (const specialist of ON_DEMAND) {
      void w.histories.readUpdate(specialist.championId, true, undefined, WINDOW)
      await pass(500)
      w.histories.stopShowing(specialist.championId, WINDOW)
      left.set(specialist.championId, Date.now())
    }
    // …and then holds a champion without one.
    expect(await w.histories.readUpdate(103, true, undefined, WINDOW)).toMatchObject({
      unavailable: true
    })
    await pass(60_000)
    for (const specialist of ON_DEMAND) {
      const mine = w.of(specialist)
      // Its reading had begun: the profile, and the newest page still on its way.
      expect(mine.map((entry) => entry.kind)).toEqual(['profile', 'page 0'])
      expect(mine.filter((entry) => entry.at > left.get(specialist.championId)!)).toEqual([])
      // What was on its way was ended, not left to finish.
      expect(mine[1].done).toBe(false)
      expect(mine[1].signal.aborted).toBe(true)
    }
    // Nothing at all was started after the last notice: no page, no handshake, no label catalogue.
    const last = Math.max(...left.values())
    expect(w.sent.filter((entry) => entry.at > last)).toEqual([])
  })

  it('is reached by a window through its own calls, which tell the windows apart', async () => {
    const w = demand()
    const card = w.windowOf(7)
    const left: number[] = []
    // What the card does for a champion that stays shown for half a second: it looks at what is
    // there at once, asks for a fresh reading after 0.4 s, and says so when the champion changes.
    for (const { championId } of ON_DEMAND) {
      expect(await card.look(championId)).toMatchObject({ refreshing: false, checkedAt: null })
      await pass(400)
      expect(await card.ask(championId)).toMatchObject({ refreshing: true })
      await pass(100)
      card.leave(championId)
      left.push(Date.now())
    }
    // Then a champion without a specialist is held.
    expect(await card.ask(103)).toMatchObject({ unavailable: true })
    await pass(180_000)
    for (const specialist of ON_DEMAND) {
      // The account's profile had been asked for, a tenth of a second before the player left.
      const mine = w.of(specialist)
      expect(mine.map((entry) => entry.kind)).toEqual(['profile'])
      expect(mine[0]).toMatchObject({ done: false })
      expect(mine[0].signal.aborted).toBe(true)
    }
    // Not one page was downloaded, and nothing at all was started after the last notice.
    expect(w.whole()).toEqual([])
    expect(w.sent.filter((entry) => entry.at >= left.at(-1)!)).toEqual([])

    // Two more windows show the first champion. A notice counts for the window it came from:
    // the first window saying it again, and one of the two leaving, end nothing.
    const [first] = ON_DEMAND
    const second = w.windowOf(8)
    const third = w.windowOf(9)
    expect(await second.ask(first.championId)).toMatchObject({ refreshing: true })
    await third.ask(first.championId)
    await pass(100)
    card.leave(first.championId)
    second.leave(first.championId)
    await pass(15_000)
    expect(w.pages(first)).toEqual(FIVE_PAGES)
    expect(await third.look(first.championId)).toMatchObject({ deeplol: true, refreshing: false })
    // The last one leaving ends the next reading.
    await pass(61_000)
    await third.ask(first.championId)
    await pass(100)
    third.leave(first.championId)
    await pass(5_000)
    expect(w.of(first).at(-1)).toMatchObject({ kind: 'profile', done: false })
  })

  it('asks neither source for anything more once a reading was ended, whatever had arrived by then', async () => {
    // OP.GG answers quickly and DEEPLOL slowly: when the champion is left, the list of the
    // newest games is there and the page with their details is not. Without that page the
    // details would be asked for game by game. Not after the notice.
    const w = demand(LATENCY, 0, 100)
    const [specialist] = ON_DEMAND
    void w.histories.readUpdate(specialist.championId, true, undefined, 1)
    await pass(450)
    expect(w.sent.map((entry) => entry.kind)).toContain('opgg list')
    expect(w.of(specialist).at(-1)).toMatchObject({ kind: 'page 0', done: false })
    w.histories.stopShowing(specialist.championId, 1)
    const left = Date.now()
    await pass(30_000)
    expect(w.sent.filter((entry) => entry.at >= left)).toEqual([])
    expect(w.sent.some((entry) => entry.kind === 'opgg detail')).toBe(false)
    // The list had arrived, but without the newest page it proves no game. The reading counts
    // as not made: nothing is shown as checked, and neither source is marked as failed.
    const cut = await w.histories.read(specialist.championId, false)
    expect(cut).toMatchObject({
      checkedAt: null,
      opgg: false,
      deeplol: false,
      partial: false,
      games: []
    })
    expect(cut.filling).toBeUndefined()
    // Shown again within the minute: the reading begins at once, and this time it is finished.
    expect(
      (await w.histories.readUpdate(specialist.championId, true, undefined, 1)).refreshing
    ).toBe(true)
    await pass(15_000)
    expect(await w.histories.read(specialist.championId, false)).toMatchObject({
      opgg: true,
      deeplol: true,
      refreshing: false
    })
    expect(w.pages(specialist)).toEqual(['page 0', ...FIVE_PAGES])
  })

  it('keeps the newest page when only the other source was cut off, and sets no wait for it', async () => {
    // DEEPLOL answers quickly and OP.GG slowly: when the champion is left, the page is there
    // and OP.GG's list is not.
    const w = demand(50, 0, 400)
    const [specialist] = ON_DEMAND
    const champion = specialist.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(300)
    expect(w.of(specialist).at(-1)).toMatchObject({ kind: 'page 0', done: true })
    w.histories.stopShowing(champion, 1)
    await pass(1_000)
    // The page is kept and stored. OP.GG has not confirmed anything yet, and that is what the
    // status says. Older pages are still to come.
    expect(w.stored.get(champion)?.checked).toHaveLength(20)
    expect(await w.histories.read(champion, false)).toMatchObject({
      deeplol: true,
      opgg: false,
      refreshing: false,
      filling: true
    })
    // OP.GG was not given the time. It is asked at once when the champion is shown again, not
    // after the minute that follows a finished check.
    const before = w.sent.length
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
    await pass(15_000)
    expect(await w.histories.read(champion, false)).toMatchObject({
      deeplol: true,
      opgg: true,
      refreshing: false
    })
    // The page is not downloaded again: its small index, then the older pages.
    expect(
      w.sent
        .slice(before)
        .map((entry) => entry.kind)
        .filter((kind) => kind === 'index' || kind.startsWith('page'))
    ).toEqual(['index', ...FIVE_PAGES.slice(1)])
  })

  it('still waits as a source asked when the reading was ended after that answer', async () => {
    // DEEPLOL says "too many requests" at once. OP.GG is still on its way when the champion is
    // left. Ending the reading does not make the source's request go away.
    const w = demand(50, 0, 400, 429)
    const [specialist] = ON_DEMAND
    const champion = specialist.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(300)
    w.histories.stopShowing(champion, 1)
    await pass(1_000)
    const before = w.sent.length
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(false)
    // Ten minutes from the moment the reading was ended (0.3 s in), as after any such answer.
    await pass(598_000)
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(false)
    expect(w.sent).toHaveLength(before)
    await pass(2_000)
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
  })

  it('does not begin a read that is no longer wanted by the time the disk has been read', async () => {
    const w = demand(LATENCY, 100)
    const [specialist] = ON_DEMAND
    const reading = w.histories.readUpdate(specialist.championId, true, undefined, 1)
    await pass(50)
    w.histories.stopShowing(specialist.championId, 1)
    await pass(10_000)
    expect((await reading).refreshing).toBe(false)
    expect(w.sent).toEqual([])
  })

  it('goes on to five pages while the champion stays shown, with a pause before each, and then adds one older page at each check', async () => {
    const w = demand()
    const champion = ADDED.championId
    // A game of the champion lies on the third page.
    w.record(ADDED, 45)
    expect(await w.histories.readUpdate(champion, true, undefined, 1)).toMatchObject({
      refreshing: true
    })
    // The newest page arrives after 0.6 s. It holds no game of the champion, and the history
    // says that more is on its way.
    await pass(700)
    expect(w.pages(ADDED)).toEqual(['page 0'])
    expect(await w.histories.read(champion, false)).toMatchObject({
      checkedAt: expect.any(Number),
      refreshing: true,
      filling: true,
      games: []
    })
    // Nothing is asked for during the pause.
    await pass(1_800)
    expect(w.pages(ADDED)).toEqual(['page 0'])
    // The third page brings the game, 5.2 s after the reading began: no minute has to pass.
    await pass(3_000)
    expect(w.pages(ADDED)).toEqual(['page 0', 'page 20', 'page 40'])
    const during = await w.histories.read(champion, false)
    expect(during).toMatchObject({ refreshing: true, filling: true })
    expect(during.games.map((game) => [game.opponentId, game.lane, game.kills])).toEqual([
      [13, 'middle', 21]
    ])
    // Five pages, as deep as Zed99's first reading, within ten seconds. Then it stops.
    await pass(5_000)
    expect(w.pages(ADDED)).toEqual(FIVE_PAGES)
    const filled = await w.histories.read(champion, false)
    expect(filled).toMatchObject({ refreshing: false, deeplol: true })
    expect(filled.filling).toBeUndefined()
    expect(w.stored.get(champion)).toMatchObject({ nextPage: FIRST_DEPTH_PAGES })
    expect(FIRST_DEPTH_PAGES).toBe(5)
    // The pause comes before every further page, counted from the arrival of the one before.
    const whole = w.whole(ADDED)
    for (let i = 1; i < whole.length; i++)
      expect(whole[i].at - whole[i - 1].end!).toBe(FILL_PAUSE_MS)
    expect(FILL_PAUSE_MS).toBe(2000)
    // Each account's profile was asked for once in the whole reading.
    expect(w.of(ADDED).filter((entry) => entry.kind === 'profile')).toHaveLength(1)

    // From here on a check adds one older page, and only a check does.
    await pass(30_000)
    await w.histories.readUpdate(champion, true, undefined, 1)
    await pass(21_000)
    expect(w.pages(ADDED)).toEqual(FIVE_PAGES)
    for (const expected of [['page 100'], ['page 100', 'page 120']]) {
      await pass(10_000)
      await w.histories.readUpdate(champion, true, undefined, 1)
      await pass(51_000)
      expect(w.pages(ADDED).slice(5)).toEqual(expected)
    }

    // Zed99 is read ahead as before: five pages one after the other with no pause, and a notice
    // that it is no longer shown ends nothing.
    await w.histories.readUpdate(ZED.championId, true, undefined, 1)
    await pass(15)
    w.histories.stopShowing(ZED.championId, 1)
    await pass(5_000)
    expect(w.pages(ZED)).toEqual(FIVE_PAGES)
    const ahead = w.whole(ZED)
    expect(ahead.every((entry) => entry.done && !entry.signal.aborted)).toBe(true)
    for (let i = 1; i < ahead.length; i++) expect(ahead[i].at - ahead[i - 1].end!).toBe(0)
    expect((await w.histories.read(ZED.championId, false)).filling).toBeUndefined()
  })

  it('loses nothing when a read is cut off before its newest page arrived', async () => {
    const w = demand()
    const champion = ADDED.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(500)
    w.histories.stopShowing(champion, 1)
    await pass(1_000)
    // Nothing counts as a failure.
    expect(await w.histories.read(champion, false)).toMatchObject({
      checkedAt: null,
      refreshing: false,
      partial: false
    })
    // Shown again: the read starts at once, not after the wait that follows a source's failure.
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
    await pass(700)
    expect(await w.histories.read(champion, false)).toMatchObject({ deeplol: true })
    expect(w.pages(ADDED)).toEqual(['page 0', 'page 0'])
    expect(w.stored.get(champion)?.checked).toHaveLength(20)
  })

  it('starts nothing after the notice when the champion is left between two pages, and goes on from there when it is shown again', async () => {
    const w = demand()
    const champion = ADDED.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    // The newest page arrived after 0.6 s. The pause before the next one is running.
    await pass(1_500)
    w.histories.stopShowing(champion, 1)
    const left = Date.now()
    await pass(30_000)
    expect(w.sent.filter((entry) => entry.at >= left)).toEqual([])
    expect(w.pages(ADDED)).toEqual(['page 0'])
    // What arrived is kept, and the history still has older pages to read.
    expect(w.stored.get(champion)).toMatchObject({ nextPage: 1 })
    expect(w.stored.get(champion)?.checked).toHaveLength(20)
    expect(await w.histories.read(champion, false)).toMatchObject({
      deeplol: true,
      refreshing: false,
      filling: true,
      partial: false
    })

    // Shown again within the minute: no new check of the newest games, the next page at once.
    const before = w.sent.length
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
    await pass(700)
    expect(w.sent.slice(before).map((entry) => entry.kind)).toEqual(['profile', 'page 20'])
    // Left again while the third page is on its way: that request is ended.
    await pass(2_100)
    expect(w.of(ADDED).at(-1)).toMatchObject({ kind: 'page 40', done: false })
    w.histories.stopShowing(champion, 1)
    const again = Date.now()
    await pass(30_000)
    expect(w.of(ADDED).at(-1)!.signal.aborted).toBe(true)
    expect(w.sent.filter((entry) => entry.at >= again)).toEqual([])
    expect(w.stored.get(champion)).toMatchObject({ nextPage: 2 })
    // A page that was cut off is not a page that failed.
    expect(await w.histories.read(champion, false)).toMatchObject({ partial: false, filling: true })

    // Shown once more: that page again, and on to the first depth.
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(15_000)
    expect(w.pages(ADDED)).toEqual([
      'page 0',
      'page 20',
      'page 40',
      'page 40',
      'page 60',
      'page 80'
    ])
    expect(w.stored.get(champion)).toMatchObject({ nextPage: FIRST_DEPTH_PAGES })
    expect((await w.histories.read(champion, false)).filling).toBeUndefined()
  })

  it('stops filling when a page fails, until the next check finds the source well again', async () => {
    const w = demand()
    const champion = ADDED.championId
    w.fail('page 40', 500)
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(15_000)
    expect(w.pages(ADDED)).toEqual(['page 0', 'page 20', 'page 40'])
    // Nothing more is on its way: the history says so, and that part of it is missing.
    const stopped = await w.histories.read(champion, false)
    expect(stopped).toMatchObject({ refreshing: false, partial: true })
    expect(stopped.filling).toBeUndefined()
    // No further attempt before the next check, however often a window asks.
    w.fail('page 40')
    for (let asked = 0; asked < 3; asked++) {
      expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(false)
      await pass(10_000)
    }
    expect(w.pages(ADDED)).toHaveLength(3)
    // The check a minute after the first one: the filling goes on from the page that failed.
    await pass(16_000)
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
    await pass(15_000)
    expect(w.pages(ADDED)).toEqual([
      'page 0',
      'page 20',
      'page 40',
      'page 40',
      'page 60',
      'page 80'
    ])
  })

  it('stops filling for ten minutes when the source asks for fewer requests', async () => {
    const w = demand()
    const champion = ADDED.championId
    w.fail('page 20', 429)
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(15_000)
    expect(w.pages(ADDED)).toEqual(['page 0', 'page 20'])
    expect((await w.histories.read(champion, false)).filling).toBeUndefined()
    w.fail('page 20')
    const before = w.sent.length
    // Not at the next minute check either.
    await pass(61_000)
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(false)
    await pass(500_000)
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(false)
    expect(w.sent).toHaveLength(before)
    await pass(40_000)
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
    await pass(15_000)
    expect(w.pages(ADDED)).toEqual(['page 0', 'page 20', ...FIVE_PAGES.slice(1)])
  })

  it('is over at once when the champion is left in a pause, so that showing it again half a second later goes on', async () => {
    const w = demand()
    const champion = ADDED.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(1_500)
    w.histories.stopShowing(champion, 1)
    // The reading does not sit out the rest of its pause.
    await pass(1)
    expect((await w.histories.read(champion, false)).refreshing).toBe(false)
    await pass(500)
    const before = w.sent.length
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(true)
    await pass(700)
    expect(w.sent.slice(before).map((entry) => entry.kind)).toEqual(['profile', 'page 20'])
  })

  it('stops filling when a check finds the source down', async () => {
    const w = demand()
    const champion = ADDED.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(1_500)
    w.histories.stopShowing(champion, 1)
    expect((await w.histories.read(champion, false)).filling).toBe(true)
    // A minute later the champion is shown again, and DEEPLOL answers neither for its profile
    // nor for the account's games.
    w.fail('profile', 500)
    w.fail('index', 500)
    await pass(61_000)
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(5_000)
    const down = await w.histories.read(champion, false)
    expect(down).toMatchObject({ refreshing: false, deeplol: false })
    expect(down.filling).toBeUndefined()
    // A source that is down is not an account that is lost.
    expect(down.lost).toBeUndefined()
    // Asking again changes nothing until the next check is due.
    const before = w.sent.length
    expect((await w.histories.readUpdate(champion, true, undefined, 1)).refreshing).toBe(false)
    await pass(30_000)
    expect(w.sent).toHaveLength(before)
  })

  it('goes on reading by the identifier it remembers when only the question by name fails', async () => {
    const w = demand()
    const champion = ADDED.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(1_500)
    w.histories.stopShowing(champion, 1)
    expect(w.pages(ADDED)).toEqual(['page 0'])
    // A minute later the profile request fails. The account was found before: its games are
    // asked for by the identifier that reading got, and the filling goes on.
    w.fail('profile', 500)
    await pass(61_000)
    const from = w.sent.length
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(1_500)
    const later = w.sent.slice(from).filter((entry) => entry.who === ADDED.gameName)
    expect(later.map((entry) => entry.kind)).toEqual(['profile', 'index', 'page 20'])
    expect(await w.histories.read(champion, false)).toMatchObject({ deeplol: true })
  })

  it('gives the check and every older page thirty seconds of their own', async () => {
    // A slow line: eight seconds for every answer. The five pages take close to a minute.
    const w = demand(8_000)
    const champion = ADDED.championId
    void w.histories.readUpdate(champion, true, undefined, 1)
    await pass(70_000)
    expect(w.pages(ADDED)).toEqual(FIVE_PAGES)
    expect(w.whole(ADDED).every((entry) => entry.done)).toBe(true)
    expect(await w.histories.read(champion, false)).toMatchObject({
      refreshing: false,
      partial: false
    })
  })

  it('gives up a page that does not answer within thirty seconds', async () => {
    const w = demand()
    const champion = ADDED.championId
    w.hang('page 20')
    void w.histories.readUpdate(champion, true, undefined, 1)
    // Asked for 2.6 s into the reading, and not given up 29.4 s later.
    await pass(32_000)
    const stuck = w.of(ADDED).at(-1)!
    expect(stuck).toMatchObject({ kind: 'page 20', done: false })
    expect(stuck.signal.aborted).toBe(false)
    await pass(1_000)
    expect(stuck.signal.aborted).toBe(true)
    const after = await w.histories.read(champion, false)
    expect(after).toMatchObject({ refreshing: false, partial: true })
    expect(after.filling).toBeUndefined()
  })

  it('after the first depth, downloads one page in a reading at most, also when the newest page it holds is out of date', async () => {
    const w = demand(10)
    const champion = ADDED.championId
    await w.histories.readUpdate(champion, true, undefined, 1)
    await pass(15_000)
    expect(w.pages(ADDED)).toEqual(FIVE_PAGES)
    // Two games later the index names them, and they are fetched one by one: no page for that.
    // The older page follows in the same reading.
    w.play(2)
    await pass(61_000)
    await w.histories.readUpdate(champion, true, undefined, 1)
    await pass(5_000)
    expect(w.pages(ADDED).slice(5)).toEqual(['page 100'])
    expect(w.sent.filter((entry) => entry.kind === 'game')).toHaveLength(2)
    // Ten games later the newest page has to be downloaded again. The reading stops there…
    w.play(10)
    await pass(61_000)
    await w.histories.readUpdate(champion, true, undefined, 1)
    await pass(5_000)
    expect(w.pages(ADDED).slice(5)).toEqual(['page 100', 'page 0'])
    // …and the next older page follows at the next check.
    await pass(61_000)
    await w.histories.readUpdate(champion, true, undefined, 1)
    await pass(5_000)
    expect(w.pages(ADDED).slice(5)).toEqual(['page 100', 'page 0', 'page 120'])
    expect(w.stored.get(champion)).toMatchObject({ nextPage: 7 })
  })

  it('ends a read only when no window shows that champion any more', async () => {
    const w = demand()
    const [first, second, third] = ON_DEMAND
    // Two windows, two champions: the one that moves on does not end the other's read.
    void w.histories.readUpdate(first.championId, true, undefined, 1)
    void w.histories.readUpdate(second.championId, true, undefined, 2)
    await pass(450)
    w.histories.stopShowing(first.championId, 1)
    await pass(15_000)
    expect(w.of(first).at(-1)).toMatchObject({ kind: 'page 0', done: false })
    expect(w.pages(second)).toEqual(FIVE_PAGES)
    expect(w.whole(second).every((entry) => entry.done)).toBe(true)
    expect(await w.histories.read(second.championId, false)).toMatchObject({ deeplol: true })

    // Two windows showing the same champion, as the in-game card is in the champion data window
    // and in the main window: one of them hiding ends nothing.
    void w.histories.readUpdate(third.championId, true, undefined, 1)
    void w.histories.readUpdate(third.championId, true, undefined, 2)
    await pass(450)
    w.histories.stopShowing(third.championId, 2)
    await pass(15_000)
    expect(w.pages(third)).toEqual(FIVE_PAGES)
    expect(w.whole(third).every((entry) => entry.done)).toBe(true)
    // The other one hiding as well ends the next read.
    await pass(61_000)
    void w.histories.readUpdate(third.championId, true, undefined, 1)
    await pass(450)
    w.histories.stopShowing(third.championId, 1)
    await pass(5_000)
    expect(w.of(third).at(-1)).toMatchObject({ kind: 'index', done: false })
  })

  it('stops counting a window that went away without saying so', async () => {
    const w = demand()
    const [specialist] = ON_DEMAND
    // Window 1 showed the champion, then disappeared (closed or reloaded) without a notice.
    void w.histories.readUpdate(specialist.championId, true, undefined, 1)
    await pass(15_000)
    expect(w.pages(specialist)).toEqual(FIVE_PAGES)
    // While it could still be there, another window moving on ends nothing.
    await pass(61_000)
    void w.histories.readUpdate(specialist.championId, true, undefined, 2)
    await pass(450)
    w.histories.stopShowing(specialist.championId, 2)
    await pass(5_000)
    expect(w.of(specialist).at(-1)).toMatchObject({ kind: 'page 100', done: true })
    // After two missed checks it no longer counts: the same notice now ends the read.
    await pass(VIEWER_TTL_MS)
    void w.histories.readUpdate(specialist.championId, true, undefined, 2)
    await pass(450)
    w.histories.stopShowing(specialist.championId, 2)
    await pass(5_000)
    expect(w.of(specialist).at(-1)).toMatchObject({ kind: 'index', done: false })
    expect(VIEWER_TTL_MS).toBeGreaterThan(2 * 61_000)
  })

  it('stops filling when the only window that showed the champion went away without saying so', async () => {
    const w = demand()
    const [specialist] = ON_DEMAND
    // The reading is ended by nobody. The window that asked for it is the only one, and its
    // last sign of life is older than two missed checks when the next page would be due.
    void w.histories.readUpdate(specialist.championId, true, undefined, 1)
    await pass(700)
    expect(w.pages(specialist)).toEqual(['page 0'])
    vi.setSystemTime(Date.now() + VIEWER_TTL_MS)
    await pass(15_000)
    expect(w.pages(specialist)).toEqual(['page 0'])
    expect((await w.histories.read(specialist.championId, false)).refreshing).toBe(false)
  })

  // An account that changes its Riot ID. Both stand-in sources know the account by an identifier
  // of their own, as the real ones do, and under the Riot ID it has at the time: a Riot ID it
  // left is nobody's, or somebody else's. Every record of the account is a solo queue game of
  // the champion, and carries the Riot ID the account had when that game was played.
  describe('an account that changes its Riot ID', () => {
    type RiotId = { gameName: string; tagLine: string }
    const ID = 'the-account'
    const OPGG_ID = 'the-account-at-opgg'
    const BEFORE: RiotId = { gameName: ADDED.gameName, tagLine: ADDED.tagLine }
    const AFTER: RiotId = { gameName: 'Renamed', tagLine: 'new' }
    const text = (id: RiotId) => `${id.gameName}#${id.tagLine}`
    const TAG = `Account: champion=${ADDED.championId} specialist="${ADDED.label}"`
    const FOLLOWED = `${TAG} renamed=yes name=known`
    const UNNAMED = `${TAG} renamed=yes name=unknown`
    const LOST = `${TAG} found=no`

    function renaming() {
      vi.useFakeTimers()
      // Just after record 0 was played: a game played from here on begins later than this.
      vi.setSystemTime((reference(0).match_creation_time + 2500) * 1000)
      vi.spyOn(records, 'isSpecialist').mockImplementation(
        (_specialist, source, value) => value === (source === 'deeplol' ? ID : OPGG_ID)
      )
      let name = BEFORE
      // Riot IDs somebody else goes by, and that person's identifier on both sources.
      const taken = new Map<string, string>()
      // Riot IDs the account left that DEEPLOL still answers to with the account.
      const lingering = new Set<string>()
      // Riot IDs DEEPLOL does not know (yet), whoever goes by them.
      const hidden = new Set<string>()
      // Riot IDs for which DEEPLOL answers that it is asked too much.
      const limited = new Set<string>()
      // A source that is down answers nothing but 500.
      const down = { opgg: false, deeplol: false }
      // While held, no request is answered.
      let gate: Promise<void> | null = null
      let played = 0
      const carried = new Map<number, RiotId>()
      const asked: string[] = []
      const stored = new Map<number, HistoryCache>()
      const accounts = new AccountMemory(null)
      const info = vi.fn()
      const warn = vi.fn()
      const record = (k: number) => {
        const raw = soloGame(ADDED, reference(k))
        const id = carried.get(k) ?? BEFORE
        Object.assign(raw.participants_list[0], {
          puu_id: ID,
          riot_id_name: id.gameName,
          riot_id_tag_line: id.tagLine
        })
        return raw
      }
      const fetch = async (url: string, init: RequestInit) => {
        const target = new URL(url)
        const query = target.searchParams
        if (gate) await gate
        if (target.hostname === 'mcp-api.op.gg') {
          if (down.opgg) return new Response(null, { status: 500 })
          const message = JSON.parse(String(init.body))
          const reply = (result: unknown) =>
            Response.json({ jsonrpc: '2.0', id: message.id, result })
          if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18' })
          if (message.method !== 'tools/call') return new Response(null, { status: 202 })
          if (message.params.name !== 'lol_list_summoner_matches')
            return new Response(null, { status: 500 })
          const { game_name, tag_line } = message.params.arguments
          const who = `${game_name}#${tag_line}`
          asked.push(`opgg ${who}`)
          const holder = who === text(name) ? OPGG_ID : taken.get(who)
          if (!holder)
            return Response.json({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32600, message: 'Summoner not found' }
            })
          // The newest game of whoever goes by that Riot ID, as this source sums it up.
          const ref = reference(-played)
          const listed = {
            id: `game${played}=`,
            created_at: new Date((ref.match_creation_time + 2102) * 1000).toISOString(),
            game_map: 'SUMMONERS_RIFT',
            game_type: 'SOLORANKED',
            game_length_second: 2102,
            participants: [
              {
                summoner: { puuid: holder, game_name, tagline: tag_line },
                champion_id: ADDED.championId,
                team_key: 'BLUE',
                position: 'MID',
                items: [3173, 3036, 3814, 6699],
                spells: [12, 4],
                stats: { kill: 21, death: 4, assist: 4, result: 'LOSE' },
                rune: { primary_page_id: 8300, primary_rune_id: 8369, secondary_page_id: 8000 }
              }
            ]
          }
          const body = JSON.stringify({ data: { game_history: [listed] } })
          return reply({ content: [{ type: 'text', text: body }] })
        }
        if (target.hostname !== 'b2c-api-cdn.deeplol.gg') return new Response(null, { status: 500 })
        if (down.deeplol) return new Response(null, { status: 500 })
        if (target.pathname === '/summoner/summoner') {
          const who = `${query.get('riot_id_name')}#${query.get('riot_id_tag_line')}`
          asked.push(`profile ${who}`)
          if (limited.has(who)) return new Response(null, { status: 429 })
          const holder = hidden.has(who)
            ? undefined
            : who === text(name) || lingering.has(who)
              ? ID
              : taken.get(who)
          if (!holder) return Response.json({ msg: 'nobody' }, { status: 404 })
          return Response.json({
            summoner_basic_info_dict: {
              puu_id: holder,
              riot_id_name: query.get('riot_id_name'),
              riot_id_tag_line: query.get('riot_id_tag_line')
            }
          })
        }
        if (target.pathname === '/match/match-cached') {
          asked.push('game')
          return Response.json(record(Number(query.get('match_id')!.slice(3)) - 1000000))
        }
        // The account's games are listed for its identifier and for nothing else.
        if (query.get('puu_id') !== ID) return new Response(null, { status: 404 })
        const index = query.get('only_list') === '1'
        asked.push(index ? 'index' : `page ${query.get('offset')}`)
        const first = (index ? 0 : Number(query.get('offset'))) - played
        const list = Array.from({ length: 20 }, (_, i) => reference(first + i))
        return Response.json(
          index
            ? { match_id_list: list }
            : { match_id_list: list, match_json_list: list.map((_, i) => record(first + i)) }
        )
      }
      /** `specialist`: the registry's entry, as the release that is installed has it. */
      const install = (specialist = ADDED, memory: AccountMemory = accounts) =>
        new SpecialistHistoryController({
          specialist,
          version: 'test',
          accounts: memory,
          cache: {
            load: async () => stored.get(specialist.championId) ?? null,
            save: async (data) => void stored.set(specialist.championId, data)
          },
          enabled: () => true,
          notify: vi.fn(),
          warn,
          info,
          fetch
        })
      /** One reading while the champion stays shown, to its end, and what the card is told. */
      const read = async (controller: SpecialistHistoryController) => {
        void controller.read(true)
        await pass(15_000)
        return controller.read(false)
      }
      const named = () => asked.filter((entry) => entry.includes('#')).sort()
      return {
        asked,
        named,
        accounts,
        stored,
        info,
        warn,
        install,
        read,
        fetch,
        /**
         * The account goes by another Riot ID from now on. `lingers`: DEEPLOL goes on answering
         * to the one it left.
         */
        rename: (to: RiotId, lingers = false) => {
          if (lingers) lingering.add(text(name))
          name = to
        },
        /** Somebody else goes by this Riot ID now. */
        take: (id: RiotId) => void taken.set(text(id), 'somebody-else'),
        /** DEEPLOL does not know this Riot ID (yet), whoever goes by it. */
        hide: (id: RiotId) => void hidden.add(text(id)),
        /** DEEPLOL knows it again. */
        show: (id: RiotId) => void hidden.delete(text(id)),
        /** DEEPLOL answers a question for this Riot ID with "too many requests". */
        limit: (id: RiotId) => void limited.add(text(id)),
        down,
        /** No request is answered until the function this returns is called. */
        hold: () => {
          let release = () => {}
          gate = new Promise<void>((resolve) => (release = resolve))
          return () => {
            gate = null
            release()
          }
        },
        /** The account plays that many more games, under the Riot ID it has now. */
        play: (count: number) => {
          for (let i = 0; i < count; i++) carried.set(-++played, name)
        }
      }
    }

    it('is followed in the reading that finds its first game under the new Riot ID, with the games from both sides of the change', async () => {
      const w = renaming()
      const controller = w.install()
      const first = await w.read(controller)
      expect(first).toMatchObject({ opgg: true, deeplol: true, refreshing: false })
      expect(first.account).toBeUndefined()
      expect(first.unnamed).toBeUndefined()
      expect(first.games).toHaveLength(100)
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      // What it found on the way is remembered: the identifier, and the Riot ID it answered to.
      expect(await w.accounts.known(ADDED)).toMatchObject({
        id: ID,
        confirmed: BEFORE,
        seen: { ...BEFORE, at: reference(0).match_creation_time }
      })

      // The account changes its Riot ID and plays a game. Two hours later its card is shown.
      w.rename(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const second = await w.read(controller)
      // Nobody answers to the old Riot ID on either source. The games are still listed for the
      // identifier, the new game among them carries the new Riot ID, and both sources are asked
      // for that one in the same reading: the account answers to it on both.
      expect(w.named()).toEqual([
        `opgg ${text(AFTER)}`,
        `opgg ${text(BEFORE)}`,
        `profile ${text(AFTER)}`,
        `profile ${text(BEFORE)}`
      ])
      expect(w.asked).toEqual(expect.arrayContaining(['index', 'game']))
      expect(second).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      expect(second.lost).toBeUndefined()
      expect(second.unnamed).toBeUndefined()
      // Nothing it had is gone, and the game under the new name is there, from both sources.
      expect(second.games.length).toBeGreaterThan(100)
      expect(second.games[0]).toMatchObject({
        startedAt: reference(-1).match_creation_time,
        source: 'both'
      })
      expect(second.games.some((g) => g.startedAt === reference(0).match_creation_time)).toBe(true)
      expect((await controller.readUpdate(false, undefined)).account).toEqual(AFTER)

      // From the next check on both sources are asked for the new Riot ID, and only for it.
      await pass(61_000)
      w.asked.length = 0
      const third = await w.read(controller)
      expect(w.named()).toEqual([`opgg ${text(AFTER)}`, `profile ${text(AFTER)}`])
      expect(third).toMatchObject({ deeplol: true, opgg: true, account: AFTER })

      // The log says once that the account is followed, and names neither it nor its new Riot ID.
      expect(w.info.mock.calls).toEqual([[FOLLOWED]])
      expect(w.warn).not.toHaveBeenCalled()
      expect(JSON.stringify(w.info.mock.calls)).not.toContain(AFTER.gameName)
      expect(JSON.stringify(w.info.mock.calls)).not.toContain(ID)
      // Neither the status the windows get nor the games' file holds an identifier.
      expect(JSON.stringify(await controller.readUpdate(false, undefined))).not.toContain(ID)
      expect(JSON.stringify([...w.stored.values()])).not.toContain(ID)

      // After a restart the card names the account correctly before anything is asked, and the
      // first reading asks for the new Riot ID straight away.
      controller.dispose()
      w.asked.length = 0
      const restarted = w.install()
      expect((await restarted.read(false)).account).toEqual(AFTER)
      expect(w.asked).toEqual([])
      await pass(61_000)
      await w.read(restarted)
      expect(w.named()).toEqual([`opgg ${text(AFTER)}`, `profile ${text(AFTER)}`])
      restarted.dispose()
    })

    it('is named by nobody between its change of name and its next game, and by its new name from then on', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      // Renamed, and not played since: nothing says what the account is called now.
      w.rename(AFTER)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const between = await w.read(controller)
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      // Its games are still read by its identifier. The registry's Riot ID is no longer shown
      // as its name: both sources say nobody goes by it.
      expect(between).toMatchObject({ deeplol: true, opgg: false, unnamed: true })
      expect(between.account).toBeUndefined()
      expect(between.lost).toBeUndefined()
      expect(between.games).toHaveLength(120)
      expect(w.info.mock.calls).toEqual([[UNNAMED]])
      // The same after a restart, before anything is asked.
      controller.dispose()
      const restarted = w.install()
      expect(await restarted.read(false)).toMatchObject({ unnamed: true })
      // Its next game names it.
      w.play(1)
      await pass(2 * 3600_000)
      const named = await w.read(restarted)
      expect(named).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      expect(named.unnamed).toBeUndefined()
      expect(w.info.mock.calls).toEqual([[UNNAMED], [UNNAMED], [FOLLOWED]])
      restarted.dispose()
    })

    it('is followed although DEEPLOL goes on answering to the Riot ID it left', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      w.rename(AFTER, true)
      w.play(1)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const second = await w.read(controller)
      // DEEPLOL answered to the old Riot ID once more. The game played since carries the new
      // one, so that one is asked for as well on both sources, and the account answers to it.
      expect(w.named()).toEqual([
        `opgg ${text(AFTER)}`,
        `opgg ${text(BEFORE)}`,
        `profile ${text(AFTER)}`,
        `profile ${text(BEFORE)}`
      ])
      expect(second).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      // So the next check asks both sources for the new Riot ID, and for nothing else.
      await pass(61_000)
      w.asked.length = 0
      const third = await w.read(controller)
      expect(w.named()).toEqual([`opgg ${text(AFTER)}`, `profile ${text(AFTER)}`])
      expect(third).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      controller.dispose()
    })

    it('is named by the source that knows its new Riot ID while the other still knows only the old one', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      // DEEPLOL still answers to the old Riot ID and does not know the new one yet, although
      // the record of the game played under it is there. OP.GG knows the new one.
      w.rename(AFTER, true)
      w.hide(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const second = await w.read(controller)
      expect(w.named()).toEqual([
        `opgg ${text(AFTER)}`,
        `opgg ${text(BEFORE)}`,
        `profile ${text(AFTER)}`,
        `profile ${text(BEFORE)}`
      ])
      // The two sources answer to different Riot IDs: the one the newest game carries is the name.
      expect(second).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      // It stays so at the next check, where DEEPLOL is asked for the new one first (nobody),
      // then answers to the old one, and OP.GG lists the account under the new one at once.
      await pass(61_000)
      w.asked.length = 0
      const third = await w.read(controller)
      expect(w.named()).toEqual([
        `opgg ${text(AFTER)}`,
        `profile ${text(AFTER)}`,
        `profile ${text(BEFORE)}`
      ])
      expect(third).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      controller.dispose()
    })

    it('first read after the change, DEEPLOL knowing only the old Riot ID: named by the other source in that same reading', async () => {
      const w = renaming()
      // Renamed and played before this installation ever read the account. DEEPLOL still
      // answers to the old Riot ID and does not know the new one.
      w.rename(AFTER, true)
      w.hide(AFTER)
      w.play(3)
      await pass(4 * 3600_000)
      const controller = w.install()
      const first = await w.read(controller)
      expect(w.named()).toEqual([
        `opgg ${text(AFTER)}`,
        `opgg ${text(BEFORE)}`,
        `profile ${text(AFTER)}`,
        `profile ${text(BEFORE)}`
      ])
      expect(first).toMatchObject({ deeplol: true, opgg: true, account: AFTER })
      expect(first.games).toHaveLength(100)
      controller.dispose()
    })

    it('keeps the name when DEEPLOL alone stops answering to it for a while', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      w.rename(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      expect(await w.read(controller)).toMatchObject({ opgg: true, deeplol: true, account: AFTER })
      // DEEPLOL's question by name answers "nobody" for the Riot ID the account is followed
      // under, for three checks in a row. OP.GG lists the account under it all the while.
      w.hide(AFTER)
      for (let i = 0; i < 3; i++) {
        await pass(61_000)
        w.asked.length = 0
        const state = await w.read(controller)
        expect(state).toMatchObject({ opgg: true, deeplol: true, account: AFTER })
        expect(state.unnamed).toBeUndefined()
        // The Riot ID is still asked for on both sources.
        expect(w.named()).toEqual(
          expect.arrayContaining([`opgg ${text(AFTER)}`, `profile ${text(AFTER)}`])
        )
      }
      // And the same with OP.GG down meanwhile: one source's "nobody" settles nothing.
      w.down.opgg = true
      await pass(61_000)
      const alone = await w.read(controller)
      expect(alone).toMatchObject({ opgg: false, deeplol: true, account: AFTER })
      expect(alone.unnamed).toBeUndefined()
      // Both are back: nothing was forgotten.
      w.down.opgg = false
      w.show(AFTER)
      await pass(61_000)
      w.asked.length = 0
      expect(await w.read(controller)).toMatchObject({ opgg: true, deeplol: true, account: AFTER })
      expect(w.named()).toEqual([`opgg ${text(AFTER)}`, `profile ${text(AFTER)}`])
      expect(w.info.mock.calls).toEqual([[FOLLOWED]])
      controller.dispose()
    })

    it('does not say that an account changed its Riot ID while OP.GG lists it under the registry’s', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      // Nothing was renamed. DEEPLOL's question by name answers "nobody" all the same, and
      // then DEEPLOL goes down altogether.
      w.hide(BEFORE)
      await pass(61_000)
      const glitch = await w.read(controller)
      expect(glitch).toMatchObject({ opgg: true, deeplol: true })
      expect(glitch.unnamed).toBeUndefined()
      expect(glitch.account).toBeUndefined()
      w.down.deeplol = true
      for (let i = 0; i < 2; i++) {
        await pass(700_000)
        const state = await w.read(controller)
        expect(state).toMatchObject({ opgg: true, deeplol: false })
        expect(state.unnamed).toBeUndefined()
      }
      // Across a restart too.
      controller.dispose()
      const restarted = w.install()
      expect((await restarted.read(false)).unnamed).toBeUndefined()
      expect(w.info).not.toHaveBeenCalled()
      expect(w.warn).not.toHaveBeenCalled()
      restarted.dispose()
    })

    it('waits as the source asks when the extra question for the record’s Riot ID is one too many', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      w.rename(AFTER, true)
      w.limit(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const slowed = await w.read(controller)
      // The newest game arrived and is kept. The question for the Riot ID it carries was
      // answered with "too many requests".
      expect(w.named()).toContain(`profile ${text(AFTER)}`)
      expect(slowed).toMatchObject({ deeplol: true, refreshing: false })
      expect(slowed.games[0].startedAt).toBe(reference(-1).match_creation_time)
      // No older page follows in that reading, and nothing is asked for ten minutes.
      expect(w.asked.filter((entry) => entry.startsWith('page'))).toEqual([])
      await pass(61_000)
      w.asked.length = 0
      await w.read(controller)
      expect(w.asked).toEqual([])
      await pass(600_000)
      await w.read(controller)
      expect(w.asked.length).toBeGreaterThan(0)
      controller.dispose()
    })

    it('never takes somebody else who took over the Riot ID it left for the account', async () => {
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      w.rename(AFTER)
      w.take(BEFORE)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const state = await w.read(controller)
      // Both sources answer to the old Riot ID, with another account: neither answer is used.
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      expect(state).toMatchObject({ deeplol: true, opgg: false, unnamed: true })
      expect(state.lost).toBeUndefined()
      // The account has not played under its new name yet, so nothing names it. It is read by
      // its identifier, and the Riot ID that is somebody else's now is not shown as its own.
      expect(state.account).toBeUndefined()
      expect(state.games).toHaveLength(120)
      expect((await w.accounts.known(ADDED)).id).toBe(ID)
      controller.dispose()
    })

    it('lets go of a learnt Riot ID once somebody else answers to it', async () => {
      const THIRD: RiotId = { gameName: 'Again', tagLine: 'n3' }
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      // Followed under its new Riot ID, confirmed by both sources.
      w.rename(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      expect(await w.read(controller)).toMatchObject({ opgg: true, deeplol: true, account: AFTER })
      // It changes its Riot ID once more, has not played yet, and somebody else takes the one
      // it left.
      w.rename(THIRD)
      w.take(AFTER)
      await pass(2 * 3600_000)
      w.asked.length = 0
      const taken = await w.read(controller)
      expect(w.named()).toEqual([
        `opgg ${text(AFTER)}`,
        `opgg ${text(BEFORE)}`,
        `profile ${text(AFTER)}`,
        `profile ${text(BEFORE)}`
      ])
      // Its games are right, and the Riot ID that is somebody else's now is not shown as its
      // own: no name in the header, no link to that profile.
      expect(taken).toMatchObject({ deeplol: true, opgg: false, unnamed: true })
      expect(taken.account).toBeUndefined()
      expect(taken.games.length).toBeGreaterThan(100)
      // And that Riot ID is not asked for again: the stranger's profile and games are left alone.
      await pass(61_000)
      w.asked.length = 0
      await w.read(controller)
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      // A restart starts from the same knowledge: nothing claims the account is followed under it.
      controller.dispose()
      w.info.mockClear()
      const restarted = w.install()
      const again = await restarted.read(false)
      expect(again.unnamed).toBe(true)
      expect(again.account).toBeUndefined()
      expect(w.info.mock.calls).toEqual([[UNNAMED]])
      // Its first game under the newest Riot ID names it.
      w.play(1)
      await pass(2 * 3600_000)
      expect(await w.read(restarted)).toMatchObject({ deeplol: true, opgg: true, account: THIRD })
      restarted.dispose()
    })

    it('never shows a Riot ID that only a record carried and that nobody, or somebody else, goes by now', async () => {
      const PASSING: RiotId = { gameName: 'Passing', tagLine: 'p1' }
      const THIRD: RiotId = { gameName: 'Again', tagLine: 'n3' }
      // It took a Riot ID, played under it, left it, and somebody else took it: all before the
      // next reading.
      let w = renaming()
      let controller = w.install()
      await w.read(controller)
      w.rename(PASSING)
      w.play(1)
      w.rename(THIRD)
      w.take(PASSING)
      await pass(2 * 3600_000)
      const taken = await w.read(controller)
      expect(taken).toMatchObject({ deeplol: true, opgg: false, unnamed: true })
      expect(taken.account).toBeUndefined()
      // Not after a restart either, and the stranger is not asked about again.
      controller.dispose()
      let restarted = w.install()
      expect((await restarted.read(false)).account).toBeUndefined()
      await pass(61_000)
      w.asked.length = 0
      await w.read(restarted)
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      restarted.dispose()

      // The same, with nobody taking the Riot ID it passed through: nobody goes by it on either
      // source, for as long as the account does not play.
      vi.useRealTimers()
      vi.restoreAllMocks()
      w = renaming()
      controller = w.install()
      await w.read(controller)
      w.rename(PASSING)
      w.play(1)
      w.rename(THIRD)
      for (let i = 0; i < 3; i++) {
        await pass(2 * 3600_000)
        const state = await w.read(controller)
        expect(state).toMatchObject({ deeplol: true, opgg: false, unnamed: true })
        expect(state.account).toBeUndefined()
      }
      controller.dispose()
      restarted = w.install()
      expect((await restarted.read(false)).account).toBeUndefined()
      restarted.dispose()
    })

    it('lets go of the Riot ID it was followed under once both sources know nobody under it', async () => {
      const THIRD: RiotId = { gameName: 'Again', tagLine: 'n3' }
      const w = renaming()
      const controller = w.install()
      await w.read(controller)
      w.rename(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      expect(await w.read(controller)).toMatchObject({ opgg: true, deeplol: true, account: AFTER })
      // It changes its Riot ID once more and has not played yet. Nobody took the one it left.
      w.rename(THIRD)
      await pass(2 * 3600_000)
      const left = await w.read(controller)
      expect(left).toMatchObject({ deeplol: true, opgg: false, unnamed: true })
      expect(left.account).toBeUndefined()
      // The Riot ID that leads nowhere is neither shown nor asked for again.
      await pass(61_000)
      w.asked.length = 0
      expect((await w.read(controller)).unnamed).toBe(true)
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      controller.dispose()
    })

    it('says so when the account changed its Riot ID before it was ever read here, and reads it again once a release names it', async () => {
      const w = renaming()
      // The account was renamed before this installation first showed its champion.
      w.rename(AFTER)
      w.play(3)
      await pass(4 * 3600_000)
      const controller = w.install()
      const lost = await w.read(controller)
      expect(lost).toMatchObject({ opgg: false, deeplol: false, lost: true, games: [] })
      expect(lost.checkedAt).toBeNull()
      expect(w.named()).toEqual([`opgg ${text(BEFORE)}`, `profile ${text(BEFORE)}`])
      // Nothing was learnt, and nothing but the two questions by name was asked.
      expect(await w.accounts.known(ADDED)).toEqual({})
      expect(w.asked).toHaveLength(2)
      // The same answer at later checks is logged once.
      await pass(600_000)
      expect(await w.read(controller)).toMatchObject({ lost: true })
      expect(w.warn.mock.calls).toEqual([[LOST]])
      expect(w.info).not.toHaveBeenCalled()
      // Both sources go down for a while: it is still the account that cannot be found, not a
      // source that will be back.
      w.down.opgg = w.down.deeplol = true
      await pass(600_000)
      expect(await w.read(controller)).toMatchObject({ lost: true, opgg: false, deeplol: false })
      w.down.opgg = w.down.deeplol = false
      expect(w.warn.mock.calls).toEqual([[LOST]])
      controller.dispose()

      // A release whose registry names the account's new Riot ID reads it again.
      const renamed = { ...ADDED, ...AFTER }
      const updated = w.install(renamed)
      const found = await w.read(updated)
      expect(found).toMatchObject({ opgg: true, deeplol: true })
      expect(found.lost).toBeUndefined()
      expect(found.account).toBeUndefined()
      expect(found.games).toHaveLength(100)
      updated.dispose()
    })

    it('does not call an account lost while either source has not said that nobody goes by its Riot ID', async () => {
      const w = renaming()
      w.rename(AFTER)
      w.play(1)
      await pass(2 * 3600_000)
      // DEEPLOL says nobody goes by the Riot ID. OP.GG does not answer at all.
      w.down.opgg = true
      let controller = w.install()
      let state = await w.read(controller)
      expect(state).toMatchObject({ opgg: false, deeplol: false })
      expect(state.lost).toBeUndefined()
      controller.dispose()
      // OP.GG says so. DEEPLOL does not answer.
      w.down.opgg = false
      w.down.deeplol = true
      controller = w.install()
      state = await w.read(controller)
      expect(state).toMatchObject({ opgg: false, deeplol: false })
      expect(state.lost).toBeUndefined()
      controller.dispose()
      expect(w.warn).not.toHaveBeenCalled()
      // DEEPLOL does not know the Riot ID (yet) although the account still goes by it, and OP.GG
      // lists the account: it is read from the one source, and it is not lost.
      w.down.deeplol = false
      w.rename(BEFORE)
      w.hide(BEFORE)
      controller = w.install()
      state = await w.read(controller)
      expect(state).toMatchObject({ opgg: true, deeplol: false })
      expect(state.lost).toBeUndefined()
      expect(w.warn).not.toHaveBeenCalled()
      controller.dispose()
    })

    it('concludes nothing from a reading that was ended before its questions were answered', async () => {
      const w = renaming()
      w.rename(AFTER)
      await pass(2 * 3600_000)
      const controller = w.install()
      // The questions are on their way when the champion is left.
      const answer = w.hold()
      void controller.read(true)
      await pass(50)
      controller.cancel()
      answer()
      await pass(5_000)
      const cut = await controller.read(false)
      expect(cut.refreshing).toBe(false)
      expect(cut.lost).toBeUndefined()
      expect(w.warn).not.toHaveBeenCalled()
      expect(await w.accounts.known(ADDED)).toEqual({})
      // The next reading, left alone, finds out.
      expect(await w.read(controller)).toMatchObject({ lost: true })
      controller.dispose()

      // The same for an account that is being followed: a reading that was cut off while both
      // sources were saying "nobody" does not make it nameless.
      vi.useRealTimers()
      vi.restoreAllMocks()
      const v = renaming()
      const followed = v.install()
      await v.read(followed)
      v.rename(AFTER)
      await pass(2 * 3600_000)
      const release = v.hold()
      void followed.read(true)
      await pass(50)
      followed.cancel()
      release()
      await pass(5_000)
      const ended = await followed.read(false)
      expect(ended.unnamed).toBeUndefined()
      expect(v.info).not.toHaveBeenCalled()
      expect(await v.read(followed)).toMatchObject({ unnamed: true })
      followed.dispose()
    })

    it('keeps what it learnt about the accounts in one file next to the cache files', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'akari-specialists-'))
      const w = renaming()
      // Only the clock stays fixed: the files are written by real disk operations.
      vi.useRealTimers()
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime((reference(0).match_creation_time + 2500) * 1000)
      const histories = new SpecialistHistories({
        directory,
        version: 'test',
        enabled: () => true,
        notify: vi.fn(),
        warn: vi.fn(),
        fetch: w.fetch
      })
      try {
        await histories.read(ADDED.championId, true, 1)
        const expected = [ACCOUNT_MEMORY_FILE, specialistCacheFile(ADDED)].sort()
        await vi.waitFor(async () => expect((await readdir(directory)).sort()).toEqual(expected))
        histories.dispose()
        const file = JSON.parse(await readFile(join(directory, ACCOUNT_MEMORY_FILE), 'utf8'))
        // One entry, under the registry's pin: the account's identifier and its Riot ID.
        expect(Object.keys(file.accounts)).toEqual([ADDED.identity.deeplol])
        expect(file.accounts[ADDED.identity.deeplol]).toMatchObject({ id: ID, confirmed: BEFORE })
        // The games' file holds games and nothing that names the account.
        const games = await readFile(join(directory, specialistCacheFile(ADDED)), 'utf8')
        expect(games).not.toContain(ID)
        expect(games).not.toContain(ADDED.gameName)
      } finally {
        histories.dispose()
        await rm(directory, { force: true, recursive: true })
      }
    })
  })
})
