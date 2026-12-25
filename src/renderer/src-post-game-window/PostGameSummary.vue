<template>
  <!-- 头图：本局英雄原画 + 本人信息 + 胜负 + 胜点 + 和平时比的一句话 + 三个数字 -->
  <section class="pg-hero" :class="`pg-hero-${outcome}`">
    <div v-if="splashUrl" class="pg-hero-bg" :style="{ backgroundImage: `url(${splashUrl})` }" />
    <div class="pg-hero-shade" />
    <div class="pg-hero-content">
      <div class="pg-hero-main">
        <div class="pg-avatar-wrap">
          <div class="pg-hero-avatar" :class="`ring-${outcome}`">
            <ChampionIcon :champion-id="view.me.championId" class="pg-hero-champ" round />
          </div>
          <span
            v-if="view.me.badge"
            class="pg-badge pg-badge-lg"
            :class="`pg-badge-${view.me.badge.toLowerCase()}`"
          >
            {{ view.me.badge }}
          </span>
        </div>
        <div class="min-w-0 flex-1">
          <div class="pg-hero-name" :title="nameOf(view.me)">
            {{ nameOf(view.me) }}
            <span
              v-if="view.me.rank"
              class="pg-rank pg-rank-hero"
              :class="{ 'pg-rank-top': view.me.rank <= 3 }"
              >{{ t('place', { rank: view.me.rank }) }}</span
            >
          </div>
          <div class="pg-hero-sub">{{ subtitle }}</div>
          <div v-if="view.me.tag || view.me.achievements.length" class="pg-chips">
            <span v-if="view.me.tag" class="pg-tag" :class="TAG_CLASS[view.me.tag]">{{
              t(`tags.${view.me.tag}`)
            }}</span>
            <AchievementIcon v-for="a of view.me.achievements" :key="a.key" :achievement="a" />
          </div>
        </div>
        <div class="pg-result" :class="`pg-result-${outcome}`">
          <span class="pg-result-text" :class="{ 'pg-result-text-wide': resultText.length > 1 }">{{
            resultText
          }}</span>
        </div>
      </div>

      <div v-if="lp || baseline" class="pg-insights">
        <!-- 胜点：这一局的涨跌、之后的段位、今天的净胜点、连胜连败；日志还没记上时先说「结算中」。
             一行放不下时右边的「今天 / 连胜」换到下一行，段位和胜点从不截断 -->
        <div v-if="lp" class="pg-lp">
          <span v-if="lp.state === 'pending'" class="pg-lp-pending">{{ t('lp.pending') }}</span>
          <template v-else>
            <span class="pg-lp-main">
              <span v-if="lp.lpDelta !== null" class="pg-lp-delta" :class="toneOf(lp.lpDelta)">{{
                t('lp.delta', { delta: signed(lp.lpDelta) })
              }}</span>
              <span class="pg-lp-rank">{{ rankText }}</span>
              <span v-if="lp.move" class="pg-lp-move" :class="`pg-lp-${lp.move}`">{{
                t(`lp.${lp.move}`)
              }}</span>
            </span>
            <span v-if="lp.todayNet !== null || lp.streak" class="pg-lp-side">
              <span v-if="lp.todayNet !== null" :class="toneOf(lp.todayNet)">{{
                t('lp.today', { net: signed(lp.todayNet) })
              }}</span>
              <span v-if="lp.streak" :class="lp.streak.win ? 'pg-tone-up' : 'pg-tone-down'">{{
                t(lp.streak.win ? 'lp.winStreak' : 'lp.lossStreak', { count: lp.streak.length })
              }}</span>
            </span>
          </template>
        </div>

        <!-- 和你平时比：只说最突出的一项；没有基线就没有这一行。长句子（英文）可以占两行 -->
        <div v-if="baseline" class="pg-baseline" :title="baselineText">
          <span class="pg-baseline-text" :class="`pg-baseline-${baseline.tone}`">{{
            baselineText
          }}</span>
          <span class="pg-baseline-scope">{{
            t(`baseline.scope.${baseline.scope}`, { games: baseline.samples })
          }}</span>
        </div>
      </div>

      <div class="pg-hero-stats">
        <div class="pg-stat">
          <span class="pg-stat-label">{{ t('stats.duration') }}</span>
          <span class="pg-stat-value">{{ durationText }}</span>
        </div>
        <div class="pg-stat">
          <span class="pg-stat-label">{{ t('stats.rating') }}</span>
          <span class="pg-stat-value pg-stat-rating" :class="ratingClass(view.me.rating)">{{
            ratingText(view.me.rating)
          }}</span>
        </div>
        <div class="pg-stat">
          <span class="pg-stat-label">{{ t('stats.kda') }}</span>
          <span class="pg-stat-value"
            >{{ view.me.kills }}<span class="pg-sep">/</span
            ><span class="text-red-300">{{ view.me.deaths }}</span
            ><span class="pg-sep">/</span>{{ view.me.assists }}</span
          >
        </div>
      </div>
    </div>
  </section>

  <!-- 双方列表 -->
  <section class="pg-teams">
    <div v-for="team of view.teams" :key="team.key" class="pg-team">
      <div class="pg-team-head">
        <span class="pg-team-title" :class="teamClass(team.win)">{{
          t('team.title', {
            side: t(team.isMine ? 'team.mine' : 'team.enemy'),
            result: t(view.remake ? 'team.remake' : team.win ? 'team.win' : 'team.loss')
          })
        }}</span>
        <span class="pg-team-kda">{{ team.kills }} / {{ team.deaths }} / {{ team.assists }}</span>
        <span class="pg-col-head-rating">{{ t('team.rating') }}</span>
      </div>
      <div v-for="row of team.rows" :key="row.id" class="pg-row" :class="{ 'pg-row-me': row.isMe }">
        <div class="pg-avatar-wrap">
          <ChampionIcon :champion-id="row.championId" class="pg-row-champ" round />
          <span v-if="row.badge" class="pg-badge" :class="`pg-badge-${row.badge.toLowerCase()}`">
            {{ row.badge }}
          </span>
        </div>
        <div class="pg-row-body">
          <div class="pg-row-line1">
            <span class="pg-row-name" :title="nameOf(row)">{{ nameOf(row) }}</span>
            <span v-if="row.rank" class="pg-rank" :class="{ 'pg-rank-top': row.rank <= 3 }">{{
              t('place', { rank: row.rank })
            }}</span>
            <span v-if="row.position !== 'UNKNOWN'" class="pg-row-pos">{{
              t(`position.${row.position}`)
            }}</span>
          </div>
          <div v-if="row.tag || row.achievements.length" class="pg-row-line2">
            <span v-if="row.tag" class="pg-tag" :class="TAG_CLASS[row.tag]">{{
              t(`tags.${row.tag}`)
            }}</span>
            <AchievementIcon v-for="a of row.achievements" :key="a.key" :achievement="a" />
          </div>
        </div>
        <span class="pg-col-kda">{{ row.kills }}/{{ row.deaths }}/{{ row.assists }}</span>
        <span class="pg-col-rating" :class="ratingClass(row.rating)">{{
          ratingText(row.rating)
        }}</span>
      </div>
    </div>
  </section>

  <slot name="review" />

  <footer class="pg-footer">
    <span class="pg-footnote" :title="footnote">{{ footnote }}</span>
    <NButton class="no-drag" size="small" secondary @click="emit('close')">{{
      t('close')
    }}</NButton>
  </footer>
