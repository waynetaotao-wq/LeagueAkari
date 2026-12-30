<template>
  <div>
    <!-- buttons + tabs -->
    <div class="mb-1 flex items-center gap-1">
      <NSelect
        size="small"
        :placeholder="t('opgg.filters.source')"
        :options="sourceOptions"
        :value="preferredSource"
        :title="t('opgg.filters.source')"
        class="w-22!"
        :consistent-menu-width="false"
        :disabled="isLoading"
        @update:value="changeSource"
      />

      <a :href="sourceHomeUrl" :title="sourceHomeTitle" target="_blank">
        <NButton secondary class="size-8!">
          <template #icon>
            <NIcon><OpenOutline /></NIcon>
          </template>
        </NButton>
      </a>

      <!-- refresh -->
      <NButton
        secondary
        class="size-8!"
        :title="t('opgg.filters.refresh')"
        :loading="isLoading"
        @click="() => refresh()"
      >
        <template #icon>
          <NIcon><RefreshSharp /></NIcon>
        </template>
      </NButton>

      <!-- settings -->
      <NButton
        secondary
        class="size-8!"
        :title="t('opgg.filters.settings.button')"
        @click="isSettingsShow = true"
      >
        <template #icon>
          <NIcon><Settings /></NIcon>
        </template>
      </NButton>

      <NTabs class="tabs" :value="currentTab" type="segment" size="small" @update:value="setTab">
        <NTab name="champions" :tab="t('opgg.filters.champions')" />
        <NTab :title="t('opgg.filters.champion')" name="champion" :disabled="!championId">
          <div v-if="championId" class="flex items-center gap-2">
            <ChampionIcon round class="size-5" :champion-id="championId" />
            <span>{{ resources.champions.name(championId) }}</span>
          </div>
          <div v-else>{{ t('opgg.filters.empty') }}</div>
        </NTab>
      </NTabs>
    </div>

    <!-- filters -->
    <!-- [lolps] 2026-12-30 这五个下拉框平时是程序按对局自动选好的，很少去动：默认收成一行
         摘要（写明当前选的是什么），点一下展开成原来的五个下拉框，展开或收起会记住。 -->
    <div
      v-if="!filtersOpen"
      role="button"
      tabindex="0"
      class="flex h-6 cursor-pointer items-center gap-2 rounded px-1.5 text-xs text-black/60 transition-colors hover:bg-black/5 hover:text-black/80 dark:text-white/60 dark:hover:bg-white/6 dark:hover:text-white/85"
      :title="t('opgg.filters.expandFilters')"
      :aria-label="t('opgg.filters.expandFilters')"
      aria-expanded="false"
      @click="filtersOpen = true"
      @keydown.enter.prevent="filtersOpen = true"
      @keydown.space.prevent="filtersOpen = true"
    >
      <span class="min-w-0 flex-1 truncate">{{ filterSummary }}</span>
      <NIcon class="shrink-0 text-sm"><ChevronDown /></NIcon>
    </div>
    <div v-else class="flex gap-1">
      <NSelect
        size="small"
        :placeholder="t('opgg.filters.mode')"
        :options="modeOptions"
        :value="mode"
        @update:value="changeMode"
        :render-label="renderLabel"
        class="w-0! flex-1"
        :consistent-menu-width="false"
        :disabled="isLoading"
      />
      <NSelect
        v-if="supportsFilter('region')"
        size="small"
        :placeholder="t('opgg.filters.region')"
        :options="regionOptions"
        :value="region"
        @update:value="changeRegion"
        :render-label="renderLabel"
        class="w-0! flex-1"
        :consistent-menu-width="false"
        :disabled="isLoading"
      />
      <NSelect
        v-if="supportsFilter('tier')"
        size="small"
        :placeholder="t('opgg.filters.rankTier')"
        :options="tierOptions"
        :value="tier"
        @update:value="changeTier"
        :render-label="renderLabel"
        class="w-0! flex-1"
        :consistent-menu-width="false"
        :disabled="isLoading"
      />
      <NSelect
        v-if="supportsFilter('position')"
        size="small"
        :placeholder="t('opgg.filters.position')"
        :options="positionOptions"
        :value="position"
        @update:value="changePosition"
        class="w-18!"
        :render-label="renderLabel"
        :consistent-menu-width="false"
        :disabled="isLoading"
      />
      <NSelect
        v-if="supportsFilter('patch')"
        size="small"
        :placeholder="t('opgg.filters.version')"
        :value="version"
        :options="versionOptions"
        @update:value="changeVersion"
        :render-label="renderLabel"
        class="w-18!"
        :consistent-menu-width="false"
        :disabled="isLoading || versions.length === 0"
      />
      <NButton
        quaternary
        class="size-7! shrink-0"
        :title="t('opgg.filters.collapseFilters')"
        :aria-label="t('opgg.filters.collapseFilters')"
        aria-expanded="true"
        @click="filtersOpen = false"
      >
        <template #icon>
          <NIcon><ChevronUp /></NIcon>
        </template>
      </NButton>
    </div>

    <!-- settings modal -->
    <NModal v-model:show="isSettingsShow" transform-origin="center">
      <div class="w-125 max-w-[90vw]">
        <SettingsPane @close="isSettingsShow = false" />
      </div>
    </NModal>
  </div>
