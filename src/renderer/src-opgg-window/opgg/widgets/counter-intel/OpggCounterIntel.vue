<template>
  <div
    v-if="session || inGameMatchup || hasCurrentMatchupLock"
    class="@container mb-1 rounded border border-black/10 p-2 last:mb-0 dark:border-[#37373c]"
  >
    <!-- 标题行（官方区块同款）：标题 + 摘要 + 展开开关 -->
    <!-- [lolps] 2026-12-30 折叠时整块只占这一行：对手是谁、怎么认定的，加上最多两个小标记
         （Bz 是否就绪、对位构筑用没用上）。原来的整句摘要、认定依据和人群说明展开后照旧显示，
         折叠时把鼠标放在这一行上也能看到整句。 -->
    <div class="flex items-center justify-between text-[13px] font-bold">
      <div
        class="flex min-w-0 items-center gap-1.5"
        :title="expanded ? undefined : collapsedDetail"
      >
        <span class="mr-0.5 shrink-0">对位克制</span>
        <span
          class="min-w-0 truncate text-xs font-normal"
          :class="
            !expanded && collapsedBrief.preview
              ? 'text-amber-600 dark:text-amber-400'
              : 'text-[#666666] dark:text-[#bebebe]'
          "
        >
          {{ expanded ? summaryText : collapsedBrief.headline }}
        </span>
        <template v-if="!expanded">
          <span
            v-if="collapsedBrief.bz"
            class="shrink-0 rounded-xs bg-black/7 px-1 py-0.5 text-[11px] leading-[11px] font-normal text-black/70 dark:bg-white/9 dark:text-white/72"
          >
            {{ collapsedBrief.bz }}
          </span>
          <span
            v-if="collapsedBrief.build"
            class="min-w-0 shrink truncate rounded-xs px-1 py-0.5 text-[11px] leading-[13px] font-normal"
            :class="COLLAPSED_BUILD_TONES[collapsedBrief.build.tone]"
          >
            {{ collapsedBrief.build.text }}
          </span>
          <!-- 只有面板够宽时才有地方放；窄的时候在悬停提示和展开后的状态行里 -->
          <span
            v-if="collapsedBrief.compact"
            class="hidden shrink-0 text-[11px] font-normal text-[#666666] @2xl:inline dark:text-[#bebebe]"
          >
            敌方已选 {{ enemyChampionIds.length }}/5
          </span>
        </template>
      </div>
      <NSwitch
        size="small"
        v-model:value="expanded"
        :round="false"
        class="mr-2 shrink-0"
        :rail-style="({ checked }: any) => ({ backgroundColor: checked ? '#2a947d' : '#565660' })"
      >
        <template #checked>收起</template>
        <template #unchecked>展开</template>
      </NSwitch>
    </div>

    <div
      v-if="session && statusText && (expanded || !collapsedBrief.compact)"
      role="status"
      class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs"
    >
      <span :class="draftPreviewOnly ? 'text-amber-600 dark:text-amber-400' : ''">
        {{ statusText }}
      </span>
      <span class="text-[#666666] dark:text-[#bebebe]">
        敌方已选 {{ enemyChampionIds.length }}/5
        <template v-if="targetResolution?.source === 'automatic'"> · 随选人自动更新</template>
      </span>
      <span
        v-if="draftPreviewOnly"
        class="basis-full text-[10px] text-[#666666] dark:text-[#bebebe]"
      >
        先查看该候选的对位资料；自动配置暂用通用构筑。
      </span>
    </div>

    <!-- 对位数据不是来自所选人群时始终标明（折叠时也在）：胜率、场次和构筑都属于这里写的人群。 -->
    <!-- [lolps] 2026-12-30 折叠且正在看英雄页时，「取自哪个人群」这一句不在这里重复：英雄卡片里
         胜率和场次旁边就写着同一句。只有这里才有的提示（缺装备、编号核对、与本版本的差别）照旧
         显示；看梯队页时英雄卡片不在，这里整段照旧。 -->
    <MatchupPopulationNote
      v-if="matchupPopulation"
      class="mt-1.5"
      :population="matchupPopulation"
      :selected="{ region, tier, version: opggVersion }"
      :reason="matchupWidenReason"
      :check="matchupIdCheck"
      :comparison="matchupIdsUnverified ? undefined : patchComparison"
      :omitted-items="!!matchupOverlay?.__matchupOmittedItems"
      :choice-name="matchupChoiceName"
      :expanded="expanded"
      :stated-elsewhere="!expanded && currentTab === 'champion' && matchupPopulationStatedOnCard"
    />

    <template v-if="expanded">
      <!-- 控制行 -->
      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <NSelect
          size="tiny"
          class="w-30!"
          :consistent-menu-width="false"
          :value="manualTarget"
          :options="targetOptions"
          @update:value="updateManualTarget"
        />
        <NSelect
          size="tiny"
          class="w-22!"
          :consistent-menu-width="false"
          placeholder="我的分路"
          :value="manualLane || assignedLane || null"
          :options="laneOptions"
          @update:value="updateManualLane"
        />
        <NButton size="tiny" secondary :loading="isLoading" @click="refreshAll">
          <template #icon>
            <NIcon><RefreshSharp /></NIcon>
          </template>
        </NButton>
      </div>

      <!-- 对位替换（官方绿红开关样式） -->
      <div class="mt-1.5 flex items-center gap-1.5 text-xs">
        <span class="shrink-0 text-[#666666] dark:text-[#b2b2b2]">对位替换</span>
        <NSwitch
          size="small"
          :value="matchupOn"
          :round="false"
          :rail-style="({ checked }: any) => ({ backgroundColor: checked ? '#2a947d' : '#dc2626' })"
          @update:value="(v: boolean) => (matchupOn = v)"
        >
          <template #checked>开</template>
          <template #unchecked>关</template>
        </NSwitch>
        <span class="ml-auto min-w-0 truncate text-[#666666] dark:text-[#bebebe]">
          {{ displayMatchupStatus }}
        </span>
      </div>

      <!-- [lolps] 所选人群的对位数据不够（样本不足，或六项不全）时改用别的人群；关掉就只用所选
           人群自己的数据，不多发任何请求。设置是保存的（champion-data，与大区、段位在一起）。 -->
      <div class="mt-1.5 flex items-start gap-1.5 text-xs">
        <NSwitch
          size="small"
          class="shrink-0"
          :value="widenOn"
          :round="false"
          :aria-label="t('opgg.matchup.widenSwitch')"
          :rail-style="({ checked }: any) => ({ backgroundColor: checked ? '#2a947d' : '#dc2626' })"
          @update:value="setWidenOn"
        >
          <template #checked>开</template>
          <template #unchecked>关</template>
        </NSwitch>
        <span class="min-w-0 leading-snug text-[#666666] dark:text-[#b2b2b2]">
          {{ t('opgg.matchup.widenSwitch') }}
        </span>
      </div>

      <!-- 已替换区块诊断行：任一区块解析失败会显示为"未替换"，静默降级从此可见 -->
      <div v-if="matchupSections.length" class="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
        <span class="text-[#666666] dark:text-[#b2b2b2]">有对位数据</span>
        <span
          v-for="k of matchupSections"
          :key="k"
          class="rounded bg-[#2a947d]/12 px-1 text-[#2a947d] dark:bg-[#5fd3a5]/12 dark:text-[#5fd3a5]"
        >
          {{ SECTION_LABELS[k] ?? k }}
        </span>
        <template v-if="missingSections.length">
          <span class="ml-1 text-[#666666] dark:text-[#b2b2b2]">对位无样本（已清空）</span>
          <span
            v-for="k of missingSections"
            :key="k"
            class="rounded bg-black/5 px-1 text-[#666666] dark:bg-white/8 dark:text-[#b2b2b2]"
          >
            {{ SECTION_LABELS[k] ?? k }}
          </span>
        </template>
      </div>

      <!-- Bz（欧服第一劫）攻略卡：命中时优先展示，与下方 OP.GG 量化数据共存 -->
      <div v-if="bzRow" class="mt-2 rounded border border-black/10 p-2 dark:border-[#37373c]">
        <div class="mb-1 text-xs" :class="bzRow.stale ? 'text-amber-600' : 'text-gray-500'">
          {{ bzRow.stale ? '已自动显示最近核对记录' : '已核对在线表格文字' }}
          <span v-if="bzRow.refreshing"> · 后台同步中</span>
          <span v-if="bzRow.fetchedAt"> · {{ new Date(bzRow.fetchedAt).toLocaleString() }}</span>
        </div>
        <div
          v-if="bzRow.itemCatalogStale || bzRow.unresolvedItems?.length"
          class="mb-1 text-xs text-amber-600"
        >
          装备库未就绪或存在未识别装备，保留原文，未拼接不完整出装。
        </div>
        <div class="mb-1 flex items-center justify-between text-[12px] font-bold">
          <span>
            Bz 推荐
            <span class="font-normal text-[#666666] dark:text-[#bebebe]">（欧服第一劫）</span>
            · vs {{ bzRow.champion }}
          </span>
          <span
            v-if="bzRow.difficulty"
            class="text-[11px]"
            :class="
              /ff|impossible|hard/i.test(bzRow.difficulty)
                ? 'text-[#dc2626] dark:text-[#d75a5a]'
                : 'text-[#2a947d] dark:text-[#5fd3a5]'
            "
          >
            难度 {{ bzRow.difficulty }}
          </span>
        </div>
        <BzImageLoadout :row="bzRow" />
        <div v-if="bzRow.rune" class="text-xs whitespace-pre-line">
          <span class="text-[#666666] dark:text-[#b2b2b2]">符文：</span>{{ bzRow.rune }}
        </div>
        <div v-if="bzRow.coreBuild" class="mt-0.5 text-xs whitespace-pre-line">
          <span class="text-[#666666] dark:text-[#b2b2b2]">核心装：</span>{{ bzRow.coreBuild }}
        </div>
        <div
          v-if="bzRow.summary"
          class="mt-1 border-t border-black/5 pt-1 text-xs leading-relaxed whitespace-pre-line text-black/80 dark:border-white/8 dark:text-white/80"
        >
          {{ getBzSummaryZh(bzRow.champion, bzRow.summary) || bzRow.summary }}
        </div>
        <div class="mt-1 text-[10px] text-[#666666]/80 dark:text-[#b2b2b2]/70">
          <template
            v-if="
              (bzRow.coreItemBuilds && bzRow.coreItemBuilds.length) ||
              (bzRow.coreItemIds && bzRow.coreItemIds.length)
            "
          >
            核心装已按 Bz 推荐置顶至下方“核心装备”区（人工推荐行不显示虚假胜率）；
          </template>
          <template v-if="bzRow.imageReference"
            >技能和出门装会自动展示至下方；此记录不参与自动写入；</template
          >
          <template v-else-if="!bzRow.stale && bzRow.imageLoadout?.catalogVersion">
            <template v-if="bzRow.imageLoadout.spellIds">图片中的召唤师技能已置顶；</template>
            <template v-if="bzRow.imageLoadout.starterItemId">图片中的出门装已置顶；</template>
          </template>
          <template v-if="bzRow.keystonePerkId">
            <template v-if="bzRuneFilterStatus === 'filtered'">
              符文区已按 Bz 基石筛选流派（保留 OP.GG 完整页数据）；
            </template>
            <template v-else-if="bzRuneFilterStatus === 'already-matched'">
              OP.GG 符文页已全部匹配 Bz 基石；
            </template>
            <template v-else-if="bzRuneFilterStatus === 'missing-runes'">
              当前没有可供 Bz 筛选的 OP.GG 完整符文页；
            </template>
            <template v-else-if="bzRuneFilterStatus === 'no-match'">
              未找到匹配 Bz 基石的 OP.GG 完整符文页，本次未应用符文筛选；
            </template>
          </template>
          文字和已识别图片自动同步；缓存有效期 10 分钟，失败后每分钟自动重试，读取完成立即更新页面。
          新英文内容未经校对时显示原文；未收录的对线回落 OP.GG。
        </div>
      </div>

      <div v-if="intel" class="mt-2 text-[10px] text-[#666666] dark:text-[#b2b2b2]">
        OP.GG · {{ intel.sourceVersion || '补丁未知' }} · {{ region }} · {{ tier }}。
        胜率为历史对局结果；单杀率按来源口径展示，来源未公开单杀样本数，不代表本局单挑成功概率。
      </div>
      <div v-if="errorText" class="mt-1 text-xs text-[#dc2626] dark:text-[#d75a5a]">
        {{ errorText }}
      </div>
      <div v-if="hoverNotice" class="mt-1 text-xs text-[#666666] dark:text-[#bebebe]">
        {{ hoverNotice }}
      </div>

      <!-- 克制表另起一条 v-if 链：点“选”后的提示只是附加一行，不能把表顶掉。 -->
      <div v-if="resolvedTargetId && intel" class="mt-2 grid grid-cols-2 gap-2">
        <div>
          <div
            class="mb-1 flex items-center justify-between text-[10px] text-[#666666] dark:text-[#b2b2b2]"
          >
            <span>对局胜率 · 对位场次</span>
            <span>高 → 低</span>
          </div>
          <NScrollbar class="max-h-100">
            <div
              v-for="row in winRateRows"
              :key="'w' + row.championId"
              class="mb-1 flex items-center gap-1 last:mb-0"
              :class="{ 'opacity-45': row.games < 50 }"
            >
              <ChampionIcon round class="size-5 shrink-0" :champion-id="row.championId" />
              <span class="min-w-0 flex-1 truncate text-xs">{{
                championName(row.championId)
              }}</span>
              <span
                class="text-xs font-bold tabular-nums"
                :class="
                  row.myWinRate > 0.5
                    ? 'text-[#2a947d] dark:text-[#5fd3a5]'
                    : 'text-[#dc2626] dark:text-[#d75a5a]'
                "
                >{{ formatPercent(row.myWinRate) }}</span
              >
              <span
                class="w-9 text-right text-[10px] text-[#666666] tabular-nums dark:text-[#b2b2b2]"
              >
                {{ row.games }}场
              </span>
              <NButton
                v-if="canHover(row.championId)"
                size="tiny"
                type="primary"
                secondary
                class="ml-0.5 h-4.5! w-7! min-w-0 px-0!"
                title="选用该英雄（不会锁定）"
                @click="hoverChampion(row.championId)"
              >
                选
              </NButton>
              <span v-else class="ml-0.5 w-7 shrink-0"></span>
            </div>
          </NScrollbar>
        </div>
        <div>
          <div
            class="mb-1 flex items-center justify-between text-[10px] text-[#666666] dark:text-[#b2b2b2]"
          >
            <span>对线单杀率</span>
            <span>高 → 低</span>
          </div>
          <div
            v-if="!intel.laneKillAvailable"
            class="py-2 text-center text-xs text-[#666666] dark:text-[#b2b2b2]"
          >
            暂无单杀率数据（该对位样本不足或数据源异常，不影响胜率）
          </div>
          <NScrollbar v-else class="max-h-100">
            <div
              v-for="row in laneKillRows"
              :key="'k' + row.championId"
              class="mb-1 flex items-center gap-1 last:mb-0"
              :class="{ 'opacity-45': row.games < 50 }"
            >
              <ChampionIcon round class="size-5 shrink-0" :champion-id="row.championId" />
              <span class="min-w-0 flex-1 truncate text-xs">{{
                championName(row.championId)
              }}</span>
              <span
                class="text-xs font-bold tabular-nums"
                :class="
                  row.laneKillRate === null
                    ? ''
                    : row.laneKillRate > 0.5
                      ? 'text-[#2a947d] dark:text-[#5fd3a5]'
                      : 'text-[#dc2626] dark:text-[#d75a5a]'
                "
              >
                {{ row.laneKillRate === null ? '—' : formatPercent(row.laneKillRate) }}
              </span>
              <NButton
                v-if="canHover(row.championId)"
                size="tiny"
                type="primary"
                secondary
                class="ml-0.5 h-4.5! w-7! min-w-0 px-0!"
                title="选用该英雄（不会锁定）"
                @click="hoverChampion(row.championId)"
              >
                选
              </NButton>
              <span v-else class="ml-0.5 w-7 shrink-0"></span>
            </div>
          </NScrollbar>
        </div>
      </div>

      <div v-else-if="isLoading" class="flex items-center justify-center py-3">
        <NSpin :size="14" />
      </div>

      <div v-else class="py-2 text-center text-xs text-[#666666] dark:text-[#b2b2b2]">
        {{ placeholderText }}
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import BzImageLoadout from '@renderer-shared/components/bz-guide/BzImageLoadout.vue'
import { getBzSummaryZh } from '@renderer-shared/components/ongoing-game-panel/widgets/player-info-card/bz-summary-zh'
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { useInstance } from '@renderer-shared/shards'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { CHAMPION_DATA_MAIN_NAMESPACE } from '@renderer-shared/shards/champion-data/context'
import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import type {
  BzGuideResult,
  BzMatchupRow,
  CounterIntelResult,
  MatchupBuildResult,
  MatchupChoiceChange,
  MatchupPatchComparison,
  MatchupPopulation,
  MatchupWidenReason,
  RolePriors
} from '@shared/types/counter-intel'
import { type LaneName, resolveLaneOpponent } from '@shared/utils/lane-assignment'
import { RefreshSharp } from '@vicons/ionicons5'
import { useTranslation } from 'i18next-vue'
import { NButton, NIcon, NScrollbar, NSelect, NSpin, NSwitch } from 'naive-ui'
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { useOpgg } from '../../context'
import { publishDraftObservation } from '../specialist-builds/draft'
import { type BzRuneFilterStatus, mergeBzIntoOverlay } from '../../bz-overlay'
import { formatMatchupPopulation } from '../../matchup-population'
import { type CollapsedBuildTone, collapsedBrief as buildCollapsedBrief } from './collapsed-brief'
import MatchupPopulationNote from './MatchupPopulationNote.vue'
import {
  MATCHUP_AUTO_APPLY_MIN_PROBABILITY,
  areSameMatchupSession,
  createMatchupRequestToken,
  isCurrentMatchupGameData,
  isCurrentMatchupRequest,
  matchupSessionIdentityKey,
  observeMatchupSession,
  resolveAssignedLaneOpponent,
  resolveMatchupCorrectionDisposition,
  resolveMatchupSessionIdentity,
  resolveRealMatchupValidation,
  resolveScopedMatchupTarget,
  type MatchupLifecycleState,
  type MatchupRequestToken,
  type MatchupSessionIdentity
} from '../../matchup-lifecycle'
import {
  type LoadoutIdCheck,
  type MatchupClientRules,
  type MatchupOverlayIdentity,
  hasCompleteMatchupLoadout,
  matchesMatchupOverlayIdentity,
  matchupOverlayMeta,
  matchupPopulationStatedOnCard,
  opggPositionToMatchupLane,
  recheckMatchupOverlayIds,
  setMatchupOverlayPreviewOnly,
  useMatchupOverlay
} from '../../matchup-overlay'

