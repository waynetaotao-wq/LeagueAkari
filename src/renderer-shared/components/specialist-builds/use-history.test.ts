import type { SpecialistGame, SpecialistHistory } from '@shared/shards/specialist-builds'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import { ON_DEMAND_SETTLE_MS, useSpecialistHistory } from './use-history'

// The window's side of reading a specialist's games. Asking the main process for a fresh reading
// is what makes it contact that account's two public sources, so what is asked, when, and what is
// told when the champion is no longer shown, is the contract tested here. `builds` stands in for
// the shard that talks to the main process.
const builds = vi.hoisted(() => ({
  getHistory: vi.fn(),
  stopShowing: vi.fn(async () => {}),
  listeners: [] as ((championId: number) => void)[],
  onHistoryUpdated: vi.fn()
}))
vi.mock('@renderer-shared/shards', () => ({ useInstance: () => builds }))
vi.mock('@renderer-shared/shards/specialist-builds', () => ({
  SpecialistBuildsRenderer: class {}
}))

const ZED = 238 // read ahead at start-up
const ORIANNA = 61 // read on demand
const AZIR = 268 // read on demand
const AHRI = 103 // no specialist

const game = (kills: number) => ({ kills }) as SpecialistGame
const answer = (games: SpecialistGame[], more: Partial<SpecialistHistory> = {}) =>
  ({
    catalogue: null,
    games,
    refreshing: false,
    checkedAt: 1,
    opgg: true,
    deeplol: true,
    unavailable: false,
    partial: false,
    ...more
  }) as SpecialistHistory
/** Nothing on disk and nothing read yet, as the main process answers before the first reading. */
const nothingYet = answer([], { checkedAt: null, opgg: false, deeplol: false })

// Every call to the main process, with the means to answer it when the test chooses.
type Call = {
  champion: number
  refresh: boolean
  resolve: (history: SpecialistHistory) => void
  reject: () => void
}
let calls: Call[] = []
const asked = () => calls.map((call) => [call.champion, call.refresh])
const scopes: ReturnType<typeof effectScope>[] = []

