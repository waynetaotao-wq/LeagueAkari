import { opggRegion, opggTier, selectOpggRank } from '@renderer-shared/utils/opgg-population'
import type { RankedStats } from '@shared/types/league-client/ranked'
import { shallowRef, watch } from 'vue'

import { REVIEW_STATISTICS_POSITION, type ReviewLoadoutStatistics } from './coach-statistics'
import type { ReviewStatisticsLoader } from './coach-statistics-loader'
import type { ReviewMatch } from './types'

/** The LCU can only read a rank in the connected region. Keep all player identifiers local. */
export const REVIEW_RANK_WAIT_MS = 2500
interface ReviewStatisticsTarget {
  active: boolean
  meta: Pick<
    ReviewMatch['meta'],
    'puuid' | 'sgpServerId' | 'championId' | 'opponentChampionId' | 'position' | 'patch' | 'queueId'
  >
  connected: boolean
  owner: string | undefined
  server: string
  platform?: string
}

async function loadRank(read: () => Promise<RankedStats>, cancel: AbortController) {
  const timer = setTimeout(() => cancel.abort(), REVIEW_RANK_WAIT_MS)
  try {
    return await Promise.race([
      new Promise<null>((resolve) =>
        cancel.signal.addEventListener('abort', () => resolve(null), { once: true })
      ),
      read()
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export type ReviewCoachStatisticsStatus = 'idle' | 'loading' | 'ready' | 'unavailable'

/** Keep the reference population separate from the champion window and from archived LP data. */
export function useReviewStatistics(
  target: () => ReviewStatisticsTarget,
  readRank: (puuid: string, self: boolean, signal: AbortSignal) => Promise<RankedStats>,
  source: Pick<ReviewStatisticsLoader, 'load'>
) {
  const statistics = shallowRef<ReviewLoadoutStatistics | null>(null)
  const statisticsStatus = shallowRef<ReviewCoachStatisticsStatus>('idle')
  watch(
    target,
    async ({ active, meta, connected, owner, server, platform }, _prior, cleanup) => {
      statistics.value = null
      statisticsStatus.value = 'idle'
      if (!active) return
      if (!REVIEW_STATISTICS_POSITION[meta.position]) {
        statisticsStatus.value = 'unavailable'
        return
      }
      const request = new AbortController()
      const rankRequest = new AbortController()
      cleanup(() => {
        request.abort()
        rankRequest.abort()
      })
      statisticsStatus.value = 'loading'
      const local = !!server && server === meta.sgpServerId
      const rank =
        local && connected && owner && /^[\w-]{1,256}$/.test(meta.puuid)
          ? await loadRank(
              () => readRank(meta.puuid, meta.puuid === owner, rankRequest.signal),
              rankRequest
            )
          : null
      if (request.signal.aborted) return
      const selected = selectOpggRank(rank, meta.queueId)
      const result = await source.load(
        {
          championId: meta.championId,
          opponentChampionId: meta.opponentChampionId,
          position: meta.position,
          patch: meta.patch,
          region: opggRegion(
            meta.sgpServerId,
            local && connected && !server.startsWith('TENCENT_') ? platform : undefined
          ),
          tier: opggTier(selected.rank)
        },
        request.signal
      )
      if (request.signal.aborted) return
      statistics.value = result ? { ...result, rankSource: selected.source } : null
      statisticsStatus.value = result ? 'ready' : 'unavailable'
    },
    { immediate: true }
  )
  return { statistics, statisticsStatus }
}
