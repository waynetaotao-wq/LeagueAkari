<template>
  <!-- 弹窗固定 440×780 -->
  <div class="demo-window">
    <PostGameFrame
      :weights-note="t('weights.builtIn')"
      :notice="scene.notice"
      :loading="scene.loading"
      :closable="scene.closable"
    >
      <PostGameSummary
        v-if="scene.view"
        :view="scene.view"
        :splash-url="splashUrl"
        :refreshing="scene.refreshing"
        :lp="scene.lp"
        :baseline="scene.baseline"
      >
        <template v-if="scene.review" #review>
          <!-- 「本局关键复盘」在真实弹窗里由 PostGameReviewEntry 画（它要读时间线）。这里照它的
               结构和样式类放一块示意，高度与真实的两条片段时相同（83） -->
          <div class="shrink-0 border-t border-white/10 px-3.5 py-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-semibold">{{ t('review.title') }}</span>
              <NButton size="tiny" secondary>{{ t('review.open') }}</NButton>
            </div>
            <div
              v-for="moment of DEMO_MOMENTS"
              :key="moment.time"
              class="mt-1.5 flex gap-2 text-xs"
            >
              <span class="shrink-0 tabular-nums opacity-60">{{ moment.time }}</span>
              <span class="min-w-0 truncate">{{ moment.title }}</span>
            </div>
          </div>
        </template>
      </PostGameSummary>
    </PostGameFrame>
  </div>
</template>

<script setup lang="ts">
import { AKARI_POSITION_WEIGHTS } from '@renderer-shared/components/match-card/utils/akari-score'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { useTranslation } from 'i18next-vue'
import { NButton } from 'naive-ui'
import { computed } from 'vue'

import PostGameFrame from './PostGameFrame.vue'
import PostGameSummary from './PostGameSummary.vue'
import type { PostGameBaselineSentence } from './post-game-baseline'
import {
  POST_GAME_FIXTURE_PUUID,
  type PostGameFixtureOptions,
  createPostGameSummary
} from './post-game-fixtures'
import type { PostGameLp } from './post-game-lp'
import { type PostGameView, buildPostGameView } from './post-game-view-model'

// [lolps] 赛后小结弹窗的预览：每个场景对应一种状态。对局、胜点和基线数字全是编的。

export type PostGameDemoScenario =
  | 'win'
  | 'loss'
  | 'promotion'
  | 'fullest'
  | 'lpPending'
  | 'provisional'
  | 'remake'
  | 'unsupportedMode'
  | 'botGame'
  | 'normalGame'
  | 'loading'
  | 'notStored'

const props = withDefaults(defineProps<{ initialScenario?: PostGameDemoScenario }>(), {
  initialScenario: 'win'
})
const { t } = useTranslation(undefined, { keyPrefix: 'postGame' })
const resources = useAkariResourceProvider()

/** 片段标题在真实弹窗里由复盘分析生成（中文），这里是编的两条。 */
const DEMO_MOMENTS = [
  { time: '12:40–13:25', title: '中路河道交战后丢小龙' },
  { time: '21:05–22:10', title: '大龙团前单独阵亡' }
]

const known = (values: Partial<Extract<PostGameLp, { state: 'known' }>>): PostGameLp => ({
  state: 'known',
  lpDelta: 21,
  tier: 'GOLD',
  division: 'II',
  leaguePoints: 61,
  isApex: false,
  provisional: false,
  move: null,
  todayNet: 38,
  streak: { win: true, length: 3 },
  ...values
})

const sentence = (values: Partial<PostGameBaselineSentence>): PostGameBaselineSentence => ({
  key: 'cs10',
  unit: 'count',
  value: 62,
  usual: 76,
  difference: -14,
  extreme: false,
  tone: 'worse',
  scope: 'champion',
  samples: 23,
  ...values
})

interface Scene {
  view: PostGameView | null
  notice?: string
  loading?: boolean
  closable?: boolean
  refreshing?: boolean
  review?: boolean
  lp: PostGameLp | null
  baseline: PostGameBaselineSentence | null
}