</template>

<script setup lang="ts">
import AchievementIcon from '@renderer-shared/components/match-card/widgets/AchievementIcon.vue'
import {
  type AkariGameTag,
  formatAkariRating
} from '@renderer-shared/components/match-card/utils/akari-score'
import { reviewClock } from '@renderer-shared/components/review-studio/review-display'
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { useTranslation } from 'i18next-vue'
import { NButton } from 'naive-ui'
import { computed } from 'vue'

import type { PostGameBaselineSentence } from './post-game-baseline'
import type { PostGameLp } from './post-game-lp'
import { describePostGameBaseline, postGameSigned } from './post-game-text'
import type { PostGameRow, PostGameView } from './post-game-view-model'

// [lolps] 赛后小结弹窗的内容区：只负责把算好的东西画出来，不取数据。

const props = defineProps<{
  view: PostGameView
  /** 本局英雄原画；取不到地址时为空，只剩深色底 */
  splashUrl?: string | null
  /** 现在显示的是客户端的暂评，完整数据还在路上 */
  refreshing?: boolean
  /** 胜点一行；null = 不显示（非排位、上分日志没开、重开） */
  lp?: PostGameLp | null
  /** 和平时比最突出的一项；null = 没有基线或没有突出的差别 */
  baseline?: PostGameBaselineSentence | null
}>()
const emit = defineEmits<{ close: [] }>()

const { t } = useTranslation(undefined, { keyPrefix: 'postGame' })
const { t: translate } = useTranslation()
const resources = useAkariResourceProvider()

const TAG_CLASS: Record<AkariGameTag, string> = {
  carry: 'pg-tag-sky',
  stomp: 'pg-tag-teal',
  lying: 'pg-tag-lime',
  effort: 'pg-tag-violet',
  blame: 'pg-tag-orange',
  afk: 'pg-tag-gray'
}

