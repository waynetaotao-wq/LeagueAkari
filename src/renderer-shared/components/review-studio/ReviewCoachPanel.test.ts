import { AI_COACH_REDIRECT_MESSAGE, type AiCoachErrorCode } from '@shared/shards/ai-coach'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { type Component, createRenderer, h, ssrContextKey } from 'vue'

import ReviewCoachPanel from './ReviewCoachPanel.vue'
import panelSource from './ReviewCoachPanel.vue?raw'
import type { ReviewMatch } from './types'

// Same harness as the timeline test: the node environment imports an SSR SFC, so the template is
// recompiled for a plain host renderer while the real setup keeps running. Host nodes only carry
// text, which is all these tests look at.
const { descriptor } = parse(panelSource)
const bindings = compileScript(descriptor, { id: 'review-coach-panel-test' }).bindings
ReviewCoachPanel.render = new Function(
  'Vue',
  compile(descriptor.template!.content, {
    mode: 'function',
    prefixIdentifiers: true,
    bindingMetadata: bindings
  }).code
)(Vue)

/** Why the last question got no answer, as the conversation holds it. */
const failure = vi.hoisted(() => ({
  error: null as { code: string; message: string } | null
}))
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  const result: Record<string, Component> = {}
  for (const name of [
    'NAlert',
    'NButton',
    'NEmpty',
    'NInput',
    'NModal',
    'NPopconfirm',
    'NSpin',
    'NTag',
    'NText'
  ]) {
    result[name] = defineComponent({
      inheritAttrs: false,
      setup:
        (_, { attrs, slots }) =>
        () =>
          h(name, attrs, [slots.trigger?.(), slots.default?.()])
    })
  }
  return result
})
// Every text is shown as its key.
vi.mock('i18next-vue', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18next: { language: 'zh-CN' } })
}))
vi.mock('./ReviewCoachSetup.vue', () => ({ default: { render: () => null } }))
// A conversation whose first question has just failed.
vi.mock('./use-review-coach', async () => {
  const { ref } = await import('vue')
  return {
    useReviewCoach: () => ({
      self: ref(true),
      conversation: ref({
        loaded: true,
        system: '',
        messages: [{ role: 'user', content: '这是对局资料。' }],
        streaming: false,
        pendingText: '',
        error: failure.error,
        incomplete: null,
        usage: null,
        model: null,
        updatedAt: null,
        saveFailed: false
      }),
      busyElsewhere: ref(false),
      context: ref({ text: '这是对局资料。' }),
      baseline: ref(null),
      form: ref(null),
      tips: ref([]),
      catalogue: ref(null),
      kitsReady: ref(false),
      kitsLoading: ref(false),
      history: ref(null),
      statistics: ref(null),
      statisticsStatus: ref('idle'),
      configured: ref(true),
      modelName: ref('some-model'),
      retry: () => {},
      restore: () => {}
    })
  }
})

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
const nodes = (root: HostNode): HostNode[] => [root, ...root.children.flatMap(nodes)]
const label = (root: HostNode): string => root.text + root.children.map(label).join('')

function mount(code: AiCoachErrorCode, message: string) {
  failure.error = { code, message }
  const root = node('root')
  const app = renderer.createApp(() =>
    h(ReviewCoachPanel, {
      model: { meta: { gameId: 1, gameDuration: 1800 } } as ReviewMatch,
      archive: [],
      active: true
    })
  )
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount(root)
  const view = {
    text: label(root),
    buttons: nodes(root)
      .filter((entry) => entry.type === 'NButton')
      .map(label)
  }
  app.unmount()
  return view
}

describe('coach answer panel', () => {
  it('explains an address that redirects in its own words', () => {
    const view = mount('not-found', AI_COACH_REDIRECT_MESSAGE)

    expect(view.text).toContain('coach.errors.not-found')
    expect(view.text).toContain('coach.redirect')
    expect(view.text).not.toContain('coach.detail')
    expect(view.buttons).toContain('coach.openSettings')
  })

  it('passes on what the service itself said about a failure', () => {
    const view = mount('not-found', 'The model does not exist.')

    expect(view.text).toContain('coach.detail')
    expect(view.text).not.toContain('coach.redirect')
  })

  it('leads to the connection form when the saved key belongs to another address', () => {
    const view = mount('key-mismatch', '')

    expect(view.text).toContain('coach.errors.key-mismatch')
    expect(view.buttons).toContain('coach.openSettings')
  })
})
