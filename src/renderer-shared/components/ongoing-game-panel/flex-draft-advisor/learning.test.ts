import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import {
  type DraftAdviceRecordDto,
  sanitizeDraftAdviceSnapshot
} from '@shared/shards/draft-journal'
import type { DraftReviewGame } from '@shared/shards/draft-journal/review'
import { describe, expect, it } from 'vitest'

import { calibrateOpponent, guessLaneOpponent } from './advice-journal'
import { rankBlindBans } from './blind-model'
import {
  createDraftFixture,
  createMatchupFixture,
  createMetaFixture,
  historyFixture
} from './fixtures'
import { learnDraft } from './learning'
import { type DraftLearningGame, draftLearningGames } from './learning-history'
import { type TargetPool, getDraftContext, rankBans, rankPicks, readPlayerHistory } from './model'

const NOW = Date.UTC(2026, 11, 24)
const HOUR = 3600000
const scope = { role: 'middle', now: NOW, queueId: 420, gameId: 3000 } as const
const archived = (id: number, gold10: number | null = 100): DraftReviewGame => ({
  gameId: id,
  queueId: 420,
  role: 'middle',
  own: 238,
  opponent: 4,
  created: NOW - id * HOUR,
  endedAt: NOW - id * HOUR + 1800000,
  won: true,
  gold10
})

function record(id = 1): DraftAdviceRecordDto {
  const enemyChampionIds = [54, 64, 4, 202, 111]
  return {
    id,
    gameId: id,
    queueId: 420,
    createdAt: NOW - id * HOUR,
    status: 'done',
    completedAt: NOW - id * HOUR + 1800000,
    advice: sanitizeDraftAdviceSnapshot({
      queueId: 420,
      mode: 'blind',
      role: 'middle',
      gameId: id,
      pick: {
        own: 238,
        turnAt: NOW - id * HOUR + 20000,
        atLock: { championId: 238, role: 'middle' },
        lockedAt: NOW - id * HOUR + 40000
      },
      opponent: {
        atLock: { championId: 4, source: 'mixed', probability: 0.73, originalProbability: 0.65 },
        final: { championId: 64, source: 'locked', probability: 0.99 }
      },
      enemyPicks: enemyChampionIds,
      allBans: [33, 56]
    })!,
    outcome: {
      ownChampionId: 238,
      playedRole: 'middle',
      result: 'win',
      laneOpponentChampionId: 4,
      enemyChampionIds
    }
  }
}

function fullHistory(puuid = 'own', enemy = 4): LcuOrSgpGameSummary[] {
  const [entry] = historyFixture(puuid, [238], 'middle', NOW, 420)
  if (entry.source !== 'sgp') throw Error()
  const me = entry.data.json.participants[0]
  Object.assign(me, { teamId: 100, win: true })
  for (const [index, championId] of [54, 64, enemy, 202, 111].entries()) {
    entry.data.json.participants.push({
      ...me,
      puuid: 'them' + index,
      championId,
      teamId: 200,
      win: false,
      teamPosition: ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'][
        index
      ] as typeof me.teamPosition
    })
  }
  return [entry]
}

const trend = (count = 50): DraftLearningGame[] =>
  Array.from({ length: count }, (_, i) => {
    const even = i % 2 === 0
    return {
      own: even ? 238 : 103,
      opponent: even ? 4 : 142,
      won: even,
      created: NOW - (count - i) * HOUR,
      endedAt: NOW - (count - i) * HOUR + 1800000,
      guess: { championId: even ? 4 : 142, source: 'mixed', probability: 0.58 }
    }
  })

