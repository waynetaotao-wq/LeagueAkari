import 'reflect-metadata'

import type { UxCommandLine } from '@shared/shards/league-client-ux'
import axios from 'axios'
import { reaction, toJS } from 'mobx'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DataSource } from 'typeorm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LogMessageFormatter } from '../logger-factory/log-message-formatter'
import { SettingFactoryMain } from '../setting-factory'
import { Setting } from '../storage/entities/Settings'
import { LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE } from './context'
import { LeagueClientMain } from './index'

// The real settings layer over a real in-memory database: what the League client module
// remembers of the last client is read back the way any window can read it (the generic
// settings call) and the way a settings export writes it to a file.

/** Where the "save as" dialog of the export says the file goes. */
const exportDialog = vi.hoisted(() => ({ filePath: '' }))
/** This computer: the data directory of the app, a temporary one per test. */
const computer = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => computer.userData },
  dialog: {
    showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: exportDialog.filePath }))
  },
  // Stands in for the system's encryption: reversible, and never equal to the plain text.
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) =>
      Buffer.from([...Buffer.from(`sealed:${text}`, 'utf8')].reverse()),
    decryptString: (sealed: Buffer) => {
      const text = Buffer.from([...sealed].reverse()).toString('utf8')
      if (!text.startsWith('sealed:')) throw new Error('not sealed by this computer')
      return text.slice('sealed:'.length)
    }
  }
}))
vi.mock('node:original-fs', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  return { default: fs, ...fs }
})
/** Which processes the system finds by name. */
const processes = vi.hoisted(() => ({ byName: {} as Record<string, number[]> }))
vi.mock('@main/native', () => ({
  NATIVE_SUPPORT: { adjustLeagueClientWindowSize: { available: false } },
  adjustLeagueClientWindowSize: vi.fn(),
  getPidsByName: vi.fn(async (name: string) => processes.byName[name] ?? [])
}))
// The client is ready: it accepts the connection.
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class AcceptingWebSocket extends EventEmitter {
    static CLOSED = 3
    readyState = 1
    constructor() {
      super()
      queueMicrotask(() => this.emit('open'))
    }
    send() {}
    close() {}
  }
  return { default: AcceptingWebSocket }
})
vi.mock('../akari-protocol', () => ({ AkariProtocolMain: class {} }))
vi.mock('../ipc', () => ({ AkariIpcMain: class {}, AkariIpcError: class extends Error {} }))
vi.mock('../league-client-ux', () => ({
  LeagueClientUxMain: class {
    static UX_PROCESS_NAME = 'LeagueClientUx.exe'
    static CLIENT_CMD_DEFAULT_POLL_INTERVAL = 2000
    static CLIENT_CMD_LONG_POLL_INTERVAL = 8000
  }
}))
vi.mock('../logger-factory', () => ({ AkariLogger: class {}, LoggerFactoryMain: class {} }))
vi.mock('../mobx-utils', () => ({ MobxUtilsMain: class {} }))
vi.mock('../storage', () => ({
  StorageMain: class {
    static LEAGUE_AKARI_DB_CURRENT_VERSION = 1
  }
}))
vi.mock('./ipc-handlers', () => ({
  LeagueClientIpcHandlers: class {
    register() {}
  }
}))
vi.mock('./lc-state', () => ({
  LeagueClientData: class {
    init() {}
  }
}))

/** The database driver is a native module; without it this whole group shows as skipped. */
const sqliteAvailable = (() => {
  try {
    const Database = require('better-sqlite3')
    new Database(':memory:').close()
    return true
  } catch {
    return false
  }
})()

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
const identity = { port: 51234, pid: 4321, region: 'NA', rsoPlatformId: 'NA1' }
/** What an older version left in the settings: the whole command line. */
const storedByOldVersion = {
  ...client,
  authToken: 'stale-password',
  riotClientAuthToken: 'stale-riot-token'
}
const SECRETS = /made-up|stale|authToken|riotClientAuthToken|certificate|riotClientPort/

const cleanups: Array<() => void | Promise<void>> = []

