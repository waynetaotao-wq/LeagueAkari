<template>
  <div class="relative flex h-full min-h-0 flex-col">
    <!-- spinning... -->
    <NSpin v-if="isLoading" class="absolute inset-0 z-10 dark:bg-black/50">
      <template #description>
        <div class="flex flex-col items-center gap-2">
          <NButton size="tiny" secondary @click="cancel">
            {{ t('opgg.champion.cancel') }}
          </NButton>
        </div>
      </template>
    </NSpin>

    <NTabs
      v-if="champion && mode === 'aram_mayhem'"
      v-model:value="mayhemSection"
      type="segment"
      size="small"
      class="mb-2 shrink-0"
    >
      <NTab name="items" :tab="t('opgg.champion.mayhemItemsTab')" />
      <NTab name="augments" :tab="t('opgg.champion.mayhemAugmentsTab')" />
    </NTabs>

    <NScrollbar v-if="champion" class="min-h-0 flex-1">
      <div class="grid grid-cols-1 gap-2 lg:grid-cols-2">
        <div
          v-if="mode === 'aram_mayhem'"
          class="col-span-full rounded border border-black/10 px-3 py-2 text-xs leading-relaxed dark:border-white/10"
        >
          {{ t('opgg.champion.mayhemDataNotice', { patch: champion.meta.version || '—' }) }}
        </div>
        <!-- summary -->
        <!-- min-h, not h: the population note below the name may wrap and must never be clipped. -->
        <div class="flex min-h-20 items-center gap-3 px-2 pt-1 pb-3" v-if="summary && stats">
          <ChampionIcon
            round
            class="size-14 ring-2"
            :champion-id="summary.id"
            :class="getTierRingColorClass(stats.tier_data.tier)"
          />

          <!-- T 级 / 名字 / 位置。flex-1 + min-w-0：只占右侧数字留下的宽度，下面的人群标注在这里面
               换行，不会把右侧的胜率、场次挤窄。 -->
          <div class="min-w-0 flex-1">
            <div class="text-lg font-bold">
              {{ resources.champions.name(summary.id) }}
            </div>
            <div class="flex items-center gap-2">
              <div
                v-if="stats"
                class="text-sm font-bold"
                :class="getTierTextColorClass(stats.tier_data.tier)"
              >
                {{ tierText }}
              </div>
              <div
                class="text-[13px] text-black/80 dark:text-white/80"
                v-if="position && position !== 'none'"
              >
                {{ t(`opgg.filters.positions.${position}`) || position }}
              </div>
            </div>
            <!-- [lolps] 右侧的对位胜率、场次不是所选人群的数据时，在这里写明取自哪个人群。 -->
            <MatchupPopulationNote
              v-if="activeMatchupPopulation"
              variant="header"
              :population="activeMatchupPopulation"
              :selected="{ region, tier, version }"
            />
          </div>

          <!-- stats -->
          <div class="flex w-43 flex-wrap justify-end gap-2 self-end" v-if="stats">
            <!-- 对位版只展示有同一筛选口径的胜率与场次；不把通用选取/禁用率混进来。 -->
            <template v-if="hasActiveMatchupOverlay">
              <template v-if="activeMatchupMeta">
                <div class="w-12.5">
                  <div class="text-[11px] text-black/70 dark:text-white/70">
                    {{ t('opgg.champion.winRate') }}
                  </div>
                  <div class="text-[13px] font-bold">
                    {{ ((activeMatchupMeta.win / activeMatchupMeta.play) * 100).toFixed(2) }}%
                  </div>
                </div>
                <div class="w-12.5">
                  <div class="text-[11px] text-black/70 dark:text-white/70">
                    {{ t('opgg.champion.plays') }}
                  </div>
                  <div class="text-[13px] font-bold">
                    {{ activeMatchupMeta.play.toLocaleString() }}
                  </div>
                </div>
              </template>
            </template>

            <template v-else>
              <!-- cherry 平均排名 -->
              <div class="w-12.5" v-if="stats.total_place && stats.play">
                <div class="text-[11px] text-black/70 dark:text-white/70">
                  {{ t('opgg.champion.avgPlace') }}
                </div>
                <div class="text-[13px] font-bold">
                  {{ (stats.total_place / (stats.play || 1)).toFixed(2) }}
                </div>
              </div>

              <!-- cherry 吃鸡率 -->
              <div class="w-12.5" v-if="stats.first_place && stats.play">
                <div class="text-[11px] text-black/70 dark:text-white/70">
                  {{ t('opgg.champion.1st') }}
                </div>
                <div class="text-[13px] font-bold">
                  {{ ((stats.first_place / (stats.play || 1)) * 100).toFixed(2) }}%
                </div>
              </div>

              <!-- 胜率 1 -->
              <div class="w-12.5" v-if="typeof stats.win_rate === 'number'">
                <div class="text-[11px] text-black/70 dark:text-white/70">
                  {{ t('opgg.champion.winRate') }}
                </div>
                <div class="text-[13px] font-bold">{{ (stats.win_rate * 100).toFixed(2) }}%</div>
              </div>

              <!-- 选取率 -->
              <div class="w-12.5" v-if="typeof stats.pick_rate === 'number'">
                <div class="text-[11px] text-black/70 dark:text-white/70">
                  {{ t('opgg.champion.pickRate') }}
                </div>
                <div class="text-[13px] font-bold">{{ (stats.pick_rate * 100).toFixed(2) }}%</div>
              </div>

              <!-- 禁用率 -->
              <div class="w-12.5" v-if="typeof stats.ban_rate === 'number'">
                <div class="text-[11px] text-black/70 dark:text-white/70">
                  {{ t('opgg.champion.banRate') }}
                </div>
                <div class="text-[13px] font-bold">{{ (stats.ban_rate * 100).toFixed(2) }}%</div>
              </div>
            </template>
          </div>
        </div>

        <!-- 堆叠的艺术 -->
        <!-- LOL.PS 使用自身公布的英雄对位胜率；OP.GG 已在顶部克制表展示。 -->
        <OpggChampionCounters v-if="effectiveSource === 'lolps'" />
        <OpggChampionBalance />
        <OpggChampionKiwiAugments v-if="mode !== 'aram_mayhem' || mayhemSection === 'augments'" />
        <OpggChampionSpells />
        <OpggChampionRunes />
        <OpggChampionSynergies />
        <OpggChampionAugments />
        <OpggChampionSkills />
        <template v-if="mode !== 'aram_mayhem' || mayhemSection === 'items'">
          <OpggChampionImportItemSet />
          <OpggChampionStarterItems />
          <OpggChampionBoots />
          <OpggChampionPrismItems />
          <OpggChampionCoreItems />
          <OpggChampionLastItems />
          <NEmpty
            v-if="mode === 'aram_mayhem' && !hasMayhemItems"
            class="col-span-full py-8"
            :description="
              t(
                effectiveSource === 'qq101'
                  ? 'opgg.champion.mayhemItemsUnsupported'
                  : 'opgg.champion.mayhemItemsUnavailable'
              )
            "
          >
            <template #extra>
              <NButton
                v-if="effectiveSource === 'qq101'"
                size="small"
                @click="changeSource('opgg')"
              >
                {{ t('opgg.champion.switchToOpgg') }}
              </NButton>
              <NButton v-else size="small" :loading="isLoading" @click="() => refresh()">
                {{ t('opgg.filters.refresh') }}
              </NButton>
            </template>
          </NEmpty>
        </template>

        <NEmpty
          v-if="
            mode === 'aram_mayhem' && mayhemSection === 'augments' && !kiwiAugments?.data.length
          "
          class="col-span-full py-8"
          :description="t('opgg.champion.mayhemAugmentsUnavailable')"
        >
          <template #extra>
            <NButton size="small" :loading="isLoading" @click="() => refresh()">
              {{ t('opgg.filters.refresh') }}
            </NButton>
          </template>
        </NEmpty>

        <div v-if="mode !== 'aram_mayhem' && isEmpty">
          <div
            class="rounded border border-black/10 p-2 py-14 text-center text-sm font-bold text-black/60 last:mb-0 dark:border-[#37373c] dark:text-white/60"
          >
            {{ t('opgg.champion.empty') }}
          </div>
        </div>
      </div>
    </NScrollbar>
  </div>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useTranslation } from 'i18next-vue'
