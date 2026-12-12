import type { SgpGameDetailsLol, SgpGameSummaryLol } from '@shared/types/sgp/match-history'

import {
  getReviewPatch,
  getReviewSummaryEligibility,
  normalizeReviewPosition,
  parseReviewMatch
} from './analysis'
import { forgetHistoryTimeline, historyTimeline, sameReviewSummary } from './history-timelines'
import type { ReviewCoreItemResolver } from './match-facts'
import type { ReviewItemKindResolver } from './match-report'
import type { ReviewFilter, ReviewMatch, ReviewPosition } from './types'

export interface ReviewIdentity {
  /** Locally scoped cache keys only. Never sent to the match history endpoints. */
  ownerPuuid?: string
  ownerServerId?: string
  puuid: string
  sgpServerId: string
}

export interface ReviewCandidate {
  gameId: number
  championId: number
  position: ReviewPosition
  opponentChampionId: number | null
  queueId: number
  patch: string
  gameCreation: number
  win: boolean
}

export interface ReviewFetchApi {
  history(
    identity: ReviewIdentity,
    start: number,
    count: number,
    signal: AbortSignal
  ): Promise<SgpGameSummaryLol[]>
  summary(identity: ReviewIdentity, gameId: number, signal: AbortSignal): Promise<SgpGameSummaryLol>
  details(identity: ReviewIdentity, gameId: number, signal: AbortSignal): Promise<SgpGameDetailsLol>
  /** Item catalogue lookup for the first completed item; omit when no catalogue is available. */
  coreItem?: ReviewCoreItemResolver
  /** Item catalogue lookup that classifies every purchase of the build path. */
  itemKind?: ReviewItemKindResolver
}

export interface ReviewLoadProgress {
  phase: 'idle' | 'history' | 'timelines' | 'single'
  scanned: number
  target: number
  attempted: number
  succeeded: number
  failed: number
  skipped: number
  truncated: boolean
}

export interface ReviewLoadFailure {
  gameId: number
  kind: 'network' | 'unavailable' | 'invalid' | 'access' | 'rateLimited'
  reason: string
}

export function reviewAbortError() {
  return new DOMException('复盘读取已取消', 'AbortError')
}

export function assertReviewNotAborted(signal: AbortSignal) {
  if (signal.aborted) throw reviewAbortError()
}

export function isReviewAbort(error: unknown) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'CanceledError')
}

/** Request timeout starts when a slot opens, not while a batch is waiting its turn. */
export const REVIEW_REQUEST_TIMEOUT_MS = 30_000

export async function untilAborted<T>(signal: AbortSignal, task: Promise<T>): Promise<T> {
  let rejectAbort: () => void = () => {}
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        rejectAbort = () => reject(signal.reason ?? reviewAbortError())
        if (signal.aborted) rejectAbort()
        else signal.addEventListener('abort', rejectAbort, { once: true })
      })
    ])
  } finally {
    signal.removeEventListener('abort', rejectAbort)
  }
}

interface ReviewFlight {
  controller: AbortController
  summary?: SgpGameSummaryLol
  readers: number
  refresh: boolean
  promise: Promise<ReviewMatchResult>
}
type ReviewMatchResult =
  { ok: true; match: ReviewMatch } | { ok: false; failure: ReviewLoadFailure }

/** One renderer-wide pool, shared by historical scans, single games and all open studios. */
export class ReviewRequestPool {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly limit = 3) {}

  private acquire(signal: AbortSignal, priority = false): Promise<() => void> {
    assertReviewNotAborted(signal)
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = this.queue.indexOf(start)
        if (index >= 0) this.queue.splice(index, 1)
        reject(reviewAbortError())
      }
      const start = () => {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) {
          reject(reviewAbortError())
          return
        }
        this.active++
        let released = false
        resolve(() => {
          if (released) return
          released = true
          this.active--
          this.queue.shift()?.()
        })
      }
      if (this.active < this.limit) start()
      else {
        if (priority) this.queue.unshift(start)
        else this.queue.push(start)
        signal.addEventListener('abort', abort, { once: true })
      }
    })
  }

  async run<T>(
    signal: AbortSignal,
    task: (active: AbortSignal) => Promise<T>,
    priority = false
  ): Promise<T> {
    const release = await this.acquire(signal, priority)
    const deadline = new AbortController()
    const timer = setTimeout(
      () => deadline.abort(new DOMException('SGP request timed out', 'TimeoutError')),
      REVIEW_REQUEST_TIMEOUT_MS
    )
    const active = AbortSignal.any([signal, deadline.signal])
    try {
      assertReviewNotAborted(signal)
      const result = await untilAborted(active, task(active))
      assertReviewNotAborted(signal)
      return result
    } catch (error) {
      if (signal.aborted) throw reviewAbortError()
      if (deadline.signal.aborted) throw deadline.signal.reason
      throw error
    } finally {
      clearTimeout(timer)
      release()
    }
  }
}

