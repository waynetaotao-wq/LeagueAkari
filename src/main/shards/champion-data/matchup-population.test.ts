import { describe, expect, it } from 'vitest'

import {
  MATCHUP_WIDEN_MAX_RUNGS,
  matchupWideningLadder,
  previousMatchupPatch,
  resolveMatchupLadderRung
} from './matchup-population'

describe('matchupWideningLadder', () => {
  it('tries the selected region and rank on the previous patch first, then the same rank worldwide', () => {
    expect(matchupWideningLadder({ region: 'kr', tier: 'emerald_plus' })).toEqual([
      { region: 'kr', tier: 'emerald_plus', patch: 'previous' },
      { region: 'global', tier: 'emerald_plus', patch: 'previous' }
    ])
  })

  it('keeps the rank the user chose on every rung, whichever it is', () => {
    for (const tier of ['master_plus', 'gold_plus', 'all']) {
      expect(matchupWideningLadder({ region: 'na', tier }).map((rung) => rung.tier)).toEqual([
        tier,
        tier
      ])
    }
  })

  it('has one rung when the selected region is already worldwide', () => {
    expect(matchupWideningLadder({ region: 'global', tier: 'emerald_plus' })).toEqual([
      { region: 'global', tier: 'emerald_plus', patch: 'previous' }
    ])
    // An empty region is requested as worldwide too.
    expect(matchupWideningLadder({ region: '', tier: 'all' })).toEqual([
      { region: 'global', tier: 'all', patch: 'previous' }
    ])
  })

  it('does not widen a rank that is not one of the source’s rank codes', () => {
    expect(matchupWideningLadder({ region: 'kr', tier: 13 })).toEqual([])
    expect(matchupWideningLadder({ region: 'kr', tier: '' })).toEqual([])
  })

  it('never holds more rungs than the cap', () => {
    for (const region of ['kr', 'na', 'global', '']) {
      expect(matchupWideningLadder({ region, tier: 'emerald_plus' }).length).toBeLessThanOrEqual(
        MATCHUP_WIDEN_MAX_RUNGS
      )
    }
  })
})

describe('previousMatchupPatch', () => {
  it('takes the patch listed right after the current one', () => {
    expect(previousMatchupPatch(['16.24', '16.23'], '16.24')).toBe('16.23')
    expect(previousMatchupPatch(['16.24', '16.23', '16.22'], '16.23')).toBe('16.22')
  })

  it('has none for the oldest listed patch or a patch that is not listed', () => {
    expect(previousMatchupPatch(['16.24', '16.23'], '16.23')).toBeNull()
    expect(previousMatchupPatch(['16.24', '16.23'], '16.25')).toBeNull()
    expect(previousMatchupPatch([], '16.24')).toBeNull()
  })

  it('does not reach back into the previous season', () => {
    expect(previousMatchupPatch(['17.1', '16.24'], '17.1')).toBeNull()
    expect(previousMatchupPatch(['17.2', '17.1', '16.24'], '17.2')).toBe('17.1')
  })

  it('ignores a list it cannot read', () => {
    expect(previousMatchupPatch(['16.24', null], '16.24')).toBeNull()
    expect(previousMatchupPatch(['latest', 'older'], 'latest')).toBeNull()
    expect(previousMatchupPatch(['16.24', '16.24'], '16.24')).toBeNull()
  })
})

describe('resolveMatchupLadderRung', () => {
  it('puts each rung on its concrete patch and drops a previous-patch rung without one', () => {
    const [own, worldwide] = matchupWideningLadder({ region: 'kr', tier: 'emerald_plus' })
    expect(resolveMatchupLadderRung(own, '16.24', '16.23')).toEqual({
      region: 'kr',
      tier: 'emerald_plus',
      version: '16.23'
    })
    expect(resolveMatchupLadderRung(worldwide, '16.24', '16.23')).toEqual({
      region: 'global',
      tier: 'emerald_plus',
      version: '16.23'
    })
    expect(resolveMatchupLadderRung(own, '16.24', null)).toBeNull()
  })

  it('can still place a rung on the selected patch (none is on the ladder today)', () => {
    expect(
      resolveMatchupLadderRung(
        { region: 'global', tier: 'emerald_plus', patch: 'same' },
        '16.24',
        null
      )
    ).toEqual({ region: 'global', tier: 'emerald_plus', version: '16.24' })
  })
})
