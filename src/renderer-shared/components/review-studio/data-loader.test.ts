import type {
  DetailedParticipantFrame,
  SgpGameDetailsLol,
  SgpGameSummaryLol
} from '@shared/types/sgp/match-history'
import { describe, expect, it, vi } from 'vitest'

import {
  type ReviewFetchApi,
  type ReviewIdentity,
  ReviewMatchCache,
  ReviewRequestPool,
  createReviewDataLoader,
  getReviewCandidate,
  matchesReviewCandidate
} from './data-loader'
import { stageReviewCard, takeReviewCard } from './review-card'
import { filterReviewMatches } from './statistics'

const identity = { puuid: 'player-3', sgpServerId: 'TENCENT_HN1' }
const positions = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']

function summary(gameId = 1, championId = 238): SgpGameSummaryLol {
  return {
    metadata: { match_id: `HN1_${gameId}` },
    json: {
      gameId,
      gameMode: 'CLASSIC',
      mapId: 11,
      queueId: 420,
      gameDuration: 1200,
      gameCreation: gameId * 1000,
      gameVersion: '16.18.1',
      endOfGameResult: 'GameComplete',
      participants: Array.from({ length: 10 }, (_, index) => ({
        participantId: index + 1,
        puuid: `player-${index + 1}`,
        teamId: index < 5 ? 100 : 200,
        teamPosition: positions[index % 5],
        individualPosition: positions[index % 5],
        championId: index === 2 ? championId : 1 + index,
        championName: `Champion${index}`,
        deaths: 0,
        win: index < 5,
        gameEndedInEarlySurrender: false
      }))
    }
  } as SgpGameSummaryLol
}

function details(gameId = 1): SgpGameDetailsLol {
  return {
    metadata: {
      match_id: `HN1_${gameId}`,
      product: 'lol',
      tags: [],
      participants: summary(gameId).json.participants.map((participant) => participant.puuid),
      timestamp: '2026-09-04T00:00:00Z',
      data_version: '2',
      info_type: 'DETAILS',
      private: false
    },
    json: {
      gameId,
      endOfGameResult: 'GameComplete',
      frameInterval: 60_000,
      participants: summary(gameId).json.participants.map(({ participantId, puuid }) => ({
        participantId,
        puuid
      })),
      frames: Array.from({ length: 21 }, (_, minute) => ({
        timestamp: minute * 60_000,
        events: [],
        participantFrames: Object.fromEntries(
          Array.from({ length: 10 }, (_, index) => [
            String(index + 1),
            {
              participantId: index + 1,
              totalGold: 500 + minute * 300,
              minionsKilled: minute * 5,
              jungleMinionsKilled: 0,
              level: Math.max(1, Math.floor(minute / 2)),
              position: { x: 7000, y: 7000 },
              championStats: { health: 500 }
            } as DetailedParticipantFrame
          ])
        )
      }))
    }
  }
}

