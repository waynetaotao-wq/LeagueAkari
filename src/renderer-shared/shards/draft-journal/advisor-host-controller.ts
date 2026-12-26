import { useDraftAdviceJournal } from '@renderer-shared/components/ongoing-game-panel/flex-draft-advisor/advice-journal'
import {
  type DraftChoices,
  useSharedDraftChoices
} from '@renderer-shared/components/ongoing-game-panel/flex-draft-advisor/shared-choices'
import {
  type DraftAdvisor,
  useDraftAdvisor
} from '@renderer-shared/components/ongoing-game-panel/flex-draft-advisor/use-draft-advisor'
import { createAkariOngoingGameProvider } from '@renderer-shared/providers/ongoing-game/akari'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import type {
  DraftAdviceRecordDto,
  DraftAdviceSnapshot,
  DraftAdviceSummary
} from '@shared/shards/draft-journal'
import type { DraftReviewGame } from '@shared/shards/draft-journal/review'

import { useDraftJournalStore } from './store'

/** What the host hands on to the main process. */
export interface DraftAdvisorHostSink {
  queryRecords(): Promise<DraftAdviceRecordDto[]>
  queryReviewGames(): Promise<DraftReviewGame[]>
  reportAdvice(draftKey: string, advice: DraftAdviceSnapshot): Promise<unknown>
  publishSummary(summary: DraftAdviceSummary | null): Promise<unknown>
  setManualChoices(draftKey: string, choices: DraftChoices): Promise<unknown>
}

/**
 * [lolps] Runs the draft advisor once for the whole window, whatever page is open.
 *
 * The advice used to exist only while the 「对局」 page was on screen, so most champion selects
 * left no trace at all. This instance lives as long as the window: the page shows it, the record
 * of each champion select is written from it, and the other windows get its first cards. One
 * instance, so what is shown, recorded and passed on is always the same thing.
 *
 * Its manual choices (lane, lane opponent, pool) are the ones every window shares through the
 * main process: changed in the standalone ongoing-game window, they arrive here too.
 *
 * Must be called from the app-scope setup (SetupInAppScope).
 */
export function hostDraftAdvisor(sink: DraftAdvisorHostSink): DraftAdvisor {
  const store = useDraftJournalStore()
  const leagueClient = useLeagueClientStore()
  const session = () => leagueClient.champSelect.session
  const advisor = useDraftAdvisor({
    game: createAkariOngoingGameProvider(),
    journal: {
      enabled: () => store.settings.learningEnabled,
      available: () => store.state.available,
      revision: () => store.state.revision,
      query: () => sink.queryRecords(),
      review: () => sink.queryReviewGames()
    },
    ownAccounts: () => ({
      linked: store.state.accounts.filter((account) => account.linked).map(({ puuid }) => puuid),
      mastery: store.state.linkedMastery
    })
  })
  useSharedDraftChoices(advisor, session, {
    read: () => store.live.choices,
    write: (draftKey, choices) => void sink.setManualChoices(draftKey, choices).catch(() => {})
  })
  useDraftAdviceJournal(advisor, session, {
    // The advisor works without the record; a failed call must not disturb it.
    report: (draftKey, advice) => void sink.reportAdvice(draftKey, advice).catch(() => {}),
    publish: (summary) => void sink.publishSummary(summary).catch(() => {})
  })
  return advisor
}
