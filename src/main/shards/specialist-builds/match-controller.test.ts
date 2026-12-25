import { EMPTY_PUUID } from '@shared/constants/common'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type {
  GameflowPhase,
  GameflowSession,
  TeamPlayer
} from '@shared/types/league-client/gameflow'
import { describe, expect, it } from 'vitest'

import { SpecialistMatchController } from './match-controller'

function seat(puuid: string, championId: number, selectedPosition: string, selectedRole = '') {
  return { puuid, championId, selectedPosition, selectedRole } as TeamPlayer
}

function match(phase: GameflowPhase = 'InProgress', gameId = 71) {
  const local = seat('self', 238, 'MIDDLE')
  const enemy = seat('mid', 13, 'middle')
  const flow = {
    phase,
    map: { id: 11 },
    gameData: {
      gameId,
      queue: { gameMode: 'CLASSIC', mapId: 11, numPlayersPerTeam: 5, id: 420 },
      teamOne: [
        seat('top', 86, 'TOP'),
        seat('jg', 64, 'JUNGLE'),
        enemy,
        seat('adc', 22, 'BOTTOM'),
        seat('sup', 267, 'UTILITY')
      ],
      teamTwo: [local, seat('ally', 84, 'TOP')],
      playerChampionSelections: []
    }
  } as unknown as GameflowSession
  return { player: 'self', phase, flow, draft: null as ChampSelectSession | null }
}

function draft() {
  const input = match('ChampSelect')
  input.draft = {
    queueId: 420,
    gameId: 71,
    localPlayerCellId: 1,
    isSpectating: false,
    timer: { phase: 'FINALIZATION' },
    myTeam: [{ puuid: 'self', cellId: 1, championId: 238, assignedPosition: 'middle' }],
    theirTeam: [
      { cellId: 6, championId: 86, assignedPosition: '' },
      { cellId: 7, championId: 13, assignedPosition: '' }
    ],
    actions: [
      [1, 6, 7].map((actorCellId) => ({
        type: 'pick',
        completed: true,
        isInProgress: false,
        actorCellId
      }))
    ]
  } as ChampSelectSession
  return input
}

function loading(phase: GameflowPhase = 'GameStart', id = 71) {
  const input = match(phase, id)
  input.flow.gameData.teamOne = []
  input.flow.gameData.teamTwo = []
  return input
}

