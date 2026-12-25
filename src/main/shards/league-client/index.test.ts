import 'reflect-metadata'

import { AKARI_NO_RETRY_HEADER } from '@shared/akari-protocol/namespace'
import { AKARI_PROXY_REQUEST_ID_HEADER } from '@shared/akari-protocol/proxy-request-cancellation'
import type { UxCommandLine } from '@shared/shards/league-client-ux'
import axios, { AxiosError } from 'axios'
import axiosRetry from 'axios-retry'
import { safeStorage } from 'electron'
import { reaction, toJS, when } from 'mobx'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AkariProtocolDomainHandler } from '../akari-protocol/context'
import { LogMessageFormatter } from '../logger-factory/log-message-formatter'
import { LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE } from './context'
import { LeagueClientMain } from './index'

/** 系统里按进程名能找到哪些进程；`unavailable` 为 true 时连进程列表都查不了 */
const processes = vi.hoisted(() => ({
  byName: {} as Record<string, number[]>,
  unavailable: false
}))

vi.mock('@main/native', () => ({
  NATIVE_SUPPORT: { adjustLeagueClientWindowSize: { available: false } },
  adjustLeagueClientWindowSize: vi.fn(),
  getPidsByName: vi.fn(async (name: string) => {
    if (processes.unavailable) throw new Error('the process list cannot be read')
    return processes.byName[name] ?? []
  })
}))

/**
 * 这台电脑：程序的数据目录（每个测试一个临时目录）、系统的加密是否可用。
 * 加密用一个可逆的替身，密文里看不到原文。
 */
const computer = vi.hoisted(() => ({ userData: '', canEncrypt: true }))
vi.mock('electron', () => ({
  app: { getPath: () => computer.userData },
  safeStorage: {
    isEncryptionAvailable: () => computer.canEncrypt,
    encryptString: (text: string) =>
      Buffer.from([...Buffer.from(`sealed:${text}`, 'utf8')].reverse()),
    decryptString: (sealed: Buffer) => {
      const text = Buffer.from([...sealed].reverse()).toString('utf8')
      if (!text.startsWith('sealed:')) throw new Error('not sealed by this computer')
      return text.slice('sealed:'.length)
    }
  }
}))

/** 主进程向客户端发起过的每一次连接：地址和认证头 */
const sockets = vi.hoisted(() => [] as Array<{ url: string; authorization: string }>)
/**
 * 客户端的本地接口：默认还没准备好，每次连接都被拒绝；`accepts` 为 true 时接受连接；
 * `unauthorized` 为 true 时端口通着、但不认这个口令
 */
const lcuServer = vi.hoisted(() => ({ accepts: false, unauthorized: false }))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class LcuWebSocket extends EventEmitter {
    static CLOSED = 3
    readyState = 3
    constructor(url: string, options: { headers?: { Authorization?: string } } = {}) {
      super()
      sockets.push({ url, authorization: options.headers?.Authorization ?? '' })
      queueMicrotask(() => {
        if (lcuServer.unauthorized) {
          this.emit('unexpected-response', {}, { statusCode: 401, statusMessage: 'Unauthorized' })
        } else if (lcuServer.accepts) {
          this.readyState = 1
          this.emit('open')
        } else {
          this.emit(
            'error',
            Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
          )
        }
      })
    }
    send() {}
    close() {}
  }
  return { default: LcuWebSocket }
})

vi.mock('../akari-protocol', () => ({
  AkariProtocolMain: class {
    static convertWebStreamToNodeStream(body: ReadableStream) {
      return body
    }
    static shouldNotHaveBody(status: number) {
      return status === 204
    }
  }
}))
vi.mock('../ipc', () => ({ AkariIpcMain: class {} }))
vi.mock('../league-client-ux', () => ({
  LeagueClientUxMain: class {
    static UX_PROCESS_NAME = 'LeagueClientUx.exe'
    static CLIENT_CMD_DEFAULT_POLL_INTERVAL = 2000
    static CLIENT_CMD_LONG_POLL_INTERVAL = 8000
  }
}))
vi.mock('../logger-factory', () => ({ AkariLogger: class {}, LoggerFactoryMain: class {} }))
vi.mock('../mobx-utils', () => ({ MobxUtilsMain: class {} }))
vi.mock('../setting-factory', () => ({ SettingFactoryMain: class {} }))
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

// 全部是编造的值
const LCU_PASSWORD = 'made-up-lcu-password'
const RIOT_CLIENT_TOKEN = 'made-up-riot-client-token'
const CERTIFICATE = 'made-up-certificate'
const client: UxCommandLine = {
  port: 51234,
  pid: 4321,
  authToken: LCU_PASSWORD,
  certificate: CERTIFICATE,
  region: 'NA',
  rsoPlatformId: 'NA1',
  riotClientPort: 51235,
  riotClientAuthToken: RIOT_CLIENT_TOKEN
}
/** 日志里允许出现的客户端信息 */
const loggable = { port: 51234, pid: 4321, region: 'NA', rsoPlatformId: 'NA1' }

