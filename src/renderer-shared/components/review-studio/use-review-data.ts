import { useSgpApiStatus } from '@renderer-shared/composables/useSgpApiStatus'
import { useInstance } from '@renderer-shared/shards'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import { useSgpStore } from '@renderer-shared/shards/sgp/store'
import type { SgpGameSummaryLol } from '@shared/types/sgp/match-history'
import {
  type MaybeRefOrGetter,
  computed,
  onScopeDispose,
  ref,
  shallowRef,
  toValue,
  watch
} from 'vue'

import {
  MAX_REVIEW_ARCHIVE_GAMES,
  type ReviewArchiveScope,
  readReviewArchive,
  retainReviewItems,
  writeReviewArchive
} from './archive'
import {
  type ReviewCandidate,
  type ReviewIdentity,
  type ReviewLoadFailure,
  type ReviewLoadProgress,
  createReviewDataLoader,
  getReviewCandidate,
  isReviewAbort,
  matchesReviewCandidate
} from './data-loader'
import { isReviewCoreItem } from './match-facts'
import { classifyReviewItem } from './match-report'
import { takeReviewCard } from './review-card'
import type { ReviewFilter, ReviewMatch } from './types'

function initialProgress(): ReviewLoadProgress {
  return {
    phase: 'idle',
    scanned: 0,
    target: 0,
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    truncated: false
  }
}

