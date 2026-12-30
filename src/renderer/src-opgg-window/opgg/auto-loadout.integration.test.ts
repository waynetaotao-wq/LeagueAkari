import {
  SPECIALIST_RUNE_PAGE,
  type SpecialistGame,
  type SpecialistHistory,
  specialistFor
} from '@shared/shards/specialist-builds'
import type { MatchupPopulation } from '@shared/types/counter-intel'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KeepAlive,
  type Ref,
  computed,
  createRenderer,
  defineComponent,
  h,
  nextTick,
  reactive,
  ssrContextKey,
  watch
} from 'vue'

import { type OpggContext, provideOpgg, useOpgg } from './context'
import {
  hasCompleteMatchupLoadout,
  matchupOverlay,
  matchupOverlayIdentity,
  matchupOverlayPopulation
} from './matchup-overlay'
import { useLoadout } from './utils/loadout'
import OpggCounterIntel from './widgets/counter-intel/OpggCounterIntel.vue'
import {
  draftBuild,
  draftCatalogue,
  draftPartialBuild,
  draftPriors,
  draftSession
} from './widgets/counter-intel/fixtures'
import { provideDraftObservation } from './widgets/specialist-builds/draft'
import { useSpecialist } from './widgets/specialist-builds/use-specialist'
import { type OpggWorkspace, useWorkspaceTab } from './workspace-tab'

// The real provideOpgg() context, the real lane-opponent widget and the real useLoadout() run
// together here, mounted the way App.vue and OpggView.vue mount them. Only the edges are stand-ins:
// IPC to the main process, the Pinia stores, and the League client's local interface, where every
// write a real client would receive is recorded. Nothing here proves real LCU or Electron behaviour.
const mocks = vi.hoisted(() => ({
  instance: vi.fn(),
  personal: vi.fn(),
  warning: vi.fn(),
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
  useAutoChampConfigStore: mocks.personal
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
vi.mock('i18next-vue', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'appName' ? 'League Akari' : key) })
}))
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    useMessage: () => ({ error: vi.fn(), warning: mocks.warning, success: vi.fn() }),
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

/** The champion I hold: Zed, unless a test of the specialist card names another one. */
let MY_CHAMPION = 238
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
  /**
   * Also run the real logic of the Zed99 card (useSpecialist(), which decides whether a slot is
   * still Zed99's) on the same context. Its public record holds no game until a test adds one.
   */
  zed99?: boolean
  /**
   * The window's page is created while a champion select is already running (League Akari was
   * started, or the window was switched on, in the middle of it): the client state set here is
   * there before anything mounts.
   */
  openedDuring?: (client: ClientStage) => void
  /**
   * The lane-opponent widget is not there at all (the real window always creates it; this is
   * the card on its own, with nobody publishing a lane or role statistics for it).
   */
  withoutPanel?: boolean
}

/** The moves of the stand-in League client that change which champion select is running. */
interface ClientStage {
  /**
   * A solo queue champion select in which I am assigned mid and have locked my champion.
   * `earlierGameId` is the id the client's game-flow session still carries: 0 in the first
   * champion select of a client run, the id of the game before in every later one.
   */
  enterRanked: (enemies?: number[], gameId?: number, earlierGameId?: number) => void
  /** A champion select of a mode without lanes: no assigned position, no visible enemies. */
  enterModeSelect: (gameMode: string, championId: number, gameId?: number) => void
}

