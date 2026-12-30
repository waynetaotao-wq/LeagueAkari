import type { PerksHttpApi } from '@shared/http-api-axios-helper/league-client/perks'
import {
  isSpecialistRunePage,
  isSpecialistRunePageTitle
} from '@shared/shards/specialist-builds/registry'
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

/** How one of the app's general writers names its pages: its label, and its names for the lanes. */
export interface RunePageNaming {
  label: string
  positions: string[]
}

type Translate = (key: string, options?: { ns?: string }) => string

/** The label of the personal presets' pages. */
export const PRESET_RUNE_PAGE_LABEL = '[Akari]'

/**
 * The recommendation window (the champion-data window): the app's name as the label, the
 * window's own lane names. "[League Akari] Zed - Mid - vs Ahri · OP.GG".
 */
export function recommendationRunePageNaming(t: Translate): RunePageNaming {
  return {
    label: `[${t('appName', { ns: 'common' })}]`,
    positions: ['top', 'jungle', 'mid', 'adc', 'support'].map((lane) =>
      t(`opgg.filters.positions.${lane}`)
    )
  }
}

/** The personal presets (main process): "[Akari] Zed - Mid". */
export function presetRunePageNaming(t: Translate): RunePageNaming {
  return {
    label: PRESET_RUNE_PAGE_LABEL,
    positions: ['top', 'jungle', 'middle', 'bottom', 'utility'].map((lane) =>
      t(`positions.${lane}`, { ns: 'common' })
    )
  }
}

type Champions = Record<number | string, { name: string }>

// The parts of a page name under a writer's label, or null when the page is not an ordinary
// editable page with that label. The specialists' page is nobody's general page.
function labelled(page: PerkPage, label: string) {
  if (!editableRunePage(page) || !Array.isArray(page.selectedPerkIds)) return null
  const prefix = label + ' '
  if (!page.name?.startsWith(prefix)) return null
  const [champion, position, matchup, ...extra] = page.name.slice(prefix.length).split(' - ')
  if (!champion || isSpecialistRunePageTitle(champion)) return null
  return { champion, position, matchup, extra }
}

// A name is exactly what the writer writes: a champion the client knows, then nothing, or one of
// the writer's lane names, then nothing or "vs <champion> · <source>". Anything else under the
// label ("… - Keep this custom build") is a page the player named, and is left alone.
function written(
  parts: NonNullable<ReturnType<typeof labelled>>,
  naming: RunePageNaming,
  champions: Champions
) {
  const { champion, position, matchup, extra } = parts
  if (extra.length || (position !== undefined && !naming.positions.includes(position))) return false
  const known = (name: string) =>
    Object.entries(champions ?? {}).some(([id, entry]) => entry.name === name || id === name)
  if (!known(champion)) return false
  if (matchup === undefined) return true
  const opponent = /^vs (.+) · (?:OP\.GG(?:\+BZ)?|BZ)$/.exec(matchup)
  return !!opponent && known(opponent[1])
}

/**
 * [lolps] Whether a page was made by the general writer with this naming: its label and a name
 * in exactly the form it writes. Such a page is the app's own working page, never one the
 * player made, and never the specialists'. It is the same rule by which that writer reuses its
 * own pages (`reusable` below), without the exception for the one name it is asked to write.
 *
 * This is what the specialists' import may take when the account has no room for a page of its
 * own (2026-12-29). A player who has used automatic runes for a while has every slot filled
 * with these pages, so "no room" is a normal state, not a rare one.
 */
export function generatedRunePage(page: PerkPage, naming: RunePageNaming, champions: Champions) {
  const parts = labelled(page, naming.label)
  return !!parts && written(parts, naming, champions)
}

interface RunePageWrite extends RunePageNaming {
  name: string
  runes: ChampionRunesConfig
  champions: Record<number, { name: string }>
  current: () => boolean
  previous?: string
  /** The selection request can succeed even if a new matchup arrives during the write. */
  onSelected?: (selection: string) => void
}

// The pages a writer may overwrite when it cannot add one: its own, and the page that already
// carries exactly the name it is about to write.
function reusable(page: PerkPage, request: RunePageWrite) {
  const parts = labelled(page, request.label)
  if (!parts) return false
  return page.name === request.name || written(parts, request, request.champions)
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
    // [lolps] The account is full and this writer has no page left. That happens when the
    // specialists' import took the last one because it had no room either (it renames the page
    // it takes). The specialists' page is the app's own as well, so it is taken back the same
    // way. In one champion select the runes are written by one of the two only: the general
    // writers get the slot when the import hands it back or does not apply. Two pages carrying
    // a name of the specialists' (an earlier name beside the current one, or one of them
    // protected) are a state the import itself refuses to touch: nothing is taken then.
    const theirs = pages.filter((page) => isSpecialistRunePage(page.name))
    const lent =
      theirs.length === 1 && editableRunePage(theirs[0]) && Array.isArray(theirs[0].selectedPerkIds)
        ? theirs[0]
        : undefined
    const candidate =
      eligible.find((page) => page.name === name) ??
      eligible.find((page) => !page.current) ??
      eligible[0] ??
      lent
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
