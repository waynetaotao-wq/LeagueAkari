import {
  getOnlySgpGame,
  readLcuGameFixture,
  wrapLcuGame,
  wrapSgpSummary
} from '@shared/data-adapter/analysis/player/test-utils/fixtures'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { describe, expect, it } from 'vitest'

import { createDraftFixture, historyFixture } from './fixtures'
import {
  DRAFT_HISTORY_QUEUES,
  type DraftRankingOptions,
  type DraftRole,
  type PoolChampion,
  buildTargetPool,
  effectiveGames,
  familiarity,
  getDraftContext,
  inferRole,
  masteryExperience,
  pickCandidates,
  rankBans,
  rankPicks,
  readPlayerHistory
} from './model'

/** [lolps] 这一轮对战绩取样、熟练度和禁用排序的改动。 */
const NOW = Date.now()

/** A second batch of games needs ids of its own. */
const renumbered =
  (offset: number) =>
  (entry: LcuOrSgpGameSummary): LcuOrSgpGameSummary =>
    entry.source === 'sgp'
      ? ({
          ...entry,
          gameId: entry.gameId + offset,
          data: { ...entry.data, json: { ...entry.data.json, gameId: entry.gameId + offset } }
        } as LcuOrSgpGameSummary)
      : entry

/** Games all played now, won every other time: equal practice and results per game. */
function evenHistory(puuid: string, groups: Array<[number, number]>, role: DraftRole = 'middle') {
  const data = historyFixture(
    puuid,
    groups.flatMap(([championId, count]) => Array(count).fill(championId)),
    role,
    NOW
  )
  data.forEach((entry, index) => {
    if (entry.source !== 'sgp') return
    entry.data.json.gameCreation = NOW
    entry.data.json.participants[0].win = index % 2 === 0
  })
  return readPlayerHistory(puuid, data, NOW)
}

