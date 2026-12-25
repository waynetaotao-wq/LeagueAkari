import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { describe, expect, it } from 'vitest'

import { historyFixture } from './fixtures'
import {
  DRAFT_HISTORY_QUEUES,
  type DraftQueueId,
  type DraftRole,
  combineMastery,
  masteryExperience,
  readOwnHistory,
  readPlayerHistory
} from './model'

const NOW = 1_800_000_000_000
const DAY = 86_400_000

/** Games of one made-up account: ids start at `firstId`, the newest is `ageInDays` old. */
function games(
  puuid: string,
  champions: number[],
  options: { firstId: number; ageInDays?: number; role?: DraftRole; queueId?: DraftQueueId }
): LcuOrSgpGameSummary[] {
  return historyFixture(
    puuid,
    champions,
    options.role ?? 'middle',
    NOW - (options.ageInDays ?? 0) * DAY,
    options.queueId ?? 420
  ).map((entry) =>
    entry.source === 'sgp'
      ? {
          ...entry,
          gameId: entry.gameId + options.firstId,
          data: {
            ...entry.data,
            json: { ...entry.data.json, gameId: entry.gameId + options.firstId }
          }
        }
      : entry
  )
}

const RANKED = DRAFT_HISTORY_QUEUES[420]

describe('the own pool over the user’s ticked accounts', () => {
  it('is the logged-in account’s own record when nothing is ticked', () => {
    const history = games('a', [...Array(6).fill(238), 103, 103], { firstId: 0 })
    expect(readOwnHistory([{ puuid: 'a', history }], NOW, RANKED)).toEqual(
      readPlayerHistory('a', history, NOW, RANKED)
    )
  })

  it('adds a ticked account’s games without pushing out what the logged-in account shows', () => {
    // An all-role account that was last played two months ago, and a one-trick played this week.
    const own = games('a', Array(50).fill(24), { firstId: 0, ageInDays: 60, role: 'top' })
    const other = games('b', Array(50).fill(238), { firstId: 1000 })
    const merged = readOwnHistory(
      [
        { puuid: 'a', history: own },
        { puuid: 'b', history: other }
      ],
      NOW,
      RANKED
    )
    expect(merged.games).toBe(100)
    expect(merged.linked).toEqual({ accounts: 1, games: 50, byAccount: [50] })
    expect(merged.byRole.top).toMatchObject([{ championId: 24, games: 50 }])
    expect(merged.byRole.middle).toMatchObject([{ championId: 238, games: 50 }])
    // Each game is weighed by its own age: this week's play counts for more.
    expect(merged.champions.map((champion) => champion.championId)).toEqual([238, 24])
    expect(merged.champions[0].recencyGames!).toBeGreaterThan(merged.champions[1].recencyGames! * 3)
  })

  it('holds a ticked account’s games to the same rules as the logged-in account’s', () => {
    const other = games('b', [61, 61, 61, 61], { firstId: 1000 })
    for (const [index, entry] of other.entries()) {
      if (entry.source !== 'sgp') continue
      // One too old, one remade, one of a queue that is not ranked play.
      if (index === 0) entry.data.json.gameCreation = NOW - 91 * DAY
      if (index === 1) entry.data.json.participants[0].gameEndedInEarlySurrender = true
      if (index === 2) entry.data.json.queueId = 450
    }
    const merged = readOwnHistory(
      [
        { puuid: 'a', history: games('a', [238, 238], { firstId: 0 }) },
        { puuid: 'b', history: other }
      ],
      NOW,
      RANKED
    )
    expect(merged.games).toBe(3)
    expect(merged.linked).toEqual({ accounts: 1, games: 1, byAccount: [1] })
  })

  it('counts a game both accounts list once, as the logged-in account’s', () => {
    const shared = games('a', [238, 238, 238], { firstId: 0 })
    const other = games('b', [61, 61, 61, 61], { firstId: 0 })
    const merged = readOwnHistory(
      [
        { puuid: 'a', history: shared },
        { puuid: 'b', history: other }
      ],
      NOW,
      RANKED
    )
    expect(merged.games).toBe(4)
    expect(merged.champions).toMatchObject([
      { championId: 238, games: 3 },
      { championId: 61, games: 1 }
    ])
    expect(merged.linked).toEqual({ accounts: 1, games: 1, byAccount: [1] })
  })

  it('names how many ticked accounts really contributed, and none for an empty one', () => {
    const merged = readOwnHistory(
      [
        { puuid: 'a', history: games('a', [238, 238], { firstId: 0 }) },
        { puuid: 'b', history: [] },
        { puuid: 'c' }
      ],
      NOW,
      RANKED
    )
    expect(merged).toMatchObject({
      games: 2,
      linked: { accounts: 0, games: 0, byAccount: [0, 0] }
    })
  })

  it('asks whether a team mode’s own record is thin of the person, not of each account', () => {
    const TEAM = DRAFT_HISTORY_QUEUES[710]
    const account = (puuid: string, firstId: number, modeGames: number, soloGames: number) => ({
      puuid,
      history: [
        ...games(puuid, Array(modeGames).fill(103), { firstId, queueId: 710 }),
        ...games(puuid, Array(soloGames).fill(24), {
          firstId: firstId + 500,
          queueId: 420,
          role: 'top'
        })
      ]
    })
    // 12 + 10 games of the mode itself: enough, so nobody's solo queue games fill in.
    const enough = readOwnHistory([account('a', 0, 12, 30), account('b', 2000, 10, 30)], NOW, TEAM)
    expect(enough.gamesByQueue).toEqual({ 710: 22 })
    // 12 + 5: thin, so both accounts' solo queue games join, at half a game each.
    const thin = readOwnHistory([account('a', 0, 12, 30), account('b', 2000, 5, 8)], NOW, TEAM)
    expect(thin.gamesByQueue).toEqual({ 710: 17, 420: 38 })
    expect(thin.roleEvidence).toMatchObject({ games: 36, roles: { middle: 17, top: 19 } })
    expect(thin.linked).toEqual({ accounts: 1, games: 13, byAccount: [13] })
  })
})

