import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'

/**
 * [lolps] 选人助手支持的队列：积分五排 710、召唤师峡谷 Clash 700（对手身份可见，读得到战绩），
 * 以及单双排位 420、灵活排位 440（对手身份不可见，只读本人自己的战绩）。
 */
export type OngoingGameDraftQueueId = 700 | 710 | 420 | 440

/** 对手身份不可见的队列。 */
export const ONGOING_GAME_BLIND_DRAFT_QUEUES: readonly number[] = [420, 440]

/**
 * 每种选人模式下，哪些队列的对局算作英雄池的证据，以及一局算多少。
 * 队伍模式场次很少，单排的对局按一半的分量补充；身份不可见的两种排位里，本人的英雄池就是
 * 自己的排位对局。主进程按它决定读哪些队列，界面按它决定每局的分量。
 */
export const ONGOING_GAME_DRAFT_HISTORY_QUEUES: Record<
  OngoingGameDraftQueueId,
  Readonly<Record<number, number>>
> = {
  710: { 710: 1, 420: 0.5 },
  700: { 700: 1, 420: 0.5 },
  420: { 420: 1, 440: 1 },
  440: { 420: 1, 440: 1 }
}

/**
 * 分量不足一局的队列只是补充：本模式自己的对局少于这个数时才算进去，够了就只看本模式。
 */
export const ONGOING_GAME_DRAFT_SUPPLEMENT_BELOW_GAMES = 20
/** How many solo queue games fill in a thin team-mode record at most. */
export const ONGOING_GAME_DRAFT_SUPPLEMENT_GAMES = 30
/** How far back a game still describes what a player plays. */
export const ONGOING_GAME_DRAFT_HISTORY_DAYS = 90

/**
 * [lolps] The part of "does this game say something about a player's pool" that needs no
 * player: a real, finished Summoner's Rift game of the last ninety days. The reader of the
 * histories and the loader that decides whether more have to be requested must count the same
 * games, so both ask here.
 */
export function isDraftHistoryGame(
  game:
    | {
        gameId?: unknown
        mapId?: unknown
        gameMode?: unknown
        gameCreation?: unknown
        gameDuration?: unknown
        endOfGameResult?: unknown
      }
    | null
    | undefined,
  now: number
): boolean {
  if (!game) return false
  const created = game.gameCreation
  const duration = game.gameDuration
  return (
    game.mapId === 11 &&
    game.gameMode === 'CLASSIC' &&
    typeof created === 'number' &&
    Number.isFinite(created) &&
    created >= now - ONGOING_GAME_DRAFT_HISTORY_DAYS * 86_400_000 &&
    created <= now &&
    typeof duration === 'number' &&
    Number.isFinite(duration) &&
    duration >= 300 &&
    Number.isSafeInteger(game.gameId) &&
    (game.gameId as number) > 0 &&
    !/abort|remake/i.test(String(game.endOfGameResult ?? ''))
  )
}

/**
 * [lolps] What a failed request may say in the log: its HTTP status and error code, nothing more.
 * The address of a history request names the account it is about, and the app's formatted error
 * repeats that address, so neither the error itself nor any player id belongs in a log line.
 */
export function describeDraftRequestFailure(error: unknown): string {
  const source = (typeof error === 'object' && error !== null ? error : {}) as {
    response?: { status?: unknown }
    code?: unknown
    name?: unknown
  }
  const status = source.response?.status
  const parts = [
    typeof status === 'number' && Number.isInteger(status) ? `status=${status}` : '',
    typeof source.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(source.code)
      ? `code=${source.code}`
      : ''
  ].filter(Boolean)
  if (parts.length) return parts.join(' ')
  return typeof source.name === 'string' && /^[A-Za-z]{1,40}$/.test(source.name)
    ? `error=${source.name}`
    : 'error=unknown'
}

export const DRAFT_ROLES = ['top', 'jungle', 'middle', 'bottom', 'utility'] as const
export type DraftRole = (typeof DRAFT_ROLES)[number]

export function draftRole(value?: string | null): DraftRole | null {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (normalized === 'mid') return 'middle'
  if (normalized === 'adc' || normalized === 'bot') return 'bottom'
  if (normalized === 'support') return 'utility'
  return DRAFT_ROLES.includes(normalized as DraftRole) ? (normalized as DraftRole) : null
}

/** [lolps] Count the same player, result and unique game in the loader and in the draft. */
export function validDraftGames(
  puuid: string,
  history: LcuOrSgpGameSummary[],
  now: number,
  evidence: Readonly<Record<number, number>>
) {
  const records: Array<{
    gameId: number
    created: number
    championId: number
    win: boolean
    role: DraftRole | null
    queueId: number
  }> = []
  if (!puuid) return records
  for (const entry of history) {
    const game = entry.source === 'sgp' ? entry.data?.json : entry.data
    if (
      !game ||
      !((evidence[game.queueId] ?? 0) > 0) ||
      !isDraftHistoryGame(game, now) ||
      entry.gameId !== game.gameId
    )
      continue

    let championId: number | undefined
    let win: boolean | undefined
    let role: DraftRole | null = null
    if (entry.source === 'sgp') {
      const participants = entry.data.json.participants
      if (
        !Array.isArray(participants) ||
        participants.some((p) => p?.gameEndedInEarlySurrender === true)
      )
        continue
      const players = participants.filter((p) => p?.puuid === puuid)
      if (players.length !== 1) continue
      championId = players[0].championId
      win = players[0].win
      role = draftRole(players[0].teamPosition)
    } else {
      const { participants, participantIdentities } = entry.data
      if (
        !Array.isArray(participants) ||
        !Array.isArray(participantIdentities) ||
        participants.some((p) => p?.stats?.gameEndedInEarlySurrender === true)
      )
        continue
      const identities = participantIdentities.filter((p) => p?.player?.puuid === puuid)
      if (identities.length !== 1) continue
      const id = identities[0].participantId
      if (
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        participantIdentities.filter((p) => p?.participantId === id).length !== 1
      )
        continue
      const players = participants.filter((p) => p?.participantId === id)
      if (players.length !== 1) continue
      championId = players[0].championId
      win = players[0].stats?.win
      // LCU summaries do not reliably identify modern team positions.
    }
    if (!Number.isInteger(championId) || !championId || championId < 1 || typeof win !== 'boolean')
      continue
    records.push({
      gameId: game.gameId,
      created: game.gameCreation,
      championId,
      win,
      role,
      queueId: game.queueId
    })
  }
  const unique = new Map<number, { record: (typeof records)[number]; roles: Set<DraftRole> }>()
  const conflicting = new Set<number>()
  for (const record of records) {
    const previous = unique.get(record.gameId)
    if (!previous) {
      unique.set(record.gameId, {
        record,
        roles: new Set(record.role ? [record.role] : [])
      })
      continue
    }
    if (
      previous.record.created !== record.created ||
      previous.record.championId !== record.championId ||
      previous.record.queueId !== record.queueId ||
      previous.record.win !== record.win
    )
      conflicting.add(record.gameId)
    if (record.role) previous.roles.add(record.role)
  }
  // Resolve repeated evidence before the unique-game limit; input order cannot choose a result.
  return [...unique.values()]
    .filter(({ record }) => !conflicting.has(record.gameId))
    .map(({ record, roles }) => ({
      ...record,
      role: roles.size === 1 ? [...roles][0] : null
    }))
}
