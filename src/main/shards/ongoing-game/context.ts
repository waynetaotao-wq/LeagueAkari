import { EMPTY_PUUID } from '@shared/constants/common'
import type { QueueKeeper } from '@shared/utils/queue-keeper'

import type { FeatureGatingMain } from '../feature-gating'
import type { AkariIpcMain } from '../ipc'
import type { LeagueClientMain } from '../league-client'
import type { AkariLogger } from '../logger-factory'
import type { MobxUtilsMain } from '../mobx-utils'
import type { SavedPlayerMain } from '../saved-player'
import type { SetterSettingService } from '../setting-factory/setter-setting-service'
import type { SgpMain } from '../sgp'
import type { DraftOwnAccountLinks } from './draft-history-loader'
import type { OngoingGameEventAudience } from './event-audience'
import type { OngoingGameSettings, OngoingGameState } from './state'

export const ONGOING_GAME_MAIN_NAMESPACE = 'ongoing-game-main'

/** [lolps] A game id and even a repeated team list are only meaningful in this client session. */
export function ongoingPlayerScope({ leagueClient, state }: OngoingGameMainContext) {
  const auth = leagueClient.state.auth
  if (state.queryStage.phase === 'unavailable' || !leagueClient.state.isConnected) return null
  return JSON.stringify([auth?.region, auth?.rsoPlatformId, leagueClient.data.summoner.me?.puuid])
}

/** The client deliberately reports an empty roster during GameStart. Wait for the first
 * in-game roster before removing the cards from this same game. */
export function ongoingRoster(context: OngoingGameMainContext) {
  const { state, leagueClient } = context
  const scope = ongoingPlayerScope(context)
  const phase = state.queryStage.phase
  const players = scope === null ? [] : Object.values(state.teams).flat()
  return {
    scope,
    phase,
    players,
    starting:
      scope !== null &&
      phase === 'in-game' &&
      !players.length &&
      leagueClient.data.gameflow.session?.phase === 'GameStart'
  }
}

/** An ambiguous roster entry must never connect two different parties. */
export function uniquePlayerSides(teams: Record<string, string[]>) {
  const current = new Map<string, string>()
  const repeated = new Set<string>()
  for (const [team, players] of Object.entries(teams)) {
    for (const player of players) {
      if (!player || player === EMPTY_PUUID) continue
      if (current.has(player)) repeated.add(player)
      current.set(player, team)
    }
  }
  for (const id of repeated) current.delete(id)
  return current
}

export const ONGOING_GAME_LOADING_PRIORITY = {
  ADDITIONAL_INFO: 50,
  ADDITIONAL_SUMMONER: -1,
  SUMMONER: 30,
  MATCH_HISTORY: 25,
  SAVED_INFO: 20,
  RANKED_STATS: 15,
  CHAMPION_MASTERY: 10,
  GAME_DETAILS_JUNGLE: 10,
  GAME_DETAILS: 5
}

export interface OngoingGameMainContext {
  namespace: string
  settings: OngoingGameSettings
  state: OngoingGameState
  queueKeeper: QueueKeeper
  logger: AkariLogger
  /** [lolps] `sendEvent` here reaches only the windows in `eventAudience`. */
  ipc: AkariIpcMain
  /** The windows that asked for the analysis data and so get its events. */
  eventAudience?: OngoingGameEventAudience
  /** [lolps] The user's own other accounts they ticked; the draft history loader reads them too. */
  draftOwnAccountLinks?: DraftOwnAccountLinks
  mobxUtils: MobxUtilsMain
  settingService: SetterSettingService<OngoingGameSettings>
  leagueClient: LeagueClientMain
  sgp: SgpMain
  savedPlayer: SavedPlayerMain
  featureGating: FeatureGatingMain
}