import { NButton, NEmpty, NScrollbar, NSpin, NTab, NTabs } from 'naive-ui'
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { useOpgg } from './context'
import { resolveMatchupSessionIdentity } from './matchup-lifecycle'
import {
  matchesMatchupOverlayIdentity,
  matchupPopulationStatedOnCard,
  opggPositionToMatchupLane,
  useMatchupOverlay
} from './matchup-overlay'
import { getTierRingColorClass, getTierTextColorClass } from './utils/theme'
import OpggChampionAugments from './widgets/OpggChampionAugments.vue'
import OpggChampionBalance from './widgets/OpggChampionBalance.vue'
import OpggChampionBoots from './widgets/OpggChampionBoots.vue'
import OpggChampionCoreItems from './widgets/OpggChampionCoreItems.vue'
import OpggChampionCounters from './widgets/OpggChampionCounters.vue'
import OpggChampionImportItemSet from './widgets/OpggChampionImportItemSet.vue'
import OpggChampionKiwiAugments from './widgets/OpggChampionKiwiAugments.vue'
import OpggChampionLastItems from './widgets/OpggChampionLastItems.vue'
import OpggChampionPrismItems from './widgets/OpggChampionPrismItems.vue'
import OpggChampionRunes from './widgets/OpggChampionRunes.vue'
import OpggChampionSkills from './widgets/OpggChampionSkills.vue'
import OpggChampionSpells from './widgets/OpggChampionSpells.vue'
import OpggChampionStarterItems from './widgets/OpggChampionStarterItems.vue'
import OpggChampionSynergies from './widgets/OpggChampionSynergies.vue'
import MatchupPopulationNote from './widgets/counter-intel/MatchupPopulationNote.vue'

