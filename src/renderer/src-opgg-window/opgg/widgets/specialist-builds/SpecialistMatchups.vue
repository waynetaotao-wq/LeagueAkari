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
    @preview="manual = $event"
  />
</template>

<script setup lang="ts">
import SpecialistCard from './SpecialistCard.vue'
import { useSpecialist } from './use-specialist'

const { history, failed, visible, key, ids, target, manual, pendingMid } = useSpecialist()
</script>
