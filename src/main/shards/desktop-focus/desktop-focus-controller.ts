import type {
  DesktopFocusPreviewResult,
  DesktopFocusRestoreResult
} from '@shared/shards/desktop-focus'
import { isInActiveGame } from '@shared/types/league-client/gameflow'
import { compareShallow, runInAction } from 'mobx'

import {
  DESKTOP_FOCUS_GAME_PROCESS_NAMES,
  DESKTOP_FOCUS_PREVIEW_MS,
  DESKTOP_FOCUS_RESTART_DELAYS_MS,
  type DesktopFocusMainContext
} from './context'
import type {
  DesktopFocusHelperRunner,
  DesktopFocusHelperSession,
  DesktopFocusHelperSpec
} from './helper-executor'
import { isDesktopFocusSupported } from './platform'

export interface DesktopFocusControllerOptions {
  /** 本程序主进程的编号：预览时把自己的窗口当作游戏窗口。 */
  ownProcessId: number
  platform?: NodeJS.Platform
}

/**
 * [lolps] 决定小助手什么时候该在运行（见 context.ts 说明）。
 *
 * 该不该运行只由三样东西决定：对局阶段、两个开关、是否正在预览。任何一样变了就重新对一遍：
 * 该停的先停稳，再启动新的。所有启动和停止排成一条队，不会有两个小助手同时在动桌面。
 */
export class DesktopFocusController {
  private _session: DesktopFocusHelperSession | null = null
  private _runningKey: string | null = null

  /** 失败次数是针对这一个任务记的；任务一变就清零。 */
  private _wantedKey: string | null = null
  private _failures = 0
  private _abandoned = false
  private _retryAt = 0
  private _retryTimer: NodeJS.Timeout | null = null

  private _previewTimer: NodeJS.Timeout | null = null
  private _needsRepair = false
  private _paused = false
  private _disposed = false

  private _drainPromise: Promise<void> | null = null
  private _drainAgain = false

  constructor(
    private readonly _context: DesktopFocusMainContext,
    private readonly _runner: DesktopFocusHelperRunner,
    private readonly _options: DesktopFocusControllerOptions
  ) {}

  watch() {
    const { leagueClient, mobxUtils, settings, state } = this._context

    const supported = isDesktopFocusSupported(this._options.platform)
    state.setSupported(supported)
    if (!supported) return

    // 上一次运行时如果小助手和主进程一起被结束，图标可能还藏着：开工前先补上。
    this._needsRepair = true

    mobxUtils.reaction(
      () =>
        [
          leagueClient.data.gameflow.phase,
          settings.hideDesktopIcons,
          settings.blackBackdrop,
          state.previewing
        ] as const,
      () => void this._drain(),
      { equals: compareShallow, fireImmediately: true }
    )
  }

  /** 把本程序的窗口当作游戏窗口演示几秒，按当前两个开关的状态生效。 */
  preview(): DesktopFocusPreviewResult {
    const { settings, state } = this._context

    if (!state.supported || this._disposed) return 'unsupported'
    if (!settings.hideDesktopIcons && !settings.blackBackdrop) return 'nothing-enabled'

    if (this._previewTimer) clearTimeout(this._previewTimer)
    this._previewTimer = setTimeout(() => {
      this._previewTimer = null
      runInAction(() => state.setPreviewing(false))
    }, DESKTOP_FOCUS_PREVIEW_MS)
    runInAction(() => state.setPreviewing(true))

    return 'started'
  }

  /**
   * 用户手动要求恢复桌面图标。先让正在工作的小助手自己恢复并退出，再做一次不看标记的恢复；
   * 之后该运行的话再把小助手启动起来。
   */
  async restoreNow(): Promise<DesktopFocusRestoreResult> {
    if (!this._context.state.supported || this._disposed) return 'unsupported'

    this._paused = true
    try {
      await this._drain()
      return await this._runner.restore(true)
    } finally {
      this._paused = false
      void this._drain()
    }
  }

  async dispose() {
    this._disposed = true
    if (this._previewTimer) {
      clearTimeout(this._previewTimer)
      this._previewTimer = null
    }
    this._clearRetryTimer()
    await this._drain()
  }