</template>

<script setup lang="tsx">
import {
  useModeOptions,
  usePositionOptions,
  useRegionOptions,
  useTierOptions
} from '@opgg-window/opgg/utils/options'
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import {
  type ChampionDataFilter,
  type ChampionDataMode,
  getChampionDataCapability
} from '@shared/data-adapter/champion-data'
import { ChevronDown, ChevronUp, OpenOutline, RefreshSharp, Settings } from '@vicons/ionicons5'
import { useLocalStorage } from '@vueuse/core'
import { useTranslation } from 'i18next-vue'
import { NButton, NIcon, NModal, NSelect, NTab, NTabs, SelectRenderLabel } from 'naive-ui'
import { computed, ref } from 'vue'

import { useOpgg } from './context'
import { FILTERS_OPEN_KEY, filterSummaryText } from './filter-summary'
import SettingsPane from './widgets/Settings.vue'

const { t } = useTranslation()
const resources = useAkariResourceProvider()
const championDataStore = useChampionDataStore()

const {
  currentTab,
  mode,
  versions,
  version,
  tier,
  position,
  region,
  isLoading,
  championId,
  preferredSource,
  changeSource,
  changeMode,
  changePosition,
  changeRegion,
  changeTier,
  changeVersion,
  refresh,
  setTab
} = useOpgg()

const isSettingsShow = ref(false)

const { modeOptions } = useModeOptions(preferredSource)
const { regionOptions } = useRegionOptions(preferredSource)
const { tierOptions } = useTierOptions(preferredSource)
const { positionOptions } = usePositionOptions()

const versionOptions = computed(() =>
  versions.value.map((version) => ({ label: version, value: version }))
)

const sourceOptions = computed(() =>
  (['opgg', 'qq101', 'lolps'] as const).map((source) => ({
    label: source === 'lolps' ? 'LOL.PS' : t(`opgg.filters.sources.${source}`),
    value: source,
    disabled: !championDataStore.availability.sources[source].enabled
  }))
)

const capability = computed(() =>
  getChampionDataCapability(preferredSource.value, mode.value as ChampionDataMode)
)

const supportsFilter = (filter: ChampionDataFilter) =>
  capability.value?.filters.includes(filter) ?? false

// [lolps] 筛选一行默认收起；摘要按下拉框的顺序写出每一项当前选的是什么，这一数据源没有的那几项不写。
const filtersOpen = useLocalStorage(FILTERS_OPEN_KEY, false)
const filterSummary = computed(() =>
  filterSummaryText([
    { options: modeOptions.value, value: mode.value },
    { shown: supportsFilter('region'), options: regionOptions.value, value: region.value },
    { shown: supportsFilter('tier'), options: tierOptions.value, value: tier.value },
    { shown: supportsFilter('position'), options: positionOptions.value, value: position.value },
    { shown: supportsFilter('patch'), options: versionOptions.value, value: version.value }
  ])
)

const sourceHomeUrl = computed(() => {
  switch (preferredSource.value) {
    case 'qq101':
      return 'https://101.qq.com'
    case 'lolps':
      return 'https://lol.ps'
    default:
      return 'https://op.gg'
  }
})

const sourceHomeTitle = computed(() =>
  t('opgg.filters.openSource', {
    source:
      preferredSource.value === 'lolps'
        ? 'LOL.PS'
        : t(`opgg.filters.sources.${preferredSource.value}`)
  })
)

const renderLabel: SelectRenderLabel = (option) => {
  return <span class="text-xs">{option.label as string}</span>
}
</script>
