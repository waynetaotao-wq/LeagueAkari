import type { RankedStats } from '@shared/types/league-client/ranked'
import { describe, expect, it } from 'vitest'

import { opggPopulation, opggRank, opggRegion } from './index'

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
    expect(opggRegion('NA', 'NA1')).toBe('na')
    expect(opggRegion('na', '')).toBe('na')
    expect(opggRegion('', 'EUW1')).toBe('euw')
    expect(opggRegion('EUNE', 'EUN1')).toBe('eune')
    expect(opggRegion('KR', 'KR')).toBe('kr')
    expect(opggRegion('LA1', 'LA1')).toBe('lan')
    expect(opggRegion('LA2', 'LA2')).toBe('las')
    expect(opggRegion('OC1', 'OC1')).toBe('oce')
    expect(opggRegion('SG2', 'SG2')).toBe('sg')
    expect(opggRegion(' jp ', undefined)).toBe('jp')
  })

  it('reads worldwide statistics for a server the source does not have', () => {
    expect(opggRegion('TENCENT', 'HN1')).toBe('global')
    expect(opggRegion('PBE', 'PBE1')).toBe('global')
    expect(opggRegion(undefined, null)).toBe('global')
    // An unknown platform id does not hide a known region.
    expect(opggRegion('NA', 'SOMETHING')).toBe('na')
  })

  it('takes the rank of the queue being played, then the other queue, then last season', () => {
    const both = ranked({ tier: 'EMERALD' }, { tier: 'GOLD' })
    expect(opggRank(both, 420)).toBe('EMERALD')
    expect(opggRank(both, 440)).toBe('GOLD')
    // Team modes are judged by the solo queue rank first.
    expect(opggRank(both, 710)).toBe('EMERALD')
    expect(opggRank(both, 700)).toBe('EMERALD')
    expect(opggRank(ranked({ tier: '' }, { tier: 'silver' }), 420)).toBe('SILVER')
    expect(opggRank(ranked({ tier: 'NONE' }, null), 440)).toBeNull()
    expect(
      opggRank(ranked({ tier: 'NONE', previousSeasonEndTier: 'PLATINUM' }, { tier: '' }), 420)
    ).toBe('PLATINUM')
    expect(
      opggRank(ranked({ tier: 'UNRANKED' }, { tier: '', previousSeasonEndTier: 'BRONZE' }), 420)
    ).toBe('BRONZE')
    expect(opggRank(ranked(null, null, 'DIAMOND'), 420)).toBe('DIAMOND')
  })

  it('accepts the queue list when the map is missing and ignores malformed ranks', () => {
    const stats = {
      queues: [
        { queueType: 'RANKED_SOLO_5x5', tier: 'GOLD' },
        { queueType: 'RANKED_FLEX_SR', tier: 'EMERALD' }
      ]
    } as RankedStats
    expect(opggPopulation({ region: 'NA' }, stats, 440).tier).toBe('emerald')
    expect(opggPopulation({ region: 'NA' }, stats, 420).tier).toBe('gold')
    expect(opggRank(ranked({ tier: 456 as unknown as string }), 420)).toBeNull()
  })

  it('has no rank for a player without one or with an unreadable answer', () => {
    expect(opggRank(undefined, 420)).toBeNull()
    expect(opggRank(null, 440)).toBeNull()
    expect(opggRank({} as RankedStats, 420)).toBeNull()
    expect(opggRank(ranked({ tier: 'WOOD' }, { tier: '???' }, 'N/A'), 420)).toBeNull()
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
      expect(opggPopulation(auth, ranked({ tier: rank }), 420)).toEqual({
        region: 'na',
        tier,
        bracket,
        rank
      })
  })

  it('reads every rank together when the player has none, and worldwide without a known server', () => {
    expect(opggPopulation(null, undefined, 420)).toEqual({
      region: 'global',
      tier: 'all',
      bracket: 'all',
      rank: null
    })
    expect(opggPopulation({ region: 'KR' }, ranked({ tier: '' }), 440)).toEqual({
      region: 'kr',
      tier: 'all',
      bracket: 'all',
      rank: null
    })
  })
})
