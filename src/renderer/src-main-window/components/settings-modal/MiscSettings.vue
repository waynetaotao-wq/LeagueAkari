<template>
  <NScrollbar class="h-full">
    <div class="flex flex-col gap-6">
      <SettingsSection
        setting-id="misc.respawn-timer"
        :title="t('settings.misc.respawnTimer.title')"
      >
        <SettingsRow
          setting-id="misc.respawn-timer.enabled"
          :label="t('settings.misc.respawnTimer.enabled.label')"
          :label-description="t('settings.misc.respawnTimer.enabled.description')"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="rts.settings.enabled"
            @update:value="(val) => rt.setEnabled(val)"
          />
        </SettingsRow>
      </SettingsSection>
      <!-- [lolps] 复活自动切回游戏 -->
      <SettingsSection setting-id="misc.game-refocus" title="复活自动切回游戏">
        <SettingsRow
          setting-id="misc.game-refocus.enabled"
          label="阵亡后切到别的窗口的，复活前 2 秒自动切回游戏"
          :label-description="
            grs.state.supported
              ? '只做窗口切换（等价于 Alt+Tab），不模拟任何按键；人已在游戏里时不会有任何动作，' +
                '活着时就已经切到别处的（比如回消息）这次阵亡也不打扰。' +
                '判断“是否在游戏里”需要以管理员身份运行，否则每次复活都会执行一次无害的切换。' +
                (grs.state.lastTriggeredAt ? ' 本局已触发。' : '')
              : '当前系统不支持（仅 Windows）'
          "
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="grs.settings.enabled"
            :disabled="!grs.state.supported"
            @update:value="(val) => gr.setEnabled(val)"
          />
        </SettingsRow>
      </SettingsSection>
      <!-- [lolps] 对局时保持桌面干净 -->
      <SettingsSection setting-id="misc.desktop-focus" title="对局时保持桌面干净">
        <SettingsRow
          setting-id="misc.desktop-focus.hide-icons"
          label="游戏窗口在最前面时隐藏桌面图标"
          :label-description="
            dfs.state.supported
              ? '切到别的窗口、点任务栏或对局结束后立刻恢复。只是临时隐藏，不改 Windows 的设置；' +
                '你自己本来就隐藏了图标时不会动它。' +
                (dfs.state.helperUnavailable
                  ? ' 负责隐藏的小助手程序（akari-desktop-focus.exe）没能启动，可能被安全软件拦截或删除了，这个功能暂时不会生效。'
                  : '')
              : '当前系统不支持（仅 Windows）'
          "
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="dfs.settings.hideDesktopIcons"
            :disabled="!dfs.state.supported"
            @update:value="(val) => df.setHideDesktopIcons(val)"
          />
        </SettingsRow>
        <SettingsRow
          setting-id="misc.desktop-focus.black-backdrop"
          label="同时把游戏以外的区域盖成纯黑"
          label-description="适合窗口化、游戏没有铺满屏幕时使用：壁纸和其他窗口都会被盖住，任务栏和置顶窗口除外。黑色区域点了没有反应（防止误点切出游戏），切走请用 Alt+Tab、Win 键或任务栏。"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="dfs.settings.blackBackdrop"
            :disabled="!dfs.state.supported"
            @update:value="(val) => df.setBlackBackdrop(val)"
          />
        </SettingsRow>
        <SettingsRow
          setting-id="misc.desktop-focus.tools"
          label="预览与恢复"
          label-description="预览：把本窗口当作游戏演示 5 秒，按上面两个开关当前的状态生效。万一图标没有回来，点「恢复桌面图标」。"
          :label-width="400"
        >
          <div class="flex items-center gap-2">
            <NButton
              size="tiny"
              type="primary"
              secondary
              :loading="dfs.state.previewing"
              :disabled="!canPreviewDesktopFocus"
              @click="previewDesktopFocus"
            >
              {{ dfs.state.previewing ? '演示中' : '预览 5 秒' }}
            </NButton>
            <NButton
              size="tiny"
              quaternary
              :loading="restoringDesktopIcons"
              :disabled="!dfs.state.supported"
              @click="restoreDesktopIcons"
            >
              恢复桌面图标
            </NButton>
          </div>
        </SettingsRow>
      </SettingsSection>
      <!-- [lolps] 对局评分：权重校准 -->
      <SettingsSection setting-id="misc.match-rating" title="对局评分">
        <SettingsRow
          setting-id="misc.match-rating.calibrate"
          label="用我的战绩校准评分权重"
          :label-description="calibrationStatusText"
          :label-width="400"
        >
          <div class="flex items-center gap-2">
            <NButton
              size="tiny"
              type="primary"
              secondary
              :loading="calibrating"
              :disabled="!canCalibrate"
              @click="startCalibration"
            >
              {{ calibrating ? calibrationProgressText : '校准（最近 400 场）' }}
            </NButton>
            <NPopover v-if="calibrationView" trigger="click" placement="bottom-end">
              <template #trigger>
                <NButton size="tiny" quaternary>权重表</NButton>
              </template>
              <div class="text-xs">
                <div class="mb-1 font-bold">当前权重（%）· 各位置</div>
                <table class="border-separate border-spacing-x-2">
                  <thead>
                    <tr class="text-[10px] text-black/60 dark:text-white/60">
                      <th class="text-left font-normal">指标</th>
                      <th
                        v-for="pos of calibrationView.positions"
                        :key="pos.key"
                        class="font-normal"
                      >
                        {{ pos.label }}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row of calibrationView.rows" :key="row.key">
                      <td class="pr-1 text-black/70 dark:text-white/70">{{ row.label }}</td>
                      <td
                        v-for="(cell, ci) of row.cells"
                        :key="ci"
                        class="text-center tabular-nums"
                      >
                        {{ cell }}
                      </td>
                    </tr>
                  </tbody>
                </table>
                <div class="mt-1 text-[10px] text-black/50 dark:text-white/45">
                  {{ calibrationView.footnote }}
                </div>
              </div>
            </NPopover>
            <NButton
              v-if="mrs.settings.calibration"
              size="tiny"
              quaternary
              :disabled="calibrating"
              @click="mr.saveCalibration(null)"
            >
              恢复内置权重
            </NButton>
          </div>
        </SettingsRow>
      </SettingsSection>
      <!-- [lolps] 赛后小结弹窗 -->
      <SettingsSection setting-id="misc.post-game" title="赛后小结弹窗">
        <SettingsRow
          setting-id="misc.post-game.enabled"
          label="对局结算后自动弹出赛后小结"
          label-description="在屏幕右下角弹出：本局英雄、游戏 ID、胜负、时长、KDA，以及双方每位玩家的对局评分与 MVP / SVP / 尽力局。回大厅后保持显示，直到关闭、超时或进入下一局。"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="pgs.settings.enabled"
            @update:value="(val) => wm.postGameWindow.setEnabled(val)"
          />
        </SettingsRow>
        <SettingsRow
          setting-id="misc.post-game.auto-close"
          label="自动收起"
          label-description="弹出后经过该时间自动收起；选择“不自动收起”则一直显示到手动关闭"
          :label-width="400"
        >
          <NSelect
            size="small"
            class="w-36"
            :value="pgs.settings.autoCloseSeconds"
            :options="postGameAutoCloseOptions"
            @update:value="(val) => wm.postGameWindow.setAutoCloseSeconds(val)"
          />
        </SettingsRow>
      </SettingsSection>
      <!-- [lolps] 团队之选窗口开关 -->
      <SettingsSection setting-id="misc.draftgap" title="团队之选（选人推荐窗口）">
        <SettingsRow
          setting-id="misc.draftgap.enabled"
          label="启用团队之选窗口"
          label-description="关闭后窗口不再创建，也不会在进入英雄选择时弹出"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="dgs.settings.enabled"
            @update:value="(val) => wm.draftgapWindow.setEnabled(val)"
          />
        </SettingsRow>
        <SettingsRow
          setting-id="misc.draftgap.auto-show"
          label="进入英雄选择时自动弹出"
          label-description="关闭后窗口保持启用但不自动现身，可手动打开"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="dgs.settings.autoShow"
            @update:value="(val) => wm.draftgapWindow.setAutoShow(val)"
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsSection
        setting-id="misc.streamer-mode"
        :title="t('settings.misc.streamerMode.title')"
      >
        <SettingsRow
          setting-id="misc.streamer-mode.enabled"
          :label="t('settings.misc.streamerMode.streamerMode.label')"
          :label-description="t('settings.misc.streamerMode.streamerMode.description')"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="as.settings.streamerMode"
            @update:value="(val) => a.setStreamerMode(val)"
          />
        </SettingsRow>
        <NCollapseTransition :show="as.settings.streamerMode">
          <SettingsRow
            setting-id="misc.streamer-mode.akari-name"
            :label="t('settings.misc.streamerMode.useAkariStyledName.label')"
            :label-description="t('settings.misc.streamerMode.useAkariStyledName.description')"
            :label-width="400"
            style="border-bottom-width: 1px"
          >
            <NSwitch
              size="small"
              :value="as.settings.streamerModeUseAkariStyledName"
              @update:value="(val) => a.setStreamerModeUseAkariStyledName(val)"
            />
          </SettingsRow>
        </NCollapseTransition>
        <SettingsRow
          setting-id="misc.streamer-mode.content-protection"
          :label="t('settings.misc.streamerMode.contentProtection.label')"
          :label-description="t('settings.misc.streamerMode.contentProtection.description')"
          :label-width="400"
        >
          <NSwitch
            size="small"
            :value="wms.settings.contentProtection"
            @update:value="(val) => wm.setContentProtection(val)"
          />
        </SettingsRow>
      </SettingsSection>
    </div>
  </NScrollbar>