export class ReviewMatchCache {
  private readonly pending = new Map<string, ReviewFlight>()
  // A tab can keep a card open longer than the result cache. After a refresh, a
  // conflicting card has no reliable revision number. Only SGP can resolve it.
  private readonly refreshed = new Set<string>()

  /** A batch, a foreground read and auto-archive can all be waiting on the same game. */
  async read(
    identity: ReviewIdentity,
    gameId: number,
    signal: AbortSignal,
    refresh: boolean,
    fetch: (
      signal: AbortSignal,
      remember: (summary: SgpGameSummaryLol) => void
    ) => Promise<ReviewMatchResult>,
    summary?: SgpGameSummaryLol
  ): Promise<ReviewMatchResult> {
    assertReviewNotAborted(signal)
    const key = this.key(identity, gameId)
    let flight = this.pending.get(key)
    if (refresh) {
      this.entries.delete(key)
      this.refreshed.delete(key)
      this.refreshed.add(key)
      if (this.refreshed.size > this.capacity)
        this.refreshed.delete(this.refreshed.values().next().value!)
    }
    const changed =
      !flight?.refresh && summary && flight?.summary && !sameReviewSummary(summary, flight.summary)
    if (!flight || flight.controller.signal.aborted || (refresh && !flight.refresh) || changed) {
      const controller = new AbortController()
      let actual = summary
      const current: ReviewFlight = {
        controller,
        readers: 0,
        refresh,
        get summary() {
          return actual
        },
        promise: fetch(controller.signal, (value) => {
          actual = value
        })
          .then((result) => {
            assertReviewNotAborted(controller.signal)
            if (this.pending.get(key) !== current) throw reviewAbortError()
            if (
              result.ok &&
              result.match.quality.timelineCoverage === 1 &&
              result.match.quality.eventCoverage === 'complete' &&
              result.match.digest?.itemsKnown !== false
            ) {
              this.put(identity, gameId, result.match, actual)
            }
            return result
          })
          .finally(() => {
            if (this.pending.get(key) === current) this.pending.delete(key)
          })
      }
      this.pending.set(key, current)
      flight?.controller.abort()
      flight = current
    }
    flight.readers++
    try {
      const result = await untilAborted(signal, flight.promise)
      assertReviewNotAborted(signal)
      return result
    } catch (error) {
      if (signal.aborted) throw reviewAbortError()
      // A force refresh superseded an older background read. Consumers still waiting
      // for it can share the newer result instead of archiving the older reply.
      if (this.pending.get(key) && this.pending.get(key) !== flight)
        return this.read(identity, gameId, signal, false, fetch)
      const replacement = this.get(identity, gameId)
      if (replacement) return { ok: true, match: replacement }
      return { ok: false, failure: describeReviewFailure(gameId, error) }
    } finally {
      if (!--flight.readers && this.pending.get(key) === flight) {
        this.pending.delete(key)
        flight.controller.abort()
      }
    }
  }

  private readonly entries = new Map<
    string,
    { expires: number; match: ReviewMatch; summary?: SgpGameSummaryLol }
  >()

  constructor(
    private readonly capacity = 120,
    private readonly ttlMs = 15 * 60_000,
    private readonly now = () => Date.now()
  ) {}

  private key(identity: ReviewIdentity, gameId: number) {
    return JSON.stringify([
      identity.ownerServerId ?? identity.sgpServerId,
      identity.ownerPuuid ?? identity.puuid,
      identity.sgpServerId,
      identity.puuid,
      gameId
    ])
  }

  get(identity: ReviewIdentity, gameId: number, summary?: SgpGameSummaryLol) {
    const key = this.key(identity, gameId)
    const entry = this.entries.get(key)
    if (!entry) return null
    this.entries.delete(key)
    if (entry.expires <= this.now()) return null
    if (summary && entry.summary && !sameReviewSummary(summary, entry.summary)) return null
    this.entries.set(key, entry)
    return entry.match
  }

  put(identity: ReviewIdentity, gameId: number, match: ReviewMatch, summary?: SgpGameSummaryLol) {
    const key = this.key(identity, gameId)
    this.entries.delete(key)
    this.entries.set(key, { match, summary, expires: this.now() + this.ttlMs })
    while (this.entries.size > this.capacity) {
      this.entries.delete(this.entries.keys().next().value!)
    }
  }

