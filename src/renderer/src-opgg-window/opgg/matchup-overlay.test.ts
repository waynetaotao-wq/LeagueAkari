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

  it('checks the purchasable recipe, preserving passive items and ignoring upgrades outside the store', () => {
    const client = catalogue()
    client.items[3042] = { id: 3042, inStore: false, displayInItemSets: false }
    client.items[3004] = { id: 3004, inStore: true, active: false }
    expect(checkLoadoutIds(build, client, 'middle')).toBe('known')
    client.items[3004] = { id: 3004, inStore: false }
    expect(checkLoadoutIds(build, client, 'middle')).toBe('itemUnavailable')
    client.items[3004] = { id: 3004, inStore: true, displayInItemSets: false }
    expect(checkLoadoutIds(build, client, 'middle')).toBe('itemUnavailable')
  })

  it('checks the spell pair to be written against the mode and lane, without requiring Flash', () => {
    const client = catalogue()
    client.summonerSpells[3] = { id: 3, gameModes: ['CLASSIC'] }
    client.summonerSpells[11] = { id: 11, gameModes: ['CLASSIC'] }
    client.summonerSpells[32] = { id: 32, gameModes: ['ARAM'] }
    const spells = (...pairs: number[][]) => ({ ...build, summoner_spells: pairs.map(pick) })
    expect(checkLoadoutIds(spells([3, 14], [4, 32]), client, 'middle')).toBe('known')
    expect(checkLoadoutIds(spells([4, 32], [3, 14]), client, 'middle')).toBe('spellUnavailable')
    expect(checkLoadoutIds(spells([4, 11]), client, 'middle')).toBe('spellUnavailable')
    expect(checkLoadoutIds(build, client, 'jungle')).toBe('spellUnavailable')
    expect(checkLoadoutIds(spells([11, 3]), client, 'jungle')).toBe('known')
  })

  it('checks map restrictions, seat, and level without changing the player’s selected pair', () => {
    const client = catalogue()
    client.summonerSpells[14] = { id: 14, gameModes: ['CLASSIC'], summonerLevel: 9 }
    const map = {
      perPositionDisallowedSummonerSpells: { MID: { spells: [14] } },
      perPositionRequiredSummonerSpells: { SUPPORT: { spells: [7] } }
    }
    expect(checkLoadoutIds(build, client, 'middle', { map })).toBe('spellUnavailable')
    expect(checkLoadoutIds(build, client, 'top', { map, seat: 'utility' })).toBe('spellUnavailable')
    expect(checkLoadoutIds(build, client, 'middle', { seat: 'jungle' })).toBe('spellUnavailable')
    expect(checkLoadoutIds(build, client, 'top', { map, summonerLevel: 8 })).toBe(
      'spellUnavailable'
    )
    expect(checkLoadoutIds(build, client, 'top', { map, summonerLevel: 9 })).toBe('known')
    expect(checkLoadoutIds(build, client, 'top', { runesDisabled: true })).toBe('runeUnavailable')
    expect(build.summoner_spells[0].ids).toEqual([4, 14])
  })

  it('rejects a moved rune, wrong shard slot or colliding secondary rows even when every id exists', () => {
    const client = catalogue()
    const regular = (...perks: number[]) => ({ type: 'kMixedRegularSplashable', perks })
    const main = {
      allowedSubStyles: [8200],
      slots: [
        { type: 'kKeyStone', perks: [8112] },
        regular(8139),
        regular(8143),
        regular(8106),
        ...[
          [5008, 5005],
          [5008, 5001],
          [5011, 5001]
        ].map((perks) => ({ type: 'kStatMod', perks }))
      ]
    }
    client.perkstyles.styles[8100] = main
    client.perkstyles.styles[8200] = {
      slots: [regular(8226, 8275), regular(8210), regular(8236)]
    }
    const page = (change: Partial<(typeof build.runes)[0]>) => ({
      ...build,
      runes: [{ ...build.runes[0], ...change }]
    })
    // Reversed secondary order and repeated fragments from different slots are valid.
    expect(checkLoadoutIds(page({ secondary_rune_ids: [8210, 8226] }), client)).toBe('known')
    expect(checkLoadoutIds(page({ secondary_rune_ids: [8226, 8275] }), client)).toBe(
      'runeUnavailable'
    )
    expect(checkLoadoutIds(page({ stat_mod_ids: [5011, 5008, 5008] }), client)).toBe(
      'runeUnavailable'
    )
    expect(checkLoadoutIds(page({ primary_rune_ids: [8112, 8143, 8139, 8106] }), client)).toBe(
      'runeUnavailable'
    )
    const wrongGroup = { ...build, runes: [{ ...build.runes[0], id: 8128, is_group_total: true }] }
    expect(checkLoadoutIds(wrongGroup, client)).toBe('runeUnavailable')
    client.perkstyles.styles[8100] = {
      ...main,
      slots: main.slots.map((slot, i) => (i === 1 ? regular() : slot))
    }
    expect(checkLoadoutIds(build, client)).toBe('runeUnavailable')
    client.perkstyles.styles[8100] = { ...main, allowedSubStyles: [8000] }
    expect(checkLoadoutIds(build, client)).toBe('runeUnavailable')
  })

  it('omits only incompatible alternative item rows, restoring the original rows without changing preview eligibility', () => {
    const previous = { region: 'kr', tier: 'emerald_plus', version: '16.16' }
    const core_items = [pick([3142, 3042]), pick([6694, 6656]), pick([3004, 6694])]
    const original = { ...build, core_items }
    const client = catalogue()
    client.items[6656] = { id: 6656, inStore: false }
    expect(
      setMatchupOverlay(original, '', identity, null, 'OP.GG', previous, {
        catalogue: client,
        rules: {}
      })
    ).toBe('known')
    expect(matchupOverlay.value?.core_items).toEqual([core_items[0], core_items[2]])
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    expect(original.core_items).toHaveLength(3)
    const checked = matchupOverlay.value
    expect(recheckMatchupOverlayIds(client)).toBe('known')
    expect(matchupOverlay.value).toBe(checked)
    setMatchupOverlayPreviewOnly(true)
    client.items[6656] = { id: 6656, inStore: true }
    expect(recheckMatchupOverlayIds(client)).toBe('known')
    expect(matchupOverlay.value?.core_items).toEqual(core_items)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    setMatchupOverlayPreviewOnly(false)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(true)
    // If the leading combination is no longer usable, leave everything visible. Never promote the next one.
    client.items[3142] = { id: 3142, inStore: false }
    expect(recheckMatchupOverlayIds(client)).toBe('itemUnavailable')
    expect(matchupOverlay.value?.core_items).toEqual(core_items)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    // The same row in Bz may be an intentional promoted recommendation. Never trim it.
    const mixed = { ...build, core_items: [core_items[2], core_items[0]] }
    expect(
      setMatchupOverlay(mixed, '', identity, null, 'OP.GG+BZ', previous, {
        catalogue: client,
        rules: {}
      })
    ).toBe('itemUnavailable')
    expect(matchupOverlay.value?.core_items).toEqual(mixed.core_items)
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
    setMatchupOverlay(null)
  })

  it('checks the build on screen again when the catalogue changes, and only a build of another patch', () => {
    const previousPatch = { region: 'kr', tier: 'emerald_plus', version: '16.16' }
    // Published before the catalogue arrived: on screen, not handed to the automatic loadout.
    expect(setMatchupOverlay(build, '', identity, null, 'OP.GG', previousPatch)).toBe('pending')
    expect(hasCompleteMatchupLoadout(matchupOverlay.value)).toBe(false)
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
