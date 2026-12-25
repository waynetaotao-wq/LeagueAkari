<template>
  <span v-if="text" class="min-w-0 flex-auto break-words" :class="tone" role="status">{{
    text
  }}</span>
</template>

<script setup lang="ts">
import { useTranslation } from 'i18next-vue'
import { computed } from 'vue'

import { statusText, statusTone } from './import-status'
import type { ImportDisplay } from './use-import'

// [lolps] The status line of the Zed99 import. Colours come from the card it sits in.
const props = defineProps<{ display: ImportDisplay }>()
const { t } = useTranslation()
const text = computed(() => statusText(props.display, (key, values) => t(key, values ?? {})))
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