const LANES: readonly LaneName[] = ['top', 'jungle', 'middle', 'bottom', 'utility']
const LANE_LABELS: Record<LaneName, string> = {
  top: '上路',
  jungle: '打野',
  middle: '中路',
  bottom: '下路',
  utility: '辅助'
}

const { t } = useTranslation()
const lcs = useLeagueClientStore()
const resources = useAkariResourceProvider()
const ipc = useInstance(AkariIpcRenderer)
const lc = useInstance(LeagueClientRenderer)
const championData = useInstance(ChampionDataRenderer)
const championDataStore = useChampionDataStore()
const {
  region,
  tier,
  championId: myChampionId,
  mode: opggMode,
  position: opggPosition,
  version: opggVersion,
  effectiveSource,
  syncAutomaticLoadout,
  setMatchupLoadoutPending,
  setAutomaticLoadoutLane,
  windowShown,
  changePosition,
  currentTab
} = useOpgg()

const session = computed(() => lcs.champSelect.session)

// ===== 一键选用（不锁定）=====
const pickableIds = computed(() => lcs.champSelect.currentPickableChampionIds)

const myPickActionId = computed<string | number | null>(() => {
  const s = session.value
  if (!s) return null
  for (const group of s.actions) {
    for (const a of group) {
      if (a.actorCellId === s.localPlayerCellId && a.type === 'pick' && !a.completed) {
        return a.id
      }
    }
  }
  return null
})

