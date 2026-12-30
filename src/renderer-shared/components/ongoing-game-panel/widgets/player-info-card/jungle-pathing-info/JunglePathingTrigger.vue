<template>
  <!-- one quiet row: the map and the zone numbers are in the popover this row opens -->
  <div
    class="flex min-h-6 w-full cursor-pointer items-center gap-1.5 rounded border border-black/8 bg-black/4 px-1.5 py-0.5 transition-[filter] hover:brightness-110 dark:border-white/9 dark:bg-white/5"
  >
    <ChampionIcon
      v-if="championId != null"
      :champion-id="championId"
      class="size-4 shrink-0 rounded-full"
    />
    <template v-if="stats">
      <span
        class="min-w-0 flex-1 truncate text-[11px] leading-4 font-semibold text-black/85 dark:text-white/85"
        >{{
          t('ongoingGame.junglePathing.triggerHeadline', {
            preference: topsideTextTrigger(t, stats)
          })
        }}</span
      >
      <span class="shrink-0 text-[10px] leading-4 text-black/55 dark:text-white/55">{{
        t('ongoingGame.junglePathing.gamesAnalyzed', { count: stats.gamesAnalyzed })
      }}</span>
    </template>
    <template v-else>
      <span
        class="min-w-0 flex-1 truncate text-[11px] leading-4 text-black/50 dark:text-white/50"
        >{{ placeholderText }}</span
      >
      <span
        v-if="otherGames > 0"
        class="shrink-0 text-[10px] leading-4 text-black/45 dark:text-white/45"
        >{{ t('ongoingGame.junglePathing.otherChampionGames', { count: otherGames }) }}</span
      >
    </template>
  </div>
</template>

<script setup lang="ts">
import { topsideTextTrigger } from '@renderer-shared/components/jungle-pathing-analysis/preference'
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import type { AggregatedJungleAnalysis } from '@shared/data-adapter/analysis/player'
import { useTranslation } from 'i18next-vue'

const { otherGames = 0 } = defineProps<{
  stats: AggregatedJungleAnalysis | null
  championId: number | null
  placeholderText: string
  /** jungle games on other champions, shown when the current champion has none */
  otherGames?: number
}>()

const { t } = useTranslation()
</script>