const cleanups: Array<() => void | Promise<void>> = []

function createLeagueClient(
  /** 设置里存着的「上次连接的客户端」；null 表示没有存过 */
  lastConnectedClient: unknown,
  /** 主进程自己读到的、正在运行的客户端 */
  launchedClients: UxCommandLine[] = [],
  /** 设置表出了毛病：`refusesWrites` 为 true 时写不进去（删除仍然可以） */
  storage: { refusesWrites?: boolean } = {}
) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  /** 这个模块存进设置里的东西（真实程序里是数据库的设置表，设置导出会把它整行写出去） */
  const stored = new Map<string, unknown>()
  if (lastConnectedClient !== null) stored.set('lastConnectedClient', lastConnectedClient)
  const settingService = {
    applyToState: vi.fn(async () => {}),
    _getFromStorage: vi.fn(async (key: string) => stored.get(key)),
    _saveToStorage: vi.fn(async (key: string, value: unknown) => {
      if (storage.refusesWrites) throw new Error('database is locked')
      stored.set(key, structuredClone(value))
    }),
    _removeFromStorage: vi.fn(async (key: string) => {
      stored.delete(key)
    })
  }
  const registerDomain = vi.fn<(name: string, handler: AkariProtocolDomainHandler) => void>()
  const propSync = vi.fn<(namespace: string, stateId: string, obj: any, keys: string[]) => void>()
  const leagueClient = new LeagueClientMain(
    { sendEvent: vi.fn(), onCall: vi.fn() } as any,
    { create: () => logger } as any,
    { register: () => settingService } as any,
    {
      propSync,
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    } as any,
    { state: { launchedClients }, setPollInterval: vi.fn(), update: vi.fn() } as any,
    { registerDomain, unregisterDomain: vi.fn() } as any
  )
  cleanups.push(() => leagueClient.onDispose())
  // 连不上会每 2 秒重试：测试结束时把连接目标清掉，让重试停下来
  cleanups.push(() => leagueClient.state.setConnectingClient(null))

  /** 此刻同步给各个窗口的连接状态（界面进程能看到的全部） */
  const synced = () => {
    const [, , object, keys] = propSync.mock.calls.find(([, stateId]) => stateId === 'state')!
    return Object.fromEntries(keys.map((key) => [key, toJS(object[key])]))
  }

  /** 这个模块写进日志的全部文字（按真实日志的格式化方式） */
  const writtenLog = () => {
    const formatter = new LogMessageFormatter()
    return [logger.debug, logger.info, logger.warn, logger.error]
      .flatMap((level) => level.mock.calls)
      .map((args) => formatter.objectsToString(...args))
      .join('\n')
  }

  return { leagueClient, logger, writtenLog, registerDomain, synced, stored }
}