describe('personal draft evidence', () => {
  it('uses a full history before the first draft, without making up an old guess', () => {
    const account = { puuid: 'own', history: fullHistory() }
    expect(draftLearningGames(scope, [], [account, account])).toEqual([
      {
        own: 238,
        opponent: 4,
        won: true,
        created: NOW - HOUR,
        endedAt: NOW - HOUR + 1800000,
        guess: null
      }
    ])
    const paired = draftLearningGames(scope, [record()], [account])
    expect(paired).toHaveLength(1)
    expect(paired[0].guess).toMatchObject({ championId: 4, probability: 0.65 })
    expect(
      draftLearningGames(scope, [record()], [{ ...account, history: fullHistory('own', 84) }])
    ).toEqual([])
    expect(
      draftLearningGames(scope, [], [account, { puuid: 'own', history: fullHistory('own', 84) }])
    ).toEqual([])
    const lcu = record()
    Object.assign(lcu.outcome!, {
      playedRole: null,
      laneOpponentChampionId: null,
      enemyChampionIds: []
    })
    expect(draftLearningGames(scope, [lcu], [])).toHaveLength(0)
    expect(draftLearningGames(scope, [lcu], [account])).toEqual(paired)
  })

  it('supplements a confirmed client-only result from the self archive without inventing a lock guess', () => {
    const row = record()
    const game = archived(1, 0)
    const draftStart = row.createdAt - 120_000
    row.createdAt = draftStart
    Object.assign(row.outcome!, {
      playedRole: null,
      laneOpponentChampionId: null,
      enemyChampionIds: []
    })
    const merged = (entry = game) => draftLearningGames(scope, [row], [], [entry])
    expect(merged()).toEqual([
      {
        own: 238,
        opponent: 4,
        won: true,
        gold10: 0,
        guess: null,
        created: draftStart,
        endedAt: game.endedAt
      }
    ])
    for (const changes of [
      { role: 'top' },
      { won: false },
      { own: 84 },
      { opponent: 56 },
      { opponent: 142 },
      { endedAt: game.endedAt + 60_000 },
      { created: draftStart - 180_000 }
    ] as const) {
      expect(merged({ ...game, ...changes })).toEqual([])
    }
    row.status = 'pending'
    expect(merged()).toEqual([])
    row.status = 'done'
    row.advice.pick.atLock!.championId = 84
    expect(merged()).toEqual([])
  })

  it('rejects invalid or contradictory drafts, swaps, remakes and duplicates', () => {
    const bad = Array.from({ length: 16 }, (_, index) => record(index + 1))
    bad[0].queueId = 440
    bad[1].advice.role = 'top'
    bad[2].outcome!.result = 'remake'
    bad[3].outcome!.playedRole = 'utility'
    bad[4].advice.allBans = [4]
    bad[5].outcome!.laneOpponentChampionId = null
    bad[6].status = 'pending'
    bad[7].gameId = scope.gameId
    bad[8].createdAt = NOW - 91 * 24 * HOUR
    bad[9].createdAt = NOW + 1
    bad[10].outcome!.enemyChampionIds = [4, 4, 4, 4, 4]
    bad[11].advice.pick.own = 105
    bad[12].advice.enemyPicks = [20]
    bad[13].advice.pick.atLock = { championId: 103, role: 'middle' }
    bad[14].advice.pick.atLock = { championId: 238, role: 'top' }
    bad.push(record(16))
    expect(draftLearningGames(scope, bad, [])).toEqual([])
    // A second history source cannot override the remake.
    const remake = record()
    remake.outcome!.result = 'remake'
    expect(draftLearningGames(scope, [remake], [{ puuid: 'own', history: fullHistory() }])).toEqual(
      []
    )
  })

  it('keeps guesses made by the user or only at the end out of the reliability check', () => {
    const rows = [record(), record(2), record(3)]
    rows[0].advice.opponent.atLock!.source = 'manual'
    rows[1].advice.opponent.atLock = null
    rows[2].advice.pick.lockedAt = null
    expect(draftLearningGames(scope, rows, []).map((row) => row.guess)).toEqual([null, null, null])
  })

  it('uses each real game once across the journal, history and personal archive, and keeps the direction', () => {
    const group = [
      archived(1, 0),
      archived(2, 55),
      archived(3, 2500),
      archived(4, null),
      { ...archived(5, -40), own: 4, opponent: 238, won: false }
    ]
    const games = draftLearningGames(
      scope,
      [record()],
      [{ puuid: 'own', history: fullHistory() }],
      group
    )
    expect(games).toHaveLength(5)
    expect(games.filter((g) => g.guess)).toHaveLength(1)
    const model = learnDraft(games, NOW)
    expect(model.matchup(238, 4)).toEqual({ games: 4, wins: 4, goldSamples: 3, medianGold10: 55 })
    expect(model.matchup(4, 238)).toEqual({ games: 1, wins: 0, goldSamples: 1, medianGold10: null })
    expect(model.matchup(238, 103)).toBeNull()
    expect(model.withGold).toBe(4)
    expect(model.pick(238, 4)).toBe(0)
    expect(model.checks.opponent.tested).toBe(0)
  })

  it('rejects collisions before filtering by lane, including partial summaries and prior active games', () => {
    const a = archived(1)
    expect(draftLearningGames(scope, [record()], [], [{ ...a, disputed: true }])).toEqual([])
    expect(
      draftLearningGames(
        scope,
        [record()],
        [
          { puuid: 'own', history: fullHistory() },
          { puuid: 'them2', history: [] }
        ],
        [a]
      )
    ).toEqual([])
    const open = record()
    open.status = 'open'
    expect(draftLearningGames(scope, [open], [], [a])).toEqual([])
    for (const changes of [
      { role: 'top' },
      { won: false },
      { opponent: 64 },
      { created: NOW + 30 },
      { queueId: 440 },
      { own: 84 },
      { endedAt: NOW + 1 }
    ] as const) {
      const altered = { ...a, ...changes }
      expect(draftLearningGames(scope, [record()], [], [altered])).toEqual([])
      expect(draftLearningGames(scope, [], [], [a, altered])).toEqual([])
    }
    const clean = fullHistory()
    const copy = fullHistory()[0]
    if (copy.source !== 'sgp') throw Error()
    const result = (items: LcuOrSgpGameSummary[]) =>
      draftLearningGames(scope, [record()], [{ puuid: 'own', history: items }], [a])
    const me = copy.data.json.participants[0]
    me.win = false
    expect(result([...clean, copy])).toEqual([])
    Object.assign(me, { teamPosition: '' })
    expect(result([copy])).toEqual([])
    expect(result([copy, ...clean])).toEqual([])
    me.win = true
    copy.data.json.gameCreation = NOW + 1
    expect(result([...clean, copy])).toEqual([])
  })
})

