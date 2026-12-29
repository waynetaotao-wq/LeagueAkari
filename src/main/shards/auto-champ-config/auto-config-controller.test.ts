import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AutoChampConfigController } from './auto-config-controller'
import type { AutoChampionConfigMainContext } from './context'
import { AutoChampConfigSettings } from './state'

vi.mock('@main/i18n', () => ({
  i18next: { t: (key: string, args: { name?: string }) => args?.name ?? key }
}))

const disposers: Array<() => void> = []
afterEach(() => disposers.splice(0).forEach((dispose) => dispose()))

const runes = {
  primaryStyleId: 8100,
  subStyleId: 8200,
  selectedPerkIds: [8112, 8139, 8143, 8106, 8226, 8210, 5008, 5008, 5011]
}
const spells = { spell1Id: 12, spell2Id: 4 }
const settle = async () => {
  // No timers in the controller. Let the local interface answer and all continuations finish.
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function watchPresets() {
  const settings = new AutoChampConfigSettings()
  const managedReaction: typeof reaction = (expression, effect, options) => {
    const dispose = reaction(expression, effect, options)
    disposers.push(dispose)
    return dispose
  }
  const data = observable({
    champSelect: {
      currentChampion: 0,
      disabledChampionIds: new Set<number>(),
      session: {
        id: 'draft',
        gameId: 0,
        localPlayerCellId: 0,
        myTeam: [{ cellId: 0, championId: 0, assignedPosition: 'middle', puuid: 'me' }],
        timer: { phase: 'BAN_PICK', adjustedTimeLeftInPhase: 10 }
      }
    },
    gameflow: {
      phase: 'ChampSelect',
      session: {
        gameData: { queue: { type: 'RANKED_SOLO_5x5', gameMode: 'CLASSIC' } }
      }
    },
    chat: { conversations: { championSelect: null } },
    summoner: { me: { puuid: 'me' } },
    gameData: {
      champions: { 238: { name: 'Zed' } },
      summonerSpells: {},
      perks: {},
      perkstyles: { styles: {} }
    }
  })
  const base = {
    ...runes,
    isEditable: true,
    isTemporary: false,
    isRecommendationOverride: false,
    selectedPerkIds: [8128, ...runes.selectedPerkIds.slice(1)]
  }
  const pages = [
    { ...base, id: 8, name: 'My rune page', current: true },
    { ...base, id: 9, name: '[League Akari] Zed99', current: false },
    { ...base, id: 10, name: '[Akari] Zed', current: false }
  ]
  const perks = {
    getPerkInventory: vi.fn(async () => ({ data: { canAddCustomPage: false } })),
    getPerkPages: vi.fn(async () => ({ data: structuredClone(pages) })),
    putPage: vi.fn(async (page: { id: number }) =>
      Object.assign(
        pages.find((p) => p.id === page.id)!,
        page
      )
    ),
    putCurrentPage: vi.fn(async (id: number) => {
      for (const page of pages) page.current = page.id === id
    })
  }
  const setSummonerSpells = vi.fn(async () => {})
  const controller = new AutoChampConfigController({
    settings,
    leagueClient: {
      data,
      state: { isConnected: true },
      api: { perks, champSelect: { setSummonerSpells } }
    },
    logger: { info: vi.fn(), warn: vi.fn() },
    ipc: { sendEvent: vi.fn() },
    mobxUtils: { reaction: managedReaction }
  } as unknown as AutoChampionConfigMainContext)
  controller.watch()
  const lock = () =>
    runInAction(() => {
      settings.setEnabled(true)
      data.champSelect.currentChampion = 238
      data.champSelect.session.myTeam[0].championId = 238
    })
  return { data, settings, pages, perks, setSummonerSpells, lock }
}

describe('personal presets during champion select', () => {
  it.each([
    ['ranked-default', 'ranked-middle'],
    ['ranked-middle', 'ranked-default']
  ])(
    'applies %s runes with %s spells independently, without borrowing other pages',
    async (runeKey, spellKey) => {
      const { data, settings, pages, perks, setSummonerSpells, lock } = watchPresets()
      const before = structuredClone(pages.slice(0, 2))
      settings.updateRunes(238, runeKey, runes)
      settings.updateSummonerSpells(238, spellKey, spells)
      lock()
      await settle()
      expect(setSummonerSpells).toHaveBeenCalledWith(spells)
      expect(pages[2]).toMatchObject({ ...runes, current: true })
      expect(pages.slice(0, 2)).toEqual(before.map((page) => ({ ...page, current: false })))
      runInAction(() => {
        data.champSelect.session.timer.adjustedTimeLeftInPhase--
        data.champSelect.session.gameId = 13
      })
      await settle()
      expect(perks.putPage).toHaveBeenCalledTimes(1)
      expect(setSummonerSpells).toHaveBeenCalledTimes(1)
    }
  )

  // [lolps] From the second game of a client run on, the client's game-flow session carries the
  // id of the game before for the whole champion select (its own logs, 2026-12-28). A preset
  // that waited for the two ids to agree was applied in the first champion select only.
  it('applies the presets in the champion select that follows a game, whose id the game-flow session still carries', async () => {
    const { data, settings, pages, setSummonerSpells, lock } = watchPresets()
    settings.updateRunes(238, 'ranked-default', runes)
    settings.updateSummonerSpells(238, 'ranked-middle', spells)
    runInAction(() => {
      data.champSelect.session.gameId = 102
      Object.assign(data.gameflow.session, { phase: 'ChampSelect' })
      Object.assign(data.gameflow.session.gameData, { gameId: 101 })
    })
    lock()
    await settle()
    expect(setSummonerSpells).toHaveBeenCalledWith(spells)
    expect(pages[2]).toMatchObject({ ...runes, current: true })
  })

  it('waits for the seat and leaves the page alone if it is renamed before the write', async () => {
    const { data, settings, pages, perks, setSummonerSpells } = watchPresets()
    settings.updateRunes(238, 'ranked-default', runes)
    settings.updateSummonerSpells(238, 'ranked-middle', spells)
    settings.setEnabled(true)
    runInAction(() => {
      data.champSelect.currentChampion = 238
    })
    await settle()
    expect(setSummonerSpells).not.toHaveBeenCalled()
    expect(perks.getPerkInventory).not.toHaveBeenCalled()

    perks.getPerkPages.mockImplementationOnce(async () => {
      const snapshot = structuredClone(pages)
      pages[2].name = 'I want to keep this page'
      return { data: snapshot }
    })
    runInAction(() => {
      data.champSelect.session.myTeam[0].championId = 238
    })
    await settle()
    expect(setSummonerSpells).toHaveBeenCalledWith(spells)
    expect(perks.putPage).not.toHaveBeenCalled()
    expect(perks.putCurrentPage).not.toHaveBeenCalled()
  })

  it('stops before updating the page when a trade overtakes the inventory read', async () => {
    const { data, settings, perks, lock } = watchPresets()
    settings.updateRunes(238, 'ranked-middle', runes)
    lock()
    expect(perks.getPerkInventory).toHaveBeenCalledOnce()
    runInAction(() => {
      data.champSelect.session.myTeam[0].championId = 103
    })
    await settle()
    expect(perks.putPage).not.toHaveBeenCalled()
    expect(perks.putCurrentPage).not.toHaveBeenCalled()
  })
})
