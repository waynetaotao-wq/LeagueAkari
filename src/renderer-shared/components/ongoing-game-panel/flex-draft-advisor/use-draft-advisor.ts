import { useOngoingGameProvider } from '@renderer-shared/providers/ongoing-game'
import { useInstance } from '@renderer-shared/shards'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { opggPopulation } from '@renderer-shared/utils/opgg-population'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import {
  type DraftMeta,
  blindCandidates,
  buildBlindTargetPool,
  extendCandidates,
  opponentChampionId,
  rankBlindBans
} from './blind-model'
import { DraftMatchupLoader, type DraftMatchups } from './matchup-loader'
import {
  DRAFT_HISTORY_QUEUES,
  type DraftRankingOptions,
  type DraftRole,
  buildTargetPool,
  getDraftContext,
  inferRole,
  pickCandidates,
  pickCounterExposure,
  rankBans,
  rankPicks,
  readPlayerHistory
} from './model'

export type DraftHistoryStatus = 'loading' | 'error' | 'ready' | 'empty' | 'pending' | 'waiting'

/** How long the first statistics wait for the local player's rank before reading all ranks. */
const RANK_WAIT = 1200
/** How long ban advice waits for the record and the matchup tables it rests on. */
const BAN_SETTLE_WAIT = 4000
const NO_MATCHUPS: DraftMatchups = {
  patch: null,
  pooledPatch: null,
  bracket: null,
  samples: {},
  failed: []
}

