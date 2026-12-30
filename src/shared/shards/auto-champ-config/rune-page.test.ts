import type { PerksHttpApi } from '@shared/http-api-axios-helper/league-client/perks'
import { SPECIALIST_RUNE_PAGE } from '@shared/shards/specialist-builds'
import type { PerkPage } from '@shared/types/league-client/perks'
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import YAML from 'yaml'

import {
  PRESET_RUNE_PAGE_LABEL,
  type RunePageNaming,
  generatedRunePage,
  presetRunePageNaming,
  recommendationRunePageNaming,
  writeRunePage
} from './rune-page'

const champions = { 103: { name: 'Ahri' }, 238: { name: 'Zed' }, 61: { name: 'Orianna' } }
const recommendation: RunePageNaming = { label: '[League Akari]', positions: ['Mid', 'Top'] }
const presets: RunePageNaming = { label: '[Akari]', positions: ['Middle', 'Top'] }
const runes = {
  primaryStyleId: 8100,
  subStyleId: 8000,
  selectedPerkIds: [8112, 8143, 8138, 8135, 9105, 8017, 5005, 5008, 5001]
}
const other = [8112, 8143, 8138, 8135, 9104, 8014, 5005, 5008, 5001]

function page(id: number, name: string, extra: Partial<PerkPage> = {}) {
  return {
    id,
    name,
    current: false,
    isEditable: true,
    isValid: true,
    isTemporary: false,
    isRecommendationOverride: false,
    quickPlayChampionIds: [],
    recommendationChampionId: 0,
    lastModified: 1,
    order: id,
    primaryStyleId: 8100,
    subStyleId: 8000,
    selectedPerkIds: [...other],
    ...extra
  } as PerkPage
}

// A stand-in for the client's rune pages: full unless `room`.
function account(pages: PerkPage[], room = false) {
  const writes: string[] = []
  const answer = <T>(data: T) => Promise.resolve({ data: structuredClone(data) })
  const api = {
    getPerkInventory: () => answer({ canAddCustomPage: room, isCustomPageCreationUnlocked: true }),
    getPerkPages: () => answer(pages),
    postPerkPage: (body: Record<string, unknown>) => {
      writes.push('create')
      const created = page(900 + pages.length, String(body.name), {
        ...(body as Partial<PerkPage>),
        primaryStyleId: Number(body.primaryStyleId)
      })
      pages.push(created)
      return answer(created)
    },
    putPage: (body: Partial<PerkPage>) => {
      writes.push(`write ${body.id}`)
      Object.assign(
        pages.find((entry) => entry.id === body.id)!,
        body,
        { isValid: true }
      )
      return answer(null)
    },
    putCurrentPage: (id: number) => {
      writes.push(`select ${id}`)
      for (const entry of pages) entry.current = entry.id === id
      return answer(null)
    }
  } as unknown as PerksHttpApi
  const write = (name: string, naming: RunePageNaming) =>
    writeRunePage(api, { name, ...naming, runes, champions, current: () => true })
  return { pages, writes, write }
}

describe('the names of the general writers’ rune pages', () => {
  // The names really used: the app's own translations, in both languages.
  const load = (file: string) => YAML.parse(fs.readFileSync(`src/shared/i18n/${file}`, 'utf8'))
  const translator = (language: string) => {
    const common = load(`${language}/common.yaml`)
    const opgg = load(`${language}/renderer/opgg.yaml`)
    return (key: string, options?: { ns?: string }) => {
      const value = key
        .split('.')
        .reduce<unknown>(
          (node, part) => (node as Record<string, unknown> | undefined)?.[part],
          options?.ns === 'common' ? common : opgg
        )
      return typeof value === 'string' ? value : key
    }
  }

  it.each(['zh-CN', 'en'])('are a label and five lane names that exist in %s', (language) => {
    const t = translator(language)
    const window = recommendationRunePageNaming(t)
    expect(window.label).toBe('[League Akari]')
    expect(window.positions).toHaveLength(5)
    const own = presetRunePageNaming(t)
    expect(own.label).toBe(PRESET_RUNE_PAGE_LABEL)
    expect(PRESET_RUNE_PAGE_LABEL).toBe('[Akari]')
    expect(own.positions).toHaveLength(5)
    // No lane name is a translation key that was not found, and none is empty.
    for (const name of [...window.positions, ...own.positions]) {
      expect(name).not.toMatch(/positions\./)
      expect(name.trim()).not.toBe('')
    }
    // A page named the way each writer names it is recognised as that writer's.
    const names = { 238: { name: 'Zed' }, 103: { name: 'Ahri' } }
    expect(
      generatedRunePage(page(1, `[League Akari] Zed - ${window.positions[2]}`), window, names)
    ).toBe(true)
    expect(
      generatedRunePage(
        page(1, `[League Akari] Zed - ${window.positions[2]} - vs Ahri · OP.GG+BZ`),
        window,
        names
      )
    ).toBe(true)
    expect(generatedRunePage(page(1, `[Akari] Zed - ${own.positions[2]}`), own, names)).toBe(true)
  })
})

