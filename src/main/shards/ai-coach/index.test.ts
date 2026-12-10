import {
  AI_COACH_MODEL_LOOKS_LIKE_KEY,
  type AiCoachChatResult,
  type AiCoachKeyResult,
  type AiCoachProvider
} from '@shared/shards/ai-coach'
import { reaction } from 'mobx'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SetterSettingService } from '../setting-factory/setter-setting-service'
import { AI_COACH_CREDENTIAL_FILE } from './context'
import { AiCoachMain } from './index'
import type { AiCoachSettings } from './state'

const electronMock = vi.hoisted(() => ({
  userData: '',
  /** Stands in for the system's encryption: reversible, and never equal to the plain text. */
  cipher: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) =>
      Buffer.from([...Buffer.from(`sealed:${text}`, 'utf8')].reverse()),
    decryptString: (sealed: Buffer) => {
      const text = Buffer.from([...sealed].reverse()).toString('utf8')
      if (!text.startsWith('sealed:')) throw new Error('not sealed by this cipher')
      return text.slice('sealed:'.length)
    }
  }
}))

vi.mock('electron', () => ({
  app: { getPath: () => electronMock.userData },
  safeStorage: electronMock.cipher
}))
// The shards around this one are replaced by the stand-ins passed to it below.
vi.mock('../ipc', async () => ({
  AkariIpcMain: class AkariIpcMain {},
  AkariIpcError: (await vi.importActual<typeof import('../ipc/types')>('../ipc/types'))
    .AkariIpcError
}))
vi.mock('../logger-factory', () => ({
  AkariLogger: class AkariLogger {},
  LoggerFactoryMain: class LoggerFactoryMain {}
}))
vi.mock('../mobx-utils', () => ({ MobxUtilsMain: class MobxUtilsMain {} }))
vi.mock('../network', () => ({ NetworkMain: class NetworkMain {} }))
vi.mock('../setting-factory', () => ({ SettingFactoryMain: class SettingFactoryMain {} }))

const KEY = 'sk-test-0123456789abcdef'
const DEEPSEEK = 'https://api.deepseek.com'
const OTHER_SERVICE = {
  provider: 'openai-compatible',
  openaiBaseUrl: DEEPSEEK,
  openaiModel: 'deepseek-chat'
}
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const seal = (key: string) => electronMock.cipher.encryptString(key).toString('base64')

