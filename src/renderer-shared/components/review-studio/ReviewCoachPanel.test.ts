import { AI_COACH_REDIRECT_MESSAGE, type AiCoachErrorCode } from '@shared/shards/ai-coach'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { type Component, createRenderer, h, nextTick, ssrContextKey } from 'vue'

import ReviewCoachCopy from './ReviewCoachCopy.vue'
import copySource from './ReviewCoachCopy.vue?raw'
import ReviewCoachPanel from './ReviewCoachPanel.vue'
import panelSource from './ReviewCoachPanel.vue?raw'
import type { ReviewMatch } from './types'

// Same harness as the timeline test: the node environment imports an SSR SFC, so the template is
// recompiled for a plain host renderer while the real setup keeps running. Host nodes carry
// their text and props, which is all these tests look at. The copy block is the real one.
function recompile(component: Component, source: string, id: string) {
  const { descriptor } = parse(source)
  const bindings = compileScript(descriptor, { id }).bindings
  ;(component as { render?: unknown }).render = new Function(
    'Vue',
    compile(descriptor.template!.content, {
      mode: 'function',
      prefixIdentifiers: true,
      bindingMetadata: bindings
    }).code
  )(Vue)
}
recompile(ReviewCoachPanel, panelSource, 'review-coach-panel-test')
recompile(ReviewCoachCopy, copySource, 'review-coach-copy-test')

