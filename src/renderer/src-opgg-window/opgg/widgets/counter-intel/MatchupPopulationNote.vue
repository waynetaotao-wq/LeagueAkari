<template>
  <!--
    Wraps, never truncates: the text may break at the “ · ” between region, rank and patch (each of
    the three is one unbreakable piece) and at the comma, so no part of it — the patch least of
    all — is ever cut off. A piece wider than the line still breaks instead of overflowing.
  -->
  <div
    role="note"
    :title="t('opgg.matchup.widenedHint')"
    class="text-[11px] leading-snug wrap-anywhere break-keep text-amber-600 dark:text-amber-400"
  >
    <div>{{ text }}</div>
    <div v-if="unchecked && variant === 'panel'">{{ t('opgg.matchup.unchecked') }}</div>
  </div>
</template>

<script setup lang="ts">
import type { MatchupPopulation, MatchupWidenReason } from '@shared/types/counter-intel'
import { useTranslation } from 'i18next-vue'
import { computed } from 'vue'

import { type MatchupPopulationLike, formatMatchupPopulation } from '../../matchup-population'

// [lolps] 对位数据不是来自所选人群时的标注：对位面板里写明所选人群为什么没用上、数据取自哪里；
// 英雄卡片（胜率、场次旁边）只写取自哪里。
const {
  population,
  selected,
  variant = 'panel',
  reason = 'refused',
  unchecked = false
} = defineProps<{
  /** 这份对位数据实际属于的人群。 */
  population: MatchupPopulation
  /** 窗口顶部筛选框里所选的人群。 */
  selected: MatchupPopulationLike
  variant?: 'panel' | 'header'
  /**
   * 所选人群自己的答复为什么没用上（只在面板里写出来）：`refused` 样本不足；`incomplete` 有已验证
   * 的数据，但凑不齐自动配置要的六项。
   */
  reason?: MatchupWidenReason
  /**
   * 这份（上个补丁的）构筑里有客户端当前资料查不到的符文或装备：面板里加一句说明它只展示、
   * 没有交给自动配置。
   */
  unchecked?: boolean
}>()

const { t } = useTranslation()

const text = computed(() => {
  const from = formatMatchupPopulation(t, population, selected.version ?? null)
  if (variant === 'header') return t('opgg.matchup.header', { population: from })
  return t(reason === 'incomplete' ? 'opgg.matchup.widenedIncomplete' : 'opgg.matchup.widened', {
    selected: formatMatchupPopulation(t, selected),
    population: from
  })
})
</script>
