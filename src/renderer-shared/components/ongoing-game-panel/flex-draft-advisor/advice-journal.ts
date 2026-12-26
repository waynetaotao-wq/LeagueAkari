/**
 * [lolps] 把选人助手「此刻面板上显示的内容」变成两样东西：
 *
 * - 一条选人记录（存进本机，赛后用来看建议准不准）；
 * - 一份精简的建议（给英雄数据窗口里的那一条用）。
 *
 * 两者都只从面板自己用的那一份计算结果里取，不另算一遍：面板第一排卡片是什么，这里就是什么。
 * 推测的对位和卡片上的对位数字也由这里的同一个函数给出，面板和别的窗口因此不会说出不一样的话。
 * 内容只有英雄编号、分数和固定代码。
 */
import type { OpggPopulation } from '@renderer-shared/utils/opgg-population'
import {
  DRAFT_ADVICE_MAX_PICKS,
  DRAFT_ADVICE_SHOWN,
  DRAFT_OPPONENT_MIN_PROBABILITY,
  type DraftAdviceBan,
  type DraftAdviceLook,
  type DraftAdviceSnapshot,
  type DraftAdviceSummary,
  type DraftPickKind,
  type DraftStatisticsState,
  SETTLED_OPPONENT_PROBABILITY,
  advanceDraftAdvice,
  draftKeyForSession
} from '@shared/shards/draft-journal'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import { computed, watch } from 'vue'

import type { BlindBanAdvice, DraftMeta } from './blind-model'
import type { DraftLearning } from './learning'
import type { DraftMatchups } from './matchup-loader'
import type {
  BanAdvice,
  DraftContext,
  DraftRole,
  PickAdvice,
  PoolChampion,
  TargetPool
} from './model'
import type { DraftAdvisor } from './use-draft-advisor'

/** The advisor's results as plain values: exactly what the panel is drawn from. */
export interface DraftAdviceState {
  context: DraftContext
  role: DraftRole | null
  target: TargetPool
  bans: BanAdvice[]
  blindBans: BlindBanAdvice[]
  blindBansPending: boolean
  picks: PickAdvice[]
  /**
   * The champion I am showing without having locked it in, and what it would be on the list if
   * I were not showing it ('shown': nothing, it is a card only because I put it there).
   */
  shownCandidate: { championId: number; kind: DraftPickKind } | null
  /** What the ticked other accounts add to the own pool; null when nothing is ticked. */
  linkedEvidence: { accounts: number; games: number; masteryOnly: number } | null
  historyLoading: boolean
  ownHistorySettled: boolean
  loading: boolean
  failed: boolean
  result: DraftMatchups
  meta: DraftMeta | null
  metaFailed: boolean
  population: Pick<OpggPopulation, 'region' | 'tier' | 'bracket'> | null
}

/**
 * Who the lane opponent probably is, among the champions the other side has locked in.
 * `likely` lists them most likely first, `named` the one or two worth naming, `settled` the
 * champion once it is as good as certain (0 before).
 */
export function guessLaneOpponent(context: DraftContext, target: TargetPool) {
  const lockedIds = new Set(
    context.enemies.map((slot) => slot.lockedChampionId).filter((id) => id > 0)
  )
  const likely = target.champions.filter((row) => lockedIds.has(row.championId))
  const named = likely.filter((row) => row.weight >= DRAFT_OPPONENT_MIN_PROBABILITY).slice(0, 2)
  const top = target.champions[0]
  return {
    // Locked champions that hardly belong in this lane leave it as open as before.
    source:
      context.mode === 'blind' && target.source === 'mixed' && !named.length
        ? ('lane' as const)
        : target.source,
    likely,
    named,
    settled:
      top && top.weight >= SETTLED_OPPONENT_PROBABILITY && lockedIds.has(top.championId)
        ? top.championId
        : 0
  }
}

