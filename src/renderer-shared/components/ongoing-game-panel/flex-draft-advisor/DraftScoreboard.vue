<template>
  <div class="scoreboard">
    <div class="scoreboard-line">
      <strong>{{ t('ongoingGame.flexDraft.scoreboard.title') }}</strong>
      <span v-if="!scoreboard.selects" class="scoreboard-muted">{{
        t('ongoingGame.flexDraft.scoreboard.empty')
      }}</span>
      <template v-else>
        <span class="scoreboard-muted">{{
          t('ongoingGame.flexDraft.scoreboard.summary', {
            selects: scoreboard.selects,
            completed: scoreboard.completed
          })
        }}</span>
        <!-- The headline: the guess my pick advice relied on, the one that stood at my lock. -->
        <span class="scoreboard-muted"
          >{{ t('ongoingGame.flexDraft.scoreboard.opponent') }}
          {{ rateText(scoreboard.opponent) }}</span
        >
        <NButton text type="primary" size="tiny" :aria-expanded="open" @click="open = !open">{{
          t(
            open
              ? 'ongoingGame.flexDraft.scoreboard.collapse'
              : 'ongoingGame.flexDraft.scoreboard.expand'
          )
        }}</NButton>
      </template>
    </div>
    <div v-if="open && scoreboard.selects" class="scoreboard-body">
      <div class="scoreboard-rates">
        <template v-for="row in rates" :key="row.key">
          <span>{{ t(`ongoingGame.flexDraft.scoreboard.${row.key}`) }}</span>
          <span :class="{ 'scoreboard-muted': row.rate.rate === null }">{{
            rateText(row.rate)
          }}</span>
        </template>
      </div>
      <div class="scoreboard-muted">{{ t('ongoingGame.flexDraft.scoreboard.note') }}</div>
      <div class="scoreboard-scroll">
        <table class="scoreboard-table">
          <caption>
            {{
              t('ongoingGame.flexDraft.scoreboard.recent')
            }}
          </caption>
          <thead>
            <tr>
              <th v-for="column in COLUMNS" :key="column">
                {{ t(`ongoingGame.flexDraft.scoreboard.columns.${column}`) }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in scoreboard.recent" :key="row.id">
              <td>{{ dayjs(row.createdAt).format('MM-DD HH:mm') }}</td>
              <td>{{ row.role ? t(`ongoingGame.flexDraft.roles.${row.role}`) : '—' }}</td>
              <td>
                {{ row.ownPick ? championName(row.ownPick) : '—' }}
                <span v-if="row.ownPick" class="scoreboard-muted">{{
                  listText(row.pickInList)
                }}</span>
              </td>
              <td>
                {{ row.ownBan ? championName(row.ownBan) : '—' }}
                <span v-if="row.ownBan" class="scoreboard-muted">{{
                  listText(row.banInList)
                }}</span>
              </td>
              <td>
                {{ opponentName(row) }}
                <span v-if="guessText(row)" class="scoreboard-muted">{{ guessText(row) }}</span>
              </td>
              <td>{{ t(`ongoingGame.flexDraft.scoreboard.results.${resultKey(row)}`) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type {
  DraftRate,
  DraftScoreboard,
  DraftScoreboardRow
} from '@shared/shards/draft-journal/scoreboard'
import dayjs from 'dayjs'
import { useTranslation } from 'i18next-vue'
import { NButton } from 'naive-ui'
import { computed, ref } from 'vue'

/**
 * [lolps] 选人助手的成绩单。默认收起成一行；只数记录，不调权重。
 * 样本不到门槛的项目只写次数和「样本不足」，不写百分比。
 * 「对位猜对」以我锁定那一刻的推测为准（选人建议当时依据的就是它）；选人结束时的推测另列一行。
 */
const props = defineProps<{
  scoreboard: DraftScoreboard
  championNames: Record<number, string>
  /** For previews: start expanded. */
  initiallyOpen?: boolean
}>()
const { t } = useTranslation()
const open = ref(Boolean(props.initiallyOpen))
const COLUMNS = ['time', 'lane', 'pick', 'ban', 'opponent', 'result'] as const
const rates = computed(() =>
  (['opponent', 'opponentFinal', 'pickInList', 'inside', 'outside', 'openBans'] as const).map(
    (key) => ({ key, rate: props.scoreboard[key] })
  )
)
const championName = (id: number) => props.championNames[id] ?? `#${id}`
function rateText(rate: DraftRate) {
  if (rate.rate === null)
    return rate.total
      ? `${t('ongoingGame.flexDraft.scoreboard.count', { hits: rate.hits, total: rate.total })} · ${t('ongoingGame.flexDraft.scoreboard.insufficient')}`
      : t('ongoingGame.flexDraft.scoreboard.insufficient')
  return t('ongoingGame.flexDraft.scoreboard.rate', {
    hits: rate.hits,
    total: rate.total,
    rate: Math.round(rate.rate * 100)
  })
}
function listText(inList: boolean | null) {
  return t(
    inList === null
      ? 'ongoingGame.flexDraft.scoreboard.noList'
      : inList
        ? 'ongoingGame.flexDraft.scoreboard.inList'
        : 'ongoingGame.flexDraft.scoreboard.notInList'
  )
}
/** The real lane opponent once it is known; before that the guess (the one at my lock first). */
function opponentName(row: DraftScoreboardRow) {
  const championId = row.actual || row.guess || row.finalGuess
  return championId ? championName(championId) : '—'
}
/** How the guess did: the one at my lock when there was one, otherwise the later one, said so. */
function guessText(row: DraftScoreboardRow) {
  if (row.guessRight !== null)
    return row.guessRight
      ? t('ongoingGame.flexDraft.scoreboard.guessRight')
      : t('ongoingGame.flexDraft.scoreboard.guessWrong', { guess: championName(row.guess) })
  if (row.finalGuessRight !== null)
    return row.finalGuessRight
      ? t('ongoingGame.flexDraft.scoreboard.finalRight')
      : t('ongoingGame.flexDraft.scoreboard.finalWrong', { guess: championName(row.finalGuess) })
  return !row.actual && (row.guess || row.finalGuess)
    ? t('ongoingGame.flexDraft.scoreboard.guessOnly')
    : ''
}
function resultKey(row: DraftScoreboardRow) {
  if (row.result) return row.result
  return row.status === 'no-game' ? 'none' : row.status === 'unknown' ? 'unknown' : 'pending'
}
</script>

<style scoped>
.scoreboard {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
  font-size: 11px;
}
.scoreboard-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
}
.scoreboard-line strong {
  font-size: 12px;
}
.scoreboard-muted {
  color: color-mix(in srgb, var(--la-color-text-primary) 65%, transparent);
}
.scoreboard-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}
.scoreboard-rates {
  display: grid;
  grid-template-columns: max-content max-content;
  gap: 4px 16px;
}
.scoreboard-scroll {
  overflow-x: auto;
}
.scoreboard-table {
  border-collapse: collapse;
  width: 100%;
  white-space: nowrap;
}
.scoreboard-table caption {
  text-align: left;
  margin-bottom: 4px;
  font-weight: 600;
}
.scoreboard-table th,
.scoreboard-table td {
  text-align: left;
  padding: 5px 10px 5px 0;
  border-bottom: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
  font-weight: 400;
}
.scoreboard-table th {
  color: color-mix(in srgb, var(--la-color-text-primary) 65%, transparent);
}
</style>
