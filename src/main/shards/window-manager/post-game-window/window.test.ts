import { BrowserWindow } from 'electron'
import { observable, reaction, runInAction } from 'mobx'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { POST_GAME_MISSED_GAME_MAX_AGE_MS, POST_GAME_MISSED_GAME_POLL_MS } from './missed-game'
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

/** 本人正在打的一局匹配对局（单双排），按游戏流程会话的样子。 */
const ownGame = (gameId: number, values: Record<string, unknown> = {}) => ({
  gameData: {
    gameId,
    isCustomGame: false,
    queue: { id: 420, gameMode: 'CLASSIC', type: 'RANKED_SOLO_5x5', isCustom: false },
    teamOne: [{ puuid: 'self' }, { puuid: 'ally' }],
    teamTwo: [{ puuid: 'enemy' }],
    ...values
  }
})

/** 客户端战绩里读得到这一局。 */
const inHistory = (gameId: number) => ({
  data: {
    gameId,
    participants: [{ participantId: 1 }, { participantId: 2 }],
    participantIdentities: [{ participantId: 1, player: { puuid: 'self' } }]
  }
})

async function launch() {
  const client = observable({
    phase: 'InProgress' as string | null,
    session: null as unknown,
    puuid: 'self' as string | null,
    region: 'NA',
    connectionState: 'connected'
  })
  // 默认：战绩里还没有这一局
  const getGame = vi.fn(async (_gameId: number): Promise<{ data: unknown }> => {
    throw new Error('404')
  })
  const sendEvent = vi.fn()
  const onCall = vi.fn()
  /** 渲染层问「补弹的是哪一局」时得到的回答。 */
  const missedGameId = (owner?: string) =>
    onCall.mock.calls.find(([, name]) => name === 'getMissedGame')![2](undefined, owner) as
      number | null
  const closePopup = () =>
    onCall.mock.calls.find(([, name]) => name === 'winop')![2](undefined, { action: 'hide' })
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
    ipc: { onCall, sendEvent },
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
          },
          get session() {
            return client.session
          }
        },
        summoner: {
          get me() {
            return client.puuid ? { puuid: client.puuid } : null
          }
        }
      },
      state: {
        get auth() {
          return client.connectionState === 'connected'
            ? {
                region: client.region,
                rsoPlatformId: client.region === 'NA' ? 'NA1' : client.region
              }
            : null
        },
        get connectionState() {
          return client.connectionState
        }
      },
      api: { matchHistory: { getGame } }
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

  const setPhase = (phase: string, session?: unknown) =>
    runInAction(() => {
      if (session !== undefined) client.session = session
      client.phase = phase
    })
  /** 客户端被关掉或掉线：和真实状态一样，阶段、会话和登录账号都清空。 */
  const disconnect = () =>
    runInAction(() => {
      client.connectionState = 'disconnected'
      client.phase = null
      client.session = null
      client.puuid = null
    })
  /** 客户端重新连上：先是连接，然后阶段到，这时还不知道登录的是谁。 */
  const connect = (phase: string, session: unknown = null) => {
    runInAction(() => (client.connectionState = 'connected'))
    runInAction(() => {
      client.session = session
      client.phase = phase
    })
  }
  /** 登录账号的信息最后才到。 */
  const signIn = (puuid: string) => runInAction(() => (client.puuid = puuid))
  const reconnect = (phase: string, puuid = 'self') => {
    connect(phase)
    signIn(puuid)
  }
  return {
    postGameWindow,
    nativeWindow,
    client,
    setPhase,
    disconnect,
    connect,
    signIn,
    reconnect,
    getGame,
    sendEvent,
    closePopup,
    missedGameId
  }
}

/** 让已经发出的请求和它们的后续处理走完。 */
const settle = () => vi.advanceTimersByTimeAsync(0)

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

