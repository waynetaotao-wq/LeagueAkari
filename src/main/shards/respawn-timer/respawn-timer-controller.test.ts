import { type RespawnTimerInfo, hasRespawned } from '@shared/shards/respawn-timer'
import { observable, reaction, runInAction, toJS } from 'mobx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  RESPAWN_TIMER_POLL_INTERVAL,
  RESPAWN_TIMER_REQUEST_TIMEOUT,
  type RespawnTimerMainContext
} from './context'
import { RespawnTimerController } from './respawn-timer-controller'
import { RespawnTimerSettings, RespawnTimerState } from './state'

const IDLE: RespawnTimerInfo = { isDead: false, timeLeft: 0, totalTime: 0 }
const cleanups: Array<() => void> = []

interface PlayerListRequest {
  signal: AbortSignal | undefined
  /** Lets a request that was left hanging answer after all. */
  answer: (player: { isDead: boolean; respawnTimer: number }) => void
}

function createHarness() {
  const client = observable({ phase: 'InProgress' as string | null })
  const self = { riotId: 'Tester#TEST', isDead: false, respawnTimer: 0 }
  const settings = new RespawnTimerSettings()
  const state = new RespawnTimerState()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  /** The game's local interface: it answers at once, or leaves every request hanging. */
  const game = { hangs: false }
  const requests: PlayerListRequest[] = []
  const gameClient = {
    api: {
      getLiveClientDataPlayerList: vi.fn((options: { signal?: AbortSignal } = {}) => {
        const answered = { ...self }
        return new Promise((resolve, reject) => {
          requests.push({
            signal: options.signal,
            answer: (player) => resolve({ data: [{ ...answered, ...player }] })
          })
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          if (!game.hangs) resolve({ data: [answered] })
        })
      })
    }
  }
  const context = {
    namespace: 'respawn-timer-main',
    gameClient,
    leagueClient: {
      data: {
        gameflow: {
          get phase() {
            return client.phase
          }
        },
        summoner: { me: { gameName: 'Tester', tagLine: 'TEST' } }
      }
    },
    logger,
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    },
    settings,
    state
  } as unknown as RespawnTimerMainContext
  const controller = new RespawnTimerController(context)
  cleanups.push(() => controller.dispose())

  // Every state of the timer in the order the main window receives it, and the announcements
  // of a respawn it makes of them with the rule it uses.
  const published: RespawnTimerInfo[] = [toJS(state.info)]
  cleanups.push(
    reaction(
      () => state.info,
      (info) => published.push(toJS(info))
    )
  )
  const respawnsAnnounced = () =>
    published.slice(1).filter((info, index) => hasRespawned(published[index], info)).length

  /** Lets what is already under way finish, without letting the clock run on. */
  const settle = () => vi.advanceTimersByTimeAsync(0)
  /** Goes on to the next poll, with the player in the given state at that moment. */
  const poll = async (isDead: boolean, respawnTimer = 0) => {
    self.isDead = isDead
    self.respawnTimer = respawnTimer
    await vi.advanceTimersByTimeAsync(RESPAWN_TIMER_POLL_INTERVAL)
  }
  const endGame = () => runInAction(() => (client.phase = 'EndOfGame'))
  /** The switch in the settings, in the order the settings service applies it. */
  const switchTo = (enabled: boolean) => {
    controller.applyEnabledSettingSideEffect(enabled)
    runInAction(() => settings.setEnabled(enabled))
  }

  return {
    controller,
    endGame,
    game,
    gameClient,
    poll,
    requests,
    respawnsAnnounced,
    settle,
    state,
    switchTo
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  vi.useRealTimers()
})

