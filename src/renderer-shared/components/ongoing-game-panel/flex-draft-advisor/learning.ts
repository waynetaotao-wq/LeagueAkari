import type { DraftOpponentGuess } from '@shared/shards/draft-journal'

import type { DraftLearningGame } from './learning-history'

const DAY = 86_400_000
const HALF_LIFE = 30 * DAY
const WINDOW = 48
// Within the replay window a separate short trend loses 20% per eligible check.
const TREND_DECAY = 0.8
const MIN_REPLAYS = 8
const MIN_LOCAL = 4
const MIN_WEIGHT = 3
const MAX_PICK = 0.012
const MAX_BAN = 0.12
const MAX_GUESS = 0.08
const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value))

export type LearningChannel = 'pick' | 'ban' | 'opponent'
export type LearningStatus = 'collecting' | 'checking' | 'active' | 'paused'
export interface LearningCheck {
  status: LearningStatus
  tested: number
  needed: number
  /** Mean squared error on earlier-to-later replays, never a forecast of extra wins. */
  baseline: number | null
  adjusted: number | null
  /** Upper bound on how much of the proposed correction can be used (0..1). */
  strength: number
}
export interface DraftLearning {
  games: number
  withGold: number
  matchup: (own: number, enemy: number) => PersonalMatchup | null
  using: (champion: number) => PersonalMatchup | null
  facing: (champion: number) => PersonalRecord | null
  checks: Record<LearningChannel, LearningCheck>
  pick: (own: number, enemy: number) => number
  ban: (enemy: number, shown?: number) => number
  opponent: (guess: DraftOpponentGuess) => number
}

interface PersonalRecord {
  games: number
  wins: number
}
export interface PersonalMatchup extends PersonalRecord {
  goldSamples: number
  medianGold10: number | null
}

function personalMatchups(games: readonly DraftLearningGame[]) {
  const own = new Map<number, DraftLearningGame[]>()
  const enemy = new Map<number, PersonalRecord>()
  const pairs = new Map<string, DraftLearningGame[]>()
  const add = <K>(table: Map<K, DraftLearningGame[]>, key: K, game: DraftLearningGame) => {
    const rows = table.get(key)
    if (rows) rows.push(game)
    else table.set(key, [game])
  }
  for (const game of games) {
    const facing = enemy.get(game.opponent) ?? { wins: 0, games: 0 }
    facing.games++
    if (game.won) facing.wins++
    enemy.set(game.opponent, facing)
    add(own, game.own, game)
    add(pairs, `${game.own}:${game.opponent}`, game)
  }
  const summarize = <K>(table: Map<K, DraftLearningGame[]>) => {
    const results = new Map<K, PersonalMatchup>()
    for (const [key, rows] of table) {
      const gold = rows
        .flatMap((g) => (validGold(g.gold10) ? [g.gold10] : []))
        .sort((a, b) => a - b)
      const count = gold.length
      const mid = Math.floor(count / 2)
      const medianGold10 =
        count < 3 ? null : count % 2 ? gold[mid] : (gold[mid] + gold[mid - 1]) / 2
      results.set(key, {
        games: rows.length,
        wins: rows.filter((g) => g.won).length,
        goldSamples: count,
        medianGold10
      })
    }
    return (key: K) => results.get(key) ?? null
  }
  const matchup = summarize(pairs)
  return {
    matchup: (champion: number, opponent: number) => matchup(`${champion}:${opponent}`),
    using: summarize(own),
    facing: (champion: number) => enemy.get(champion) ?? null
  }
}
function validGold(value?: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && Math.abs(value) <= 20_000
}

/** A fixed-size, out-of-sample check, independent for each kind of correction. */
class Replay {
  private scores: { before: number; after: number; shift: number; at: number }[] = []

  test(at: number, before: number, shift: number | null, positive: boolean) {
    if (shift === null || Math.abs(shift) < 1e-7) return
    const y = Number(positive)
    const after = Math.min(1, Math.max(0, before + shift))
    this.scores.push({
      before: (before - y) ** 2,
      after: (after - y) ** 2,
      shift: after - before,
      at
    })
  }