function canHover(championId: number) {
  return myPickActionId.value !== null && pickableIds.value.has(championId)
}

const hoverNotice = ref('')
let hoverNoticeTimer: ReturnType<typeof setTimeout> | null = null
async function hoverChampion(championId: number) {
  const actionId = myPickActionId.value
  if (actionId === null) return
  try {
    await lc.api.champSelect.action(actionId, { championId, completed: false })
    hoverNotice.value = `已选择 ${championName(championId)}（未锁定，请自行确认）`
  } catch (error: any) {
    hoverNotice.value = `选择失败：${error?.response?.data?.message ?? error?.message ?? error}`
  }
  if (hoverNoticeTimer) clearTimeout(hoverNoticeTimer)
  hoverNoticeTimer = setTimeout(() => (hoverNotice.value = ''), 2500)
}

/**
 * 敌方席位里已选定的英雄。轮到对方选人时客户端可能先把正在亮出的英雄写进 championId，
 * 所以会话里列出敌方 pick 动作时，只认该席位已完成的 pick；没有列出敌方 pick 动作的
 * 模式（无选人轮次）仍按 championId。
 */
const pickedTheirTeam = computed(() => {
  const s = session.value
  if (!s) return []
  const seats = new Set(s.theirTeam.map((member) => member.cellId))
  const picks = s.actions
    .flat()
    .filter((action) => action.type === 'pick' && seats.has(action.actorCellId))
  if (picks.length === 0) return s.theirTeam
  const lockedCells = new Set(
    picks.filter((action) => action.completed).map((action) => action.actorCellId)
  )
  return s.theirTeam.map((member) =>
    lockedCells.has(member.cellId) ? member : { ...member, championId: 0 }
  )
})

const enemyChampionIds = computed(() => {
  const ids = pickedTheirTeam.value
    .map((t) => t.championId)
    .filter((c): c is number => typeof c === 'number' && c > 0)
  return [...new Set(ids)]
})

const assignedLane = computed<LaneName | ''>(() => {
  const s = session.value
  if (!s) return ''
  const me = s.myTeam.find((t) => t.cellId === s.localPlayerCellId)
  const pos = me?.assignedPosition ?? ''
  return (LANES as readonly string[]).includes(pos) ? (pos as LaneName) : ''
})

const manualLane = ref<string>('')
// 手选分路同步给自动配置：写进客户端的构筑与这里显示的分路必须是同一条。
watch(manualLane, (lane) => setAutomaticLoadoutLane(lane || null), { flush: 'sync' })
const LANE_TO_OPGG_POSITION = {
  top: 'top',
  jungle: 'jungle',
  middle: 'mid',
  bottom: 'adc',
  utility: 'support'
} as const satisfies Record<LaneName, 'top' | 'jungle' | 'mid' | 'adc' | 'support'>

function updateManualLane(value: string) {
  if (!(LANES as readonly string[]).includes(value)) return
  const lane = value as LaneName
  manualLane.value = lane
  void changePosition(LANE_TO_OPGG_POSITION[lane]).then(() => syncAutomaticLoadout())
}

const effectiveLane = computed<LaneName | ''>(() => {
  if ((LANES as readonly string[]).includes(manualLane.value)) return manualLane.value as LaneName
  if (assignedLane.value) return assignedLane.value
  // 选人会话结束后（加载/对局中）改读真实阵容里我的位置，提示与分路下拉不再显示"未获取"
  if (inGameLane.value) return inGameLane.value
  return (LANES as readonly string[]).includes(manualLane.value)
    ? (manualLane.value as LaneName)
    : ''
})

const laneOptions = LANES.map((lane) => ({ label: LANE_LABELS[lane], value: lane }))

const manualTarget = ref<number>(0)
const manualTargetOwner = ref<MatchupSessionIdentity | null>(null)
const observedMatchupSession = computed(() =>
  resolveMatchupSessionIdentity({
    phase: lcs.gameflow.phase,
    champSelectSession: session.value,
    gameflowSession: lcs.gameflow.session
  })
)
const IN_GAME_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect'])
const LCU_TO_LANE: Record<string, LaneName> = {
  TOP: 'top',
  JUNGLE: 'jungle',
  MIDDLE: 'middle',
  BOTTOM: 'bottom',
  UTILITY: 'utility'
}
/** 对局内（选人会话已消失）从本局真实阵容读取我的分路；与 inGameMatchup 同一 gameId 门 */
const inGameLane = computed<LaneName | ''>(() => {
  if (!IN_GAME_PHASES.has(String(lcs.gameflow.phase))) return ''
  const gd = (lcs.gameflow.session as any)?.gameData
  const myPuuid = lcs.summoner.me?.puuid
  if (!gd || !myPuuid) return ''
  if (!isCurrentMatchupGameData(observedMatchupSession.value, gd.gameId)) return ''
  const all: any[] = [
    ...(Array.isArray(gd.teamOne) ? gd.teamOne : []),
    ...(Array.isArray(gd.teamTwo) ? gd.teamTwo : [])
  ]
  const meEntry = all.find((x) => x?.puuid === myPuuid)
  return LCU_TO_LANE[String(meEntry?.selectedPosition ?? '').toUpperCase()] ?? ''
})
const observedMatchupSessionKey = computed(() =>
  matchupSessionIdentityKey(observedMatchupSession.value)
)

function updateManualTarget(value: number) {
  const target = Number(value)
  manualTarget.value = Number.isInteger(target) && target > 0 ? target : 0
  manualTargetOwner.value =
    manualTarget.value > 0 && observedMatchupSession.value
      ? { ...observedMatchupSession.value }
      : null
}

watch(enemyChampionIds, (ids) => {
  if (manualTarget.value > 0 && !ids.includes(manualTarget.value)) {
    updateManualTarget(0)
  }
})

function championName(championId: number) {
  return resources.champions.name(championId)
}

const targetOptions = computed(() => [
  { label: '自动判定对位', value: 0 },
  ...enemyChampionIds.value.map((id) => ({ label: championName(id), value: id }))
])

const priors = ref<RolePriors | null>(null)
let priorsKey = ''
let priorsLoadedAt = 0
let priorsSeq = 0
let priorsInFlight: { key: string; request: Promise<RolePriors> } | null = null
let priorsRetryKey = ''
let priorsRetryAt = 0
const PRIORS_RETRY_DELAY_MS = 3000

function currentPriorsKey() {
  return `${effectiveSource.value}|${region.value}|${tier.value}|${opggVersion.value ?? 'latest'}`
}

async function ensurePriors(forceRetry = false) {
  if (!['opgg', 'lolps'].includes(effectiveSource.value ?? '') || !opggVersion.value) return
  const key = currentPriorsKey()
  if (!forceRetry && priors.value && priorsKey === key && Date.now() - priorsLoadedAt < 10 * 60_000)
    return
  // champ-select session 会随计时器频繁推送；同口径请求必须复用，不能每秒把前一次作废。
  if (priorsInFlight?.key === key) return
  if (!forceRetry && priorsRetryKey === key && Date.now() < priorsRetryAt) return
  const seq = ++priorsSeq
  // 新口径到达前不允许继续用旧版本/旧地区的分路先验猜对手。同口径只是到期重取时沿用旧值：
  // 中途清空会让对位候选消失再出现，通用构筑与对位构筑各被自动重写一次。
  if (priorsKey !== key) {
    priors.value = null
    priorsKey = ''
  }
  const request =
    effectiveSource.value === 'lolps'
      ? championData
          .loadOverview({
            source: 'lolps',
            mode: 'ranked',
            region: region.value,
            tier: tier.value,
            patch: opggVersion.value,
            position: 'all'
          })
          .then((result) => {
            if (result.status !== 'success') throw new Error('LOL.PS role statistics unavailable')
            const loaded: RolePriors = {}
            for (const row of result.data.sections.champions) {
              if (!(LANES as readonly string[]).includes(row.position)) continue
              const roles = (loaded[row.championId] ??= {})
              roles[row.position as LaneName] = row.performance.games ?? 0
            }
            for (const roles of Object.values(loaded)) {
              const total = Object.values(roles).reduce((sum, count) => sum + (count ?? 0), 0)
              if (total > 0) for (const lane of LANES) roles[lane] = (roles[lane] ?? 0) / total
            }
            return loaded
          })
      : ipc.call<RolePriors>(
          CHAMPION_DATA_MAIN_NAMESPACE,
          'counterIntel/rolePriors',
          region.value,
          tier.value,
          opggVersion.value,
          forceRetry
        )
  priorsInFlight = { key, request }
  try {
    const loaded = await request
    if (seq !== priorsSeq || key !== currentPriorsKey()) return
    priors.value = loaded
    priorsKey = key
    priorsLoadedAt = Date.now()
    priorsRetryKey = ''
    priorsRetryAt = 0
  } catch {
    if (seq === priorsSeq && key === currentPriorsKey()) {
      priors.value = null
      priorsKey = ''
      priorsRetryKey = key
      priorsRetryAt = Date.now() + PRIORS_RETRY_DELAY_MS
    }
  } finally {
    if (priorsInFlight?.request === request) priorsInFlight = null
  }
}

