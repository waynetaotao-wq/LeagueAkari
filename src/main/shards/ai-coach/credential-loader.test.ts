import type { AiCoachProvider } from '@shared/shards/ai-coach'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AiCoachCredentialLoader, type AiCoachKeyCipher } from './credential-loader'

const CLAUDE_KEY = 'sk-ant-test-0123456789abcdef'
const OTHER_KEY = 'sk-other-test-fedcba9876543210'
const CLAUDE_ORIGIN = 'https://api.anthropic.com'
const OTHER_ORIGIN = 'https://api.deepseek.com'
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Stands in for the system's encryption: reversible, and never equal to the plain text. */
function createCipher(values: Partial<AiCoachKeyCipher> = {}): AiCoachKeyCipher {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from([...Buffer.from(`sealed:${text}`, 'utf8')].reverse()),
    decryptString: (sealed) => {
      const text = Buffer.from([...sealed].reverse()).toString('utf8')
      if (!text.startsWith('sealed:')) throw new Error('not sealed by this cipher')
      return text.slice('sealed:'.length)
    },
    ...values
  }
}

const seal = (key: string) => createCipher().encryptString(key).toString('base64')

async function createHarness(cipher = createCipher()) {
  const directory = await mkdtemp(join(tmpdir(), 'akari-ai-coach-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'profile', 'ai-coach-credentials.json')
  const logger = { warn: vi.fn(), info: vi.fn() }
  /** Where each provider is called at right now; a test changes it like a user changes an address. */
  const origins: Record<AiCoachProvider, string | null> = {
    anthropic: CLAUDE_ORIGIN,
    'openai-compatible': OTHER_ORIGIN
  }
  const create = (nextCipher = cipher) =>
    new AiCoachCredentialLoader(filePath, nextCipher, logger, (provider) => origins[provider])
  const logged = () => JSON.stringify([...logger.warn.mock.calls, ...logger.info.mock.calls])
  /** Makes every rewrite of the key file fail, like a locked file or a full disk does. */
  const blockWrites = async () => {
    await mkdir(`${filePath}.tmp`, { recursive: true })
    return () => rm(`${filePath}.tmp`, { recursive: true, force: true })
  }
  return { directory, filePath, logger, logged, origins, create, blockWrites, loader: create() }
}

describe('AiCoachCredentialLoader', () => {
  it('keeps a key across restarts without writing it in the clear', async () => {
    const { loader, create, filePath } = await createHarness()

    await expect(loader.set('anthropic', `  ${CLAUDE_KEY}\n`)).resolves.toEqual({
      result: 'ok',
      persisted: true
    })
    expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBe(CLAUDE_KEY)

    const file = await readFile(filePath, 'utf8')
    expect(file).not.toContain(CLAUDE_KEY)
    expect(JSON.parse(file)).toEqual({
      version: 2,
      keys: { anthropic: { key: expect.any(String), origin: CLAUDE_ORIGIN } }
    })

    const restarted = create()
    expect(restarted.has('anthropic')).toBe(false)
    await restarted.load()
    expect(restarted.get('anthropic', CLAUDE_ORIGIN)).toBe(CLAUDE_KEY)
    expect(restarted.has('openai-compatible')).toBe(false)
  })

  it('keeps one key per provider and removes them separately', async () => {
    const { loader, create, filePath, directory } = await createHarness()
    await loader.set('anthropic', CLAUDE_KEY)
    await loader.set('openai-compatible', OTHER_KEY)

    await expect(loader.clear('anthropic')).resolves.toBe(true)
    expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBeNull()
    expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)

    const restarted = create()
    await restarted.load()
    expect(restarted.has('anthropic')).toBe(false)
    expect(restarted.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)

    // With the last key gone nothing is left on disk, not even an empty file.
    await loader.clear('openai-compatible')
    await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(directory, 'profile'))).toEqual([])
  })

  it('replaces a key with the one entered later', async () => {
    const { loader, create } = await createHarness()
    await loader.set('anthropic', CLAUDE_KEY)
    await loader.set('anthropic', OTHER_KEY)

    const restarted = create()
    await restarted.load()
    expect(restarted.get('anthropic', CLAUDE_ORIGIN)).toBe(OTHER_KEY)
  })

  it.each([
    ['an unknown provider', 'openai', CLAUDE_KEY, 'invalid-provider'],
    ['an empty key', 'anthropic', '   ', 'invalid-key'],
    ['a key with a blank inside', 'anthropic', 'sk-ant test 0123456789', 'invalid-key'],
    ['something that is not text', 'anthropic', { key: CLAUDE_KEY }, 'invalid-key']
  ])('rejects %s and saves nothing', async (_, provider, value, reason) => {
    const { loader, filePath } = await createHarness()

    await expect(loader.set(provider, value)).resolves.toEqual({ result: 'failed', reason })
    expect(loader.has('anthropic')).toBe(false)
    await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(loader.clear('openai')).resolves.toBe(false)
  })

  describe('the address a key was entered for', () => {
    it('hands the key out for that address and for no other', async () => {
      const { loader, origins } = await createHarness()
      await loader.set('openai-compatible', OTHER_KEY)

      expect(loader.status('openai-compatible')).toBe('saved')
      expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
      for (const elsewhere of [
        'https://api.openai.com',
        // Another port or scheme of the same host is another address.
        'https://api.deepseek.com:8443',
        'http://api.deepseek.com',
        ''
      ]) {
        expect(loader.get('openai-compatible', elsewhere)).toBeNull()
      }

      // The user points the provider somewhere else: the key stays saved but is not usable there.
      origins['openai-compatible'] = 'https://api.openai.com'
      expect(loader.status('openai-compatible')).toBe('other-address')
      expect(loader.has('openai-compatible')).toBe(true)
      expect(loader.get('openai-compatible', 'https://api.openai.com')).toBeNull()

      // Back at the address it was entered for, it works again.
      origins['openai-compatible'] = OTHER_ORIGIN
      expect(loader.status('openai-compatible')).toBe('saved')
      expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)

      // While no address is filled in there is nothing to compare with: the key counts as saved.
      origins['openai-compatible'] = null
      expect(loader.status('openai-compatible')).toBe('saved')
    })

    it('remembers the address across restarts, whatever the settings say by then', async () => {
      const { loader, create, origins } = await createHarness()
      await loader.set('openai-compatible', OTHER_KEY)

      // Like a settings file from someone else: the address is theirs, the key file is untouched.
      origins['openai-compatible'] = 'https://relay.example.net'
      const restarted = create()
      await restarted.load()

      expect(restarted.status('openai-compatible')).toBe('other-address')
      expect(restarted.get('openai-compatible', 'https://relay.example.net')).toBeNull()
      expect(restarted.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
    })

    it('ties a replacement to the address in use when it is entered', async () => {
      const { loader, origins } = await createHarness()
      await loader.set('openai-compatible', OTHER_KEY)
      origins['openai-compatible'] = 'https://api.openai.com'

      await loader.set('openai-compatible', `${OTHER_KEY}-new`)

      expect(loader.status('openai-compatible')).toBe('saved')
      expect(loader.get('openai-compatible', 'https://api.openai.com')).toBe(`${OTHER_KEY}-new`)
      expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBeNull()
    })

    it('does not take a key while the provider has no usable address', async () => {
      const { loader, origins, filePath } = await createHarness()
      origins['openai-compatible'] = null

      await expect(loader.set('openai-compatible', OTHER_KEY)).resolves.toEqual({
        result: 'failed',
        reason: 'no-address'
      })
      expect(loader.status('openai-compatible')).toBe('none')
      await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  describe('a key file written before keys were tied to an address', () => {
    async function createOldFile(keys: Partial<Record<AiCoachProvider, string>>) {
      const harness = await createHarness()
      await mkdir(join(harness.directory, 'profile'), { recursive: true })
      await writeFile(harness.filePath, JSON.stringify({ version: 1, keys }), 'utf8')
      return harness
    }

    it('ties each key to the address in use and writes that down', async () => {
      const { loader, create, origins, filePath } = await createOldFile({
        anthropic: seal(CLAUDE_KEY),
        'openai-compatible': seal(OTHER_KEY)
      })

      await loader.load()

      expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBe(CLAUDE_KEY)
      expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
      const file = await readFile(filePath, 'utf8')
      expect(file).not.toContain(CLAUDE_KEY)
      expect(JSON.parse(file)).toEqual({
        version: 2,
        keys: {
          anthropic: { key: seal(CLAUDE_KEY), origin: CLAUDE_ORIGIN },
          'openai-compatible': { key: seal(OTHER_KEY), origin: OTHER_ORIGIN }
        }
      })

      // From now on the key stays with that address, also when the settings change later.
      origins['openai-compatible'] = 'https://relay.example.net'
      const restarted = create()
      await restarted.load()
      expect(restarted.status('openai-compatible')).toBe('other-address')
      expect(restarted.get('openai-compatible', 'https://relay.example.net')).toBeNull()
      expect(restarted.status('anthropic')).toBe('saved')
    })

    it('never ties a key to an address that is filled in later', async () => {
      const { loader, create, origins } = await createOldFile({
        'openai-compatible': seal(OTHER_KEY)
      })
      origins['openai-compatible'] = null

      await loader.load()
      // The key is kept, but belongs to no address.
      expect(loader.status('openai-compatible')).toBe('saved')

      origins['openai-compatible'] = OTHER_ORIGIN
      expect(loader.status('openai-compatible')).toBe('other-address')
      expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBeNull()

      const restarted = create()
      await restarted.load()
      expect(restarted.status('openai-compatible')).toBe('other-address')
      expect(restarted.get('openai-compatible', OTHER_ORIGIN)).toBeNull()
    })
  })

  it('holds the key only in memory when the system cannot encrypt', async () => {
    const { loader, create, filePath } = await createHarness(
      createCipher({ isEncryptionAvailable: () => false })
    )

    expect(loader.canPersist).toBe(false)
    await expect(loader.set('anthropic', CLAUDE_KEY)).resolves.toEqual({
      result: 'ok',
      persisted: false
    })
    expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBe(CLAUDE_KEY)
    await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    const restarted = create()
    await restarted.load()
    expect(restarted.has('anthropic')).toBe(false)
  })

  it('treats a check for encryption that throws as no encryption', async () => {
    const { loader } = await createHarness(
      createCipher({
        isEncryptionAvailable: () => {
          throw new Error('not ready')
        }
      })
    )

    expect(loader.canPersist).toBe(false)
    await expect(loader.set('anthropic', CLAUDE_KEY)).resolves.toEqual({
      result: 'ok',
      persisted: false
    })
  })

  it.each([
    ['is not JSON', '{ broken'],
    ['has another layout', JSON.stringify({ version: 3, keys: { anthropic: seal(CLAUDE_KEY) } })],
    [
      'holds a key without its address',
      JSON.stringify({ version: 2, keys: { anthropic: seal(CLAUDE_KEY) } })
    ],
    ['has no keys', JSON.stringify({ version: 1 })],
    ['holds a list', JSON.stringify([1, 2, 3])]
  ])('starts without keys when the saved file %s', async (_, content) => {
    const { loader, filePath } = await createHarness()
    await loader.set('anthropic', CLAUDE_KEY)
    await writeFile(filePath, content, 'utf8')

    const { create } = { create: () => loader }
    const restarted = create()
    await expect(restarted.load()).resolves.toBeUndefined()
    expect(restarted.has('anthropic')).toBe(false)
    expect(restarted.has('openai-compatible')).toBe(false)
  })

  it('skips a key sealed on another account and keeps the readable one', async () => {
    const { loader, create, filePath, logged } = await createHarness()
    await loader.set('anthropic', CLAUDE_KEY)
    await loader.set('openai-compatible', OTHER_KEY)
    const stored = JSON.parse(await readFile(filePath, 'utf8'))
    stored.keys.anthropic.key = Buffer.from('sealed elsewhere').toString('base64')
    await writeFile(filePath, JSON.stringify(stored), 'utf8')

    const restarted = create()
    await restarted.load()

    expect(restarted.has('anthropic')).toBe(false)
    expect(restarted.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
    expect(logged()).toContain('anthropic')
  })

  it('keeps the key usable and says so when it cannot be written', async () => {
    const { loader, logged } = await createHarness(
      createCipher({
        encryptString: () => {
          throw new Error('encryption failed')
        }
      })
    )

    await expect(loader.set('anthropic', CLAUDE_KEY)).resolves.toEqual({
      result: 'failed',
      reason: 'write-failed'
    })
    expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBe(CLAUDE_KEY)
    expect(logged()).not.toContain(CLAUDE_KEY)
  })

  describe('when the key file cannot be changed', () => {
    it('says a key was not removed, and keeps it, until the file is rewritten', async () => {
      const { loader, create, blockWrites } = await createHarness()
      await loader.set('anthropic', CLAUDE_KEY)
      await loader.set('openai-compatible', OTHER_KEY)
      const unblock = await blockWrites()

      await expect(loader.clear('anthropic')).resolves.toBe(false)
      // What the app holds matches what is on disk: the key is still there, here and after a restart.
      expect(loader.status('anthropic')).toBe('saved')
      const restarted = create()
      await restarted.load()
      expect(restarted.get('anthropic', CLAUDE_ORIGIN)).toBe(CLAUDE_KEY)

      await unblock()
      await expect(loader.clear('anthropic')).resolves.toBe(true)
      expect(loader.status('anthropic')).toBe('none')
      const afterwards = create()
      await afterwards.load()
      expect(afterwards.has('anthropic')).toBe(false)
      expect(afterwards.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
    })

    it('does not leave the old key on disk when its replacement cannot be sealed', async () => {
      let broken = false
      const working = createCipher()
      const { loader, create } = await createHarness(
        createCipher({
          encryptString: (text) => {
            if (broken) throw new Error('encryption failed')
            return working.encryptString(text)
          }
        })
      )
      await loader.set('anthropic', CLAUDE_KEY)
      await loader.set('openai-compatible', OTHER_KEY)
      broken = true

      await expect(loader.set('anthropic', `${CLAUDE_KEY}-new`)).resolves.toEqual({
        result: 'failed',
        reason: 'write-failed'
      })
      // The new key works until the app closes, as the user is told.
      expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBe(`${CLAUDE_KEY}-new`)

      // After a restart the replaced key is not back; the other provider's key is untouched.
      const restarted = create(working)
      await restarted.load()
      expect(restarted.has('anthropic')).toBe(false)
      expect(restarted.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
    })

    it('does not leave the old key on disk when the file cannot be rewritten', async () => {
      const { loader, create, blockWrites, logged } = await createHarness()
      await loader.set('anthropic', CLAUDE_KEY)
      await loader.set('openai-compatible', OTHER_KEY)
      const unblock = await blockWrites()

      await expect(loader.set('anthropic', `${CLAUDE_KEY}-new`)).resolves.toEqual({
        result: 'failed',
        reason: 'write-failed'
      })
      expect(loader.get('anthropic', CLAUDE_ORIGIN)).toBe(`${CLAUDE_KEY}-new`)
      expect(loader.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)

      const restarted = create()
      await restarted.load()
      expect(restarted.has('anthropic')).toBe(false)
      expect(logged()).not.toContain(CLAUDE_KEY)

      // Once the file can be written again, saving puts back everything the app holds.
      await unblock()
      await expect(loader.set('anthropic', `${CLAUDE_KEY}-new`)).resolves.toEqual({
        result: 'ok',
        persisted: true
      })
      const afterwards = create()
      await afterwards.load()
      expect(afterwards.get('anthropic', CLAUDE_ORIGIN)).toBe(`${CLAUDE_KEY}-new`)
      expect(afterwards.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
    })
  })

  it('keeps the file whole when several keys are saved at once', async () => {
    const { loader, create } = await createHarness()

    await Promise.all([
      loader.set('anthropic', CLAUDE_KEY),
      loader.set('openai-compatible', OTHER_KEY),
      loader.set('anthropic', `${CLAUDE_KEY}-2`)
    ])

    const restarted = create()
    await restarted.load()
    expect(restarted.get('anthropic', CLAUDE_ORIGIN)).toBe(`${CLAUDE_KEY}-2`)
    expect(restarted.get('openai-compatible', OTHER_ORIGIN)).toBe(OTHER_KEY)
  })

  it('recognises a key that was typed into another field', async () => {
    const { loader } = await createHarness()
    // Not every service's keys start the same way: a saved key is recognised as it is.
    const plainKey = '0123456789abcdef.fedcba9876543210'
    await loader.set('openai-compatible', plainKey)

    for (const text of [CLAUDE_KEY, 'SK-PROJ-0123456789', '  sk-or-v1-0123456789\n', plainKey]) {
      expect(loader.looksLikeKey(text)).toBe(true)
    }
    for (const text of ['claude-opus-5-5', 'deepseek-chat', 'Qwen/Qwen3-72B', 'ask-me:8b', '']) {
      expect(loader.looksLikeKey(text)).toBe(false)
    }
  })

  it('never writes a key to the log', async () => {
    const { loader, create, filePath, logged } = await createHarness()
    await loader.set('anthropic', CLAUDE_KEY)
    await loader.set('openai-compatible', OTHER_KEY)
    await writeFile(filePath, '{ broken', 'utf8')
    await create().load()
    await loader.clear('anthropic')
    await loader.set('anthropic', 'short')

    expect(logged()).not.toContain(CLAUDE_KEY)
    expect(logged()).not.toContain(OTHER_KEY)
  })
})
