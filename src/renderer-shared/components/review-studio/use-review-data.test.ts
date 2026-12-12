import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import type { SummonerInfo } from '@shared/types/league-client/summoner'
import type { SgpGameSummaryLol } from '@shared/types/sgp/match-history'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import type { ReviewMatch } from './types'
import { useReviewData } from './use-review-data'

const fake = vi.hoisted(() => ({
  load: vi.fn(),
  scan: vi.fn(),
  read: vi.fn(),
  write: vi.fn()
}))
vi.mock('@renderer-shared/shards', () => ({
  useInstance: () => ({ api: { matchHistoryQuery: {} } })
}))
vi.mock('@renderer-shared/shards/sgp', () => ({ SgpRenderer: class {} }))
vi.mock('@renderer-shared/shards/setting-utils', () => ({ SettingUtilsRenderer: class {} }))
vi.mock('./data-loader', async (original) => ({
  ...(await original<typeof import('./data-loader')>()),
  createReviewDataLoader: () => ({ scanHistory: fake.scan, loadMatch: fake.load })
}))
vi.mock('./archive', async (original) => ({
  ...(await original<typeof import('./archive')>()),
  readReviewArchive: fake.read,
  writeReviewArchive: fake.write
}))

function match(gameId: number, puuid = 'player-3'): ReviewMatch {
  return {
    meta: {
      gameId,
      puuid,
      sgpServerId: 'TENCENT_HN1',
      gameCreation: gameId * 1000,
      gameDuration: 1200,
      queueId: 420,
      patch: '16.18',
      championId: 238,
      position: 'MIDDLE',
      participantId: 3,
      teamId: 100,
      opponentId: 8,
      opponentChampionId: 8,
      win: true
    },
    participants: [],
    frames: [],
    events: [],
    moments: [],
    snapshots: [],
    quality: {
      expectedFrames: 21,
      missingFrames: 0,
      timelineCoverage: 1,
      validGoldSnapshots: 3,
      validCsSnapshots: 3,
      validTeamSnapshots: 3,
      eventCoverage: 'complete',
      warnings: []
    }
  }
}

function summary(gameId: number): SgpGameSummaryLol {
  return {
    json: {
      gameId,
      gameCreation: gameId * 1000,
      gameDuration: 1200,
      queueId: 420,
      mapId: 11,
      gameMode: 'CLASSIC',
      gameVersion: '16.18',
      participants: Array.from({ length: 10 }, (_, i) => ({
        participantId: i + 1,
        puuid: `player-${i + 1}`,
        teamId: i < 5 ? 100 : 200,
        teamPosition: ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'][i % 5],
        championId: i === 2 ? 238 : i + 1,
        win: i < 5
      }))
    }
  } as SgpGameSummaryLol
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function setup(persistArchive = true) {
  const scope = effectScope()
  const puuid = ref('player-3')
  const active = ref(true)
  const server = ref('TENCENT_HN1')
  const data = scope.run(() =>
    useReviewData({ puuid, active, sgpServerId: server, persistArchive })
  )!
  return { scope, puuid, active, server, data }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.resetAllMocks()
  fake.read.mockResolvedValue([])
  fake.write.mockImplementation(async (_, __, matches: ReviewMatch[]) =>
    matches.map((value) => ({ match: value, savedAt: 1 }))
  )
  const sgps = useSgpStore()
  sgps.availability.sgpServerId = 'TENCENT_HN1'
  sgps.isTokenReady = true
  sgps.leagueServers = {
    updatedAt: '',
    servers: {
      TENCENT_HN1: { matchHistory: 'https://example.test/history', common: '', isTencent: true },
      EUW1: { matchHistory: 'https://example.test/history', common: '', isTencent: false }
    },
    serverNames: {}
  }
  useLeagueClientStore().summoner.me = { puuid: 'local-owner' } as SummonerInfo
})