const autoResolution = computed(() => {
  if (!effectiveLane.value || enemyChampionIds.value.length === 0) return null
  const assignedOpponent = resolveAssignedLaneOpponent(pickedTheirTeam.value, effectiveLane.value)
  if (assignedOpponent) {
    return { championId: assignedOpponent, probability: 1, exactPosition: true }
  }
  if (!priors.value) return null
  const inputs = enemyChampionIds.value.map((id) => ({
    championId: id,
    roleRates: priors.value?.[id] ?? {}
  }))
  return { ...resolveLaneOpponent(inputs, effectiveLane.value), exactPosition: false }
})

const targetResolution = computed(() =>
  resolveScopedMatchupTarget({
    currentSession: observedMatchupSession.value,
    manualTarget:
      manualTarget.value > 0 && manualTargetOwner.value
        ? { championId: manualTarget.value, owner: manualTargetOwner.value }
        : null,
    enemyChampionIds: enemyChampionIds.value,
    automaticResolution: autoResolution.value
  })
)

const resolvedTargetId = computed<number | null>(() => targetResolution.value?.championId ?? null)

publishDraftObservation(
  computed(() => ({
    key: observedMatchupSessionKey.value,
    lane: effectiveLane.value,
    target: targetResolution.value,
    priors: priors.value
  }))
)

const draftPreviewOnly = computed(() => {
  const target = targetResolution.value
  return (
    String(lcs.gameflow.phase) === 'ChampSelect' &&
    target?.source === 'automatic' &&
    (target.probability ?? 0) < MATCHUP_AUTO_APPLY_MIN_PROBABILITY
  )
})

const statusText = computed(() => {
  const resolution = targetResolution.value
  if (!resolution) return ''
  if (resolution.source === 'manual') {
    return `手动指定：${championName(resolution.championId)}`
  }
  if (autoResolution.value?.exactPosition) {
    return `自动判定：${championName(resolution.championId)}（客户端分路）`
  }
  const percent = (resolution.probability ?? 0) * 100
  const tendency = percent < 1 ? '<1' : String(Math.round(percent))
  return `${draftPreviewOnly.value ? '初步推测' : '推测对位'}：${championName(resolution.championId)}（分路倾向 ${tendency}%，非实测准确率）`
})

const placeholderText = computed(() => {
  if (effectiveSource.value && effectiveSource.value !== 'opgg')
    return '当前数据源未提供此处的单杀率与对位出装；下方显示所选数据源的通用构筑。'
  if (!effectiveLane.value) return '未获取到你的分路，请在上方选择'
  if (enemyChampionIds.value.length === 0) return '等待对面选择英雄…'
  if (!priors.value) return '正在获取分路数据，完成后自动推测；暂不可用时会自动重试'
  return '暂无可用对位数据，可在上方手动指定'
})

// ===== [lolps] 对位数据整窗替换 =====
// 识别到对位后拉取官方形状 overlay 写入共享状态；OpggView 就近 provide 覆盖 champion，
// 原界面所有区块（符文/召唤师/技能/出装）与"应用"按钮自动切换为对位版数据。
const {
  matchupOverlay,
  matchupOverlayIdentity,
  matchupRefreshGeneration,
  resolveMatchupLoadoutSource,
  setMatchupOverlay
} = useMatchupOverlay()
// [lolps] 默认折叠为一行摘要，不遮挡下方符文/出装区块
const expanded = ref(false)

const matchupOn = ref(true)
/**
 * [lolps] 所选人群的对位数据不够（样本不足，或通过了校验但六项不全）时，是否让主进程按固定阶梯
 * 改用别的人群。默认开；关掉后请求里不带 widen，与没有这项功能时完全一样。设置存在 champion-data
 * （与大区、段位在一起），经主进程写入后同步回来。
 */
const widenOn = computed(() => championDataStore.settings.widenMatchupPopulation !== false)
function setWidenOn(enabled: boolean) {
  void championData.setWidenMatchupPopulation(enabled)
}
const matchupStatus = ref('')
/**
 * 上个补丁的构筑对客户端当前资料的核对结论（null：数据就在所选补丁上，不用核对）。没通过核对的
 * 构筑只展示、不交给自动配置。资料晚到时先提示等待，查不到编号或确认不适用时再给具体原因。
 */
const matchupIdCheck = ref<LoadoutIdCheck | null>(null)
const currentMap = computed(() => {
  const flow = lcs.gameflow.session
  if (!flow?.map) return undefined
  const gameId = flow.gameData?.gameId
  if (isCurrentMatchupGameData(observedMatchupSession.value, gameId)) return flow.map
  // [lolps] 选人期间 gameflow 的 gameData.gameId 说明不了这是哪一局：客户端要到对局开始才写入本局
  // 编号，在那之前它是 0（客户端启动后的第一局）或上一局的编号（2026-12-28 客户端日志实测，连续
  // 11 局如此）。地图则在进入房间时就按当前队列换好了。所以选人中不看这个编号，只认「正在选人、
  // 队列与选人一致、召唤师峡谷」；队列对不上时才当作别的对局，不接收它的地图。
  const queue = flow.gameData?.queue
  if (
    lcs.gameflow.phase === 'ChampSelect' &&
    flow.phase === 'ChampSelect' &&
    queue?.id > 0 &&
    queue.id === session.value?.queueId &&
    queue.gameMode === 'CLASSIC' &&
    queue.mapId === 11
  )
    return flow.map
  return undefined
})
const clientRules = computed<MatchupClientRules>(() => ({
  seat: assignedLane.value,
  summonerLevel: lcs.summoner.me?.summonerLevel,
  map: currentMap.value,
  runesDisabled: currentMap.value?.properties?.suppressRunesMasteriesPerks === true
}))
const matchupIdsUnverified = computed(() => {
  const check = matchupIdCheck.value
  return check !== null && check !== 'pending' && check !== 'known'
})
const patchComparison = ref<MatchupPatchComparison>()

/** 只展示当前客户端能命名的完整组合，不用不明编号猜名字。 */
function matchupChoiceName({ section, ids }: MatchupChoiceChange) {
  const data = lcs.gameData
  const names =
    section === 'runes'
      ? [data.perks[ids[0]]?.name, data.perkstyles.styles[ids[1]]?.name]
      : ids.map((id) =>
          section === 'summoner_spells' ? data.summonerSpells[id]?.name : data.items[id]?.name
        )
  return names.every(Boolean) ? names.join(section === 'core_items' ? ' → ' : ' + ') : ''
}

const displayMatchupStatus = computed(() => {
  const fallback = matchupOverlay.value && !hasCompleteMatchupLoadout(matchupOverlay.value)
  return `${matchupStatus.value}${fallback ? ' · 自动配置暂用通用构筑' : ''}`
})

/** 区块键 → 中文标签（诊断行用） */
const SECTION_LABELS: Record<string, string> = {
  runes: '符文',
  summoner_spells: '召唤师',
  skill_masteries: '技能加点',
  starter_items: '出门装',
  boots: '鞋',
  core_items: '核心装',
  last_items: '后续装备汇总'
}
const ALL_SECTIONS = [
  'summoner_spells',
  'runes',
  'skill_masteries',
  'starter_items',
  'boots',
  'core_items',
  'last_items'
]
/** 本次对位实际替换成功的区块（含 Bz 并入项） */
const matchupSections = ref<string[]>([])
/**
 * 当前对位数据实际属于的人群；只在主进程改用了别的人群时有值（所选人群样本不足或数据不全，
 * 用了它自己的上个补丁或全球同段位的上个补丁）。为 null 就是筛选框里所选的人群。
 */
const matchupPopulation = ref<MatchupPopulation | null>(null)
/** 与 matchupPopulation 配套：所选人群自己的答复为什么没用上（标注里的两种说法）。 */
const matchupWidenReason = ref<MatchupWidenReason>('refused')
const missingSections = computed(() =>
  matchupSections.value.length ? ALL_SECTIONS.filter((k) => !matchupSections.value.includes(k)) : []
)
let matchupSeq = 0
let matchupTimer: ReturnType<typeof setTimeout> | null = null
let validateTimer: ReturnType<typeof setInterval> | null = null
let matchupLifecycle: MatchupLifecycleState = {
  current: null,
  lastKnown: null,
  generation: 0
}

const intel = ref<CounterIntelResult | null>(null)
const isLoading = ref(false)
const errorText = ref('')
let requestSeq = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null