</template>

<script setup lang="ts">
import SettingsRow from '@main-window/settings-navigation/NavigableSettingsRow.vue'
import SettingsSection from '@main-window/settings-navigation/NavigableSettingsSection.vue'
import { useInstance } from '@renderer-shared/shards'
import { useAkariNavigationStep } from '@renderer-shared/shards/akari-navigation'
import { AppCommonRenderer } from '@renderer-shared/shards/app-common'
import { useAppCommonStore } from '@renderer-shared/shards/app-common/store'
import {
  AKARI_METRIC_LABELS,
  AKARI_POSITION_WEIGHTS,
  type AkariMetricKey,
  type AkariScorePosition
} from '@renderer-shared/components/match-card/utils/akari-score'
import { parseStoredCalibration } from '@renderer-shared/components/match-card/utils/akari-score-calibration'
import { useRatingCalibration } from '@renderer-shared/components/match-card/utils/use-rating-calibration'
import { DesktopFocusRenderer } from '@renderer-shared/shards/desktop-focus'
import { useDesktopFocusStore } from '@renderer-shared/shards/desktop-focus/store'
import { GameRefocusRenderer } from '@renderer-shared/shards/game-refocus'
import { useGameRefocusStore } from '@renderer-shared/shards/game-refocus/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { MatchRatingRenderer } from '@renderer-shared/shards/match-rating'
import { useMatchRatingStore } from '@renderer-shared/shards/match-rating/store'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import { RespawnTimerRenderer } from '@renderer-shared/shards/respawn-timer'
import { useRespawnTimerStore } from '@renderer-shared/shards/respawn-timer/store'
import { WindowManagerRenderer } from '@renderer-shared/shards/window-manager'
import {
  useDraftgapWindowStore,
  usePostGameWindowStore,
  useWindowManagerStore
} from '@renderer-shared/shards/window-manager/store'
import { useTranslation } from 'i18next-vue'
import type { DesktopFocusRestoreResult } from '@shared/shards/desktop-focus'
import {
  NButton,
  NCollapseTransition,
  NPopover,
  NScrollbar,
  NSelect,
  NSwitch,
  useMessage
} from 'naive-ui'
import { computed, ref } from 'vue'