describe('which games describe a player’s pool', () => {
  const solo = (champions: number[]) =>
    historyFixture('player-7', champions, 'middle', NOW, 420).map(renumbered(1000))

  it('fills a thin record of a team mode with solo queue games at half weight', () => {
    const own = historyFixture('player-7', Array(5).fill(105), 'middle', NOW, 710)
    const supplement = solo(Array(12).fill(7))
    const history = readPlayerHistory(
      'player-7',
      [...own, ...supplement],
      NOW,
      DRAFT_HISTORY_QUEUES[710]
    )
    // The counts on screen stay real games.
    expect(history.games).toBe(17)
    expect(history.gamesByQueue).toEqual({ 710: 5, 420: 12 })
    expect(history.champions.map((champion) => [champion.championId, champion.games])).toEqual([
      [7, 12],
      [105, 5]
    ])
    const alone = readPlayerHistory('player-7', supplement, NOW, 420)
    expect(effectiveGames(history.champions[0])).toBeCloseTo(
      effectiveGames(alone.champions[0]) / 2,
      12
    )
    expect(history.champions[0].recencyWins).toBeCloseTo(alone.champions[0].recencyWins! / 2, 12)
    // The mode's own games count in full.
    expect(effectiveGames(history.champions[1])).toBeGreaterThan(4.9)
  })

  it.each([710, 700] as const)(
    'uses solo at half weight for both personal and joint lane inference in %i',
    (queueId) => {
      const { game, session } = createDraftFixture(queueId)
      session.theirTeam[0].assignedPosition = ''
      session.theirTeam[2].assignedPosition = ''
      const context = getDraftContext(game, session)!
      const own = historyFixture('player-7', Array(12).fill(105), 'middle', NOW, queueId)
      const extra = historyFixture('player-7', Array(24).fill(86), 'top', NOW, 420).map(
        renumbered(1000)
      )
      const history = (n: number) =>
        readPlayerHistory(
          'player-7',
          [...own, ...extra.slice(0, n)],
          NOW,
          DRAFT_HISTORY_QUEUES[queueId]
        )
      const mixed = history(18)
      expect(mixed.roles).toMatchObject({ middle: 12, top: 18 })
      expect(inferRole(mixed)).toBe('middle')
      expect(inferRole(history(24))).toBeNull()
      const target = buildTargetPool(context, { 'player-7': mixed }, 'middle', null)
      expect(target.source).toBe('history')
      expect(
        target.players.find(({ player }) => player.puuid === 'player-7')?.weight
      ).toBeGreaterThan(0.5)
      expect(
        buildTargetPool(context, { 'player-7': mixed }, 'middle', 'player-5').players[0].player
          .puuid
      ).toBe('player-5')
    }
  )

  it('leaves solo queue out altogether once the mode itself has twenty games', () => {
    const own = historyFixture('player-7', Array(20).fill(105), 'middle', NOW, 710)
    const history = readPlayerHistory(
      'player-7',
      [...own, ...solo(Array(12).fill(7))],
      NOW,
      DRAFT_HISTORY_QUEUES[710]
    )
    expect(history.games).toBe(20)
    expect(history.gamesByQueue).toEqual({ 710: 20 })
    expect(history.champions.map((champion) => champion.championId)).toEqual([105])
    // Nineteen are not enough yet.
    const nineteen = readPlayerHistory(
      'player-7',
      [...own.slice(0, 19), ...solo([7, 7])],
      NOW,
      DRAFT_HISTORY_QUEUES[710]
    )
    expect(nineteen.gamesByQueue).toEqual({ 710: 19, 420: 2 })
  })

  it('never lets the fill-in take the place of a game of the mode', () => {
    // An LCU scan brings every solo queue game of the last 200 along: here far more of them,
    // and more recent ones, than games of the mode itself.
    const own = historyFixture(
      'player-7',
      Array(12).fill(105),
      'middle',
      NOW - 30 * 86_400_000,
      710
    )
    const many = historyFixture('player-7', Array(60).fill(7), 'middle', NOW, 420).map(
      renumbered(1000)
    )
    const history = readPlayerHistory('player-7', [...many, ...own], NOW, DRAFT_HISTORY_QUEUES[710])
    expect(history.gamesByQueue).toEqual({ 710: 12, 420: 30 })
    expect(history.games).toBe(42)
    expect(history.champions.find((champion) => champion.championId === 105)?.games).toBe(12)
    // One game short of enough: all nineteen stay, with thirty of the others.
    const nineteen = historyFixture(
      'player-7',
      Array(19).fill(105),
      'middle',
      NOW - 30 * 86_400_000,
      710
    )
    expect(
      readPlayerHistory('player-7', [...many, ...nineteen], NOW, DRAFT_HISTORY_QUEUES[710])
        .gamesByQueue
    ).toEqual({ 710: 19, 420: 30 })
  })

  it('counts one consistent game across both sources and rejects an ambiguous LCU participant', () => {
    const sgp = getOnlySgpGame('q_420')
    const lcu = readLcuGameFixture('q_420')
    const player = sgp.json.participants[0]
    const now = sgp.json.gameCreation + sgp.json.gameDuration * 1000
    const read = (...games: LcuOrSgpGameSummary[]) =>
      readPlayerHistory(player.puuid, games, now, DRAFT_HISTORY_QUEUES[710])
    const a = wrapSgpSummary(sgp)
    const b = wrapLcuGame(lcu)
    expect(read(a, b)).toEqual(read(b, a))
    expect(read(b)).toMatchObject({ games: 1, champions: [{ championId: player.championId }] })
    expect(read(a, b)).toMatchObject({ games: 1, champions: [{ championId: player.championId }] })
    const other = lcu.participantIdentities.find((p) => p.player.puuid !== player.puuid)!
    const self = lcu.participantIdentities.find((p) => p.player.puuid === player.puuid)!
    other.participantId = self.participantId
    expect(read(b).games).toBe(0)
    expect(read(a, b)).toEqual(read(a))
  })

  it('counts both ranked queues in full for the anonymous queues, and nothing else', () => {
    const data = [
      ...historyFixture('player-2', [238, 238, 103], 'middle', NOW, 420),
      ...historyFixture('player-2', [238, 517], 'middle', NOW, 440).map(renumbered(1000)),
      ...historyFixture('player-2', [1, 1, 1], 'middle', NOW, 710).map(renumbered(2000)),
      ...historyFixture('player-2', [2, 2, 2], 'middle', NOW, 700).map(renumbered(3000))
    ]
    for (const queueId of [420, 440] as const) {
      const history = readPlayerHistory('player-2', data, NOW, DRAFT_HISTORY_QUEUES[queueId])
      expect(history.games).toBe(5)
      expect(history.gamesByQueue).toEqual({ 420: 3, 440: 2 })
      expect(history.champions.map((champion) => [champion.championId, champion.games])).toEqual([
        [238, 3],
        // Played once each; the more recent game comes first.
        [517, 1],
        [103, 1]
      ])
    }
  })

  it('still reads one queue alone when one queue is named', () => {
    const data = [
      ...historyFixture('player-2', [13, 13], 'middle', NOW, 700),
      ...historyFixture('player-2', [7, 7], 'middle', NOW, 420).map(renumbered(1000))
    ]
    expect(readPlayerHistory('player-2', data, NOW, 700)).toMatchObject({
      games: 2,
      gamesByQueue: { 700: 2 }
    })
    expect(readPlayerHistory('player-2', data, NOW).games).toBe(0)
  })
})

