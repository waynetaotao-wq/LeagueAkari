import {
  AI_COACH_PROVIDERS,
  type AiCoachKeyResult,
  type AiCoachProvider,
  isAiCoachProvider,
  normalizeAiCoachKey
} from '@shared/shards/ai-coach'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { AkariLogger } from '../logger-factory'

/** The part of Electron's `safeStorage` this loader needs; tests pass a stand-in. */
export interface AiCoachKeyCipher {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

/**
 * Where a provider's key stands for the address in use: none saved, saved (for this address, or
 * no address is filled in to compare with), or saved for another address. Only this reaches the
 * window, never the key.
 */
export type AiCoachKeyStatus = 'none' | 'saved' | 'other-address'

interface StoredKeys {
  version: 2
  /** Per provider: the sealed key and the origin (scheme, host, port) it was entered for. */
  keys: Partial<Record<AiCoachProvider, { key: string; origin: string }>>
}

/** The first layout: sealed keys only, without the address they were entered for. */
interface StoredKeysV1 {
  version: 1
  keys: Partial<Record<AiCoachProvider, string>>
}

interface SavedKey {
  key: string
  /** Origin of the address the key was entered for; empty when that is not known. */
  origin: string
  /** The key as it goes into the file; null while it is held in memory only. */
  sealed: string | null
}

/**
 * Keeps the API keys the user typed in. Keys are held in memory for use and written to a
 * separate file only after the system's own encryption (DPAPI on Windows) has sealed them, so
 * the file is useless on another account or computer. Each key is tied to the address it was
 * entered for and is handed out for that address only. Nothing here ever logs a key.
 */
export class AiCoachCredentialLoader {
  private readonly _keys = new Map<AiCoachProvider, SavedKey>()
  private _writeQueue: Promise<unknown> = Promise.resolve()

  /**
   * @param _currentOrigin scheme, host and port a provider is called at with the settings as
   *   they are now; null when its address is not usable
   */
  constructor(
    private readonly _filePath: string,
    private readonly _cipher: AiCoachKeyCipher,
    private readonly _logger: Pick<AkariLogger, 'warn' | 'info'>,
    private readonly _currentOrigin: (provider: AiCoachProvider) => string | null
  ) {}