/** 客户端准备好了：接受连接，本地接口的请求都答 200（不真的发到网络上） */
function lcuAccepts() {
  lcuServer.accepts = true
  if (vi.isMockFunction(axios.create)) return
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

beforeEach(() => {
  computer.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-league-client-'))
  computer.canEncrypt = true
})

afterEach(async () => {
  // 每个程序实例退出时（onDispose）都等自己的文件写完，之后才删数据目录
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  fs.rmSync(computer.userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  sockets.length = 0
  lcuServer.accepts = false
  lcuServer.unauthorized = false
  processes.byName = {}
  processes.unavailable = false
  vi.restoreAllMocks()
})

describe('LeagueClientMain proxy', () => {
  it('never retries an uncertain Zed99 page write and strips internal headers without disabling normal read retries', async () => {
    const { leagueClient, registerDomain } = createLeagueClient(null)
    const handle = registerDomain.mock.calls.find(([name]) => name === 'league-client')![1]
    const seen: string[] = []
    const http = axios.create({
      adapter: async (config) => {
        seen.push(config.method!)
        expect(config.headers.has(AKARI_NO_RETRY_HEADER)).toBe(false)
        expect(config.headers.has(AKARI_PROXY_REQUEST_ID_HEADER)).toBe(false)
        if (config.method === 'put' || seen.filter((m) => m === 'get').length === 1)
          throw new AxiosError('Response lost', 'ECONNRESET', config)
        return { data: '[]', headers: {}, status: 200, statusText: 'OK', config }
      }
    })
    axiosRetry(http, { retries: 2 })
    vi.spyOn(leagueClient, 'request').mockImplementation((config) => http.request(config))
    const path = '/lol-perks/v1/currentpage'
    const url = 'akari://league-client' + path
    const write = await handle(
      path,
      new Request(url, {
        method: 'PUT',
        body: '9',
        headers: {
          [AKARI_NO_RETRY_HEADER]: '1',
          [AKARI_PROXY_REQUEST_ID_HEADER]: 'test',
          'content-type': 'application/json'
        }
      }),
      {}
    )
    expect(write.status).toBe(500)
    expect(await write.text()).toBe('Response lost')
    const read = await handle(path, new Request(url), {})
    expect(read.status).toBe(200)
    expect(seen).toEqual(['put', 'get', 'get'])
  })
})

describe('LeagueClientMain connection log', () => {
  it('names the client by port, pid and region only, never by its password or tokens', async () => {
    // 上次连接的客户端还开着：启动时接着连它（旧版存下来的是整条命令行，连口令一起）
    const { leagueClient, logger, writtenLog } = createLeagueClient(client, [client])

    await leagueClient.onInit()
    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith('Target client', expect.anything())
    )
    // 之后连接成功
    leagueClient.state.setConnected(client)

    expect(logger.info).toHaveBeenCalledWith('Trying to resume connection', loggable)
    expect(logger.info).toHaveBeenCalledWith('Target client', loggable)
    expect(logger.debug).toHaveBeenCalledWith('LCU state changed: connected', loggable)

    const text = writtenLog()
    expect(text).toContain('51234')
    expect(text).not.toContain(LCU_PASSWORD)
    expect(text).not.toContain(RIOT_CLIENT_TOKEN)
    expect(text).not.toContain(CERTIFICATE)
    expect(text).not.toMatch(/authToken|riotClientAuthToken/)
  })
})

// 第二个客户端，同样全部是编造的值
const OTHER_PASSWORD = 'made-up-other-password'
const other: UxCommandLine = {
  port: 52345,
  pid: 8765,
  authToken: OTHER_PASSWORD,
  certificate: CERTIFICATE,
  region: 'NA',
  rsoPlatformId: 'NA1',
  riotClientPort: 52346,
  riotClientAuthToken: 'made-up-other-riot-token'
}
const basic = (password: string) => `Basic ${Buffer.from(`riot:${password}`).toString('base64')}`
/** 这些都不能出现在同步给界面的状态里 */
const SECRETS = /made-up|authToken|riotClientAuthToken|certificate|riotClientPort/

describe('what renderers are told about the connection', () => {
  it('names the client being connected to and the connected one without their passwords', async () => {
    const { leagueClient, synced } = createLeagueClient(null, [client, other])
    await leagueClient.onInit()
    expect(synced()).toEqual({
      auth: null,
      connectionState: 'disconnected',
      connectingClient: null
    })

    leagueClient.state.setConnectingClient(other)
    expect(synced().connectingClient).toEqual({
      port: 52345,
      pid: 8765,
      region: 'NA',
      rsoPlatformId: 'NA1'
    })
    expect(JSON.stringify(synced())).not.toMatch(SECRETS)

    leagueClient.state.setConnectingClient(null)
    leagueClient.state.setConnected(client)
    expect(synced()).toEqual({
      auth: loggable,
      connectionState: 'connected',
      connectingClient: null
    })
    expect(JSON.stringify(synced())).not.toMatch(SECRETS)

    // 主进程里的其它模块照旧拿得到完整的连接信息（Riot 客户端的请求要用到）
    expect(leagueClient.state.auth).toBe(client)
  })

  it('hands out the password of the connected client only when asked for it', async () => {
    const { leagueClient } = createLeagueClient(null, [client])

    expect(leagueClient.getAuthToken()).toBeNull()
    leagueClient.state.setConnected(client)
    expect(leagueClient.getAuthToken()).toBe(LCU_PASSWORD)
    leagueClient.state.setDisconnected()
    expect(leagueClient.getAuthToken()).toBeNull()
  })
})

describe('connecting to the client picked in a window', () => {
  /** 两个客户端都开着，自动连接关掉：连哪个完全由界面里的选择决定 */
  const twoClients = async () => {
    const created = createLeagueClient(null, [client, other])
    created.leagueClient.settings.setAutoConnect(false)
    await created.leagueClient.onInit()
    return created
  }

  it('connects to that client with the password the main process read itself', async () => {
    const { leagueClient } = await twoClients()

    // 界面只说进程号
    expect(await leagueClient.connect({ pid: other.pid })).toBe(true)

    expect(leagueClient.state.connectingClient).toEqual(other)
    await vi.waitFor(() =>
      expect(sockets).toContainEqual({
        url: `wss://riot:${OTHER_PASSWORD}@127.0.0.1:52345`,
        authorization: basic(OTHER_PASSWORD)
      })
    )
    expect(sockets.every((socket) => socket.url.includes(':52345'))).toBe(true)
  })

  it('ignores a password that comes from a window', async () => {
    const { leagueClient } = await twoClients()

    // 旧版界面发来的是整条命令行：现在只认里面的进程号
    const fromWindow = { ...other, authToken: 'forged', port: 1 }
    await leagueClient.connect(fromWindow)

    expect(leagueClient.state.connectingClient).toEqual(other)
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0))
    expect(sockets[0]).toEqual({
      url: `wss://riot:${OTHER_PASSWORD}@127.0.0.1:52345`,
      authorization: basic(OTHER_PASSWORD)
    })
  })

  it('does not start connecting to a client that is no longer running', async () => {
    const { leagueClient } = await twoClients()

    expect(await leagueClient.connect({ pid: 999 })).toBe(false)

    expect(leagueClient.state.connectingClient).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sockets).toEqual([])
  })
})

