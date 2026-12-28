import {
  compareGames,
  earlyComponents,
  groupPurchases,
  inGameBuild,
  matchupGames,
  milestones,
  newerSkipped
} from '@renderer-shared/components/specialist-builds/build-view'
import {
  type SpecialistCatalogue,
  type SpecialistGame,
  specialistFor
} from '@shared/shards/specialist-builds'
import { describe, expect, it } from 'vitest'

import { chosenByHand, describeCard, describeDraft, selectOpponent, specialistDraft } from './draft'

const queue = { gameMode: 'CLASSIC', mapId: 11 }
// Zed99, the first specialist, and one of those added with the registry: the card follows the
// same rules for every champion that has a specialist.
const SUBJECTS = [specialistFor(238)!, specialistFor(61)!]

describe.each(SUBJECTS)('champ select card of $label ($championId)', (specialist) => {
  const own = specialist.championId
  const another = SUBJECTS.find((entry) => entry !== specialist)!
  // How a log line names the champion and its fixed public account.
  const tag = `champion=${own} specialist="${specialist.label}"`
  function session() {
    return {
      id: 'draft',
      gameId: 7,
      localPlayerCellId: 2,
      isSpectating: false,
      myTeam: [{ championId: own, cellId: 2, assignedPosition: 'middle', championPickIntent: own }],
      theirTeam: [
        { championId: 41, cellId: 6, assignedPosition: '' },
        { championId: 105, cellId: 8, assignedPosition: '' }
      ],
      actions: [
        [
          { type: 'pick', actorCellId: 2, championId: own, completed: true, isInProgress: false },
          { type: 'pick', actorCellId: 6, championId: 41, completed: true, isInProgress: false },
          { type: 'pick', actorCellId: 8, championId: 105, completed: false, isInProgress: true }
        ]
      ]
    }
  }

  describe('in the mid lane', () => {
    it('uses the actual seat after trades, accepts own active hover, and stays out of other modes', () => {
      const s = session()
      expect(specialistDraft('ChampSelect', s, queue)).toMatchObject({
        championId: own,
        specialist,
        lane: 'middle',
        assumedLane: false
      })
      expect(specialistDraft('GameStart', s, queue)).toBeNull()
      expect(specialistDraft('ChampSelect', s, { gameMode: 'KIWI', mapId: 12 })).toBeNull()
      expect(specialistDraft('ChampSelect', { ...s, isSpectating: true }, queue)).toBeNull()
      // In another lane it is still my champion: the card follows that lane instead of hiding.
      for (const lane of ['top', 'jungle', 'bottom', 'utility']) {
        s.myTeam[0].assignedPosition = lane
        expect(specialistDraft('ChampSelect', s, queue)).toMatchObject({ lane, assumedLane: false })
      }
      s.myTeam[0].assignedPosition = 'middle'
      s.myTeam[0].championId = 13
      expect(specialistDraft('ChampSelect', s, queue)).toBeNull()
      s.myTeam[0].championId = 0
      expect(specialistDraft('ChampSelect', s, queue)).toBeNull()
      s.actions[0][0].completed = false
      s.actions[0][0].isInProgress = true
      expect(specialistDraft('ChampSelect', s, queue)?.ids).toEqual([41])
    })

    it('waits for an assigned mid seat and excludes known other lanes from role-based predictions', () => {
      const s = session()
      const rates = { 41: { middle: 0.95, top: 0.05 }, 105: { middle: 0.7, top: 0.3 } }
      const observed = {
        key: specialistDraft('ChampSelect', s, queue)!.key,
        lane: 'middle',
        target: { championId: 41, source: 'automatic' as const, probability: 0.92 },
        priors: rates
      }
      const current = () => specialistDraft('ChampSelect', s, queue, observed)!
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
      const current = () => specialistDraft('ChampSelect', s, queue)!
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
      const shared = () => specialistDraft('ChampSelect', s, queue, observed)!
      expect(selectOpponent(shared(), 41, null)).toEqual({ id: 41, reason: 'preview' })
      expect(selectOpponent(shared(), 0, null)).toEqual({ id: 105, reason: 'manual' })
      s.gameId = 8
      expect(selectOpponent(shared(), 0, null)).toEqual({ id: 41, reason: 'assigned' })
      s.theirTeam[0].championId = 0
      expect(selectOpponent(shared(), 41, null)).toBeNull()
    })
  })

  // Darius 122 (top), Lee Sin 64 (jungle), Ahri 103 (mid), Jinx 222 (bottom), Thresh 412 (support).
  const lanePriors = {
    122: { top: 0.96, jungle: 0.04 },
    64: { jungle: 0.97, top: 0.03 },
    103: { middle: 0.98, bottom: 0.02 },
    222: { bottom: 0.99, middle: 0.01 },
    412: { utility: 0.99 }
  }
  function laneSession(myLane: string, enemyLanes: string[] = ['', '', '', '', '']) {
    const enemies = [122, 64, 103, 222, 412]
    return {
      id: 'draft',
      gameId: 7,
      localPlayerCellId: 2,
      isSpectating: false,
      myTeam: [{ championId: own, cellId: 2, assignedPosition: myLane, championPickIntent: 0 }],
      theirTeam: enemies.map((championId, i) => ({
        championId,
        cellId: 5 + i,
        assignedPosition: enemyLanes[i]
      })),
      actions: [
        [2, 5, 6, 7, 8, 9].map((actorCellId, i) => ({
          type: 'pick',
          actorCellId,
          championId: i ? enemies[i - 1] : own,
          completed: true,
          isInProgress: false
        }))
      ]
    }
  }

  describe('in any lane', () => {
    it('takes the one enemy seat the client places in my lane, and waits while that seat only hovers', () => {
      const s = laneSession('top', ['top', 'jungle', 'middle', 'bottom', 'utility'])
      const current = () => specialistDraft('ChampSelect', s, queue)!
      expect(selectOpponent(current(), 0, null)).toEqual({ id: 122, reason: 'assigned' })
      // The enemy mid is locked and would be the answer in a mid game: never for a top laner.
      expect(current().eligible).toEqual([])
      s.actions[0][1].completed = false
      s.actions[0][1].isInProgress = true
      expect(current()).toMatchObject({ pendingLane: true, assigned: null })
      expect(selectOpponent(current(), 0, lanePriors)).toBeNull()
      // Two seats claiming my lane prove nothing either.
      s.actions[0][1].completed = true
      s.theirTeam[2].assignedPosition = 'top'
      expect(selectOpponent(current(), 0, lanePriors)).toBeNull()
      expect(current().pendingLane).toBe(false)
    })

    it.each([
      ['top', 122],
      ['jungle', 64],
      ['middle', 103],
      ['bottom', 222],
      ['utility', 412]
    ] as const)(
      'predicts the enemy of my own lane (%s) from the role statistics',
      (lane, enemy) => {
        const s = laneSession(lane)
        const draft = specialistDraft('ChampSelect', s, queue)!
        expect(draft.eligible).toEqual([122, 64, 103, 222, 412])
        expect(selectOpponent(draft, 0, lanePriors)).toEqual({ id: enemy, reason: 'predicted' })
      }
    )

    it('leaves enemies the client places in another lane out of the prediction', () => {
      // No seat carries top. The likeliest top laner is assigned jungle, so it cannot be mine.
      const s = laneSession('top', ['jungle', '', 'middle', '', ''])
      const draft = specialistDraft('ChampSelect', s, queue)!
      expect(draft.eligible).toEqual([64, 222, 412])
      expect(selectOpponent(draft, 0, lanePriors)).toBeNull()
      expect(selectOpponent(draft, 0, { ...lanePriors, 64: { top: 0.6, jungle: 0.4 } })).toEqual({
        id: 64,
        reason: 'predicted'
      })
    })

    it('keeps a manual target from the panel and the card preview working outside mid', () => {
      const s = laneSession('top', ['top', 'jungle', 'middle', 'bottom', 'utility'])
      const key = specialistDraft('ChampSelect', s, queue)!.key
      const observed = {
        key,
        lane: 'top',
        target: { championId: 103, source: 'manual' as const, probability: null },
        priors: lanePriors
      }
      const shared = () => specialistDraft('ChampSelect', s, queue, observed)!
      expect(selectOpponent(shared(), 0, null)).toEqual({ id: 103, reason: 'manual' })
      expect(selectOpponent(shared(), 222, null)).toEqual({ id: 222, reason: 'preview' })
      expect(selectOpponent(shared(), 0, null)).toEqual({ id: 103, reason: 'manual' })
      // The manual target belonged to another game.
      s.gameId = 8
      expect(selectOpponent(shared(), 0, null)).toEqual({ id: 122, reason: 'assigned' })
    })

    it('follows a lane switch made in the matchup panel instead of the seat the client assigned', () => {
      const s = laneSession('top', ['top', 'jungle', 'middle', 'bottom', 'utility'])
      const key = specialistDraft('ChampSelect', s, queue)!.key
      const panel = (lane: string) => ({ key, lane, target: null, priors: lanePriors })
      const follow = (lane: string) => specialistDraft('ChampSelect', s, queue, panel(lane))!
      expect(follow('middle')).toMatchObject({ lane: 'middle', assumedLane: false })
      expect(selectOpponent(follow('middle'), 0, null)).toEqual({ id: 103, reason: 'assigned' })
      expect(selectOpponent(follow('top'), 0, null)).toEqual({ id: 122, reason: 'assigned' })
      // An observation left over from another draft says nothing about this one.
      const stale = { ...panel('middle'), key: 'another-draft|1' }
      expect(specialistDraft('ChampSelect', s, queue, stale)!.lane).toBe('top')
    })

    it('still shows the card with no lane at all, guessing mid and saying it is a guess', () => {
      const s = laneSession('')
      const draft = specialistDraft('ChampSelect', s, queue)!
      expect(draft).toMatchObject({ lane: 'middle', assumedLane: true })
      expect(selectOpponent(draft, 0, lanePriors)).toEqual({ id: 103, reason: 'predicted' })
      expect(selectOpponent(draft, 0, null)).toBeNull()
      // Even a seat the client calls mid is only a guess while my own lane is unknown.
      s.theirTeam[2].assignedPosition = 'middle'
      expect(selectOpponent(specialistDraft('ChampSelect', s, queue)!, 0, null)).toEqual({
        id: 103,
        reason: 'predicted'
      })
      // Choosing a lane in the panel ends the guessing.
      const observed = { key: draft.key, lane: 'bottom', target: null, priors: lanePriors }
      expect(specialistDraft('ChampSelect', s, queue, observed)).toMatchObject({
        lane: 'bottom',
        assumedLane: false
      })
    })

    it('describes the card for the log with numbers and the label of the public account only', () => {
      const s = laneSession('top', ['top', 'jungle', 'middle', 'bottom', 'utility'])
      const draft = specialistDraft('ChampSelect', s, queue)!
      const records = [{ lane: 'top' as const }, { lane: 'middle' as const }]
      expect(describeCard(draft, selectOpponent(draft, 0, null), records)).toBe(
        `Card: game=7 ${tag} lane=top opponent=122 reason=assigned records=2 sameLane=1`
      )
      s.actions[0][1].completed = false
      const waiting = specialistDraft('ChampSelect', s, queue)!
      expect(describeCard(waiting, null, [])).toBe(
        `Card: game=7 ${tag} lane=top opponent=none reason=pending records=0 sameLane=0`
      )
      const guess = specialistDraft('ChampSelect', laneSession(''), queue)!
      expect(describeCard(guess, null, [])).toContain(
        'lane=middle(assumed) opponent=none reason=none'
      )
      expect(describeCard(null, null, [])).toBe('')
    })

    it('tells a lane or an opponent the user set by hand in the panel from everything else that changes', () => {
      type Panel = { lane: string; target?: number; automatic?: number } | null
      // One reading of the champion select: my seat as the client names it, and the panel.
      const read = (seat: string, panel: Panel, gameId = 7) => {
        const s = { ...laneSession(seat), gameId }
        const key = specialistDraft('ChampSelect', s, queue)!.key
        const id = panel?.target ?? panel?.automatic
        const target = id
          ? {
              championId: id,
              source: panel?.target ? ('manual' as const) : ('automatic' as const),
              probability: panel?.target ? null : 0.9
            }
          : null
        return specialistDraft(
          'ChampSelect',
          s,
          queue,
          panel ? { key, lane: panel.lane, target, priors: lanePriors } : undefined
        )!
      }
      const nothing = { opponent: false, lane: false }
      const lane = { opponent: false, lane: true }
      const opponent = { opponent: true, lane: false }
      const top = { lane: 'top' }

      // The opponent: named, or changed to another one. Not cleared, and not an automatic target.
      expect(chosenByHand(read('top', top), read('top', { ...top, target: 122 }))).toEqual(opponent)
      expect(
        chosenByHand(read('top', { ...top, target: 122 }), read('top', { ...top, target: 64 }))
      ).toEqual(opponent)
      expect(
        chosenByHand(read('top', { ...top, target: 122 }), read('top', { ...top, target: 122 }))
      ).toEqual(nothing)
      expect(chosenByHand(read('top', { ...top, target: 122 }), read('top', top))).toEqual(nothing)
      expect(chosenByHand(read('top', top), read('top', { ...top, automatic: 122 }))).toEqual(
        nothing
      )
      expect(chosenByHand(read('top', null), read('top', { ...top, target: 122 }))).toEqual(
        opponent
      )

      // The lane: picked where the client names none, switched away from the seat, switched again,
      // and switched back to the seat.
      expect(chosenByHand(read('', { lane: '' }), read('', top))).toEqual(lane)
      expect(chosenByHand(read('top', top), read('top', { lane: 'middle' }))).toEqual(lane)
      expect(
        chosenByHand(read('top', { lane: 'middle' }), read('top', { lane: 'bottom' }))
      ).toEqual(lane)
      expect(chosenByHand(read('top', { lane: 'middle' }), read('top', top))).toEqual(lane)
      // The panel only starts to show the seat, or closes: nobody chose anything.
      expect(chosenByHand(read('top', null), read('top', top))).toEqual(nothing)
      expect(chosenByHand(read('top', { lane: 'middle' }), read('top', null))).toEqual(nothing)
      expect(chosenByHand(read('top', top), read('top', top))).toEqual(nothing)
      // The client names or changes the seat and the panel follows it.
      expect(chosenByHand(read('', { lane: '' }), read('top', top))).toEqual(nothing)
      expect(chosenByHand(read('top', top), read('middle', { lane: 'middle' }))).toEqual(nothing)
      // Another champion select, or no earlier reading.
      expect(chosenByHand(read('', { lane: '' }, 7), read('', top, 8))).toEqual(nothing)
      expect(chosenByHand(null, read('', top))).toEqual(nothing)
      expect(chosenByHand(read('', top), null)).toEqual(nothing)
    })
  })

  describe('whose champion it is', () => {
    it('exists only for a champion that has a specialist, and follows the champion I show, hover or hold', () => {
      const s = session()
      expect(specialistDraft('ChampSelect', s, queue)).toMatchObject({
        championId: own,
        specialist
      })
      // Ahri has no specialist: no draft, so no card, no request for anybody's games, no import.
      s.myTeam[0].championId = 103
      expect(specialistDraft('ChampSelect', s, queue)).toBeNull()
      // A trade to another champion that has one: its own specialist, never the first one's.
      s.myTeam[0].championId = another.championId
      expect(specialistDraft('ChampSelect', s, queue)).toMatchObject({
        championId: another.championId,
        specialist: another
      })
      // Hovering counts like holding: the pick in progress first, then the declared intent.
      s.myTeam[0].championId = 0
      s.actions[0][0] = {
        ...s.actions[0][0],
        championId: another.championId,
        completed: false,
        isInProgress: true
      }
      expect(specialistDraft('ChampSelect', s, queue)?.championId).toBe(another.championId)
      s.actions[0].shift()
      s.myTeam[0].championPickIntent = own
      expect(specialistDraft('ChampSelect', s, queue)?.championId).toBe(own)
      s.myTeam[0].championPickIntent = 103
      expect(specialistDraft('ChampSelect', s, queue)).toBeNull()
    })

    it('leaves an enemy on my own champion out, and keeps an enemy on another specialist’s champion', () => {
      const s = laneSession('middle')
      s.theirTeam[0].championId = own
      s.theirTeam[1].championId = another.championId
      const draft = specialistDraft('ChampSelect', s, queue)!
      expect(draft.ids).toEqual([another.championId, 103, 222, 412])
      expect(selectOpponent(draft, own, null)).toBeNull()
    })

    it('takes nothing that was set by hand for one champion as set for the next', () => {
      const key = specialistDraft('ChampSelect', laneSession('top'), queue)!.key
      const read = (champion: number, lane: string) => {
        const s = laneSession('top')
        s.myTeam[0].championId = champion
        return specialistDraft('ChampSelect', s, queue, {
          key,
          lane,
          target: null,
          priors: lanePriors
        })!
      }
      // The lane is switched in the panel while I hold the same champion: my own choice.
      expect(chosenByHand(read(own, 'top'), read(own, 'middle'))).toEqual({
        opponent: false,
        lane: true
      })
      // The same two panel states, read for two different champions: nothing chosen for the second.
      expect(chosenByHand(read(own, 'top'), read(another.championId, 'middle'))).toEqual({
        opponent: false,
        lane: false
      })
    })
  })
})

