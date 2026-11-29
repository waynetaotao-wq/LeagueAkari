/**
 * [lolps] 对局时保持桌面干净：主进程与界面之间共用的类型。
 */

/**
 * 补救性恢复桌面图标的结果：
 * - `restored`：图标刚才是被藏起来的，现在已经显示
 * - `already-visible`：图标本来就显示着
 * - `nothing-to-restore`：没有记录表明图标是被本程序藏起来的，所以没有动
 * - `hidden-by-setting`：用户自己在 Windows 里关掉了「显示桌面图标」，不替他打开
 * - `not-found`：没有找到桌面图标窗口（资源管理器没在运行）
 * - `failed`：小助手没能运行，或者资源管理器没有照办
 * - `unsupported`：当前系统不支持（仅 Windows）
 */
export type DesktopFocusRestoreResult =
  | 'restored'
  | 'already-visible'
  | 'nothing-to-restore'
  | 'hidden-by-setting'
  | 'not-found'
  | 'failed'
  | 'unsupported'

export const DESKTOP_FOCUS_RESTORE_RESULTS: readonly DesktopFocusRestoreResult[] = [
  'restored',
  'already-visible',
  'nothing-to-restore',
  'hidden-by-setting',
  'not-found',
  'failed',
  'unsupported'
]

/**
 * 预览请求的结果：
 * - `started`：开始演示，几秒后自动结束
 * - `nothing-enabled`：两个开关都关着，没有可演示的
 * - `unsupported`：当前系统不支持（仅 Windows）
 */
export type DesktopFocusPreviewResult = 'started' | 'nothing-enabled' | 'unsupported'