describe('Zed99 in-game reference', () => {
  it('bridges the independent draft deletion and gameflow notifications, then corrects the prediction', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    controller.update(picks)
    controller.rememberDraft(71, 86)
    controller.update({ ...picks, draft: null })
    expect(controller.state.current).toBeNull()
    controller.update({ ...picks, phase: 'GameStart', draft: null })
    expect(controller.state.current).toMatchObject({
      opponent: 86,
      reason: 'pending',
      enemies: [86, 13]
    })
    controller.rememberDraft(71, 13)
    controller.update(loading())
    expect(controller.state.current?.opponent).toBe(86)
    controller.update(match())
    expect(controller.state.current).toMatchObject({ opponent: 13, reason: 'assigned' })
  })

  it('keeps a pinned draft build through loading and reconnect only for the matching opponent', () => {
    const controller = new SpecialistMatchController()
    controller.update(draft())
    controller.rememberDraft(71, 13, 10000)
    controller.rememberDraft(70, 13, 20000)
    controller.rememberDraft(71, 999, 30000)
    controller.update(loading('GameStart', 0))
    expect(controller.state.current).toMatchObject({
      gameId: 71,
      opponent: 13,
      reason: 'pending',
      startedAt: 10000
    })
    controller.update({ ...loading(), flow: null })
    controller.update(match())
    controller.update(loading('Reconnect'))
    controller.update(match())
    expect(controller.state.current).toMatchObject({
      opponent: 13,
      reason: 'assigned',
      startedAt: 10000
    })
    const swapped = match()
    swapped.flow.gameData.teamOne[2].selectedPosition = 'TOP'
    swapped.flow.gameData.teamOne[0].selectedPosition = 'MIDDLE'
    controller.update(swapped)
    expect(controller.state.current).toMatchObject({
      opponent: 86,
      reason: 'assigned',
      startedAt: null
    })
    controller.update(match())
    expect(controller.state.current?.startedAt).toBeNull()
  })

  it('does not lose a game when the mid seat arrives before the champion id, or keep it after a confirmed change', () => {
    const controller = new SpecialistMatchController()
    controller.update(draft())
    controller.rememberDraft(71, 13, 10000)
    const loadingSeat = match('GameStart')
    loadingSeat.flow.gameData.teamOne[2].championId = 0
    controller.update(loadingSeat)
    expect(controller.state.current).toMatchObject({
      opponent: 13,
      reason: 'pending',
      startedAt: 10000
    })
    controller.update(match())
    expect(controller.state.current).toMatchObject({
      opponent: 13,
      reason: 'assigned',
      startedAt: 10000
    })
    const correction = match()
    correction.flow.gameData.teamOne[2].championId = 105
    controller.update(correction)
    expect(controller.state.current).toMatchObject({
      opponent: 105,
      reason: 'assigned',
      startedAt: null
    })
    controller.update(loadingSeat)
    expect(controller.state.current?.enemies).not.toContain(13)
  })

  it('handles a last trade after the phase notification and forgets a cancelled reference', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    controller.update(picks)
    controller.rememberDraft(71, 13, 10000)
    controller.rememberDraft(71, 13, null)
    const transition = { ...picks, phase: 'GameStart' as const }
    controller.update(transition)
    expect(controller.state.current).toMatchObject({ opponent: 13, startedAt: null })
    picks.draft!.theirTeam[0].assignedPosition = 'middle'
    controller.update(transition)
    expect(controller.state.current).toMatchObject({ opponent: 86, reason: 'pending' })
    picks.draft!.myTeam[0].championId = 105
    controller.update(transition)
    controller.update(loading())
    expect(controller.state.current).toBeNull()
  })

  it('only carries completed seats, including finalization queues with no pick actions', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.actions[0][1].completed = false
    controller.update(picks)
    controller.rememberDraft(71, 86)
    controller.update(loading())
    expect(controller.state.current).toMatchObject({ opponent: null, enemies: [13] })
    picks.draft!.actions = []
    picks.draft!.theirTeam[1].assignedPosition = 'Middle'
    controller.update(picks)
    controller.update(loading())
    expect(controller.state.current).toMatchObject({ opponent: 13, reason: 'pending' })
    picks.draft!.myTeam[0].championId = 84
    controller.update(picks)
    controller.update(loading())
    expect(controller.state.current).toBeNull()
  })

  it('recovers when opened in the middle of a game from either side and a separate selection list', () => {
    const controller = new SpecialistMatchController()
    const input = match('Reconnect')
    const data = input.flow.gameData
    const original = data.teamOne
    data.teamOne = data.teamTwo
    data.teamTwo = original
    data.teamTwo[0] = seat('mirror', 238, 'TOP')
    for (const player of [data.teamOne[0], data.teamTwo[2]]) {
      data.playerChampionSelections.push({
        puuid: player.puuid,
        championId: player.championId,
        spell1Id: 4,
        spell2Id: 14,
        selectedSkinIndex: 0
      })
      player.championId = 0
    }
    data.teamOne[0].selectedPosition = ''
    data.teamOne[0].selectedRole = 'MIDDLE.SECONDARY.TOP.MIDDLE'
    data.teamTwo[2].selectedPosition = 'NONE'
    data.teamTwo[2].selectedRole = 'MIDDLE.AUTOFILL.BOTTOM.TOP'
    controller.update(input)
    expect(controller.state.current).toMatchObject({
      opponent: 13,
      enemies: [64, 13, 22, 267],
      reason: 'assigned'
    })
  })

  it('never calls a different position or a duplicate mid the lane opponent', () => {
    const controller = new SpecialistMatchController()
    controller.update(draft())
    controller.rememberDraft(71, 86)
    const input = match()
    const enemies = input.flow.gameData.teamOne
    enemies[2] = seat('mid', 13, '', 'NONE.UNSELECTED.MIDDLE.TOP')
    controller.update(input)
    expect(controller.state.current?.opponent).toBeNull()
    enemies[2].selectedPosition = 'MIDDLE'
    controller.update(input)
    expect(controller.state.current?.opponent).toBe(13)
    enemies[3].selectedPosition = 'MIDDLE'
    controller.update(input)
    expect(controller.state.current?.opponent).toBeNull()
    controller.preview(71, 22)
    expect(controller.state.current).toMatchObject({ opponent: 22, reason: 'preview' })
    controller.preview(71, 0)
    expect(controller.state.current?.opponent).toBeNull()
  })

  it('keeps a chosen game across reconnection and rejects stale changes from another window or game', () => {
    const controller = new SpecialistMatchController()
    controller.update(match())
    controller.preview(71, 86)
    controller.select(71, 86, 10000)
    controller.select(71, 13, 90000)
    controller.preview(71, 999)
    controller.update(loading('Reconnect'))
    controller.update(match())
    expect(controller.state.current).toMatchObject({
      opponent: 86,
      startedAt: 10000,
      reason: 'preview'
    })
    controller.preview(71, 0)
    expect(controller.state.current).toMatchObject({
      opponent: 13,
      startedAt: null,
      reason: 'assigned'
    })
    controller.select(71, 13, 50000)
    controller.update(loading('GameStart', 72))
    expect(controller.state.current).toBeNull()
    controller.update(match('InProgress', 72))
    controller.select(71, 13, 10000)
    controller.preview(71, 22)
    expect(controller.state.current).toMatchObject({ gameId: 72, opponent: 13, startedAt: null })
  })

  it('drops stale previews on trades, account changes and game end even if the roster was cached', () => {
    const controller = new SpecialistMatchController()
    const input = match()
    controller.update(input)
    controller.preview(71, 86)
    input.flow.gameData.teamOne[0].championId = 92
    controller.update(input)
    expect(controller.state.current?.opponent).toBe(13)
    for (const player of ['other', EMPTY_PUUID, undefined]) {
      controller.update(input)
      controller.update({ ...input, player })
      expect(controller.state.current).toBeNull()
    }
    controller.update(input)
    controller.update({ ...input, phase: 'WaitingForStats' })
    expect(controller.state.current).toBeNull()
    controller.update(loading('Reconnect'))
    expect(controller.state.current).toBeNull()
  })

  it('stays out of spectate, other maps or modes and other champions, and needs a known lane to recover without a draft', () => {
    const controller = new SpecialistMatchController()
    const input = match()
    const data = input.flow.gameData
    controller.update(input)
    expect(controller.state.current).toMatchObject({ lane: 'middle', opponent: 13 })
    controller.update({ ...input, phase: 'WatchInProgress' })
    expect(controller.state.current).toBeNull()
    data.queue.gameMode = 'KIWI'
    controller.update(input)
    expect(controller.state.current).toBeNull()
    data.queue.gameMode = 'CLASSIC'
    input.flow.map.id = 12
    controller.update(input)
    expect(controller.state.current).toBeNull()
    input.flow.map.id = 11
    data.teamTwo[0] = seat('self', 13, 'MIDDLE')
    controller.update(input)
    expect(controller.state.current).toBeNull()
    data.teamTwo[0] = seat('self', 238, '')
    controller.update(input)
    expect(controller.state.current).toBeNull()
  })
})

