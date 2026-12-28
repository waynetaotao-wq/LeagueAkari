<template>
  <SpecialistCard
    v-if="visible && specialist && !history?.unavailable"
    :key="key + ':' + specialist.championId"
    :specialist="specialist"
    :history="history"
    :failed="failed"
    :enemy-ids="ids"
    :target="target"
    :lane="lane"
    :assumed-lane="assumedLane"
    :pending-lane="pendingLane"
    :manual="manual"
    :matchup="matchup"
    :draft-reference="pinned"
    @select="pin"
    @preview="manual = $event"
  >
    <template #default="{ opponent, featured }">
      <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        <NTooltip>
          <template #trigger>
            <span class="muted cursor-help">{{ t('opgg.specialist.auto.short') }}</span>
          </template>
          <div class="max-w-72">{{ t('opgg.specialist.auto.description') }}</div>
        </NTooltip>
        <ImportControls />
        <InGameAccess :label="specialist.label" />
        <span
          v-if="featured && !featured.spells.includes(SUMMONER_SPELL_FLASH_ID)"
          class="caution font-semibold"
        >
          {{ t('opgg.specialist.auto.noFlash') }}
        </span>
        <ImportStatus :display="display" />
        <NDropdown
          v-if="display.choices?.length"
          trigger="click"
          :options="pageOptions"
          @select="selectPage"
        >
          <NButton size="tiny" secondary type="warning">{{
            t('opgg.specialist.auto.choosePage')
          }}</NButton>
        </NDropdown>
        <NButton v-if="display.retry" size="tiny" quaternary @click="reapply()">
          {{ t('opgg.specialist.auto.retry') }}
        </NButton>
      </div>
      <NModal
        v-if="choice"
        :show="true"
        preset="dialog"
        type="warning"
        class="max-w-[92vw]"
        :title="t('opgg.specialist.auto.replaceTitle')"
        :content="
          t('opgg.specialist.auto.replaceMessage', {
            name: choice.name,
            id: choice.id,
            champion: opponent,
            page: SPECIALIST_RUNE_PAGE
          })
        "
        :positive-text="t('opgg.specialist.auto.confirm')"
        :negative-text="t('opgg.specialist.auto.cancel')"
        @positive-click="confirmPage"
        @negative-click="choice = null"
        @update:show="choice = null"
      />
    </template>
  </SpecialistCard>
</template>

<script setup lang="ts">
import { SpecialistCard } from '@renderer-shared/components/specialist-builds'
import { SUMMONER_SPELL_FLASH_ID } from '@shared/constants/summoner-spells'
import { SPECIALIST_RUNE_PAGE } from '@shared/shards/specialist-builds'
import { useTranslation } from 'i18next-vue'
import { NButton, NDropdown, NModal, NTooltip } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'

import ImportControls from './ImportControls.vue'
import ImportStatus from './ImportStatus.vue'
import InGameAccess from './InGameAccess.vue'
import type { PageChoice } from './import-executor'
import { useSpecialist } from './use-specialist'

const {
  history,
  failed,
  visible,
  key,
  ids,
  target,
  manual,
  specialist,
  lane,
  assumedLane,
  pendingLane,
  pin,
  pinned,
  matchup,
  display,
  reapply
} = useSpecialist()

const { t } = useTranslation()
const choice = shallowRef<PageChoice | null>(null)
const pageOptions = computed(
  () =>
    display.value.choices?.map((page) => ({
      key: page.id,
      label: t('opgg.specialist.auto.pageOption', { name: page.name, id: page.id })
    })) ?? []
)
function selectPage(id: number) {
  choice.value = display.value.choices?.find((page) => page.id === id) ?? null
}
function confirmPage() {
  const page = choice.value
  if (page && display.value.choices?.includes(page)) reapply(page)
  choice.value = null
}
watch(
  () => display.value.choices,
  () => {
    choice.value = null
  }
)
</script>

<style scoped>
.muted {
  color: var(--muted);
}
.caution {
  color: var(--warning);
}
</style>