/** [lolps] 选人期随候选更新；进入加载后保留本局身份，等待真实分路校验。 */
const matchupLock = ref<{
  owner: MatchupSessionIdentity
  myChampionId: number
  opponentChampionId: number
  lane: LaneName
  validated: boolean
} | null>(null)
const hasCurrentMatchupLock = computed(
  () =>
    !!matchupLock.value &&
    areSameMatchupSession(matchupLock.value.owner, observedMatchupSession.value)
)

type MatchupQuerySnapshot = Pick<
  MatchupOverlayIdentity,
  'region' | 'tier' | 'version' | 'mode' | 'source'
>

function currentMatchupQuery(): MatchupQuerySnapshot {
  return {
    region: String(region.value),
    tier: String(tier.value),
    version: opggVersion.value,
    mode: String(opggMode.value),
    source: String(effectiveSource.value ?? 'unknown')
  }
}

function sameLockedIdentity(
  left: Pick<MatchupOverlayIdentity, 'myChampionId' | 'opponentChampionId' | 'lane'>,
  right: Pick<MatchupOverlayIdentity, 'myChampionId' | 'opponentChampionId' | 'lane'>
) {
  return (
    left.myChampionId === right.myChampionId &&
    left.opponentChampionId === right.opponentChampionId &&
    left.lane === right.lane
  )
}

/** [lolps] Bz（欧服第一劫）攻略：我方为劫且对位命中其表时展示（自动跟随其表更新） */
const ZED_ID = 238
const bzRow = ref<BzMatchupRow | null>(null)
const bzSourceUnavailable = ref(false)
const bzRuneFilterStatus = ref<BzRuneFilterStatus>('not-requested')

/** 流水线内查询：仅劫生效；源故障单独标记，不中断 OP.GG 主链路。 */
async function fetchBzRow(
  me: number,
  opp: number,
  force = false
): Promise<{ row: BzMatchupRow | null; sourceUnavailable: boolean }> {
  if (me !== ZED_ID || !opp) return { row: null, sourceUnavailable: false }
  try {
    const res = await ipc.call<BzGuideResult>(
      CHAMPION_DATA_MAIN_NAMESPACE,
      'counterIntel/bzGuide',
      { opponentChampionId: opp, force }
    )
    return {
      row: res?.found ? res.row : null,
      sourceUnavailable:
        res?.reason === 'source-unavailable' ||
        !!res?.row?.imageReference ||
        res?.row?.stale === true ||
        res?.row?.imageLoadout?.status === 'unavailable'
    }
  } catch {
    return { row: null, sourceUnavailable: true }
  }
}

/** 视为"对局进行中"的阶段（含加载与断线重连）；只锁英雄身份，筛选仍可刷新。 */
/** LaneName ↔ LCU 位置串（键必须与 LANES 一致：top/jungle/middle/bottom/utility） */
const LANE_TO_LCU: Record<string, string> = {
  top: 'TOP',
  jungle: 'JUNGLE',
  middle: 'MIDDLE',
  bottom: 'BOTTOM',
  utility: 'UTILITY'
}

/**
 * [lolps] 对局内对位来源：选人结束后 champSelect.session 消失，
 * 改从 gameflow 的真实双方阵容推导「我的英雄 / 我的分路 / 同路敌人」，
 * 使得——即便选人期没开过 OP.GG 窗口——进游戏后打开也能拿到对位构筑。
 */
const inGameMatchup = computed<{
  me: number
  opp: number
  lane: LaneName
  validated: boolean
} | null>(() => {
  // gameData 在结算/大厅可能仍残留上一局；非进行中阶段绝不能让旧对位复活。
  if (!IN_GAME_PHASES.has(String(lcs.gameflow.phase))) return null
  const gd = (lcs.gameflow.session as any)?.gameData
  const myPuuid = lcs.summoner.me?.puuid
  if (!gd || !myPuuid) return null
  if (!isCurrentMatchupGameData(observedMatchupSession.value, gd.gameId)) return null
  const one: any[] = Array.isArray(gd.teamOne) ? gd.teamOne : []
  const two: any[] = Array.isArray(gd.teamTwo) ? gd.teamTwo : []
  const mine = one.some((x) => x?.puuid === myPuuid)
    ? one
    : two.some((x) => x?.puuid === myPuuid)
      ? two
      : null
  if (!mine) return null
  const enemy = mine === one ? two : one
  const meEntry = mine.find((x) => x?.puuid === myPuuid)
  const me = Number(meEntry?.championId ?? 0)
  const lane =
    LCU_TO_LANE[String(meEntry?.selectedPosition ?? '').toUpperCase()] ??
    opggPositionToMatchupLane(opggPosition.value)
  if (!me || !lane) return null
  const sameLane = enemy.filter(
    (x) => String(x?.selectedPosition ?? '').toUpperCase() === LANE_TO_LCU[lane]
  )
  if (sameLane.length === 1) {
    const opp = Number(sameLane[0]?.championId ?? 0)
    if (opp > 0 && opp !== me) return { me, opp, lane, validated: true }
  }

  // 真实位置尚未填好时仍可按本局敌方阵容 + 当前口径分路先验推测；稍后轮询会精确纠正。
  if (!priors.value) return null
  const enemyIds = enemy
    .map((x) => Number(x?.championId ?? 0))
    .filter((id) => Number.isInteger(id) && id > 0 && id !== me)
  if (!enemyIds.length) return null
  const inferred = resolveLaneOpponent(
    [...new Set(enemyIds)].map((id) => ({ championId: id, roleRates: priors.value?.[id] ?? {} })),
    lane
  )
  return inferred.championId && inferred.probability >= MATCHUP_AUTO_APPLY_MIN_PROBABILITY
    ? { me, opp: inferred.championId, lane, validated: false }
    : null
})
const inGameMatchupKey = computed(() => {
  const matchup = inGameMatchup.value
  return matchup
    ? `${matchup.me}|${matchup.opp}|${matchup.lane}|${matchup.validated ? 'verified' : 'inferred'}`
    : ''
})

const summaryText = computed(() => {
  if (bzRow.value?.imageReference)
    return `Bz 记录已自动展示 vs ${bzRow.value.champion} · ${bzRow.value.refreshing ? '在线同步中' : '等待自动重试'}`
  if (bzRow.value && !bzRow.value.stale) {
    return `Bz 推荐已就绪 vs ${bzRow.value.champion}${displayMatchupStatus.value ? ` · ${displayMatchupStatus.value}` : ''}`
  }
  if (displayMatchupStatus.value) return displayMatchupStatus.value
  if (resolvedTargetId.value && statusText.value) return statusText.value
  return '等待对位确认'
})

// [lolps] 折叠时标题行的短状态（规则见 collapsed-brief.ts）；这里只把已有的判定结果交过去。
const COLLAPSED_BUILD_TONES: Record<CollapsedBuildTone, string> = {
  good: 'bg-emerald-600/14 text-emerald-800 dark:bg-emerald-400/14 dark:text-emerald-300',
  warn: 'bg-amber-600/16 text-amber-900 dark:bg-amber-300/14 dark:text-amber-200',
  muted: 'bg-black/7 text-black/70 dark:bg-white/9 dark:text-white/72'
}
const collapsedBrief = computed(() => {
  const resolution = session.value ? targetResolution.value : null
  const overlay = matchupOverlay.value
  const meta = overlay ? matchupOverlayMeta.value : null
  return buildCollapsedBrief({
    summary: summaryText.value,
    opponent:
      resolution && resolvedTargetId.value
        ? {
            name: championName(resolution.championId),
            source:
              resolution.source === 'manual'
                ? 'manual'
                : autoResolution.value?.exactPosition
                  ? 'exact'
                  : 'estimate',
            percent: (resolution.probability ?? 0) * 100,
            preview: draftPreviewOnly.value
          }
        : null,
    bz: bzRow.value?.imageReference ? 'record' : bzRow.value && !bzRow.value.stale ? 'ready' : null,
    build: !overlay ? 'none' : hasCompleteMatchupLoadout(overlay) ? 'complete' : 'incomplete',
    sections: { have: matchupSections.value.length, total: ALL_SECTIONS.length },
    stats: meta && meta.play > 0 ? { games: meta.play, wins: meta.win } : null,
    unchecked: matchupIdCheck.value !== null && matchupIdCheck.value !== 'known',
    status: matchupStatus.value
  })
})
/** 折叠时鼠标悬停在标题行上看到的整段：被短状态替下来的原话，一句不少。 */
const collapsedDetail = computed(() =>
  [
    summaryText.value,
    session.value ? statusText.value : '',
    session.value ? `敌方已选 ${enemyChampionIds.value.length}/5` : ''
  ]
    .filter(Boolean)
    .join('\n')
)

function stopMatchupTimer() {
  if (matchupTimer) {
    clearTimeout(matchupTimer)
    matchupTimer = null
  }
}

/** 只撤下数据快照；筛选刷新/临时失败时保留已校验的英雄与对手锁。 */
function clearMatchupOverlay(status = '') {
  bzRow.value = null
  bzSourceUnavailable.value = false
  bzRuneFilterStatus.value = 'not-requested'
  matchupSections.value = []
  matchupPopulation.value = null
  matchupIdCheck.value = null
  patchComparison.value = undefined
  setMatchupLoadoutPending(false)
  setMatchupOverlay(null)
  syncAutomaticLoadout()
  matchupStatus.value = status
}

/** 仅在身份真正失效（对局结束、卸载或真实阵容不符）时调用。 */
function resetMatchupState(status = '') {
  matchupLock.value = null
  clearMatchupOverlay(status)
}

