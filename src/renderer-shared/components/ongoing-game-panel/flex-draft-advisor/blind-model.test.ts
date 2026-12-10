import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import { describe, expect, it } from 'vitest'

import {
  type DraftMeta,
  type LaneChampion,
  blindCandidates,
  buildBlindTargetPool,
  championOpponent,
  extendCandidates,
  inferEnemyLane,
  opponentChampionId,
  rankBlindBans
} from './blind-model'
import { createDraftFixture, createMetaFixture, historyFixture } from './fixtures'
import {
  DRAFT_HISTORY_QUEUES,
  type DraftRole,
  type MatchupSample,
  type PoolChampion,
  createPoolOutlook,
  getDraftContext,
  pickCandidates,
  pickCounterExposure,
  rankPicks,
  readPlayerHistory
} from './model'

const NOW = Date.now()

/** A pick that is done: the client shows the champion on the member and completes the action. */
function lock(session: ChampSelectSession, cellId: number, championId: number) {
  const member = [...session.myTeam, ...session.theirTeam].find((p) => p.cellId === cellId)!
  member.championId = championId
  member.championPickIntent = 0
  for (const action of session.actions.flat())
    if (action.type === 'pick' && action.actorCellId === cellId) {
      action.completed = true
      action.isInProgress = false
      action.championId = championId
    }
}

function finishBans(session: ChampSelectSession, banned: number[] = []) {
  session.actions[0].forEach((action, index) => {
    action.completed = true
    action.isInProgress = false
    action.championId = banned[index] ?? 0
  })
}

/** The same draft seen from the other side: the local player's team picks second. */
function redSide(queueId: 420 | 440, cellId: number) {
  const fixture = createDraftFixture(queueId)
  const { session } = fixture
  ;[session.myTeam, session.theirTeam] = [session.theirTeam, session.myTeam]
  session.localPlayerCellId = cellId
  for (const action of session.actions.flat()) action.isAllyAction = action.actorCellId >= 5
  return fixture
}

function lane(
  rows: Array<[id: number, pickRate: number, winRate?: number | null, banRate?: number | null]>,
  share = 0.95
): LaneChampion[] {
  return rows.map(([championId, pickRate, winRate = 0.5, banRate = null]) => ({
    championId,
    pickRate,
    winRate,
    banRate,
    games: Math.round(pickRate * 100_000),
    share,
    tier: 2
  }))
}

function metaOf(lanes: Partial<Record<DraftRole, LaneChampion[]>>): DraftMeta {
  return {
    patch: '16.23',
    region: 'na',
    tier: 'gold',
    games: 200_000,
    lanes: { top: [], jungle: [], middle: [], bottom: [], utility: [], ...lanes }
  }
}

const games = (championId: number, total: number, wins: number): MatchupSample => ({
  championId,
  games: total,
  wins
})
const everything = new Set(Array.from({ length: 1000 }, (_, id) => id))
const midHistory = () =>
  readPlayerHistory(
    'player-2',
    historyFixture(
      'player-2',
      [...Array(22).fill(238), ...Array(9).fill(103), ...Array(4).fill(517)],
      'middle',
      NOW,
      420
    ),
    NOW,
    DRAFT_HISTORY_QUEUES[420]
  )

