<template>
  <section class="draft-strip" :aria-label="title ?? t('ongoingGame.flexDraft.strip.title')">
    <div class="draft-strip-body">
      <div class="draft-strip-head">
        <strong>{{ title ?? t('ongoingGame.flexDraft.strip.title') }}</strong>
        <span v-if="summary.personalized && !collapsed" class="draft-strip-good">{{
          t('ongoingGame.flexDraft.learning.tag')
        }}</span>
        <span class="draft-strip-muted"
          >{{ t(`ongoingGame.flexDraft.modes.${MODE_KEYS[summary.queueId]}`)
          }}<template v-if="summary.role">
            · {{ t(`ongoingGame.flexDraft.roles.${summary.role}`) }}</template
          ></span
        >
        <!-- Collapsed: the three names of the list that matters right now, on the same line. -->
        <span v-if="collapsed" class="draft-strip-brief">{{ brief }}</span>
        <!-- In the main window the strip is the short form of the whole panel: one button opens it. -->
        <NButton
          v-if="full"
          class="draft-strip-toggle"
          text
          type="primary"
          size="tiny"
          @click="emit('full')"
          >{{ t('ongoingGame.flexDraft.strip.full') }}</NButton
        >
        <NButton
          v-else
          class="draft-strip-toggle"
          text
          type="primary"
          size="tiny"
          :aria-expanded="!collapsed"
          @click="emit('update:collapsed', !collapsed)"
          >{{
            t(
              collapsed
                ? 'ongoingGame.flexDraft.strip.expand'
                : 'ongoingGame.flexDraft.strip.collapse'
            )
          }}</NButton
        >
      </div>
      <!-- Each row is a label and its items; items that wrap stay under the first item. -->
      <div v-if="!collapsed" class="draft-strip-rows">
        <div v-if="summary.banState === 'active'" class="draft-strip-group">
          <span class="draft-strip-label">{{ t('ongoingGame.flexDraft.strip.bans') }}</span>
          <div class="draft-strip-items">
            <span v-if="summary.bans === null" class="draft-strip-muted">{{
              t('ongoingGame.flexDraft.strip.working')
            }}</span>
            <span v-else-if="!summary.bans.length" class="draft-strip-muted">{{
              t('ongoingGame.flexDraft.strip.banNone')
            }}</span>
            <span v-for="ban in summary.bans ?? []" :key="ban.championId" class="draft-strip-chip">
              <ChampionIcon :champion-id="ban.championId" class="draft-strip-icon" />
              <span>{{ championName(ban.championId) }}</span>
              <span
                v-if="ban.reason === 'strength' && ban.winRate !== null"
                class="draft-strip-muted"
                >{{ t('ongoingGame.flexDraft.strip.strong', { rate: decimal(ban.winRate) }) }}</span
              >
              <span v-else-if="ban.laneShare !== null" class="draft-strip-muted">{{
                t('ongoingGame.flexDraft.strip.laneShare', { share: decimal(ban.laneShare) })
              }}</span>
            </span>
          </div>
        </div>
        <div class="draft-strip-group">
          <span class="draft-strip-label">{{
            t(
              summary.ownPick
                ? 'ongoingGame.flexDraft.strip.locked'
                : 'ongoingGame.flexDraft.strip.picks'
            )
          }}</span>
          <div class="draft-strip-items">
            <span v-if="!summary.picks.length" class="draft-strip-muted">{{
              t('ongoingGame.flexDraft.strip.pickNone')
            }}</span>
            <span v-for="pick in summary.picks" :key="pick.championId" class="draft-strip-chip">
              <ChampionIcon :champion-id="pick.championId" class="draft-strip-icon" />
              <span>{{ championName(pick.championId) }}</span>
              <span :class="`draft-strip-${draftPickTone(pick)}`">{{ pickNote(pick) }}</span>
            </span>
          </div>
        </div>
        <div class="draft-strip-group">
          <span class="draft-strip-label">{{ t('ongoingGame.flexDraft.strip.opponent') }}</span>
          <div class="draft-strip-items">
            <span v-if="!summary.opponents.length" class="draft-strip-muted">{{
              t(
                summary.statistics === 'failed'
                  ? 'ongoingGame.flexDraft.strip.statisticsFailed'
                  : 'ongoingGame.flexDraft.strip.opponentOpen'
              )
            }}</span>
            <span
              v-for="opponent in summary.opponents"
              :key="opponent.championId"
              class="draft-strip-chip"
            >
              <ChampionIcon :champion-id="opponent.championId" class="draft-strip-icon" />
              <span>{{ championName(opponent.championId) }}</span>
              <span class="draft-strip-muted">{{
                summary.opponentSource === 'manual'
                  ? t('ongoingGame.flexDraft.strip.manual')
                  : t('ongoingGame.flexDraft.strip.likelihood', {
                      rate: draftOpponentPercent(opponent.probability, summary.opponentSource)
                    })
              }}</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { type DraftAdviceSummary, draftOpponentPercent } from '@shared/shards/draft-journal'
import { useTranslation } from 'i18next-vue'
import { NButton, useThemeVars } from 'naive-ui'
import { computed } from 'vue'

