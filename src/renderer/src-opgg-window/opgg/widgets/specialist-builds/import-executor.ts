import { AKARI_NO_RETRY_HEADER } from '@shared/akari-protocol/namespace'
import {
  editableRunePage as editable,
  runeContentKey as pageKey
} from '@shared/shards/auto-champ-config/rune-page'
import {
  type SpecialistGame,
  isSpecialistRunePage as ours,
  SPECIALIST_RUNE_PAGE as pageName
} from '@shared/shards/specialist-builds'
import type { ChampSelectSession, MySelection } from '@shared/types/league-client/champ-select'
import type { Style, SummonerSpell } from '@shared/types/league-client/game-data'
import type { GameflowSession } from '@shared/types/league-client/gameflow'
import type { PerkInventory, PerkPage } from '@shared/types/league-client/perks'
import type { AxiosInstance } from 'axios'

import {
  type FlashPosition,
  type ImportOutcome,
  type ImportTarget,
  type Slot,
  allowedPatch,
  canWriteDraft,
  clientPatch,
  runePage,
  runesFromGame,
  spellPair,
  spellsFromGame
} from './import-rules'

type Pair = Pick<MySelection, 'spell1Id' | 'spell2Id'>
export interface PageChoice {
  id: number
  name: string
  fingerprint: string
}

export interface SlotResult {
  outcome: ImportOutcome
  confirmed?: string
  choices?: PageChoice[]
}
export type ImportResults = Partial<Record<Slot, SlotResult>>
export interface ImportRequest {
  target: ImportTarget
  flow: GameflowSession
  game: SpecialistGame
  releases?: string[]
  replacement?: PageChoice
  styles: Record<number, Style>
  spells: Record<number, SummonerSpell>
  level: number
  flash: FlashPosition
  enabled: Slot[]
  previous: Partial<Record<Slot, string>>
  submitted?: Partial<Record<Slot, string>>
  /** Creating a page may also select it. Its id is only known after the reply. */
  onSubmit?: (slot: Slot, expected?: string) => void
  onResult?: (slot: Slot, result: SlotResult) => void
  signal: AbortSignal
  current: () => boolean
}

const sessionPath = '/lol-champ-select/v1/session'
const selectionPath = sessionPath + '/my-selection'
const pagesPath = '/lol-perks/v1/pages'

function spellKey(pair: Pair) {
  return [pair.spell1Id, pair.spell2Id].join(',')
}

function currentKey(page: PerkPage) {
  return JSON.stringify([page.id, page.name, pageKey(page)])
}

// The one page every specialist's import shares: under its current name (`pageName`), or still
// under an earlier one. It takes the current name whenever its runes are written.
function dedicated(page: PerkPage) {
  return ours(page.name) && editable(page)
}

function pageChoice(page: PerkPage): PageChoice {
  return {
    id: page.id,
    name: page.name,
    fingerprint: JSON.stringify([
      page.id,
      page.name,
      page.lastModified,
      page.order,
      currentKey(page)
    ])
  }
}

// A timed-out write is not a failure we can safely retry. Only repeat a read to allow for
// LCU propagation. An explicit follow-up always inspects current state before writing.
async function confirm(
  read: () => Promise<string | null>,
  current: () => boolean
): Promise<SlotResult> {
  for (let i = 0; i < 2 && current(); i++) {
    const confirmed = await read()
    if (!current()) return { outcome: 'changed' }
    if (confirmed) return { outcome: 'applied', confirmed }
    if (i === 0) await new Promise((resolve) => setTimeout(resolve, 120))
  }
  return { outcome: 'unconfirmed' }
}

