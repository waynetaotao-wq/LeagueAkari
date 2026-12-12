import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  KeepAlive,
  createRenderer,
  defineComponent,
  h,
  nextTick,
  reactive,
  ssrContextKey
} from 'vue'

import { type OpggContext, provideOpgg, useOpgg } from './context'
import { matchupOverlay, matchupOverlayIdentity } from './matchup-overlay'
import { useLoadout } from './utils/loadout'
import OpggCounterIntel from './widgets/counter-intel/OpggCounterIntel.vue'
import { draftBuild, draftPriors, draftSession } from './widgets/counter-intel/fixtures'

// The real provideOpgg() context, the real lane-opponent widget and the real useLoadout() run
// together here, mounted the way App.vue and OpggView.vue mount them. Only the edges are stand-ins:
// IPC to the main process, the Pinia stores, and the League client's local interface, where every
// write a real client would receive is recorded. Nothing here proves real LCU or Electron behaviour.
const mocks = vi.hoisted(() => ({
  instance: vi.fn(),
  championDataStore: vi.fn(),
  opggStore: vi.fn(),
  leagueClientStore: vi.fn(),
  windowStore: vi.fn()
}))
vi.mock('@renderer-shared/shards', () => ({ useInstance: mocks.instance }))
vi.mock('@opgg-window/shards/opgg', () => ({ OpggRenderer: class {} }))
vi.mock('@renderer-shared/shards/champion-data', () => ({ ChampionDataRenderer: class {} }))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/ipc', () => ({ AkariIpcRenderer: class {} }))
vi.mock('@renderer-shared/shards/logger', () => ({ LoggerRenderer: class {} }))
vi.mock('@opgg-window/shards/opgg/store', () => ({ useOpggStore: mocks.opggStore }))
vi.mock('@renderer-shared/shards/champion-data/store', () => ({
  useChampionDataStore: mocks.championDataStore
}))
vi.mock('@renderer-shared/shards/league-client/store', () => ({
  useLeagueClientStore: mocks.leagueClientStore
}))
vi.mock('@renderer-shared/shards/window-manager/store', () => ({
  useOpggWindowStore: mocks.windowStore
}))
vi.mock('@renderer-shared/shards/auto-champ-config/store', () => ({
  useAutoChampConfigStore: () => ({ settings: { runesV2: {}, summonerSpells: {} } })
}))
vi.mock('@renderer-shared/providers/akari-resource', () => ({
  useAkariResourceProvider: () => ({ champions: { name: (id: number) => `英雄 ${id}` } })
}))
vi.mock('@renderer-shared/components/widgets/ChampionIcon.vue', () => ({
  default: { render: () => null }
}))
vi.mock('@renderer-shared/components/bz-guide/BzImageLoadout.vue', () => ({
  default: { render: () => null }
}))
vi.mock('@vicons/ionicons5', () => ({ RefreshSharp: { render: () => null } }))
vi.mock('i18next-vue', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    useMessage: () => ({ error: vi.fn(), warning: vi.fn(), success: vi.fn() }),
    ...Object.fromEntries(
      ['NButton', 'NIcon', 'NScrollbar', 'NSelect', 'NSpin', 'NSwitch'].map((name) => [
        name,
        defineComponent({ setup: () => () => h('div') })
      ])
    )
  }
})

// Under vitest the SFC template is not what is being tested; the widget's logic is its setup().
;(OpggCounterIntel as any).render = () => null

const renderer = createRenderer<any, any>({
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText() {},
  setElementText() {},
  parentNode: () => null,
  nextSibling: () => null,
  insert() {},
  remove() {},
  patchProp() {}
})

const MY_CHAMPION = 238
const OTHER_CHAMPION = 103
/** How long a stand-in request to the main process or to the client takes. */
const LATENCY_MS = 15

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const noStatistics = {
  games: null,
  wins: null,
  winRate: null,
  pickRate: null,
  banRate: null,
  kda: null,
  rank: null,
  rankChange: null,
  strengthTier: null,
  averagePlacement: null,
  firstPlaceRate: null
}
const sample = (games: number) => ({
  games,
  wins: games / 2,
  winRate: 0.5,
  pickRate: 0.5,
  rank: null,
  averagePlacement: null,
  firstPlaceRate: null
})
const loaded = (data: unknown, source = 'opgg') => ({
  status: 'success',
  preferredSource: source,
  effectiveSource: source,
  fallbackReason: null,
  attempts: [],
  data
})

