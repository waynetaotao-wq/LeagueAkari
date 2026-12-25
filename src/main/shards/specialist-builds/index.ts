import { IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import { SPECIALIST_BUILDS_MAIN_NAMESPACE } from '@shared/shards/specialist-builds'
import { app } from 'electron'
import { join } from 'node:path'

import { ChampionDataMain } from '../champion-data'
import { AkariIpcMain } from '../ipc'
import { LeagueClientMain } from '../league-client'
import { LoggerFactoryMain } from '../logger-factory'
import { MobxUtilsMain } from '../mobx-utils'
import { NetworkMain } from '../network'
import { WindowManagerMain } from '../window-manager'
import { HistoryCacheLoader } from './history-cache'
import { SpecialistHistoryController } from './history-controller'
import { registerSpecialistBuildsIpc } from './ipc-handlers'
import { SpecialistMatchController } from './match-controller'

@Shard(SpecialistBuildsMain.id)
export class SpecialistBuildsMain implements IAkariShardInitDispose {
  static id = SPECIALIST_BUILDS_MAIN_NAMESPACE
  private readonly _history: SpecialistHistoryController
  private readonly _match: SpecialistMatchController
  private readonly _enabled: () => boolean

  constructor(
    private readonly _ipc: AkariIpcMain,
    private readonly _leagueClient: LeagueClientMain,
    private readonly _mobxUtils: MobxUtilsMain,
    network: NetworkMain,
    loggerFactory: LoggerFactoryMain,
    windows: WindowManagerMain,
    sources: ChampionDataMain
  ) {
    const logger = loggerFactory.create(SpecialistBuildsMain.id)
    this._match = new SpecialistMatchController((message) => logger.info(message))
    this._enabled = () =>
      windows.opggWindow.settings.enabled && sources.state.availability.sources.opgg.enabled
    this._history = new SpecialistHistoryController({
      fetch: (url, init) => network.fetch(url, init),
      enabled: this._enabled,
      version: app.getVersion(),
      cache: new HistoryCacheLoader(
        join(app.getPath('userData'), 'specialist-builds', 'zed-kr-v1.json')
      ),
      notify: () => this._ipc.sendEvent(SpecialistBuildsMain.id, 'history-updated'),
      warn: (message) => logger.warn(message)
    })
  }

  async onInit() {
    this._mobxUtils.propSync(SpecialistBuildsMain.id, 'match', this._match.state, ['current'])
    this._match.watch(this._leagueClient, this._mobxUtils, this._enabled)
    registerSpecialistBuildsIpc(this._ipc, this._history, this._match)
    this._history.start()
  }

  async onDispose() {
    this._match.dispose()
    this._history.dispose()
  }
}