function resetScopedMatchupState(status = '') {
  stopMatchupTimer()
  stopValidateLoop()
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (hoverNoticeTimer) {
    clearTimeout(hoverNoticeTimer)
    hoverNoticeTimer = null
  }
  matchupSeq++
  requestSeq++
  updateManualTarget(0)
  manualLane.value = ''
  hoverNotice.value = ''
  intel.value = null
  isLoading.value = false
  errorText.value = ''
  resetMatchupState(status)
}

// KeepAlive 下组件不会在两局之间卸载；以 session.id + gameId 同步切断上一局全部状态。
watch(
  observedMatchupSession,
  (next) => {
    const observed = observeMatchupSession(matchupLifecycle, next)
    matchupLifecycle = observed.state
    if (observed.startedNewSession) resetScopedMatchupState()
  },
  { immediate: true, flush: 'sync' }
)

async function loadMatchupForIdentity(
  me: number,
  opp: number,
  lane: LaneName,
  seq: number,
  options: {
    validated: boolean
    corrected?: boolean
    force?: boolean
    query: MatchupQuerySnapshot
    requestToken: MatchupRequestToken
  }
): Promise<boolean> {
  bzSourceUnavailable.value = false
  const [matchupOutcome, bzOutcome] = await Promise.all([
    options.query.source === 'opgg'
      ? ipc
          .call<MatchupBuildResult>(CHAMPION_DATA_MAIN_NAMESPACE, 'counterIntel/matchupBuild', {
            myChampionId: me,
            opponentChampionId: opp,
            position: lane,
            region: options.query.region,
            tier: options.query.tier,
            version: options.query.version,
            force: options.force,
            // 所选人群的对位数据不够时由主进程按固定阶梯改用别的人群，实际人群在下面标出来；
            // 开关关着就不带这一项，请求与没有这项功能时一模一样。
            ...(widenOn.value ? { widen: true } : {})
          })
          .then((result) => ({ result, error: null }))
          .catch((error: unknown) => ({ result: null, error }))
      : Promise.resolve({ result: null, error: null }),
    fetchBzRow(me, opp, options.force).then((outcome) => {
      if (seq === matchupSeq && isCurrentMatchupRequest(options.requestToken, matchupLifecycle)) {
        bzRow.value = outcome.row
        bzSourceUnavailable.value = outcome.sourceUnavailable
      }
      return outcome
    })
  ])
  const identity: MatchupOverlayIdentity = {
    gameId: options.requestToken.owner.gameId!,
    myChampionId: me,
    opponentChampionId: opp,
    lane,
    ...options.query
  }
  const currentIdentity = resolveMatchupRequestIdentity()
  if (
    seq !== matchupSeq ||
    !isCurrentMatchupRequest(options.requestToken, matchupLifecycle) ||
    !matchupOn.value ||
    currentIdentity.me !== me ||
    currentIdentity.opp !== opp ||
    currentIdentity.lane !== lane ||
    !matchesMatchupOverlayIdentity(me, identity, {
      gameId: observedMatchupSession.value?.gameId ?? null,
      opponentChampionId: currentIdentity.opp,
      lane: opggPositionToMatchupLane(opggPosition.value),
      ...currentMatchupQuery()
    })
  ) {
    return false
  }

  const rawResult = matchupOutcome.result
  const identityMatchesRequest =
    !!rawResult &&
    rawResult.myChampionId === me &&
    rawResult.opponentChampionId === opp &&
    rawResult.position === lane &&
    rawResult.region === options.query.region &&
    String(rawResult.tier) === options.query.tier &&
    rawResult.version === options.query.version
  // 身份一致但样本没通过主进程校验（targetVerified=false）是“该对位样本不足”，不是请求失败；
  // 这种结果同样不产生 overlay，不会被展示或写入。
  const result = identityMatchesRequest && rawResult.targetVerified ? rawResult : null
  const resultError =
    matchupOutcome.error ??
    (rawResult && !identityMatchesRequest ? new Error('OP.GG 对位响应身份校验未通过') : null)
  const bz = bzOutcome.row
  setMatchupLoadoutPending(false)
  bzSourceUnavailable.value = bzOutcome.sourceUnavailable
  bzRow.value = bz
  const merged = mergeBzIntoOverlay(result?.overlay ?? null, bz)
  bzRuneFilterStatus.value = merged.runeFilterStatus
  matchupSections.value = [...new Set([...(result?.parsedSections ?? []), ...merged.sections])]

  if (merged.overlay) {
    // 主进程改用了别的人群时，这份结果的胜率、场次和每个区块都属于那个人群。
    const population = result?.overlay ? (result.population ?? null) : null
    const sampleText =
      result?.meta && result.meta.play > 0
        ? `${result.meta.play} 场 · 胜率 ${((result.meta.win / result.meta.play) * 100).toFixed(1)}%`
        : ''
    // 不挨着人群标注的状态文字（overlay 的 label）把人群写在数字前面；本面板的状态行旁边就是
    // 那行黄字标注，不再重复，免得场次和胜率被挤出窗口宽度（见下面的 opggText）。
    const labelText = [
      population ? formatMatchupPopulation(t, population, options.query.version) : '',
      sampleText
    ]
      .filter(Boolean)
      .join(' · ')
    // 取自上个补丁的构筑，复用客户端当前资料核对可用性。资料之后到了会再核对（不重新请求）。
    const idCheck = setMatchupOverlay(
      {
        ...merged.overlay,
        __matchupPreviewOnly: draftPreviewOnly.value
      },
      labelText,
      identity,
      result?.meta ? { ...result.meta, sourceVersion: result.sourceVersion } : null,
      resolveMatchupLoadoutSource(!!result?.overlay, !!bz && (!bz.stale || !!bz.imageReference)) ??
        'OP.GG',
      population,
      { catalogue: lcs.gameData, rules: clientRules.value }
    )
    matchupPopulation.value = population
    matchupWidenReason.value = (population && result?.widenedBecause) || 'refused'
    matchupIdCheck.value = idCheck
    // Bz 置顶或筛选过的内容不是 OP.GG 原始首选，不对它显示跨版本比较。
    const comparison = result?.patchComparison
    const overrides = new Set<string>(merged.sections)
    patchComparison.value =
      comparison && population
        ? {
            version: comparison.version,
            same: comparison.same.filter((section) => !overrides.has(section)),
            changed: comparison.changed.filter(({ section }) => !overrides.has(section))
          }
        : undefined
    const previousLock = matchupLock.value
    matchupLock.value = {
      owner: { ...options.requestToken.owner },
      myChampionId: me,
      opponentChampionId: opp,
      lane,
      validated:
        options.validated ||
        (!!previousLock &&
          areSameMatchupSession(previousLock.owner, options.requestToken.owner) &&
          sameLockedIdentity(previousLock, identity) &&
          previousLock.validated)
    }
    if (IN_GAME_PHASES.has(String(lcs.gameflow.phase)) && !matchupLock.value.validated) {
      startValidateLoop()
    }
    syncAutomaticLoadout()

    const opponentText = championName(opp)
    const sectionText = `${matchupSections.value.length}/${ALL_SECTIONS.length} 项`
    const opggText =
      options.query.source !== 'opgg'
        ? '当前数据源无对位构筑'
        : result?.overlay
          ? `OP.GG${sampleText ? ` · ${sampleText}` : ''} · ${sectionText}`
          : resultError
            ? 'OP.GG 获取失败，已降级'
            : 'OP.GG 该对位样本不足'
    if (bz?.imageReference) {
      matchupStatus.value = `Bz 已核对记录已自动展示 vs ${opponentText} · ${bz.refreshing ? '后台同步中' : '等待自动重试'}`
    } else if (bz && !bz.stale) {
      const changedLabels = merged.sections.map((section) => SECTION_LABELS[section] ?? section)
      const bzAction = changedLabels.length
        ? `Bz 推荐已处理（${changedLabels.join('/')}）`
        : 'Bz 推荐与当前首选一致'
      const runeNotice =
        merged.runeFilterStatus === 'no-match'
          ? ' · 未找到同基石完整符文页，符文保留 OP.GG'
          : merged.runeFilterStatus === 'missing-runes'
            ? ' · 暂无可筛选的完整符文页'
            : ''
      matchupStatus.value = options.corrected
        ? `已按真实阵容修正对位 vs ${opponentText} · ${bzAction}（${opggText}）${runeNotice}`
        : `${bzAction} · 对位构筑 vs ${opponentText}（${opggText}）${runeNotice}`
    } else {
      const bzNotice = bzSourceUnavailable.value ? ' · BZ 数据源暂不可用' : ''
      const switchText =
        matchupSections.value.length === ALL_SECTIONS.length
          ? '已切换完整对位构筑'
          : `已切换部分对位构筑（${sectionText}）`
      matchupStatus.value = options.corrected
        ? `已按真实阵容修正对位 vs ${opponentText}（${opggText}）${bzNotice}`
        : `${switchText} vs ${opponentText}（${opggText}）${bzNotice}`
    }
    return true
  }

  if (!IN_GAME_PHASES.has(String(lcs.gameflow.phase))) matchupLock.value = null
  clearMatchupOverlay(
    options.query.source !== 'opgg'
      ? '当前数据源无对位构筑，显示通用构筑'
      : resultError
        ? `对位数据获取失败：${(resultError as any)?.message ?? resultError}`
        : bzSourceUnavailable.value
          ? '该对位暂无 OP.GG 样本，且 BZ 数据源暂不可用，显示通用构筑'
          : '该对位样本不足，显示通用构筑'
  )
  // 无可展示构筑时仍保留攻略文字；参考记录不能授权自动写入。
  bzRow.value = bz
  bzSourceUnavailable.value = bzOutcome.sourceUnavailable
  return false
}

