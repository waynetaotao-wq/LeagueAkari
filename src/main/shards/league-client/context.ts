import type { AkariIpcMain } from '../ipc'
import type { AkariLogger } from '../logger-factory'
import type { MobxUtilsMain } from '../mobx-utils'
import type { LeagueClientMain } from './index'

export const LEAGUE_CLIENT_MAIN_NAMESPACE = 'league-client-main'

/**
 * [lolps] 上次连接的客户端的连接信息（含口令）加密后放在这个文件里，位于程序的数据目录。
 * 它不在设置表里：不同步给窗口，通用的设置读取读不到，导出设置时也不带。见 resume-credential-loader.ts。
 */
export const LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE = 'league-client-resume.json'

export interface LeagueClientMainContext {
  namespace: string
  mobxUtils: MobxUtilsMain
  ipc: AkariIpcMain
  logger: AkariLogger
  leagueClient: LeagueClientMain
}

export class LeagueClientLcuUninitializedError extends Error {
  name = 'LeagueClientLcuUninitializedError'
}