  private _desiredSpec(): DesktopFocusHelperSpec | null {
    const { leagueClient, settings, state } = this._context

    if (this._disposed || this._paused || !state.supported) return null

    const { hideDesktopIcons: hideIcons, blackBackdrop: backdrop } = settings
    if (!hideIcons && !backdrop) return null

    if (state.previewing) {
      return {
        hideIcons,
        backdrop,
        gameProcessNames: [],
        targetProcessId: this._options.ownProcessId
      }
    }

    if (!isInActiveGame(leagueClient.data.gameflow.phase)) return null

    return { hideIcons, backdrop, gameProcessNames: DESKTOP_FOCUS_GAME_PROCESS_NAMES }
  }

  /** 排队重新对一遍；返回的承诺在这一次请求处理完之后兑现。 */
  private _drain(): Promise<void> {
    if (this._drainPromise) {
      this._drainAgain = true
      return this._drainPromise
    }

    this._drainPromise = this._runDrain().finally(() => {
      this._drainPromise = null
    })
    return this._drainPromise
  }

  private async _runDrain() {
    do {
      this._drainAgain = false

      if (this._needsRepair) {
        this._needsRepair = false
        await this._repair()
      }

      const spec = this._desiredSpec()
      const key = spec ? JSON.stringify(spec) : null

      if (key !== this._wantedKey) {
        // 换了任务（新的一局、开关变化、预览开始或结束）：之前的失败不再算数。
        this._wantedKey = key
        this._failures = 0
        this._abandoned = false
        this._retryAt = 0
        this._clearRetryTimer()
      }

      if (key === this._runningKey) continue

      if (this._session) {
        await this._stopSession()
        this._drainAgain = true
        continue
      }

      if (!spec || key === null || this._abandoned || Date.now() < this._retryAt) continue

      this._startSession(spec, key)
    } while (this._drainAgain)
  }

  private _startSession(spec: DesktopFocusHelperSpec, key: string) {
    const { logger, state } = this._context

    const session = this._runner.start(spec, {
      onReady: () => runInAction(() => state.setHelperUnavailable(false))
    })
    this._session = session
    this._runningKey = key
    logger.info(
      `[DesktopFocus] helper started (${spec.targetProcessId ? 'preview' : 'game'}; icons=${spec.hideIcons} backdrop=${spec.backdrop})`
    )

    void session.exited.then((exit) => {
      // 是我们让它走的：收尾由 _stopSession 负责。
      if (this._session !== session) return

      this._session = null
      this._runningKey = null
      if (!exit.clean) this._needsRepair = true
      // 一次都没开始工作就没了：多半是文件不在或被拦截，让界面如实告诉用户。
      if (!exit.started) runInAction(() => state.setHelperUnavailable(true))

      this._failures++
      const delay = DESKTOP_FOCUS_RESTART_DELAYS_MS[this._failures - 1]
      if (delay === undefined) {
        this._abandoned = true
        logger.warn(
          `[DesktopFocus] helper keeps exiting (code ${exit.code}); not starting it again until the next game or a settings change`
        )
      } else {
        this._retryAt = Date.now() + delay
        this._clearRetryTimer()
        this._retryTimer = setTimeout(() => {
          this._retryTimer = null
          void this._drain()
        }, delay)
        logger.warn(
          `[DesktopFocus] helper exited unexpectedly (code ${exit.code}); starting it again in ${delay} ms`
        )
      }

      // 不等重启：先把它可能留下的隐藏状态补回来。
      void this._drain()
    })
  }

  private async _stopSession() {
    const session = this._session
    if (!session) return

    this._session = null
    this._runningKey = null

    const clean = await session.stop()
    this._context.logger.info('[DesktopFocus] helper stopped')
    if (!clean) await this._repair()
  }

  /** 小助手没来得及自己恢复时补一次；没有标记文件时什么都不做。 */
  private async _repair() {
    const { logger } = this._context

    const result = await this._runner.restore(false)
    if (result === 'failed') logger.warn('[DesktopFocus] repair failed')
    else if (result !== 'nothing-to-restore') logger.info(`[DesktopFocus] repair: ${result}`)
  }

  private _clearRetryTimer() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer)
      this._retryTimer = null
    }
  }
}
