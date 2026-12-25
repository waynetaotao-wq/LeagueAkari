<template>
  <DraftAdviceView
    v-if="context && target"
    v-model:selected-role="selectedRole"
    v-model:selected-opponent="selectedOpponent"
    v-model:comfortable="comfortable"
    :context="context"
    :target="target"
    :role="role"
    :histories="histories"
    :bans="bans"
    :blind-bans="blindBans"
    :blind-bans-pending="blindBansPending"
    :picks="picks"
    :champion-names="championNames"
    :pickable-ids="pickableIds"
    :player-names="playerNames"
    :loading="loading"
    :history-loading="historyLoading"
    :history-statuses="historyStatuses"
    :history-scans="historyScans"
    :failed="failed || metaFailed"
    :meta-failed="metaFailed"
    :patch="result.patch"
    :pooled-patch="result.pooledPatch"
    :lane-statistics="meta"
    :matchup-bracket="result.bracket"
    :loaded-players="loadedPlayers"
    :own-accounts="journal && store.state.available ? store.state.accounts : undefined"
    :linked-evidence="ownHistorySettled ? linkedEvidence : null"
    :hide-account-names="game.streamerMode"
    :scoreboard="scoreboard"
    @retry="retry"
    @retry-histories="retryHistories"
    @link-account="linkAccount"
  />
</template>

<script setup lang="ts">
import { useOngoingGameProvider } from '@renderer-shared/providers/ongoing-game'
import { useInstance } from '@renderer-shared/shards'
import { DraftJournalRenderer } from '@renderer-shared/shards/draft-journal'
import { useDraftJournalStore } from '@renderer-shared/shards/draft-journal/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import type { DraftAdviceRecordDto } from '@shared/shards/draft-journal'
import { computeDraftScoreboard } from '@shared/shards/draft-journal/scoreboard'
import { computed, shallowRef, watch } from 'vue'

import DraftAdviceView from './DraftAdviceView.vue'
import { useSharedDraftChoices } from './shared-choices'
import { useDraftAdvisor } from './use-draft-advisor'

/** [lolps] 选人记录是可选的：预览页和没有注册它的窗口里，选人助手照常单独工作。 */
function useOptionalJournal() {
  try {
    return useInstance(DraftJournalRenderer)
  } catch {
    return null
  }
}

const game = useOngoingGameProvider()
const journal = useOptionalJournal()
const store = useDraftJournalStore()
const leagueClient = useLeagueClientStore()
// [lolps] 主窗口里选人助手只有一个，常驻在窗口里（不管开着哪一页）：这块面板显示的就是它，
// 存进记录、转给英雄数据窗口的也是它。其它窗口没有常驻的那一个，就用自己的。
const advisor = journal?.advisor ?? useOwnAdvisor()
/**
 * An advisor of this panel's own. Its manual choices (lane, lane opponent, pool) are still the
 * ones every window shares: what is chosen here reaches the main window's advisor, and with it
 * the record and the strip in the champion-data window.
 */
function useOwnAdvisor() {
  const own = useDraftAdvisor({
    ownAccounts: () =>
      journal
        ? {
            linked: store.state.accounts
              .filter((account) => account.linked)
              .map((account) => account.puuid),
            mastery: store.state.linkedMastery
          }
        : null
  })
  if (journal)
    useSharedDraftChoices(own, () => leagueClient.champSelect.session, {
      read: () => store.live.choices,
      write: (draftKey, choices) => void journal.setManualChoices(draftKey, choices).catch(() => {})
    })
  return own
}
const {
  context,
  histories,
  role,
  target,
  bans,
  blindBans,
  blindBansPending,
  picks,
  championNames,
  pickableIds,
  playerNames,
  selectedRole,
  selectedOpponent,
  comfortable,
  loading,
  failed,
  result,
  meta,
  metaFailed,
  loadedPlayers,
  linkedEvidence,
  ownHistorySettled,
  historyLoading,
  historyStatuses,
  historyScans,
  retryHistories,
  retry
} = advisor

// The scoreboard: read again whenever the records change, one read at a time.
const records = shallowRef<DraftAdviceRecordDto[] | null>(null)
let reading = false
let stale = false
async function readRecords() {
  if (!journal || !store.state.available) return
  if (reading) {
    stale = true
    return
  }
  reading = true
  try {
    records.value = await journal.queryRecords()
  } catch {
    // What is on screen stays.
  } finally {
    reading = false
    if (stale) {
      stale = false
      void readRecords()
    }
  }
}
watch(
  () => [Boolean(context.value), store.state.available, store.state.revision],
  ([active]) => {
    if (active) void readRecords()
  },
  { immediate: true }
)
const scoreboard = computed(() =>
  journal && store.state.available && records.value ? computeDraftScoreboard(records.value) : null
)

function linkAccount(puuid: string, linked: boolean) {
  void journal?.setAccountLinked(puuid, linked).catch(() => {})
}
</script>
