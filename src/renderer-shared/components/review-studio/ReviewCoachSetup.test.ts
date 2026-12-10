import { useAiCoachStore } from '@renderer-shared/shards/ai-coach/store'
import { AI_COACH_MODEL_LOOKS_LIKE_KEY } from '@shared/shards/ai-coach'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { type Component, createRenderer, h, nextTick, ssrContextKey } from 'vue'

import ReviewCoachSetup from './ReviewCoachSetup.vue'
import setupSource from './ReviewCoachSetup.vue?raw'

// Same harness as the timeline test: the node environment imports an SSR SFC, so the template is
// recompiled for a plain host renderer while the real setup keeps running. Naive UI controls are
// host nodes that carry their text and props; these tests do not look at layout or appearance.
const { descriptor } = parse(setupSource)
const bindings = compileScript(descriptor, { id: 'review-coach-setup-test' }).bindings
ReviewCoachSetup.render = new Function(
  'Vue',
  compile(descriptor.template!.content, {
    mode: 'function',
    prefixIdentifiers: true,
    bindingMetadata: bindings
  }).code
)(Vue)

/** The main process as the form sees it. */
const coach = vi.hoisted(() => ({
  setSetting: vi.fn(),
  setApiKey: vi.fn(),
  clearApiKey: vi.fn()
}))
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  const result: Record<string, Component> = {}
  for (const name of [
    'NButton',
    'NInput',
    'NPopconfirm',
    'NRadioButton',
    'NRadioGroup',
    'NSelect',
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
vi.mock('i18next-vue', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer-shared/shards', () => ({ useInstance: () => coach }))
vi.mock('@renderer-shared/shards/ai-coach', () => ({ AiCoachRenderer: class {} }))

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

/** Lets the answer of the main process arrive and the form redraw. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

/** Shows the form for a service whose address and model are filled in. */
function mount(values: {
  settings?: Partial<ReturnType<typeof useAiCoachStore>['settings']>
  state?: Partial<ReturnType<typeof useAiCoachStore>['state']>
}) {
  const store = useAiCoachStore()
  Object.assign(store.settings, {
    provider: 'openai-compatible',
    openaiBaseUrl: 'https://api.example.com/v1',
    openaiModel: 'some-model',
    ...values.settings
  })
  Object.assign(store.state, { canPersistKeys: true, ...values.state })

  const root = node('root')
  const app = renderer.createApp(() => h(ReviewCoachSetup))
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount(root)

  const find = (type: string, matches: (entry: HostNode) => boolean) => {
    const found = nodes(root).find((entry) => entry.type === type && matches(entry))
    expect(found, type).toBeDefined()
    return found!
  }
  const input = (placeholder: string) =>
    find('NInput', (entry) => entry.props.placeholder === placeholder)
  return {
    store,
    app,
    text: () => label(root),
    input,
    /** Types into a field, without leaving it. */
    type: async (placeholder: string, value: string) => {
      ;(input(placeholder).props['onUpdate:value'] as (value: string) => void)(value)
      await nextTick()
    },
    /** Leaves a field, which is when its content is saved. */
    leave: async (placeholder: string) => {
      const field = input(placeholder)
      ;(field.props.onChange as (value: string) => void)(field.props.value as string)
      await settle()
    },
    click: async (text: string) => {
      ;(find('NButton', (entry) => label(entry) === text).props.onClick as () => void)()
      await settle()
    },
    confirmRemoval: async () => {
      ;(find('NPopconfirm', () => true).props.onPositiveClick as () => void)()
      await settle()
    }
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  coach.setSetting.mockReset().mockResolvedValue(undefined)
  coach.setApiKey.mockReset().mockResolvedValue({ result: 'ok', persisted: true })
  coach.clearApiKey.mockReset().mockResolvedValue(true)
})

describe('coach connection form', () => {
  it('shows a key saved for the address in use as ready', () => {
    const view = mount({ state: { hasOpenaiKey: true } })

    expect(view.text()).toContain('coach.setup.keySaved')
    expect(view.text()).toContain('coach.setup.done')
    expect(view.text()).not.toContain('coach.errors.key-mismatch')
    view.app.unmount()
  })

  it('asks for the key again when the saved one was entered for another address', () => {
    const view = mount({ state: { hasOpenaiKey: false, openaiKeyMismatch: true } })

    expect(view.text()).toContain('coach.errors.key-mismatch')
    // Not ready: no "saved" mark, the key counts as missing and there is nothing to confirm.
    expect(view.text()).not.toContain('coach.setup.keySaved')
    expect(view.text()).toContain('coach.setup.incomplete')
    expect(view.text()).not.toContain('coach.setup.done')
    view.input('coach.setup.keyPlaceholder')
    view.app.unmount()
  })

  it('says so when the key could not be removed, and keeps showing it as saved', async () => {
    // The main process could not rewrite the key file, so the key is still there.
    coach.clearApiKey.mockResolvedValue(false)
    const view = mount({ state: { hasOpenaiKey: true } })

    await view.confirmRemoval()

    expect(coach.clearApiKey).toHaveBeenCalledWith('openai-compatible')
    expect(view.text()).toContain('coach.setup.keyRemoveFailed')
    expect(view.text()).toContain('coach.setup.keySaved')
    view.app.unmount()
  })

  it('shows nothing of the kind after a key was removed', async () => {
    const view = mount({ state: { hasOpenaiKey: true } })

    await view.confirmRemoval()

    expect(view.text()).not.toContain('coach.setup.keyRemoveFailed')
    view.app.unmount()
  })

  it('points to the key field when a key was typed as the model name', async () => {
    const typed = 'sk-proj-0123456789abcdef'
    coach.setSetting.mockRejectedValue({ code: AI_COACH_MODEL_LOOKS_LIKE_KEY })
    const view = mount({ state: { hasOpenaiKey: true } })

    await view.type('coach.setup.modelPlaceholder', typed)
    await view.leave('coach.setup.modelPlaceholder')

    expect(view.text()).toContain('coach.setup.modelLooksLikeKey')
    // What was typed does not stay readable in the model field.
    expect(view.input('coach.setup.modelPlaceholder').props.value).toBe('some-model')

    // An ordinary model name afterwards is taken and the hint goes away.
    coach.setSetting.mockResolvedValue(undefined)
    await view.type('coach.setup.modelPlaceholder', 'another-model')
    await view.leave('coach.setup.modelPlaceholder')
    expect(coach.setSetting).toHaveBeenLastCalledWith('openaiModel', 'another-model')
    expect(view.text()).not.toContain('coach.setup.modelLooksLikeKey')
    view.app.unmount()
  })

  it('asks for the address first when a key is entered before it', async () => {
    coach.setApiKey.mockResolvedValue({ result: 'failed', reason: 'no-address' })
    const view = mount({ settings: { openaiBaseUrl: '' } })

    await view.type('coach.setup.keyPlaceholder', 'sk-test-0123456789abcdef')
    await view.click('coach.setup.keySave')

    expect(view.text()).toContain('coach.setup.keyNeedsAddress')
    // The key stays in the field, ready to be saved once the address is there.
    expect(view.input('coach.setup.keyPlaceholder').props.value).toBe('sk-test-0123456789abcdef')
    view.app.unmount()
  })
})