describe('time-ordered checks on personal draft history', () => {
  it.each([true, false])(
    'cannot infer a relative champion or ban advantage if every result is the same (win=%s)',
    (won) => {
      const support = learnDraft(
        trend(36).map((game) => ({ ...game, won })),
        NOW
      )
      expect(support.pick(238, 4)).toBe(0)
      expect(support.pick(103, 142)).toBe(0)
      expect(support.ban(4)).toBe(0)
      expect(support.ban(142)).toBe(0)
      // Correct forecasts can still be learned independently of game results.
      expect(support.opponent(trend()[0].guess!)).toBeGreaterThan(0)
    }
  )

  it('reduces a previously well-supported correction as its recent evidence weakens even before a reversal', () => {
    const games = trend(64)
    const full = learnDraft(games, NOW)
    const recent = learnDraft(
      games.map((game, i) => (i < 62 ? game : { ...game, won: !game.won })),
      NOW
    )
    expect(full.pick(238, 4)).toBeGreaterThan(0)
    expect(recent.pick(238, 4)).toBeGreaterThanOrEqual(0)
    expect(recent.pick(238, 4)).toBeLessThan(full.pick(238, 4))
    expect(recent.ban(142)).toBeLessThan(full.ban(142))
    expect(recent.opponent(games[0].guess!)).toBe(full.opponent(games[0].guess!))
  })

  it('shows a short record without transferring lane totals to an exact pair, in either direction', () => {
    const model = learnDraft(
      [
        { ...archived(1, 550), guess: null },
        { ...archived(2, 0), guess: null, opponent: 142, won: false },
        { ...archived(3, -300), guess: null, own: 103, won: false }
      ].map((row) => ({ ...row, gold10: row.gold10! })),
      NOW
    )
    expect(model.using(238)).toEqual({ games: 2, wins: 1, goldSamples: 2, medianGold10: null })
    expect(model.facing(4)).toEqual({ games: 2, wins: 1 })
    expect(model.matchup(238, 4)).toMatchObject({ games: 1, wins: 1, medianGold10: null })
    expect(model.matchup(103, 142)).toBeNull()
    expect(model.facing(238)).toBeNull()
    expect(model.using(4)).toBeNull()
    expect(model.pick(238, 4)).toBe(0)
    expect(model.ban(4)).toBe(0)
  })

  it('keeps archived lane medians separate from matchup medians and ignores missing snapshots', () => {
    const history = trend(6).map((g, i) => ({
      ...g,
      own: 238,
      gold10: [430, -2000, 0, undefined, -100, 21000][i]
    }))
    const model = learnDraft(history, NOW)
    expect(model.using(238)).toMatchObject({ games: 6, goldSamples: 4, medianGold10: -50 })
    expect(model.matchup(238, 4)).toMatchObject({ games: 3, goldSamples: 3, medianGold10: 0 })
    expect(model.matchup(238, 142)).toMatchObject({ games: 3, goldSamples: 1, medianGold10: null })
  })

  it('waits for earlier games on linked accounts to end before they can teach a later one', () => {
    const overlapping = trend().map((g) => ({ ...g, endedAt: NOW - 1 }))
    const simultaneous = trend().map((g) => ({ ...g, endedAt: NOW - HOUR }))
    for (const rows of [overlapping, simultaneous]) {
      const model = learnDraft(rows, NOW)
      expect(Object.values(model.checks).map((check) => check.tested)).toEqual([0, 0, 0])
    }
    const unfinished = trend().map((g) => ({ ...g, endedAt: NOW + 1 }))
    expect(learnDraft(unfinished, NOW).games).toBe(0)
  })

  it('does not transfer an approved update to a new champion, enemy, matchup or confidence bucket', () => {
    const games = trend(72).map((g, i) =>
      i < 68
        ? g
        : {
            ...g,
            own: 84,
            opponent: 64,
            won: true,
            guess: { championId: 64, source: 'mixed' as const, probability: 0.22 }
          }
    )
    const model = learnDraft(games, NOW)
    expect(Object.values(model.checks).map((check) => check.status)).toEqual([
      'active',
      'active',
      'active'
    ])
    expect(model.pick(84, 64)).toBe(0)
    expect(Math.abs(model.ban(64))).toBe(0)
    expect(model.opponent(games.at(-1)!.guess!)).toBe(0)
    const only = learnDraft(
      games.map((g) => ({ ...g, own: 238 })),
      NOW
    )
    expect(only.pick(238, 4)).toBeGreaterThan(0)
    expect(only.pick(238, 64)).toBe(0)
  })

  it('never increases a personal pick score into a repeatedly bad matchup based on general form alone', () => {
    const results = '01110010001011100011001000101010011010100011101000'
    const games = trend(50).map((g, i) => ({
      ...g,
      own: i % 2 ? 103 : 238,
      opponent: i % 2 ? (i % 4 === 1 ? 142 : 4) : i % 8 === 0 ? 4 : 142,
      won: results[i] === '1'
    }))
    const model = learnDraft(games, NOW)
    expect(model.matchup(238, 4)).toMatchObject({ games: 7, wins: 0 })
    expect(model.pick(238, 142)).toBeGreaterThan(0)
    expect(model.pick(238, 4)).toBeLessThanOrEqual(0)
  })

  it('does not boost a ban learned on other champions when the hovered pick has held up well', () => {
    const games = trend(50).map((g, i) => ({
      ...g,
      own: i % 2 ? 238 : 103,
      opponent: i % 2 && i >= 16 ? 4 : 142,
      won: i % 2 ? i < 16 || i % 10 !== 1 : i % 10 === 0
    }))
    const model = learnDraft(games, NOW)
    expect(model.matchup(238, 142)).toMatchObject({ games: 8, wins: 8 })
    expect(model.ban(142)).toBeGreaterThan(0)
    expect(model.ban(142, 238)).toBe(0)
    expect(model.ban(142, 103)).toBeGreaterThan(0)
  })

  it('does not put even a hidden second lock in first place when confidence falls', () => {
    const model = learnDraft(
      trend(64).map((g) => ({
        ...g,
        guess: { championId: 777, source: 'mixed' as const, probability: 0.35 }
      })),
      NOW
    )
    const { game, session } = createDraftFixture(420)
    const context = getDraftContext(game, session)!
    context.enemies[0].lockedChampionId = 4
    context.enemies[1].lockedChampionId = 142
    const target: TargetPool = {
      source: 'mixed',
      players: [],
      champions: [
        { championId: 4, weight: 0.17 },
        { championId: 142, weight: 0.099 }
      ],
      unknownRole: false
    }
    const next = calibrateOpponent(context, target, model)
    expect(next.originalProbability).toBe(0.17)
    expect(next.champions[0].championId).toBe(4)
    expect(next.champions[0].weight).toBeGreaterThan(next.champions[1].weight)
    expect(next.champions[0].weight).toBeLessThan(0.17)
  })
  it('never uses simultaneous, stale, or future results as test data', () => {
    const rows = trend().map((g) => ({ ...g, created: NOW - HOUR, endedAt: NOW - 1 }))
    for (const group of [
      rows,
      trend(10),
      trend().map((g) => ({
        ...g,
        created: g.created - 50 * 24 * HOUR,
        endedAt: g.endedAt - 50 * 24 * HOUR
      }))
    ]) {
      const model = learnDraft(group, NOW)
      expect(model.pick(238, 4)).toBe(0)
      expect(model.ban(142)).toBe(0)
      expect(model.opponent(rows[0].guess!)).toBe(0)
    }
    expect(learnDraft(trend(), NOW - 60 * HOUR).games).toBe(0)
    expect(learnDraft(trend(), NOW).checks).toEqual(learnDraft(trend().reverse(), NOW).checks)
  })

  it('backs off when recent outcomes reverse, keeping independent successful checks', () => {
    const games = trend(64)
    const supported = learnDraft(games, NOW)
    for (const check of Object.values(supported.checks)) {
      expect(check.status).toBe('active')
      expect(check.adjusted!).toBeLessThan(check.baseline!)
    }
    expect(supported.pick(238, 4)).toBeGreaterThan(0)
    expect(supported.pick(238, 4)).toBeLessThanOrEqual(0.012)
    expect(supported.pick(777, 4)).toBe(0)
    expect(supported.ban(142)).toBeGreaterThan(0)
    expect(supported.ban(142)).toBeLessThanOrEqual(0.12)
    expect(Math.abs(supported.ban(777))).toBe(0)
    const changed = learnDraft(
      games.map((row, i) => (i < 56 ? row : { ...row, won: !row.won })),
      NOW
    )
    expect(changed.checks.pick.status).toBe('paused')
    expect(changed.checks.ban.status).toBe('paused')
    expect(changed.pick(238, 4)).toBe(0)
    expect(changed.ban(142)).toBe(0)
    expect(changed.checks.opponent.status).toBe('active')
  })

  it('isolates one-trick practice from repeated specific matchups and discounts old performance', () => {
    const games = trend(64).map((g) => ({ ...g, own: 238 }))
    const supported = learnDraft(games, NOW)
    expect(supported.pick(238, 4)).toBeGreaterThan(0)
    expect(supported.pick(238, 142)).toBeLessThan(0)
    expect(supported.pick(238, 777)).toBe(0)
    const onlyWins = learnDraft(
      games.map((g) => ({ ...g, won: true, opponent: 4 })),
      NOW
    )
    expect(onlyWins.pick(238, 4)).toBe(0)
    expect(onlyWins.ban(4)).toBe(0)
  })

  it('does not promote an unranked champion, edit public numbers or introduce a banned pick', () => {
    const model = learnDraft(trend(), NOW)
    const target: TargetPool = {
      source: 'manual',
      players: [],
      champions: [{ championId: 4, weight: 1 }],
      unknownRole: false
    }
    const pool = [103, 238, 61].map((championId) => ({ championId, games: 10, wins: 5 }))
    const equal = { championId: 4, games: 300, wins: 150 }
    const tables = { 103: [equal], 238: [equal] }
    const old = rankPicks(pool, target, tables)
    const next = rankPicks(pool, target, tables, { learning: model })
    expect(old.map((p) => p.championId)).toEqual([103, 238, 61])
    expect(next.map((p) => p.championId)).toEqual([238, 103, 61])
    expect(next[2]).toMatchObject({ score: null, outlook: 'unknown' })
    expect(next[0].rows).toEqual(old[1].rows)
    expect(next[0].matchupScore).toEqual(old[1].matchupScore)
    expect(next[0].composition).toEqual(old[1].composition)
    const { game, session } = createDraftFixture(420)
    const context = getDraftContext(game, session)!
    const bans = () =>
      rankBlindBans(
        context,
        'middle',
        pool,
        createMatchupFixture([103, 238]),
        createMetaFixture(),
        new Set([142, 4, 103, 238]),
        new Set(),
        model
      )
    expect(bans().find((b) => b.championId === 142)?.personalShift).toBeGreaterThan(0)
    context.allyBanIntents.add(142)
    expect(bans().some((b) => [142, 103, 238].includes(b.championId))).toBe(false)
  })

  it.each([700, 710] as const)(
    'keeps team-mode bans grounded in the likely opponent in %i',
    (queue) => {
      const { game, session } = createDraftFixture(queue)
      const context = getDraftContext(game, session)!
      const enemy = context.enemies[2].puuid
      const history = readPlayerHistory(
        enemy,
        historyFixture(enemy, [142, 142, 142, 4, 4, 4], 'middle', NOW, queue),
        NOW,
        queue
      )
      const rank = (weight: number) =>
        rankBans(context, { [enemy]: history }, new Set([142, 4]), new Set(), [103], {
          learning: learnDraft(trend(), NOW),
          selfRole: 'middle',
          laneThreat: {
            opponents: [{ puuid: enemy, weight }],
            candidates: [{ championId: 103, games: 20, wins: 12 }],
            samples: createMatchupFixture([103])
          }
        })
      expect(rank(1).some((row) => row.personalShift)).toBe(true)
      expect(rank(0).some((row) => row.personalShift)).toBe(false)
      context.allyIntents.add(142)
      expect(rank(1).some((row) => row.championId === 142)).toBe(false)
    }
  )

  it('keeps an uncertain lock uncertain, including missing mass, and honors explicit choices', () => {
    const { game, session } = createDraftFixture(420)
    const context = getDraftContext(game, session)!
    context.enemies[0].lockedChampionId = 4
    context.enemies[1].lockedChampionId = 142
    const target: TargetPool = {
      source: 'mixed',
      players: [],
      champions: [
        { championId: 4, weight: 0.58 },
        { championId: 142, weight: 0.26 }
      ],
      unknownRole: false
    }
    const model = learnDraft(trend(), NOW)
    const next = calibrateOpponent(context, target, model)
    expect(next.originalProbability).toBe(0.58)
    expect(next.champions[0].weight).toBeCloseTo(0.66)
    expect(next.champions.reduce((sum, row) => sum + row.weight, 0)).toBeLessThan(1)
    expect(guessLaneOpponent(context, next).settled).toBe(0)
    for (const source of ['manual', 'client', 'unresolved'] as const) {
      const fixed = { ...target, source }
      expect(calibrateOpponent(context, fixed, model)).toBe(fixed)
    }
    const settled = { ...target, champions: [{ championId: 4, weight: 0.96 }] }
    expect(calibrateOpponent(context, settled, model)).toBe(settled)
  })
})
