import { describe, expect, it } from 'vitest'

import {
  type DraftAdviceRecordDto,
  type DraftOutcome,
  type DraftOutcomeResult,
  type DraftPickKind,
  sanitizeDraftAdviceSnapshot
} from './index'
import {
  SCOREBOARD_MIN_RATE_SAMPLE,
  SCOREBOARD_MIN_WIN_SAMPLE,
  SCOREBOARD_RECENT,
  computeDraftScoreboard
} from './scoreboard'

let nextId = 1

/** One champion select: mid lane, three pick cards (103, 238, 517), three ban cards (4, 84, 55). */
function record(
  values: {
    pick?: number
    /** The guess that stood when I locked in, and the last one of the select (the same unless said). */
    guess?: number
    finalGuess?: number
    actual?: number | null
    result?: DraftOutcomeResult | null
    playedRole?: DraftOutcome['playedRole']
    allBans?: number[]
    enemyPicks?: number[]
    ownBans?: number[]
    /** The cards on screen right before each of my bans; the ban cards unless said. */
    banSeen?: Array<number[] | null>
    pickCards?: Array<number | [number, DraftPickKind]> | null
    banCards?: number[] | null
  } = {}
): DraftAdviceRecordDto {
  const id = nextId++
  const pick = values.pick ?? 103
  const enemyPicks = values.enemyPicks ?? [
    54,
    values.guess === 84 ? 84 : 64,
    values.actual ?? 4,
    202,
    111
  ]
  const createdAt = 1_800_000_000_000 + id * 3_600_000
  const banCards = values.banCards === null ? null : (values.banCards ?? [4, 84, 55])
  const banList = (list: number[] | null) =>
    list?.map((championId) => ({ championId, reason: 'lane', score: 1 })) ?? null
  const ownBans = values.ownBans ?? []
  const guess = (championId: number | undefined) =>
    championId ? { championId, source: 'locked', probability: 0.9 } : null
  const advice = sanitizeDraftAdviceSnapshot({
    queueId: 420,
    mode: 'blind',
    role: 'middle',
    ban: {
      final: banList(banCards),
      own: ownBans,
      ownSeen: ownBans.map((_, index) =>
        banList(values.banSeen ? (values.banSeen[index] ?? null) : banCards)
      ),
      done: true
    },
    pick: {
      turnAt: createdAt + 30_000,
      lockedAt: createdAt + 40_000,
      atLock: { championId: pick, role: 'middle' },
      atTurn:
        values.pickCards === null
          ? null
          : (values.pickCards ?? [103, 238, 517]).map((card) => ({
              championId: Array.isArray(card) ? card[0] : card,
              kind: Array.isArray(card) ? card[1] : 'own',
              score: 0.01
            })),
      own: pick
    },
    opponent: {
      atLock: guess(values.guess),
      final: guess(values.finalGuess ?? values.guess)
    },
    enemyPicks,
    allBans: values.allBans ?? [1, 2, 3, 5, 6, 7, 8, 9, 10, 11]
  })!
  const result = values.result === undefined ? 'win' : values.result
  return {
    id,
    createdAt,
    queueId: 420,
    gameId: 1000 + id,
    status: result ? 'done' : 'pending',
    advice,
    outcome: result
      ? {
          result,
          ownChampionId: pick,
          playedRole: values.playedRole === undefined ? 'middle' : values.playedRole,
          laneOpponentChampionId: values.actual === undefined ? 4 : values.actual,
          enemyChampionIds: enemyPicks
        }
      : null
  }
}

const many = (count: number, make: (index: number) => DraftAdviceRecordDto) =>
  Array.from({ length: count }, (_, index) => make(index))