function resolveMatchupRequestIdentity() {
  const inGame = IN_GAME_PHASES.has(String(lcs.gameflow.phase))
  const currentSession = matchupLifecycle.current
  const locked =
    inGame && matchupLock.value && areSameMatchupSession(matchupLock.value.owner, currentSession)
      ? matchupLock.value
      : null
  const fromGame = inGameMatchup.value
  return {
    // 真实 gameData 完整可用时优先于选人期推测锁；锁只用于阵容尚未到达的短暂窗口。
    me: fromGame?.me || locked?.myChampionId || myChampionId.value || 0,
    opp: fromGame?.opp || locked?.opponentChampionId || resolvedTargetId.value || 0,
    lane: fromGame?.lane || locked?.lane || effectiveLane.value || '',
    validated: fromGame?.validated ?? locked?.validated ?? false
  }
}

/**
 * 发不出对位请求的情形，refreshMatchupOverlay 与 scheduleMatchupOverlay 共用同一判断：
 * 不会有请求时，通用构筑的自动写入就不能被标成“等待对位结果”。
 */
function isMatchupRequestBlocked(
  me: number,
  opp: number,
  lane: string,
  gameId: number | null | undefined,
  query: MatchupQuerySnapshot
) {
  return (
    !matchupOn.value ||
    opggMode.value !== 'ranked' ||
    !effectiveSource.value ||
    !gameId ||
    !query.region ||
    !query.tier ||
    !me ||
    !opp ||
    !lane ||
    opggPositionToMatchupLane(opggPosition.value) !== lane ||
    me === opp
  )
}

async function refreshMatchupOverlay(force = false, acceptCachedUpdate = false) {
  const { me, opp, lane, validated } = resolveMatchupRequestIdentity()
  const requestToken = createMatchupRequestToken(matchupLifecycle)
  const query = currentMatchupQuery()
  const baseLane = opggPositionToMatchupLane(opggPosition.value)
  if (
    !requestToken ||
    !requestToken.owner.gameId ||
    isMatchupRequestBlocked(me, opp, lane, requestToken.owner.gameId, query)
  ) {
    matchupSeq++
    const status = !matchupOn.value
      ? '对位替换已关闭，显示通用构筑'
      : opggMode.value !== 'ranked'
        ? '当前模式无对位数据，显示通用构筑'
        : !effectiveSource.value
          ? '等待基础数据筛选就绪…'
          : lane && baseLane !== lane
            ? '英雄详情分路与真实对位分路不一致，显示通用构筑'
            : ''
    if (
      IN_GAME_PHASES.has(String(lcs.gameflow.phase)) &&
      matchupLock.value &&
      areSameMatchupSession(matchupLock.value.owner, matchupLifecycle.current)
    ) {
      clearMatchupOverlay(status)
    } else {
      resetMatchupState(status)
    }
    return
  }

  const matchupLane = lane as LaneName
  const expectedIdentity: MatchupOverlayIdentity = {
    gameId: requestToken.owner.gameId,
    myChampionId: me,
    opponentChampionId: opp,
    lane: matchupLane,
    ...query
  }
  if (
    !force &&
    !acceptCachedUpdate &&
    matchesMatchupOverlayIdentity(me, matchupOverlayIdentity.value, expectedIdentity)
  ) {
    setMatchupLoadoutPending(false)
    return
  }

  const seq = ++matchupSeq
  await loadMatchupForIdentity(me, opp, matchupLane, seq, {
    validated,
    force,
    query,
    requestToken
  })
}

function scheduleMatchupOverlay(force = false) {
  stopMatchupTimer()

  if (!matchupOn.value) {
    matchupSeq++
    if (IN_GAME_PHASES.has(String(lcs.gameflow.phase)) && matchupLock.value) {
      clearMatchupOverlay('对位替换已关闭，显示通用构筑')
    } else {
      resetMatchupState('对位替换已关闭，显示通用构筑')
    }
    return
  }

  const { me, opp, lane } = resolveMatchupRequestIdentity()
  const requestToken = createMatchupRequestToken(matchupLifecycle)
  const query = currentMatchupQuery()
  const baseLane = opggPositionToMatchupLane(opggPosition.value)
  if (
    !force &&
    me &&
    opp &&
    lane &&
    requestToken?.owner.gameId &&
    baseLane === lane &&
    matchesMatchupOverlayIdentity(me, matchupOverlayIdentity.value, {
      gameId: requestToken.owner.gameId,
      opponentChampionId: opp,
      lane: baseLane,
      ...query
    })
  ) {
    return
  }

  // 依赖一变化就立刻让旧请求失效并撤下旧 overlay，不能在 500ms 防抖期间继续展示/应用。
  matchupSeq++
  if (!IN_GAME_PHASES.has(String(lcs.gameflow.phase))) matchupLock.value = null
  if (isMatchupRequestBlocked(me, opp, lane, requestToken?.owner.gameId, query)) {
    // 发不出对位请求（大乱斗/无限火力等模式、没有可信对手、分路不符）：立刻给出原因并结束。
    // 这里若仍让通用构筑“等待对位”，那些模式里就不会再有任何自动写入。
    void refreshMatchupOverlay(force)
    return
  }
  clearMatchupOverlay('正在获取对位构筑…')
  // 低于自动写入门槛的候选只供预览，通用构筑不必等它；达到门槛或手动指定时才暂缓，
  // 以免先写通用、紧接着又写对位。
  setMatchupLoadoutPending(!draftPreviewOnly.value)
  if (force) {
    void refreshMatchupOverlay(true)
    return
  }
  matchupTimer = setTimeout(() => {
    matchupTimer = null
    void refreshMatchupOverlay()
  }, 500)
}

watch(
  [
    () => myChampionId.value,
    resolvedTargetId,
    effectiveLane,
    () => region.value,
    () => tier.value,
    () => opggMode.value,
    () => opggPosition.value,
    () => opggVersion.value,
    () => effectiveSource.value,
    matchupOn,
    observedMatchupSessionKey,
    inGameMatchupKey
  ],
  () => scheduleMatchupOverlay(),
  { immediate: true }
)

// 同一候选也可能随其余选择变得更明确或更摇摆；不重取网络数据即可更新自动配置资格。
watch(
  draftPreviewOnly,
  (previewOnly) => {
    const { me, opp, lane } = resolveMatchupRequestIdentity()
    if (
      String(lcs.gameflow.phase) !== 'ChampSelect' ||
      !matchesMatchupOverlayIdentity(me, matchupOverlayIdentity.value, {
        gameId: observedMatchupSession.value?.gameId ?? null,
        opponentChampionId: opp,
        lane,
        ...currentMatchupQuery()
      })
    )
      return
    setMatchupOverlayPreviewOnly(previewOnly)
    syncAutomaticLoadout()
  },
  { flush: 'sync' }
)

// 原版顶部刷新成功后也强制刷新克制表与对位数据，不能只更新通用英雄详情。
watch(matchupRefreshGeneration, () => refreshAll())

// [lolps] 改了「对位数据不够时改用别的人群」的开关：同一组对位按新的设置再问一次（不强制刷新，
// 主进程记着的答复照用），屏幕上和自动配置用的随即换成新设置下的那一份。
watch(widenOn, () => {
  void refreshMatchupOverlay(false, true)
})

// [lolps] 客户端的装备、符文、召唤师技能资料变了（比对位答复晚到，或重新同步）：屏幕上若是一份
// 上个补丁的构筑，对着新的资料再核对一次编号，不发任何请求。结论变了（最常见的是「还没到」变成
// 「都查得到」）才让自动配置重新看一眼，同一套构筑因此只会写一次。
watch(
  () => [
    lcs.gameData.items,
    lcs.gameData.perks,
    lcs.gameData.perkstyles,
    lcs.gameData.summonerSpells,
    clientRules.value
  ],
  () => {
    const before = matchupOverlay.value
    const check = recheckMatchupOverlayIds(lcs.gameData, clientRules.value)
    if (check === null) return
    matchupIdCheck.value = check
    if (matchupOverlay.value !== before) syncAutomaticLoadout()
  }
)

// 窗口没有展示给用户时不做下面两种后台刷新（窗口关闭了后台节流，隐藏时
// document.visibilityState 仍是 visible，所以看窗口管理器的状态）；错过的在重新展示时各补一次。
let bzUpdateMissed = false
let freshnessCheckMissed = false

function refreshVisibleBz() {
  if (!windowShown.value) {
    bzUpdateMissed = true
    return
  }
  if (observedMatchupSession.value && resolveMatchupRequestIdentity().me === ZED_ID) {
    void refreshMatchupOverlay(false, true)
  }
}
ipc.onEventVue(CHAMPION_DATA_MAIN_NAMESPACE, 'bz-guide-updated', refreshVisibleBz)

/** Keep an open page current in a match context. Returns whether the matchup was re-requested. */
function checkFreshness() {
  if (!observedMatchupSession.value || isLoading.value) return false
  const bzExpired = bzRow.value?.fetchedAt && Date.now() - bzRow.value.fetchedAt >= 10 * 60_000
  const intelExpired = intel.value && Date.now() - Date.parse(intel.value.updatedAt) >= 8 * 60_000
  if (intelExpired || errorText.value) {
    void ensurePriors(true)
    refresh(true, true)
  } else void ensurePriors()
  if (!bzExpired && !intelExpired && !bzSourceUnavailable.value) return false
  void refreshMatchupOverlay(false, true)
  return true
}