describe('following the player through a game', () => {
  it('counts a death down and reports the respawn', async () => {
    const { controller, poll, respawnsAnnounced, settle, state } = createHarness()
    controller.watch()
    await settle()
    expect(toJS(state.info)).toEqual(IDLE)

    await poll(true, 31.5)
    expect(toJS(state.info)).toEqual({ isDead: true, timeLeft: 31.5, totalTime: 31.5 })
    await poll(true, 30.5)
    expect(toJS(state.info)).toEqual({ isDead: true, timeLeft: 30.5, totalTime: 31.5 })
    expect(respawnsAnnounced()).toBe(0)

    await poll(false)
    expect(toJS(state.info)).toEqual({ isDead: false, timeLeft: 0, totalTime: 31.5 })
    expect(respawnsAnnounced()).toBe(1)

    // Staying alive, and the game ending later, announce nothing more.
    await poll(false)
    expect(respawnsAnnounced()).toBe(1)
  })

  it('asks the game once per interval, only while a game is in progress and it is switched on', async () => {
    const { controller, endGame, gameClient, poll, switchTo } = createHarness()
    const asked = () => gameClient.api.getLiveClientDataPlayerList.mock.calls.length
    controller.watch()
    await poll(false)
    await poll(false)
    expect(asked()).toBe(3)

    switchTo(false)
    await poll(false)
    expect(asked()).toBe(3)

    switchTo(true)
    await poll(false)
    expect(asked()).toBe(5)

    endGame()
    await poll(false)
    await poll(false)
    expect(asked()).toBe(5)
  })
})

describe('a death that is still being counted down when the timer stops', () => {
  it('is not reported as a respawn when the game ends', async () => {
    const { controller, endGame, poll, respawnsAnnounced, state } = createHarness()
    controller.watch()
    await poll(true, 31.5)
    await poll(true, 30.5)

    endGame()

    expect(toJS(state.info)).toEqual(IDLE)
    expect(respawnsAnnounced()).toBe(0)
  })

  it('is not reported as a respawn when the timer is switched off', async () => {
    const { controller, poll, respawnsAnnounced, state, switchTo } = createHarness()
    controller.watch()
    await poll(true, 31.5)

    switchTo(false)

    expect(toJS(state.info)).toEqual(IDLE)
    expect(respawnsAnnounced()).toBe(0)
  })

  it('does not come back when the game answers after it has ended', async () => {
    const { controller, endGame, game, poll, requests, respawnsAnnounced, settle, state } =
      createHarness()
    controller.watch()
    await poll(true, 31.5)
    // The next question is still open when the game ends.
    game.hangs = true
    await poll(true, 30.5)
    const late = requests.at(-1)!
    endGame()
    expect(toJS(state.info)).toEqual(IDLE)

    late.answer({ isDead: true, respawnTimer: 29.5 })
    await settle()

    // No dead player in the sidebar after the game, and no respawn out of thin air later.
    expect(toJS(state.info)).toEqual(IDLE)
    expect(respawnsAnnounced()).toBe(0)
  })
})

describe('a game that does not answer', () => {
  it('gives up on a question after the time limit', async () => {
    const { controller, game, requests, settle } = createHarness()
    game.hangs = true
    controller.watch()
    await settle()
    expect(requests).toHaveLength(1)
    expect(requests[0].signal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(RESPAWN_TIMER_REQUEST_TIMEOUT - 1)
    expect(requests[0].signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests[0].signal?.aborted).toBe(true)
  })

  it('never has more questions open than fit into the time limit', async () => {
    const { controller, game, requests } = createHarness()
    game.hangs = true
    controller.watch()

    await vi.advanceTimersByTimeAsync(RESPAWN_TIMER_POLL_INTERVAL * 30)

    const open = requests.filter((request) => !request.signal?.aborted)
    expect(requests.length).toBeGreaterThan(25)
    expect(open.length).toBeLessThanOrEqual(
      Math.ceil(RESPAWN_TIMER_REQUEST_TIMEOUT / RESPAWN_TIMER_POLL_INTERVAL)
    )
  })

  it('drops the open questions when the game ends', async () => {
    const { controller, endGame, game, requests, settle } = createHarness()
    game.hangs = true
    controller.watch()
    await settle()

    endGame()

    expect(requests[0].signal?.aborted).toBe(true)
  })

  it('picks the countdown up again once the game answers', async () => {
    const { controller, game, poll, state } = createHarness()
    game.hangs = true
    controller.watch()
    await poll(true, 31.5)
    await poll(true, 30.5)
    expect(toJS(state.info)).toEqual(IDLE)

    game.hangs = false
    await poll(true, 29.5)
    expect(toJS(state.info)).toEqual({ isDead: true, timeLeft: 29.5, totalTime: 29.5 })
  })
})