function createWorld(options: WorldOptions = {}) {
  vi.useFakeTimers()

  /** What the stand-in League client holds, and every write it received. */
  const client = {
    spells: { spell1Id: 6, spell2Id: 7 },
    pages: [] as Array<{
      id: number
      name: string
      selectedPerkIds?: number[]
      [key: string]: unknown
    }>,
    currentPageId: 0,
    itemSets: [] as Array<{ uid: string; title: string; blocks: unknown[] }>,
    spellWrites: [] as Array<{ spell1Id: number; spell2Id: number }>,
    pageWrites: [] as Array<{ name: string; selectedPerkIds: number[] }>,
    itemSetWrites: [] as Array<{ uid: string; title: string }>
  }
  const data = {
    /** The patches the data source has, newest first; the window follows the newest. */
    patches: ['16.18'],
    /** The champions the data source lists (for every mode and lane alike). */
    listed: [238, 61, OTHER_CHAMPION],
    /** The general build of the champion page; a refresh can bring other items. */
    coreItems: [6692, 3142],
    /** Opponents whose matchup sample the main process could not verify. */
    unverified: new Set<number>(),
    /**
     * Opponents for which the selected population has a verified build of three sections only
     * (runes, boots, core items), as is usual while a patch is running.
     */
    incomplete: new Set<number>(),
    /**
     * Opponents for which another population has a usable build: asked to widen, the main process
     * answers with the complete build of this population when the selected one's own answer is
     * refused or incomplete.
     */
    widened: new Map<number, MatchupPopulation>(),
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
      const opponent = query.opponentChampionId
      // The main process looks at another population only when it is asked to (`widen`), and only
      // because the selected one cannot answer with a complete, verified build.
      const incomplete = data.incomplete.has(opponent)
      const elsewhere = query.widen ? data.widened.get(opponent) : undefined
      if (
        !elsewhere &&
        !incomplete &&
        (data.unverified.has(opponent) || data.widened.has(opponent))
      ) {
        return {
          ...draftBuild(query),
          targetVerified: false,
          overlay: null,
          parsedSections: [],
          meta: null
        }
      }
      const built = elsewhere
        ? draftBuild(query, elsewhere, incomplete ? 'incomplete' : 'refused')
        : incomplete
          ? draftPartialBuild(query)
          : draftBuild(query)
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
      preferences: { mode: 'ranked', region: 'kr', tier: 'emerald_plus', position: 'middle' },
      // The stored switch for using another population when the matchup data falls short.
      widenMatchupPopulation: true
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
    setWidenMatchupPopulation: vi.fn(async (enabled: boolean) => {
      championDataStore.settings.widenMatchupPopulation = enabled
    }),
    loadPatches: vi.fn(async (query: any) => {
      await wait(LATENCY_MS)
      return loaded([...data.patches], query.source)
    }),
    loadOverview: vi.fn(async (query: any) => {
      await wait(LATENCY_MS)
      return loaded(
        {
          metadata: metadata(query),
          sections: {
            champions: data.listed.map((championId) => ({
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
    info: vi.fn(),
    // LeagueClientRenderer: the client's local interface
    writeItemSetsToDisk: vi.fn(async (itemSets: any[]) => {
      await wait(LATENCY_MS)
      client.itemSets = itemSets
      client.itemSetWrites.push(...itemSets.map(({ uid, title }) => ({ uid, title })))
    }),
    api: {
      champSelect: {
        action: vi.fn(),
        getMySelections: vi.fn(async () => ({ data: { ...client.spells } })),
        setSummonerSpells: vi.fn(async (spells: { spell1Id: number; spell2Id: number }) => {
          await wait(LATENCY_MS)
          client.spells = { ...spells }
          client.spellWrites.push({ ...spells })
        })
      },
      perks: {
        getPerkInventory: vi.fn(async () => ({ data: { canAddCustomPage: true } })),
        getPerkPages: vi.fn(async () => ({
          data: client.pages.map((page) => ({
            ...structuredClone(page),
            current: page.id === client.currentPageId
          }))
        })),
        postPerkPage: vi.fn(async (page: { name: string }) => {
          await wait(LATENCY_MS)
          const created = {
            id: ++nextPageId,
            name: page.name,
            isEditable: true,
            isTemporary: false,
            isRecommendationOverride: false,
            selectedPerkIds: []
          }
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
  const personal = reactive({
    enabled: false,
    runesV2: {} as Record<number, Record<string, object>>,
    summonerSpells: {} as Record<number, Record<string, object>>
  })
  mocks.personal.mockReturnValue({ settings: personal })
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
  const windowStore = reactive({ show: true, status: 'normal', settings: { enabled: true } })
  mocks.windowStore.mockReturnValue(windowStore)
  const lcs = reactive({
    isConnected: true,
    champSelect: {
      session: null as any,
      disabledChampionIds: new Set<number>(),
      currentPickableChampionIds: new Set<number>()
    },
    gameflow: { session: null as any, phase: 'None' },
    summoner: { me: { puuid: 'self' } as any },
    chat: { conversations: { championSelect: null as any } },
    gameData: {
      championName: (id: number) => `英雄 ${id}`,
      champions: { 61: { name: '英雄 61' }, 103: { name: '英雄 103' }, 238: { name: '英雄 238' } },
      summonerSpellName: (id: number) => `技能 ${id}`,
      // The client's current runes, items and spells: a build of the previous patch is checked
      // against them before it may be written automatically.
      ...draftCatalogue()
    }
  })
  mocks.leagueClientStore.mockReturnValue(lcs)

  /** The lane the client assigns to me in a ranked champion select. */
  let myLane = 'middle'
  const session = (enemies: number[], gameId: number, myChampion = MY_CHAMPION) => {
    const next = draftSession(enemies, gameId)
    next.myTeam[0].championId = myChampion
    next.myTeam[0].assignedPosition = myLane
    return next
  }
  let rankedGameId = 101
  const stage: ClientStage = {
    enterRanked(enemies = [], gameId = 101, earlierGameId = 0) {
      rankedGameId = gameId
      lcs.gameflow.session = {
        gameData: {
          gameId: earlierGameId,
          queue: { gameMode: 'CLASSIC', type: 'RANKED_SOLO_5x5', mapId: 11 }
        }
      }
      lcs.gameflow.phase = 'ChampSelect'
      lcs.champSelect.session = session(enemies, gameId)
    },
    enterModeSelect(gameMode, championId, gameId = 301) {
      const next: any = session([], gameId, championId)
      next.myTeam[0].assignedPosition = ''
      next.theirTeam = []
      lcs.gameflow.session = { gameData: { gameId: 0, queue: { gameMode, type: gameMode } } }
      lcs.gameflow.phase = 'ChampSelect'
      lcs.champSelect.session = next
    }
  }
  options.openedDuring?.(stage)

  let context!: OpggContext
  let applyButtons!: ReturnType<typeof useLoadout>
  let widget: any = null
  // OpggView.vue: holds the lane-opponent widget (no v-if) next to the build sections.
  const DataView = defineComponent({
    setup() {
      // The 应用 buttons of the rune / spell / item sections call useLoadout() directly.
      applyButtons = useLoadout()
      return () => h(OpggCounterIntel as any, { ref: (el: any) => (widget = el ?? widget) })
    }
  })
  const ChampSelectAssistant = defineComponent({ render: () => null })
  // Reads the context the way any component below App.vue does; not part of the real window.
  const ContextProbe = defineComponent({
    setup() {
      context = useOpgg()
      return () => null
    }
  })
  // SpecialistMatchups.vue without its template: the whole logic of the Zed99 card (the real
  // useSpecialist(): the draft rules, the public record, the preview, the import), mounted for
  // the length of a champion select as App.vue mounts it. Stand-ins: the public record the main
  // process would hand out (`zed99Games`) and, per test, the client's local interface.
  const zed99Games: SpecialistGame[] = []
  // The record of a specialist a test names by its champion, and every champion whose
  // history the card asked the main process for.
  const specialistGames: Record<number, SpecialistGame[]> = {}
  const historyRequests: number[] = []
  // Every champion the card told the main process it no longer shows.
  const leftChampions: number[] = []
  // What the card told the main process for the in-game card: [game, opponent, pinned game,
  // lane, champion] each time it changed.
  const remembered: unknown[][] = []
  // What the main process says about the state of a history besides its games, and the cards
  // it tells that a history changed.
  const specialistStatus: Partial<SpecialistHistory> = {}
  const historyListeners: ((championId: number) => void)[] = []
  let zed99Card: ReturnType<typeof useSpecialist> | null = null
  const Zed99Card = defineComponent({
    setup() {
      zed99Card = useSpecialist()
      return () => null
    }
  })
  const Zed99Probe = defineComponent({
    setup() {
      // SpecialistBuildsRenderer, as far as the card calls it.
      Object.assign(shards, {
        getHistory: async (championId: number): Promise<SpecialistHistory> => {
          historyRequests.push(championId)
          await wait(LATENCY_MS)
          return {
            catalogue: null,
            // Every specialist has a record of its own. `zed99Games` is the record of the
            // champion a test runs with, unless the test names records by champion.
            games: [
              ...(specialistGames[championId] ?? (championId === MY_CHAMPION ? zed99Games : []))
            ],
            conflicts: [],
            refreshing: false,
            checkedAt: Date.now(),
            opgg: true,
            deeplol: true,
            unavailable: false,
            partial: false,
            ...specialistStatus
          }
        },
        onHistoryUpdated: (fn: (championId: number) => void) => {
          historyListeners.push(fn)
          return () => {}
        },
        stopShowing: async (championId: number) => void leftChampions.push(championId),
        rememberDraft: async (...told: unknown[]) => void remembered.push(told)
      })
      return () =>
        lcs.gameflow.phase === 'ChampSelect' && !lcs.champSelect.session?.isSpectating
          ? h(Zed99Card)
          : null
    }
  })
  // App.vue: provideOpgg() at the top, and the workspace tab from the same useWorkspaceTab() the
  // real window calls: the data view first (also when the page is created during a champion
  // select), 选人助手 whenever a champion select is available, the data view again afterwards.
  // The data view is kept alive behind the other tab. `dataTabOpen` is the user switching back
  // to the data tab every time the window moves to 选人助手.
  let workspace!: Ref<OpggWorkspace>
  const app = renderer.createApp({
    setup() {
      provideOpgg()
      // As in App.vue: what the lane-opponent widget publishes for the Zed99 card.
      provideDraftObservation()
      workspace = useWorkspaceTab(computed(() => lcs.gameflow.phase === 'ChampSelect'))
      if (options.dataTabOpen) {
        watch(workspace, (tab) => tab === 'champ-select' && (workspace.value = 'data'), {
          flush: 'sync'
        })
      }
      // One root element, never several root nodes: the stand-in renderer above keeps no tree
      // (nextSibling is always null), and Vue removes a fragment by walking from its first node to
      // its last through nextSibling. With this renderer that walk never ends, so a test whose
      // components render a fragment hangs when the fragment is removed or the app is unmounted.
      return () =>
        h('div', [
          h(ContextProbe),
          ...(options.zed99 ? [h(Zed99Probe)] : []),
          h(KeepAlive, null, {
            default: () =>
              options.withoutPanel ||
              (workspace.value === 'champ-select' && lcs.gameflow.phase === 'ChampSelect')
                ? h(ChampSelectAssistant)
                : h(DataView)
          })
        ])
    }
  })
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount({})

  return {
    client,
    data,
    personal,
    lcs,
    shards,
    opggStore,
    windowStore,
    championDataStore,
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
    /** Whether the lane-opponent widget has been created at all (it lives in the data view). */
    get widgetCreated() {
      return widget !== null
    },
    /** The workspace tab the window is on. */
    get workspace() {
      return workspace.value
    },
    emit: (event: string) => events[event]?.(),
    unmount: () => app.unmount(),

    ...stage,
    /** The lane the client assigns to me in the ranked champion selects entered from now on. */
    assignLane(lane: string) {
      myLane = lane
    },
    /** With `zed99`: the games on the public record, and the Zed99 card while it is mounted. */
    zed99: {
      games: zed99Games,
      records: specialistGames,
      asked: historyRequests,
      left: leftChampions,
      remembered,
      /** Status the main process reports with every history, for example `filling`. */
      status: specialistStatus,
      /** The main process says that this champion's history changed. */
      updated: (championId: number) => historyListeners.forEach((fn) => fn(championId)),
      get card() {
        return zed99Card!
      }
    },
    /** The user clicks the 英雄数据 tab while champion select is running. */
    openDataTab() {
      workspace.value = 'data'
    },
    /** The client pushes the session again (it does so every second) with these enemy picks. */
    enemiesLocked(enemies: number[]) {
      lcs.champSelect.session = session(enemies, rankedGameId)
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
        .map(([, , query]) => query.opponentChampionId ?? query.championId),
    /**
     * What the window has asked its data source for so far: how often the patch list and the
     * list of all champions, and which champions' pages, in order.
     */
    loads: () => ({
      patchLists: shards.loadPatches.mock.calls.length,
      championLists: shards.loadOverview.mock.calls.length,
      pages: shards.loadDetails.mock.calls.map(([, championId]) => championId)
    })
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
  MY_CHAMPION = 238
  vi.clearAllMocks()
  vi.useRealTimers()
})

// ---- The Zed99 card (WorldOptions.zed99) ----
// The card's logic needs two more modules replaced (vitest hoists these calls): the shard that
// talks to the main process, and the component folder, of which only the two functions the
// logic uses are kept so that no card template is loaded.
vi.mock('@renderer-shared/shards/specialist-builds', () => ({
  SpecialistBuildsRenderer: class {}
}))
vi.mock('@renderer-shared/components/specialist-builds', async () => ({
  matchupGames: (await import('@renderer-shared/components/specialist-builds/build-view'))
    .matchupGames,
  useSpecialistHistory: (await import('@renderer-shared/components/specialist-builds/use-history'))
    .useSpecialistHistory
}))

const ZED_GAME_ID = 101
// Zed99, the first specialist, and one of those added with the registry: the card and its
// hand-over to the general auto-config follow the same rules for both.
const SUBJECTS = [specialistFor(238)!, specialistFor(61)!]
const runeRow = (...perks: number[]) => ({ perks, type: 'kMixedRegularSplashable' })
const shardRow = (...perks: number[]) => ({ perks, type: 'kStatMod' })
/** The two rune trees of the draft catalogue, complete enough to check a page against. */
const ZED_STYLES = {
  8100: {
    id: 8100,
    allowedSubStyles: [8200],
    slots: [
      { type: 'kKeyStone', perks: [8112, 8128] },
      runeRow(8139),
      runeRow(8143),
      runeRow(8106),
      shardRow(5008, 5005),
      shardRow(5008, 5010),
      shardRow(5011, 5001)
    ]
  },
  8200: { id: 8200, slots: [runeRow(8226), runeRow(8210), runeRow(8999)] }
}
/** A made-up game of the public record against `opponentId`, valid for ZED_STYLES. */
const zedGame = (opponentId: number, lane: string): SpecialistGame => ({
  startedAt: 1797081843,
  duration: 1264,
  lane: lane as SpecialistGame['lane'],
  opponentId,
  side: 'RED',
  won: true,
  kills: 5,
  deaths: 1,
  assists: 1,
  patch: '16.24',
  source: 'deeplol',
  spells: [4, 14],
  primaryStyle: 8100,
  secondaryStyle: 8200,
  keystone: 8112,
  runes: { primary: [8112, 8139, 8143, 8106], secondary: [8226, 8210], shards: [5008, 5008, 5011] },
  purchases: null,
  skills: null,
  finalItems: [1055]
})

/**
 * What the Zed99 import needs before it may write, which the other tests do without: a signed-in
 * account, the client's rune and spell data in full, and the client's local interface as the
 * import calls it. That interface is a second stand-in, so what Zed99 writes (`writes`) can be
 * told from what the general auto-config writes (`game.writes()`).
 */
function zedClient(game: World) {
  Object.assign(game.lcs, { isConnected: true })
  game.lcs.summoner.me = { puuid: 'self', summonerLevel: 50 }
  Object.assign(game.lcs.gameData, {
    perkstyles: { schemaVersion: 0, styles: ZED_STYLES },
    summonerSpells: Object.fromEntries(
      [1, 4, 12, 14].map((id) => [id, { id, gameModes: ['CLASSIC'], summonerLevel: 1 }])
    )
  })
  const pages: Array<{ id: number; name: string; current: boolean } & Record<string, unknown>> = [
    {
      id: 8,
      name: 'Keep',
      current: true,
      isEditable: true,
      isValid: false,
      selectedPerkIds: [],
      quickPlayChampionIds: [],
      isTemporary: false,
      isRecommendationOverride: false
    }
  ]
  const writes: string[] = []
  const http = axios.create({
    adapter: async (config) => {
      const url = config.url!
      const method = config.method!
      const response = (data: unknown) => ({
        data: JSON.parse(JSON.stringify(data)),
        status: 200,
        statusText: 'OK',
        headers: {},
        config
      })
      if (method === 'get') {
        // As the client writes its game version: numbers, then build information (its own
        // log, 2026-12-29). A bare '16.24.1' here had hidden that the import could not read it.
        if (url === '/lol-patch/v1/game-version')
          return response(
            '16.24.8469498+branch.releases-16-24.code.public.content.release.anticheat.vanguard'
          )
        if (url === '/lol-champ-select/v1/session') return response(game.lcs.champSelect.session)
        if (url === '/lol-champ-select/v1/session/my-selection')
          return response({
            cellId: 0,
            championId: game.lcs.champSelect.session.myTeam[0].championId,
            ...game.client.spells
          })
        if (url === '/lol-perks/v1/pages') return response(pages)
        if (url === '/lol-perks/v1/inventory')
          return response({ canAddCustomPage: true, isCustomPageCreationUnlocked: true })
      } else {
        const data = JSON.parse(config.data)
        writes.push(`${method} ${url}`)
        if (method === 'patch' && url === '/lol-champ-select/v1/session/my-selection') {
          game.client.spells = data
          return response(null)
        }
        if (method === 'post' && url === '/lol-perks/v1/pages') {
          const created = { ...data, id: 9, current: false, isValid: true }
          pages.push(created)
          return response(created)
        }
        if (method === 'put' && url === '/lol-perks/v1/currentpage') {
          for (const page of pages) page.current = page.id === data
          return response(null)
        }
        const written = pages.find((page) => url === `/lol-perks/v1/pages/${page.id}`)
        if (method === 'put' && written) {
          Object.assign(written, data, { isValid: true })
          return response(written)
        }
      }
      throw Error(`Unexpected request of the specialist import: ${method} ${url}`)
    }
  })
  Object.assign(game.shards, { httpClient: http })
  return {
    http,
    writes,
    pages,
    /** The name of the rune page that is active in the client. */
    currentPage: () => pages.find((page) => page.current)?.name
  }
}

/**
 * One push of a ranked champion select with what the real client sends and the Zed99 import
 * looks at: who I am, the queue, the timer phase, and a completed pick for me and for every
 * enemy that has a champion. `earlierGameId`: the id the game-flow session still carries when
 * this champion select begins (0 in the first of a client run, else the game before).
 */
function pushDraft(
  game: World,
  lane: string,
  enemies: number[],
  phase: 'BAN_PICK' | 'FINALIZATION' = 'BAN_PICK',
  earlierGameId = 0
) {
  const next: any = draftSession(enemies, ZED_GAME_ID)
  Object.assign(next.myTeam[0], { championId: MY_CHAMPION, assignedPosition: lane, puuid: 'self' })
  next.queueId = 420
  next.timer = { phase, adjustedTimeLeftInPhase: 20000, isInfinite: false }
  const picked = [next.myTeam[0], ...next.theirTeam.filter((seat: any) => seat.championId)]
  next.actions = [
    picked.map((seat: any, id: number) => ({
      id,
      actorCellId: seat.cellId,
      type: 'pick',
      championId: seat.championId,
      completed: true,
      isInProgress: false
    }))
  ]
  if (game.lcs.gameflow.phase !== 'ChampSelect') {
    game.lcs.gameflow.session = {
      phase: 'ChampSelect',
      gameClient: { running: false, visible: false },
      gameData: {
        gameId: earlierGameId,
        queue: { gameMode: 'CLASSIC', type: 'RANKED_SOLO_5x5', mapId: 11, id: 420 }
      }
    }
    game.lcs.gameflow.phase = 'ChampSelect'
  }
  game.lcs.champSelect.session = next
}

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
  it('keeps the recorded no-Flash pair over Bz, restores it after trading back, and still applies Bz items', async () => {
    const game = open({ zed99: true })
    const zed = zedClient(game)
    game.zed99.games.push({ ...zedGame(41, 'middle'), patch: '16.23', spells: [1, 12] })
    game.opggStore.frontendSettings.autoZed99Spells = true
    game.data.bzGuide = () => ({
      found: true,
      row: {
        champion: 'Example',
        fetchedAt: Date.now(),
        coreItemBuilds: [[6692, 3142]],
        imageLoadout: { status: 'ready', catalogVersion: '16.24', spellIds: [4, 12], issues: [] }
      }
    })
    await settle()
    const draft = () => pushDraft(game, 'middle', [89, 22, 86, 41, 64])
    draft()
    await settle()
    const expected = { spell1Id: 1, spell2Id: 12 }
    expect(game.client.spells).toEqual(expected)
    expect(game.writes()).toEqual({ runes: 1, spells: 0, items: 1 })
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg-bz')
    expect(game.client.itemSets[0].blocks).toContainEqual(
      expect.objectContaining({
        type: 'opgg.champion.bzCoreItem',
        items: [
          { id: '6692', count: 1 },
          { id: '3142', count: 1 }
        ]
      })
    )
    game.emit('bz-guide-updated')
    await settle()
    expect(game.client.spells).toEqual(expected)
    expect(zed.writes).toHaveLength(1)

    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.writes().spells).toBe(1)
    expect(game.client.spells).not.toEqual(expected)
    draft()
    await settle()
    expect(game.client.spells).toEqual(expected)
    expect(zed.writes).toHaveLength(2)
    expect(game.writes().spells).toBe(1)
  })

  it('uses the active Bz pair only when Zed99 hands it back and the regular switch is enabled', async () => {
    const game = open({ zed99: true })
    const zed = zedClient(game)
    game.opggStore.frontendSettings.autoZed99Spells = true
    game.opggStore.frontendSettings.autoApplySpells = false
    game.data.bzGuide = () => ({
      found: true,
      row: {
        champion: 'Example',
        fetchedAt: Date.now(),
        imageLoadout: { status: 'ready', catalogVersion: '16.24', spellIds: [4, 12], issues: [] }
      }
    })
    await settle()
    pushDraft(game, 'middle', [89, 22, 86, 41, 64])
    await settle()
    expect(game.zed99.card.display.value.handedBack).toEqual({ spells: 'noSample' })
    expect(game.writes().spells).toBe(0)
    game.opggStore.frontendSettings.autoApplySpells = true
    await settle()
    expect(game.client.spells).toEqual({ spell1Id: 4, spell2Id: 12 })
    expect(zed.writes).toHaveLength(0)
    game.emit('bz-guide-updated')
    await settle()
    expect(game.writes().spells).toBe(1)
  })

  it.each(SUBJECTS)(
    'uses only enabled personal presets and resolves each slot separately before the import of $label or the general build',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open({ zed99: true })
      const zed = zedClient(game)
      game.zed99.games.push(zedGame(41, 'middle'))
      game.personal.runesV2[championId] = { 'ranked-default': {} }
      game.personal.summonerSpells[championId] = { 'ranked-middle': {} }
      game.personal.enabled = true
      game.opggStore.frontendSettings.autoZed99Runes = true
      game.opggStore.frontendSettings.autoZed99Spells = true
      await settle()
      pushDraft(game, 'middle', [89, 22, 86, 41, 64])
      await settle()
      expect(game.zed99.card.display.value.report).toEqual({
        runes: 'personal',
        spells: 'personal'
      })
      expect(zed.writes).toEqual([])
      expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })

      game.leaveChampSelect()
      await settle()
      game.personal.enabled = false
      game.opggStore.frontendSettings.autoZed99Runes = false
      game.opggStore.frontendSettings.autoZed99Spells = false
      game.enterRanked([], 202)
      await settle()
      expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 2 })
    }
  )

  it.each(['switch', 'account', 'spectator', 'disconnect', 'clock'])(
    'drops outstanding rune and spell writes after a change of %s during the client reads',
    async (change) => {
      const game = open()
      await settle()
      let answer!: () => void
      const waiting = new Promise<void>((resolve) => (answer = resolve))
      const { perks, champSelect } = game.shards.api
      perks.getPerkInventory.mockImplementation(async () => {
        await waiting
        return { data: { canAddCustomPage: true } }
      })
      champSelect.getMySelections.mockImplementation(async () => {
        await waiting
        return { data: { ...game.client.spells } }
      })
      game.enterRanked()
      game.lcs.champSelect.session.myTeam[0].puuid = 'self'
      await settle()
      expect(perks.getPerkInventory).toHaveBeenCalled()
      expect(champSelect.getMySelections).toHaveBeenCalled()
      if (change === 'switch') {
        game.opggStore.frontendSettings.autoApplyRunes = false
        game.opggStore.frontendSettings.autoApplySpells = false
      }
      if (change === 'account') game.lcs.summoner.me = { puuid: 'another' }
      if (change === 'spectator') game.lcs.champSelect.session.isSpectating = true
      if (change === 'disconnect') game.lcs.isConnected = false
      if (change === 'clock')
        game.lcs.champSelect.session.timer = { phase: 'FINALIZATION', adjustedTimeLeftInPhase: 0 }
      answer()
      await settle()
      expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })
    }
  )

  it('keeps manual rune and spell edits when a different matchup build or a late game ID arrives', async () => {
    const game = open()
    await settle()
    game.enterRanked()
    game.lcs.champSelect.session.gameId = 0
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    game.client.pages[0].selectedPerkIds![0] = 8128
    game.client.spells = { spell1Id: 6, spell2Id: 7 }
    game.enemiesLocked([])
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    game.context.setFlashPosition('f')
    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 2 })
    expect(game.client.pages[0].selectedPerkIds![0]).toBe(8128)
    expect(game.client.spells).toEqual({ spell1Id: 6, spell2Id: 7 })
  })

  it.each(['opponent', 'catalogue', 'widening'] as const)(
    'rechecks the approved matchup after a slow client read and a change of %s',
    async (change) => {
      const game = open()
      await settle()
      game.data.widened.set(41, { region: 'global', tier: 'emerald_plus', version: '16.17' })
      let answer!: () => void
      const waiting = new Promise<void>((resolve) => (answer = resolve))
      const { perks, champSelect } = game.shards.api
      perks.getPerkInventory.mockImplementationOnce(async () => {
        await waiting
        return { data: { canAddCustomPage: true } }
      })
      champSelect.getMySelections.mockImplementationOnce(async () => {
        await waiting
        return { data: { ...game.client.spells } }
      })
      game.enterRanked([22, 41, 86])
      await settle()
      expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
      expect(perks.getPerkInventory).toHaveBeenCalledOnce()
      expect(champSelect.getMySelections).toHaveBeenCalledOnce()
      if (change === 'opponent') game.widget.updateManualTarget(22)
      if (change === 'catalogue') {
        const catalogue = draftCatalogue()
        Object.assign(catalogue.items[6694], { inStore: false })
        game.lcs.gameData.items = catalogue.items
      }
      if (change === 'widening') {
        game.data.matchupDelayMs = 3000
        game.widget.setWidenOn(false)
      }
      game.context.setFlashPosition('f')
      await settle()
      answer()
      await settle()

      // The old task was already running. It must not spend a rune page or set D/F
      // from the superseded build, even when the new response is still on its way.
      expect(game.runePages()).toEqual([change === 'opponent' ? 'vs 22' : 'general'])
      expect(game.client.spellWrites).toEqual([{ spell1Id: 14, spell2Id: 4 }])
      expect(game.writes().runes).toBe(1)
    }
  )

  it('waits for the queue before deciding whether ranked personal presets own the slots', async () => {
    const game = open()
    game.personal.runesV2[238] = { 'ranked-default': {} }
    game.personal.summonerSpells[238] = { 'ranked-middle': {} }
    game.personal.enabled = true
    await settle()
    game.enterRanked([22, 41, 86])
    game.lcs.gameflow.session.gameData.queue.type = ''
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 0 })
    game.lcs.gameflow.session.gameData.queue.type = 'RANKED_SOLO_5x5'
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })
  })

  it('waits through conflicting champions but accepts a seat when currentChampion has no value', async () => {
    const game = open()
    await settle()
    game.enterRanked()
    Object.assign(game.lcs.champSelect, { currentChampion: OTHER_CHAMPION })
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 0 })
    Object.assign(game.lcs.champSelect, { currentChampion: 0 })
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('keeps a manual spell selection made while the first automatic read is pending', async () => {
    const game = open()
    await settle()
    let answer!: () => void
    const waiting = new Promise<void>((resolve) => (answer = resolve))
    const { champSelect } = game.shards.api
    champSelect.getMySelections.mockImplementationOnce(async () => {
      await waiting
      return { data: { ...game.client.spells } }
    })
    game.enterRanked()
    await settle()
    expect(champSelect.getMySelections).toHaveBeenCalledOnce()
    const manual = game.applyButtons.setSummonerSpells([12, 4], 'auto')
    await settle()
    expect(await manual).toBe(true)
    answer()
    await settle()
    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.client.spellWrites).toEqual([{ spell1Id: 12, spell2Id: 4 }])
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    game.enterRanked([], 202)
    await settle()
    expect(game.writes().spells).toBe(2)
  })

  it('uses the final Flash preference without starting a second automatic write', async () => {
    const game = open()
    await settle()
    let answer!: () => void
    const waiting = new Promise<void>((resolve) => (answer = resolve))
    const { champSelect } = game.shards.api
    champSelect.getMySelections.mockImplementationOnce(async () => {
      await waiting
      return { data: { ...game.client.spells } }
    })
    game.enterRanked()
    await settle()
    expect(champSelect.getMySelections).toHaveBeenCalledOnce()
    game.context.setFlashPosition('f')
    answer()
    await settle()
    game.context.syncAutomaticLoadout()
    await settle()
    expect(game.client.spellWrites).toEqual([{ spell1Id: 14, spell2Id: 4 }])
  })

  it.each(
    SUBJECTS.flatMap(({ label, championId }) =>
      (['lane', 'map'] as const).map((late) => [label, championId, late] as const)
    )
  )(
    'reserves both slots for the import of %s (champion %i) while the client is still supplying the %s',
    async (_label, championId, late) => {
      MY_CHAMPION = championId
      const game = open({ zed99: true })
      const zed = zedClient(game)
      game.zed99.games.push({ ...zedGame(41, 'middle'), spells: [1, 12] })
      game.opggStore.frontendSettings.autoZed99Spells = true
      game.opggStore.frontendSettings.autoZed99Runes = true
      await settle()
      const enemies = [89, 22, 86, 41, 64]
      pushDraft(game, late === 'lane' ? '' : 'middle', enemies)
      if (late === 'map') game.lcs.gameflow.session.gameData.queue.mapId = 0
      // The regular 500 ms debounce ends before Zed99's 600 ms hand-back delay.
      await vi.advanceTimersByTimeAsync(late === 'lane' ? 560 : 1500)
      pushDraft(game, 'middle', enemies)
      game.lcs.gameflow.session.gameData.queue.mapId = 11
      await settle()
      expect(game.writes().spells).toBe(0)
      expect(game.writes().runes).toBe(0)
      expect(zed.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
      expect(game.client.spells).toEqual({ spell1Id: 1, spell2Id: 12 })
    }
  )

  it.each(SUBJECTS)(
    'keeps the imported page of $label when the switch is turned off and Bz refreshes',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open({ zed99: true })
      const zed = zedClient(game)
      game.zed99.games.push(zedGame(41, 'middle'))
      game.opggStore.frontendSettings.autoZed99Runes = true
      await settle()
      pushDraft(game, 'middle', [89, 22, 86, 41, 64])
      await settle()
      expect(zed.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
      game.opggStore.frontendSettings.autoZed99Runes = false
      game.emit('bz-guide-updated')
      await settle()
      expect(game.writes().runes).toBe(0)
      expect(zed.writes).toHaveLength(2)
    }
  )

  it.each(SUBJECTS)(
    'keeps the rune slot reserved when the import of $label is disabled after submitting its page',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open({ zed99: true })
      const zed = zedClient(game)
      game.zed99.games.push(zedGame(41, 'middle'))
      game.opggStore.frontendSettings.autoZed99Runes = true
      const { http } = zed
      const adapter = axios.getAdapter(http.defaults.adapter)
      let answer!: () => void
      const waiting = new Promise<void>((resolve) => (answer = resolve))
      http.defaults.adapter = async (config) => {
        const result = await adapter(config)
        if (config.method === 'post') await waiting
        return result
      }
      await settle()
      pushDraft(game, 'middle', [89, 22, 86, 41, 64])
      await settle()
      expect(zed.writes).toEqual(['post /lol-perks/v1/pages'])
      game.opggStore.frontendSettings.autoZed99Runes = false
      await settle()
      answer()
      await settle()
      expect(zed.writes).toEqual(['post /lol-perks/v1/pages'])
      expect(game.writes().runes).toBe(0)
    }
  )

  it.each(SUBJECTS)(
    'checks refreshed local resources if the version check of the import of $label is still in flight',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open({ zed99: true })
      const zed = zedClient(game)
      game.zed99.games.push({ ...zedGame(41, 'middle'), spells: [1, 12] })
      game.opggStore.frontendSettings.autoZed99Runes = true
      game.opggStore.frontendSettings.autoZed99Spells = true
      const { http } = zed
      const adapter = axios.getAdapter(http.defaults.adapter)
      let answer!: () => void
      const waiting = new Promise<void>((resolve) => (answer = resolve))
      const version = vi.fn(() => waiting)
      http.defaults.adapter = async (config) => {
        if (config.url === '/lol-patch/v1/game-version') await version()
        return adapter(config)
      }
      await settle()
      pushDraft(game, 'middle', [89, 22, 86, 41, 64])
      await settle(420)
      expect(version).toHaveBeenCalled()
      const data = game.lcs.gameData
      Object.assign(data, {
        summonerSpells: {
          ...data.summonerSpells,
          1: { id: 1, gameModes: ['ARAM'], summonerLevel: 1 }
        },
        perkstyles: {
          styles: { ...ZED_STYLES, 8100: { ...ZED_STYLES[8100], allowedSubStyles: [] } }
        }
      })
      answer()
      await settle(1000)
      expect(zed.writes).toEqual([])
      expect(game.zed99.card.display.value.handedBack).toEqual({
        runes: 'invalid',
        spells: 'invalid'
      })
      expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    }
  )

  it('finishes an unchanged page only once when the guide refreshes during creation', async () => {
    const game = open()
    await settle()
    const { perks } = game.shards.api
    const create = perks.postPerkPage.getMockImplementation()!
    let answer!: () => void
    const waiting = new Promise<void>((resolve) => (answer = resolve))
    perks.postPerkPage.mockImplementationOnce(async (page) => {
      const created = await create(page)
      await waiting
      return created
    })
    game.enterRanked([22, 41, 86])
    await settle()
    expect(perks.postPerkPage).toHaveBeenCalledOnce()
    game.emit('bz-guide-updated')
    await settle()
    answer()
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.runePages()).toEqual(['vs 41'])
  })

  it('restores the general build after submitted matchup writes finish late', async () => {
    const game = open()
    await settle()
    game.enterRanked([])
    await settle()
    const { perks, champSelect } = game.shards.api
    const setSpells = champSelect.setSummonerSpells.getMockImplementation()!
    const activate = perks.putCurrentPage.getMockImplementation()!
    const saveItems = game.shards.writeItemSetsToDisk.getMockImplementation()!
    let answer!: () => void
    const waiting = new Promise<void>((resolve) => (answer = resolve))
    champSelect.setSummonerSpells.mockImplementationOnce(async (spells) => {
      await waiting
      await setSpells(spells)
    })
    perks.putCurrentPage.mockImplementationOnce(async (id) => {
      await waiting
      await activate(id)
    })
    game.shards.writeItemSetsToDisk.mockImplementationOnce(async (items) => {
      await waiting
      await saveItems(items)
    })
    game.data.bzGuide = () => ({
      found: true,
      row: {
        champion: 'Example',
        fetchedAt: Date.now(),
        imageLoadout: { status: 'ready', catalogVersion: '16.24', spellIds: [4, 12], issues: [] }
      }
    })
    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.writes()).toEqual({ runes: 2, spells: 2, items: 2 })
    expect(perks.putCurrentPage).toHaveBeenCalledTimes(2)
    game.enemiesLocked([])
    await settle()
    answer()
    await settle()
    expect(game.client.spells).toEqual({ spell1Id: 4, spell2Id: 14 })
    expect(game.client.pages[game.client.currentPageId - 1].name).not.toContain('vs')
    expect(game.client.itemSets[0].uid).not.toContain('-vs')
  })

  it('does not overwrite the user’s page, a protected page or Zed99 on a full account', async () => {
    const game = open()
    const perks = game.shards.api.perks
    const editable = {
      isEditable: true,
      isTemporary: false,
      isRecommendationOverride: false,
      selectedPerkIds: []
    }
    perks.getPerkInventory.mockResolvedValue({ data: { canAddCustomPage: false } })
    game.client.pages = [
      { ...editable, id: 2, name: 'Keep' },
      { ...editable, id: 3, name: '[League Akari] Zed99' },
      { ...editable, id: 7, name: SPECIALIST_RUNE_PAGE },
      { ...editable, id: 4, name: '[League Akari] 英雄 238', quickPlayChampionIds: [238] },
      { ...editable, id: 6, name: '[League Akari] 英雄 103 - Keep this custom build' }
    ]
    game.client.currentPageId = 2
    const before = structuredClone(game.client.pages)
    await settle()
    game.opggStore.frontendSettings.autoZed99Runes = true
    game.enterRanked([])
    await settle()
    game.context.handBackSpecialist({
      sessionId: 'draft-101',
      gameId: 101,
      championId: MY_CHAMPION,
      runes: true,
      spells: false
    })
    await settle()
    expect(perks.putPage).not.toHaveBeenCalled()
    expect(perks.putCurrentPage).not.toHaveBeenCalled()
    expect(game.client.pages).toEqual(before)
    expect(mocks.warning).toHaveBeenCalledWith('opgg.view.autoRunePageUnavailable')

    game.client.pages.push({
      ...editable,
      id: 5,
      name: '[League Akari] 英雄 103 - opgg.filters.positions.mid - vs 英雄 238 · OP.GG+BZ'
    })
    await pressRefresh(game)
    expect(game.client.currentPageId).toBe(5)
    expect(game.client.pages.slice(0, before.length)).toEqual(before)
    expect(perks.putPage).toHaveBeenCalledTimes(1)
  })

  it('ignores malformed saved settings instead of treating the string false as consent', async () => {
    const game = open()
    await settle()
    Object.assign(game.opggStore.frontendSettings, {
      autoApplySpells: 'false',
      autoApplyRunes: 'false',
      autoApplyItems: 'false'
    })
    game.enterRanked()
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 0 })
  })

  it('does not rewrite an item set when a refreshed Bz alternative is outside the four saved core builds', async () => {
    const game = open()
    await settle()
    let extra = [3142, 6694]
    game.data.bzGuide = () => ({
      found: true,
      row: {
        champion: 'Example',
        fetchedAt: Date.now(),
        coreItemBuilds: [[6692, 3142], [3142, 6692], [6694, 3142], [6694, 6692], extra]
      }
    })
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    const before = structuredClone(game.client.itemSets)
    extra = [6692, 6694]
    game.emit('bz-guide-updated')
    await settle()
    expect(game.client.itemSets).toEqual(before)
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  // [lolps] What the real client holds from the second game of a run on: its game-flow session
  // keeps the id it was given when the previous game started, through the next lobby and the
  // whole next champion select, until that game starts (the client's own logs, 2026-12-28:
  // eleven champion selects in a row). The two ids differing is the normal case, not a sign of
  // another game. Read as one, it stopped every automatic write after the first game.
  it('writes in the champion select that follows a game, whose id the game-flow session still carries', async () => {
    const game = open()
    await settle()
    game.enterRanked([], 101, 100)
    expect(game.lcs.gameflow.session.gameData.gameId).toBe(100)
    expect(game.lcs.champSelect.session.gameId).toBe(101)
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.runePages()).toEqual(['general'])
    // And the next one, after another game: all three are written again for the new select.
    game.leaveChampSelect()
    await settle()
    game.enterRanked([], 102, 101)
    await settle()
    expect(game.writes()).toEqual({ runes: 2, spells: 2, items: 2 })
  })

  it('does not write while a game client is running, whatever the two ids say', async () => {
    const game = open()
    await settle()
    game.enterRanked([], 101, 100)
    game.lcs.gameflow.session.gameClient = { running: true }
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 0 })
    game.lcs.gameflow.session.gameData.gameId = 101
    await settle()
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 0 })
    game.lcs.gameflow.session.gameClient.running = false
    await settle()
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it.each(SUBJECTS)(
    'leaves only the enabled slots to the import of $label in the mid lane and resumes regular writes after a trade',
    async ({ championId }) => {
      MY_CHAMPION = championId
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
    }
  )

  it.each(SUBJECTS)(
    'leaves only the enabled slots to the import of $label in the top lane and resumes regular writes after a trade',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open()
      await settle()
      game.opggStore.frontendSettings.autoZed99Runes = true
      game.assignLane('top')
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
    }
  )

  it.each([
    ['not running', false],
    ['running', true]
  ])(
    'writes for a top-lane Zed as for any champion while both Zed99 switches are off (card %s)',
    async (_card, zed99) => {
      const game = open({ zed99 })
      await settle()
      game.assignLane('top')
      game.enterRanked([])
      await settle()
      expect(game.runePages()).toEqual(['general'])
      expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
      for (const enemies of [
        [89],
        [89, 22],
        [89, 22, 86],
        [89, 22, 86, 41],
        [89, 22, 86, 41, 64]
      ]) {
        game.enemiesLocked(enemies)
        await settle()
      }
      // The enemy top, not the enemy mid, is the matchup of a top-lane Zed.
      expect(game.requested('counterIntel/matchupBuild')).toEqual([86])
      expect(game.runePages()).toEqual(['general', 'vs 86'])
      expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 2 })
    }
  )

  it.each(SUBJECTS)(
    'writes a slot once when the import of $label hands it back, and never one it keeps or takes again',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open()
      await settle()
      game.opggStore.frontendSettings.autoZed99Runes = true
      game.opggStore.frontendSettings.autoZed99Spells = true
      game.assignLane('top')
      game.enterRanked([])
      await settle()
      expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })

      const draft = { sessionId: 'draft-101', gameId: 101, championId }
      // A report about some other champion select is not about this one.
      game.context.handBackSpecialist({
        ...draft,
        sessionId: 'draft-999',
        gameId: 999,
        runes: true,
        spells: true
      })
      await settle()
      expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })
      // Nor is a report made for another champion in this champion select.
      game.context.handBackSpecialist({
        ...draft,
        championId: OTHER_CHAMPION,
        runes: true,
        spells: true
      })
      await settle()
      expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })

      game.context.handBackSpecialist({ ...draft, runes: true, spells: false })
      await settle()
      expect(game.writes()).toEqual({ runes: 1, spells: 0, items: 1 })
      expect(game.runePages()).toEqual(['general'])
      // The same report and the same session again: nothing is written twice.
      game.context.handBackSpecialist({ ...draft, runes: true, spells: false })
      game.enterRanked([])
      await settle()
      expect(game.writes()).toEqual({ runes: 1, spells: 0, items: 1 })

      // The user imports the runes by hand after all: Zed99 holds them from here on. The spells
      // are handed back instead. A matchup build that arrives now no longer reaches the runes.
      game.context.handBackSpecialist({ ...draft, runes: false, spells: true })
      await settle()
      expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
      game.enemiesLocked([89, 22, 86, 41, 64])
      await settle()
      expect(game.runePages()).toEqual(['general'])
      expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 2 })
    }
  )

  describe.each(SUBJECTS)('with the card of $label', ({ championId }) => {
    beforeEach(() => {
      MY_CHAMPION = championId
    })
    describe.each(['middle', 'top'])('deciding for the %s lane', (lane) => {
      // Stands in for the client's local interface as the Zed99 import uses it: any call is a write
      // or a read that Zed99 should not be making in these champion selects.
      const lcu = () => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() })
      const used = (http: ReturnType<typeof lcu>) =>
        Object.values(http).reduce((sum, call) => sum + call.mock.calls.length, 0)

      it('gives the runes to the regular writes once Zed99 has no game against the lane opponent', async () => {
        const game = open({ zed99: true })
        const http = lcu()
        Object.assign(game.shards, { httpClient: http })
        await settle()
        game.opggStore.frontendSettings.autoZed99Runes = true
        game.assignLane(lane)
        game.enterRanked([])
        await settle()
        // No opponent yet: Zed99 may still deliver, so the runes wait.
        expect(game.writes()).toEqual({ runes: 0, spells: 1, items: 1 })

        // The enemy of my lane locks in and the client names its seat. Zed99 never met it.
        const push = () => {
          game.enemiesLocked([89, 22, 86])
          game.lcs.champSelect.session.theirTeam[2].assignedPosition = lane
        }
        push()
        await settle()
        expect(game.writes().runes).toBe(1)
        for (let again = 0; again < 3; again++) {
          push()
          await settle()
        }
        expect(game.writes().runes).toBe(1)
        expect(used(http)).toBe(0)
      })

      it('keeps the runes for Zed99 until the fifth enemy locks without a certain opponent, then writes them once', async () => {
        const game = open({ zed99: true })
        const http = lcu()
        Object.assign(game.shards, { httpClient: http })
        await settle()
        game.opggStore.frontendSettings.autoZed99Runes = true
        game.assignLane(lane)
        game.enterRanked([])
        await settle()
        for (const enemies of [[89], [89, 22], [89, 22, 41], [89, 22, 41, 64]]) {
          game.enemiesLocked(enemies)
          await settle()
          expect(game.writes().runes).toBe(0)
        }
        // Champion 999 is unknown to the role statistics: no prediction may be written for.
        game.enemiesLocked([89, 22, 41, 64, 999])
        await settle()
        expect(game.writes().runes).toBe(1)
        for (let again = 0; again < 3; again++) {
          game.enemiesLocked([89, 22, 41, 64, 999])
          await settle()
        }
        expect(game.writes().runes).toBe(1)
        expect(used(http)).toBe(0)
      })

      // From here on Zed99 has met the enemy of my lane, and `zedClient` is the client as its
      // import sees it. With these five enemies the mid laner is 41 and the top laner 86.
      const ENEMIES = [89, 22, 86, 41, 64]
      const opponent = lane === 'middle' ? 41 : 86
      const ZED_PAGE = ['post /lol-perks/v1/pages', 'put /lol-perks/v1/currentpage']

      it('gives the runes to the regular writes when a preview in the card is still on as the picks end', async () => {
        const game = open({ zed99: true })
        const zed = zedClient(game)
        game.zed99.games.push(zedGame(opponent, lane))
        await settle()
        game.opggStore.frontendSettings.autoZed99Runes = true
        pushDraft(game, lane, ENEMIES.slice(0, 1))
        await settle()
        // The user looks at another enemy in the card's own list and leaves it there.
        game.zed99.card.manual.value = 89
        for (let locked = 2; locked <= 5; locked++) {
          pushDraft(game, lane, ENEMIES.slice(0, locked))
          await settle()
        }
        // The lane opponent is certain and on record: the runes are still Zed99's, nobody wrote.
        expect(game.zed99.card.display.value.reason).toBe('preview')
        expect(game.zed99.card.display.value.handedBack).toEqual({})
        expect(game.writes().runes).toBe(0)

        pushDraft(game, lane, ENEMIES, 'FINALIZATION')
        await settle()
        expect(game.zed99.card.display.value.handedBack).toEqual({ runes: 'preview' })
        expect(game.runePages()).toEqual([`vs ${opponent}`])
        // Ending the preview afterwards changes nothing by itself.
        game.zed99.card.manual.value = 0
        for (let again = 0; again < 3; again++) {
          pushDraft(game, lane, ENEMIES, 'FINALIZATION')
          await settle()
        }
        expect(game.runePages()).toEqual([`vs ${opponent}`])
        expect(zed.writes).toEqual([])
      })

      it('waits for role statistics that are still on their way instead of giving the runes away', async () => {
        const game = open({ zed99: true })
        const zed = zedClient(game)
        game.zed99.games.push(zedGame(opponent, lane))
        // This time the main process is slow with the role statistics: its answer is still on its
        // way when the champion select, with all five enemies locked, is already running.
        let answer!: () => void
        const answered = new Promise<void>((resolve) => (answer = resolve))
        const call = game.shards.call
        game.shards.call = vi.fn(async (...request: Parameters<typeof call>) => {
          if (request[1] === 'counterIntel/rolePriors') await answered
          return call(...request)
        }) as typeof call
        await settle()
        game.opggStore.frontendSettings.autoZed99Runes = true
        pushDraft(game, lane, ENEMIES)
        await settle()
        // Nobody can name the opponent yet. The runes are not given away over that.
        expect(game.zed99.card.display.value.handedBack).toEqual({})
        expect(game.writes().runes).toBe(0)
        expect(zed.writes).toEqual([])

        // The main process answers from now on, and the client goes on pushing the session as it
        // does every second (the widget asks again on a push when an answer came too late for it).
        answer()
        for (let again = 0; again < 2; again++) {
          await settle()
          pushDraft(game, lane, ENEMIES)
        }
        await settle()
        expect(zed.writes).toEqual(ZED_PAGE)
        expect(game.zed99.card.display.value.report).toEqual({ runes: 'applied' })
        expect(game.zed99.card.display.value.handedBack).toEqual({})
        expect(game.writes().runes).toBe(0)
      })

      it('takes the runes back when the user then names the opponent in the widget, and nothing is written twice', async () => {
        const game = open({ zed99: true })
        const zed = zedClient(game)
        game.zed99.games.push(zedGame(41, lane))
        await settle()
        game.opggStore.frontendSettings.autoZed99Runes = true
        // Champion 999 is unknown to the role statistics: the opponent stays a guess to the end.
        const unsure = [89, 22, 41, 64, 999]
        for (let locked = 0; locked <= 5; locked++) {
          pushDraft(game, lane, unsure.slice(0, locked))
          await settle()
        }
        expect(game.zed99.card.display.value.handedBack).toEqual({ runes: 'prediction' })
        expect(game.runePages()).toEqual(['general'])
        expect(zed.writes).toEqual([])
        const items = game.writes().items

        // What the status line advised: the user names the opponent in the widget.
        game.widget.updateManualTarget(41)
        await settle()
        expect(zed.writes).toEqual(ZED_PAGE)
        expect(zed.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
        expect(game.zed99.card.display.value.report).toEqual({ runes: 'applied' })
        expect(game.zed99.card.display.value.handedBack).toEqual({})
        // The widget's matchup build against 41 arrived and its items were written. Its runes
        // were not: that slot is Zed99's again.
        expect(game.requested('counterIntel/matchupBuild')).toContain(41)
        expect(game.writes().items).toBe(items + 1)
        expect(game.runePages()).toEqual(['general'])

        await pressRefresh(game)
        pushDraft(game, lane, unsure, 'FINALIZATION')
        await settle(1200)
        expect(game.runePages()).toEqual(['general'])
        expect(zed.writes).toEqual(ZED_PAGE)
        expect(zed.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
      })

      it('takes the runes back when the user chooses the lane in the widget of a draft without assigned lanes', async () => {
        const game = open({ zed99: true })
        const zed = zedClient(game)
        game.zed99.games.push(zedGame(opponent, lane))
        await settle()
        game.opggStore.frontendSettings.autoZed99Runes = true
        for (let locked = 0; locked <= 5; locked++) {
          pushDraft(game, '', ENEMIES.slice(0, locked))
          await settle()
        }
        // No lane is known: Zed99 imports nothing and the runes follow the general rules.
        expect(game.zed99.card.display.value.handedBack).toEqual({ runes: 'lane' })
        expect(game.runePages()).toEqual(['general'])
        expect(zed.writes).toEqual([])

        game.widget.updateManualLane(lane)
        await settle()
        expect(zed.writes).toEqual(ZED_PAGE)
        expect(zed.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
        expect(game.zed99.card.display.value.handedBack).toEqual({})
        // The widget found the opponent of that lane and asked for its build; the runes stay out.
        expect(game.requested('counterIntel/matchupBuild')).toContain(opponent)
        expect(game.runePages()).toEqual(['general'])
        for (let again = 0; again < 3; again++) {
          pushDraft(game, '', ENEMIES, 'FINALIZATION')
          await settle()
        }
        expect(game.runePages()).toEqual(['general'])
        expect(zed.writes).toEqual(ZED_PAGE)
      })
    })
  })

  // ---- Which champion the card is for ----
  const FIVE = [89, 22, 86, 41, 64]

  it('does nothing for a champion without a specialist, whatever the two switches say', async () => {
    MY_CHAMPION = OTHER_CHAMPION
    const game = open({ zed99: true })
    const lcu = zedClient(game)
    game.opggStore.frontendSettings.autoZed99Runes = true
    game.opggStore.frontendSettings.autoZed99Spells = true
    await settle()
    pushDraft(game, 'middle', [])
    await settle()
    // Nothing was held back for the card: the general build is in the client from the start.
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    pushDraft(game, 'middle', FIVE)
    await settle()
    pushDraft(game, 'middle', FIVE, 'FINALIZATION')
    await settle()
    // No card, nobody's games asked for, nothing written by the import.
    expect(game.zed99.card.visible.value).toBe(false)
    expect(game.zed99.card.specialist.value).toBeNull()
    expect(game.zed99.asked).toEqual([])
    expect(game.zed99.left).toEqual([])
    expect(lcu.writes).toEqual([])
    // The matchup build followed as for any champion.
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 2 })
  })

  it('follows a trade between two champions that have a specialist, and then to one that has none', async () => {
    const game = open({ zed99: true })
    const lcu = zedClient(game)
    const [first, second] = SUBJECTS
    game.zed99.records[first.championId] = [zedGame(41, 'middle')]
    // The second specialist met the same opponent with another keystone and other runes.
    const other = [8128, 8139, 8143, 8106, 8210, 8999, 5008, 5008, 5011]
    game.zed99.records[second.championId] = [
      {
        ...zedGame(41, 'middle'),
        keystone: 8128,
        runes: { primary: other.slice(0, 4), secondary: other.slice(4, 6), shards: other.slice(6) }
      }
    ]
    // The choice saved while Zed99 was the only specialist: runes on, spells off.
    game.opggStore.frontendSettings.autoZed99Runes = true
    await settle()

    MY_CHAMPION = first.championId
    pushDraft(game, 'middle', FIVE)
    await settle()
    expect(game.zed99.card.specialist.value).toBe(first)
    expect(lcu.writes).toEqual(['post /lol-perks/v1/pages', 'put /lol-perks/v1/currentpage'])
    expect(lcu.currentPage()).toBe(SPECIALIST_RUNE_PAGE)

    // Traded to the second champion: its own specialist's game goes into the same page.
    MY_CHAMPION = second.championId
    pushDraft(game, 'middle', FIVE)
    await settle(1200)
    expect(game.zed99.card.specialist.value).toBe(second)
    expect(game.zed99.card.display.value.report).toEqual({ runes: 'applied' })
    expect(lcu.writes.slice(2)).toEqual(['put /lol-perks/v1/pages/9'])
    expect(lcu.pages).toHaveLength(2)
    expect(lcu.pages[1]).toMatchObject({
      name: SPECIALIST_RUNE_PAGE,
      current: true,
      selectedPerkIds: other
    })
    // The runes of neither champion were written by the general auto-config.
    expect(game.writes().runes).toBe(0)
    // Each account was asked for only while its champion was held.
    expect([...new Set(game.zed99.asked)]).toEqual([first.championId, second.championId])

    // Traded to a champion without a specialist: the general auto-config takes the runes.
    MY_CHAMPION = OTHER_CHAMPION
    pushDraft(game, 'middle', FIVE)
    await settle(1200)
    expect(game.zed99.card.visible.value).toBe(false)
    expect(game.writes().runes).toBe(1)
    expect(game.runePages()).toEqual(['vs 41'])
    // The window said that the second champion is no longer shown, so that a reading of its
    // account can end. Nothing is said for Zed99, which is read ahead.
    expect(game.zed99.left).toEqual([second.championId])
    expect(lcu.writes).toHaveLength(3)
    expect([...new Set(game.zed99.asked)]).toEqual([first.championId, second.championId])
  })

  it('tells the main process when the card of an on-demand champion is no longer shown, and never for Zed99', async () => {
    const game = open({ zed99: true })
    zedClient(game)
    const [first, second] = SUBJECTS
    await settle()
    // Zed99 is read ahead whatever is shown: hiding its card is not reported.
    MY_CHAMPION = first.championId
    pushDraft(game, 'middle', FIVE)
    await settle()
    expect(game.zed99.card.visible.value).toBe(true)
    game.windowStore.show = false
    await settle()
    expect(game.zed99.card.visible.value).toBe(false)
    game.windowStore.show = true
    await settle()
    expect(game.zed99.left).toEqual([])

    // A champion whose account is read on demand. Trading away from Zed99 reports nothing.
    MY_CHAMPION = second.championId
    pushDraft(game, 'middle', FIVE)
    await settle()
    expect(game.zed99.card.specialist.value).toBe(second)
    expect(game.zed99.left).toEqual([])
    // The window is hidden…
    game.windowStore.show = false
    await settle()
    expect(game.zed99.left).toEqual([second.championId])
    game.windowStore.show = true
    await settle()
    // …or minimised…
    game.windowStore.status = 'minimized'
    await settle()
    expect(game.zed99.left).toEqual([second.championId, second.championId])
    game.windowStore.status = 'normal'
    await settle()
    expect(game.zed99.card.visible.value).toBe(true)
    // …or champion select is left.
    game.leaveChampSelect()
    await settle()
    expect(game.zed99.left).toEqual([second.championId, second.championId, second.championId])
  })

  it('keeps the slots while the record of an on-demand champion is still being filled in, and imports the game an older page brings', async () => {
    const game = open({ zed99: true })
    const lcu = zedClient(game)
    const [, second] = SUBJECTS
    // The newest page holds no game against the lane opponent. Older pages are on their way.
    game.zed99.records[second.championId] = []
    game.zed99.status.filling = true
    game.opggStore.frontendSettings.autoZed99Runes = true
    await settle()
    MY_CHAMPION = second.championId
    pushDraft(game, 'middle', FIVE)
    await settle(5000)
    // The runes are still the card's to decide: the general auto-config has not written them,
    // and the card does not say that there is no such game.
    expect(game.zed99.card.display.value).toMatchObject({ handedBack: {}, report: {} })
    expect(game.zed99.card.display.value.reason).toBeUndefined()
    expect(game.writes().runes).toBe(0)
    expect(lcu.writes).toEqual([])
    // The third page brings a game against that opponent.
    game.zed99.records[second.championId] = [zedGame(41, 'middle')]
    game.zed99.updated(second.championId)
    await settle(1200)
    expect(game.zed99.card.display.value.report).toEqual({ runes: 'applied' })
    expect(lcu.writes).toEqual(['post /lol-perks/v1/pages', 'put /lol-perks/v1/currentpage'])
    expect(lcu.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
    // Nobody pressed 重新导入, and the general auto-config never wrote the runes.
    expect(game.writes().runes).toBe(0)
  })

  it('gives the slots back when the picks end while the record is still being filled in', async () => {
    const game = open({ zed99: true })
    const lcu = zedClient(game)
    const [, second] = SUBJECTS
    game.zed99.records[second.championId] = []
    game.zed99.status.filling = true
    game.opggStore.frontendSettings.autoZed99Runes = true
    await settle()
    MY_CHAMPION = second.championId
    pushDraft(game, 'middle', FIVE)
    await settle(5000)
    expect(game.writes().runes).toBe(0)
    // The picks are over. The general auto-config gets the runes while there is time to write.
    pushDraft(game, 'middle', FIVE, 'FINALIZATION')
    await settle(1200)
    expect(game.zed99.card.display.value.handedBack).toEqual({ runes: 'noSample' })
    expect(game.writes().runes).toBe(1)
    expect(lcu.writes).toEqual([])
  })

  // [lolps] The two things a real evening showed (League Akari's and the client's own logs of
  // 2026-12-28, twelve champion selects with a specialist's champion, no import in any of them).
  // First, from the second game of a client run on, the game-flow session carries the id of the
  // game before for the whole champion select.
  it.each(SUBJECTS)(
    'imports for $label in the champion select that follows a game, whose id the game-flow session still carries',
    async ({ championId }) => {
      MY_CHAMPION = championId
      const game = open({ zed99: true })
      const lcu = zedClient(game)
      game.zed99.records[championId] = [zedGame(41, 'middle')]
      game.opggStore.frontendSettings.autoZed99Runes = true
      game.opggStore.frontendSettings.autoZed99Spells = true
      await settle()
      pushDraft(game, 'middle', FIVE, 'BAN_PICK', 100)
      expect(game.lcs.gameflow.session.gameData.gameId).toBe(100)
      expect(game.lcs.champSelect.session.gameId).toBe(ZED_GAME_ID)
      await settle(1200)
      expect(game.zed99.card.display.value).toMatchObject({
        report: { runes: 'applied', spells: 'applied' },
        handedBack: {}
      })
      expect(lcu.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
      expect(game.client.spells).toEqual({ spell1Id: 4, spell2Id: 14 })
      // Neither slot was written by the general auto-config, before or after.
      expect(game.writes()).toMatchObject({ runes: 0, spells: 0 })
      // The picks end: what the import wrote stays.
      pushDraft(game, 'middle', FIVE, 'FINALIZATION')
      await settle(1200)
      expect(game.zed99.card.display.value.handedBack).toEqual({})
      expect(game.writes()).toMatchObject({ runes: 0, spells: 0 })
    }
  )

  // Second, the window: it pops up when a champion select starts and is put away again within
  // seconds, so the import must not need it in view. Both ways of the picks ending are played:
  // the last enemy locking before the picks end (my side picks last) and with them (the enemy
  // side picks last, which leaves the thirty seconds of the last phase).
  describe.each([
    ['minimized', (game: World) => void (game.windowStore.status = 'minimized')],
    ['hidden', (game: World) => void (game.windowStore.show = false)]
  ] as const)('behind a %s window', (_state, putAway) => {
    it.each([
      ['before the picks end', 'BAN_PICK'],
      ['as the picks end', 'FINALIZATION']
    ] as const)(
      'imports when the fifth enemy locks %s, with an import switched on',
      async (_when, phase) => {
        const game = open({ zed99: true })
        const lcu = zedClient(game)
        game.zed99.records[238] = [zedGame(41, 'middle')]
        game.opggStore.frontendSettings.autoZed99Runes = true
        game.opggStore.frontendSettings.autoZed99Spells = true
        await settle()
        putAway(game)
        await settle()
        pushDraft(game, 'middle', FIVE.slice(0, 4), 'BAN_PICK', 100)
        await settle(1200)
        // The card is not drawn, and it is at work: the record was asked for.
        expect(game.zed99.card.visible.value).toBe(false)
        expect(game.zed99.asked).toContain(238)
        expect(lcu.writes).toEqual([])
        expect(game.writes()).toMatchObject({ runes: 0, spells: 0 })

        pushDraft(game, 'middle', FIVE, phase)
        await settle(1200)
        expect(game.zed99.card.display.value).toMatchObject({
          report: { runes: 'applied', spells: 'applied' },
          handedBack: {}
        })
        expect(lcu.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
        expect(game.client.spells).toEqual({ spell1Id: 4, spell2Id: 14 })
        expect(game.writes()).toMatchObject({ runes: 0, spells: 0 })
        expect(game.zed99.card.visible.value).toBe(false)
        // The log tells a card at work out of view from one on screen, and names the result.
        const lines = game.shards.info.mock.calls.map((call) => String(call[1]))
        const cards = lines.filter((line) => line.startsWith('Card: '))
        expect(cards.length).toBeGreaterThan(0)
        expect(cards.every((line) => line.endsWith(' shown=no'))).toBe(true)
        expect(lines.at(-1)).toMatch(/^Import: .* opponent=41 runes=applied spells=applied record=/)
        // Nothing changes when the user looks at the window afterwards.
        game.windowStore.show = true
        game.windowStore.status = 'normal'
        await settle(1200)
        expect(game.zed99.card.visible.value).toBe(true)
        expect(game.zed99.card.display.value.report).toEqual({
          runes: 'applied',
          spells: 'applied'
        })
        expect(lcu.writes.filter((write) => write.startsWith('post'))).toHaveLength(1)
      }
    )

    it('reads nobody’s games while both imports are switched off', async () => {
      const game = open({ zed99: true })
      zedClient(game)
      await settle()
      putAway(game)
      await settle()
      pushDraft(game, 'middle', FIVE)
      await settle(1200)
      expect(game.zed99.card.specialist.value).not.toBeNull()
      expect(game.zed99.asked).toEqual([])
      // Switching an import on is what starts the reading: either of the two.
      game.opggStore.frontendSettings.autoZed99Spells = true
      await settle(1200)
      expect(game.zed99.asked).toContain(238)
      // And switching it off again ends it.
      const asked = game.zed99.asked.length
      game.opggStore.frontendSettings.autoZed99Spells = false
      await settle(1200)
      await vi.advanceTimersByTimeAsync(130_000)
      expect(game.zed99.asked).toHaveLength(asked)
    })

    it('keeps the main process informed for the in-game card while it works out of view', async () => {
      const game = open({ zed99: true })
      zedClient(game)
      game.zed99.records[238] = [zedGame(41, 'middle')]
      game.opggStore.frontendSettings.autoZed99Runes = true
      await settle()
      putAway(game)
      await settle()
      // I have locked and no enemy has: a card at work says that there is no opponent yet.
      pushDraft(game, 'middle', [], 'BAN_PICK', 100)
      await settle(1200)
      expect(game.zed99.remembered).toEqual([[ZED_GAME_ID, 0, null, 'middle', 238]])
      pushDraft(game, 'middle', FIVE)
      await settle(1200)
      expect(game.zed99.remembered.at(-1)).toEqual([ZED_GAME_ID, 41, null, 'middle', 238])
    })

    it('says nothing for the in-game card out of view while both imports are switched off', async () => {
      const game = open({ zed99: true })
      zedClient(game)
      await settle()
      putAway(game)
      await settle()
      pushDraft(game, 'middle', [], 'BAN_PICK', 100)
      await settle(1200)
      expect(game.zed99.remembered).toEqual([])
    })

    it('loads its own role statistics out of view when the lane-opponent widget is not there', async () => {
      const game = open({ zed99: true, withoutPanel: true })
      const lcu = zedClient(game)
      game.zed99.records[238] = [zedGame(41, 'middle')]
      game.opggStore.frontendSettings.autoZed99Runes = true
      await settle()
      putAway(game)
      await settle()
      const statistics = () =>
        game.shards.call.mock.calls.filter(([, method]) => method === 'counterIntel/rolePriors')
      expect(game.widgetCreated).toBe(false)
      expect(statistics()).toHaveLength(0)
      pushDraft(game, 'middle', FIVE, 'BAN_PICK', 100)
      await settle(1200)
      expect(statistics().length).toBeGreaterThan(0)
      expect(game.zed99.card.target.value).toEqual({ id: 41, reason: 'predicted' })
      expect(game.zed99.card.display.value.report).toEqual({ runes: 'applied' })
      expect(lcu.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
    })

    it('hands the slots to the general auto-config when the specialist never met the lane opponent', async () => {
      const game = open({ zed99: true })
      const lcu = zedClient(game)
      // His record holds one game, against somebody else.
      game.zed99.records[238] = [zedGame(86, 'middle')]
      game.opggStore.frontendSettings.autoZed99Runes = true
      await settle()
      putAway(game)
      await settle()
      pushDraft(game, 'middle', FIVE, 'BAN_PICK', 100)
      await settle(1200)
      expect(game.zed99.card.display.value.handedBack).toEqual({ runes: 'noSample' })
      expect(lcu.writes).toEqual([])
      expect(game.writes().runes).toBeGreaterThan(0)
    })
  })

  it('ends a preview when the window is put away, so that it cannot go on pausing the import', async () => {
    const game = open({ zed99: true })
    const lcu = zedClient(game)
    game.zed99.records[238] = [zedGame(41, 'middle'), zedGame(89, 'middle')]
    game.opggStore.frontendSettings.autoZed99Runes = true
    await settle()
    pushDraft(game, 'middle', FIVE.slice(0, 4))
    await settle(1200)
    // The user looks at another enemy in the card: the import is paused for as long.
    game.zed99.card.manual.value = 89
    await settle()
    expect(game.zed99.card.target.value).toEqual({ id: 89, reason: 'preview' })
    pushDraft(game, 'middle', FIVE)
    await settle(1200)
    expect(game.zed99.card.display.value.reason).toBe('preview')
    expect(lcu.writes).toEqual([])
    // Putting the window away ends the look, and the import for the lane opponent goes ahead.
    game.windowStore.status = 'minimized'
    await settle(1200)
    expect(game.zed99.card.manual.value).toBe(0)
    expect(game.zed99.card.target.value?.id).toBe(41)
    expect(game.zed99.card.display.value.report).toEqual({ runes: 'applied' })
    expect(lcu.currentPage()).toBe(SPECIALIST_RUNE_PAGE)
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

  it('writes a build that came from a wider population like any other verified matchup', async () => {
    const game = open()
    await settle()
    // Too few games against this opponent in the selected population (Korea, Emerald+): the main
    // process answers with the same rank worldwide on the previous patch.
    const population = { region: 'global', tier: 'emerald_plus', version: '16.17' }
    game.data.widened.set(41, population)
    game.enterRanked([22, 41, 86])
    await settle()

    const [request] = game.shards.call.mock.calls
      .filter(([, method]) => method === 'counterIntel/matchupBuild')
      .map(([, , query]) => query)
    expect(request).toMatchObject({ region: 'kr', tier: 'emerald_plus', widen: true })
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg')
    // What is on screen says whose numbers these are (the wording is checked with the widget);
    // the status line next to that note keeps to the numbers.
    expect(game.widget.matchupPopulation).toEqual(population)
    expect(matchupOverlayPopulation.value).toEqual(population)
    expect(game.widget.displayMatchupStatus).toBe(
      '已切换完整对位构筑 vs 英雄 41（OP.GG · 168 场 · 胜率 48.2% · 7/7 项）'
    )

    // The next opponent is answered by the selected population itself: no label is left behind.
    const assigned = draftSession([22, 41, 86], 101)
    assigned.theirTeam[0].assignedPosition = 'middle'
    game.lcs.champSelect.session = assigned
    await settle()
    expect(game.runePages()).toEqual(['vs 41', 'vs 22'])
    expect(game.widget.matchupPopulation).toBeNull()
    expect(matchupOverlayPopulation.value).toBeNull()
  })

  it('shows a previous-patch build with an item the client no longer has, and writes the general build', async () => {
    const game = open()
    await settle()
    // The build comes from the previous patch, and its last item is gone from the client's
    // current catalogue.
    game.data.widened.set(41, { region: 'global', tier: 'emerald_plus', version: '16.17' })
    delete game.lcs.gameData.items[6694]
    game.enterRanked([22, 41, 86])
    await settle()

    // On screen: the matchup build, labelled, with the reason it is not written.
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    expect(matchupOverlayPopulation.value?.version).toBe('16.17')
    expect(game.widget.matchupIdsUnverified).toBe(true)
    expect(game.widget.displayMatchupStatus).toContain('自动配置暂用通用构筑')
    // In the client: the general build, once; nothing of the unchecked build.
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.client.itemSets[0].uid).not.toContain('-vs41-')
  })

  it('rechecks purchasability when a previous-patch item is present but unavailable in the shop', async () => {
    const game = open()
    await settle()
    game.data.widened.set(41, { region: 'global', tier: 'emerald_plus', version: '16.17' })
    Object.assign(game.lcs.gameData.items[6694], { inStore: false })
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.widget.matchupIdsUnverified).toBe(true)
    expect(game.runePages()).toEqual(['general'])
    expect(game.client.itemSets[0].uid).not.toContain('-vs41-')

    const catalogue = draftCatalogue()
    Object.assign(catalogue.items[6694], { inStore: true })
    game.lcs.gameData.items = catalogue.items
    await settle()
    expect(game.widget.matchupIdsUnverified).toBe(false)
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg')
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
  })

  /** The matchup requests sent so far, as the main process received them. */
  const matchupRequests = (game: World) =>
    game.shards.call.mock.calls
      .filter(([, method]) => method === 'counterIntel/matchupBuild')
      .map(([, , query]) => query)

  /** The client's own runes, items and spells have not reached the window yet. */
  const noCatalogue = () => ({
    items: {},
    perks: {},
    perkstyles: { schemaVersion: 0, styles: {} },
    summonerSpells: {}
  })

  it('writes a previous-patch build once the client’s catalogue arrives after the answer, without asking again', async () => {
    const game = open()
    await settle()
    // League Akari was started a moment ago: the matchup answer is faster than the client's data.
    Object.assign(game.lcs.gameData, noCatalogue())
    game.data.incomplete.add(41)
    game.data.widened.set(41, { region: 'kr', tier: 'emerald_plus', version: '16.17' })
    game.enterRanked([22, 41, 86])
    await settle()

    // Not checked yet: on screen and labelled, not written, and no rune or item is called unknown.
    expect(matchupOverlayPopulation.value?.version).toBe('16.17')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(game.widget.matchupIdsUnverified).toBe(false)
    expect(game.runePages()).toEqual(['general'])
    const asked = matchupRequests(game).length

    // The parts of the catalogue arrive one after another; with the last one the build passes.
    const catalogue = draftCatalogue()
    game.lcs.gameData.items = catalogue.items
    await settle()
    expect(game.runePages()).toEqual(['general'])
    Object.assign(game.lcs.gameData, catalogue)
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(game.widget.matchupIdsUnverified).toBe(false)
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg')
    expect(matchupRequests(game)).toHaveLength(asked)

    // Session pushes and another sync of the same catalogue: nothing is written or asked again.
    // (Both builds take the same two summoner spells, so those were written once.)
    game.enemiesLocked([22, 41, 86])
    await settle()
    Object.assign(game.lcs.gameData, draftCatalogue())
    await settle()
    expect(game.runePages()).toEqual(['general', 'vs 41'])
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 2 })
    expect(matchupRequests(game)).toHaveLength(asked)
  })

  it('keeps a previous-patch build out of the client when the catalogue that arrives lacks one of its items', async () => {
    const game = open()
    await settle()
    Object.assign(game.lcs.gameData, noCatalogue())
    game.data.widened.set(41, { region: 'global', tier: 'emerald_plus', version: '16.17' })
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.widget.matchupIdsUnverified).toBe(false)

    const catalogue = draftCatalogue()
    delete catalogue.items[6694]
    Object.assign(game.lcs.gameData, catalogue)
    await settle()

    // Now it is known: the item is not in the client. Shown with the reason, never written.
    expect(game.widget.matchupIdsUnverified).toBe(true)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('with the widening switch off, a catalogue that arrives late changes nothing', async () => {
    const game = open()
    game.championDataStore.settings.widenMatchupPopulation = false
    await settle()
    Object.assign(game.lcs.gameData, noCatalogue())
    game.data.incomplete.add(41)
    game.data.widened.set(41, { region: 'kr', tier: 'emerald_plus', version: '16.17' })
    game.enterRanked([22, 41, 86])
    await settle()
    const before = { writes: game.writes(), status: game.widget.displayMatchupStatus }
    expect(game.runePages()).toEqual(['general'])

    Object.assign(game.lcs.gameData, draftCatalogue())
    await settle()

    expect(matchupRequests(game)).toHaveLength(1)
    expect(matchupRequests(game)[0]).not.toHaveProperty('widen')
    expect(game.widget.matchupPopulation).toBeNull()
    expect(game.widget.matchupIdsUnverified).toBe(false)
    expect({ writes: game.writes(), status: game.widget.displayMatchupStatus }).toEqual(before)
    expect(game.runePages()).toEqual(['general'])
  })

  it('writes the complete build of another population when the selected one has an incomplete build', async () => {
    const game = open()
    await settle()
    // The usual case while a patch is running: Korea, Emerald+ has runes, boots and core items for
    // this matchup on the selected patch, and all sections on its previous patch.
    const population = { region: 'kr', tier: 'emerald_plus', version: '16.17' }
    game.data.incomplete.add(41)
    game.data.widened.set(41, population)
    game.enterRanked([22, 41, 86])
    await settle()

    expect(matchupRequests(game)).toHaveLength(1)
    expect(matchupRequests(game)[0]).toMatchObject({ region: 'kr', version: '16.18', widen: true })
    // One build, from one population: on screen with its label and reason, and in the client.
    expect(game.widget.matchupPopulation).toEqual(population)
    expect(game.widget.matchupWidenReason).toBe('incomplete')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg')
  })

  it('keeps the selected population’s incomplete build on screen and writes the general build when no other population has a usable one', async () => {
    const game = open()
    await settle()
    game.data.incomplete.add(41)
    game.enterRanked([22, 41, 86])
    await settle()

    // As before there was any widening: three matchup sections shown, the general build written.
    expect(matchupRequests(game)).toHaveLength(1)
    expect(game.widget.matchupPopulation).toBeNull()
    expect(matchupOverlay.value?.runes).toHaveLength(1)
    expect(matchupOverlay.value?.summoner_spells).toEqual([])
    expect(game.widget.displayMatchupStatus).toBe(
      '已切换部分对位构筑（3/7 项） vs 英雄 41（OP.GG · 83 场 · 胜率 45.8% · 3/7 项） · 自动配置暂用通用构筑'
    )
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.client.itemSets[0].uid).not.toContain('-vs41-')
  })

  it('with the widening switch off, asks for the selected population only and writes what it did before', async () => {
    const game = open()
    game.championDataStore.settings.widenMatchupPopulation = false
    await settle()
    // Another population would have a usable build for both opponents; nobody asks for it.
    const elsewhere = { region: 'kr', tier: 'emerald_plus', version: '16.17' }
    game.data.incomplete.add(41)
    game.data.widened.set(41, elsewhere)
    game.data.widened.set(22, elsewhere)
    game.enterRanked([22, 41, 86])
    await settle()

    expect(matchupRequests(game)).toHaveLength(1)
    expect(matchupRequests(game)[0]).not.toHaveProperty('widen')
    expect(game.widget.matchupPopulation).toBeNull()
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })

    // A matchup the selected population refuses stays the general build as well.
    const assigned = draftSession([22, 41, 86], 101)
    assigned.theirTeam[0].assignedPosition = 'middle'
    game.lcs.champSelect.session = assigned
    await settle()
    expect(
      matchupRequests(game).map((query) => [query.opponentChampionId, 'widen' in query])
    ).toEqual([
      [41, false],
      [22, false]
    ])
    expect(game.widget.displayMatchupStatus).toBe('该对位样本不足，显示通用构筑')
    expect(game.runePages()).toEqual(['general'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it('switching the widening off during a champion select puts the general build back, once', async () => {
    const game = open()
    await settle()
    game.data.incomplete.add(41)
    game.data.widened.set(41, { region: 'kr', tier: 'emerald_plus', version: '16.17' })
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.runePages()).toEqual(['vs 41'])

    game.widget.setWidenOn(false)
    await settle()

    expect(game.shards.setWidenMatchupPopulation).toHaveBeenCalledWith(false)
    expect(matchupRequests(game).map((query) => 'widen' in query)).toEqual([true, false])
    expect(game.widget.matchupPopulation).toBeNull()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    // The rune page and the item set of the general build replace the matchup ones (both builds
    // take the same two summoner spells, so those are left as they are).
    expect(game.runePages()).toEqual(['vs 41', 'general'])
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 2 })
    expect(game.client.itemSets[0].uid).not.toContain('-vs41-')

    // Nothing further is written while the switch stays where it is.
    game.enemiesLocked([22, 41, 86])
    await settle()
    expect(game.writes()).toEqual({ runes: 2, spells: 1, items: 2 })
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

describe('requests for champion data while my champion changes', () => {
  it('asks for one page per champion in a ranked champion select, not for the lists again', async () => {
    const game = open()
    await settle()
    // Opening the window loaded the patch list and the list of all champions.
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [] })

    // Same mode, same lane, same filters as the lists on screen: only my champion's page is new.
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })

    // A trade and a trade back.
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    game.lcs.champSelect.session.myTeam[0].championId = MY_CHAMPION
    await settle()
    expect(game.loads()).toEqual({
      patchLists: 1,
      championLists: 1,
      pages: [MY_CHAMPION, OTHER_CHAMPION, MY_CHAMPION]
    })
    // The window still followed each change: the last rune page is my champion's again.
    expect(game.context.champion.value?.data.summary.id).toBe(MY_CHAMPION)
    expect(game.client.pages.at(-1)!.name).toContain(`英雄 ${MY_CHAMPION}`)
    expect(game.writes().runes).toBe(3)
  })

  it('loads the lists once for a mode without lanes and one page per reroll', async () => {
    const game = open()
    await settle()

    // Another mode has its own patch list and its own list of champions.
    game.enterModeSelect('ARAM', MY_CHAMPION)
    await settle(1200)
    expect(game.loads()).toEqual({ patchLists: 2, championLists: 2, pages: [MY_CHAMPION] })

    for (const championId of [OTHER_CHAMPION, MY_CHAMPION, OTHER_CHAMPION]) {
      game.enterModeSelect('ARAM', championId)
      await settle(1200)
    }
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 2,
      pages: [MY_CHAMPION, OTHER_CHAMPION, MY_CHAMPION, OTHER_CHAMPION]
    })
  })

  it('loads the list of champions again for another lane, and everything on a refresh', async () => {
    const game = open({ dataTabOpen: true })
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })

    // The list is filtered by lane: another lane is another list (the patch list is not).
    game.widget.updateManualLane('top')
    await settle()
    expect(game.context.position.value).toBe('top')
    expect(game.loads()).toEqual({
      patchLists: 1,
      championLists: 2,
      pages: [MY_CHAMPION, MY_CHAMPION]
    })

    await pressRefresh(game)
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 3,
      pages: [MY_CHAMPION, MY_CHAMPION, MY_CHAMPION]
    })
  })

  it('goes back to the list for a champion the list on screen does not have', async () => {
    const game = open({ dataTabOpen: true })
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    const written = game.writes()

    // A trade for a champion without data in this lane's list: no page to ask for, and one
    // missing page must not turn the whole view into "data unavailable".
    game.lcs.champSelect.session.myTeam[0].championId = 999
    await settle()
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })
    expect(game.context.currentTab.value).toBe('champions')
    expect(game.context.champion.value).toBeNull()
    expect(game.context.isDataUnavailable.value).toBe(false)
    expect(game.writes()).toEqual(written)

    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.context.currentTab.value).toBe('champion')
    expect(game.context.champion.value?.data.summary.id).toBe(OTHER_CHAMPION)
    expect(game.loads().pages).toEqual([MY_CHAMPION, OTHER_CHAMPION])
  })
})

