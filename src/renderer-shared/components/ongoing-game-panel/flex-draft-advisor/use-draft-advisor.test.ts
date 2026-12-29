import type { OngoingGameProviderValue } from '@renderer-shared/providers/ongoing-game/types'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import type {
  ChampionDataDetails,
  ChampionDataLoadResult,
  ChampionDataOverview
} from '@shared/data-adapter/champion-data'
import {
  type DraftAdviceRecordDto,
  type DraftAdviceSnapshot,
  type DraftManualChoices,
  sanitizeDraftAdviceSnapshot,
  sanitizeDraftManualChoices
} from '@shared/shards/draft-journal'
import { computeDraftScoreboard } from '@shared/shards/draft-journal/scoreboard'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type EffectScope, effectScope, nextTick, reactive } from 'vue'

import { guessLaneOpponent, pickVersus, useDraftAdviceJournal } from './advice-journal'
import { championOpponent } from './blind-model'
import {
  createDraftFixture,
  createMatchupFixture,
  createMetaFixture,
  historyFixture
} from './fixtures'
import { type ChampionMastery, DRAFT_ROLES } from './model'
import { useSharedDraftChoices } from './shared-choices'
import { useDraftAdvisor } from './use-draft-advisor'

let game: OngoingGameProviderValue
let scope: EffectScope
const source = vi.hoisted(() => ({
  loadPatches: vi.fn(),
  loadDetails: vi.fn(),
  loadOverview: vi.fn()
}))
vi.mock('@renderer-shared/providers/ongoing-game', () => ({ useOngoingGameProvider: () => game }))
vi.mock('@renderer-shared/shards', () => ({ useInstance: () => source }))
vi.mock('@renderer-shared/shards/champion-data', () => ({ ChampionDataRenderer: class {} }))

function response(championId: number): ChampionDataLoadResult<ChampionDataDetails> {
  return {
    status: 'success',
    preferredSource: 'opgg',
    effectiveSource: 'opgg',
    fallbackReason: null,
    attempts: [],
    data: {
      championId,
      metadata: { source: 'opgg', mode: 'ranked', patch: '16.18' },
      summary: { championId, position: 'middle' },
      sections: {
        positions: [{ position: 'middle' }],
        matchups: [{ championId: 105, performance: { games: 1000, wins: 540 } }]
      }
    } as ChampionDataDetails
  }
}

