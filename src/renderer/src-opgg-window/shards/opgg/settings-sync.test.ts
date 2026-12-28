import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { syncOpggSettings } from './settings-sync'
import { useOpggStore } from './store'

vi.mock('./context', () => ({ OPGG_RENDERER_NAMESPACE: 'opgg-renderer' }))

// The saved settings as the main process holds them, by namespace and key.
function saved(values: Record<string, unknown>) {
  const asked: string[] = []
  const context = {
    settingUtils: {
      savedPropVue: async (namespace: string, target: Record<string, unknown>, key: string) => {
        const name = `${namespace}/${key}`
        asked.push(name)
        if (name in values) target[key] = values[name]
      }
    }
  } as unknown as Parameters<typeof syncOpggSettings>[0]
  return { context, asked }
}

// The two import switches now serve every champion that has a specialist (绝活实战). They are
// still stored under the keys they had while Zed99 was the only one.
describe('the saved switches of the specialist import', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('carries over the choice saved for Zed99: runes on, summoner spells off', async () => {
    const { context, asked } = saved({ 'opgg-renderer/autoZed99Runes': true })
    await syncOpggSettings(context)
    expect(useOpggStore().frontendSettings).toMatchObject({
      autoZed99Runes: true,
      autoZed99Spells: false,
      zed99UseFlashPreference: false
    })
    // A renamed key would silently reset what the user had switched on.
    for (const key of ['autoZed99Runes', 'autoZed99Spells', 'zed99UseFlashPreference'])
      expect(asked).toContain(`opgg-renderer/${key}`)
  })

  it('takes only a real boolean as consent to write to the client', async () => {
    const { context } = saved({
      'opgg-renderer/autoZed99Runes': 'true',
      'opgg-renderer/autoZed99Spells': 1
    })
    await syncOpggSettings(context)
    expect(useOpggStore().frontendSettings).toMatchObject({
      autoZed99Runes: false,
      autoZed99Spells: false
    })
  })
})
