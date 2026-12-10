import type { RolePriors } from '@shared/types/counter-intel'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { createRenderer, nextTick, reactive, ref, ssrContextKey } from 'vue'

import {
  hasCompleteMatchupLoadout,
  matchupOverlay,
  matchupOverlayIdentity
} from '../../matchup-overlay'
import OpggCounterIntel from './OpggCounterIntel.vue'
import source from './OpggCounterIntel.vue?raw'
import { draftBuild, draftPriors, draftSession } from './fixtures'

const mocks = vi.hoisted(() => ({
  store: vi.fn(),
  context: vi.fn(),
  call: vi.fn(),
  sync: vi.fn(),
  pending: vi.fn(),
  lane: vi.fn(),
  overview: vi.fn(),
  action: vi.fn(),
  events: {} as Record<string, () => void>
}))
vi.mock('@renderer-shared/shards/league-client/store', () => ({
  useLeagueClientStore: mocks.store
}))
vi.mock('../../context', () => ({ useOpgg: mocks.context }))
vi.mock('@renderer-shared/shards', () => ({
  useInstance: () => ({
    call: mocks.call,
    onEventVue: (_namespace: string, event: string, handler: () => void) => {
      mocks.events[event] = handler
      return () => {}
    },
    loadOverview: mocks.overview,
    api: { champSelect: { action: mocks.action } }
  })
}))
vi.mock('@renderer-shared/shards/champion-data', () => ({ ChampionDataRenderer: class {} }))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/ipc', () => ({ AkariIpcRenderer: class {} }))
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
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  return Object.fromEntries(
    ['NButton', 'NIcon', 'NScrollbar', 'NSelect', 'NSpin', 'NSwitch'].map((name) => [
      name,
      defineComponent({
        inheritAttrs: false,
        setup:
          (_, { attrs, slots }) =>
          () =>
            h(name, attrs, slots.default?.())
      })
    ])
  )
})

// Mount real setup/watchers and template on a Vue host. IPC is simulated; these tests
// verify draft-to-preview/write eligibility and stale responses, not actual LCU writes or layout.
const { descriptor } = parse(source)
OpggCounterIntel.render = new Function(
  'Vue',
  transpileModule(
    compile(descriptor.template!.content, {
      mode: 'function',
      prefixIdentifiers: true,
      bindingMetadata: compileScript(descriptor, { id: 'counter-intel-test' }).bindings
    }).code,
    { compilerOptions: { target: ScriptTarget.ESNext, module: ModuleKind.None } }
  ).outputText
)(Vue)

interface HostNode {
  type: string
  text: string
  children: HostNode[]
  props: Record<string, any>
  parent?: HostNode
}
const node = (type: string, text = ''): HostNode => ({ type, text, children: [], props: {} })
const renderer = createRenderer<HostNode, HostNode>({
  createElement: (tag) => node(tag),
  createText: (value) => node('text', value),
  createComment: () => node('comment'),
  setText: (target, value) => {
    target.text = value
  },
  setElementText: (target, value) => {
    target.text = value
    target.children = []
  },
  parentNode: (target) => target.parent ?? null,
  nextSibling: (target) => {
    const siblings = target.parent?.children ?? []
    return siblings[siblings.indexOf(target) + 1] ?? null
  },
  insert: (target, parent, anchor) => {
    if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1)
    target.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    if (index < 0) parent.children.push(target)
    else parent.children.splice(index, 0, target)
  },
  remove: (target) => {
    if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1)
  },
  patchProp: (target, key, _previous, value) => {
    target.props[key] = value
  }
})
const nodes = (root: HostNode): HostNode[] => [root, ...root.children.flatMap(nodes)]
const label = (root: HostNode): string => root.text + root.children.map(label).join('')
let app: ReturnType<typeof renderer.createApp> | null = null

