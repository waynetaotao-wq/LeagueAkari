import {
  SPECIALIST_BUILDS_MAIN_NAMESPACE,
  type SpecialistGame,
  type SpecialistHistoryUpdate
} from '@shared/shards/specialist-builds'
import { describe, expect, it, vi } from 'vitest'

import { SpecialistBuildsRenderer } from '.'
import type { AkariIpcRenderer } from '../ipc'
import type { PiniaMobxUtilsRenderer } from '../pinia-mobx-utils'

// The main process sends a history's games only when they changed: otherwise a status and the
// revision the window already holds. Each specialist's history has revisions of its own, so the
// window has to keep, ask with and pair by the snapshot of the champion it asks about.
const game = (kills: number) => ({ kills }) as SpecialistGame
const status = {
  refreshing: false,
  checkedAt: 1,
  opgg: true,
  deeplol: true,
  unavailable: false,
  partial: false
}
const withGames = (revision: number, games: SpecialistGame[]): SpecialistHistoryUpdate => ({
  ...status,
  revision,
  snapshot: { games, catalogue: null }
})
const unchanged = (revision: number): SpecialistHistoryUpdate => ({ ...status, revision })

function shard() {
  const call = vi.fn()
  const ipc = { call, onEventVue: vi.fn() } as unknown as AkariIpcRenderer
  const builds = new SpecialistBuildsRenderer(ipc, {} as PiniaMobxUtilsRenderer)
  /** What the last request to the main process carried after the call name. */
  const sent = () => call.mock.calls.at(-1)!.slice(2)
  return { builds, call, sent }
}

describe('asking the main process for a specialist’s games', () => {
  it('asks about one champion with the revision held for that champion', async () => {
    const { builds, call, sent } = shard()
    call.mockResolvedValueOnce(withGames(3, [game(61)]))
    expect((await builds.getHistory(61, true)).games).toEqual([game(61)])
    expect(call.mock.calls[0].slice(0, 2)).toEqual([
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'getHistoryUpdate'
    ])
    // refresh, the revision held (none yet), the champion.
    expect(sent()).toEqual([true, undefined, 61])

    // Nothing changed: the status is new, the games are those already held for this champion.
    call.mockResolvedValueOnce({ ...unchanged(3), refreshing: true })
    const again = await builds.getHistory(61)
    expect(sent()).toEqual([false, 3, 61])
    expect(again).toMatchObject({ refreshing: true, games: [game(61)] })

    // Another champion: its own revision (none yet), never the first champion's.
    call.mockResolvedValueOnce(withGames(3, [game(238)]))
    expect((await builds.getHistory(238)).games).toEqual([game(238)])
    expect(sent()).toEqual([false, undefined, 238])

    // Both histories happen to be at revision 3. Each keeps its own games.
    call.mockResolvedValueOnce(unchanged(3))
    expect((await builds.getHistory(61)).games).toEqual([game(61)])
    expect(sent()).toEqual([false, 3, 61])
    call.mockResolvedValueOnce(unchanged(3))
    expect((await builds.getHistory(238)).games).toEqual([game(238)])
  })

  it('refuses an answer without games that it cannot pair with games it holds', async () => {
    const { builds, call } = shard()
    // Nothing is held for this champion yet.
    call.mockResolvedValueOnce(unchanged(1))
    await expect(builds.getHistory(61)).rejects.toThrow()
    call.mockResolvedValueOnce(withGames(1, [game(1)]))
    await builds.getHistory(61)
    // The main process moved on to another revision without sending its games.
    call.mockResolvedValueOnce(unchanged(2))
    await expect(builds.getHistory(61)).rejects.toThrow()
    // Games held for another champion at that very revision do not stand in.
    call.mockResolvedValueOnce(withGames(2, [game(238)]))
    await builds.getHistory(238)
    call.mockResolvedValueOnce(unchanged(2))
    await expect(builds.getHistory(61)).rejects.toThrow()
  })

  it('keeps the newer games when two answers arrive out of order', async () => {
    const { builds, call, sent } = shard()
    let first!: (value: SpecialistHistoryUpdate) => void
    let second!: (value: SpecialistHistoryUpdate) => void
    call
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (second = resolve)))
    const older = builds.getHistory(61, true)
    const newer = builds.getHistory(61)
    second(withGames(5, [game(5)]))
    expect((await newer).games).toEqual([game(5)])
    first(withGames(4, [game(4)]))
    // The earlier answer is what its own caller gets, but not what is kept.
    expect((await older).games).toEqual([game(4)])
    call.mockResolvedValueOnce(unchanged(5))
    expect((await builds.getHistory(61)).games).toEqual([game(5)])
    expect(sent()).toEqual([false, 5, 61])
  })

  it('says which champion is no longer shown', async () => {
    const { builds, call } = shard()
    call.mockResolvedValueOnce(undefined)
    await builds.stopShowing(61)
    expect(call.mock.calls[0]).toEqual([SPECIALIST_BUILDS_MAIN_NAMESPACE, 'stopShowing', 61])
  })
})
