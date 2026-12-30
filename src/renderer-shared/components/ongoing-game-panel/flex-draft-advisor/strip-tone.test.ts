import { describe, expect, it } from 'vitest'

import { draftPickTone } from './strip-tone'

// [lolps] 2026-12-30. The strip colours the verdict after each candidate: green leans my way,
// red leans against me. A wrong colour is a wrong signal at a glance, so the rule is pinned.
describe('the colour of a candidate’s verdict in the short strip', () => {
  const versus = (winRate: number) => ({ championId: 103, winRate, games: 1200 })

  it('follows the public win rate once the lane opponent is settled', () => {
    expect(draftPickTone({ versus: versus(0.509), ranked: true, outlook: 'unfavorable' })).toBe(
      'good'
    )
    expect(draftPickTone({ versus: versus(0.5), ranked: true, outlook: 'even' })).toBe('good')
    // Below half is red even when the overall outlook was favourable: the number shown decides.
    expect(draftPickTone({ versus: versus(0.493), ranked: true, outlook: 'favorable' })).toBe('bad')
  })

  it('follows the overall outlook while the opponent is open', () => {
    expect(draftPickTone({ versus: null, ranked: true, outlook: 'favorable' })).toBe('good')
    expect(draftPickTone({ versus: null, ranked: true, outlook: 'unfavorable' })).toBe('bad')
    expect(draftPickTone({ versus: null, ranked: true, outlook: 'even' })).toBe('muted')
    expect(draftPickTone({ versus: null, ranked: true, outlook: 'unknown' })).toBe('muted')
  })

  it('stays grey for a candidate without a ranking, whatever outlook it carries', () => {
    // "Not enough data" or "still working" is what the text says then: no colour for a leaning
    // nothing stands behind.
    for (const outlook of ['favorable', 'unfavorable', 'even', 'unknown'] as const)
      expect(draftPickTone({ versus: null, ranked: false, outlook })).toBe('muted')
  })
})