/** A data folder like the app's own: the key file in it is still there after a "restart". */
async function createProfile() {
  const directory = await mkdtemp(join(tmpdir(), 'akari-ai-coach-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/**
 * Starts the shard the way the app does, with stand-ins for the shards around it.
 *
 * @param stored what the settings table holds at this start
 */
async function start(profile: string, stored: Record<string, unknown> = {}) {
  electronMock.userData = profile
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const handlers = new Map<string, (...args: any[]) => any>()
  const propSync = vi.fn()
  // What an OpenAI-compatible service answers: a short, complete stream.
  const fetch = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(
        'data: {"choices":[{"delta":{"content":"好。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
  )

  let settingService!: SetterSettingService<AiCoachSettings>
  // A settings table that saves at once instead of a moment later.
  const settingFactory = {
    _delayed: { add: (_key: string, save: () => unknown) => void save(), remove: () => {} },
    _getFromStorage: async (_namespace: string, key: string, defaultValue?: unknown) =>
      Object.hasOwn(stored, key) ? stored[key] : defaultValue,
    _saveToStorage: async (_namespace: string, key: string, value: unknown) => {
      stored[key] = value
    },
    _removeFromStorage: async (_namespace: string, key: string) => {
      delete stored[key]
    },
    register: (namespace: string, schema: never, settings: AiCoachSettings) =>
      (settingService = new SetterSettingService(
        settingFactory as never,
        namespace,
        schema,
        settings,
        logger as never
      ))
  }

  const shard = new AiCoachMain(
    {
      onCall: (_namespace: string, name: string, handler: (...args: any[]) => any) =>
        handlers.set(name, handler),
      sendEventToWebContents: vi.fn()
    } as never,
    { create: () => logger } as never,
    {
      propSync,
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    } as never,
    { fetch } as never,
    settingFactory as never
  )
  await shard.onInit()
  cleanups.push(() => shard.onDispose())

  const event = { sender: { isDestroyed: () => false } }
  return {
    settings: shard.settings,
    state: shard.state,
    stored,
    propSync,
    /** Changes a setting the way the window does. */
    set: (key: keyof AiCoachSettings, value: string) => settingService.set(key, value as never),
    setApiKey: (provider: AiCoachProvider, key: string): Promise<AiCoachKeyResult> =>
      handlers.get('setApiKey')!(event, provider, key),
    clearApiKey: (provider: AiCoachProvider): Promise<boolean> =>
      handlers.get('clearApiKey')!(event, provider),
    chat: (): Promise<AiCoachChatResult> =>
      handlers.get('chat')!(event, {
        requestId: 'review-1',
        system: '你是教练。',
        messages: [{ role: 'user', content: '这是对局资料。' }]
      }),
    /** Every request that left the app: where it went and the key it carried. */
    sent: () =>
      fetch.mock.calls.map(([input, init]) => ({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization')
      })),
    logged: () =>
      JSON.stringify(
        [logger.info, logger.warn, logger.error, logger.debug].map((log) => log.mock.calls)
      )
  }
}

describe('AiCoachMain', () => {
  describe('a key and the address it was entered for', () => {
    it('sends nothing after another service is picked, and works again after switching back', async () => {
      const coach = await start(await createProfile(), { ...OTHER_SERVICE })
      await expect(coach.setApiKey('openai-compatible', KEY)).resolves.toEqual({
        result: 'ok',
        persisted: true
      })
      expect(coach.state).toMatchObject({ hasOpenaiKey: true, openaiKeyMismatch: false })
      await expect(coach.chat()).resolves.toMatchObject({ result: 'ok' })
      const toDeepseek = { url: `${DEEPSEEK}/chat/completions`, authorization: `Bearer ${KEY}` }
      expect(coach.sent()).toEqual([toDeepseek])

      // Another preset is picked while the key of the first service is still saved.
      await coach.set('openaiBaseUrl', 'https://api.openai.com/v1')

      // The window is told the provider is not ready, and why.
      expect(coach.state).toMatchObject({ hasOpenaiKey: false, openaiKeyMismatch: true })
      await expect(coach.chat()).resolves.toEqual({
        result: 'failed',
        code: 'key-mismatch',
        message: '',
        text: ''
      })
      expect(coach.sent()).toEqual([toDeepseek])

      await coach.set('openaiBaseUrl', DEEPSEEK)

      expect(coach.state).toMatchObject({ hasOpenaiKey: true, openaiKeyMismatch: false })
      await expect(coach.chat()).resolves.toMatchObject({ result: 'ok' })
      expect(coach.sent()).toEqual([toDeepseek, toDeepseek])
    })

    it('sends nothing while no address is filled in, without calling the key a wrong one', async () => {
      const coach = await start(await createProfile(), { ...OTHER_SERVICE })
      await coach.setApiKey('openai-compatible', KEY)

      await coach.set('openaiBaseUrl', '')

      // There is no address to compare the key with; the missing address is what is wrong.
      expect(coach.state).toMatchObject({ hasOpenaiKey: true, openaiKeyMismatch: false })
      await expect(coach.chat()).resolves.toMatchObject({
        result: 'failed',
        code: 'not-configured'
      })
      expect(coach.sent()).toEqual([])
    })

    it('sends nothing to an address that arrived with an imported settings file', async () => {
      const profile = await createProfile()
      const before = await start(profile, { ...OTHER_SERVICE })
      await before.setApiKey('openai-compatible', KEY)

      // An import replaces the settings and restarts the app. The key file is not part of it.
      const after = await start(profile, {
        ...OTHER_SERVICE,
        openaiBaseUrl: 'https://relay.example.net/v1'
      })

      expect(after.state).toMatchObject({ hasOpenaiKey: false, openaiKeyMismatch: true })
      await expect(after.chat()).resolves.toMatchObject({ result: 'failed', code: 'key-mismatch' })
      expect(after.sent()).toEqual([])

      // The key was not thrown away: it works again at the address it belongs to.
      await after.set('openaiBaseUrl', DEEPSEEK)
      expect(after.state).toMatchObject({ hasOpenaiKey: true, openaiKeyMismatch: false })
    })

    it('keeps a key from an older key file with the address in use at that start', async () => {
      const profile = await createProfile()
      const keyFile = join(profile, AI_COACH_CREDENTIAL_FILE)
      await writeFile(
        keyFile,
        JSON.stringify({ version: 1, keys: { 'openai-compatible': seal(KEY) } }),
        'utf8'
      )

      const coach = await start(profile, { ...OTHER_SERVICE })

      expect(coach.state).toMatchObject({ hasOpenaiKey: true, openaiKeyMismatch: false })
      expect(JSON.parse(await readFile(keyFile, 'utf8'))).toEqual({
        version: 2,
        keys: { 'openai-compatible': { key: seal(KEY), origin: DEEPSEEK } }
      })
      await expect(coach.chat()).resolves.toMatchObject({ result: 'ok' })
      expect(coach.sent()).toEqual([
        { url: `${DEEPSEEK}/chat/completions`, authorization: `Bearer ${KEY}` }
      ])

      // From then on the key does not follow the address: a later start elsewhere sends nothing.
      const later = await start(profile, {
        ...OTHER_SERVICE,
        openaiBaseUrl: 'https://relay.example.net/v1'
      })
      expect(later.state).toMatchObject({ hasOpenaiKey: false, openaiKeyMismatch: true })
      await expect(later.chat()).resolves.toMatchObject({ result: 'failed', code: 'key-mismatch' })
      expect(later.sent()).toEqual([])
    })

    it('tells the window only yes or no about a key, never the key itself', async () => {
      const coach = await start(await createProfile(), { ...OTHER_SERVICE })
      await coach.setApiKey('openai-compatible', KEY)
      await coach.set('openaiBaseUrl', 'https://api.openai.com/v1')

      const synced = coach.propSync.mock.calls.flatMap(([, id, , keys]) =>
        id === 'state' ? (keys as (keyof typeof coach.state)[]) : []
      )
      expect(synced).toContain('openaiKeyMismatch')
      for (const key of synced) expect(coach.state[key]).toEqual(expect.any(Boolean))
      expect(JSON.stringify([coach.state, coach.settings, coach.stored])).not.toContain(KEY)
    })

    it('tells the window when a key could not be removed from this computer', async () => {
      const profile = await createProfile()
      const coach = await start(profile, { ...OTHER_SERVICE })
      await coach.setApiKey('openai-compatible', KEY)
      await coach.setApiKey('anthropic', `${KEY}-claude`)
      // The key file cannot be rewritten, as when it is locked or the disk is full.
      await mkdir(join(profile, `${AI_COACH_CREDENTIAL_FILE}.tmp`))

      await expect(coach.clearApiKey('openai-compatible')).resolves.toBe(false)

      expect(coach.state.hasOpenaiKey).toBe(true)
    })
  })

  describe('a key typed into the model field', () => {
    it.each([
      ['openaiModel', 'sk-proj-0123456789abcdef'],
      ['openaiModel', '  SK-PROJ-0123456789ABCDEF\n'],
      ['anthropicModel', 'sk-ant-api03-0123456789abcdef']
    ] as const)('is not saved as %s, shown or logged: %j', async (key, value) => {
      const coach = await start(await createProfile(), { ...OTHER_SERVICE })
      const model = coach.settings[key]

      const refusal = await coach.set(key, value).then(
        () => null,
        (error) => error
      )

      // The window learns that it was refused, and nothing else.
      expect(refusal).toMatchObject({ code: AI_COACH_MODEL_LOOKS_LIKE_KEY })
      expect(`${refusal.message}\n${refusal.stack}`).not.toContain(value.trim())
      expect(coach.settings[key]).toBe(model)
      expect(JSON.stringify([coach.settings, coach.state, coach.stored])).not.toContain(
        value.trim()
      )
      expect(coach.logged()).not.toContain(value.trim())
    })

    it('is recognised as a saved key even when it does not start like one', async () => {
      const plainKey = '0123456789abcdef.fedcba9876543210'
      const coach = await start(await createProfile(), { ...OTHER_SERVICE })
      await coach.setApiKey('openai-compatible', plainKey)

      for (const key of ['openaiModel', 'anthropicModel'] as const) {
        await expect(coach.set(key, plainKey)).rejects.toMatchObject({
          code: AI_COACH_MODEL_LOOKS_LIKE_KEY
        })
      }

      expect(coach.settings.openaiModel).toBe('deepseek-chat')
      expect(JSON.stringify([coach.settings, coach.stored])).not.toContain(plainKey)
      expect(coach.logged()).not.toContain(plainKey)
    })

    it('still takes an ordinary model name', async () => {
      const coach = await start(await createProfile(), { ...OTHER_SERVICE })

      await coach.set('openaiModel', '  deepseek-reasoner ')

      expect(coach.settings.openaiModel).toBe('deepseek-reasoner')
      expect(coach.stored.openaiModel).toBe('deepseek-reasoner')
    })

    it('is not used, sent or logged when it is already in the settings', async () => {
      const strayKey = 'sk-proj-0123456789abcdef'
      const coach = await start(await createProfile(), { ...OTHER_SERVICE, openaiModel: strayKey })
      await coach.setApiKey('openai-compatible', KEY)

      await expect(coach.chat()).resolves.toMatchObject({
        result: 'failed',
        code: 'not-configured'
      })

      expect(coach.sent()).toEqual([])
      expect(coach.logged()).not.toContain(strayKey)
    })
  })
})