/** What the panel is shown: the coach of one game as `useReviewCoach` hands it over. */
const stage = vi.hoisted(() => ({
  configured: true,
  messages: [] as Array<{ role: 'user' | 'assistant'; content: string }>,
  error: null as { code: string; message: string } | null,
  statisticsStatus: 'ready' as 'idle' | 'loading' | 'ready' | 'unavailable',
  kitsLoading: false,
  /** What the conversation on screen sent when it started; null when that is not known. */
  sentCopyText: null as string | null,
  /** Stands in for the system clipboard. */
  clipboard: [] as string[],
  clipboardBroken: false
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
// Every text is shown as its key, followed by the values put into it.
vi.mock('i18next-vue', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}${JSON.stringify(values)}` : key,
    i18next: { language: 'zh-CN' }
  })
}))
vi.mock('./ReviewCoachSetup.vue', async () => {
  const { h } = await import('vue')
  return { default: { render: () => h('ReviewCoachSetup') } }
})
vi.mock('@renderer-shared/utils/clipboard', () => ({
  writeClipboardText: async (text: string) => {
    if (stage.clipboardBroken) throw new Error('Clipboard API is unavailable')
    stage.clipboard.push(text)
  }
}))
vi.mock('./use-review-coach', async () => {
  const { ref } = await import('vue')
  return {
    useReviewCoach: () => ({
      self: ref(true),
      conversation: ref({
        loaded: true,
        system: '',
        messages: stage.messages,
        streaming: false,
        pendingText: '',
        error: stage.error,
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
      kitsLoading: ref(stage.kitsLoading),
      history: ref(null),
      statistics: ref(null),
      statisticsStatus: ref(stage.statisticsStatus),
      configured: ref(stage.configured),
      modelName: ref('some-model'),
      // The real one joins the instructions and the first message; here they are told apart
      // by a mark, which is enough to see which text reached the clipboard.
      copyText: (variant: string, focus: string) =>
        `<${variant}>提示词\n\n这是对局资料。${focus ? `\n我特别想了解：${focus}` : ''}`,
      sentCopyText: ref(stage.sentCopyText),
      retry: () => {},
      restore: () => {}
    })
  }
})

interface HostNode {
  type: string
  text: string
  children: HostNode[]
  props: Record<string, unknown>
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
  patchProp: (target, key, _previous, next) => {
    target.props[key] = next
  }
})
const nodes = (root: HostNode): HostNode[] => [root, ...root.children.flatMap(nodes)]
const label = (root: HostNode): string => root.text + root.children.map(label).join('')

/** Lets a click finish its work and the panel redraw. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

function mount() {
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
  const buttons = () => nodes(root).filter((entry) => entry.type === 'NButton')
  return {
    app,
    text: () => label(root),
    buttons: () => buttons().map(label),
    has: (type: string) => nodes(root).some((entry) => entry.type === type),
    button: (start: string) => {
      const found = buttons().find((entry) => label(entry).startsWith(start))
      expect(found, start).toBeDefined()
      return found!
    },
    async click(start: string) {
      ;(this.button(start).props.onClick as () => void)()
      await settle()
    },
    /** Types into the field that asks what the player wants to know. */
    async typeFocus(value: string) {
      const field = nodes(root).find(
        (entry) =>
          entry.type === 'NInput' && entry.props.placeholder === 'coach.start.focusPlaceholder'
      )!
      ;(field.props['onUpdate:value'] as (value: string) => void)(value)
      await nextTick()
    },
    /** The read-only field a failed copy leaves behind, with the text to copy by hand. */
    manualCopy: () =>
      nodes(root).find((entry) => entry.type === 'NInput' && 'readonly' in entry.props)?.props.value
  }
}

/** A conversation whose first question has just failed. */
function mountFailure(code: AiCoachErrorCode, message: string) {
  stage.messages = [{ role: 'user', content: '这是对局资料。' }]
  stage.error = { code, message }
  const view = mount()
  const result = { text: view.text(), buttons: view.buttons() }
  view.app.unmount()
  return result
}

beforeEach(() => {
  Object.assign(stage, {
    configured: true,
    messages: [],
    error: null,
    statisticsStatus: 'ready',
    kitsLoading: false,
    sentCopyText: null,
    clipboard: [],
    clipboardBroken: false
  })
})

describe('coach answer panel', () => {
  it('explains an address that redirects in its own words', () => {
    const view = mountFailure('not-found', AI_COACH_REDIRECT_MESSAGE)

    expect(view.text).toContain('coach.errors.not-found')
    expect(view.text).toContain('coach.redirect')
    expect(view.text).not.toContain('coach.detail')
    expect(view.buttons).toContain('coach.openSettings')
  })

  it('passes on what the service itself said about a failure', () => {
    const view = mountFailure('not-found', 'The model does not exist.')

    expect(view.text).toContain('coach.detail')
    expect(view.text).not.toContain('coach.redirect')
  })

  it('leads to the connection form when the saved key belongs to another address', () => {
    const view = mountFailure('key-mismatch', '')

    expect(view.text).toContain('coach.errors.key-mismatch')
    expect(view.buttons).toContain('coach.openSettings')
  })
})

describe('coach panel without an AI service', () => {
  beforeEach(() => {
    stage.configured = false
  })

  it('offers the copy as the way to use the coach, not the connection form', () => {
    const view = mount()

    expect(view.text()).toContain('coach.copy.title')
    expect(view.text()).toContain('coach.copy.how')
    // Both variants say how long they are: the instructions plus the game.
    expect(view.buttons()).toContain('coach.copy.full{"chars":"18"}')
    expect(view.buttons()).toContain('coach.copy.short{"chars":"19"}')
    expect(view.button('coach.copy.full').props.type).toBe('primary')
    // No service means nothing to start and no form in the way; the form is one click off.
    expect(view.buttons()).not.toContain('coach.start.action')
    expect(view.has('ReviewCoachSetup')).toBe(false)
    expect(view.buttons()).toContain('coach.settings')
    expect(view.text()).toContain('coach.copy.connect')
    view.app.unmount()
  })

  it('puts on the clipboard what starting a review would send, and says so', async () => {
    const view = mount()

    await view.click('coach.copy.full')

    expect(stage.clipboard).toEqual(['<full>提示词\n\n这是对局资料。'])
    expect(view.text()).toContain('coach.copy.done.full{"chars":"18"}')
    expect(view.text()).not.toContain('coach.copy.failed')
    expect(view.text()).not.toContain('coach.copy.copiedWithoutStatistics')
    view.app.unmount()
  })

  it('copies the short version on request, with what the player wants to know', async () => {
    const view = mount()

    await view.typeFocus('中期为什么崩了')
    await view.click('coach.copy.short')

    expect(stage.clipboard).toEqual([
      '<short>提示词\n\n这是对局资料。\n我特别想了解：中期为什么崩了'
    ])
    expect(view.text()).toContain('coach.copy.done.short')
    view.app.unmount()
  })

  it('still copies when the ranked statistics could not be had, and tells the player', async () => {
    stage.statisticsStatus = 'unavailable'
    const view = mount()

    expect(view.text()).toContain('coach.start.noStatistics')
    expect(view.button('coach.copy.full').props.disabled).toBeFalsy()
    await view.click('coach.copy.full')

    expect(stage.clipboard).toHaveLength(1)
    expect(view.text()).toContain('coach.copy.done.full')
    expect(view.text()).toContain('coach.copy.copiedWithoutStatistics')
    view.app.unmount()
  })

  it('does not make the player wait for statistics that are still loading', async () => {
    stage.statisticsStatus = 'loading'
    const view = mount()

    expect(view.text()).toContain('coach.copy.loading')
    expect(view.button('coach.copy.full').props.disabled).toBeFalsy()
    await view.click('coach.copy.full')

    expect(stage.clipboard).toHaveLength(1)
    expect(view.text()).toContain('coach.copy.copiedWhileLoading')
    view.app.unmount()
  })

  it('says that copying failed and leaves the text to be copied by hand', async () => {
    stage.clipboardBroken = true
    const view = mount()

    await view.click('coach.copy.full')

    expect(stage.clipboard).toEqual([])
    expect(view.text()).toContain('coach.copy.failed')
    expect(view.text()).not.toContain('coach.copy.done')
    expect(view.manualCopy()).toBe('<full>提示词\n\n这是对局资料。')

    // A second try that works replaces the failure notice.
    stage.clipboardBroken = false
    await view.click('coach.copy.full')
    expect(view.text()).toContain('coach.copy.done.full')
    expect(view.text()).not.toContain('coach.copy.failed')
    expect(view.manualCopy()).toBeUndefined()
    view.app.unmount()
  })

  it('opens the connection form from the toolbar and closes it again', async () => {
    const view = mount()

    await view.click('coach.settings')
    expect(view.has('ReviewCoachSetup')).toBe(true)
    expect(view.text()).not.toContain('coach.copy.title')

    await view.click('coach.settings')
    expect(view.has('ReviewCoachSetup')).toBe(false)
    expect(view.text()).toContain('coach.copy.title')
    view.app.unmount()
  })
})

describe('coach panel with an AI service', () => {
  it('keeps the copy next to the start button as a second way', async () => {
    const view = mount()

    expect(view.text()).toContain('coach.start.title')
    expect(view.text()).not.toContain('coach.copy.title')
    expect(view.button('coach.start.action').props.type).toBe('primary')
    expect(view.button('coach.copy.full').props.type).toBe('default')
    expect(view.text()).toContain('coach.copy.also')

    await view.click('coach.copy.full')
    expect(stage.clipboard).toEqual(['<full>提示词\n\n这是对局资料。'])
    expect(view.text()).toContain('coach.copy.done.full')
    view.app.unmount()
  })

  describe('under an answer of the coach', () => {
    /** A review that was started with a question, as the conversation keeps it. */
    const SENT = '发送时的提示词\n\n<对局资料>\n发送时的资料\n</对局资料>\n\n我特别想了解：中期'
    beforeEach(() => {
      stage.messages = [
        { role: 'user', content: '<对局资料>\n发送时的资料\n</对局资料>\n\n我特别想了解：中期' },
        { role: 'assistant', content: '这一局输在中期。' }
      ]
    })

    it('copies what that conversation sent, not what would be sent now', async () => {
      stage.sentCopyText = SENT
      const view = mount()

      // One copy only: the text of this conversation has no shorter version.
      expect(view.buttons()).not.toContain('coach.start.action')
      expect(view.buttons().filter((text) => text.startsWith('coach.copy.'))).toEqual([
        `coach.copy.sent{"chars":"${SENT.length}"}`
      ])
      expect(view.text()).toContain('coach.copy.alsoSent')

      await view.click('coach.copy.sent')

      expect(stage.clipboard).toEqual([SENT])
      expect(view.text()).toContain(`coach.copy.done.sent{"chars":"${SENT.length}"}`)
      // Nothing is said about statistics: that would describe today's data, not that text.
      expect(view.text()).not.toContain('coach.copy.copiedWithoutStatistics')
      view.app.unmount()
    })

    it('says nothing about data still loading, which is not part of that text', async () => {
      stage.sentCopyText = SENT
      stage.statisticsStatus = 'unavailable'
      stage.kitsLoading = true
      const view = mount()

      await view.click('coach.copy.sent')

      expect(stage.clipboard).toEqual([SENT])
      expect(view.text()).not.toContain('coach.copy.copiedWhileLoading')
      expect(view.text()).not.toContain('coach.copy.copiedWithoutStatistics')
      view.app.unmount()
    })

    it('offers no copy when it is not known what the conversation sent', () => {
      stage.sentCopyText = null
      const view = mount()

      // The conversation itself is there, with its follow-up questions.
      expect(view.text()).toContain('coach.sent')
      expect(view.buttons()).toContain('coach.quick.laning')
      expect(view.buttons().filter((text) => text.startsWith('coach.copy.'))).toEqual([])
      expect(view.text()).not.toContain('coach.copy.also')
      view.app.unmount()
    })
  })
})