describe('how old the patch list and the champion list may get', () => {
  const HOURS = 60 * 60_000

  it('does not apply last game’s page during the debounce when I lock the same champion again', async () => {
    const game = open()
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    game.leaveChampSelect()
    await settle()
    game.data.patches = ['16.19', '16.18']
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    game.enterRanked([], 202)
    await vi.advanceTimersByTimeAsync(300)
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    await settle()
    expect(game.writes()).toEqual({ runes: 2, spells: 2, items: 2 })
    expect(game.client.itemSets[0].uid).toContain('-16.19')
  })

  // With automatic showing switched off (or the window never opened) the window stays hidden
  // through whole champion selects: the 10-minute refresh of a shown window never runs.
  it('hidden window: a champion select after a new patch uses the new patch', async () => {
    const game = open()
    game.windowStore.show = false
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    game.leaveChampSelect()
    await settle()
    expect(game.context.version.value).toBe('16.18')
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })

    // The source publishes 16.19; hours pass before the next champion select.
    game.data.patches = ['16.19', '16.18']
    await vi.advanceTimersByTimeAsync(3 * HOURS)
    game.enterRanked([22, 41, 86], 202)
    await settle()

    expect(game.context.version.value).toBe('16.19')
    expect(game.shards.loadDetails.mock.calls.at(-1)![0]).toMatchObject({ patch: '16.19' })
    expect(game.client.itemSets[0].uid).toContain('-16.19')
    // Both lists once for the new champion select, not once per champion.
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 2,
      pages: [MY_CHAMPION, MY_CHAMPION]
    })
  })

  it('hidden window: a champion listed since the last refresh gets its page and its loadout', async () => {
    const game = open()
    game.windowStore.show = false
    // Early in a patch this lane's list does not have the other champion yet.
    game.data.listed = [MY_CHAMPION]
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    game.leaveChampSelect()
    await settle()
    const written = game.writes().runes

    game.data.listed = [MY_CHAMPION, OTHER_CHAMPION]
    await vi.advanceTimersByTimeAsync(3 * HOURS)
    game.enterRanked([22, 41, 86], 202)
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()

    expect(game.context.currentTab.value).toBe('champion')
    expect(game.context.champion.value?.data.summary.id).toBe(OTHER_CHAMPION)
    expect(game.writes().runes).toBe(written + 1)
    expect(game.client.pages.at(-1)!.name).toContain(`英雄 ${OTHER_CHAMPION}`)
  })

  it('hidden window: lists older than ten minutes are loaded again once, also within one champion select', async () => {
    const game = open()
    game.windowStore.show = false
    await settle()
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })

    // A champion select that lasts (a custom game): eleven minutes in, I trade.
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 2,
      pages: [MY_CHAMPION, OTHER_CHAMPION]
    })

    game.lcs.champSelect.session.myTeam[0].championId = MY_CHAMPION
    await settle()
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 2,
      pages: [MY_CHAMPION, OTHER_CHAMPION, MY_CHAMPION]
    })
  })

  it('shown window: every champion select starts from lists loaded within the last minute', async () => {
    const game = open()
    await settle()
    // Five minutes after the last refresh: too young for the timed refresh, too old to start a
    // champion select with.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    game.enterRanked([22, 41, 86])
    await settle()
    expect(game.loads()).toEqual({ patchLists: 2, championLists: 2, pages: [MY_CHAMPION] })

    // Within that champion select nothing is loaded again but the pages.
    game.lcs.champSelect.session.myTeam[0].championId = OTHER_CHAMPION
    await settle()
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 2,
      pages: [MY_CHAMPION, OTHER_CHAMPION]
    })

    // A dodge and the next champion select seconds later: the lists are still fresh.
    game.leaveChampSelect()
    await settle()
    game.enterRanked([22, 41, 86], 202)
    await settle()
    expect(game.loads()).toEqual({
      patchLists: 2,
      championLists: 2,
      pages: [MY_CHAMPION, OTHER_CHAMPION, MY_CHAMPION]
    })
  })
})

