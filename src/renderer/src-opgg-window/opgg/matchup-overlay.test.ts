import { describe, expect, it } from 'vitest'

import {
  type LoadoutCatalogue,
  type MatchupOverlayIdentity,
  applyMatchupOverlay,
  checkLoadoutIds,
  findUnknownLoadoutIds,
  formatMatchupLoadoutSuffix,
  getMatchupLoadoutIdentity,
  hasCompleteMatchupLoadout,
  matchupLoadoutSourceSlug,
  matchupOverlay,
  matchupOverlayMeta,
  matchupRefreshGeneration,
  opggPositionToMatchupLane,
  recheckMatchupOverlayIds,
  requestMatchupRefresh,
  resolveMatchupLoadoutSource,
  setMatchupOverlay,
  setMatchupOverlayPreviewOnly
} from './matchup-overlay'

const identity: MatchupOverlayIdentity = {
  gameId: 101,
  myChampionId: 238,
  opponentChampionId: 103,
  lane: 'middle',
  region: 'kr',
  tier: 'emerald_plus',
  version: '16.17',
  mode: 'ranked',
  source: 'opgg'
}

const baseChampion = {
  data: {
    summary: { id: 238 },
    core_items: [{ ids: [3142] }],
    runes: [{ id: 'general' }]
  },
  meta: { version: '16.16' }
}

const overlay = {
  core_items: [{ ids: [6692, 3142] }],
  runes: [{ id: 'matchup' }]
}