function viewOf(options: PostGameFixtureOptions) {
  const result = buildPostGameView(
    createPostGameSummary(options),
    POST_GAME_FIXTURE_PUUID,
    AKARI_POSITION_WEIGHTS
  )
  return result.ok ? result.view : null
}

const scene = computed<Scene>(() => {
  switch (props.initialScenario) {
    case 'loss':
      return {
        view: viewOf({ win: false }),
        review: true,
        lp: known({
          lpDelta: -19,
          leaguePoints: 21,
          todayNet: -40,
          streak: { win: false, length: 2 }
        }),
        // 时间类指标，样本不足 10 局：只说数字，不标好坏。
        baseline: sentence({
          key: 'firstCoreAt',
          unit: 'time',
          value: 780_000,
          usual: 700_000,
          difference: 80_000,
          tone: 'neutral',
          scope: 'matchup',
          samples: 7
        })
      }
    case 'promotion':
      return {
        view: viewOf({}),
        review: true,
        lp: known({
          lpDelta: 22,
          tier: 'PLATINUM',
          division: 'IV',
          leaguePoints: 12,
          move: 'promoted',
          todayNet: 61,
          streak: { win: true, length: 4 }
        }),
        // 至少 20 局且明显偏离：才用「明显」。
        baseline: sentence({
          key: 'killParticipation',
          unit: 'share',
          value: 0.71,
          usual: 0.52,
          difference: 0.19,
          extreme: true,
          tone: 'better',
          samples: 31
        })
      }
    case 'fullest':
      // 最占地方的组合：胜点一行带晋级、今天和连胜，加上名字最长的一项指标的「明显」句子，
      // 再加复盘块。英文下一句话占两行；十个人仍要全部看得见。
      return {
        view: viewOf({}),
        review: true,
        lp: known({
          lpDelta: 24,
          tier: 'EMERALD',
          division: 'IV',
          leaguePoints: 100,
          move: 'promoted',
          todayNet: 104,
          streak: { win: true, length: 12 }
        }),
        baseline: sentence({
          key: 'enemyObjectivesAfterDeath',
          unit: 'count',
          value: 4,
          usual: 1,
          difference: 3,
          extreme: true,
          tone: 'worse',
          samples: 123
        })
      }
    case 'lpPending':
      return { view: viewOf({}), review: true, lp: { state: 'pending' }, baseline: null }
    case 'provisional':
      // 只有客户端自己的数据：暂评，胜点还在结算，没有复盘和基线。
      return {
        view: viewOf({ source: 'lcu' }),
        refreshing: true,
        lp: { state: 'pending' },
        baseline: null
      }
    case 'remake':
      return { view: viewOf({ remake: true }), lp: null, baseline: null }
    case 'unsupportedMode':
      return {
        view: null,
        notice: t('status.unsupportedMode'),
        closable: true,
        lp: null,
        baseline: null
      }
    case 'botGame':
      return { view: viewOf({ bots: true, queueId: 870 }), lp: null, baseline: null }
    case 'normalGame':
      // 匹配：没有胜点一行，只有和平时比的一句话。
      return {
        view: viewOf({ queueId: 430 }),
        review: true,
        lp: null,
        baseline: sentence({
          key: 'deaths',
          unit: 'count',
          value: 2,
          usual: 5,
          difference: -3,
          tone: 'better',
          samples: 14
        })
      }
    case 'loading':
      return {
        view: null,
        notice: t('status.loading', { attempt: 2, max: 20 }),
        loading: true,
        lp: null,
        baseline: null
      }
    case 'notStored':
      return { view: null, notice: t('status.notStored'), lp: null, baseline: null }
    default:
      return { view: viewOf({}), review: true, lp: known({}), baseline: sentence({}) }
  }
})

const splashUrl = computed(() => {
  const championId = scene.value.view?.me.championId
  return championId
    ? resources.assets.resolve(
        `/lol-game-data/assets/v1/champion-splashes/${championId}/${championId * 1000}.jpg`
      )
    : undefined
})
</script>

<style scoped>
/* 边框画在外面：里面正好是弹窗的 440×780 */
.demo-window {
  box-sizing: content-box;
  width: 440px;
  height: 780px;
  margin: 16px auto;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
}
</style>