  get canPersist() {
    try {
      return this._cipher.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  /** Whether a key is saved for the provider, whatever address it was entered for. */
  has(provider: AiCoachProvider) {
    return this._keys.has(provider)
  }

  /** Where the provider's key stands for the address the provider is called at right now. */
  status(provider: AiCoachProvider): AiCoachKeyStatus {
    const saved = this._keys.get(provider)
    if (!saved) {
      return 'none'
    }

    // 地址还没填时谈不上换没换：照常算作已保存，等填上地址再比。能不能发出去由 get 把关。
    const origin = this._currentOrigin(provider)
    return !origin || saved.origin === origin ? 'saved' : 'other-address'
  }

  /**
   * The key, but only for the address it was entered for.
   *
   * @param origin scheme, host and port the request is about to go to
   */
  get(provider: AiCoachProvider, origin: string) {
    const saved = this._keys.get(provider)
    return saved?.origin && saved.origin === origin ? saved.key : null
  }

  /**
   * Whether a text entered in another field is really a key: it starts the way keys do, or it
   * is one of the keys saved here.
   */
  looksLikeKey(value: string) {
    const text = value.trim()
    return /^sk-/i.test(text) || [...this._keys.values()].some((saved) => saved.key === text)
  }

  /** Reads the saved keys. A missing or unreadable file simply means no key is saved. */
  async load() {
    this._keys.clear()
    if (!this.canPersist) {
      return
    }

    let stored: StoredKeys | StoredKeysV1
    try {
      stored = JSON.parse(await readFile(this._filePath, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this._logger.warn('Saved AI coach keys could not be read; they need to be entered again')
      }
      return
    }

    if (
      (stored?.version !== 1 && stored?.version !== 2) ||
      !stored.keys ||
      typeof stored.keys !== 'object'
    ) {
      return
    }

    for (const provider of AI_COACH_PROVIDERS) {
      const entry: unknown = stored.keys[provider]
      // 旧版文件只存了密钥、没记地址：算作是为现在填着的地址存的。地址没填好的认不了，留空。
      const { key: sealed, origin } =
        stored.version === 1
          ? { key: entry, origin: this._currentOrigin(provider) ?? '' }
          : ((entry ?? {}) as { key?: unknown; origin?: unknown })
      if (typeof sealed !== 'string' || !sealed || typeof origin !== 'string') {
        continue
      }

      try {
        const key = normalizeAiCoachKey(this._cipher.decryptString(Buffer.from(sealed, 'base64')))
        if (key) {
          this._keys.set(provider, { key, origin, sealed })
        }
      } catch {
        // 换了系统账号或电脑后旧密钥解不开：当作没保存过。
        this._logger.warn(`Saved AI coach key for ${provider} could not be decrypted`)
      }
    }

    if (stored.version === 1 && this._keys.size) {
      // 把刚认下的地址写进文件：以后地址再变，这些密钥就不会跟着发到新地址去。
      try {
        await this._persist()
      } catch {
        this._logger.warn('AI coach key file could not be rewritten with the key addresses')
      }
    }
  }

  /** Saves a key for the address the provider has at this moment. */
  async set(provider: unknown, value: unknown): Promise<AiCoachKeyResult> {
    if (!isAiCoachProvider(provider)) {
      return { result: 'failed', reason: 'invalid-provider' }
    }

    const key = normalizeAiCoachKey(value)
    if (!key) {
      return { result: 'failed', reason: 'invalid-key' }
    }

    // 地址还没填好就不收：没有地址可认的密钥，以后填什么地址都会被发过去。
    const origin = this._currentOrigin(provider)
    if (!origin) {
      return { result: 'failed', reason: 'no-address' }
    }

    const saved: SavedKey = { key, origin, sealed: null }
    this._keys.set(provider, saved)
    if (!this.canPersist) {
      return { result: 'ok', persisted: false }
    }

    try {
      saved.sealed = this._cipher.encryptString(key).toString('base64')
      await this._persist()
      return { result: 'ok', persisted: true }
    } catch {
      // 新密钥没写进去时，文件里这一家原来的密钥也得去掉，否则下次启动读回来的是已被换掉的旧密钥。
      // 文件连改都改不了，就整个删掉。
      saved.sealed = null
      await this._persist()
        .catch(() => rm(this._filePath, { force: true }))
        .catch(() => {})
      this._logger.warn('AI coach key could not be saved; it stays in memory until the app closes')
      return { result: 'failed', reason: 'write-failed' }
    }
  }

  /**
   * Removes a provider's key.
   *
   * @returns false when the key file could not be rewritten; the key is then still saved
   */
  async clear(provider: unknown) {
    if (!isAiCoachProvider(provider)) {
      return false
    }

    const saved = this._keys.get(provider)
    this._keys.delete(provider)
    try {
      await this._persist()
      return true
    } catch {
      // 文件没改成，密钥还在这台电脑上：照实留着，界面如实提示，可以再删一次。
      if (saved && !this._keys.has(provider)) {
        this._keys.set(provider, saved)
      }
      this._logger.warn('AI coach key file could not be updated after removing a key')
      return false
    }
  }

  /** One write at a time, through a temporary file, so a crash never leaves half a file. */
  private _persist() {
    const task = this._writeQueue.then(async () => {
      const stored: StoredKeys = { version: 2, keys: {} }
      for (const [provider, saved] of this._keys) {
        if (saved.sealed) {
          stored.keys[provider] = { key: saved.sealed, origin: saved.origin }
        }
      }
      if (!Object.keys(stored.keys).length) {
        await rm(this._filePath, { force: true })
        return
      }

      const temporaryPath = `${this._filePath}.tmp`
      await mkdir(dirname(this._filePath), { recursive: true })
      await writeFile(temporaryPath, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 })
      await rename(temporaryPath, this._filePath)
    })
    this._writeQueue = task.catch(() => {})
    return task
  }
}