import { MISC_SETTINGS_NAVIGATION_STEP_KEY, type MiscSettingsNavigationPayload } from './navigation'

const { t } = useTranslation()

const a = useInstance(AppCommonRenderer)
const as = useAppCommonStore()
const rts = useRespawnTimerStore()
const rt = useInstance(RespawnTimerRenderer)
const grs = useGameRefocusStore()
const gr = useInstance(GameRefocusRenderer)

// ===== [lolps] 对局时保持桌面干净 =====
const dfs = useDesktopFocusStore()
const df = useInstance(DesktopFocusRenderer)
const message = useMessage()
const restoringDesktopIcons = ref(false)

const canPreviewDesktopFocus = computed(
  () => dfs.state.supported && (dfs.settings.hideDesktopIcons || dfs.settings.blackBackdrop)
)

const DESKTOP_ICON_RESTORE_MESSAGES: Record<DesktopFocusRestoreResult, string> = {
  restored: '桌面图标已恢复',
  'already-visible': '桌面图标本来就是显示的',
  'nothing-to-restore': '桌面图标本来就是显示的',
  'hidden-by-setting':
    'Windows 里的「显示桌面图标」是关闭的：在桌面空白处右键 → 查看 → 显示桌面图标',
  'not-found': '没有找到桌面图标（资源管理器可能没有在运行）',
  failed: '恢复没有成功，可以在任务管理器里重新启动「Windows 资源管理器」',
  unsupported: '当前系统不支持（仅 Windows）'
}

async function previewDesktopFocus() {
  try {
    await df.preview()
  } catch (error) {
    message.warning(`预览没有启动：${(error as Error).message}`)
  }
}

async function restoreDesktopIcons() {
  restoringDesktopIcons.value = true
  try {
    const result = await df.restoreDesktopIcons()
    const text = DESKTOP_ICON_RESTORE_MESSAGES[result]
    if (result === 'restored' || result === 'already-visible' || result === 'nothing-to-restore') {
      message.success(text)
    } else {
      message.warning(text, { duration: 8000 })
    }
  } catch (error) {
    message.warning(`恢复没有成功：${(error as Error).message}`)
  } finally {
    restoringDesktopIcons.value = false
  }
}