// The roster of match() with the local Zed in another position.
function laneMatch(position: string, phase: GameflowPhase = 'InProgress') {
  const input = match(phase)
  input.flow.gameData.teamTwo = [
    seat('self', 238, position),
    seat('ally', 84, position === 'TOP' ? 'MIDDLE' : 'TOP')
  ]
  return input
}

describe('Zed99 in-game reference outside mid', () => {
  it.each([
    ['TOP', 'top', 86],
    ['JUNGLE', 'jungle', 64],
    ['BOTTOM', 'bottom', 22],
    ['UTILITY', 'utility', 267]
  ] as const)(
    'recovers a %s Zed opened in the middle of a game with the one enemy of that lane',
    (position, lane, enemy) => {
      const controller = new SpecialistMatchController()
      controller.update(laneMatch(position, 'Reconnect'))
      expect(controller.state.current).toMatchObject({
        lane,
        opponent: enemy,
        reason: 'assigned',
        enemies: [86, 64, 13, 22, 267]
      })
    }
  )

  it('carries a top-lane draft through loading and lets the live roster confirm the top enemy', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = 'top'
    controller.update(picks)
    // What the champ select card had guessed for the top lane.
    controller.rememberDraft(71, 13)
    controller.update(loading())
    expect(controller.state.current).toMatchObject({ lane: 'top', opponent: 13, reason: 'pending' })
    controller.update(laneMatch('TOP'))
    expect(controller.state.current).toMatchObject({
      lane: 'top',
      opponent: 86,
      reason: 'assigned'
    })
    controller.update(loading('Reconnect'))
    expect(controller.state.current).toMatchObject({ lane: 'top', opponent: 86, reason: 'pending' })
  })

  it('carries only a locked seat of my lane out of champ select, never the enemy of another lane', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = 'top'
    picks.draft!.theirTeam[0].assignedPosition = 'top'
    picks.draft!.theirTeam[1].assignedPosition = 'middle'
    controller.update(picks)
    controller.update(loading())
    expect(controller.state.current).toMatchObject({ lane: 'top', opponent: 86, reason: 'pending' })

    const hovering = new SpecialistMatchController()
    picks.draft!.actions[0][1].completed = false
    hovering.update(picks)
    hovering.rememberDraft(71, 13)
    hovering.update(loading())
    expect(hovering.state.current).toMatchObject({ lane: 'top', opponent: null, enemies: [13] })
  })

  it('keeps the card for a game without lanes once its champ select was seen, and only then', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = ''
    controller.update(picks)
    controller.rememberDraft(71, 13)
    controller.update(loading())
    expect(controller.state.current).toMatchObject({ lane: null, opponent: 13, reason: 'pending' })
    const live = match()
    for (const player of [...live.flow.gameData.teamOne, ...live.flow.gameData.teamTwo])
      player.selectedPosition = 'NONE'
    controller.update(live)
    expect(controller.state.current).toMatchObject({
      lane: null,
      opponent: 13,
      reason: 'pending',
      enemies: [86, 64, 13, 22, 267]
    })
    const opened = new SpecialistMatchController()
    opened.update(live)
    expect(opened.state.current).toBeNull()
  })

  it('trusts the live seat over the draft, and gives up the lane when two allies claim it', () => {
    const controller = new SpecialistMatchController()
    controller.update(draft())
    controller.update(laneMatch('TOP'))
    expect(controller.state.current).toMatchObject({
      lane: 'top',
      opponent: 86,
      reason: 'assigned'
    })
    const doubled = laneMatch('TOP')
    doubled.flow.gameData.teamTwo[1].selectedPosition = 'TOP'
    controller.update(doubled)
    expect(controller.state.current).toMatchObject({ lane: null, opponent: 86, reason: 'pending' })
  })

  it('keeps the lane the player switched to in champion select, with the enemy of that lane', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = 'top'
    controller.update(picks)
    // The card followed mid (the lane switch in the matchup panel) and settled on the enemy mid.
    controller.rememberDraft(71, 13, null, 'middle')
    controller.update(loading())
    expect(controller.state.current).toMatchObject({
      lane: 'middle',
      opponent: 13,
      reason: 'pending'
    })
    // The client still calls the seat top, as it did when the lane was chosen. The ally it
    // calls mid is the one the player traded with, not a second claim on the lane.
    controller.update(laneMatch('TOP'))
    expect(controller.state.current).toMatchObject({
      lane: 'middle',
      opponent: 13,
      reason: 'assigned'
    })
    controller.update(loading('Reconnect'))
    controller.update(laneMatch('TOP'))
    expect(controller.state.current).toMatchObject({
      lane: 'middle',
      opponent: 13,
      reason: 'assigned'
    })
  })

  it('follows the client again once its own data names another lane for the seat', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = 'top'
    controller.update(picks)
    controller.rememberDraft(71, 13, null, 'middle')
    controller.update(laneMatch('TOP'))
    expect(controller.state.current).toMatchObject({ lane: 'middle', opponent: 13 })
    // The client moved the seat itself: news the earlier choice knew nothing about.
    controller.update(laneMatch('JUNGLE'))
    expect(controller.state.current).toMatchObject({
      lane: 'jungle',
      opponent: 64,
      reason: 'assigned'
    })
    // The dropped choice does not come back while the seat is loading again.
    const reloading = laneMatch('JUNGLE')
    reloading.flow.gameData.teamTwo[0].selectedPosition = ''
    controller.update(reloading)
    expect(controller.state.current).toMatchObject({ lane: 'jungle', opponent: 64 })
  })

  it('reads the locked draft for the chosen lane at once, without waiting for another push', () => {
    const controller = new SpecialistMatchController()
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = 'top'
    picks.draft!.theirTeam[0].assignedPosition = 'top'
    picks.draft!.theirTeam[1].assignedPosition = 'middle'
    controller.update(picks)
    controller.rememberDraft(71, 13, null, 'middle')
    // Seen from the top seat the enemy mid is "another lane". Seen from the chosen lane it is mine.
    controller.update(loading())
    expect(controller.state.current).toMatchObject({
      lane: 'middle',
      opponent: 13,
      reason: 'pending'
    })
  })

  it('takes a lane equal to the seat, for another game or not a lane at all as no choice', () => {
    const picks = draft()
    picks.draft!.myTeam[0].assignedPosition = 'top'
    // The card simply followed the client's lane: the live seat still wins.
    const same = new SpecialistMatchController()
    same.update(picks)
    same.rememberDraft(71, 13, null, 'top')
    same.update(match())
    expect(same.state.current).toMatchObject({ lane: 'middle', opponent: 13, reason: 'assigned' })
    for (const [gameId, lane] of [
      [70, 'middle'],
      [71, 'roam'],
      [71, null]
    ] as const) {
      const controller = new SpecialistMatchController()
      controller.update(picks)
      controller.rememberDraft(gameId, 13, null, lane)
      controller.update(laneMatch('TOP'))
      expect(controller.state.current).toMatchObject({ lane: 'top', opponent: 86 })
    }
  })

  it('logs the in-game card once per change, with game and champion numbers only', () => {
    const lines: string[] = []
    const controller = new SpecialistMatchController((line) => lines.push(line))
    controller.update(draft())
    controller.rememberDraft(71, 13)
    expect(lines).toEqual([])
    controller.update(loading())
    controller.update(loading())
    controller.update(match())
    controller.update(match())
    controller.preview(71, 86)
    controller.update({ ...match(), phase: 'WaitingForStats' })
    controller.update({ ...match(), phase: 'WaitingForStats' })
    expect(lines).toEqual([
      'In-game card: game=71 lane=middle opponent=13 reason=pending',
      'In-game card: game=71 lane=middle opponent=13 reason=assigned',
      'In-game card: game=71 lane=middle opponent=86 reason=preview',
      'In-game card hidden'
    ])
    expect(lines.join()).not.toContain('self')
  })
})