describe('peeking at a client before connecting to it', () => {
  /** 那个客户端的本地接口：当前召唤师和头像 */
  const lcu = () => {
    const get = vi.fn(async (url: string) =>
      url === '/lol-summoner/v1/current-summoner'
        ? { data: { profileIconId: 7, gameName: 'Tester', tagLine: 'TEST' }, headers: {} }
        : { data: Uint8Array.from([1, 2, 3]).buffer, headers: { 'content-type': 'image/png' } }
    )
    const create = vi.spyOn(axios, 'create').mockReturnValue({ get } as any)
    return { create, get }
  }

  it('asks the picked client who is logged in, with the password the main process holds', async () => {
    const { leagueClient } = createLeagueClient(null, [client, other])
    const { create, get } = lcu()

    const peeked = await leagueClient.peekClient({ pid: other.pid })

    expect(peeked).toEqual({
      summoner: { profileIconId: 7, gameName: 'Tester', tagLine: 'TEST' },
      profileIcon: 'data:image/png;base64,AQID'
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0]).toMatchObject({
      baseURL: 'https://127.0.0.1:52345',
      headers: { Authorization: basic(OTHER_PASSWORD) }
    })
    expect(get).toHaveBeenCalledWith('/lol-game-data/assets/v1/profile-icons/7.jpg', {
      responseType: 'arraybuffer'
    })
  })

  it('has nothing to show for a client that is no longer running', async () => {
    const { leagueClient } = createLeagueClient(null, [client])
    const { create } = lcu()

    expect(await leagueClient.peekClient({ pid: other.pid })).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })
})