describe('applyMatchupOverlay', () => {
  it('merges the overlay only for the matching champion and known matchup fields', () => {
    const result = applyMatchupOverlay(baseChampion, overlay, identity, {
      opponentChampionId: 103,
      lane: 'middle',
      region: 'kr',
      tier: 'emerald_plus',
      version: '16.17',
      mode: 'ranked',
      source: 'opgg'
    })

    expect(result).not.toBe(baseChampion)
    expect(result?.data).toMatchObject({
      summary: { id: 238 },
      core_items: [{ ids: [6692, 3142] }],
      runes: [{ id: 'matchup' }]
    })
    expect(result?.meta).toBe(baseChampion.meta)
  })

  it('does not apply an old champion overlay to a newly loaded champion', () => {
    const nextChampion = {
      ...baseChampion,
      data: { ...baseChampion.data, summary: { id: 84 } }
    }

    expect(applyMatchupOverlay(nextChampion, overlay, identity)).toBe(nextChampion)
  })

  it('does not apply the overlay when a known opponent or lane changed', () => {
    expect(applyMatchupOverlay(baseChampion, overlay, identity, { opponentChampionId: 7 })).toBe(
      baseChampion
    )
    expect(applyMatchupOverlay(baseChampion, overlay, identity, { lane: 'top' })).toBe(baseChampion)
    expect(applyMatchupOverlay(baseChampion, overlay, identity, { lane: null })).toBe(baseChampion)
  })

  it.each([
    [{ gameId: 202 }, 'gameId'],
    [{ gameId: null }, 'inactive game'],
    [{ region: 'global' }, 'region'],
    [{ tier: 'all' }, 'tier'],
    [{ version: '16.16' }, 'version'],
    [{ mode: 'aram' }, 'mode'],
    [{ source: 'lolps' }, 'source']
  ] as const)('rejects a stale overlay when the %s context changed', (viewIdentity, _field) => {
    expect(applyMatchupOverlay(baseChampion, overlay, identity, viewIdentity)).toBe(baseChampion)
  })

  it('treats latest-version null as a real identity instead of an unknown wildcard', () => {
    expect(
      applyMatchupOverlay(baseChampion, overlay, { ...identity, version: null }, identity)
    ).toBe(baseChampion)
  })

  it('falls back to the champion guard when opponent identity is unavailable', () => {
    expect(applyMatchupOverlay(baseChampion, overlay, identity, { lane: 'middle' })).not.toBe(
      baseChampion
    )
  })

  it('does not apply an unbound overlay', () => {
    expect(applyMatchupOverlay(baseChampion, overlay, null)).toBe(baseChampion)
  })

  it('clears matchup metadata together with the patch', () => {
    setMatchupOverlay(overlay, '103 场', identity, {
      play: 103,
      win: 51,
      sourceVersion: '16.17'
    })
    expect(matchupOverlayMeta.value).toEqual({ play: 103, win: 51, sourceVersion: '16.17' })
    expect(getMatchupLoadoutIdentity(matchupOverlay.value)).toEqual({
      opponentChampionId: 103,
      source: 'OP.GG'
    })

    setMatchupOverlay(null)
    expect(matchupOverlayMeta.value).toBeNull()
    expect(getMatchupLoadoutIdentity(matchupOverlay.value)).toBeNull()
  })

  it('records honest OP.GG/BZ provenance even when BZ only filters or reorders real rows', () => {
    expect(resolveMatchupLoadoutSource(true, false)).toBe('OP.GG')
    expect(resolveMatchupLoadoutSource(true, true)).toBe('OP.GG+BZ')
    expect(resolveMatchupLoadoutSource(false, true)).toBe('BZ')
    expect(resolveMatchupLoadoutSource(false, false)).toBeNull()

    setMatchupOverlay(overlay, '', identity, null, 'OP.GG+BZ')
    expect(getMatchupLoadoutIdentity(matchupOverlay.value)).toEqual({
      opponentChampionId: 103,
      source: 'OP.GG+BZ'
    })

    setMatchupOverlay(overlay, '', identity, null, 'BZ')
    expect(getMatchupLoadoutIdentity(matchupOverlay.value)).toEqual({
      opponentChampionId: 103,
      source: 'BZ'
    })

    expect(formatMatchupLoadoutSuffix('阿狸', 'OP.GG+BZ')).toBe(' - vs 阿狸 · OP.GG+BZ')
    expect(matchupLoadoutSourceSlug('OP.GG')).toBe('opgg')
    expect(matchupLoadoutSourceSlug('OP.GG+BZ')).toBe('opgg-bz')
    expect(matchupLoadoutSourceSlug('BZ')).toBe('bz')
    setMatchupOverlay(null)
  })

  it.each([
    ['top', 'top'],
    ['jungle', 'jungle'],
    ['mid', 'middle'],
    ['adc', 'bottom'],
    ['support', 'utility'],
    ['all', null],
    ['none', null],
    [null, null]
  ] as const)('maps the base position %s to the guarded matchup lane', (position, lane) => {
    expect(opggPositionToMatchupLane(position)).toBe(lane)
  })

  it('rejects a top overlay after the original filter changes to mid', () => {
    const baseLane = opggPositionToMatchupLane('mid')
    expect(
      applyMatchupOverlay(baseChampion, overlay, { ...identity, lane: 'top' }, { lane: baseLane })
    ).toBe(baseChampion)
  })

  it('publishes explicit refresh generations for the matchup pipeline', () => {
    const before = matchupRefreshGeneration.value
    requestMatchupRefresh()
    expect(matchupRefreshGeneration.value).toBe(before + 1)
  })

  it('allows automatic client writes only for a complete matchup loadout', () => {
    const pick = (ids: number[]) => ({ ids, play: 10, win: 5, pick_rate: 1 })
    const complete = {
      summoner_spells: [pick([4, 14])],
      runes: [
        {
          ...pick([8992]),
          primary_page_id: 8200,
          primary_rune_ids: [8992, 8275, 8210, 8237],
          secondary_page_id: 8000,
          secondary_rune_ids: [8017, 9105],
          stat_mod_ids: [5008, 5008, 5011]
        }
      ],
      skill_masteries: [],
      starter_items: [pick([1055, 2003])],
      boots: [pick([3008])],
      core_items: [pick([3508, 6676, 3031])],
      last_items: [pick([3508])]
    }

    expect(hasCompleteMatchupLoadout(complete)).toBe(true)
    setMatchupOverlay({ ...complete, __matchupPreviewOnly: true }, '', identity)
    const preview = applyMatchupOverlay(baseChampion, matchupOverlay.value, identity)
    expect(preview?.data.core_items).toEqual(complete.core_items)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    setMatchupOverlayPreviewOnly(false)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    setMatchupOverlayPreviewOnly(true)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    setMatchupOverlay({ ...complete, __bzReference: true }, '', identity)
    setMatchupOverlayPreviewOnly(false)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    setMatchupOverlay(null)
    expect(hasCompleteMatchupLoadout({ ...complete, runes: [] })).toBe(false)
    expect(
      hasCompleteMatchupLoadout({
        ...complete,
        summoner_spells: [{}]
      })
    ).toBe(false)
    expect(
      hasCompleteMatchupLoadout({
        ...complete,
        starter_items: [{ ...pick([1055]), pick_rate: Number.NaN }]
      })
    ).toBe(false)
    expect(hasCompleteMatchupLoadout(null)).toBe(false)
  })
})

