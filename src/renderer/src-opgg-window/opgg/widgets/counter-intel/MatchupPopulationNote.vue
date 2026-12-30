<template>
  <!--
    Wraps, never truncates: the text may break at the “ · ” between region, rank and patch (each of
    the three is one unbreakable piece) and at the comma, so no part of it — the patch least of
    all — is ever cut off. A piece wider than the line still breaks instead of overflowing.
  -->
  <div
    v-if="!statedElsewhere || hasOwnNotes"
    role="note"
    :title="t('opgg.matchup.widenedHint')"
    class="text-[11px] leading-snug wrap-anywhere break-keep text-amber-800 dark:text-amber-400"
  >
    <div v-if="!statedElsewhere">{{ text }}</div>
    <template v-if="variant === 'panel'">
      <div v-if="omittedItems">{{ t('opgg.matchup.omittedItems') }}</div>
      <div v-if="check && check !== 'known'">{{ t(checkMessages[check]) }}</div>
      <template v-else-if="comparison">
        <div v-for="choice in comparison.changed" :key="choice.section">
          {{ changeText(choice, comparison.version) }}
        </div>
        <div v-if="expanded && comparison.same.length" class="text-[#666666] dark:text-[#b2b2b2]">
          {{
            t('opgg.matchup.sameChoices', {
              version: comparison.version,
              choices: formatChoices(comparison.same)
            })
          }}
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import type {
  MatchupChoice,
  MatchupChoiceChange,
  MatchupPatchComparison,
  MatchupPopulation,
  MatchupWidenReason
} from '@shared/types/counter-intel'
import { useTranslation } from 'i18next-vue'
import { computed } from 'vue'

import type { LoadoutIdCheck } from '../../matchup-overlay'
import { type MatchupPopulationLike, formatMatchupPopulation } from '../../matchup-population'

// [lolps] 对位数据不是来自所选人群时的标注：对位面板里写明所选人群为什么没用上、数据取自哪里；
// 英雄卡片（胜率、场次旁边）只写取自哪里。
const {
  population,
  selected,
  variant = 'panel',
  reason = 'refused',
  check,
  omittedItems = false,
  comparison,
  choiceName,
  expanded = false,
  statedElsewhere = false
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
  check?: LoadoutIdCheck | null
  omittedItems?: boolean
  comparison?: MatchupPatchComparison
  choiceName?: (change: MatchupChoiceChange) => string
  expanded?: boolean
  /**
   * 「取自哪个人群」这一句已经显示在别处（英雄卡片里胜率、场次旁边的那一条），这里不再重复。
   * 只有面板里才有的提示（缺装备、编号核对、与本版本的差别）不受影响；一条都没有时整块不显示。
   */
  statedElsewhere?: boolean
}>()

const { t } = useTranslation()

/** Notes of the panel that the champion card's short line does not carry. */
const hasOwnNotes = computed(
  () =>
    variant === 'panel' &&
    (omittedItems ||
      (!!check && check !== 'known') ||
      (!!comparison && (comparison.changed.length > 0 || (expanded && comparison.same.length > 0))))
)

const checkMessages = {
  pending: 'opgg.matchup.waitingForClient',
  unknown: 'opgg.matchup.unchecked',
  itemUnavailable: 'opgg.matchup.itemUnavailable',
  runeUnavailable: 'opgg.matchup.runeUnavailable',
  spellUnavailable: 'opgg.matchup.spellUnavailable'
} satisfies Record<Exclude<LoadoutIdCheck, 'known'>, string>

function formatChoices(choices: MatchupChoice[]) {
  return choices.map((choice) => t(`opgg.matchup.choices.${choice}`)).join(' · ')
}

function changeText(choice: MatchupChoiceChange, version: string) {
  const choices = formatChoices([choice.section])
  const name = choiceName?.(choice)
  if (!name) return t('opgg.matchup.differentChoices', { version, choices })
  const percent = (rate: number) => `${(rate * 100).toFixed(2)}%`
  return t(choice.runnerUpRate === undefined ? 'opgg.matchup.topPick' : 'opgg.matchup.topTwo', {
    version,
    choices,
    name,
    rate: percent(choice.pickRate),
    second: choice.runnerUpRate === undefined ? '' : percent(choice.runnerUpRate)
  })
}

const text = computed(() => {
  const from = formatMatchupPopulation(t, population, selected.version ?? null)
  if (variant === 'header') return t('opgg.matchup.header', { population: from })
  return t(reason === 'incomplete' ? 'opgg.matchup.widenedIncomplete' : 'opgg.matchup.widened', {
    selected: formatMatchupPopulation(t, selected),
    population: from
  })
})
</script>