describe('the champion being shown', () => {
  const candidates = (
    intent: number,
    manual: number[] | null,
    pickable: number[],
    disabled: number[] = []
  ) => {
    const { game, session } = createDraftFixture()
    session.myTeam[2].championPickIntent = intent
    const history = evenHistory('player-2', [
      [13, 10],
      [103, 6]
    ])
    return pickCandidates(
      getDraftContext(game, session)!,
      history,
      'middle',
      manual,
      new Set(pickable),
      new Set(disabled)
    ).map((champion) => champion.championId)
  }

  it('is a candidate whatever the record says about it', () => {
    expect(candidates(24, null, [13, 103, 24])).toEqual([24, 13, 103])
    expect(candidates(24, [103], [13, 103, 24])).toEqual([24, 103])
    // Shown and played: listed once.
    expect(candidates(103, null, [13, 103, 24])).toEqual([103, 13])
    expect(candidates(0, null, [13, 103, 24])).toEqual([13, 103])
  })

  it('is not one when it cannot be picked', () => {
    expect(candidates(24, null, [13, 103])).toEqual([13, 103])
    expect(candidates(24, null, [13, 103, 24], [24])).toEqual([13, 103])
  })
})

describe('what knowing a champion is worth', () => {
  const champion = (games: number, wins: number): PoolChampion => ({ championId: 1, games, wins })

  it('grows with practice, most of it in the first games', () => {
    expect(familiarity(champion(0, 0))).toBe(0)
    expect(familiarity(champion(8, 4))).toBeCloseTo(0.0225, 12)
    expect(familiarity(champion(30, 15))).toBeCloseTo((0.045 * 30) / 38, 12)
    expect(familiarity(champion(200, 100))).toBeLessThan(0.045)
    const steps = [2, 8, 20, 50].map((count) => familiarity(champion(count, count / 2)))
    expect(steps).toEqual([...steps].sort((a, b) => a - b))
  })

  it('reads the player’s own results with the doubt a small record deserves', () => {
    // 18 wins in 30 are worth two points more than 15; 3 in 4 hardly anything.
    expect(familiarity(champion(30, 18)) - familiarity(champion(30, 15))).toBeCloseTo(0.02, 12)
    expect(familiarity(champion(4, 3)) - familiarity(champion(4, 2))).toBeCloseTo(1 / 124, 12)
    expect(familiarity(champion(30, 12))).toBeLessThan(familiarity(champion(30, 15)))
  })

  it('goes by recent play when that is known', () => {
    expect(familiarity({ ...champion(40, 30), recencyGames: 8, recencyWins: 4 })).toBeCloseTo(
      0.0225,
      12
    )
  })

  it('keeps a practised champion ahead of a slightly better matchup on a new one', () => {
    const main: PoolChampion = { championId: 10, games: 30, wins: 15 }
    const fresh: PoolChampion = { championId: 11, games: 0, wins: 0 }
    const target = {
      source: 'client' as const,
      players: [],
      unknownRole: false,
      champions: [{ championId: 1, weight: 1 }]
    }
    const order = (freshWins: number) =>
      rankPicks([main, fresh], target, {
        10: [{ championId: 1, games: 2000, wins: 1000 }],
        11: [{ championId: 1, games: 2000, wins: freshWins }]
      }).map((pick) => pick.championId)
    // Three points better in the matchup do not outweigh thirty games of practice…
    expect(order(1060)).toEqual([10, 11])
    // …six points do.
    expect(order(1120)).toEqual([11, 10])
  })
})

