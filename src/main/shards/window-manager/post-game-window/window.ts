import icon from '@resources/LA_ICON.ico?asset&asarUnpack'
import { hasPostGameParticipant } from '@shared/shards/rank-log/participant'
import { getSgpServerId } from '@shared/utils/sgp'
import { screen } from 'electron'
import { compareShallow } from 'mobx'
import { z } from 'zod'

import { BaseAkariWindow } from '../base-akari-window'
import type { WindowManagerMainContext } from '../context'
import {
  MissedGameTracker,
  POST_GAME_END_PHASES,
  POST_GAME_IDLE_PHASES,
  POST_GAME_MISSED_GAME_POLL_MS,
  postGamePhase,
  postGameRoster,
  readOwnMatchmadeGame,
  readSessionGameId
} from './missed-game'
import { PostGameWindowSettings, PostGameWindowState } from './state'

/**
 * [lolps] 赛后小结弹窗（WeGame 式）
 *
 * 行为契约：
 *  - 平时不显示；对局结算（PreEndOfGame / EndOfGame）自动弹出在主屏右下角，置顶
 *  - 回大厅后保持显示，直到：用户关闭 / 自动收起超时 / 进入下一局选人或对局
 *  - 本人的匹配对局没走到结算阶段就结束（客户端在对局末尾关掉、掉线或出错）：等客户端连着、
 *    不在对局也不在选人，并且客户端战绩里读得到这一局时补弹一次。自定义和训练对局不补，
 *    同一局不弹两次，隔了很久才回来也不弹（见 missed-game.ts）
 *  - 内容（本局英雄头像、游戏 ID、胜负、时长、KDA、各玩家对局评分与 MVP/SVP/尽力局）
 *    由渲染层自行拉取本局战绩并计算，本类只管窗口生命周期
 */
export class AkariPostGameWindow extends BaseAkariWindow<
  PostGameWindowState,
  PostGameWindowSettings
