import { BrowserWindow } from 'electron'
import { observable, reaction, runInAction } from 'mobx'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AkariAuxWindow } from './window'

vi.mock('@resources/LA_ICON.ico?asset&asarUnpack', () => ({ default: 'akari-icon.ico' }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('@main/i18n', () => ({ i18next: { t: (key: string) => key } }))
vi.mock('../window-position-service', () => ({
  repositionWindowIfInvisible: vi.fn(),
  repositionToAlignLeagueClientUx: vi.fn()
}))
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(function (options) {
    return new NativeWindow(options)
  }),
  Notification: vi.fn(),
  app: { getPath: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

const disposers: (() => void)[] = []
const windows: AkariAuxWindow[] = []

/**
 * 按 Windows 上的表现建模：最小化的窗口 isVisible() 一律是 false（不论它是否隐藏着），
 * hide() 不改变最小化状态。
 */
class NativeWindow extends EventEmitter {
  shown = false
  minimized = false
  size = [340, 420]
  webContents = Object.assign(new EventEmitter(), {
    session: new EventEmitter(),
    setZoomFactor: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    invalidate: vi.fn()
  })
  constructor(_options: unknown) {
    super()
  }
  isDestroyed = () => false
  isMinimized = () => this.minimized
  isMaximized = () => false
  isMaximizable = () => false
  isFullScreen = () => false
  isFocused = () => false
  isVisible = () => this.shown && !this.minimized
  setContentProtection = vi.fn()
  setOpacity = vi.fn()
  setAlwaysOnTop = vi.fn()
  loadFile = vi.fn()
  focus = vi.fn()
  getContentBounds = () => ({ x: 0, y: 0, width: this.size[0], height: this.size[1] })
  getSize = () => this.size
  setSize = (width: number, height: number) => {
    this.size = [width, height]
  }
  show = vi.fn(() => {
    this.shown = true
    this.minimized = false
    this.emit('show')
  })
  showInactive = vi.fn(() => this.show())
  hide = vi.fn(() => {
    this.shown = false
    this.emit('hide')
  })
  minimize = () => {
    this.minimized = true
    this.emit('minimize')
  }
  restore = vi.fn(() => {
    this.shown = true
    this.minimized = false
    this.emit('restore')
  })
}

async function launch() {
  const client = observable({
    phase: 'None' as string | null,
    connectionState: 'connected'
  })
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const settingService = {
    applyToState: vi.fn(),
    set: vi.fn(),
    // 快速关闭提示已经给过；没有记住的窗口位置
    _getFromStorage: vi.fn(async (key: string) =>
      key === AkariAuxWindow.QUICK_CLOSE_TIP_STORAGE_KEY ? true : undefined
    ),
    _saveToStorage: vi.fn()
  }
  const ipc = { onCall: vi.fn() }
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
    ipc,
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
        },
        champSelect: { session: null }
      },
      state: {
        get connectionState() {
          return client.connectionState
        }
      }
    },
    appCommon: {},
    keyboardShortcuts: {},
    gameClient: {}
  }

  const auxWindow = new AkariAuxWindow(context as any)
  windows.push(auxWindow)
  await auxWindow.onInit()
  auxWindow.createWindow()
  const nativeWindow = vi.mocked(BrowserWindow).mock.results.at(-1)!.value as NativeWindow
  nativeWindow.emit('ready-to-show')

  const setPhase = (phase: string) => runInAction(() => (client.phase = phase))
  const setConnectionState = (state: string) => runInAction(() => (client.connectionState = state))
  /** 渲染进程调用本窗口的某个 ipc 方法（例如主窗口标题栏上的“打开 Mini 窗口”按钮调 show） */
  const callFromRenderer = (name: string, ...args: unknown[]) => {
    const handler = ipc.onCall.mock.calls.find(([, fnName]) => fnName === name)![2]
    return handler({}, ...args)
  }

  return { auxWindow, callFromRenderer, logger, nativeWindow, setConnectionState, setPhase }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  disposers.splice(0).forEach((dispose) => dispose())
  await Promise.all(windows.splice(0).map((window) => window.onDispose()))
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('Mini window shown and hidden by game phase', () => {
  it('shows in the lobby and hides for champion select', async () => {
    const { nativeWindow, setPhase } = await launch()

    setPhase('Lobby')
    expect(nativeWindow.isVisible()).toBe(true)

    setPhase('ChampSelect')
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it.each([
    ['the tray menu', (h: Awaited<ReturnType<typeof launch>>) => h.auxWindow.showOrRestore()],
    [
      'the button in the main window',
      (h: Awaited<ReturnType<typeof launch>>) => h.callFromRenderer('show')
    ]
  ])(
    'does not hide and show again a window the user opened from %s while it was auto-hidden',
    async (_name, openByUser) => {
      const harness = await launch()
      const { nativeWindow, setPhase } = harness
      setPhase('Lobby')
      setPhase('ChampSelect')

      openByUser(harness)
      expect(nativeWindow.isVisible()).toBe(true)
      const hidesSoFar = nativeWindow.hide.mock.calls.length
      const showsSoFar = nativeWindow.show.mock.calls.length

      // 回到大厅，时机变为“显示”：他正看着的窗口不应被隐藏再显示一遍
      setPhase('Lobby')

      expect(nativeWindow.hide.mock.calls.length).toBe(hidesSoFar)
      expect(nativeWindow.show.mock.calls.length).toBe(showsSoFar)
      expect(nativeWindow.isVisible()).toBe(true)
    }
  )

  it('brings back a window the user had minimized, without treating it as a fault', async () => {
    const { logger, nativeWindow, setPhase } = await launch()
    setPhase('Lobby')
    nativeWindow.minimize()
    setPhase('ChampSelect')

    setPhase('Lobby')

    expect(nativeWindow.isMinimized()).toBe(false)
    expect(nativeWindow.isVisible()).toBe(true)
    // 先还原再真正显示（只还原的话窗口在、内容是黑的）
    expect(nativeWindow.restore.mock.invocationCallOrder.at(-1)).toBeLessThan(
      nativeWindow.show.mock.invocationCallOrder.at(-1)!
    )
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('hides a minimized window only once, however often the client connection changes', async () => {
    const { nativeWindow, setConnectionState, setPhase } = await launch()
    setPhase('Lobby')
    nativeWindow.minimize()
    setPhase('ChampSelect')
    expect(nativeWindow.hide).toHaveBeenCalledOnce()

    setConnectionState('disconnected')
    setConnectionState('connecting')
    setConnectionState('disconnected')

    expect(nativeWindow.hide).toHaveBeenCalledOnce()
  })
})