  needsServerRead(identity: ReviewIdentity, gameId: number) {
    return this.refreshed.has(this.key(identity, gameId))
  }
}

export const sharedReviewPool = new ReviewRequestPool()
const sharedCache = new ReviewMatchCache()

export function getReviewCandidate(
  summary: SgpGameSummaryLol,
  puuid: string
): ReviewCandidate | null {
  const eligibility = getReviewSummaryEligibility(summary, puuid)
  if (!eligibility.ok) return null
  const self = eligibility.participant
  const roleOf = (participant: typeof self) => {
    const primary = normalizeReviewPosition(participant.teamPosition)
    return primary !== 'UNKNOWN' ? primary : normalizeReviewPosition(participant.individualPosition)
  }
  const position = roleOf(self)
  const opponents = summary.json.participants.filter(
    (participant) => participant.teamId !== self.teamId && roleOf(participant) === position
  )
  const ownRoleCount = summary.json.participants.filter(
    (participant) => participant.teamId === self.teamId && roleOf(participant) === position
  ).length
  return {
    gameId: summary.json.gameId,
    championId: self.championId,
    position,
    opponentChampionId:
      position !== 'UNKNOWN' && ownRoleCount === 1 && opponents.length === 1
        ? opponents[0].championId
        : null,
    queueId: summary.json.queueId,
    patch: getReviewPatch(summary.json.gameVersion),
    gameCreation: summary.json.gameCreation,
    win: self.win
  }
}

export function matchesReviewCandidate(candidate: ReviewCandidate, filter: ReviewFilter) {
  return (
    (!filter.championId || candidate.championId === filter.championId) &&
    (!filter.position || candidate.position === filter.position) &&
    (!filter.opponentChampionId || candidate.opponentChampionId === filter.opponentChampionId) &&
    (!filter.patch || candidate.patch === filter.patch) &&
    (!filter.queueId || candidate.queueId === filter.queueId)
  )
}

export function describeReviewFailure(gameId: number, error: unknown): ReviewLoadFailure {
  if (error instanceof Error && error.name === 'TimeoutError')
    return { gameId, kind: 'network', reason: 'SGP 请求超时，请重试' }
  const status = (error as { response?: { status?: number } } | null)?.response?.status
  if (status === 401 || status === 403) {
    return {
      gameId,
      kind: 'access',
      reason: '服务器拒绝访问，请检查登录状态或该区战绩访问权限'
    }
  }
  if (status === 429)
    return { gameId, kind: 'rateLimited', reason: '战绩服务暂时限制请求，请稍后再试' }
  if (status === 404) {
    return { gameId, kind: 'unavailable', reason: '服务器未提供该场对局或时间线' }
  }
  return { gameId, kind: 'network', reason: 'SGP 请求失败，请检查网络或加速器后重试' }
}

