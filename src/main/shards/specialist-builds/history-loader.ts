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
    // A fresh detail may correct a secondary rune or a shard without changing
    // the shared summary. Never let an older bundle or a summary erase details.
    const source = old.source === game.source ? old.source : 'both'
    if (game.source !== 'opgg') {
      const patchChanged = !!game.patch && !!old.patch && old.patch !== game.patch
      const candidate: SpecialistGame = {
        ...game,
        source,
        patch: game.patch ?? old.patch,
        runes: patchChanged ? game.runes : (game.runes ?? old.runes),
        purchases: patchChanged ? game.purchases : (game.purchases ?? old.purchases),
        skills: patchChanged ? game.skills : (game.skills ?? old.skills)
      }
      // Keep stable identities for identical snapshots sent over IPC.
      if (
        source !== old.source ||
        candidate.patch !== old.patch ||
        JSON.stringify([candidate.runes, candidate.purchases, candidate.skills]) !==
          JSON.stringify([old.runes, old.purchases, old.skills])
      )
        rows[i] = candidate
    } else if (source !== old.source) rows[i] = { ...old, source }
  }
  return recentGames(rows, now)
}

/** Fetch both lists once. Only request individual OP.GG details for new games absent from the second feed. */
export async function loadLatest(
  sources: HistorySources,
  previous: SpecialistGame[],
  checked: number[],
  now: number,
  priorConflicts: readonly number[] = []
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
  const disputed: number[] = []
  const reconciled: number[] = []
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
      disputed.push(game.startedAt)
      continue
    }
    // A corrected result agreed by both feeds supersedes the whole stale record.
    // Never splice its old runes or shop events into a contradictory summary.
    if (existing && verified && !matches(existing, game)) replaced.add(existing)
    if (verified) reconciled.push(game.startedAt)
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
      disputed.push(row.startedAt)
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
  // Losing a provider, closing the window or restarting must not clear a disagreement.
  const unresolved = [
    ...priorConflicts.filter((t) => !reconciled.some((start) => Math.abs(start - t) <= 2)),
    ...disputed
  ]
  const conflicts: number[] = []
  for (const [index, game] of games.entries()) {
    if (!unresolved.some((t) => Math.abs(game.startedAt - t) <= 2)) continue
    conflicts.push(game.startedAt)
    // A matching summary on its own cannot clear a previously disputed detail.
    if (game.source === 'both') games[index] = { ...game, source: 'deeplol' }
  }
  return {
    games,
    conflicts,
    opgg: history.status === 'fulfilled',
    deeplol: !!page,
    limited,
    // Revisit an unresolved match even after an intervening DEEPLOL-only refresh.
    checked: (page?.checked ?? checked).filter(
      (t) => !unresolved.some((start) => Math.abs(start - t) <= 2)
    ),
    partial:
      partial ||
      conflicts.length > 0 ||
      pending.length !== fallback.length ||
      entries.some((entry) =>
        games.some(
          (row) => sameSlot(row, entry.summary) && (!row.runes || !row.purchases || !row.skills)
        )
      ),
    canBackfill: !!page && page.count === 20 && !limited
  }
}
