import type { MatchupBuildResult } from '@shared/types/counter-intel'
import { describe, expect, it } from 'vitest'

import {
  MATCHUP_WIDEN_MAX_RUNGS,
  compareMatchupPatches,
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

  it('never treats a gap, a future patch or a malformed entry as the previous patch', () => {
    expect(previousMatchupPatch(['16.24', '16.22'], '16.24')).toBeNull()
    expect(previousMatchupPatch(['16.23', '16.24'], '16.23')).toBeNull()
    expect(previousMatchupPatch(['16.24', null, '16.23'], '16.24')).toBeNull()
    expect(previousMatchupPatch(['16.10', '16.9'], '16.10')).toBe('16.9')
  })
})

describe('previous patch comparison', () => {
  const pick = (ids: number[], play = 60) => ({ ids, play, pick_rate: play / 100 })
  const page = {
    is_group_total: true,
    id: 8112,
    primary_rune_ids: [8112, 8143, 8137, 8106],
    secondary_page_id: 8200,
    secondary_rune_ids: [8226, 8210],
    play: 60,
    pick_rate: 0.6
  }
  const current: MatchupBuildResult = {
    myChampionId: 238,
    opponentChampionId: 103,
    position: 'middle',
    region: 'kr',
    tier: 'emerald_plus',
    version: null,
    sourceVersion: '16.24',
    meta: { play: 100, win: 45 },
    updatedAt: '',
    targetVerified: true,
    parsedSections: ['runes', 'summoner_spells', 'boots', 'starter_items', 'core_items'],
    overlay: {
      runes: [page],
      summoner_spells: [pick([4, 14])],
      boots: [pick([3158]), pick([3111], 39)],
      starter_items: [pick([2003, 1055, 2003])],
      core_items: [pick([3142, 6694, 6692])]
    }
  }
  const previous: MatchupBuildResult = {
    ...current,
    sourceVersion: '16.23',
    population: { region: 'kr', tier: 'emerald_plus', version: '16.23' },
    overlay: {
      runes: [{ ...page, secondary_rune_ids: [8226, 8237] }],
      summoner_spells: [pick([14, 4])],
      boots: [pick([3111])],
      starter_items: [pick([1055, 2003, 2003])],
      core_items: [pick([6694, 3142, 6692])]
    }
  }

  it('compares rune groups, ignores spell/slot order, and keeps core order and potion counts', () => {
    expect(compareMatchupPatches(current, previous)).toEqual({
      version: '16.24',
      same: ['runes', 'summoner_spells', 'starter_items'],
      changed: [
        { section: 'boots', ids: [3158], pickRate: 0.6, runnerUpRate: 0.39 },
        { section: 'core_items', ids: [3142, 6694, 6692], pickRate: 0.6 }
      ]
    })
    expect(
      compareMatchupPatches(
        {
          ...current,
          overlay: {
            runes: [{ ...page, secondary_page_id: 8000 }],
            starter_items: [pick([1055, 2003])]
          }
        },
        previous
      )
    ).toEqual({
      version: '16.24',
      same: [],
      changed: [
        { section: 'runes', ids: [8112, 8000], pickRate: 0.6 },
        { section: 'starter_items', ids: [1055, 2003], pickRate: 0.6 }
      ]
    })
  })

  it('skips thin, tied and incomparable choices and never infers patch changes across regions', () => {
    const sparse = {
      ...current,
      overlay: {
        runes: [{ ...page, is_group_total: false }],
        summoner_spells: [pick([4, 14], 29)],
        boots: [pick([3158], 40), pick([3111], 40)],
        core_items: [pick([3142, 6694, 6692], 30)]
      }
    }
    expect(compareMatchupPatches(sparse, previous)).toEqual({
      version: '16.24',
      same: [],
      changed: [{ section: 'core_items', ids: [3142, 6694, 6692], pickRate: 0.3 }]
    })
    expect(compareMatchupPatches({ ...current, region: 'na' }, previous)).toBeUndefined()
    expect(compareMatchupPatches({ ...current, tier: 'all' }, previous)).toBeUndefined()
    expect(compareMatchupPatches({ ...current, opponentChampionId: 84 }, previous)).toBeUndefined()
    expect(compareMatchupPatches({ ...current, position: 'top' }, previous)).toBeUndefined()
    expect(compareMatchupPatches({ ...current, sourceVersion: '16.25' }, previous)).toBeUndefined()
    expect(compareMatchupPatches({ ...current, targetVerified: false }, previous)).toBeUndefined()
    expect(
      compareMatchupPatches({ ...current, meta: { play: 29, win: 14 } }, previous)
    ).toBeUndefined()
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