export function useDraftAdvisor() {
  const game = useOngoingGameProvider()
  const leagueClient = useLeagueClientStore()
  const loader = new DraftMatchupLoader(useInstance(ChampionDataRenderer))
  const selectedRole = ref<DraftRole | null>(null)
  const selectedOpponent = ref<string | null>(null)
  const comfortable = ref<number[] | null>(null)
  const refresh = ref(0)
  const loading = ref(false)
  const failed = ref(false)
  const result = shallowRef<DraftMatchups>(NO_MATCHUPS)
  const resultScope = ref<string | null>(null)
  const meta = shallowRef<DraftMeta | null>(null)
  const metaFailed = ref(false)
  const context = computed(() => getDraftContext(game, leagueClient.champSelect.session))
  const blind = computed(() => context.value?.mode === 'blind')
  // [lolps] Statistics are read for the local player's own server and rank. The rank arrives a
  // moment after the draft starts; reading "all ranks" first and the right rank a second later
  // would only make the advice jump, so the first read waits briefly for it.
  const rankWaited = ref(false)
  watch(
    () => context.value?.key,
    (key, _, onCleanup) => {
      rankWaited.value = false
      if (!key) return
      const timer = setTimeout(() => (rankWaited.value = true), RANK_WAIT)
      onCleanup(() => clearTimeout(timer))
    },
    { immediate: true, flush: 'sync' }
  )
  const population = computed(() => {
    const current = context.value
    const ownRank = game.selfPuuid ? game.rankedStats[game.selfPuuid] : undefined
    if (!current || !(ownRank || rankWaited.value)) return null
    return opggPopulation(leagueClient.auth, ownRank, current.queueId)
  })
  // Anonymous drafts read only the local player's own history; nobody else is identified.
  const historyPlayers = computed(() =>
    context.value
      ? blind.value
        ? [context.value.self]
        : [...context.value.allies, ...context.value.enemies]
      : []
  )
  watch(
    () => context.value?.key,
    () => {
      selectedRole.value = null
      selectedOpponent.value = null
      comfortable.value = null
    },
    { flush: 'sync' }
  )
  watch(
    () => context.value?.enemies,
    (enemies) => {
      if (!selectedOpponent.value) return
      const championId = opponentChampionId(selectedOpponent.value)
      const stillThere = championId
        ? enemies?.some((slot) => slot.lockedChampionId === championId)
        : enemies?.some((p) => p.puuid === selectedOpponent.value)
      if (!stillThere) selectedOpponent.value = null
    },
    { flush: 'sync' }
  )
  const histories = computed(() => {
    const current = context.value
    return Object.fromEntries(
      current
        ? historyPlayers.value.map((player) => [
            player.puuid,
            readPlayerHistory(
              player.puuid,
              game.draftMatchHistory[player.puuid]?.queueId === current.queueId
                ? game.draftMatchHistory[player.puuid].data
                : undefined,
              Date.now(),
              DRAFT_HISTORY_QUEUES[current.queueId]
            )
          ])
        : []
    )
  })
  const role = computed(
    () =>
      selectedRole.value ??
      context.value?.self.position ??
      inferRole(histories.value[context.value?.self.puuid ?? ''])
  )
  const target = computed(() => {
    const current = context.value
    if (!current) return null
    if (current.mode === 'blind')
      return buildBlindTargetPool(
        current,
        role.value,
        meta.value,
        opponentChampionId(selectedOpponent.value) || null,
        leagueClient.champSelect.disabledChampionIds
      )
    return buildTargetPool(
      current,
      histories.value,
      role.value,
      selectedOpponent.value,
      leagueClient.champSelect.disabledChampionIds
    )
  })
  const currentScope = computed(() =>
    context.value && role.value
      ? `${context.value.key}:${role.value}:${population.value?.bracket ?? ''}`
      : null
  )
  /** The own record is in, or is known not to come: only then is "too few champions" a fact. */
  const ownHistorySettled = computed(() => {
    const current = context.value
    if (!current) return false
    const state = game.draftMatchHistoryLoadingState[current.self.puuid]
    return (
      state === 'error' ||
      (state !== 'loading' &&
        state !== 'waiting' &&
        game.draftMatchHistory[current.self.puuid]?.queueId === current.queueId)
    )
  })
  /** [lolps] The local player's champion mastery: practice the recent ranked games do not show. */
  const ownMastery = computed(() =>
    game.selfPuuid ? (game.championMastery[game.selfPuuid] ?? null) : null
  )
  const candidates = computed(() => {
    const current = context.value
    if (!current) return []
    const own = histories.value[current.self.puuid]
    // Older mains and lane suggestions fill in for a small pool. While the record or the
    // mastery is still being read the pool only looks small, and what is added now would be
    // replaced a second later; the mastery gets the same short wait as the rank.
    const lanes =
      ownHistorySettled.value && (ownMastery.value || rankWaited.value) ? meta.value : null
    return current.mode === 'blind'
      ? blindCandidates(
          current,
          own,
          role.value,
          comfortable.value,
          leagueClient.champSelect.currentPickableChampionIds,
          leagueClient.champSelect.disabledChampionIds,
          lanes,
          ownMastery.value
        )
      : extendCandidates(
          pickCandidates(
            current,
            own,
            role.value,
            comfortable.value,
            leagueClient.champSelect.currentPickableChampionIds,
            leagueClient.champSelect.disabledChampionIds
          ),
          current,
          role.value,
          comfortable.value,
          leagueClient.champSelect.currentPickableChampionIds,
          leagueClient.champSelect.disabledChampionIds,
          lanes,
          ownMastery.value,
          Date.now(),
          false
        )
  })
  const samples = computed(() =>
    resultScope.value === currentScope.value ? result.value.samples : {}
  )
  const counterExposure = computed(() =>
    context.value && target.value ? pickCounterExposure(context.value, target.value) : 0
  )
  const rankingOptions = computed<DraftRankingOptions>(() => ({
    context: context.value ?? undefined,
    selfRole: role.value,
    championRoles: Object.fromEntries(
      Object.values(leagueClient.gameData.champions).map((champion) => [
        champion.id,
        champion.roles
      ])
    ),
    counterExposure: counterExposure.value
  }))
  /** The champion's usual win rate where it is played most: the neutral expectation for a player. */
  const championWinRates = computed(() => {
    const rates: Record<number, number> = {}
    const games: Record<number, number> = {}
    if (!meta.value) return rates
    for (const lane of Object.values(meta.value.lanes))
      for (const row of lane) {
        if (row.winRate === null || (row.games ?? 0) <= (games[row.championId] ?? -1)) continue
        rates[row.championId] = row.winRate
        games[row.championId] = row.games ?? 0
      }
    return rates
  })
  const bans = computed(() => {
    const current = context.value
    if (!current || current.mode === 'blind') return []
    return rankBans(
      current,
      histories.value,
      leagueClient.champSelect.currentBannableChampionIds,
      leagueClient.champSelect.disabledChampionIds,
      current.self.lockedChampionId
        ? [current.self.lockedChampionId]
        : [
            current.self.hoverChampionId,
            ...(comfortable.value ?? candidates.value.map((p) => p.championId))
          ],
      {
        ...rankingOptions.value,
        // The local player's own matchups raise or lower the worth of banning what the likely
        // lane opponent plays; without statistics the ranking is the plain one.
        ...(candidates.value.length && target.value?.players.length
          ? {
              laneThreat: {
                candidates: candidates.value,
                samples: samples.value,
                opponents: target.value.players.map(({ player, weight }) => ({
                  puuid: player.puuid,
                  weight
                }))
              }
            }
          : {}),
        championWinRates: championWinRates.value
      }
    )
  })
  // [lolps] The ban list depends on the player's record and on one matchup table per champion,
  // which arrive one after another in the first seconds. Showing each intermediate list would
  // reshuffle the advice several times while the player is deciding, so it is held back until
  // they are in, but never for long: the ban phase is short.
  const banSettled = ref(false)
  watch(
    () => JSON.stringify([context.value?.key, role.value]),
    (_, __, onCleanup) => {
      banSettled.value = false
      const timer = setTimeout(() => (banSettled.value = true), BAN_SETTLE_WAIT)
      onCleanup(() => clearTimeout(timer))
    },
    { immediate: true, flush: 'sync' }
  )
  const blindBansPending = computed(() => {
    const current = context.value
    if (
      !current ||
      current.mode !== 'blind' ||
      current.banState !== 'active' ||
      !meta.value ||
      banSettled.value
    )
      return false
    if (!ownHistorySettled.value) return true
    const pool = candidates.value.filter((champion) => !champion.suggested)
    return (
      loading.value &&
      pool.some(
        (champion) =>
          !Object.hasOwn(samples.value, champion.championId) &&
          !result.value.failed.includes(champion.championId)
      )
    )
  })
  const blindBans = computed(() => {
    const current = context.value
    if (!current || current.mode !== 'blind' || blindBansPending.value) return []
    return rankBlindBans(
      current,
      role.value,
      candidates.value,
      samples.value,
      meta.value,
      leagueClient.champSelect.currentBannableChampionIds,
      leagueClient.champSelect.disabledChampionIds
    )
  })
  const picks = computed(() =>
    target.value
      ? rankPicks(candidates.value, target.value, samples.value, rankingOptions.value)
      : []
  )
  const championNames = computed(() =>
    Object.fromEntries(Object.values(leagueClient.gameData.champions).map((c) => [c.id, c.name]))
  )
  const pickableIds = computed(() =>
    [...leagueClient.champSelect.currentPickableChampionIds].filter(
      (id) =>
        !leagueClient.champSelect.disabledChampionIds.has(id) &&
        !context.value?.banned.has(id) &&
        !context.value?.locked.has(id) &&
        !context.value?.allyIntents.has(id)
    )
  )
  const playerNames = computed(() =>
    blind.value
      ? {}
      : Object.fromEntries(
          [context.value?.allies ?? [], context.value?.enemies ?? []].flatMap((team) =>
            team.map((p, i) => [p.puuid, game.streamerMode ? `#${i + 1}` : p.name])
          )
        )
  )
  const loadedPlayers = computed(() =>
    blind.value
      ? 0
      : (context.value?.enemies.filter((p) => histories.value[p.puuid]?.games > 0).length ?? 0)
  )
  const historyLoading = computed(() =>
    historyPlayers.value.some((p) => game.draftMatchHistoryLoadingState[p.puuid] === 'loading')
  )
  const historyStatuses = computed<Record<string, DraftHistoryStatus>>(() =>
    Object.fromEntries(
      historyPlayers.value.map((player) => {
        const loadingState = game.draftMatchHistoryLoadingState[player.puuid]
        const status: DraftHistoryStatus =
          loadingState === 'loading' || loadingState === 'error' || loadingState === 'waiting'
            ? loadingState
            : game.draftMatchHistory[player.puuid]?.queueId === context.value?.queueId
              ? histories.value[player.puuid]?.games > 0
                ? 'ready'
                : 'empty'
              : 'pending'
        return [player.puuid, status]
      })
    )
  )
  const historyScans = computed(() =>
    Object.fromEntries(
      historyPlayers.value.flatMap((player) => {
        const entry = game.draftMatchHistory[player.puuid]
        return entry?.queueId === context.value?.queueId ? [[player.puuid, entry]] : []
      })
    )
  )

  function retryHistories() {
    if (context.value) game.retryDraftHistories()
  }

  // The lanes' statistics: what an anonymous draft is judged by, and a neutral expectation for
  // thin personal records in the others.
  watch(
    () =>
      JSON.stringify([
        context.value?.key,
        population.value?.region,
        population.value?.tier,
        refresh.value
      ]),
    (_, __, onCleanup) => {
      const controller = new AbortController()
      metaFailed.value = false
      if (!context.value) {
        meta.value = null
        return
      }
      const group = population.value
      // Still waiting for the rank.
      if (!group) return
      // Another server or rank: what is on screen describes other people's games.
      if (
        meta.value &&
        (meta.value.tier !== group.tier || ![group.region, 'global'].includes(meta.value.region))
      )
        meta.value = null
      void loader
        .loadMeta(controller.signal, group)
        .then((value) => {
          if (controller.signal.aborted) return
          // A failed refresh keeps the statistics already on screen.
          if (value) meta.value = value
          metaFailed.value = !value
        })
        .catch(() => {
          if (!controller.signal.aborted) metaFailed.value = true
        })
      onCleanup(() => controller.abort())
    },
    { immediate: true }
  )

  watch(
    () =>
      JSON.stringify([
        context.value?.key,
        role.value,
        // Anonymous drafts need the tables for the bans too, before anyone has locked in.
        blind.value || target.value?.champions.length
          ? candidates.value.map((p) => p.championId).sort((a, b) => a - b)
          : [],
        population.value?.bracket,
        refresh.value
      ]),
    (_, __, onCleanup) => {
      const controller = new AbortController()
      if (resultScope.value !== currentScope.value) result.value = NO_MATCHUPS
      resultScope.value = currentScope.value
      failed.value = false
      loading.value = false
      const lane = role.value
      const ids = candidates.value.map((p) => p.championId)
      if (
        !context.value ||
        !lane ||
        !ids.length ||
        !(blind.value || target.value?.champions.length)
      ) {
        result.value = NO_MATCHUPS
        return
      }
      loading.value = true
      const bracket = population.value?.bracket
      // Still waiting for the rank that decides which tables fit.
      if (!bracket) return
      // A refresh reads every table again. Until each has arrived, the one already on screen
      // stays (same patch and rank range only): advice must not fall apart and come back
      // because of a routine reload.
      const kept = result.value
      const withKept = (next: DraftMatchups): DraftMatchups =>
        kept.patch !== null && kept.patch === next.patch && kept.bracket === next.bracket
          ? {
              ...next,
              pooledPatch: next.pooledPatch ?? kept.pooledPatch,
              samples: {
                ...Object.fromEntries(
                  ids
                    .filter((id) => Object.hasOwn(kept.samples, id))
                    .map((id) => [id, kept.samples[id]])
                ),
                ...next.samples
              }
            }
          : next
      const timer = setTimeout(async () => {
        try {
          const data = await loader.load(
            lane,
            ids,
            controller.signal,
            (partial) => {
              if (!controller.signal.aborted) result.value = withKept(partial)
            },
            bracket
          )
          if (controller.signal.aborted) return
          result.value = data
          failed.value = data.failed.length > 0 || !data.patch
        } catch {
          if (!controller.signal.aborted) {
            result.value = { ...NO_MATCHUPS, bracket, failed: ids }
            failed.value = true
          }
        } finally {
          if (!controller.signal.aborted) loading.value = false
        }
      }, 250)
      onCleanup(() => {
        clearTimeout(timer)
        controller.abort()
      })
    },
    { immediate: true }
  )
  const interval = setInterval(() => {
    if (context.value) {
      // This interval starts before the first response. Force its scheduled refresh so a
      // still-valid cache does not defer fresh statistics until the next five-minute tick.
      loader.clear()
      refresh.value += 1
    }
  }, 5 * 60_000)
  onScopeDispose(() => clearInterval(interval))

  function retry() {
    // Successful, current-patch samples remain useful; retry only what is absent or expired.
    refresh.value += 1
  }

  return {
    context,
    histories,
    role,
    target,
    bans,
    blindBans,
    blindBansPending,
    picks,
    championNames,
    pickableIds,
    playerNames,
    selectedRole,
    selectedOpponent,
    comfortable,
    loading,
    failed,
    result,
    meta,
    metaFailed,
    population,
    loadedPlayers,
    historyLoading,
    historyStatuses,
    historyScans,
    retryHistories,
    retry
  }
}
