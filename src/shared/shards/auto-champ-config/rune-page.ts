import type { PerksHttpApi } from '@shared/http-api-axios-helper/league-client/perks'
import { isSpecialistRunePageTitle } from '@shared/shards/specialist-builds/registry'
import type { PerkPage } from '@shared/types/league-client/perks'

import type { ChampionRunesConfig } from './index'

export function editableRunePage(page: PerkPage) {
  return (
    Number.isSafeInteger(page.id) &&
    page.id > 0 &&
    page.isEditable === true &&
    page.isTemporary === false &&
    page.isRecommendationOverride === false &&
    !page.quickPlayChampionIds?.length &&
    !(page.recommendationChampionId > 0)
  )
}

export function runeContentKey(page: ChampionRunesConfig) {
  // Secondary runes may come back in slot order. The order of the stat shards matters.
  const ids = page.selectedPerkIds
  return [
    page.primaryStyleId,
    page.subStyleId,
    ...ids.slice(0, 4),
    ...ids.slice(4, 6).sort((a, b) => a - b),
    ...ids.slice(6)
  ].join(',')
}

function selectedKey(page: ChampionRunesConfig & { id: number; name: string }) {
  return JSON.stringify([page.id, page.name, runeContentKey(page)])
}

interface RunePageWrite {
  name: string
  runes: ChampionRunesConfig
  /** The two generators use different labels. Neither may borrow the specialists' page. */
  label: string
  positions: string[]
  champions: Record<number, { name: string }>
  current: () => boolean
  previous?: string
  /** The selection request can succeed even if a new matchup arrives during the write. */
  onSelected?: (selection: string) => void
}

function reusable(page: PerkPage, request: RunePageWrite) {
  if (!editableRunePage(page) || !Array.isArray(page.selectedPerkIds)) return false
  const prefix = request.label + ' '
  if (!page.name?.startsWith(prefix)) return false
  const [champion, position, matchup, ...extra] = page.name.slice(prefix.length).split(' - ')
  if (!champion || isSpecialistRunePageTitle(champion)) return false
  if (page.name === request.name) return true
  if (extra.length || (position !== undefined && !request.positions.includes(position)))
    return false
  const known = (name: string) =>
    Object.entries(request.champions).some(([id, entry]) => entry.name === name || id === name)
  if (!known(champion)) return false
  if (matchup === undefined) return true
  const opponent = /^vs (.+) · (?:OP\.GG(?:\+BZ)?|BZ)$/.exec(matchup)
  return !!opponent && known(opponent[1])
}

type RuneWriteResult =
  | { status: 'created' | 'replaced'; selection: string }
  | { status: 'unavailable' | 'changed' | 'edited' }

// Both the recommendation window and the personal presets used to fall back to pages[0].
// A full account never grants permission to replace a personal or protected page, or the page
// of the specialists' import (under its current name or the earlier "Zed99").
export async function writeRunePage(
  api: PerksHttpApi,
  request: RunePageWrite
): Promise<RuneWriteResult> {
  const { runes, name, current, previous } = request
  if (!current()) return { status: 'changed' }
  if (
    runes.selectedPerkIds.length !== 9 ||
    runes.primaryStyleId === runes.subStyleId ||
    ![runes.primaryStyleId, runes.subStyleId, ...runes.selectedPerkIds].every(
      (id) => Number.isSafeInteger(id) && id > 0
    )
  )
    throw new Error('Invalid rune page')
  const read = async () => (await api.getPerkPages()).data
  const inventory = (await api.getPerkInventory()).data
  if (!current()) return { status: 'changed' }
  if (
    inventory.isCustomPageCreationUnlocked === false ||
    typeof inventory.canAddCustomPage !== 'boolean'
  )
    return { status: 'unavailable' }
  const canCreate = inventory.canAddCustomPage === true
  const pages = await read()
  if (!current()) return { status: 'changed' }
  const selected = pages.filter((page) => page.current)
  if (selected.length > 1) return { status: 'unavailable' }
  const before = selected[0] ? selectedKey(selected[0]) : null
  if (previous && before !== previous) return { status: 'edited' }

  const body = { ...runes, name, isTemporary: false, isRecommendationOverride: false }
  let page: PerkPage
  if (canCreate) {
    // Submit the full page even if the draft ends before a second request can run.
    const create = { ...body, isEditable: true, primaryStyleId: String(runes.primaryStyleId) }
    page = (await api.postPerkPage(create)).data
    if (
      !editableRunePage(page) ||
      !Array.isArray(page.selectedPerkIds) ||
      page.name !== name ||
      pages.some((p) => p.id === page.id)
    )
      return { status: 'unavailable' }
    if (
      page.current &&
      page.isValid !== false &&
      selectedKey(page) === selectedKey({ ...body, id: page.id })
    )
      request.onSelected?.(selectedKey(page))
    if (!current()) return { status: 'changed' }
  } else {
    const eligible = pages.filter((page) => reusable(page, request))
    const candidate =
      eligible.find((page) => page.name === name) ??
      eligible.find((page) => !page.current) ??
      eligible[0]
    if (!candidate || pages.filter((p) => p.id === candidate.id).length !== 1)
      return { status: 'unavailable' }
    page = candidate
  }

  const selection = selectedKey({ ...body, id: page.id })
  if (!canCreate || selectedKey(page) !== selection) {
    const snapshot = JSON.stringify([page.lastModified, page.order, selectedKey(page)])
    const fresh = await read()
    if (!current()) return { status: 'changed' }
    const matching = fresh.filter((p) => p.id === page.id)
    const chosen = matching[0]
    const active = fresh.filter((p) => p.current)
    if (
      matching.length !== 1 ||
      !editableRunePage(chosen) ||
      JSON.stringify([chosen.lastModified, chosen.order, selectedKey(chosen)]) !== snapshot ||
      active.length > 1 ||
      (active[0] ? selectedKey(active[0]) : null) !== (page.current ? selectedKey(page) : before)
    )
      return { status: 'edited' }
    await api.putPage({ ...body, id: page.id })
    if (page.current) request.onSelected?.(selection)
    if (!current()) return { status: 'changed' }
  }
  const saved = await read()
  if (!current()) return { status: 'changed' }
  const result = saved.filter((p) => p.id === page.id)
  if (
    result.length !== 1 ||
    !editableRunePage(result[0]) ||
    result[0].isValid === false ||
    selectedKey(result[0]) !== selection
  )
    return { status: 'unavailable' }
  const active = saved.filter((p) => p.current)
  if (active.length > 1) return { status: 'edited' }
  if (!result[0].current) {
    if (page.current || (active[0] ? selectedKey(active[0]) : null) !== before)
      return { status: 'edited' }
    await api.putCurrentPage(page.id)
    request.onSelected?.(selection)
    if (!current()) return { status: 'changed' }
  }
  return { status: canCreate ? 'created' : 'replaced', selection }
}
