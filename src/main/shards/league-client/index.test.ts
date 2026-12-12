import 'reflect-metadata'

import { AKARI_NO_RETRY_HEADER } from '@shared/akari-protocol/namespace'
import { AKARI_PROXY_REQUEST_ID_HEADER } from '@shared/akari-protocol/proxy-request-cancellation'
import type { UxCommandLine } from '@shared/shards/league-client-ux'
import axios, { AxiosError } from 'axios'
import axiosRetry from 'axios-retry'
import { reaction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AkariProtocolDomainHandler } from '../akari-protocol/context'
import { LogMessageFormatter } from '../logger-factory/log-message-formatter'
import { LeagueClientMain } from './index'

/** 系统里按进程名能找到哪些进程 */
const processes = vi.hoisted(() => ({ byName: {} as Record<string, number[]> }))

vi.mock('@main/native', () => ({
  NATIVE_SUPPORT: { adjustLeagueClientWindowSize: { available: false } },
  adjustLeagueClientWindowSize: vi.fn(),
  getPidsByName: vi.fn(async (name: string) => processes.byName[name] ?? [])
}))

// 客户端还没准备好：每次连接都被拒绝
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class RefusingWebSocket extends EventEmitter {
    static CLOSED = 3
    readyState = 3
    constructor() {
      super()
      queueMicrotask(() =>
        this.emit(
          'error',
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        )
      )
    }
    close() {}
  }
  return { default: RefusingWebSocket }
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

function createLeagueClient(lastConnectedClient: UxCommandLine | null) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const settingService = {
    applyToState: vi.fn(async () => {}),
    _getFromStorage: vi.fn(async () => lastConnectedClient),
    _saveToStorage: vi.fn(async () => {}),
    _removeFromStorage: vi.fn(async () => {})
  }
  const registerDomain = vi.fn<(name: string, handler: AkariProtocolDomainHandler) => void>()
  const leagueClient = new LeagueClientMain(
    { sendEvent: vi.fn(), onCall: vi.fn() } as any,
    { create: () => logger } as any,
    { register: () => settingService } as any,
    {
      propSync: vi.fn(),
      reaction: (...args: Parameters<typeof reaction>) => {
        const dispose = reaction(...args)
        cleanups.push(dispose)
        return dispose
      }
    } as any,
    { state: { launchedClients: [] }, setPollInterval: vi.fn(), update: vi.fn() } as any,
    { registerDomain, unregisterDomain: vi.fn() } as any
  )
  cleanups.push(() => leagueClient.onDispose())

  /** 这个模块写进日志的全部文字（按真实日志的格式化方式） */
  const writtenLog = () => {
    const formatter = new LogMessageFormatter()
    return [logger.debug, logger.info, logger.warn, logger.error]
      .flatMap((level) => level.mock.calls)
      .map((args) => formatter.objectsToString(...args))
      .join('\n')
  }

  return { leagueClient, logger, writtenLog, registerDomain }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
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
    // 只关了界面、客户端进程还在：启动时会按上次连接的信息再试一次
    processes.byName = { 'LeagueClientUx.exe': [], 'LeagueClient.exe': [4321] }
    const { leagueClient, logger, writtenLog } = createLeagueClient(client)

    await leagueClient.onInit()
    await vi.waitFor(() => {
      expect(logger.info).toHaveBeenCalledWith('Target client', expect.anything())
      expect(leagueClient.state.connectingClient).toBeNull()
    })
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
