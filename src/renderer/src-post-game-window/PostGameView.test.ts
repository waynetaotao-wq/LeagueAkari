import { parseReviewMatch } from '@renderer-shared/components/review-studio/analysis'
import { writeReviewArchive } from '@renderer-shared/components/review-studio/archive'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useRankLogStore } from '@renderer-shared/shards/rank-log/store'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import { usePostGameWindowStore } from '@renderer-shared/shards/window-manager/store'
import { type RankLogEntryDto, toAbsoluteLp } from '@shared/shards/rank-log'
import type { SgpGameDetailsLol } from '@shared/types/sgp/match-history'
import { compile } from '@vue/compiler-dom'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { type Component, createRenderer, nextTick, ssrContextKey } from 'vue'

import PostGameFrame from './PostGameFrame.vue'
import frameSource from './PostGameFrame.vue?raw'
import PostGameSummary from './PostGameSummary.vue'
import summarySource from './PostGameSummary.vue?raw'
import PostGameView from './PostGameView.vue'
import viewSource from './PostGameView.vue?raw'
import {
  POST_GAME_FIXTURE_PUUID,
  type PostGameFixtureOptions,
  createPostGameSummary,
  createPostGameTimeline
} from './post-game-fixtures'

// The real view with its real composables (LP line, baseline sentence, loading) on stand-in
// shards. The node environment imports SSR-compiled SFCs, so each template is recompiled for a
// plain host renderer while the real setup keeps running; the host nodes only carry text, and
// the stand-in translation prints the key with its values, which is what the checks read.
function recompile(component: Component, source: string, id: string) {
  const { descriptor } = parse(source)
  const bindings = compileScript(descriptor, { id }).bindings
  ;(component as { render?: unknown }).render = new Function(
    'Vue',
    compile(descriptor.template!.content, {
      mode: 'function',
      prefixIdentifiers: true,
      bindingMetadata: bindings
    }).code
  )(Vue)
}
recompile(PostGameView, viewSource, 'post-game-view-test')
recompile(PostGameFrame, frameSource, 'post-game-frame-test')
recompile(PostGameSummary, summarySource, 'post-game-summary-test')

const ME = POST_GAME_FIXTURE_PUUID
const SERVER = 'NA1'
const DAY = 86_400_000

const stage = vi.hoisted(() => ({
  instances: new Map<unknown, unknown>(),
  events: new Map<string, (...args: unknown[]) => void>(),
  /** What main answers when the popup asks which game it brought up. */
  missed: null as number | null | Promise<number | null>,
  calls: [] as string[],
  lcu: new Map<number, unknown>(),
  sgp: new Map<string, unknown[]>(),
  details: new Map<number, unknown>(),
  entries: [] as unknown[],
  storage: new Map<string, unknown>()
}))