describe('practice known from the champion mastery', () => {
  const day = 86_400_000
  const mastery = (championPoints: number, idleDays = 0) => ({
    championPoints,
    lastPlayTime: NOW - idleDays * day
  })

  it('counts older games for less than recent ones', () => {
    expect(masteryExperience(undefined, 0, NOW)).toBe(0)
    expect(masteryExperience(mastery(0), 0, NOW)).toBe(0)
    expect(masteryExperience(mastery(Number.NaN), 0, NOW)).toBe(0)
    // 150,000 points are about 200 games; an older game is worth 0.15 of a recent one.
    expect(masteryExperience(mastery(150_000), 0, NOW)).toBeCloseTo(30, 10)
    // Games already in the recent record are not counted twice.
    expect(masteryExperience(mastery(150_000), 40, NOW)).toBeCloseTo(24, 10)
    expect(masteryExperience(mastery(7_500), 30, NOW)).toBe(0)
    // Past 300 older games nothing more counts.
    expect(masteryExperience(mastery(900_000), 0, NOW)).toBeCloseTo(45, 10)
  })

  it('fades while the champion is left alone', () => {
    expect(masteryExperience(mastery(150_000, 365), 0, NOW)).toBeCloseTo(15, 10)
    expect(masteryExperience(mastery(150_000, 730), 0, NOW)).toBeCloseTo(7.5, 10)
    // Without a date one half-life is assumed, not "played yesterday".
    expect(masteryExperience({ championPoints: 150_000, lastPlayTime: 0 }, 0, NOW)).toBeCloseTo(
      15,
      10
    )
    // A date in the future is read as today.
    expect(masteryExperience(mastery(150_000, -30), 0, NOW)).toBeCloseTo(30, 10)
  })

  it('adds to the practice, never to the results', () => {
    const base = { championId: 1, games: 0, wins: 0 }
    expect(familiarity({ ...base, experience: 30 })).toBeCloseTo((0.045 * 30) / 38, 12)
    expect(familiarity({ ...base, games: 30, wins: 15, experience: 30 })).toBeCloseTo(
      (0.045 * 60) / 68,
      12
    )
    // The results still rest on the recent games alone.
    expect(
      familiarity({ ...base, games: 30, wins: 18, experience: 30 }) -
        familiarity({ ...base, games: 30, wins: 15, experience: 30 })
    ).toBeCloseTo(0.02, 12)
    expect(familiarity({ ...base, games: 3, wins: 2, experience: -5 })).toBe(
      familiarity({ ...base, games: 3, wins: 2 })
    )
  })

  it('puts a main of last season ahead of a champion picked up three games ago', () => {
    const oldMain: PoolChampion = {
      championId: 10,
      games: 0,
      wins: 0,
      experience: 30,
      fromMastery: true
    }
    const pickup: PoolChampion = { championId: 11, games: 3, wins: 2 }
    const target = {
      source: 'client' as const,
      players: [],
      unknownRole: false,
      champions: [{ championId: 1, weight: 1 }]
    }
    const even = { championId: 1, games: 2000, wins: 1000 }
    expect(
      rankPicks([pickup, oldMain], target, { 10: [even], 11: [even] }).map(
        (pick) => pick.championId
      )
    ).toEqual([10, 11])
  })

  it('lists the one practised more first while the matchup numbers are missing', () => {
    const target = {
      source: 'client' as const,
      players: [],
      unknownRole: false,
      champions: [{ championId: 1, weight: 1 }]
    }
    const rusty: PoolChampion = {
      championId: 10,
      games: 0,
      wins: 0,
      experience: 5,
      fromMastery: true
    }
    const practised: PoolChampion = {
      championId: 11,
      games: 0,
      wins: 0,
      experience: 9,
      fromMastery: true
    }
    const picks = rankPicks([rusty, practised], target, {})
    expect(picks.map((pick) => pick.score)).toEqual([null, null])
    expect(picks.map((pick) => pick.championId)).toEqual([11, 10])
    // A champion with recent games still goes before both.
    expect(
      rankPicks([rusty, practised, { championId: 12, games: 2, wins: 1 }], target, {}).map(
        (pick) => pick.championId
      )
    ).toEqual([12, 11, 10])
  })
})

