import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { GameflowSession } from '@shared/types/league-client/gameflow'
import { describe, expect, it } from 'vitest'

import { canConfigureSeat } from './index'

// The fields the rule reads, as the League client sends them. Invented values.
const session = (change: Partial<ChampSelectSession> = {}) =>
  ({
    id: 'draft-102',
    gameId: 102,
    queueId: 420,
    localPlayerCellId: 3,
    isSpectating: false,
    skipChampionSelect: false,
    timer: { phase: 'BAN_PICK', adjustedTimeLeftInPhase: 24000, isInfinite: false },
    myTeam: [{ cellId: 3, championId: 238, puuid: 'me', assignedPosition: 'middle' }],
    ...change
  }) as ChampSelectSession
const flow = (gameId: number, change: Record<string, unknown> = {}) =>
  ({
    phase: 'ChampSelect',
    gameClient: { running: false, visible: false },
    gameData: { gameId, queue: { id: 420, type: 'RANKED_SOLO_5x5', gameMode: 'CLASSIC' } },
    ...change
  }) as unknown as GameflowSession

describe('whether my seat in a champion select may be configured', () => {
  // [lolps] The client writes the game-flow game id when a game starts and leaves it until the
  // next one starts. Its own logs of 2026-12-28 show eleven champion selects in a row that
  // carried the id of the game before from the first second to the last; only the first
  // champion select of a client run has 0 there. The id of the champion select is never in it.
  it.each([
    ['0, the first champion select of a client run', 0],
    ['the id of the game before, every later champion select', 101],
    ['this game’s id, in the moment the game starts', 102]
  ])('says yes whatever the game-flow session carries as its game id: %s', (_what, gameId) => {
    expect(canConfigureSeat(session(), flow(gameId), 'me', 238)).toBe(true)
  })

  it('says no outside a champion select, for another queue, and once a game client runs', () => {
    expect(canConfigureSeat(session(), flow(101, { phase: 'InProgress' }), 'me', 238)).toBe(false)
    expect(canConfigureSeat(session(), flow(101, { phase: 'Lobby' }), 'me', 238)).toBe(false)
    expect(
      canConfigureSeat(session(), flow(101, { gameClient: { running: true } }), 'me', 238)
    ).toBe(false)
    expect(canConfigureSeat(session({ queueId: 440 }), flow(101), 'me', 238)).toBe(false)
    expect(canConfigureSeat(session({ isSpectating: true }), flow(101), 'me', 238)).toBe(false)
    expect(canConfigureSeat(session({ skipChampionSelect: true }), flow(101), 'me', 238)).toBe(
      false
    )
    expect(canConfigureSeat(null, flow(101), 'me', 238)).toBe(false)
    expect(canConfigureSeat(session(), null, 'me', 238)).toBe(false)
    expect(canConfigureSeat(session(), flow(101), undefined, 238)).toBe(false)
  })

  it('says no for another champion or account on my seat, and once the last phase has run out', () => {
    expect(canConfigureSeat(session(), flow(101), 'me', 103)).toBe(false)
    expect(canConfigureSeat(session(), flow(101), 'someone else', 238)).toBe(false)
    expect(canConfigureSeat(session(), flow(101), 'me', 0)).toBe(false)
    const timer = (phase: string, left: number) =>
      session({ timer: { phase, adjustedTimeLeftInPhase: left, isInfinite: false } } as never)
    // An ordinary pick round may reach zero while the next one is about to start.
    expect(canConfigureSeat(timer('BAN_PICK', 0), flow(101), 'me', 238)).toBe(true)
    expect(canConfigureSeat(timer('FINALIZATION', 30000), flow(101), 'me', 238)).toBe(true)
    expect(canConfigureSeat(timer('FINALIZATION', 0), flow(101), 'me', 238)).toBe(false)
    expect(canConfigureSeat(timer('GAME_STARTING', 0), flow(101), 'me', 238)).toBe(false)
  })
})
