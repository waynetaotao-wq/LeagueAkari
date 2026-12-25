import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import { useMainWindowStore } from '@renderer-shared/shards/window-manager/store'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { createRenderer, h, nextTick, ref, ssrContextKey } from 'vue'

import PlayerLiveGame from './PlayerLiveGame.vue'
import source from './PlayerLiveGame.vue?raw'

// Same harness as the review studio tests: the node environment imports an SSR SFC, so the
// template is recompiled for a plain host renderer while the real setup keeps running.
const { descriptor } = parse(source)
PlayerLiveGame.render = new Function(
  'Vue',
  compile(descriptor.template!.content, {
    mode: 'function',
    prefixIdentifiers: true,
    bindingMetadata: compileScript(descriptor, { id: 'player-live-game-test' }).bindings
  }).code
)(Vue)

/** The player tab the card sits in, and the shards it asks. */
const page = vi.hoisted(() => ({
  tab: null as unknown,
  instances: new Map<unknown, unknown>()
}))
vi.mock('../../context', () => ({ usePlayerTab: () => page.tab }))
vi.mock('@renderer-shared/shards', () => ({
  useInstance: (constructor: unknown) => page.instances.get(constructor)
}))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/sgp', () => ({ SgpRenderer: class {} }))
vi.mock('i18next-vue', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('naive-ui', () => ({
  useMessage: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() })
}))
vi.mock('./LiveGameCard.vue', () => ({ default: { render: () => null } }))

const POLL_MS = 30_000
const SERVER = 'TEST'
const cleanups: Array<() => void> = []

interface HostNode {
  children: HostNode[]
  parent?: HostNode
}
const node = (): HostNode => ({ children: [] })
const renderer = createRenderer<HostNode, HostNode>({
  createElement: node,
  createText: node,
  createComment: node,
  setText: () => undefined,
  setElementText: () => undefined,
  parentNode: (target) => target.parent ?? null,
  nextSibling: (target) => {
    const siblings = target.parent?.children ?? []
    return siblings[siblings.indexOf(target) + 1] ?? null
  },
  insert: (target, parent) => {
    target.parent = parent
    parent.children.push(target)
  },
  remove: (target) => {
    target.parent?.children.splice(target.parent.children.indexOf(target), 1)
  },
  patchProp: () => undefined
})

/** Opens a player's page with the card on it, in a connected app whose main window is showing. */
async function openPage() {
  const tab = {
    puuid: ref('someone'),
    sgpServerId: ref(SERVER),
    isCrossRegion: ref(false),
    isCurrentTab: ref(true),
    isSelfTab: ref(false)
  }
  page.tab = tab
  /** Asks the server whether this player is in a game: the request the card repeats. */
  const askServer = vi.fn(async () => ({ data: { game: null } }))
  page.instances.set(SgpRenderer, { api: { gsm: { getByPuuid: askServer } } })
  page.instances.set(LeagueClientRenderer, {
    api: {
      chat: { getFriends: vi.fn(async () => ({ data: [] })) },
      spectator: { launchSpectator: vi.fn() }
    }
  })

  useLeagueClientStore().connectionState = 'connected'
  const sgp = useSgpStore()
  sgp.isTokenReady = true
  sgp.leagueServers = {
    updatedAt: '',
    serverNames: {},
    servers: { [SERVER]: { matchHistory: '', common: 'https://example.test', isTencent: false } }
  }
  const mainWindow = useMainWindowStore()
  mainWindow.show = true
  mainWindow.status = 'normal'

  const app = renderer.createApp(() => h(PlayerLiveGame))
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount(node())
  cleanups.push(() => app.unmount())
  await vi.advanceTimersByTimeAsync(0)

  /** Changes something about the page or the window and lets the card react. */
  const change = async (apply: () => void) => {
    apply()
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
  }
  return { askServer, change, mainWindow, tab }
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
})
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  page.instances.clear()
  vi.useRealTimers()
})

describe('checking whether the player is in a game', () => {
  it('asks once when the page opens and again every 30 seconds while it is on screen', async () => {
    const { askServer } = await openPage()
    expect(askServer).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(askServer).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(askServer).toHaveBeenCalledTimes(4)
  })

  it.each([
    [
      'hidden to the tray',
      (mainWindow: ReturnType<typeof useMainWindowStore>) => (mainWindow.show = false)
    ],
    [
      'minimized',
      (mainWindow: ReturnType<typeof useMainWindowStore>) => (mainWindow.status = 'minimized')
    ]
  ])(
    'stops asking while the main window is %s, and asks once when it is back',
    async (_name, hide) => {
      const { askServer, change, mainWindow } = await openPage()
      expect(askServer).toHaveBeenCalledTimes(1)

      await change(() => hide(mainWindow))
      await vi.advanceTimersByTimeAsync(POLL_MS * 10)
      expect(askServer).toHaveBeenCalledTimes(1)

      await change(() => {
        mainWindow.show = true
        mainWindow.status = 'normal'
      })
      // Caught up at once, not half a minute later; then the usual rhythm again.
      expect(askServer).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(POLL_MS)
      expect(askServer).toHaveBeenCalledTimes(3)
    }
  )

  it('stops asking while another tab is in front, and asks once when this one is back', async () => {
    const { askServer, change, tab } = await openPage()

    await change(() => (tab.isCurrentTab.value = false))
    await vi.advanceTimersByTimeAsync(POLL_MS * 10)
    expect(askServer).toHaveBeenCalledTimes(1)

    await change(() => (tab.isCurrentTab.value = true))
    expect(askServer).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(askServer).toHaveBeenCalledTimes(3)
  })

  it('does not ask at all for a page opened while the main window is hidden', async () => {
    const { askServer, change, mainWindow } = await openPage()
    await change(() => (mainWindow.show = false))
    askServer.mockClear()

    await change(() => ((page.tab as { puuid: { value: string } }).puuid.value = 'someone-else'))
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)

    expect(askServer).not.toHaveBeenCalled()
  })
})