describe('bans in a draft with identified opponents', () => {
  const draft = () => {
    const { game, session } = createDraftFixture()
    return { ...getDraftContext(game, session)!, banBudget: 1 }
  }
  const histories = {
    // The mid opponent plays two champions equally; the top opponent has their own.
    'player-7': evenHistory('player-7', [
      [105, 10],
      [7, 10]
    ]),
    'player-5': evenHistory(
      'player-5',
      [
        [24, 10],
        [58, 10]
      ],
      'top'
    )
  }
  const only = (championId: number, options: DraftRankingOptions = {}) =>
    rankBans(draft(), histories, new Set([championId]), new Set(), [], options)[0]
  const laneThreat = {
    candidates: [{ championId: 13, games: 20, wins: 10 }],
    samples: {
      13: [
        { championId: 105, games: 1000, wins: 400 },
        { championId: 7, games: 1000, wins: 600 },
        { championId: 24, games: 1000, wins: 300 }
      ]
    },
    opponents: [{ puuid: 'player-7', weight: 1 }]
  }

  it('are worth the same for two equally played champions when nothing else is known', () => {
    expect(only(105).score).toBe(only(7).score)
  })

  it('count for more when the local player’s pool loses to the champion, less when it wins', () => {
    expect(only(105, { laneThreat }).score).toBeGreaterThan(only(105).score)
    expect(only(7, { laneThreat }).score).toBeLessThan(only(7).score)
    // Offered both, the one that is bad for the pool comes first.
    expect(
      rankBans(draft(), histories, new Set([105, 7]), new Set(), [], { laneThreat })[0].championId
    ).toBe(105)
  })

  it('leave another lane’s champions alone, however badly the pool does against them', () => {
    expect(only(24, { laneThreat }).score).toBe(only(24).score)
    // Half as sure about who the lane opponent is: half the effect.
    const unsure = { ...laneThreat, opponents: [{ puuid: 'player-7', weight: 0.5 }] }
    const full = only(105, { laneThreat }).score - only(105).score
    const half = only(105, { laneThreat: unsure }).score - only(105).score
    expect(half).toBeGreaterThan(0)
    expect(half).toBeLessThan(full)
  })

  it('change nothing without usable numbers for the matchup', () => {
    const unknown = { ...laneThreat, samples: { 13: [{ championId: 105, games: 30, wins: 2 }] } }
    expect(only(105, { laneThreat: unknown }).score).toBe(only(105).score)
    expect(only(105, { laneThreat: { ...laneThreat, candidates: [] } }).score).toBe(only(105).score)
  })

  it('lean a thin personal record on how the champion does in general', () => {
    const thin = {
      'player-7': evenHistory('player-7', [
        [105, 2],
        [7, 2]
      ])
    }
    const score = (championWinRates?: Record<number, number>) =>
      rankBans(draft(), thin, new Set([105]), new Set(), [], { championWinRates })[0].score
    expect(score({ 105: 0.54 })).toBeGreaterThan(score({ 105: 0.5 }))
    expect(score({ 105: 0.46 })).toBeLessThan(score({ 105: 0.5 }))
    expect(score({ 105: 0.5 })).toBe(score())
    expect(score({ 7: 0.9 })).toBe(score())
    // Never further than 40% to 60%, and never a number that is none.
    expect(score({ 105: 0.9 })).toBe(score({ 105: 0.6 }))
    expect(score({ 105: 0.1 })).toBe(score({ 105: 0.4 }))
    expect(score({ 105: Number.NaN })).toBe(score())
  })
})