interface WorldOptions {
  /** Champion details arrive this slowly (the widget's own debounce is 500 ms). */
  detailsDelayMs?: number
  /** During champion select the user is looking at the data tab instead of the 选人助手 tab. */
  dataTabOpen?: boolean
}

function createWorld(options: WorldOptions = {}) {
  vi.useFakeTimers()

  /** What the stand-in League client holds, and every write it received. */
  const client = {
    spells: { spell1Id: 6, spell2Id: 7 },
    pages: [] as Array<{ id: number; name: string; selectedPerkIds?: number[] }>,
    currentPageId: 0,
    itemSets: [] as Array<{ uid: string; title: string; blocks: unknown[] }>,
    spellWrites: [] as Array<{ spell1Id: number; spell2Id: number }>,
    pageWrites: [] as Array<{ name: string; selectedPerkIds: number[] }>,
    itemSetWrites: [] as Array<{ uid: string; title: string }>
  }
  const data = {
    /** The general build of the champion page; a refresh can bring other items. */
    coreItems: [6692, 3142],
    /** Opponents whose matchup sample the main process could not verify. */
    unverified: new Set<number>(),
    matchupDelayMs: 0,
    /** Keystone the matchup statistics recommend; a refresh can bring another. */
    matchupKeystone: 8112,
    bzGuide: null as null | (() => unknown)
  }
  const events: Record<string, () => void> = {}

  const ipcCall = vi.fn(async (_namespace: string, method: string, query: any) => {
    await wait(LATENCY_MS)
    if (method === 'counterIntel/rolePriors') return draftPriors
    if (method === 'counterIntel/matchupBuild') {
      if (data.matchupDelayMs) await wait(data.matchupDelayMs)
      const built = draftBuild(query)
      if (data.unverified.has(query.opponentChampionId)) {
        return { ...built, targetVerified: false, overlay: null, parsedSections: [], meta: null }
      }
      const runes = (built.overlay!.runes as any[])[0]
      runes.primary_rune_ids = [data.matchupKeystone, ...runes.primary_rune_ids.slice(1)]
      return built
    }
    if (method === 'counterIntel/bzGuide') {
      return data.bzGuide?.() ?? { found: false, row: null, reason: 'not-found' }
    }
    if (method === 'counterIntel/get') {
      return { ...query, rows: [], laneKillAvailable: false, updatedAt: new Date().toISOString() }
    }
    throw new Error(`Unexpected request ${method}`)
  })

  const championDataStore = reactive({
    settings: {
      preferredSource: 'opgg',
      preferences: { mode: 'ranked', region: 'kr', tier: 'emerald_plus', position: 'middle' }
    },
    availability: {
      sources: { opgg: { enabled: true }, lolps: { enabled: true }, qq101: { enabled: true } }
    }
  })
  const metadata = (query: any) => ({
    source: query.source,
    mode: query.mode,
    patch: query.patch ?? null,
    updatedAt: null,
    dataDate: null
  })
  let nextPageId = 0
  // One object stands in for every shard the window asks for through useInstance().
  const shards = {
    // OpggRenderer, ChampionDataRenderer
    updatePreferences: vi.fn(),
    setPreferences: vi.fn(),
    setPreferredSource: vi.fn(async (source: string) => {
      championDataStore.settings.preferredSource = source
    }),
    loadPatches: vi.fn(async (query: any) => {
      await wait(LATENCY_MS)
      return loaded(['16.18'], query.source)
    }),
    loadOverview: vi.fn(async (query: any) => {
      await wait(LATENCY_MS)
      return loaded(
        {
          metadata: metadata(query),
          sections: {
            champions: [MY_CHAMPION, OTHER_CHAMPION].map((championId) => ({
              championId,
              position: query.position ?? 'middle',
              performance: noStatistics,
              counterChampionIds: []
            }))
          }
        },
        query.source
      )
    }),
    loadDetails: vi.fn(async (query: any, championId: number) => {
      await wait(options.detailsDelayMs ?? LATENCY_MS)
      return loaded(
        {
          metadata: metadata(query),
          championId,
          summary: {
            championId,
            position: query.position ?? 'middle',
            performance: noStatistics,
            counterChampionIds: []
          },
          sections: {
            summonerSpells: [{ spellIds: [4, 14], performance: sample(1000) }],
            runePages: [
              {
                primaryStyleId: 8100,
                secondaryStyleId: 8000,
                primaryRuneIds: [8112, 8143, 8140, 8106],
                secondaryRuneIds: [9111, 8014],
                statShardIds: [5008, 5008, 5011],
                performance: sample(1000)
              }
            ],
            itemBuilds: [
              {
                slot: 'core',
                options: [{ itemIds: [...data.coreItems], performance: sample(1000) }]
              }
            ]
          }
        },
        query.source
      )
    }),
    // AkariIpcRenderer
    call: ipcCall,
    onEventVue: (_namespace: string, event: string, handler: () => void) => {
      events[event] = handler
      return () => {}
    },
    // LoggerRenderer
    warn: vi.fn(),
    // LeagueClientRenderer: the client's local interface
    writeItemSetsToDisk: vi.fn(async (itemSets: any[]) => {
      await wait(LATENCY_MS)
      client.itemSets = itemSets
      client.itemSetWrites.push(...itemSets.map(({ uid, title }) => ({ uid, title })))
    }),
    api: {
      champSelect: {
        action: vi.fn(),
        getMySelections: async () => ({ data: { ...client.spells } }),
        setSummonerSpells: vi.fn(async (spells: { spell1Id: number; spell2Id: number }) => {
          await wait(LATENCY_MS)
          client.spells = { ...spells }
          client.spellWrites.push({ ...spells })
        })
      },
      perks: {
        getPerkInventory: async () => ({ data: { canAddCustomPage: true } }),
        getPerkPages: async () => ({ data: client.pages }),
        postPerkPage: vi.fn(async (page: { name: string }) => {
          await wait(LATENCY_MS)
          const created = { id: ++nextPageId, name: page.name }
          client.pages.push(created)
          return { data: created }
        }),
        putPage: vi.fn(async (page: { id: number; name: string; selectedPerkIds: number[] }) => {
          Object.assign(
            client.pages.find((existing) => existing.id === page.id)!,
            page
          )
          client.pageWrites.push({ name: page.name, selectedPerkIds: page.selectedPerkIds })
        }),
        putCurrentPage: vi.fn(async (id: number) => {
          client.currentPageId = id
        })
      },
      chat: { chatSend: vi.fn(async () => {}) }
    }
  }
  mocks.instance.mockReturnValue(shards)
  mocks.championDataStore.mockReturnValue(championDataStore)
  const opggStore = reactive({
    savedPreferences: { flashPosition: 'auto' },
    frontendSettings: {
      autoApplyRunes: true,
      autoApplySpells: true,
      autoApplyItems: true,
      autoZed99Runes: false,
      autoZed99Spells: false,
      zed99UseFlashPreference: false
    }
  })
  mocks.opggStore.mockReturnValue(opggStore)
  const windowStore = reactive({ show: true, status: 'normal' })
  mocks.windowStore.mockReturnValue(windowStore)
  const lcs = reactive({
    champSelect: {
      session: null as any,
      disabledChampionIds: new Set<number>(),
      currentPickableChampionIds: new Set<number>()
    },
    gameflow: { session: null as any, phase: 'None' },
    summoner: { me: null as any },
    chat: { conversations: { championSelect: null as any } },
    gameData: {
      championName: (id: number) => `英雄 ${id}`,
      summonerSpellName: (id: number) => `技能 ${id}`
    }
  })
  mocks.leagueClientStore.mockReturnValue(lcs)

  let context!: OpggContext
  let applyButtons!: ReturnType<typeof useLoadout>
  let widget: any = null
  // OpggView.vue: holds the lane-opponent widget (no v-if) next to the build sections.
  const DataView = defineComponent({
    setup() {
      context = useOpgg()
      // The 应用 buttons of the rune / spell / item sections call useLoadout() directly.
      applyButtons = useLoadout()
      return () => h(OpggCounterIntel as any, { ref: (el: any) => (widget = el ?? widget) })
    }
  })
  const ChampSelectAssistant = defineComponent({ render: () => null })
  // App.vue: provideOpgg() at the top; while champion select runs the 选人助手 tab is selected and
  // the data view is kept alive behind it, unless the user switches back to the data tab.
  const app = renderer.createApp({
    setup() {
      provideOpgg()
      return () =>
        h(KeepAlive, null, {
          default: () =>
            lcs.gameflow.phase === 'ChampSelect' && !options.dataTabOpen
              ? h(ChampSelectAssistant)
              : h(DataView)
        })
    }
  })
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount({})

  const session = (enemies: number[], gameId: number, myChampion = MY_CHAMPION) => {
    const next = draftSession(enemies, gameId)
    next.myTeam[0].championId = myChampion
    return next
  }
  let rankedGameId = 101

  return {
    client,
    data,
    lcs,
    shards,
    opggStore,
    windowStore,
    get context() {
      return context
    },
    get applyButtons() {
      return applyButtons
    },
    /** The widget's own state (`<script setup>` bindings), e.g. the status line it shows. */
    get widget() {
      return widget.$.setupState
    },
    emit: (event: string) => events[event]?.(),
    unmount: () => app.unmount(),

    /** A solo queue champion select in which I am assigned mid and have locked my champion. */
    enterRanked(enemies: number[] = [], gameId = 101) {
      rankedGameId = gameId
      lcs.gameflow.session = {
        gameData: { gameId: 0, queue: { gameMode: 'CLASSIC', type: 'RANKED_SOLO_5x5', mapId: 11 } }
      }
      lcs.gameflow.phase = 'ChampSelect'
      lcs.champSelect.session = session(enemies, gameId)
    },
    /** The client pushes the session again (it does so every second) with these enemy picks. */
    enemiesLocked(enemies: number[]) {
      lcs.champSelect.session = session(enemies, rankedGameId)
    },
    /** A champion select of a mode without lanes: no assigned position, no visible enemies. */
    enterModeSelect(gameMode: string, championId: number, gameId = 301) {
      const next: any = session([], gameId, championId)
      next.myTeam[0].assignedPosition = ''
      next.theirTeam = []
      lcs.gameflow.session = { gameData: { gameId: 0, queue: { gameMode, type: gameMode } } }
      lcs.gameflow.phase = 'ChampSelect'
      lcs.champSelect.session = next
    },
    leaveChampSelect() {
      lcs.gameflow.phase = 'Lobby'
      lcs.champSelect.session = null
    },

    /** How many times each kind of loadout reached the client. */
    writes: () => ({
      runes: shards.api.perks.postPerkPage.mock.calls.length,
      spells: shards.api.champSelect.setSummonerSpells.mock.calls.length,
      items: shards.writeItemSetsToDisk.mock.calls.length
    }),
    /** The rune pages written so far, as "general" or "vs <opponent>". */
    runePages: () =>
      client.pageWrites.map(({ name }) => {
        const opponent = / - vs 英雄 (\d+)/.exec(name)
        return opponent ? `vs ${opponent[1]}` : 'general'
      }),
    /** The champions a kind of request was made about, in order. */
    requested: (method: string) =>
      ipcCall.mock.calls
        .filter(([, called]) => called === method)
        .map(([, , query]) => query.opponentChampionId ?? query.championId)
  }
}

