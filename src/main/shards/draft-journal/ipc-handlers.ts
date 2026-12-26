import type { DraftAdviceRecordController } from './advice-record-controller'
import type { DraftJournalMainContext } from './context'
import type { DraftOwnAccountsController } from './own-accounts-controller'
import type { DraftReviewController } from './review-controller'

export class DraftJournalIpcHandlers {
  constructor(
    private readonly _context: DraftJournalMainContext,
    private readonly _ownAccounts: DraftOwnAccountsController,
    private readonly _records: DraftAdviceRecordController,
    private readonly _reviews: DraftReviewController
  ) {}

  register() {
    const { ipc, namespace } = this._context

    ipc.onCall(namespace, 'setAccountLinked', (_, puuid: string, linked: boolean) =>
      this._ownAccounts.setLinked(String(puuid ?? ''), linked === true)
    )

    ipc.onCall(namespace, 'reportAdvice', (_, draftKey: unknown, advice: unknown) =>
      this._records.report(draftKey, advice)
    )

    ipc.onCall(namespace, 'publishSummary', (_, summary: unknown) => {
      this._records.publishSummary(summary)
    })

    ipc.onCall(namespace, 'setManualChoices', (_, draftKey: unknown, choices: unknown) =>
      this._records.setManualChoices(draftKey, choices)
    )

    ipc.onCall(namespace, 'queryRecords', () => this._records.query())
    ipc.onCall(namespace, 'queryReviewGames', () => this._reviews.query())
  }
}
