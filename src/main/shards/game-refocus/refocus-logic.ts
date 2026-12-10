/**
 * [lolps] 复活自动切回：纯逻辑层（无副作用，供控制器与单元测试复用）
 */

export interface RefocusSample {
  /** 本人是否处于死亡状态 */
  isDead: boolean
  /** 距复活的剩余秒数（存活时为 0） */
  respawnTimer: number
  /** 游戏窗口此刻是否在最前面（无法判断时由调用方传 true） */
  gameInFront: boolean
}

export type RefocusDecision = 'none' | 'fire'

/**
 * 每次死亡最多触发一次：
 * - 存活时记下游戏窗口是否在最前面
 * - 观测到死亡 → 只有死前最后一次观测时人在游戏里才武装（armed）；一上来就是死亡状态
 *   （还没有存活时的记录）则以这一刻为准。活着时就已经切到别处的（回消息等），这次死亡不切回
 * - 武装后，剩余时间 ≤ 提前量 → 触发一次并解除武装
 * - 已复活 → 解除武装；错过了提前窗口也不补触发（人已经活了，再抢前台只会打断他）
 *
 * 顺序保证：同一次死亡不会二次触发；下一次死亡重新判断是否武装。
 */
export class RespawnRefocusTracker {
  /** 这一次死亡是否已经观测到过（武装与否只在第一次观测到时决定） */
  private _deathSeen = false
  private _armed = false
  /** 最近一次存活观测时游戏窗口是否在最前面；null = 还没有存活时的记录 */
  private _gameInFrontWhileAlive: boolean | null = null

  constructor(private readonly _leadSeconds: number) {}

  /** 新对局 / 停止轮询时复位 */
  reset() {
    this._deathSeen = false
    this._armed = false
    this._gameInFrontWhileAlive = null
  }

  get armed() {
    return this._armed
  }

  observe(sample: RefocusSample): RefocusDecision {
    const respawnTimer = Number.isFinite(sample.respawnTimer) ? sample.respawnTimer : 0

    if (!sample.isDead) {
      this._deathSeen = false
      this._armed = false
      this._gameInFrontWhileAlive = sample.gameInFront
      return 'none'
    }

    if (!this._deathSeen) {
      this._deathSeen = true
      this._armed = this._gameInFrontWhileAlive ?? sample.gameInFront
    }
    if (this._armed && respawnTimer <= this._leadSeconds) {
      this._armed = false
      return 'fire'
    }
    return 'none'
  }
}

/**
 * 生成把游戏窗口拉回前台的 PowerShell 脚本。
 *
 * 只做窗口激活（WScript.Shell.AppActivate 按进程 id；失败时用 user32 的
 * ShowWindowAsync + SetForegroundWindow 兜底），不含任何按键/鼠标模拟——
 * 这是与反作弊边界相关的硬约束，改动时务必保持。
 *
 * 两条路都没激活成功时以退出码 1 结束，调用方据此区分“切回了”和“没切成”。
 *
 * 注意：PowerShell 里 `$PID` 是保留的自动变量，脚本内一律使用 `$targetPid`。
 */
export function buildActivateWindowScript(pid: number): string {
  const targetPid = Math.trunc(pid)
  if (!Number.isFinite(targetPid) || targetPid <= 0) {
    throw new Error(`invalid pid: ${pid}`)
  }
  return [
    `$targetPid = ${targetPid}`,
    `$shell = New-Object -ComObject WScript.Shell`,
    `$ok = $false`,
    `try { $ok = $shell.AppActivate($targetPid) } catch { $ok = $false }`,
    `if (-not $ok) {`,
    `  $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue`,
    `  if ($p -and $p.MainWindowHandle -ne 0) {`,
    `    Add-Type -Namespace AkariRefocus -Name Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);'`,
    `    [AkariRefocus.Win32]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null`,
    `    $ok = [AkariRefocus.Win32]::SetForegroundWindow($p.MainWindowHandle)`,
    `  }`,
    `}`,
    `if (-not $ok) { exit 1 }`,
    `exit 0`
  ].join('\n')
}

/** PowerShell -EncodedCommand 要求 UTF-16LE 的 Base64；用它避免任何引号/换行转义问题 */
export function encodePowershellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/** 只有在确认自己没在游戏前台时才需要切；无法判断（未提权）时保守地视为“需要切” */
export function shouldActivate(foregroundKnown: boolean, gameIsForeground: boolean): boolean {
  if (!foregroundKnown) return true
  return !gameIsForeground
}