describe('an anonymous draft: what the client shows, and nothing about who anyone is', () => {
  it('keeps every slot by its cell and takes the local player from the client alone', () => {
    const { game, session } = createDraftFixture(420)
    const context = getDraftContext(game, session)!
    expect(context).toMatchObject({
      mode: 'blind',
      queueId: 420,
      key: '420:draft-101:player-2',
      banState: 'active',
      banBudget: 1,
      banFinished: false
    })
    expect(context.self).toEqual({
      puuid: 'player-2',
      name: '',
      cellId: 2,
      position: 'middle',
      lockedChampionId: 0,
      hoverChampionId: 0
    })
    expect(context.allies.map((slot) => slot.puuid)).toEqual([
      'ally-slot:0',
      'ally-slot:1',
      'player-2',
      'ally-slot:3',
      'ally-slot:4'
    ])
    expect(context.allies.map((slot) => slot.position)).toEqual([
      'top',
      'jungle',
      'middle',
      'bottom',
      'utility'
    ])
    expect(context.enemies.map((slot) => slot.puuid)).toEqual([
      'enemy-slot:5',
      'enemy-slot:6',
      'enemy-slot:7',
      'enemy-slot:8',
      'enemy-slot:9'
    ])
    expect(context.enemies.every((slot) => slot.position === null && slot.name === '')).toBe(true)
  })

  it('carries no hidden identity along, and no visible one either', () => {
    const sets = (_: string, value: unknown) => (value instanceof Set ? [...value] : value)
    const solo = createDraftFixture(420)
    expect(solo.session.theirTeam[0].obfuscatedPuuid).toBe('obfuscated-5')
    expect(JSON.stringify(getDraftContext(solo.game, solo.session), sets)).not.toContain(
      'obfuscated'
    )
    // Flex shows the teammates' names; the advice still has no use for who they are.
    const flex = createDraftFixture(440)
    expect(flex.session.myTeam[0].puuid).toBe('player-0')
    const text = JSON.stringify(getDraftContext(flex.game, flex.session), sets)
    expect(text).not.toContain('obfuscated')
    expect(text).not.toContain('player-0')
    expect(text).not.toContain('玩家')
    expect(getDraftContext(flex.game, flex.session)).toMatchObject({ mode: 'blind', queueId: 440 })
  })

  it('needs the local player’s own identity and seat, and an ordinary ranked draft', () => {
    const none = (change: (fixture: ReturnType<typeof createDraftFixture>) => void) => {
      const fixture = createDraftFixture(420)
      change(fixture)
      return getDraftContext(fixture.game, fixture.session)
    }
    expect(none(() => {})).not.toBeNull()
    expect(none(({ game }) => Object.assign(game, { selfPuuid: null }))).toBeNull()
    expect(none(({ session }) => (session.localPlayerCellId = 7))).toBeNull()
    expect(none(({ session }) => (session.isCustomGame = true))).toBeNull()
    expect(none(({ session }) => (session.isSpectating = true))).toBeNull()
    expect(none(({ game }) => Object.assign(game, { isSpectating: true }))).toBeNull()
    expect(none(({ session }) => (session.queueId = 440))).toBeNull()
    expect(none(({ session }) => session.myTeam.pop())).toBeNull()
    expect(none(({ session }) => session.theirTeam.push(session.theirTeam[0]))).toBeNull()
    expect(
      none(({ game }) => {
        if (game.queryStage.phase === 'champ-select') game.queryStage.gameInfo.gameMode = 'ARAM'
      })
    ).toBeNull()
    // The seat is what counts: the client may hide even the local player's name there.
    const hiddenSelf = createDraftFixture(420)
    Object.assign(hiddenSelf.session.myTeam[2], {
      puuid: '',
      gameName: '',
      nameVisibilityType: 'HIDDEN'
    })
    expect(getDraftContext(hiddenSelf.game, hiddenSelf.session)?.self.puuid).toBe('player-2')
  })

  it('needs nothing from the other side, not even their seats', () => {
    const { game, session } = createDraftFixture(420)
    session.theirTeam = []
    const context = getDraftContext(game, session)!
    expect(context).toMatchObject({ mode: 'blind', banState: 'active', enemies: [] })
    // The pick order still tells how many of them come before and after.
    expect(context.pickOrder).toEqual({ enemyBefore: 2, enemyAfter: 3 })
    expect(buildBlindTargetPool(context, 'middle', createMetaFixture(), null).source).toBe('lane')
    // A draft with identified opponents is another matter: all five or nothing.
    const premade = createDraftFixture(710)
    premade.session.theirTeam.pop()
    expect(getDraftContext(premade.game, premade.session)).toBeNull()
  })

  it('follows the local player’s own single ban, whatever the others have done', () => {
    const { game, session } = createDraftFixture(420)
    const state = () => {
      const { banState, banBudget, banFinished } = getDraftContext(game, session)!
      return { banState, banBudget, banFinished }
    }
    const active = { banState: 'active', banBudget: 1, banFinished: false }
    expect(state()).toEqual(active)
    // A teammate and an opponent are done already.
    for (const cell of [0, 5]) session.actions[0][cell].completed = true
    expect(state()).toEqual(active)
    session.actions[0][2].completed = true
    expect(state()).toEqual({ banState: 'finished', banBudget: 0, banFinished: true })

    const late = createDraftFixture(420)
    late.session.timer.phase = 'FINALIZATION'
    expect(getDraftContext(late.game, late.session)).toMatchObject({ banState: 'finished' })
    const noBans = createDraftFixture(420)
    noBans.session.actions.shift()
    expect(getDraftContext(noBans.game, noBans.session)).toMatchObject({
      banState: 'waiting',
      banBudget: 0,
      banFinished: false
    })
  })

  it('reads bans, teammates’ plans and locks from the client, and never an opponent’s hover', () => {
    const { game, session } = createDraftFixture(420)
    session.bans.myTeamBans = [1, 0]
    session.bans.theirTeamBans = [2]
    // A teammate has banned, another is about to; so are the local player and an opponent.
    Object.assign(session.actions[0][0], { championId: 53, completed: true })
    session.actions[0][1].championId = 142
    session.actions[0][2].championId = 55
    session.actions[0][5].championId = 64
    session.myTeam[1].championPickIntent = 254
    session.myTeam[2].championPickIntent = 238
    // The client is showing a champion on an opponent who has not locked in.
    session.theirTeam[1].championId = 62
    let context = getDraftContext(game, session)!
    expect([...context.banned].sort((a, b) => a - b)).toEqual([1, 2, 53])
    expect([...context.allyBanIntents]).toEqual([142])
    expect([...context.allyIntents]).toEqual([254])
    expect(context.self.hoverChampionId).toBe(238)
    expect(context.locked.size).toBe(0)
    expect(context.enemies[1]).toMatchObject({ lockedChampionId: 0, hoverChampionId: 0 })

    finishBans(session, [53, 142, 55, 0, 0, 64])
    lock(session, 0, 266)
    lock(session, 5, 103)
    lock(session, 6, 62)
    lock(session, 1, 254)
    context = getDraftContext(game, session)!
    expect([...context.locked].sort((a, b) => a - b)).toEqual([62, 103, 254, 266])
    expect(context.enemies.map((slot) => slot.lockedChampionId)).toEqual([103, 62, 0, 0, 0])
    expect(context.allies.map((slot) => slot.lockedChampionId)).toEqual([266, 254, 0, 0, 0])
    // A locked teammate is no longer a plan.
    expect(context.allyIntents.size).toBe(0)
    expect(context.allyBanIntents.size).toBe(0)
    expect(context.banned.has(64)).toBe(true)
  })

  it('counts how many opponents pick before and after the local player, on either side', () => {
    const order = (fixture: ReturnType<typeof createDraftFixture>) =>
      getDraftContext(fixture.game, fixture.session)!.pickOrder
    const blue = (cellId: number) => {
      const fixture = createDraftFixture(420)
      fixture.session.localPlayerCellId = cellId
      return fixture
    }
    // 1-2-2-2-2-1 with the blue side (cells 0-4) first.
    expect(order(blue(0))).toEqual({ enemyBefore: 0, enemyAfter: 5 })
    expect(order(blue(2))).toEqual({ enemyBefore: 2, enemyAfter: 3 })
    expect(order(blue(4))).toEqual({ enemyBefore: 4, enemyAfter: 1 })
    expect(order(redSide(420, 5))).toEqual({ enemyBefore: 1, enemyAfter: 4 })
    expect(order(redSide(440, 8))).toEqual({ enemyBefore: 3, enemyAfter: 2 })
    expect(order(redSide(420, 9))).toEqual({ enemyBefore: 5, enemyAfter: 0 })

    const done = blue(2)
    lock(done.session, 2, 238)
    expect(order(done)).toBeNull()
    const unknown = blue(2)
    unknown.session.actions.splice(1)
    expect(order(unknown)).toBeNull()
  })

  it('names a lane opponent only by a champion', () => {
    expect(championOpponent(103)).toBe('champion:103')
    expect(opponentChampionId('champion:103')).toBe(103)
    expect(opponentChampionId('enemy-slot:5')).toBe(0)
    expect(opponentChampionId('player-7')).toBe(0)
    expect(opponentChampionId(null)).toBe(0)
  })
})

