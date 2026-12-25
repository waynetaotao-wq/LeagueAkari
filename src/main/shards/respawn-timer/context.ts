import type { GameClientMain } from '../game-client'
import type { LeagueClientMain } from '../league-client'
import type { AkariLogger } from '../logger-factory'
import type { MobxUtilsMain } from '../mobx-utils'
import type { SetterSettingService } from '../setting-factory/setter-setting-service'
import type { RespawnTimerSettings, RespawnTimerState } from './state'

export const RESPAWN_TIMER_MAIN_NAMESPACE = 'respawn-timer-main'
export const RESPAWN_TIMER_POLL_INTERVAL = 1000
/**
 * [lolps] 一次查询最多等这么久。游戏的本地接口正常时几毫秒就答；不答的请求不设时限会一直挂着，
 * 每秒再压上一个新的。两个轮询间隔还没答的，答案对一个按秒走的计时也已经没用了。
 */
export const RESPAWN_TIMER_REQUEST_TIMEOUT = 2000

export interface RespawnTimerMainContext {
  namespace: string
  gameClient: GameClientMain
  leagueClient: LeagueClientMain
  logger: AkariLogger
  mobxUtils: MobxUtilsMain
  settings: RespawnTimerSettings
  settingService: SetterSettingService<RespawnTimerSettings>
  state: RespawnTimerState
}
