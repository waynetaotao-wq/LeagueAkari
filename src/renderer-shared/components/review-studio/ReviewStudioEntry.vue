<template>
  <div v-if="compact" class="flex flex-wrap items-center justify-end gap-2">
    <span v-if="error" class="text-xs text-red-500">{{ error }}</span>
    <NButton
      size="tiny"
      secondary
      :disabled="!puuid || !sgpServerId"
      :loading="opening"
      @click="openTarget"
    >
      关键片段与地图复盘
    </NButton>
  </div>
  <NCard v-else size="small" :bordered="false" class="bg-(--la-card-muted-surface)">
    <div class="flex items-center justify-between gap-2">
      <span class="text-sm font-semibold">个人复盘台</span>
      <NTag size="small" :bordered="false">赛后训练</NTag>
    </div>
    <div class="mt-2 text-xs leading-relaxed opacity-65">
      关键片段 · 对位档案 · 领先兑现 · 死亡地图 · 胜负差异{{ isSelf ? ' · 上分日志' : '' }}
    </div>
    <NButton
      class="mt-3"
      size="small"
      secondary
      block
      :disabled="!puuid || !sgpServerId"
      :loading="opening"
      @click="openTarget"
    >
      打开复盘台
    </NButton>
    <div v-if="error" class="mt-2 text-xs text-red-500">{{ error }}</div>
  </NCard>
</template>

<script setup lang="ts">
import type { SgpGameSummaryLol, SgpGameDetailsLol } from '@shared/types/sgp/match-history'
import { stageReviewCard } from './review-card'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { NButton, NCard, NTag } from 'naive-ui'
import { computed } from 'vue'

import { useOpenReviewStudio } from './use-open-review-studio'

const props = defineProps<{
  puuid: string
  sgpServerId: string
  gameId?: number
  championId?: number
  compact?: boolean
  summary?: SgpGameSummaryLol
  details?: SgpGameDetailsLol
}>()
const { open, opening, error } = useOpenReviewStudio()
/** 上分日志只对登录账号本人出现。 */
const leagueClient = useLeagueClientStore()
const sgpStore = useSgpStore()
const isSelf = computed(
  () =>
    !!props.puuid &&
    props.puuid === leagueClient.summoner.me?.puuid &&
    props.sgpServerId === sgpStore.availability.sgpServerId
)
function openTarget() {
  if (props.summary && props.gameId)
    stageReviewCard(
      {
        ownerPuuid: leagueClient.summoner.me?.puuid,
        ownerServerId: sgpStore.availability.sgpServerId,
        puuid: props.puuid,
        sgpServerId: props.sgpServerId
      },
      props.gameId,
      props.summary,
      props.details
    )
  return open({
    puuid: props.puuid,
    sgpServerId: props.sgpServerId,
    gameId: props.gameId,
    championId: props.championId
  })
}
</script>