import { draftPickTone } from './strip-tone'

/**
 * [lolps] 禁选建议（选人助手的精简版）：只读，三行（禁 / 选 / 对位），给英雄数据窗口用。
 * 内容是主窗口那块面板第一排卡片的原样转述，这里不做任何计算。
 * 标题不叫「选人助手」：英雄数据窗口里正下方就有一个上游的同名页签。
 *
 * 主窗口的对局页也用它（2026-12-29）：整块面板默认只显示这三行，把地方留给队友战绩；那里传
 * `full`，右上角的按钮就成了「完整面板」，标题也由那边给（那里没有重名的页签）。
 *
 * 2026-12-30：够宽时（主窗口）三组内容接在标题后面排成一行，放不下再折第二行；窄的时候
 * （英雄数据窗口）还是一组一行。对位的结论上色：偏有利绿、偏不利红，其余保持灰色。
 */
const props = defineProps<{
  summary: DraftAdviceSummary
  championNames: Record<number, string>
  collapsed: boolean
  /** Another title than the champion-data window's. */
  title?: string
  /** The host has a full panel to open: the button asks for it instead of folding the rows. */
  full?: boolean
}>()
const emit = defineEmits<{ 'update:collapsed': [value: boolean]; full: [] }>()
const { t } = useTranslation()
const themeVars = useThemeVars()
const MODE_KEYS: Record<DraftAdviceSummary['queueId'], string> = {
  700: 'clash',
  710: 'premadeFive',
  420: 'solo',
  440: 'flex'
}
const championName = (id: number) => props.championNames[id] ?? `#${id}`
const decimal = (value: number) => (value * 100).toFixed(1)
function pickNote(pick: DraftAdviceSummary['picks'][number]) {
  if (pick.versus)
    return t('ongoingGame.flexDraft.strip.versus', {
      champion: championName(pick.versus.championId),
      rate: decimal(pick.versus.winRate),
      count: pick.versus.games
    })
  if (!pick.ranked)
    return t(
      props.summary.statistics === 'loading'
        ? 'ongoingGame.flexDraft.strip.working'
        : 'ongoingGame.flexDraft.strip.unranked'
    )
  return t(`ongoingGame.flexDraft.strip.outlook.${pick.outlook}`)
}
/** One line when collapsed: the bans while banning, otherwise the picks. */
const brief = computed(() => {
  const { summary } = props
  const banning = summary.banState === 'active' && summary.bans?.length
  const names = (banning ? summary.bans! : summary.picks).map((row) => championName(row.championId))
  if (!names.length) return ''
  return `${t(banning ? 'ongoingGame.flexDraft.strip.bans' : summary.ownPick ? 'ongoingGame.flexDraft.strip.locked' : 'ongoingGame.flexDraft.strip.picks')} ${names.join(' / ')}`
})
</script>

<style scoped>
.draft-strip {
  container-type: inline-size;
  margin: 0 8px 4px;
  padding: 6px 10px;
  border: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
  border-radius: 8px;
  background: var(--la-card-surface-90);
  color: var(--la-color-text-primary);
  font-size: 12px;
}
.draft-strip-head,
.draft-strip-chip {
  display: flex;
  align-items: center;
}
.draft-strip-head {
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.draft-strip-brief {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.draft-strip-toggle {
  margin-left: auto;
  flex-shrink: 0;
}
/* Narrow (the champion-data window). Two columns: the labels, and the items. An item that wraps
   starts a new line inside the second column, so it lines up under the first item and not under
   the label. A group is only there to keep a label with its items when the strip is wide. */
.draft-strip-rows {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 6px 12px;
  align-items: start;
  margin-top: 6px;
}
.draft-strip-group {
  display: contents;
}
.draft-strip-label {
  max-width: 9em;
  font-weight: 600;
  line-height: 22px;
}
.draft-strip-items {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  min-width: 0;
}
.draft-strip-chip {
  gap: 4px;
  min-width: 0;
}
.draft-strip-icon {
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  border-radius: 4px;
}
.draft-strip-muted {
  color: color-mix(in srgb, var(--la-color-text-primary) 65%, transparent);
  font-size: 11px;
}
.draft-strip-good {
  color: var(--la-color-link);
  font-size: 11px;
}
.draft-strip-bad {
  color: v-bind('themeVars.errorColor');
  font-size: 11px;
}
/* Wide (the main window): the three groups follow the title on one row and wrap to a second
   one only when they do not fit. The button keeps the top right corner. */
@container (min-width: 860px) {
  .draft-strip-body {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 22px;
    padding-right: 84px;
  }
  .draft-strip-head {
    flex-wrap: nowrap;
    min-height: 22px;
  }
  .draft-strip-toggle {
    position: absolute;
    top: 0;
    right: 0;
    height: 22px;
    margin-left: 0;
  }
  .draft-strip-rows {
    display: contents;
  }
  .draft-strip-group {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .draft-strip-label {
    padding: 0 6px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--la-color-text-primary) 9%, transparent);
    font-size: 11px;
    line-height: 20px;
  }
}
</style>