describe('champion mastery over the user’s ticked accounts', () => {
  it('adds the points up and takes the latest game on any account', () => {
    expect(
      combineMastery([
        {
          103: { championPoints: 40_000, lastPlayTime: NOW - 300 * DAY },
          4: { championPoints: 9_000, lastPlayTime: 0 }
        },
        undefined,
        {
          103: { championPoints: 25_000, lastPlayTime: NOW - 20 * DAY },
          61: { championPoints: 12_000, lastPlayTime: NOW }
        }
      ])
    ).toEqual({
      103: { championPoints: 65_000, lastPlayTime: NOW - 20 * DAY },
      4: { championPoints: 9_000, lastPlayTime: 0 },
      61: { championPoints: 12_000, lastPlayTime: NOW }
    })
  })

  it('knows nothing while no account has answered', () => {
    expect(combineMastery([null, undefined])).toBeNull()
    expect(combineMastery([{}])).toEqual({})
  })

  it('stays under the same cap as a single account', () => {
    const big = { championPoints: 400_000, lastPlayTime: NOW }
    const one = masteryExperience(big, 0, NOW)
    const both = masteryExperience(combineMastery([{ 238: big }, { 238: big }])![238], 0, NOW)
    // 400,000 points are already past the 300 older games that count.
    expect(both).toBe(one)
    // Below the cap two accounts' practice does add up.
    const small = { championPoints: 30_000, lastPlayTime: NOW }
    expect(
      masteryExperience(combineMastery([{ 238: small }, { 238: small }])![238], 0, NOW)
    ).toBeCloseTo(2 * masteryExperience(small, 0, NOW), 10)
  })
})
