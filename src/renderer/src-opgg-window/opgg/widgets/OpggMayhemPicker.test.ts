import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, h, nextTick, reactive, shallowRef, ssrContextKey } from 'vue'

import OpggMayhemPicker from './OpggMayhemPicker.vue'

const mocks = vi.hoisted(() => ({ store: vi.fn(), context: vi.fn(), call: vi.fn() }))
vi.mock('@renderer-shared/shards/league-client/store', () => ({
  useLeagueClientStore: mocks.store
}))
vi.mock('../context', () => ({ useOpgg: mocks.context }))
vi.mock('@renderer-shared/shards', () => ({
  useInstance: () => ({ call: mocks.call, api: { champSelect: { benchSwap: vi.fn() } } })
}))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/ipc', () => ({ AkariIpcRenderer: class {} }))
vi.mock('@renderer-shared/providers/akari-resource', () => ({
  useAkariResourceProvider: () => ({ champions: { name: (id: number) => `英雄 ${id}` } })
}))
vi.mock('@renderer-shared/components/widgets/ChampionIcon.vue', () => ({
  default: { render: () => null }
}))
vi.mock('@renderer-shared/components/widgets/AugmentDisplay.vue', () => ({
  default: { render: () => null }
}))
vi.mock('naive-ui', () => ({ NButton: { render: () => null } }))

// The scoring is what is checked here, through the widget's own state; the template is not.
;(OpggMayhemPicker as any).render = () => null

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
let app: ReturnType<typeof renderer.createApp> | null = null

const HELD = 238
const ON_BENCH = 103

function mount() {
  const state = reactive({
    champSelect: {
      currentChampion: HELD,
      session: { benchChampions: [{ championId: ON_BENCH }], myTeam: [{ championId: HELD }] }
    },
    gameflow: { phase: 'ChampSelect' },
    summoner: { me: { puuid: 'first-account' } as { puuid: string } | null }
  })
  mocks.store.mockReturnValue(state)
  const rate = (championId: number) => ({
    championId,
    performance: { winRate: 0.5, pickRate: 0.1 }
  })
  mocks.context.mockReturnValue({
    // The Mayhem overview of the one source that has champion combinations.
    overview: shallowRef({
      sections: {
        champions: [rate(HELD), rate(ON_BENCH)],
        synergies: [{ championIds: [HELD, 22], performance: { winRate: 0.53, pickRate: 0.04 } }]
      }
    })
  })
  let instance: any = null
  app = renderer.createApp({
    render: () => h(OpggMayhemPicker as any, { ref: (el: any) => (instance = el) })
  })
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount({})
  /** The personal correction the widget applies to a champion ("熟" above zero). */
  const masteryCorrection = (championId: number): number =>
    instance.$.setupState.advices.find((advice: any) => advice.championId === championId).masteryAdj
  return { state, masteryCorrection }
}

async function settle() {
  for (let tick = 0; tick < 10; tick++) await nextTick()
}

afterEach(() => {
  app?.unmount()
  app = null
  vi.clearAllMocks()
})

describe('Mayhem pick helper', () => {
  it('scores with the mastery of the account that is signed in now', async () => {
    let answerFirstAccount!: (masteries: Record<number, number>) => void
    mocks.call
      .mockReturnValueOnce(new Promise((resolve) => (answerFirstAccount = resolve)))
      .mockResolvedValue({ [ON_BENCH]: 250_000 })
    const view = mount()
    await settle()
    expect(mocks.call).toHaveBeenCalledTimes(1)

    // Another account signs in before the first account's masteries arrived.
    view.state.summoner.me = { puuid: 'second-account' }
    await settle()
    expect(mocks.call).toHaveBeenCalledTimes(2)
    expect(view.masteryCorrection(ON_BENCH)).toBeGreaterThan(0)
    expect(view.masteryCorrection(HELD)).toBe(0)

    // The late answer belongs to the first account and must not come back into the scores.
    answerFirstAccount({ [HELD]: 250_000 })
    await settle()
    expect(view.masteryCorrection(HELD)).toBe(0)
    expect(view.masteryCorrection(ON_BENCH)).toBeGreaterThan(0)
  })

  it('forgets a loaded mastery table when the account changes', async () => {
    mocks.call.mockResolvedValueOnce({ [HELD]: 250_000 }).mockResolvedValue({})
    const view = mount()
    await settle()
    expect(view.masteryCorrection(HELD)).toBeGreaterThan(0)

    view.state.summoner.me = null
    await settle()
    view.state.summoner.me = { puuid: 'second-account' }
    await settle()
    expect(view.masteryCorrection(HELD)).toBe(0)
  })
})
