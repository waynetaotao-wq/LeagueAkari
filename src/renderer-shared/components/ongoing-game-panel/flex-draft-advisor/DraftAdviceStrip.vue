<template>
  <DraftAdviceStripView
    v-if="summary"
    v-model:collapsed="collapsed"
    :summary="summary"
    :champion-names="championNames"
  />
</template>

<script setup lang="ts">
import { useDraftJournalStore } from '@renderer-shared/shards/draft-journal/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { computed, ref } from 'vue'

import DraftAdviceStripView from './DraftAdviceStripView.vue'

/**
 * [lolps] 英雄数据窗口顶部的选人助手精简条。
 *
 * 它不自己算建议：主窗口里常驻的那一个选人助手把第一排卡片的内容交给主进程，这里原样显示，
 * 所以和主窗口的面板不会不一致。不在支持的选人阶段（单双、灵活、五排、Clash）时什么都不显示。
 */
const journal = useDraftJournalStore()
const leagueClient = useLeagueClientStore()
const summary = computed(() => journal.live.summary)
const collapsed = ref(false)
const championNames = computed(() =>
  Object.fromEntries(
    Object.values(leagueClient.gameData.champions).map((champion) => [champion.id, champion.name])
  )
)
</script>