> {
  static readonly NAMESPACE_SUFFIX = 'post-game-window'
  static readonly HTML_ENTRY = 'post-game-window.html'
  static readonly TITLE = 'League Akari - 赛后小结'
  static readonly BASE_WIDTH = 440
  static readonly BASE_HEIGHT = 780
  static readonly MIN_WIDTH = 440
  static readonly MIN_HEIGHT = 780
  static readonly SCREEN_MARGIN = 16

  private _autoCloseTimer: NodeJS.Timeout | null = null

  private readonly _missedGame = new MissedGameTracker()
  private _missedGameTimer: NodeJS.Timeout | null = null
  /** 每问一次战绩加一：答案回来时状态已经变了的那一次作废。 */
  private _missedGameCheck = 0
  /** 这次展示的账号、区服和对局，供补弹或客户端提前清空会话时找回。 */
  private _broughtUp: { gameId: number | null; owner: string } | null = null

  constructor(_context: WindowManagerMainContext) {
    const state = new PostGameWindowState()
    const settings = new PostGameWindowSettings()

    super(_context, AkariPostGameWindow.NAMESPACE_SUFFIX, state, settings, {
      baseWidth: AkariPostGameWindow.BASE_WIDTH,
      baseHeight: AkariPostGameWindow.BASE_HEIGHT,
      minWidth: AkariPostGameWindow.MIN_WIDTH,
      minHeight: AkariPostGameWindow.MIN_HEIGHT,
      htmlEntry: AkariPostGameWindow.HTML_ENTRY,
      rememberPosition: false,
      rememberSize: false,
      repositionWindowIfInvisible: false,
      settingSchema: {
        enabled: { default: settings.enabled, schema: z.boolean() },
        autoShow: { default: settings.autoShow, schema: z.boolean() },
        autoCloseSeconds: {
          default: settings.autoCloseSeconds,
          schema: z.number().int().min(0).max(900)
        }
      },
      browserWindowOptions: {
        title: AkariPostGameWindow.TITLE,
        icon: icon,
        show: false,
        backgroundColor: '#141416',
        fullscreenable: false,
        frame: false,
        maximizable: false,
        resizable: false,
        skipTaskbar: true,
        titleBarStyle: 'hidden',
        trafficLightPosition: { x: 8, y: 8 }
      }
    })
  }

  private _clearAutoClose() {
    if (this._autoCloseTimer) {
      clearTimeout(this._autoCloseTimer)
      this._autoCloseTimer = null
    }
  }

  private _armAutoClose() {
    this._clearAutoClose()
    const seconds = this.settings.autoCloseSeconds
    if (seconds > 0) {
      this._autoCloseTimer = setTimeout(() => {
        this._autoCloseTimer = null
        this.hide()
      }, seconds * 1000)
    }
  }

  /** 每次弹出都放到主屏工作区右下角（WeGame 同款位置） */
  private _moveToBottomRight() {
    const win = this._window
    if (!win || win.isDestroyed()) return
    try {
      const { workArea } = screen.getPrimaryDisplay()
      const [w, currentHeight] = win.getSize()
      const margin = AkariPostGameWindow.SCREEN_MARGIN
      // 矮屏幕（例如 1080p 配 150% 缩放，工作区只有约 672 高）放不下整个窗口：
      // 高度不超过工作区、顶边不越出工作区，否则带关闭按钮和拖动区的标题栏会跑到屏幕外面
      const h = Math.min(AkariPostGameWindow.BASE_HEIGHT, workArea.height)
      if (h !== currentHeight) {
        win.setMinimumSize(w, h)
        win.setSize(w, h)
      }
      win.setPosition(
        Math.round(workArea.x + workArea.width - w - margin),
        Math.round(Math.max(workArea.y, workArea.y + workArea.height - h - margin))
      )
    } catch {}
  }

  private _clearMissedGameTimer() {
    if (this._missedGameTimer) {
      clearTimeout(this._missedGameTimer)
      this._missedGameTimer = null
    }
  }

  /** 现在登录的账号；断开或刚连上、账号信息还没到时为空。 */
  private _signedInPuuid() {
    const { data, state } = this._context.leagueClient
    const id = data.summoner.me?.puuid
    return state.connectionState === 'connected' && id?.trim() && !/^0+(?:-0+)*$/.test(id) ? id : ''
  }

  private _owner() {
    const puuid = this._signedInPuuid()
    const { auth } = this._context.leagueClient.state
    if (!puuid || !auth) return ''
    const server = getSgpServerId(auth.region, auth.rsoPlatformId)
    return server.trim() && !/^TENCENT_?$/.test(server.trim()) ? `${server}:${puuid}` : ''
  }

  private _present(gameId: number | null, owner: string, notify: boolean) {
    if (gameId && !this._missedGame.claim(gameId, owner)) return
    if (this._broughtUp?.owner === owner) {
      if (!gameId) return
      // 结算阶段先到，编号随后才到。补登记就好，不重置计时或重新打开用户关掉的窗口。
      if (!this._broughtUp.gameId) {
        this._broughtUp.gameId = gameId
        if (this.state.show) this._ipc.sendEvent(this._namespace, 'show-missed-game', gameId)
        return
      }
    }
    this._broughtUp = { gameId, owner }
    this._moveToBottomRight()
    this.showOrRestore(true)
    this._armAutoClose()
    if (notify && gameId) this._ipc.sendEvent(this._namespace, 'show-missed-game', gameId)
  }

  /** 客户端连着、知道登录的是谁、不在对局里也不在选人，而且弹窗本身可以自动弹。 */
  private _canShowMissedGame() {
    const { data, state } = this._context.leagueClient
    return (
      this.settings.enabled &&
      this.settings.autoShow &&
      this.state.ready &&
      state.connectionState === 'connected' &&
      !!this._owner() &&
      POST_GAME_IDLE_PHASES.has(
        postGamePhase(data.gameflow.phase, data.gameflow.session?.phase) ?? ''
      )
    )
  }

  /**
   * 有一局没走结算就结束了：现在能弹的话，先问客户端战绩里有没有它，读得到才弹。
   * 读不到就过一会儿再问；期间进了选人、对局、断开连接或换了账号，这一次作废。
   * 只为打这一局的那个账号弹：登录的是别人，或者还不知道是谁，都不弹。
   */
  private async _checkMissedGame() {
    this._clearMissedGameTimer()
    const check = ++this._missedGameCheck
    const owner = this._owner()
    const puuid = this._signedInPuuid()
    const gameId = this._missedGame.candidate(Date.now(), owner)
    if (gameId === null || !this._canShowMissedGame()) {
      return
    }

    let isReadable = false
    try {
      const { data } = await this._context.leagueClient.api.matchHistory.getGame(gameId)
      isReadable = data?.gameId === gameId && hasPostGameParticipant(data, puuid)
    } catch {
      // 战绩里还没有这一局（对局可能还没真正结束），或客户端暂时答不上来
    }

    if (
      check !== this._missedGameCheck ||
      owner !== this._owner() ||
      this._missedGame.candidate(Date.now(), owner) !== gameId ||
      !this._canShowMissedGame()
    ) {
      return
    }
    if (!isReadable) {
      this._missedGameTimer = setTimeout(() => {
        this._missedGameTimer = null
        void this._checkMissedGame()
      }, POST_GAME_MISSED_GAME_POLL_MS)
      return
    }
    this._logger.info('Showing the summary of a game that ended without an end-of-game phase')
    this._present(gameId, owner, true)
  }

  private _watchPostGameWindow() {
    // 对局编号、队列、名单、登录信息和窗口就绪可能分批到来，放在同一个监听里按实际顺序处理。
    this._context.mobxUtils.reaction(
      () => {
        const { data, state } = this._context.leagueClient
        return [
          state.connectionState === 'connected'
            ? postGamePhase(data.gameflow.phase, data.gameflow.session?.phase)
            : null,
          readSessionGameId(data.gameflow.session),
          readOwnMatchmadeGame(data.gameflow.session, this._signedInPuuid()),
          this._owner(),
          postGameRoster(data.gameflow.session, this._signedInPuuid()),
          this.settings.enabled && this.settings.autoShow && this.state.ready
        ] as const
      },
      ([phase, sessionId, own, owner, roster, ready]) => {
        this._missedGame.observe(phase, sessionId, own, owner, Date.now(), roster)
        const busy =
          phase &&
          [
            'ChampSelect',
            'GameStart',
            'InProgress',
            'Reconnect',
            'WaitingForStats',
            'WatchInProgress'
          ].includes(phase)
        const switched = this._broughtUp && this._broughtUp.owner !== owner
        if (busy || switched || !owner || this._missedGame.blocked || !this.settings.enabled) {
          this._broughtUp = null
          this._clearAutoClose()
          this.hide()
        }
        if (
          phase &&
          POST_GAME_END_PHASES.has(phase) &&
          ready &&
          owner &&
          !switched &&
          !this._missedGame.blocked
        ) {
          const id = sessionId ?? this._missedGame.ended(Date.now(), owner)
          this._present(id, owner, !sessionId)
        }
        void this._checkMissedGame()
      },
      { equals: compareShallow, fireImmediately: true }
    )

    // 弹窗问「补弹的是哪一局」：只回答给打这一局的那个账号
    this._ipc.onCall(this._namespace, 'getMissedGame', (_event, expectedOwner?: string) =>
      this.state.show &&
      this._broughtUp &&
      this._broughtUp.owner === this._owner() &&
      (expectedOwner === undefined || expectedOwner === this._broughtUp.owner)
        ? this._broughtUp.gameId
        : null
    )

    this._context.mobxUtils.reaction(
      () =>
        [this.settings.enabled, this._context.windowManager.state.isManagerFinishedInit] as const,
      ([enabled, finishedInit]) => {
        if (!finishedInit) {
          return
        }
        if (enabled) {
          this.createWindow()
        } else {
          this._clearAutoClose()
          this.close(true)
        }
      },
      { fireImmediately: true, delay: 500, equals: compareShallow }
    )

    this._ipc.onCall(this._namespace, 'winop', (_e, op: { action: string }) => {
      switch (op?.action) {
        case 'hide':
          this._clearAutoClose()
          this.hide()
          break
        case 'close':
          this._clearAutoClose()
          this.hide()
          break
      }
    })
  }

  override async onInit() {
    await super.onInit()
    this._watchPostGameWindow()
  }

  override async onDispose() {
    this._clearAutoClose()
    this._clearMissedGameTimer()
    this._missedGameCheck++
    await super.onDispose()
  }

  protected override getSettingPropKeys() {
    return ['enabled', 'autoShow', 'autoCloseSeconds'] as const
  }
}
