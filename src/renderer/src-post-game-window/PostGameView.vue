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
          v-if="state.summary && state.gameId && !result.view.remake"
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
import { usePostGameWindowStore } from '@renderer-shared/shards/window-manager/store'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { hasPostGameParticipant } from '@shared/shards/rank-log/participant'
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
const popup = usePostGameWindowStore()
const mrs = useMatchRatingStore()
const resources = useAkariResourceProvider()
const { t } = useTranslation(undefined, { keyPrefix: 'postGame' })

const POLL_INTERVAL_MS = 3000
const POLL_MAX_ATTEMPTS = 20
const END_PHASES = new Set(['PreEndOfGame', 'EndOfGame'])
const IDLE_PHASES = new Set(['Lobby', 'None', 'Matchmaking'])
const canUseSgp = computed(
  () =>
    !!lcs.summoner.me?.puuid &&
    !!sgps.availability.sgpServerId &&
    sgps.isTokenReady &&
    sgps.availability.serversSupported.matchHistory
)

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
let querySequence = 0

function winop(action: 'hide' | 'close') {
  ipc.call(NS, 'winop', { action }).catch(() => {})
}

function stopPolling() {
  querySequence++
  seq++
  pollAbort?.abort()
  pollAbort = null
  state.refreshingSgp = false
}

async function fetchSgpSummary(
  gameId: number,
  puuid: string,
  serverId: string,
  signal: AbortSignal
): Promise<LcuOrSgpGameSummary | null> {
  const { data } = await sgp.api.matchHistoryQuery.getMatchHistorySummaryByPlayerPuuid(puuid, {
    startIndex: 0,
    count: 3,
    signal,
    __sgpServerId: serverId
  })
  const hit = (data?.games ?? []).find(
    (g) =>
      g?.json?.gameId === gameId &&
      Array.isArray(g.json.participants) &&
      g.json.participants.filter((participant) => participant?.puuid === puuid).length === 1
  )
  return hit ? { gameId, source: 'sgp', data: hit } : null
}

async function fetchLcuSummary(
  gameId: number,
  puuid: string | undefined,
  signal: AbortSignal
): Promise<LcuOrSgpGameSummary | null> {
  const { data } = await lc.api.matchHistory.getGame(gameId, { signal })
  return hasPostGameParticipant(data, puuid) ? { gameId, source: 'lcu', data } : null
}

async function startLoading(gameId: number) {
  stopPolling()
  const mySeq = seq
  const controller = new AbortController()
  pollAbort = controller
  const me = lcs.summoner.me?.puuid
  const serverId = sgps.availability.sgpServerId
  // 登录凭据晚于客户端战绩到达时，保留画面，直接尝试升级，不重读已拿到的同局暂评。
  const fallback = state.gameId === gameId && state.summary?.source === 'lcu' ? state.summary : null
  state.gameId = gameId
  state.phase = fallback ? 'ready' : 'loading'
  state.attempts = 0
  state.summary = fallback
  state.refreshingSgp = canUseSgp.value
  try {
    const summary = await loadPostGameSummary(gameId, {
      getSgpSummary:
        canUseSgp.value && me
          ? (signal) => fetchSgpSummary(gameId, me, serverId, signal)
          : undefined,
      getLcuSummary: (signal) =>
        fallback ? Promise.resolve(fallback) : fetchLcuSummary(gameId, me, signal),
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
      lcs.isConnected,
      popup.show,
      canUseSgp.value,
      lcs.gameflow.session?.phase
    ] as const,
  ([phase, gameId, puuid, serverId, connected, visible, sgpReady, sessionPhase], previous) => {
    const ending = END_PHASES.has(String(phase))
    const available =
      connected &&
      visible &&
      !!puuid &&
      !!serverId &&
      sessionPhase !== 'ChampSelect' &&
      sessionPhase !== 'WatchInProgress' &&
      (ending || IDLE_PHASES.has(String(phase)))
    const identityChanged =
      previous && (puuid !== previous[2] || (previous[3] && serverId !== previous[3]))
    if (!available || identityChanged) {
      stopPolling()
      state.gameId = null
      state.summary = null
      state.phase = 'idle'
    }
    if (!available) return
    // 即使正常结算也由主进程确认归属。上一局的阶段和下一局的会话可能交错。
    if (state.gameId && previous && previous[6] !== sgpReady && state.summary?.source !== 'sgp') {
      void startLoading(state.gameId)
    } else if (!state.gameId || (ending && gameId && gameId !== state.gameId)) {
      askMissedGame(true)
    }
  },
  { immediate: true }
)

// 补弹、界面重新加载、结算前会话先消失都走同一条确认路径。一次通知本身不代表
// 当前账号和区服可以读取那一局；主进程按此时的窗口归属回答，过期的回答直接丢弃。
function askMissedGame(recheck = false) {
  const puuid = lcs.summoner.me?.puuid
  const server = sgps.availability.sgpServerId
  const phase = String(lcs.gameflow.phase)
  if (
    (state.gameId && !recheck) ||
    lcs.gameflow.session?.phase === 'ChampSelect' ||
    lcs.gameflow.session?.phase === 'WatchInProgress' ||
    !puuid ||
    !server ||
    !popup.show ||
    !lcs.isConnected ||
    (!IDLE_PHASES.has(phase) && !END_PHASES.has(phase))
  )
    return
  const mine = ++querySequence
  ipc
    .call(NS, 'getMissedGame', `${server}:${puuid}`)
    .then((gameId) => {
      if (
        mine !== querySequence ||
        state.gameId === gameId ||
        !popup.show ||
        !lcs.isConnected ||
        lcs.summoner.me?.puuid !== puuid ||
        server !== sgps.availability.sgpServerId ||
        typeof gameId !== 'number' ||
        !Number.isSafeInteger(gameId) ||
        gameId <= 0
      )
        return
      void startLoading(gameId)
    })
    .catch(() => {})
}
ipc.onEventVue(NS, 'show-missed-game', () => askMissedGame())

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
    return {
      text: hintText.value,
      loading: state.phase === 'loading',
      closable: state.phase === 'error'
    }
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
    ? { gameId: value.view.gameId, queueId: value.view.queueId, win: value.view.me.win }
    : null
})
// 和平时比的一句话：等这一局的完整数据和时间线读完才有。
const baseline = usePostGameBaseline({
  summary: () => (result.value?.ok && !result.value.view.remake ? state.summary : null),
  puuid: () => myPuuid.value,
  sgpServerId: () => sgps.availability.sgpServerId
})
</script>