/** 第二个客户端里可以存、可以给界面看的那四项 */
const otherInfo = { port: 52345, pid: 8765, region: 'NA', rsoPlatformId: 'NA1' }
/** 旧版存进设置里的样子：整条命令行，连两个口令和证书（这里的口令故意和现在的不一样） */
const storedByOldVersion = (commandLine: UxCommandLine) => ({
  ...commandLine,
  authToken: 'stale-password',
  riotClientAuthToken: 'stale-riot-token'
})
/** 这些都不能留在设置里：设置表任何窗口都读得到，导出设置时也会整行写进文件 */
const STORED_SECRETS = /made-up|stale|authToken|riotClientAuthToken|certificate|riotClientPort/
/** 等一小会儿，让本该发生的连接有机会发生 */
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('remembering which client was connected', () => {
  it('stores only its port, process id, region and platform', async () => {
    lcuAccepts()
    // 只开着一个客户端：启动后自动连上
    const { leagueClient, stored } = createLeagueClient(null, [client])
    await leagueClient.onInit()

    await vi.waitFor(() => expect(stored.has('lastConnectedClient')).toBe(true))

    expect(leagueClient.state.connectionState).toBe('connected')
    expect(stored.get('lastConnectedClient')).toEqual(loggable)
    expect(JSON.stringify([...stored])).not.toMatch(STORED_SECRETS)
    // 主进程自己手里的连接信息还是完整的
    expect(leagueClient.state.auth).toEqual(client)
  })

  it('rewrites what an older version stored, passwords and all, when the app starts', async () => {
    // 自动连接关着：以前这种情况下启动时根本不碰这条记录
    const { leagueClient, stored } = createLeagueClient(storedByOldVersion(client), [])
    leagueClient.settings.setAutoConnect(false)

    await leagueClient.onInit()

    expect(stored.get('lastConnectedClient')).toEqual(loggable)
    expect(JSON.stringify([...stored])).not.toMatch(STORED_SECRETS)
  })

  it('leaves no password behind either when that client is gone', async () => {
    const { leagueClient, stored } = createLeagueClient(storedByOldVersion(client), [other])

    await leagueClient.onInit()

    expect(JSON.stringify([...stored])).not.toMatch(STORED_SECRETS)
  })

  it('removes the old value altogether when it cannot be rewritten', async () => {
    const { leagueClient, logger, stored, writtenLog } = createLeagueClient(
      storedByOldVersion(client),
      [],
      { refusesWrites: true }
    )
    leagueClient.settings.setAutoConnect(false)

    await leagueClient.onInit()

    expect(stored.has('lastConnectedClient')).toBe(false)
    expect(logger.error).not.toHaveBeenCalled()
    expect(writtenLog()).not.toMatch(STORED_SECRETS)
  })

  it.each([
    ['a text', 'made-up-lcu-password'],
    ['a list', [client]],
    ['a client without a port', { pid: 4321, authToken: LCU_PASSWORD }],
    ['a client whose process id is not a number', { ...client, pid: '4321' }]
  ])('removes a stored value it cannot read: %s', async (_name, value) => {
    const { leagueClient, logger, stored } = createLeagueClient(value, [client, other])
    leagueClient.settings.setAutoConnect(false)

    await leagueClient.onInit()

    expect(stored.has('lastConnectedClient')).toBe(false)
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('picking the connection up again when the app starts', () => {
  it('connects to the client connected last time when it is still running', async () => {
    // 开着两个客户端：不记得上次连的是哪个的话，不会自动连任何一个
    const { leagueClient, logger, stored } = createLeagueClient(otherInfo, [client, other])

    await leagueClient.onInit()

    await vi.waitFor(() =>
      expect(sockets).toContainEqual({
        url: `wss://riot:${OTHER_PASSWORD}@127.0.0.1:52345`,
        authorization: basic(OTHER_PASSWORD)
      })
    )
    expect(sockets.every((socket) => socket.url.endsWith(':52345'))).toBe(true)
    expect(logger.info).toHaveBeenCalledWith('Trying to resume connection', otherInfo)
    expect(stored.get('lastConnectedClient')).toEqual(otherInfo)
  })

  it('uses the password it reads itself, never one an older version stored', async () => {
    const { leagueClient, stored } = createLeagueClient(storedByOldVersion(other), [client, other])

    await leagueClient.onInit()

    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0))
    expect(sockets[0]).toEqual({
      url: `wss://riot:${OTHER_PASSWORD}@127.0.0.1:52345`,
      authorization: basic(OTHER_PASSWORD)
    })
    expect(JSON.stringify(sockets)).not.toContain('stale')
    expect(stored.get('lastConnectedClient')).toEqual(otherInfo)
  })

  it('does not connect from stored passwords when only the client window was closed', async () => {
    // 界面进程关了、客户端进程还在：主进程读不到它的命令行。旧版这时拿存下来的口令去连。
    processes.byName = { 'LeagueClientUx.exe': [], 'LeagueClient.exe': [4321] }
    const { leagueClient, stored } = createLeagueClient(storedByOldVersion(client), [])

    await leagueClient.onInit()
    await aMoment()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectingClient).toBeNull()
    expect(JSON.stringify([...stored])).not.toMatch(STORED_SECRETS)
  })

  it('quietly does nothing when that client is no longer running', async () => {
    const gone = { port: 59999, pid: 999, region: 'NA', rsoPlatformId: 'NA1' }
    const { leagueClient, logger, stored } = createLeagueClient(gone, [client, other])

    await leagueClient.onInit()
    await aMoment()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectingClient).toBeNull()
    expect(stored.has('lastConnectedClient')).toBe(false)
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('does not take a running client for it when only the process id is the same', async () => {
    const { leagueClient } = createLeagueClient({ ...otherInfo, port: 50001 }, [client, other])

    await leagueClient.onInit()
    await aMoment()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectingClient).toBeNull()
  })

  it('does not connect by itself while auto connect is switched off', async () => {
    const { leagueClient, stored } = createLeagueClient(otherInfo, [client, other])
    leagueClient.settings.setAutoConnect(false)

    await leagueClient.onInit()
    await aMoment()

    expect(sockets).toEqual([])
    expect(stored.get('lastConnectedClient')).toEqual(otherInfo)
  })
})

/** 程序自己留着的那份连接信息放在哪：数据目录下单独的一个文件，不在设置表里 */
const keptFile = () => path.join(computer.userData, LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE)
/** 用这台电脑的加密把那个文件解开看（只看不动）；没有这个文件是 null */
const readKept = (): UxCommandLine | null => {
  if (!fs.existsSync(keptFile())) return null
  const { client: sealed } = JSON.parse(fs.readFileSync(keptFile(), 'utf8'))
  return JSON.parse(safeStorage.decryptString(Buffer.from(sealed, 'base64')))
}
/** 这段文字里出现了哪些不该出现的东西：两个口令、认证头里的写法、文件里的密文 */
const leaksIn = (text: string, sealed = '') =>
  [
    LCU_PASSWORD,
    RIOT_CLIENT_TOKEN,
    Buffer.from(`riot:${LCU_PASSWORD}`).toString('base64'),
    Buffer.from(`riot:${RIOT_CLIENT_TOKEN}`).toString('base64'),
    ...(sealed ? [sealed] : [])
  ].filter((secret) => text.includes(secret))

/**
 * 上一次运行：只开着这一个客户端，程序自动连上了它，之后程序退出（不是用户主动断开）。
 * 返回那次运行，里面有它留在设置表里的东西。
 */
async function connectedLastTime(commandLine: UxCommandLine) {
  lcuAccepts()
  const lastRun = createLeagueClient(null, [commandLine])
  await lastRun.leagueClient.onInit()
  await when(() => lastRun.leagueClient.state.connectionState === 'connected')
  await lastRun.leagueClient.onDispose()
  expect(fs.existsSync(keptFile())).toBe(true)
  sockets.length = 0
  return lastRun
}
/** 只关了客户端的界面：界面进程没了（读不到命令行），客户端进程还在。对局中常见。 */
const onlyTheWindowIsClosed = (commandLine: UxCommandLine) => {
  processes.byName = { 'LeagueClientUx.exe': [], 'LeagueClient.exe': [commandLine.pid] }
}
/** 等久一点：要是程序打算拿留着的那一份去连，这段时间够它读完文件、发起连接 */
const longEnoughToUseWhatItKept = () => new Promise((resolve) => setTimeout(resolve, 100))

describe('picking the connection up again while the client window is closed', () => {
  it('connects with the connection it kept from last time', async () => {
    const lastRun = await connectedLastTime(client)
    onlyTheWindowIsClosed(client)
    const { leagueClient, logger } = createLeagueClient(
      lastRun.stored.get('lastConnectedClient'),
      []
    )

    await leagueClient.onInit()

    await vi.waitFor(() => expect(leagueClient.state.connectionState).toBe('connected'))
    expect(sockets).toEqual([
      { url: `wss://riot:${LCU_PASSWORD}@127.0.0.1:51234`, authorization: basic(LCU_PASSWORD) }
    ])
    // 主进程里的其它模块又拿到了完整的连接信息（Riot 客户端的请求要用另一个口令）
    expect(leagueClient.state.auth).toEqual(client)
    expect(logger.info).toHaveBeenCalledWith('Trying to resume connection', loggable)
    // 程序再退出以后那份连接信息还留着，下次启动还能用
    await leagueClient.onDispose()
    expect(readKept()).toEqual(client)
  })

  it.each([
    ['that process is gone', {}],
    ['the process id now belongs to another program', { 'SomethingElse.exe': [4321] }]
  ])('uses nothing of what it kept when %s', async (_name, running) => {
    const lastRun = await connectedLastTime(client)
    processes.byName = running
    const { leagueClient, stored } = createLeagueClient(
      lastRun.stored.get('lastConnectedClient'),
      []
    )

    await leagueClient.onInit()

    // 那个客户端已经不在了：它的口令和记录都不留
    await vi.waitFor(() => expect(stored.has('lastConnectedClient')).toBe(false))
    expect(fs.existsSync(keptFile())).toBe(false)
    await aMoment()
    expect(sockets).toEqual([])
    expect(leagueClient.state.connectionState).toBe('disconnected')
  })

  it('uses nothing of what it kept, and deletes nothing, when it cannot tell which processes are running', async () => {
    const lastRun = await connectedLastTime(client)
    onlyTheWindowIsClosed(client)
    processes.unavailable = true
    const { leagueClient, stored } = createLeagueClient(
      lastRun.stored.get('lastConnectedClient'),
      []
    )

    await leagueClient.onInit()
    await longEnoughToUseWhatItKept()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectionState).toBe('disconnected')
    // 没法确认不等于它不在了：留着的东西不动
    expect(readKept()).toEqual(client)
    expect(stored.get('lastConnectedClient')).toEqual(loggable)
  })

  it('does not use what it kept when another client took over that process id', async () => {
    const lastRun = await connectedLastTime(client)
    // 同一个进程号上现在是另一个客户端（端口不同），而且它的命令行读得到
    const successor = { ...client, port: 50001, authToken: 'made-up-successor-password' }
    processes.byName = { 'LeagueClient.exe': [client.pid] }
    const { leagueClient, stored } = createLeagueClient(lastRun.stored.get('lastConnectedClient'), [
      successor,
      other
    ])

    await leagueClient.onInit()

    await vi.waitFor(() => expect(stored.has('lastConnectedClient')).toBe(false))
    expect(fs.existsSync(keptFile())).toBe(false)
    await aMoment()
    expect(sockets).toEqual([])
  })

  // 设置里记的和留着的不是同一个客户端（比如上次连上以后设置没写进去，或者设置是导入的）
  it.each([
    ['the same process id on another port', { ...loggable, port: 50001 }],
    ['another process id on the same port', { ...loggable, pid: 8765 }]
  ])('does not use what it kept when the settings remember %s', async (_name, remembered) => {
    await connectedLastTime(client)
    // 记着的那个进程号确实是一个开着的客户端，读不到它的命令行
    processes.byName = { 'LeagueClientUx.exe': [], 'LeagueClient.exe': [remembered.pid] }
    const { leagueClient, stored } = createLeagueClient(remembered, [])

    await leagueClient.onInit()

    // 对不上号的口令不留
    await vi.waitFor(() => expect(fs.existsSync(keptFile())).toBe(false))
    await aMoment()
    expect(sockets).toEqual([])
    expect(leagueClient.state.connectionState).toBe('disconnected')
    // 那个进程还是客户端，记着的那四项不用动
    expect(stored.get('lastConnectedClient')).toEqual(remembered)
  })

  it('drops what it kept when the settings no longer say which client that was', async () => {
    await connectedLastTime(client)
    onlyTheWindowIsClosed(client)
    // 设置被重置或者换成了别处导入的：没有「上次连接的客户端」这一条
    const { leagueClient } = createLeagueClient(null, [])

    await leagueClient.onInit()

    expect(fs.existsSync(keptFile())).toBe(false)
    await aMoment()
    expect(sockets).toEqual([])
  })

  it('prefers the command line it can read over what it kept', async () => {
    const lastRun = await connectedLastTime(client)
    // 界面开着：读得到命令行。（这里故意让读到的口令和留着的不一样，看用的是哪个。）
    // 开着两个客户端，所以不是「只有一个就自动连它」连上的，是接着连上次那个。
    const readNow = { ...client, authToken: 'made-up-password-read-now' }
    processes.byName = {
      'LeagueClientUx.exe': [1111, 2222],
      'LeagueClient.exe': [client.pid, other.pid]
    }
    const { leagueClient } = createLeagueClient(lastRun.stored.get('lastConnectedClient'), [
      readNow,
      other
    ])

    await leagueClient.onInit()

    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0))
    expect(sockets[0]).toEqual({
      url: 'wss://riot:made-up-password-read-now@127.0.0.1:51234',
      authorization: basic('made-up-password-read-now')
    })
    expect(JSON.stringify(sockets)).not.toContain(LCU_PASSWORD)
  })

  it.each([
    ['the client refuses the connection', { unauthorized: false }],
    ['the client does not accept the password any more', { unauthorized: true }]
  ])('tries once and forgets what it kept when %s', async (_name, server) => {
    const lastRun = await connectedLastTime(client)
    const sealed = JSON.parse(fs.readFileSync(keptFile(), 'utf8')).client as string
    lcuServer.accepts = false
    lcuServer.unauthorized = server.unauthorized
    onlyTheWindowIsClosed(client)
    const { leagueClient, stored, writtenLog } = createLeagueClient(
      lastRun.stored.get('lastConnectedClient'),
      []
    )

    await leagueClient.onInit()

    // 口令删了，设置里记的那四项也删了：这个客户端不再作数
    await vi.waitFor(() => expect(stored.has('lastConnectedClient')).toBe(false))
    expect(fs.existsSync(keptFile())).toBe(false)
    await aMoment()
    expect(sockets).toHaveLength(1)
    expect(leagueClient.state.connectionState).toBe('disconnected')
    expect(leagueClient.state.connectingClient).toBeNull()
    // 失败的那次尝试也没有把口令写到别处
    expect(leaksIn(writtenLog(), sealed)).toEqual([])
    expect(leaksIn(JSON.stringify([...stored]), sealed)).toEqual([])
  })

  it('does not use what it kept while auto connect is switched off', async () => {
    const lastRun = await connectedLastTime(client)
    onlyTheWindowIsClosed(client)
    const { leagueClient } = createLeagueClient(lastRun.stored.get('lastConnectedClient'), [])
    leagueClient.settings.setAutoConnect(false)

    await leagueClient.onInit()
    await longEnoughToUseWhatItKept()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectionState).toBe('disconnected')
  })

  it('uses what it kept when the app starts only, not when auto connect is switched on later', async () => {
    const lastRun = await connectedLastTime(client)
    onlyTheWindowIsClosed(client)
    // 启动时自动连接关着，没有接着连
    const { leagueClient } = createLeagueClient(lastRun.stored.get('lastConnectedClient'), [])
    leagueClient.settings.setAutoConnect(false)
    await leagueClient.onInit()
    await longEnoughToUseWhatItKept()

    // 之后打开自动连接：只按读得到的命令行连，留着的口令不在这时候用
    leagueClient.settings.setAutoConnect(true)
    await longEnoughToUseWhatItKept()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectionState).toBe('disconnected')
  })
})

