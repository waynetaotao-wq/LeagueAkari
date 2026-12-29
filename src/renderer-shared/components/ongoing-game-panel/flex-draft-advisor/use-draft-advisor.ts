import { useOngoingGameProvider } from '@renderer-shared/providers/ongoing-game'
import type { OngoingGameProviderValue } from '@renderer-shared/providers/ongoing-game/types'
import { useInstance } from '@renderer-shared/shards'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { opggPopulation } from '@renderer-shared/utils/opgg-population'
import { type DraftAdviceRecordDto, matchesDraftSeat } from '@shared/shards/draft-journal'
import type { DraftReviewGame } from '@shared/shards/draft-journal/review'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { calibrateOpponent, pickKind } from './advice-journal'
import {
  type DraftMeta,
  blindCandidates,
  buildBlindTargetPool,
  extendCandidates,
  opponentChampionId,
  rankBlindBans
} from './blind-model'
import { learnDraft } from './learning'
import { draftLearningGames } from './learning-history'
import { DraftMatchupLoader, type DraftMatchups } from './matchup-loader'
import {
  type ChampionMastery,
  DRAFT_HISTORY_QUEUES,
  type DraftContext,
  type DraftRankingOptions,
  type DraftRole,
  type PlayerHistory,
  buildTargetPool,
  combineMastery,
  getDraftContext,
  inferRole,
  pickCandidates,
  pickCounterExposure,
  rankBans,
  rankPicks,
  readOwnHistory,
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

/** The user's other accounts they ticked as their own, and what the client says they mastered. */
export interface DraftOwnAccountsSource {
  linked: readonly string[]
  mastery: Readonly<Record<string, Readonly<Record<number, ChampionMastery>> | undefined>>
}

export interface DraftAdvisorOptions {
  journal?: {
    enabled: () => boolean
    available: () => boolean
    revision: () => number
    query: () => Promise<DraftAdviceRecordDto[]>
    review?: () => Promise<DraftReviewGame[]>
  }
  /** The ongoing game data; injected from the surrounding provider when left out. */
  game?: OngoingGameProviderValue
  /** [lolps] "These are mine too": read on every use, so ticking and unticking apply at once. */
  ownAccounts?: () => DraftOwnAccountsSource | null | undefined
}

export type DraftAdvisor = ReturnType<typeof useDraftAdvisor>

export function useDraftAdvisor(options: DraftAdvisorOptions = {}) {
  const game = options.game ?? useOngoingGameProvider()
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
  const context = computed(() => {
    const seat = leagueClient.champSelect.session
    const me = leagueClient.summoner.me
    if ((me && me.puuid !== game.selfPuuid) || !matchesDraftSeat(seat, game.selfPuuid)) return null
    return getDraftContext(game, seat)
  })
  // Hold the reference time for recency fixed throughout a select. Identical cards must not
  // get a different score every time the client sends a timer tick or the switch is toggled.
  const draftTime = ref(Date.now())
  watch(
    () => context.value?.key,
    () => {
      draftTime.value = Date.now()
    },
    { flush: 'sync' }
  )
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
  // [lolps] The user's own other accounts, ticked by the user. One that sits in this very
  // champion select is being played by somebody else right now and is not the user's record.
  const linkedAccounts = computed(() => {
    const current = context.value
    if (!current) return []
    // Compared with the seats the client itself lists (flex shows the teammates); the main
    // process applies the same rule before it reads anything.
    const session = leagueClient.champSelect.session
    const seated = new Set(
      [...(session?.myTeam ?? []), ...(session?.theirTeam ?? [])].map((member) => member.puuid)
    )
    return [...new Set(options.ownAccounts?.()?.linked ?? [])]
      .filter((puuid) => puuid && puuid !== current.self.puuid && !seated.has(puuid))
      .sort()
  })
  /** The games read for a player in this draft's queue; undefined until they are in. */
  const draftGames = (puuid: string) => {
    const entry = game.draftMatchHistory[puuid]
    return entry?.queueId === context.value?.queueId ? entry.data : undefined
  }
  const histories = computed<Record<string, PlayerHistory>>(() => {
    const current = context.value
    if (!current) return {}
    const queues = DRAFT_HISTORY_QUEUES[current.queueId]
    const now = draftTime.value
    return Object.fromEntries(
      historyPlayers.value.map((player) => [
        player.puuid,
        player.puuid === current.self.puuid && linkedAccounts.value.length
          ? readOwnHistory(
              [current.self.puuid, ...linkedAccounts.value].map((puuid) => ({
                puuid,
                history: draftGames(puuid)
              })),
              now,
              queues
            )
          : readPlayerHistory(player.puuid, draftGames(player.puuid), now, queues)
      ])
    )
  })
  // Which lane this account plays is asked of the account itself first: a one-trick's other
  // account says what the person plays most, not where this account is put.
  const ownAccountRole = computed(() => {
    const current = context.value
    if (!current || !linkedAccounts.value.length) return null
    return inferRole(
      readPlayerHistory(
        current.self.puuid,
        draftGames(current.self.puuid),
        draftTime.value,
        DRAFT_HISTORY_QUEUES[current.queueId]
      )
    )
  })
  const role = computed(
    () =>
      selectedRole.value ??
      context.value?.self.position ??
      ownAccountRole.value ??
      inferRole(histories.value[context.value?.self.puuid ?? ''])
  )
  // One read per history change, even when the main panel isn't mounted. Never keep an old
  // account's data on screen during a switch, or accept late reads after a seat/link changed.
  const records = shallowRef<DraftAdviceRecordDto[] | null>(null)
  const recordScope = computed(() =>
    context.value && options.journal?.available()
      ? JSON.stringify([
          context.value.key,
          leagueClient.auth?.region,
          leagueClient.auth?.rsoPlatformId,
          linkedAccounts.value
        ])
      : null
  )
  watch(
    [recordScope, () => options.journal?.revision()],
    ([scope], previous, onCleanup) => {
      if (!scope || previous?.[0] !== scope) records.value = null
      if (!scope || !options.journal) return
      let valid = true
      onCleanup(() => {
        valid = false
      })
      void options.journal
        .query()
        .then((rows) => {
          if (valid && recordScope.value === scope) records.value = rows
        })
        .catch(() => {
          if (valid) records.value = null
        })
    },
    { immediate: true, flush: 'sync' }
  )
  // Do not rebuild the replay model on timer ticks, hovers or new enemy locks.
  const learningQueue = computed(() => context.value?.queueId)
  // Solo and flex are the only draft queues archived by Review Studio. Re-read only
  // for a new select / account group, not when the evolving draft bumps its revision.
  const archived = shallowRef<DraftReviewGame[] | null>([])
  const catalogue = computed(() => Object.keys(leagueClient.gameData.champions).join(','))
  const archiveScope = computed(() => {
    const flow = leagueClient.gameflow.session
    const queueId = learningQueue.value
    if (
      !recordScope.value ||
      !options.journal?.enabled() ||
      !options.journal.review ||
      (queueId !== 420 && queueId !== 440) ||
      !catalogue.value ||
      leagueClient.gameflow.phase !== 'ChampSelect' ||
      flow?.phase !== 'ChampSelect' ||
      flow.gameData?.queue?.id !== queueId
    )
      return null
    return JSON.stringify([
      recordScope.value,
      flow.gameData?.gameId,
      leagueClient.champSelect.session?.gameId,
      catalogue.value
    ])
  })
  watch(
    archiveScope,
    (scope, _, onCleanup) => {
      if (!scope || !options.journal?.review) {
        archived.value = []
        return
      }
      archived.value = null
      let live = true
      onCleanup(() => {
        live = false
      })
      void options.journal
        .review()
        .then((rows) => {
          if (live && archiveScope.value === scope) archived.value = rows
        })
        .catch(() => {
          if (live) archived.value = []
        })
    },
    { immediate: true, flush: 'sync' }
  )
  // The game being drafted, which the learning set must not contain. Only the champion select
  // names it. [lolps] The stage's id is no substitute: it is the client's game-flow game id,
  // which during a champion select still belongs to the game before (or is 0), and that game is
  // a finished one the learning should count.
  const learningGame = computed(() => {
    const select = leagueClient.champSelect.session?.gameId
    return select && select > 0 ? select : 0
  })
  const learningAccounts = computed<string[]>((previous) => {
    const ids = game.selfPuuid ? [game.selfPuuid, ...linkedAccounts.value] : []
    return previous?.length === ids.length && ids.every((id, i) => id === previous[i])
      ? previous
      : ids
  })
  const learning = computed(() => {
    const queueId = learningQueue.value
    if (
      !options.journal?.enabled() ||
      !recordScope.value ||
      !queueId ||
      !role.value ||
      !records.value ||
      !archived.value ||
      !ownHistorySettled.value
    )
      return null
    const now = draftTime.value
    const games = draftLearningGames(
      { queueId, role: role.value, gameId: learningGame.value, now },
      records.value,
      learningAccounts.value.map((puuid) => {
        const entry = game.draftMatchHistory[puuid]
        return { puuid, history: entry?.queueId === queueId ? entry.data : undefined }
      }),
      archived.value
    )
    return learnDraft(games, now)
  })
  const rawTarget = computed(() => {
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
  const target = computed(() =>
    context.value && rawTarget.value
      ? calibrateOpponent(context.value, rawTarget.value, learning.value)
      : null
  )
  const currentScope = computed(() =>
    context.value && role.value
      ? `${context.value.key}:${role.value}:${population.value?.bracket ?? ''}`
      : null
  )
  /** The own record is in, or is known not to come: only then is "too few champions" a fact. */
  const ownHistorySettled = computed(() => {
    const current = context.value
    if (!current) return false
    // The ticked accounts belong to the same record: it is settled when all of them are.
    return [current.self.puuid, ...linkedAccounts.value].every((puuid) => {
      const state = game.draftMatchHistoryLoadingState[puuid]
      return (
        state === 'error' ||
        (state !== 'loading' &&
          state !== 'waiting' &&
          game.draftMatchHistory[puuid]?.queueId === current.queueId)
      )
    })
  })
  /**
   * [lolps] The local player's champion mastery: practice the recent ranked games do not show.
   * With ticked accounts it is the person's mastery over all of them (see combineMastery); it
   * counts as known once the logged-in account's has arrived.
   */
  const ownMastery = computed(() => {
    const own = game.selfPuuid ? (game.championMastery[game.selfPuuid] ?? null) : null
    if (!own || !linkedAccounts.value.length) return own
    const mastery = options.ownAccounts?.()?.mastery ?? {}
    return combineMastery([own, ...linkedAccounts.value.map((puuid) => mastery[puuid])])
  })
  /** Every account's mastery is in: nothing that is added now is replaced a second later. */
  const ownMasterySettled = computed(() => {
    const mastery = options.ownAccounts?.()?.mastery ?? {}
    return Boolean(ownMastery.value) && linkedAccounts.value.every((puuid) => mastery[puuid])
  })
  /**
   * [lolps] How much of the own pool the ticked accounts add, for the line under the title: how
   * many of them added games, how many games, and how many added nothing but champion mastery.
   * Null when nothing is ticked.
   */
  const linkedEvidence = computed(() => {
    const current = context.value
    if (!current || !linkedAccounts.value.length) return null
    const linked = histories.value[current.self.puuid]?.linked
    const mastery = options.ownAccounts?.()?.mastery ?? {}
    // The other accounts' mastery only counts once the logged-in account's own is known.
    const combined = ownMastery.value !== null
    return {
      ticked: linkedAccounts.value.length,
      accounts: linked?.accounts ?? 0,
      games: linked?.games ?? 0,
      masteryOnly: linkedAccounts.value.filter(
        (puuid, index) =>
          combined &&
          !(linked?.byAccount[index] ?? 0) &&
          Object.values(mastery[puuid] ?? {}).some((entry) => entry.championPoints > 0)
      ).length
    }
  })
  const candidatesFor = (current: DraftContext) => {
    const own = histories.value[current.self.puuid]
    // Older mains and lane suggestions fill in for a small pool. While the record or the
    // mastery is still being read the pool only looks small, and what is added now would be
    // replaced a second later; the mastery gets the same short wait as the rank.
    const lanes =
      ownHistorySettled.value && (ownMasterySettled.value || rankWaited.value) ? meta.value : null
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
          draftTime.value,
          false
        )
  }
  const candidates = computed(() => (context.value ? candidatesFor(context.value) : []))
  /**
   * [lolps] The champion I am showing without having locked it in (hover / declared intent),
   * and what it would be on the list if I were not showing it: one of my own, an older main, a
   * suggestion of the lane's statistics — or nothing ('shown'): then it is a card only because
   * I put it there, which says what I mean to pick and not what is advised.
   */
  const shownCandidate = computed(() => {
    const current = context.value
    const championId = current?.self.hoverChampionId ?? 0
    if (!current || !championId || current.self.lockedChampionId > 0) return null
    const twin = candidatesFor({ ...current, self: { ...current.self, hoverChampionId: 0 } }).find(
      (candidate) => candidate.championId === championId
    )
    return { championId, kind: twin ? pickKind(twin) : ('shown' as const) }
  })
  const samples = computed(() =>
    resultScope.value === currentScope.value ? result.value.samples : {}
  )
  const counterExposure = computed(() =>
    context.value && target.value ? pickCounterExposure(context.value, target.value) : 0
  )
  const rankingOptions = computed<DraftRankingOptions>(() => ({
    learning: learning.value,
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
      leagueClient.champSelect.disabledChampionIds,
      learning.value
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
    [...historyPlayers.value.map((p) => p.puuid), ...linkedAccounts.value].some(
      (puuid) => game.draftMatchHistoryLoadingState[puuid] === 'loading'
    )
  )
  const historyStatuses = computed<Record<string, DraftHistoryStatus>>(() =>
    Object.fromEntries(
      historyPlayers.value.map((player) => {
        // The local player's record is the logged-in account together with the ticked ones.
        const accounts =
          player.puuid === context.value?.self.puuid
            ? [player.puuid, ...linkedAccounts.value]
            : [player.puuid]
        const states = accounts.map((puuid) => game.draftMatchHistoryLoadingState[puuid])
        const busy = (['loading', 'waiting', 'error'] as const).find((state) =>
          states.includes(state)
        )
        const status: DraftHistoryStatus =
          busy ??
          (accounts.every(
            (puuid) => game.draftMatchHistory[puuid]?.queueId === context.value?.queueId
          )
            ? histories.value[player.puuid]?.games > 0
              ? 'ready'
              : 'empty'
            : 'pending')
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
    learning,
    records,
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
    linkedAccounts,
    linkedEvidence,
    shownCandidate,
    ownHistorySettled,
    historyLoading,
    historyStatuses,
    historyScans,
    retryHistories,
    retry
  }
}