vi.mock('@renderer-shared/shards', () => ({
  useInstance: (constructor: unknown) => stage.instances.get(constructor)
}))
vi.mock('@renderer-shared/shards/ipc', () => ({ AkariIpcRenderer: class {} }))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/sgp', () => ({ SgpRenderer: class {} }))
vi.mock('@renderer-shared/shards/rank-log', () => ({ RankLogRenderer: class {} }))
vi.mock('@renderer-shared/shards/setting-utils', () => ({ SettingUtilsRenderer: class {} }))
vi.mock('@renderer-shared/providers/akari-resource', () => ({
  useAkariResourceProvider: () => ({
    assets: { resolve: (path: string) => path },
    champions: { name: (id: number) => `champion${id}` }
  })
}))
vi.mock('i18next-vue', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}${JSON.stringify(values)}` : key
  })
}))
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  const result: Record<string, Component> = {}
  for (const name of ['NButton', 'NIcon', 'NSpin']) {
    result[name] = defineComponent({
      inheritAttrs: false,
      setup:
        (_, { attrs, slots }) =>
        () =>
          h(name, attrs, slots.default?.())
    })
  }
  return result
})
vi.mock('@vicons/ionicons5', () => ({ Close: { render: () => null } }))
vi.mock('@renderer-shared/components/widgets/ChampionIcon.vue', () => ({
  default: { props: ['championId'], render: () => null }
}))
vi.mock('@renderer-shared/components/match-card/widgets/AchievementIcon.vue', () => ({
  default: { props: ['achievement'], render: () => null }
}))
// 「本局关键复盘」有它自己的读取和测试；这里只看它有没有被放进来。
vi.mock('@renderer-shared/components/review-studio/PostGameReviewEntry.vue', async () => {
  const { h } = await import('vue')
  return { default: { render: () => h('review', {}, 'review-entry') } }
})

interface HostNode {
  type: string
  text: string
  children: HostNode[]
  parent?: HostNode
}
const node = (type: string, text = ''): HostNode => ({ type, text, children: [] })
const renderer = createRenderer<HostNode, HostNode>({
  createElement: (tag) => node(tag),
  createText: (value) => node('text', value),
  createComment: () => node('comment'),
  setText: (target, value) => {
    target.text = value
  },
  setElementText: (target, value) => {
    target.text = value
    target.children = []
  },
  parentNode: (target) => target.parent ?? null,
  nextSibling: (target) => {
    const siblings = target.parent?.children ?? []
    return siblings[siblings.indexOf(target) + 1] ?? null
  },
  insert: (target, parent, anchor) => {
    if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1)
    target.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    if (index < 0) parent.children.push(target)
    else parent.children.splice(index, 0, target)
  },
  remove: (target) => {
    if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1)
  },
  patchProp: () => undefined
})
const textOf = (target: HostNode): string =>
  [target.text, ...target.children.map(textOf)].filter(Boolean).join(' | ')

const apps: Array<{ unmount: () => void }> = []

const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms)
  await nextTick()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const lcuGame = (gameId: number, options: PostGameFixtureOptions = {}) =>
  createPostGameSummary({ ...options, source: 'lcu', gameId }).data
function sgpGame(gameId: number, options: PostGameFixtureOptions = {}) {
  const summary = createPostGameSummary({ ...options, source: 'sgp', gameId })
  if (summary.source !== 'sgp') throw new Error('unexpected source')
  return summary.data
}

let nextEntryId = 1
/** One line of the logged-in account's rank log; made-up numbers. */
function logEntry(
  rank: [tier: string, division: string, leaguePoints: number],
  values: Partial<RankLogEntryDto>
): RankLogEntryDto {
  const [tier, division, leaguePoints] = rank
  const occurredAt = values.occurredAt ?? Date.now() - 60_000
  return {
    id: nextEntryId++,
    kind: 'game',
    queueType: 'RANKED_SOLO_5x5',
    occurredAt,
    observedAt: occurredAt + 5_000,
    gameId: null,
    gameCreation: null,
    gameDuration: null,
    championId: null,
    position: null,
    win: null,
    remake: null,
    kills: null,
    deaths: null,
    assists: null,
    cs: null,
    games: null,
    lpDelta: null,
    tier,
    division,
    leaguePoints,
    absoluteLp: toAbsoluteLp(tier, division, leaguePoints),
    provisional: false,
    wins: null,
    losses: null,
    ...values
  }
}
const startOfLog = () =>
  logEntry(['GOLD', 'II', 40], { kind: 'baseline', occurredAt: Date.now() - 2 * DAY })

/** Earlier games of the same champion and lane, read through the real review pipeline. */
async function seedArchive(games: number, csPerMinute: number) {
  const matches = Array.from({ length: games }, (_, index) => {
    const summary = sgpGame(300 + index, { gameCreation: 1_780_000_000_000 - index * DAY })
    const parsed = parseReviewMatch(
      summary,
      createPostGameTimeline(summary, { csPerMinute }),
      ME,
      SERVER
    )
    if (!parsed.ok) throw new Error(parsed.reason)
    return parsed.match
  })
  await writeReviewArchive(
    stage.instances.get(await shard('setting-utils')) as never,
    { ownerPuuid: ME, ownerServerId: SERVER, targetPuuid: ME, targetServerId: SERVER },
    matches
  )
}

/** The stand-in class the mocked shard module exports. */
async function shard(name: 'ipc' | 'league-client' | 'sgp' | 'rank-log' | 'setting-utils') {
  switch (name) {
    case 'ipc':
      return (await import('@renderer-shared/shards/ipc')).AkariIpcRenderer
    case 'league-client':
      return (await import('@renderer-shared/shards/league-client')).LeagueClientRenderer
    case 'sgp':
      return (await import('@renderer-shared/shards/sgp')).SgpRenderer
    case 'rank-log':
      return (await import('@renderer-shared/shards/rank-log')).RankLogRenderer
    default:
      return (await import('@renderer-shared/shards/setting-utils')).SettingUtilsRenderer
  }
}

async function mount(options: { me?: string | null; phase?: string } = {}) {
  stage.instances.set(await shard('ipc'), {
    call: async (_namespace: string, name: string, owner?: string) => {
      stage.calls.push(name)
      return name === 'getMissedGame' && owner === `${SERVER}:${ME}` ? stage.missed : undefined
    },
    onEventVue: (_namespace: string, name: string, listener: (...args: unknown[]) => void) => {
      stage.events.set(name, listener)
      return () => stage.events.delete(name)
    }
  })
  stage.instances.set(await shard('league-client'), {
    api: {
      matchHistory: {
        getGame: async (gameId: number) => {
          stage.calls.push(`lcu:${gameId}`)
          if (!stage.lcu.has(gameId)) throw new Error('404')
          return { data: await stage.lcu.get(gameId) }
        }
      }
    }
  })
  stage.instances.set(await shard('sgp'), {
    api: {
      matchHistoryQuery: {
        getMatchHistorySummaryByPlayerPuuid: async (puuid: string) => {
          stage.calls.push(`sgp:${puuid}`)
          return { data: { games: stage.sgp.get(puuid) ?? [] } }
        },
        getGameDetailsByGameId: async (gameId: number) => {
          stage.calls.push(`timeline:${gameId}`)
          if (!stage.details.has(gameId)) throw new Error('404')
          return { data: await stage.details.get(gameId) }
        }
      }
    }
  })
  stage.instances.set(await shard('rank-log'), {
    queryEntries: async (query: { puuid: string; sgpServerId: string; queueType?: string }) => {
      stage.calls.push(`rank-log:${query.puuid}`)
      return query.puuid === ME && query.sgpServerId === SERVER
        ? (stage.entries as RankLogEntryDto[]).filter(
            (entry) => entry.queueType === query.queueType
          )
        : []
    }
  })
  stage.instances.set(await shard('setting-utils'), {
    get: async (namespace: string, key: string) => stage.storage.get(`${namespace}/${key}`),
    set: async (namespace: string, key: string, value: unknown) => {
      stage.storage.set(`${namespace}/${key}`, value)
    }
  })

  const pinia = createPinia()
  setActivePinia(pinia)
  const lcs = useLeagueClientStore()
  const sgps = useSgpStore()
  const rankLog = useRankLogStore()
  lcs.connectionState = 'connected'
  lcs.gameflow.phase = (options.phase ?? 'InProgress') as never
  lcs.summoner.me = (options.me === null ? null : { puuid: options.me ?? ME }) as never
  sgps.availability = {
    region: 'NA',
    rsoPlatform: SERVER,
    sgpServerId: SERVER,
    serversSupported: { matchHistory: true, common: true }
  }
  sgps.isTokenReady = true
  sgps.leagueServers = {
    updatedAt: '',
    serverNames: {},
    servers: { [SERVER]: { matchHistory: 'https://example.test', common: '', isTencent: false } }
  }
  rankLog.settings.enabled = true
  rankLog.state.available = true
  usePostGameWindowStore().show = true

  const app = renderer.createApp(PostGameView)
  app.use(pinia)
  app.provide(ssrContextKey, { modules: new Set() })
  const root = node('root')
  app.mount(root)
  apps.push(app)
  await settle()

  /** The client reaches the end-of-game phase of a game. */
  const endGame = (gameId: number) => {
    stage.missed = gameId
    lcs.gameflow.session = { gameData: { gameId } } as never
    lcs.gameflow.phase = 'PreEndOfGame' as never
  }
  return { lcs, sgps, rankLog, endGame, text: () => textOf(root) }
}

beforeEach(() => {
  vi.useFakeTimers()
  stage.events.clear()
  stage.calls.length = 0
  stage.lcu.clear()
  stage.sgp.clear()
  stage.details.clear()
  stage.entries = []
  stage.storage.clear()
  stage.missed = null
})

afterEach(() => {
  apps.splice(0).forEach((app) => app.unmount())
  vi.useRealTimers()
})

describe('post-game popup: what the view shows as the data comes in', () => {
  it('keeps local data while tokens are missing and upgrades once authorised in the lobby', async () => {
    const view = await mount()
    view.sgps.isTokenReady = false
    stage.lcu.set(620, lcuGame(620))
    stage.sgp.set(ME, [sgpGame(620)])
    view.endGame(620)
    await settle()
    expect(view.text()).toContain('Nightfall#TEST')
    expect(stage.calls.filter((call) => call.startsWith('sgp:'))).toHaveLength(0)

    view.lcs.gameflow.phase = 'Lobby'
    view.lcs.gameflow.session = null
    await settle()
    view.sgps.isTokenReady = true
    await settle()
    expect(view.text()).toContain('footnote.sgp')
    expect(stage.calls.filter((call) => call === 'lcu:620')).toHaveLength(1)
  })

  it('never replaces the player’s valid result with a same-numbered game of another player', async () => {
    const view = await mount()
    const other = sgpGame(621)
    other.json.participants.find((player) => player.puuid === ME)!.puuid = 'stranger'
    stage.lcu.set(621, lcuGame(621))
    stage.sgp.set(ME, [other])
    view.endGame(621)
    await settle()
    expect(view.text()).toContain('Nightfall#TEST')
    expect(view.text()).not.toContain('footnote.sgp')
    stage.sgp.set(ME, [sgpGame(621)])
    await settle(3000)
    expect(view.text()).toContain('footnote.sgp')
  })

  it('retries a partial LCU roster when the service is unavailable instead of permanently losing the result', async () => {
    const view = await mount()
    view.sgps.isTokenReady = false
    const summary = lcuGame(632)
    stage.lcu.set(632, { ...summary, participantIdentities: [] })
    view.endGame(632)
    await settle()
    expect(view.text()).toContain('status.loading')
    stage.lcu.set(632, summary)
    await settle(3000)
    expect(view.text()).toContain('Nightfall#TEST')
  })

  it('waits for the log to agree with the observed outcome before showing LP', async () => {
    const view = await mount()
    stage.entries = [
      startOfLog(),
      logEntry(['GOLD', 'II', 61], { gameId: 622, win: true, lpDelta: 21 })
    ]
    stage.sgp.set(ME, [sgpGame(622, { win: false })])
    view.endGame(622)
    await settle()
    expect(view.text()).toContain('lp.pending')
    expect(view.text()).not.toContain('lp.delta')
    stage.entries = [
      startOfLog(),
      logEntry(['GOLD', 'II', 19], { gameId: 622, win: false, lpDelta: -21 })
    ]
    view.rankLog.state.revision++
    await settle()
    expect(view.text()).toContain('lp.delta{"delta":"-21"}')
  })

  it.each(['server result', 'another participant'])(
    'honours a remake flagged only by the %s and never shows a provisional LP gain',
    async (source) => {
      const view = await mount()
      const summary = sgpGame(627)
      if (source === 'server result') summary.json.endOfGameResult = 'Remake'
      else summary.json.participants.at(-1)!.gameEndedInEarlySurrender = true
      stage.sgp.set(ME, [summary])
      stage.entries = [
        startOfLog(),
        logEntry(['GOLD', 'II', 61], { gameId: 627, win: true, lpDelta: 21 })
      ]
      view.endGame(627)
      await settle()
      expect(view.text()).toContain('result.remake')
      expect(view.text()).not.toContain('lp.')
      expect(view.text()).not.toContain('review-entry')
      expect(stage.calls).not.toContain('timeline:627')
    }
  )

  it.each(['ChampSelect', 'WatchInProgress', 'hidden'])(
    'releases the previous summary and stops all rereads when %s',
    async (phase) => {
      const view = await mount()
      stage.lcu.set(623, lcuGame(623))
      view.endGame(623)
      await settle()
      expect(view.text()).toContain('Nightfall#TEST')
      if (phase === 'hidden') usePostGameWindowStore().show = false
      else view.lcs.gameflow.phase = phase as never
      await settle()
      stage.calls.length = 0
      view.rankLog.state.revision++
      await settle(9_000)
      expect(view.text()).not.toContain('Nightfall#TEST')
      expect(stage.calls).toEqual([])
    }
  )

  it('shows the client’s own result first and replaces it with the full data', async () => {
    const view = await mount()
    expect(view.text()).toContain('status.idle')

    stage.lcu.set(601, lcuGame(601))
    view.endGame(601)
    await settle()

    expect(view.text()).toContain('footnote.provisional')
    expect(view.text()).toContain('Nightfall#TEST')
    expect(view.text()).not.toContain('status.')
    // 暂评不是完整数据：不能复盘，也没有和平时比的一句话。
    expect(view.text()).not.toContain('baseline.')

    stage.sgp.set(ME, [sgpGame(601)])
    await settle(3000)

    expect(view.text()).toContain('footnote.sgp')
    expect(view.text()).not.toContain('footnote.provisional')
    expect(view.text()).toContain('review-entry')
    expect(stage.calls.filter((call) => call === 'lcu:601')).toHaveLength(1)
  })

  it('turns the LP line from pending into numbers when the rank log records the game', async () => {
    const view = await mount()
    stage.entries = [startOfLog()]
    stage.sgp.set(ME, [sgpGame(602)])
    view.endGame(602)
    await settle()

    expect(view.text()).toContain('lp.pending')
    expect(view.text()).not.toContain('lp.delta')

    // 上分日志把这一局的读数记上了，并通知界面。
    stage.entries = [
      ...(stage.entries as RankLogEntryDto[]),
      logEntry(['GOLD', 'II', 61], { gameId: 602, win: true, lpDelta: 21 })
    ]
    view.rankLog.state.revision++
    await settle()

    expect(view.text()).toContain('lp.delta{"delta":"+21"}')
    expect(view.text()).toContain('lp.rank{"tier":"shortTiers.GOLD')
    expect(view.text()).toContain('"division":"II","lp":61}')
    expect(view.text()).toContain('lp.today{"net":"+21"}')
    expect(view.text()).not.toContain('lp.pending')
  })

  it.each([
    ['a normal game', { queueId: 430 }, true],
    ['a remake', { remake: true }, true],
    ['a ranked game while the rank log is switched off', {}, false]
  ])('shows no LP line for %s', async (_, options, enabled) => {
    const view = await mount()
    view.rankLog.settings.enabled = enabled
    stage.entries = [startOfLog()]
    stage.sgp.set(ME, [sgpGame(603, options)])
    view.endGame(603)
    await settle()

    expect(view.text()).toContain('Nightfall#TEST')
    expect(view.text()).not.toContain('lp.')
  })

  it('adds the sentence against the player’s usual numbers once the timeline is read', async () => {
    const view = await mount()
    // 以前同英雄同位置的 6 局，每分钟 8 刀；这一局每分钟 6 刀。
    await seedArchive(6, 8)
    const summary = sgpGame(604)
    const timeline = deferred<SgpGameDetailsLol>()
    stage.details.set(604, timeline.promise)
    stage.sgp.set(ME, [summary])
    view.endGame(604)
    await settle()

    expect(view.text()).toContain('footnote.sgp')
    expect(view.text()).not.toContain('baseline.')
    expect(stage.calls.filter((call) => call === 'timeline:604')).toHaveLength(1)

    timeline.resolve(createPostGameTimeline(summary, { csPerMinute: 6 }))
    await settle()

    expect(view.text()).toContain(
      'baseline.lower{"metric":"reviewStudio.baseline.metrics.csDiff10","amount":"20"}'
    )
    // 以前的 6 局对位也相同，所以基线是「同对位」这一档。
    expect(view.text()).toContain('baseline.scope.matchup{"games":6}')
  })

  it('says nothing about the usual numbers without earlier games on this device', async () => {
    const view = await mount()
    const summary = sgpGame(605)
    stage.details.set(605, createPostGameTimeline(summary, { csPerMinute: 6 }))
    stage.sgp.set(ME, [summary])
    view.endGame(605)
    await settle(100)

    expect(view.text()).toContain('footnote.sgp')
    expect(view.text()).not.toContain('baseline.')
  })
})

describe('post-game popup: the account changes or is not known yet', () => {
  it('does not read the next selection on an old phase or a stale session main never presented', async () => {
    const view = await mount()
    view.endGame(630)
    stage.missed = null
    await settle()
    expect(stage.calls.filter((call) => /^(lcu|sgp):/.test(call))).toEqual([])
    stage.sgp.set(ME, [sgpGame(630)])
    stage.missed = 630
    stage.events.get('show-missed-game')!(630)
    await settle()
    expect(view.text()).toContain('result.win')
    view.lcs.gameflow.session = { gameData: { gameId: 631 }, phase: 'ChampSelect' } as never
    await settle()
    expect(stage.calls).not.toContain('lcu:631')
    expect(view.text()).not.toContain('result.win')
  })
  it('ignores the answer to the old account’s pending popup query', async () => {
    const response = deferred<number | null>()
    stage.missed = response.promise
    const view = await mount({ phase: 'None' })
    stage.missed = null
    view.lcs.summoner.me = { puuid: 'another-account' } as never
    await settle()
    stage.lcu.set(624, lcuGame(624))
    response.resolve(624)
    await settle()
    expect(view.text()).toContain('status.idle')
    expect(stage.calls.filter((call) => /^(sgp|lcu):/.test(call))).toEqual([])
  })

  it('recovers the finished game from main when the session has already disappeared', async () => {
    const view = await mount()
    stage.missed = 625
    stage.sgp.set(ME, [sgpGame(625)])
    view.lcs.gameflow.phase = 'PreEndOfGame'
    await settle()
    expect(view.text()).toContain('Nightfall#TEST')
    expect(view.text()).toContain('footnote.sgp')
  })

  it('drops what it shows when another account signs in, and never shows the old account’s LP', async () => {
    const view = await mount()
    stage.entries = [
      startOfLog(),
      logEntry(['GOLD', 'II', 61], { gameId: 606, win: true, lpDelta: 21 })
    ]
    stage.sgp.set(ME, [sgpGame(606)])
    view.endGame(606)
    await settle()
    expect(view.text()).toContain('lp.delta{"delta":"+21"}')

    // 换号要重开客户端：先断开，阶段、会话和账号都清空。
    view.lcs.connectionState = 'disconnected'
    view.lcs.summoner.me = null
    view.lcs.gameflow.phase = null
    view.lcs.gameflow.session = null
    await settle()
    expect(view.text()).toContain('status.idle')
    expect(view.text()).not.toContain('lp.')

    // 再连上时是另一个账号。
    stage.calls.length = 0
    view.lcs.connectionState = 'connected'
    view.lcs.gameflow.phase = 'None' as never
    await settle()
    view.lcs.summoner.me = { puuid: 'another-account' } as never
    await settle(70_000)

    expect(view.text()).toContain('status.idle')
    expect(view.text()).not.toContain('Nightfall#TEST')
    expect(view.text()).not.toContain('lp.')
    // 账号到了以后问一次主进程有没有为它补弹的对局，除此之外不为旧对局发任何请求。
    expect(stage.calls).toEqual(['getMissedGame'])
  })

  it('reloads the game of the end-of-game screen for the account once it is known', async () => {
    const view = await mount({ me: null })
    stage.lcu.set(612, lcuGame(612))
    stage.sgp.set(ME, [sgpGame(612)])
    view.endGame(612)
    await settle()
    // 账号还没到时先等，避免误报“找不到本人”或以旧号查询。
    expect(view.text()).toContain('status.idle')
    expect(stage.calls.filter((call) => /^(lcu|sgp):/.test(call))).toEqual([])

    view.lcs.summoner.me = { puuid: ME } as never
    await settle()

    expect(view.text()).toContain('Nightfall#TEST')
    expect(view.text()).toContain('footnote.sgp')
    expect(view.text()).not.toContain('status.')
  })

  it('loads a game brought up for it as soon as the account is known', async () => {
    const view = await mount({ me: null, phase: 'None' })
    stage.lcu.set(607, lcuGame(607))
    stage.sgp.set(ME, [sgpGame(607)])

    // 主进程已经把弹窗弹出来了，界面这边登录账号的信息还没同步到。
    stage.events.get('show-missed-game')!(607)
    await settle()
    expect(view.text()).toContain('status.idle')
    expect(stage.calls.filter((call) => call.startsWith('lcu:'))).toEqual([])

    stage.missed = 607
    view.lcs.summoner.me = { puuid: ME } as never
    await settle()

    expect(view.text()).toContain('Nightfall#TEST')
    expect(view.text()).toContain('footnote.sgp')
    expect(view.text()).not.toContain('status.idle')
  })

  it('shows nothing of a game main does not bring up for the account that is signed in', async () => {
    const view = await mount({ me: 'another-account', phase: 'None' })
    stage.lcu.set(608, lcuGame(608))
    // 主进程只回答打这一局的账号：对别的账号是 null。
    stage.missed = null
    await settle(70_000)

    expect(view.text()).toContain('status.idle')
    expect(stage.calls.filter((call) => /^(lcu|sgp):/.test(call))).toEqual([])
  })
})

describe('post-game popup: a game that ended without its end-of-game phase', () => {
  it('does not let a delayed missed-game event replace a newer visible settlement', async () => {
    const view = await mount()
    stage.sgp.set(ME, [sgpGame(626), sgpGame(625, { win: false })])
    view.endGame(626)
    await settle()
    stage.missed = 625
    stage.events.get('show-missed-game')!(625)
    await settle()
    expect(view.text()).toContain('result.win')
    expect(stage.calls).not.toContain('lcu:625')
  })

  it('loads the game main brings up, provisional first, with its LP', async () => {
    const view = await mount({ phase: 'None' })
    stage.entries = [
      startOfLog(),
      logEntry(['GOLD', 'III', 81], { gameId: 609, win: false, lpDelta: -19 })
    ]
    stage.lcu.set(609, lcuGame(609, { win: false }))

    stage.missed = 609
    stage.events.get('show-missed-game')!(609)
    await settle()
    expect(view.text()).toContain('footnote.provisional')
    expect(view.text()).toContain('lp.delta{"delta":"-19"}')
    expect(view.text()).toContain('lp.demoted')

    stage.sgp.set(ME, [sgpGame(609, { win: false })])
    await settle(3000)
    expect(view.text()).toContain('footnote.sgp')

    // 回到大厅、开始排队都留着；进入选人后让位。
    view.lcs.gameflow.phase = 'Matchmaking' as never
    await settle()
    expect(view.text()).toContain('Nightfall#TEST')
  })

  it('asks main at startup which game it brought up', async () => {
    stage.missed = 610
    stage.lcu.set(610, lcuGame(610))
    const view = await mount({ phase: 'Lobby' })
    await settle()

    expect(stage.calls).toContain('getMissedGame')
    expect(view.text()).toContain('Nightfall#TEST')
  })

  it.each([
    ['during champion select', 'ChampSelect', 611],
    ['during a game', 'InProgress', 611],
    ['during spectating', 'WatchInProgress', 611],
    ['while waiting for stats', 'WaitingForStats', 611],
    ['without a game id', 'None', 'not-a-game']
  ])('ignores a request %s', async (_, phase, gameId) => {
    const view = await mount({ phase })
    stage.lcu.set(611, lcuGame(611))

    stage.events.get('show-missed-game')!(gameId)
    await settle(5000)

    expect(view.text()).toContain('status.idle')
    expect(stage.calls.filter((call) => call.startsWith('lcu:'))).toEqual([])
  })
})
