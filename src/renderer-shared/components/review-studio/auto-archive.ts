import type { SgpGameSummaryLol } from '@shared/types/sgp/match-history'

import { type ReviewArchiveScope, readReviewArchive, writeReviewArchive } from './archive'
import {
  type ReviewFetchApi,
  type ReviewIdentity,
  assertReviewNotAborted,
  createReviewDataLoader,
  getReviewCandidate,
  isReviewAbort,
  sharedReviewPool
} from './data-loader'
import type { ReviewStorageAdapter } from './notes'
import type { ReviewMatch } from './types'

// [lolps] 自动存档：每局结束后把能复盘的对局读进本机档案，跨局统计和个人基线才会自己积累。

/** 平时每次看最近这么多条战绩、最多补这么多局。 */
export const REVIEW_AUTO_ARCHIVE_HISTORY_COUNT = 20
export const REVIEW_AUTO_ARCHIVE_MAX_GAMES = 5
/** 程序启动后的第一次多看一些，把没开程序时打的对局补上。 */
export const REVIEW_AUTO_ARCHIVE_CATCH_UP_HISTORY_COUNT = 60
export const REVIEW_AUTO_ARCHIVE_CATCH_UP_MAX_GAMES = 12
/** 同一局连着这么多次没读出来，本次启动里就不再试它，免得一直挡住排在后面的对局。 */
export const REVIEW_AUTO_ARCHIVE_MAX_FAILURES = 3

export interface ReviewAutoArchiveResult {
  /** History entries looked at. */
  scanned: number
  archived: number
  failed: number
  /** Games still waiting because the per-run limit was reached. */
  remaining: number
  /** Retry only on a later trigger, after access or service recovers. */
  blocked?: boolean
}

/**
 * The games worth reading now, newest first: review-eligible, not on this device with their
 * per-game numbers yet, and not among the games that are not read again.
 */
export function planReviewAutoArchive(
  summaries: readonly SgpGameSummaryLol[],
  puuid: string,
  archivedIds: ReadonlySet<number>,
  skippedIds: ReadonlySet<number>
) {
  const games = new Map<number, SgpGameSummaryLol>()
  for (const summary of summaries) {
    const candidate = getReviewCandidate(summary, puuid)
    if (candidate && !archivedIds.has(candidate.gameId) && !skippedIds.has(candidate.gameId))
      games.set(candidate.gameId, summary)
  }
  return [...games.values()].sort(
    (a, b) => b.json.gameCreation - a.json.gameCreation || b.json.gameId - a.json.gameId
  )
}

/**
 * Reads recent history and archives the games that are missing. Games are read one after another
 * so the background work never crowds out what the player is doing in the studio.
 * `skipped` collects the games that are not read again and `failures` counts how often in a row
 * each game could not be read. The caller keeps both between runs, in memory only, so every game
 * gets a fresh try after the program is started again.
 */
export async function runReviewAutoArchive(options: {
  identity: ReviewIdentity
  scope: ReviewArchiveScope
  api: ReviewFetchApi
  storage: ReviewStorageAdapter
  signal: AbortSignal
  historyCount: number
  maxGames: number
  skipped: Set<number>
  failures: Map<number, number>
  loader?: Pick<ReturnType<typeof createReviewDataLoader>, 'loadMatch'>
}): Promise<ReviewAutoArchiveResult> {
  const { identity, scope, api, storage, signal, skipped, failures } = options
  const loader = options.loader ?? createReviewDataLoader(api)
  assertReviewNotAborted(signal)

  const stored = await readReviewArchive(storage, scope)
  // 旧版本留下的存档没有单局数字：只要服务器上还有这一局，就重新读一次补齐。
  const archivedIds = new Set(
    stored
      .filter(({ match }) => match.digest && match.digest.itemsKnown !== false)
      .map(({ match }) => match.meta.gameId)
  )
  const history = await sharedReviewPool.run(signal, (active) =>
    api.history(identity, 0, options.historyCount, active)
  )
  assertReviewNotAborted(signal)
  if (!Array.isArray(history)) throw new Error('Invalid history response')

  const pending = planReviewAutoArchive(history, identity.puuid, archivedIds, skipped)
  const matches: ReviewMatch[] = []
  let failed = 0
  let blocked = false
  try {
    for (const summary of pending.slice(0, Math.max(0, options.maxGames))) {
      const gameId = summary.json.gameId
      const result = await loader.loadMatch(identity, gameId, signal, summary)
      if (result.ok) {
        failures.delete(gameId)
        matches.push(result.match)
        continue
      }
      failed++
      if (result.failure.kind === 'access' || result.failure.kind === 'rateLimited') {
        blocked = true
        break
      }
      if (result.failure.kind === 'network') {
        // 网络问题下一次再试。可同一局连着几次都没读出来，多半是这一局本身读不了：
        // 不再让它排在最前面挡住后面的对局。
        const count = (failures.get(gameId) ?? 0) + 1
        failures.set(gameId, count)
        if (count < REVIEW_AUTO_ARCHIVE_MAX_FAILURES) break
      }
      // 服务器明确给不出、数据不合格或屡次读不出来的，本次启动里不再请求。
      skipped.add(gameId)
    }
  } catch (error) {
    if (!isReviewAbort(error)) throw error
  } finally {
    // 被打断时也保住已经读到的对局。
    if (matches.length) {
      const saved = await writeReviewArchive(storage, scope, matches)
      // 存下去以后单局数字没能留住的对局，下一次还会被当成没存过：本次启动里不再重复下载。
      const kept = new Set(
        saved
          .filter(({ match }) => match.digest && match.digest.itemsKnown !== false)
          .map(({ match }) => match.meta.gameId)
      )
      for (const match of matches) {
        if (!kept.has(match.meta.gameId)) skipped.add(match.meta.gameId)
      }
    }
  }
  assertReviewNotAborted(signal)
  return {
    ...(blocked ? { blocked: true } : {}),
    scanned: history.length,
    archived: matches.length,
    failed,
    remaining: Math.max(0, pending.length - matches.length - failed)
  }
}
