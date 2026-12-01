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
    @retry="retry"
    @retry-histories="retryHistories"
  />
</template>

<script setup lang="ts">
import DraftAdviceView from './DraftAdviceView.vue'
import { useDraftAdvisor } from './use-draft-advisor'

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
  historyLoading,
  historyStatuses,
  historyScans,
  retryHistories,
  retry
} = useDraftAdvisor()
</script>