describe('the connection kept for picking it up again', () => {
  it('is replaced by every new connection', async () => {
    lcuAccepts()
    const { leagueClient } = createLeagueClient(null, [client, other])
    leagueClient.settings.setAutoConnect(false)
    await leagueClient.onInit()

    await leagueClient.connect({ pid: client.pid })
    await vi.waitFor(() => expect(readKept()).toEqual(client))

    await leagueClient.connect({ pid: other.pid })
    await vi.waitFor(() => expect(readKept()).toEqual(other))
    expect(fs.readdirSync(computer.userData)).toEqual([LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE])
  })

  it('is on disk by the time the app has closed, however soon after connecting that is', async () => {
    lcuAccepts()
    const { leagueClient } = createLeagueClient(null, [client])
    await leagueClient.onInit()

    // 刚连上、文件还没来得及写，程序就退出
    await when(() => leagueClient.state.connectionState === 'connected')
    await leagueClient.onDispose()

    expect(fs.readdirSync(computer.userData)).toEqual([LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE])
    expect(readKept()).toEqual(client)
  })

  it('is deleted when the player disconnects on purpose', async () => {
    lcuAccepts()
    const { leagueClient, stored } = createLeagueClient(null, [client])
    await leagueClient.onInit()
    await vi.waitFor(() => expect(fs.existsSync(keptFile())).toBe(true))

    leagueClient.disconnect()

    await vi.waitFor(() => expect(fs.existsSync(keptFile())).toBe(false))
    // 记着上次连的是哪个不要紧，那里面没有口令
    expect(stored.get('lastConnectedClient')).toEqual(loggable)

    // 下次启动时只关了界面的客户端不会被连上
    await leagueClient.onDispose()
    sockets.length = 0
    onlyTheWindowIsClosed(client)
    const nextRun = createLeagueClient(stored.get('lastConnectedClient'), [])
    await nextRun.leagueClient.onInit()
    await longEnoughToUseWhatItKept()

    expect(sockets).toEqual([])
    expect(nextRun.leagueClient.state.connectionState).toBe('disconnected')
  })

  it('is not written at all when the system cannot encrypt it', async () => {
    computer.canEncrypt = false
    lcuAccepts()
    const lastRun = createLeagueClient(null, [client])
    await lastRun.leagueClient.onInit()
    await vi.waitFor(() => expect(lastRun.leagueClient.state.connectionState).toBe('connected'))
    await lastRun.leagueClient.onDispose()

    expect(fs.readdirSync(computer.userData)).toEqual([])

    // 没有留下口令：下次启动时只关了界面的客户端连不上，要等读得到命令行
    sockets.length = 0
    onlyTheWindowIsClosed(client)
    const { leagueClient } = createLeagueClient(lastRun.stored.get('lastConnectedClient'), [])
    await leagueClient.onInit()
    await longEnoughToUseWhatItKept()

    expect(sockets).toEqual([])
    expect(leagueClient.state.connectionState).toBe('disconnected')
  })

  it('is sealed in a file of its own and shows up nowhere else', async () => {
    const lastRun = await connectedLastTime(client)
    const kept = fs.readFileSync(keptFile(), 'utf8')
    const sealed = JSON.parse(kept).client as string

    // 文件里没有明文
    expect(leaksIn(kept)).toEqual([])
    expect(kept).not.toMatch(/made-up|authToken|riotClientAuthToken/)
    // 设置表、同步给窗口的状态、日志里都没有它，明文和密文都没有
    expect(leaksIn(JSON.stringify([...lastRun.stored]), sealed)).toEqual([])
    expect(leaksIn(JSON.stringify(lastRun.synced()), sealed)).toEqual([])
    expect(leaksIn(lastRun.writtenLog(), sealed)).toEqual([])

    // 下次启动用它连上以后也一样
    onlyTheWindowIsClosed(client)
    const resumed = createLeagueClient(lastRun.stored.get('lastConnectedClient'), [])
    await resumed.leagueClient.onInit()
    await vi.waitFor(() => expect(resumed.leagueClient.state.connectionState).toBe('connected'))
    expect(resumed.synced().auth).toEqual(loggable)
    expect(leaksIn(JSON.stringify([...resumed.stored]), sealed)).toEqual([])
    expect(leaksIn(JSON.stringify(resumed.synced()), sealed)).toEqual([])
    expect(leaksIn(resumed.writtenLog(), sealed)).toEqual([])
  })
})
