import type { SgpGameDetailsLol, SgpGameSummaryLol } from '@shared/types/sgp/match-history'

import { getReviewSummaryEligibility } from './analysis'
import type { ReviewIdentity } from './data-loader'

interface ReviewCard {
  key: string
  summary: SgpGameSummaryLol
  details?: SgpGameDetailsLol
}

// A click travels through the main window's renderer link. Never put raw game data into the URL.
let pending: ReviewCard | undefined
let expiry: ReturnType<typeof setTimeout> | undefined

function clear() {
  if (expiry) clearTimeout(expiry)
  expiry = undefined
  pending = undefined
}

function cardKey(identity: ReviewIdentity, gameId: number) {
  return JSON.stringify([
    identity.ownerServerId,
    identity.ownerPuuid,
    identity.sgpServerId,
    identity.puuid,
    gameId
  ])
}

export function stageReviewCard(
  identity: ReviewIdentity,
  gameId: number,
  summary: SgpGameSummaryLol,
  details?: SgpGameDetailsLol
) {
  clear()
  if (
    !identity.ownerPuuid ||
    !identity.ownerServerId ||
    summary.json?.gameId !== gameId ||
    !getReviewSummaryEligibility(summary, identity.puuid).ok
  )
    return
  pending = {
    key: cardKey(identity, gameId),
    summary,
    details: details?.json?.gameId === gameId ? details : undefined
  }
  expiry = setTimeout(clear, 30_000)
}

export function takeReviewCard(identity: ReviewIdentity, gameId: number) {
  if (!pending || pending.key !== cardKey(identity, gameId)) return
  const card = pending
  clear()
  return card
}