function mount(
  draft: number[] | ReturnType<typeof draftSession> = [],
  priors: RolePriors = draftPriors
) {
  vi.useFakeTimers()
  const state = reactive({
    champSelect: {
      session: (Array.isArray(draft) ? draftSession(draft) : draft) as any,
      currentPickableChampionIds: new Set<number>()
    },
    gameflow: { phase: 'ChampSelect', session: null as any },
    summoner: { me: null as any }
  })
  mocks.store.mockReturnValue(state)
  const context = {
    region: ref('kr'),
    tier: ref('emerald_plus'),
    championId: ref(238),
    mode: ref('ranked'),
    position: ref('mid'),
    version: ref('16.18'),
    effectiveSource: ref('opgg'),
    syncAutomaticLoadout: mocks.sync,
    setMatchupLoadoutPending: mocks.pending,
    setAutomaticLoadoutLane: mocks.lane,
    windowShown: ref(true),
    changePosition: vi.fn()
  }
  mocks.context.mockReturnValue(context)
  mocks.call.mockImplementation(async (_namespace, method, query) => {
    if (method === 'counterIntel/rolePriors') return priors
    if (method === 'counterIntel/matchupBuild') return draftBuild(query)
    if (method === 'counterIntel/bzGuide') return { found: false }
    if (method === 'counterIntel/get') return { ...query, rows: [], laneKillAvailable: false }
    throw new Error(`Unexpected request ${method}`)
  })
  const root = node('root')
  app = renderer.createApp(OpggCounterIntel)
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount(root)
  return { state, root, context }
}

/** The lane-opponent section is collapsed by default; this flips its 展开 / 收起 switch. */
function setExpanded(root: HostNode, expanded: boolean) {
  nodes(root)
    .find((n) => n.type === 'NSwitch')!
    .props['onUpdate:value'](expanded)
}
function requests(method: string) {
  return mocks.call.mock.calls.filter(([, called]) => called === method)
}

async function settle() {
  await nextTick()
  await vi.advanceTimersByTimeAsync(600)
  await nextTick()
}
function buildCalls() {
  return mocks.call.mock.calls.filter(([, method]) => method === 'counterIntel/matchupBuild')
}

