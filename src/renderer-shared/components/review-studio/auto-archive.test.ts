import { describe, expect, it, vi } from 'vitest'

import { parseReviewMatch } from './analysis'
import { type ReviewArchiveScope, readReviewArchive, writeReviewArchive } from './archive'
import { planReviewAutoArchive, runReviewAutoArchive } from './auto-archive'
import { type ReviewFetchApi, ReviewMatchCache, createReviewDataLoader } from './data-loader'
import { createReviewFixture } from './test-fixtures'

const identity = { puuid: 'player-8', sgpServerId: 'TEST' }
const scope: ReviewArchiveScope = {
  ownerPuuid: 'player-8',
  ownerServerId: 'TEST',
  targetPuuid: 'player-8',
  targetServerId: 'TEST'
}

function memoryStorage() {
  const values = new Map<string, unknown>()
  return {
    get: vi.fn(async (namespace: string, key: string) => values.get(`${namespace}:${key}`) ?? null),
    set: vi.fn(async (namespace: string, key: string, value: unknown) => {
      values.set(`${namespace}:${key}`, structuredClone(value))
    })
  }
}

function setup(gameIds: number[]) {
  const games = new Map(
    gameIds.map((gameId) => {
      const fixture = createReviewFixture({ gameId })
      fixture.summary.json.gameCreation = 1_780_000_000_000 + gameId * 1000
      return [gameId, fixture]
    })
  )
  const api = {
    history: vi.fn(async (_identity: unknown, _start: number, count: number) =>
      [...games.values()]
        .map((game) => game.summary)
        .sort((a, b) => b.json.gameCreation - a.json.gameCreation)
        .slice(0, count)
    ),
    summary: vi.fn(async (_identity: unknown, gameId: number) => games.get(gameId)!.summary),
    details: vi.fn(async (_identity: unknown, gameId: number) => games.get(gameId)!.details)
  } satisfies ReviewFetchApi
  const storage = memoryStorage()
  const run = (
    options: Partial<Parameters<typeof runReviewAutoArchive>[0]> & { skipped?: Set<number> } = {}
  ) =>
    runReviewAutoArchive({
      identity,
      scope,
      api,
      storage,
      signal: new AbortController().signal,
      historyCount: 20,
      maxGames: 5,
      skipped: new Set(),
      failures: new Map(),
      // 每个测试用自己的缓存，避免互相借到对局。
      loader: createReviewDataLoader(api, undefined, new ReviewMatchCache()),
      ...options
    })
  const archivedIds = async () =>
    (await readReviewArchive(storage, scope)).map((record) => record.match.meta.gameId)
  return { games, api, storage, run, archivedIds }
}

describe('planReviewAutoArchive', () => {
  it('keeps eligible games that are neither archived nor skipped, newest first', () => {
    const { games } = setup([1, 2, 3, 4, 5])
    const summaries = [...games.values()].map((game) => game.summary)
    summaries[1].json.queueId = 450
    summaries.push(summaries[4])

    const planned = planReviewAutoArchive(summaries, 'player-8', new Set([3]), new Set([4]))

    expect(planned.map((summary) => summary.json.gameId)).toEqual([5, 1])
  })

  it('ignores games the player did not take part in', () => {
    const { games } = setup([1])
    expect(
      planReviewAutoArchive([games.get(1)!.summary], 'stranger', new Set(), new Set())
    ).toEqual([])
  })
})

