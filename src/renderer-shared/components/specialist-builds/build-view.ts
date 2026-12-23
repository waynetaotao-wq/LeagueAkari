import type { AkariResourceProviderValue } from '@renderer-shared/providers/akari-resource/types'
import type {
  SpecialistCatalogue,
  SpecialistGame,
  SpecialistPurchase
} from '@shared/shards/specialist-builds'

export type SpecialistOpponent = {
  id: number
  reason: 'manual' | 'assigned' | 'predicted' | 'preview' | 'pending'
}

export type IconKind = 'item' | 'perk' | 'style' | 'spell'
type ResourceKind = IconKind | 'champion'

export function labelFor(
  kind: ResourceKind,
  id: number,
  resources: AkariResourceProviderValue,
  catalogue: SpecialistCatalogue | null,
  shard: (id: number) => string
) {
  const zh = resources.runtime.locale.startsWith('zh')
  let label: string | undefined
  if (kind === 'champion') label = (zh && catalogue?.champions[id]) || resources.champions.name(id)
  if (kind === 'perk')
    label =
      (zh && catalogue?.perks[id]) ||
      (zh && id >= 5000 && id < 5100 && shard(id)) ||
      resources.perks.name(id)
  if (kind === 'style')
    label = (zh && catalogue?.perks[id]) || resources.perkStyles.display(id)?.name
  if (kind === 'item') label = (zh && catalogue?.items[id]) || resources.items.display(id)?.name
  if (kind === 'spell') label = (zh && catalogue?.spells[id]) || resources.summonerSpells.name(id)
  return label && label !== String(id) ? label : `#${id}`
}

export function dateTime(seconds: number, withTime = true) {
  const date = new Date(seconds * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`
  return withTime ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}` : day
}

export function groupPurchases(events: SpecialistPurchase[] | null) {
  const groups: { minute: number; entries: SpecialistPurchase[] }[] = []
  for (const event of events ?? []) {
    if (groups.at(-1)?.minute !== event.minute) groups.push({ minute: event.minute, entries: [] })
    groups[groups.length - 1].entries.push(event)
  }
  return groups
}

export function milestones(
  events: SpecialistPurchase[] | null,
  catalogue: SpecialistCatalogue | null,
  price: (itemId: number) => number
) {
  const changes = (events ?? []).filter(
    (e) =>
      e.minute > 1 &&
      (catalogue?.largeItems.includes(e.itemId) ||
        catalogue?.boots.includes(e.itemId) ||
        (!catalogue?.items[e.itemId] && price(e.itemId) >= 2200))
  )
  return {
    changes,
    buys: changes.filter((e) => e.action === 'buy'),
    sales: changes.filter((e) => e.action === 'sell')
  }
}

// Purchases are ordered even within a minute. Stop at the first displayed milestone
// so its components are visible without showing the completed item twice.
export function earlyComponents(
  events: SpecialistPurchase[] | null,
  firstChange: SpecialistPurchase | undefined
) {
  const early: SpecialistPurchase[] = []
  for (const event of events ?? []) {
    if (event === firstChange) break
    if (event.minute <= 1 || event.action !== 'buy') continue
    if (early.length && event.minute !== early[0].minute) break
    early.push(event)
  }
  return early
}

export function matchupGames(games: SpecialistGame[], id: number) {
  const rows = games.filter((g) => g.opponentId === id).sort((a, b) => b.startedAt - a.startedAt)
  const featured = rows.find((g) => g.runes && g.purchases) ?? rows[0] ?? null
  return { rows, featured }
}

// During a game prefer an actual shop timeline even if only the runes are incomplete.
// The champ-select default and its import target remain independent of browsing.
export function inGameBuild(
  games: SpecialistGame[],
  id: number,
  startedAt: number | null,
  conflicts: number[] = []
) {
  const { rows } = matchupGames(games, id)
  const selected =
    startedAt === null ? null : rows.find((game) => Math.abs(game.startedAt - startedAt) <= 2)
  const consistent = rows.filter((game) => !conflicts.includes(game.startedAt))
  const recent =
    consistent.find((game) => game.purchases?.length && game.runes) ??
    consistent.find((game) => game.purchases?.length) ??
    consistent[0] ??
    rows[0] ??
    null
  return { rows, featured: selected ?? recent, selected: !!selected }
}

export function compareGames(
  game: SpecialistGame,
  games: SpecialistGame[],
  isLarge: (id: number) => boolean
) {
  const rows = games.filter(
    (g) => g.opponentId === game.opponentId && game.patch && g.patch === game.patch
  )
  const firstItem = (g: SpecialistGame) =>
    g.purchases?.find((p) => p.action === 'buy' && isLarge(p.itemId))?.itemId
  const first = firstItem(game)
  const items = rows.map(firstItem).filter((id) => id !== undefined)
  return {
    count: rows.length,
    keystones: rows.filter((g) => g.keystone === game.keystone).length,
    first,
    firstCount: items.filter((id) => id === first).length,
    itemGames: items.length
  }
}