const freshnessTimer = setInterval(() => {
  if (windowShown.value) checkFreshness()
  else freshnessCheckMissed = true
}, 60_000)

watch(windowShown, (shown) => {
  if (!shown) return
  const checkMissed = freshnessCheckMissed
  const bzMissed = bzUpdateMissed
  freshnessCheckMissed = false
  bzUpdateMissed = false
  // 时效检查若已重取对位（连同 Bz），错过的 Bz 更新事件不必再单独补。
  if (checkMissed && checkFreshness()) return
  if (bzMissed) refreshVisibleBz()
})

/** 进入加载/对局后：用真实双方阵容校验选人期的对位推测，必要时精确重定或诚实回退 */
async function validateMatchupAgainstRealTeams() {
  if (!matchupOn.value) return
  const lock = matchupLock.value
  const requestToken = createMatchupRequestToken(matchupLifecycle)
  if (!lock) return
  if (!requestToken || !areSameMatchupSession(lock.owner, requestToken.owner)) {
    resetMatchupState()
    return
  }
  if (lock.validated) return
  const gd = (lcs.gameflow.session as any)?.gameData
  // GameStart 时 gameData 可能仍是上一局；此时等待本局数据，不能误删当前局正确锁。
  if (!isCurrentMatchupGameData(requestToken.owner, gd?.gameId)) return
  const one: any[] = gd?.teamOne ?? []
  const two: any[] = gd?.teamTwo ?? []
  if (!one.length && !two.length) return // 阵容尚未就绪，等下一次相位变化再试
  // 用本人 puuid 认队伍（与 inGameMatchup 一致）：双方可以选到同一英雄的模式里，
  // 按英雄 id 找会把自己的队伍当成敌方。
  const myPuuid = lcs.summoner.me?.puuid
  const inTeam = (t: any[]) => !!myPuuid && t.some((x) => x?.puuid === myPuuid)
  const enemyTeam = inTeam(one) ? two : inTeam(two) ? one : null
  if (!enemyTeam || !enemyTeam.length) return
  const validation = resolveRealMatchupValidation(enemyTeam, lock.lane, lock.opponentChampionId)
  if (validation.status === 'confirmed') {
    lock.validated = true
    matchupStatus.value = `已确认真实对位 vs ${championName(lock.opponentChampionId)}，对位构筑锁定至对局结束`
    return
  }
  if (validation.status === 'waiting') {
    matchupStatus.value = `本局推测对位 vs ${championName(lock.opponentChampionId)}，等待客户端真实分路确认`
    return
  }

  if (validation.status === 'corrected' && validation.opponentChampionId) {
    const newOpp = validation.opponentChampionId
    const seq = ++matchupSeq
    // 已证明旧推测不对时必须先撤下，不能让网络窗口内的旧对手数据继续显示/可应用。
    clearMatchupOverlay(`正在按真实阵容修正对位 vs ${championName(newOpp)}…`)
    setMatchupLoadoutPending(true)
    const corrected = await loadMatchupForIdentity(lock.myChampionId, newOpp, lock.lane, seq, {
      validated: true,
      corrected: true,
      query: currentMatchupQuery(),
      requestToken
    })
    const disposition = resolveMatchupCorrectionDisposition({
      requestSequence: seq,
      currentSequence: matchupSeq,
      applied: corrected
    })
    if (disposition === 'superseded' || disposition === 'applied') return
    stopValidateLoop()
    resetMatchupState(`已确认真实对位 vs ${championName(newOpp)}，但暂无可用对位构筑，显示通用构筑`)
  }
}

/**
 * 校验轮询：相位刚跳进加载时客户端的真实阵容常未填充（英雄 id 暂为 0），
 * 一次性尝试会永远错过——改为每 3 秒重试，直到校验完成 / 锁失效 / 超时约 2 分钟。
 */
function stopValidateLoop() {
  if (validateTimer) {
    clearInterval(validateTimer)
    validateTimer = null
  }
}

function startValidateLoop() {
  stopValidateLoop()
  if (!matchupOn.value) return
  let tries = 0
  validateTimer = setInterval(() => {
    tries++
    const lock = matchupLock.value
    if (
      !matchupOn.value ||
      !lock ||
      !areSameMatchupSession(lock.owner, matchupLifecycle.current) ||
      lock.validated ||
      tries > 40 ||
      !IN_GAME_PHASES.has(String(lcs.gameflow.phase))
    ) {
      stopValidateLoop()
      return
    }
    void validateMatchupAgainstRealTeams()
  }, 3000)
  void validateMatchupAgainstRealTeams()
}

watch(matchupOn, (enabled) => {
  if (!enabled) {
    stopValidateLoop()
  } else if (IN_GAME_PHASES.has(String(lcs.gameflow.phase))) {
    startValidateLoop()
  }
})

watch(
  () => lcs.gameflow.phase,
  (p, previous) => {
    const phase = String(p)
    if (IN_GAME_PHASES.has(phase)) {
      void ensurePriors()
      startValidateLoop()
    } else if (phase === 'ChampSelect') {
      stopValidateLoop()
      if (previous !== undefined && previous !== null && String(previous) !== 'ChampSelect') {
        resetScopedMatchupState()
        scheduleMatchupOverlay()
      }
      void ensurePriors()
    } else {
      // Lobby/排队/秒退/错误结束都属于非活跃对局，不能只赌一定收到 EndOfGame/None。
      resetScopedMatchupState()
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  clearInterval(freshnessTimer)
  resetScopedMatchupState()
})

async function fetchIntel(seq: number, force = false) {
  const targetId = resolvedTargetId.value
  const lane = effectiveLane.value
  const query = {
    region: String(region.value),
    tier: String(tier.value),
    version: opggVersion.value
  }
  // 克制表默认折叠，折叠时界面上没有任何地方用到它（一次请求最多要抓 16 个网页）：展开才取。
  if (
    !expanded.value ||
    !targetId ||
    !lane ||
    opggMode.value !== 'ranked' ||
    effectiveSource.value !== 'opgg'
  ) {
    intel.value = null
    return
  }
  isLoading.value = true
  errorText.value = ''
  try {
    await ensurePriors()
    if (seq !== requestSeq) return
    const result = await ipc.call<CounterIntelResult>(
      CHAMPION_DATA_MAIN_NAMESPACE,
      'counterIntel/get',
      {
        championId: targetId,
        position: lane,
        region: query.region,
        tier: query.tier,
        version: query.version,
        force
      }
    )
    const resultMatchesRequest =
      result.championId === targetId &&
      result.position === lane &&
      result.region === query.region &&
      String(result.tier) === query.tier &&
      result.version === query.version
    if (seq === requestSeq && resultMatchesRequest) {
      intel.value = result
    } else if (seq === requestSeq) {
      intel.value = null
      errorText.value = '获取失败：OP.GG 克制表响应口径不匹配'
    }
  } catch (error: any) {
    if (seq === requestSeq) {
      intel.value = null
      errorText.value = `获取失败：${error?.message ?? error}`
    }
  } finally {
    if (seq === requestSeq) {
      isLoading.value = false
    }
  }
}

function refresh(immediate = false, force = false) {
  const seq = ++requestSeq
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  // 依赖变化后立即撤下旧表，不能在防抖/网络期间继续展示上一个补丁的数据。
  intel.value = null
  errorText.value = ''
  isLoading.value = false
  if (immediate) {
    void fetchIntel(seq, force)
  } else {
    debounceTimer = setTimeout(() => void fetchIntel(seq), 400)
  }
}

function refreshAll() {
  void ensurePriors(true)
  refresh(true, true)
  scheduleMatchupOverlay(true)
}

watch(
  [
    observedMatchupSessionKey,
    resolvedTargetId,
    effectiveLane,
    () => region.value,
    () => tier.value,
    () => opggVersion.value,
    () => opggMode.value,
    () => effectiveSource.value
  ],
  () => refresh()
)
// 展开时若还没有克制表（折叠期间不请求），立即取一次。
watch(expanded, (open) => {
  if (open && !intel.value) refresh(true)
})
watch(
  [() => region.value, () => tier.value, () => opggVersion.value, () => effectiveSource.value],
  () => {
    // 每次加载数据 effectiveSource 都会先变成 null 再回到原值。口径没变就沿用已有先验，
    // 否则一次刷新就让对位候选消失再出现，通用构筑与对位构筑各被自动重写一次。
    if (!effectiveSource.value || (priors.value && priorsKey === currentPriorsKey())) return
    priorsSeq++
    priors.value = null
    priorsKey = ''
    priorsRetryKey = ''
    priorsRetryAt = 0
    if (observedMatchupSession.value) void ensurePriors()
  },
  { flush: 'sync' }
)
watch(session, (s) => {
  if (s) {
    void ensurePriors()
  } else {
    requestSeq++
    intel.value = null
    errorText.value = ''
  }
})
if (observedMatchupSession.value) {
  void ensurePriors()
  refresh()
}

const winRateRows = computed(() => {
  if (!intel.value) return []
  return [...intel.value.rows].sort((a, b) => b.myWinRate - a.myWinRate)
})

const laneKillRows = computed(() => {
  if (!intel.value) return []
  return [...intel.value.rows]
    .filter((row) => row.laneKillRate !== null)
    .sort((a, b) => (b.laneKillRate ?? 0) - (a.laneKillRate ?? 0))
})

function formatPercent(value: number) {
  return `${(value * 100).toFixed(1)}%`
}
</script>