describe('runReviewAutoArchive', () => {
  it('archives the games that are missing, with their per-game numbers', async () => {
    const { run, storage, archivedIds } = setup([1, 2, 3])

    await expect(run()).resolves.toEqual({ scanned: 3, archived: 3, failed: 0, remaining: 0 })

    expect(await archivedIds()).toEqual([3, 2, 1])
    const records = await readReviewArchive(storage, scope)
    expect(records.every((record) => record.match.digest !== null)).toBe(true)
    expect(storage.set).toHaveBeenCalledTimes(1)
  })

  it('does not read a game twice', async () => {
    const { run, api } = setup([1, 2])
    await run()
    api.details.mockClear()

    await expect(run()).resolves.toEqual({ scanned: 2, archived: 0, failed: 0, remaining: 0 })

    expect(api.details).not.toHaveBeenCalled()
  })

  it('stops at the per-run limit and continues with the next run', async () => {
    const { run, archivedIds } = setup([1, 2, 3, 4, 5])

    await expect(run({ maxGames: 2 })).resolves.toMatchObject({ archived: 2, remaining: 3 })
    expect(await archivedIds()).toEqual([5, 4])

    await expect(run({ maxGames: 2 })).resolves.toMatchObject({ archived: 2, remaining: 1 })
    expect(await archivedIds()).toEqual([5, 4, 3, 2])
  })

  it('only looks at the requested number of history entries', async () => {
    const { run, api, archivedIds } = setup([1, 2, 3, 4])

    await run({ historyCount: 2 })

    expect(api.history).toHaveBeenCalledWith(identity, 0, 2, expect.anything())
    expect(await archivedIds()).toEqual([4, 3])
  })

  it('reads a game again when its old record has no per-game numbers', async () => {
    const { games, run, storage } = setup([1, 2])
    const fixture = games.get(1)!
    const parsed = parseReviewMatch(fixture.summary, fixture.details, 'player-8', 'TEST')
    if (!parsed.ok) throw new Error('fixture did not parse')
    await writeReviewArchive(storage, scope, [{ ...parsed.match, digest: null }])
    expect((await readReviewArchive(storage, scope))[0].match.digest).toBeNull()

    await expect(run()).resolves.toMatchObject({ archived: 2 })

    const records = await readReviewArchive(storage, scope)
    expect(records.map((record) => record.match.digest !== null)).toEqual([true, true])
  })

  it('remembers a game the server cannot provide and moves on', async () => {
    const { run, api, archivedIds } = setup([1, 2, 3])
    api.details.mockImplementation(async (_identity: unknown, gameId: number) => {
      if (gameId === 2) throw Object.assign(new Error('gone'), { response: { status: 404 } })
      return setup([gameId]).games.get(gameId)!.details
    })
    const skipped = new Set<number>()

    await expect(run({ skipped })).resolves.toEqual({
      scanned: 3,
      archived: 2,
      failed: 1,
      remaining: 0
    })

    expect([...skipped]).toEqual([2])
    expect(await archivedIds()).toEqual([3, 1])
    api.details.mockClear()
    await run({ skipped })
    expect(api.details).not.toHaveBeenCalled()
  })

  it.each([401, 403, 429])(
    'stops on a server-wide %s without blacklisting any game',
    async (status) => {
      const { run, api, archivedIds } = setup([1, 2, 3])
      const skipped = new Set<number>()
      const failures = new Map<number, number>()
      api.details.mockRejectedValueOnce({ response: { status } })
      await expect(run({ skipped, failures })).resolves.toMatchObject({
        archived: 0,
        failed: 1,
        blocked: true
      })
      expect(api.details).toHaveBeenCalledTimes(1)
      expect(skipped.size + failures.size).toBe(0)
      await run({ skipped, failures })
      expect(await archivedIds()).toEqual([3, 2, 1])
    }
  )

  it('repairs an archived unknown catalogue and does not download the corrected result again', async () => {
    const { games, api, run, storage } = setup([1])
    const fixture = games.get(1)!
    const parsed = parseReviewMatch(
      fixture.summary,
      fixture.details,
      identity.puuid,
      identity.sgpServerId
    )
    if (!parsed.ok || !parsed.match.digest) throw new Error('missing digest')
    parsed.match.digest.itemsKnown = false
    await writeReviewArchive(storage, scope, [parsed.match])
    await run()
    await run()
    expect(api.details).toHaveBeenCalledTimes(1)
    expect((await readReviewArchive(storage, scope))[0].match.digest?.itemsKnown).not.toBe(false)
  })

  it('stops on a network failure, keeps what it has and tries the game again later', async () => {
    const { run, api, archivedIds } = setup([1, 2, 3])
    api.details.mockImplementationOnce(
      async (_identity: unknown, gameId: number) => setup([gameId]).games.get(gameId)!.details
    )
    api.details.mockImplementationOnce(async () => {
      throw new Error('network down')
    })
    const skipped = new Set<number>()

    await expect(run({ skipped })).resolves.toEqual({
      scanned: 3,
      archived: 1,
      failed: 1,
      remaining: 1
    })

    expect(skipped.size).toBe(0)
    expect(await archivedIds()).toEqual([3])
    await expect(run({ skipped })).resolves.toMatchObject({ archived: 2, failed: 0 })
    expect(await archivedIds()).toEqual([3, 2, 1])
  })

  it('gives up on a game after three failed reads in a row so the games behind it get archived', async () => {
    const { run, api, archivedIds } = setup([1, 2, 3])
    // 最新的一局每次都读不出来，服务器一直报错。
    const original = api.details.getMockImplementation()!
    api.details.mockImplementation(async (target: unknown, gameId: number) => {
      if (gameId === 3) throw Object.assign(new Error('broken'), { response: { status: 500 } })
      return original(target, gameId)
    })
    const skipped = new Set<number>()
    const failures = new Map<number, number>()

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(run({ skipped, failures })).resolves.toEqual({
        scanned: 3,
        archived: 0,
        failed: 1,
        remaining: 2
      })
    }
    expect(skipped.size).toBe(0)
    expect(await archivedIds()).toEqual([])

    // 第三次还是读不出来：本次启动里不再试它，排在后面的对局照常存档。
    await expect(run({ skipped, failures })).resolves.toEqual({
      scanned: 3,
      archived: 2,
      failed: 1,
      remaining: 0
    })
    expect([...skipped]).toEqual([3])
    expect(await archivedIds()).toEqual([2, 1])

    api.details.mockClear()
    await expect(run({ skipped, failures })).resolves.toMatchObject({ archived: 0, failed: 0 })
    expect(api.details).not.toHaveBeenCalled()
  })

  it('reads a game whose numbers cannot be kept only once, also beyond the per-run limit', async () => {
    const { run, api, storage } = setup([1, 2, 3, 4, 5, 6, 7])
    // 这些对局的单局数字里有一个存不下来的值，存档后等于没有单局数字。不用缓存，每次读取都会请求。
    const loader = createReviewDataLoader(api, undefined, new ReviewMatchCache(0))
    const loadMatch: typeof loader.loadMatch = async (...args) => {
      const result = await loader.loadMatch(...args)
      if (result.ok) result.match.digest!.metrics.csPerMinute = Number.NaN
      return result
    }
    const skipped = new Set<number>()

    await expect(run({ skipped, loader: { loadMatch } })).resolves.toMatchObject({
      archived: 5,
      remaining: 2
    })
    await expect(run({ skipped, loader: { loadMatch } })).resolves.toMatchObject({
      archived: 2,
      remaining: 0
    })
    const records = await readReviewArchive(storage, scope)
    expect(records.map((record) => record.match.meta.gameId)).toEqual([7, 6, 5, 4, 3, 2, 1])
    expect(records.every((record) => record.match.digest === null)).toBe(true)

    // 之后再看战绩，这些对局不会被重新下载，也就不会引出下一轮。
    api.details.mockClear()
    await expect(run({ skipped, loader: { loadMatch } })).resolves.toEqual({
      scanned: 7,
      archived: 0,
      failed: 0,
      remaining: 0
    })
    expect(api.details).not.toHaveBeenCalled()
  })

  it('fails without touching the archive when history cannot be read', async () => {
    const { run, api, storage } = setup([1])
    api.history.mockRejectedValueOnce(new Error('history down'))

    await expect(run()).rejects.toThrow('history down')

    expect(storage.set).not.toHaveBeenCalled()
  })

  it('keeps the games already read when it is cancelled halfway', async () => {
    const { run, api, archivedIds } = setup([1, 2, 3])
    const controller = new AbortController()
    const original = api.details.getMockImplementation()!
    api.details.mockImplementation(async (target: unknown, gameId: number) => {
      const result = await original(target, gameId)
      if (gameId === 2) controller.abort()
      return result
    })

    await expect(run({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })

    expect(await archivedIds()).toEqual([3])
  })

  it('does nothing when it is cancelled before it starts', async () => {
    const { run, api } = setup([1])
    const controller = new AbortController()
    controller.abort()

    await expect(run({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })

    expect(api.history).not.toHaveBeenCalled()
  })
})