describe('a build of the previous patch against the client’s current catalogue', () => {
  const pick = (ids: number[]) => ({ ids, play: 40, win: 20, pick_rate: 1 })
  const build = {
    summoner_spells: [pick([4, 14])],
    runes: [
      {
        ...pick([8112]),
        primary_page_id: 8100,
        primary_rune_ids: [8112, 8139, 8143, 8106],
        secondary_page_id: 8200,
        secondary_rune_ids: [8226, 8210],
        stat_mod_ids: [5008, 5008, 5011]
      }
    ],
    skill_masteries: [pick([1, 3, 2])],
    starter_items: [pick([1055, 2003])],
    boots: [pick([3158])],
    core_items: [pick([3142, 3042])],
    last_items: [pick([6694])]
  }
  const known = (ids: number[]) => Object.fromEntries(ids.map((id) => [id, { id }]))
  const catalogue = (): LoadoutCatalogue => ({
    // 3042 is written as its recipe 3004; the stat shards are listed by the rune trees only.
    items: known([1055, 2003, 3158, 3142, 3004, 6694]),
    perks: known([8112, 8139, 8143, 8106, 8226, 8210]),
    perkstyles: {
      styles: {
        8100: { id: 8100, slots: [{ type: 'kStatMod', perks: [5008, 5005] }] },
        8200: { id: 8200, slots: [{ type: 'kStatMod', perks: [5011, 5001] }] }
      }
    },
    summonerSpells: known([4, 14])
  })

  it('finds nothing unknown when the client knows every rune, item and spell of the build', () => {
    expect(findUnknownLoadoutIds(build, catalogue())).toEqual([])
  })

  it.each([
    ['an item', (c: LoadoutCatalogue) => delete c.items[6694], [6694]],
    ['a rune', (c: LoadoutCatalogue) => delete c.perks[8139], [8139]],
    ['a rune tree', (c: LoadoutCatalogue) => delete c.perkstyles.styles[8200], [8200]],
    ['a summoner spell', (c: LoadoutCatalogue) => delete c.summonerSpells[14], [14]]
  ])('names %s the client no longer has', (_what, remove, unknown) => {
    const current = catalogue()
    remove(current)
    expect(findUnknownLoadoutIds(build, current)).toEqual(expect.arrayContaining(unknown))
  })

  const empty = (): LoadoutCatalogue => ({
    items: {},
    perks: {},
    perkstyles: { styles: {} },
    summonerSpells: {}
  })

  it('cannot vouch for anything while the client’s catalogue is not there', () => {
    expect(findUnknownLoadoutIds(build, empty()).length).toBeGreaterThan(0)
  })

  it('tells a catalogue that has not arrived from one that lacks an id', () => {
    // Nothing can be vouched for yet, and nothing is called unknown either.
    expect(checkLoadoutIds(build, empty())).toBe('pending')
    // The main process loads the four parts one after another: waiting until all are there.
    for (const part of ['items', 'perks', 'perkstyles', 'summonerSpells'] as const) {
      expect(checkLoadoutIds(build, { ...catalogue(), [part]: empty()[part] })).toBe('pending')
    }
    expect(checkLoadoutIds(build, catalogue())).toBe('known')
    const current = catalogue()
    delete current.items[6694]
    expect(checkLoadoutIds(build, current)).toBe('unknown')
  })

  it('keeps a build marked as unchecked out of the automatic loadout', () => {
    expect(hasCompleteMatchupLoadout(build)).toBe(true)
    expect(hasCompleteMatchupLoadout({ ...build, __matchupIdsUnverified: true })).toBe(false)
  })

  it('checks the build on screen again when the catalogue changes, and only a build of another patch', () => {
    const previousPatch = { region: 'kr', tier: 'emerald_plus', version: '16.16' }
    // Published before the catalogue arrived: on screen, not handed to the automatic loadout.
    setMatchupOverlay(
      { ...build, __matchupIdsUnverified: true },
      '',
      identity,
      null,
      'OP.GG',
      previousPatch
    )
    expect(recheckMatchupOverlayIds(empty())).toBe('pending')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)

    // The catalogue arrives and knows every id: the same build may now be written.
    expect(recheckMatchupOverlayIds(catalogue())).toBe('known')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(matchupOverlay.value?.core_items).toEqual(build.core_items)
    // Checked again with nothing changed: the overlay is left alone, so nothing is written twice.
    const checked = matchupOverlay.value
    expect(recheckMatchupOverlayIds(catalogue())).toBe('known')
    expect(matchupOverlay.value).toBe(checked)

    // An id the client does not have takes the build out again.
    const lacking = catalogue()
    delete lacking.items[6694]
    expect(recheckMatchupOverlayIds(lacking)).toBe('unknown')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)

    // A build of the selected patch is never checked, whatever the catalogue looks like.
    setMatchupOverlay(build, '', identity)
    expect(recheckMatchupOverlayIds(empty())).toBeNull()
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    setMatchupOverlay(null)
    expect(recheckMatchupOverlayIds(catalogue())).toBeNull()
  })
})