/**
 * Adjust confidence only. Keep the first locked opponent first, preserve relative odds
 * between all the alternatives (including the unknown mass) and leave player choices,
 * client assignments and settled opponents alone.
 */
export function calibrateOpponent(
  context: DraftContext,
  target: TargetPool,
  learning: DraftLearning | null
) {
  if (!learning || learning.checks.opponent.status !== 'active') return target
  const { named, source, likely } = guessLaneOpponent(context, target)
  const top = named[0]
  if (
    !top ||
    top.weight >= SETTLED_OPPONENT_PROBABILITY ||
    source === 'manual' ||
    source === 'client'
  )
    return target
  const runnerUp = likely[1]?.weight
  const change = learning.opponent({
    source,
    championId: top.championId,
    probability: top.weight,
    runnerUp
  })
  if (!change) return target
  const second = runnerUp ?? 0
  const minimum = second / (1 - top.weight + second)
  const probability = Math.max(minimum + 1e-9, top.weight + change)
  if (Math.abs(top.weight - probability) < 1e-6 || (probability - top.weight) * change <= 0)
    return target
  const scale = (1 - probability) / (1 - top.weight)
  return {
    ...target,
    originalProbability: top.weight,
    players: target.players.map((row) => ({
      ...row,
      weight: row.player.lockedChampionId === top.championId ? probability : row.weight * scale
    })),
    champions: target.champions
      .map((row) => ({ ...row, weight: row === top ? probability : row.weight * scale }))
      .sort((a, b) => b.weight - a.weight || a.championId - b.championId)
  }
}

/** A pick's own numbers against the settled lane opponent, when the statistics have them. */
export function pickVersus(pick: PickAdvice, settledChampionId: number) {
  const row = settledChampionId
    ? pick.rows.find((item) => item.championId === settledChampionId)
    : undefined
  return row && row.winRate !== null && row.games
    ? { championId: row.championId, winRate: row.winRate, games: row.games }
    : null
}

/** Why a candidate is on the list, going by the candidate alone. */
export function pickKind(pick: PoolChampion): DraftPickKind {
  return pick.suggested ? 'suggested' : pick.fromMastery && !pick.games ? 'mastery' : 'own'
}

/**
 * Why a card is on the list as the panel shows it. The champion I am showing is always put
 * there; whether the advisor would have listed it anyway is what `shownCandidate` knows.
 */
function cardKind(state: DraftAdviceState, pick: PickAdvice): DraftPickKind {
  return state.shownCandidate?.championId === pick.championId
    ? state.shownCandidate.kind
    : pickKind(pick)
}

/** The ban cards on screen right now; null while the panel shows no list (yet). */
export function bansOnScreen(state: DraftAdviceState): DraftAdviceBan[] | null {
  const { context } = state
  if (context.banState !== 'active') return null
  if (context.mode === 'blind') {
    if (state.blindBansPending || !state.meta) return null
    return state.blindBans
      .slice(0, DRAFT_ADVICE_SHOWN)
      .map(({ championId, reason, score }) => ({ championId, reason, score }))
  }
  if (!state.bans.length && state.historyLoading) return null
  return state.bans
    .slice(0, DRAFT_ADVICE_SHOWN)
    .map(({ championId, score }) => ({ championId, reason: 'scout' as const, score }))
}

function statisticsOf(state: DraftAdviceState): DraftAdviceLook['statistics'] {
  const loaded = Object.keys(state.result.samples).length
  return {
    lanes: state.meta ? 'ready' : state.metaFailed ? 'failed' : 'loading',
    matchups: state.loading
      ? 'loading'
      : !loaded
        ? state.failed
          ? 'failed'
          : 'none'
        : state.result.failed.length
          ? 'partial'
          : 'ready'
  }
}