describe('automatic loadout when the champion is swapped in a mode without lanes', () => {
  const THIRD_CHAMPION = 157
  const ONCE = { runes: 1, spells: 1, items: 1 }

  /** The champion whose loadout the stand-in client holds now. */
  const inClient = (game: World) => ({
    runePage: /英雄 (\d+)/.exec(game.client.pages[game.client.currentPageId - 1]?.name ?? '')?.[1],
    itemSet: /^akari1-(\d+)-/.exec(game.client.itemSets[0]?.uid ?? '')?.[1]
  })

  it('writes only the champion I end up with when I swap again before the data arrived', async () => {
    // Each champion page takes longer than the pause between my swaps.
    const game = open({ detailsDelayMs: 800 })
    await settle()
    game.data.listed.push(THIRD_CHAMPION)

    game.enterModeSelect('ARAM', MY_CHAMPION)
    await vi.advanceTimersByTimeAsync(700)
    // A bench swap while the first champion's page is still on its way, then another one.
    game.enterModeSelect('ARAM', OTHER_CHAMPION)
    await vi.advanceTimersByTimeAsync(700)
    game.enterModeSelect('ARAM', THIRD_CHAMPION)
    await settle(1200)

    expect(game.context.champion.value?.data.summary.id).toBe(THIRD_CHAMPION)
    // The pages of the two champions I passed through were asked for and dropped unwritten.
    expect(game.loads().pages).toEqual([MY_CHAMPION, OTHER_CHAMPION, THIRD_CHAMPION])
    expect(game.writes()).toEqual(ONCE)
    expect(inClient(game)).toEqual({
      runePage: String(THIRD_CHAMPION),
      itemSet: String(THIRD_CHAMPION)
    })
  })

  it('follows a swap and a swap back: the client ends up with the champion I hold', async () => {
    const game = open()
    await settle()

    for (const championId of [MY_CHAMPION, OTHER_CHAMPION, MY_CHAMPION]) {
      game.enterModeSelect('ARAM', championId)
      await settle(1200)
      // The client keeps pushing the session; nothing about my champion changed.
      game.enterModeSelect('ARAM', championId)
      await settle()
      expect(inClient(game)).toEqual({ runePage: String(championId), itemSet: String(championId) })
    }
    // Three champions held in turn: three loadouts, none of them written twice.
    expect(game.writes()).toEqual({ runes: 3, spells: 3, items: 3 })
    expect(game.client.spells).toEqual({ spell1Id: 4, spell2Id: 14 })
  })

  it('follows the seat in Mayhem although the pick action still names the first champion', async () => {
    const game = open()
    await settle()
    const enter = (championId: number) => {
      game.enterModeSelect('KIWI', championId)
      // The card I picked at the start stays in the session as a completed pick.
      game.lcs.champSelect.session.actions = [
        [{ id: 1, actorCellId: 0, type: 'pick', completed: true, championId: MY_CHAMPION }]
      ]
    }

    enter(MY_CHAMPION)
    await settle(1200)
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 1 })

    enter(OTHER_CHAMPION)
    await settle(1200)
    expect(game.context.champion.value?.data.summary.id).toBe(OTHER_CHAMPION)
    expect(game.writes()).toEqual({ runes: 0, spells: 0, items: 2 })
    expect(inClient(game).itemSet).toBe(String(OTHER_CHAMPION))
  })

  it('writes nothing for a swap that is overtaken by the end of champion select', async () => {
    const game = open()
    await settle()
    game.enterModeSelect('ARAM', MY_CHAMPION)
    await settle(1200)
    expect(game.writes()).toEqual(ONCE)

    // The swap lands in the last moment; the game starts before its data is there.
    game.enterModeSelect('ARAM', OTHER_CHAMPION)
    await vi.advanceTimersByTimeAsync(200)
    game.lcs.gameflow.phase = 'GameStart'
    game.lcs.champSelect.session = null
    await settle(1200)
    expect(game.writes()).toEqual(ONCE)
    expect(inClient(game)).toEqual({ runePage: String(MY_CHAMPION), itemSet: String(MY_CHAMPION) })
  })
})