function api(): ReviewFetchApi {
  return {
    history: vi.fn(async () => [summary()]),
    summary: vi.fn(async (_, gameId) => summary(gameId)),
    details: vi.fn(async (_, gameId) => details(gameId))
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('review data loading', () => {
  it.each(['', undefined])(
    'keeps unknown version filtering consistent from summary to analysis: %s',
    async (version) => {
      const source = api()
      const game = summary()
      Reflect.set(game.json, 'gameVersion', version)
      const candidate = getReviewCandidate(game, identity.puuid)!
      const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
      const result = await loader.loadMatch(identity, 1, new AbortController().signal, game)
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.failure.reason)
      const filter = { patch: candidate.patch }
      expect(matchesReviewCandidate(candidate, filter)).toBe(true)
      expect(filterReviewMatches([result.match], filter)).toHaveLength(1)
    }
  )

  it('refreshes both summary and timeline and discards the previous cache even after a failed refresh', async () => {
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    const previousSummary = summary()
    await loader.loadMatch(identity, 1, signal, previousSummary)
    const correctedSummary = summary()
    correctedSummary.json.gameVersion = '16.19.1'
    source.summary = vi.fn().mockResolvedValue(correctedSummary)
    source.details = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(details())
    expect((await loader.loadMatch(identity, 1, signal, previousSummary, true)).ok).toBe(false)
    const next = await loader.loadMatch(identity, 1, signal)
    expect(source.details).toHaveBeenCalledTimes(2)
    expect(source.summary).toHaveBeenCalledTimes(2)
    expect(next.ok && next.match.meta.patch).toBe('16.19')
  })
  it('shares the same game while readers are independent and cancels when the last leaves', async () => {
    const source = api()
    const delayed = deferred<SgpGameDetailsLol>()
    const read = vi.fn(
      async (_: ReviewIdentity, _id: number, _signal: AbortSignal) => delayed.promise
    )
    source.details = read
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const first = new AbortController(),
      next = new AbortController()
    const one = loader.loadMatch(identity, 1, first.signal, summary())
    const two = loader.loadMatch(identity, 1, next.signal, summary())
    await Promise.resolve()
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(1)
    const cancelled = expect(one).rejects.toMatchObject({ name: 'AbortError' })
    first.abort()
    expect(read.mock.calls[0][2].aborted).toBe(false)
    delayed.resolve(details())
    await cancelled
    expect((await two).ok).toBe(true)
  })

  it('keeps the same target isolated across a change of logged-in account', async () => {
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    const other = { ...identity, ownerPuuid: 'other' }
    await loader.loadMatch(identity, 1, signal, summary())
    await loader.loadMatch(other, 1, signal, summary())
    expect(source.details).toHaveBeenCalledTimes(2)
  })

  it('recomputes corrected summaries even when the game, role and champion stay the same', async () => {
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    await loader.loadMatch(identity, 1, signal)
    const game = summary()
    await loader.loadMatch(identity, 1, signal, game)
    expect(source.details).toHaveBeenCalledTimes(1)
    const updated = structuredClone(game)
    updated.json.participants[2].totalMinionsKilled = 250
    updated.json.participants[2].neutralMinionsKilled = 10
    const corrected = await loader.loadMatch(identity, 1, signal, updated)
    expect(corrected.ok && corrected.match.digest?.metrics.cs).toBe(260)
    expect(source.details).toHaveBeenCalledTimes(2)
  })

  it('prevents old cards or history pages from undoing an explicit correction', async () => {
    const scope = { ...identity, ownerPuuid: 'me', ownerServerId: 'TENCENT_HN1' }
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    const old = summary()
    const revised = summary()
    revised.json.participants[2].totalMinionsKilled = 225
    revised.json.participants[2].neutralMinionsKilled = 3
    source.summary = vi.fn().mockResolvedValue(revised)
    const refresh = await loader.loadMatch(scope, 1, signal, old, true)
    expect(refresh.ok && refresh.match.digest?.metrics.cs).toBe(228)
    await loader.loadMatch(scope, 2, signal, summary(2))
    stageReviewCard(scope, 1, old, details())
    const card = takeReviewCard(scope, 1)!
    const reopened = await loader.loadMatch(
      scope,
      1,
      signal,
      card.summary,
      false,
      true,
      false,
      card.details
    )
    expect(reopened.ok && reopened.match.digest?.metrics.cs).toBe(228)
    const batch = await loader.loadMatch(scope, 1, signal, structuredClone(old))
    expect(batch.ok && batch.match.digest?.metrics.cs).toBe(228)
  })

  it('does not revive a stale card after the refresh failed, even if it has a full timeline', async () => {
    const source = api()
    const signal = new AbortController().signal
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    source.summary = vi
      .fn()
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValue(summary(1, 103))
    const old = summary()
    const failed = await loader.loadMatch(identity, 1, signal, old, true)
    expect(failed).toMatchObject({ ok: false, failure: { kind: 'rateLimited' } })
    const retry = await loader.loadMatch(identity, 1, signal, old, false, true, false, details())
    expect(retry.ok && retry.match.meta.championId).toBe(103)
  })

  it('checks an expired refresh with SGP again, without affecting other viewers or servers', async () => {
    let now = 0
    const source = api()
    const me = { ...identity, ownerPuuid: 'me', ownerServerId: 'TENCENT_HN1' }
    const signal = new AbortController().signal
    const loader = createReviewDataLoader(
      source,
      new ReviewRequestPool(),
      new ReviewMatchCache(120, 100, () => now)
    )
    const initial = summary()
    source.summary = vi
      .fn()
      .mockResolvedValueOnce(summary(1, 103))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(summary(1, 222))
    await loader.loadMatch(me, 1, signal, initial, true)
    now = 101
    for (const target of [
      { ...me, ownerPuuid: 'friend' },
      { ...me, sgpServerId: 'TENCENT_HN2' }
    ]) {
      const other = await loader.loadMatch(
        target,
        1,
        signal,
        initial,
        false,
        true,
        false,
        details()
      )
      expect(other.ok && other.match.meta.championId).toBe(238)
    }
    expect(source.summary).toHaveBeenCalledTimes(1)
    const offline = await loader.loadMatch(me, 1, signal, initial, false, true, false, details())
    expect(offline).toMatchObject({ ok: false, failure: { kind: 'network' } })
    const current = await loader.loadMatch(me, 1, signal, initial)
    expect(current.ok && current.match.meta.championId).toBe(222)
    const repeat = await loader.loadMatch(me, 1, signal, summary(1, 222))
    expect(repeat.ok && repeat.match.meta.championId).toBe(222)
    expect(source.summary).toHaveBeenCalledTimes(3)
  })

  it('supersedes a shared background read with the explicit refresh', async () => {
    const source = api()
    const old = deferred<SgpGameDetailsLol>()
    source.details = vi
      .fn()
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValue(details())
    source.summary = vi.fn().mockResolvedValue(summary(1, 103))
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    const background = loader.loadMatch(identity, 1, signal, summary())
    await vi.waitFor(() => expect(source.details).toHaveBeenCalledTimes(1))
    const refresh = loader.loadMatch(identity, 1, signal, summary(), true, true)
    const both = await Promise.all([background, refresh])
    old.resolve(details())
    expect(both.map((result) => result.ok && result.match.meta.championId)).toEqual([103, 103])
    expect(source.details).toHaveBeenCalledTimes(2)
    expect(source.summary).toHaveBeenCalledTimes(1)
  })

  it('uses a verified card once, never reusing the card for another account or region', async () => {
    const game = { ...identity, ownerPuuid: 'me', ownerServerId: 'TENCENT_HN1' }
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    stageReviewCard(game, 1, summary(), details())
    expect(takeReviewCard({ ...game, ownerPuuid: 'other' }, 1)).toBeUndefined()
    expect(takeReviewCard({ ...game, sgpServerId: 'TENCENT_HN2' }, 1)).toBeUndefined()
    const card = takeReviewCard(game, 1)!
    expect(takeReviewCard(game, 1)).toBeUndefined()
    const result = await loader.loadMatch(
      game,
      1,
      signal,
      card.summary,
      false,
      true,
      false,
      card.details
    )
    expect(result.ok).toBe(true)
    expect(source.details).not.toHaveBeenCalled()
    expect(source.summary).not.toHaveBeenCalled()
  })

  it('falls back to the server if a card timeline cannot be verified', async () => {
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const result = await loader.loadMatch(
      identity,
      1,
      new AbortController().signal,
      summary(),
      false,
      true,
      false,
      details(2)
    )
    expect(result.ok).toBe(true)
    expect(source.details).toHaveBeenCalledTimes(1)
    expect(source.summary).not.toHaveBeenCalled()
  })

  it('starts fresh summary and timeline together for a previously eligible game', async () => {
    const source = api()
    const delayed = deferred<SgpGameSummaryLol>()
    source.summary = vi.fn(() => delayed.promise)
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const pending = loader.loadMatch(identity, 1, new AbortController().signal, summary(), true)
    await Promise.resolve()
    await Promise.resolve()
    expect(source.summary).toHaveBeenCalledTimes(1)
    expect(source.details).toHaveBeenCalledTimes(1)
    delayed.resolve(summary())
    expect((await pending).ok).toBe(true)
  })

  it('frees a stalled request slot and ignores the late response on timeout', async () => {
    vi.useFakeTimers()
    try {
      const source = api()
      const delayed = deferred<SgpGameDetailsLol>()
      source.details = vi
        .fn()
        .mockImplementationOnce(() => delayed.promise)
        .mockResolvedValueOnce(details(2))
        .mockResolvedValueOnce(details())
      const loader = createReviewDataLoader(
        source,
        new ReviewRequestPool(1),
        new ReviewMatchCache()
      )
      const results: number[] = []
      const controller = new AbortController()
      const first = loader.loadMatch(identity, 1, controller.signal, summary()).then((result) => {
        results.push(1)
        return result
      })
      const second = loader.loadMatch(identity, 2, controller.signal, summary(2)).then((result) => {
        results.push(2)
        return result
      })
      await vi.advanceTimersByTimeAsync(31_000)
      expect(results).toEqual([1, 2])
      expect(await first).toMatchObject({ ok: false, failure: { kind: 'network' } })
      expect((await second).ok).toBe(true)
      delayed.resolve(details())
      await vi.advanceTimersByTimeAsync(1)
      await loader.loadMatch(identity, 1, controller.signal, summary())
      expect(source.details).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('limits all callers to three active requests and removes cancelled queued work', async () => {
    const pool = new ReviewRequestPool(3)
    const gates = [deferred<number>(), deferred<number>(), deferred<number>()]
    const controllers = Array.from({ length: 4 }, () => new AbortController())
    const invoked = vi.fn()
    const requests = gates.map((gate, index) =>
      pool.run(controllers[index].signal, () => {
        invoked()
        return gate.promise
      })
    )
    const queued = pool.run(controllers[3].signal, async () => {
      invoked()
      return 99
    })
    const rejection = expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    expect(invoked).toHaveBeenCalledTimes(3)
    controllers[3].abort()
    gates.forEach((gate, index) => gate.resolve(index))
    expect(await Promise.all(requests)).toEqual([0, 1, 2])
    await rejection
    expect(invoked).toHaveBeenCalledTimes(3)
    expect(await pool.run(new AbortController().signal, async () => 4)).toBe(4)
  })

  it('caps the scan at 500 summaries, deduplicates pages and excludes ineligible games', async () => {
    const source = api()
    source.history = vi.fn(async (_, start) =>
      Array.from({ length: 100 }, (_, index) => {
        const value = summary(start === 100 ? index + 1 : start + index + 1)
        if (value.json.gameId === 1) value.json.mapId = 12
        return value
      })
    )
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const result = await loader.scanHistory(identity, new AbortController().signal)
    expect(source.history).toHaveBeenCalledTimes(5)
    expect(result.scanned).toBe(500)
    expect(result.skipped).toBe(1)
    expect(result.summaries).toHaveLength(399)
    expect(result.truncated).toBe(true)
    expect(source.details).not.toHaveBeenCalled()
  })

  it('preserves usable pages and distinguishes a network failure from an empty history', async () => {
    const source = api()
    source.history = vi.fn(async (_, start) => {
      if (start) throw new Error('offline')
      return Array.from({ length: 100 }, (_, index) => summary(index + 1))
    })
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const progress = vi.fn()
    const result = await loader.scanHistory(identity, new AbortController().signal, progress)
    expect(result.summaries).toHaveLength(100)
    expect(result.failure?.kind).toBe('network')
    expect(result.truncated).toBe(true)
    expect(progress).toHaveBeenCalledWith(100, 0, expect.any(Array))
  })

  it('never requests details for an unsupported game and detects mismatched timeline IDs', async () => {
    const source = api()
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const unsupported = summary()
    unsupported.json.queueId = 450
    expect(
      await loader.loadMatch(identity, 1, new AbortController().signal, unsupported)
    ).toMatchObject({ ok: false, failure: { kind: 'invalid' } })
    expect(source.details).not.toHaveBeenCalled()
    source.details = vi.fn(async () => details(2))
    const mismatchLoader = createReviewDataLoader(
      source,
      new ReviewRequestPool(),
      new ReviewMatchCache()
    )
    expect(await mismatchLoader.loadMatch(identity, 1, new AbortController().signal)).toMatchObject(
      { ok: false, failure: { kind: 'invalid' } }
    )
  })

  it('reuses successful timelines but retries failures and isolates server/player identity', async () => {
    const source = api()
    const getDetails = vi
      .fn()
      .mockRejectedValueOnce({ response: { status: 404 } })
      .mockImplementation(async (_, gameId) => details(gameId))
    source.details = getDetails
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    expect(await loader.loadMatch(identity, 1, signal)).toMatchObject({
      ok: false,
      failure: { kind: 'unavailable' }
    })
    const loaded = await loader.loadMatch(identity, 1, signal)
    expect(loaded.ok).toBe(true)
    expect(await loader.loadMatch(identity, 1, signal)).toEqual(
      loaded.ok ? expect.objectContaining({ match: loaded.match }) : undefined
    )
    expect(getDetails).toHaveBeenCalledTimes(2)
    await loader.loadMatch({ ...identity, sgpServerId: 'TENCENT_HN2' }, 1, signal)
    await loader.loadMatch({ ...identity, puuid: 'player-8' }, 1, signal)
    expect(getDetails).toHaveBeenCalledTimes(4)
  })

  it('expires and bounds successful cache entries', async () => {
    let now = 0
    const source = api()
    const loader = createReviewDataLoader(
      source,
      new ReviewRequestPool(),
      new ReviewMatchCache(1, 100, () => now)
    )
    const signal = new AbortController().signal
    await loader.loadMatch(identity, 1, signal)
    await loader.loadMatch(identity, 2, signal)
    await loader.loadMatch(identity, 1, signal)
    expect(source.details).toHaveBeenCalledTimes(3)
    now = 101
    await loader.loadMatch(identity, 1, signal)
    expect(source.details).toHaveBeenCalledTimes(4)
    await loader.loadMatch(identity, 1, signal, undefined, true)
    expect(source.details).toHaveBeenCalledTimes(5)
  })

  it('does not cache an incomplete timeline as a final successful response', async () => {
    const source = api()
    source.details = vi.fn(async () => {
      const partial = details()
      partial.json.frames = partial.json.frames.slice(0, 11)
      return partial
    })
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const signal = new AbortController().signal
    const result = await loader.loadMatch(identity, 1, signal)
    expect(result.ok).toBe(true)
    await loader.loadMatch(identity, 1, signal)
    expect(source.details).toHaveBeenCalledTimes(2)
  })

  it('discards a late response after cancellation rather than caching it as success', async () => {
    const source = api()
    const delayed = deferred<SgpGameDetailsLol>()
    source.details = vi
      .fn()
      .mockImplementationOnce(() => delayed.promise)
      .mockResolvedValue(details())
    const loader = createReviewDataLoader(source, new ReviewRequestPool(), new ReviewMatchCache())
    const controller = new AbortController()
    const request = loader.loadMatch(identity, 1, controller.signal, summary())
    const rejection = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    await Promise.resolve()
    controller.abort()
    delayed.resolve(details())
    await rejection
    expect((await loader.loadMatch(identity, 1, new AbortController().signal, summary())).ok).toBe(
      true
    )
    expect(source.details).toHaveBeenCalledTimes(2)
  })

  it('filters candidate metadata consistently and does not invent an ambiguous lane opponent', () => {
    const game = summary()
    const candidate = getReviewCandidate(game, identity.puuid)!
    expect(
      matchesReviewCandidate(candidate, {
        championId: 238,
        position: 'MIDDLE',
        patch: '16.18',
        queueId: 420,
        opponentChampionId: 8
      })
    ).toBe(true)
    expect(matchesReviewCandidate(candidate, { position: 'TOP' })).toBe(false)
    game.json.participants[0].teamPosition = 'MIDDLE'
    expect(getReviewCandidate(game, identity.puuid)?.opponentChampionId).toBeNull()
  })
})
