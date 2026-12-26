import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import {
  DRAFT_JOURNAL_MAX_RECORDS,
  type DraftAdviceRecordDto,
  type DraftJournalQueueId,
  type DraftOpponentGuess,
  type DraftOutcome,
  draftGameEndedAt,
  plausibleDraftStart,
  readDraftOutcome,
  trustedLockGuess
} from '@shared/shards/draft-journal'
import type { DraftReviewGame } from '@shared/shards/draft-journal/review'
import {
  type DraftRole,
  ONGOING_GAME_DRAFT_HISTORY_DAYS,
  draftRole,
  validDraftGames
} from '@shared/shards/ongoing-game/draft-history'

export interface DraftLearningGame {
  created: number
  endedAt: number
  own: number
  opponent: number
  won: boolean
  /** An exact archived 10-minute snapshot only. Zero is a real tie. */
  gold10?: number
  /** Only the unadjusted guess the advisor actually made when I locked. */
  guess: DraftOpponentGuess | null
}

interface LearningScope {
  queueId: DraftJournalQueueId
  role: DraftRole
  gameId: number
  now: number
}

type Result = DraftOutcome & { laneOpponentChampionId: number }

/** Never infer a position from the order of a roster or the champion's usual lane. */
function usable(outcome: DraftOutcome | null, role: DraftRole): outcome is Result {
  if (!outcome || outcome.playedRole !== role || !['win', 'loss'].includes(outcome.result))
    return false
  const { ownChampionId, laneOpponentChampionId, enemyChampionIds } = outcome
  return Boolean(
    Number.isSafeInteger(ownChampionId) &&
    ownChampionId > 0 &&
    laneOpponentChampionId &&
    enemyChampionIds.includes(laneOpponentChampionId) &&
    !enemyChampionIds.includes(ownChampionId) &&
    enemyChampionIds.length === 5 &&
    new Set(enemyChampionIds).size === 5 &&
    enemyChampionIds.every((id) => Number.isSafeInteger(id) && id > 0)
  )
}

/**
 * The existing, already authorized own-history scan can warm up personal matchups even before
 * the first recorded draft. It cannot tell us what anybody recommended or guessed back then.
 * A journal row and a history summary of one game must never become two training examples.
 */
