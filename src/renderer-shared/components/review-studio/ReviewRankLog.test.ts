import type { RankLogEntryDto } from '@shared/shards/rank-log'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { type Component, createRenderer, h, nextTick, ssrContextKey } from 'vue'

import ReviewRankLog from './ReviewRankLog.vue'
import rankLogSource from './ReviewRankLog.vue?raw'

// Same harness as the timeline test: the node environment imports an SSR SFC, so the template is
// recompiled for a plain host renderer while the real setup keeps running. Host nodes only carry
// text, which is all these tests look at.
const { descriptor } = parse(rankLogSource)
const bindings = compileScript(descriptor, { id: 'review-rank-log-test' }).bindings
ReviewRankLog.render = new Function(
  'Vue',
  compile(descriptor.template!.content, {
    mode: 'function',
    prefixIdentifiers: true,
    bindingMetadata: bindings
  }).code
)(Vue)

const log = vi.hoisted(() => ({ entries: [] as unknown[] }))
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  const result: Record<string, Component | (() => unknown)> = {}
  for (const name of [
    'NAlert',
    'NButton',
    'NCard',
    'NEmpty',
    'NRadioButton',
    'NRadioGroup',
    'NSwitch',
    'NTag',
    'NText'
  ]) {
    result[name] = defineComponent({
      inheritAttrs: false,
      setup:
        (_, { attrs, slots }) =>
        () =>
          h(name, attrs, slots.default?.())
    })
  }
  result.useThemeVars = () => ({ value: {} })
  return result
})
vi.mock('vue-chartjs', () => ({ Line: { render: () => null } }))
vi.mock('chart.js', () => ({
  Chart: { register: () => undefined },
  LineElement: {},
  LinearScale: {},
  PointElement: {},
  Tooltip: {}
}))
vi.mock('i18next-vue', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer-shared/providers/akari-resource', () => ({
  useAkariResourceProvider: () => ({ champions: { name: (id: number) => `英雄 ${id}` } })
}))
vi.mock('@renderer-shared/components/widgets/ChampionIcon.vue', () => ({
  default: { props: ['championId'], render: () => null }
}))
vi.mock('@renderer-shared/shards', () => ({
  useInstance: () => ({ queryEntries: async () => log.entries })
}))
vi.mock('@renderer-shared/shards/rank-log', () => ({ RankLogRenderer: {} }))
vi.mock('@renderer-shared/shards/rank-log/store', () => ({
  useRankLogStore: () => ({
    settings: { enabled: true },
    state: { available: true, revision: 0, syncing: false }
  })
}))

interface HostNode {
  type: string
  text: string
  children: HostNode[]
  parent?: HostNode
}
const node = (type: string, text = ''): HostNode => ({ type, text, children: [] })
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
  patchProp: () => undefined
})
const label = (root: HostNode): string => root.text + root.children.map(label).join('')

const MINUTE = 60_000
/** 2026-11-10 20:00 UTC. */
const NOW = Date.UTC(2026, 10, 10, 20)
let nextId = 1

/** A ranked loss that ended `endedAgo` before `NOW` and lasted thirty minutes. */
const loss = (endedAgo: number): RankLogEntryDto => ({
  id: nextId++,
  kind: 'game',
  queueType: 'RANKED_SOLO_5x5',
  occurredAt: NOW - endedAgo,
  observedAt: NOW - endedAgo + 5000,
  gameId: 9000 + nextId,
  gameCreation: NOW - endedAgo - 30 * MINUTE,
  gameDuration: 1800,
  championId: 103,
  position: 'MIDDLE',
  win: false,
  remake: false,
  kills: 2,
  deaths: 6,
  assists: 3,
  cs: 180,
  games: null,
  lpDelta: -18,
  tier: 'GOLD',
  division: 'II',
  leaguePoints: 40,
  absoluteLp: 1440,
  provisional: false,
  wins: 10,
  losses: 9
})

async function mount(entries: RankLogEntryDto[]) {
  log.entries = entries
  const root = node('root')
  const app = renderer.createApp(() =>
    h(ReviewRankLog, { puuid: 'self', sgpServerId: 'TEST', active: true })
  )
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount(root)
  // 等日志读回来并画出来。
  await vi.advanceTimersByTimeAsync(0)
  await nextTick()
  return { root, app }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('rank log page', () => {
  it('drops the loss-streak alert once the session is over, while the page stays open', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    // 连着输了两局，后一局在 59 分钟前结束：这一段还算没结束。
    const view = await mount([loss(59 * MINUTE), loss(110 * MINUTE)])
    expect(label(view.root)).toContain('rankLog.alert.lossStreak')

    // 页面一直开着，日志没有新内容；过了一小时的界线，提醒应当自己消失。
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    await nextTick()
    expect(label(view.root)).not.toContain('rankLog.alert.lossStreak')
    expect(label(view.root)).toContain('rankLog.cards.lossStreak')

    view.app.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
