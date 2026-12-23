import type { SpecialistMatch } from '@shared/shards/specialist-builds'
import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

export const useSpecialistMatchStore = defineStore('shard:specialist-builds-renderer', () => {
  const current = shallowRef<SpecialistMatch | null>(null)
  return { current }
})
