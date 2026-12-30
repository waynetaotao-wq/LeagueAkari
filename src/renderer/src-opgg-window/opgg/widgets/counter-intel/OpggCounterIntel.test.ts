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
  matchupOverlayIdentity,
  matchupOverlayLabel,
  matchupOverlayMeta,
  matchupOverlayPopulation,
  matchupPopulationStatedOnCard
} from '../../matchup-overlay'
import MatchupPopulationNote from './MatchupPopulationNote.vue'
import populationNoteSource from './MatchupPopulationNote.vue?raw'
import OpggCounterIntel from './OpggCounterIntel.vue'
import source from './OpggCounterIntel.vue?raw'
import {
  draftBuild,
  draftCatalogue,
  draftPartialBuild,
  draftPriors,
  draftSession
} from './fixtures'

const mocks = vi.hoisted(() => ({
  store: vi.fn(),
  championDataStore: vi.fn(),
  context: vi.fn(),
  call: vi.fn(),
  sync: vi.fn(),
  pending: vi.fn(),
  lane: vi.fn(),
  overview: vi.fn(),
  action: vi.fn(),
  setWiden: vi.fn(),
  events: {} as Record<string, () => void>
}))
vi.mock('@renderer-shared/shards/league-client/store', () => ({
  useLeagueClientStore: mocks.store
}))
vi.mock('@renderer-shared/shards/champion-data/store', () => ({
  useChampionDataStore: mocks.championDataStore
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
    setWidenMatchupPopulation: mocks.setWiden,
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
vi.mock('i18next-vue', () => {
  // The texts the population note is built from, as the zh-CN locale has them.
  const texts: Record<string, string> = {
    'opgg.filters.regions.kr': '韩国',
    'opgg.filters.regions.global': '全球',
    'opgg.filters.tiers.emerald_plus': '翡翠 +',
    'opgg.matchup.population': '{{region}} · {{tier}}',
    'opgg.matchup.populationOnPatch': '{{region}} · {{tier}} · {{patch}}',
    'opgg.matchup.patch': '{{patch}} 版本',
    'opgg.matchup.widened': '{{selected}} 本版本的该对位样本不足，对位数据取自 {{population}}',
    'opgg.matchup.widenedIncomplete':
      '{{selected}} 本版本的该对位数据不全，对位数据取自 {{population}}',
    'opgg.matchup.widenSwitch':
      '对位数据不够时，自动改用同段位上个版本的完整对位构筑（会标明来源）',
    'opgg.matchup.unchecked':
      '客户端缺少这套构筑中的装备、符文或召唤师技能，已暂停自动应用这套构筑。',
    'opgg.matchup.waitingForClient': '正在等待客户端资料，暂不自动应用这套对位构筑。',
    'opgg.matchup.itemUnavailable': '有装备已下架或不能加入装备方案，暂不自动应用这套构筑。',
    'opgg.matchup.omittedItems': '已略过当前客户端不可用的备选装备组合，首选不变。',
    'opgg.matchup.spellUnavailable':
      '当前模式、分路或账号等级不支持首选召唤师技能，暂不自动应用这套构筑。',
    'opgg.matchup.differentChoices': '{{version}} 的热门{{choices}}与上版不同',
    'opgg.matchup.sameChoices': '{{choices}}与 {{version}} 的热门选择一致',
    'opgg.matchup.topTwo':
      '{{version}} 热门{{choices}}改为{{name}}（选用率 {{rate}}，第二名 {{second}}）',
    'opgg.matchup.choices.runes': '基石与副系组合',
    'opgg.matchup.choices.boots': '鞋子',
    'opgg.matchup.choices.core_items': '核心装顺序'
  }
  const t = (key: string, options: Record<string, unknown> = {}) =>
    (texts[key] ?? String(options.defaultValue ?? key)).replace(
      /\{\{(\w+)\}\}/g,
      (_, name: string) => String(options[name])
    )
  return { useTranslation: () => ({ t }) }
})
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
function useRealTemplate(component: { render?: unknown }, sfc: string, id: string) {
  const { descriptor } = parse(sfc)
  component.render = new Function(
    'Vue',
    transpileModule(
      compile(descriptor.template!.content, {
        mode: 'function',
        prefixIdentifiers: true,
        bindingMetadata: compileScript(descriptor, { id }).bindings
      }).code,
      { compilerOptions: { target: ScriptTarget.ESNext, module: ModuleKind.None } }
    ).outputText
  )(Vue)
}
useRealTemplate(OpggCounterIntel, source, 'counter-intel-test')
useRealTemplate(MatchupPopulationNote, populationNoteSource, 'population-note-test')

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
  priors: RolePriors = draftPriors,
  /** `widen`: the stored switch for using another population when the matchup data falls short. */
  saved: { widen: boolean } = { widen: true }
) {
  vi.useFakeTimers()
  const state = reactive({
    champSelect: {
      session: (Array.isArray(draft) ? draftSession(draft) : draft) as any,
      currentPickableChampionIds: new Set<number>()
    },
    gameflow: { phase: 'ChampSelect', session: null as any },
    summoner: { me: null as any },
    gameData: draftCatalogue()
  })
  mocks.store.mockReturnValue(state)
  // The champion-data settings as the main process syncs them; a change made here comes back
  // through that sync.
  const championData = reactive({ settings: { widenMatchupPopulation: saved.widen } })
  mocks.championDataStore.mockReturnValue(championData)
  mocks.setWiden.mockImplementation(async (value: boolean) => {
    championData.settings.widenMatchupPopulation = value
  })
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
    changePosition: vi.fn(),
    // The tier list is the tab shown unless a test opens the champion page.
    currentTab: ref('champions')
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
  matchupPopulationStatedOnCard.value = false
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

describe('matchup data from a wider population', () => {
  /**
   * The stand-in main process. The selected population's own answer is not one the automatic
   * loadout can use: no verifiable sample (`refused`), or a verified build of three sections
   * (`incomplete`). Asked to widen, it answers with the complete build of `population` instead.
   */
  function answerFrom(
    population: { region: string; tier: string; version: string },
    reason: 'refused' | 'incomplete' = 'refused'
  ) {
    const normal = mocks.call.getMockImplementation()!
    mocks.call.mockImplementation(async (namespace, method, query) => {
      if (method !== 'counterIntel/matchupBuild') return normal(namespace, method, query)
      if (query.widen) return draftBuild(query, population, reason)
      const own = draftPartialBuild(query)
      return reason === 'incomplete'
        ? own
        : { ...own, targetVerified: false, overlay: null, parsedSections: [], meta: null }
    })
    return normal
  }

  /** What is on screen, with the non-breaking spaces of the population written as plain ones. */
  const shown = (view: { root: HostNode }) => label(view.root).replace(/\u00A0/g, ' ')
  const WIDEN_SWITCH = '对位数据不够时，自动改用同段位上个版本的完整对位构筑（会标明来源）'
  /** The switch for all widening; it sits with the other matchup controls of the open section. */
  const widenSwitch = async (view: { root: HostNode }) => {
    setExpanded(view.root, true)
    await nextTick()
    return nodes(view.root).find(
      (n) => n.type === 'NSwitch' && n.props['aria-label'] === WIDEN_SWITCH
    )!
  }

  it('asks to widen, names the population in the note and keeps the numbers readable', async () => {
    const view = mount([22, 41, 86])
    const population = { region: 'global', tier: 'emerald_plus', version: '16.17' }
    answerFrom(population)
    await settle()

    // The request is still about the selected population; widening is the main process’s job.
    expect(requests('counterIntel/matchupBuild')[0][2]).toMatchObject({
      region: 'kr',
      tier: 'emerald_plus',
      version: '16.18',
      widen: true
    })
    // Collapsed, as the section is by default, the note is on screen and names the population.
    expect(shown(view)).toContain(
      '韩国 · 翡翠 + 本版本的该对位样本不足，对位数据取自 全球 · 翡翠 + · 16.17 版本'
    )
    // The status line next to it does not repeat the population, so the game count and the win
    // rate are not pushed out of the window's width.
    expect(shown(view)).toContain('对位 168 场 · 48.2%')
    // A status text that has no note next to it keeps the population in front of the numbers.
    expect(matchupOverlayLabel.value.replace(/\u00A0/g, ' ')).toBe(
      '全球 · 翡翠 + · 16.17 版本 · 168 场 · 胜率 48.2%'
    )
    // Region, rank and patch are one piece each: a line can break between them, never inside.
    expect(label(view.root)).toContain('全球 · 翡翠\u00A0+ · 16.17\u00A0版本')
    // The champion card reads the same population next to the same win record.
    expect(matchupOverlayPopulation.value).toEqual(population)
    expect(matchupOverlayMeta.value).toMatchObject({ play: 168, win: 81 })
    // The overlay stays bound to the selected filters, and automatic writes may use it.
    expect(matchupOverlayIdentity.value).toMatchObject({
      opponentChampionId: 41,
      region: 'kr',
      tier: 'emerald_plus',
      version: '16.18'
    })
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
  })

  it('leaves the patch out when the wider population is on the selected patch', async () => {
    const view = mount([22, 41, 86])
    answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.18' })
    await settle()

    expect(shown(view)).toContain('对位数据取自 全球 · 翡翠 +')
    expect(shown(view)).toContain('对位 168 场')
    // No patch number anywhere: the population is on the selected patch.
    expect(shown(view)).not.toMatch(/\d+\.\d+ 版本/)
  })

  it('says the data of this patch is incomplete when that is why another population is used', async () => {
    const view = mount([22, 41, 86])
    // The selected population has a verified build for this matchup, but without the sections the
    // automatic loadout needs; its own previous patch has all of them.
    const population = { region: 'kr', tier: 'emerald_plus', version: '16.17' }
    answerFrom(population, 'incomplete')
    await settle()

    expect(shown(view)).toContain(
      '韩国 · 翡翠 + 本版本的该对位数据不全，对位数据取自 韩国 · 翡翠 + · 16.17 版本'
    )
    expect(shown(view)).not.toContain('样本不足')
    // One result from one population: the complete build, its own numbers, and it may be written.
    expect(shown(view)).toContain('对位 168 场 · 48.2%')
    expect(matchupOverlayPopulation.value).toEqual(population)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
  })

  it('with the switch off, asks for the selected population only and shows what it has', async () => {
    const view = mount([22, 41, 86], draftPriors, { widen: false })
    answerFrom({ region: 'kr', tier: 'emerald_plus', version: '16.17' }, 'incomplete')
    await settle()

    // The request is the one from before widening existed: no such key at all.
    const sent = requests('counterIntel/matchupBuild').map(([, , query]) => query)
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toHaveProperty('widen')
    // The selected population's own three sections are shown; the general build gets written.
    expect(shown(view)).toContain('对位仅 3/7 项')
    expect(shown(view)).toContain('自动配置暂用通用构筑')
    expect(shown(view)).not.toContain('对位数据取自')
    expect(matchupOverlayPopulation.value).toBeNull()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    // The switch shows what is stored, with its label next to it.
    expect((await widenSwitch(view)).props.value).toBe(false)
    expect(shown(view)).toContain(WIDEN_SWITCH)
  })

  it('flags changed picks in the collapsed panel, omits Bz overrides, and prioritizes a compatibility issue', async () => {
    const view = mount([22, 41, 86])
    Object.assign(view.state.gameData.perks[8128], { name: '黑暗收割' })
    Object.assign(view.state.gameData.perkstyles.styles[8200], { name: '巫术' })
    const population = { region: 'kr', tier: 'emerald_plus', version: '16.17' }
    const normal = mocks.call.getMockImplementation()!
    mocks.call.mockImplementation(async (namespace, method, query) => {
      if (method === 'counterIntel/matchupBuild')
        return {
          ...draftBuild(query, population, 'incomplete'),
          patchComparison: {
            version: '16.18',
            same: ['boots'],
            changed: [
              { section: 'runes', ids: [8128, 8200], pickRate: 0.3729, runnerUpRate: 0.3591 },
              { section: 'core_items', ids: [3142, 6692], pickRate: 0.2292 }
            ]
          }
        }
      if (method === 'counterIntel/bzGuide') {
        return { found: true, row: { champion: '英雄 41', coreItemIds: [6692, 6694] } }
      }
      return normal(namespace, method, query)
    })
    await settle()
    expect(shown(view)).toContain(
      '16.18 热门基石与副系组合改为黑暗收割 + 巫术（选用率 37.29%，第二名 35.91%）'
    )
    expect(shown(view)).not.toContain('核心装顺序')
    expect(shown(view)).not.toContain('热门选择一致')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    setExpanded(view.root, true)
    await settle()
    expect(shown(view)).toContain('鞋子与 16.18 的热门选择一致')
    const catalogue = draftCatalogue()
    Object.assign(catalogue.items[3158], { inStore: false })
    view.state.gameData.items = catalogue.items
    await settle()
    expect(shown(view)).toContain('有装备已下架或不能加入装备方案')
    expect(shown(view)).not.toContain('热门')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(buildCalls()).toHaveLength(1)
  })

  it('labels a skipped alternative and returns it on resync without changing the recommended first item', async () => {
    const view = mount([22, 41, 86])
    const population = { region: 'kr', tier: 'emerald_plus', version: '16.17' }
    const normal = mocks.call.getMockImplementation()!
    mocks.call.mockImplementation(async (namespace, method, query) => {
      if (method !== 'counterIntel/matchupBuild') return normal(namespace, method, query)
      const result = draftBuild(query, population, 'incomplete')
      result.overlay!.core_items = [
        { ids: [3142], play: 81, win: 42, pick_rate: 0.6 },
        { ids: [6692, 3158], play: 40, win: 27, pick_rate: 0.3 }
      ]
      return result
    })
    delete view.state.gameData.items[6692]
    await settle()
    expect(shown(view)).toContain('已略过当前客户端不可用的备选装备组合，首选不变')
    expect(matchupOverlay.value?.core_items).toEqual([
      { ids: [3142], play: 81, win: 42, pick_rate: 0.6 }
    ])
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    view.state.gameData.items = draftCatalogue().items
    await settle()
    expect(shown(view)).not.toContain('已略过')
    expect(matchupOverlay.value?.core_items).toHaveLength(2)
    expect(buildCalls()).toHaveLength(1)
  })

  // During a champion select the game-flow session does not carry this game's id: the client
  // writes it when the game starts. Until then it is 0 (the first champion select of a client
  // run) or the id of the game before (every later one; the client's own logs, 2026-12-28).
  // The map is this lobby's all the same, so its rules count whichever of the two it is.
  it('rechecks draft map rules whatever game id the game-flow session still carries, and ignores another queue’s map', async () => {
    const view = mount([22, 41, 86])
    view.state.champSelect.session.queueId = 420
    const flow = (gameId: number, queueId = 420) => ({
      gameData: { gameId, queue: { id: queueId, mapId: 11, gameMode: 'CLASSIC' } },
      phase: 'ChampSelect',
      map: { perPositionDisallowedSummonerSpells: { MID: { spells: [14] } } }
    })
    view.state.gameflow.session = flow(0)
    answerFrom({ region: 'kr', tier: 'emerald_plus', version: '16.17' }, 'incomplete')
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(shown(view)).toContain('不支持首选召唤师技能')
    // A session of another queue is not this lobby: its map says nothing here.
    view.state.gameflow.session = flow(0, 440)
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(shown(view)).not.toContain('不支持首选召唤师技能')
    // The champion select that follows a game: still the id of that game.
    view.state.gameflow.session = flow(999)
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(shown(view)).toContain('不支持首选召唤师技能')
    // That only holds while the session itself says champion select: a session of a game in
    // progress that carries another game's id is another game.
    view.state.gameflow.session = { ...flow(999), phase: 'InProgress' }
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    // The game starts and the id becomes this game's.
    view.state.gameflow.session = flow(101)
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(buildCalls()).toHaveLength(1)
    // Nor does it hold once the phase has moved on while the session still says champion
    // select and carries the id of the game before.
    view.state.gameflow.session = flow(999)
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    view.state.gameflow.phase = 'GameStart'
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(shown(view)).not.toContain('不支持首选召唤师技能')
  })

  it('turning the switch off stores the choice and goes back to the selected population’s own data', async () => {
    const view = mount([22, 41, 86])
    answerFrom({ region: 'kr', tier: 'emerald_plus', version: '16.17' }, 'incomplete')
    await settle()
    expect(shown(view)).toContain('对位数据取自 韩国 · 翡翠 + · 16.17 版本')
    expect((await widenSwitch(view)).props.value).toBe(true)

    ;(await widenSwitch(view)).props['onUpdate:value'](false)
    await settle()

    // Stored through the champion-data settings, next to the selected region and rank.
    expect(mocks.setWiden).toHaveBeenCalledWith(false)
    const sent = requests('counterIntel/matchupBuild').map(([, , query]) => query)
    expect(sent).toHaveLength(2)
    expect(sent[1]).not.toHaveProperty('widen')
    // Asked again without forcing: what the main process remembers is good enough.
    expect(sent[1].force).toBeFalsy()
    expect(shown(view)).not.toContain('对位数据取自')
    expect(shown(view)).toContain('已切换部分对位构筑（3/7 项）')
    expect(matchupOverlayPopulation.value).toBeNull()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)

    // And back on: the complete build of the other population returns, labelled.
    expect((await widenSwitch(view)).props.value).toBe(false)
    ;(await widenSwitch(view)).props['onUpdate:value'](true)
    await settle()
    expect(mocks.setWiden).toHaveBeenLastCalledWith(true)
    expect(requests('counterIntel/matchupBuild').at(-1)![2]).toMatchObject({ widen: true })
    expect(shown(view)).toContain('对位数据取自 韩国 · 翡翠 + · 16.17 版本')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
  })

  it('shows a previous-patch build but keeps it from the automatic loadout when the client lacks one of its ids', async () => {
    const view = mount([22, 41, 86])
    // The client's current catalogue no longer has the build's core item.
    delete view.state.gameData.items[3142]
    answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.17' })
    await settle()

    // The build is on screen, labelled; the automatic loadout stays with the general build, and
    // the note (always in view, unlike the end of the one-line status) says why.
    expect(matchupOverlay.value?.core_items).toEqual([expect.objectContaining({ ids: [3142] })])
    expect(shown(view)).toContain('对位数据取自 全球 · 翡翠 + · 16.17 版本')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(shown(view)).toContain(
      '客户端缺少这套构筑中的装备、符文或召唤师技能，已暂停自动应用这套构筑。'
    )
    expect(shown(view)).toContain('对位仅展示 · 自动配置暂用通用构筑')
  })

  // [2026-12-30] Collapsed, the panel no longer repeats the sentence the champion card carries
  // next to the win rate. It may only leave it out while that card really shows it.
  it('leaves the population sentence to the champion card while collapsed, and keeps what only the panel knows', async () => {
    const view = mount([22, 41, 86])
    delete view.state.gameData.items[3142]
    answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.17' })
    await settle()
    const sentence = '对位数据取自 全球 · 翡翠 + · 16.17 版本'
    const warning = '客户端缺少这套构筑中的装备、符文或召唤师技能，已暂停自动应用这套构筑。'
    // The tier list is shown: there is no champion card, so the panel states the population.
    expect(shown(view)).toContain(sentence)

    // The champion page is shown, but its card does not carry the sentence (still loading, or
    // this data does not apply to the page): the panel keeps stating it.
    view.context.currentTab.value = 'champion'
    await settle()
    expect(shown(view)).toContain(sentence)

    // Now the card carries it, next to the numbers it belongs to.
    matchupPopulationStatedOnCard.value = true
    await settle()
    expect(shown(view)).not.toContain(sentence)
    // The build is held back from the automatic loadout; only the panel says so, and why.
    expect(shown(view)).toContain(warning)

    // Back on the tier list the card is out of sight again.
    view.context.currentTab.value = 'champions'
    await settle()
    expect(shown(view)).toContain(sentence)
  })

  it('shows no population note while collapsed when the card states it and nothing else is to be said', async () => {
    const view = mount([22, 41, 86])
    answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.18' })
    await settle()
    expect(shown(view)).toContain('对位数据取自 全球 · 翡翠 +')
    view.context.currentTab.value = 'champion'
    matchupPopulationStatedOnCard.value = true
    await settle()
    expect(shown(view)).not.toContain('对位数据取自')
    expect(shown(view)).not.toContain('样本不足')
    // The build and its numbers stay on the one line.
    expect(shown(view)).toContain('对位 168 场 · 48.2%')
  })

  /** The client's own runes, items and spells have not reached the window yet. */
  const noCatalogue = () => ({
    items: {},
    perks: {},
    perkstyles: { schemaVersion: 0, styles: {} },
    summonerSpells: {}
  })

  it('waits for the client’s catalogue instead of calling runes and items unknown, then hands the build over once', async () => {
    const view = mount([22, 41, 86])
    Object.assign(view.state.gameData, noCatalogue())
    answerFrom({ region: 'kr', tier: 'emerald_plus', version: '16.17' }, 'incomplete')
    await settle()

    // Shown and labelled, not handed to the automatic loadout yet — and nothing untrue is said.
    expect(shown(view)).toContain('对位数据取自 韩国 · 翡翠 + · 16.17 版本')
    expect(shown(view)).toContain('正在等待客户端资料')
    expect(shown(view)).not.toContain('客户端缺少')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    const asked = requests('counterIntel/matchupBuild').length
    mocks.sync.mockClear()

    // The parts of the catalogue arrive one after another: still waiting until all are there.
    view.state.gameData.items = draftCatalogue().items
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(shown(view)).not.toContain('客户端缺少')
    expect(mocks.sync).not.toHaveBeenCalled()

    // All there: the build on screen is checked against it and handed over, once, with no request.
    Object.assign(view.state.gameData, draftCatalogue())
    await settle()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(shown(view)).not.toContain('正在等待客户端资料')
    expect(shown(view)).not.toContain('自动配置暂用通用构筑')
    expect(mocks.sync).toHaveBeenCalledTimes(1)
    expect(requests('counterIntel/matchupBuild')).toHaveLength(asked)

    // The same catalogue synced again changes nothing.
    Object.assign(view.state.gameData, draftCatalogue())
    await settle()
    expect(mocks.sync).toHaveBeenCalledTimes(1)
    expect(requests('counterIntel/matchupBuild')).toHaveLength(asked)
  })

  it('still holds the build back, and says why, when the catalogue that arrives lacks one of its ids', async () => {
    const view = mount([22, 41, 86])
    Object.assign(view.state.gameData, noCatalogue())
    answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.17' })
    await settle()
    expect(shown(view)).not.toContain('客户端缺少')

    const late = draftCatalogue()
    delete late.items[3142]
    Object.assign(view.state.gameData, late)
    await settle()

    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    expect(shown(view)).toContain(
      '客户端缺少这套构筑中的装备、符文或召唤师技能，已暂停自动应用这套构筑。'
    )
    expect(shown(view)).toContain('对位仅展示 · 自动配置暂用通用构筑')
  })

  it('does not check a build of the selected patch against the catalogue', async () => {
    const view = mount([22, 41, 86])
    delete view.state.gameData.items[3142]
    answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.18' })
    await settle()

    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(shown(view)).not.toContain('客户端缺少')
  })

  it('drops the note as soon as the data on screen is the selected population’s own', async () => {
    const view = mount([22, 41, 86])
    const normal = answerFrom({ region: 'global', tier: 'emerald_plus', version: '16.17' })
    await settle()
    expect(label(view.root)).toContain('对位数据取自')

    // The client assigns another lane opponent, and the selected population has enough games.
    mocks.call.mockImplementation(normal)
    const assigned = draftSession([22, 41, 86])
    assigned.theirTeam[0].assignedPosition = 'middle'
    view.state.champSelect.session = assigned
    await settle()
    expect(matchupOverlayIdentity.value?.opponentChampionId).toBe(22)
    expect(label(view.root)).not.toContain('对位数据取自')
    expect(label(view.root)).toContain('对位 10 场 · 50.0%')
    expect(matchupOverlayPopulation.value).toBeNull()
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
