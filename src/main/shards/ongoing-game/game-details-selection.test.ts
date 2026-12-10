import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { describe, expect, it } from 'vitest'

import { gameIdsWorthDetails } from './game-details-selection'

const sgp = (gameId: number, mapId: number | undefined) =>
  ({ gameId, source: 'sgp', data: { json: { gameId, mapId } } }) as unknown as LcuOrSgpGameSummary
const lcu = (gameId: number, mapId: number) =>
  ({ gameId, source: 'lcu', data: { gameId, mapId } }) as unknown as LcuOrSgpGameSummary

describe('games whose details are loaded for the lobby analysis', () => {
  it('takes the latest games of every player', () => {
    const histories = [
      { data: [sgp(1, 11), sgp(2, 11), sgp(3, 11)] },
      { data: [lcu(4, 11), lcu(5, 11)] }
    ]
    expect(gameIdsWorthDetails(histories, 2)).toEqual([1, 2, 4, 5])
    expect(gameIdsWorthDetails(histories, 0)).toEqual([])
  })

  it('leaves out games that were not played on the Rift', () => {
    // ARAM (12), Arena (30) and Brawl (35) have no jungle paths or lane ganks to analyse.
    const histories = [
      { data: [sgp(1, 12), sgp(2, 11), sgp(3, 30), sgp(4, 35)] },
      { data: [lcu(5, 12), lcu(6, 11)] }
    ]
    expect(gameIdsWorthDetails(histories, 20)).toEqual([2, 6])
  })

  it('does not reach further back to make up for the games it left out', () => {
    const histories = [{ data: [sgp(1, 12), sgp(2, 12), sgp(3, 11)] }]
    expect(gameIdsWorthDetails(histories, 2)).toEqual([])
  })

  it('skips a record without a readable map instead of failing', () => {
    const broken = { gameId: 9, source: 'sgp', data: {} } as unknown as LcuOrSgpGameSummary
    expect(gameIdsWorthDetails([{ data: [broken, sgp(8, undefined), sgp(7, 11)] }], 5)).toEqual([7])
  })
})
