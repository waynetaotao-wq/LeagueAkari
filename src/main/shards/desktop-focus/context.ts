import type { AkariIpcMain } from '../ipc'
import type { LeagueClientMain } from '../league-client'
import type { AkariLogger } from '../logger-factory'
import type { MobxUtilsMain } from '../mobx-utils'
import type { DesktopFocusSettings, DesktopFocusState } from './state'

/**
 * [lolps] 对局时保持桌面干净
 *
 * 游戏窗口在最前面时自动隐藏桌面图标，可选再用纯黑盖住这块屏幕上游戏以外的地方；
 * 切到别的窗口、对局结束或程序退出时立刻恢复。
 *
 * 干活的是随包附带的一个独立小助手程序（resources/akari-desktop-focus.exe，源码在 helper/ 下），
 * 只在对局期间运行：
 * - 它只看「最前面的窗口属于哪个程序」，只动资源管理器的桌面图标列表和它自己的黑色窗口；
 *   不读内存、不注入、不向任何窗口发送按键或鼠标事件，也不打开游戏进程。
 * - 主进程用标准输入牵着它：主进程退出、崩溃或被结束时，它会先恢复桌面再退出。
 * - 它自己被强行结束时来不及恢复，会留下一个标记文件；主进程当场或下次启动时补一次恢复。
 */
export const DESKTOP_FOCUS_MAIN_NAMESPACE = 'desktop-focus-main'

/** 游戏本体的进程名（不带 .exe）。只认它，客户端不算。 */
export const DESKTOP_FOCUS_GAME_PROCESS_NAMES: readonly string[] = ['League of Legends']

/** 小助手每隔多久看一眼最前面的窗口（毫秒）。 */
export const DESKTOP_FOCUS_POLL_INTERVAL_MS = 150

/** 最前面的窗口不再是游戏之后，过这么久才恢复（毫秒）。太短会在切换的一瞬间闪一下。 */
export const DESKTOP_FOCUS_RESTORE_GRACE_MS = 250

/** 界面上的「预览」持续多久（毫秒）。 */
export const DESKTOP_FOCUS_PREVIEW_MS = 5000

/** 让小助手退出时最多等这么久（毫秒），还不走就强行结束并补一次恢复。 */
export const DESKTOP_FOCUS_STOP_TIMEOUT_MS = 2000

/** 一次性恢复最多等这么久（毫秒）。 */
export const DESKTOP_FOCUS_RESTORE_TIMEOUT_MS = 5000

/**
 * 小助手意外退出后，隔多久再启动（毫秒）。用完就不再重启，直到下一局、设置变化或预览：
 * 小助手起不来多半是被安全软件拦了，反复启动没有意义。
 */
export const DESKTOP_FOCUS_RESTART_DELAYS_MS: readonly number[] = [1000, 3000, 10000]

/** 小助手藏起图标时留下的标记文件，位于程序的数据目录。 */
export const DESKTOP_FOCUS_MARKER_FILE = 'desktop-focus-icons-hidden.marker'

export interface DesktopFocusMainContext {
  namespace: string
  logger: AkariLogger
  ipc: AkariIpcMain
  leagueClient: LeagueClientMain
  mobxUtils: MobxUtilsMain
  settings: DesktopFocusSettings
  state: DesktopFocusState
}
