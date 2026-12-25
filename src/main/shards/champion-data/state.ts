import type {
  ChampionDataFallbackReason,
  ChampionDataPreferences,
  ChampionDataSourceAvailability,
  ChampionDataSourceId
} from '@shared/data-adapter/champion-data'
import { makeAutoObservable, observableRef } from 'mobx'

export class ChampionDataSettings {
  preferredSource: ChampionDataSourceId = 'opgg'
  // [lolps] 默认韩服 · 翡翠+（对位构筑 / 克制榜 / 通用构筑共用此偏好；用户可随时改回全地区）
  preferences: ChampionDataPreferences = {
    mode: 'ranked',
    position: 'top',
    region: 'kr',
    tier: 'emerald_plus'
  }

  /**
   * [lolps] 所选人群（上面的大区 + 段位）拿不到能直接交给自动配置的对位构筑时，是否允许按固定阶梯
   * 改用别的人群（counter-intel.ts 的 widen）。关掉就只用所选人群自己的答复，一个多余的请求都不发。
   */
  widenMatchupPopulation = true

  setPreferredSource(source: ChampionDataSourceId) {
    this.preferredSource = source
  }

  setPreferences(preferences: ChampionDataPreferences) {
    this.preferences = preferences
  }

  setWidenMatchupPopulation(enabled: boolean) {
    this.widenMatchupPopulation = enabled
  }

  constructor() {
    makeAutoObservable(this, {
      preferences: observableRef
    })
  }
}

export class ChampionDataState {
  availability: ChampionDataSourceAvailability = {
    preferredSource: 'opgg',
    sources: {
      opgg: { enabled: true },
      qq101: { enabled: false },
      lolps: { enabled: true }
    }
  }
  lastEffectiveSource: ChampionDataSourceId | null = null
  lastFallbackReason: ChampionDataFallbackReason | null = null

  setAvailability(availability: ChampionDataSourceAvailability) {
    this.availability = availability
  }

  setLastResolution(
    effectiveSource: ChampionDataSourceId | null,
    fallbackReason: ChampionDataFallbackReason | null
  ) {
    this.lastEffectiveSource = effectiveSource
    this.lastFallbackReason = fallbackReason
  }

  constructor() {
    makeAutoObservable(this, {
      availability: observableRef
    })
  }
}