/** The lanes' statistics as the source answers them, built from the sample lanes. */
function overviewResponse(patch: string): ChampionDataLoadResult<ChampionDataOverview> {
  const lanes = createMetaFixture(patch).lanes
  const champions = new Map<number, ChampionDataOverview['sections']['champions'][number]>()
  for (const role of DRAFT_ROLES)
    for (const row of lanes[role]) {
      const item = champions.get(row.championId) ?? {
        championId: row.championId,
        position: 'all',
        counterChampionIds: [],
        performance: {} as never,
        positions: []
      }
      item.positions!.push({
        position: role,
        share: row.share,
        performance: {
          games: row.games,
          winRate: row.winRate,
          pickRate: row.pickRate,
          banRate: row.banRate,
          strengthTier: row.tier
        } as never
      })
      champions.set(row.championId, item)
    }
  return {
    status: 'success',
    preferredSource: 'opgg',
    effectiveSource: 'opgg',
    fallbackReason: null,
    attempts: [],
    data: {
      metadata: { source: 'opgg', mode: 'ranked', patch, dataDate: null, updatedAt: null },
      sections: { champions: [...champions.values()] }
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  setActivePinia(createPinia())
  const fixture = createDraftFixture()
  game = reactive(fixture.game)
  game.draftMatchHistory['player-2'] = {
    source: 'sgp',
    queueId: 710,
    scannedCount: 2,
    scanLimit: 50,
    data: historyFixture('player-2', [13, 13])
  }
  game.draftMatchHistory['player-7'] = {
    source: 'sgp',
    queueId: 710,
    scannedCount: 2,
    scanLimit: 50,
    data: historyFixture('player-7', [105, 105])
  }
  const store = useLeagueClientStore()
  store.champSelect.session = fixture.session
  store.champSelect.currentPickableChampionIds = new Set([13, 103])
  store.champSelect.currentBannableChampionIds = new Set([105])
  source.loadPatches.mockResolvedValue({
    status: 'success',
    effectiveSource: 'opgg',
    data: ['16.18']
  })
  source.loadDetails.mockImplementation(async (_query, id) => response(id))
  source.loadOverview.mockImplementation(async (query) => overviewResponse(query.patch))
  scope = effectScope()
})

afterEach(() => {
  scope.stop()
  vi.useRealTimers()
})

describe('live draft advice lifecycle', () => {
  it('stops protecting old comfort picks and hover after locking while retaining the manual pool', () => {
    const fixture = createDraftFixture(700)
    Object.assign(game, fixture.game)
    game.draftMatchHistory['player-8'] = {
      source: 'sgp',
      queueId: 700,
      scannedCount: 10,
      scanLimit: 50,
      data: historyFixture('player-8', Array(10).fill(103), 'bottom', Date.now(), 700)
    }
    const store = useLeagueClientStore()
    store.champSelect.session = fixture.session
    store.champSelect.currentPickableChampionIds = new Set([13, 103])
    store.champSelect.currentBannableChampionIds = new Set([103])
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.comfortable.value = [13, 103]
    expect(advisor.bans.value).toEqual([])

    const session = store.champSelect.session!
    session.myTeam[2].championId = 13
    session.myTeam[2].championPickIntent = 103
    for (const action of session.actions.slice(0, 12).flat()) {
      action.completed = true
      action.isInProgress = false
    }
    session.actions[12][0].isInProgress = true
    store.champSelect.session = { ...session }
    expect(advisor.picks.value.map((pick) => pick.championId)).toEqual([13])
    expect(advisor.comfortable.value).toEqual([13, 103])
    expect(advisor.bans.value.map((ban) => ban.championId)).toContain(103)
  })

  it('updates the unpicked opponent pool when disabled champions change but retains actual locks', () => {
    const store = useLeagueClientStore()
    game.draftMatchHistory['player-7'].data = historyFixture('player-7', [105, 105, 105, 7, 7, 7])
    const advisor = scope.run(() => useDraftAdvisor())!
    expect(advisor.target.value?.champions.map((champion) => champion.championId)).toEqual([105, 7])
    store.champSelect.disabledChampionIds = new Set([105])
    expect(advisor.target.value?.champions).toEqual([{ championId: 7, weight: 1 }])
    store.champSelect.disabledChampionIds = new Set()
    expect(advisor.target.value?.champions.map((champion) => champion.championId)).toEqual([105, 7])

    store.champSelect.disabledChampionIds = new Set([105])
    const session = store.champSelect.session!
    session.theirTeam[2].championId = 105
    session.actions.push([
      {
        actorCellId: 7,
        championId: 105,
        completed: true,
        id: 30,
        isAllyAction: false,
        isInProgress: false,
        type: 'pick',
        duration: 30_000,
        pickTurn: 7
      }
    ])
    store.champSelect.session = { ...session }
    expect(advisor.target.value?.champions).toEqual([{ championId: 105, weight: 1 }])
  })

  it('uses the selected self role for ally ban cost without changing teammate assignments', () => {
    const store = useLeagueClientStore()
    store.champSelect.currentPickableChampionIds = new Set([13, 24])
    store.champSelect.currentBannableChampionIds = new Set([13, 105])
    const ownHistory = historyFixture('player-2', [...Array(10).fill(13), ...Array(10).fill(24)])
    for (const entry of ownHistory) {
      if (entry.source === 'sgp' && entry.data.json.participants[0].championId === 24)
        entry.data.json.participants[0].teamPosition = 'TOP'
    }
    game.draftMatchHistory['player-2'].data = ownHistory
    for (const [puuid, championId, role] of [
      ['player-0', 105, 'top'],
      ['player-5', 105, 'top'],
      ['player-7', 13, 'middle']
    ] as const) {
      game.draftMatchHistory[puuid] = {
        source: 'sgp',
        queueId: 710,
        scannedCount: 12,
        scanLimit: 50,
        data: historyFixture(puuid, Array(12).fill(championId), role)
      }
    }
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.comfortable.value = [24]
    const ownMiddleCost = advisor.bans.value.find((ban) => ban.championId === 13)!.allyCost
    const teammateTopCost = advisor.bans.value.find((ban) => ban.championId === 105)!.allyCost
    expect(ownMiddleCost).toBeGreaterThan(0)
    expect(teammateTopCost).toBeGreaterThan(0)

    advisor.selectedRole.value = 'top'
    expect(advisor.bans.value.find((ban) => ban.championId === 13)!.allyCost).toBe(0)
    expect(advisor.bans.value.find((ban) => ban.championId === 105)!.allyCost).toBeCloseTo(
      teammateTopCost,
      12
    )
    expect(advisor.context.value?.self.position).toBe('middle')
    expect(
      advisor.context.value?.allies.find((player) => player.puuid === 'player-0')?.position
    ).toBe('top')

    advisor.selectedRole.value = null
    expect(advisor.bans.value.find((ban) => ban.championId === 13)!.allyCost).toBe(ownMiddleCost)
  })

  it('keeps an explicitly chosen comfort champion out of bans when temporarily unpickable', () => {
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.comfortable.value = [105]
    expect(advisor.picks.value).toEqual([])
    expect(advisor.bans.value.map((ban) => ban.championId)).not.toContain(105)
    advisor.comfortable.value = null
    expect(advisor.bans.value.map((ban) => ban.championId)).toContain(105)
  })

  it('adds an older main known from the champion mastery in a draft with identified opponents', async () => {
    source.loadOverview.mockImplementation(async (query) => overviewResponse(query.patch))
    ;(game.championMastery as Record<string, unknown>)['player-2'] = {
      103: { championId: 103, championPoints: 150_000, lastPlayTime: Date.now() }
    }
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value.map((pick) => pick.championId).sort((a, b) => a - b)).toEqual([
      13, 103
    ])
    expect(advisor.picks.value.find((pick) => pick.championId === 103)).toMatchObject({
      fromMastery: true,
      masteryPoints: 150_000
    })
    // The player's own champions stay out of the ban planning.
    expect(advisor.bans.value.some((ban) => ban.championId === 103)).toBe(false)
  })

  it('exposes self and ally history failures, scan progress and retry alongside enemy status', async () => {
    const retry = vi.fn()
    Object.assign(game, { retryDraftHistories: retry })
    game.draftMatchHistoryLoadingState['player-2'] = 'error'
    game.draftMatchHistoryLoadingState['player-0'] = 'waiting'
    game.draftMatchHistoryLoadingState['player-1'] = 'loading'
    const advisor = scope.run(() => useDraftAdvisor())!
    expect(advisor.historyStatuses.value['player-2']).toBe('error')
    expect(advisor.historyStatuses.value['player-0']).toBe('waiting')
    expect(advisor.historyScans.value['player-2']).toMatchObject({
      source: 'sgp',
      scannedCount: 2
    })
    expect(advisor.historyLoading.value).toBe(true)
    expect(advisor.playerNames.value['player-0']).toBe('玩家1#TEST')
    advisor.retryHistories()
    expect(retry).toHaveBeenCalledOnce()
    game.draftMatchHistoryLoadingState['player-2'] = 'loaded'
    await nextTick()
    expect(advisor.historyStatuses.value['player-2']).toBe('ready')
  })

  it('reranks equal matchups as known ally classes change without refetching statistics', async () => {
    const store = useLeagueClientStore()
    store.champSelect.currentPickableChampionIds = new Set([13, 111])
    store.gameData.champions = {
      13: { id: 13, name: 'Ryze', alias: 'Ryze', squarePortraitPath: '', roles: ['mage'] },
      111: {
        id: 111,
        name: 'Nautilus',
        alias: 'Nautilus',
        squarePortraitPath: '',
        roles: ['tank', 'support']
      },
      103: {
        id: 103,
        name: 'Ahri',
        alias: 'Ahri',
        squarePortraitPath: '',
        roles: ['mage', 'assassin']
      },
      202: { id: 202, name: 'Jhin', alias: 'Jhin', squarePortraitPath: '', roles: ['marksman'] },
      89: {
        id: 89,
        name: 'Leona',
        alias: 'Leona',
        squarePortraitPath: '',
        roles: ['tank', 'support']
      }
    }
    // The same practice and the same results on both, so only the team's needs tell them apart.
    const ownHistory = historyFixture('player-2', [13, 111, 13, 111])
    ownHistory.forEach((entry, index) => {
      if (entry.source !== 'sgp') return
      entry.data.json.gameCreation = Date.now() - 3_600_000
      entry.data.json.participants[0].win = index < 2
    })
    game.draftMatchHistory['player-2'].data = ownHistory
    const session = store.champSelect.session!
    for (const [cellId, championId] of [
      [0, 103],
      [1, 202]
    ]) {
      session.myTeam[cellId].championId = championId
      session.actions.push([
        {
          actorCellId: cellId,
          championId,
          completed: true,
          id: 30 + cellId,
          isAllyAction: true,
          isInProgress: false,
          type: 'pick',
          duration: 30_000,
          pickTurn: cellId
        }
      ])
    }
    store.champSelect.session = { ...session }
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value[0].championId).toBe(111)
    expect(advisor.picks.value[0].composition.signals).toContain('adds-frontline')
    store.champSelect.session = {
      ...store.champSelect.session!,
      myTeam: session.myTeam.map((p) => (p.cellId === 0 ? { ...p, championId: 89 } : p))
    }
    await nextTick()
    expect(advisor.picks.value[0].championId).toBe(13)
    await vi.advanceTimersByTimeAsync(300)
    expect(source.loadDetails).toHaveBeenCalledTimes(2)
  })

  it('uses dedicated queue histories for all allies and distinguishes missing, empty, failed and hidden opponents', async () => {
    const retry = vi.fn()
    Object.assign(game, { retryDraftHistories: retry })
    game.matchHistory['player-5'] = { data: historyFixture('player-5', [24, 24]) }
    game.draftMatchHistory['player-0'] = {
      source: 'sgp',
      queueId: 710,
      scannedCount: 2,
      scanLimit: 50,
      data: historyFixture('player-0', [24, 24], 'top')
    }
    game.draftMatchHistory['player-6'] = {
      source: 'lcu',
      queueId: 710,
      scannedCount: 200,
      scanLimit: 200,
      data: historyFixture('player-6', [64, 64], 'jungle', Date.now(), 700)
    }
    game.draftMatchHistoryLoadingState['player-8'] = 'error'
    game.draftMatchHistoryLoadingState['player-9'] = 'waiting'
    const advisor = scope.run(() => useDraftAdvisor())!
    expect(advisor.histories.value['player-0'].games).toBe(2)
    expect(advisor.histories.value['player-5'].games).toBe(0)
    expect(advisor.historyStatuses.value).toMatchObject({
      'player-5': 'pending',
      'player-6': 'empty',
      'player-7': 'ready',
      'player-8': 'error',
      'player-9': 'waiting'
    })
    expect(advisor.historyScans.value['player-6']).toMatchObject({
      source: 'lcu',
      scannedCount: 200
    })
    advisor.retryHistories()
    expect(retry).toHaveBeenCalledTimes(1)
    const store = useLeagueClientStore()
    store.champSelect.session = {
      ...store.champSelect.session!,
      theirTeam: store.champSelect.session!.theirTeam.map((player) =>
        player.puuid === 'player-8' ? { ...player, nameVisibilityType: 'HIDDEN' } : player
      )
    }
    await nextTick()
    expect(advisor.historyStatuses.value['player-8']).toBeUndefined()
    if (game.queryStage.phase === 'champ-select') game.queryStage.gameInfo.queueId = 400
    store.champSelect.session!.queueId = 400
    await nextTick()
    expect(advisor.context.value).toBeNull()
    advisor.retryHistories()
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('refreshes statistics at the first five-minute interval even after slow initial loading', async () => {
    source.loadPatches.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return { status: 'success', effectiveSource: 'opgg', data: ['16.18'] }
    })
    let wins = 540
    source.loadDetails.mockImplementation(async (_query, id) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const loaded = response(id)
      if (loaded.status === 'success') loaded.data.sections.matchups![0].performance.wins = wins
      return loaded
    })
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(3000)
    expect(advisor.result.value.samples[13][0].wins).toBe(540)
    wins = 460
    advisor.retry()
    await vi.advanceTimersByTimeAsync(300)
    expect(source.loadDetails).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(advisor.result.value.samples[13][0].wins).toBe(460)
    expect(source.loadPatches).toHaveBeenCalledTimes(2)
    expect(source.loadDetails).toHaveBeenCalledTimes(2)
  })

  it('distinguishes visible Riot IDs while keeping streamer aliases anonymous', async () => {
    const store = useLeagueClientStore()
    store.champSelect.session = {
      ...store.champSelect.session!,
      theirTeam: store.champSelect.session!.theirTeam.map((player, index) => ({
        ...player,
        gameName: 'SameName',
        tagLine: `TAG${index}`
      }))
    }
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.selectedOpponent.value = 'player-7'
    expect(advisor.playerNames.value['player-7']).toBe('SameName#TAG2')
    Object.assign(game, { streamerMode: true })
    await nextTick()
    expect(advisor.context.value?.enemies.map((p) => advisor.playerNames.value[p.puuid])).toEqual([
      '#1',
      '#2',
      '#3',
      '#4',
      '#5'
    ])
    expect(Object.values(advisor.playerNames.value).every((name) => /^#\d+$/.test(name))).toBe(true)
    expect(advisor.selectedOpponent.value).toBe('player-7')
    expect(advisor.target.value?.players[0].player.puuid).toBe('player-7')
  })

  it('switches to Clash with its own histories and choices, then hides for ARAM Clash', async () => {
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.selectedRole.value = 'middle'
    advisor.selectedOpponent.value = 'player-7'
    advisor.comfortable.value = [13]
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value[0].championId).toBe(13)
    const fixture = createDraftFixture(700)
    // Even if the client reuses selection identifiers, queue-scoped choices must reset.
    Object.assign(game, { queryStage: fixture.game.queryStage })
    useLeagueClientStore().champSelect.session = fixture.session
    await nextTick()
    expect(advisor.context.value?.queueId).toBe(700)
    expect(advisor.comfortable.value).toBeNull()
    expect(advisor.selectedRole.value).toBeNull()
    expect(advisor.selectedOpponent.value).toBeNull()
    expect(advisor.histories.value['player-2'].games).toBe(0)
    expect(advisor.picks.value).toEqual([])
    expect(advisor.bans.value).toEqual([])
    game.draftMatchHistory['player-2'] = {
      source: 'sgp',
      queueId: 700,
      scannedCount: 2,
      scanLimit: 50,
      data: historyFixture('player-2', [103, 103], 'middle', Date.now(), 700)
    }
    game.draftMatchHistory['player-7'] = {
      source: 'sgp',
      queueId: 700,
      scannedCount: 2,
      scanLimit: 50,
      data: historyFixture('player-7', [105, 105], 'middle', Date.now(), 700)
    }
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value[0]).toMatchObject({ championId: 103, coverage: 1 })
    expect(advisor.bans.value[0].championId).toBe(105)
    if (game.queryStage.phase === 'champ-select') {
      game.queryStage.gameInfo.queueId = 720
      game.queryStage.gameInfo.gameMode = 'ARAM'
    }
    useLeagueClientStore().champSelect.session!.queueId = 720
    await nextTick()
    expect(advisor.context.value).toBeNull()
    expect(advisor.picks.value).toEqual([])
    expect(advisor.result.value.samples).toEqual({})
  })

  it('loads premade five advice and clears it when switching to a queue without an advisor', async () => {
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value[0]).toMatchObject({ championId: 13, coverage: 1 })
    expect(advisor.result.value.patch).toBe('16.18')
    Object.assign(game, {
      queryStage: {
        phase: 'champ-select',
        gameInfo: { queueId: 400, queueType: 'NORMAL', gameMode: 'CLASSIC', gameId: 101 }
      }
    })
    useLeagueClientStore().champSelect.session!.queueId = 400
    await nextTick()
    expect(advisor.context.value).toBeNull()
    expect(advisor.picks.value).toEqual([])
    expect(advisor.result.value.samples).toEqual({})
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(source.loadDetails).toHaveBeenCalledTimes(1)
  })

  it('does not let a slow, cancelled response overwrite changed comfort picks', async () => {
    let finish!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    source.loadDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    advisor.comfortable.value = [103]
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value[0].championId).toBe(103)
    finish(response(13))
    await vi.advanceTimersByTimeAsync(1)
    expect(advisor.result.value.samples[13]).toBeUndefined()
    expect(advisor.result.value.samples[103]).toHaveLength(1)
    expect(advisor.loading.value).toBe(false)
  })

  it('discards late lane statistics after a role change', async () => {
    let finish!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    source.loadDetails.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    game.draftMatchHistory['player-5'] = {
      source: 'sgp',
      queueId: 710,
      scannedCount: 2,
      scanLimit: 50,
      data: historyFixture('player-5', [105, 105], 'top')
    }
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.comfortable.value = [13]
    await vi.advanceTimersByTimeAsync(300)
    source.loadDetails.mockImplementation(async (_query, id) => {
      const loaded = response(id)
      if (loaded.status === 'success') {
        loaded.data.summary.position = 'top'
        loaded.data.sections.positions = [
          { position: 'top' }
        ] as ChampionDataDetails['sections']['positions']
        loaded.data.sections.matchups![0].performance.wins = 460
      }
      return loaded
    })
    advisor.selectedRole.value = 'top'
    expect(advisor.picks.value[0].score).toBeNull()
    await vi.advanceTimersByTimeAsync(300)
    finish(response(13))
    await vi.advanceTimersByTimeAsync(1)
    expect(advisor.result.value.samples[13][0].wins).toBe(460)
    expect(advisor.picks.value[0].outlook).toBe('unfavorable')
    expect(source.loadDetails.mock.calls[1][0].position).toBe('top')
  })

  it('applies an in-flight full matchup response to the newly selected opponent', async () => {
    let finish!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    source.loadDetails.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    game.draftMatchHistory['player-5'] = {
      source: 'sgp',
      queueId: 710,
      scannedCount: 2,
      scanLimit: 50,
      data: historyFixture('player-5', [7, 7])
    }
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    advisor.selectedOpponent.value = 'player-5'
    const loaded = response(13)
    if (loaded.status === 'success') {
      loaded.data.sections.matchups!.push({
        championId: 7,
        relationship: 'unfavorable',
        performance: { games: 1000, wins: 400 } as never
      })
    }
    finish(loaded)
    await vi.advanceTimersByTimeAsync(1)
    expect(advisor.picks.value[0]).toMatchObject({ coverage: 1, outlook: 'unfavorable' })
    expect(advisor.picks.value[0].rows.map((row) => row.championId)).toEqual([7])
    expect(source.loadDetails).toHaveBeenCalledOnce()
  })

  it('clears advice on disconnect and does not reuse a late disconnected response', async () => {
    let finish!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    source.loadDetails.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    Object.assign(game, { isConnected: false })
    await nextTick()
    expect(advisor.context.value).toBeNull()
    expect(advisor.result.value.samples).toEqual({})
    expect(advisor.historyStatuses.value).toEqual({})
    finish(response(13))
    await vi.advanceTimersByTimeAsync(1)
    source.loadDetails.mockImplementation(async (_query, id) => {
      const loaded = response(id)
      if (loaded.status === 'success') loaded.data.sections.matchups![0].performance.wins = 460
      return loaded
    })
    Object.assign(game, { isConnected: true })
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.result.value.samples[13][0].wins).toBe(460)
    expect(advisor.loading.value).toBe(false)
    expect(source.loadDetails).toHaveBeenCalledTimes(2)
  })

  it('retains ban advice on source failure and recovers through retry', async () => {
    source.loadPatches.mockRejectedValue(new Error('offline'))
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.bans.value[0].championId).toBe(105)
    expect(advisor.failed.value).toBe(true)
    expect(advisor.metaFailed.value).toBe(true)
    expect(advisor.picks.value[0].score).toBeNull()
    source.loadPatches.mockResolvedValue({
      status: 'success',
      effectiveSource: 'opgg',
      data: ['16.18']
    })
    advisor.retry()
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.failed.value).toBe(false)
    expect(advisor.metaFailed.value).toBe(false)
    expect(advisor.picks.value[0].score).not.toBeNull()
  })

  it('keeps manual choices while visible identities fill in, but clears a hidden target and a new draft', async () => {
    const store = useLeagueClientStore()
    store.champSelect.session!.theirTeam[0].gameName = ''
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.selectedRole.value = 'middle'
    advisor.selectedOpponent.value = 'player-7'
    advisor.comfortable.value = [103]
    await nextTick()
    store.champSelect.session = {
      ...store.champSelect.session!,
      theirTeam: store.champSelect.session!.theirTeam.map((p, i) =>
        i === 0 ? { ...p, gameName: 'Now visible' } : p
      )
    }
    await nextTick()
    expect(advisor.selectedRole.value).toBe('middle')
    expect(advisor.selectedOpponent.value).toBe('player-7')
    expect(advisor.comfortable.value).toEqual([103])
    store.champSelect.session = {
      ...store.champSelect.session!,
      theirTeam: store.champSelect.session!.theirTeam.map((p, i) =>
        i === 2 ? { ...p, nameVisibilityType: 'HIDDEN' } : p
      )
    }
    await nextTick()
    expect(advisor.selectedOpponent.value).toBeNull()
    expect(advisor.comfortable.value).toEqual([103])
    store.champSelect.session = { ...store.champSelect.session!, id: 'next-draft' }
    await nextTick()
    expect(advisor.selectedRole.value).toBeNull()
    expect(advisor.comfortable.value).toBeNull()
  })

  it('shows completed statistics while another pick is still loading and preserves them on retry', async () => {
    let finish!: (data: ChampionDataLoadResult<ChampionDataDetails>) => void
    source.loadDetails.mockImplementation(async (_query, id) =>
      id === 103 ? new Promise((resolve) => (finish = resolve)) : response(id)
    )
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.comfortable.value = [13, 103]
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.loading.value).toBe(true)
    expect(advisor.picks.value.find((p) => p.championId === 13)?.score).not.toBeNull()
    expect(advisor.picks.value.find((p) => p.championId === 103)?.score).toBeNull()
    finish(response(103))
    await vi.advanceTimersByTimeAsync(1)
    advisor.retry()
    await nextTick()
    expect(advisor.picks.value.every((p) => p.score !== null)).toBe(true)
    await vi.advanceTimersByTimeAsync(300)
    expect(source.loadDetails).toHaveBeenCalledTimes(2)
    advisor.selectedRole.value = 'top'
    expect(advisor.picks.value.every((p) => p.score === null)).toBe(true)
  })
})