afterEach(() => {
  app?.unmount()
  app = null
  vi.clearAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('progressive draft matchup', () => {
  it('uses LOL.PS lane samples, keeps Bz advice, and never mixes OP.GG matchup statistics into LOL.PS', async () => {
    const view = mount([22, 41, 86])
    await settle()
    const context = mocks.context.mock.results.at(-1)!.value
    const normal = mocks.call.getMockImplementation()!
    mocks.call.mockImplementation((namespace, method, query) =>
      method === 'counterIntel/bzGuide'
        ? Promise.resolve({
            found: true,
            row: {
              champion: '英雄 41',
              stale: false,
              coreItemIds: [6692, 6694],
              summary: 'Bz test advice'
            }
          })
        : normal(namespace, method, query)
    )
    mocks.overview.mockResolvedValue({
      status: 'success',
      data: {
        sections: {
          champions: Object.entries(draftPriors).flatMap(([id, roles]) =>
            Object.entries(roles).map(([position, games]) => ({
              championId: Number(id),
              position,
              performance: { games: Number(games) * 1000 }
            }))
          )
        }
      }
    })
    mocks.call.mockClear()
    context.effectiveSource.value = 'lolps'
    context.region.value = 'na'
    context.tier.value = 'bronze_plat'
    context.version.value = '26.18'
    await settle()
    setExpanded(view.root, true)
    await nextTick()
    expect(mocks.overview).toHaveBeenLastCalledWith({
      source: 'lolps',
      mode: 'ranked',
      region: 'na',
      tier: 'bronze_plat',
      patch: '26.18',
      position: 'all'
    })
    for (const method of [
      'counterIntel/rolePriors',
      'counterIntel/get',
      'counterIntel/matchupBuild'
    ]) {
      expect(mocks.call.mock.calls.map(([, called]) => called)).not.toContain(method)
    }
    expect(mocks.call.mock.calls.some(([, method]) => method === 'counterIntel/bzGuide')).toBe(true)
    expect(label(view.root)).toContain('Bz test advice')
    expect(label(view.root)).toContain('当前数据源未提供')
    expect(matchupOverlayIdentity.value?.source).toBe('lolps')
  })

  it('makes no guess from a pick that hardly ever plays my lane, previews a plausible candidate, and reevaluates the same candidate without refetching', async () => {
    const view = mount()
    await settle()
    expect(buildCalls()).toHaveLength(0)
    // A bot laner with a 1% mid tendency is not a lane opponent worth showing or requesting.
    view.state.champSelect.session = draftSession([22])
    await settle()
    expect(label(view.root)).not.toContain('推测')
    expect(label(view.root)).toContain('等待对位确认')
    expect(matchupOverlayIdentity.value).toBeNull()
    for (const method of ['matchupBuild', 'get', 'bzGuide']) {
      expect(requests(`counterIntel/${method}`)).toHaveLength(0)
    }
    expect(mocks.pending).not.toHaveBeenCalledWith(true)

    view.state.champSelect.session = draftSession([22, 41])
    await settle()
    expect(label(view.root)).toContain('初步推测：英雄 41')
    expect(label(view.root)).toContain('敌方已选 2/5')
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    const calls = buildCalls().length
    mocks.sync.mockClear()

    view.state.champSelect.session = draftSession([22, 41, 86])
    await settle()
    expect(label(view.root)).toContain('推测对位：英雄 41')
    expect(label(view.root)).not.toContain('初步推测')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(buildCalls()).toHaveLength(calls)
    expect(mocks.sync).toHaveBeenCalled()

    view.state.champSelect.session = draftSession([22, 41, 86, 64, 89])
    await settle()
    expect(label(view.root)).toContain('敌方已选 5/5')
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    expect(buildCalls()).toHaveLength(calls)
    view.state.champSelect.session = draftSession([22, 41])
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(label(view.root)).toContain('自动配置暂用通用构筑')
  })

  it('honors manual selection, resumes inference on Auto, and prioritizes a client-assigned lane', async () => {
    const view = mount([22, 41])
    await settle()
    nodes(view.root)
      .find((n) => n.type === 'NSwitch')!
      .props['onUpdate:value'](true)
    await nextTick()
    const select = nodes(view.root).find(
      (n) => n.type === 'NSelect' && n.props.options[0]?.value === 0
    )!
    select.props['onUpdate:value'](22)
    await settle()
    view.state.champSelect.session = draftSession([22, 41, 86])
    await settle()
    expect(label(view.root)).toContain('手动指定：英雄 22')
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(22)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    select.props['onUpdate:value'](0)
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    const assigned = draftSession([22, 41, 86])
    assigned.theirTeam[0].assignedPosition = 'middle'
    view.state.champSelect.session = assigned
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(22)
    expect(label(view.root)).toContain('客户端分路')
  })

  it('rejects late builds and Bz results after a new candidate or new draft replaces them', async () => {
    // Champion 22 as a flex pick (30% mid): alone it is a candidate worth a request.
    const view = mount([], { ...draftPriors, 22: { bottom: 0.7, middle: 0.3 } })
    await settle()
    const normal = mocks.call.getMockImplementation()!
    const pending: Array<() => void> = []
    mocks.call.mockImplementation((namespace, method, query) => {
      if (query?.opponentChampionId === 22 && method === 'counterIntel/matchupBuild') {
        return new Promise((resolve) => pending.push(() => resolve(draftBuild(query))))
      }
      if (query?.opponentChampionId === 22 && method === 'counterIntel/bzGuide') {
        return new Promise((resolve) =>
          pending.push(() => resolve({ found: true, row: { champion: 'OLD BZ' } }))
        )
      }
      return normal(namespace, method, query)
    })
    view.state.champSelect.session = draftSession([22])
    await settle()
    expect(pending).toHaveLength(2)
    view.state.champSelect.session = draftSession([22, 41])
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    for (const resolve of pending.splice(0)) resolve()
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    expect(label(view.root)).not.toContain('OLD BZ')
    view.state.champSelect.session = draftSession([22])
    await settle()
    view.state.champSelect.session = draftSession([41], 202)
    await settle()
    for (const resolve of pending) resolve()
    await settle()
    expect(matchupOverlayIdentity.value).toMatchObject({ gameId: 202, opponentChampionId: 41 })
    expect(label(view.root)).not.toContain('OLD BZ')
  })
})

describe('requests and status', () => {
  const pick = (id: number, actorCellId: number, completed: boolean, championId = 0) => ({
    id,
    actorCellId,
    type: 'pick',
    completed,
    championId
  })

  it('always requests an opponent the user chose by hand, however unlikely in the lane', async () => {
    // A locked support: about 0.2% to be the mid laner, so no automatic guess.
    const view = mount([89])
    await settle()
    expect(label(view.root)).not.toContain('推测')
    expect(requests('counterIntel/matchupBuild')).toHaveLength(0)

    setExpanded(view.root, true)
    await nextTick()
    nodes(view.root)
      .find((n) => n.type === 'NSelect' && n.props.options[0]?.value === 0)!
      .props['onUpdate:value'](89)
    await settle()
    expect(label(view.root)).toContain('手动指定：英雄 89')
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(89)
    for (const method of ['matchupBuild', 'get', 'bzGuide']) {
      expect(requests(`counterIntel/${method}`)).toHaveLength(1)
    }
  })

  it('loads the counter table only while the section is expanded', async () => {
    const view = mount([22, 41, 86])
    await settle()
    // Collapsed (the default): the matchup build is requested, the table behind the fold is not.
    expect(requests('counterIntel/matchupBuild')).toHaveLength(1)
    expect(requests('counterIntel/get')).toHaveLength(0)

    setExpanded(view.root, true)
    await settle()
    expect(requests('counterIntel/get')).toHaveLength(1)
    expect(requests('counterIntel/get')[0][2]).toMatchObject({ championId: 41, position: 'middle' })

    // Collapsed again, the opponent changes: still no table request until it is opened.
    setExpanded(view.root, false)
    const assigned = draftSession([22, 41, 86])
    assigned.theirTeam[0].assignedPosition = 'middle'
    view.state.champSelect.session = assigned
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(22)
    expect(requests('counterIntel/get')).toHaveLength(1)
    setExpanded(view.root, true)
    await settle()
    expect(requests('counterIntel/get')).toHaveLength(2)
  })

  it('reports an unverified sample as too small, and only a real failure as a failure', async () => {
    const view = mount([22, 41, 86])
    const normal = mocks.call.getMockImplementation()!
    const answer = (build: (query: any) => unknown) =>
      mocks.call.mockImplementation((namespace, method, query) =>
        method === 'counterIntel/matchupBuild'
          ? Promise.resolve().then(() => build(query))
          : normal(namespace, method, query)
      )
    const unverified = (query: any) => ({
      ...draftBuild(query),
      targetVerified: false,
      overlay: null,
      parsedSections: [],
      meta: null
    })

    // The main process answered for this very matchup but could not verify the sample.
    answer(unverified)
    await settle()
    expect(label(view.root)).toContain('该对位样本不足，显示通用构筑')
    expect(label(view.root)).not.toContain('获取失败')
    expect(matchupOverlay.value).toBeNull()

    // An answer for another matchup is a failure, and so is a request that throws.
    answer((query) => ({ ...unverified(query), opponentChampionId: 86 }))
    view.state.champSelect.session = draftSession([22, 41, 86], 202)
    await settle()
    expect(label(view.root)).toContain('对位数据获取失败：OP.GG 对位响应身份校验未通过')
    answer(() => {
      throw new Error('request timed out')
    })
    view.state.champSelect.session = draftSession([22, 41, 86], 303)
    await settle()
    expect(label(view.root)).toContain('对位数据获取失败：request timed out')
    expect(matchupOverlay.value).toBeNull()
  })

  it('keeps the counter tables on screen while the note of a one-click hover is shown', async () => {
    const session = draftSession([22, 41, 86])
    // The three enemies have locked in; my own pick is still open.
    session.actions = [
      [pick(1, 5, true, 22), pick(2, 6, true, 41), pick(3, 7, true, 86)],
      [pick(9, 0, false)]
    ]
    const view = mount(session)
    view.state.champSelect.currentPickableChampionIds = new Set([103])
    const normal = mocks.call.getMockImplementation()!
    mocks.call.mockImplementation(async (namespace, method, query) =>
      method === 'counterIntel/get'
        ? {
            ...query,
            updatedAt: new Date().toISOString(),
            laneKillAvailable: true,
            rows: [
              {
                championId: 103,
                games: 120,
                myWinRate: 0.54,
                laneKillRate: 0.4,
                enemyLaneKillRate: 0.3
              }
            ]
          }
        : normal(namespace, method, query)
    )
    await settle()
    setExpanded(view.root, true)
    await settle()
    expect(label(view.root)).toContain('对局胜率 · 对位场次')

    nodes(view.root)
      .find((n) => n.type === 'NButton' && label(n).includes('选'))!
      .props.onClick()
    await settle()
    expect(mocks.action).toHaveBeenCalledWith(9, { championId: 103, completed: false })
    expect(label(view.root)).toContain('已选择 英雄 103（未锁定，请自行确认）')
    expect(label(view.root)).toContain('对局胜率 · 对位场次')
    expect(label(view.root)).toContain('120场')
  })

  it('counts an enemy champion as picked only when that seat’s pick is completed', async () => {
    // The enemy on seat 5 is showing champion 41 during their turn; nothing is locked yet.
    const hovering = draftSession([41])
    hovering.actions = [[pick(1, 5, false, 41)]]
    const view = mount(hovering)
    await settle()
    expect(label(view.root)).not.toContain('英雄 41')
    expect(requests('counterIntel/matchupBuild')).toHaveLength(0)

    const locked = draftSession([41])
    locked.actions = [[pick(1, 5, true, 41)]]
    view.state.champSelect.session = locked
    await settle()
    expect(label(view.root)).toContain('初步推测：英雄 41')
    expect(label(view.root)).toContain('敌方已选 1/5')
    expect(requests('counterIntel/matchupBuild')).toHaveLength(1)

    // A session that lists no pick turns for the enemy seats: the champion on the seat counts.
    const withoutEnemyTurns = draftSession([22, 41, 86], 202)
    withoutEnemyTurns.actions = [[pick(9, 0, false)]]
    view.state.champSelect.session = withoutEnemyTurns
    await settle()
    expect(label(view.root)).toContain('敌方已选 3/5')
    expect(matchupOverlayIdentity.value).toMatchObject({ gameId: 202, opponentChampionId: 41 })
  })

  it('leaves a hidden window alone and catches up once when it is shown again', async () => {
    const view = mount([22, 41, 86])
    const normal = mocks.call.getMockImplementation()!
    // A Bz record that could not be refreshed is retried by the one-minute check.
    mocks.call.mockImplementation(async (namespace, method, query) =>
      method === 'counterIntel/bzGuide'
        ? { found: true, row: { champion: '英雄 41', stale: true, fetchedAt: Date.now() } }
        : normal(namespace, method, query)
    )
    await settle()
    expect(requests('counterIntel/matchupBuild')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests('counterIntel/matchupBuild')).toHaveLength(2)

    view.context.windowShown.value = false
    await nextTick()
    mocks.events['bz-guide-updated']()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(requests('counterIntel/matchupBuild')).toHaveLength(2)

    view.context.windowShown.value = true
    await settle()
    expect(requests('counterIntel/matchupBuild')).toHaveLength(3)
  })
})

describe('in-game validation', () => {
  it('finds the enemy team by my own identity, also when both teams hold my champion', async () => {
    const view = mount([22, 41, 86])
    view.state.summoner.me = { puuid: 'local-player' }
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)

    view.state.gameflow.session = {
      gameData: {
        gameId: 101,
        teamOne: [
          { puuid: 'enemy-top', championId: 238, selectedPosition: 'TOP' },
          { puuid: 'enemy-mid', championId: 41, selectedPosition: 'MIDDLE' }
        ],
        teamTwo: [
          { puuid: 'local-player', championId: 238, selectedPosition: 'MIDDLE' },
          { puuid: 'ally-top', championId: 86, selectedPosition: 'TOP' }
        ]
      }
    }
    view.state.gameflow.phase = 'InProgress'
    view.state.champSelect.session = null
    await settle()
    expect(label(view.root)).toContain('已确认真实对位 vs 英雄 41')
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(41)
    // My own team was never read as the enemy: no build against my own champion was requested.
    expect(
      requests('counterIntel/matchupBuild').map(([, , query]) => query.opponentChampionId)
    ).toEqual([41])
  })
})
