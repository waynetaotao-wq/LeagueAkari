import { describe, expect, it } from 'vitest'

import {
  type RankLpNotification,
  type RankLpReading,
  compareRankLpNotification,
  rankLpNotificationConfirms,
  readRankLpNotification
} from './lp-notification'

/** The field list the real client sent, with made-up values. */
const payload = (values: Record<string, unknown> = {}) => ({
  afkLpPenaltyAmount: 0,
  afkLpPenaltyLevel: 0,
  canDemoteFromTier: true,
  changeReason: 'WIN',
  consolationLpUsed: 0,
  displayType: 'TOAST',
  division: 'II',
  eligibleForPromoHelper: false,
  gameId: 7001,
  id: 1,
  leaguePointDeltaBreakdown: {},
  leaguePoints: 61,
  leaguePointsDelta: 21,
  losses: 8,
  lpBonusAppliedReason: '',
  miniseriesProgress: '',
  miniseriesWins: 0,
  msgId: 'message',
  notifyReason: 'LEAGUE_POINTS_UPDATE',
  numberOfPromotions: 0,
  promoSeriesForRanksEnabled: false,
  provisionalGamesRemaining: 0,
  queueType: 'RANKED_SOLO_5x5',
  ratedRating: 0,
  ratedRatingDelta: 0,
  ratedTier: 'NONE',
  rewardEarnedDescription: '',
  rewardEarnedId: '',
  rewardEarnedTier: '',
  rewardEarnedTitle: '',
  rewardEarnedType: '',
  rewardOverrideImagePath: '',
  tier: 'gold',
  timeUntilInactivityStatusChanges: 0,
  wasAfkOrLeaver: false,
  winStreak: 1,
  wins: 11,
  ...values
})

const notification = (values: Partial<RankLpNotification> = {}): RankLpNotification => ({
  gameId: 7001,
  queueType: 'RANKED_SOLO_5x5',
  lpDelta: 21,
  tier: 'GOLD',
  division: 'II',
  leaguePoints: 61,
  wins: 11,
  losses: 8,
  provisional: false,
  ...values
})

const reading = (values: Partial<RankLpReading> = {}): RankLpReading => ({
  lpDelta: 21,
  tier: 'GOLD',
  division: 'II',
  leaguePoints: 61,
  wins: 11,
  losses: 8,
  provisional: false,
  ...values
})

describe('readRankLpNotification', () => {
  it('reads the game, the queue, the change and the rank after it', () => {
    expect(readRankLpNotification(payload())).toEqual({ ok: true, notification: notification() })
  })

  it('reads a loss in flex and marks placements', () => {
    expect(
      readRankLpNotification(
        payload({
          queueType: 'RANKED_FLEX_SR',
          leaguePointsDelta: -18,
          provisionalGamesRemaining: 3
        })
      )
    ).toMatchObject({
      ok: true,
      notification: { queueType: 'RANKED_FLEX_SR', lpDelta: -18, provisional: true }
    })
  })

  it.each([
    ['null', null],
    ['undefined', undefined]
  ])('treats %s as the client clearing the notification', (_, data) => {
    expect(readRankLpNotification(data)).toEqual({ ok: false, reason: 'empty' })
  })

  it('keeps other ranked queues and changes without a game apart from broken data', () => {
    expect(readRankLpNotification(payload({ queueType: 'RANKED_TFT' }))).toEqual({
      ok: false,
      reason: 'other-queue'
    })
    expect(readRankLpNotification(payload({ gameId: 0 }))).toEqual({ ok: false, reason: 'no-game' })
  })

  it.each([
    ['a string', 'RANKED_SOLO_5x5'],
    ['a list', [payload()]],
    ['no queue', payload({ queueType: undefined })],
    ['a numeric queue', payload({ queueType: 420 })],
    ['no game id', payload({ gameId: undefined })],
    ['a game id as text', payload({ gameId: '7001' })],
    ['a negative game id', payload({ gameId: -7001 })],
    ['a fractional game id', payload({ gameId: 7001.5 })],
    ['a game id beyond safe integers', payload({ gameId: 2 ** 60 })],
    ['a change as text', payload({ leaguePointsDelta: '+21' })],
    ['a missing change', payload({ leaguePointsDelta: undefined })],
    ['a fractional change', payload({ leaguePointsDelta: 20.5 })],
    ['a change of NaN', payload({ leaguePointsDelta: Number.NaN })],
    ['an impossible change', payload({ leaguePointsDelta: 5000 })],
    ['negative points', payload({ leaguePoints: -1 })],
    ['points as null', payload({ leaguePoints: null })],
    ['a missing win counter', payload({ wins: undefined })],
    ['a negative loss counter', payload({ losses: -1 })],
    ['counters as text', payload({ wins: '11' })],
    ['a tier that is not a word', payload({ tier: 'GOLD II 61' })],
    ['a numeric tier', payload({ tier: 3 })],
    ['a division that is not a word', payload({ division: '2' })],
    ['a missing placement counter', payload({ provisionalGamesRemaining: undefined })]
  ])('rejects %s as a whole', (_, data) => {
    expect(readRankLpNotification(data)).toEqual({ ok: false, reason: 'malformed' })
  })
})

