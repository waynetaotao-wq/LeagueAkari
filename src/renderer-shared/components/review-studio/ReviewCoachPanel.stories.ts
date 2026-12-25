import { AiCoachRenderer } from '@renderer-shared/shards/ai-coach'
import { useAiCoachStore } from '@renderer-shared/shards/ai-coach/store'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { RankLogRenderer } from '@renderer-shared/shards/rank-log'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import type { AkariManager } from '@shared/akari-shard'
import type { ChampionDataQuery } from '@shared/data-adapter/champion-data'
import type { AiCoachChatRequest, AiCoachChatResult } from '@shared/shards/ai-coach'
import type { SummonerInfo } from '@shared/types/league-client/summoner'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { NTag } from 'naive-ui'
import { getCurrentInstance, onBeforeUnmount, onMounted, ref } from 'vue'

import ReviewCoachPanel from './ReviewCoachPanel.vue'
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
import { REVIEW_STORAGE_NAMESPACE } from './notes'

// The "AI 教练" page of one game on its own, for the copy-to-a-chat-app path. Synthetic data
// only; every shard is a stand-in kept in this story's memory, and so is the clipboard: the
// stories that show a result click 「复制给 AI」 by themselves about two seconds after opening.

/** Stories whose AI service is connected; all others have no key at all. */
const CONNECTED = new Set(['Connected', 'Answered'])
/** Stories that open on a conversation kept on this device from an earlier review. */
const ANSWERED = new Set(['Answered'])
/** What that earlier review sent: invented, and deliberately not what would be sent today. */
const SENT_BEFORE = {
  system: '（演示）这次对话开始时用的提示词。',
  firstMessage:
    '<对局资料>\n## 对局概况\n（演示）这次对话开始时发送的对局资料。\n</对局资料>\n\n请根据上面的资料复盘这一局。\n\n我特别想了解：中期为什么崩了'
}
/** Stories in which the stand-in statistics source cannot be reached. */
const STATISTICS_DOWN = new Set(['No Statistics'])
/** Stories in which the system refuses the clipboard. */
const CLIPBOARD_REFUSED = new Set(['Copy Failed'])
/** Stories that press the copy button once everything has loaded. */
const COPIES_BY_ITSELF = new Set(['Copied', 'No Statistics', 'Copy Failed'])
const AUTO_COPY_DELAY_MS = 2000

const COACH_ANSWER = `**一句话总结**：对线期拿到了一血，10 到 20 分钟的两次阵亡把优势还了回去。

## 最关键的时刻

1. **10:12 下河道阵亡**：阵亡之后敌方拿下了炼狱小龙。
2. **19:50 上半野区阵亡**：三个人来抓，资料里看不出当时有没有视野。

## 下一局只改一件事

**去河道之前，先看一眼小地图上敌方打野最后出现的位置。**`