type World = ReturnType<typeof createWorld>
let world: World | null = null

function open(options?: WorldOptions) {
  world = createWorld(options)
  return world
}

/** Let debounces (400/500 ms), stand-in requests and the write queue run to completion. */
async function settle(ms = 700) {
  for (let round = 0; round < 3; round++) {
    for (let tick = 0; tick < 5; tick++) await nextTick()
    await vi.advanceTimersByTimeAsync(ms)
  }
  for (let tick = 0; tick < 5; tick++) await nextTick()
}

/** The refresh button of the window's top bar (the 10-minute timer calls the same function). */
async function pressRefresh(game: World) {
  const refreshed = game.context.refresh()
  await settle()
  await refreshed
}

afterEach(() => {
  world?.unmount()
  world = null
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('automatic loadout outside Summoner’s Rift', () => {
  // Mayhem has no runes or summoner spells to set from its data page: the item set only.
  const MODES: Array<[string, string, { runes: number; spells: number; items: number }]> = [
    ['ARAM', 'aram', { runes: 1, spells: 1, items: 1 }],
    ['URF', 'urf', { runes: 1, spells: 1, items: 1 }],
    ['CHERRY', 'arena', { runes: 1, spells: 1, items: 1 }],
    ['NEXUSBLITZ', 'nexus_blitz', { runes: 1, spells: 1, items: 1 }],
    ['KIWI', 'aram_mayhem', { runes: 0, spells: 0, items: 1 }]
  ]
  const WORKSPACES: Array<[string, boolean]> = [
    ['behind the 选人助手 tab (kept alive)', false],
    ['on the data tab', true]
  ]
  const SPEEDS: Array<[string, number]> = [
    ['fast', LATENCY_MS],
    ['slower than the widget’s debounce', 800]
  ]

  describe.each(WORKSPACES)('with the lane-opponent widget %s', (_where, dataTabOpen) => {
    describe.each(SPEEDS)('and %s champion data', (_speed, detailsDelayMs) => {
      it.each(MODES)('%s writes each loadout once per champion', async (gameMode, mode, once) => {
        const game = open({ dataTabOpen, detailsDelayMs })
        await settle()

        game.enterModeSelect(gameMode, MY_CHAMPION)
        await settle(1200)
        expect(game.context.mode.value).toBe(mode)
        expect(game.context.champion.value?.data.summary.id).toBe(MY_CHAMPION)
        expect(game.writes()).toEqual(once)

        // The client keeps pushing the session; nothing about my champion changed.
        for (let push = 0; push < 3; push++) {
          game.enterModeSelect(gameMode, MY_CHAMPION)
          await settle()
        }
        expect(game.writes()).toEqual(once)

        // A reroll or a swap gives me another champion: its loadout is written, once.
        game.enterModeSelect(gameMode, OTHER_CHAMPION)
        await settle(1200)
        game.enterModeSelect(gameMode, OTHER_CHAMPION)
        await settle()
        expect(game.writes()).toEqual({
          runes: once.runes * 2,
          spells: once.spells * 2,
          items: once.items * 2
        })
        expect(game.client.itemSets[0].uid).toContain(`akari1-${OTHER_CHAMPION}-${mode}-`)
        if (once.runes) {
          expect(game.client.pages.at(-1)!.name).toContain(`英雄 ${OTHER_CHAMPION}`)
          expect(game.client.spells).toEqual({ spell1Id: 4, spell2Id: 14 })
        }
      })
    })
  })
})

describe('automatic loadout in one ranked champion select', () => {
  it('leaves only the enabled mid Zed slots to Zed99 and resumes regular writes after a trade', async () => {
    const game = open()
    await settle()
    game.opggStore.frontendSettings.autoZed99Runes = true
    game.enterRanked([])
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 1, items: 1 })
    game.opggStore.frontendSettings.autoZed99Spells = true
    game.enemiesLocked([89, 22, 86, 41, 64])
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 1, items: 2 })
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.context.championId.value).toBe(OTHER_CHAMPION)
    expect(game.writes().runes).toBe(1)
    expect(game.writes().spells).toBe(2)
  })

  it('writes the general build once and the verified matchup once while enemies lock in', async () => {
    const game = open()
    await settle()
    game.enterRanked([])
    await settle()
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })

    // A support, a bot laner and a top laner lock in: none is a believable mid laner.
    for (const enemies of [[89], [89, 22], [89, 22, 86]]) {
      game.enemiesLocked(enemies)
      await settle()
    }
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    for (const method of ['matchupBuild', 'get', 'bzGuide']) {
      expect(game.requested(`counterIntel/${method}`)).toEqual([])
    }
    expect(game.widget.statusText).toBe('')

    game.enemiesLocked([89, 22, 86, 41])
    await settle()
    game.enemiesLocked([89, 22, 86, 41, 64])
    await settle()
    expect(game.widget.statusText).toContain('推测对位：英雄 41')
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    // Both builds use the same two summoner spells, so those are set once.
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 2 })
    expect(game.client.pages[game.client.currentPageId - 1].name).toContain('vs 英雄 41 · OP.GG')
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg')
  })

  it('writes the general build at once for a preview-only candidate and the matchup when it reaches 60%', async () => {
    const game = open()
    await settle()
    // The request about the candidate is slow; the candidate (45% mid) is a preview only.
    game.data.matchupDelayMs = 12_000
    game.enterRanked([41])
    await settle()
    expect(game.widget.statusText).toContain('初步推测：英雄 41')
    expect(game.runePages()).toEqual(['general'])

    await vi.advanceTimersByTimeAsync(12_000)
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    expect(game.widget.displayMatchupStatus).toContain('自动配置暂用通用构筑')
    game.enemiesLocked([22, 41])
    await settle()
    expect(game.runePages()).toEqual(['general'])

    // A top laner locks in: 41 is now the mid laner at 98%. The build on screen is written.
    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.widget.statusText).toContain('推测对位：英雄 41')
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
  })

  it('waits for the matchup of a confident candidate instead of writing two builds in a row', async () => {
    const game = open()
    await settle()
    game.data.matchupDelayMs = 3_000
    // I lock in last: the lane opponent is already clear.
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.runePages()).toEqual([])
    await vi.advanceTimersByTimeAsync(3_000)
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('never writes a matchup the main process could not verify', async () => {
    const game = open()
    await settle()
    game.data.unverified.add(41)
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
    expect(matchupOverlay.value).toBeNull()
    expect(game.widget.matchupStatus).toBe('该对位样本不足，显示通用构筑')
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('writes the general build once with 对位替换 switched off, whoever the enemies pick', async () => {
    const game = open()
    await settle()
    game.widget.matchupOn = false
    game.enterRanked([])
    await settle()
    for (const enemies of [[89], [89, 22], [89, 22, 86, 41]]) {
      game.enemiesLocked(enemies)
      await settle()
    }
    expect(game.requested('counterIntel/matchupBuild')).toEqual([])
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('does not write the same build again on a refresh, on the 10-minute timer or when lane data expires', async () => {
    const game = open()
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])

    await pressRefresh(game)
    // Twenty more minutes with the window open: two timed refreshes, the lane data expires twice.
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    await settle()
    expect(game.requested('counterIntel/matchupBuild').length).toBeGreaterThan(1)
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('does not write again when the Bz guide reports an update or keeps failing to refresh', async () => {
    const game = open()
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])

    game.emit('bz-guide-updated')
    await settle()
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41, 41])

    // From now on the guide answers with an old record it could not refresh: retried every minute.
    game.data.bzGuide = () => ({
      found: true,
      row: { champion: 'Example', stale: true, fetchedAt: Date.now(), keystonePerkId: null }
    })
    game.emit('bz-guide-updated')
    await settle()
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    await settle()
    expect(game.requested('counterIntel/matchupBuild').length).toBeGreaterThanOrEqual(6)
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('writes again for a different build, another champion and a new champion select', async () => {
    const game = open()
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])

    // The statistics now recommend another keystone against this opponent.
    game.data.matchupKeystone = 8128
    await pressRefresh(game)
    expect(game.runePages()).toEqual(['vs 41', 'vs 41'])
    expect(game.client.pageWrites.at(-1)!.selectedPerkIds[0]).toBe(8128)
    // Spells and items did not change with it.
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 1 })

    // I trade for another champion.
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.client.pages.at(-1)!.name).toContain(`英雄 ${OTHER_CHAMPION}`)
    expect(game.writes()).toEqual({ runes: 3, spells: 2, items: 2 })

    // The next game: same champion, same opponent, same build. It is written for that game.
    game.leaveChampSelect()
    await settle()
    game.enterRanked([22, 41, 86], 202)
    await settle()
    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.runePages().at(-1)).toBe('vs 41')
    expect(game.writes()).toEqual({ runes: 4, spells: 3, items: 3 })
  })

  it('leaves what the user changed in the client alone, and a manual apply always writes', async () => {
    const game = open()
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    const automatic = game.client.pageWrites[0]

    // The user takes other spells and another rune page in the client.
    game.client.spells = { spell1Id: 12, spell2Id: 4 }
    game.client.currentPageId = 0
    await pressRefresh(game)
    game.emit('bz-guide-updated')
    await settle()
    game.enemiesLocked([22, 41, 86, 64, 89])
    await settle()
    expect(game.client.spells).toEqual({ spell1Id: 12, spell2Id: 4 })
    expect(game.client.currentPageId).toBe(0)
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })

    // The 应用 buttons write every time they are pressed, also for what is already there.
    const build = game.context.champion.value!
    const page = {
      primary_page_id: 8100,
      secondary_page_id: 8200,
      primary_rune_ids: automatic.selectedPerkIds.slice(0, 4),
      secondary_rune_ids: automatic.selectedPerkIds.slice(4, 6),
      stat_mod_ids: automatic.selectedPerkIds.slice(6)
    }
    const applied = () =>
      Promise.all([
        game.applyButtons.setRunes(page, { championId: MY_CHAMPION, position: 'mid' }),
        game.applyButtons.setSummonerSpells([4, 14], 'auto'),
        game.applyButtons.writeItemSets(build, {
          position: 'mid',
          mode: 'ranked',
          region: 'kr',
          tier: 'emerald_plus'
        })
      ])
    const first = applied()
    await settle()
    const second = applied()
    await settle()
    expect(await first).toEqual([true, true, true])
    expect(await second).toEqual([true, true, true])
    expect(game.writes()).toEqual({ runes: 3, spells: 3, items: 3 })
  })

  it('retries a kind of write that failed, and only that kind', async () => {
    const game = open()
    await settle()
    game.shards.api.perks.postPerkPage.mockRejectedValueOnce(new Error('client busy'))
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.client.pageWrites).toEqual([])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })

    game.emit('bz-guide-updated')
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 1 })
  })

  it('follows the lane chosen in the widget, so the status line and the client agree', async () => {
    const game = open({ dataTabOpen: true })
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])

    // After a lane swap the client still says mid; the user picks 上路 in the widget.
    game.widget.updateManualLane('top')
    await settle()
    expect(game.context.position.value).toBe('top')
    expect(game.widget.displayMatchupStatus).toContain('已切换完整对位构筑 vs 英雄 86')
    expect(game.runePages()).toEqual(['vs 41', 'vs 86'])
    expect(game.client.pageWrites.at(-1)!.name).toContain('opgg.filters.positions.top')
    expect(game.client.itemSets[0].uid).toContain(
      `akari1-${MY_CHAMPION}-ranked-kr-emerald_plus-top-`
    )

    // The page stays on that lane when my own champion changes.
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.context.position.value).toBe('top')
    expect(game.client.pageWrites.at(-1)!.name).toContain(`英雄 ${OTHER_CHAMPION}`)
    expect(game.client.pageWrites.at(-1)!.name).toContain('opgg.filters.positions.top')
  })

  it('goes on after a cancelled reload: the next lock-in still gets its matchup written', async () => {
    const game = open({ dataTabOpen: true })
    await settle()
    game.enterRanked([])
    await settle()
    expect(game.runePages()).toEqual(['general'])

    // The user changes the rank filter and presses Cancel on the spinner.
    const reload = game.context.changeTier('diamond_plus')
    await nextTick()
    expect(game.context.isLoading.value).toBe(true)
    game.context.cancel()
    await settle()
    await reload
    expect(game.context.tier.value).toBe('emerald_plus')
    expect(game.context.effectiveSource.value).toBe('opgg')

    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.widget.displayMatchupStatus).toContain('已切换完整对位构筑 vs 英雄 41')
    expect(game.runePages()).toEqual(['general', 'vs 41'])
  })

  it('keeps the periodic checks off while the window is hidden and writes nothing when it returns', async () => {
    const game = open()
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    const requests = game.requested('counterIntel/matchupBuild').length
    const reloads = game.shards.loadOverview.mock.calls.length

    game.windowStore.show = false
    await settle()
    game.emit('bz-guide-updated')
    await vi.advanceTimersByTimeAsync(25 * 60_000)
    expect(game.requested('counterIntel/matchupBuild')).toHaveLength(requests)
    expect(game.shards.loadOverview.mock.calls).toHaveLength(reloads)

    game.windowStore.show = true
    await settle()
    expect(game.shards.loadOverview.mock.calls).toHaveLength(reloads + 1)
    expect(game.requested('counterIntel/matchupBuild').length).toBeGreaterThan(requests)
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })
})
