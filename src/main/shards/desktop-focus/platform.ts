/**
 * [lolps] 对局时保持桌面干净：只在 Windows 上工作（依赖资源管理器的桌面窗口和随包附带的小助手程序）。
 * 启动小助手、注册界面调用之前都要先过这一关。
 */
export function isDesktopFocusSupported(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32'
}
