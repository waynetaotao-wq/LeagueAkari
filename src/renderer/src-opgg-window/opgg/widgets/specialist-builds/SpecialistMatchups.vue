<template>
  <SpecialistCard
    v-if="visible && !history?.unavailable"
    :key="key"
    :history="history"
    :failed="failed"
    :enemy-ids="ids"
    :target="target"
    :pending-mid="pendingMid"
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
        <InGameAccess />
        <span
          v-if="featured && !featured.spells.includes(SUMMONER_SPELL_FLASH_ID)"
          class="caution font-semibold"
        >
          {{ t('opgg.specialist.auto.noFlash') }}
        </span>
        <span
          v-if="feedback"
          class="min-w-0 flex-auto break-words"
          :class="feedbackClass"
          role="status"
          >{{ feedback }}</span
        >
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
            champion: opponent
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
import { useTranslation } from 'i18next-vue'
import { NButton, NDropdown, NModal, NTooltip } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'

import ImportControls from './ImportControls.vue'
import InGameAccess from './InGameAccess.vue'
import type { PageChoice } from './import-executor'
import { slots } from './import-rules'
import { useSpecialist } from './use-specialist'

const {
  history,
  failed,
  visible,
  key,
  ids,
  target,
  manual,
  pendingMid,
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
const feedback = computed(() => {
  const { reason, report } = display.value
  if (reason) return t('opgg.specialist.auto.' + reason)
  const status = (outcome: string) =>
    t(
      'opgg.specialist.auto.' +
        (outcome === 'noRoom' && display.value.choices?.length ? 'full' : outcome)
    )
  const outcomes = Object.values(report)
  if (!outcomes.length) return ''
  if (outcomes.every((v) => v === outcomes[0])) return status(outcomes[0])
  if (outcomes.every((v) => v === 'same' || v === 'applied'))
    return t('opgg.specialist.auto.applied')
  return slots
    .filter((slot) => report[slot])
    .map((slot) =>
      t('opgg.specialist.auto.result', {
        name: t('opgg.specialist.auto.' + (slot === 'spells' ? 'shortSpells' : slot)),
        status: status(report[slot]!)
      })
    )
    .join(' · ')
})
const feedbackClass = computed(() => {
  const values = Object.values(display.value.report)
  if (values.length && values.every((v) => v === 'same' || v === 'applied')) return 'accent'
  if (
    display.value.reason === 'conflict' ||
    values.some((v) => !['pending', 'resources', 'personal', 'applied', 'same'].includes(v))
  )
    return 'caution'
  return 'muted'
})
</script>

<style scoped>
.accent {
  color: var(--accent);
}
.muted {
  color: var(--muted);
}
.caution {
  color: var(--warning);
}
</style>
