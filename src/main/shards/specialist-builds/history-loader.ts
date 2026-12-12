import type { SpecialistGame } from '@shared/shards/specialist-builds'

import { type DeepPage } from './deeplol-loader'
import type { OpggEntry } from './opgg-loader'
import { matches, recentGames, sameSlot } from './records'
import { SourceError } from './transport'

interface HistorySources {
  opgg: {
    history: () => Promise<OpggEntry[]>
    game: (entry: OpggEntry) => Promise<SpecialistGame | null>
  }
  deep: { page: (offset: number, checked?: number[]) => Promise<DeepPage> }
}

export function mergeGames(
  current: SpecialistGame[],
  incoming: SpecialistGame[],
  now: number,
  onlyMissing = false
) {
  const rows = [...current]
  for (const game of incoming) {
    const i = rows.findIndex((row) => sameSlot(row, game))
    if (i < 0) {
      rows.push(game)
      continue
    }
    const old = rows[i]
    if (onlyMissing || old.opponentId !== game.opponentId || !matches(old, game)) continue
    // Prefer the verified full record. A fallback or older bundled row must not overwrite it.
    if (
      game.source !== 'opgg' &&
      (old.source === 'opgg' ||
        (!old.runes && game.runes) ||
        (!old.purchases && game.purchases) ||
        (!old.skills && game.skills))
    ) {
      rows[i] = {
        ...game,
        runes: game.runes ?? old.runes,
        purchases: game.purchases ?? old.purchases,
        skills: game.skills ?? old.skills
      }
    }
    if (old.source !== game.source) rows[i] = { ...rows[i], source: 'both' }
  }
  return recentGames(rows, now)
}

/** Fetch both lists once. Only request individual OP.GG details for new games absent from the second feed. */
export async function loadLatest(
  sources: HistorySources,
  previous: SpecialistGame[],
  checked: number[],
  now: number
) {
  const [history, deep] = await Promise.allSettled([
    sources.opgg.history(),
    sources.deep.page(0, checked)
  ])
  const entries = history.status === 'fulfilled' ? history.value : []
  const page = deep.status === 'fulfilled' ? deep.value : null
  let limited = [history, deep].some(
    (result) =>
      result.status === 'rejected' && result.reason instanceof SourceError && result.reason.limited
  )
  let partial = page?.incomplete ?? false
  const approved: SpecialistGame[] = []
  const replaced = new Set<SpecialistGame>()
  for (const game of page?.games ?? []) {
    const sameTime = entries.filter((entry) => sameSlot(entry.summary, game))
    const existing = previous.find((row) => sameSlot(row, game))
    const verified = sameTime.length === 1 && matches(sameTime[0].summary, game)
    if (
      (sameTime.length && !verified) ||
      (existing &&
        (existing.opponentId !== game.opponentId || (!verified && !matches(existing, game))))
    ) {
      partial = true
      if (page) page.checked = page.checked.filter((t) => t !== game.startedAt)
      continue
    }
    // A corrected result agreed by both feeds supersedes the whole stale record.
    // Never splice its old runes or shop events into a contradictory summary.
    if (existing && verified && !matches(existing, game)) replaced.add(existing)
    approved.push(game)
  }
  const combined = mergeGames(
    previous.filter((row) => !replaced.has(row)),
    approved,
    now
  )
  const pending: OpggEntry[] = []
  for (const entry of entries) {
    const row = combined.find((game) => sameSlot(entry.summary, game))
    if (!row) {
      pending.push(entry)
    } else if (matches(entry.summary, row)) {
      if (row.source === 'deeplol') combined[combined.indexOf(row)] = { ...row, source: 'both' }
    } else {
      // A changed, conflicting summary must not keep the "both" label on a previous join.
      partial = true
      if (page) page.checked = page.checked.filter((t) => t !== row.startedAt)
      if (row.source !== 'opgg') combined[combined.indexOf(row)] = { ...row, source: 'deeplol' }
    }
  }
  const fallback: SpecialistGame[] = []
  // Bounded fallback. Unresolved games are picked up on subsequent checks, newest first.
  for (const entry of pending.slice(0, 4)) {
    try {
      const game = await sources.opgg.game(entry)
      if (game) fallback.push(game)
    } catch (error) {
      if (error instanceof SourceError && error.limited) limited = true
      break
    }
  }
  const games = mergeGames(combined, fallback, now)
  return {
    games,
    opgg: history.status === 'fulfilled',
    deeplol: !!page,
    limited,
    checked: page?.checked ?? checked,
    partial:
      partial ||
      pending.length !== fallback.length ||
      entries.some((entry) =>
        games.some(
          (row) => sameSlot(row, entry.summary) && (!row.runes || !row.purchases || !row.skills)
        )
      ),
    canBackfill: !!page && page.count === 20 && !limited
  }
}
