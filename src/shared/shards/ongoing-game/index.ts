import type { AggregatedAnalysis } from '@shared/data-adapter/analysis/player'
import type { AggregatedTeamAnalysis } from '@shared/data-adapter/analysis/team'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import type { ParsedRole } from '@shared/utils/ranked'

export * from './reload'
export * from './settings'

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
    !['Abort', 'Aborted', 'Remake'].includes(game.endOfGameResult as string)
  )
}

export interface OngoingGameDraftHistory {
  source: 'sgp' | 'lcu'
  queueId: OngoingGameDraftQueueId
  scannedCount: number
  scanLimit: number
  data: LcuOrSgpGameSummary[]
}

export type OngoingGameDraftHistoryStatus = 'waiting' | 'loading' | 'loaded' | 'error'

export interface OngoingGameAnalysis {
  players: Record<string, AggregatedAnalysis>
  teams: Record<string, AggregatedTeamAnalysis>
}

export interface OngoingGameSimplifiedChampMastery {
  championId: number
  championLevel: number
  championPoints: number
  championSeasonMilestone: number
  highestGrade: string
  lastPlayTime: number
}

export interface OngoingGamePositionAssignment {
  position: string
  role: ParsedRole | null
  isAutofilled: boolean
}

export interface AdditionalResult {
  teams: Record<string, string[]>
  selections: Record<string, number>
  teamParticipantGroups: Record<string, number>
  spells: Record<string, { spell1Id: number; spell2Id: number }>
  positions: Record<string, OngoingGamePositionAssignment>
}

interface QueryStageGameInfo {
  queueId: number
  queueType: string
  gameMode: string
  gameId: number
}

export interface QueryStageChampSelect {
  phase: 'champ-select'
  gameInfo: QueryStageGameInfo
}

export interface QueryStageInGame {
  phase: 'in-game'
  gameInfo: QueryStageGameInfo
}

export interface QueryStageLobby {
  phase: 'lobby'
  gameInfo: {
    queueId: number
    queueType: string
  }
}

export interface QueryStageDraft {
  phase: 'draft'
  gameInfo: {
    queueId: number
    queueType: string
  }
}

export interface QueryStageUnavailable {
  phase: 'unavailable'
  gameInfo: null
}

export type QueryStage =
  | QueryStageChampSelect
  | QueryStageLobby
  | QueryStageInGame
  | QueryStageLobby
  | QueryStageUnavailable
  | QueryStageDraft

export interface DraftOptions {
  gameModeKind: 'cherry' | 'normal'
  queueId: number
  puuid: string | null
  teams: Record<string, string[]>
  championSelections: Record<string, number>
  positions: Record<
    string,
    {
      selected: string
      primary: string
      secondary: string
    }
  > | null
}