describe('solo/duo and flex: advice without anyone’s identity', () => {
  const OWN_GAMES = [...Array(22).fill(238), ...Array(9).fill(103), ...Array(4).fill(517)]

  /** A champion's matchup table as the source answers it. */
  function table(championId: number, patch: string): ChampionDataLoadResult<ChampionDataDetails> {
    return {
      status: 'success',
      preferredSource: 'opgg',
      effectiveSource: 'opgg',
      fallbackReason: null,
      attempts: [],
      data: {
        championId,
        metadata: { source: 'opgg', mode: 'ranked', patch },
        summary: { championId, position: 'middle' },
        sections: {
          positions: [{ position: 'middle' }],
          matchups: createMatchupFixture([championId])[championId].map((row) => ({
            championId: row.championId,
            relationship: 'unknown',
            performance: { games: row.games, wins: row.wins }
          }))
        }
      } as ChampionDataDetails
    }
  }

  function enterAnonymousDraft(queueId: 420 | 440 = 420) {
    const fixture = createDraftFixture(queueId)
    Object.assign(game, fixture.game)
    game.draftMatchHistory['player-2'] = {
      source: 'sgp',
      queueId,
      scannedCount: OWN_GAMES.length,
      scanLimit: 100,
      data: historyFixture('player-2', OWN_GAMES, 'middle', Date.now(), 420)
    }
    game.draftMatchHistoryLoadingState['player-2'] = 'loaded'
    const store = useLeagueClientStore()
    store.champSelect.session = fixture.session
    const everyone = Object.values(createMetaFixture().lanes).flatMap((lane) =>
      lane.map((champion) => champion.championId)
    )
    store.champSelect.currentPickableChampionIds = new Set(everyone)
    store.champSelect.currentBannableChampionIds = new Set(everyone)
    source.loadDetails.mockImplementation(async (query, id) => table(id, query.patch))
    return { fixture, store }
  }

  /** The bans are over and the given cells have locked in. */
  function advance(store: ReturnType<typeof useLeagueClientStore>, locks: Array<[number, number]>) {
    const session = store.champSelect.session!
    for (const action of session.actions[0]) {
      action.completed = true
      action.isInProgress = false
    }
    for (const [cellId, championId] of locks) {
      const member = [...session.myTeam, ...session.theirTeam].find((p) => p.cellId === cellId)!
      member.championId = championId
      for (const action of session.actions.flat())
        if (action.type === 'pick' && action.actorCellId === cellId) {
          action.completed = true
          action.championId = championId
        }
    }
    store.champSelect.session = { ...session }
  }

  it('reads the lanes for the player’s own server and rank, and matchup tables worldwide', async () => {
    const { store } = enterAnonymousDraft()
    store.auth = { region: 'NA', rsoPlatformId: 'NA1' } as never
    const advisor = scope.run(() => useDraftAdvisor())!
    expect(advisor.context.value).toMatchObject({ mode: 'blind', queueId: 420 })
    expect(advisor.population.value).toEqual({
      region: 'na',
      tier: 'emerald',
      bracket: 'emerald_plus',
      rank: 'EMERALD'
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(source.loadOverview).toHaveBeenCalledTimes(1)
    expect(source.loadOverview.mock.calls[0][0]).toMatchObject({
      source: 'opgg',
      mode: 'ranked',
      region: 'na',
      tier: 'emerald',
      patch: '16.18',
      position: 'all'
    })
    expect(advisor.meta.value).toMatchObject({ region: 'na', tier: 'emerald', patch: '16.18' })
    expect(advisor.metaFailed.value).toBe(false)
    expect(
      source.loadDetails.mock.calls
        .map(([query, id]) => `${query.region}/${query.tier}/${query.position}/${id}`)
        .sort()
    ).toEqual([
      'global/emerald_plus/middle/103',
      'global/emerald_plus/middle/238',
      'global/emerald_plus/middle/517'
    ])
    expect(advisor.result.value).toMatchObject({ patch: '16.18', bracket: 'emerald_plus' })
    // Requests name a region, a rank range, a patch, a lane and champions: never a person.
    const sent = JSON.stringify([
      source.loadPatches.mock.calls,
      source.loadOverview.mock.calls.map(([query]) => query),
      source.loadDetails.mock.calls.map(([query, id]) => [query, id])
    ])
    expect(sent).not.toContain('player-')
    expect(sent).not.toContain('obfuscated')
  })

  it('reads nobody’s history but the local player’s own', async () => {
    enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(Object.keys(advisor.histories.value)).toEqual(['player-2'])
    expect(advisor.histories.value['player-2']).toMatchObject({
      games: 35,
      gamesByQueue: { 420: 35 }
    })
    expect(Object.keys(advisor.historyStatuses.value)).toEqual(['player-2'])
    expect(advisor.historyStatuses.value['player-2']).toBe('ready')
    expect(advisor.playerNames.value).toEqual({})
    expect(advisor.loadedPlayers.value).toBe(0)
    expect(advisor.role.value).toBe('middle')
  })

  it('suspends personal evidence when a reconnect, account or seat update contradicts the local player', async () => {
    const { store } = enterAnonymousDraft()
    const query = vi.fn(async () => [])
    const advisor = scope.run(() =>
      useDraftAdvisor({
        journal: { enabled: () => true, available: () => true, revision: () => 0, query }
      })
    )!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.learning.value?.games).toBe(0)
    store.summoner.me = { puuid: 'new-account' } as never
    expect(advisor.learning.value).toBeNull()
    expect(advisor.records.value).toBeNull()
    const seats = structuredClone(store.champSelect.session!)
    seats.myTeam[2].puuid = 'old-account'
    store.champSelect.session = seats
    store.summoner.me = { puuid: 'player-2' } as never
    expect(advisor.learning.value).toBeNull()
    expect(query).toHaveBeenCalledOnce()
    const masked = structuredClone(seats)
    masked.myTeam[2].puuid = ''
    store.champSelect.session = masked
    await vi.advanceTimersByTimeAsync(50)
    expect(advisor.learning.value?.games).toBe(0)
    const duplicate = structuredClone(masked)
    duplicate.myTeam[1].cellId = 2
    store.champSelect.session = duplicate
    expect(advisor.learning.value).toBeNull()
    expect(advisor.records.value).toBeNull()
  })

  it('waits for local game data and ignores late archives from an old draft or a disabled switch', async () => {
    const { store } = enterAnonymousDraft()
    const flags = reactive({ enabled: true, revision: 0 })
    const archived = {
      gameId: 7100,
      queueId: 420 as const,
      role: 'middle' as const,
      own: 238,
      opponent: 4,
      won: true,
      created: Date.now() - 3600000,
      endedAt: Date.now() - 1800000,
      gold10: 400
    }
    const replies: Array<(rows: (typeof archived)[]) => void> = []
    const review = vi.fn(() => new Promise<(typeof archived)[]>((resolve) => replies.push(resolve)))
    const advisor = scope.run(() =>
      useDraftAdvisor({
        journal: {
          available: () => true,
          enabled: () => flags.enabled,
          revision: () => flags.revision,
          query: async () => [],
          review
        }
      })
    )!
    store.gameflow.session = {
      phase: 'ChampSelect',
      gameData: { queue: { id: 420 }, gameId: 101 }
    } as never
    store.gameflow.phase = 'ChampSelect'
    expect(review).not.toHaveBeenCalled()
    store.gameData.champions = {
      238: { id: 238, roles: ['assassin'] } as never,
      4: { id: 4, roles: ['mage'] } as never
    }
    expect(review).toHaveBeenCalledOnce()
    flags.enabled = false
    replies[0]([archived])
    await nextTick()
    expect(advisor.learning.value).toBeNull()
    flags.enabled = true
    store.champSelect.session = { ...store.champSelect.session!, id: 'next' }
    await nextTick()
    replies[1]([archived])
    await nextTick()
    expect(advisor.learning.value).toBeNull()
    replies[2]([{ ...archived, opponent: 103 }])
    await vi.advanceTimersByTimeAsync(500)
    expect(advisor.learning.value?.matchup(238, 4)).toBeNull()
    expect(advisor.learning.value?.matchup(238, 103)?.wins).toBe(1)
    advance(store, [[7, 103]])
    flags.revision++
    await nextTick()
    expect(review).toHaveBeenCalledTimes(3)
    expect(advisor.learning.value?.withGold).toEqual(1)
    store.gameflow.phase = 'Lobby'
    expect(advisor.learning.value?.withGold).toBe(0)
  })

  /** Finished games of the journal, newest first: ids 300, 301, … with their verified outcome. */
  const playedRecords = (count: number) =>
    Array.from({ length: count }, (_, i): DraftAdviceRecordDto => {
      const win = i % 2 === 0
      const own = win ? 238 : 103
      const enemy = win ? 4 : 142
      const gameId = 300 + i
      const createdAt = Date.now() - (i + 1) * 3600000
      return {
        id: i,
        gameId,
        status: 'done',
        queueId: 420,
        createdAt,
        completedAt: createdAt + 1800000,
        advice: sanitizeDraftAdviceSnapshot({
          queueId: 420,
          mode: 'blind',
          role: 'middle',
          gameId,
          pick: {
            own,
            turnAt: createdAt + 10000,
            atLock: { championId: own, role: 'middle' },
            lockedAt: createdAt + 30000
          },
          enemyPicks: [54, 64, enemy, 202, 111],
          opponent: { atLock: { championId: enemy, source: 'mixed', probability: 0.6 } }
        })!,
        outcome: {
          result: win ? 'win' : 'loss',
          playedRole: 'middle',
          ownChampionId: own,
          laneOpponentChampionId: enemy,
          enemyChampionIds: [54, 64, enemy, 202, 111]
        }
      }
    })

  // [lolps] The game the learning leaves out is the one being drafted, and only the champion
  // select can name it. The stage's id is the client's game-flow game id: during a champion
  // select that is the game that was just played (the client's own logs of 2026-12-28), an
  // ordinary finished game. A champion select without an id of its own must not make it vanish.
  it('counts the game before when the champion select does not name its own game', async () => {
    const { store } = enterAnonymousDraft()
    store.champSelect.session = { ...store.champSelect.session!, gameId: 0 }
    if (game.queryStage.phase === 'champ-select') game.queryStage.gameInfo.gameId = 300
    const advisor = scope.run(() =>
      useDraftAdvisor({
        journal: {
          enabled: () => true,
          revision: () => 0,
          available: () => true,
          query: async () => playedRecords(64)
        }
      })
    )!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.context.value).toMatchObject({ mode: 'blind', queueId: 420 })
    expect(advisor.learning.value!.games).toBe(64)
  })

  it('replays verified history before mounting the panel, and turns off immediately without refetching', async () => {
    const { store } = enterAnonymousDraft()
    const flags = reactive({ enabled: true, revision: 0, available: true })
    const records = playedRecords(64)
    const query = vi.fn(async () => records)
    const advisor = scope.run(() =>
      useDraftAdvisor({
        journal: {
          enabled: () => flags.enabled,
          revision: () => flags.revision,
          available: () => flags.available,
          query
        }
      })
    )!
    await vi.advanceTimersByTimeAsync(300)
    const current = advisor.learning.value!
    expect(current.games).toBe(64)
    expect(current.checks.pick.status).toBe('active')
    expect(
      advisor.blindBans.value.find((b) => b.championId === 142)?.personalShift
    ).toBeGreaterThan(0)
    const enabled = advisor.picks.value.find((row) => row.championId === 238)!
    expect(enabled.personalShift).toBeGreaterThan(0)
    store.champSelect.session = { ...store.champSelect.session! }
    await nextTick()
    expect(advisor.learning.value).toBe(current)
    const before = source.loadDetails.mock.calls.length
    flags.enabled = false
    expect(advisor.learning.value).toBeNull()
    const base = advisor.picks.value.find((row) => row.championId === 238)!
    expect(base.score! + enabled.personalShift!).toBeCloseTo(enabled.score!)
    expect(base.rows).toEqual(enabled.rows)
    expect(advisor.blindBans.value.some((row) => row.personalShift)).toBe(false)
    flags.enabled = true
    expect(advisor.picks.value.find((row) => row.championId === 238)?.score).toBe(enabled.score)
    await vi.advanceTimersByTimeAsync(200)
    expect(source.loadDetails.mock.calls.length).toBe(before)
    expect(query).toHaveBeenCalledTimes(1)
    advisor.selectedRole.value = 'utility'
    expect(advisor.learning.value?.games).toBe(0)
    advisor.selectedRole.value = null
    flags.available = false
    expect(advisor.records.value).toBeNull()
    expect(advisor.learning.value).toBeNull()
  })

  it('invalidates a late score read when an account is unticked, and clears state at draft exit', async () => {
    const { store } = enterAnonymousDraft()
    const accounts = reactive({ linked: ['other'], mastery: {} })
    const pending = Promise.withResolvers<DraftAdviceRecordDto[]>()
    const query = vi
      .fn(async (): Promise<DraftAdviceRecordDto[]> => [])
      .mockReturnValueOnce(pending.promise)
    const advisor = scope.run(() =>
      useDraftAdvisor({
        ownAccounts: () => accounts,
        journal: {
          available: () => true,
          enabled: () => true,
          revision: () => 0,
          query
        }
      })
    )!
    accounts.linked = []
    await vi.advanceTimersByTimeAsync(30)
    expect(query).toHaveBeenCalledTimes(2)
    pending.resolve([{ id: 99 } as DraftAdviceRecordDto])
    await vi.advanceTimersByTimeAsync(30)
    expect(advisor.records.value).toEqual([])
    store.champSelect.session = null
    expect(advisor.records.value).toBeNull()
  })

  it('advises a ban from the pool’s own bad matchups and ranks the pool against the lane', async () => {
    enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    // The team-mode ban planner has nothing to work with here.
    expect(advisor.bans.value).toEqual([])
    const bans = advisor.blindBans.value
    expect(bans.length).toBeGreaterThan(2)
    expect(bans.some((ban) => OWN_GAMES.includes(ban.championId))).toBe(false)
    // Zoe beats all three of the player's champions.
    expect(bans[0]).toMatchObject({ championId: 142, reason: 'lane', role: 'middle' })
    expect(bans[0].usualWinRate).toBeLessThan(0.5)
    expect(advisor.target.value?.source).toBe('lane')
    expect(advisor.picks.value.map((pick) => pick.championId).sort((a, b) => a - b)).toEqual([
      103, 238, 517
    ])
    expect(advisor.picks.value.every((pick) => pick.score !== null && pick.coverage > 0.99)).toBe(
      true
    )
    expect(advisor.failed.value).toBe(false)
  })

  it('measures the bans against the champion being shown alone', async () => {
    const { fixture } = enterAnonymousDraft()
    fixture.session.myTeam[2].championPickIntent = 103
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    const lane = advisor.blindBans.value.filter((ban) => ban.reason === 'lane')
    expect(lane.length).toBeGreaterThan(0)
    expect(lane.every((ban) => ban.answer?.championId === 103)).toBe(true)
    // Katarina beats Ahri; Diana does not, although she beats the player's Zed.
    expect(lane.some((ban) => ban.championId === 55)).toBe(true)
    expect(lane.some((ban) => ban.championId === 131)).toBe(false)
  })

  it('does not repeat a ban a teammate is about to make', async () => {
    const { fixture } = enterAnonymousDraft()
    fixture.session.actions[0][0].championId = 142
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.blindBans.value.length).toBeGreaterThan(0)
    expect(advisor.blindBans.value.some((ban) => ban.championId === 142)).toBe(false)
  })

  it('follows the lane opponent’s champion once it is locked, or the one the user names', async () => {
    const { store } = enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    advance(store, [
      [0, 266],
      [5, 777],
      [6, 238]
    ])
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.context.value?.banState).toBe('finished')
    expect(advisor.blindBans.value).toEqual([])
    expect(advisor.target.value?.source).toBe('mixed')
    expect(advisor.target.value?.champions.slice(0, 2).map((row) => row.championId)).toEqual([
      238, 777
    ])
    // Zed is taken: no longer a candidate of the player's.
    expect(advisor.picks.value.some((pick) => pick.championId === 238)).toBe(false)
    expect(advisor.picks.value.slice(0, 2).every((pick) => !pick.suggested)).toBe(true)

    advisor.selectedOpponent.value = 'champion:777'
    expect(advisor.target.value).toMatchObject({
      source: 'manual',
      champions: [{ championId: 777, weight: 1 }]
    })
    expect(advisor.picks.value.find((pick) => pick.championId === 103)?.rows).toEqual([
      { championId: 777, weight: 1, games: 1000, winRate: 0.512 }
    ])
    // Nobody can be named here: a player id is not a choice.
    advisor.selectedOpponent.value = 'enemy-slot:5'
    expect(advisor.target.value?.source).toBe('mixed')
  })

  it('shows the locked matchup after the local player has picked', async () => {
    const { store } = enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    advance(store, [
      [0, 266],
      [5, 103],
      [6, 62],
      [1, 254],
      [2, 238]
    ])
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.context.value?.self.lockedChampionId).toBe(238)
    expect(advisor.context.value?.pickOrder).toBeNull()
    expect(advisor.picks.value.map((pick) => pick.championId)).toEqual([238])
    expect(advisor.target.value?.source).toBe('locked')
    expect(advisor.picks.value[0].rows[0]).toMatchObject({ championId: 103, games: 1376 })
  })

  it('waits a moment for the rank instead of reading all ranks first', async () => {
    enterAnonymousDraft()
    delete (game.rankedStats as Record<string, unknown>)['player-2']
    const advisor = scope.run(() => useDraftAdvisor())!
    expect(advisor.population.value).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.loadOverview).not.toHaveBeenCalled()
    expect(source.loadDetails).not.toHaveBeenCalled()
    expect(advisor.loading.value).toBe(true)
    ;(game.rankedStats as Record<string, unknown>)['player-2'] = {
      queueMap: { RANKED_SOLO_5x5: { tier: 'SILVER' } }
    }
    await vi.advanceTimersByTimeAsync(300)
    expect(source.loadOverview.mock.calls.map(([query]) => query.tier)).toEqual(['silver'])
    expect(source.loadDetails.mock.calls.length).toBe(3)
    expect(source.loadDetails.mock.calls.every(([query]) => query.tier === 'ibsg')).toBe(true)
    expect(advisor.result.value.bracket).toBe('ibsg')
    expect(advisor.loading.value).toBe(false)
  })

  it('reads all ranks when the rank does not come', async () => {
    enterAnonymousDraft()
    delete (game.rankedStats as Record<string, unknown>)['player-2']
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(1600)
    expect(advisor.population.value).toMatchObject({ tier: 'all', bracket: 'all', rank: null })
    expect(source.loadOverview.mock.calls.map(([query]) => query.tier)).toEqual(['all'])
    expect(source.loadDetails.mock.calls.every(([query]) => query.tier === 'all')).toBe(true)
    expect(advisor.blindBans.value.length).toBeGreaterThan(0)
  })

  it('goes by the flex rank in flex', async () => {
    enterAnonymousDraft(440)
    const advisor = scope.run(() => useDraftAdvisor())!
    expect(advisor.context.value).toMatchObject({ mode: 'blind', queueId: 440 })
    expect(advisor.population.value).toMatchObject({ tier: 'gold', bracket: 'all', rank: 'GOLD' })
    await vi.advanceTimersByTimeAsync(300)
    expect(source.loadOverview.mock.calls[0][0]).toMatchObject({ tier: 'gold', region: 'global' })
    expect(advisor.histories.value['player-2'].games).toBe(35)
    expect(Object.keys(advisor.histories.value)).toEqual(['player-2'])
    expect(advisor.blindBans.value.length).toBeGreaterThan(0)
  })

  it('does not fill the pool with suggestions while the own record is still being read', async () => {
    enterAnonymousDraft()
    delete game.draftMatchHistory['player-2']
    game.draftMatchHistoryLoadingState['player-2'] = 'loading'
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value).toEqual([])
    expect(source.loadDetails).not.toHaveBeenCalled()
    // The ban advice waits for the record it would rest on…
    expect(advisor.blindBansPending.value).toBe(true)
    expect(advisor.blindBans.value).toEqual([])
    // …but not for long: what is strong in the patch is known without it.
    await vi.advanceTimersByTimeAsync(4000)
    expect(advisor.blindBansPending.value).toBe(false)
    expect(advisor.blindBans.value.length).toBeGreaterThan(0)
    expect(advisor.blindBans.value.every((ban) => ban.reason === 'strength')).toBe(true)

    game.draftMatchHistory['player-2'] = {
      source: 'sgp',
      queueId: 420,
      scannedCount: 0,
      scanLimit: 100,
      data: []
    }
    game.draftMatchHistoryLoadingState['player-2'] = 'loaded'
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.historyStatuses.value['player-2']).toBe('empty')
    expect(advisor.picks.value).toHaveLength(5)
    expect(advisor.picks.value.every((pick) => pick.suggested && pick.games === 0)).toBe(true)
    // Suggested champions are not the player's: they may still be worth a ban.
    const suggested = new Set(advisor.picks.value.map((pick) => pick.championId))
    expect(advisor.blindBans.value.some((ban) => suggested.has(ban.championId))).toBe(true)
  })

  it('holds the ban list back until every table of the pool is in, so it does not reshuffle', async () => {
    enterAnonymousDraft()
    let finish!: () => void
    source.loadDetails.mockImplementation(async (query, id) =>
      id === 517
        ? new Promise((resolve) => (finish = () => resolve(table(id, query.patch))))
        : table(id, query.patch)
    )
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.blindBansPending.value).toBe(true)
    expect(advisor.blindBans.value).toEqual([])
    // What has arrived is already used for the picks.
    expect(advisor.picks.value.find((pick) => pick.championId === 238)?.score).not.toBeNull()
    expect(advisor.picks.value.find((pick) => pick.championId === 517)?.score).toBeNull()
    finish()
    await vi.advanceTimersByTimeAsync(1)
    expect(advisor.blindBansPending.value).toBe(false)
    expect(advisor.blindBans.value[0]).toMatchObject({ championId: 142, reason: 'lane' })
  })

  it('does not hold the ban list back for a table that does not come', async () => {
    enterAnonymousDraft()
    source.loadDetails.mockImplementation(async (query, id) =>
      id === 517 ? new Promise(() => {}) : table(id, query.patch)
    )
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(3900)
    expect(advisor.blindBans.value).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(advisor.blindBansPending.value).toBe(false)
    expect(advisor.blindBans.value.length).toBeGreaterThan(0)
    expect(advisor.blindBans.value[0].reason).toBe('lane')
  })

  it('keeps the advice on screen while the five-minute refresh reads everything again', async () => {
    enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    const topThree = () => advisor.blindBans.value.slice(0, 3).map((ban) => ban.championId)
    const before = topThree()
    expect(advisor.blindBans.value[0].reason).toBe('lane')
    // This time the tables take their time.
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    source.loadDetails.mockClear()
    source.loadDetails.mockImplementation(async (query, id) => {
      await gate
      return table(id, query.patch)
    })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(source.loadDetails).toHaveBeenCalled()
    expect(advisor.loading.value).toBe(true)
    expect(topThree()).toEqual(before)
    expect(advisor.blindBans.value[0].reason).toBe('lane')
    expect(advisor.picks.value.every((pick) => pick.score !== null)).toBe(true)
    release()
    await vi.advanceTimersByTimeAsync(1)
    expect(advisor.loading.value).toBe(false)
    expect(topThree()).toEqual(before)
  })

  it('does not carry tables of another patch over a refresh', async () => {
    enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.result.value.patch).toBe('16.18')
    source.loadPatches.mockResolvedValue({
      status: 'success',
      effectiveSource: 'opgg',
      data: ['16.19']
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    source.loadDetails.mockImplementation(async (query, id) => {
      await gate
      return table(id, query.patch)
    })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // The new patch has nothing yet: the old tables are not shown under its name.
    expect(advisor.result.value.patch).toBe('16.19')
    expect(advisor.result.value.samples).toEqual({})
    release()
    await vi.advanceTimersByTimeAsync(1)
    expect(Object.keys(advisor.result.value.samples).sort()).toEqual(['103', '238', '517'])
  })

  it('lists an older main known from the champion mastery, and asks for its table too', async () => {
    enterAnonymousDraft()
    ;(game.championMastery as Record<string, unknown>)['player-2'] = {
      4: { championId: 4, championPoints: 200_000, lastPlayTime: Date.now() },
      238: { championId: 238, championPoints: 300_000, lastPlayTime: Date.now() }
    }
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    const older = advisor.picks.value.find((pick) => pick.championId === 4)
    expect(older).toMatchObject({ fromMastery: true, games: 0, masteryPoints: 200_000 })
    expect(older!.familiarityScore).toBeGreaterThan(0.03)
    expect(advisor.picks.value.find((pick) => pick.championId === 238)?.masteryPoints).toBe(300_000)
    expect(source.loadDetails.mock.calls.map(([, id]) => id).sort((a, b) => a - b)).toEqual([
      4, 103, 238, 517
    ])
    // It is the player's own champion: not something to ban.
    expect(advisor.blindBans.value.some((ban) => ban.championId === 4)).toBe(false)
  })

  it('waits a moment for the champion mastery before filling a small pool', async () => {
    enterAnonymousDraft()
    game.draftMatchHistory['player-2'] = {
      source: 'sgp',
      queueId: 420,
      scannedCount: 0,
      scanLimit: 100,
      data: []
    }
    delete (game.championMastery as Record<string, unknown>)['player-2']
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value).toEqual([])
    ;(game.championMastery as Record<string, unknown>)['player-2'] = {
      103: { championId: 103, championPoints: 90_000, lastPlayTime: Date.now() }
    }
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value[0]).toMatchObject({ championId: 103, fromMastery: true })
    // Still short of three of the player's own: the lane's strong picks fill the list.
    expect(advisor.picks.value.filter((pick) => pick.suggested)).toHaveLength(4)
  })

  it('fills a small pool from the lane alone when the champion mastery does not come', async () => {
    enterAnonymousDraft()
    game.draftMatchHistory['player-2'] = {
      source: 'sgp',
      queueId: 420,
      scannedCount: 0,
      scanLimit: 100,
      data: []
    }
    delete (game.championMastery as Record<string, unknown>)['player-2']
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(1000)
    expect(advisor.picks.value).toEqual([])
    await vi.advanceTimersByTimeAsync(600)
    expect(advisor.picks.value).toHaveLength(5)
    expect(advisor.picks.value.every((pick) => pick.suggested)).toBe(true)
  })

  it('says so when the patch statistics cannot be read, and recovers', async () => {
    enterAnonymousDraft()
    source.loadOverview.mockRejectedValue(new Error('offline'))
    const advisor = scope.run(() => useDraftAdvisor())!
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.metaFailed.value).toBe(true)
    expect(advisor.meta.value).toBeNull()
    expect(advisor.blindBans.value).toEqual([])
    expect(advisor.target.value?.source).toBe('unresolved')
    source.loadOverview.mockImplementation(async (query) => overviewResponse(query.patch))
    advisor.retry()
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.metaFailed.value).toBe(false)
    expect(advisor.blindBans.value.length).toBeGreaterThan(0)
    expect(advisor.target.value?.source).toBe('lane')
  })

  it('forgets everything when the draft is over', async () => {
    enterAnonymousDraft()
    const advisor = scope.run(() => useDraftAdvisor())!
    advisor.selectedRole.value = 'top'
    advisor.comfortable.value = [238]
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.meta.value).not.toBeNull()
    Object.assign(game, { isConnected: false })
    await nextTick()
    expect(advisor.context.value).toBeNull()
    expect(advisor.meta.value).toBeNull()
    expect(advisor.population.value).toBeNull()
    expect(advisor.blindBans.value).toEqual([])
    expect(advisor.picks.value).toEqual([])
    expect(advisor.result.value.samples).toEqual({})
    expect(advisor.selectedRole.value).toBeNull()
    expect(advisor.comfortable.value).toBeNull()
  })
})

