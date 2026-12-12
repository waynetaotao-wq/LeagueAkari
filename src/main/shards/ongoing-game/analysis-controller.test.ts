import {
  getOnlySgpGame,
  readLcuGameFixture,
  wrapLcuGame,
  wrapSgpSummary
} from '@shared/data-adapter/analysis/player/test-utils/fixtures'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { observable, observableRef, observableShallow, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { OngoingGameAnalysisController } from './analysis-controller'
import type { OngoingGameMainContext } from './context'
import { OngoingGameSettings, OngoingGameState } from './state'

vi.mock('@main/native', () => ({ magic: vi.fn() }))

const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups.splice(0).forEach((d) => d())
  vi.useRealTimers()
})

function harness(teams: Record<string, string[]>) {
  vi.useFakeTimers()
  const groups = vi.fn()
  const analyses = vi.fn()
  const state = observable(
    {
      teams,
      matchHistory: {} as OngoingGameMainContext['state']['matchHistory'],
      gameDetails: {} as OngoingGameMainContext['state']['gameDetails'],
      analysis: null as OngoingGameMainContext['state']['analysis'],
      setAnalysis(value: OngoingGameMainContext['state']['analysis']) {
        this.analysis = value
        analyses()
      },
      setInferredPremadeTeams(value: string[][]) {
        groups(value)
      }
    },
    { matchHistory: observableShallow, gameDetails: observableShallow, analysis: observableRef }
  )
  const settings = observable({ premadeTeamInferMatchCountThreshold: 2 })
  const context = {
    state,
    settings,
    logger: { warn: vi.fn() },
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => cleanups.push(reaction(...args))
    }
  } as unknown as OngoingGameMainContext
  new OngoingGameAnalysisController(context).watch()
  const put = (id: string, rows: LcuOrSgpGameSummary[]) =>
    runInAction(() => {
      state.matchHistory[id] = { data: rows, source: rows[0].source, params: {} }
    })
  const flush = async () => {
    await vi.advanceTimersByTimeAsync(310)
    return groups.mock.calls.at(-1)?.[0] as string[][]
  }
  return { state, groups, analyses, put, flush, settings }
}

