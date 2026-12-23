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

  it('stays out of spectate, other maps or modes, other roles and other champions', () => {
    const controller = new SpecialistMatchController()
    const input = match()
    const data = input.flow.gameData
    controller.update(input)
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
    data.teamTwo[0] = seat('self', 238, 'JUNGLE')
    controller.update(input)
    expect(controller.state.current).toBeNull()
    data.teamTwo[0] = seat('self', 13, 'MIDDLE')
    controller.update(input)
    expect(controller.state.current).toBeNull()
    data.teamTwo[0] = seat('self', 238, '')
    controller.update(input)
    expect(controller.state.current).toBeNull()
  })
})