describe('the user’s own other accounts, the record and what other windows are told', () => {
  const OWN_GAMES = [...Array(22).fill(238), ...Array(9).fill(103), ...Array(4).fill(517)]
  /** What the user ticked; a test changes it the way the accounts control would. */
  let own: { linked: string[]; mastery: Record<string, Record<number, ChampionMastery>> }

  function table(championId: number, patch: string): ChampionDataLoadResult<ChampionDataDetails> {
    return {
      status: 'success',
      preferredSource: 'opgg',
      effectiveSource: 'opgg',
      fallbackReason: null,
      attempts: [],
      data: {
        championId,
        metadata: { source: 'opgg', mode: 'ranked', patch },
        summary: { championId, position: 'middle' },
        sections: {
          positions: [{ position: 'middle' }],
          matchups: createMatchupFixture([championId])[championId].map((row) => ({
            championId: row.championId,
            relationship: 'unknown',
            performance: { games: row.games, wins: row.wins }
          }))
        }
      } as ChampionDataDetails
    }
  }

  /** A second account's ranked games: Orianna and Ahri in the mid lane, with ids of their own. */
  function otherAccountGames(puuid: string, queueId: 420 | 440) {
    return {
      source: 'sgp' as const,
      queueId,
      scannedCount: 10,
      scanLimit: 100,
      data: historyFixture(puuid, [...Array(6).fill(61), ...Array(4).fill(103)], 'middle').map(
        (entry) => {
          if (entry.source !== 'sgp') return entry
          const json = { ...entry.data.json, gameId: entry.gameId + 7000, queueId: 420 }
          return { ...entry, gameId: json.gameId, data: { ...entry.data, json } }
        }
      )
    }
  }

  function enter(queueId: 420 | 440 = 420) {
    own = reactive({ linked: [], mastery: {} })
    const fixture = createDraftFixture(queueId)
    Object.assign(game, fixture.game)
    game.draftMatchHistory['player-2'] = {
      source: 'sgp',
      queueId,
      scannedCount: OWN_GAMES.length,
      scanLimit: 100,
      data: historyFixture('player-2', OWN_GAMES, 'middle', Date.now(), 420)
    }
    game.draftMatchHistoryLoadingState['player-2'] = 'loaded'
    const store = useLeagueClientStore()
    store.champSelect.session = fixture.session
    const everyone = Object.values(createMetaFixture().lanes).flatMap((lane) =>
      lane.map((champion) => champion.championId)
    )
    store.champSelect.currentPickableChampionIds = new Set(everyone)
    store.champSelect.currentBannableChampionIds = new Set(everyone)
    source.loadDetails.mockImplementation(async (query, id) => table(id, query.patch))
    const advisor = scope.run(() => useDraftAdvisor({ ownAccounts: () => own }))!
    return { store, advisor }
  }

  function advance(store: ReturnType<typeof useLeagueClientStore>, locks: Array<[number, number]>) {
    const session = store.champSelect.session!
    for (const action of session.actions[0]) {
      action.completed = true
      action.isInProgress = false
    }
    for (const [cellId, championId] of locks) {
      const member = [...session.myTeam, ...session.theirTeam].find((p) => p.cellId === cellId)!
      member.championId = championId
      for (const action of session.actions.flat())
        if (action.type === 'pick' && action.actorCellId === cellId) {
          action.completed = true
          action.championId = championId
        }
    }
    store.champSelect.session = { ...session }
  }

  it('adds a ticked account to the own pool, says how much came from it, and drops it at once', async () => {
    const { advisor } = enter()
    game.draftMatchHistory['own-b'] = otherAccountGames('own-b', 420)
    game.draftMatchHistoryLoadingState['own-b'] = 'loaded'
    await vi.advanceTimersByTimeAsync(300)
    // Read, but not ticked: it is nobody's record yet.
    expect(Object.keys(advisor.histories.value)).toEqual(['player-2'])
    expect(advisor.histories.value['player-2']).toMatchObject({ games: 35 })
    expect(advisor.histories.value['player-2'].linked).toBeUndefined()
    expect(advisor.picks.value.map((pick) => pick.championId)).not.toContain(61)

    own.linked = ['own-b']
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.linkedAccounts.value).toEqual(['own-b'])
    expect(advisor.histories.value['player-2']).toMatchObject({
      games: 45,
      linked: { accounts: 1, games: 10 }
    })
    // The other account's champion is a candidate now, as one of the player's own.
    const orianna = advisor.picks.value.find((pick) => pick.championId === 61)
    expect(orianna).toMatchObject({ games: 6 })
    expect(orianna?.suggested).toBeFalsy()
    expect(advisor.historyStatuses.value).toEqual({ 'player-2': 'ready' })
    // Nothing about any account goes to the statistics source.
    const sent = JSON.stringify([
      source.loadPatches.mock.calls,
      source.loadOverview.mock.calls.map(([query]) => query),
      source.loadDetails.mock.calls.map(([query, id]) => [query, id])
    ])
    expect(sent).not.toMatch(/own-b|player-/)

    own.linked = []
    expect(advisor.histories.value['player-2']).toMatchObject({ games: 35 })
    expect(advisor.histories.value['player-2'].linked).toBeUndefined()
    expect(advisor.picks.value.map((pick) => pick.championId)).not.toContain(61)
  })

  it('waits for a ticked account’s record, and leaves alone an account seated in this draft', async () => {
    const { advisor } = enter(440)
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.ownHistorySettled.value).toBe(true)

    // Flex shows who the teammates are: a ticked account among them is somebody else today.
    own.linked = ['player-0']
    expect(advisor.linkedAccounts.value).toEqual([])
    expect(advisor.histories.value['player-2'].linked).toBeUndefined()

    own.linked = ['own-b']
    expect(advisor.linkedAccounts.value).toEqual(['own-b'])
    expect(advisor.ownHistorySettled.value).toBe(false)
    expect(advisor.historyStatuses.value['player-2']).toBe('pending')
    game.draftMatchHistoryLoadingState['own-b'] = 'loading'
    expect(advisor.historyStatuses.value['player-2']).toBe('loading')
    expect(advisor.historyLoading.value).toBe(true)
    game.draftMatchHistory['own-b'] = otherAccountGames('own-b', 440)
    game.draftMatchHistoryLoadingState['own-b'] = 'loaded'
    expect(advisor.ownHistorySettled.value).toBe(true)
    expect(advisor.historyStatuses.value['player-2']).toBe('ready')
  })

  it('counts a ticked account’s champion mastery as the same person’s practice', async () => {
    const { advisor } = enter()
    game.championMastery['player-2'] = {
      4: { championId: 4, championPoints: 9000, lastPlayTime: Date.now() } as never
    }
    await vi.advanceTimersByTimeAsync(1500)
    // 9,000 points alone are below what makes an older main.
    expect(advisor.picks.value.map((pick) => pick.championId)).not.toContain(4)

    game.draftMatchHistory['own-b'] = { ...otherAccountGames('own-b', 420), data: [] }
    game.draftMatchHistoryLoadingState['own-b'] = 'loaded'
    own.mastery = { 'own-b': { 4: { championPoints: 30_000, lastPlayTime: Date.now() } } }
    own.linked = ['own-b']
    await vi.advanceTimersByTimeAsync(300)
    expect(advisor.picks.value.find((pick) => pick.championId === 4)).toMatchObject({
      fromMastery: true,
      masteryPoints: 39_000
    })
  })

  it('tells other windows exactly the first cards of the panel and records the select as it goes', async () => {
    const { advisor, store } = enter()
    const sink = { report: vi.fn(), publish: vi.fn() }
    scope.run(() => useDraftAdviceJournal(advisor, () => store.champSelect.session, sink))
    const summary = () => sink.publish.mock.calls.at(-1)![0]
    const record = () => sink.report.mock.calls.at(-1)![1]
    const ids = (rows: Array<{ championId: number }>) => rows.map((row) => row.championId)

    // The ban phase: everybody bans at once, so it is my turn from the start.
    await vi.advanceTimersByTimeAsync(4500)
    await nextTick()
    expect(advisor.blindBans.value.length).toBeGreaterThanOrEqual(3)
    expect(ids(summary().bans)).toEqual(ids(advisor.blindBans.value.slice(0, 3)))
    expect(ids(summary().picks)).toEqual(ids(advisor.picks.value.slice(0, 3)))
    expect(summary()).toMatchObject({ queueId: 420, mode: 'blind', role: 'middle', opponents: [] })
    expect(sink.report.mock.calls.at(-1)![0]).toBe('420:draft-101')
    expect(ids(record().ban.atTurn)).toEqual(ids(advisor.blindBans.value.slice(0, 3)))
    expect(record()).toMatchObject({
      queueId: 420,
      role: 'middle',
      population: { region: 'global', tier: 'emerald', bracket: 'emerald_plus' },
      statistics: { lanes: 'ready', matchups: 'ready' },
      pick: { own: 0, atTurn: null },
      opponent: { atLock: null, final: null }
    })
    const shownAtTurn = ids(record().ban.atTurn)

    // My ban is in, the other side locks Ahri and Wukong: the lane opponent is on the table.
    store.champSelect.session!.actions[0][2].championId = shownAtTurn[1]
    advance(store, [
      [5, 103],
      [6, 62]
    ])
    await vi.advanceTimersByTimeAsync(300)
    await nextTick()
    const guess = guessLaneOpponent(advisor.context.value!, advisor.target.value!)
    expect(guess.settled).toBe(103)
    expect(summary()).toMatchObject({
      banState: 'finished',
      bans: [],
      opponents: [{ championId: 103, probability: guess.named[0].weight }],
      opponentSource: 'locked'
    })
    // The matchup numbers on the strip are the ones on the panel's cards.
    expect(summary().picks.map((pick: { versus: unknown }) => pick.versus)).toEqual(
      advisor.picks.value.slice(0, 3).map((pick) => pickVersus(pick, 103))
    )
    expect(summary().picks.some((pick: { versus: unknown }) => pick.versus !== null)).toBe(true)
    expect(record().ban).toMatchObject({ done: true, own: [shownAtTurn[1]] })
    expect(ids(record().ban.atTurn)).toEqual(shownAtTurn)
    expect(record().enemyPicks).toEqual([103, 62])

    // I lock Zed: the guess of that moment is kept with the record.
    advance(store, [[2, 238]])
    await vi.advanceTimersByTimeAsync(300)
    await nextTick()
    expect(record().pick).toMatchObject({ own: 238 })
    expect(record().opponent).toMatchObject({
      atLock: { championId: 103, source: 'locked' },
      final: { championId: 103 }
    })
    expect(summary().ownPick).toBe(238)
    // Nothing in the record or the summary names a player.
    expect(JSON.stringify([sink.report.mock.calls, sink.publish.mock.calls])).not.toMatch(
      /player-|obfuscated|enemy-slot|ally-slot/
    )

    // Leaving the champion select takes the advice away from the other windows.
    Object.assign(game, {
      queryStage: { phase: 'lobby', gameInfo: { queueId: 420, queueType: 'RANKED_SOLO_5x5' } }
    })
    await nextTick()
    expect(summary()).toBeNull()
  })

  const touch = (store: ReturnType<typeof useLeagueClientStore>) => {
    store.champSelect.session = { ...store.champSelect.session! }
  }
  /** The bans are over (my own one, when given, on that champion) and it is my turn to pick. */
  function beginMyPick(store: ReturnType<typeof useLeagueClientStore>, ownBan = 0) {
    const session = store.champSelect.session!
    for (const action of session.actions[0]) {
      if (action.actorCellId === session.localPlayerCellId && ownBan) action.championId = ownBan
      action.completed = true
      action.isInProgress = false
    }
    for (const action of session.actions.flat())
      if (action.type === 'pick' && action.actorCellId === session.localPlayerCellId)
        action.isInProgress = true
    touch(store)
  }
  /** Follows an advisor the way the hosting window does. */
  function follow(
    advisor: ReturnType<typeof useDraftAdvisor>,
    store: ReturnType<typeof useLeagueClientStore>
  ) {
    const sink = { report: vi.fn(), publish: vi.fn() }
    scope.run(() => useDraftAdviceJournal(advisor, () => store.champSelect.session, sink))
    return {
      sink,
      record: () => sink.report.mock.calls.at(-1)![1] as DraftAdviceSnapshot,
      summary: () => sink.publish.mock.calls.at(-1)![0]
    }
  }
  /** The record as the scoreboard gets it once the game has been played. */
  const played = (advice: DraftAdviceSnapshot): DraftAdviceRecordDto => ({
    id: 1,
    createdAt: 1,
    queueId: advice.queueId,
    gameId: 1,
    status: 'done',
    advice,
    outcome: {
      result: 'win',
      ownChampionId: advice.pick.own,
      playedRole: advice.role,
      laneOpponentChampionId: null,
      enemyChampionIds: []
    }
  })
  const settle = async (ms = 600) => {
    await vi.advanceTimersByTimeAsync(ms)
    await nextTick()
  }

  it('does not call a champion suggested that is on the list only because I am showing it', async () => {
    const { advisor, store } = enter()
    const { record } = follow(advisor, store)
    await settle(4500)
    // I declare Twisted Fate, a champion I have no ranked games on, before my turn begins.
    store.champSelect.session!.myTeam[2].championPickIntent = 4
    beginMyPick(store, 84)
    await settle()
    expect(advisor.picks.value.map((pick) => pick.championId)).toContain(4)
    expect(record().pick.showingAtTurn).toBe(4)
    expect(record().pick.atTurn!.filter((pick) => pick.kind === 'shown')).toEqual([
      expect.objectContaining({ championId: 4 })
    ])
    advance(store, [[2, 4]])
    await settle()
    expect(computeDraftScoreboard([played(record())]).recent[0]).toMatchObject({
      ownPick: 4,
      pickInList: false
    })
  })

  it('keeps a champion of my own pool a suggestion while I am showing it', async () => {
    const { advisor, store } = enter()
    const { record } = follow(advisor, store)
    await settle(4500)
    store.champSelect.session!.myTeam[2].championPickIntent = 238
    beginMyPick(store, 84)
    await settle()
    expect(record().pick.showingAtTurn).toBe(238)
    expect(record().pick.atTurn!.find((pick) => pick.championId === 238)).toMatchObject({
      kind: 'own'
    })
    advance(store, [[2, 238]])
    await settle()
    expect(computeDraftScoreboard([played(record())]).recent[0]).toMatchObject({
      ownPick: 238,
      pickInList: true
    })
  })

  it('keeps a champion the lane’s statistics suggest a suggestion while I am showing it', async () => {
    const { advisor, store } = enter()
    // Autofilled to support: nothing of my own there, so the lane's strong picks are listed.
    const session = store.champSelect.session!
    session.myTeam[2].assignedPosition = 'utility'
    session.myTeam[4].assignedPosition = 'middle'
    touch(store)
    const { record } = follow(advisor, store)
    await settle(4500)
    expect(
      advisor.picks.value.filter((pick) => pick.suggested).map((pick) => pick.championId)
    ).toContain(12)
    store.champSelect.session!.myTeam[2].championPickIntent = 12
    beginMyPick(store)
    await settle()
    expect(record().pick.showingAtTurn).toBe(12)
    expect(record().pick.atTurn!.find((pick) => pick.championId === 12)).toMatchObject({
      kind: 'suggested'
    })
  })

  it('keeps the lists of my turns when the client connection drops for a moment', async () => {
    const { advisor, store } = enter()
    const { record, sink } = follow(advisor, store)
    await settle(4500)
    const shown = record().ban.atTurn!.map((ban) => ban.championId)
    store.champSelect.session!.actions[0][2].championId = shown[0]
    advance(store, [])
    await settle(300)
    expect(record().ban).toMatchObject({ own: [shown[0]], done: true })

    // The connection is lost and comes back: the same champion select, the same key.
    Object.assign(game, { isConnected: false })
    await settle(300)
    Object.assign(game, { isConnected: true })
    await settle(300)
    expect(sink.report.mock.calls.at(-1)![0]).toBe('420:draft-101')
    expect(record().ban.turnAt).not.toBeNull()
    expect(record().ban.atTurn!.map((ban) => ban.championId)).toEqual(shown)
    expect(record().ban.ownSeen[0]!.map((ban) => ban.championId)).toEqual(shown)
    expect(record().ban.own).toEqual([shown[0]])
  })

  it('judges a Clash captain’s first ban against the cards of that ban’s own turn', async () => {
    const fixture = createDraftFixture(700)
    fixture.session.localPlayerCellId = 0
    Object.assign(game, fixture.game, { selfPuuid: 'player-0' })
    const pools: Record<string, number[]> = {
      'player-5': [...Array(10).fill(86), ...Array(6).fill(122)],
      'player-6': [...Array(10).fill(64), ...Array(6).fill(121)],
      'player-7': [...Array(10).fill(103), ...Array(6).fill(4)],
      'player-8': [...Array(10).fill(51), ...Array(6).fill(222)],
      'player-9': [...Array(10).fill(412), ...Array(6).fill(89)],
      'player-0': Array(6).fill(266)
    }
    Object.entries(pools).forEach(([puuid, champions], index) => {
      game.draftMatchHistory[puuid] = {
        source: 'sgp',
        queueId: 700,
        scannedCount: champions.length,
        scanLimit: 50,
        data: historyFixture(puuid, champions, DRAFT_ROLES[index % 5], Date.now(), 700)
      }
      game.draftMatchHistoryLoadingState[puuid] = 'loaded'
    })
    const store = useLeagueClientStore()
    store.champSelect.session = fixture.session
    const everyone = new Set([
      ...Object.values(createMetaFixture().lanes).flatMap((lane) => lane.map((c) => c.championId)),
      ...Object.values(pools).flat()
    ])
    store.champSelect.currentPickableChampionIds = everyone
    store.champSelect.currentBannableChampionIds = everyone
    const advisor = scope.run(() => useDraftAdvisor())!
    const { record } = follow(advisor, store)
    /** One turn of the draft is done; the next one begins. */
    const complete = async (index: number, championId: number) => {
      const turns = store.champSelect.session!.actions.map((turn) => turn[0])
      Object.assign(turns[index], { championId, completed: true, isInProgress: false })
      if (turns[index + 1]) turns[index + 1].isInProgress = true
      touch(store)
      await settle(300)
    }
    await settle(4500)
    // The captain bans the first card every time; the other captain bans in between.
    const followed: number[] = []
    for (let round = 0; round < 3; round++) {
      followed.push(advisor.bans.value[0].championId)
      await complete(round * 2, followed[round])
      await complete(round * 2 + 1, [1, 2, 3][round])
    }
    expect(new Set(followed).size).toBe(3)
    expect(record().ban.own).toEqual(followed)
    expect(record().ban.ownSeen.map((list) => list?.[0]?.championId)).toEqual(followed)
    expect(computeDraftScoreboard([played(record())]).recent[0]).toMatchObject({
      ownBan: followed[0],
      banInList: true
    })
  })

  it('says so when a ticked account adds nothing but champion mastery', async () => {
    const { advisor } = enter()
    expect(advisor.linkedEvidence.value).toBeNull()
    game.draftMatchHistory['own-b'] = { ...otherAccountGames('own-b', 420), data: [] }
    game.draftMatchHistoryLoadingState['own-b'] = 'loaded'
    own.mastery = { 'own-b': { 4: { championPoints: 30_000, lastPlayTime: Date.now() } } }
    own.linked = ['own-b']
    await settle(300)
    expect(advisor.linkedEvidence.value).toEqual({
      ticked: 1,
      accounts: 0,
      games: 0,
      masteryOnly: 1
    })
    game.draftMatchHistory['own-b'] = otherAccountGames('own-b', 420)
    expect(advisor.linkedEvidence.value).toEqual({
      ticked: 1,
      accounts: 1,
      games: 10,
      masteryOnly: 0
    })
    // Ticked, but nothing of it can be used.
    game.draftMatchHistory['own-b'] = { ...otherAccountGames('own-b', 420), data: [] }
    own.mastery = { 'own-b': {} }
    expect(advisor.linkedEvidence.value).toEqual({
      ticked: 1,
      accounts: 0,
      games: 0,
      masteryOnly: 0
    })
    own.linked = []
    expect(advisor.linkedEvidence.value).toBeNull()
  })

  /** What the main process holds; it rebuilds whatever a window sends, as the real one does. */
  function mainProcess() {
    const held = reactive({ choices: null as DraftManualChoices | null })
    const sent: unknown[] = []
    return {
      held,
      sent,
      channel: {
        read: () => held.choices,
        write: (draftKey: string, choices: unknown) => {
          sent.push(choices)
          held.choices = sanitizeDraftManualChoices(draftKey, choices)
        }
      }
    }
  }

  it('shares lane, lane opponent and pool between two windows, whichever one they were chosen in', async () => {
    const { advisor: main, store } = enter()
    const other = scope.run(() => useDraftAdvisor({ ownAccounts: () => own }))!
    const { held, sent, channel } = mainProcess()
    const session = () => store.champSelect.session
    scope.run(() => {
      useSharedDraftChoices(main, session, channel)
      useSharedDraftChoices(other, session, channel)
    })
    const { summary, record } = follow(main, store)
    await settle(4500)
    // Nothing chosen: nothing is sent.
    expect(sent).toEqual([])

    // The lane, changed in the other window: the main window's advisor follows, and with it
    // the strip and the record.
    other.selectedRole.value = 'top'
    expect(main.selectedRole.value).toBe('top')
    await settle(300)
    expect(summary().role).toBe('top')
    expect(record().role).toBe('top')
    other.selectedRole.value = null
    expect(main.selectedRole.value).toBeNull()

    // The pool, changed in the main window.
    main.comfortable.value = [103, 238]
    expect(other.comfortable.value).toEqual([103, 238])

    // The lane opponent, once the other side has locked in.
    advance(store, [
      [5, 103],
      [6, 62]
    ])
    other.selectedOpponent.value = championOpponent(62)
    expect(main.selectedOpponent.value).toBe('champion:62')
    expect(held.choices).toEqual({
      draftKey: '420:draft-101',
      role: null,
      opponent: 'champion:62',
      pool: [103, 238]
    })
    await settle(300)
    expect(summary().opponentSource).toBe('manual')

    // "Restore automatic" in one window restores it in the other.
    main.comfortable.value = null
    expect(other.comfortable.value).toBeNull()

    // A window opened later takes over what was chosen before.
    const late = scope.run(() => useDraftAdvisor())!
    scope.run(() => useSharedDraftChoices(late, session, channel))
    expect(late.selectedOpponent.value).toBe('champion:62')

    // Every write went through as lane, champion and pool: nothing else.
    const writes = sent.length
    await settle(300)
    expect(sent).toHaveLength(writes)
    expect(JSON.stringify(sent)).not.toMatch(/player-|slot/)
  })

  it('names an identified opponent by seat between windows, never by id', () => {
    // The five-stack draft of this file's setup: everybody is identified.
    const store = useLeagueClientStore()
    const first = scope.run(() => useDraftAdvisor())!
    const second = scope.run(() => useDraftAdvisor())!
    const { held, sent, channel } = mainProcess()
    scope.run(() => {
      useSharedDraftChoices(first, () => store.champSelect.session, channel)
      useSharedDraftChoices(second, () => store.champSelect.session, channel)
    })
    first.selectedOpponent.value = 'player-7'
    expect(second.selectedOpponent.value).toBe('player-7')
    expect(held.choices).toMatchObject({ opponent: 'cell:7' })
    expect(JSON.stringify(sent)).not.toContain('player-')
    second.selectedOpponent.value = null
    expect(first.selectedOpponent.value).toBeNull()
  })
})
