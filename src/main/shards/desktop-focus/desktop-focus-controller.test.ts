import type { DesktopFocusRestoreResult } from '@shared/shards/desktop-focus'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DESKTOP_FOCUS_PREVIEW_MS,
  DESKTOP_FOCUS_RESTART_DELAYS_MS,
  type DesktopFocusMainContext
} from './context'
import { DesktopFocusController } from './desktop-focus-controller'
import type {
  DesktopFocusHelperExit,
  DesktopFocusHelperHooks,
  DesktopFocusHelperSpec
} from './helper-executor'
import { DesktopFocusSettings, DesktopFocusState } from './state'

const cleanups: Array<() => void> = []

function createSession(spec: DesktopFocusHelperSpec, hooks: DesktopFocusHelperHooks = {}) {
  let settle: (exit: DesktopFocusHelperExit) => void = () => {}
  const exited = new Promise<DesktopFocusHelperExit>((resolve) => (settle = resolve))
  const session = {
    spec,
    /** 让它走的时候，它来不来得及自己恢复桌面 */
    leavesCleanly: true,
    exited,
    /** 它说自己开始工作了 */
    ready: () => hooks.onReady?.(),
    stop: vi.fn(async () => {
      settle({ started: true, requested: true, clean: session.leavesCleanly, code: 0 })
      return session.leavesCleanly
    }),
    /** 它自己没了（崩溃、被结束）；`started` 为假表示根本没起来 */
    die: (started = true) => settle({ started, requested: false, clean: false, code: 1 })
  }
  return session
}

function createHarness(platform: NodeJS.Platform = 'win32') {
  const client = observable({ phase: null as string | null })
  const settings = new DesktopFocusSettings()
  const state = new DesktopFocusState()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const sessions: ReturnType<typeof createSession>[] = []
  const events: string[] = []
  const runner = {
    start: vi.fn((spec: DesktopFocusHelperSpec, hooks?: DesktopFocusHelperHooks) => {
      const session = createSession(spec, hooks)
      sessions.push(session)
      events.push('start')
      return session
    }),
    restore: vi.fn(async (force: boolean): Promise<DesktopFocusRestoreResult> => {
      events.push(force ? 'restore:forced' : 'restore')
      return force ? 'restored' : 'nothing-to-restore'
    })
  }
  const context = {
    namespace: 'desktop-focus-main',
    logger,
    ipc: {},
    leagueClient: {
      data: {
        gameflow: {
          get phase() {
            return client.phase
          }
        }
      }
    },
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    },
    settings,
    state
  } as unknown as DesktopFocusMainContext
  const controller = new DesktopFocusController(context, runner, { ownProcessId: 4242, platform })
  const setPhase = (phase: string | null) => runInAction(() => (client.phase = phase))

  return { controller, events, logger, runner, sessions, setPhase, settings, state }
}

/** 让排着队的启动和停止都走完。 */
const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  vi.useRealTimers()
})

describe('when the helper runs', () => {
  it('runs only while a game is running', async () => {
    const { controller, runner, sessions, setPhase } = createHarness()
    controller.watch()
    await flush()
    expect(runner.start).not.toHaveBeenCalled()

    setPhase('ChampSelect')
    await flush()
    expect(runner.start).not.toHaveBeenCalled()

    setPhase('GameStart')
    await flush()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].spec).toEqual({
      hideIcons: true,
      backdrop: false,
      gameProcessNames: ['League of Legends']
    })

    // 加载完进入对局：还是同一个任务，不重启
    setPhase('InProgress')
    await flush()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].stop).not.toHaveBeenCalled()

    setPhase('WaitingForStats')
    await flush()
    expect(sessions[0].stop).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveLength(1)
  })

  it('follows the switches during a game', async () => {
    const { controller, sessions, setPhase, settings } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()

    runInAction(() => settings.setBlackBackdrop(true))
    await flush()
    expect(sessions[0].stop).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveLength(2)
    expect(sessions[1].spec).toMatchObject({ hideIcons: true, backdrop: true })

    runInAction(() => {
      settings.setHideDesktopIcons(false)
      settings.setBlackBackdrop(false)
    })
    await flush()
    expect(sessions[1].stop).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveLength(2)
  })

  it('never starts a second helper before the first one has left', async () => {
    const { controller, events, sessions, setPhase, settings } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()

    let release: () => void = () => {}
    sessions[0].stop.mockImplementationOnce(async () => {
      events.push('stop:begin')
      await new Promise<void>((resolve) => (release = resolve))
      events.push('stop:end')
      return true
    })
    runInAction(() => settings.setBlackBackdrop(true))
    await flush()
    expect(sessions).toHaveLength(1)

    release()
    await flush()
    expect(sessions).toHaveLength(2)
    expect(events.slice(-3)).toEqual(['stop:begin', 'stop:end', 'start'])
  })

  it('does nothing on a system that is not supported', async () => {
    const { controller, runner, setPhase, state } = createHarness('darwin')
    controller.watch()
    setPhase('InProgress')
    await flush()

    expect(state.supported).toBe(false)
    expect(runner.start).not.toHaveBeenCalled()
    expect(runner.restore).not.toHaveBeenCalled()
    expect(controller.preview()).toBe('unsupported')
    await expect(controller.restoreNow()).resolves.toBe('unsupported')
  })

  it('stops the helper when the app quits and starts nothing afterwards', async () => {
    const { controller, sessions, setPhase } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()

    await controller.dispose()
    expect(sessions[0].stop).toHaveBeenCalledTimes(1)

    setPhase('None')
    setPhase('InProgress')
    await flush()
    expect(sessions).toHaveLength(1)
  })
})

