<template>
  <span v-if="text" class="min-w-0 flex-auto break-words" :class="tone" role="status">{{
    text
  }}</span>
</template>

<script setup lang="ts">
import { SPECIALIST_RUNE_PAGE } from '@shared/shards/specialist-builds'
import { useTranslation } from 'i18next-vue'
import { computed } from 'vue'

import { statusText, statusTone } from './import-status'
import type { ImportDisplay } from './use-import'

// [lolps] The status line of the specialist import. Colours come from the card it sits in.
// `page`: the name of the shared rune page, for the phrases that mention it.
const props = defineProps<{ display: ImportDisplay }>()
const { t } = useTranslation()
const text = computed(() =>
  statusText(props.display, (key, values) => t(key, { page: SPECIALIST_RUNE_PAGE, ...values }))
)
const tone = computed(() => statusTone(props.display))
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
