import type { UxCommandLine } from '@shared/shards/league-client-ux'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// [lolps] 上次连接的客户端的连接信息（端口、进程号、两个口令），留给下次启动时「接着连」用。
//
// 为什么要留：启动时口令本来从客户端界面进程的命令行里读。只关了界面、客户端还开着的时候
// （对局中常见）读不到命令行，没有这一份就要等界面重新打开才连得上。
//
// 留在哪：数据目录里单独的一个文件（文件名见 context.ts），先用系统自带的加密封好再写。
// 它不在设置表里，所以不同步给窗口、通用的设置读取读不到、导出设置时不带；这里也不接日志，
// 什么都不记。系统的加密不可用时一律不写，已有的文件也删掉。
//
// 什么时候能用由 index.ts 决定（只在启动时、只在读不到命令行而那个进程还是客户端时试一次）；
// 这里只管存、取、删。做法照 ai-coach/credential-loader.ts。

/** The part of Electron's `safeStorage` this loader needs; tests pass a stand-in. */
export interface ResumeCredentialCipher {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

interface StoredResumeCredential {
  version: 1
  /** The whole command line as JSON, sealed by the system's encryption, in base64. */
  client: string
}

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/**
 * The command line in `value`, with nothing else, or null when it is not one. What a command
 * line read from the client must have is required here too: port, process id and password.
 */
function readCommandLine(value: unknown): UxCommandLine | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  const fields = value as Record<string, unknown>
  const { port, pid, authToken, certificate, region, rsoPlatformId } = fields
  const { riotClientPort, riotClientAuthToken } = fields
  if (
    !isPositiveInteger(port) ||
    !isPositiveInteger(pid) ||
    typeof authToken !== 'string' ||
    !authToken ||
    typeof certificate !== 'string' ||
    typeof region !== 'string' ||
    typeof rsoPlatformId !== 'string' ||
    // 命令行里没有 Riot 客户端的那两项时，读出来的是 0 和空字符串
    typeof riotClientPort !== 'number' ||
    !Number.isSafeInteger(riotClientPort) ||
    riotClientPort < 0 ||
    typeof riotClientAuthToken !== 'string'
  ) {
    return null
  }

  return {
    port,
    pid,
    authToken,
    certificate,
    region,
    rsoPlatformId,
    riotClientPort,
    riotClientAuthToken
  }
}

/**
 * Keeps the connection of the League client connected last, passwords included, in a file of
 * its own that only the system account of this computer can open. One client at a time: saving
 * replaces what was kept. Nothing here logs, and nothing is written in the clear.
 */
export class LeagueClientResumeCredentialLoader {
  /** Saving, reading and removing happen one after another, in the order they were asked for. */
  private _queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly _filePath: string,
    private readonly _cipher: ResumeCredentialCipher
  ) {}

  get canPersist() {
    try {
      return this._cipher.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  /**
   * Keeps this client in place of the one kept before.
   *
   * @returns false when it could not be kept (no encryption, or the file could not be
   *   written); nothing is kept then, the client kept before included
   */
  save(client: UxCommandLine) {
    return this._enqueue(async () => {
      try {
        const commandLine = readCommandLine(client)
        if (commandLine && this.canPersist) {
          const sealed = this._cipher.encryptString(JSON.stringify(commandLine))
          await this._write({ version: 1, client: sealed.toString('base64') })
          return true
        }
      } catch {
        // 封不上或写不进去：按没留处理
      }

      // 原来留着的是上一个客户端的口令，现在连的已经不是它了：不能让它留下来冒充
      await this._remove()
      return false
    })
  }

  /**
   * The client that was kept, or null. A file that cannot be opened here (another computer or
   * system account, no encryption, damaged, not a client) is of no use and is removed.
   */
  load() {
    return this._enqueue(async () => {
      const client = await this._read()
      if (!client) {
        await this._remove()
      }
      return client
    })
  }

  /**
   * Removes what was kept.
   *
   * @returns false when the file is still there because it could not be removed
   */
  clear() {
    return this._enqueue(() => this._remove())
  }

  /** Resolves once everything asked for so far has been written or removed. */
  whenIdle() {
    return this._queue.then(() => {})
  }

  private _enqueue<T>(task: () => Promise<T>) {
    const run = this._queue.then(task)
    this._queue = run.catch(() => {})
    return run
  }

  private async _read() {
    if (!this.canPersist) {
      return null
    }

    try {
      const stored: Partial<StoredResumeCredential> | null = JSON.parse(
        await readFile(this._filePath, 'utf8')
      )
      if (stored?.version !== 1 || typeof stored.client !== 'string' || !stored.client) {
        return null
      }

      return readCommandLine(
        JSON.parse(this._cipher.decryptString(Buffer.from(stored.client, 'base64')))
      )
    } catch {
      // 没有这个文件、读不出来、解不开：都是没留
      return null
    }
  }

  /** Through a temporary file, so a crash never leaves half a file. */
  private async _write(stored: StoredResumeCredential) {
    const temporaryPath = `${this._filePath}.tmp`
    await mkdir(dirname(this._filePath), { recursive: true })
    await writeFile(temporaryPath, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, this._filePath)
  }

  private async _remove() {
    // 写到一半留下的临时文件里也是封好的口令：顺手删掉，删不掉不算数
    await rm(`${this._filePath}.tmp`, { force: true }).catch(() => {})
    try {
      await rm(this._filePath, { force: true })
      return true
    } catch {
      return false
    }
  }
}
