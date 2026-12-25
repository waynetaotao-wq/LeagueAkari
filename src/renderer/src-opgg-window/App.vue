<template>
  <div class="flex h-full min-h-(--la-app-min-height) min-w-(--la-app-min-width) flex-col">
    <SetupInAppScope />
    <OpggWindowTitlebar />
    <DraftAdviceStrip />

    <NTabs
      v-if="isChampSelectAvailable"
      v-model:value="activeWorkspace"
      class="px-2 pb-1"
      type="segment"
      size="small"
    >
      <NTab name="data" :tab="t('opgg.workspace.data')" />
      <NTab name="champ-select" :tab="t('opgg.workspace.champSelect')" />
    </NTabs>

    <SpecialistMatchups v-if="isChampSelectAvailable" />
    <SpecialistInGame v-else :shown="windowShown" />

    <KeepAlive>
      <ChampSelectAssistant
        v-if="activeWorkspace === 'champ-select' && isChampSelectAvailable"
        class="h-0 flex-1"
      />
      <OpggView v-else class="h-0 flex-1" />
    </KeepAlive>
  </div>
</template>

<script setup lang="ts">
import DraftAdviceStrip from '@renderer-shared/components/ongoing-game-panel/flex-draft-advisor/DraftAdviceStrip.vue'
import { SpecialistInGame } from '@renderer-shared/components/specialist-builds'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SetupInAppScope } from '@renderer-shared/shards/setup-in-app-scope/setup-in-app-scope-component'
import { useOpggWindowStore } from '@renderer-shared/shards/window-manager/store'
import { useTranslation } from 'i18next-vue'
import { NTab, NTabs } from 'naive-ui'
import { computed } from 'vue'

import ChampSelectAssistant from './champ-select-assistant/ChampSelectAssistant.vue'
import OpggView from './opgg/OpggView.vue'
import OpggWindowTitlebar from './opgg/OpggWindowTitlebar.vue'
import { provideOpgg } from './opgg/context'
import SpecialistMatchups from './opgg/widgets/specialist-builds/SpecialistMatchups.vue'
import { provideDraftObservation } from './opgg/widgets/specialist-builds/draft'
import { useWorkspaceTab } from './opgg/workspace-tab'

provideOpgg()
provideDraftObservation()
const windowStore = useOpggWindowStore()
const windowShown = computed(() => windowStore.show && windowStore.status !== 'minimized')

const { t } = useTranslation()
const leagueClientStore = useLeagueClientStore()

const isChampSelectAvailable = computed(
  () =>
    leagueClientStore.gameflow.phase === 'ChampSelect' &&
    !leagueClientStore.champSelect.session?.isSpectating
)

// [lolps] Starts on the data view, also when this page is created during a champion select, so
// that the data view (which holds the lane-opponent logic) always exists behind the other tab.
const activeWorkspace = useWorkspaceTab(isChampSelectAvailable)
</script>