/** 重开没有胜负：头图、头像环和圆徽都用中性色。 */
const outcome = computed(() => (props.view.remake ? 'remake' : props.view.me.win ? 'win' : 'loss'))
const resultText = computed(() => t(`result.${outcome.value}`))
const durationText = computed(() => reviewClock(props.view.duration * 1000))

function nameOf(row: PostGameRow) {
  const champion = resources.champions.name(row.championId)
  // 电脑玩家没有名字：用英雄名加「电脑」。
  return row.name || (row.isBot ? t('bot', { champion }) : champion)
}

const subtitle = computed(() =>
  [
    resources.champions.name(props.view.me.championId),
    props.view.me.position === 'UNKNOWN' ? '' : t(`position.${props.view.me.position}`),
    t(`queue.q${props.view.queueId}`, { defaultValue: '' })
  ]
    .filter(Boolean)
    .join(' · ')
)

const footnote = computed(() => {
  if (props.view.unrated) return t('footnote.unrated')
  const mode = t(`modes.${props.view.mode}`)
  if (props.view.source === 'sgp') return t('footnote.sgp', { mode })
  return t(props.refreshing ? 'footnote.provisional' : 'footnote.lcu', { mode })
})

function ratingClass(rating: number | null) {
  if (rating === null) return 'text-white/45'
  if (rating >= 8) return 'text-amber-300'
  if (rating >= 6) return 'text-emerald-300'
  if (rating >= 4) return 'text-white'
  return 'text-red-300'
}

function ratingText(rating: number | null) {
  return rating === null ? '—' : formatAkariRating(rating)
}

function teamClass(win: boolean) {
  return props.view.remake ? 'text-white/60' : win ? 'text-emerald-300' : 'text-red-300'
}

const signed = postGameSigned
const toneOf = (value: number) =>
  value > 0 ? 'pg-tone-up' : value < 0 ? 'pg-tone-down' : 'pg-tone-flat'

const rankText = computed(() => {
  const lp = props.lp
  if (lp?.state !== 'known') return ''
  if (lp.provisional) return t('lp.provisional')
  const tier = translate(`shortTiers.${lp.tier}`, { ns: 'common', defaultValue: lp.tier })
  return lp.isApex
    ? t('lp.apexRank', { tier, lp: lp.leaguePoints })
    : t('lp.rank', { tier, division: lp.division, lp: lp.leaguePoints })
})

const baselineText = computed(() => {
  const sentence = props.baseline
  if (!sentence) return ''
  const { key, amount, isPercentagePoints } = describePostGameBaseline(sentence)
  return t(`baseline.${key}`, {
    metric: translate(`reviewStudio.baseline.metrics.${sentence.key}`),
    amount: isPercentagePoints ? t('baseline.points', { value: amount }) : amount
  })
})
</script>

<style scoped>
/*
 * 高度预算（窗口 440×780，外框标题栏 30）。下面每一行都写死了高度或行高，不跟着字体变：
 *   头图最少 = 上下留白 18 + 本人一行 62 + 胜点 26 + 一句话 17 + 三个数字 34 + 间隔 6×2 + 4 + 底边 1 = 174
 *   十人列表最少 = 上下 4 + 队伍标题 20×2 + 每行 36×10 + 两队间隔 4 = 408
 *   复盘块 83，底栏 36
 * 最满的时候（胜点 + 一句话 + 复盘块）合计 30 + 174 + 408 + 83 + 36 = 731，还剩 49；
 * 英文里一句话占两行（+17）、胜点一行折成两行（+26）也放得下（774）。
 * 有富余时头图（最多到 232）和列表的行（最多到 46）一起长高；放不下时（矮屏幕）只有列表滚动。
 */
.no-drag {
  -webkit-app-region: no-drag;
}