// ===== [lolps] 对局评分权重校准 =====
const mrs = useMatchRatingStore()
const mr = useInstance(MatchRatingRenderer)
const sgps = useSgpStore()
const lcs = useLeagueClientStore()
const {
  calibrating,
  progressText: calibrationProgressText,
  calibrate: runRatingCalibration
} = useRatingCalibration()

const parsedCalibration = computed(() => parseStoredCalibration(mrs.settings.calibration))
const canCalibrate = computed(
  () =>
    !calibrating.value &&
    sgps.availability.serversSupported.matchHistory &&
    !!lcs.summoner.me?.puuid
)
const calibrationStatusText = computed(() => {
  const c = parsedCalibration.value
  const source = c?.sourceName ? `基于 ${c.sourceName} ` : '基于你 '
  const base = c
    ? `${source}${c.games} 场中 ${c.trainingGames} 场用于拟合（${c.totalSamples} 个训练样本） · ${new Date(c.calibratedAt).toLocaleString()}`
    : mrs.settings.calibration
      ? '校准记录需更新，当前使用内置权重，请重新校准'
      : '当前使用内置权重（未校准）'
  const how =
    '根据历史数据与胜负的相关性调整分路权重，样本少时更多保留内置权重。达到 60 场后，留出较新的约 20% 对局验证最终评分；验证对局不参与拟合。胜负相关性不等于个人贡献准确率。'
  const switched =
    c?.sourcePuuid && lcs.summoner.me?.puuid && c.sourcePuuid !== lcs.summoner.me.puuid
      ? ' 当前登录账号与校准来源不同；结果仍全局生效，但不保证适合当前账号、英雄或分段。'
      : ''
  const avail = sgps.availability.serversSupported.matchHistory
    ? ''
    : ' 当前区服不支持 SGP 战绩，暂不可校准。'
  return `${base}。${how}${switched}${avail}`
})

const POSITION_LABELS: Record<AkariScorePosition, string> = {
  TOP: '上',
  JUNGLE: '野',
  MIDDLE: '中',
  BOTTOM: '下',
  UTILITY: '辅',
  UNKNOWN: '通用'
}
const calibrationView = computed(() => {
  const c = parsedCalibration.value
  const weights = c?.weights ?? AKARI_POSITION_WEIGHTS
  const positions = (Object.keys(POSITION_LABELS) as AkariScorePosition[]).map((key) => ({
    key,
    label: POSITION_LABELS[key]
  }))
  const rows = (Object.keys(AKARI_METRIC_LABELS) as AkariMetricKey[]).map((key) => ({
    key,
    label: AKARI_METRIC_LABELS[key],
    cells: positions.map((p) => `${Math.round((weights[p.key]?.[key] ?? 0) * 100)}`)
  }))
  const validation = c?.validation
  const footnote = validation
    ? `留出 ${validation.games} 场，${validation.comparisons} 组同位置比较：胜方得分较高 ${(validation.winnerHigherRate * 100).toFixed(0)}%（内置权重 ${(validation.priorWinnerHigherRate * 100).toFixed(0)}%）。平分计半；这是未参与拟合对局上的胜负相关性，不是个人贡献准确率。`
    : c
      ? c.trainingGames < c.games
        ? '已留出对局，但缺少可比较的双方分路，暂无独立验证结果。'
        : '当前样本不足 60 场，尚未独立验证；不显示训练集准确率作为评分准确率。'
      : '当前使用内置权重；校准后的验证结果只用于参考。'
  return { positions, rows, footnote }
})

function startCalibration() {
  const me = lcs.summoner.me
  if (!me?.puuid) return
  void runRatingCalibration({
    puuid: me.puuid,
    name: me.gameName || me.displayName || undefined
  })
}

const wm = useInstance(WindowManagerRenderer)
const wms = useWindowManagerStore()
const dgs = useDraftgapWindowStore()
const pgs = usePostGameWindowStore()
const postGameAutoCloseOptions = [
  { label: '1 分钟', value: 60 },
  { label: '2 分钟', value: 120 },
  { label: '5 分钟', value: 300 },
  { label: '不自动收起', value: 0 }
]

useAkariNavigationStep<MiscSettingsNavigationPayload>({
  key: MISC_SETTINGS_NAVIGATION_STEP_KEY,
  activate: () => {
    if (!as.settings.streamerMode) {
      return { status: 'unavailable', reason: 'streamer-mode-details-hidden' }
    }

    return undefined
  }
})
</script>