describe('review data lifecycle', () => {
  function scan(ids = [2, 1]) {
    return {
      summaries: ids.map((id) => summary(id)),
      scanned: ids.length,
      skipped: 0,
      truncated: false,
      failure: null
    }
  }

  it('keeps the single view and the history selector consistent after reanalysing corrected results', async () => {
    const corrected = match(1)
    corrected.meta.win = false
    const { data, scope } = setup()
    fake.scan.mockResolvedValue(scan([1]))
    fake.load.mockResolvedValueOnce({ ok: true, match: match(1) })
    await data.scanHistory()
    await data.loadMatch(1)
    fake.load.mockResolvedValueOnce({ ok: true, match: corrected })
    await data.analyze({})
    expect(data.matches.value[0].meta.win).toBe(false)
    expect(data.candidates.value[0].win).toBe(false)
    expect(data.selectedMatch.value?.meta.win).toBe(false)
    expect(data.archivedMatches.value[0].meta.win).toBe(false)
    scope.stop()
  })

  it('continues a batch while opening another game, with separate cancellation', async () => {
    fake.scan.mockResolvedValue(scan())
    const waiting = deferred<{ ok: true; match: ReviewMatch }>()
    fake.load.mockImplementation(async (_, id) =>
      id === 2 ? waiting.promise : { ok: true, match: match(id) }
    )
    const { data, scope } = setup()
    const batch = data.analyze({})
    await vi.waitFor(() => expect(data.matches.value).toHaveLength(1))
    const signal = fake.load.mock.calls[0][2]
    await data.loadMatch(5)
    expect(signal.aborted).toBe(false)
    expect(data.selectedMatch.value?.meta.gameId).toBe(5)
    expect(data.progress.value.phase).toBe('timelines')
    waiting.resolve({ ok: true, match: match(2) })
    await batch
    expect(data.matches.value.map((m) => m.meta.gameId)).toEqual([2, 1])
    expect(data.selectedMatch.value?.meta.gameId).toBe(5)
    expect(data.progress.value.succeeded).toBe(2)
    scope.stop()
  })

  it.each(['closed', 'token', 'cancelled'])(
    'resumes only the unfinished games after %s and saves completions once',
    async (reason) => {
      fake.scan.mockResolvedValue(scan())
      fake.load.mockImplementation(async (_, id, signal: AbortSignal) =>
        id === 2
          ? new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(new DOMException('', 'AbortError')))
            )
          : { ok: true, match: match(id) }
      )
      const { data, scope, active } = setup()
      const running = data.analyze({})
      await vi.waitFor(() => expect(data.matches.value).toHaveLength(1))
      if (reason === 'closed') active.value = false
      else if (reason === 'token') useSgpStore().isTokenReady = false
      else data.cancel()
      await nextTick()
      await running
      active.value = true
      useSgpStore().isTokenReady = true
      await nextTick()
      expect(data.interruption?.value).toBe(reason)
      expect(data.remaining?.value).toBe(1)
      expect(fake.write).toHaveBeenCalledTimes(1)
      fake.load.mockResolvedValueOnce({ ok: true, match: match(3) })
      await data.loadMatch(3)
      expect(data.interruption.value).toBe(reason)
      fake.load.mockResolvedValueOnce({ ok: true, match: match(2) })
      await data.retryFailed()
      expect(fake.load.mock.calls.map((c) => c[1])).toEqual([2, 1, 3, 2])
      expect(data.remaining.value).toBe(0)
      expect(fake.write.mock.calls.at(-1)?.[2].map((m: ReviewMatch) => m.meta.gameId)).toEqual([2])
      scope.stop()
      expect(fake.write).toHaveBeenCalledTimes(3)
    }
  )

  it.each(['cancel', 'error'])(
    'preserves a complete history during a refresh interrupted by %s',
    async (mode) => {
      fake.scan
        .mockResolvedValueOnce(scan([3, 2, 1]))
        .mockImplementationOnce(async (_, signal, partial) => {
          partial(1, 0, [summary(4)])
          if (mode === 'error')
            return {
              ...scan([4]),
              failure: { kind: 'network', reason: 'offline' },
              truncated: true
            }
          return new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new DOMException('', 'AbortError')))
          )
        })
      const { data, scope } = setup()
      await data.scanHistory()
      const refresh = data.scanHistory()
      if (mode === 'cancel') data.cancel()
      await refresh
      expect(data.candidates.value.map((c) => c.gameId)).toEqual([3, 2, 1])
      expect(data.historyReady.value).toBe(true)
      fake.scan.mockResolvedValueOnce(scan([4]))
      await data.scanHistory()
      expect(data.candidates.value.map((c) => c.gameId)).toEqual([4])
      scope.stop()
    }
  )

  it('stops issuing requests after the server refuses a batch and resumes the missing games', async () => {
    fake.scan.mockResolvedValue(scan([6, 5, 4, 3, 2, 1]))
    fake.load.mockImplementation(async (_, gameId) => ({
      ok: false,
      failure: { kind: 'access', gameId, reason: 'login' }
    }))
    const { data, scope } = setup()
    await data.analyze({})
    expect(fake.load).toHaveBeenCalledTimes(3)
    expect(data.remaining.value).toBe(6)
    expect(data.interruption.value).toBe('unavailable')
    fake.load.mockImplementation(async (_, gameId) => ({ ok: true, match: match(gameId) }))
    await data.retryFailed()
    expect(data.matches.value).toHaveLength(6)
    expect(data.remaining.value).toBe(0)
    scope.stop()
  })

  it('finishes a failed batch entry opened individually without offering a redundant retry', async () => {
    fake.scan.mockResolvedValue(scan([1]))
    fake.load.mockResolvedValueOnce({
      ok: false,
      failure: { kind: 'network', gameId: 1, reason: 'retry' }
    })
    const { data, scope } = setup()
    await data.analyze({})
    fake.load.mockResolvedValueOnce({ ok: true, match: match(1) })
    await data.loadMatch(1)
    expect(data.remaining.value).toBe(0)
    expect(data.failures.value).toHaveLength(0)
    expect(data.matches.value.map((m) => m.meta.gameId)).toEqual([1])
    scope.stop()
  })

  it('keeps a failed save visible across another successful read and retries only missing writes', async () => {
    const { scope, data } = setup()
    fake.load.mockImplementation(async (_, id) => ({ ok: true, match: match(id) }))
    fake.write.mockRejectedValueOnce(new Error('disk'))
    await data.loadMatch(1)
    expect(data.archiveStatus.value).toBe('error')
    await data.loadMatch(2)
    expect(data.archiveError.value).not.toBe('')
    await data.retryArchive()
    expect(
      fake.write.mock.calls.at(-1)?.[2].map((value: ReviewMatch) => value.meta.gameId)
    ).toEqual([1])
    expect(data.archiveError.value).toBe('')
    expect(data.archiveStatus.value).toBe('saved')
    scope.stop()
  })

  it('allows a retry when the very first history request failed', async () => {
    fake.scan
      .mockResolvedValueOnce({
        ...scan([]),
        failure: { kind: 'network', reason: 'offline' },
        truncated: true
      })
      .mockResolvedValueOnce(scan([4]))
    const { data, scope } = setup()
    await data.scanHistory()
    expect(data.historyReady.value).toBe(false)
    fake.load.mockResolvedValueOnce({ ok: true, match: match(4) })
    await data.analyze({})
    expect(fake.scan).toHaveBeenCalledTimes(2)
    expect(data.matches.value[0].meta.gameId).toBe(4)
    scope.stop()
  })

  it('shows a lost credential during a single read and rejects a stale result after restoration', async () => {
    const waiting = deferred<{ ok: true; match: ReviewMatch }>()
    fake.load.mockReturnValueOnce(waiting.promise)
    const { scope, data } = setup()
    const pending = data.loadMatch(10)
    useSgpStore().isTokenReady = false
    await nextTick()
    useSgpStore().isTokenReady = true
    await nextTick()
    waiting.resolve({ ok: true, match: match(10) })
    expect(await pending).toBeNull()
    expect(data.error.value).toContain('凭据')
    expect(data.busy.value).toBe(false)
    scope.stop()
  })

  it('does not re-save completed matches on close or scope disposal', async () => {
    fake.scan.mockResolvedValueOnce(scan([8]))
    fake.load.mockResolvedValueOnce({ ok: true, match: match(8) })
    const { data, scope, active } = setup()
    await data.analyze({})
    active.value = false
    await nextTick()
    scope.stop()
    expect(fake.write).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed refresh reviewable, but never presents the previous game after an unavailable selection', async () => {
    fake.load
      .mockResolvedValueOnce({ ok: true, match: match(1) })
      .mockResolvedValueOnce({ ok: false, failure: { reason: 'offline' } })
    const { scope, data } = setup()
    await data.loadMatch(1)
    await data.loadMatch(1, true)
    expect(data.selectedMatch.value?.meta.gameId).toBe(1)
    expect(data.error.value).toBe('offline')
    useSgpStore().isTokenReady = false
    await nextTick()
    await data.loadMatch(2)
    expect(data.selectedMatch.value).toBeNull()
    scope.stop()
  })
  it('archives completed games under the captured old account when an incomplete batch is cancelled', async () => {
    fake.scan.mockResolvedValue({
      summaries: [summary(2), summary(1)],
      scanned: 2,
      skipped: 0,
      truncated: false,
      failure: null
    })
    fake.load.mockImplementation(async (_, gameId: number, signal: AbortSignal) => {
      if (gameId === 1) return { ok: true, match: match(1) }
      return new Promise((_, reject) =>
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('cancelled', 'AbortError')),
          { once: true }
        )
      )
    })
    const { scope, puuid, data } = setup()
    const running = data.analyze({ championId: 238 })
    await vi.waitFor(() => expect(data.matches.value).toHaveLength(1))
    puuid.value = 'player-8'
    await nextTick()
    await running
    expect(fake.write).toHaveBeenCalledTimes(1)
    expect(fake.write.mock.calls[0][1].targetPuuid).toBe('player-3')
    expect(fake.write.mock.calls[0][2].map((value: ReviewMatch) => value.meta.gameId)).toEqual([1])
    expect(data.archivedMatches.value).toEqual([])
    scope.stop()
  })

  it('reads the archive again when the studio is opened again', async () => {
    fake.read.mockResolvedValueOnce([{ match: match(1), savedAt: 1 }])
    const { scope, active, data } = setup()
    await vi.waitFor(() => expect(data.archivedMatches.value).toHaveLength(1))

    // Games were archived in the background while the studio was closed.
    active.value = false
    await nextTick()
    const reread = deferred<Array<{ match: ReviewMatch; savedAt: number }>>()
    fake.read.mockReturnValueOnce(reread.promise)
    active.value = true
    await nextTick()

    // The list stays on screen while the archive is read again.
    expect(data.archivedMatches.value.map((value) => value.meta.gameId)).toEqual([1])
    reread.resolve([
      { match: match(1), savedAt: 1 },
      { match: match(2), savedAt: 2 }
    ])
    await vi.waitFor(() =>
      expect(data.archivedMatches.value.map((value) => value.meta.gameId)).toEqual([1, 2])
    )
    scope.stop()
  })

  it('keeps the secondary renderer read-only for archives', async () => {
    fake.load.mockResolvedValueOnce({ ok: true, match: match(1) })
    const { scope, data } = setup(false)
    await data.loadMatch(1)
    expect(fake.read).not.toHaveBeenCalled()
    expect(fake.write).not.toHaveBeenCalled()
    scope.stop()
  })

  it('does not let an old player response replace or archive the new player view', async () => {
    const pending = deferred<{ ok: true; match: ReviewMatch }>()
    fake.load
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, match: match(2, 'player-8') })
    const { scope, puuid, data } = setup()
    const old = data.loadMatch(1)
    puuid.value = 'player-8'
    await nextTick()
    expect(fake.load.mock.calls[0][2].aborted).toBe(true)
    await data.loadMatch(2)
    pending.resolve({ ok: true, match: match(1) })
    expect(await old).toBeNull()
    expect(data.selectedMatch.value?.meta.gameId).toBe(2)
    expect(fake.write).toHaveBeenCalledTimes(1)
    expect(fake.write.mock.calls[0][1].targetPuuid).toBe('player-8')
    scope.stop()
  })

  it('cancels a hidden studio and discards its late result', async () => {
    const pending = deferred<{ ok: true; match: ReviewMatch }>()
    fake.load.mockReturnValueOnce(pending.promise)
    const { scope, active, data } = setup()
    const request = data.loadMatch(1)
    active.value = false
    await nextTick()
    expect(fake.load.mock.calls[0][2].aborted).toBe(true)
    pending.resolve({ ok: true, match: match(1) })
    expect(await request).toBeNull()
    expect(data.selectedMatch.value).toBeNull()
    expect(data.busy.value).toBe(false)
    expect(fake.write).not.toHaveBeenCalled()
    scope.stop()
  })

  it('keeps successes visible and retries only failed games', async () => {
    fake.scan.mockResolvedValue({
      summaries: [summary(2), summary(1)],
      scanned: 2,
      skipped: 0,
      truncated: false,
      failure: null
    })
    fake.load.mockImplementation(async (_, gameId: number) =>
      gameId === 1
        ? { ok: true, match: match(1) }
        : { ok: false, failure: { gameId, kind: 'network', reason: 'offline' } }
    )
    const { scope, data } = setup()
    await data.analyze({ championId: 238 }, 20)
    expect(data.matches.value.map((value) => value.meta.gameId)).toEqual([1])
    expect(data.progress.value.failed).toBe(1)
    fake.load.mockResolvedValueOnce({ ok: true, match: match(2) })
    await data.retryFailed()
    expect(fake.load.mock.calls.map((call) => call[1])).toEqual([2, 1, 2])
    expect(data.matches.value.map((value) => value.meta.gameId)).toEqual([2, 1])
    expect(data.failures.value).toEqual([])
    const corrected = match(2)
    corrected.snapshots = [
      {
        minute: 10,
        timestamp: 600_000,
        personalGoldDiff: 500,
        personalCsDiff: 12,
        teamGoldDiff: 900
      }
    ]
    fake.load.mockResolvedValueOnce({ ok: true, match: corrected })
    await data.loadMatch(2, true)
    expect(data.matches.value[0]).toEqual(corrected)
    expect(fake.load.mock.calls.at(-1)?.[4]).toBe(true)
    expect(data.matches.value).toHaveLength(2)
    scope.stop()
  })

  it('gates missing credentials and unsupported cross-region access before requests', async () => {
    const { scope, server, data } = setup()
    useSgpStore().isTokenReady = false
    await data.loadMatch(1)
    expect(data.availability.value.kind).toBe('token')
    expect(fake.load).not.toHaveBeenCalled()
    useSgpStore().isTokenReady = true
    server.value = 'EUW1'
    await nextTick()
    await data.loadMatch(1)
    expect(data.availability.value.kind).toBe('region')
    expect(fake.load).not.toHaveBeenCalled()
    scope.stop()
  })
})
