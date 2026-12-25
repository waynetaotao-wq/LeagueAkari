import { AiCoachRenderer } from '@renderer-shared/shards/ai-coach'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { RankLogRenderer } from '@renderer-shared/shards/rank-log'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import type { ChampionDataQuery } from '@shared/data-adapter/champion-data'
import type { AiCoachChatRequest, AiCoachChatResult } from '@shared/shards/ai-coach'
import type { SummonerInfo } from '@shared/types/league-client/summoner'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'

import { reviewCoachStorageKey } from './coach-session'
import {
  COACH_STORY_CHAMPIONS,
  COACH_STORY_ITEMS,
  COACH_STORY_PATCH,
  COACH_STORY_PERKS,
  COACH_STORY_PUUID,
  COACH_STORY_SERVER,
  COACH_STORY_SPELLS,
  COACH_STORY_STYLES,
  coachStoryChampionDetails,
  coachStoryGames,
  coachStoryStatistics
} from './coach-story-fixtures'
import { useReviewCoach } from './use-review-coach'

// The coach of one invented game with stand-ins for everything outside the renderer: the AI
// service, the storage, the rank log, the statistics source and the League client.
const mock = vi.hoisted(() => ({
  instances: new Map<unknown, unknown>()
}))
vi.mock('@renderer-shared/shards', () => ({
  useInstance: (constructor: unknown) => mock.instances.get(constructor)
}))
vi.mock('@renderer-shared/shards/ai-coach', () => ({ AiCoachRenderer: class {} }))
vi.mock('@renderer-shared/shards/champion-data', () => ({ ChampionDataRenderer: class {} }))
vi.mock('@renderer-shared/shards/ipc', () => ({ AkariIpcRenderer: class {} }))
vi.mock('@renderer-shared/shards/league-client', () => ({ LeagueClientRenderer: class {} }))
vi.mock('@renderer-shared/shards/rank-log', () => ({ RankLogRenderer: class {} }))
vi.mock('@renderer-shared/shards/setting-utils', () => ({ SettingUtilsRenderer: class {} }))
vi.mock('@renderer-shared/providers/akari-resource', () => ({
  useAkariResourceProvider: () => ({
    runtime: { locale: 'zh-CN' },
    champions: { name: (id: number) => COACH_STORY_CHAMPIONS[id]?.name ?? `英雄${id}` },
    items: { display: (id: number) => COACH_STORY_ITEMS[id] ?? null },
    perks: { name: (id: number) => COACH_STORY_PERKS[id]?.name ?? `符文${id}` },
    summonerSpells: { name: (id: number) => COACH_STORY_SPELLS[id]?.name ?? `技能${id}` },
    queues: { name: (id: number) => (id === 420 ? '单双排位' : `队列${id}`) }
  })
}))
vi.mock('i18next-vue', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const cleanups: Array<() => void> = []

function setup(
  options: {
    statistics?: 'ok' | 'down' | 'slow'
    report?: boolean
    /** A conversation about this game kept on this device from an earlier run of the app. */
    saved?: { system: string; firstMessage: string; answer: string }
  } = {}
) {
  const { match, archive } = coachStoryGames()
  const model = options.report === false ? { ...match, report: null } : match

  const sent: AiCoachChatRequest[] = []
  const coach = {
    chat: async (request: AiCoachChatRequest): Promise<AiCoachChatResult> => {
      sent.push(request)
      return {
        result: 'ok',
        text: '回答',
        truncated: false,
        usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null },
        model: 'stand-in'
      }
    },
    cancel: () => {}
  }
  const stored = new Map<string, unknown>()
  if (options.saved)
    stored.set(
      reviewCoachStorageKey({
        ownerPuuid: COACH_STORY_PUUID,
        ownerServerId: COACH_STORY_SERVER,
        targetPuuid: COACH_STORY_PUUID,
        targetServerId: COACH_STORY_SERVER
      }),
      {
        version: 1,
        conversations: [
          {
            gameId: match.meta.gameId,
            promptVersion: 5,
            system: options.saved.system,
            messages: [
              { role: 'user', content: options.saved.firstMessage },
              { role: 'assistant', content: options.saved.answer }
            ],
            incomplete: null,
            usage: null,
            model: 'stand-in',
            updatedAt: 1_780_000_000_000
          }
        ]
      }
    )
  const storage = {
    get: async (_namespace: string, key: string) => stored.get(key) ?? null,
    set: async (_namespace: string, key: string, value: unknown) => void stored.set(key, value)
  }
  const answer = <T>(data: T) => ({
    status: 'success' as const,
    data,
    preferredSource: 'opgg' as const,
    effectiveSource: 'opgg' as const,
    fallbackReason: null,
    attempts: []
  })
  /** Everything that was asked of the statistics source and of the main process. */
  const asked: unknown[] = []
  const championData = {
    loadPatches: async (query: ChampionDataQuery) => {
      asked.push(query)
      if (options.statistics === 'down') throw new Error('source unreachable')
      if (options.statistics === 'slow') await new Promise(() => {})
      return answer([COACH_STORY_PATCH, '16.21'])
    },
    loadDetails: async (query: ChampionDataQuery, championId: number) => {
      asked.push(query, championId)
      return answer(coachStoryStatistics(championId, query.patch ?? COACH_STORY_PATCH))
    }
  }
  const ipc = {
    call: async (...args: unknown[]) => {
      asked.push(args)
      return { targetVerified: false, overlay: null }
    }
  }
  const leagueClient = {
    api: {
      ranked: {
        getCurrentRankedStats: async () => ({
          data: { queueMap: { RANKED_SOLO_5x5: { tier: 'GOLD' } } }
        })
      },
      gameData: {
        getChampDetails: async (championId: number) => ({
          data: coachStoryChampionDetails(championId)
        })
      }
    }
  }
  mock.instances.clear()
  mock.instances.set(AiCoachRenderer, coach)
  mock.instances.set(SettingUtilsRenderer, storage)
  mock.instances.set(RankLogRenderer, { queryEntries: async () => [] })
  mock.instances.set(ChampionDataRenderer, championData)
  mock.instances.set(AkariIpcRenderer, ipc)
  mock.instances.set(LeagueClientRenderer, leagueClient)

  const lcs = useLeagueClientStore()
  lcs.summoner.me = { puuid: COACH_STORY_PUUID } as SummonerInfo
  lcs.connectionState = 'connected'
  lcs.gameData.items = COACH_STORY_ITEMS
  lcs.gameData.perks = COACH_STORY_PERKS
  lcs.gameData.perkstyles = { schemaVersion: 2, styles: COACH_STORY_STYLES }
  lcs.gameData.summonerSpells = COACH_STORY_SPELLS
  lcs.gameData.champions = COACH_STORY_CHAMPIONS
  useSgpStore().availability.sgpServerId = COACH_STORY_SERVER

  const scope = effectScope()
  cleanups.push(() => scope.stop())
  const fields = scope.run(() =>
    useReviewCoach({ model: () => model, archive: () => archive, active: () => true })
  )!
  return { ...fields, sent, asked }
}

