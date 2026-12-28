<template>
  <SpecialistCard
    v-if="visible && current && specialist && !history?.unavailable"
    :key="current.gameId"
    :specialist="specialist"
    :history="history"
    :failed="failed"
    :enemy-ids="current.enemies"
    :target="target"
    :lane="current.lane"
    :pending-lane="false"
    :manual="current.reason === 'preview' ? (current.opponent ?? 0) : 0"
    :matchup="matchup"
    :selected="matchup.selected"
    in-game
    @preview="preview"
    @select="select"
  />
</template>

<script setup lang="ts">
import { useInstance } from '@renderer-shared/shards'
import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import { useSpecialistMatchStore } from '@renderer-shared/shards/specialist-builds/store'
import { useOpggWindowStore } from '@renderer-shared/shards/window-manager/store'
import { specialistFor } from '@shared/shards/specialist-builds'
import { useTranslation } from 'i18next-vue'
import { useMessage } from 'naive-ui'
import { computed, onActivated, onDeactivated, ref } from 'vue'

import SpecialistCard from './SpecialistCard.vue'
import { inGameBuild } from './build-view'
import { useSpecialistHistory } from './use-history'

const props = defineProps<{ shown: boolean; gameId?: number }>()
const builds = useInstance(SpecialistBuildsRenderer)
const store = useSpecialistMatchStore()
const client = useLeagueClientStore()
const sources = useChampionDataStore()
const windowStore = useOpggWindowStore()
const { t } = useTranslation()
const message = useMessage()
const active = ref(true)
onActivated(() => {
  active.value = true
})
onDeactivated(() => {
  active.value = false
})

const current = computed(() => store.current)
// The fixed public account of the champion the player is in game with.
const specialist = computed(() => specialistFor(current.value?.championId) ?? null)
const visible = computed(() => {
  const match = current.value
  if (
    !match ||
    !specialist.value ||
    !active.value ||
    !props.shown ||
    !client.isConnected ||
    !windowStore.settings.enabled ||
    !sources.availability.sources.opgg.enabled ||
    (props.gameId !== undefined && props.gameId !== 0 && match.gameId !== props.gameId)
  )
    return false
  const gameId = client.gameflow.session?.gameData.gameId
  return (
    (!gameId || gameId === match.gameId) &&
    (client.gameflow.phase === 'GameStart' ||
      client.gameflow.phase === 'InProgress' ||
      client.gameflow.phase === 'Reconnect')
  )
})
// Read only while this card is shown, for the champion of this game.
const { history, failed } = useSpecialistHistory(
  visible,
  computed(() => current.value?.championId ?? 0)
)
const target = computed(() =>
  current.value?.opponent ? { id: current.value.opponent, reason: current.value.reason } : null
)
const matchup = computed(() =>
  inGameBuild(
    history.value?.games ?? [],
    target.value?.id ?? 0,
    current.value?.startedAt ?? null,
    history.value?.conflicts,
    current.value?.lane ?? null
  )
)
function onFailure() {
  if (visible.value) message.warning(t('opgg.specialist.live.failed'))
}
function preview(opponent: number) {
  if (current.value) void builds.preview(current.value.gameId, opponent).catch(onFailure)
}
function select(startedAt: number | null) {
  const match = current.value
  if (match?.opponent)
    void builds
      .select({ gameId: match.gameId, opponent: match.opponent, startedAt })
      .catch(onFailure)
}
</script>