  check(now: number, needed = MIN_REPLAYS): LearningCheck {
    const recent = this.scores.filter((row) => now - row.at <= 45 * DAY).slice(-WINDOW)
    const tested = recent.length
    const baseline = tested ? recent.reduce((sum, v) => sum + v.before, 0) / tested : null
    const adjusted = tested ? recent.reduce((sum, v) => sum + v.after, 0) / tested : null
    // A tiny change of rounding cannot authorize an adjustment. Also stop on a reversal in
    // the last eight eligible predictions, even when older results are still flattering.
    const tail = recent.slice(-needed)
    const reversal = tail.reduce((sum, v) => sum + v.after - v.before, 0) > 0
    // For a binary outcome, Var(delta squared error) <= shift^2 at each step. Require a
    // margin over the noise of these paired comparisons. This guard is a heuristic, not
    // a significance test: the outcomes are neither randomized nor necessarily independent.
    let dispersion = 0
    let recentGain = 0
    let recentDispersion = 0
    for (const row of recent) {
      dispersion += row.shift ** 2
      recentGain = TREND_DECAY * recentGain + row.before - row.after
      recentDispersion = TREND_DECAY ** 2 * recentDispersion + row.shift ** 2
    }
    const noise = Math.sqrt(dispersion)
    const gain = ((baseline ?? 0) - (adjusted ?? 0)) * tested
    const margin = ((needed === MIN_LOCAL ? 1.25 : 2) * noise) / Math.max(1, tested)
    // An old streak never earns a permanent full-size change. Fade before the
    // hard reversal cutoff, with the same rule for either direction.
    const strength =
      noise && recentDispersion
        ? Math.max(
            0,
            Math.min(
              1,
              (gain / noise - 1) / 1.7,
              (recentGain / Math.sqrt(recentDispersion) - 0.25) / 1.35
            )
          )
        : 0
    const status = !tested
      ? 'collecting'
      : tested < needed
        ? 'checking'
        : gain / tested >= Math.max(0.0003, margin) && !reversal && strength > 0
          ? 'active'
          : 'paused'
    return {
      status,
      tested,
      needed,
      baseline,
      adjusted,
      strength: status === 'active' ? strength : 0
    }
  }
}

// A good result for a practiced champion cannot authorize changing the score of a new
// one. Test each proposed direction as well, including when a trend changes sign.
class LocalReplays {
  private readonly groups = new Map<string, Replay>()
  private key(group: string | number, shift: number) {
    return group + ':' + Math.sign(shift)
  }

  test(
    group: string | number,
    at: number,
    before: number,
    shift: number | null,
    positive: boolean
  ) {
    if (!shift) return
    const key = this.key(group, shift)
    const replay = this.groups.get(key) ?? new Replay()
    replay.test(at, before, shift, positive)
    this.groups.set(key, replay)
  }

  supported(now: number, overall: LearningCheck) {
    const approved = new Map<string, number>()
    if (overall.strength) {
      for (const [key, replay] of this.groups) {
        const local = replay.check(now, MIN_LOCAL)
        if (local.strength) approved.set(key, Math.min(overall.strength, local.strength))
      }
    }
    return (group: string | number, shift: number | null) => {
      if (!shift) return 0
      const factor = approved.get(this.key(group, shift))
      return factor ? shift * factor : 0
    }
  }
}

/** Time-discounted count and sum. At each replay only older rows have contributed. */
class Evidence {
  count = 0
  sum = 0
  private at = 0

  moveTo(time: number) {
    if (this.at !== time) {
      const factor = 2 ** (-(time - this.at) / HALF_LIFE)
      this.count *= factor
      this.sum *= factor
      this.at = time
    }
    return this
  }

  add(value: number) {
    this.sum += value
    this.count++
  }
}

function evidenceBy<K>() {
  const table = new Map<K, Evidence>()
  return (key: K, now: number) => {
    let cell = table.get(key)
    if (!cell) {
      cell = new Evidence()
      table.set(key, cell)
    }
    return cell.moveTo(now)
  }
}

