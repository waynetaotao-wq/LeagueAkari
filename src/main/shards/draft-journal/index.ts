import { IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import { z } from 'zod'

import { AkariIpcMain } from '../ipc'
import { LeagueClientMain } from '../league-client'
import { AkariLogger, LoggerFactoryMain } from '../logger-factory'
import { MobxUtilsMain } from '../mobx-utils'
import { OngoingGameMain } from '../ongoing-game'
import { SettingFactoryMain } from '../setting-factory'
import { SetterSettingService } from '../setting-factory/setter-setting-service'
import { SgpMain } from '../sgp'
import { StorageMain } from '../storage'
import { DraftAdviceRecordController } from './advice-record-controller'
import { DraftJournalClientDataLoader } from './client-data-loader'
import { DRAFT_JOURNAL_MAIN_NAMESPACE, type DraftJournalMainContext } from './context'
import { DraftJournalIpcHandlers } from './ipc-handlers'
import { DraftJournalEntityLoader } from './journal-entity-loader'
import { DraftOwnAccountsController } from './own-accounts-controller'
import { DraftReviewController } from './review-controller'
import { DraftJournalLiveState, DraftJournalSettings, DraftJournalState } from './state'

/**
 * [lolps] 选人记录（见 context.ts 说明）
 */
@Shard(DraftJournalMain.id)
export class DraftJournalMain implements IAkariShardInitDispose {
  static id = DRAFT_JOURNAL_MAIN_NAMESPACE

  public readonly state = new DraftJournalState()
  public readonly live = new DraftJournalLiveState()
  public readonly settings = new DraftJournalSettings()
  private readonly _settingService: SetterSettingService<DraftJournalSettings>

  private readonly _logger: AkariLogger
  private readonly _context: DraftJournalMainContext
  private readonly _ownAccounts: DraftOwnAccountsController
  private readonly _records: DraftAdviceRecordController
  private readonly _reviews: DraftReviewController
  private readonly _ipcHandlers: DraftJournalIpcHandlers

  constructor(
    private readonly _ipc: AkariIpcMain,
    private readonly _leagueClient: LeagueClientMain,
    _loggerFactory: LoggerFactoryMain,
    private readonly _mobxUtils: MobxUtilsMain,
    private readonly _ongoingGame: OngoingGameMain,
    settingFactory: SettingFactoryMain,
    private readonly _sgp: SgpMain,
    private readonly _storage: StorageMain
  ) {
    this._logger = _loggerFactory.create(DraftJournalMain.id)
    this._settingService = settingFactory.register(
      DraftJournalMain.id,
      {
        learningEnabled: { default: this.settings.learningEnabled, schema: z.boolean() }
      },
      this.settings
    )
    this._context = {
      namespace: DraftJournalMain.id,
      logger: this._logger,
      ipc: this._ipc,
      mobxUtils: this._mobxUtils,
      leagueClient: this._leagueClient,
      sgp: this._sgp,
      storage: this._storage,
      state: this.state,
      live: this.live,
      // The list the draft history loader of the ongoing-game shard reads from.
      ownAccountLinks: this._ongoingGame.draftOwnAccountLinks,
      now: () => Date.now()
    }
    const entities = new DraftJournalEntityLoader(this._storage)
    const client = new DraftJournalClientDataLoader(this._context)
    this._ownAccounts = new DraftOwnAccountsController(this._context, entities, client)
    this._records = new DraftAdviceRecordController(this._context, entities, client)
    this._reviews = new DraftReviewController(
      this._context,
      entities,
      () =>
        this.settings.learningEnabled &&
        this._ongoingGame.settings.enabled &&
        !this._ongoingGame.state.draft
    )
    this._ipcHandlers = new DraftJournalIpcHandlers(
      this._context,
      this._ownAccounts,
      this._records,
      this._reviews
    )
  }

  async onInit() {
    await this._settingService.applyToState()
    this._mobxUtils.propSync(DraftJournalMain.id, 'settings', this.settings, ['learningEnabled'])
    this.state.setAvailable(this._storage.isDraftJournalSchemaReady)

    this._mobxUtils.propSync(DraftJournalMain.id, 'state', this.state, [
      'available',
      'accounts',
      'linkedMastery',
      'revision'
    ])
    this._mobxUtils.propSync(DraftJournalMain.id, 'live', this.live, ['summary', 'choices'])
    this._ipcHandlers.register()

    // Following the champion select, the advice for the other windows and the shared manual
    // choices need no table: they work even when the tables could not be installed.
    this._records.watch()
    if (this.state.available) {
      this._ownAccounts.watch()
      this._reviews.watch()
    } else {
      // The advisor itself needs none of this and keeps working.
      this._logger.warn('Draft journal tables are unavailable, accounts and records stay off')
    }
  }

  async onDispose() {
    this._reviews.dispose()
    this._records.dispose()
    this._ownAccounts.dispose()
  }
}