// 真实日志里，两局排位以 InProgress → Reconnect → TerminatedInError → None 和
// InProgress → Reconnect →（断开）→ None 收尾，三局训练 / 自定义以 WaitingForStats → TerminatedInError 收尾。
describe('post-game popup: a game that never reached its end-of-game phase', () => {
  it('does not claim the next select when its session arrives before the phase leaves settlement', async () => {
    const { setPhase, nativeWindow, closePopup, missedGameId } = await launch()
    setPhase('InProgress', ownGame(201))
    setPhase('EndOfGame')
    closePopup()
    setPhase('EndOfGame', { ...ownGame(202), phase: 'ChampSelect' })
    expect(nativeWindow.isVisible()).toBe(false)
    expect(missedGameId()).toBeNull()
    setPhase('ChampSelect')
    setPhase('InProgress', { ...ownGame(202), phase: 'InProgress' })
    setPhase('EndOfGame', { ...ownGame(202), phase: 'EndOfGame' })
    expect(nativeWindow.isVisible()).toBe(true)
    expect(missedGameId()).toBe(202)
  })

  it('does not replace the last played game with a late session of an already dismissed game', async () => {
    const { setPhase, closePopup, missedGameId, getGame } = await launch()
    setPhase('InProgress', ownGame(203))
    setPhase('EndOfGame')
    closePopup()
    setPhase('InProgress', ownGame(204))
    setPhase('EndOfGame', ownGame(203))
    getGame.mockResolvedValue(inHistory(204))
    setPhase('Lobby', null)
    await settle()
    expect(missedGameId()).toBe(204)
  })

  it('does not bring up a blank popup when spectating ends with no roster or session', async () => {
    const { nativeWindow, setPhase, getGame, missedGameId } = await launch()
    const watched = ownGame(205, { teamOne: [{ puuid: 'stranger' }] })
    setPhase('WatchInProgress', watched)
    setPhase('PreEndOfGame', null)
    expect(nativeWindow.isVisible()).toBe(false)
    setPhase('EndOfGame', watched)
    setPhase('Lobby', null)
    await settle()
    expect(getGame).not.toHaveBeenCalled()
    expect(nativeWindow.isVisible()).toBe(false)
    setPhase('InProgress', ownGame(206))
    setPhase('EndOfGame')
    expect(missedGameId()).toBe(206)
  })

  it('withdraws the popup itself if a later roster proves the user did not play', async () => {
    const { nativeWindow, setPhase, missedGameId } = await launch()
    setPhase('InProgress', ownGame(207, { teamOne: [], teamTwo: [] }))
    setPhase('PreEndOfGame')
    expect(missedGameId()).toBe(207)
    setPhase('EndOfGame', ownGame(207, { teamOne: [{ puuid: 'stranger' }] }))
    expect(nativeWindow.isVisible()).toBe(false)
    setPhase('EndOfGame', null)
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it('allows confirmed personal results after a partial roster during settlement', async () => {
    const { setPhase, nativeWindow, missedGameId } = await launch()
    setPhase('InProgress', ownGame(208, { teamOne: [{ puuid: 'other' }] }))
    setPhase('PreEndOfGame', null)
    expect(nativeWindow.isVisible()).toBe(false)
    setPhase('EndOfGame', ownGame(208))
    expect(missedGameId()).toBe(208)
  })

  it('never reads the preceding account’s empty-roster game during sign-in', async () => {
    const { setPhase, disconnect, connect, signIn, nativeWindow, missedGameId } = await launch()
    setPhase('InProgress', ownGame(210))
    disconnect()
    connect('PreEndOfGame', ownGame(210, { teamOne: [], teamTwo: [] }))
    signIn('other-account')
    setPhase('EndOfGame')
    expect(nativeWindow.isVisible()).toBe(false)
    expect(missedGameId()).toBeNull()
  })

  it('can still name the finished game when the client already dropped its session', async () => {
    const { nativeWindow, setPhase, missedGameId, getGame } = await launch()
    setPhase('InProgress', ownGame(101))
    setPhase('WaitingForStats', null)
    setPhase('PreEndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)
    expect(missedGameId()).toBe(101)
    expect(missedGameId('NA1:self')).toBe(101)
    expect(missedGameId('KR:self')).toBeNull()
    expect(missedGameId('NA1:enemy')).toBeNull()

    nativeWindow.hide()
    setPhase('Lobby')
    setPhase('EndOfGame', ownGame(101))
    await settle()
    expect(nativeWindow.isVisible()).toBe(false)
    expect(missedGameId()).toBeNull()
    expect(getGame).not.toHaveBeenCalled()
  })

  it('recovers when the end phase passed before the browser window was ready', async () => {
    const { postGameWindow, nativeWindow, setPhase, getGame, missedGameId } = await launch()
    postGameWindow.state.setReady(false)
    setPhase('InProgress', ownGame(102))
    setPhase('EndOfGame')
    setPhase('None', null)
    getGame.mockResolvedValue(inHistory(102))
    postGameWindow.state.setReady(true)
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)
    expect(missedGameId()).toBe(102)
  })

  it('never asks another region for a disconnected game, even with the same account', async () => {
    const { client, setPhase, disconnect, reconnect, getGame, nativeWindow } = await launch()
    setPhase('InProgress', ownGame(103))
    disconnect()
    runInAction(() => (client.region = 'KR'))
    getGame.mockResolvedValue(inHistory(103))
    reconnect('Lobby')
    await settle()
    expect(getGame).not.toHaveBeenCalled()
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it('recognises independent games with the same number in different regions', async () => {
    const { client, setPhase, disconnect, reconnect, getGame, missedGameId, nativeWindow } =
      await launch()
    setPhase('InProgress', ownGame(104))
    setPhase('EndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)
    disconnect()
    runInAction(() => (client.region = 'KR'))
    reconnect('Lobby')
    setPhase('InProgress', ownGame(104))
    getGame.mockResolvedValue(inHistory(104))
    setPhase('None')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)
    expect(missedGameId()).toBe(104)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(missedGameId()).toBeNull()
  })

  it('waits for a readable game that actually lists the signed-in player', async () => {
    const { setPhase, getGame, nativeWindow, missedGameId } = await launch()
    setPhase('InProgress', ownGame(105, { queue: { id: 0 } }))
    setPhase('InProgress', ownGame(105))
    const history = (puuid: string) => ({
      data: {
        ...inHistory(105).data,
        participantIdentities: [{ participantId: 1, player: { puuid } }]
      }
    })
    getGame.mockResolvedValueOnce(history('stranger')).mockResolvedValue(history('self'))
    setPhase('None')
    await settle()
    expect(nativeWindow.isVisible()).toBe(false)
    await vi.advanceTimersByTimeAsync(POST_GAME_MISSED_GAME_POLL_MS)
    expect(missedGameId()).toBe(105)
    expect(nativeWindow.isVisible()).toBe(true)
  })

  it('waits for the signed-in player’s identity to match one unambiguous participant', async () => {
    const { getGame, setPhase, nativeWindow } = await launch()
    const game = inHistory(209)
    getGame
      .mockResolvedValueOnce({ data: { ...game.data, participants: [{ participantId: 2 }] } })
      .mockResolvedValueOnce({
        data: {
          ...game.data,
          participantIdentities: [
            ...game.data.participantIdentities,
            { participantId: 1, player: { puuid: 'stranger' } }
          ]
        }
      })
      .mockResolvedValue(game)
    setPhase('InProgress', ownGame(209))
    setPhase('Lobby', null)
    await settle()
    expect(nativeWindow.isVisible()).toBe(false)
    await vi.advanceTimersByTimeAsync(POST_GAME_MISSED_GAME_POLL_MS)
    expect(nativeWindow.isVisible()).toBe(false)
    await vi.advanceTimersByTimeAsync(POST_GAME_MISSED_GAME_POLL_MS)
    expect(nativeWindow.isVisible()).toBe(true)
  })

  it('withdraws a tentative game if its roster later reveals a spectator', async () => {
    const { setPhase, getGame, nativeWindow } = await launch()
    setPhase('InProgress', ownGame(106, { teamOne: [], teamTwo: [] }))
    setPhase('InProgress', ownGame(106, { teamOne: [{ puuid: 'stranger' }] }))
    getGame.mockResolvedValue(inHistory(106))
    setPhase('None', null)
    await settle()
    expect(getGame).not.toHaveBeenCalled()
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it('waits for identities when both the playing roster and history are incomplete', async () => {
    const { setPhase, getGame, nativeWindow } = await launch()
    setPhase('InProgress', ownGame(108, { teamOne: [], teamTwo: [] }))
    getGame
      .mockResolvedValueOnce({ data: { gameId: 108, participants: [{}] } })
      .mockResolvedValue(inHistory(108))
    setPhase('Lobby', null)
    await settle()
    expect(nativeWindow.isVisible()).toBe(false)
    await vi.advanceTimersByTimeAsync(POST_GAME_MISSED_GAME_POLL_MS)
    expect(nativeWindow.isVisible()).toBe(true)
  })

  it('does not show a stale settlement when reconnecting to another account', async () => {
    const { setPhase, disconnect, connect, signIn, nativeWindow } = await launch()
    setPhase('InProgress', ownGame(109))
    disconnect()
    connect('PreEndOfGame', ownGame(109))
    signIn('other')
    setPhase('EndOfGame')
    await settle()
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it('closes the old popup on a direct account change while idle', async () => {
    const { setPhase, signIn, getGame, nativeWindow, missedGameId } = await launch()
    setPhase('InProgress', ownGame(107))
    getGame.mockResolvedValue(inHistory(107))
    setPhase('Lobby')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)
    signIn('other')
    expect(nativeWindow.isVisible()).toBe(false)
    expect(missedGameId()).toBeNull()
  })

  it('shows the summary once match history has the game and the client is out of game', async () => {
    const { nativeWindow, setPhase, getGame, sendEvent } = await launch()
    setPhase('InProgress', ownGame(71))
    setPhase('Reconnect')
    setPhase('TerminatedInError')
    await settle()
    expect(getGame).not.toHaveBeenCalled()

    setPhase('None')
    await settle()
    expect(getGame).toHaveBeenCalledWith(71)
    expect(nativeWindow.isVisible()).toBe(false)

    getGame.mockResolvedValue(inHistory(71))
    await vi.advanceTimersByTimeAsync(POST_GAME_MISSED_GAME_POLL_MS)

    expect(nativeWindow.isVisible()).toBe(true)
    expect(nativeWindow.bounds).toMatchObject({ x: 1920 - 440 - 16, y: 1040 - 780 - 16 })
    expect(sendEvent).toHaveBeenCalledWith(
      'window-manager-main/post-game-window',
      'show-missed-game',
      71
    )
  })

  it('waits for a closed client to come back, then shows it and closes by itself as usual', async () => {
    const { nativeWindow, setPhase, disconnect, reconnect, getGame } = await launch()
    setPhase('InProgress', ownGame(72))
    setPhase('Reconnect')
    disconnect()
    getGame.mockResolvedValue(inHistory(72))
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(getGame).not.toHaveBeenCalled()
    expect(nativeWindow.isVisible()).toBe(false)

    reconnect('None')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it('waits until it knows who is signed in', async () => {
    const { nativeWindow, setPhase, disconnect, connect, signIn, getGame, sendEvent } =
      await launch()
    getGame.mockResolvedValue(inHistory(82))
    setPhase('InProgress', ownGame(82))
    disconnect()

    // 客户端回来了，阶段已经是 None，登录账号的信息还没到。
    connect('None')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()

    signIn('self')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)
    expect(sendEvent).toHaveBeenCalledWith(
      'window-manager-main/post-game-window',
      'show-missed-game',
      82
    )
  })

  it.each([
    ['the account is known before the phase', 'early'],
    ['the account arrives after the phase', 'late']
  ])('never brings up one account’s game for another account (%s)', async (_name, order) => {
    const {
      nativeWindow,
      client,
      setPhase,
      disconnect,
      connect,
      signIn,
      getGame,
      sendEvent,
      missedGameId
    } = await launch()
    getGame.mockResolvedValue(inHistory(83))
    setPhase('InProgress', ownGame(83))
    setPhase('Reconnect')
    disconnect()
    await vi.advanceTimersByTimeAsync(3 * 60_000)

    // 15 分钟内客户端回来了，登录的却是另一个账号。
    if (order === 'early') {
      runInAction(() => {
        client.connectionState = 'connected'
        client.puuid = 'other-account'
      })
      setPhase('Lobby')
    } else {
      connect('None')
      await settle()
      signIn('other-account')
    }
    await vi.advanceTimersByTimeAsync(60_000)

    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()
    expect(sendEvent).not.toHaveBeenCalled()
    expect(missedGameId()).toBeNull()

    // 再换回原来的账号：那一局已经放弃，不再补。
    disconnect()
    connect('Lobby')
    signIn('self')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()
  })

  it('stops answering for a game it brought up once another account signs in', async () => {
    const { nativeWindow, setPhase, disconnect, reconnect, getGame, missedGameId } = await launch()
    getGame.mockResolvedValue(inHistory(84))
    setPhase('InProgress', ownGame(84))
    setPhase('TerminatedInError')
    setPhase('None')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)
    expect(missedGameId()).toBe(84)

    disconnect()
    expect(missedGameId()).toBeNull()
    reconnect('None', 'other-account')
    await settle()
    expect(missedGameId()).toBeNull()
  })

  it('does not show a game a second time when its end-of-game phase arrives late', async () => {
    const { nativeWindow, setPhase, disconnect, reconnect, getGame, sendEvent } = await launch()
    getGame.mockResolvedValue(inHistory(85))
    setPhase('InProgress', ownGame(85))
    disconnect()
    reconnect('None')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)

    // 用户看完关掉了；客户端这时才补上这一局的结算阶段。
    nativeWindow.hide()
    setPhase('PreEndOfGame', ownGame(85))
    setPhase('EndOfGame')
    await settle()
    expect(nativeWindow.isVisible()).toBe(false)
    expect(sendEvent).toHaveBeenCalledTimes(1)

    // 下一局的结算照常弹。
    setPhase('InProgress', ownGame(86))
    setPhase('PreEndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)
  })

  it('shows a normal ending once even when the phase leaves and comes back', async () => {
    const { nativeWindow, setPhase, getGame } = await launch()
    setPhase('InProgress', ownGame(87))
    setPhase('PreEndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)

    nativeWindow.hide()
    setPhase('Lobby')
    setPhase('EndOfGame')
    await settle()

    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()
  })

  it.each([
    ['a custom game', ownGame(73, { isCustomGame: true })],
    ['the practice tool', ownGame(73, { queue: { id: -1, gameMode: 'PRACTICETOOL' } })],
    ['a queue without an id', ownGame(73, { queue: { id: 0, gameMode: 'CLASSIC' } })],
    [
      'Teamfight Tactics',
      ownGame(73, { queue: { id: 1100, gameMode: 'TFT', type: 'RANKED_TFT', isCustom: false } })
    ],
    ['a game somebody else is playing', ownGame(73, { teamOne: [{ puuid: 'stranger' }] })]
  ])('never shows it for %s', async (_name, session) => {
    const { nativeWindow, setPhase, getGame } = await launch()
    getGame.mockResolvedValue(inHistory(73))
    setPhase('InProgress', session)
    setPhase('WaitingForStats')
    setPhase('TerminatedInError')
    setPhase('None')
    setPhase('Lobby')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(getGame).not.toHaveBeenCalled()
    expect(nativeWindow.isVisible()).toBe(false)
  })

  it('never comes up over champion select or the next game, and not for the old game afterwards', async () => {
    const { nativeWindow, setPhase, getGame, sendEvent } = await launch()
    let answer!: (value: { data: unknown }) => void
    getGame.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    setPhase('InProgress', ownGame(74))
    setPhase('TerminatedInError')
    setPhase('Lobby')
    await settle()
    expect(getGame).toHaveBeenCalledTimes(1)

    // 战绩的答案回来时已经进了选人。
    setPhase('ChampSelect')
    answer(inHistory(74))
    getGame.mockResolvedValue(inHistory(74))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(nativeWindow.isVisible()).toBe(false)

    setPhase('InProgress', ownGame(75))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(nativeWindow.isVisible()).toBe(false)

    // 下一局正常结算：弹的是它；关掉以后回大厅，旧的那一局不再补。
    setPhase('PreEndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)
    nativeWindow.hide()
    setPhase('Lobby')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(nativeWindow.isVisible()).toBe(false)
    expect(sendEvent).not.toHaveBeenCalled()
    expect(getGame).toHaveBeenCalledTimes(1)
  })

  it('never shows one game twice', async () => {
    const { nativeWindow, setPhase, getGame, sendEvent } = await launch()
    getGame.mockResolvedValue(inHistory(76))
    setPhase('InProgress', ownGame(76))
    setPhase('TerminatedInError')
    setPhase('None')
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)

    nativeWindow.hide()
    setPhase('Lobby')
    setPhase('Matchmaking')
    setPhase('Lobby')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(nativeWindow.isVisible()).toBe(false)
    expect(sendEvent).toHaveBeenCalledTimes(1)
    expect(getGame).toHaveBeenCalledTimes(1)
  })

  it('leaves a game with a normal ending to the end-of-game phase alone', async () => {
    const { nativeWindow, setPhase, getGame, sendEvent } = await launch()
    getGame.mockResolvedValue(inHistory(77))
    setPhase('InProgress', ownGame(77))
    setPhase('Reconnect')
    setPhase('WaitingForStats')
    setPhase('PreEndOfGame')
    setPhase('EndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)

    nativeWindow.hide()
    setPhase('Lobby')
    setPhase('None')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('gives up on a game that is still not in match history after fifteen minutes', async () => {
    const { nativeWindow, setPhase, getGame } = await launch()
    setPhase('InProgress', ownGame(78))
    setPhase('TerminatedInError')
    setPhase('None')
    await vi.advanceTimersByTimeAsync(
      POST_GAME_MISSED_GAME_MAX_AGE_MS + POST_GAME_MISSED_GAME_POLL_MS
    )
    const asked = getGame.mock.calls.length
    expect(asked).toBeGreaterThan(10)

    // 很久以后才读得到、或者才重新回到大厅：都不再弹旧对局。
    getGame.mockResolvedValue(inHistory(78))
    setPhase('Lobby')
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).toHaveBeenCalledTimes(asked)
  })

  it('does not show an old game when the client only comes back much later', async () => {
    const { nativeWindow, setPhase, disconnect, reconnect, getGame } = await launch()
    getGame.mockResolvedValue(inHistory(79))
    setPhase('InProgress', ownGame(79))
    disconnect()
    await vi.advanceTimersByTimeAsync(POST_GAME_MISSED_GAME_MAX_AGE_MS + 1_000)

    reconnect('None')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()
  })

  it('treats coming back into the same game as the game still running', async () => {
    const { nativeWindow, setPhase, disconnect, reconnect, getGame, sendEvent } = await launch()
    setPhase('InProgress', ownGame(80))
    disconnect()
    // 客户端重开：先是 None，随后发现对局还在。
    reconnect('None')
    await settle()
    expect(getGame).toHaveBeenCalledTimes(1)

    getGame.mockResolvedValue(inHistory(80))
    setPhase('Reconnect', ownGame(80))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).toHaveBeenCalledTimes(1)

    setPhase('PreEndOfGame')
    expect(nativeWindow.isVisible()).toBe(true)
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('stays away while the popup is switched off, and tells the popup which game it brought up', async () => {
    const { postGameWindow, nativeWindow, setPhase, getGame, missedGameId } = await launch()
    getGame.mockResolvedValue(inHistory(81))
    postGameWindow.settings.setAutoShow(false)
    setPhase('InProgress', ownGame(81))
    setPhase('TerminatedInError')
    setPhase('None')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(nativeWindow.isVisible()).toBe(false)
    expect(getGame).not.toHaveBeenCalled()
    expect(missedGameId()).toBeNull()

    postGameWindow.settings.setAutoShow(true)
    await settle()
    expect(nativeWindow.isVisible()).toBe(true)
    expect(missedGameId()).toBe(81)

    // 进入下一次选人后，这一局让位。
    setPhase('ChampSelect')
    expect(missedGameId()).toBeNull()
  })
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