const game: SpecialistGame = {
  startedAt: 1700000000,
  duration: 2100,
  won: false,
  side: 'RED',
  lane: 'middle',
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

  it('shows a game from my own lane first, then a mid game, and a jungle game last', () => {
    const mid = game
    const top = { ...game, lane: 'top' as const, startedAt: game.startedAt - 9000 }
    const jungle = { ...game, lane: 'jungle' as const, startedAt: game.startedAt + 9000 }
    const games = [mid, top, jungle]
    // The list stays newest first whatever the lane.
    expect(matchupGames(games, 13, 'top').rows).toEqual([jungle, mid, top])
    expect(matchupGames(games, 13, 'top').featured).toBe(top)
    expect(matchupGames(games, 13, 'middle').featured).toBe(mid)
    expect(matchupGames(games, 13, 'bottom').featured).toBe(mid)
    expect(matchupGames(games, 13, 'jungle').featured).toBe(jungle)
    expect(matchupGames(games, 13).featured).toBe(mid)
    expect(matchupGames([jungle, top], 13, 'bottom').featured).toBe(top)
    // Never another champion's game, whatever lane it was played in.
    expect(matchupGames([{ ...top, opponentId: 105 }], 13, 'top').featured).toBeNull()
    // An incomplete game of my lane gives way to a complete mid game, and is not called newer.
    const partial = { ...top, runes: null }
    const fallback = matchupGames([mid, partial], 13, 'top')
    expect(fallback.featured).toBe(mid)
    expect(newerSkipped(fallback.rows, fallback.featured)).toBe(false)
    const recent = { ...mid, startedAt: mid.startedAt + 100, purchases: null }
    expect(newerSkipped([recent, mid, top], mid)).toBe(true)
    expect(newerSkipped([mid, top], top)).toBe(false)
  })

  it('keeps the lane order during a game and compares only games from one lane', () => {
    const top = { ...game, lane: 'top' as const, startedAt: game.startedAt - 9000 }
    const games = [game, top]
    expect(inGameBuild(games, 13, null, [], 'top').featured).toBe(top)
    expect(inGameBuild(games, 13, null, [], null).featured).toBe(game)
    expect(inGameBuild(games, 13, null, [top.startedAt], 'top').featured).toBe(game)
    expect(inGameBuild(games, 13, game.startedAt, [], 'top')).toMatchObject({
      featured: game,
      selected: true
    })
    expect(compareGames(top, [...games, { ...top, startedAt: 5 }], () => true).count).toBe(2)
    expect(compareGames(game, games, () => true).count).toBe(1)
  })
})

