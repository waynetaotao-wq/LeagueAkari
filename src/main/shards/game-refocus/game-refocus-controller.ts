import { NATIVE_SUPPORT, getPidsByName, isProcessForeground } from '@main/native'
import { riotId, summonerName } from '@shared/utils/name'
import { compareShallow, runInAction } from 'mobx'
import { spawn } from 'node:child_process'

import {
  GAME_REFOCUS_LEAD_SECONDS,
  GAME_REFOCUS_MIN_ACTIVATE_GAP_MS,
  GAME_REFOCUS_POLL_ALIVE_MS,
  GAME_REFOCUS_POLL_DEAD_MS,
  type GameRefocusMainContext
} from './context'
import {
  RespawnRefocusTracker,
  buildActivateWindowScript,
  encodePowershellCommand,
  shouldActivate
} from './refocus-logic'

const GAME_CLIENT_PROCESS_NAME = 'League of Legends.exe'

export class GameRefocusController {
  private _timerId: NodeJS.Timeout | null = null
  private _isStarted = false
  private _pollSeq = 0
  private _lastActivateAt = 0
  private _activating = false
  /** 本局按进程名找到的游戏进程 pid（见 _isGameInFront） */
  private _gamePids: number[] = []
  private readonly _tracker = new RespawnRefocusTracker(GAME_REFOCUS_LEAD_SECONDS)

  constructor(private readonly context: GameRefocusMainContext) {}

  watch() {
    this.context.state.setSupported(process.platform === 'win32')
    this._watchGameflow()
  }

  dispose() {
    this._stopPoll()
  }

  applyEnabledSettingSideEffect(enabled: boolean) {
    if (enabled && this._isInProgress()) {
      this._startPoll()
    } else if (!enabled) {
      this._stopPoll()
    }
  }

  private _isInProgress() {
    return this.context.leagueClient.data.gameflow.phase === 'InProgress'
  }

  private _watchGameflow() {
    const { leagueClient, mobxUtils, settings } = this.context

    mobxUtils.reaction(
      () => [leagueClient.data.gameflow.phase, settings.enabled],
      ([phase, enabled]) => {
        if (phase === 'InProgress' && enabled && this.context.state.supported) {
          this._startPoll()
        } else {
          // 加载、重连、结算、大厅、秒退：一律停止并复位，本局痕迹不带入下一局
          this._stopPoll()
        }
      },
      { equals: compareShallow, fireImmediately: true }
    )
  }

  private _startPoll() {
    if (this._isStarted) return
    this._isStarted = true
    this._tracker.reset()
    // 每局开始都重新按进程名找游戏进程，不沿用上一局的 pid
    this._gamePids = []
    this._lastActivateAt = 0
    runInAction(() => this.context.state.setLastTriggeredAt(0))
    this.context.logger.info('[GameRefocus] polling started')
    this._scheduleNext(0)
  }

  private _stopPoll() {
    if (!this._isStarted) return
    this._isStarted = false
    this._pollSeq++
    if (this._timerId) {
      clearTimeout(this._timerId)
      this._timerId = null
    }
    this._tracker.reset()
    this.context.logger.info('[GameRefocus] polling stopped')
  }

  /** 用 setTimeout 链而非 setInterval：死亡时加密轮询、失败时不堆积 */
  private _scheduleNext(delayMs: number) {
    if (!this._isStarted) return
    const seq = ++this._pollSeq
    this._timerId = setTimeout(async () => {
      if (seq !== this._pollSeq || !this._isStarted) return
      const wasDead = await this._pollOnce()
      if (seq !== this._pollSeq || !this._isStarted) return
      this._scheduleNext(wasDead ? GAME_REFOCUS_POLL_DEAD_MS : GAME_REFOCUS_POLL_ALIVE_MS)
    }, delayMs)
  }