function groupOf({ source, probability }: DraftOpponentGuess) {
  return `${source}:${probability < 0.5 ? 'low' : probability < 0.8 ? 'mid' : 'high'}`
}

function canCheck(guess: DraftOpponentGuess) {
  return (
    ['mixed', 'locked', 'assignment', 'history'].includes(guess.source) &&
    Number.isSafeInteger(guess.championId) &&
    guess.championId > 0 &&
    (guess.runnerUp === undefined ||
      (guess.runnerUp >= 0 &&
        guess.runnerUp <= guess.probability &&
        guess.runnerUp + guess.probability <= 1.000001)) &&
    Number.isFinite(guess.probability) &&
    guess.probability >= 0.1 &&
    guess.probability < 0.9
  )
}

/**
 * Scores are deliberately in the units of the existing ranker. Own results are compared to
 * this person's lane baseline and discounted for the 120-game prior already in familiarity.
 * Pair results are residuals relative to playing that champion, never an extra raw win rate.
 * Ban candidates learn about the difficulty of the opponents actually faced, not the outcome
 * of bans that prevented a matchup. No unplayed champion receives a win or a loss.
 */
export function learnDraft(history: readonly DraftLearningGame[], now: number): DraftLearning {
  const games = history
    .filter(
      (g) =>
        g.created < now &&
        g.created >= now - 90 * DAY &&
        Number.isSafeInteger(g.endedAt) &&
        g.endedAt > g.created &&
        g.endedAt <= now
    )
    .sort((a, b) => a.created - b.created)
  const lane = new Evidence()
  const champion = evidenceBy<number>()
  const pair = evidenceBy<string>()
  const opponent = evidenceBy<number>()
  const playedAgainst = new Map<number, Set<number>>()
  const reliability = evidenceBy<string>()
  const pick = new Replay()
  const ban = new Replay()
  const guess = new Replay()
  const ownChecks = new LocalReplays()
  const pairChecks = new LocalReplays()
  const enemyChecks = new LocalReplays()
  const confidenceChecks = new LocalReplays()

  const expectation = (id: number, at: number) => {
    const all = lane.moveTo(at)
    const own = champion(id, at)
    const base = (all.sum + 8) / (all.count + 16)
    // The smoothed base predicts a result. Subtract the observed average for a
    // relative advantage, or a whole-pool streak would boost every champion.
    const residual = all.count ? own.sum - (all.sum / all.count) * own.count : 0
    const familiar = residual / (own.count + 120)
    return { own, residual, familiar, before: base + familiar }
  }
  const pickParts = (id: number, enemy: number, at: number) => {
    const { own, residual, familiar } = expectation(id, at)
    if (lane.count < 8 || own.count < MIN_WEIGHT) return { form: 0, specific: 0 }
    const matchup = pair(`${id}:${enemy}`, at)
    const form = lane.count - own.count < MIN_WEIGHT ? 0 : residual / (own.count + 64) - familiar
    const specific =
      matchup.count < MIN_WEIGHT || own.count - matchup.count < MIN_WEIGHT
        ? 0
        : (matchup.sum - (matchup.count * own.sum) / own.count) / (matchup.count + 100)
    return { form: clamp(form, MAX_PICK), specific: clamp(specific, MAX_PICK) }
  }
  const banShift = (enemy: number, at: number) => {
    const seen = opponent(enemy, at)
    if (
      lane.moveTo(at).count < 8 ||
      seen.count < MIN_WEIGHT ||
      lane.count - seen.count < MIN_WEIGHT
    )
      return null
    // Compare with today's lane average, controlling for which champions the
    // player actually used against this opponent. Everything here predates at.
    let residual = seen.sum - (lane.sum / lane.count) * seen.count
    for (const own of playedAgainst.get(enemy) ?? []) {
      residual -= pair(`${own}:${enemy}`, at).count * expectation(own, at).familiar
    }
    return clamp(residual / (seen.count + 80), MAX_BAN / 6)
  }
  const guessShift = (row: DraftOpponentGuess, at: number) => {
    if (!canCheck(row)) return null
    const prior = reliability(groupOf(row), at)
    if (prior.count < MIN_WEIGHT) return null
    const second = row.runnerUp ?? 0
    const floor = Math.max(0.1, second / (1 - row.probability + second) + 1e-9)
    const shift = Math.min(
      Math.max(0, 0.894 - row.probability),
      Math.max(
        Math.min(0, floor - row.probability),
        clamp(prior.sum / (prior.count + 24), MAX_GUESS)
      )
    )
    return Math.abs(shift) < 1e-6 ? null : shift
  }

  // A second linked account can start a game while this one is still being played.
  // Release results strictly in finish order, only after every forecast at that instant.
  const finished = [...games].sort((a, b) => a.endedAt - b.endedAt)
  let index = 0
  function release(until: number) {
    while (index < finished.length && finished[index].endedAt < until) {
      const g = finished[index++]
      const time = g.endedAt
      const y = Number(g.won)
      lane.moveTo(time).add(y)
      champion(g.own, time).add(y)
      pair(`${g.own}:${g.opponent}`, time).add(y)
      opponent(g.opponent, time).add(y)
      const choices = playedAgainst.get(g.opponent) ?? new Set<number>()
      choices.add(g.own)
      playedAgainst.set(g.opponent, choices)
      const row = g.guess
      if (row && canCheck(row))
        reliability(groupOf(row), time).add(Number(row.championId === g.opponent) - row.probability)
    }
  }
  for (const g of games) {
    const time = g.created
    release(time)
    const before = expectation(g.own, time).before
    const { form, specific } = pickParts(g.own, g.opponent, time)
    const combined = clamp(form + specific, MAX_PICK)
    pick.test(time, before, combined, g.won)
    ownChecks.test(g.own, time, before, form, g.won)
    pairChecks.test(`${g.own}:${g.opponent}`, time, before + form, combined - form, g.won)
    const difficulty = banShift(g.opponent, time)
    ban.test(time, before, difficulty, g.won)
    enemyChecks.test(g.opponent, time, before, difficulty, g.won)
    const row = g.guess
    if (row) {
      const confidence = guessShift(row, time)
      const hit = row.championId === g.opponent
      guess.test(time, row.probability, confidence, hit)
      confidenceChecks.test(groupOf(row), time, row.probability, confidence, hit)
    }
  }
  release(now + 1)
  const checks = { pick: pick.check(now), ban: ban.check(now), opponent: guess.check(now) }
  const ownSupported = ownChecks.supported(now, checks.pick)
  const pairSupported = pairChecks.supported(now, checks.pick)
  const enemySupported = enemyChecks.supported(now, checks.ban)
  const confidenceSupported = confidenceChecks.supported(now, checks.opponent)
  return {
    games: games.length,
    withGold: games.filter((g) => validGold(g.gold10)).length,
    ...personalMatchups(games),
    checks,
    pick(own, enemy) {
      if (checks.pick.status !== 'active') return 0
      const { form, specific } = pickParts(own, enemy, now)
      const combined = clamp(form + specific, MAX_PICK)
      const permitted = ownSupported(own, form) + pairSupported(`${own}:${enemy}`, combined - form)
      // Conflicting local evidence can veto a general bonus (and vice versa). It
      // may never create a bonus or a penalty that has not passed both checks.
      return permitted * combined > 0 ? clamp(permitted, Math.abs(combined)) : 0
    },
    ban(enemy, shown) {
      if (checks.ban.status !== 'active') return 0
      const difficulty = enemySupported(enemy, banShift(enemy, now))
      if (!difficulty) return 0
      // Do not import a difficulty learned on the rest of the pool when the
      // declared champion has repeatedly done the opposite against this opponent.
      if (shown) {
        const direct = pair(`${shown}:${enemy}`, now)
        if (direct.count >= MIN_WEIGHT && (direct.sum / direct.count - 0.5) * difficulty <= 0)
          return 0
      }
      return -6 * difficulty
    },
    opponent: (row) =>
      checks.opponent.status === 'active'
        ? confidenceSupported(groupOf(row), guessShift(row, now))
        : 0
  }
}
