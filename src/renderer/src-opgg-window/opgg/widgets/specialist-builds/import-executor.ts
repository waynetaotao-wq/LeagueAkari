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
  clientPatch,
  draftObstacle,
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
  /**
   * Why an import did not go through, in the client's own terms, for the application log: what
   * the client answered where a version was expected, which request failed and with what
   * status, what its own session said. Addresses of the local interface and numbers only.
   */
  onNote?: (text: string) => void
  /**
   * Whether a page is one the app's general writers made (see `generatedRunePage`). With no room
   * for a page of its own the import takes one of these, and never any other page, by itself.
   */
  generated?: (page: PerkPage) => boolean
  signal: AbortSignal
  current: () => boolean
}

// A failed request, as far as the log needs it: the address asked and how it ended.
function describeFailure(error: unknown) {
  const failure = error as {
    config?: { method?: string; url?: string }
    response?: { status?: number }
    code?: string
    name?: string
  } | null
  const where = failure?.config?.url
    ? `${failure.config.method ?? 'get'} ${failure.config.url}`
    : 'request'
  return `${where} -> ${failure?.response?.status ?? failure?.code ?? failure?.name ?? 'error'}`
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
    if (!current()) return false
    const obstacle = draftObstacle(data, flow, target)
    if (obstacle) request.onNote?.(`the session read from the client says ${obstacle}`)
    return !obstacle
  }
  if (
    !current() ||
    target.opponent.id !== game.opponentId ||
    target.opponent.reason === 'preview' ||
    !enabled.length
  )
    return report('changed')

  // [lolps] The patch the client is on: the game version it reports, and failing that its own
  // build. The first was the only source until 2026-12-29 and was misread in every real import
  // (see clientPatch), so there are two now, and what could not be read goes to the log.
  const unread: string[] = []
  let local: string | null = null
  try {
    // Keep trailing zeroes in unquoted minor versions such as 16.10. Axios's automatic
    // JSON transform would otherwise turn that string into the number 16.1.
    const { data } = await http.get<string>('/lol-patch/v1/game-version', {
      ...options,
      responseType: 'text'
    })
    // Only text is a version. A body some transport has already parsed (the number 16.1 for
    // "16.10") is not read at all.
    if (typeof data !== 'string') unread.push(`game-version is ${typeof data}, not text`)
    else {
      const raw = data.trim()
      const version: unknown = raw.startsWith('"') ? JSON.parse(raw) : raw
      local = clientPatch(version)
      if (!local) unread.push(`game-version="${String(version).slice(0, 96)}"`)
    }
  } catch (error) {
    unread.push(describeFailure(error))
  }
  if (!local && current()) {
    try {
      const { data } = await http.get<{ version?: unknown }>('/system/v1/builds', options)
      local = clientPatch(data?.version)
      if (!local) unread.push(`builds.version="${String(data?.version).slice(0, 48)}"`)
      // The second source decided: the log keeps what the first one had answered.
      else request.onNote?.(`client patch ${local} taken from its build: ${unread.join('; ')}`)
    } catch (error) {
      unread.push(describeFailure(error))
    }
  }
  if (!current()) return report('changed')
  if (!local) {
    request.onNote?.(`client patch not read: ${unread.join('; ')}`)
    return report('unknownPatch')
  }
  if (!game.patch) {
    request.onNote?.('the recorded game carries no patch')
    return report('unknownPatch')
  }
  if (!allowedPatch(game.patch, local, request.releases)) {
    request.onNote?.(`recorded on ${game.patch}, the client is on ${local}`)
    return report('wrongPatch')
  }

  // Ends a slot and says why in the log. Only for the ends a log of a real champion select has
  // to explain; a draft that moved on is reported by `validDraft`, and success needs no note.
  const stop = (
    slot: Slot,
    outcome: ImportOutcome,
    why: string,
    extra?: Pick<SlotResult, 'choices'>
  ): SlotResult => {
    request.onNote?.(`${slot}: ${why}`)
    return { outcome, ...extra }
  }
  const verify = async (slot: Slot, read: () => Promise<string | null>): Promise<SlotResult> => {
    const result = await confirm(read, current)
    if (result.outcome === 'unconfirmed')
      request.onNote?.(`${slot}: written, but the client did not show it when read back`)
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
    if (!current()) return { outcome: 'changed' }
    if (!selection) return stop('spells', 'changed', 'my own selection is not the seat decided for')
    const desired = spellPair(
      game,
      request.spells,
      request.level,
      flow.map,
      selection,
      request.flash,
      target
    )
    if (!desired)
      return stop('spells', 'invalid', `the pair ${game.spells.join('+')} cannot be used here`)
    const confirmed = spellKey(desired)
    if (spellKey(selection) === confirmed) return { outcome: 'same', confirmed }
    if (
      (previous.spells || request.submitted?.spells) &&
      previous.spells !== spellKey(selection) &&
      request.submitted?.spells !== spellKey(selection)
    )
      return stop('spells', 'edited', 'the pair was changed by hand after the import')
    writing()
    request.onSubmit?.('spells', confirmed)
    await http.patch(selectionPath, desired, writeOptions)
    return verify('spells', async () => {
      const after = await read()
      return after && spellKey(after) === confirmed ? confirmed : null
    })
  }

  const applyRunes = async (writing: () => void): Promise<SlotResult> => {
    if (!runesFromGame(game, target.lane)) return { outcome: 'otherLane' }
    const build = runePage(game, request.styles)
    if (flow.map?.properties?.suppressRunesMasteriesPerks)
      return stop('runes', 'invalid', 'this map has no runes')
    if (!build)
      return stop('runes', 'invalid', 'the recorded page does not fit the rune trees of the client')
    const desired = pageKey(build)
    const matches = (p: PerkPage) => p.isValid === true && pageKey(p) === desired
    const read = async () => (await http.get<PerkPage[]>(pagesPath, options)).data
    const pages = await read()
    if (!current()) return { outcome: 'changed' }
    const selected = pages.filter((p) => p.current)
    if (selected.length > 1)
      return stop('runes', 'pageConflict', `${selected.length} pages are marked as selected`)
    const active = selected[0]
    const named = pages.filter((p) => ours(p.name))
    let page = named[0]
    const replacement = request.replacement
    // A page of the general writers taken because the account has no room (see below).
    let taken: PageChoice | undefined
    // The page was made by this very call: nobody else has seen it yet.
    let created = false
    if (replacement) {
      const candidates = pages.filter((p) => p.id === replacement.id)
      if (
        named.length ||
        candidates.length !== 1 ||
        !editable(candidates[0]) ||
        pageChoice(candidates[0]).fingerprint !== replacement.fingerprint
      )
        return stop('runes', 'pageConflict', 'the page named for replacement is not as it was')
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
      return stop('runes', 'edited', 'the selected page was changed by hand after the import')
    if (named.length > 1)
      return stop('runes', 'pageConflict', `${named.length} pages carry the name of the import`)
    if (!replacement && page && !dedicated(page))
      return stop('runes', 'pageConflict', 'the page with the name of the import cannot be edited')
    const body = {
      ...build,
      name: pageName,
      isEditable: true,
      isTemporary: false,
      isRecommendationOverride: false
    }
    if (!page) {
      const { data } = await http.get<PerkInventory>('/lol-perks/v1/inventory', options)
      if (data.isCustomPageCreationUnlocked === false)
        return stop('runes', 'invalid', 'the client does not allow custom pages on this account')
      // An answer that does not say whether there is room says nothing about the account being
      // full: no page is created and none is taken on the strength of it.
      const choices = () =>
        pages
          .filter((p) => editable(p) && p.name?.trim() && Array.isArray(p.selectedPerkIds))
          .map(pageChoice)
      if (typeof data.canAddCustomPage !== 'boolean')
        return stop('runes', 'noRoom', 'the client did not say whether a page can be added', {
          choices: choices()
        })
      if (!data.canAddCustomPage) {
        // [lolps] No room for a page of its own. That is the usual state, not a rare one: the
        // general writers add a page whenever there is room, so an account that has used
        // automatic runes for a while is full of their pages. One of those is taken (renamed and
        // rewritten below, with the same checks as a page the user names): preferably one that
        // is not selected. A page the player made is never taken without being asked for.
        const lendable = request.generated ? pages.filter(request.generated) : []
        const lent = lendable.find((p) => !p.current) ?? lendable[0]
        if (!lent || pages.filter((p) => p.id === lent.id).length !== 1)
          return stop(
            'runes',
            'noRoom',
            `no room for a page (${pages.length} pages, ${lendable.length} made by the app)`,
            { choices: choices() }
          )
        page = lent
        taken = pageChoice(lent)
      }
    }
    if (!page) {
      if (!(await validDraft()) || !current()) return { outcome: 'changed' }
      writing()
      request.onSubmit?.('runes')
      const { data: added } = await http.post<PerkPage>(pagesPath, body, writeOptions)
      if (!current()) return { outcome: 'changed' }
      if (!dedicated(added))
        return stop(
          'runes',
          'unconfirmed',
          'the page the client created is not the page of the import'
        )
      // "Created by this call" has to mean a page that was not there before: an answer naming
      // a page that already existed is not taken as leave to write that page.
      if (pages.some((p) => p.id === added.id))
        return stop('runes', 'unconfirmed', 'the client answered the creation with an old page')
      page = added
      created = true
      if (page.current) request.onSubmit?.('runes', JSON.stringify([page.id, pageName, desired]))
    }
    if (replacement || taken || !matches(page)) {
      // The user may edit, rename or switch the page while the client is responding.
      // Check the entire chosen page again immediately before overwriting it.
      if (!(await validDraft())) return { outcome: 'changed' }
      const fresh = await read()
      if (!current()) return { outcome: 'changed' }
      const same = fresh.filter((p) => p.id === page.id)
      if (same.length !== 1 || !editable(same[0]))
        return stop('runes', 'pageConflict', 'the page to write is gone or cannot be edited')
      if (fresh.some((p) => ours(p.name) && p.id !== page.id))
        return stop('runes', 'pageConflict', 'another page carries the name of the import')
      // [lolps] A page this call created a moment ago is not compared field by field with the
      // client's answer: the client may finish it after answering (fill it, give it its place
      // among the pages, stamp it, select it). It only has to carry the name it was created
      // with. Every other page has to be exactly what was read first.
      if (
        created
          ? !ours(same[0].name)
          : pageChoice(same[0]).fingerprint !==
            (replacement ?? taken ?? pageChoice(page)).fingerprint
      )
        return stop('runes', 'pageConflict', 'the page to write changed between two reads')
      const now = fresh.filter((p) => p.current)
      // What must be selected now. A new page the client answered as selected has to be
      // selected still; one it answered as not selected may have been selected by the client
      // since, or the selection is where it was. Anything else is the player's doing.
      const expectedActive = created
        ? page.current || now[0]?.id === page.id
          ? same[0]
          : active
        : page.current
          ? page
          : active
      if (
        now.length > 1 ||
        now[0]?.id !== expectedActive?.id ||
        (now[0] && expectedActive && currentKey(now[0]) !== currentKey(expectedActive))
      )
        return stop('runes', 'edited', 'another page was selected or edited meanwhile')
      if (created) page = same[0]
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
      if (!saved || !dedicated(saved) || !matches(saved))
        return stop(
          'runes',
          'unconfirmed',
          saved
            ? `the saved page does not hold what was written (valid=${saved.isValid})`
            : 'the saved page is gone'
        )
      if (updated.filter((p) => ours(p.name)).length !== 1)
        return stop('runes', 'pageConflict', 'another page carries the name of the import')
      if (updated.filter((p) => p.current).length > 1)
        return stop('runes', 'pageConflict', 'several pages are marked as selected')
      if (!saved.current) {
        const now = updated.find((p) => p.current)
        if (now?.id !== active?.id || (now && active && currentKey(now) !== currentKey(active)))
          return stop('runes', 'edited', 'another page was selected or edited meanwhile')
        writing()
        // Only activated, not written: the page keeps the name it has.
        request.onSubmit?.('runes', JSON.stringify([page.id, saved.name, desired]))
        await http.put('/lol-perks/v1/currentpage', page.id, writeOptions)
      }
    }
    return verify('runes', async () => {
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
      } catch (error) {
        results[slot] = { outcome: sent ? 'unconfirmed' : 'failed' }
        // A request that was cancelled because the draft moved on is not a failure to report.
        if (current()) request.onNote?.(`${slot}: ${describeFailure(error)}`)
      }
      // One slot may be verified long before the other. A swap must preserve the completed
      // slot's readback even if it cancels the rest of the import.
      if (current()) request.onResult?.(slot, results[slot])
    })
  )
  return results
}
