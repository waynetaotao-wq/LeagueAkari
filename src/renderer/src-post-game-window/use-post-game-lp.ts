import { useInstance } from '@renderer-shared/shards'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { RankLogRenderer } from '@renderer-shared/shards/rank-log'
import { useRankLogStore } from '@renderer-shared/shards/rank-log/store'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import type { RankLogEntryDto } from '@shared/shards/rank-log'
import {
  type MaybeRefOrGetter,
  computed,
  onScopeDispose,
  ref,
  shallowRef,
  toValue,
  watch
} from 'vue'

import { type PostGameLp, buildPostGameLp, postGameLpQueue } from './post-game-lp'

/** 「结算中」期间隔这么久看一次时间，只为了到点把这一行收起来。 */
const PENDING_TICK_MS = 5_000

/**
 * [lolps] 赛后小结弹窗的胜点一行：读登录账号本人的上分日志，日志每变一次就重读。
 * 不是排位、上分日志关着或用不了、认不出登录账号时没有这一行。
 *
 * @param game 弹窗正在显示的本人对局；没有可显示的对局时为 null
 */
export function usePostGameLp(
  game: MaybeRefOrGetter<{ gameId: number; queueId: number; win: boolean } | null>
) {
  const rankLog = useInstance(RankLogRenderer)
  const rankLogStore = useRankLogStore()
  const leagueClient = useLeagueClientStore()
  const sgpStore = useSgpStore()

  const target = computed(() => {
    const value = toValue(game)
    const queueType = postGameLpQueue(value?.queueId)
    const puuid = leagueClient.summoner.me?.puuid
    const sgpServerId = sgpStore.availability.sgpServerId
    if (
      !value ||
      !queueType ||
      !puuid ||
      !sgpServerId ||
      !rankLogStore.settings.enabled ||
      !rankLogStore.state.available
    )
      return null
    return { gameId: value.gameId, win: value.win, queueType, puuid, sgpServerId }
  })

  const entries = shallowRef<RankLogEntryDto[]>([])
  const shownSince = ref(Date.now())
  const now = ref(Date.now())
  let sequence = 0

  async function load() {
    const current = target.value
    const mine = ++sequence
    if (!current) {
      entries.value = []
      return
    }
    try {
      const rows = await rankLog.queryEntries({
        puuid: current.puuid,
        sgpServerId: current.sgpServerId,
        queueType: current.queueType
      })
      if (mine !== sequence) return
      entries.value = rows
      now.value = Date.now()
    } catch {
      // 这次没读到：保持「结算中」，日志下一次变化时再读
    }
  }

  watch(
    () => {
      const current = target.value
      return current
        ? `${current.sgpServerId}:${current.puuid}:${current.queueType}:${current.gameId}`
        : ''
    },
    () => {
      entries.value = []
      shownSince.value = now.value = Date.now()
      void load()
    },
    { immediate: true }
  )
  watch(
    () => rankLogStore.state.revision,
    () => void load()
  )

  const lp = computed<PostGameLp | null>(() =>
    target.value
      ? buildPostGameLp(entries.value, {
          gameId: target.value.gameId,
          win: target.value.win,
          queueType: target.value.queueType,
          now: now.value,
          shownSince: shownSince.value
        })
      : null
  )

  const timer = setInterval(() => {
    if (lp.value?.state === 'pending') now.value = Date.now()
  }, PENDING_TICK_MS)
  onScopeDispose(() => clearInterval(timer))

  return lp
}