const {
  champion,
  position,
  region,
  tier,
  version,
  mode,
  effectiveSource,
  kiwiAugments,
  changeSource,
  refresh,
  cancel,
  isLoading
} = useOpgg()
const { matchupOverlay, matchupOverlayIdentity, matchupOverlayMeta, matchupOverlayPopulation } =
  useMatchupOverlay()

const { t } = useTranslation()

const resources = useAkariResourceProvider()
const lcs = useLeagueClientStore()
const mayhemSection = ref<'items' | 'augments'>('items')
watch(mode, () => {
  mayhemSection.value = 'items'
})
const hasMayhemItems = computed(() => {
  const data = champion.value?.data
  return (
    !!data &&
    [data.core_items, data.boots, data.starter_items, data.last_items].some(
      (items) => items?.length
    )
  )
})

const activeMatchupGameId = computed(
  () =>
    resolveMatchupSessionIdentity({
      phase: lcs.gameflow.phase,
      champSelectSession: lcs.champSelect.session,
      gameflowSession: lcs.gameflow.session
    })?.gameId ?? null
)

const summary = computed(() => {
  if (!champion.value) {
    return null
  }

  return champion.value.data.summary
})

const stats = computed(() => {
  if (!summary.value) {
    return null
  }

  const positionStats = summary.value.positions?.find(
    (p) => p.name.toLowerCase() === position.value?.toLowerCase()
  )?.stats

  if (!positionStats) {
    return summary.value.average_stats
  }

  return positionStats
})

const hasActiveMatchupOverlay = computed(() => {
  if (!summary.value || !matchupOverlay.value) return false
  return matchesMatchupOverlayIdentity(summary.value.id, matchupOverlayIdentity.value, {
    gameId: activeMatchupGameId.value,
    lane: opggPositionToMatchupLane(position.value),
    region: region.value,
    tier: tier.value,
    version: version.value,
    mode: mode.value,
    source: effectiveSource.value ?? 'unknown'
  })
})

const activeMatchupMeta = computed(() => {
  return hasActiveMatchupOverlay.value ? matchupOverlayMeta.value : null
})

// 对位数据取自别的人群（所选人群样本不足或数据不全）时非空；与上面的胜率、场次属于同一份结果。
const activeMatchupPopulation = computed(() => {
  return hasActiveMatchupOverlay.value ? matchupOverlayPopulation.value : null
})

// [lolps] 告诉对位面板：卡片上这一条此刻有没有显示出来（条件与模板里那一条完全相同）。面板折叠时
// 只有在这里确实写着的情况下才省掉它自己那一句。
watch(
  () => !!(champion.value && summary.value && stats.value && activeMatchupPopulation.value),
  (shown) => (matchupPopulationStatedOnCard.value = shown),
  { immediate: true }
)
onBeforeUnmount(() => (matchupPopulationStatedOnCard.value = false))

const tierText = computed(() => {
  if (!champion.value) {
    return '-'
  }

  const tierData = stats.value?.tier_data

  if (!tierData) {
    return '-'
  }

  if (tierData.tier == null) {
    return '-'
  }

  if (tierData.tier === 0) {
    return 'OP'
  }

  return t('opgg.champion.tierText', {
    tier: tierData.tier
  })
})

const isEmpty = computed(() => {
  return (
    champion.value &&
    (!kiwiAugments.value || kiwiAugments.value.data.length === 0) &&
    (!champion.value.data.augment_group || champion.value.data.augment_group.length === 0) &&
    (!champion.value.data.synergies || champion.value.data.synergies.length === 0) &&
    (!champion.value.data.runes || champion.value.data.runes.length === 0) &&
    (!champion.value.data.skill_masteries || champion.value.data.skill_masteries.length === 0) &&
    (!champion.value.data.counters || champion.value.data.counters.length === 0) &&
    (!champion.value.data.skills || champion.value.data.skills.length === 0) &&
    (!champion.value.data.starter_items || champion.value.data.starter_items.length === 0) &&
    (!champion.value.data.last_items || champion.value.data.last_items.length === 0) &&
    (!champion.value.data.core_items || champion.value.data.core_items.length === 0) &&
    (!champion.value.data.prism_items || champion.value.data.prism_items.length === 0) &&
    (!champion.value.data.boots || champion.value.data.boots.length === 0)
  )
})
</script>
