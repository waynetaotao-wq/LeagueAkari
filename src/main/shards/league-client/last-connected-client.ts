import type { UxClientInfo } from '@shared/shards/league-client-ux'

// [lolps] 「上次连接的是哪个客户端」在设置里怎么存。
// 设置表任何窗口都读得到（通用的设置读取调用），导出设置时也会整行写进文件，所以这里只存认得出
// 这个客户端的四项：端口、进程号、大区、平台。连接要用的口令不落盘：启动时由主进程在自己读到的
// 命令行里按进程号和端口把它找回来，找不到就不连。
// 旧版存的是整条命令行（连两个口令和证书），启动时要改写掉，见 readLastConnectedClient 的 clean。

/** 存在 league-client-main 命名空间下的键。 */
export const LAST_CONNECTED_CLIENT_KEY = 'lastConnectedClient'

const FIELDS = ['port', 'pid', 'region', 'rsoPlatformId'] as const

const isProcessNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/**
 * Reads what the settings hold about the client connected last.
 *
 * `client` is the part that identifies it, or null when the stored value is not a client at
 * all. `clean` is false when the stored value carries anything else (an older version stored
 * the whole command line with both passwords): it then has to be rewritten or removed, and
 * nothing but `client` may be used from it.
 */
export function readLastConnectedClient(stored: unknown): {
  client: UxClientInfo | null
  clean: boolean
} {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored))
    return { client: null, clean: false }

  const { port, pid, region, rsoPlatformId } = stored as Record<string, unknown>
  if (
    !isProcessNumber(port) ||
    !isProcessNumber(pid) ||
    typeof region !== 'string' ||
    typeof rsoPlatformId !== 'string'
  )
    return { client: null, clean: false }

  const keys = Object.keys(stored)
  return {
    client: { port, pid, region, rsoPlatformId },
    clean: keys.length === FIELDS.length && FIELDS.every((field) => keys.includes(field))
  }
}