describe('automatic loadout when the window’s page is created during champion select', () => {
  it('ranked, lane opponent already clear: the matchup build without the data tab ever being opened', async () => {
    const game = open({ openedDuring: (client) => client.enterRanked([22, 41, 86]) })
    await settle(1200)
    await settle()

    // The page is on the 选人助手 tab, and the data view exists behind it: its lane-opponent widget
    // found the opponent and asked for the matchup without the user opening the 英雄数据 tab.
    expect(game.workspace).toBe('champ-select')
    expect(game.widgetCreated).toBe(true)
    expect(game.widget.statusText).toContain('推测对位：英雄 41')
    expect(game.context.isLoading.value).toBe(false)
    expect(game.context.champion.value?.data.summary.id).toBe(MY_CHAMPION)
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
    // The opponent is clear from the start, so the general build is not written first.
    expect(game.runePages()).toEqual(['vs 41'])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.client.itemSets[0].uid).toContain('-vs41-opgg')
    // Creating the page loaded the lists once; champion select added my champion's page.
    expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })

    // The client keeps pushing the session, and the user looks at the data tab: nothing more.
    game.enemiesLocked([22, 41, 86])
    await settle()
    game.openDataTab()
    await settle()
    expect(game.workspace).toBe('data')
    expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
  })

  it.each([
    ['fast', LATENCY_MS],
    ['slower than the widget’s debounce', 800]
  ])(
    'ranked, already on the data tab, %s champion data: the matchup build only, once',
    async (_speed, detailsDelayMs) => {
      const game = open({
        dataTabOpen: true,
        detailsDelayMs,
        openedDuring: (client) => client.enterRanked([22, 41, 86])
      })
      await settle(1200)
      await settle()

      expect(game.context.isLoading.value).toBe(false)
      expect(game.requested('counterIntel/matchupBuild')).toEqual([41])
      // The opponent is clear from the start, so the general build is not written first.
      expect(game.runePages()).toEqual(['vs 41'])
      expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
      expect(game.loads()).toEqual({ patchLists: 1, championLists: 1, pages: [MY_CHAMPION] })
    }
  )

  it.each([
    ['behind the 选人助手 tab', false],
    ['on the data tab', true]
  ])('a mode without lanes, %s: each loadout once', async (_where, dataTabOpen) => {
    const game = open({
      dataTabOpen,
      openedDuring: (client) => client.enterModeSelect('ARAM', MY_CHAMPION)
    })
    await settle(1200)
    game.enterModeSelect('ARAM', MY_CHAMPION)
    await settle()

    expect(game.context.mode.value).toBe('aram')
    expect(game.context.isLoading.value).toBe(false)
    expect(game.context.champion.value?.data.summary.id).toBe(MY_CHAMPION)
    expect(game.writes()).toEqual({ runes: 1, spells: 1, items: 1 })
    expect(game.client.itemSets[0].uid).toContain(`akari1-${MY_CHAMPION}-aram-`)
  })
})