describe('generatedRunePage', () => {
  it('knows a page a general writer made: its label, a champion, its lane, its matchup', () => {
    for (const name of [
      '[League Akari] Ahri',
      '[League Akari] Ahri - Mid',
      '[League Akari] Zed - Top',
      '[League Akari] Zed - Mid - vs Ahri · OP.GG',
      '[League Akari] Zed - Mid - vs Ahri · OP.GG+BZ',
      '[League Akari] Zed - Mid - vs Orianna · BZ',
      '[League Akari] 238'
    ])
      expect(generatedRunePage(page(1, name), recommendation, champions), name).toBe(true)
    expect(generatedRunePage(page(1, '[Akari] Orianna - Middle'), presets, champions)).toBe(true)
    expect(generatedRunePage(page(1, '[Akari] Orianna'), presets, champions)).toBe(true)
  })

  // [lolps] Found by the independent review of 2026-12-29: recognising a page by its label and
  // champion alone took "[League Akari] <champion> - Keep this custom build", which the general
  // writer itself treats as the player's (see auto-loadout.integration.test.ts). The rule is the
  // writer's own: every part of the name has to be something it writes.
  it('leaves alone every page whose name the writer would not have written', () => {
    for (const name of [
      'Ahri',
      'My runes',
      '[League Akari]',
      '[League Akari] ',
      '[League Akari] my own page',
      '[League Akari]Ahri',
      '[OP.GG] Ahri - Mid',
      '[League Akari] Lux - Mid',
      '[League Akari] Ahri - Keep this custom build',
      '[League Akari] Zed - Mid (keep)',
      '[League Akari] Zed - my build',
      '[League Akari] Zed - Mid - my build',
      '[League Akari] Zed - Mid - vs Ahri · OP.GG - keep',
      '[League Akari] Zed - Mid - vs my nemesis · OP.GG',
      '[League Akari] Zed - Mid - vs Ahri',
      '[League Akari] Zed - Mid - vs Ahri · U.GG',
      '[League Akari] Zed - ',
      '[League Akari] Zed - Middle',
      // The other writer's page is not this writer's.
      '[Akari] Zed - Mid'
    ])
      expect(generatedRunePage(page(1, name), recommendation, champions), name).toBe(false)
    expect(generatedRunePage(page(1, '[Akari] Zed - Mid'), presets, champions)).toBe(false)
    expect(generatedRunePage(page(1, '[League Akari] Zed - Middle'), presets, champions)).toBe(
      false
    )
  })

  it('never takes the specialists’ page, whatever a champion is called', () => {
    const title = SPECIALIST_RUNE_PAGE.slice(SPECIALIST_RUNE_PAGE.indexOf(']') + 1).trim()
    const odd = { ...champions, 999: { name: title }, 998: { name: 'Zed99' } }
    expect(generatedRunePage(page(1, SPECIALIST_RUNE_PAGE), recommendation, odd)).toBe(false)
    expect(generatedRunePage(page(1, '[League Akari] Zed99'), recommendation, odd)).toBe(false)
    expect(generatedRunePage(page(1, `[Akari] ${title}`), presets, odd)).toBe(false)
    expect(generatedRunePage(page(1, `[Akari] ${title} - Middle`), presets, odd)).toBe(false)
    // Such a name would be an ordinary champion page otherwise.
    expect(generatedRunePage(page(1, '[Akari] Zed - Middle'), presets, odd)).toBe(true)
  })

  it('never takes a page that is not an ordinary editable page', () => {
    const named = '[League Akari] Ahri - Mid'
    const taken = (extra: Partial<PerkPage>, id = 1) =>
      generatedRunePage(page(id, named, extra), recommendation, champions)
    expect(taken({})).toBe(true)
    expect(taken({ isEditable: false })).toBe(false)
    expect(taken({ isTemporary: true })).toBe(false)
    expect(taken({ isRecommendationOverride: true })).toBe(false)
    expect(taken({ quickPlayChampionIds: [103] })).toBe(false)
    expect(taken({ recommendationChampionId: 103 })).toBe(false)
    expect(taken({ selectedPerkIds: undefined as never })).toBe(false)
    expect(taken({}, 0)).toBe(false)
    // No list of champions: nothing is recognised.
    expect(generatedRunePage(page(1, named), recommendation, undefined as never)).toBe(false)
  })
})

