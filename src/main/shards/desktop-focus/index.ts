import helperExecutablePath from '@resources/akari-desktop-focus.exe?asset&asarUnpack'
import { IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import { app } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'

import { AkariIpcMain } from '../ipc'
import { LeagueClientMain } from '../league-client'
import { AkariLogger, LoggerFactoryMain } from '../logger-factory'
import { MobxUtilsMain } from '../mobx-utils'
import { SettingFactoryMain } from '../setting-factory'
import { SetterSettingService } from '../setting-factory/setter-setting-service'
import {
  DESKTOP_FOCUS_MAIN_NAMESPACE,
  DESKTOP_FOCUS_MARKER_FILE,
  type DesktopFocusMainContext
} from './context'
import { DesktopFocusController } from './desktop-focus-controller'
import { DesktopFocusHelperExecutor } from './helper-executor'
import { DesktopFocusIpcHandlers } from './ipc-handlers'
import { DesktopFocusSettings, DesktopFocusState } from './state'

/**
 * [lolps] 对局时保持桌面干净（见 context.ts 说明）
 */
@Shard(DesktopFocusMain.id)
export class DesktopFocusMain implements IAkariShardInitDispose {
  static id = DESKTOP_FOCUS_MAIN_NAMESPACE

  public readonly settings = new DesktopFocusSettings()
  public readonly state = new DesktopFocusState()

  private readonly _logger: AkariLogger
  private readonly _settingService: SetterSettingService<DesktopFocusSettings>
  private readonly _context: DesktopFocusMainContext
  private readonly _helperExecutor: DesktopFocusHelperExecutor
  private readonly _controller: DesktopFocusController
  private readonly _ipcHandlers: DesktopFocusIpcHandlers

  constructor(
    private readonly _ipc: AkariIpcMain,
    private readonly _leagueClient: LeagueClientMain,
    _loggerFactory: LoggerFactoryMain,
    private readonly _mobxUtils: MobxUtilsMain,
    _settingFactory: SettingFactoryMain
  ) {
    this._logger = _loggerFactory.create(DesktopFocusMain.id)
    this._settingService = _settingFactory.register(
      DesktopFocusMain.id,
      {
        hideDesktopIcons: { default: this.settings.hideDesktopIcons, schema: z.boolean() },
        blackBackdrop: { default: this.settings.blackBackdrop, schema: z.boolean() }
      },
      this.settings
    )

    this._context = {
      namespace: DesktopFocusMain.id,
      logger: this._logger,
      ipc: this._ipc,
      leagueClient: this._leagueClient,
      mobxUtils: this._mobxUtils,
      settings: this.settings,
      state: this.state
    }
    this._helperExecutor = new DesktopFocusHelperExecutor({
      executablePath: helperExecutablePath,
      markerPath: join(app.getPath('userData'), DESKTOP_FOCUS_MARKER_FILE),
      parentProcessId: process.pid,
      logger: this._logger
    })
    this._controller = new DesktopFocusController(this._context, this._helperExecutor, {
      ownProcessId: process.pid
    })
    this._ipcHandlers = new DesktopFocusIpcHandlers(this._context, this._controller)
  }

  async onInit() {
    await this._settingService.applyToState()

    this._mobxUtils.propSync(DesktopFocusMain.id, 'settings', this.settings, [
      'hideDesktopIcons',
      'blackBackdrop'
    ])
    this._mobxUtils.propSync(DesktopFocusMain.id, 'state', this.state, [
      'supported',
      'previewing',
      'helperUnavailable'
    ])

    this._controller.watch()
    this._ipcHandlers.register()
  }

  async onDispose() {
    await this._controller.dispose()
  }
}