describe('which lane a locked opposing champion is in', () => {
  const meta = createMetaFixture()

  it('has nothing to say before anyone has locked in', () => {
    expect(inferEnemyLane([], meta, 'middle')).toEqual({ champions: [], open: 1 })
    expect(inferEnemyLane([0, -3], meta, 'middle')).toEqual({ champions: [], open: 1 })
  })

  it('places a one-lane champion where it is played and leaves the rest of the chance open', () => {
    // Ahri: 97% of her games in the middle lane, the remaining 3% spread over the other four.
    const mid = inferEnemyLane([103], meta, 'middle')
    expect(mid.champions).toHaveLength(1)
    expect(mid.champions[0].championId).toBe(103)
    expect(mid.champions[0].weight).toBeCloseTo(0.97, 10)
    expect(mid.open).toBeCloseTo(0.03, 10)
    const top = inferEnemyLane([103], meta, 'top')
    expect(top.champions[0].weight).toBeCloseTo(0.0075, 10)
    expect(top.open).toBeCloseTo(0.9925, 10)
    expect(inferEnemyLane([103, 0, 103], meta, 'middle')).toEqual(mid)
  })

  it('weighs two champions that both could be there, and each can only be in one lane', () => {
    // Yone: top 46%, middle 50%. Zed: jungle 25%, middle 65%.
    const result = inferEnemyLane([777, 238], meta, 'middle')
    expect(result.champions.map((row) => row.championId)).toEqual([238, 777])
    const total =
      1 - (0.46 * (0.1 / 3) + (0.04 / 3) * 0.25 + 0.5 * 0.65 + 2 * (0.04 / 3) * (0.1 / 3))
    expect(result.champions[0].weight).toBeCloseTo((0.65 * 0.5) / total, 10)
    expect(result.champions[1].weight).toBeCloseTo((0.5 * 0.35) / total, 10)
    expect(result.open).toBeCloseTo(1 - (0.65 * 0.5 + 0.5 * 0.35) / total, 10)
    // The order the champions were locked in does not matter.
    expect(inferEnemyLane([238, 777], meta, 'middle')).toEqual(result)
  })

  it('leaves no lane open once all five have locked in', () => {
    const result = inferEnemyLane([126, 64, 103, 202, 111], meta, 'jungle')
    expect(result.open).toBe(0)
    expect(result.champions[0].championId).toBe(64)
    expect(result.champions.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)
    // Jayce plays top or jungle; with Lee Sin there he is almost surely top.
    expect(inferEnemyLane([126, 64, 103, 202, 111], meta, 'top').champions[0]).toMatchObject({
      championId: 126
    })
  })

  it('treats a champion the statistics do not know as possible anywhere', () => {
    const result = inferEnemyLane([9999], meta, 'bottom')
    expect(result.champions[0].weight).toBeCloseTo(0.2, 10)
    expect(result.open).toBeCloseTo(0.8, 10)
  })
})