describe('log lines of an account whose name has a space', () => {
  it('quote the label, so that the line still reads as key=value pairs', () => {
    // Azir (268), whose specialist is `지 훈`.
    const s = {
      id: 'draft',
      gameId: 7,
      localPlayerCellId: 2,
      isSpectating: false,
      myTeam: [{ championId: 268, cellId: 2, assignedPosition: 'middle', championPickIntent: 0 }],
      theirTeam: [{ championId: 103, cellId: 6, assignedPosition: 'middle' }],
      actions: [
        [
          { type: 'pick', actorCellId: 2, championId: 268, completed: true, isInProgress: false },
          { type: 'pick', actorCellId: 6, championId: 103, completed: true, isInProgress: false }
        ]
      ]
    }
    const draft = specialistDraft('ChampSelect', s, queue)!
    // The part the card's line and the import's line share.
    expect(describeDraft(draft)).toBe('game=7 champion=268 specialist="지 훈" lane=middle')
    const line = describeCard(draft, selectOpponent(draft, 0, null), [])
    expect(line).toBe(
      'Card: game=7 champion=268 specialist="지 훈" lane=middle opponent=103 reason=assigned records=0 sameLane=0'
    )
    const pairs = [...line.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S+)/g)].map((m) => [m[1], m[2]])
    expect(Object.fromEntries(pairs)).toMatchObject({
      game: '7',
      champion: '268',
      specialist: '"지 훈"',
      lane: 'middle',
      opponent: '103'
    })
  })
})
