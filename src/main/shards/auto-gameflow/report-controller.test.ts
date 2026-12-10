import type { AutoReportCategory, AutoReportScope } from '@shared/shards/auto-gameflow'
import { AxiosError } from 'axios'
import { observable, reaction, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AutoGameflowReportController } from './report-controller'
import type { ReportTarget } from './report-logic'

interface ReportRunSettings {
  scope: AutoReportScope
  categories: AutoReportCategory[]
}

interface TestableReportController {
  _runForGame(
    ballotGameId: number | null,
    ballotTargets: ReportTarget[],
    runSettings: ReportRunSettings
  ): Promise<void>
}

const eogStats = {
  gameId: 111,
  reportGameId: 222,
  localPlayer: { puuid: 'self' },
  teams: [
    {
      isPlayerTeam: true,
      players: [{ puuid: 'self', summonerId: 1, isLocalPlayer: true, gameId: 222 }]
    },
    {
      players: [{ puuid: 'enemy', summonerId: 2, summonerName: 'Enemy', gameId: 222 }]
    }
  ]
}

function createHarness(friendReadFails = false) {
  let summary = ''
  const get = vi.fn(async (url: string) => {
    if (url === '/lol-end-of-game/v1/eog-stats-block') {
      return { data: eogStats }
    }
    if (url === '/lol-chat/v1/friends') {
      if (friendReadFails) {
        throw new Error('friends unavailable')
      }
      return { data: [] }
    }
    if (url === '/lol-lobby/v2/party/eog-status') {
      return {
        data: { eogPlayers: ['self'], leftPlayers: [], partySize: 1, readyPlayers: [] }
      }
    }
    if (url === '/lol-player-report-sender/v1/reported-players/gameId/111') {
      return { data: [] }
    }
    throw new Error(`unexpected GET ${url}`)
  })
  const post = vi.fn(async () => ({ data: null }))
  const context = {
    leagueClient: {
      data: {
        gameflow: {
          phase: 'EndOfGame',
          session: {
            gameData: {
              gameId: 111,
              isCustomGame: false,
              queue: { gameMode: 'CLASSIC', maximumParticipantListSize: 2 },
              teamOne: [{ puuid: 'self' }],
              teamTwo: [{ puuid: 'enemy' }]
            }
          }
        },
        summoner: { me: { puuid: 'self' } }
      },
      http: { get, post }
    },
    logger: { info: vi.fn(), warn: vi.fn() },
    settings: {
      autoReportEnabled: true,
      autoReportScope: 'opponents-only',
      autoReportCategories: ['VERBAL_ABUSE']
    },
    state: {
      setLastAutoReportSummary(value: string) {
        summary = value
      }
    }
  }
  const controller = new AutoGameflowReportController(context as never)
  const runForGame = (controller as unknown as TestableReportController)._runForGame.bind(
    controller
  )

  return { context, controller, get, post, runForGame, summary: () => summary }
}

/** 一局里有两名队友和一名对手，用于“举报进行中改设置”的场景 */
const eogStatsWithTeammates = {
  gameId: 111,
  reportGameId: 222,
  localPlayer: { puuid: 'self' },
  teams: [
    {
      isPlayerTeam: true,
      players: [
        { puuid: 'self', summonerId: 1, isLocalPlayer: true, gameId: 222 },
        { puuid: 'ally-one', summonerId: 11, summonerName: 'Ally One', gameId: 222 },
        { puuid: 'ally-two', summonerId: 12, summonerName: 'Ally Two', gameId: 222 }
      ]
    },
    {
      players: [{ puuid: 'enemy', summonerId: 2, summonerName: 'Enemy', gameId: 222 }]
    }
  ]
}

const watchCleanups: Array<() => void> = []