export async function importLoadout(
  http: AxiosInstance,
  request: ImportRequest
): Promise<ImportResults> {
  const { target, flow, game, enabled, previous, signal } = request
  const options = { signal, 'axios-retry': { retries: 0 } }
  const writeOptions = {
    ...options,
    headers: { [AKARI_NO_RETRY_HEADER]: '1', 'Content-Type': 'application/json' }
  }
  const current = () => !signal.aborted && request.current()
  const report = (outcome: ImportOutcome) =>
    Object.fromEntries(enabled.map((slot) => [slot, { outcome }])) as ImportResults
  const validDraft = async () => {
    if (!current()) return false
    const { data } = await http.get<ChampSelectSession>(sessionPath, options)
    return current() && canWriteDraft(data, flow, target)
  }
  if (
    !current() ||
    target.opponent.id !== game.opponentId ||
    target.opponent.reason === 'preview' ||
    !enabled.length
  )
    return report('changed')
  try {
    // Keep trailing zeroes in unquoted minor versions such as 16.10. Axios's automatic
    // JSON transform would otherwise turn that string into the number 16.1.
    const { data } = await http.get<string>('/lol-patch/v1/game-version', {
      ...options,
      responseType: 'text'
    })
    const raw = data.trim()
    const local = clientPatch(raw.startsWith('"') ? JSON.parse(raw) : raw)
    if (!local || !game.patch) return report('unknownPatch')
    if (!allowedPatch(game.patch, local, request.releases)) return report('wrongPatch')
  } catch {
    return report('unknownPatch')
  }
  if (!current()) return report('changed')

  const verify = async (read: () => Promise<string | null>): Promise<SlotResult> => {
    const result = await confirm(read, current)
    return result.confirmed && !(await validDraft()) ? { outcome: 'changed' } : result
  }
  const applySpells = async (writing: () => void): Promise<SlotResult> => {
    if (!spellsFromGame(game, target.lane)) return { outcome: 'otherLane' }
    const read = async () => {
      const { data } = await http.get<MySelection>(selectionPath, options)
      return data.cellId === target.cell &&
        data.championId === target.championId &&
        (!data.puuid || data.puuid === target.player) &&
        Number.isInteger(data.spell1Id) &&
        Number.isInteger(data.spell2Id)
        ? data
        : null
    }
    if (!(await validDraft())) return { outcome: 'changed' }
    // Read last. An earlier spell snapshot can go stale while checking a slow draft.
    const selection = await read()
    if (!current() || !selection) return { outcome: 'changed' }
    const desired = spellPair(
      game,
      request.spells,
      request.level,
      flow.map,
      selection,
      request.flash,
      target
    )
    if (!desired) return { outcome: 'invalid' }
    const confirmed = spellKey(desired)
    if (spellKey(selection) === confirmed) return { outcome: 'same', confirmed }
    if (
      (previous.spells || request.submitted?.spells) &&
      previous.spells !== spellKey(selection) &&
      request.submitted?.spells !== spellKey(selection)
    )
      return { outcome: 'edited' }
    writing()
    request.onSubmit?.('spells', confirmed)
    await http.patch(selectionPath, desired, writeOptions)
    return verify(async () => {
      const after = await read()
      return after && spellKey(after) === confirmed ? confirmed : null
    })
  }

  const applyRunes = async (writing: () => void): Promise<SlotResult> => {
    if (!runesFromGame(game, target.lane)) return { outcome: 'otherLane' }
    const build = runePage(game, request.styles)
    if (flow.map?.properties?.suppressRunesMasteriesPerks || !build) return { outcome: 'invalid' }
    const desired = pageKey(build)
    const matches = (p: PerkPage) => p.isValid === true && pageKey(p) === desired
    const read = async () => (await http.get<PerkPage[]>(pagesPath, options)).data
    const pages = await read()
    if (!current()) return { outcome: 'changed' }
    const selected = pages.filter((p) => p.current)
    if (selected.length > 1) return { outcome: 'pageConflict' }
    const active = selected[0]
    const named = pages.filter((p) => ours(p.name))
    let page = named[0]
    const replacement = request.replacement
    if (replacement) {
      const candidates = pages.filter((p) => p.id === replacement.id)
      if (
        named.length ||
        candidates.length !== 1 ||
        !editable(candidates[0]) ||
        pageChoice(candidates[0]).fingerprint !== replacement.fingerprint
      )
        return { outcome: 'pageConflict' }
      page = candidates[0]
    }
    if (!replacement && active && matches(active)) {
      if (!(await validDraft())) return { outcome: 'changed' }
      return { outcome: 'same', confirmed: currentKey(active) }
    }
    if (
      (previous.runes || request.submitted?.runes) &&
      (!active ||
        (previous.runes !== currentKey(active) &&
          (!dedicated(active) || request.submitted?.runes !== currentKey(active))))
    )
      return { outcome: 'edited' }
    if (named.length > 1 || (!replacement && page && !dedicated(page)))
      return { outcome: 'pageConflict' }
    const body = {
      ...build,
      name: pageName,
      isEditable: true,
      isTemporary: false,
      isRecommendationOverride: false
    }
    if (!page) {
      const { data } = await http.get<PerkInventory>('/lol-perks/v1/inventory', options)
      if (data.isCustomPageCreationUnlocked === false) return { outcome: 'invalid' }
      if (data.canAddCustomPage !== true) {
        const choices = pages
          .filter((p) => editable(p) && p.name?.trim() && Array.isArray(p.selectedPerkIds))
          .map(pageChoice)
        return { outcome: 'noRoom', choices }
      }
    }
    if (!page) {
      if (!(await validDraft()) || !current()) return { outcome: 'changed' }
      writing()
      request.onSubmit?.('runes')
      const { data: added } = await http.post<PerkPage>(pagesPath, body, writeOptions)
      if (!current()) return { outcome: 'changed' }
      if (!dedicated(added)) return { outcome: 'unconfirmed' }
      page = added
      if (page.current) request.onSubmit?.('runes', JSON.stringify([page.id, pageName, desired]))
    }
    if (replacement || !matches(page)) {
      // The user may edit, rename or switch the page while the client is responding.
      // Check the entire chosen page again immediately before overwriting it.
      if (!(await validDraft())) return { outcome: 'changed' }
      const fresh = await read()
      if (!current()) return { outcome: 'changed' }
      const same = fresh.filter((p) => p.id === page.id)
      if (
        same.length !== 1 ||
        !editable(same[0]) ||
        fresh.some((p) => ours(p.name) && p.id !== page.id) ||
        pageChoice(same[0]).fingerprint !== (replacement ?? pageChoice(page)).fingerprint
      )
        return { outcome: 'pageConflict' }
      const expectedActive = page.current ? page : active
      const now = fresh.filter((p) => p.current)
      if (
        now.length > 1 ||
        now[0]?.id !== expectedActive?.id ||
        (now[0] && expectedActive && currentKey(now[0]) !== currentKey(expectedActive))
      )
        return { outcome: 'edited' }
      writing()
      request.onSubmit?.('runes', JSON.stringify([page.id, pageName, desired]))
      await http.put(`${pagesPath}/${page.id}`, { ...body, id: page.id }, writeOptions)
      if (!current()) return { outcome: 'changed' }
    }
    if (!page.current) {
      // Never activate a partial, renamed, or manually edited page. The current selection
      // may also have changed while the client saved the dedicated page.
      if (!(await validDraft())) return { outcome: 'changed' }
      const updated = await read()
      if (!current()) return { outcome: 'changed' }
      const saved = updated.find((p) => p.id === page.id)
      if (!saved || !dedicated(saved) || !matches(saved)) return { outcome: 'unconfirmed' }
      if (
        updated.filter((p) => ours(p.name)).length !== 1 ||
        updated.filter((p) => p.current).length > 1
      )
        return { outcome: 'pageConflict' }
      if (!saved.current) {
        const now = updated.find((p) => p.current)
        if (now?.id !== active?.id || (now && active && currentKey(now) !== currentKey(active)))
          return { outcome: 'edited' }
        writing()
        // Only activated, not written: the page keeps the name it has.
        request.onSubmit?.('runes', JSON.stringify([page.id, saved.name, desired]))
        await http.put('/lol-perks/v1/currentpage', page.id, writeOptions)
      }
    }
    return verify(async () => {
      const after = (await read()).filter((p) => p.current)
      const result = after[0]
      return after.length === 1 && result.id === page.id && dedicated(result) && matches(result)
        ? currentKey(result)
        : null
    })
  }

  const results: ImportResults = {}
  await Promise.all(
    enabled.map(async (slot) => {
      let sent = false
      try {
        const apply = slot === 'runes' ? applyRunes : applySpells
        results[slot] = await apply(() => {
          sent = true
        })
      } catch {
        results[slot] = { outcome: sent ? 'unconfirmed' : 'failed' }
      }
      // One slot may be verified long before the other. A swap must preserve the completed
      // slot's readback even if it cancels the rest of the import.
      if (current()) request.onResult?.(slot, results[slot])
    })
  )
  return results
}
