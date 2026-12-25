import type {
  ChampionDataFallbackReason,
  ChampionDataPreferences,
  ChampionDataSourceAvailability,
  ChampionDataSourceId
} from '@shared/data-adapter/champion-data'
import { defineStore } from 'pinia'
import { shallowReactive, shallowRef } from 'vue'

export const useChampionDataStore = defineStore('shard:champion-data-renderer', () => {
  const settings = shallowReactive({
    preferredSource: 'opgg' as ChampionDataSourceId,
    preferences: {
      mode: 'ranked',
      position: 'top',
      region: 'kr',
      tier: 'emerald_plus'
    } as ChampionDataPreferences,
    // [lolps] 对位数据不够时是否改用别的人群（主进程 state.ts 同名设置）。
    widenMatchupPopulation: true
  })
  const availability = shallowRef<ChampionDataSourceAvailability>({
    preferredSource: 'opgg',
    sources: {
      opgg: { enabled: true },
      qq101: { enabled: false },
      lolps: { enabled: true }
    }
  })
  const lastEffectiveSource = shallowRef<ChampionDataSourceId | null>(null)
  const lastFallbackReason = shallowRef<ChampionDataFallbackReason | null>(null)

  return {
    settings,
    availability,
    lastEffectiveSource,
    lastFallbackReason
  }
})