const meta = {
  title: 'Renderer Shared/Review Studio/Coach Copy',
  parameters: { akariStoryPanelMaxWidth: 900 },
  render: (_args, context) => ({
    components: { ReviewCoachPanel, NTag },
    setup() {
      const { match, archive } = coachStoryGames()
      const appContext = getCurrentInstance()!.appContext
      const previousManager = appContext.config.globalProperties.$akariManager
      const wait = async (ms = 180) => new Promise((resolve) => setTimeout(resolve, ms))

      const coachStore = useAiCoachStore()
      const previousCoach = { settings: { ...coachStore.settings }, state: { ...coachStore.state } }
      Object.assign(coachStore.settings, {
        provider: 'anthropic',
        anthropicModel: 'claude-opus-5-5',
        anthropicBaseUrl: '',
        openaiBaseUrl: '',
        openaiModel: ''
      })
      Object.assign(coachStore.state, {
        hasAnthropicKey: CONNECTED.has(context.name),
        hasOpenaiKey: false,
        canPersistKeys: true
      })
      const aiCoach = {
        chat: async (
          _request: AiCoachChatRequest,
          onDelta: (text: string) => void
        ): Promise<AiCoachChatResult> => {
          await wait(600)
          for (let offset = 0; offset < COACH_ANSWER.length; offset += 8) {
            onDelta(COACH_ANSWER.slice(offset, offset + 8))
            await wait(25)
          }
          return {
            result: 'ok',
            text: COACH_ANSWER,
            truncated: false,
            usage: { inputTokens: 9_800, outputTokens: 240, cachedInputTokens: 0 },
            model: 'claude-opus-5-5'
          }
        },
        cancel: async () => {},
        setApiKey: async () => {
          coachStore.state.hasAnthropicKey = true
          return { result: 'ok', persisted: true }
        },
        clearApiKey: async () => {
          coachStore.state.hasAnthropicKey = false
          return true
        },
        setSetting: async (key: keyof typeof coachStore.settings, value: string) => {
          Object.assign(coachStore.settings, { [key]: value })
        }
      }
      const storage = new Map<string, unknown>()
      if (ANSWERED.has(context.name))
        storage.set(
          `${REVIEW_STORAGE_NAMESPACE}:${reviewCoachStorageKey({
            ownerPuuid: COACH_STORY_PUUID,
            ownerServerId: COACH_STORY_SERVER,
            targetPuuid: COACH_STORY_PUUID,
            targetServerId: COACH_STORY_SERVER
          })}`,
          {
            version: 1,
            conversations: [
              {
                gameId: match.meta.gameId,
                promptVersion: 5,
                system: SENT_BEFORE.system,
                messages: [
                  { role: 'user', content: SENT_BEFORE.firstMessage },
                  { role: 'assistant', content: COACH_ANSWER }
                ],
                incomplete: null,
                usage: { inputTokens: 9_800, outputTokens: 240, cachedInputTokens: 0 },
                model: 'claude-opus-5-5',
                updatedAt: Date.UTC(2026, 10, 12, 21)
              }
            ]
          }
        )
      const storedSettings = {
        get: async (namespace: string, key: string) => storage.get(`${namespace}:${key}`) ?? null,
        set: async (namespace: string, key: string, value: unknown) => {
          storage.set(`${namespace}:${key}`, structuredClone(value))
        }
      }
      // The same-rank statistics come from a stand-in source that answers after a moment, or not
      // at all.
      const answer = <T>(data: T) => ({
        status: 'success' as const,
        data,
        preferredSource: 'opgg' as const,
        effectiveSource: 'opgg' as const,
        fallbackReason: null,
        attempts: []
      })
      const championData = {
        loadPatches: async () => {
          await wait()
          if (STATISTICS_DOWN.has(context.name)) throw new Error('stand-in source unreachable')
          return answer([COACH_STORY_PATCH, '16.21'])
        },
        loadDetails: async (query: ChampionDataQuery, championId: number) => {
          await wait(600)
          return answer(coachStoryStatistics(championId, query.patch ?? COACH_STORY_PATCH))
        }
      }
      // The only direct call is the matchup-only statistics, which this source does not have.
      const ipc = { call: async () => ({ targetVerified: false, overlay: null }) }
      const leagueClient = {
        api: {
          ranked: {
            getCurrentRankedStats: async () => ({
              data: { queueMap: { RANKED_SOLO_5x5: { tier: 'GOLD' } } }
            })
          },
          gameData: {
            getChampDetails: async (championId: number) => {
              await wait()
              return { data: coachStoryChampionDetails(championId) }
            }
          }
        }
      }
      appContext.config.globalProperties.$akariManager = {
        getInstance: (constructor: unknown) => {
          if (constructor === AiCoachRenderer) return aiCoach
          if (constructor === SettingUtilsRenderer) return storedSettings
          if (constructor === RankLogRenderer) return { queryEntries: async () => [] }
          if (constructor === ChampionDataRenderer) return championData
          if (constructor === AkariIpcRenderer) return ipc
          if (constructor === LeagueClientRenderer) return leagueClient
          throw new Error('Unexpected shard requested by coach preview')
        }
      } as AkariManager

      const sgpStore = useSgpStore()
      const lcs = useLeagueClientStore()
      const previousState = {
        sgpServerId: sgpStore.availability.sgpServerId,
        summoner: lcs.summoner.me,
        items: lcs.gameData.items,
        perks: lcs.gameData.perks,
        perkstyles: lcs.gameData.perkstyles,
        summonerSpells: lcs.gameData.summonerSpells,
        champions: lcs.gameData.champions,
        connectionState: lcs.connectionState
      }
      lcs.gameData.items = COACH_STORY_ITEMS
      lcs.gameData.perks = COACH_STORY_PERKS
      lcs.gameData.perkstyles = { schemaVersion: 2, styles: COACH_STORY_STYLES }
      lcs.gameData.summonerSpells = COACH_STORY_SPELLS
      lcs.gameData.champions = COACH_STORY_CHAMPIONS
      // The champion abilities are only asked for while the client is connected.
      lcs.connectionState = 'connected'
      lcs.summoner.me = { puuid: COACH_STORY_PUUID } as SummonerInfo
      sgpStore.availability.sgpServerId = COACH_STORY_SERVER

      // A clipboard of this story's own: a preview frame is often not allowed to write to the
      // real one, and the stories that show a result must not depend on that.
      const copied = ref<number | null>(null)
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            if (CLIPBOARD_REFUSED.has(context.name)) throw new Error('stand-in clipboard refused')
            copied.value = text.length
          }
        }
      })

      const root = ref<HTMLElement | null>(null)
      let timer: ReturnType<typeof setTimeout> | undefined
      onMounted(() => {
        if (COPIES_BY_ITSELF.has(context.name))
          timer = setTimeout(
            () => root.value?.querySelector<HTMLButtonElement>('.coach-copy-full')?.click(),
            AUTO_COPY_DELAY_MS
          )
      })
      onBeforeUnmount(() => {
        clearTimeout(timer)
        // Removes this story's own property, so the browser's clipboard is back.
        delete (navigator as { clipboard?: unknown }).clipboard
        appContext.config.globalProperties.$akariManager = previousManager
        sgpStore.availability.sgpServerId = previousState.sgpServerId
        lcs.summoner.me = previousState.summoner
        lcs.gameData.items = previousState.items
        lcs.gameData.perks = previousState.perks
        lcs.gameData.perkstyles = previousState.perkstyles
        lcs.gameData.summonerSpells = previousState.summonerSpells
        lcs.gameData.champions = previousState.champions
        lcs.connectionState = previousState.connectionState
        Object.assign(coachStore.settings, previousCoach.settings)
        Object.assign(coachStore.state, previousCoach.state)
      })
      return { match, archive, root, copied }
    },
    template: `<div ref="root" class="flex flex-col gap-3 p-4">
      <div class="flex items-center gap-3">
        <NTag type="warning">演示数据 · 仅验证界面交互</NTag>
        <NTag v-if="copied !== null" type="success">演示剪贴板收到 {{ copied.toLocaleString() }} 字</NTag>
      </div>
      <ReviewCoachPanel :model="match" :archive="archive" active />
    </div>`
  })
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>
/** No AI service is connected (no API key): copying for a chat app is the main action. */
export const NoService: Story = {}
/** The same page a moment after 「复制给 AI」 was pressed: the notice says what to do next. */
export const Copied: Story = {}
/**
 * The statistics source cannot be reached: the page says so, the copy still works and its
 * notice says the copied text has no such part.
 */
export const NoStatistics: Story = {}
/** The system refuses the clipboard: the notice says so and leaves the text to copy by hand. */
export const CopyFailed: Story = {}
/** An AI service is connected: starting a review is the main action, the copy a second way. */
export const Connected: Story = {}
/**
 * A review of this game was written earlier. Under the answer the copy is one button, and it
 * copies what that conversation sent when it started (the stand-in clipboard shows how much),
 * not what would be sent today.
 */
export const Answered: Story = {}
