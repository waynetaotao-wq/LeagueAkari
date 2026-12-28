import { describe, expect, it } from 'vitest'

import { type SpecialistHistory, historyPending } from '.'

// What the card and the import ask before they say "there is no game against this opponent":
// may the history still bring one?
const read: SpecialistHistory = {
  catalogue: null,
  games: [],
  refreshing: false,
  checkedAt: 1,
  opgg: true,
  deeplol: true,
  unavailable: false,
  partial: false
}

describe('whether a history may still bring a game it does not hold', () => {
  it('is so before the first answer, while it is read again, and while older pages are on their way', () => {
    expect(historyPending(null)).toBe(true)
    expect(historyPending({ ...read, refreshing: true })).toBe(true)
    // An on-demand history between two of its pages: nothing is being read at this moment.
    expect(historyPending({ ...read, filling: true })).toBe(true)
  })

  it('is not so once the reading has stopped, whatever its result', () => {
    expect(historyPending(read)).toBe(false)
    expect(historyPending({ ...read, partial: true, deeplol: false })).toBe(false)
    expect(historyPending({ ...read, checkedAt: null, opgg: false, deeplol: false })).toBe(false)
    expect(historyPending({ ...read, unavailable: true })).toBe(false)
  })
})
