import type { DraftAdvisor } from '@renderer-shared/components/ongoing-game-panel/flex-draft-advisor/use-draft-advisor'
import { Config, Dep, IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import {
  DRAFT_JOURNAL_MAIN_NAMESPACE,
  DRAFT_JOURNAL_RENDERER_NAMESPACE,
  type DraftAdviceRecordDto,
  type DraftAdviceSnapshot,
  type DraftAdviceSummary,
  type DraftManualChoices
} from '@shared/shards/draft-journal'
import type { DraftReviewGame } from '@shared/shards/draft-journal/review'

import { AkariIpcRenderer } from '../ipc'
import { PiniaMobxUtilsRenderer } from '../pinia-mobx-utils'
import { SettingUtilsRenderer } from '../setting-utils'
import { SetupInAppScopeRenderer } from '../setup-in-app-scope'
import { useDraftJournalStore } from './store'

export interface DraftJournalRendererConfig {
  /**
   * This window runs the draft advisor for the whole app: it writes the record of every champion
   * select and hands the first cards to the other windows. Exactly one window does (the main
   * one); it needs the ongoing-game and champion-data shards.
   */
  hostAdvisor?: boolean
  /**
   * The window shows the advisor panel and so needs the user's accounts and the records. A window
   * that only shows the short strip leaves this off and receives the advice alone.
   */
  panel?: boolean
}

/** [lolps] 选人记录：渲染层的状态同步与读写入口 */
@Shard(DraftJournalRenderer.id)
export class DraftJournalRenderer implements IAkariShardInitDispose {
  static id = DRAFT_JOURNAL_RENDERER_NAMESPACE

  /** The advisor this window hosts; null in the windows that do not host one. */
  advisor: DraftAdvisor | null = null

  constructor(
    @Dep(AkariIpcRenderer) private readonly _ipc: AkariIpcRenderer,
    @Dep(PiniaMobxUtilsRenderer) private readonly _piniaMobxUtils: PiniaMobxUtilsRenderer,
    @Dep(SettingUtilsRenderer) private readonly _settingUtils: SettingUtilsRenderer,
    @Dep(SetupInAppScopeRenderer) private readonly _setupInAppScope: SetupInAppScopeRenderer,
    @Config() private readonly _config?: DraftJournalRendererConfig
  ) {}

  async onInit() {
    const store = useDraftJournalStore()
    if (this._config?.panel !== false) {
      await this._piniaMobxUtils.sync(DRAFT_JOURNAL_MAIN_NAMESPACE, 'settings', store.settings)
      await this._piniaMobxUtils.sync(DRAFT_JOURNAL_MAIN_NAMESPACE, 'state', store.state)
    }
    await this._piniaMobxUtils.sync(DRAFT_JOURNAL_MAIN_NAMESPACE, 'live', store.live)

    if (this._config?.hostAdvisor) {
      // Only the hosting window loads the advisor itself; the others just show what it says.
      const { hostDraftAdvisor } = await import('./advisor-host-controller')
      this._setupInAppScope.addSetupFn(() => {
        this.advisor = hostDraftAdvisor(this)
      })
    }
  }

  async onDispose() {}

  setLearningEnabled(enabled: boolean) {
    return this._settingUtils.set(DRAFT_JOURNAL_MAIN_NAMESPACE, 'learningEnabled', enabled)
  }

  /** The user ticks or unticks one of their other accounts ("this is me too"). */
  setAccountLinked(puuid: string, linked: boolean): Promise<boolean> {
    return this._ipc.call(DRAFT_JOURNAL_MAIN_NAMESPACE, 'setAccountLinked', puuid, linked)
  }

  reportAdvice(draftKey: string, advice: DraftAdviceSnapshot): Promise<boolean> {
    return this._ipc.call(DRAFT_JOURNAL_MAIN_NAMESPACE, 'reportAdvice', draftKey, advice)
  }

  publishSummary(summary: DraftAdviceSummary | null): Promise<void> {
    return this._ipc.call(DRAFT_JOURNAL_MAIN_NAMESPACE, 'publishSummary', summary)
  }

  /**
   * The lane, lane opponent and pool the user set by hand in this window, for the advisors of
   * every window. A lane opponent goes as a locked champion or a seat, never as a player id.
   */
  setManualChoices(
    draftKey: string,
    choices: Omit<DraftManualChoices, 'draftKey'>
  ): Promise<boolean> {
    return this._ipc.call(DRAFT_JOURNAL_MAIN_NAMESPACE, 'setManualChoices', draftKey, choices)
  }

  /** Newest first; the records of the logged-in account and the ticked own accounts. */
  queryRecords(): Promise<DraftAdviceRecordDto[]> {
    return this._ipc.call(DRAFT_JOURNAL_MAIN_NAMESPACE, 'queryRecords')
  }

  queryReviewGames(): Promise<DraftReviewGame[]> {
    return this._ipc.call(DRAFT_JOURNAL_MAIN_NAMESPACE, 'queryReviewGames')
  }
}
