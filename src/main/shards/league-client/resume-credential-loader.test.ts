import type { UxCommandLine } from '@shared/shards/league-client-ux'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  LeagueClientResumeCredentialLoader,
  type ResumeCredentialCipher
} from './resume-credential-loader'

// Every value is made up.
const client: UxCommandLine = {
  port: 51234,
  pid: 4321,
  authToken: 'made-up-lcu-password',
  certificate: 'made-up-certificate',
  region: 'NA',
  rsoPlatformId: 'NA1',
  riotClientPort: 51235,
  riotClientAuthToken: 'made-up-riot-client-token'
}
const other: UxCommandLine = {
  ...client,
  port: 52345,
  pid: 8765,
  authToken: 'made-up-other-password'
}
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Stands in for the system's encryption: reversible, and never equal to the plain text. */
function createCipher(values: Partial<ResumeCredentialCipher> = {}): ResumeCredentialCipher {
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
const seal = (value: unknown) =>
  createCipher().encryptString(JSON.stringify(value)).toString('base64')

async function createHarness(cipher = createCipher()) {
  const directory = await mkdtemp(join(tmpdir(), 'akari-league-client-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'profile', 'league-client-resume.json')
  const create = (nextCipher = cipher) =>
    new LeagueClientResumeCredentialLoader(filePath, nextCipher)
  /** Puts a file where the kept connection goes, as an earlier run or another program might. */
  const plant = async (content: string) => {
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, content, 'utf8')
  }
  /** Makes every rewrite of the file fail, like a locked file or a full disk does. */
  const blockWrites = () => mkdir(`${filePath}.tmp`, { recursive: true })
  /** Everything the loader left in the data directory. */
  const files = async () =>
    existsSync(dirname(filePath)) ? (await readdir(dirname(filePath))).sort() : []
  return { filePath, create, plant, blockWrites, files, loader: create() }
}

describe('LeagueClientResumeCredentialLoader', () => {
  it('keeps the last client across restarts without writing any of it in the clear', async () => {
    const { loader, create, filePath } = await createHarness()

    await expect(loader.save(client)).resolves.toBe(true)

    const file = await readFile(filePath, 'utf8')
    expect(JSON.parse(file)).toEqual({ version: 1, client: expect.any(String) })
    expect(file).not.toMatch(/made-up|password|authToken|riotClientAuthToken|certificate/)
    // Another run of the app reads it back whole.
    await expect(create().load()).resolves.toEqual(client)
  })

  it('keeps a client whose command line had no region and nothing about the Riot client', async () => {
    const { loader, create } = await createHarness()
    // What reading such a command line gives: empty texts and port 0 for the missing parts.
    const bare = {
      ...client,
      region: '',
      rsoPlatformId: '',
      riotClientPort: 0,
      riotClientAuthToken: ''
    }

    await expect(loader.save(bare)).resolves.toBe(true)

    await expect(create().load()).resolves.toEqual(bare)
  })

  it('holds one client only: a new one replaces the one before', async () => {
    const { loader, create, files } = await createHarness()

    await loader.save(client)
    await loader.save(other)

    await expect(create().load()).resolves.toEqual(other)
    expect(await files()).toEqual(['league-client-resume.json'])
  })

  it('keeps nothing once it was cleared', async () => {
    const { loader, create, files } = await createHarness()
    await loader.save(client)

    await expect(loader.clear()).resolves.toBe(true)

    expect(await files()).toEqual([])
    await expect(create().load()).resolves.toBeNull()
    // Clearing when there is nothing is fine too.
    await expect(loader.clear()).resolves.toBe(true)
  })

  it('writes nothing when the system cannot encrypt, and drops what an earlier run kept', async () => {
    const { loader, create, files } = await createHarness()
    await loader.save(client)
    const withoutEncryption = create(createCipher({ isEncryptionAvailable: () => false }))

    // What is on disk cannot be opened any more, so it is not offered and does not stay.
    await expect(withoutEncryption.load()).resolves.toBeNull()
    expect(await files()).toEqual([])

    await expect(withoutEncryption.save(other)).resolves.toBe(false)
    expect(await files()).toEqual([])
    await expect(create().load()).resolves.toBeNull()
  })

  it('does not leave the client kept before when the next one cannot be encrypted', async () => {
    const { loader, create, files } = await createHarness()
    await loader.save(client)

    // The app is connected to another client now; what is on disk is the old one.
    const withoutEncryption = create(createCipher({ isEncryptionAvailable: () => false }))
    await expect(withoutEncryption.save(other)).resolves.toBe(false)

    expect(await files()).toEqual([])
  })

  it('treats a system that fails while encrypting like one that cannot encrypt', async () => {
    const { loader, create, files } = await createHarness()
    await loader.save(client)
    const failing = create(
      createCipher({
        encryptString: () => {
          throw new Error('encryption failed')
        }
      })
    )

    await expect(failing.save(other)).resolves.toBe(false)
    expect(await files()).toEqual([])
  })

  it.each([
    ['text that is not JSON', 'not json at all'],
    ['a file of another version', JSON.stringify({ version: 2, client: seal(client) })],
    ['a seal that cannot be opened', JSON.stringify({ version: 1, client: 'bm90IHNlYWxlZA==' })],
    [
      'the command line in the clear',
      JSON.stringify({ version: 1, client: JSON.stringify(client) })
    ],
    [
      'a client without its password',
      JSON.stringify({ version: 1, client: seal({ ...client, authToken: '' }) })
    ],
    [
      'a client whose port is not a number',
      JSON.stringify({ version: 1, client: seal({ ...client, port: '51234' }) })
    ],
    ['something that is not a client', JSON.stringify({ version: 1, client: seal([client]) })]
  ])('offers nothing for %s, and removes the file', async (_name, content) => {
    const { loader, plant, files } = await createHarness()
    await plant(content)

    await expect(loader.load()).resolves.toBeNull()
    expect(await files()).toEqual([])
  })

  it('has finished everything it was asked for once it reports being idle', async () => {
    const { loader, create, files, filePath } = await createHarness()

    // Nobody waits for these three, as when the app connects, is told to forget and connects
    // again right before it closes.
    void loader.save(client)
    void loader.clear()
    void loader.save(other)
    await loader.whenIdle()

    expect(existsSync(filePath)).toBe(true)
    expect(await files()).toEqual(['league-client-resume.json'])
    await expect(create().load()).resolves.toEqual(other)
  })

  it('leaves the old client behind neither when the new one cannot be written', async () => {
    const { loader, create, blockWrites, filePath } = await createHarness()
    await loader.save(client)
    await blockWrites()

    await expect(loader.save(other)).resolves.toBe(false)

    // The connection kept before belongs to a client that is no longer the connected one.
    expect(existsSync(filePath)).toBe(false)
    await expect(create().load()).resolves.toBeNull()
  })
})
