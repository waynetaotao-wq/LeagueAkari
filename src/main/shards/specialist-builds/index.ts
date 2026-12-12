import { IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import { SPECIALIST_BUILDS_MAIN_NAMESPACE } from '@shared/shards/specialist-builds'
import { app } from 'electron'
import { join } from 'node:path'

import { ChampionDataMain } from '../champion-data'
import { AkariIpcMain } from '../ipc'
import { LoggerFactoryMain } from '../logger-factory'
import { NetworkMain } from '../network'
import { WindowManagerMain } from '../window-manager'
import { HistoryCacheLoader } from './history-cache'
import { SpecialistHistoryController } from './history-controller'
import { registerSpecialistBuildsIpc } from './ipc-handlers'

@Shard(SpecialistBuildsMain.id)
export class SpecialistBuildsMain implements IAkariShardInitDispose {
  static id = SPECIALIST_BUILDS_MAIN_NAMESPACE
  private readonly _history: SpecialistHistoryController

  constructor(
    private readonly _ipc: AkariIpcMain,
    network: NetworkMain,
    loggerFactory: LoggerFactoryMain,
    windows: WindowManagerMain,
    sources: ChampionDataMain
  ) {
    const logger = loggerFactory.create(SpecialistBuildsMain.id)
    this._history = new SpecialistHistoryController({
      fetch: (url, init) => network.fetch(url, init),
      enabled: () =>
        windows.opggWindow.settings.enabled && sources.state.availability.sources.opgg.enabled,
      version: app.getVersion(),
      cache: new HistoryCacheLoader(
        join(app.getPath('userData'), 'specialist-builds', 'zed-kr-v1.json')
      ),
      notify: () => this._ipc.sendEvent(SpecialistBuildsMain.id, 'history-updated'),
      warn: (message) => logger.warn(message)
    })
  }

  async onInit() {
    registerSpecialistBuildsIpc(this._ipc, this._history)
    this._history.start()
  }

  async onDispose() {
    this._history.dispose()
  }
}