export function useReviewData(options: {
  puuid: MaybeRefOrGetter<string>
  sgpServerId: MaybeRefOrGetter<string>
  active: MaybeRefOrGetter<boolean>
  persistArchive?: boolean
}) {
  const sgp = useInstance(SgpRenderer)
  const sgps = useSgpStore()
  const lcs = useLeagueClientStore()
  const settings = useInstance(SettingUtilsRenderer)
  const targetServer = computed(() => toValue(options.sgpServerId) || sgps.availability.sgpServerId)
  const sgpStatus = useSgpApiStatus(targetServer)
  const identity = computed<ReviewIdentity>(() => ({
    ownerPuuid: lcs.summoner.me?.puuid,
    ownerServerId: sgps.availability.sgpServerId,
    puuid: toValue(options.puuid),
    sgpServerId: targetServer.value
  }))
  const archiveScope = computed<ReviewArchiveScope | null>(() => {
    if (options.persistArchive === false) return null
    const ownerPuuid = lcs.summoner.me?.puuid
    const ownerServerId = sgps.availability.sgpServerId
    if (!ownerPuuid || !ownerServerId || !identity.value.puuid || !identity.value.sgpServerId)
      return null
    return {
      ownerPuuid,
      ownerServerId,
      targetPuuid: identity.value.puuid,
      targetServerId: identity.value.sgpServerId
    }
  })
  const availability = computed(() => {
    if (!identity.value.ownerPuuid || !identity.value.puuid || !identity.value.sgpServerId)
      return { ready: false, kind: 'identity' as const, reason: '请先连接客户端并选择研究对象' }
    const targetConfig = sgps.leagueServers.servers[identity.value.sgpServerId]
    if (!sgpStatus.value.canUse || !targetConfig?.matchHistory)
      return { ready: false, kind: 'config' as const, reason: '该区尚未配置 SGP 战绩与时间线服务' }
    const currentServer = sgps.availability.sgpServerId
    const currentConfig = sgps.leagueServers.servers[currentServer]
    // Match-history endpoints already route explicitly through the configured Tencent servers.
    // Other regions validate regional tokens; host similarity never grants compatibility.
    if (
      currentServer !== identity.value.sgpServerId &&
      !(currentConfig?.isTencent && targetConfig.isTencent)
    ) {
      return {
        ready: false,
        kind: 'region' as const,
        reason: '当前登录区无法读取该目标区的战绩，请切换客户端区服'
      }
    }
    if (!sgpStatus.value.isReady)
      return {
        ready: false,
        kind: 'token' as const,
        reason: '正在等待客户端登录凭据，请登录后重试'
      }
    return { ready: true, kind: 'ready' as const, reason: '' }
  })
  const loader = createReviewDataLoader({
    history: async (target, startIndex, count, signal) =>
      (
        await sgp.api.matchHistoryQuery.getMatchHistorySummaryByPlayerPuuid(target.puuid, {
          startIndex,
          count,
          signal,
          __sgpServerId: target.sgpServerId
        })
      ).data.games,
    summary: async (target, gameId, signal) =>
      (
        await sgp.api.matchHistoryQuery.getGameSummaryByGameId(gameId, {
          signal,
          __sgpServerId: target.sgpServerId
        })
      ).data,
    details: async (target, gameId, signal) =>
      (
        await sgp.api.matchHistoryQuery.getGameDetailsByGameId(gameId, {
          signal,
          __sgpServerId: target.sgpServerId
        })
      ).data,
    // 物品库来自已连接的客户端；尚未加载时返回 null，首件成装保持未知。
    coreItem: (itemId) => isReviewCoreItem(lcs.gameData.items[itemId]),
    itemKind: (itemId) => classifyReviewItem(lcs.gameData.items[itemId])
  })

  const candidates = shallowRef<ReviewCandidate[]>([])
  const matches = shallowRef<ReviewMatch[]>([])
  const selectedMatch = shallowRef<ReviewMatch | null>(null)
  const archivedMatches = shallowRef<ReviewMatch[]>([])
  const archiveStatus = ref<'idle' | 'loading' | 'saving' | 'saved' | 'error'>('idle')
  const archiveError = ref('')
  const progress = ref(initialProgress())
  const failures = shallowRef<ReviewLoadFailure[]>([])
  const batchError = ref('')
  const singleError = ref('')
  const error = computed(() => singleError.value || batchError.value)
  const singleBusy = ref(false)
  const batchBusy = computed(() => progress.value.phase !== 'idle')
  const busy = computed(() => singleBusy.value || batchBusy.value)
  let summaries = new Map<number, SgpGameSummaryLol>()
  const historyReady = ref(false)
  let historyScanned = 0
  let historySkipped = 0
  let historyTruncated = false
  let archiveSequence = 0
  let batch: AbortController | null = null
  let single: AbortController | null = null
  const lastRequested = shallowRef<number[]>([])
  const unfinished = computed(() => {
    const completed = new Set(matches.value.map((match) => match.meta.gameId))
    return lastRequested.value.filter((id) => !completed.has(id))
  })
  const remaining = computed(() => unfinished.value.length)
  type Interrupted = 'token' | 'closed' | 'cancelled' | 'unavailable'
  const interruption = ref<Interrupted | null>(null)
  const historyInterrupted = ref(false)
  let completedBatch: Map<number, ReviewMatch> | null = null

  function cancelBatch(reason: Interrupted = 'cancelled') {
    if (!batch) return
    if (progress.value.phase === 'history') {
      progress.value.truncated = true
      historyInterrupted.value = true
    } else if (remaining.value) interruption.value = reason
    batch.abort()
    batch = null
    progress.value.phase = 'idle'
  }

  function cancelSingle() {
    single?.abort()
    single = null
    singleBusy.value = false
  }

  function cancel(reason: Interrupted = 'cancelled') {
    cancelBatch(reason)
    cancelSingle()
  }

  function begin(phase: 'history' | 'timelines' | 'single') {
    const foreground = phase === 'single'
    if (foreground) cancelSingle()
    else cancelBatch()
    if (!toValue(options.active)) return null
    const message = foreground ? singleError : batchError
    if (!availability.value.ready) {
      message.value = availability.value.reason
      return null
    }
    const target = { ...identity.value }
    const scope = archiveScope.value
    const controller = new AbortController()
    message.value = ''
    if (foreground) {
      single = controller
      singleBusy.value = true
    } else {
      batch = controller
      historyInterrupted.value = false
      progress.value = { ...initialProgress(), phase }
    }
    return {
      target,
      archiveScope: scope ? { ...scope } : null,
      signal: controller.signal,
      current: () =>
        !controller.signal.aborted &&
        (foreground ? single : batch) === controller &&
        identity.value.ownerPuuid === target.ownerPuuid &&
        identity.value.ownerServerId === target.ownerServerId &&
        identity.value.puuid === target.puuid &&
        identity.value.sgpServerId === target.sgpServerId &&
        scope?.ownerPuuid === archiveScope.value?.ownerPuuid &&
        scope?.ownerServerId === archiveScope.value?.ownerServerId &&
        toValue(options.active) &&
        availability.value.ready,
      finish: () => {
        if (foreground && controller === single) {
          singleBusy.value = false
          single = null
        }
        if (!foreground && controller === batch) {
          progress.value.phase = 'idle'
          batch = null
        }
      }
    }
  }

  function updateSummaries(values: SgpGameSummaryLol[]) {
    summaries = new Map(values.map((summary) => [summary.json.gameId, summary]))
    candidates.value = values
      .map((summary) => getReviewCandidate(summary, identity.value.puuid))
      .filter((candidate): candidate is ReviewCandidate => candidate !== null)
      .sort((a, b) => b.gameCreation - a.gameCreation || b.gameId - a.gameId)
  }
  // Writes are serialized by archive.ts. A later successful write of another game
  // must not hide a disk error or lose the earlier game when the user presses Retry.
  const unsaved = new Map<number, ReviewMatch>()
  function syncArchiveStatus() {
    archiveStatus.value = unsaved.size ? 'error' : 'saved'
    archiveError.value = unsaved.size ? `还有 ${unsaved.size} 场未能保存到本机，请重试保存` : ''
  }

  async function persistMatches(values: ReviewMatch[], scope = archiveScope.value) {
    if (!scope || values.length === 0) return
    const isCurrentScope = () => JSON.stringify(scope) === JSON.stringify(archiveScope.value)
    const currentSequence = isCurrentScope() ? ++archiveSequence : -1
    if (isCurrentScope()) archiveStatus.value = 'saving'
    try {
      const saved = await writeReviewArchive(settings, scope, values)
      if (!isCurrentScope() || currentSequence < 0) return
      for (const match of values) unsaved.delete(match.meta.gameId)
      if (currentSequence !== archiveSequence) return
      archivedMatches.value = saved.map((record) => record.match)
    } catch {
      if (!isCurrentScope() || currentSequence < 0) return
      for (const match of values) {
        // Keep only the data used by the archive, never hold whole timelines on a disk error.
        unsaved.set(match.meta.gameId, {
          ...match,
          frames: [],
          participants: [],
          moments: [],
          report: undefined
        })
        if (unsaved.size > MAX_REVIEW_ARCHIVE_GAMES) unsaved.delete(unsaved.keys().next().value!)
      }
      if (currentSequence !== archiveSequence) return
    }
    syncArchiveStatus()
  }

  /**
   * @param keepShown leave the list on screen while reading: a second read of the same archive
   */
  async function loadArchive(keepShown = false) {
    const scope = archiveScope.value
    const currentSequence = ++archiveSequence
    if (!keepShown) {
      archivedMatches.value = []
      unsaved.clear()
      archiveError.value = ''
    }
    if (!scope) {
      archiveStatus.value = 'idle'
      return
    }
    if (!keepShown) archiveStatus.value = 'loading'
    try {
      const stored = await readReviewArchive(settings, scope)
      if (currentSequence !== archiveSequence) return
      archivedMatches.value = stored.map((record) => record.match)
      syncArchiveStatus()
    } catch {
      if (currentSequence !== archiveSequence) return
      archiveStatus.value = 'error'
      archiveError.value = '长期档案读取失败，请重试；当前仍可读取服务器战绩'
    }
  }

  async function scanInto(run: NonNullable<ReturnType<typeof begin>>) {
    progress.value.phase = 'history'
    progress.value.target = 500
    const refreshing = historyReady.value
    const result = await loader.scanHistory(run.target, run.signal, (scanned, skipped, partial) => {
      if (!run.current()) return
      progress.value.scanned = scanned
      progress.value.skipped = skipped
      // Keep the previous complete list until the replacement is ready.
      if (refreshing) return
      historyReady.value = true
      historyScanned = scanned
      historySkipped = skipped
      historyTruncated = true
      updateSummaries(partial)
    })
    if (!run.current()) return false
    if (result.failure) {
      const blocked = result.failure.kind === 'access' || result.failure.kind === 'rateLimited'
      const message = refreshing
        ? '已保留上次列表。'
        : result.scanned
          ? '已取得的部分仍可分析。'
          : '请重试。'
      batchError.value = `历史读取未完成：${result.failure.reason}。${message}`
      if (refreshing || !result.scanned || blocked) return false
    }
    updateSummaries(result.summaries)
    historyReady.value = true
    progress.value.scanned = result.scanned
    progress.value.skipped = result.skipped
    progress.value.truncated = result.truncated
    historyTruncated = result.truncated
    historyScanned = result.scanned
    historySkipped = result.skipped
    return true
  }

  async function scanHistory() {
    const run = begin('history')
    if (!run) return
    try {
      await scanInto(run)
    } catch (cause) {
      if (run.current() && !isReviewAbort(cause)) batchError.value = '战绩读取失败，请重试'
    } finally {
      run.finish()
    }
  }

  function syncCandidate(match: ReviewMatch) {
    const { meta } = match
    const index = candidates.value.findIndex((other) => other.gameId === meta.gameId)
    if (index < 0) return
    const candidate = candidates.value[index]
    if (
      candidate.championId === meta.championId &&
      candidate.opponentChampionId === meta.opponentChampionId &&
      candidate.position === meta.position &&
      candidate.win === meta.win &&
      candidate.queueId === meta.queueId &&
      candidate.patch === meta.patch &&
      candidate.gameCreation === meta.gameCreation
    )
      return
    // A corrected result may have been fetched while an older history page was still open.
    summaries.delete(meta.gameId)
    const next = candidates.value.slice()
    next[index] = meta
    candidates.value = next.sort((a, b) => b.gameCreation - a.gameCreation || b.gameId - a.gameId)
  }

  function upsertMatch(match: ReviewMatch) {
    const id = match.meta.gameId
    failures.value = failures.value.filter((failure) => failure.gameId !== id)
    matches.value = [...matches.value.filter((m) => m.meta.gameId !== id), match].sort(
      (a, b) => b.meta.gameCreation - a.meta.gameCreation || b.meta.gameId - a.meta.gameId
    )
  }

  function withPriorItems(value: ReviewMatch) {
    const previous = archivedMatches.value.find((game) => game.meta.gameId === value.meta.gameId)
    const retained = retainReviewItems(value, previous)
    // Even if a prior timing was restored, the live report may still lack item names.
    return retained !== value && retained.digest
      ? { ...retained, digest: { ...retained.digest, itemsKnown: false } }
      : retained
  }

  async function runBatch(
    run: NonNullable<ReturnType<typeof begin>>,
    ids: number[],
    previous: ReviewMatch[] = []
  ) {
    interruption.value = null
    progress.value = {
      ...progress.value,
      phase: 'timelines',
      target: ids.length,
      attempted: 0,
      succeeded: 0,
      failed: 0
    }
    failures.value = []
    matches.value = previous
    const additions = new Map<number, ReviewMatch>()
    completedBatch = additions
    let next = 0
    // When all timelines are already in memory, awaits alone only schedule microtasks.
    // Let the renderer paint progress and handle Stop between short bursts of parsing.
    let yieldAt = performance.now() + 8
    let pause: Promise<void> | undefined
    // Do not enqueue sixty downloads before a foreground request can get a slot.
    async function worker() {
      while (run.current() && next < ids.length) {
        if (pause || performance.now() >= yieldAt) {
          pause ??= new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
            yieldAt = performance.now() + 8
            pause = undefined
          })
          await pause
          continue
        }
        const gameId = ids[next++]
        // A foreground read may already have completed a queued game.
        if (matches.value.some((match) => match.meta.gameId === gameId)) {
          progress.value.attempted++
          progress.value.succeeded++
          continue
        }
        const result = await loader.loadMatch(run.target, gameId, run.signal, summaries.get(gameId))
        if (!run.current()) return
        progress.value.attempted++
        if (result.ok) {
          const match = withPriorItems(result.match)
          if (!matches.value.some((m) => m.meta.gameId === gameId)) {
            syncCandidate(match)
            if (selectedMatch.value?.meta.gameId === gameId) selectedMatch.value = match
            additions.set(gameId, match)
            upsertMatch(match)
          }
          progress.value.succeeded++
        } else {
          progress.value.failed++
          failures.value = [...failures.value, result.failure]
          if (result.failure.kind === 'access' || result.failure.kind === 'rateLimited') {
            batchError.value = result.failure.reason
            cancelBatch('unavailable')
            return
          }
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker))
    } finally {
      if (completedBatch === additions) completedBatch = null
      // Single reads save themselves. Only write new batch results, even after cancellation.
      await persistMatches([...additions.values()], run.archiveScope)
    }
  }

  async function analyze(filter: ReviewFilter, limit: 20 | 40 | 60 = 20) {
    const run = begin('timelines')
    if (!run) return
    try {
      if (!historyReady.value && !(await scanInto(run))) return
      if (!run.current()) return
      const eligible = candidates.value.filter((candidate) =>
        matchesReviewCandidate(candidate, filter)
      )
      const safeLimit = [20, 40, 60].includes(limit) ? limit : 20
      lastRequested.value = eligible.slice(0, safeLimit).map((candidate) => candidate.gameId)
      progress.value.scanned = historyScanned
      progress.value.skipped = historySkipped
      progress.value.truncated = historyTruncated || eligible.length > safeLimit
      await runBatch(run, lastRequested.value)
    } catch (cause) {
      if (run.current() && !isReviewAbort(cause))
        batchError.value = '分析未完成，请重试；已取得的对局仍可查看'
    } finally {
      run.finish()
    }
  }

  async function loadMatch(gameId: number, refresh = false, provided?: SgpGameSummaryLol) {
    const same = selectedMatch.value?.meta.gameId === gameId
    if (!same) selectedMatch.value = null
    const run = begin('single')
    if (!run) return null
    const card = !refresh && !provided ? takeReviewCard(run.target, gameId) : undefined
    const summary = provided ?? card?.summary ?? summaries.get(gameId)
    if (refresh) summaries.delete(gameId)
    const known = !!same || archivedMatches.value.some((m) => m.meta.gameId === gameId)
    try {
      const result = await loader.loadMatch(
        run.target,
        gameId,
        run.signal,
        summary,
        refresh,
        true,
        known,
        card?.details
      )
      if (!run.current()) return null
      if (!result.ok) {
        singleError.value = result.failure.reason
        return null
      }
      const match = withPriorItems(result.match)
      selectedMatch.value = match
      syncCandidate(match)
      if (lastRequested.value.includes(gameId)) upsertMatch(match)
      // The map is also the data saved after the batch: never re-save a stale copy.
      completedBatch?.delete(gameId)
      await persistMatches([match], run.archiveScope)
      return run.current() ? match : null
    } catch (cause) {
      if (run.current() && !isReviewAbort(cause)) singleError.value = '对局读取失败，请重试'
      return null
    } finally {
      run.finish()
    }
  }

  async function retryFailed() {
    const ids = unfinished.value
    if (!ids.length || batchBusy.value) return
    const previous = [...matches.value]
    const run = begin('timelines')
    if (!run) return
    progress.value.scanned = historyScanned
    progress.value.skipped = historySkipped
    progress.value.truncated = historyTruncated
    try {
      await runBatch(run, ids, previous)
    } catch (cause) {
      if (run.current() && !isReviewAbort(cause)) batchError.value = '重试未完成，请检查网络后重试'
    } finally {
      run.finish()
    }
  }

  async function retryArchive() {
    const values = [...unsaved.values()]
    if (values.length) await persistMatches(values)
    else await loadArchive(true)
  }

  watch(
    () => JSON.stringify([identity.value, archiveScope.value]),
    () => {
      cancel()
      summaries = new Map()
      candidates.value = []
      matches.value = []
      selectedMatch.value = null
      failures.value = []
      singleError.value = ''
      batchError.value = ''
      interruption.value = null
      historyInterrupted.value = false
      completedBatch = null
      historyReady.value = false
      historyScanned = 0
      historySkipped = 0
      historyTruncated = false
      lastRequested.value = []
      progress.value = initialProgress()
      void loadArchive()
    },
    { immediate: true }
  )
  watch(
    () => toValue(options.active),
    (active) => {
      if (!active) {
        cancel('closed')
      } else {
        // [lolps] 复盘台在整个运行期只创建一次，档案原来只在换账号时读。再次打开时重读一遍，
        // 关着的这段时间里自动存档的对局才会出现在「本机积累」里。
        void loadArchive(true)
      }
    }
  )
  watch(
    () => availability.value.ready,
    (ready) => {
      if (!ready) {
        if (singleBusy.value) singleError.value = availability.value.reason
        if (progress.value.phase === 'history') batchError.value = availability.value.reason
        cancel(availability.value.kind === 'token' ? 'token' : 'unavailable')
      }
    }
  )
  onScopeDispose(() => cancel('closed'))

  return {
    availability,
    candidates,
    historyReady,
    matches,
    selectedMatch,
    archivedMatches,
    archiveStatus,
    archiveError,
    progress,
    failures,
    error,
    busy,
    singleBusy,
    batchBusy,
    singleError,
    batchError,
    interruption,
    historyInterrupted,
    remaining,
    cancelSingle,
    cancelBatch,
    scanHistory,
    analyze,
    loadMatch,
    retryFailed,
    retryArchive,
    cancel
  }
}
