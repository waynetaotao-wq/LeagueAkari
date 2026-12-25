<template>
  <!-- 等待 / 拉取 / 失败，以及数据到了却没有可显示的内容（不支持的模式，或对局里找不到本人）：
       都只给一句说明，不留空白 -->
  <PostGameFrame
    :weights-note="weightsNote"
    :notice="notice?.text"
    :loading="notice?.loading"
    :closable="notice?.closable"
    @close="winop('hide')"
  >
    <PostGameSummary
      v-if="result?.ok"
      :view="result.view"
      :splash-url="splashUrl"
      :refreshing="state.refreshingSgp"
      :lp="lp"
      :baseline="result.view.remake ? null : baseline"
      @close="winop('hide')"
    >
      <template #review>
        <PostGameReviewEntry
          v-if="state.summary && state.gameId"
          :summary="state.summary"
          :puuid="myPuuid"
          :sgp-server-id="sgps.availability.sgpServerId"
        />
      </template>
    </PostGameSummary>
  </PostGameFrame>
</template>

<script setup lang="ts">
import { AKARI_POSITION_WEIGHTS } from '@renderer-shared/components/match-card/utils/akari-score'
import { parseStoredCalibration } from '@renderer-shared/components/match-card/utils/akari-score-calibration'
import PostGameReviewEntry from '@renderer-shared/components/review-studio/PostGameReviewEntry.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { useInstance } from '@renderer-shared/shards'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useMatchRatingStore } from '@renderer-shared/shards/match-rating/store'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import { MAIN_SHARD_NAMESPACE_POST_GAME_WINDOW } from '@renderer-shared/shards/window-manager/context'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { useTranslation } from 'i18next-vue'
import { computed, onBeforeUnmount, reactive, watch } from 'vue'

import PostGameFrame from './PostGameFrame.vue'
import PostGameSummary from './PostGameSummary.vue'
import { loadPostGameSummary } from './post-game-summary-loader'
import { buildPostGameView } from './post-game-view-model'
import { usePostGameBaseline } from './use-post-game-baseline'
import { usePostGameLp } from './use-post-game-lp'

const NS = MAIN_SHARD_NAMESPACE_POST_GAME_WINDOW
const ipc = useInstance(AkariIpcRenderer)
const lc = useInstance(LeagueClientRenderer)
const sgp = useInstance(SgpRenderer)
const sgps = useSgpStore()
const lcs = useLeagueClientStore()
const mrs = useMatchRatingStore()
const resources = useAkariResourceProvider()
const { t } = useTranslation(undefined, { keyPrefix: 'postGame' })

const POLL_INTERVAL_MS = 3000
const POLL_MAX_ATTEMPTS = 20
const END_PHASES = new Set(['PreEndOfGame', 'EndOfGame'])
const BUSY_PHASES = ['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']

const state = reactive<{
  phase: 'idle' | 'loading' | 'ready' | 'error'
  gameId: number | null
  attempts: number
  summary: LcuOrSgpGameSummary | null
  error: 'notStored' | 'failed'
  refreshingSgp: boolean
}>({
  phase: 'idle',
  gameId: null,
  attempts: 0,
  summary: null,
  error: 'notStored',
  refreshingSgp: false
})

let pollAbort: AbortController | null = null
let seq = 0

function winop(action: 'hide' | 'close') {
  ipc.call(NS, 'winop', { action }).catch(() => {})
}

function stopPolling() {
  seq++
  pollAbort?.abort()
  pollAbort = null
  state.refreshingSgp = false
}

async function fetchSgpSummary(
  gameId: number,
  puuid: string,
  serverId: string
): Promise<LcuOrSgpGameSummary | null> {
  const { data } = await sgp.api.matchHistoryQuery.getMatchHistorySummaryByPlayerPuuid(puuid, {
    startIndex: 0,
    count: 3,
    __sgpServerId: serverId
  })
  const hit = (data?.games ?? []).find((g) => g.json?.gameId === gameId)
  return hit ? { gameId, source: 'sgp', data: hit } : null
}

async function fetchLcuSummary(gameId: number): Promise<LcuOrSgpGameSummary | null> {
  const { data } = await lc.api.matchHistory.getGame(gameId)
  return data && Array.isArray(data.participants) && data.participants.length
    ? { gameId, source: 'lcu', data }
    : null
}

async function startLoading(gameId: number) {
  stopPolling()
  const mySeq = seq
  const controller = new AbortController()
  pollAbort = controller
  const me = lcs.summoner.me?.puuid
  const serverId = sgps.availability.sgpServerId
  const canUseSgp = !!me && sgps.availability.serversSupported.matchHistory
  state.gameId = gameId
  state.phase = 'loading'
  state.attempts = 0
  state.summary = null
  state.refreshingSgp = canUseSgp
  try {
    const summary = await loadPostGameSummary(gameId, {
      getSgpSummary: canUseSgp && me ? () => fetchSgpSummary(gameId, me, serverId) : undefined,
      getLcuSummary: () => fetchLcuSummary(gameId),
      signal: controller.signal,
      attempts: POLL_MAX_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
      onAttempt: (attempt) => {
        if (mySeq === seq) state.attempts = attempt
      },
      onSummary: (value) => {
        if (mySeq !== seq || controller.signal.aborted) return
        state.summary = value
        state.phase = 'ready'
        if (value.source === 'sgp') state.refreshingSgp = false
      }
    })
    if (mySeq !== seq || controller.signal.aborted) return
    if (!summary) {
      state.phase = 'error'
      state.error = 'notStored'
    }
  } catch {
    if (mySeq !== seq || controller.signal.aborted) return
    if (!state.summary) {
      state.phase = 'error'
      state.error = 'failed'
    }
  } finally {
    if (mySeq === seq) {
      state.refreshingSgp = false
      pollAbort = null
    }
  }
}