/** My own turns in the client's list of actions. Clash captains ban more than once. */
export function draftTurns(session: ChampSelectSession | null, context: DraftContext) {
  const own = (session?.actions ?? [])
    .flat()
    .filter((action) => action.actorCellId === session!.localPlayerCellId)
  const bans = own.filter((action) => action.type === 'ban')
  const picks = own.filter((action) => action.type === 'pick')
  return {
    banTurn: bans.some((action) => action.isInProgress && !action.completed),
    // Somebody who never bans (a Clash member) is done when the team is.
    banDone: bans.length
      ? bans.every((action) => action.completed)
      : context.banState === 'finished',
    ownBans: [
      ...new Set(
        bans
          .filter((action) => action.completed && action.championId > 0)
          .map((action) => action.championId)
      )
    ],
    pickTurn: picks.some((action) => action.isInProgress && !action.completed)
  }
}

/** What is on screen at this moment, as the record takes it. */
export function lookAtDraftAdvice(
  state: DraftAdviceState,
  session: ChampSelectSession | null
): DraftAdviceLook {
  const { context } = state
  const guess = guessLaneOpponent(context, state.target)
  return {
    queueId: context.queueId,
    mode: context.mode,
    role: state.role,
    gameId: session?.gameId && session.gameId > 0 ? session.gameId : 0,
    population: state.population
      ? {
          region: state.population.region,
          tier: state.population.tier,
          bracket: state.population.bracket,
          laneRegion: state.meta?.region ?? null,
          lanePatch: state.meta?.patch ?? null,
          matchupPatch: state.result.patch,
          pooledPatch: state.result.pooledPatch
        }
      : null,
    statistics: statisticsOf(state),
    linked: state.linkedEvidence ?? { accounts: 0, games: 0, masteryOnly: 0 },
    ...draftTurns(session, context),
    bansShown: bansOnScreen(state),
    // While the own record is still being read the cards are not the advice yet.
    picksShown: state.ownHistorySettled
      ? state.picks.slice(0, DRAFT_ADVICE_MAX_PICKS).map((pick) => ({
          championId: pick.championId,
          kind: cardKind(state, pick),
          score: pick.score
        }))
      : null,
    showing: state.shownCandidate?.championId ?? 0,
    opponent: guess.named[0]
      ? {
          championId: guess.named[0].championId,
          source: guess.source,
          probability: guess.named[0].weight,
          ...(guess.likely[1] && guess.named[0].weight < 1
            ? {
                runnerUp:
                  (guess.likely[1].weight *
                    (1 - (state.target.originalProbability ?? guess.named[0].weight))) /
                  (1 - guess.named[0].weight)
              }
            : {}),
          ...(state.target.originalProbability !== undefined
            ? { originalProbability: state.target.originalProbability }
            : {})
        }
      : null,
    ownPick: context.self.lockedChampionId,
    enemyPicks: context.enemies.map((slot) => slot.lockedChampionId).filter((id) => id > 0),
    allBans: [...context.banned]
  }
}

/** The first cards of the panel, for the windows that show the advice in short. */
export function summarizeDraftAdvice(state: DraftAdviceState): DraftAdviceSummary {
  const { context } = state
  const guess = guessLaneOpponent(context, state.target)
  const statistics = statisticsOf(state)
  const listed = bansOnScreen(state)
  const overall: DraftStatisticsState =
    context.mode === 'blind' && statistics.lanes !== 'ready'
      ? statistics.lanes
      : statistics.matchups
  return {
    queueId: context.queueId,
    mode: context.mode,
    role: state.role,
    banState: context.banState,
    bans:
      context.banState !== 'active'
        ? []
        : listed === null
          ? null
          : context.mode === 'blind'
            ? state.blindBans.slice(0, DRAFT_ADVICE_SHOWN).map((ban) => ({
                championId: ban.championId,
                reason: ban.reason,
                laneShare: ban.laneShare,
                winRate: ban.winRate
              }))
            : listed.map((ban) => ({
                championId: ban.championId,
                reason: ban.reason,
                laneShare: null,
                winRate: null
              })),
    picks: state.picks.slice(0, DRAFT_ADVICE_SHOWN).map((pick) => ({
      championId: pick.championId,
      kind: cardKind(state, pick),
      ranked: pick.score !== null,
      outlook: pick.outlook,
      versus: pickVersus(pick, guess.settled)
    })),
    ownPick: context.self.lockedChampionId,
    opponents: guess.named.map((row) => ({ championId: row.championId, probability: row.weight })),
    opponentSource: guess.source,
    ...(state.target.originalProbability !== undefined ||
    state.picks.slice(0, DRAFT_ADVICE_SHOWN).some((row) => row.personalShift) ||
    (listed &&
      [...state.bans, ...state.blindBans]
        .slice(0, DRAFT_ADVICE_SHOWN)
        .some((row) => row.personalShift))
      ? { personalized: true }
      : {}),
    statistics: overall
  }
}

