import {
  DRAFT_JOURNAL_MAIN_NAMESPACE,
  isDraftAccountId,
  matchesDraftSeat
} from '@shared/shards/draft-journal'

import type { AkariIpcMain } from '../ipc'
import type { LeagueClientMain } from '../league-client'
import type { AkariLogger } from '../logger-factory'
import type { MobxUtilsMain } from '../mobx-utils'
import type { DraftOwnAccountLinks } from '../ongoing-game/draft-history-loader'
import type { SgpMain } from '../sgp'
import type { StorageMain } from '../storage'
import type { DraftJournalLiveState, DraftJournalState } from './state'

/**
 * [lolps] 选人记录
 *
 * 1. 记住在这台电脑上登录过的本人账号，让用户勾选「这些也是我的号」；勾选的账号（同一大区）
 *    交给选人助手的战绩读取，一起算作本人的英雄池。程序自己从不认定两个账号是同一个人。
 * 2. 每一次选人存一条记录：给了什么建议、你怎么禁怎么选；赛后从战绩补上真实对位和胜负。
 * 3. 把选人助手当前的前几条建议、以及用户手动选的位置 / 对位 / 英雄池转给别的窗口。
 *
 * 账号的名字和标识只留在本机数据库和本程序自己的窗口里，不写日志。
 * 第 3 条不需要数据表：表建不出来时只有 1、2 停用。
 */
export { DRAFT_JOURNAL_MAIN_NAMESPACE, isDraftAccountId }

/** An unfinished row is taken up again by the same champion select within this time. */
export const DRAFT_RECORD_REOPEN_MS = 15 * 60_000
/** A select that never reported its end (the app was closed) counts as over after this. */
export const DRAFT_RECORD_STALE_MS = 20 * 60_000
/** A report that arrives just after the select ended still belongs to it. */
export const DRAFT_RECORD_LATE_REPORT_MS = 60_000
/**
 * A select nobody saw lead to a game is settled as "no game" once a look at match history this
 * long after it finds nothing: a game would have been over, and listed, long before.
 */
export const DRAFT_RECORD_NO_GAME_AFTER_MS = 3 * 3_600_000
/** After a game ends match history is asked at these times, once per game. */
export const DRAFT_OUTCOME_FOLLOW_UP_DELAYS_MS = [20_000, 90_000, 300_000, 900_000]
/** Between two unplanned looks at match history. */
export const DRAFT_OUTCOME_MIN_INTERVAL_MS = 30_000
/**
 * A row's first looks are not held back. From then on each look has to wait longer than the one
 * before (five minutes, ten, twenty, … up to twelve hours), so a game that match history never
 * lists costs a few dozen requests in a week instead of one every half minute.
 */
export const DRAFT_OUTCOME_FREE_LOOKS = DRAFT_OUTCOME_FOLLOW_UP_DELAYS_MS.length
export const DRAFT_OUTCOME_BACKOFF_BASE_MS = 5 * 60_000
export const DRAFT_OUTCOME_BACKOFF_MAX_MS = 12 * 3_600_000
/** The one thing that ends the search for a played game: this long after its champion select. */
export const DRAFT_OUTCOME_GIVE_UP_MS = 7 * 86_400_000
/** A match history request that has not answered by then is given up; it is not a look. */
export const DRAFT_OUTCOME_READ_TIMEOUT_MS = 15_000
/** Games read per look; more when a row has been waiting for a long time. */
export const DRAFT_OUTCOME_HISTORY_COUNT = 20
export const DRAFT_OUTCOME_HISTORY_COUNT_OLD = 50
export const DRAFT_OUTCOME_OLD_ROW_MS = 6 * 3_600_000
/** Champion mastery of a ticked account is read again after this long. */
export const DRAFT_LINKED_MASTERY_TTL_MS = 30 * 60_000
/** A mastery request that has not answered by then is given up. */
export const DRAFT_LINKED_MASTERY_TIMEOUT_MS = 15_000