// 结算时绑定账号、区服和 gameId；换号、断连或进入下一局即取消旧请求。
watch(
  () =>
    [
      lcs.gameflow.phase,
      lcs.gameflow.session?.gameData?.gameId,
      lcs.summoner.me?.puuid,
      sgps.availability.sgpServerId,
      lcs.isConnected
    ] as const,
  ([phase, gameId, puuid, serverId, connected], previous) => {
    const identityChanged = previous && (puuid !== previous[2] || serverId !== previous[3])
    if (!connected || identityChanged) {
      stopPolling()
      state.gameId = null
      state.summary = null
      state.phase = 'idle'
    }
    if (!connected) return
    if (BUSY_PHASES.includes(String(phase))) {
      stopPolling()
      state.gameId = null
      return
    }
    // 登录账号刚到或换了：补弹的那一局如果是这个账号的，主进程会再说一遍。
    if (identityChanged && puuid) askMissedGame()
    if (!END_PHASES.has(String(phase))) return
    const id = Number(gameId)
    if (!Number.isFinite(id) || id <= 0 || id === state.gameId) return
    void startLoading(id)
  },
  { immediate: true }
)

// [lolps] 没走到结算阶段就结束的对局：主进程确认战绩里读得到以后补弹，并告诉这里是哪一局。
// 主进程只为打这一局的那个账号补弹。这里的登录账号信息可能比主进程晚到一步：账号还不知道时
// 先不读（读了也找不到本人，账号一到又会被当成换号清掉），等账号到了再问主进程一次。
function showMissedGame(gameId: unknown) {
  if (
    typeof gameId !== 'number' ||
    !Number.isSafeInteger(gameId) ||
    gameId <= 0 ||
    gameId === state.gameId ||
    !lcs.isConnected ||
    !lcs.summoner.me?.puuid ||
    BUSY_PHASES.includes(String(lcs.gameflow.phase)) ||
    END_PHASES.has(String(lcs.gameflow.phase))
  )
    return
  void startLoading(gameId)
}
function askMissedGame() {
  ipc
    .call(NS, 'getMissedGame')
    .then(showMissedGame)
    .catch(() => {})
}
ipc.onEventVue(NS, 'show-missed-game', showMissedGame)
// 界面比主进程晚就绪（或重新加载过）时，自己问一次。
askMissedGame()

onBeforeUnmount(stopPolling)

const hintText = computed(() => {
  if (state.phase === 'loading')
    return t('status.loading', { attempt: state.attempts, max: POLL_MAX_ATTEMPTS })
  if (state.phase === 'error') return t(`status.${state.error}`)
  return t('status.idle')
})
/** 没有内容可画时的那句话；有内容时为 null。 */
const notice = computed(() => {
  if (state.phase !== 'ready')
    return { text: hintText.value, loading: state.phase === 'loading', closable: false }
  return result.value?.ok
    ? null
    : { text: t(`status.${unavailableKey.value}`), loading: false, closable: true }
})

const parsedCalibration = computed(() => parseStoredCalibration(mrs.settings.calibration))
const weightsNote = computed(() => {
  const c = parsedCalibration.value
  if (c)
    return t('weights.fitted', { source: c.sourceName ?? t('weights.you'), games: c.trainingGames })
  return t(mrs.settings.calibration ? 'weights.outdated' : 'weights.builtIn')
})

const myPuuid = computed(() => lcs.summoner.me?.puuid ?? '')
const result = computed(() =>
  state.summary && myPuuid.value
    ? buildPostGameView(
        state.summary,
        myPuuid.value,
        parsedCalibration.value?.weights ?? AKARI_POSITION_WEIGHTS
      )
    : null
)
const unavailableKey = computed(() => {
  const value = result.value
  if (!value || value.ok) return 'notInGame'
  return value.reason === 'unsupported-mode'
    ? 'unsupportedMode'
    : value.reason === 'not-in-game'
      ? 'notInGame'
      : 'unreadable'
})
const splashUrl = computed(() => {
  const value = result.value
  if (!value?.ok) return undefined
  const { championId } = value.view.me
  return resources.assets.resolve(
    `/lol-game-data/assets/v1/champion-splashes/${championId}/${championId * 1000}.jpg`
  )
})

// 胜点一行：只给本人的排位对局；重开不动胜点。
const lp = usePostGameLp(() => {
  const value = result.value
  return value?.ok && !value.view.remake
    ? { gameId: value.view.gameId, queueId: value.view.queueId }
    : null
})
// 和平时比的一句话：等这一局的完整数据和时间线读完才有。
const baseline = usePostGameBaseline({
  summary: () => state.summary,
  puuid: () => myPuuid.value,
  sgpServerId: () => sgps.availability.sgpServerId
})
</script>