  /** @returns 本人当前是否处于死亡状态（决定下一次轮询间隔） */
  private async _pollOnce(): Promise<boolean> {
    const { gameClient, leagueClient } = this.context
    const me = leagueClient.data.summoner.me
    if (!me) return false

    try {
      const playerList = (await gameClient.api.getLiveClientDataPlayerList()).data
      const self = playerList.find((p) => {
        if (p.riotId) return p.riotId === riotId(me)
        if (p.summonerName) return summonerName(p.summonerName) === riotId(me)
        return p.summonerName === me.internalName
      })
      // 观战 / 回放 / 列表未就绪：找不到本人即不动作
      if (!self) return false

      // 无法判断前台（未提权）时按“人在游戏里”算：每次死亡都切回一次，与设置页的说明一致
      const gameInFront = NATIVE_SUPPORT.isProcessForeground.available
        ? await this._isGameInFront()
        : true
      const decision = this._tracker.observe({
        isDead: !!self.isDead,
        respawnTimer: Number(self.respawnTimer) || 0,
        gameInFront
      })
      if (decision === 'fire') {
        void this._activateGameWindow()
      }
      return !!self.isDead
    } catch {
      // 加载中 / 游戏进程尚未开放本地接口：静默等待下一次
      return false
    }
  }

  /**
   * 游戏窗口此刻是否在最前面。
   *
   * 只问系统“最前面的窗口属于哪个进程”，再和按进程名找到的游戏进程比 pid，全程不打开游戏进程的句柄。
   * 记住的 pid 不在最前面时（人切走了，或者那是已经退出的进程）按进程名重新找一次再比；
   * 不去问旧 pid “是否还在运行”——已退出的进程只要还被别的程序引用着，那个回答就一直是“在”。
   */
  private async _isGameInFront(): Promise<boolean> {
    if (this._gamePids.some((pid) => isProcessForeground(pid))) {
      return true
    }
    this._gamePids = await getPidsByName(GAME_CLIENT_PROCESS_NAME)
    return this._gamePids.some((pid) => isProcessForeground(pid))
  }

  private async _activateGameWindow() {
    if (this._activating) return
    const now = Date.now()
    if (now - this._lastActivateAt < GAME_REFOCUS_MIN_ACTIVATE_GAP_MS) return
    this._activating = true
    try {
      // 本来就在游戏里：不做任何事（前台判断需要提权；无法判断时保守地执行激活，
      // 对已在前台的窗口激活等价于无操作）
      const foregroundKnown = NATIVE_SUPPORT.isProcessForeground.available
      const gameIsForeground = foregroundKnown ? await this._isGameInFront() : false
      if (!shouldActivate(foregroundKnown, gameIsForeground)) {
        this.context.logger.info('[GameRefocus] game already in foreground, skip')
        return
      }

      const pids = await getPidsByName(GAME_CLIENT_PROCESS_NAME)
      if (pids.length === 0) {
        this.context.logger.warn('[GameRefocus] game client process not found')
        return
      }

      this._lastActivateAt = now
      await this._runActivateScript(pids[0])
      runInAction(() => this.context.state.setLastTriggeredAt(Date.now()))
      this.context.logger.info(`[GameRefocus] activated game window pid=${pids[0]}`)
    } catch (error) {
      this.context.logger.warn(`[GameRefocus] activate failed: ${String(error)}`)
    } finally {
      this._activating = false
    }
  }

  private _runActivateScript(pid: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const encoded = encodePowershellCommand(buildActivateWindowScript(pid))
      const child = spawn(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          encoded
        ],
        { windowsHide: true, stdio: 'ignore' }
      )
      const guard = setTimeout(() => {
        child.kill()
        reject(new Error('activate script timeout'))
      }, 8000)
      child.once('error', (error) => {
        clearTimeout(guard)
        reject(error)
      })
      child.once('close', (code) => {
        clearTimeout(guard)
        // 脚本两条路都没激活成功（或 PowerShell 被拦下）时退出码非 0：不能当作“已切回”
        if (code === 0) {
          resolve()
        } else {
          reject(new Error(`activate script exited with code ${code}`))
        }
      })
    })
  }
}
