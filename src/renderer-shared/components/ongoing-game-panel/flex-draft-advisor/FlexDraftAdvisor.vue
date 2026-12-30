<template>
  <DraftAdviceStripView
    v-if="context && target && summary && form === 'strip'"
    class="draft-panel-strip"
    :summary="summary"
    :champion-names="championNames"
    :collapsed="false"
    :title="t('ongoingGame.flexDraft.strip.advisor')"
    full
    @full="chosen = 'full'"
  />
  <DraftAdviceView
    v-else-if="context && target"
    compactable
    @compact="chosen = 'strip'"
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
    :learning="learning"
    :learning-enabled="
      journal && store.state.available ? store.settings.learningEnabled : undefined
    "
    :saving-learning="savingLearning"
    :learning-error="learningError"
    @update:learning-enabled="setLearningEnabled"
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
import { computeDraftScoreboard } from '@shared/shards/draft-journal/scoreboard'
import { useLocalStorage } from '@vueuse/core'
import { useTranslation } from 'i18next-vue'
import { computed, ref } from 'vue'

import DraftAdviceStripView from './DraftAdviceStripView.vue'
import DraftAdviceView from './DraftAdviceView.vue'
import { readDraftAdviceState, summarizeDraftAdvice } from './advice-journal'
import {
  DRAFT_PANEL_FORM_KEY,
  type DraftPanelForm,
  draftPanelForm,
  readDraftPanelForm
} from './panel-form'
import { useSharedDraftChoices } from './shared-choices'
import { useDraftAdvisor } from './use-draft-advisor'

const { t } = useTranslation()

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
    journal: journal
      ? {
          enabled: () => store.settings.learningEnabled,
          available: () => store.state.available,
          revision: () => store.state.revision,
          query: () => journal.queryRecords(),
          review: () => journal.queryReviewGames()
        }
      : undefined,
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
  learning,
  records,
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

// [lolps] 默认只显示三行的精简条，把这一页留给队友战绩；选过「完整面板」就一直是完整面板。
// 精简条的内容和转给英雄数据窗口的那一份是同一个函数算出来的，两边不会不一致。
const stored = useLocalStorage<string>(DRAFT_PANEL_FORM_KEY, 'strip')
const chosen = computed<DraftPanelForm>({
  get: () => readDraftPanelForm(stored.value),
  set: (value) => (stored.value = value)
})
const summary = computed(() => {
  const state = readDraftAdviceState(advisor)
  return state ? summarizeDraftAdvice(state) : null
})
const form = computed(() => draftPanelForm(chosen.value, summary.value))

const savingLearning = ref(false)
const learningError = ref(false)
async function setLearningEnabled(enabled: boolean) {
  if (!journal || savingLearning.value) return
  savingLearning.value = true
  learningError.value = false
  try {
    await journal.setLearningEnabled(enabled)
  } catch {
    learningError.value = true
  } finally {
    savingLearning.value = false
  }
}
const scoreboard = computed(() =>
  journal && store.state.available && records.value ? computeDraftScoreboard(records.value) : null
)

function linkAccount(puuid: string, linked: boolean) {
  void journal?.setAccountLinked(puuid, linked).catch(() => {})
}
</script>

<style scoped>
/* The strip was made for the narrow champion-data window: here it gets the panel's margins.
   It is as wide as the block of player cards below it (the page sets --la-teams-block-width
   when that block is narrower than the page; its cards start 16px inside it) and centred the
   same way, so both edges line up with the cards. */
.draft-panel-strip {
  box-sizing: border-box;
  max-width: calc(var(--la-teams-block-width, 100%) - 32px);
  margin: 12px auto 0;
  padding: 8px 14px;
  border-radius: 12px;
}
</style>