async function createDatabase() {
  const dataSource = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [Setting]
  })
  await dataSource.initialize()
  cleanups.push(() => dataSource.destroy())
  return dataSource
}

async function startApp(options: {
  stored?: unknown
  /** The auto connect switch as saved in the settings; not saved at all when left out. */
  autoConnect?: boolean
  running: UxCommandLine[]
  /** The database of an earlier run of the app on this computer; a new one when left out. */
  database?: DataSource
}) {
  const dataSource = options.database ?? (await createDatabase())

  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  /** The calls a renderer window can make, by name. */
  const calls = new Map<string, (...args: any[]) => unknown>()
  const ipc = {
    onCall: (_namespace: string, name: string, handler: (...args: any[]) => unknown) =>
      void calls.set(name, handler),
    sendEvent: vi.fn()
  }
  const settingFactory = new SettingFactoryMain(
    ipc as any,
    { dataSource } as any,
    {
      manager: { getInstance: () => ({ mainWindow: { window: {} } }) },
      global: { restart: vi.fn() }
    } as any,
    { create: () => logger } as any
  )
  await settingFactory.onInit()
  if (options.stored !== undefined)
    await settingFactory._saveToStorage(LeagueClientMain.id, 'lastConnectedClient', options.stored)
  if (options.autoConnect !== undefined)
    await settingFactory._saveToStorage(LeagueClientMain.id, 'autoConnect', options.autoConnect)

  // The local interface of the client answers every request with 200, off the network.
  if (!vi.isMockFunction(axios.create)) {
    const create = axios.create.bind(axios)
    vi.spyOn(axios, 'create').mockImplementation((config) =>
      create({
        ...config,
        adapter: async (request) => ({
          data: 'ok',
          headers: {},
          status: 200,
          statusText: 'OK',
          config: request
        })
      })
    )
  }
  const propSync = vi.fn<(namespace: string, stateId: string, obj: any, keys: string[]) => void>()
  const leagueClient = new LeagueClientMain(
    ipc as any,
    { create: () => logger } as any,
    settingFactory,
    {
      propSync,
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    } as any,
    {
      state: { launchedClients: options.running },
      setPollInterval: vi.fn(),
      update: vi.fn()
    } as any,
    { registerDomain: vi.fn(), unregisterDomain: vi.fn() } as any
  )
  cleanups.push(() => leagueClient.onDispose())
  cleanups.push(() => leagueClient.state.setConnectingClient(null))
  await leagueClient.onInit()

  /** Every setting of the League client module, read the way any window can read it. */
  const readFromWindow = () =>
    calls.get('getByPrefix')!({}, LeagueClientMain.id, '') as Promise<Setting[]>
  /** The settings export of the settings page; returns the text of the written file. */
  const exportSettings = async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-settings-export-'))
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }))
    exportDialog.filePath = path.join(directory, 'league-akari-settings.json')
    await calls.get('exportSettingsToJsonFile')!({})
    return fs.readFileSync(exportDialog.filePath, 'utf8')
  }
  /** Every row of the settings table, whatever module it belongs to. */
  const allSettings = () => dataSource.manager.find(Setting)
  /** What the windows are told about the connection right now. */
  const synced = () => {
    const [, , object, keys] = propSync.mock.calls.find(([, stateId]) => stateId === 'state')!
    return Object.fromEntries(keys.map((key) => [key, toJS(object[key])]))
  }
  /** Everything this run wrote to the log, formatted the way the real log is. */
  const writtenLog = () => {
    const formatter = new LogMessageFormatter()
    return [logger.debug, logger.info, logger.warn, logger.error]
      .flatMap((level) => level.mock.calls)
      .map((args) => formatter.objectsToString(...args))
      .join('\n')
  }
  return {
    allSettings,
    database: dataSource,
    exportSettings,
    leagueClient,
    quit: () => leagueClient.onDispose(),
    readFromWindow,
    synced,
    writtenLog
  }
}

/** Where the app keeps the connection for picking it up again: a file of its own. */
const keptFile = () => path.join(computer.userData, LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE)

beforeEach(() => {
  computer.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-league-client-'))
})

