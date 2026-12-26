import type {
  DraftAdviceSummary,
  DraftLinkedMastery,
  DraftManualChoices,
  DraftOwnAccount
} from '@shared/shards/draft-journal'
import { defineStore } from 'pinia'
import { shallowReactive } from 'vue'

export const useDraftJournalStore = defineStore('shard:draft-journal-renderer', () => {
  const state = shallowReactive({
    available: false,
    accounts: [] as DraftOwnAccount[],
    linkedMastery: {} as Record<string, Record<number, DraftLinkedMastery>>,
    revision: 0
  })

  /** What all windows share about the running champion select; empty outside a supported one. */
  const live = shallowReactive({
    /** What the advisor's first cards say right now. */
    summary: null as DraftAdviceSummary | null,
    /** The lane, lane opponent and pool the user set by hand, in whichever window. */
    choices: null as DraftManualChoices | null
  })

  return {
    settings: shallowReactive({ learningEnabled: true }),
    state,
    live
  }
})
