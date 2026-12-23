import {
  compareGames,
  earlyComponents,
  groupPurchases,
  inGameBuild,
  matchupGames,
  milestones
} from '@renderer-shared/components/specialist-builds/build-view'
import type { SpecialistCatalogue, SpecialistGame } from '@shared/shards/specialist-builds'
import { describe, expect, it } from 'vitest'

import { selectOpponent, zedDraft } from './draft'

const queue = { gameMode: 'CLASSIC', mapId: 11 }
function session() {
  return {
    id: 'draft',
    gameId: 7,
    localPlayerCellId: 2,
    isSpectating: false,
    myTeam: [{ championId: 238, cellId: 2, assignedPosition: 'middle', championPickIntent: 238 }],
    theirTeam: [
      { championId: 41, cellId: 6, assignedPosition: '' },
      { championId: 105, cellId: 8, assignedPosition: '' }
    ],
    actions: [
      [
        { type: 'pick', actorCellId: 2, championId: 238, completed: true, isInProgress: false },
        { type: 'pick', actorCellId: 6, championId: 41, completed: true, isInProgress: false },
        { type: 'pick', actorCellId: 8, championId: 105, completed: false, isInProgress: true }
      ]
    ]
  }
}

describe('mid Zed champ select', () => {
  it('uses the actual seat after trades, accepts own active hover, and stays out of other modes and lanes', () => {
    const s = session()
    expect(zedDraft('ChampSelect', s, queue)).toBeTruthy()
    expect(zedDraft('GameStart', s, queue)).toBeNull()
    expect(zedDraft('ChampSelect', s, { gameMode: 'KIWI', mapId: 12 })).toBeNull()
    expect(zedDraft('ChampSelect', { ...s, isSpectating: true }, queue)).toBeNull()
    s.myTeam[0].assignedPosition = 'top'
    expect(zedDraft('ChampSelect', s, queue)).toBeNull()
    s.myTeam[0].assignedPosition = 'middle'
    s.myTeam[0].championId = 13
    expect(zedDraft('ChampSelect', s, queue)).toBeNull()
    s.myTeam[0].championId = 0
    expect(zedDraft('ChampSelect', s, queue)).toBeNull()
    s.actions[0][0].completed = false
    s.actions[0][0].isInProgress = true
    expect(zedDraft('ChampSelect', s, queue)?.ids).toEqual([41])
  })

  it('waits for an assigned mid seat and excludes known other lanes from role-based predictions', () => {
    const s = session()
    const rates = { 41: { middle: 0.95, top: 0.05 }, 105: { middle: 0.7, top: 0.3 } }
    const observed = {
      key: zedDraft('ChampSelect', s, queue)!.key,
      lane: 'middle',
      target: { championId: 41, source: 'automatic' as const, probability: 0.92 },
      priors: rates
    }
    const current = () => zedDraft('ChampSelect', s, queue, observed)!
    s.theirTeam[1].assignedPosition = 'middle'
    expect(selectOpponent(current(), 0, rates)).toBeNull()
    expect(selectOpponent(current(), 41, null)).toEqual({ id: 41, reason: 'preview' })
    s.actions[0][2].completed = true
    expect(selectOpponent(current(), 0, null)).toEqual({ id: 105, reason: 'assigned' })
    s.theirTeam[0].assignedPosition = 'middle'
    expect(selectOpponent(current(), 0, rates)).toBeNull()
    s.theirTeam[1].assignedPosition = ''
    s.theirTeam[0].assignedPosition = 'top'
    expect(selectOpponent(current(), 0, null)).toEqual({ id: 105, reason: 'predicted' })
  })

  it('ignores enemy hovers, tracks stronger candidates, scopes overrides to the current session and restores the panel target after preview', () => {
    const s = session()
    const priors = { 41: { middle: 0.4, top: 0.6 }, 105: { middle: 0.99, top: 0.01 } }
    const current = () => zedDraft('ChampSelect', s, queue)!
    expect(selectOpponent(current(), 105, priors)).toEqual({ id: 41, reason: 'predicted' })
    expect(selectOpponent(current(), 0, {})).toBeNull()
    s.actions[0][2].completed = true
    expect(selectOpponent(current(), 0, priors)).toEqual({ id: 105, reason: 'predicted' })
    s.theirTeam[0].assignedPosition = 'middle'
    expect(selectOpponent(current(), 0, priors)).toEqual({ id: 41, reason: 'assigned' })
    const observed = {
      key: current().key,
      lane: 'middle',
      target: { championId: 105, source: 'manual' as const, probability: null },
      priors: null
    }
    const shared = () => zedDraft('ChampSelect', s, queue, observed)!
    expect(selectOpponent(shared(), 41, null)).toEqual({ id: 41, reason: 'preview' })
    expect(selectOpponent(shared(), 0, null)).toEqual({ id: 105, reason: 'manual' })
    s.gameId = 8
    expect(selectOpponent(shared(), 0, null)).toEqual({ id: 41, reason: 'assigned' })
    s.theirTeam[0].championId = 0
    expect(selectOpponent(shared(), 41, null)).toBeNull()
  })
})

