<template>
  <div
    class="flex flex-wrap items-center gap-x-2.5 gap-y-1"
    role="group"
    :aria-label="t('opgg.specialist.auto.title')"
  >
    <NCheckbox size="small" v-model:checked="settings.autoZed99Runes">
      {{ t('opgg.specialist.auto.runes') }}
    </NCheckbox>
    <NCheckbox size="small" v-model:checked="settings.autoZed99Spells">
      {{ t('opgg.specialist.auto.spells') }}
    </NCheckbox>
  </div>
</template>

<script setup lang="ts">
import { useOpggStore } from '@opgg-window/shards/opgg/store'
import { useTranslation } from 'i18next-vue'
import { NCheckbox } from 'naive-ui'

const { t } = useTranslation()
const settings = useOpggStore().frontendSettings
</script>