describe('compareRankLpNotification', () => {
  it('finds nothing when the change, the rank and the counters are equal', () => {
    expect(compareRankLpNotification(notification(), reading())).toEqual([])
    expect(rankLpNotificationConfirms(notification(), reading())).toBe(true)
  })

  it.each([
    ['a gain against a loss', { lpDelta: -21 }, 'sign'],
    ['one point', { lpDelta: 20 }, 'size:1-2'],
    ['four points', { lpDelta: 17 }, 'size:3-5'],
    ['nine points', { lpDelta: 30 }, 'size:6-10'],
    ['a change against none', { lpDelta: 0 }, 'size:11+'],
    ['another tier', { tier: 'PLATINUM' }, 'tier'],
    ['another division', { division: 'I' }, 'division'],
    ['other points after the game', { leaguePoints: 60 }, 'points'],
    ['other counters', { wins: 12 }, 'counters']
  ])('names the respect for %s and no value', (_, values, respect) => {
    const differences = compareRankLpNotification(notification(), reading(values))
    expect(differences).toEqual([respect])
    expect(rankLpNotificationConfirms(notification(), reading(values))).toBe(false)
  })

  it('reports only the coarsest difference of the rank', () => {
    expect(
      compareRankLpNotification(
        notification(),
        reading({ tier: 'SILVER', division: 'I', leaguePoints: 90 })
      )
    ).toEqual(['tier'])
  })

  it('lists several respects together', () => {
    expect(
      compareRankLpNotification(
        notification(),
        reading({ lpDelta: -19, tier: 'SILVER', losses: 9 })
      )
    ).toEqual(['sign', 'tier', 'counters'])
  })

  it('ignores the division above Diamond', () => {
    expect(
      compareRankLpNotification(
        notification({ tier: 'MASTER', division: 'NA', leaguePoints: 61 }),
        reading({ tier: 'MASTER', division: 'I' })
      )
    ).toEqual([])
  })

  it('compares only the counters during placements', () => {
    const placement = reading({ lpDelta: null, provisional: true, tier: '', leaguePoints: 0 })
    expect(compareRankLpNotification(notification({ provisional: true }), placement)).toEqual([])
    expect(rankLpNotificationConfirms(notification({ provisional: true }), placement)).toBe(true)
    expect(
      rankLpNotificationConfirms(notification({ provisional: true }), { ...placement, losses: 9 })
    ).toBe(false)
  })

  it('never confirms a reading that carries no counters', () => {
    const bare = reading({ wins: null, losses: null })
    expect(compareRankLpNotification(notification(), bare)).toEqual([])
    expect(rankLpNotificationConfirms(notification(), bare)).toBe(false)
  })

  it('never uses an unknown placement flag to waive verification of the win and loss counters', () => {
    const legacy = reading({ provisional: null, wins: 12 })
    expect(compareRankLpNotification(notification(), legacy)).toContain('counters')
    expect(rankLpNotificationConfirms(notification(), legacy)).toBe(false)
    expect(rankLpNotificationConfirms(notification(), reading({ provisional: null }))).toBe(false)
  })
})