describe('keeping the desktop from staying hidden', () => {
  it('looks for a leftover of the previous run before the first helper starts', async () => {
    const { controller, events, runner, setPhase } = createHarness()
    let finish: (result: DesktopFocusRestoreResult) => void = () => {}
    runner.restore.mockImplementationOnce(
      () =>
        new Promise<DesktopFocusRestoreResult>((resolve) => {
          events.push('restore')
          finish = resolve
        })
    )
    setPhase('InProgress')
    controller.watch()
    await flush()
    expect(runner.restore).toHaveBeenCalledWith(false)
    expect(runner.start).not.toHaveBeenCalled()

    finish('restored')
    await flush()
    expect(events).toEqual(['restore', 'start'])
  })

  it('puts the desktop back at once when the helper dies, then tries again a few times', async () => {
    const { controller, logger, runner, sessions, setPhase } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()
    runner.restore.mockClear()

    for (const [index, delay] of DESKTOP_FOCUS_RESTART_DELAYS_MS.entries()) {
      sessions[index].die()
      await flush()
      // 补救不等重启
      expect(runner.restore).toHaveBeenCalledTimes(index + 1)
      expect(runner.restore).toHaveBeenLastCalledWith(false)
      expect(sessions).toHaveLength(index + 1)

      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(sessions).toHaveLength(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(sessions).toHaveLength(index + 2)
    }

    // 重试用完：这一局不再启动
    sessions[sessions.length - 1].die()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sessions).toHaveLength(DESKTOP_FOCUS_RESTART_DELAYS_MS.length + 1)
    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('not starting it again'))

    // 下一局重新开始
    setPhase('EndOfGame')
    await flush()
    setPhase('InProgress')
    await flush()
    expect(sessions).toHaveLength(DESKTOP_FOCUS_RESTART_DELAYS_MS.length + 2)
  })

  it('tells the user when the helper cannot start, and takes it back once it works', async () => {
    const { controller, sessions, setPhase, state } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()
    expect(state.helperUnavailable).toBe(false)

    // 根本没起来（文件不在、被拦截）
    sessions[0].die(false)
    await flush()
    expect(state.helperUnavailable).toBe(true)

    await vi.advanceTimersByTimeAsync(DESKTOP_FOCUS_RESTART_DELAYS_MS[0])
    sessions[1].ready()
    expect(state.helperUnavailable).toBe(false)

    // 工作过之后才没的：不是「起不来」
    sessions[1].die()
    await flush()
    expect(state.helperUnavailable).toBe(false)
  })

  it('repairs the desktop when the helper had to be ended by force', async () => {
    const { controller, runner, sessions, setPhase } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()
    runner.restore.mockClear()

    sessions[0].leavesCleanly = false
    setPhase('EndOfGame')
    await flush()

    expect(runner.restore).toHaveBeenCalledTimes(1)
    expect(runner.restore).toHaveBeenCalledWith(false)
  })

  it('does not repair anything after a helper that left properly', async () => {
    const { controller, runner, setPhase } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()
    runner.restore.mockClear()

    setPhase('EndOfGame')
    await flush()

    expect(runner.restore).not.toHaveBeenCalled()
  })

  it('on request stops the helper first, restores the icons, then lets the helper run again', async () => {
    const { controller, events, sessions, setPhase } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()
    events.length = 0
    sessions[0].stop.mockImplementationOnce(async () => {
      events.push('stop')
      return true
    })

    await expect(controller.restoreNow()).resolves.toBe('restored')
    await flush()

    expect(events).toEqual(['stop', 'restore:forced', 'start'])
    expect(sessions).toHaveLength(2)
  })
})

describe('preview', () => {
  it('shows the effect on the app itself for a few seconds, outside a game', async () => {
    const { controller, sessions, settings, state } = createHarness()
    controller.watch()
    runInAction(() => settings.setBlackBackdrop(true))
    await flush()

    expect(controller.preview()).toBe('started')
    await flush()
    expect(state.previewing).toBe(true)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].spec).toEqual({
      hideIcons: true,
      backdrop: true,
      gameProcessNames: [],
      targetProcessId: 4242
    })

    await vi.advanceTimersByTimeAsync(DESKTOP_FOCUS_PREVIEW_MS - 1)
    expect(sessions[0].stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(state.previewing).toBe(false)
    expect(sessions[0].stop).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveLength(1)
  })

  it('goes back to watching the game when a preview ends during a game', async () => {
    const { controller, sessions, setPhase } = createHarness()
    controller.watch()
    setPhase('InProgress')
    await flush()

    controller.preview()
    await flush()
    expect(sessions).toHaveLength(2)
    expect(sessions[1].spec.targetProcessId).toBe(4242)

    await vi.advanceTimersByTimeAsync(DESKTOP_FOCUS_PREVIEW_MS)
    expect(sessions).toHaveLength(3)
    expect(sessions[2].spec).toEqual(sessions[0].spec)
  })

  it('has nothing to show when both switches are off', async () => {
    const { controller, runner, settings, state } = createHarness()
    controller.watch()
    runInAction(() => settings.setHideDesktopIcons(false))
    await flush()

    expect(controller.preview()).toBe('nothing-enabled')
    await flush()
    expect(state.previewing).toBe(false)
    expect(runner.start).not.toHaveBeenCalled()
  })
})