describe('who the local player’s candidates are measured against', () => {
  const meta = createMetaFixture()
  const midPicks = meta.lanes.middle.reduce((sum, champion) => sum + champion.pickRate, 0)
  const draft = (change: (session: ChampSelectSession) => void = () => {}) => {
    const { game, session } = createDraftFixture(420)
    change(session)
    return getDraftContext(game, session)!
  }

  it('cannot say anything without a lane or statistics', () => {
    expect(buildBlindTargetPool(draft(), null, meta, null)).toMatchObject({
      source: 'unresolved',
      champions: [],
      players: []
    })
    expect(buildBlindTargetPool(draft(), 'middle', null, null)).toMatchObject({
      source: 'unresolved',
      champions: []
    })
  })

  it('uses the lane’s usual picks by how often each appears while nobody has locked in', () => {
    const target = buildBlindTargetPool(draft(), 'middle', meta, null)
    expect(target.source).toBe('lane')
    expect(target.players).toEqual([])
    expect(target.champions).toHaveLength(meta.lanes.middle.length)
    expect(target.champions[0].championId).toBe(4)
    expect(target.champions[0].weight).toBeCloseTo(0.118 / midPicks, 10)
    expect(target.champions.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)
  })

  it('leaves out what is banned, taken or disabled and shares the lane among the rest', () => {
    const target = buildBlindTargetPool(
      draft((session) => {
        finishBans(session, [4])
        lock(session, 0, 134)
      }),
      'middle',
      meta,
      null,
      new Set([112])
    )
    expect(target.champions.map((row) => row.championId)).not.toEqual(
      expect.arrayContaining([4, 134, 112])
    )
    expect(target.champions[0].championId).toBe(103)
    expect(target.champions[0].weight).toBeCloseTo(0.097 / (midPicks - 0.118 - 0.068 - 0.105), 10)
    expect(target.champions.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)
  })

  it('takes the lane opponent’s champion once it is on the table', () => {
    const target = buildBlindTargetPool(
      draft((session) => {
        finishBans(session)
        lock(session, 5, 103)
      }),
      'middle',
      meta,
      null
    )
    expect(target.source).toBe('locked')
    expect(target.champions[0]).toMatchObject({ championId: 103 })
    expect(target.champions[0].weight).toBeCloseTo(0.97, 10)
    // The small rest stays with the lane's other picks.
    expect(target.champions.slice(1).reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(
      0.03,
      10
    )
    expect(target.champions.slice(1).some((row) => row.championId === 103)).toBe(false)
  })

  it('says so when it cannot tell which of two locked champions is in the lane', () => {
    const context = draft((session) => {
      finishBans(session)
      lock(session, 5, 777)
      lock(session, 6, 238)
    })
    const target = buildBlindTargetPool(context, 'middle', meta, null)
    expect(target.source).toBe('mixed')
    expect(target.champions.slice(0, 2).map((row) => row.championId)).toEqual([238, 777])
    expect(target.champions.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)
    // The user can settle it, but only with a champion the other side has really locked in.
    expect(buildBlindTargetPool(context, 'middle', meta, 777)).toMatchObject({
      source: 'manual',
      champions: [{ championId: 777, weight: 1 }]
    })
    expect(buildBlindTargetPool(context, 'middle', null, 777).source).toBe('manual')
    expect(buildBlindTargetPool(context, 'middle', meta, 4).source).toBe('mixed')
  })

  it('has only the five locked champions left when the other side is complete', () => {
    const target = buildBlindTargetPool(
      draft((session) => {
        finishBans(session)
        for (const [cell, champion] of [
          [5, 126],
          [6, 64],
          [7, 103],
          [8, 202],
          [9, 111]
        ])
          lock(session, cell, champion)
      }),
      'middle',
      meta,
      null
    )
    expect(target.source).toBe('locked')
    expect(target.champions[0].championId).toBe(103)
    expect(target.champions.every((row) => [126, 64, 103, 202, 111].includes(row.championId))).toBe(
      true
    )
    expect(target.champions.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)
  })
})

describe('the local player’s candidates in an anonymous draft', () => {
  const meta = createMetaFixture()
  const draft = (change: (session: ChampSelectSession) => void = () => {}) => {
    const { game, session } = createDraftFixture(420)
    change(session)
    return getDraftContext(game, session)!
  }
  const ids = (rows: PoolChampion[]) => rows.map((row) => row.championId)

  it('are their own champions of the lane when there are enough of them', () => {
    const result = blindCandidates(
      draft(),
      midHistory(),
      'middle',
      null,
      everything,
      new Set(),
      meta
    )
    expect(ids(result)).toEqual([238, 103, 517])
    expect(result.some((row) => row.suggested)).toBe(false)
    expect(result[0]).toMatchObject({ games: 22 })
  })

  it('include the champion being shown even without a single game on it', () => {
    const result = blindCandidates(
      draft((session) => (session.myTeam[2].championPickIntent = 4)),
      midHistory(),
      'middle',
      null,
      everything,
      new Set(),
      meta
    )
    expect(ids(result)).toEqual([4, 238, 103, 517])
    expect(result[0]).toEqual({ championId: 4, games: 0, wins: 0 })
    // A champion that has just been banned is not a candidate, shown or not.
    const banned = blindCandidates(
      draft((session) => {
        session.myTeam[2].championPickIntent = 4
        session.bans.theirTeamBans = [4]
      }),
      midHistory(),
      'middle',
      null,
      everything,
      new Set(),
      meta
    )
    expect(ids(banned)).toEqual([238, 103, 517])
  })

  it('are filled up with the lane’s strong picks when the lane is new to the player', () => {
    const offRole = draft((session) => {
      session.myTeam[2].assignedPosition = 'utility'
      session.myTeam[4].assignedPosition = 'middle'
    })
    const result = blindCandidates(
      offRole,
      midHistory(),
      'utility',
      null,
      everything,
      new Set(),
      meta
    )
    // The source's strongest tier first, the more played first within it.
    // Nautilus is the most played support but loses more than it wins: not a suggestion.
    expect(ids(result)).toEqual([89, 12, 497, 526, 412])
    expect(result.every((row) => row.suggested && row.games === 0 && row.wins === 0)).toBe(true)
  })

  it('suggest only champions the player owns and that are still free', () => {
    const offRole = draft((session) => {
      session.myTeam[2].assignedPosition = 'utility'
      session.myTeam[4].assignedPosition = 'middle'
      session.bans.theirTeamBans = [12]
      session.myTeam[0].championPickIntent = 497
      finishBans(session)
      lock(session, 5, 526)
    })
    const owned = new Set([...everything].filter((id) => id !== 89))
    expect(
      ids(blindCandidates(offRole, undefined, 'utility', null, owned, new Set([111]), meta))
    ).toEqual([412, 53, 16])
    // A champion mostly played elsewhere is not a suggestion for this lane.
    const jungle = ids(
      blindCandidates(draft(), undefined, 'jungle', null, everything, new Set(), meta)
    )
    expect(jungle).toEqual([62, 76, 60, 64, 59])
    expect(jungle).not.toEqual(expect.arrayContaining([517, 126, 238]))
  })

  it('keep the player’s own champions first and only add what is missing', () => {
    const twoChampions = readPlayerHistory(
      'player-2',
      historyFixture('player-2', [111, 111, 111, 412, 412], 'utility', NOW, 420),
      NOW,
      DRAFT_HISTORY_QUEUES[420]
    )
    const result = blindCandidates(
      draft(),
      twoChampions,
      'utility',
      null,
      everything,
      new Set(),
      meta
    )
    expect(ids(result)).toEqual([111, 412, 89, 12, 497])
    expect(result.map((row) => Boolean(row.suggested))).toEqual([false, false, true, true, true])
  })

  it('suggest nothing over a hand-picked list, a locked pick, or without statistics', () => {
    const offRole = draft((session) => (session.myTeam[2].assignedPosition = 'utility'))
    expect(
      ids(blindCandidates(offRole, undefined, 'utility', [16], everything, new Set(), meta))
    ).toEqual([16])
    expect(
      blindCandidates(offRole, undefined, 'utility', null, everything, new Set(), null)
    ).toEqual([])
    expect(blindCandidates(offRole, undefined, null, null, everything, new Set(), meta)).toEqual([])
    const locked = draft((session) => {
      session.myTeam[2].assignedPosition = 'utility'
      finishBans(session)
      lock(session, 2, 16)
    })
    expect(
      ids(blindCandidates(locked, undefined, 'utility', null, everything, new Set(), meta))
    ).toEqual([16])
  })
})

describe('older mains known from the champion mastery', () => {
  const meta = createMetaFixture()
  const day = 86_400_000
  const points = (championPoints: number, idleDays = 0) => ({
    championPoints,
    lastPlayTime: NOW - idleDays * day
  })
  const draft = (change: (session: ChampSelectSession) => void = () => {}) => {
    const { game, session } = createDraftFixture(420)
    change(session)
    return getDraftContext(game, session)!
  }
  const ids = (rows: PoolChampion[]) => rows.map((row) => row.championId)

  it('join the recent pool of the lane, the most practised first, up to five of the player’s own', () => {
    const result = blindCandidates(
      draft(),
      midHistory(),
      'middle',
      null,
      everything,
      new Set(),
      meta,
      {
        238: points(300_000),
        // Twisted Fate and Yone are mid picks the recent games do not contain.
        4: points(200_000),
        777: points(100_000),
        61: points(30_000),
        // Not enough of it to count, and a champion that is not played in this lane at all.
        131: points(10_000),
        64: points(500_000)
      },
      NOW
    )
    expect(ids(result)).toEqual([238, 103, 517, 4, 777])
    expect(result.slice(3)).toEqual([
      { championId: 4, games: 0, wins: 0, fromMastery: true, experience: 40, masteryPoints: 200_000 },
      { championId: 777, games: 0, wins: 0, fromMastery: true, experience: 20, masteryPoints: 100_000 }
    ])
    // The champions of the recent record learn what the mastery adds, the others stay as they were.
    expect(result[0]).toMatchObject({ championId: 238, games: 22, masteryPoints: 300_000 })
    expect(result[0].experience).toBeCloseTo(0.15 * (300 - 22), 10)
    expect(result[0].fromMastery).toBeUndefined()
    expect(result[1].experience).toBeUndefined()
    expect(result.some((row) => row.suggested)).toBe(false)
  })

  it('come before any suggestion, which only fills what is still missing', () => {
    const offRole = draft((session) => {
      session.myTeam[2].assignedPosition = 'utility'
      session.myTeam[4].assignedPosition = 'middle'
    })
    const some = blindCandidates(offRole, midHistory(), 'utility', null, everything, new Set(), meta, {
      412: points(80_000),
      53: points(20_000, 400)
    })
    expect(ids(some)).toEqual([412, 53, 89, 12, 497])
    expect(some.map((row) => [Boolean(row.fromMastery), Boolean(row.suggested)])).toEqual([
      [true, false],
      [true, false],
      [false, true],
      [false, true],
      [false, true]
    ])
    // Three of the player's own are enough: nothing is suggested on top.
    const enough = blindCandidates(offRole, midHistory(), 'utility', null, everything, new Set(), meta, {
      412: points(80_000),
      53: points(20_000),
      89: points(16_000)
    })
    expect(ids(enough)).toEqual([412, 53, 89])
    expect(enough.every((row) => row.fromMastery)).toBe(true)
  })

  it('rank a champion played yesterday above one left alone for two years', () => {
    const result = blindCandidates(draft(), undefined, 'middle', null, everything, new Set(), meta, {
      4: points(100_000, 730),
      134: points(100_000, 1)
    })
    expect(ids(result).slice(0, 2)).toEqual([134, 4])
  })

  it('are only champions of this lane that can still be picked', () => {
    const context = draft((session) => {
      session.bans.theirTeamBans = [4]
      session.myTeam[0].championPickIntent = 777
      finishBans(session)
      lock(session, 5, 134)
    })
    const owned = new Set([...everything].filter((id) => id !== 61))
    const mastery = {
      4: points(200_000),
      777: points(200_000),
      134: points(200_000),
      61: points(200_000),
      112: points(200_000),
      // Zed is played in the jungle a quarter of the time: not a jungle pick of the player's.
      55: points(40_000)
    }
    const result = blindCandidates(context, midHistory(), 'middle', null, owned, new Set([112]), meta, mastery)
    expect(ids(result)).toEqual([238, 103, 517, 55])
    const jungle = blindCandidates(draft(), undefined, 'jungle', null, everything, new Set(), meta, {
      238: points(400_000),
      254: points(20_000)
    })
    expect(ids(jungle).filter((id) => [238, 254].includes(id))).toEqual([254])
  })

  it('leave a hand-picked list and a locked pick alone, and need the lanes’ statistics', () => {
    const mastery = { 4: points(200_000), 238: points(300_000) }
    const manual = blindCandidates(draft(), midHistory(), 'middle', [103], everything, new Set(), meta, mastery)
    expect(ids(manual)).toEqual([103])
    const locked = blindCandidates(
      draft((session) => {
        finishBans(session)
        lock(session, 2, 238)
      }),
      midHistory(),
      'middle',
      null,
      everything,
      new Set(),
      meta,
      mastery
    )
    expect(ids(locked)).toEqual([238])
    // What the mastery says about practice is still known for it.
    expect(locked[0].masteryPoints).toBe(300_000)
    const noLanes = blindCandidates(draft(), midHistory(), 'middle', null, everything, new Set(), null, mastery)
    expect(ids(noLanes)).toEqual([238, 103, 517])
    expect(noLanes[0].masteryPoints).toBe(300_000)
  })

  it('join in a draft with identified opponents too, where nothing is ever suggested', () => {
    const { game, session } = createDraftFixture(710)
    const context = getDraftContext(game, session)!
    const own = pickCandidates(context, undefined, 'middle', null, everything, new Set())
    expect(own).toEqual([])
    const result = extendCandidates(
      own,
      context,
      'middle',
      null,
      everything,
      new Set(),
      meta,
      { 103: points(120_000), 4: points(60_000) },
      NOW,
      false
    )
    expect(ids(result)).toEqual([103, 4])
    expect(result.every((row) => row.fromMastery && !row.suggested)).toBe(true)
  })

  it('are the player’s own in the ban advice: never suggested as a ban, and measured like the rest', () => {
    const context = draft()
    const candidates = blindCandidates(context, midHistory(), 'middle', null, everything, new Set(), meta, {
      142: points(200_000)
    })
    expect(ids(candidates)).toContain(142)
    const bans = rankBlindBans(
      context,
      'middle',
      candidates,
      { 238: [games(142, 584, 267), games(55, 729, 352)] },
      meta,
      everything,
      new Set()
    )
    expect(bans.some((ban) => ban.championId === 142)).toBe(false)
    expect(bans.some((ban) => ban.championId === 55 && ban.reason === 'lane')).toBe(true)
  })
})

describe('how the local player’s pool fares against one champion', () => {
  const main: PoolChampion = { championId: 10, games: 30, wins: 15 }
  const second: PoolChampion = { championId: 11, games: 10, wins: 5 }
  const samples = {
    10: [games(1, 1000, 400), games(2, 1000, 550)],
    11: [games(1, 1000, 600), games(2, 1000, 450), games(3, 1000, 500)]
  }
  // A thousand games shrink a ten point gap to 8.33.
  const edge = (rate: number) => ((rate - 0.5) * 1000) / 1200

  it('is the shown champion’s matchup when one is shown', () => {
    const outlook = createPoolOutlook([main, second], samples, 10, 1)
    expect(outlook(1)).toEqual({
      edge: edge(0.4),
      known: true,
      answer: { championId: 10, winRate: 0.4, games: 1000 },
      usualWinRate: 0.4
    })
  })

  it('is the pool by how much each is played when the player has to pick first', () => {
    const result = createPoolOutlook([main, second], samples, 0, 0)(1)
    expect(result.edge).toBeCloseTo(0.75 * edge(0.4) + 0.25 * edge(0.6), 12)
    expect(result.usualWinRate).toBeCloseTo(0.75 * 0.4 + 0.25 * 0.6, 12)
    expect(result.answer).toEqual({ championId: 10, winRate: 0.4, games: 1000 })
  })

  it('leans on the best answer when the opponent shows first and the pool allows a switch', () => {
    // Three quarters of the play on one champion: the pool is half free to answer.
    const result = createPoolOutlook([main, second], samples, 0, 1)(1)
    const familiarityGap = (0.045 * 30) / 38 - (0.045 * 10) / 18
    const counter = edge(0.6) - familiarityGap
    const first = 0.75 * edge(0.4) + 0.25 * edge(0.6)
    expect(result.edge).toBeCloseTo(0.5 * counter + 0.5 * first, 12)
    // The example a card points at stays the champion the player mostly plays.
    expect(result.answer).toEqual({ championId: 10, winRate: 0.4, games: 1000 })
    // The usual result is still said as it is.
    expect(result.usualWinRate).toBeCloseTo(0.45, 12)
  })

  it('gives a one-champion player no answer to switch to', () => {
    const picksFirst = createPoolOutlook([main], samples, 0, 0)(1)
    expect(createPoolOutlook([main], samples, 0, 1)(1)).toEqual(picksFirst)
    expect(picksFirst.edge).toBeCloseTo(edge(0.4), 12)
  })

  it('knows nothing about a champion without usable numbers, which is not the same as even', () => {
    const outlook = createPoolOutlook(
      [main, second],
      {
        10: [games(1, 49, 10), games(2, 1000, 1001), games(5, 100, 60), games(5, 100, 40)],
        11: [games(3, 1000, 500)]
      },
      0,
      0
    )
    const unknown = { edge: 0, known: false, answer: null, usualWinRate: null }
    expect(outlook(99)).toEqual(unknown)
    // Too few games, impossible numbers, the same champion listed twice.
    expect(outlook(1)).toEqual(unknown)
    expect(outlook(2)).toEqual(unknown)
    expect(outlook(5)).toEqual(unknown)
    expect(outlook(3)).toMatchObject({ edge: 0, known: true, usualWinRate: 0.5 })
    expect(createPoolOutlook([main], {}, 0, 0.5)(1)).toEqual(unknown)
  })

  it('knows nothing through champions that do not count: with one shown, only that one', () => {
    const unknown = { edge: 0, known: false, answer: null, usualWinRate: null }
    // The second champion has numbers against 3, the shown main has none.
    expect(createPoolOutlook([main, second], samples, 10, 1)(3)).toEqual(unknown)
    expect(createPoolOutlook([main, second], samples, 10, 0)(3)).toEqual(unknown)
    // Shown the other way round it is known, by that champion alone.
    expect(createPoolOutlook([main, second], samples, 11, 1)(3)).toMatchObject({
      known: true,
      answer: { championId: 11, winRate: 0.5, games: 1000 }
    })
  })

  it('treats an unreadable pick order as not knowing who picks first', () => {
    const half = createPoolOutlook([main, second], samples, 0, 0.5)(1)
    expect(createPoolOutlook([main, second], samples, 0, Number.NaN)(1)).toEqual(half)
  })
})

describe('what to ban when the opponents are anonymous', () => {
  const pool: PoolChampion[] = [{ championId: 10, games: 20, wins: 10 }]
  const samples = { 10: [games(1, 1000, 400), games(2, 1000, 550), games(3, 1000, 450)] }
  const e1 = -100 / 1200
  const e2 = 50 / 1200
  const e3 = -50 / 1200
  const draft = (change: (session: ChampSelectSession) => void = () => {}) => {
    const { game, session } = createDraftFixture(420)
    change(session)
    return getDraftContext(game, session)!
  }
  const middle = (rows: Parameters<typeof lane>[0]) => metaOf({ middle: lane(rows) })
  const rank = (
    meta: DraftMeta | null,
    context = draft(),
    candidates = pool,
    bannable: ReadonlySet<number> = everything,
    disabled: ReadonlySet<number> = new Set()
  ) => rankBlindBans(context, 'middle', candidates, samples, meta, bannable, disabled)

  it('is worth how often the champion comes times how much worse than the lane it is', () => {
    const result = rank(
      middle([
        [1, 0.2],
        [2, 0.2, 0.56],
        [3, 0.1]
      ])
    )
    const average = 0.4 * e1 + 0.4 * e2 + 0.2 * e3
    expect(result.map((ban) => ban.championId)).toEqual([1, 3])
    expect(result[0]).toEqual({
      championId: 1,
      score: expect.closeTo((0.4 / 0.6) * (average - e1), 12),
      reason: 'lane',
      role: 'middle',
      laneShare: 0.4,
      winRate: 0.5,
      banRate: null,
      answer: { championId: 10, winRate: 0.4, games: 1000 },
      usualWinRate: 0.4
    })
    expect(result[1].score).toBeCloseTo((0.2 / 0.8) * (average - e3), 12)
    // Champion 2 wins 56% of its games, but the pool beats it: no reason to spend a ban.
    expect(result.some((ban) => ban.championId === 2)).toBe(false)
  })

  it('counts for less when others are likely to ban the champion anyway', () => {
    const average = 0.4 * e1 + 0.4 * e2 + 0.2 * e3
    const half = rank(
      middle([
        [1, 0.2, 0.5, 0.5],
        [2, 0.2],
        [3, 0.1]
      ])
    )
    expect(half[0].championId).toBe(1)
    expect(half[0].score).toBeCloseTo((0.4 / 0.6) * (average - e1) * 0.5 ** 0.9, 12)
    expect(half[0].banRate).toBe(0.5)
    // Banned in nineteen of twenty games: somebody else takes it out, the ban goes elsewhere.
    const almostAlways = rank(
      middle([
        [1, 0.2, 0.5, 0.95],
        [2, 0.2],
        [3, 0.1]
      ])
    )
    expect(almostAlways.map((ban) => ban.championId)).toEqual([3, 1])
  })

  it('measures only the champion being shown, which the other side then cannot have', () => {
    const shown = draft((session) => (session.myTeam[2].championPickIntent = 10))
    const result = rank(
      middle([
        [1, 0.2],
        [2, 0.2],
        [10, 0.1]
      ]),
      shown
    )
    const average = 0.5 * e1 + 0.5 * e2
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ championId: 1, laneShare: 0.5 })
    expect(result[0].score).toBeCloseTo((0.5 / 0.5) * (average - e1), 12)
  })

  it('fills the list with champions that are clearly strong wherever they are played', () => {
    const meta = metaOf({
      middle: lane([
        [1, 0.2],
        [2, 0.2],
        [3, 0.1]
      ]),
      top: lane([
        [20, 0.3, 0.54],
        [21, 0.3, 0.505]
      ]),
      jungle: lane([
        [20, 0.1, 0.52],
        [22, 0.3, 0.49]
      ])
    })
    const strong = rank(meta).find((ban) => ban.championId === 20)!
    expect(strong).toMatchObject({
      reason: 'strength',
      role: 'top',
      laneShare: 0.5,
      winRate: 0.54,
      answer: null,
      usualWinRate: null
    })
    // Half of what it wins above 51%, by how often it is there; both of its lanes add up.
    expect(strong.score).toBeCloseTo(0.5 * 0.5 * 0.03 + 0.5 * 0.25 * 0.01, 12)
    expect(rank(meta).some((ban) => [21, 22].includes(ban.championId))).toBe(false)
    // A lane reason of the same size weighs more than a strength reason.
    expect(rank(meta)[0].championId).toBe(1)
  })

  it('does not take a rare pick’s win rate for strength, nor count more than three points of it', () => {
    const meta = metaOf({
      jungle: lane([
        // Seen in 1.4% of the lane's games and winning 58%: its specialists, not the champion.
        [30, 0.014, 0.58],
        [31, 0.1, 0.53],
        [32, 0.1, 0.57],
        [33, 0.786, 0.5]
      ])
    })
    const result = rankBlindBans(draft(), 'middle', [], {}, meta, everything, new Set())
    expect(result.map((ban) => ban.championId)).toEqual([32, 31])
    expect(result[0].score).toBeCloseTo(0.5 * 0.1 * 0.03, 12)
    expect(result[1].score).toBeCloseTo(0.5 * 0.1 * 0.02, 12)
  })

  it('judges a strong champion of the own lane by strength when the pool has no numbers on it', () => {
    const result = rank(
      middle([
        [1, 0.2],
        [2, 0.2],
        [7, 0.1, 0.55]
      ])
    )
    expect(result.find((ban) => ban.championId === 7)).toMatchObject({
      reason: 'strength',
      role: 'middle',
      winRate: 0.55
    })
  })

  it('still judges the lane by strength when the shown champion has no numbers on it', () => {
    // The player plays two champions and is showing the one whose table lacks champion 7;
    // the other one's numbers against it must not hide a champion that wins 55%.
    const shown = draft((session) => (session.myTeam[2].championPickIntent = 11))
    const result = rankBlindBans(
      shown,
      'middle',
      [...pool, { championId: 11, games: 5, wins: 2 }],
      { ...samples, 10: [...samples[10], games(7, 1000, 480)], 11: [games(1, 1000, 520)] },
      middle([
        [1, 0.2],
        [2, 0.2],
        [7, 0.1, 0.55]
      ]),
      everything,
      new Set()
    )
    expect(result.map((ban) => [ban.championId, ban.reason])).toEqual([[7, 'strength']])
  })

  it('never suggests the player’s own champions, a teammate’s plan or what is already gone', () => {
    const meta = metaOf({
      middle: lane([
        [1, 0.2],
        [2, 0.2],
        [3, 0.1]
      ]),
      top: lane([
        [10, 0.2, 0.56],
        [20, 0.2, 0.56],
        [21, 0.2, 0.56],
        [22, 0.2, 0.56],
        [23, 0.2, 0.56],
        [24, 0.2, 0.56],
        [25, 0.2, 0.56]
      ])
    })
    const context = draft((session) => {
      session.myTeam[0].championPickIntent = 20
      session.actions[0][1].championId = 21
      session.bans.theirTeamBans = [22]
      session.myTeam[2].championPickIntent = 23
    })
    const picked = rank(
      meta,
      context,
      pool,
      new Set([1, 3, 10, 20, 21, 22, 23, 24, 25]),
      new Set([24])
    )
    // 10 is played, 20 a teammate wants, 21 a teammate is banning, 22 is banned, 23 is being
    // shown by the player, 24 is disabled; 2 the client does not offer for a ban.
    expect(picked.map((ban) => ban.championId).sort((a, b) => a - b)).toEqual([1, 3, 25])
  })

  it('has no lane reason without a pool of the player’s own, and spares no suggestion', () => {
    const meta = metaOf({
      middle: lane([
        [1, 0.2],
        [2, 0.2, 0.53],
        [3, 0.1]
      ])
    })
    const suggested: PoolChampion[] = [{ championId: 2, games: 0, wins: 0, suggested: true }]
    const result = rankBlindBans(
      draft(),
      'middle',
      suggested,
      { 2: [games(1, 1000, 300)] },
      meta,
      everything,
      new Set()
    )
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ championId: 2, reason: 'strength' })
  })

  it('says nothing once the ban is made, before bans start, or without statistics', () => {
    const meta = middle([
      [1, 0.2],
      [2, 0.2],
      [3, 0.1]
    ])
    expect(rank(meta)).not.toEqual([])
    expect(rank(null)).toEqual([])
    expect(
      rank(
        meta,
        draft((session) => (session.actions[0][2].completed = true))
      )
    ).toEqual([])
    expect(
      rank(
        meta,
        draft((session) => session.actions.shift())
      )
    ).toEqual([])
    expect(rank(meta, { ...draft(), banState: 'waiting' })).toEqual([])
  })

  it('orders real lane statistics the same way every time', () => {
    const meta = createMetaFixture()
    const history = midHistory()
    const context = draft()
    const candidates = blindCandidates(
      context,
      history,
      'middle',
      null,
      everything,
      new Set(),
      meta
    )
    const tables = {
      238: [games(142, 584, 267), games(55, 729, 352), games(4, 1611, 812)],
      103: [games(142, 815, 365), games(55, 894, 427), games(4, 2509, 1272)],
      517: [games(142, 500, 235), games(55, 794, 396), games(4, 1700, 799)]
    }
    const first = rankBlindBans(context, 'middle', candidates, tables, meta, everything, new Set())
    const again = rankBlindBans(
      context,
      'middle',
      [...candidates].reverse(),
      tables,
      meta,
      everything,
      new Set()
    )
    expect(again).toEqual(first)
    expect(first.length).toBeGreaterThan(3)
    expect(first.every((ban) => ban.score > 0 && ![238, 103, 517].includes(ban.championId))).toBe(
      true
    )
    // Zoe and Katarina beat this pool: they come before the merely popular Twisted Fate.
    const position = (id: number) => first.findIndex((ban) => ban.championId === id)
    expect(first.find((ban) => ban.championId === 142)).toMatchObject({ reason: 'lane' })
    expect(position(142)).toBeGreaterThanOrEqual(0)
    expect(position(55)).toBeGreaterThanOrEqual(0)
    expect(first.find((ban) => ban.championId === 4)?.reason).not.toBe('lane')
  })
})