/** Tells one champion select from the next; the main process adds whose it is. */
export function draftKeyOf(context: DraftContext, session: ChampSelectSession | null) {
  return draftKeyForSession(context.queueId, session)
}

/** Where the record and the summary go. */
export interface DraftAdviceSink {
  report(draftKey: string, advice: DraftAdviceSnapshot): void
  publish(summary: DraftAdviceSummary | null): void
}

/** The advisor's refs, read into the plain values above. */
export function readDraftAdviceState(advisor: DraftAdvisor): DraftAdviceState | null {
  const context = advisor.context.value
  const target = advisor.target.value
  if (!context || !target) return null
  return {
    context,
    role: advisor.role.value,
    target,
    bans: advisor.bans.value,
    blindBans: advisor.blindBans.value,
    blindBansPending: advisor.blindBansPending.value,
    picks: advisor.picks.value,
    shownCandidate: advisor.shownCandidate.value,
    linkedEvidence: advisor.linkedEvidence.value,
    historyLoading: advisor.historyLoading.value,
    ownHistorySettled: advisor.ownHistorySettled.value,
    loading: advisor.loading.value,
    failed: advisor.failed.value,
    result: advisor.result.value,
    meta: advisor.meta.value,
    metaFailed: advisor.metaFailed.value,
    population: advisor.population.value
  }
}

/**
 * Follows one advisor for as long as its scope lives: keeps the record of the champion select
 * up to date and hands it, and the summary, to the sink whenever they change.
 *
 * Reconnecting windows start fresh. The main process can put back the stored snapshot after
 * checking both the local account and the live select (mergeDraftAdvice).
 */
export function useDraftAdviceJournal(
  advisor: DraftAdvisor,
  session: () => ChampSelectSession | null,
  sink: DraftAdviceSink,
  now: () => number = () => Date.now()
) {
  let key: string | null = null
  let record: DraftAdviceSnapshot | null = null
  let reported = ''
  let published = 'null'
  const state = computed(() => readDraftAdviceState(advisor))
  watch(
    () => {
      const current = state.value
      const live = session()
      return current
        ? {
            key: draftKeyOf(current.context, live),
            accountKey: current.context.key,
            look: lookAtDraftAdvice(current, live),
            summary: summarizeDraftAdvice(current)
          }
        : null
    },
    (value) => {
      const summary = JSON.stringify(value?.summary ?? null)
      if (summary !== published) {
        published = summary
        sink.publish(value?.summary ?? null)
      }
      // Reconnect to a known game without forgetting the turn the user already saw.
      // A select with no game id, or the next account, has no such continuity.
      if (!value && record?.gameId) return
      if (
        !value ||
        value.accountKey !== key ||
        (record?.gameId && value.look.gameId && value.look.gameId !== record.gameId)
      ) {
        key = value?.accountKey ?? null
        record = null
        reported = ''
      }
      if (!value) return
      record = advanceDraftAdvice(record, value.look, now())
      const text = JSON.stringify(record)
      if (record && text !== reported) {
        reported = text
        sink.report(value.key, record)
      }
    },
    { immediate: true }
  )
}
