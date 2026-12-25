import type { ReviewMatch } from '@renderer-shared/components/review-studio/types'
import { describe, expect, it } from 'vitest'

import { pickPostGameBaseline } from './post-game-baseline'

const DAY = 86_400_000
const BASE = Date.UTC(2026, 10, 1)

/** An archived game of the same player; only what the baseline reads is filled in. Made-up numbers. */
function match(
  gameId: number,
  metrics: Record<string, number | null>,
  meta: Partial<ReviewMatch['meta']> = {}
): ReviewMatch {
  return {
    meta: {
      gameId,
      sgpServerId: 'FIXTURE',
      puuid: 'fixture-me',
      gameCreation: BASE + gameId * DAY,
      gameDuration: 1680,
      queueId: 420,
      patch: '16.24',
      championId: 238,
      position: 'MIDDLE',
      participantId: 3,
      teamId: 100,
      opponentId: 8,
      opponentChampionId: 100 + (gameId % 7),
      win: gameId % 2 === 0,
      ...meta
    },
    digest: {
      metrics,
      coreItems: [],
      bootsItemId: null,
      keystone: null,
      summonerSpells: [],
      skillPriority: null,
      challenges: null,
      runes: null
    }
  } as unknown as ReviewMatch
}

/** `count` earlier games whose numbers move a little around the given centre. */
const earlier = (
  count: number,
  metrics: Record<string, number>,
  meta: Partial<ReviewMatch['meta']> = {}
) =>
  Array.from({ length: count }, (_, index) =>
    match(
      index + 1,
      Object.fromEntries(
        Object.entries(metrics).map(([key, value]) => [key, value + (index % 5) - 2])
      ),
      meta
    )
  )

const game = (metrics: Record<string, number | null>, meta: Partial<ReviewMatch['meta']> = {}) =>
  match(900, metrics, meta)

describe('post-game baseline sentence', () => {
  it('says nothing without five earlier games on the same champion and position', () => {
    const usual = { cs10: 80, deaths: 5 }
    expect(pickPostGameBaseline(game({ cs10: 60, deaths: 5 }), earlier(4, usual))).toBeNull()
    // 同位置但都是别的英雄：复盘台会退到「同位置」的基线，弹窗不拿它说话。
    expect(
      pickPostGameBaseline(game({ cs10: 60, deaths: 5 }), earlier(12, usual, { championId: 103 }))
    ).toBeNull()
    expect(pickPostGameBaseline(match(900, {}), [])).toBeNull()
  })

  it('names the metric furthest from the usual, as plain numbers below ten games', () => {
    const sentence = pickPostGameBaseline(
      game({ cs10: 62, deaths: 6, goldPerMinute: 401 }),
      earlier(5, { cs10: 80, deaths: 5, goldPerMinute: 400 })
    )

    expect(sentence).toEqual({
      key: 'cs10',
      unit: 'count',
      value: 62,
      usual: 80,
      difference: -18,
      extreme: false,
      // 不足 10 局：只说数字，不判好坏。
      tone: 'neutral',
      scope: 'champion',
      samples: 5
    })
  })

  it('judges better or worse from ten games and by the direction of the metric', () => {
    const usual = earlier(12, { cs10: 80, deaths: 5 })
    expect(pickPostGameBaseline(game({ cs10: 62, deaths: 5 }), usual)).toMatchObject({
      key: 'cs10',
      tone: 'worse',
      extreme: false
    })
    // 死亡越少越好。
    expect(pickPostGameBaseline(game({ cs10: 80, deaths: 0 }), usual)).toMatchObject({
      key: 'deaths',
      usual: 4.5,
      difference: -4.5,
      tone: 'better'
    })
  })

  it('calls a difference clear only from twenty games', () => {
    const numbers = { cs10: 80, deaths: 5 }
    expect(pickPostGameBaseline(game({ cs10: 55, deaths: 5 }), earlier(19, numbers))).toMatchObject(
      {
        key: 'cs10',
        extreme: false,
        samples: 19
      }
    )
    expect(pickPostGameBaseline(game({ cs10: 55, deaths: 5 }), earlier(20, numbers))).toMatchObject(
      {
        key: 'cs10',
        extreme: true,
        tone: 'worse',
        samples: 20
      }
    )
  })

  it('prefers a clear difference over a larger one that is not', () => {
    // 补刀 20 局都有数字，对位经济差只有 6 局有。
    const archive = earlier(20, { cs10: 80 }).map((entry, index) =>
      index < 6
        ? match(
            entry.meta.gameId,
            { ...entry.digest!.metrics, goldDiff10: 100 + index },
            entry.meta
          )
        : entry
    )

    expect(pickPostGameBaseline(game({ cs10: 70, goldDiff10: -2400 }), archive)).toMatchObject({
      key: 'cs10',
      extreme: true
    })
  })

  it('narrows to the same matchup when that has five games', () => {
    const archive = [
      ...earlier(5, { cs10: 70 }, { opponentChampionId: 103 }),
      ...earlier(8, { cs10: 90 }).map((entry) =>
        match(entry.meta.gameId + 50, entry.digest!.metrics, { opponentChampionId: 55 })
      )
    ]

    expect(
      pickPostGameBaseline(game({ cs10: 60 }, { opponentChampionId: 103 }), archive)
    ).toMatchObject({ key: 'cs10', usual: 70, scope: 'matchup', samples: 5 })
  })

  it('says nothing when the game sits inside the usual range', () => {
    expect(
      pickPostGameBaseline(game({ cs10: 80, deaths: 5 }), earlier(12, { cs10: 80, deaths: 5 }))
    ).toBeNull()
  })

  it('ignores metrics the popup does not talk about and games played later', () => {
    const archive = [
      ...earlier(8, { cs10: 80, summoner1Casts: 4, level6Lead: 1000 }),
      // 本局之后才打的对局不算「平时」。
      match(950, { cs10: 10, summoner1Casts: 4, level6Lead: 1000 })
    ]

    expect(
      pickPostGameBaseline(game({ cs10: 80, summoner1Casts: 40, level6Lead: -90_000 }), archive)
    ).toBeNull()
  })
})
