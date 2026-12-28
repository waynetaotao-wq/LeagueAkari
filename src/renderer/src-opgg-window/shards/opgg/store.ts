import { ModeType, PositionType, RegionType, TierType } from '@shared/types/opgg'
import { defineStore } from 'pinia'
import { shallowReactive } from 'vue'

export const useOpggStore = defineStore('shard:opgg-renderer', () => {
  const frontendSettings = shallowReactive({
    autoApplyRunes: false,
    autoApplyItems: false,
    autoApplySpells: false,
    // [lolps] The two import switches and the D/F option of the specialist import (绝活实战),
    // for every champion that has a specialist. The keys keep the names they were saved under
    // while Zed99 was the only one, so a choice made then carries over.
    autoZed99Runes: false,
    autoZed99Spells: false,
    zed99UseFlashPreference: false
  })

  const savedPreferences = shallowReactive<{
    flashPosition: 'auto' | 'd' | 'f'
    mode: ModeType
    position: PositionType
    region: RegionType
    tier: TierType
  }>({
    flashPosition: 'auto',
    mode: 'ranked',
    position: 'top',
    region: 'global',
    tier: 'all'
  })

  return {
    frontendSettings,
    savedPreferences
  }
})
