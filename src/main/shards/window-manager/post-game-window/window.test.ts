import { BrowserWindow } from 'electron'
import { observable, reaction, runInAction } from 'mobx'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AkariPostGameWindow } from './window'

/** 主屏工作区（任务栏之外的部分），每个用例自己设定 */
const display = vi.hoisted(() => ({
  workArea: { x: 0, y: 0, width: 1920, height: 1040 }
}))

vi.mock('@resources/LA_ICON.ico?asset&asarUnpack', () => ({ default: 'akari-icon.ico' }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('@main/i18n', () => ({ i18next: { t: (key: string) => key } }))
vi.mock('../window-position-service', () => ({ repositionWindowIfInvisible: vi.fn() }))
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(function (options) {
    return new NativeWindow(options)
  }),
  screen: { getPrimaryDisplay: () => ({ workArea: display.workArea }) },
  app: { getPath: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

const disposers: (() => void)[] = []
const windows: AkariPostGameWindow[] = []

class NativeWindow extends EventEmitter {
  visible = false
  bounds: { x: number; y: number; width: number; height: number }
  minimumSize: number[]
  webContents = Object.assign(new EventEmitter(), {
    session: new EventEmitter(),
    setZoomFactor: vi.fn(),
    setWindowOpenHandler: vi.fn()
  })
  constructor(options: Electron.BrowserWindowConstructorOptions) {
    super()
    this.bounds = { x: 0, y: 0, width: options.width!, height: options.height! }
    this.minimumSize = [options.minWidth!, options.minHeight!]
  }
  isDestroyed = () => false
  isMinimized = () => false
  isMaximized = () => false
  isMaximizable = () => false
  isFullScreen = () => false
  isFocused = () => false
  isVisible = () => this.visible
  setContentProtection = vi.fn()
  setOpacity = vi.fn()
  setAlwaysOnTop = vi.fn()
  loadFile = vi.fn()
  focus = vi.fn()
  getContentBounds = () => this.bounds
  getSize = () => [this.bounds.width, this.bounds.height]
  setMinimumSize = (width: number, height: number) => {
    this.minimumSize = [width, height]
  }
  // 和真实窗口一样：不能比最小尺寸更小
  setSize = (width: number, height: number) => {
    this.bounds = {
      ...this.bounds,
      width: Math.max(width, this.minimumSize[0]),
      height: Math.max(height, this.minimumSize[1])
    }
  }
  setPosition = (x: number, y: number) => {
    this.bounds = { ...this.bounds, x, y }
  }
  show = () => {
    this.visible = true
    this.emit('show')
  }
  showInactive = () => this.show()
  hide = () => {
    this.visible = false
    this.emit('hide')
  }
}

async function launch() {
  const client = observable({ phase: 'InProgress' as string | null })
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const settingService = {
    applyToState: vi.fn(),
    set: vi.fn(),
    _getFromStorage: vi.fn(async () => undefined),
    _saveToStorage: vi.fn()
  }
  const context = {
    namespace: 'window-manager-main',
    loggerFactory: { create: () => logger },
    settingFactory: { register: () => settingService },
    mobxUtils: {
      propSync: vi.fn(),
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        disposers.push(dispose)
        return dispose
      }
    },
    protocol: { registerPartition: vi.fn() },
    ipc: { onCall: vi.fn() },
    shared: { global: { isReadyToQuit: false, platform: 'win32' } },
    windowManager: {
      settings: { contentProtection: false },
      state: { isManagerFinishedInit: true }
    },
    leagueClient: {
      data: {
        gameflow: {
          get phase() {
            return client.phase
          }
        }
      },
      state: { connectionState: 'connected' }
    },
    appCommon: {},
    keyboardShortcuts: {},
    gameClient: {}
  }

  const postGameWindow = new AkariPostGameWindow(context as any)
  windows.push(postGameWindow)
  await postGameWindow.onInit()
  postGameWindow.createWindow()
  const nativeWindow = vi.mocked(BrowserWindow).mock.results.at(-1)!.value as NativeWindow
  nativeWindow.emit('ready-to-show')

  const setPhase = (phase: string) => runInAction(() => (client.phase = phase))
  return { nativeWindow, setPhase }
}

beforeEach(() => {
  vi.useFakeTimers()
  display.workArea = { x: 0, y: 0, width: 1920, height: 1040 }
})

afterEach(async () => {
  disposers.splice(0).forEach((dispose) => dispose())
  await Promise.all(windows.splice(0).map((window) => window.onDispose()))
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('post-game popup: when it is on screen', () => {
  it('appears at the end of a game and stays when the player returns to the lobby', async () => {
    const { nativeWindow, setPhase } = await launch()
    expect(nativeWindow.isVisible()).toBe(false)

    setPhase('EndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)

    setPhase('Lobby')
    expect(nativeWindow.isVisible()).toBe(true)
  })

  it.each(['ChampSelect', 'InProgress', 'WatchInProgress'])(
    'gets out of the way when a game window is coming up (%s)',
    async (phase) => {
      const { nativeWindow, setPhase } = await launch()
      setPhase('EndOfGame')
      setPhase('Lobby')

      setPhase(phase)

      expect(nativeWindow.isVisible()).toBe(false)
    }
  )
})

describe('post-game popup: where it is placed', () => {
  it('sits in the bottom-right corner at full size when the screen is tall enough', async () => {
    const { nativeWindow, setPhase } = await launch()

    setPhase('EndOfGame')

    expect(nativeWindow.bounds).toEqual({
      x: 1920 - 440 - 16,
      y: 1040 - 780 - 16,
      width: 440,
      height: 780
    })
  })

  it.each([
    ['1080p at 150% scaling', { x: 0, y: 0, width: 1280, height: 672 }],
    ['1366x768', { x: 0, y: 0, width: 1366, height: 720 }],
    ['a taskbar at the top', { x: 0, y: 48, width: 1280, height: 672 }]
  ])('stays inside the work area on a short screen (%s)', async (_name, workArea) => {
    display.workArea = workArea
    const { nativeWindow, setPhase } = await launch()

    setPhase('EndOfGame')

    const { x, y, width, height } = nativeWindow.bounds
    // 顶部的标题栏（关闭按钮、拖动区）必须在屏幕内，底边也不越出工作区
    expect(y).toBeGreaterThanOrEqual(workArea.y)
    expect(y + height).toBeLessThanOrEqual(workArea.y + workArea.height)
    expect(x).toBe(workArea.x + workArea.width - 440 - 16)
    expect(width).toBe(440)
  })

  it('goes back to full height once the screen has room again', async () => {
    display.workArea = { x: 0, y: 0, width: 1280, height: 672 }
    const { nativeWindow, setPhase } = await launch()
    setPhase('EndOfGame')
    expect(nativeWindow.bounds.height).toBe(672)

    setPhase('ChampSelect')
    display.workArea = { x: 0, y: 0, width: 1920, height: 1040 }
    setPhase('EndOfGame')

    expect(nativeWindow.bounds).toEqual({ x: 1464, y: 244, width: 440, height: 780 })
  })
})