const game: SpecialistGame = {
  startedAt: 1700000000,
  duration: 2100,
  won: false,
  side: 'RED',
  opponentId: 13,
  patch: '16.24',
  source: 'both',
  kills: 12,
  deaths: 3,
  assists: 2,
  spells: [12, 4],
  primaryStyle: 8300,
  secondaryStyle: 8000,
  keystone: 8369,
  runes: { primary: [8369, 8321, 8313, 8347], secondary: [9105, 8017], shards: [5008, 5008, 5011] },
  purchases: [
    { minute: 1, itemId: 1054, action: 'buy' },
    { minute: 5, itemId: 1036, action: 'buy' },
    { minute: 5, itemId: 1036, action: 'buy' },
    { minute: 9, itemId: 6699, action: 'buy' },
    { minute: 11, itemId: 3158, action: 'buy' },
    { minute: 25, itemId: 6699, action: 'sell' },
    { minute: 25, itemId: 6676, action: 'buy' }
  ],
  skills: [1, 2, 3],
  finalItems: [3171, 6676]
}

describe('matchup card', () => {
  it('keeps the chosen game through a rounded timestamp correction and never borrows another matchup', () => {
    const older = { ...game, startedAt: game.startedAt - 5000 }
    const other = { ...older, opponentId: 105, startedAt: game.startedAt + 6000 }
    const games = [other, older, game]
    expect(inGameBuild(games, 13, older.startedAt + 1)).toMatchObject({
      featured: older,
      selected: true
    })
    expect(inGameBuild(games, 13, other.startedAt)).toMatchObject({
      featured: game,
      selected: false
    })
    expect(inGameBuild(games, 13, null, [game.startedAt]).featured).toBe(older)
    expect(inGameBuild(games, 84, null).featured).toBeNull()
    const summary = { ...game, purchases: null }
    const timeline = { ...older, runes: null }
    expect(inGameBuild([summary, timeline], 13, null).featured).toBe(timeline)
    expect(inGameBuild([summary, timeline], 13, game.startedAt).featured).toBe(summary)
  })
  it('preserves the latest incomplete row separately and counts only like-for-like samples with known first items', () => {
    const older = { ...game, startedAt: game.startedAt - 5000, patch: '16.23' }
    const other = { ...game, startedAt: game.startedAt + 5000, opponentId: 105 }
    const missing = { ...game, startedAt: game.startedAt + 2000, purchases: null }
    const same = { ...game, startedAt: game.startedAt - 1000 }
    const games = [older, other, game, same, missing]
    expect(matchupGames(games, 13)).toEqual({ rows: [missing, game, same, older], featured: game })
    expect(matchupGames(games, 84)).toEqual({ rows: [], featured: null })
    expect(compareGames(game, games, (id) => id === 6699)).toEqual({
      count: 3,
      keystones: 3,
      first: 6699,
      itemGames: 2,
      firstCount: 2
    })
  })

  it('keeps same-minute event order, separates sales and excludes automatic upgrades from purchases', () => {
    const catalogue: SpecialistCatalogue = {
      patch: '16.24.1',
      updatedAt: 1,
      champions: {},
      items: {},
      perks: {},
      spells: {},
      styles: {},
      largeItems: [6699, 6676],
      boots: [3158, 3171]
    }
    expect(
      groupPurchases(game.purchases)
        .at(-1)
        ?.entries.map((e) => e.action)
    ).toEqual(['sell', 'buy'])
    expect(groupPurchases(game.purchases)[1].entries.map((e) => e.itemId)).toEqual([1036, 1036])
    const path = milestones(game.purchases, catalogue, () => 0)
    expect(path.buys.map((p) => p.itemId)).toEqual([6699, 3158, 6676])
    expect(earlyComponents(game.purchases, path.changes[0]).map((p) => p.itemId)).toEqual([
      1036, 1036
    ])
    const boots = [1033, 1001, 3158, 2055].map((itemId) => ({
      itemId,
      minute: 6,
      action: 'buy' as const
    }))
    const sameMinute = milestones(boots, catalogue, () => 0)
    expect(earlyComponents(boots, sameMinute.changes[0]).map((p) => p.itemId)).toEqual([1033, 1001])
    expect(path.changes.slice(-2)).toEqual(game.purchases!.slice(-2))
    expect(path.sales).toEqual([{ minute: 25, itemId: 6699, action: 'sell' }])
    expect(milestones(null, catalogue, () => 0)).toEqual({ buys: [], sales: [], changes: [] })
  })
})