/* 头图 */
.pg-hero {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 0 auto;
  max-height: 232px;
  box-sizing: border-box;
  overflow: hidden;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.pg-hero-bg {
  position: absolute;
  inset: 0;
  background-size: cover;
  background-position: center 20%;
  filter: saturate(0.9);
  transform: scale(1.04);
}
.pg-hero-shade {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(
      180deg,
      rgba(20, 20, 22, 0.4) 0%,
      rgba(20, 20, 22, 0.78) 50%,
      rgba(20, 20, 22, 0.96) 100%
    ),
    linear-gradient(90deg, rgba(20, 20, 22, 0.55) 0%, rgba(20, 20, 22, 0) 60%);
}
.pg-hero-win .pg-hero-shade {
  box-shadow: inset 0 -2px 0 rgba(16, 185, 129, 0.6);
}
.pg-hero-loss .pg-hero-shade {
  box-shadow: inset 0 -2px 0 rgba(239, 68, 68, 0.55);
}
.pg-hero-remake .pg-hero-shade {
  box-shadow: inset 0 -2px 0 rgba(148, 163, 184, 0.45);
}
.pg-hero-content {
  position: relative;
  flex: 1 0 auto;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 6px;
  padding: 10px 16px 8px;
}
.pg-hero-main {
  display: flex;
  align-items: center;
  gap: 12px;
  height: 62px;
}
.pg-avatar-wrap {
  position: relative;
  flex-shrink: 0;
}
.pg-badge {
  position: absolute;
  left: 50%;
  bottom: -4px;
  transform: translateX(-50%);
  padding: 0 4px;
  height: 11px;
  line-height: 11px;
  border-radius: 3px;
  font-size: 7.5px;
  font-weight: 900;
  letter-spacing: 0.3px;
  box-shadow: 0 0 0 2px #141416;
  white-space: nowrap;
}
.pg-badge-lg {
  bottom: -2px;
  height: 15px;
  line-height: 15px;
  padding: 0 7px;
  font-size: 10px;
  border-radius: 4px;
}
.pg-badge-mvp {
  background: linear-gradient(180deg, #fde047, #f59e0b);
  color: #1c1917;
}
.pg-badge-svp {
  background: linear-gradient(180deg, #e2e8f0, #94a3b8);
  color: #0f172a;
}
.pg-hero-avatar {
  width: 58px;
  height: 58px;
  box-sizing: border-box;
  border-radius: 50%;
  padding: 3px;
  flex-shrink: 0;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
}
.ring-win {
  background: linear-gradient(135deg, #fbbf24, #f59e0b 60%, #b45309);
}
.ring-loss,
.ring-remake {
  background: linear-gradient(135deg, #9ca3af, #6b7280 60%, #374151);
}
.pg-hero-champ {
  width: 52px;
  height: 52px;
}
.pg-hero-name {
  font-size: 19px;
  line-height: 24px;
  font-weight: 800;
  letter-spacing: 0.3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-shadow: 0 2px 6px rgba(0, 0, 0, 0.6);
}
.pg-hero-sub {
  font-size: 11px;
  line-height: 15px;
  color: rgba(255, 255, 255, 0.7);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pg-chips {
  display: flex;
  gap: 4px;
  align-items: center;
  height: 18px;
  margin-top: 3px;
}
.pg-result {
  min-width: 50px;
  height: 50px;
  box-sizing: border-box;
  padding: 0 8px;
  border-radius: 25px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px solid currentColor;
  box-shadow: 0 0 18px rgba(0, 0, 0, 0.45);
  flex-shrink: 0;
}
.pg-result-text {
  font-weight: 900;
  font-size: 22px;
}
.pg-result-text-wide {
  font-size: 15px;
}
.pg-result-win {
  color: #fbbf24;
  background: radial-gradient(circle, rgba(251, 191, 36, 0.22), rgba(251, 191, 36, 0.04) 70%);
}
.pg-result-loss,
.pg-result-remake {
  color: #cbd5e1;
  background: radial-gradient(circle, rgba(148, 163, 184, 0.2), rgba(148, 163, 184, 0.04) 70%);
}

/* 胜点与平时对比：两样都没有时整块不出现 */
.pg-insights {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
/* 每一行 26 高。放不下时右边的一组整体换到第二行，靠右；左边的涨跌、段位、晋级从不截断 */
.pg-lp {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 8px;
  min-height: 26px;
  line-height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.38);
}
.pg-lp-main,
.pg-lp-side {
  display: flex;
  align-items: baseline;
  gap: 8px;
  white-space: nowrap;
}
.pg-lp-side {
  margin-left: auto;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.pg-lp-pending {
  font-size: 12px;
  color: rgba(255, 255, 255, 0.55);
}
.pg-lp-delta {
  font-size: 18px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
}
.pg-lp-rank {
  font-size: 13px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.92);
}
.pg-lp-move {
  align-self: center;
  font-size: 11px;
  line-height: 17px;
  padding: 0 6px;
  border-radius: 3px;
  font-weight: 800;
}
.pg-lp-promoted {
  background: rgba(251, 191, 36, 0.22);
  color: #fde68a;
}
.pg-lp-demoted {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}
.pg-tone-up {
  color: #6ee7b7;
}
.pg-tone-down {
  color: #fca5a5;
}
.pg-tone-flat {
  color: rgba(255, 255, 255, 0.75);
}
/* 一句话：一行 17 高，最多两行；末尾的样本说明跟在句子后面，不够就整体换行 */
.pg-baseline {
  max-height: 34px;
  padding: 0 10px;
  overflow: hidden;
  font-size: 12.5px;
  line-height: 17px;
}
.pg-baseline-text {
  font-weight: 600;
}
.pg-baseline-better {
  color: #6ee7b7;
}
.pg-baseline-worse {
  color: #fdba74;
}
.pg-baseline-neutral {
  color: rgba(255, 255, 255, 0.9);
}
.pg-baseline-scope {
  margin-left: 8px;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.5);
  white-space: nowrap;
}

/* 三个数字：标签和数字同一行（以前标签在数字下面，多占一行）；数字的字号没有变 */
.pg-hero-stats {
  display: grid;
  grid-template-columns: 1fr 1.15fr 1fr;
  height: 34px;
}
.pg-stat {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 6px;
  line-height: 34px;
  white-space: nowrap;
}
.pg-stat-label {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.6);
}
.pg-stat-value {
  font-size: 20px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 2px 6px rgba(0, 0, 0, 0.6);
}
.pg-stat-rating {
  font-size: 30px;
}
.pg-sep {
  color: rgba(255, 255, 255, 0.35);
  margin: 0 2px;
}

/* 列表：十行在最满的时候也都看得见；有富余时每行长高，矮屏幕上才滚动 */
.pg-teams {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 auto;
  min-height: 0;
  max-height: 508px;
  box-sizing: border-box;
  overflow-y: auto;
  padding: 2px 12px;
}
.pg-team {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
}
.pg-team-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 20px;
  padding: 0 6px;
}
.pg-team-title {
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.5px;
}
.pg-team-kda {
  font-size: 10px;
  color: rgba(255, 255, 255, 0.45);
  font-variant-numeric: tabular-nums;
}
.pg-col-head-rating {
  margin-left: auto;
  font-size: 10px;
  color: rgba(255, 255, 255, 0.4);
  width: 52px;
  text-align: right;
}
.pg-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 36px;
  min-height: 36px;
  max-height: 46px;
  box-sizing: border-box;
  padding: 0 6px;
  border-radius: 6px;
  border-left: 3px solid transparent;
}
.pg-row-me {
  background: rgba(255, 255, 255, 0.07);
  border-left-color: #fbbf24;
}
.pg-row-champ {
  width: 30px;
  height: 30px;
  flex-shrink: 0;
}
.pg-row-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.pg-row-line1 {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  line-height: 16px;
}
.pg-row-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}
.pg-row-me .pg-row-name {
  font-weight: 700;
}
.pg-rank {
  flex-shrink: 0;
  font-size: 9px;
  line-height: 14px;
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.55);
  font-weight: 700;
}
.pg-rank-top {
  background: rgba(251, 191, 36, 0.18);
  color: #fde68a;
}
.pg-rank-hero {
  font-size: 11px;
  line-height: 18px;
  padding: 0 6px;
  vertical-align: middle;
  margin-left: 6px;
}
.pg-row-pos {
  font-size: 10px;
  color: rgba(255, 255, 255, 0.4);
  flex-shrink: 0;
}
.pg-row-line2 {
  display: flex;
  align-items: center;
  gap: 3px;
  height: 16px;
  overflow: hidden;
}
.pg-col-kda {
  width: 64px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.8);
  flex-shrink: 0;
}
.pg-col-rating {
  width: 52px;
  text-align: right;
  font-weight: 800;
  font-size: 15px;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

/* 芯片 */
.pg-tag {
  font-size: 9px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 3px;
  font-weight: 700;
  white-space: nowrap;
}
.pg-tag-sky {
  background: rgba(14, 165, 233, 0.22);
  color: #7dd3fc;
}
.pg-tag-teal {
  background: rgba(20, 184, 166, 0.22);
  color: #5eead4;
}
.pg-tag-lime {
  background: rgba(132, 204, 22, 0.22);
  color: #bef264;
}
.pg-tag-violet {
  background: rgba(139, 92, 246, 0.22);
  color: #c4b5fd;
}
.pg-tag-orange {
  background: rgba(249, 115, 22, 0.22);
  color: #fdba74;
}
.pg-tag-gray {
  background: rgba(156, 163, 175, 0.22);
  color: #d1d5db;
}

/* 底部 */
.pg-footer {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  box-sizing: border-box;
  padding: 0 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.pg-footnote {
  flex: 1;
  min-width: 0;
  font-size: 10px;
  color: rgba(255, 255, 255, 0.45);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
