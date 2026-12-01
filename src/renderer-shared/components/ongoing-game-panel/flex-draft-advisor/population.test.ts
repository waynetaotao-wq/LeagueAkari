import type { RankedStats } from '@shared/types/league-client/ranked'
import { describe, expect, it } from 'vitest'

import { draftPopulation, draftRank, draftRegion } from './population'

function ranked(
  solo: Partial<{ tier: string; previousSeasonEndTier: string }> | null,
  flex: Partial<{ tier: string; previousSeasonEndTier: string }> | null = null,
  highestPreviousSeasonEndTier = ''
) {
  return {
    highestPreviousSeasonEndTier,
    queueMap: {
      ...(solo ? { RANKED_SOLO_5x5: solo } : {}),
      ...(flex ? { RANKED_FLEX_SR: flex } : {})
    }
  } as unknown as RankedStats
}

describe('which public statistics fit the local player', () => {
  it('names the player’s own server the way the source does', () => {
    expect(draftRegion('NA', 'NA1')).toBe('na')
    expect(draftRegion('na', '')).toBe('na')
    expect(draftRegion('', 'EUW1')).toBe('euw')
    expect(draftRegion('EUNE', 'EUN1')).toBe('eune')
    expect(draftRegion('KR', 'KR')).toBe('kr')
    expect(draftRegion('LA1', 'LA1')).toBe('lan')
    expect(draftRegion('LA2', 'LA2')).toBe('las')
    expect(draftRegion('OC1', 'OC1')).toBe('oce')
    expect(draftRegion('SG2', 'SG2')).toBe('sg')
    expect(draftRegion(' jp ', undefined)).toBe('jp')
  })

  it('reads worldwide statistics for a server the source does not have', () => {
    expect(draftRegion('TENCENT', 'HN1')).toBe('global')
    expect(draftRegion('PBE', 'PBE1')).toBe('global')
    expect(draftRegion(undefined, null)).toBe('global')
    // An unknown platform id does not hide a known region.
    expect(draftRegion('NA', 'SOMETHING')).toBe('na')
  })

  it('takes the rank of the queue being played, then the other queue, then last season', () => {
    const both = ranked({ tier: 'EMERALD' }, { tier: 'GOLD' })
    expect(draftRank(both, 420)).toBe('EMERALD')
    expect(draftRank(both, 440)).toBe('GOLD')
    // Team modes are judged by the solo queue rank first.
    expect(draftRank(both, 710)).toBe('EMERALD')
    expect(draftRank(both, 700)).toBe('EMERALD')
    expect(draftRank(ranked({ tier: '' }, { tier: 'silver' }), 420)).toBe('SILVER')
    expect(draftRank(ranked({ tier: 'NONE' }, null), 440)).toBeNull()
    expect(
      draftRank(ranked({ tier: 'NONE', previousSeasonEndTier: 'PLATINUM' }, { tier: '' }), 420)
    ).toBe('PLATINUM')
    expect(
      draftRank(ranked({ tier: 'UNRANKED' }, { tier: '', previousSeasonEndTier: 'BRONZE' }), 420)
    ).toBe('BRONZE')
    expect(draftRank(ranked(null, null, 'DIAMOND'), 420)).toBe('DIAMOND')
  })

  it('has no rank for a player without one or with an unreadable answer', () => {
    expect(draftRank(undefined, 420)).toBeNull()
    expect(draftRank(null, 440)).toBeNull()
    expect(draftRank({} as RankedStats, 420)).toBeNull()
    expect(draftRank(ranked({ tier: 'WOOD' }, { tier: '???' }, 'N/A'), 420)).toBeNull()
  })

  it('reads the lanes at the player’s own rank and matchups in the range centred on it', () => {
    const auth = { region: 'NA', rsoPlatformId: 'NA1' }
    const expected: Array<[string, string, string]> = [
      ['IRON', 'iron', 'ibsg'],
      ['BRONZE', 'bronze', 'ibsg'],
      ['SILVER', 'silver', 'ibsg'],
      ['GOLD', 'gold', 'all'],
      ['PLATINUM', 'platinum', 'gold_plus'],
      ['EMERALD', 'emerald', 'emerald_plus'],
      ['DIAMOND', 'diamond', 'diamond_plus'],
      ['MASTER', 'master_plus', 'master_plus'],
      ['GRANDMASTER', 'master_plus', 'master_plus'],
      ['CHALLENGER', 'master_plus', 'master_plus']
    ]
    for (const [rank, tier, bracket] of expected)
      expect(draftPopulation(auth, ranked({ tier: rank }), 420)).toEqual({
        region: 'na',
        tier,
        bracket,
        rank
      })
  })

  it('reads every rank together when the player has none, and worldwide without a known server', () => {
    expect(draftPopulation(null, undefined, 420)).toEqual({
      region: 'global',
      tier: 'all',
      bracket: 'all',
      rank: null
    })
    expect(draftPopulation({ region: 'KR' }, ranked({ tier: '' }), 440)).toEqual({
      region: 'kr',
      tier: 'all',
      bracket: 'all',
      rank: null
    })
  })
})