describe('live game analysis', () => {
  it('gives a current client party precedence over overlapping history, ignoring missing members and zero IDs', () => {
    const client = {
      gameflow: {
        session: {
          phase: 'InProgress',
          gameData: {
            gameId: 12,
            queue: { id: 710, gameMode: 'CLASSIC', type: 'RANKED_PREMADE_5x5' },
            teamOne: [
              { puuid: 'a', teamParticipantId: 15 },
              { puuid: 'b', teamParticipantId: 15 },
              { puuid: 'c', teamParticipantId: 22 },
              { puuid: 'd', teamParticipantId: 0 },
              { puuid: 'e', teamParticipantId: 0 }
            ],
            teamTwo: [{ puuid: 'f' }, { puuid: 'g' }]
          }
        }
      }
    }
    const state = new OngoingGameState(
      client as any,
      {} as any,
      {} as any,
      new OngoingGameSettings(),
      { isEnabled: () => false } as any
    )
    state.setInferredPremadeTeams([
      ['a', 'b', 'c'],
      ['f', 'g'],
      ['x', 'y']
    ])
    state.setAdditional({ ...state.additional, teamParticipantGroups: { d: 0, e: 0 } })
    expect(state.mergedPremadeTeamMap).toEqual({ a: 1, b: 1, f: 2, g: 2 })
  })

  it('finds repeated teammates on both sides, without counting a match on multiple cards twice', async () => {
    const game = getOnlySgpGame('q_420')
    const [a, b, , , , c, d] = game.json.participants.map((p) => p.puuid)
    const h = harness({ blue: [a, b], red: [c, d] })
    for (const id of [a, b, c, d]) h.put(id, [wrapSgpSummary(game)])
    expect(await h.flush()).toEqual([])
    const again = structuredClone(game)
    again.json.gameId++
    for (const id of [a, b, c, d]) h.put(id, [wrapSgpSummary(game), wrapSgpSummary(again)])
    expect(await h.flush()).toEqual([
      [a, b],
      [c, d]
    ])
    h.analyses.mockClear()
    runInAction(() => {
      h.settings.premadeTeamInferMatchCountThreshold = 3
    })
    expect(await h.flush()).toEqual([])
    expect(h.analyses).not.toHaveBeenCalled()
  })

  it.each(['sgp', 'lcu'] as const)(
    'counts Arena squads instead of the two broad team IDs on %s',
    async (source) => {
      const game = getOnlySgpGame('q_1700')
      const lcu = readLcuGameFixture('q_1700')
      const ids =
        source === 'sgp'
          ? game.json.participants.map((p) => p.puuid)
          : lcu.participants.map(
              (p) =>
                lcu.participantIdentities.find((i) => i.participantId === p.participantId)!.player
                  .puuid
            )
      const [a, b, , , c, d] = ids
      const h = harness({ arena: [a, b, c, d] })
      const first =
        source === 'sgp' ? wrapSgpSummary(structuredClone(game)) : wrapLcuGame(structuredClone(lcu))
      game.json.gameId++
      lcu.gameId++
      const second = source === 'sgp' ? wrapSgpSummary(game) : wrapLcuGame(lcu)
      h.put(a, [first, second])
      expect(await h.flush()).toEqual([
        [a, b],
        [c, d]
      ])
    }
  )

  it('keeps all six Arena trios distinct in the 18-player game and ignores conflicting repeated entries', async () => {
    const game = getOnlySgpGame('q_1750')
    const ids = game.json.participants.map((p) => p.puuid)
    const h = harness({ arena: ids })
    const again = structuredClone(game)
    again.json.gameId++
    h.put(ids[0], [wrapSgpSummary(game), wrapSgpSummary(again)])
    const parties = await h.flush()
    expect(parties).toHaveLength(6)
    for (const group of parties) {
      expect(group).toHaveLength(3)
      expect(
        new Set(
          group.map((id) => game.json.participants.find((p) => p.puuid === id)!.playerSubteamId)
        ).size
      ).toBe(1)
    }
    const conflict = structuredClone(game)
    conflict.json.participants[0].playerSubteamId = 2
    h.put(ids[1], [wrapSgpSummary(conflict)])
    expect((await h.flush()).flat()).not.toContain(ids[0])
  })

  it('does not infer a trio from games in which only two of them played together', async () => {
    const game = getOnlySgpGame('q_420')
    const [a, b, c] = game.json.participants.map((p) => p.puuid)
    const h = harness({ blue: [a, b, c] })
    h.put(
      b,
      [0, 1, 2, 3].map((i) => {
        const row = structuredClone(game)
        row.json.gameId += i
        row.json.participants[i < 2 ? 2 : 0].puuid = 'someone-else'
        return wrapSgpSummary(row)
      })
    )
    const groups = await h.flush()
    expect(groups).toHaveLength(1)
    expect(groups[0]).toHaveLength(2)
    expect(new Set(groups.flat()).size).toBe(groups.flat().length)
  })

  it('refreshes analysis when the same match is corrected and keeps unrelated cards readable', async () => {
    const game = getOnlySgpGame('q_420')
    const [a, b] = game.json.participants.map((p) => p.puuid)
    const h = harness({ blue: [a, b] })
    h.put(a, [wrapSgpSummary(game)])
    await h.flush()
    const corrected = structuredClone(game)
    corrected.json.participants[0].kills += 2
    h.put(a, [wrapSgpSummary(corrected)])
    await h.flush()
    expect(h.state.analysis?.players[a].summary.kills).toBe(corrected.json.participants[0].kills)
    const broken = structuredClone(game)
    broken.json.participants = null!
    h.put(b, [wrapSgpSummary(broken)])
    await h.flush()
    expect(h.state.analysis?.players[a].summary.kills).toBe(corrected.json.participants[0].kills)
    expect(h.state.analysis?.players[b]).toBeUndefined()
  })
})
