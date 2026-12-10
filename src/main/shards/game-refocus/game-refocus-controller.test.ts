import { observable, reaction, runInAction } from 'mobx'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  GAME_REFOCUS_POLL_ALIVE_MS,
  GAME_REFOCUS_POLL_DEAD_MS,
  type GameRefocusMainContext
} from './context'
import { GameRefocusController } from './game-refocus-controller'
import { GameRefocusSettings, GameRefocusState } from './state'

/** 测试里的“这台电脑”：有哪些游戏进程、最前面的窗口是谁的、激活脚本的结果 */
const machine = vi.hoisted(() => ({
  gamePids: [] as number[],
  foregroundPid: 0,
  /** 能否判断前台（是否以管理员运行） */
  foregroundKnown: true,
  scriptExitCode: 0 as number | null,
  /** 每次拉起的激活脚本原文 */
  scripts: [] as string[]
}))

const native = vi.hoisted(() => ({
  getPidsByName: vi.fn(async (_name: string) => [...machine.gamePids]),
  isProcessForeground: vi.fn((pid: number) => pid === machine.foregroundPid),
  // 会打开进程句柄的几个原生方法：切回功能一个都不该碰
  isProcessRunning: vi.fn(() => true),
  getCommandLine: vi.fn(),
  terminateProcess: vi.fn()
}))

vi.mock('@main/native', () => ({
  NATIVE_SUPPORT: {
    isProcessForeground: {
      get available() {
        return machine.foregroundKnown
      }
    }
  },
  ...native
}))

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_command: string, args: string[]) => {
    machine.scripts.push(Buffer.from(args.at(-1)!, 'base64').toString('utf16le'))
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() })
    queueMicrotask(() => child.emit('close', machine.scriptExitCode))
    return child
  })
}))

const GAME = 'League of Legends.exe'
const OTHER_WINDOW_PID = 9000
const cleanups: Array<() => void> = []
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

function createHarness() {
  const client = observable({ phase: 'InProgress' as string | null })
  const self = { riotId: 'Tester#TEST', isDead: false, respawnTimer: 0 }
  const settings = new GameRefocusSettings()
  const state = new GameRefocusState()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const gameClient = {
    api: { getLiveClientDataPlayerList: vi.fn(async () => ({ data: [{ ...self }] })) },
    // 官方那份带缓存的前台判断：上一局的 pid 会一直留着，不能再问它
    isGameClientForegroundCached: vi.fn(async () => false)
  }
  const context = {
    namespace: 'game-refocus-main',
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
  } as unknown as GameRefocusMainContext
  const controller = new GameRefocusController(context)
  cleanups.push(() => controller.dispose())

  let nextDelay = 0
  /** 走到下一次轮询，轮询时本人处于给定状态 */
  const poll = async (isDead: boolean, respawnTimer = 0) => {
    self.isDead = isDead
    self.respawnTimer = respawnTimer
    await vi.advanceTimersByTimeAsync(nextDelay)
    nextDelay = isDead ? GAME_REFOCUS_POLL_DEAD_MS : GAME_REFOCUS_POLL_ALIVE_MS
  }
  /** 这一局结束，下一局开始（游戏进程换了一个） */
  const startNextGame = (pid: number) => {
    runInAction(() => (client.phase = 'EndOfGame'))
    machine.gamePids = [pid]
    runInAction(() => (client.phase = 'InProgress'))
    nextDelay = 0
  }
  const infoLines = () => logger.info.mock.calls.map(([line]) => String(line))

  return { controller, gameClient, infoLines, logger, poll, startNextGame, state }
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
  machine.gamePids = [111]
  machine.foregroundPid = 111
  machine.foregroundKnown = true
  machine.scriptExitCode = 0
  machine.scripts = []
  vi.clearAllMocks()
})

afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  Object.defineProperty(process, 'platform', realPlatform)
  vi.useRealTimers()
})

