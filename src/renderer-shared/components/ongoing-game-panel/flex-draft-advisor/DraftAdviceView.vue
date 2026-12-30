<template>
  <section class="draft-advice" :aria-label="t('ongoingGame.flexDraft.title', { mode: modeName })">
    <div class="draft-header">
      <div class="draft-heading">
        <span class="draft-mark">BP</span>
        <div>
          <strong>{{ t('ongoingGame.flexDraft.title', { mode: modeName }) }}</strong>
          <div class="draft-muted">
            {{
              isBlind
                ? t(
                    ownGames
                      ? 'ongoingGame.flexDraft.blindSamples'
                      : selfHistoryStatus === 'empty'
                        ? 'ongoingGame.flexDraft.blindSamplesNone'
                        : 'ongoingGame.flexDraft.blindSamplesEmpty',
                    { count: ownGames }
                  )
                : t('ongoingGame.flexDraft.samples', {
                    players: loadedPlayers,
                    visible: context.enemies.length,
                    mode: modeName
                  })
            }}<span v-if="linkedLine"> · {{ linkedLine }}</span>
          </div>
        </div>
      </div>
      <div class="draft-controls">
        <NButton
          v-if="hasHistoryErrors"
          size="small"
          secondary
          type="warning"
          @click="emit('retryHistories')"
        >
          {{ t('ongoingGame.flexDraft.retryHistories') }}
        </NButton>
        <NSelect
          class="role-select"
          :value="selectedRole"
          :options="roleOptions"
          size="small"
          clearable
          :placeholder="
            role ? t(`ongoingGame.flexDraft.roles.${role}`) : t('ongoingGame.flexDraft.chooseRole')
          "
          :aria-label="t('ongoingGame.flexDraft.chooseRole')"
          @update:value="emit('update:selectedRole', $event)"
        />
        <NSelect
          class="opponent-select"
          :value="selectedOpponent"
          :options="opponentOptions"
          size="small"
          clearable
          :placeholder="isBlind ? t('ongoingGame.flexDraft.chooseOpponentChampion') : targetLabel"
          :disabled="isBlind && !opponentOptions.length"
          :aria-label="
            t(
              isBlind
                ? 'ongoingGame.flexDraft.chooseOpponentChampion'
                : 'ongoingGame.flexDraft.chooseOpponent'
            )
          "
          @update:value="emit('update:selectedOpponent', $event)"
        />
        <DraftOwnAccounts
          v-if="ownAccounts?.length"
          :accounts="ownAccounts"
          :hide-names="hideAccountNames"
          @link="(puuid, linked) => emit('linkAccount', puuid, linked)"
        />
        <NButton size="small" secondary :aria-expanded="expanded" @click="expanded = !expanded">
          {{ t(expanded ? 'ongoingGame.flexDraft.collapse' : 'ongoingGame.flexDraft.details') }}
        </NButton>
        <!-- Back to the three-line strip, which leaves the page to the players' cards. -->
        <NButton v-if="compactable" size="small" secondary @click="emit('compact')">
          {{ t('ongoingGame.flexDraft.compact') }}
        </NButton>
      </div>
    </div>

    <div class="draft-columns" :class="{ 'draft-picking': !showBans }">
      <div v-if="showBans" class="draft-section">
        <div class="draft-section-title">
          <span class="draft-dot draft-dot-ban" />{{ t('ongoingGame.flexDraft.bans')
          }}<span
            v-if="context.banState === 'active' && (!isBlind || blindBans.length)"
            class="draft-muted"
          >
            <template v-if="isBlind">{{
              t(
                blindBans.slice(0, 3).some((ban) => ban.reason === 'lane')
                  ? 'ongoingGame.flexDraft.blindBanBasis'
                  : 'ongoingGame.flexDraft.blindBanBasisStrength'
              )
            }}</template>
            <template v-else>
              {{ t('ongoingGame.flexDraft.banRemaining', { count: context.banBudget }) }} ·
              {{ t('ongoingGame.flexDraft.banBasis') }}
            </template>
          </span>
        </div>
        <div v-if="isBlind && blindBans.length" class="draft-cards">
          <div
            v-for="(ban, index) in blindBans.slice(0, 3)"
            :key="ban.championId"
            class="draft-card"
            :class="{ 'draft-ban-first': index === 0 }"
          >
            <ChampionIcon :champion-id="ban.championId" class="draft-champion" />
            <div class="draft-card-copy">
              <strong>{{ index + 1 }}. {{ championName(ban.championId) }}</strong>
              <template v-if="ban.reason === 'lane'">
                <span class="draft-negative">{{ laneBanReason(ban) }}</span>
                <span v-if="expanded && ban.answer && !shownChampion" class="draft-muted">{{
                  t('ongoingGame.flexDraft.blindBan.answer', {
                    champion: championName(ban.answer.championId),
                    rate: decimal(ban.answer.winRate),
                    count: ban.answer.games
                  })
                }}</span>
              </template>
              <span v-else>{{
                t('ongoingGame.flexDraft.blindBan.strength', {
                  rate: ban.winRate === null ? '—' : decimal(ban.winRate)
                })
              }}</span>
              <span class="draft-muted">{{
                t('ongoingGame.flexDraft.blindBan.lane', {
                  role: t(`ongoingGame.flexDraft.roles.${ban.role}`),
                  share: decimal(ban.laneShare)
                })
              }}</span>
              <span v-if="expanded && ban.banRate !== null" class="draft-muted">{{
                t('ongoingGame.flexDraft.blindBan.banRate', { rate: decimal(ban.banRate) })
              }}</span>
              <span v-if="banHistory[ban.championId]" class="draft-personal">{{
                banHistory[ban.championId]
              }}</span>
            </div>
          </div>
        </div>
        <div v-else-if="!isBlind && bans.length" class="draft-cards">
          <div
            v-for="(ban, index) in bans"
            :key="ban.championId"
            class="draft-card"
            :class="{ 'draft-ban-first': index === 0 }"
          >
            <ChampionIcon :champion-id="ban.championId" class="draft-champion" />
            <div class="draft-card-copy">
              <strong>{{ index + 1 }}. {{ championName(ban.championId) }}</strong>
              <span
                class="draft-player"
                :title="
                  [ban.player, ...ban.otherPlayers].map((p) => playerNames[p.puuid]).join(' · ')
                "
              >
                {{ playerNames[ban.player.puuid] }}
                <span v-if="ban.otherPlayers.length">{{
                  t('ongoingGame.flexDraft.alsoUsed', { count: ban.otherPlayers.length })
                }}</span>
              </span>
              <span class="draft-muted">{{
                t('ongoingGame.flexDraft.poolUsage', { games: ban.games, count: ban.poolGames })
              }}</span>
              <span v-if="expanded" class="draft-muted">
                <TranslationComponent :translation="t('ongoingGame.flexDraft.historyWins')">
                  <template #games>{{
                    t('ongoingGame.flexDraft.games', { count: ban.games })
                  }}</template>
                  <template #wins>{{
                    t('ongoingGame.flexDraft.wins', { count: ban.wins })
                  }}</template>
                </TranslationComponent>
              </span>
              <span v-if="ban.replacementGap >= 0.1" class="draft-caution">{{
                t('ongoingGame.flexDraft.replacementGap')
              }}</span>
              <span v-if="expanded && ban.allyCost >= 0.03" class="draft-caution">{{
                t('ongoingGame.flexDraft.allyCost')
              }}</span>
              <span v-if="banHistory[ban.championId]" class="draft-personal">{{
                banHistory[ban.championId]
              }}</span>
            </div>
          </div>
        </div>
        <div v-else class="draft-empty">
          {{ t(banEmptyText, { mode: modeName }) }}
        </div>
      </div>
      <div class="draft-section">
        <div class="draft-section-title">
          <span class="draft-dot" />{{
            t(
              context.self.lockedChampionId
                ? 'ongoingGame.flexDraft.lockedPick'
                : 'ongoingGame.flexDraft.picks'
            )
          }}
          <span v-if="opponentGuess.named.length" class="draft-target">
            <span>{{ t('ongoingGame.flexDraft.strip.opponent') }}</span>
            <span v-for="row in opponentGuess.named" :key="row.championId" class="draft-opponent">
              <ChampionIcon :champion-id="row.championId" class="draft-target-icon" />
              {{ championName(row.championId) }}
              <span class="draft-muted">{{
                target.source === 'manual'
                  ? t('ongoingGame.flexDraft.strip.manual')
                  : t('ongoingGame.flexDraft.strip.likelihood', { rate: percent(row.weight) })
              }}</span>
            </span>
          </span>
          <span v-else class="draft-muted">{{ t('ongoingGame.flexDraft.pickBasis') }}</span>
        </div>
        <div
          v-if="picks.length"
          class="draft-cards"
          :class="{ 'one-pick': picks.length === 1 && !showBans }"
        >
          <div
            v-for="(pick, index) in picks.slice(0, 3)"
            :key="pick.championId"
            class="draft-card"
            :class="{
              'draft-card-first':
                index === 0 &&
                pick.score !== null &&
                !pick.suggested &&
                pick.outlook !== 'unfavorable' &&
                !context.self.lockedChampionId
            }"
          >
            <ChampionIcon :champion-id="pick.championId" class="draft-champion" />
            <div class="draft-card-copy">
              <strong
                >{{
                  pick.score !== null && !context.self.lockedChampionId ? `${rankOf(index)}. ` : ''
                }}{{ championName(pick.championId) }}</strong
              >
              <span
                :class="
                  pick.outlook === 'favorable'
                    ? 'draft-positive'
                    : pick.outlook === 'unfavorable'
                      ? 'draft-unfavorable'
                      : 'draft-muted'
                "
                >{{ outlookLabel(pick) }}</span
              >
              <span
                v-if="pick.coverage > 0 && (expanded || pick.coverage < 0.9)"
                class="draft-muted"
                >{{
                  t('ongoingGame.flexDraft.coverage', {
                    rate: Math.floor(Math.min(1, pick.coverage + Number.EPSILON * 32) * 1000) / 10
                  })
                }}</span
              >
              <span class="draft-muted">{{
                t(
                  pick.suggested
                    ? 'ongoingGame.flexDraft.suggestedPick'
                    : pick.games
                      ? 'ongoingGame.flexDraft.familiarGames'
                      : pick.fromMastery
                        ? 'ongoingGame.flexDraft.masteryPick'
                        : 'ongoingGame.flexDraft.noRoleHistory',
                  {
                    count: pick.games,
                    mode: historyLabel(context.self.puuid),
                    wan: ((pick.masteryPoints ?? 0) / 10_000).toFixed(1),
                    k: Math.round((pick.masteryPoints ?? 0) / 1000)
                  }
                )
              }}</span>
              <span v-if="personalRows[pick.championId]" class="draft-personal">
                {{ personalRows[pick.championId] }}
              </span>
              <!-- Not for the settled lane opponent: the line above already gives that matchup. -->
              <span
                v-if="
                  pick.worst && pick.score !== null && pick.worst.championId !== settledOpponent
                "
                class="draft-caution"
                >{{
                  t('ongoingGame.flexDraft.watchOut', {
                    champion: championName(pick.worst.championId)
                  })
                }}</span
              >
              <span
                v-for="signal in expanded
                  ? pick.composition.signals
                  : pick.composition.signals.filter((item) => item !== 'limited-data').slice(0, 1)"
                :key="signal"
                class="draft-caution"
              >
                {{ t(`ongoingGame.flexDraft.composition.${signal}`) }}
              </span>
            </div>
          </div>
        </div>
        <div v-else class="draft-empty">
          <span v-if="selfHistoryUnavailable">
            {{ t('ongoingGame.flexDraft.selfHistory') }} ·
            {{ t(`ongoingGame.flexDraft.historyStatus.${selfHistoryStatus}`) }}
          </span>
          <span v-else>{{
            t(
              !role
                ? 'ongoingGame.flexDraft.chooseRoleHint'
                : 'ongoingGame.flexDraft.choosePoolHint'
            )
          }}</span>
          <NButton v-if="role" text type="primary" size="small" @click="expanded = true">{{
            t('ongoingGame.flexDraft.editPool')
          }}</NButton>
        </div>
        <div v-if="leaderReason" class="draft-pick-note">
          {{ leaderReason }}
        </div>
        <div v-if="noFavorablePick" class="draft-pick-note">
          {{ t('ongoingGame.flexDraft.noFavorablePick') }}
        </div>
      </div>
    </div>

    <div v-if="hasHistoryErrors" class="draft-pick-note" role="status">
      {{ t('ongoingGame.flexDraft.historyIncomplete') }}
    </div>

    <div class="draft-footer">
      <span v-if="!role">{{ t('ongoingGame.flexDraft.chooseRoleHint') }}</span>
      <span v-else-if="target.source === 'unresolved'">{{
        isBlind
          ? t(metaFailed ? 'ongoingGame.flexDraft.metaFailed' : 'ongoingGame.flexDraft.metaLoading')
          : t('ongoingGame.flexDraft.chooseOpponentHint')
      }}</span>
      <span v-else
        >{{ t('ongoingGame.flexDraft.target', { target: targetLabel })
        }}<span v-if="target.unknownRole || ownPoolHasNoPosition">
          · {{ t('ongoingGame.flexDraft.unknownRole') }}</span
        ></span
      >
      <span v-if="isBlind ? laneSource : patch"
        >{{
          isBlind
            ? t('ongoingGame.flexDraft.blindSource', laneSource!)
            : t('ongoingGame.flexDraft.source', { patch, mode: modeName, bracket: bracketName })
        }}<span v-if="pooledPatch">
          · {{ t('ongoingGame.flexDraft.pooledSource', { patch: pooledPatch }) }}</span
        ></span
      >
      <span v-if="loading">{{
        t(patch ? 'ongoingGame.flexDraft.updating' : 'ongoingGame.flexDraft.loading')
      }}</span>
      <NButton v-if="failed" text type="warning" size="tiny" @click="emit('retry')">{{
        t('ongoingGame.flexDraft.retry')
      }}</NButton>
    </div>

    <DraftLearningPanel
      v-if="learningEnabled !== undefined && learningEnabled !== null"
      :learning="learning"
      :enabled="learningEnabled"
      :saving="savingLearning"
      :error="learningError"
      :effects="learningEffects"
      @change="emit('update:learningEnabled', $event)"
    />
    <DraftScoreboard
      v-if="scoreboard"
      :scoreboard="scoreboard"
      :champion-names="championNames"
      :initially-open="scoreboardOpen"
    />

    <div v-if="expanded" class="draft-details">
      <div class="draft-pool-editor">
        <span>{{ t('ongoingGame.flexDraft.myPool') }}</span>
        <NSelect
          :value="selectedPool"
          multiple
          filterable
          clearable
          :max-tag-count="5"
          :options="championOptions"
          :disabled="Boolean(context.self.lockedChampionId)"
          :placeholder="t('ongoingGame.flexDraft.poolPlaceholder')"
          :aria-label="t('ongoingGame.flexDraft.myPool')"
          @update:value="emit('update:comfortable', $event)"
        />
        <NButton
          size="small"
          secondary
          :disabled="Boolean(context.self.lockedChampionId)"
          @click="emit('update:comfortable', null)"
          >{{ t('ongoingGame.flexDraft.autoPool') }}</NButton
        >
      </div>
      <div class="draft-muted">
        {{
          t(isBlind ? 'ongoingGame.flexDraft.blindMethod' : 'ongoingGame.flexDraft.method', {
            mode: modeName
          })
        }}
      </div>
      <div v-for="group in historyGroups" :key="group.side" class="draft-history-group">
        <strong>{{ t(`ongoingGame.flexDraft.historyTeams.${group.side}`) }}</strong>
        <div class="draft-history-players">
          <span v-for="player in group.players" :key="player.puuid" class="draft-history-player">
            {{
              player.puuid === context.self.puuid
                ? t('ongoingGame.playerCard.self')
                : playerNames[player.puuid]
            }}
            ·
            {{
              t(`ongoingGame.flexDraft.historyStatus.${historyStatuses[player.puuid] ?? 'pending'}`)
            }}
            ·
            {{
              t('ongoingGame.flexDraft.familiarGames', {
                count: histories[player.puuid]?.games ?? 0,
                mode: historyLabel(player.puuid)
              })
            }}
            <span v-if="queueBreakdown(player.puuid)" class="draft-muted">
              · {{ queueBreakdown(player.puuid) }}</span
            >
            <span v-if="historyScans[player.puuid]" class="draft-muted">
              ·
              {{
                t('ongoingGame.flexDraft.historyScan', {
                  source: historyScans[player.puuid].source.toUpperCase(),
                  count: historyScans[player.puuid].scannedCount
                })
              }}</span
            >
            <span v-if="player.lockedChampionId">
              ·
              {{
                t('ongoingGame.flexDraft.locked', {
                  champion: championName(player.lockedChampionId)
                })
              }}</span
            >
          </span>
        </div>
      </div>
      <div v-if="target.champions.length && picks.length" class="draft-table-controls">
        <span class="draft-muted">{{
          t('ongoingGame.flexDraft.tableScope', {
            shown: visibleMatchups.length,
            count: tableMatchups.length
          })
        }}</span>
        <NButton
          v-if="tableMatchups.length > 12"
          text
          type="primary"
          size="small"
          :aria-expanded="showAllMatchups"
          @click="showAllMatchups = !showAllMatchups"
        >
          {{
            t(
              showAllMatchups
                ? 'ongoingGame.flexDraft.showFewerMatchups'
                : 'ongoingGame.flexDraft.showAllMatchups'
            )
          }}
        </NButton>
      </div>
      <div v-if="target.champions.length && picks.length" class="draft-table-scroll">
        <table class="draft-table">
          <caption>
            {{
              t(
                isBlind
                  ? 'ongoingGame.flexDraft.blindTableCaption'
                  : 'ongoingGame.flexDraft.tableCaption',
                { bracket: bracketName }
              )
            }}
          </caption>
          <thead>
            <tr>
              <th>
                {{
                  t(
                    isBlind ? 'ongoingGame.flexDraft.blindMatchup' : 'ongoingGame.flexDraft.matchup'
                  )
                }}
              </th>
              <th v-for="pick in picks" :key="pick.championId">
                {{ championName(pick.championId) }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="enemy in visibleMatchups" :key="enemy.championId">
              <th>
                {{ championName(enemy.championId) }}
                <span class="draft-muted">{{ percent(enemy.weight) }}%</span>
              </th>
              <td v-for="pick in picks" :key="pick.championId">
                {{ pairLabel(pick, enemy.championId) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { type DraftOwnAccount, draftOpponentPercent } from '@shared/shards/draft-journal'
import type { DraftScoreboard as DraftScoreboardData } from '@shared/shards/draft-journal/scoreboard'
import { TranslationComponent, useTranslation } from 'i18next-vue'
import { NButton, NSelect, useThemeVars } from 'naive-ui'
import { computed, ref, watch } from 'vue'

import DraftLearningPanel from './DraftLearningPanel.vue'
import DraftOwnAccounts from './DraftOwnAccounts.vue'
import DraftScoreboard from './DraftScoreboard.vue'
import { guessLaneOpponent, pickVersus } from './advice-journal'
import { type BlindBanAdvice, championOpponent } from './blind-model'
import type { DraftLearning } from './learning'
import {
  DRAFT_ROLES,
  MAX_CANDIDATES,
  type BanAdvice,
  type DraftContext,
  type DraftRole,
  type PickAdvice,
  type PlayerHistory,
  type TargetPool
} from './model'
import type { DraftHistoryStatus } from './use-draft-advisor'

const props = withDefaults(
  defineProps<{
    learning?: DraftLearning | null
    learningEnabled?: boolean | null
    savingLearning?: boolean
    learningError?: boolean
    context: DraftContext
    target: TargetPool
    role: DraftRole | null
    histories: Record<string, PlayerHistory>
    bans: BanAdvice[]
    /** Anonymous drafts (solo/duo, flex): what to ban without knowing who the opponents are. */
    blindBans: BlindBanAdvice[]
    /** The record and tables the ban advice rests on are still arriving. */
    blindBansPending: boolean
    /** The lanes' statistics could not be read. */
    metaFailed: boolean
    /** The older patch thin matchup tables were filled in from, if any. */
    pooledPatch: string | null
    /** Whose games the lanes' statistics are: the source's region name, rank and patch. */
    laneStatistics: { region: string; tier: string; patch: string } | null
    /** The worldwide rank range the matchup tables were read for. */
    matchupBracket: string | null
    picks: PickAdvice[]
    championNames: Record<number, string>
    pickableIds: number[]
    playerNames: Record<string, string>
    selectedRole: DraftRole | null
    selectedOpponent: string | null
    comfortable: number[] | null
    loading: boolean
    historyLoading: boolean
    failed: boolean
    patch: string | null
    loadedPlayers: number
    historyStatuses: Record<string, DraftHistoryStatus>
    historyScans: Record<string, { source: 'sgp' | 'lcu'; scannedCount: number }>
    /** [lolps] The user's other accounts on this server ("these are mine too"); none = no control. */
    ownAccounts?: DraftOwnAccount[]
    hideAccountNames?: boolean
    /**
     * What the ticked accounts add to the own pool: how many of them added games and how many
     * games, how many added only champion mastery, out of how many ticked. Null = nothing to say
     * (nothing ticked, or still being read).
     */
    linkedEvidence?: { ticked: number; accounts: number; games: number; masteryOnly: number } | null
    /** What the stored champion selects add up to; absent = not shown. */
    scoreboard?: DraftScoreboardData | null
    scoreboardOpen?: boolean
    /** The host can show the advice in short instead: offers the button that asks for it. */
    compactable?: boolean
  }>(),
  { learningEnabled: null }
)
const emit = defineEmits<{
  compact: []
  'update:learningEnabled': [enabled: boolean]
  'update:selectedRole': [value: DraftRole | null]
  'update:selectedOpponent': [value: string | null]
  'update:comfortable': [value: number[] | null]
  retry: []
  retryHistories: []
  linkAccount: [puuid: string, linked: boolean]
}>()
const { t } = useTranslation()
const MODE_KEYS: Record<DraftContext['queueId'], string> = {
  700: 'clash',
  710: 'premadeFive',
  420: 'solo',
  440: 'flex'
}
const isBlind = computed(() => props.context.mode === 'blind')
const showBans = computed(() => props.context.banState !== 'finished')
const modeName = computed(() =>
  t(`ongoingGame.flexDraft.modes.${MODE_KEYS[props.context.queueId]}`)
)
/**
 * Whose games a player's "N games" count is: ranked play in the anonymous queues; otherwise the
 * mode itself, said together with solo queue when solo queue games were needed to fill it in.
 */
function historyLabel(puuid: string) {
  if (isBlind.value) return t('ongoingGame.flexDraft.modes.ranked')
  return props.histories[puuid]?.gamesByQueue?.[420]
    ? t('ongoingGame.flexDraft.modes.withSolo', { mode: modeName.value })
    : modeName.value
}
const ownGames = computed(() => props.histories[props.context.self.puuid]?.games ?? 0)
/**
 * How much of the own pool came from the user's ticked other accounts, said in one line: the
 * games they added; that an account added nothing but champion mastery; or that it added nothing.
 */
const linkedLine = computed(() => {
  const evidence = props.linkedEvidence
  if (!evidence) return ''
  if (evidence.games > 0)
    return t(
      evidence.masteryOnly
        ? 'ongoingGame.flexDraft.linkedEvidenceWithMastery'
        : 'ongoingGame.flexDraft.linkedEvidence',
      evidence
    )
  return t(
    evidence.masteryOnly
      ? 'ongoingGame.flexDraft.linkedEvidenceMasteryOnly'
      : 'ongoingGame.flexDraft.linkedEvidenceNone',
    evidence
  )
})
/** The same guess the record and the other windows get: see advice-journal. */
const opponentGuess = computed(() => guessLaneOpponent(props.context, props.target))
/** "NA Gold" / "Worldwide Gold": whose games the lanes' statistics describe. */
const laneSource = computed(() => {
  const statistics = props.laneStatistics
  if (!statistics) return null
  return {
    patch: statistics.patch,
    region:
      statistics.region === 'global'
        ? t('ongoingGame.flexDraft.population.global')
        : statistics.region.toUpperCase(),
    tier: ['all', 'master_plus'].includes(statistics.tier)
      ? t(`ongoingGame.flexDraft.population.${statistics.tier}`)
      : t(`shortTiers.${statistics.tier.toUpperCase()}`, { ns: 'common' })
  }
})
const bracketName = computed(() =>
  props.matchupBracket ? t(`ongoingGame.flexDraft.brackets.${props.matchupBracket}`) : ''
)
const themeVars = useThemeVars()
const expanded = ref(false)
const showAllMatchups = ref(false)
/**
 * The rows of the detail table. An anonymous draft spreads what is still open over a whole
 * lane's picks; once the lane opponent is on the table those are dozens of rows of a fraction
 * of a percent each, which are counted but not worth a line.
 */
const tableMatchups = computed(() =>
  isBlind.value
    ? props.target.champions.filter((row) => row.weight >= 0.005)
    : props.target.champions
)
const visibleMatchups = computed(() =>
  showAllMatchups.value ? tableMatchups.value : tableMatchups.value.slice(0, 12)
)
watch(
  [
    () => props.context.key,
    () => props.role,
    () => props.selectedOpponent,
    () =>
      props.target.players
        .map(({ player }) => player.puuid)
        .sort()
        .join(','),
    () => props.target.source
  ],
  () => (showAllMatchups.value = false)
)
const percent = (value: number) => draftOpponentPercent(value, props.target.source)
/** One decimal: lane shares of a few percent and win rates near 50% need it to tell apart. */
const decimal = (value: number) => (value * 100).toFixed(1)
const championName = (id: number) => props.championNames[id] ?? `#${id}`
// Name the champion the player intends to pick. Only when there is no such
// intent can we describe all encounters in this position against a ban candidate.
const banHistory = computed(() => {
  const result: Record<number, string> = {}
  if (!props.learningEnabled || !props.learning || !showBans.value) return result
  const mine = props.context.self.lockedChampionId || props.context.self.hoverChampionId
  for (const ban of isBlind.value ? props.blindBans.slice(0, 3) : props.bans) {
    if (isBlind.value && 'role' in ban && ban.role !== props.role) continue
    const past = mine
      ? props.learning.matchup(mine, ban.championId)
      : props.learning.facing(ban.championId)
    if (!past) continue
    result[ban.championId] = t(
      mine ? 'ongoingGame.flexDraft.learning.showing' : 'ongoingGame.flexDraft.learning.facing',
      { champion: championName(mine), wins: past.wins, losses: past.games - past.wins }
    )
  }
  return result
})
// Show an exact, directional matchup only for a settled opponent. A few past games
// can be useful to remember even when there is no case for changing the ranking.
const personalRows = computed(() => {
  const result: Record<number, string> = {}
  if (!props.learningEnabled || !props.learning) return result
  for (const pick of props.picks.slice(0, 3)) {
    const exact = props.learning.matchup(pick.championId, settledOpponent.value)
    const history = exact ?? props.learning.using(pick.championId)
    if (!history) continue
    const label = t(
      exact ? 'ongoingGame.flexDraft.learning.pair' : 'ongoingGame.flexDraft.learning.using',
      {
        champion: championName(settledOpponent.value),
        wins: history.wins,
        losses: history.games - history.wins
      }
    )
    // Once an opponent is named, no pooled gold sample may look like an
    // exact matchup. Keep the pool's overall W/L clearly labelled instead.
    const gold = settledOpponent.value && !exact ? null : history.medianGold10
    const extra =
      gold === null
        ? ''
        : t('ongoingGame.flexDraft.learning.gold', {
            gold: (gold > 0 ? '+' : '') + gold,
            count: history.goldSamples
          })
    result[pick.championId] = extra ? `${label} · ${extra}` : label
  }
  return result
})
const learningEffects = computed(() => {
  const changes = (items: Array<{ championId: number; personalShift?: number }>) =>
    items
      .slice(0, 3)
      .filter((item) => item.personalShift && Math.abs(item.personalShift) > 1e-8)
      .map((item) =>
        t(
          item.personalShift! > 0
            ? 'ongoingGame.flexDraft.learning.higher'
            : 'ongoingGame.flexDraft.learning.lower',
          { champion: championName(item.championId) }
        )
      )
      .join(' · ')
  const enemy = opponentGuess.value.named[0]
  return {
    pick: changes(props.picks),
    ban: changes(isBlind.value ? props.blindBans : props.bans),
    opponent:
      props.target.originalProbability !== undefined && enemy
        ? t('ongoingGame.flexDraft.learning.change', {
            champion: championName(enemy.championId),
            before: decimal(props.target.originalProbability),
            after: decimal(enemy.weight)
          })
        : ''
  }
})
/** Why a champion is bad for the player: named by the champion being shown when there is one. */
const shownChampion = computed(() => props.context.self.hoverChampionId > 0)
function laneBanReason(ban: BlindBanAdvice) {
  if (shownChampion.value && ban.answer)
    // One line either way; the details add how many games the number rests on.
    return t(
      expanded.value
        ? 'ongoingGame.flexDraft.blindBan.answer'
        : 'ongoingGame.flexDraft.blindBan.shown',
      {
        champion: championName(ban.answer.championId),
        rate: decimal(ban.answer.winRate),
        count: ban.answer.games
      }
    )
  return ban.usualWinRate === null
    ? ''
    : t('ongoingGame.flexDraft.blindBan.usual', { rate: decimal(ban.usualWinRate) })
}
const banEmptyText = computed(() => {
  const state = props.context.banState
  if (isBlind.value)
    return state === 'finished'
      ? 'ongoingGame.flexDraft.blindBanFinished'
      : state === 'waiting'
        ? 'ongoingGame.flexDraft.blindBanWaiting'
        : props.blindBansPending
          ? 'ongoingGame.flexDraft.blindBanLoading'
          : props.laneStatistics
            ? 'ongoingGame.flexDraft.blindNoBans'
            : props.metaFailed
              ? 'ongoingGame.flexDraft.metaFailed'
              : 'ongoingGame.flexDraft.metaLoading'
  return state === 'finished'
    ? 'ongoingGame.flexDraft.banFinished'
    : state === 'waiting'
      ? 'ongoingGame.flexDraft.banWaiting'
      : props.historyLoading
        ? 'ongoingGame.flexDraft.historyLoading'
        : 'ongoingGame.flexDraft.noBans'
})
/** What a pool is made of, when more than the mode's own games went into it. */
function queueBreakdown(puuid: string) {
  const counts = props.histories[puuid]?.gamesByQueue ?? {}
  if (isBlind.value)
    return [
      t('ongoingGame.flexDraft.blindQueueSolo', { count: counts[420] ?? 0 }),
      t('ongoingGame.flexDraft.blindQueueFlex', { count: counts[440] ?? 0 })
    ].join(' · ')
  return counts[420] ? t('ongoingGame.flexDraft.supplementGames', { count: counts[420] }) : ''
}
const hasHistoryErrors = computed(() => Object.values(props.historyStatuses).includes('error'))
const selfHistoryStatus = computed(
  () => props.historyStatuses[props.context.self.puuid] ?? 'pending'
)
const selfHistoryUnavailable = computed(() =>
  ['loading', 'waiting', 'pending', 'error'].includes(selfHistoryStatus.value)
)
const historyGroups = computed(() =>
  // An anonymous draft reads nobody's history but the local player's.
  isBlind.value
    ? [{ side: 'self', players: [props.context.self] }]
    : [
        { side: 'allies', players: props.context.allies },
        { side: 'enemies', players: props.context.enemies }
      ]
)
const noFavorablePick = computed(
  () =>
    !props.loading &&
    (!isBlind.value || ['locked', 'manual'].includes(props.target.source)) &&
    !props.context.self.lockedChampionId &&
    props.picks.length > 0 &&
    props.picks.every((p) => p.score !== null && p.outlook !== 'favorable')
)
// Compare the first two comparable, scored candidates. The label describes the
// largest contribution to this ordering, never a predicted chance to win.
const leaderReason = computed(() => {
  const [first, second] = props.picks
  if (
    props.loading ||
    props.context.self.lockedChampionId ||
    !first ||
    !second ||
    first.suggested ||
    second.suggested ||
    first.score === null ||
    second.score === null ||
    first.matchupScore === null ||
    second.matchupScore === null
  )
    return ''
  const margin = first.score - second.score
  const names = { first: championName(first.championId), second: championName(second.championId) }
  if (margin < 0.001) return t('ongoingGame.flexDraft.lead.close', names)
  const personal = (first.personalShift ?? 0) - (second.personalShift ?? 0)
  if (personal > margin + 1e-8) return t('ongoingGame.flexDraft.lead.personal', names)
  const parts = [
    { key: 'matchup', edge: first.matchupScore - second.matchupScore },
    { key: 'practice', edge: first.familiarityScore - second.familiarityScore },
    { key: 'team', edge: first.composition.score - second.composition.score },
    { key: 'personal', edge: personal }
  ]
  return t(`ongoingGame.flexDraft.lead.${parts.sort((a, b) => b.edge - a.edge)[0].key}`, names)
})
const ownPoolHasNoPosition = computed(() => {
  const history = props.histories[props.context.self.puuid]
  return history?.games > 0 && history.unknownRoleGames === history.games
})
const roleOptions = computed(() =>
  DRAFT_ROLES.map((value) => ({ label: t(`ongoingGame.flexDraft.roles.${value}`), value }))
)
const opponentOptions = computed(() =>
  isBlind.value
    ? // Nobody is identified: the user can only say which locked champion is in their lane.
      props.context.enemies
        .filter((slot) => slot.lockedChampionId > 0)
        .map((slot) => ({
          label: championName(slot.lockedChampionId),
          value: championOpponent(slot.lockedChampionId)
        }))
    : props.context.enemies.map((p) => ({ label: props.playerNames[p.puuid], value: p.puuid }))
)
const selectedPool = computed(() =>
  props.context.self.lockedChampionId
    ? [props.context.self.lockedChampionId]
    : // Champions suggested from the lane's statistics are not the player's own pool.
      (props.comfortable ?? props.picks.filter((p) => !p.suggested).map((p) => p.championId))
)
const championOptions = computed(() =>
  [...new Set([...props.pickableIds, ...selectedPool.value])]
    .map((id) => ({
      label: championName(id),
      value: id,
      disabled:
        !selectedPool.value.includes(id) &&
        (!props.pickableIds.includes(id) || selectedPool.value.length >= MAX_CANDIDATES)
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
)
const targetLabel = computed(() => {
  if (isBlind.value) {
    // The likely lane opponents among the champions the other side has locked in.
    const { likely, named, source } = opponentGuess.value
    return t(`ongoingGame.flexDraft.blindTargetSources.${source}`, {
      champion: likely.length ? championName(likely[0].championId) : '',
      rate: likely.length ? percent(likely[0].weight) : 0,
      champions: named
        .map((row) => `${championName(row.championId)} ${percent(row.weight)}%`)
        .join(' / '),
      role: props.role ? t(`ongoingGame.flexDraft.roles.${props.role}`) : ''
    })
  }
  const player = props.target.players.length === 1 ? props.target.players[0].player : null
  return player
    ? t(`ongoingGame.flexDraft.targetSources.${props.target.source}`, {
        player: props.playerNames[player.puuid]
      })
    : t(`ongoingGame.flexDraft.targetSources.${props.target.source}`)
})
/**
 * The champion the other side has locked into the local player's lane, once that is settled:
 * from then on a card can say the matchup's own numbers instead of a general leaning.
 */
const settledOpponent = computed(() => opponentGuess.value.settled)
/** The place of a card among the ranked ones: unranked cards carry no number and use none. */
function rankOf(index: number) {
  return props.picks.slice(0, index + 1).filter((pick) => pick.score !== null).length
}
function outlookLabel(pick: PickAdvice) {
  if (pick.score === null)
    return t(
      // In an anonymous draft nothing can be ranked before the lanes' statistics are in.
      props.loading || (isBlind.value && !props.laneStatistics && !props.metaFailed)
        ? 'ongoingGame.flexDraft.loading'
        : 'ongoingGame.flexDraft.insufficient'
    )
  const versus = pickVersus(pick, settledOpponent.value)
  if (versus)
    return t('ongoingGame.flexDraft.versus', {
      champion: championName(versus.championId),
      rate: (versus.winRate * 100).toFixed(1),
      count: versus.games
    })
  return t(`ongoingGame.flexDraft.outlook.${pick.outlook}`)
}
function pairLabel(pick: PickAdvice, id: number) {
  const row = pick.rows.find((row) => row.championId === id)
  if (row?.winRate === null || row?.winRate === undefined)
    return row?.games ? t('ongoingGame.flexDraft.smallSample', { count: row.games }) : '—'
  return t('ongoingGame.flexDraft.pair', { rate: (row.winRate * 100).toFixed(1), count: row.games })
}
</script>

<style scoped>
.draft-advice {
  container-type: inline-size;
  margin: 12px 16px 0;
  padding: 14px 16px;
  border: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
  border-radius: 12px;
  background: var(--la-card-surface-90);
  color: var(--la-color-text-primary);
  font-size: 12px;
}
.draft-header,
.draft-heading,
.draft-controls,
.draft-section-title,
.draft-footer,
.draft-pool-editor {
  display: flex;
  align-items: center;
  gap: 10px;
}
.draft-header {
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
}
.draft-heading strong {
  font-size: 15px;
}
.draft-mark {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  font-weight: 800;
  color: var(--la-color-link);
  background: color-mix(in srgb, var(--la-color-link) 12%, transparent);
}
.draft-controls {
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
}
.draft-controls .role-select {
  width: 112px;
}
.draft-controls .opponent-select {
  width: 260px;
  max-width: 100%;
}
.draft-muted,
.draft-footer {
  color: color-mix(in srgb, var(--la-color-text-primary) 70%, transparent);
  font-size: 11px;
}
.draft-columns {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 12px;
}
.draft-picking {
  grid-template-columns: minmax(0, 1fr);
}
.draft-target,
.draft-opponent {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.draft-target {
  margin-left: auto;
  gap: 4px 12px;
}
.draft-target-icon {
  width: 20px;
  height: 20px;
  border-radius: 5px;
}
.draft-opponent {
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.draft-picking .draft-card-copy strong {
  font-size: 14px;
}
.draft-picking .draft-champion {
  flex-basis: 38px;
  width: 38px;
  height: 38px;
}
.draft-picking .one-pick {
  grid-template-columns: minmax(0, 1fr);
}
.one-pick .draft-card-copy {
  flex-flow: row wrap;
  align-items: center;
  gap: 4px 12px;
}
.draft-section {
  min-width: 0;
}
.draft-section-title {
  margin-bottom: 8px;
  flex-wrap: wrap;
  gap: 6px;
  font-weight: 600;
}
.draft-section-title .draft-muted {
  margin-left: auto;
  font-weight: 400;
}
.draft-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #36b6a1;
}
.draft-dot-ban {
  background: #d18b5a;
}
.draft-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
.draft-card {
  display: flex;
  gap: 8px;
  padding: 10px 8px;
  border: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
  border-radius: 8px;
  min-width: 0;
}
.draft-card-first {
  border-color: color-mix(in srgb, var(--la-color-link) 52%, transparent);
  background: color-mix(in srgb, var(--la-color-link) 7%, transparent);
}
.draft-ban-first {
  border-color: color-mix(in srgb, #d18b5a 50%, transparent);
  background: color-mix(in srgb, #d18b5a 7%, transparent);
}
.draft-champion {
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  border-radius: 6px;
}
.draft-card-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.draft-card-copy strong {
  font-size: 12px;
}
.draft-player {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 150px;
}
.draft-positive {
  color: var(--la-color-link);
  font-size: 11px;
}
.draft-negative {
  color: v-bind('themeVars.warningColor');
  font-size: 11px;
}
/* a matchup that leans against me: the same red as in the short strip */
.draft-unfavorable {
  color: v-bind('themeVars.errorColor');
  font-size: 11px;
}
.draft-pick-note {
  margin-top: 8px;
  font-size: 11px;
  color: color-mix(in srgb, var(--la-color-text-primary) 80%, transparent);
}
.draft-personal {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--la-color-text-primary);
}
.draft-caution {
  color: color-mix(in srgb, var(--la-color-text-primary) 70%, transparent);
  font-size: 11px;
}
.draft-empty {
  min-height: 70px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: color-mix(in srgb, var(--la-color-text-primary) 70%, transparent);
}
.draft-footer {
  flex-wrap: wrap;
  justify-content: space-between;
  margin-top: 10px;
  gap: 6px;
}
.draft-details {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
}
.draft-pool-editor {
  margin-bottom: 8px;
}
.draft-pool-editor > span {
  flex-shrink: 0;
}
.draft-table-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.draft-history-group {
  margin-top: 10px;
}
.draft-history-players {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.draft-history-player {
  padding: 3px 8px;
  border: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
  border-radius: 6px;
  overflow-wrap: anywhere;
}
.draft-table-scroll {
  overflow-x: auto;
  margin-top: 10px;
}
.draft-table {
  border-collapse: collapse;
  width: 100%;
  white-space: nowrap;
  font-size: 11px;
}
.draft-table caption {
  text-align: left;
  color: color-mix(in srgb, var(--la-color-text-primary) 70%, transparent);
  margin-bottom: 8px;
  white-space: normal;
}
.draft-table th,
.draft-table td {
  text-align: left;
  padding: 7px 10px;
  border-bottom: 1px solid rgb(var(--la-card-border-rgb) / 0.14);
}
@container (max-width: 1010px) {
  .draft-columns {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
}
@container (max-width: 520px) {
  .draft-cards:not(.one-pick) .draft-card {
    flex-direction: column;
  }
  .draft-target {
    margin-left: 0;
  }
  .draft-pool-editor {
    flex-wrap: wrap;
  }
  .draft-pool-editor .n-select {
    width: 100%;
  }
}
@container (max-width: 350px) {
  .draft-cards {
    grid-template-columns: minmax(0, 1fr);
  }
  .draft-cards:not(.one-pick) .draft-card {
    flex-direction: row;
  }
  .draft-heading,
  .draft-controls {
    min-width: 0;
    overflow-wrap: anywhere;
  }
}
@media (max-width: 600px) {
  .draft-advice {
    margin: 8px;
    padding: 12px;
  }
}
</style>