/** 通过 watch() 走完整流程的环境：阶段和设置都是可观察的，像真实运行时那样会触发监听 */
function createWatchHarness(phase: string = 'EndOfGame') {
  const client = observable({ phase })
  const settings = observable({
    autoReportEnabled: true,
    autoReportScope: 'all' as AutoReportScope,
    autoReportCategories: ['VERBAL_ABUSE'] as AutoReportCategory[]
  })
  const get = vi.fn(async (url: string) => {
    if (url === '/lol-end-of-game/v1/eog-stats-block') {
      return { data: eogStatsWithTeammates }
    }
    if (url === '/lol-chat/v1/friends') {
      return { data: [] }
    }
    if (url === '/lol-lobby/v2/party/eog-status') {
      return {
        data: { eogPlayers: ['self'], leftPlayers: [], partySize: 1, readyPlayers: [] }
      }
    }
    if (url === '/lol-player-report-sender/v1/reported-players/gameId/111') {
      return { data: [] }
    }
    throw new Error(`unexpected GET ${url}`)
  })

  /** 已经发出的举报，按顺序 */
  const reports: Array<{ puuid: string; categories: string[] }> = []
  /** 第一条举报停在“提交中”：等测试放行，或像真实请求那样在取消时中断；之后的立即完成 */
  let releaseFirstReport = () => {}
  const post = vi.fn(
    (
      _url: string,
      payload: { offenderPuuid: string; categories: string[] },
      config: { signal: AbortSignal }
    ) => {
      reports.push({ puuid: payload.offenderPuuid, categories: payload.categories })
      if (reports.length > 1) {
        return Promise.resolve({ data: null })
      }
      return new Promise((resolve, reject) => {
        releaseFirstReport = () => resolve({ data: null })
        config.signal.addEventListener(
          'abort',
          () => reject(new AxiosError('canceled', AxiosError.ERR_CANCELED)),
          { once: true }
        )
      })
    }
  )

  const context = {
    leagueClient: {
      data: {
        honor: { ballot: null },
        gameflow: {
          get phase() {
            return client.phase
          },
          session: {
            gameData: {
              gameId: 111,
              isCustomGame: false,
              queue: { gameMode: 'CLASSIC', maximumParticipantListSize: 4 },
              teamOne: [{ puuid: 'self' }, { puuid: 'ally-one' }, { puuid: 'ally-two' }],
              teamTwo: [{ puuid: 'enemy' }]
            }
          }
        },
        summoner: { me: { puuid: 'self' } }
      },
      http: { get, post }
    },
    logger: { info: vi.fn(), warn: vi.fn() },
    mobxUtils: {
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        watchCleanups.push(dispose)
        return dispose
      }
    },
    settings,
    state: { setLastAutoReportSummary: vi.fn(), setAutoReporting: vi.fn() }
  }
  const controller = new AutoGameflowReportController(context as never)
  watchCleanups.push(() => controller.dispose())

  return {
    controller,
    get,
    post,
    releaseFirstReport: () => releaseFirstReport(),
    reports,
    settings
  }
}

afterEach(() => {
  watchCleanups.splice(0).forEach((cleanup) => cleanup())
  vi.useRealTimers()
})

