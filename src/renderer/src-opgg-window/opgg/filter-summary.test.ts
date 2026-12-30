import { describe, expect, it } from 'vitest'

import { FILTERS_OPEN_KEY, filterSummaryText } from './filter-summary'

// [lolps] 2026-12-30. The five dropdowns at the top of the champion-data window fold into one
// line of text. That line is all the user sees of the filters, so it has to name every one of
// them exactly as chosen.
describe('the one-line summary of the champion-data filters', () => {
  const modes = [
    { label: '排位', value: 'ranked' },
    { label: '大乱斗', value: 'aram' }
  ]
  const regions = [
    { label: '韩国', value: 'kr' },
    { label: '全球', value: 'global' }
  ]
  const tiers = [{ label: '翡翠 +', value: 'emerald_plus' }]
  const positions = [{ label: '中单', value: 'mid' }]
  const versions = [{ label: '16.24', value: '16.24' }]

  it('names every chosen filter in the order of the dropdowns', () => {
    expect(
      filterSummaryText([
        { options: modes, value: 'ranked' },
        { shown: true, options: regions, value: 'kr' },
        { shown: true, options: tiers, value: 'emerald_plus' },
        { shown: true, options: positions, value: 'mid' },
        { shown: true, options: versions, value: '16.24' }
      ])
    ).toBe('排位 · 韩国 · 翡翠 + · 中单 · 16.24')
  })

  it('leaves out a filter the source does not have, like its dropdown', () => {
    expect(
      filterSummaryText([
        { options: modes, value: 'aram' },
        { shown: false, options: regions, value: 'kr' },
        { shown: false, options: tiers, value: 'emerald_plus' },
        { shown: false, options: positions, value: 'mid' },
        { shown: true, options: versions, value: '16.24' }
      ])
    ).toBe('大乱斗 · 16.24')
  })

  it('writes the raw value when it is not among the options, never another option', () => {
    // The version list has not arrived yet, or a stored choice is no longer offered.
    expect(
      filterSummaryText([
        { options: modes, value: 'ranked' },
        { options: regions, value: 'na' },
        { options: [], value: '16.24' }
      ])
    ).toBe('排位 · na · 16.24')
  })

  it('skips a filter that has no choice yet instead of printing an empty piece', () => {
    expect(
      filterSummaryText([
        { options: modes, value: 'ranked' },
        { options: positions, value: null },
        { options: versions, value: '' },
        { options: tiers, value: undefined }
      ])
    ).toBe('排位')
    expect(filterSummaryText([])).toBe('')
  })

  it('remembers the open state under its own key', () => {
    expect(FILTERS_OPEN_KEY).toBe('league-akari:opgg-filters-open')
  })
})
