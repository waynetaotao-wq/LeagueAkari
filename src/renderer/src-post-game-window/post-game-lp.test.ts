import { type RankLogEntryDto, toAbsoluteLp } from '@shared/shards/rank-log'
import { describe, expect, it } from 'vitest'

import { POST_GAME_LP_PENDING_MAX_MS, buildPostGameLp, postGameLpQueue } from './post-game-lp'

const HOUR = 3_600_000
/** 2026-12-01 20:00 UTC; with a zero offset the rank log day started at 05:00. */
const NOW = Date.UTC(2026, 11, 1, 20)
let nextId = 1

function entry(values: Partial<RankLogEntryDto>): RankLogEntryDto {
  const base: RankLogEntryDto = {
    id: nextId++,
    kind: 'game',
    queueType: 'RANKED_SOLO_5x5',
    occurredAt: NOW - HOUR,
    observedAt: null,
    gameId: null,
    gameCreation: null,
    gameDuration: null,
    championId: null,
    position: null,
    win: null,
    remake: null,
    kills: null,
    deaths: null,
    assists: null,
    cs: null,
    games: null,
    lpDelta: null,
    tier: null,
    division: null,
    leaguePoints: null,
    absoluteLp: null,
    provisional: null,
    wins: null,
    losses: null,
    ...values
  }
  return base
}

/** A row that carries a rank reading taken when the entry happened. */
function reading(
  tier: string,
  division: string,
  leaguePoints: number,
  values: Partial<RankLogEntryDto> = {}
) {
  const occurredAt = values.occurredAt ?? NOW - HOUR
  return entry({
    tier,
    division,
    leaguePoints,
    absoluteLp: toAbsoluteLp(tier, division, leaguePoints),
    provisional: false,
    observedAt: occurredAt + 5_000,
    occurredAt,
    ...values
  })
}

const start = () =>
  reading('GOLD', 'II', 40, { kind: 'baseline', occurredAt: NOW - 30 * HOUR, wins: 10, losses: 8 })

const line = (entries: RankLogEntryDto[], gameId = 501, shownFor = 4_000) =>
  buildPostGameLp(entries, {
    gameId,
    queueType: 'RANKED_SOLO_5x5',
    now: NOW,
    shownSince: NOW - shownFor,
    timezoneOffsetMinutes: 0
  })

describe('post-game LP line', () => {
  it('exists only for the two ranked Rift queues', () => {
    expect(postGameLpQueue(420)).toBe('RANKED_SOLO_5x5')
    expect(postGameLpQueue(440)).toBe('RANKED_FLEX_SR')
    for (const queueId of [400, 430, 450, 490, 870, 1700, 0, null, undefined]) {
      expect(postGameLpQueue(queueId)).toBeNull()
    }
  })

  it('waits quietly while the rank log has no reading for the game, then gives up', () => {
    // 还没有这一局、或只有从战绩补录的一行（没有段位读数）：都还在结算。
    expect(line([start()])).toEqual({ state: 'pending' })
    expect(line([start(), entry({ gameId: 501, win: true, championId: 238 })])).toEqual({
      state: 'pending'
    })
    expect(line([start()], 501, POST_GAME_LP_PENDING_MAX_MS)).toEqual({ state: 'pending' })
    expect(line([start()], 501, POST_GAME_LP_PENDING_MAX_MS + 1)).toBeNull()
  })

  it('shows the gain, the rank after the game and today’s net once the log has them', () => {
    const entries = [
      start(),
      reading('GOLD', 'II', 61, { gameId: 501, win: true, lpDelta: 21, wins: 11, losses: 8 })
    ]

    expect(line(entries)).toEqual({
      state: 'known',
      lpDelta: 21,
      tier: 'GOLD',
      division: 'II',
      leaguePoints: 61,
      isApex: false,
      provisional: false,
      move: null,
      todayNet: 21,
      streak: null
    })
  })

  it('adds up today and names the streak the game ended on', () => {
    const entries = [
      start(),
      reading('GOLD', 'II', 62, {
        gameId: 498,
        win: true,
        lpDelta: 22,
        // 昨天（凌晨 5 点之前）的一局不算今天。
        occurredAt: NOW - 17 * HOUR
      }),
      reading('GOLD', 'II', 43, {
        gameId: 499,
        win: false,
        lpDelta: -19,
        occurredAt: NOW - 3 * HOUR
      }),
      reading('GOLD', 'II', 25, {
        gameId: 500,
        win: false,
        lpDelta: -18,
        occurredAt: NOW - 2 * HOUR
      }),
      reading('GOLD', 'II', 5, { gameId: 501, win: false, lpDelta: -20 })
    ]

    expect(line(entries)).toMatchObject({
      state: 'known',
      lpDelta: -20,
      leaguePoints: 5,
      move: null,
      todayNet: -57,
      streak: { win: false, length: 3 }
    })
  })

  it.each([
    ['a promotion to the next division', ['GOLD', 'II', 92], ['GOLD', 'I', 14], 22, 'promoted'],
    ['a promotion to the next tier', ['GOLD', 'I', 90], ['PLATINUM', 'IV', 11], 21, 'promoted'],
    ['a demotion', ['GOLD', 'I', 0], ['GOLD', 'II', 75], -25, 'demoted'],
    ['the step into Master', ['DIAMOND', 'I', 95], ['MASTER', 'I', 12], 17, 'promoted'],
    ['a climb inside Master', ['MASTER', 'I', 40], ['MASTER', 'I', 61], 21, null]
  ] as const)('marks %s', (_, before, after, lpDelta, move) => {
    const entries = [
      reading(before[0], before[1], before[2], { kind: 'baseline', occurredAt: NOW - 5 * HOUR }),
      reading(after[0], after[1], after[2], { gameId: 501, win: lpDelta > 0, lpDelta })
    ]

    expect(line(entries)).toMatchObject({
      state: 'known',
      tier: after[0],
      lpDelta,
      move,
      isApex: after[0] === 'MASTER'
    })
  })

  it('shows placements as a rank without points or promotion', () => {
    const entries = [
      reading('', '', 0, {
        kind: 'baseline',
        provisional: true,
        absoluteLp: null,
        occurredAt: NOW - 5 * HOUR
      }),
      reading('SILVER', 'I', 0, { gameId: 501, win: true, provisional: true, absoluteLp: null })
    ]

    expect(line(entries)).toMatchObject({
      state: 'known',
      lpDelta: null,
      provisional: true,
      move: null,
      todayNet: null
    })
  })

  it('shows nothing for a remake', () => {
    expect(line([start(), entry({ gameId: 501, win: false, remake: true })])).toBeNull()
  })

  it('does not take a reading of the other queue or of another game for this one', () => {
    const entries = [
      start(),
      reading('SILVER', 'I', 30, {
        gameId: 501,
        queueType: 'RANKED_FLEX_SR',
        win: true,
        lpDelta: 20
      }),
      reading('GOLD', 'II', 61, { gameId: 777, win: true, lpDelta: 21 }),
      // 没认出是哪一局的变化：不能当成这一局的。
      reading('GOLD', 'II', 80, { gameId: null, win: true, lpDelta: 19 })
    ]

    expect(line(entries)).toEqual({ state: 'pending' })
  })
})