function shown(champion: number, visible = true) {
  const visibility = ref(visible)
  const championId = ref(champion)
  const scope = effectScope()
  scopes.push(scope)
  const state = scope.run(() => useSpecialistHistory(visibility, championId))!
  return { ...state, visibility, championId, scope }
}
/** Lets watchers and answered requests run. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await nextTick()
}

beforeEach(() => {
  vi.useFakeTimers()
  calls = []
  builds.listeners.length = 0
  builds.getHistory.mockReset()
  builds.getHistory.mockImplementation(
    (champion: number, refresh: boolean) =>
      new Promise<SpecialistHistory>((resolve, reject) =>
        calls.push({ champion, refresh, resolve, reject: () => reject(new Error('no answer')) })
      )
  )
  builds.stopShowing.mockClear()
  builds.onHistoryUpdated.mockReset()
  builds.onHistoryUpdated.mockImplementation((fn: (championId: number) => void) => {
    builds.listeners.push(fn)
    return () => {}
  })
})
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  vi.useRealTimers()
})

describe('a history that is read on demand', () => {
  it('looks at what is on disk at once, and asks the sources only after the champion stayed shown', async () => {
    shown(ORIANNA)
    await settle()
    // Reading the disk contacts nobody.
    expect(asked()).toEqual([[ORIANNA, false]])
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS - 1)
    expect(asked()).toEqual([[ORIANNA, false]])
    await vi.advanceTimersByTimeAsync(1)
    expect(asked()).toEqual([
      [ORIANNA, false],
      [ORIANNA, true]
    ])
    expect(ON_DEMAND_SETTLE_MS).toBe(400)
  })

  it('asks nobody about a champion that was only passed over', async () => {
    const card = shown(ORIANNA)
    await settle()
    // Clicking through the champion grid: each champion is shown for less than the settle time.
    await vi.advanceTimersByTimeAsync(300)
    card.championId.value = AZIR
    await settle()
    await vi.advanceTimersByTimeAsync(300)
    card.championId.value = AHRI
    await settle()
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked().filter(([, refresh]) => refresh)).toEqual([])
    // A champion without a specialist is not even looked up on disk.
    expect(asked().some(([champion]) => champion === AHRI)).toBe(false)
  })

  it('stays in the loading state while nothing is on disk and nothing was read yet', async () => {
    const card = shown(ORIANNA)
    await settle()
    calls[0].resolve(nothingYet)
    await settle()
    // "Nothing yet" is not shown as an empty or unavailable record.
    expect(card.history.value).toBeNull()
    expect(card.failed.value).toBe(false)
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS)
    calls[1].resolve(answer([game(1)]))
    await settle()
    expect(card.history.value?.games).toEqual([game(1)])
  })

  it('shows what is on disk at once when there is something', async () => {
    const card = shown(ORIANNA)
    await settle()
    calls[0].resolve(answer([game(2)]))
    await settle()
    expect(card.history.value?.games).toEqual([game(2)])
    // Unavailable (the feature is switched off) is an answer too, not "nothing yet".
    const off = shown(AZIR)
    await settle()
    calls.at(-1)!.resolve(answer([], { checkedAt: null, unavailable: true }))
    await settle()
    expect(off.history.value?.unavailable).toBe(true)
  })

  it('never hands out one champion’s games as another’s, not even between a trade and the next reading', async () => {
    const card = shown(ORIANNA)
    await settle()
    calls[0].resolve(answer([game(61)]))
    await settle()
    expect(card.history.value?.games).toEqual([game(61)])
    // The trade: before any watcher has run, the first champion's games are already gone.
    card.championId.value = AZIR
    expect(card.history.value).toBeNull()
    await settle()
    expect(card.history.value).toBeNull()
    // An answer for the first champion that arrives late is not the second champion's record.
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS)
    const late = shown(ORIANNA)
    await settle()
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS)
    const refresh = calls.filter((call) => call.champion === ORIANNA && call.refresh).at(-1)!
    late.championId.value = AZIR
    refresh.resolve(answer([game(61)]))
    expect(late.history.value).toBeNull()
    await settle()
    expect(late.history.value).toBeNull()
    // Its own answer is.
    calls
      .filter((call) => call.champion === AZIR && !call.refresh)
      .at(-1)!
      .resolve(answer([game(268)]))
    await settle()
    expect(late.history.value?.games).toEqual([game(268)])
  })

  it('does not let an earlier answer replace a later one', async () => {
    const card = shown(ORIANNA)
    await settle()
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS)
    // The main process says this champion's history changed: a third request.
    builds.listeners[0](ORIANNA)
    await settle()
    expect(asked()).toEqual([
      [ORIANNA, false],
      [ORIANNA, true],
      [ORIANNA, false]
    ])
    calls[2].resolve(answer([game(3)]))
    await settle()
    calls[1].resolve(answer([game(2)]))
    calls[0].resolve(answer([game(1)]))
    await settle()
    expect(card.history.value?.games).toEqual([game(3)])
  })

  it('checks again once a minute while shown, and when its own history changed', async () => {
    const card = shown(ORIANNA)
    await settle()
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS)
    const before = calls.length
    await vi.advanceTimersByTimeAsync(61_000)
    expect(asked().slice(before)).toEqual([[ORIANNA, true]])
    // Another champion's history changed: nothing to read here.
    builds.listeners[0](ZED)
    builds.listeners[0](AZIR)
    await settle()
    expect(calls).toHaveLength(before + 1)
    builds.listeners[0](ORIANNA)
    await settle()
    expect(asked().at(-1)).toEqual([ORIANNA, false])
    // Hidden: no further check.
    card.visibility.value = false
    await settle()
    const hidden = calls.length
    await vi.advanceTimersByTimeAsync(200_000)
    builds.listeners[0](ORIANNA)
    await settle()
    expect(calls).toHaveLength(hidden)
  })

  it('reports a request that failed for the champion shown, and forgets it with that champion', async () => {
    const card = shown(ORIANNA)
    await settle()
    calls[0].reject()
    await settle()
    expect(card.failed.value).toBe(true)
    card.championId.value = AZIR
    expect(card.failed.value).toBe(false)
  })

  it('tells the main process when its champion is no longer shown', async () => {
    const card = shown(ORIANNA)
    await settle()
    await vi.advanceTimersByTimeAsync(ON_DEMAND_SETTLE_MS)
    expect(builds.stopShowing).not.toHaveBeenCalled()
    // Another champion is shown.
    card.championId.value = AZIR
    await settle()
    expect(builds.stopShowing.mock.calls).toEqual([[ORIANNA]])
    // The card is hidden: the window is hidden, or champion select was left.
    card.visibility.value = false
    await settle()
    expect(builds.stopShowing.mock.calls).toEqual([[ORIANNA], [AZIR]])
    // Shown again and then the card goes away with its window page.
    card.visibility.value = true
    await settle()
    card.scope.stop()
    expect(builds.stopShowing.mock.calls).toEqual([[ORIANNA], [AZIR], [AZIR]])
    // A champion without a specialist was never shown as far as the main process knows.
    const plain = shown(AHRI)
    await settle()
    plain.scope.stop()
    expect(builds.stopShowing).toHaveBeenCalledTimes(3)
  })
})

describe('Zed99’s history, which is read ahead', () => {
  it('is checked at once, with no look at the disk first, and once a minute', async () => {
    const card = shown(ZED)
    await settle()
    expect(asked()).toEqual([[ZED, true]])
    calls[0].resolve(answer([game(9)]))
    await settle()
    expect(card.history.value?.games).toEqual([game(9)])
    await vi.advanceTimersByTimeAsync(61_000)
    expect(asked()).toEqual([
      [ZED, true],
      [ZED, true]
    ])
  })

  it('is not reported as no longer shown: nothing of its reading depends on it', async () => {
    const card = shown(ZED)
    await settle()
    card.visibility.value = false
    await settle()
    card.visibility.value = true
    await settle()
    card.championId.value = ORIANNA
    await settle()
    card.scope.stop()
    expect(builds.stopShowing.mock.calls).toEqual([[ORIANNA]])
  })

  it('shows an empty reading as it is, as before', async () => {
    // With the bundled sample aged out and both sources down, the answer is an empty record.
    const card = shown(ZED)
    await settle()
    calls[0].resolve(nothingYet)
    await settle()
    expect(card.history.value).toEqual(nothingYet)
  })
})
