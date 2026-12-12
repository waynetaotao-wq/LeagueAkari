import { OPGG_RENDERER_NAMESPACE, type OpggRendererContext } from './context'
import { useOpggStore } from './store'

export async function syncOpggSettings(context: OpggRendererContext) {
  const store = useOpggStore()

  await context.settingUtils.savedPropVue(
    OPGG_RENDERER_NAMESPACE,
    store.frontendSettings,
    'autoApplyItems'
  )
  await context.settingUtils.savedPropVue(
    OPGG_RENDERER_NAMESPACE,
    store.frontendSettings,
    'autoApplyRunes'
  )
  await context.settingUtils.savedPropVue(
    OPGG_RENDERER_NAMESPACE,
    store.frontendSettings,
    'autoApplySpells'
  )
  await Promise.all(
    (['autoZed99Runes', 'autoZed99Spells', 'zed99UseFlashPreference'] as const).map(async (key) => {
      await context.settingUtils.savedPropVue(OPGG_RENDERER_NAMESPACE, store.frontendSettings, key)
      // Settings can be imported from JSON. Only a real boolean grants write access.
      store.frontendSettings[key] = store.frontendSettings[key] === true
    })
  )
}
