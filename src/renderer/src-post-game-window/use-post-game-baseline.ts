import { getReviewSummaryEligibility } from '@renderer-shared/components/review-studio/analysis'
import { readReviewArchive } from '@renderer-shared/components/review-studio/archive'
import type { ReviewMatch } from '@renderer-shared/components/review-studio/types'
import { useReviewData } from '@renderer-shared/components/review-studio/use-review-data'
import { useInstance } from '@renderer-shared/shards'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { usePostGameWindowStore } from '@renderer-shared/shards/window-manager/store'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { computed, shallowRef, watch } from 'vue'

import { type PostGameBaselineSentence, pickPostGameBaseline } from './post-game-baseline'

const BUSY_PHASES = ['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']

/**
 * [lolps] 「和你平时比」的那句话需要两样东西：这一局的单局数字，和本机档案里以前的对局。
 *
 * 这一局的数字不等主窗口的自动存档：弹窗下方的「本局关键复盘」本来就要读这一局的时间线，
 * 这里走复盘台同一个读取入口（同一局同时只下载、解析一次，结果共用），读完就能比。
 * 以前的对局直接读本机档案；这一局自己在不在档案里都无所谓，基线只取更早的对局。
 * 只有 SGP 的完整数据才能复盘，所以暂评阶段、不能复盘的模式都没有这句话。
 */
export function usePostGameBaseline(options: {
  summary: () => LcuOrSgpGameSummary | null
  puuid: () => string
  sgpServerId: () => string
}) {
  const storage = useInstance(SettingUtilsRenderer)
  const postGameWindow = usePostGameWindowStore()
  const leagueClient = useLeagueClientStore()

  const eligible = computed(() => {
    const summary = options.summary()
    const puuid = options.puuid()
    return (
      !!summary &&
      !!puuid &&
      summary.source === 'sgp' &&
      getReviewSummaryEligibility(summary.data, puuid).ok
    )
  })
  const active = computed(
    () =>
      postGameWindow.show &&
      leagueClient.isConnected &&
      eligible.value &&
      !BUSY_PHASES.includes(String(leagueClient.gameflow.phase))
  )
  const { loadMatch, selectedMatch, availability } = useReviewData({
    puuid: options.puuid,
    sgpServerId: options.sgpServerId,
    active,
    persistArchive: false
  })

  const archive = shallowRef<ReviewMatch[] | null>(null)
  let sequence = 0

  async function load() {
    const mine = ++sequence
    archive.value = null
    const summary = options.summary()
    const puuid = options.puuid()
    const sgpServerId = options.sgpServerId()
    if (!active.value || !availability.value.ready || summary?.source !== 'sgp' || !sgpServerId) {
      return
    }
    try {
      const [records] = await Promise.all([
        readReviewArchive(storage, {
          ownerPuuid: puuid,
          ownerServerId: sgpServerId,
          targetPuuid: puuid,
          targetServerId: sgpServerId
        }),
        loadMatch(summary.gameId, false, summary.data)
      ])
      if (mine === sequence) archive.value = records.map((record) => record.match)
    } catch {
      // 档案或时间线读不出来：不说这句话，其余内容照常
    }
  }

  watch(
    () =>
      [
        active.value,
        availability.value.ready,
        options.summary()?.gameId,
        options.summary()?.source,
        options.puuid(),
        options.sgpServerId()
      ] as const,
    () => void load(),
    { immediate: true }
  )

  return computed<PostGameBaselineSentence | null>(() => {
    const match = selectedMatch.value
    const summary = options.summary()
    return match && archive.value && summary && match.meta.gameId === summary.gameId
      ? pickPostGameBaseline(match, archive.value)
      : null
  })
}