describe('AutoGameflowReportController orchestration', () => {
  it('uses the stats ID for dedupe GET and the report ID for the sequential POST', async () => {
    vi.useFakeTimers()
    const { get, post, runForGame, summary } = createHarness()

    const run = runForGame(222, [], {
      scope: 'opponents-only',
      categories: ['VERBAL_ABUSE']
    })
    await vi.runAllTimersAsync()
    await run

    expect(get).toHaveBeenCalledWith(
      '/lol-player-report-sender/v1/reported-players/gameId/111',
      expect.objectContaining({ timeout: 2000, 'axios-retry': { retries: 0 } })
    )
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(
      '/lol-player-report-sender/v1/end-of-game-reports',
      {
        gameId: 222,
        offenderPuuid: 'enemy',
        offenderSummonerId: 2,
        categories: ['VERBAL_ABUSE'],
        comment: ''
      },
      expect.objectContaining({ timeout: 17_500, 'axios-retry': { retries: 0 } })
    )
    expect(summary()).toBe('上一局：已举报 1 人（仅敌方）')
  })

  it('fails closed with zero POSTs when the friend safety read never succeeds', async () => {
    vi.useFakeTimers()
    const { post, runForGame, summary } = createHarness(true)

    const run = runForGame(222, [], {
      scope: 'opponents-only',
      categories: ['VERBAL_ABUSE']
    })
    await vi.runAllTimersAsync()
    await run

    expect(post).not.toHaveBeenCalled()
    expect(summary()).toBe('上一局：好友列表获取失败，为避免误伤好友已跳过')
  })

  it('keeps local dedupe when a 429 response is followed by cancellation before verification', async () => {
    vi.useFakeTimers()
    const { context, controller, post, runForGame } = createHarness()
    post.mockImplementationOnce(async () => {
      context.leagueClient.data.gameflow.phase = 'Lobby'
      throw Object.assign(new AxiosError('rate limited'), {
        response: { status: 429, headers: {}, data: {} }
      })
    })

    const run = runForGame(222, [], {
      scope: 'opponents-only',
      categories: ['VERBAL_ABUSE']
    })
    await vi.runAllTimersAsync()
    await run

    const handledTargets = (
      controller as unknown as { _locallyHandledTargetIds: Map<string, Set<string>> }
    )._locallyHandledTargetIds
    expect(post).toHaveBeenCalledTimes(1)
    expect(handledTargets.get('111:222')).toContain('enemy')
  })
})

describe('AutoGameflowReportController settings changed while a run is in progress', () => {
  it('stops reporting teammates once the scope is switched to opponents only', async () => {
    vi.useFakeTimers()
    const { controller, releaseFirstReport, reports, settings } = createWatchHarness()
    controller.watch()
    await vi.advanceTimersByTimeAsync(1000)
    expect(reports.map((report) => report.puuid)).toEqual(['ally-one'])

    // 第一名队友还在提交，用户把范围从“敌我全部”改成“仅敌方”
    runInAction(() => (settings.autoReportScope = 'opponents-only'))
    releaseFirstReport()
    await vi.runAllTimersAsync()

    // 剩下的那名队友不再被举报；对手仍按新设置举报，已处理过的人不重复
    expect(reports.map((report) => report.puuid)).toEqual(['ally-one', 'enemy'])
  })

  it('uses the newly chosen reasons for everyone not yet reported', async () => {
    vi.useFakeTimers()
    const { controller, releaseFirstReport, reports, settings } = createWatchHarness()
    controller.watch()
    await vi.advanceTimersByTimeAsync(1000)

    runInAction(() => (settings.autoReportCategories = ['LEAVING_AFK']))
    releaseFirstReport()
    await vi.runAllTimersAsync()

    expect(reports).toEqual([
      { puuid: 'ally-one', categories: ['VERBAL_ABUSE'] },
      { puuid: 'ally-two', categories: ['LEAVING_AFK'] },
      { puuid: 'enemy', categories: ['LEAVING_AFK'] }
    ])
  })

  it('does not start another run when the settings change after the run has finished', async () => {
    vi.useFakeTimers()
    const { controller, get, releaseFirstReport, reports, settings } = createWatchHarness()
    controller.watch()
    await vi.advanceTimersByTimeAsync(1000)
    releaseFirstReport()
    await vi.runAllTimersAsync()
    expect(reports.map((report) => report.puuid)).toEqual(['ally-one', 'ally-two', 'enemy'])
    const readsSoFar = get.mock.calls.length

    runInAction(() => {
      settings.autoReportScope = 'opponents-only'
      settings.autoReportCategories = ['LEAVING_AFK']
    })
    await vi.runAllTimersAsync()

    expect(get.mock.calls.length).toBe(readsSoFar)
    expect(reports).toHaveLength(3)
  })
})
