import { describe, expect, it } from 'vitest'

import {
  DRAFT_PANEL_FORM_KEY,
  draftPanelForm,
  readDraftPanelForm
} from './flex-draft-advisor/panel-form'
import {
  SINGLE_TEAM_MAX_HEIGHT,
  SINGLE_TEAM_MIN_HEIGHT,
  TEAMS_MAX_HEIGHT,
  TEAMS_MIN_HEIGHT,
  teamsContainerSize
} from './teams-layout'

// [lolps] 2026-12-29. In a champion select the page shows one team. It used to get the upper
// half of an area of at least 500 pixels, below a draft advisor of well over 300: the cards
// were some 200 pixels high and the lower half of the window was empty.
describe('the area of the team cards', () => {
  const px = (value: string) => Number(value.replace('px', ''))

  it('gives one team alone everything that is left below the advisor', () => {
    // A window 660 high with the three-line strip (about 110) above.
    const size = teamsContainerSize(660, 110, 1)
    expect(size).toEqual({ height: '550px', maxHeight: '720px', minHeight: '380px' })
    // The same window under the old rule, with the whole panel (about 340) above: an area of
    // max(500, 660 - 340) = 500, of which the one team got the upper half. Now more than twice that.
    const before = Math.max(500, 660 - 340) / 2
    expect(px(size.height)).toBeGreaterThan(2 * before)
  })

  it('never squeezes the one team below its minimum, which is lower than for two', () => {
    expect(teamsContainerSize(600, 340, 1).height).toBe(`${SINGLE_TEAM_MIN_HEIGHT}px`)
    expect(teamsContainerSize(300, 0, 1).height).toBe(`${SINGLE_TEAM_MIN_HEIGHT}px`)
    expect(teamsContainerSize(0, 900, 1).height).toBe(`${SINGLE_TEAM_MIN_HEIGHT}px`)
    expect(SINGLE_TEAM_MIN_HEIGHT).toBeLessThan(TEAMS_MIN_HEIGHT)
  })

  it('does not stretch one team over a very tall window', () => {
    const size = teamsContainerSize(1400, 110, 1)
    expect(size.maxHeight).toBe(`${SINGLE_TEAM_MAX_HEIGHT}px`)
    expect(SINGLE_TEAM_MAX_HEIGHT).toBeLessThan(TEAMS_MAX_HEIGHT)
  })

  it('leaves two teams as they were: half each of at least 500, at most 1200', () => {
    expect(teamsContainerSize(900, 0, 2)).toEqual({
      height: '900px',
      maxHeight: '1200px',
      minHeight: '500px'
    })
    expect(teamsContainerSize(400, 0, 2).height).toBe('500px')
    expect(teamsContainerSize(900, 150, 2).height).toBe('750px')
    // No team yet, or more than two (other modes do not use this at all): the same rule as two.
    expect(teamsContainerSize(900, 0, 0).minHeight).toBe('500px')
  })

  it('ignores a height above that is not a number of pixels', () => {
    expect(teamsContainerSize(660, -40, 1).height).toBe('660px')
  })
})

describe('the draft advisor’s form on the page', () => {
  it('is the short strip unless the whole panel was chosen', () => {
    expect(DRAFT_PANEL_FORM_KEY).toBe('league-akari:draft-advisor-form')
    expect(readDraftPanelForm('full')).toBe('full')
    for (const stored of ['strip', '', 'FULL', 'true', null, undefined, 1, {}])
      expect(readDraftPanelForm(stored)).toBe('strip')
  })

  it('shows the whole panel while there is no lane, because the lane is chosen there', () => {
    expect(draftPanelForm('strip', { role: 'middle' })).toBe('strip')
    expect(draftPanelForm('full', { role: 'middle' })).toBe('full')
    expect(draftPanelForm('strip', { role: null })).toBe('full')
    expect(draftPanelForm('strip', null)).toBe('full')
  })
})