// [lolps] 2026-12-29. With a full account the specialists' import takes a page of the general
// writers (it has to: otherwise it can never write). When that was the last one, the general
// writer must be able to take it back, or automatic runes stop for every other champion.
describe('writeRunePage on a full account', () => {
  const mine = '[League Akari] Ahri - Mid'

  it('takes the specialists’ page back when it has no page of its own left', async () => {
    const a = account([
      page(8, 'Keep', { current: true }),
      page(21, SPECIALIST_RUNE_PAGE, { current: false })
    ])
    const result = await a.write(mine, recommendation)
    expect(result.status).toBe('replaced')
    expect(a.writes).toEqual(['write 21', 'select 21'])
    expect(a.pages[1]).toMatchObject({
      name: mine,
      current: true,
      selectedPerkIds: runes.selectedPerkIds
    })
    // The player's own page was not touched.
    expect(a.pages[0]).toMatchObject({ name: 'Keep', selectedPerkIds: other, current: false })
  })

  it('does the same for the page still carrying the earlier name, and when it is the selected one', async () => {
    const a = account([page(21, '[League Akari] Zed99', { current: true })])
    expect((await a.write('[Akari] Zed - Middle', presets)).status).toBe('replaced')
    expect(a.writes).toEqual(['write 21'])
    expect(a.pages[0]).toMatchObject({ name: '[Akari] Zed - Middle', current: true })
  })

  it('prefers a page of its own, and leaves the specialists’ page alone then', async () => {
    const a = account([
      page(21, SPECIALIST_RUNE_PAGE, { current: true }),
      page(22, '[League Akari] Zed - Mid')
    ])
    expect((await a.write(mine, recommendation)).status).toBe('replaced')
    expect(a.writes).toEqual(['write 22', 'select 22'])
    expect(a.pages[0]).toMatchObject({ name: SPECIALIST_RUNE_PAGE, selectedPerkIds: other })
  })

  // The one page a writer reuses although its name is not in the usual form: the page that
  // already carries exactly the name it is about to write (a build for no particular lane with
  // a matchup has no lane name in it). Nobody else takes such a page.
  it('reuses the page that already has the very name it is asked to write', async () => {
    const exact = '[League Akari] Zed - vs Ahri · OP.GG'
    expect(generatedRunePage(page(21, exact), recommendation, champions)).toBe(false)
    const a = account([page(8, 'Keep', { current: true }), page(21, exact)])
    expect((await a.write(exact, recommendation)).status).toBe('replaced')
    expect(a.writes).toEqual(['write 21', 'select 21'])
    expect(a.pages[1]).toMatchObject({ name: exact, selectedPerkIds: runes.selectedPerkIds })
    // Asked for another name, the same page is not this writer's to take.
    const b = account([page(8, 'Keep', { current: true }), page(21, exact)])
    expect((await b.write(mine, recommendation)).status).toBe('unavailable')
    expect(b.writes).toEqual([])
  })

  it('still creates a page while there is room, whatever else is there', async () => {
    const a = account([page(21, SPECIALIST_RUNE_PAGE, { current: true })], true)
    expect((await a.write(mine, recommendation)).status).toBe('created')
    expect(a.writes[0]).toBe('create')
    expect(a.pages[0]).toMatchObject({ name: SPECIALIST_RUNE_PAGE, selectedPerkIds: other })
  })

  it('takes nothing that is not the app’s: a personal page, a page it would not have named so, a protected page', async () => {
    for (const pages of [
      [page(8, 'Keep', { current: true })],
      [page(8, '[League Akari] Ahri - Keep this custom build')],
      [page(21, SPECIALIST_RUNE_PAGE, { isEditable: false })],
      [page(21, SPECIALIST_RUNE_PAGE, { quickPlayChampionIds: [238] })],
      // Another writer's page is not this writer's, and is not lent either.
      [page(22, '[Akari] Zed - Middle')]
    ]) {
      const a = account(pages)
      expect((await a.write(mine, recommendation)).status).toBe('unavailable')
      expect(a.writes).toEqual([])
    }
  })

  // Found by the independent review: counting only the editable ones took the second page when
  // the first was protected. Two pages with a name of the specialists' are a state the import
  // itself stops at ("2 pages carry the name of the import"); the general writer keeps out too.
  it('takes none of the specialists’ pages while two exist, even when one of them is protected', async () => {
    for (const first of [
      page(21, SPECIALIST_RUNE_PAGE),
      page(21, SPECIALIST_RUNE_PAGE, { quickPlayChampionIds: [238] }),
      page(21, SPECIALIST_RUNE_PAGE, { isEditable: false }),
      page(21, SPECIALIST_RUNE_PAGE, { isRecommendationOverride: true })
    ]) {
      const a = account([
        page(8, 'Keep', { current: true }),
        first,
        page(22, '[League Akari] Zed99')
      ])
      expect((await a.write(mine, recommendation)).status).toBe('unavailable')
      expect(a.writes).toEqual([])
    }
  })
})