describe('draft advisor scoreboard', () => {
  it('leaves manually supplied guesses, remakes and post-lock lane changes out of the headline', () => {
    const manual = record({ guess: 4 })
    manual.advice.opponent.atLock!.source = 'manual'
    manual.advice.opponent.final!.source = 'manual'
    const swap = record({ guess: 4 })
    swap.advice.pick.atLock = { role: 'jungle', championId: 103 }
    const board = computeDraftScoreboard([
      manual,
      swap,
      record({ guess: 4, result: 'remake' }),
      record({ guess: 84 })
    ])
    expect(board.opponent).toEqual({ hits: 0, total: 1, rate: null })
    expect(board.opponentFinal).toEqual({ hits: 1, total: 2, rate: null })
  })
  it('scores the guess my pick advice relied on: the one that stood when I locked in', () => {
    const board = computeDraftScoreboard([
      ...many(15, () => record({ guess: 4 })),
      // Wrong when I locked in; the right champion only showed up afterwards.
      ...many(5, () => record({ guess: 84, finalGuess: 4 })),
      // Nobody to guess yet at my lock: the headline says nothing about these.
      ...many(4, () => record({ finalGuess: 4 })),
      // Not comparable: no result yet, no clear lane opponent, another lane played.
      record({ guess: 4, result: null }),
      record({ guess: 4, actual: null }),
      record({ guess: 4, playedRole: 'top' })
    ])
    expect(board.opponent).toEqual({ hits: 15, total: 20, rate: 0.75 })
    // The last guess of the select is kept apart and counted on its own.
    expect(board.opponentFinal).toEqual({ hits: 24, total: 24, rate: 1 })
    expect(board.selects).toBe(27)
    expect(board.completed).toBe(26)
  })

  it('keeps legacy results and later estimates without inferring a lock or crediting a champion trade', () => {
    const legacy = record({ guess: 4 })
    delete legacy.advice.pick.atLock
    const late = record({ guess: 4 })
    late.advice.pick.turnAt = null
    const sameFrame = record({ guess: 4 })
    sameFrame.advice.pick.lockedAt = sameFrame.advice.pick.turnAt
    const trade = record({ guess: 4 })
    trade.advice.pick.own = trade.outcome!.ownChampionId = 61
    const board = computeDraftScoreboard([legacy, late, sameFrame, trade])
    expect(board.opponent).toEqual({ hits: 0, total: 0, rate: null })
    expect(board.opponentFinal).toEqual({ hits: 4, total: 4, rate: null })
    expect(board.inside).toEqual({ hits: 3, total: 3, rate: null })
    expect(board.outside.total).toBe(0)
    expect(board.recent[0]).toMatchObject({ ownPick: 61, pickInList: null })
  })

  it('says "too few" instead of a percentage below the honest sample sizes', () => {
    const few = computeDraftScoreboard(
      many(SCOREBOARD_MIN_RATE_SAMPLE - 1, () => record({ guess: 4 }))
    )
    expect(few.opponent).toEqual({ hits: 19, total: 19, rate: null })
    expect(few.pickInList).toEqual({ hits: 19, total: 19, rate: null })
    const enough = computeDraftScoreboard(
      many(SCOREBOARD_MIN_RATE_SAMPLE, () => record({ guess: 4 }))
    )
    expect(enough.opponent.rate).toBe(1)
    expect(enough.pickInList.rate).toBe(1)
    // Win rates need more: twenty games on one side say nothing yet.
    expect(enough.inside).toEqual({ hits: 20, total: 20, rate: null })
    expect(computeDraftScoreboard([]).opponent).toEqual({ hits: 0, total: 0, rate: null })
  })

  it('keeps conflicting claims visible but counts neither for any rate', () => {
    const first = record({ guess: 4 })
    const second = record({ guess: 84, result: 'loss' })
    second.gameId = first.gameId
    const valid = record({ guess: 4 })
    const board = computeDraftScoreboard([valid, first, second])
    expect(board.selects).toBe(3)
    expect(board.recent).toHaveLength(3)
    expect(board.completed).toBe(1)
    expect(board.opponent).toMatchObject({ hits: 1, total: 1 })
    expect(board.opponentFinal.total).toBe(1)
    expect(board.openBans.selects).toBe(1)
    expect(board.inside).toMatchObject({ hits: 1, total: 1 })
  })

  it('compares results with the pick inside and outside the list, leaving remakes out', () => {
    const board = computeDraftScoreboard([
      ...many(SCOREBOARD_MIN_WIN_SAMPLE, (index) =>
        record({ pick: 238, result: index < 18 ? 'win' : 'loss' })
      ),
      ...many(10, (index) => record({ pick: 61, result: index < 4 ? 'win' : 'loss' })),
      record({ pick: 61, result: 'remake' }),
      // The fourth candidate was not one of the three cards.
      record({ pick: 99, pickCards: [103, 238, 517, 99], result: 'loss' }),
      // No list was shown, or nothing was locked: neither inside nor outside.
      record({ pickCards: null }),
      record({ pickCards: [] })
    ])
    expect(board.pickInList).toMatchObject({ hits: 30, total: 42 })
    expect(board.inside).toEqual({ hits: 18, total: 30, rate: 0.6 })
    expect(board.outside).toEqual({ hits: 4, total: 11, rate: null })
  })

  it('does not count a champion as suggested that was on the list only because I was showing it', () => {
    const shown: Array<number | [number, DraftPickKind]> = [[4, 'shown'], 103, 238, 517]
    const board = computeDraftScoreboard([
      // I showed Twisted Fate without playing it, and locked it in: not a suggestion.
      record({ pick: 4, pickCards: shown, result: 'loss' }),
      // The third real suggestion stood fourth on screen behind the shown champion.
      record({ pick: 517, pickCards: shown }),
      // Showing a champion of my own pool takes nothing away from it.
      record({ pick: 238, pickCards: [238, 103, 517] })
    ])
    expect(board.pickInList).toEqual({ hits: 2, total: 3, rate: null })
    expect(board.outside).toMatchObject({ hits: 0, total: 1 })
    expect(board.inside).toMatchObject({ hits: 2, total: 2 })
    expect(board.recent.map((row) => [row.ownPick, row.pickInList])).toEqual([
      [238, true],
      [517, true],
      [4, false]
    ])
  })

  it('judges each ban of mine against the cards of its own turn', () => {
    const board = computeDraftScoreboard([
      // A Clash captain who bans the first card every time: the first ban is judged against
      // the first list, although the last list no longer has it.
      record({
        ownBans: [13, 105, 7],
        banSeen: [[13, 105, 238], [105, 7], [7]],
        banCards: [7]
      }),
      record({ ownBans: [99], banSeen: [[13, 105, 238]] }),
      // My ban was in before any list was shown.
      record({ ownBans: [13], banSeen: [null] }),
      record({})
    ])
    expect(board.recent.map((row) => [row.ownBan, row.banInList])).toEqual([
      [0, null],
      [13, null],
      [99, false],
      [13, true]
    ])
  })

  it('waits for twenty champion selects before it gives a percentage for bans left open', () => {
    // 4 stayed open and was picked; 84 and 55 stayed open and were not.
    const board = computeDraftScoreboard(many(SCOREBOARD_MIN_RATE_SAMPLE - 1, () => record({})))
    // Fifty-seven listed champions, but only nineteen champion selects.
    expect(board.openBans).toEqual({ hits: 19, total: 57, selects: 19, rate: null })
    const enough = computeDraftScoreboard(many(SCOREBOARD_MIN_RATE_SAMPLE, () => record({})))
    expect(enough.openBans).toMatchObject({ hits: 20, total: 60, selects: 20 })
    expect(enough.openBans.rate).toBeCloseTo(1 / 3, 10)

    const mixed = computeDraftScoreboard([
      record({}),
      // I banned 4 myself; 84 was picked.
      record({ allBans: [4, 1, 2], enemyPicks: [54, 64, 84, 202, 111], actual: 84, ownBans: [4] }),
      // The other side's picks are not known yet: not counted.
      record({ result: null, enemyPicks: [54] }),
      // The select finished without a game result: its five picks still count.
      record({ result: null, enemyPicks: [54, 64, 55, 202, 111] }),
      record({ banCards: null })
    ])
    expect(mixed.openBans).toEqual({ hits: 3, total: 8, selects: 3, rate: null })
  })

  it('lists the latest selects first, with what is known about each', () => {
    const records = many(SCOREBOARD_RECENT + 2, (index) =>
      record({
        guess: index === SCOREBOARD_RECENT ? 0 : 4,
        finalGuess: 4,
        pick: index === SCOREBOARD_RECENT + 1 ? 61 : 103,
        ownBans: [84]
      })
    )
    const board = computeDraftScoreboard(records)
    expect(board.recent).toHaveLength(SCOREBOARD_RECENT)
    expect(board.recent[0]).toMatchObject({
      id: records.at(-1)!.id,
      role: 'middle',
      ownPick: 61,
      pickInList: false,
      ownBan: 84,
      banInList: true,
      guess: 4,
      guessRight: true,
      finalGuess: 4,
      finalGuessRight: true,
      actual: 4,
      result: 'win',
      status: 'done'
    })
    // Locked in before anybody could be guessed: only the later guess is there to judge.
    expect(board.recent[1]).toMatchObject({
      pickInList: true,
      guess: 0,
      guessRight: null,
      finalGuess: 4,
      finalGuessRight: true
    })
  })
})