/** Lets the rank, the statistics and the champion abilities arrive. */
async function arrive() {
  for (let round = 0; round < 6; round++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}

/**
 * Opens the coach page of the game: the conversation kept on this device, if there is one, is
 * read when the page first shows it.
 */
async function openPage(options: Parameters<typeof setup>[0] = {}) {
  const coach = setup(options)
  void coach.conversation.value
  await arrive()
  return coach
}

beforeEach(() => {
  setActivePinia(createPinia())
})
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop())
})

describe('copying a game for an AI chat app', () => {
  it('copies exactly what starting a review sends: the instructions, then the first message', async () => {
    const coach = setup()
    await arrive()

    const copied = coach.copyText('full', ' 中期为什么崩了 ')
    await coach.start(' 中期为什么崩了 ')

    expect(coach.sent).toHaveLength(1)
    const [request] = coach.sent
    expect(request.messages).toHaveLength(1)
    expect(copied).toBe(`${request.system}\n\n${request.messages[0].content}`)
    expect(copied).toContain('你是一名经验丰富的英雄联盟教练')
    expect(copied).toContain('<对局资料>\n## 对局概况\n')
    expect(copied!.endsWith('请根据上面的资料复盘这一局。\n\n我特别想了解：中期为什么崩了')).toBe(
      true
    )
  })

  it('carries the ranked statistics and the champion abilities once they are loaded', async () => {
    const coach = setup()
    await arrive()

    expect(coach.statisticsStatus.value).toBe('ready')
    expect(coach.kitsReady.value).toBe(true)
    for (const variant of ['full', 'short'] as const) {
      const copied = coach.copyText(variant, '')!
      expect(copied).toContain('## 排位参考统计（来自 OP.GG')
      expect(copied).not.toContain('这一次没有取到排位参考统计')
      expect(copied).toContain('- Q 阿狸的 Q（冷却 8 秒）：演示用的技能说明。')
    }
  })

  it('copies without the statistics when their source fails, and the text says so', async () => {
    const coach = setup({ statistics: 'down' })
    await arrive()

    expect(coach.statisticsStatus.value).toBe('unavailable')
    const copied = coach.copyText('full', '')!
    expect(copied).toContain('这一次没有取到排位参考统计')
    expect(copied).not.toContain('来自 OP.GG')
    // Everything else is there as usual.
    expect(copied).toContain('## 符文一览（')
    expect(copied).toContain('## 这份资料不包含的东西\n')
  })

  it('has a text to copy while the statistics are still on their way', async () => {
    const coach = setup({ statistics: 'slow' })
    await arrive()

    expect(coach.statisticsStatus.value).toBe('loading')
    expect(coach.copyText('full', '')).toContain('这一次没有取到排位参考统计')
    expect(coach.copyText('short', '')).toContain('<对局资料>\n## 精简版说明\n')
  })

  it('makes the short copy smaller, with instructions that fit it', async () => {
    const coach = setup()
    await arrive()

    const full = coach.copyText('full', '')!
    const short = coach.copyText('short', '')!
    expect(short.length).toBeLessThan(full.length * 0.8)
    expect(full).toContain('## 逐分钟数据（')
    expect(full).toContain('## 逐分钟位置（')
    expect(full).toContain('## 全场击杀（')
    expect(short).not.toMatch(/## (逐分钟数据|逐分钟位置|全场击杀)/)
    // The instructions in front of it do not speak of those tables either.
    expect(short.slice(0, short.indexOf('<对局资料>'))).not.toContain('逐分钟')
    expect(full.slice(0, full.indexOf('<对局资料>'))).toContain('「逐分钟数据」和「逐分钟位置」')
    // What the player took keeps its text; the rest of the rune book is names only.
    expect(short).toContain('基石 电刑：3秒内命中同一英雄三次')
    expect(short).toContain('基石：电刑 ✔\n基石：黑暗收割\n')
    expect(full).toContain('基石：黑暗收割——对生命值低于50%的英雄造成额外伤害并收割灵魂。')
  })

  it('puts no player name and no account id into what is copied', async () => {
    const coach = setup()
    await arrive()

    // The invented players are Player1 … Player10 #TEST with the ids player-1 … player-10.
    const identity = new RegExp(`Player\\d|player-\\d|TEST|${COACH_STORY_SERVER}`)
    for (const variant of ['full', 'short'] as const) {
      const copied = coach.copyText(variant, '')!
      expect(copied).toContain('本人：劫，中单，蓝色方。对位：阿狸。')
      expect(copied).not.toMatch(identity)
    }
    // Loading the statistics for the copy did not give the player away either.
    expect(coach.asked.length).toBeGreaterThan(2)
    expect(JSON.stringify(coach.asked)).not.toMatch(/Player\d|player-\d/)
  })

  it('has nothing to copy for a game that cannot be reviewed', () => {
    const coach = setup({ report: false })

    expect(coach.context.value).toBeNull()
    expect(coach.copyText('full', '')).toBeNull()
    expect(coach.copyText('short', '')).toBeNull()
  })
})

describe('copying what a conversation with the coach sent', () => {
  it('has nothing of the kind before a review was started', async () => {
    const coach = await openPage()

    expect(coach.conversation.value.loaded).toBe(true)
    expect(coach.sentCopyText.value).toBeNull()
  })

  it('reproduces the instructions and the first message of that review, focus included', async () => {
    const coach = await openPage()

    await coach.start('中期为什么崩了')

    const [request] = coach.sent
    expect(coach.sentCopyText.value).toBe(`${request.system}\n\n${request.messages[0].content}`)
    expect(
      coach.sentCopyText.value!.endsWith(
        '请根据上面的资料复盘这一局。\n\n我特别想了解：中期为什么崩了'
      )
    ).toBe(true)
    // What would be sent now is another text: nothing is typed any more.
    expect(coach.copyText('full', '')).not.toBe(coach.sentCopyText.value)
  })

  it('stays what was sent when the game data changes afterwards', async () => {
    const coach = await openPage()
    await coach.start('')
    const sent = coach.sentCopyText.value!
    const before = coach.copyText('full', '')
    expect(before).toBe(sent)

    // The client disconnects: its rune and item texts are gone from what would be sent now.
    useLeagueClientStore().gameData.perks = {}
    await arrive()

    expect(coach.copyText('full', '')).not.toBe(before)
    expect(coach.sentCopyText.value).toBe(sent)
  })

  it('reproduces a conversation kept on this device from an earlier run', async () => {
    const saved = {
      system: '上次用的提示词',
      firstMessage:
        '<对局资料>\n## 对局概况\n上次的资料\n</对局资料>\n\n请根据上面的资料复盘这一局。\n\n我特别想了解：出装',
      answer: '上次的回答'
    }
    const coach = await openPage({ saved })

    expect(coach.conversation.value.messages).toHaveLength(2)
    expect(coach.sentCopyText.value).toBe(`${saved.system}\n\n${saved.firstMessage}`)
    // Not the text that would be sent today.
    expect(coach.sentCopyText.value).not.toContain('你是一名经验丰富的英雄联盟教练')
  })

  it('offers nothing for a kept conversation that does not hold its instructions', async () => {
    const coach = await openPage({
      saved: { system: '', firstMessage: '<对局资料>\n旧资料\n</对局资料>', answer: '旧回答' }
    })

    expect(coach.conversation.value.messages).toHaveLength(2)
    expect(coach.sentCopyText.value).toBeNull()
  })
})
