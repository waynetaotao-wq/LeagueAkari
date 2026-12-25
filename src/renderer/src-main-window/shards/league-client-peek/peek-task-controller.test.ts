import { useLeagueClientUxStore } from '@renderer-shared/shards/league-client-ux/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import type { UxClientInfo } from '@shared/shards/league-client-ux'
import type { SummonerInfo } from '@shared/types/league-client/summoner'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'

import type { LeagueClientPeekRendererContext } from './context'
import { setupLeagueClientPeekTaskController } from './peek-task-controller'
import { useLeagueClientPeekStore } from './store'

// The renderer only knows the running clients by port, process id, region and platform.
const CONNECTED: UxClientInfo = { port: 51234, pid: 4321, region: 'NA', rsoPlatformId: 'NA1' }
const OTHER: UxClientInfo = { port: 52345, pid: 8765, region: 'NA', rsoPlatformId: 'NA1' }

const cleanups: Array<() => void> = []

function setup(peeked: { summoner: SummonerInfo; profileIcon: string } | null) {
  const peekClient = vi.fn(async (_client: { pid: number }) => peeked)
  const scope = effectScope()
  cleanups.push(() => scope.stop())
  scope.run(() =>
    setupLeagueClientPeekTaskController({
      namespace: 'league-client-peek-renderer',
      leagueClient: { peekClient }
    } as unknown as LeagueClientPeekRendererContext)
  )
  return { peekClient, peeks: useLeagueClientPeekStore().connectableClientExtraInfo }
}

/** Lets the peek that is under way finish. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0)
  await nextTick()
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
})
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop())
  vi.useRealTimers()
})

describe('peeking at the clients one could connect to', () => {
  it('asks the main process about every client other than the connected one, by what it knows of it', async () => {
    useLeagueClientStore().auth = CONNECTED
    useLeagueClientUxStore().launchedClients = [CONNECTED, OTHER]
    const summoner = { gameName: 'Tester', tagLine: 'TEST', profileIconId: 7 } as SummonerInfo
    const { peekClient, peeks } = setup({ summoner, profileIcon: 'data:image/png;base64,AQID' })
    await settle()

    expect(peekClient).toHaveBeenCalledTimes(1)
    expect(peekClient).toHaveBeenCalledWith(OTHER)
    expect(peeks[OTHER.pid]).toMatchObject({ summoner, profileIcon: 'data:image/png;base64,AQID' })
    expect(peeks[CONNECTED.pid]).toBeUndefined()
  })

  it('forgets a client once it is no longer running', async () => {
    const ux = useLeagueClientUxStore()
    ux.launchedClients = [OTHER]
    const { peeks } = setup({
      summoner: { gameName: 'Tester' } as SummonerInfo,
      profileIcon: 'data:image/png;base64,AQID'
    })
    await settle()
    expect(peeks[OTHER.pid]).toBeDefined()

    ux.launchedClients = []
    await settle()

    expect(peeks[OTHER.pid]).toBeUndefined()
  })

  it('shows nothing for a client the main process could not ask', async () => {
    useLeagueClientUxStore().launchedClients = [OTHER]
    const { peekClient, peeks } = setup(null)
    await settle()

    expect(peekClient).toHaveBeenCalledWith(OTHER)
    expect(peeks[OTHER.pid]).toBeUndefined()
  })
})