/** How long a row that has been looked at `attempts` times waits for its next look. */
export function draftOutcomeBackoff(attempts: number) {
  if (attempts < DRAFT_OUTCOME_FREE_LOOKS) return 0
  return Math.min(
    DRAFT_OUTCOME_BACKOFF_MAX_MS,
    DRAFT_OUTCOME_BACKOFF_BASE_MS * 2 ** Math.min(attempts - DRAFT_OUTCOME_FREE_LOOKS, 20)
  )
}

/** The account a row belongs to. */
export interface DraftJournalOwner {
  puuid: string
  sgpServerId: string
}

export interface DraftJournalMainContext {
  namespace: string
  logger: AkariLogger
  ipc: AkariIpcMain
  mobxUtils: MobxUtilsMain
  leagueClient: LeagueClientMain
  sgp: SgpMain
  storage: StorageMain
  state: DraftJournalState
  live: DraftJournalLiveState
  /** The list the draft history loader reads the user's other accounts from. */
  ownAccountLinks: DraftOwnAccountLinks
  now: () => number
}

/** The logged-in account, once the client has said who and where. */
export function currentDraftJournalOwner(
  context: Pick<DraftJournalMainContext, 'leagueClient' | 'sgp'>
): DraftJournalOwner | null {
  const puuid = context.leagueClient.data.summoner.me?.puuid
  const sgpServerId = context.sgp.state.availability.sgpServerId
  // A Tencent client without its platform is reported as TENCENT_. That is not a
  // server on which different logins may share a list of personal accounts.
  if (
    !context.leagueClient.state.isConnected ||
    !isDraftAccountId(puuid) ||
    !sgpServerId?.trim() ||
    /^TENCENT_?$/i.test(sgpServerId.trim())
  )
    return null
  return { puuid, sgpServerId }
}

/** The client can still be sending the previous account's select after a login change. */
export function currentDraftSession(context: DraftJournalMainContext) {
  const owner = currentDraftJournalOwner(context)
  const session = context.leagueClient.data.champSelect.session
  if (
    !owner ||
    !session ||
    session.isSpectating ||
    session.isCustomGame ||
    !matchesDraftSeat(session, owner.puuid)
  )
    return null
  const queue = session.queueId || context.leagueClient.data.gameflow.session?.gameData?.queue?.id
  if ((queue === 700 || queue === 710) && session.theirTeam?.length !== 5) return null
  return session
}

/** A linked account seated here belongs to another player for this champion select. */
export function linkedDraftOwners(context: DraftJournalMainContext) {
  const owner = currentDraftJournalOwner(context)
  if (!owner) return []
  // gameflow-phase, gameflow/session and champ-select/session are separate LCU
  // events. A seat is already occupied even if gameflow-phase is one event behind.
  const { gameflow, champSelect } = context.leagueClient.data
  const session = champSelect?.session
  if (
    (gameflow.phase === 'ChampSelect' || gameflow.session?.phase === 'ChampSelect') &&
    !currentDraftSession(context)
  )
    return []
  const seated = new Set(
    [...(session?.myTeam ?? []), ...(session?.theirTeam ?? [])].map((slot) => slot.puuid)
  )
  return context.ownAccountLinks.accounts.filter(
    (account) =>
      account.sgpServerId === owner.sgpServerId &&
      isDraftAccountId(account.puuid) &&
      account.puuid !== owner.puuid &&
      !seated.has(account.puuid)
  )
}

/**
 * Waits for a request, but not for ever. The request is told to stop when the time is up (or
 * when `cancel` says so), and the wait ends then whether or not the transport listens.
 */
export async function withTimeLimit<T>(
  limitMs: number,
  request: (signal: AbortSignal) => Promise<T>,
  cancel?: AbortSignal
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCancel: (() => void) | undefined
  try {
    return await Promise.race([
      request(controller.signal),
      new Promise<never>((_, reject) => {
        const stop = (code: string) => {
          controller.abort()
          reject(Object.assign(new Error(code), { code }))
        }
        timer = setTimeout(() => stop('TIMED_OUT'), limitMs)
        onCancel = () => stop('CANCELLED')
        if (cancel?.aborted) onCancel()
        else cancel?.addEventListener('abort', onCancel, { once: true })
      })
    ])
  } finally {
    clearTimeout(timer)
    if (onCancel) cancel?.removeEventListener('abort', onCancel)
  }
}
