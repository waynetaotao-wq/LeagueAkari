import { describe, expect, it, vi } from 'vitest'

import type { AkariIpcMain } from '../ipc'
import type { OngoingGameMainContext } from './context'
import {
  type AudienceMember,
  OngoingGameEventAudience,
  scopeEventsToAudience
} from './event-audience'
import { OngoingGameIpcHandlers } from './ipc-handlers'

function page(id: number) {
  let destroyed: (() => void) | null = null
  const member: AudienceMember = {
    id,
    once: vi.fn((_event, listener) => {
      destroyed = listener
    })
  }
  return { member, destroy: () => destroyed?.() }
}

describe('windows that get the lobby analysis events', () => {
  it('sends to the windows that asked for the data and to nobody else', () => {
    const sendEventToWebContents = vi.fn()
    const audience = new OngoingGameEventAudience({ sendEventToWebContents })

    audience.send('ongoing-game-main', 'match-history-loaded', 'player', [])
    expect(sendEventToWebContents).not.toHaveBeenCalled()

    audience.add(page(3).member)
    audience.add(page(7).member)
    audience.send('ongoing-game-main', 'match-history-loaded', 'player', [])

    expect(sendEventToWebContents.mock.calls).toEqual([
      [3, 'ongoing-game-main', 'match-history-loaded', 'player', []],
      [7, 'ongoing-game-main', 'match-history-loaded', 'player', []]
    ])
  })

  it('keeps a window once, however often its page asks again', () => {
    const sendEventToWebContents = vi.fn()
    const audience = new OngoingGameEventAudience({ sendEventToWebContents })
    const window = page(3)

    // A reloaded page asks again from the same window.
    audience.add(window.member)
    audience.add(window.member)
    audience.send('ongoing-game-main', 'clear')

    expect(window.member.once).toHaveBeenCalledTimes(1)
    expect(sendEventToWebContents).toHaveBeenCalledTimes(1)
  })

  it('forgets a window that was closed', () => {
    const sendEventToWebContents = vi.fn()
    const audience = new OngoingGameEventAudience({ sendEventToWebContents })
    const closing = page(3)
    audience.add(closing.member)
    audience.add(page(7).member)

    closing.destroy()
    audience.send('ongoing-game-main', 'clear')

    expect(sendEventToWebContents.mock.calls).toEqual([[7, 'ongoing-game-main', 'clear']])
  })

  it('leaves the rest of the IPC service as it was', () => {
    const ipc = {
      sendEvent: vi.fn(),
      sendEventToWebContents: vi.fn(),
      onCall: vi.fn()
    } as unknown as AkariIpcMain
    const audience = new OngoingGameEventAudience(ipc)
    const scoped = scopeEventsToAudience(ipc, audience)
    audience.add(page(3).member)

    const handler = () => null
    scoped.onCall('ongoing-game-main', 'getAll', handler)
    scoped.sendEvent('ongoing-game-main', 'clear')

    expect(ipc.onCall).toHaveBeenCalledWith('ongoing-game-main', 'getAll', handler)
    expect(ipc.sendEvent).not.toHaveBeenCalled()
    expect(ipc.sendEventToWebContents).toHaveBeenCalledWith(3, 'ongoing-game-main', 'clear')
  })

  it('adds a window when it asks for the current data', () => {
    const calls = new Map<string, (event: { sender: AudienceMember }) => unknown>()
    const sendEventToWebContents = vi.fn()
    const audience = new OngoingGameEventAudience({ sendEventToWebContents })
    const context = {
      ipc: { onCall: (_namespace: string, name: string, cb: never) => calls.set(name, cb) },
      eventAudience: audience,
      state: {
        matchHistory: { player: { data: [] } },
        summoner: {},
        rankedStats: {},
        savedInfo: {},
        championMastery: {},
        gameDetails: {},
        additionalGame: {},
        draftMatchHistory: {}
      }
    } as unknown as OngoingGameMainContext
    new OngoingGameIpcHandlers(context, {} as never, {} as never, {} as never).register()

    const answer = calls.get('getAll')!({ sender: page(5).member })
    audience.send('ongoing-game-main', 'clear')

    expect(answer).toMatchObject({ matchHistory: { player: { data: [] } } })
    expect(sendEventToWebContents.mock.calls).toEqual([[5, 'ongoing-game-main', 'clear']])
  })
})
