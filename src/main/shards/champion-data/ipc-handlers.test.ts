import { describe, expect, it, vi } from 'vitest'

import { ChampionDataIpcHandlers } from './ipc-handlers'
import { ChampionDataSettings } from './state'

// What the renderer can change in the champion-data settings. The setting service (validation and
// storage) is a stand-in: what matters here is which setting a call ends up in.
function register() {
  const settings = new ChampionDataSettings()
  const set = vi.fn(async (_key: string, _value: unknown) => {})
  const handlers = new Map<string, (...args: any[]) => unknown>()
  new ChampionDataIpcHandlers(
    { namespace: 'champion-data-main', settingService: { set }, settings, state: {} } as any,
    {
      onCall: (_namespace: string, name: string, handler: (...args: any[]) => unknown) =>
        handlers.set(name, handler)
    } as any,
    {} as any
  ).register()
  const call = (name: string, ...args: unknown[]) => handlers.get(name)!({}, ...args)
  return { settings, set, call }
}

describe('champion-data settings the renderer can change', () => {
  it('uses another population for thin or incomplete matchup data unless switched off', async () => {
    const { settings, set, call } = register()
    // A fresh installation, and an installation updated from a version without the switch.
    expect(settings.widenMatchupPopulation).toBe(true)

    await call('setWidenMatchupPopulation', false)
    expect(set).toHaveBeenLastCalledWith('widenMatchupPopulation', false)
    await call('setWidenMatchupPopulation', true)
    expect(set).toHaveBeenLastCalledWith('widenMatchupPopulation', true)
  })

  it('changes one filter preference without losing the others', async () => {
    const { set, call } = register()

    await call('setPreferences', { tier: 'master_plus' })

    expect(set).toHaveBeenCalledWith('preferences', {
      mode: 'ranked',
      position: 'top',
      region: 'kr',
      tier: 'master_plus'
    })
    // The widening switch is a setting of its own, not part of the filters.
    expect(set).toHaveBeenCalledTimes(1)
  })
})