afterEach(async () => {
  // Every run of the app waits for its own file to be written when it closes (onDispose);
  // only then does the data directory go.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  fs.rmSync(computer.userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  processes.byName = {}
  vi.restoreAllMocks()
})

describe.skipIf(!sqliteAvailable)('the last connected client in the settings table', () => {
  it('gives no password to a window that reads the settings, nor to an exported file', async () => {
    // One client is running: the app connects to it and remembers it.
    const { exportSettings, leagueClient, readFromWindow } = await startApp({ running: [client] })
    await vi.waitFor(async () => {
      expect(leagueClient.state.connectionState).toBe('connected')
      expect(await readFromWindow()).toHaveLength(1)
    })

    const rows = await readFromWindow()
    expect(rows).toEqual([
      expect.objectContaining({ key: 'league-client-main/lastConnectedClient', value: identity })
    ])
    expect(JSON.stringify(rows)).not.toMatch(SECRETS)

    const exported = await exportSettings()
    expect(JSON.parse(exported).data).toContainEqual({
      key: 'league-client-main/lastConnectedClient',
      value: identity
    })
    expect(exported).not.toMatch(SECRETS)
  })

  it('scrubs what an older version stored and does not connect with it', async () => {
    // Only the window of the client was closed: its process is there, but the main process
    // cannot read a command line. An older version connected from the stored one here.
    processes.byName = { 'LeagueClientUx.exe': [], 'LeagueClient.exe': [4321] }
    const { exportSettings, leagueClient, readFromWindow } = await startApp({
      stored: storedByOldVersion,
      running: []
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(leagueClient.state.connectionState).toBe('disconnected')
    expect(JSON.stringify(await readFromWindow())).not.toMatch(SECRETS)
    expect(await exportSettings()).not.toMatch(SECRETS)
  })

  it('keeps to the auto connect switch stored in the settings when the app starts', async () => {
    // Two clients are running and the one connected last time is remembered, but the player
    // switched auto connect off.
    const second = { ...client, pid: 8765, port: 52345, authToken: 'made-up-other-password' }
    const { leagueClient, readFromWindow } = await startApp({
      stored: identity,
      autoConnect: false,
      running: [client, second]
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(leagueClient.state.connectionState).toBe('disconnected')
    expect(leagueClient.state.connectingClient).toBeNull()
    expect(await readFromWindow()).toContainEqual(
      expect.objectContaining({ key: 'league-client-main/lastConnectedClient', value: identity })
    )
  })

  it('picks the connection up again while the client window is closed, from a file that is in none of the settings, the export, the synced state and the log', async () => {
    // Last run: one client, connected and remembered. Then the app was closed.
    const lastRun = await startApp({ running: [client] })
    await vi.waitFor(async () => {
      expect(lastRun.leagueClient.state.connectionState).toBe('connected')
      expect(await lastRun.readFromWindow()).toHaveLength(1)
    })
    await lastRun.quit()
    const kept = fs.readFileSync(keptFile(), 'utf8')
    const sealed = JSON.parse(kept).client as string
    expect(kept).not.toMatch(SECRETS)

    // During a game the window process of the client is closed and the client itself runs:
    // no command line can be read for it.
    processes.byName = { 'LeagueClientUx.exe': [], 'LeagueClient.exe': [client.pid] }
    const thisRun = await startApp({ running: [], database: lastRun.database })

    await vi.waitFor(() => expect(thisRun.leagueClient.state.connectionState).toBe('connected'))
    // The other main-process modules have the whole connection again.
    expect(thisRun.leagueClient.state.auth).toEqual(client)

    const seenElsewhere = {
      settings: JSON.stringify(await thisRun.allSettings()),
      readByWindow: JSON.stringify(await thisRun.readFromWindow()),
      exported: await thisRun.exportSettings(),
      synced: JSON.stringify(thisRun.synced()),
      log: `${lastRun.writtenLog()}\n${thisRun.writtenLog()}`
    }
    for (const [place, text] of Object.entries(seenElsewhere)) {
      expect(text, place).not.toMatch(SECRETS)
      expect(text, place).not.toContain(sealed)
    }
    expect(thisRun.synced().auth).toEqual(identity)
  })
})
