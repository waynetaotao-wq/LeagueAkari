import type {
  DraftAdviceSummary,
  DraftLinkedMastery,
  DraftManualChoices,
  DraftOwnAccount
} from '@shared/shards/draft-journal'
import { makeAutoObservable, observableRef } from 'mobx'

export class DraftJournalSettings {
  learningEnabled = true

  setLearningEnabled(enabled: boolean) {
    this.learningEnabled = enabled
  }

  constructor() {
    makeAutoObservable(this)
  }
}

export class DraftJournalState {
  /** 数据表是否可用；不可用时记账号、存记录都停用，选人助手和转给别的窗口的内容照常 */
  available: boolean = false

  /** 本大区登录过的其他本人账号（不含当前登录的这个） */
  accounts: DraftOwnAccount[] = []

  /** 已勾选账号的英雄成就点数，按账号分 */
  linkedMastery: Record<string, Record<number, DraftLinkedMastery>> = {}

  /** 记录新增、完结或补出赛果时刷新成绩单。亮英雄和倒计时不重读整表。 */
  revision: number = 0

  setAvailable(available: boolean) {
    this.available = available
  }

  setAccounts(accounts: DraftOwnAccount[]) {
    this.accounts = accounts
  }

  setLinkedMastery(mastery: Record<string, Record<number, DraftLinkedMastery>>) {
    this.linkedMastery = mastery
  }

  bumpRevision() {
    this.revision++
  }

  constructor() {
    makeAutoObservable(this, { accounts: observableRef, linkedMastery: observableRef })
  }
}

/**
 * What every window of the app shares about the running champion select. Kept apart from the
 * state above so the windows that only show the advice need not receive the accounts, and
 * independent of the database: it lives in memory for the length of the select.
 */
export class DraftJournalLiveState {
  /** 选人助手此刻的前几条建议；不在支持的选人阶段时为空 */
  summary: DraftAdviceSummary | null = null

  /** 用户在某个窗口里手动选的位置 / 对位 / 英雄池；各窗口的选人助手都跟它走 */
  choices: DraftManualChoices | null = null

  setSummary(summary: DraftAdviceSummary | null) {
    this.summary = summary
  }

  setChoices(choices: DraftManualChoices | null) {
    this.choices = choices
  }

  constructor() {
    makeAutoObservable(this, { summary: observableRef, choices: observableRef })
  }
}
