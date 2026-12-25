import { AKARI_POSITION_WEIGHTS } from '@renderer-shared/components/match-card/utils/akari-score'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { describe, expect, it } from 'vitest'

import { POST_GAME_FIXTURE_PUUID, createPostGameSummary } from './post-game-fixtures'
import { buildPostGameView, withUniqueParticipantIds } from './post-game-view-model'

const build = (summary: LcuOrSgpGameSummary, puuid = POST_GAME_FIXTURE_PUUID) =>
  buildPostGameView(summary, puuid, AKARI_POSITION_WEIGHTS)

function viewOf(summary: LcuOrSgpGameSummary) {
  const result = build(summary)
  if (!result.ok) throw new Error(`no view: ${result.reason}`)
  return result.view
}

describe('post-game view', () => {
  it('shows the player, both teams with their own first, and a place for all ten', () => {
    const view = viewOf(createPostGameSummary())

    expect(view).toMatchObject({ gameId: 880_001, queueId: 420, mode: 'sr', source: 'sgp' })
    expect(view.remake).toBe(false)
    expect(view.unrated).toBe(false)
    expect(view.me).toMatchObject({
      isMe: true,
      isBot: false,
      championId: 238,
      name: 'Nightfall#TEST',
      kills: 11,
      deaths: 2,
      assists: 5,
      win: true
    })
    expect(view.teams.map((team) => [team.isMine, team.win, team.rows.length])).toEqual([
      [true, true, 5],
      [false, false, 5]
    ])
    expect(view.teams[0]).toMatchObject({ kills: 28, deaths: 20, assists: 40 })
    const rows = view.teams.flatMap((team) => team.rows)
    expect(rows.map((row) => row.rank).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10
    ])
    expect(rows.filter((row) => row.badge === 'MVP')).toHaveLength(1)
    // 每队按评分从高到低排。
    for (const team of view.teams) {
      expect(team.rows.map((row) => row.rank)).toEqual(
        team.rows.map((row) => row.rank).sort((a, b) => a - b)
      )
    }
  })

  it('reads the client’s own provisional data the same way', () => {
    const view = viewOf(createPostGameSummary({ source: 'lcu', win: false }))

    expect(view.source).toBe('lcu')
    expect(view.me).toMatchObject({ isMe: true, championId: 238, win: false, kills: 11 })
    expect(view.teams.flatMap((team) => team.rows)).toHaveLength(10)
    expect(view.me.rating).not.toBeNull()
  })

  // 人机局里五个电脑共用一个账号标识：以前它们的评分互相覆盖，名次全是同一个。
  it.each(['sgp', 'lcu'] as const)(
    'rates every bot of a bot game on its own numbers (%s)',
    (source) => {
      const view = viewOf(createPostGameSummary({ source, bots: true, queueId: 870 }))
      const rows = view.teams.flatMap((team) => team.rows)
      const bots = view.teams[1].rows

      expect(new Set(rows.map((row) => row.id)).size).toBe(10)
      expect(rows.map((row) => row.rank).sort((a, b) => a - b)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10
      ])
      expect(bots.every((row) => row.isBot && row.name === '')).toBe(true)
      expect(view.teams[0].rows.some((row) => row.isBot)).toBe(false)
      expect(new Set(bots.map((row) => row.rating)).size).toBe(5)
      expect(new Set(bots.map((row) => `${row.kills}/${row.deaths}/${row.assists}`)).size).toBe(5)

      // 和同一局全是真人时逐个相同：电脑没有因为共用标识而互相借数字。
      const humans = viewOf(createPostGameSummary({ source, queueId: 870 }))
      const byChampion = new Map(
        humans.teams.flatMap((team) => team.rows).map((row) => [row.championId, row])
      )
      for (const row of rows) {
        expect(row.rank).toBe(byChampion.get(row.championId)!.rank)
        expect(row.rating).toBeCloseTo(byChampion.get(row.championId)!.rating!, 6)
      }
    }
  )

  it('leaves a game of real players untouched and gives shared ids one key each', () => {
    const real = createPostGameSummary()
    expect(withUniqueParticipantIds(real)).toBe(real)

    const patched = withUniqueParticipantIds(createPostGameSummary({ bots: true }))
    if (patched.source !== 'sgp') throw new Error('unexpected source')
    const ids = patched.data.json.participants.map((participant) => participant.puuid)
    expect(new Set(ids).size).toBe(10)
    expect(ids.slice(0, 5)).toEqual([
      'fixture-1',
      'fixture-2',
      POST_GAME_FIXTURE_PUUID,
      'fixture-4',
      'fixture-5'
    ])
  })

  it('shows a remake without result, rating, place, tag or achievements', () => {
    const view = viewOf(createPostGameSummary({ remake: true }))

    expect(view.remake).toBe(true)
    expect(view.unrated).toBe(true)
    expect(view.duration).toBe(215)
    for (const row of [view.me, ...view.teams.flatMap((team) => team.rows)]) {
      expect(row).toMatchObject({ rating: null, rank: 0, badge: null, tag: null, achievements: [] })
    }
  })

  it.each([
    ['the arena, which has no two teams', createPostGameSummary({ gameMode: 'CHERRY' }), 'self'],
    ['a game the player is not in', createPostGameSummary(), 'stranger']
  ])('says why there is nothing to show for %s', (_, summary, who) => {
    const result = build(summary, who === 'self' ? POST_GAME_FIXTURE_PUUID : 'somebody-else')
    expect(result).toEqual({
      ok: false,
      reason: who === 'self' ? 'unsupported-mode' : 'not-in-game'
    })
  })

  it('never throws on data it cannot read', () => {
    expect(build({ gameId: 1, source: 'sgp', data: {} } as LcuOrSgpGameSummary)).toEqual({
      ok: false,
      reason: 'unreadable'
    })
  })
})