export function draftLearningGames(
  scope: LearningScope,
  records: readonly DraftAdviceRecordDto[],
  accounts: readonly { puuid: string; history?: LcuOrSgpGameSummary[] }[],
  archive: readonly DraftReviewGame[] = []
): DraftLearningGame[] {
  const { queueId, role, gameId, now } = scope
  const earliest = now - ONGOING_GAME_DRAFT_HISTORY_DAYS * 86_400_000
  const played = new Map<number, { outcome: Result; created: number }>()
  const disputed = new Set<number>()
  const byId = new Map(records.filter((r) => r.gameId).map((r) => [r.gameId, r]))
  const historyOwners = new Map<number, string>()
  const archiveById = new Map<number, DraftReviewGame>()
  const ownIds = new Set(accounts.map((account) => account.puuid).filter(Boolean))
  const inScope = (id: number, created: number) =>
    Number.isSafeInteger(id) &&
    id > 0 &&
    id !== gameId &&
    Number.isSafeInteger(created) &&
    created >= earliest &&
    created < now

  for (const row of archive) {
    const id = row.gameId
    // This includes games in which two linked accounts played at once in different roles.
    // Do not allow filtering by role to hide the duplicate and pick one side arbitrarily.
    if (row.disputed === true || archiveById.has(id)) disputed.add(id)
    archiveById.set(id, row)
    if (
      !inScope(id, row.created) ||
      row.queueId !== queueId ||
      row.role !== role ||
      !Number.isSafeInteger(row.endedAt) ||
      row.endedAt < row.created + 300_000 ||
      row.endedAt > now ||
      !Number.isSafeInteger(row.own) ||
      row.own <= 0 ||
      !Number.isSafeInteger(row.opponent) ||
      row.opponent <= 0 ||
      row.own === row.opponent ||
      typeof row.won !== 'boolean'
    )
      disputed.add(id)
  }

  const facts = new Map<number, { created: number; own: number; won: boolean }>()
  for (const { puuid, history } of accounts) {
    if (!history?.length || !puuid) continue
    for (const entry of history) {
      const id = entry.gameId
      if (!Number.isSafeInteger(id) || id <= 0 || id === gameId) continue
      const data = entry.source === 'sgp' ? entry.data?.json : entry.data
      if (!data) continue
      const record = byId.get(id)
      const saved = archiveById.get(id)
      const owner = historyOwners.get(id)
      historyOwners.set(id, puuid)
      if (
        (owner && owner !== puuid) ||
        !inScope(id, data.gameCreation) ||
        data.gameId !== id ||
        data.queueId !== queueId ||
        data.mapId !== 11 ||
        data.gameMode !== 'CLASSIC' ||
        (data.gameDuration != null &&
          (!Number.isFinite(data.gameDuration) || data.gameDuration < 300)) ||
        /abort|remake/i.test(data.endOfGameResult ?? '') ||
        (record && !plausibleDraftStart(data.gameCreation, record.createdAt))
      ) {
        disputed.add(id)
        continue
      }
      // Check each copy before deduplication. A contradictory but incomplete copy
      // must not be hidden by the fact that it could never become a training row.
      const [game] = validDraftGames(puuid, [entry], now, { [queueId]: 1 })
      const known = record?.outcome
      if (game) {
        const previous = facts.get(id) ?? saved
        if (
          previous &&
          (previous.created !== game.created ||
            previous.own !== game.championId ||
            previous.won !== game.win)
        )
          disputed.add(id)
        facts.set(id, { created: game.created, own: game.championId, won: game.win })
      }
      if (
        game &&
        known &&
        (game.championId !== known.ownChampionId ||
          game.win !== (known.result === 'win') ||
          (game.role && game.role !== role))
      ) {
        disputed.add(id)
        continue
      }
      if (entry.source !== 'sgp') {
        if (
          (Array.isArray(entry.data.participants) &&
            entry.data.participants.some((p) => p?.stats?.gameEndedInEarlySurrender)) ||
          (Array.isArray(entry.data.participantIdentities) &&
            entry.data.participantIdentities.some(
              (p) => p?.player?.puuid !== puuid && ownIds.has(p?.player?.puuid)
            ))
        )
          disputed.add(id)
        continue
      }
      const json = entry.data.json
      const end = draftGameEndedAt(json)
      const participants = Array.isArray(json.participants) ? json.participants : []
      const who = participants.filter((row) => row?.puuid === puuid)
      const person = who[0]
      const reported = draftRole(person?.teamPosition)
      if (
        (end !== null &&
          (!Number.isSafeInteger(end) || end > now || end < data.gameCreation + 300_000)) ||
        (json.gameEndTimestamp > 0 && json.gameEndTimestamp <= data.gameCreation) ||
        who.length !== 1 ||
        participants.some(
          (row) =>
            row?.gameEndedInEarlySurrender || (row?.puuid !== puuid && ownIds.has(row?.puuid))
        ) ||
        (person &&
          saved &&
          (saved.created !== data.gameCreation ||
            (person.championId > 0 && person.championId !== saved.own) ||
            (typeof person.win === 'boolean' && person.win !== saved.won))) ||
        (reported && reported !== role) ||
        (person &&
          known &&
          ((person.championId > 0 && person.championId !== known.ownChampionId) ||
            (typeof person.win === 'boolean' && person.win !== (known.result === 'win'))))
      ) {
        disputed.add(id)
        continue
      }
      if (!game || !end) continue
      const outcome = readDraftOutcome(json, puuid)
      const expectedEnemy = saved?.opponent ?? known?.laneOpponentChampionId
      if (
        expectedEnemy &&
        outcome &&
        ((outcome.laneOpponentChampionId && expectedEnemy !== outcome.laneOpponentChampionId) ||
          (outcome.enemyChampionIds.length === 5 &&
            !outcome.enemyChampionIds.includes(expectedEnemy)))
      )
        disputed.add(id)
      if (
        !usable(outcome, role) ||
        game.role !== role ||
        game.championId !== outcome.ownChampionId ||
        game.win !== (outcome.result === 'win')
      )
        continue
      const previous = played.get(game.gameId)
      if (
        previous &&
        (previous.created !== game.created ||
          previous.outcome.endedAt !== end ||
          !agrees(previous.outcome, outcome))
      ) {
        disputed.add(game.gameId)
        continue
      }
      played.set(game.gameId, { outcome, created: game.created })
    }
  }

  const observations = new Map<number, DraftLearningGame>()
  const journal = new Set<number>()
  const add = (
    id: number,
    created: number,
    result: Result,
    guess: DraftOpponentGuess | null,
    completedAt?: number
  ) => {
    const endedAt = result.endedAt ?? completedAt
    if (!endedAt || !Number.isSafeInteger(endedAt) || endedAt <= created || endedAt > now) return
    observations.set(id, {
      created,
      endedAt,
      own: result.ownChampionId,
      opponent: result.laneOpponentChampionId,
      won: result.result === 'win',
      guess
    })
  }
  for (const record of records) {
    const { gameId: id, createdAt, completedAt, status, queueId: queue, advice, outcome } = record
    if (!id) continue
    // A duplicate, an open draft or a conflicting result cannot be rescued by pulling a win
    // out of the same game through a second route.
    if (journal.has(id)) disputed.add(id)
    journal.add(id)
    if (
      !inScope(id, createdAt) ||
      queue !== queueId ||
      status !== 'done' ||
      !outcome ||
      (outcome.endedAt !== undefined &&
        (!Number.isSafeInteger(outcome.endedAt) ||
          outcome.endedAt <= createdAt ||
          outcome.endedAt > now)) ||
      advice.queueId !== queue ||
      advice.mode !== (queue === 420 || queue === 440 ? 'blind' : 'scouted') ||
      (advice.gameId && advice.gameId !== id) ||
      advice.role !== role ||
      (advice.pick.atLock &&
        (advice.pick.atLock.role !== role ||
          advice.pick.atLock.championId !== outcome.ownChampionId)) ||
      advice.pick.own !== outcome.ownChampionId ||
      outcome.result === 'remake'
    )
      continue
    const other = played.get(id)
    if (other && !agrees(outcome, other.outcome)) continue
    // LCU-only summaries may lack both positions. Reuse a full summary of the same game
    // only when it agrees with everything already known.
    const actual = other?.outcome ?? outcome
    // The client may return just my own result, with no roles or opponents. A validated
    // self archive can supply that matchup, but cannot attest to the other four enemies
    // or the guess I saw before locking. Never invent a full lineup for trustedLockGuess.
    const saved = archiveById.get(id)
    if (
      !other &&
      saved &&
      !disputed.has(id) &&
      outcome.playedRole === null &&
      outcome.laneOpponentChampionId === null &&
      outcome.enemyChampionIds.length === 0 &&
      outcome.ownChampionId === saved.own &&
      outcome.result === (saved.won ? 'win' : 'loss') &&
      plausibleDraftStart(saved.created, createdAt) &&
      !advice.allBans.includes(saved.own) &&
      !advice.allBans.includes(saved.opponent) &&
      !advice.enemyPicks.includes(saved.own) &&
      (advice.enemyPicks.length < 5 || advice.enemyPicks.includes(saved.opponent))
    ) {
      const confirmed = outcome.endedAt ?? completedAt
      if (
        confirmed &&
        Number.isSafeInteger(confirmed) &&
        confirmed > createdAt &&
        confirmed <= now &&
        saved.endedAt <= confirmed + 10_000
      ) {
        observations.set(id, {
          created: createdAt,
          endedAt: Math.max(confirmed, saved.endedAt),
          own: saved.own,
          opponent: saved.opponent,
          won: saved.won,
          guess: null
        })
      }
      continue
    }
    if (
      !usable(actual, role) ||
      advice.allBans.some(
        (id) => id === actual.ownChampionId || actual.enemyChampionIds.includes(id)
      ) ||
      advice.enemyPicks.some((id) => !actual.enemyChampionIds.includes(id))
    )
      continue
    const guess = trustedLockGuess({ ...record, outcome: actual })
    add(
      id,
      createdAt,
      actual,
      guess &&
        guess.probability > 0 &&
        (advice.pick.lockedAt ?? Infinity) < (actual.endedAt ?? completedAt ?? now)
        ? { ...guess, probability: guess.originalProbability ?? guess.probability }
        : null,
      completedAt
    )
  }
  for (const [id, { created, outcome }] of played) {
    if (!journal.has(id)) add(id, created, outcome, null)
  }
  for (const [id, row] of archiveById) {
    if (disputed.has(id)) continue
    const existing = observations.get(id)
    if (existing) {
      if (
        existing.own !== row.own ||
        existing.opponent !== row.opponent ||
        existing.won !== row.won ||
        (journal.has(id)
          ? !plausibleDraftStart(row.created, existing.created)
          : existing.created !== row.created)
      ) {
        disputed.add(id)
        continue
      }
    } else if (journal.has(id)) {
      // Never reinstate a draft rejected for a swap, ambiguity or incomplete confirmation.
      continue
    }
    const sample = existing ?? {
      created: row.created,
      endedAt: row.endedAt,
      own: row.own,
      opponent: row.opponent,
      won: row.won,
      guess: null
    }
    // Archive uses creation + duration. A later finish in the match history can
    // include loading time. A snapshot from beyond a known finish is impossible.
    const knownEnd = played.get(id)?.outcome.endedAt ?? byId.get(id)?.outcome?.endedAt
    if (
      row.gold10 !== null &&
      Number.isSafeInteger(row.gold10) &&
      row.endedAt - row.created >= 600_000 &&
      (!knownEnd || row.endedAt <= knownEnd + 10_000)
    )
      sample.gold10 = row.gold10
    observations.set(id, sample)
  }
  for (const id of disputed) observations.delete(id)
  return [...observations.entries()]
    .sort(([a, x], [b, y]) => x.created - y.created || a - b)
    .slice(-DRAFT_JOURNAL_MAX_RECORDS)
    .map(([, sample]) => sample)
}

function agrees(first: DraftOutcome, second: Result) {
  return (
    first.ownChampionId === second.ownChampionId &&
    first.result === second.result &&
    (!first.playedRole || first.playedRole === second.playedRole) &&
    (!first.laneOpponentChampionId ||
      first.laneOpponentChampionId === second.laneOpponentChampionId) &&
    first.enemyChampionIds.every((id) => second.enemyChampionIds.includes(id))
  )
}