describe('telling whether the game is in front', () => {
  it('still recognises the game in later games of a session, without opening its process', async () => {
    const { controller, gameClient, infoLines, poll, startNextGame } = createHarness()
    controller.watch()

    // 第一局：一直在游戏里，死了也没切走
    await poll(false)
    await poll(true, 1.5)
    expect(machine.scripts).toEqual([])

    // 第二局：游戏进程换成了 222，人仍然一直在游戏里
    startNextGame(222)
    machine.foregroundPid = 222
    await poll(false)
    await poll(true, 20)
    await poll(true, 1.5)

    expect(machine.scripts).toEqual([])
    expect(infoLines().filter((line) => line.includes('already in foreground'))).toHaveLength(2)
    expect(gameClient.isGameClientForegroundCached).not.toHaveBeenCalled()
    expect(native.getPidsByName).toHaveBeenCalledWith(GAME)
    expect(native.isProcessRunning).not.toHaveBeenCalled()
    expect(native.getCommandLine).not.toHaveBeenCalled()
    expect(native.terminateProcess).not.toHaveBeenCalled()
  })

  it('activates the current game process, not the one of an earlier game', async () => {
    const { controller, poll, startNextGame } = createHarness()
    controller.watch()
    await poll(false)

    startNextGame(222)
    machine.foregroundPid = 222
    await poll(false)
    await poll(true, 20)
    machine.foregroundPid = OTHER_WINDOW_PID
    await poll(true, 1.5)

    expect(machine.scripts).toHaveLength(1)
    expect(machine.scripts[0]).toContain('$targetPid = 222')
  })
})

describe('when the game is brought back', () => {
  it('brings it back once, shortly before the respawn, when the player left after dying', async () => {
    const { controller, infoLines, poll, state } = createHarness()
    controller.watch()
    await poll(false)
    await poll(true, 30)

    machine.foregroundPid = OTHER_WINDOW_PID
    await poll(true, 10)
    expect(machine.scripts).toEqual([])

    await poll(true, 1.9)
    expect(machine.scripts).toHaveLength(1)
    expect(machine.scripts[0]).toContain('$targetPid = 111')
    expect(state.lastTriggeredAt).toBeGreaterThan(0)
    expect(infoLines()).toContain('[GameRefocus] activated game window pid=111')

    // 同一次死亡不再有第二次
    await poll(true, 1.2)
    await poll(false)
    expect(machine.scripts).toHaveLength(1)
  })

  it('leaves the player alone when they had already left the game while alive', async () => {
    const { controller, poll, state } = createHarness()
    controller.watch()
    await poll(false)

    // 活着时切去别的窗口，之后英雄阵亡
    machine.foregroundPid = OTHER_WINDOW_PID
    await poll(false)
    await poll(true, 20)
    await poll(true, 1.5)
    await poll(true, 0.4)
    await poll(false)

    expect(machine.scripts).toEqual([])
    expect(state.lastTriggeredAt).toBe(0)
  })

  it('does not bring it back after the respawn when the moment before it was missed', async () => {
    const { controller, poll } = createHarness()
    controller.watch()
    await poll(false)
    machine.foregroundPid = OTHER_WINDOW_PID
    await poll(true, 3.5)
    // 下一次轮询时已经复活
    await poll(false)
    await poll(false)

    expect(machine.scripts).toEqual([])
  })

  it('still switches on every death when it cannot tell which window is in front', async () => {
    machine.foregroundKnown = false
    const { controller, poll } = createHarness()
    controller.watch()
    await poll(false)
    await poll(true, 1.5)

    expect(machine.scripts).toHaveLength(1)
    expect(native.isProcessForeground).not.toHaveBeenCalled()
  })
})

describe('reporting the result', () => {
  it('does not count a switch when the script could not activate the window', async () => {
    machine.scriptExitCode = 1
    const { controller, infoLines, logger, poll, state } = createHarness()
    controller.watch()
    await poll(false)
    machine.foregroundPid = OTHER_WINDOW_PID
    await poll(true, 1.5)

    expect(machine.scripts).toHaveLength(1)
    expect(state.lastTriggeredAt).toBe(0)
    expect(infoLines().some((line) => line.includes('activated game window'))).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(
      '[GameRefocus] activate failed: Error: activate script exited with code 1'
    )
  })
})
