import type { SgpGameDetailsLol, SgpGameSummaryLol } from '@shared/types/sgp/match-history'
import _ from 'lodash'

import type { ReviewIdentity } from './data-loader'

/** A loan from a mounted SGP page. The tab owns the request and its cancellation. */
interface PageTimeline {
  summary: SgpGameSummaryLol
  details: SgpGameDetailsLol | Promise<{ data: SgpGameDetailsLol }>
  signal: AbortSignal
  expires: number
}

const pages = new Map<string, Map<number, PageTimeline>>()

function pageKey(identity: ReviewIdentity) {
  const { ownerPuuid, ownerServerId, puuid, sgpServerId } = identity
  if (!ownerPuuid || !ownerServerId || !puuid || !sgpServerId) return
  return JSON.stringify([ownerServerId, ownerPuuid, sgpServerId, puuid])
}

export function sameReviewSummary(a: SgpGameSummaryLol, b: SgpGameSummaryLol) {
  return a.metadata?.match_id === b.metadata?.match_id && _.isEqual(a.json, b.json)
}

export function shareHistoryPage(identity: ReviewIdentity, signal: AbortSignal) {
  const key = pageKey(identity)
  if (!key || signal.aborted) return
  const entries = new Map<number, PageTimeline>()
  pages.set(key, entries)
  signal.addEventListener(
    'abort',
    () => {
      if (pages.get(key) === entries) pages.delete(key)
      entries.clear()
    },
    { once: true }
  )

  return (summary: SgpGameSummaryLol, request: Promise<{ data: SgpGameDetailsLol }>) => {
    if (signal.aborted || pages.get(key) !== entries) return
    const id = summary.json.gameId
    const entry: PageTimeline = {
      summary,
      signal,
      expires: Date.now() + 30_000,
      details: request
    }
    entries.set(id, entry)
    const drop = () => {
      if (entries.get(id) === entry) entries.delete(id)
    }
    void request.then(({ data }) => {
      if (entries.get(id) !== entry || pages.get(key) !== entries) return
      if (data?.json?.gameId !== id) return drop()
      // Keep only the same data object as the tab, never the HTTP response or its config.
      entry.details = data
      entry.expires = Date.now() + 120_000
    }, drop)
  }
}

export function historyTimeline(identity: ReviewIdentity, summary: SgpGameSummaryLol) {
  const key = pageKey(identity)
  if (!key) return
  const entry = pages.get(key)?.get(summary.json.gameId)
  if (entry && entry.expires > Date.now() && sameReviewSummary(entry.summary, summary)) return entry
  return undefined
}

export function forgetHistoryTimeline(identity: ReviewIdentity, id: number) {
  const key = pageKey(identity)
  if (key) pages.get(key)?.delete(id)
}