describe('picking against anonymous opponents', () => {
  it('does not hold a champion’s own popularity against it', () => {
    const candidate: PoolChampion = { championId: 10, games: 20, wins: 10 }
    // Half of the lane's picks are the candidate itself; once it is taken they are gone.
    const target = {
      source: 'lane' as const,
      players: [],
      unknownRole: false,
      champions: [
        { championId: 10, weight: 0.5 },
        { championId: 1, weight: 0.3 },
        { championId: 2, weight: 0.2 }
      ]
    }
    const [pick] = rankPicks([candidate], target, {
      10: [games(1, 1000, 550), games(2, 1000, 520)]
    })
    expect(pick.coverage).toBeCloseTo(1, 12)
    expect(pick.rows).toEqual([
      { championId: 1, weight: expect.closeTo(0.6, 12), games: 1000, winRate: 0.55 },
      { championId: 2, weight: expect.closeTo(0.4, 12), games: 1000, winRate: 0.52 }
    ])
    expect(pick.score).not.toBeNull()
    expect(pick.outlook).toBe('favorable')
  })

  it('never puts a suggested champion before one the player actually plays', () => {
    const own: PoolChampion = { championId: 10, games: 3, wins: 1 }
    const suggested: PoolChampion = { championId: 11, games: 0, wins: 0, suggested: true }
    const other: PoolChampion = { championId: 12, games: 0, wins: 0, suggested: true }
    const target = {
      source: 'locked' as const,
      players: [],
      unknownRole: false,
      champions: [{ championId: 1, weight: 1 }]
    }
    const picks = rankPicks([other, suggested, own], target, {
      10: [games(1, 2000, 900)],
      11: [games(1, 2000, 1200)],
      12: [games(1, 2000, 1100)]
    })
    // The suggestions win the matchup by far; they still come after, best first.
    expect(picks.map((pick) => pick.championId)).toEqual([10, 11, 12])
    expect(picks[1].score!).toBeGreaterThan(picks[0].score!)
  })

  it('knows how likely the lane opponent still picks after the local player', () => {
    const meta = createMetaFixture()
    const exposure = (
      change: (session: ChampSelectSession) => void,
      manual: number | null = null
    ) => {
      const { game, session } = createDraftFixture(420)
      change(session)
      const context = getDraftContext(game, session)!
      return pickCounterExposure(context, buildBlindTargetPool(context, 'middle', meta, manual))
    }
    // Third to pick: two of the five opponents come first, three after.
    expect(exposure(() => {})).toBeCloseTo(0.6, 12)
    expect(exposure((session) => (session.localPlayerCellId = 0))).toBeCloseTo(1, 12)
    expect(exposure((session) => (session.localPlayerCellId = 4))).toBeCloseTo(0.2, 12)
    // The two before have locked in, neither of them a mid laner: all that is left comes after.
    expect(
      exposure((session) => {
        finishBans(session)
        lock(session, 5, 202)
        lock(session, 6, 111)
      })
    ).toBeGreaterThan(0.95)
    // The lane opponent is on the table: nobody can answer the pick any more.
    expect(
      exposure((session) => {
        finishBans(session)
        lock(session, 5, 103)
      })
    ).toBeLessThan(0.05)
    expect(
      exposure((session) => {
        finishBans(session)
        lock(session, 5, 777)
        lock(session, 6, 238)
      }, 777)
    ).toBe(0)
    // The local player has picked: there is nothing left to answer.
    expect(
      exposure((session) => {
        finishBans(session)
        lock(session, 2, 238)
      })
    ).toBe(0)
    // The other side's seats are not listed: the pick order alone still tells.
    expect(exposure((session) => (session.theirTeam = []))).toBeCloseTo(0.6, 12)
  })

  it('counts an identified lane opponent who has not locked in', () => {
    const { game, session } = createDraftFixture(700)
    const context = getDraftContext(game, session)!
    const opponent = context.enemies.find((player) => player.position === 'middle')!
    const target = {
      source: 'client' as const,
      players: [{ player: opponent, weight: 1 }],
      champions: [],
      unknownRole: false
    }
    // Clash: the local player (cell 2) picks fifth; three of the five opponents pick later.
    expect(context.pickOrder).toEqual({ enemyBefore: 2, enemyAfter: 3 })
    expect(pickCounterExposure(context, target)).toBeCloseTo(0.6, 12)
    expect(
      pickCounterExposure(context, {
        ...target,
        players: [{ player: { ...opponent, lockedChampionId: 103 }, weight: 1 }]
      })
    ).toBe(0)
    expect(pickCounterExposure({ ...context, pickOrder: null }, target)).toBe(0)
  })

  it('weighs the bad matchups more while the lane opponent can still answer the pick', () => {
    const safe: PoolChampion = { championId: 10, games: 10, wins: 5 }
    const risky: PoolChampion = { championId: 11, games: 10, wins: 5 }
    const target = {
      source: 'lane' as const,
      players: [],
      unknownRole: false,
      champions: [1, 2, 3, 4, 5].map((championId) => ({ championId, weight: 0.2 }))
    }
    const samples = {
      // Even everywhere.
      10: [1, 2, 3, 4, 5].map((id) => games(id, 2000, 1010)),
      // Better on average, with one matchup that is lost badly.
      11: [games(1, 2000, 868), ...[2, 3, 4, 5].map((id) => games(id, 2000, 1110))]
    }
    const order = (counterExposure: number) =>
      rankPicks([safe, risky], target, samples, { counterExposure }).map((pick) => pick.championId)
    expect(order(0)).toEqual([11, 10])
    expect(order(1)).toEqual([10, 11])
    // Out of range is read as the nearest end.
    expect(order(-3)).toEqual(order(0))
    expect(order(9)).toEqual(order(1))
  })
})