export function createReviewDataLoader(
  api: ReviewFetchApi,
  pool = sharedReviewPool,
  cache = sharedCache
) {
  async function scanHistory(
    identity: ReviewIdentity,
    signal: AbortSignal,
    onProgress: (
      scanned: number,
      skipped: number,
      summaries: SgpGameSummaryLol[]
    ) => void = () => {}
  ) {
    const summaries = new Map<number, SgpGameSummaryLol>()
    const seen = new Set<number>()
    let scanned = 0
    let skipped = 0
    let exhausted = false
    let failure: ReviewLoadFailure | null = null
    for (let start = 0; start < 500; start += 100) {
      assertReviewNotAborted(signal)
      let page: SgpGameSummaryLol[]
      try {
        page = await pool.run(signal, (active) => api.history(identity, start, 100, active))
        if (!Array.isArray(page)) throw new Error('Invalid history response')
      } catch (error) {
        if (signal.aborted) throw reviewAbortError()
        failure = describeReviewFailure(0, error)
        break
      }
      scanned += Math.min(page.length, 100)
      for (const summary of page.slice(0, 100)) {
        const id = summary?.json?.gameId
        if (!Number.isSafeInteger(id) || seen.has(id)) continue
        seen.add(id)
        if (getReviewCandidate(summary, identity.puuid)) summaries.set(id, summary)
        else skipped++
      }
      onProgress(scanned, skipped, [...summaries.values()])
      if (page.length < 100) {
        exhausted = true
        break
      }
    }
    assertReviewNotAborted(signal)
    return {
      summaries: [...summaries.values()].sort(
        (a, b) => b.json.gameCreation - a.json.gameCreation || b.json.gameId - a.json.gameId
      ),
      scanned,
      skipped,
      truncated: !exhausted,
      failure
    }
  }

  async function loadMatch(
    identity: ReviewIdentity,
    gameId: number,
    signal: AbortSignal,
    summary?: SgpGameSummaryLol,
    refresh = false,
    foreground = false,
    knownEligible = false,
    providedDetails?: SgpGameDetailsLol
  ): Promise<ReviewMatchResult> {
    assertReviewNotAborted(signal)
    if (!Number.isSafeInteger(gameId) || gameId <= 0 || !identity.puuid || !identity.sgpServerId)
      return { ok: false, failure: { gameId, kind: 'invalid', reason: '对局或玩家标识无效' } }
    if (!refresh && summary) {
      const failure = validate(summary)
      if (failure) return failure
    }
    if (!refresh) {
      const cached = cache.get(identity, gameId, summary)
      if (cached) return { ok: true, match: cached }
      refresh = cache.needsServerRead(identity, gameId)
    }
    if (refresh) forgetHistoryTimeline(identity, gameId)

    function validate(value: SgpGameSummaryLol) {
      if (value?.json?.gameId !== gameId)
        return {
          ok: false as const,
          failure: { gameId, kind: 'invalid' as const, reason: '服务器返回了不匹配的对局编号' }
        }
      const eligibility = getReviewSummaryEligibility(value, identity.puuid)
      if (!eligibility.ok)
        return {
          ok: false as const,
          failure: { gameId, kind: 'invalid' as const, reason: eligibility.reason }
        }
      return null
    }

    return cache.read(
      identity,
      gameId,
      signal,
      refresh,
      async (shared, remember) => {
        const paired = new AbortController()
        const bounded = AbortSignal.any([shared, paired.signal])
        const timeline = () =>
          pool.run(bounded, (active) => api.details(identity, gameId, active), foreground)
        try {
          const known = refresh && summary && !validate(summary)
          const fresh = refresh || !summary
          // Parallel only when we already know this is an eligible game. Validate the fresh
          // summary again before accepting either response.
          const summaryRequest = fresh
            ? pool.run(bounded, (active) => api.summary(identity, gameId, active), foreground)
            : null
          const ahead =
            fresh && (known || knownEligible)
              ? timeline().then(
                  (details) => ({ details }),
                  (error) => ({ error })
                )
              : null
          const actualSummary = summaryRequest ? await summaryRequest : summary!
          if (fresh) {
            const failure = validate(actualSummary)
            if (failure) return failure
          }
          remember(actualSummary)
          const parse = (details: SgpGameDetailsLol) =>
            parseReviewMatch(actualSummary, details, identity.puuid, identity.sgpServerId, {
              coreItem: api.coreItem,
              itemKind: api.itemKind
            })
          const loan = refresh || ahead ? undefined : historyTimeline(identity, actualSummary)
          let existing =
            !fresh && providedDetails?.json?.gameId === gameId ? providedDetails : undefined
          if (!existing && loan) {
            const request = loan.details
            if (request instanceof Promise) {
              try {
                const response = await pool.run(
                  bounded,
                  (active) => untilAborted(AbortSignal.any([active, loan.signal]), request),
                  foreground
                )
                if (historyTimeline(identity, actualSummary) === loan) existing = response.data
              } catch (error) {
                if (!loan.signal.aborted || shared.aborted) throw error
              }
            } else existing = request
          }
          if (existing) {
            const card = parse(existing)
            if (
              card.ok &&
              card.match.quality.timelineCoverage === 1 &&
              card.match.quality.eventCoverage === 'complete'
            )
              return card
            forgetHistoryTimeline(identity, gameId)
          }
          const earlier = ahead ? await ahead : null
          if (earlier && 'error' in earlier) throw earlier.error
          const details = earlier ? earlier.details : await timeline()
          if (details?.json?.gameId !== gameId)
            return {
              ok: false,
              failure: { gameId, kind: 'invalid', reason: '服务器返回了不匹配的时间线编号' }
            }
          const parsed = parse(details)
          assertReviewNotAborted(shared)
          return parsed.ok
            ? parsed
            : { ok: false, failure: { gameId, kind: 'invalid', reason: parsed.reason } }
        } catch (error) {
          if (shared.aborted) throw reviewAbortError()
          return { ok: false, failure: describeReviewFailure(gameId, error) }
        } finally {
          paired.abort()
        }
      },
      summary
    )
  }

  return { scanHistory, loadMatch }
}
