import { NATIVE_SUPPORT, adjustLeagueClientWindowSize, getPidsByName } from '@main/native'
import { AKARI_NO_RETRY_HEADER } from '@shared/akari-protocol/namespace'
import { AKARI_PROXY_REQUEST_ID_HEADER } from '@shared/akari-protocol/proxy-request-cancellation'
import { IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import { SUBSCRIBED_LCU_ENDPOINTS } from '@shared/constants/subscribed-lcu-endpoints'
import { LeagueClientHttpApiAxiosHelper } from '@shared/http-api-axios-helper/league-client'
import {
  type UxClientInfo,
  type UxClientSelector,
  UxCommandLine,
  toUxClientInfo
} from '@shared/shards/league-client-ux'
import { SummonerInfo } from '@shared/types/league-client/summoner'
import { RadixEventEmitter } from '@shared/utils/event-emitter'
import { sleep } from '@shared/utils/sleep'
import axios, { AxiosInstance, AxiosRequestConfig, isAxiosError } from 'axios'
import { AxiosRetry } from 'axios-retry'
import { app, safeStorage } from 'electron'
import { compareShallow } from 'mobx'
import fs from 'node:fs'
import { ClientRequestArgs } from 'node:http'
import https from 'node:https'
import path from 'node:path'
import PQueue from 'p-queue'
import WebSocket from 'ws'
import { z } from 'zod'

import { AkariProtocolMain } from '../akari-protocol'
import { AkariIpcMain } from '../ipc'
import { LeagueClientUxMain } from '../league-client-ux'
import { AkariLogger, LoggerFactoryMain } from '../logger-factory'
import { MobxUtilsMain } from '../mobx-utils'
import { SettingFactoryMain } from '../setting-factory'
import { SetterSettingService } from '../setting-factory/setter-setting-service'
import {
  LEAGUE_CLIENT_MAIN_NAMESPACE,
  LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE,
  LeagueClientLcuUninitializedError,
  type LeagueClientMainContext
} from './context'
import { LeagueClientIpcHandlers } from './ipc-handlers'
import { LAST_CONNECTED_CLIENT_KEY, readLastConnectedClient } from './last-connected-client'
import { LeagueClientData } from './lc-state'
import { LeagueClientResumeCredentialLoader } from './resume-credential-loader'
import { LeagueClientSettings, LeagueClientState, LeagueClientSyncedState } from './state'

const axiosRetry = require('axios-retry').default as AxiosRetry

export { LeagueClientLcuUninitializedError }
export type { LeagueClientMainContext }

/**
 * League Client 相关功能, 包括与 LeagueClient.exe 的连接, 封装的 HTTP 请求, 以及 WebSocket 通信
 */
@Shard(LeagueClientMain.id)
export class LeagueClientMain implements IAkariShardInitDispose {
  static id = LEAGUE_CLIENT_MAIN_NAMESPACE

  static CONNECT_TO_LC_RETRY_INTERVAL = 2000
  static HTTP_PING_URL = '/riotclient/auth-token'
  static REQUEST_TIMEOUT_MS = 17500
  static FIXED_ITEM_SET_PREFIX = 'akari1'

  static PROCESS_NAME = 'LeagueClient.exe'

  public readonly settings = new LeagueClientSettings()
  public readonly state = new LeagueClientState()
  /** [lolps] What the renderers see of `state`: the clients without their passwords. */
  public readonly syncedState = new LeagueClientSyncedState(this.state)

  private readonly _logger: AkariLogger
  private readonly _settingService: SetterSettingService
  private readonly _context: LeagueClientMainContext
  private readonly _ipcHandlers: LeagueClientIpcHandlers
  /**
   * [lolps] 上次连接的客户端的连接信息（含口令），加密后单独存一个文件，只有这个模块碰它：
   * 不进设置表、不同步给窗口、没有任何调用能把它读出去、不写日志。见 resume-credential-loader.ts。
   */
  private readonly _resumeCredentialLoader: LeagueClientResumeCredentialLoader

  private _httpClient: AxiosInstance | null = null
  private _webSocket: WebSocket | null = null

  private _leagueClientApi: LeagueClientHttpApiAxiosHelper | null = null
  private _leagueClientData: LeagueClientData

  private _eventBus = new RadixEventEmitter()

  private _rendererSubIncrement = 1
  private readonly _rendererSubMap = new Map<string, () => void>()

  private _assetLimiter = new PQueue({ concurrency: 8 })

  private _manuallyDisconnected = false

  get http() {
    if (!this._httpClient) {
      throw new LeagueClientLcuUninitializedError()
    }

    return this._httpClient
  }

  get api() {
    if (!this._leagueClientApi) {
      throw new LeagueClientLcuUninitializedError()
    }

    return this._leagueClientApi
  }

  get data() {
    return this._leagueClientData
  }

  get events() {
    return this._eventBus
  }

  constructor(
    private readonly _ipc: AkariIpcMain,
    readonly _loggerFactory: LoggerFactoryMain,
    readonly _settingFactory: SettingFactoryMain,
    private readonly _mobxUtils: MobxUtilsMain,
    private readonly _leagueClientUx: LeagueClientUxMain,
    private readonly _protocol: AkariProtocolMain
  ) {
    this._logger = _loggerFactory.create(LeagueClientMain.id)
    this._settingService = _settingFactory.register(
      LeagueClientMain.id,
      {
        autoConnect: { default: this.settings.autoConnect, schema: z.boolean() }
      },
      this.settings
    )

    this._context = {
      ipc: this._ipc,
      leagueClient: this,
      logger: this._logger,
      mobxUtils: this._mobxUtils,
      namespace: LeagueClientMain.id
    }
    this._ipcHandlers = new LeagueClientIpcHandlers(this._context)
    this._leagueClientData = new LeagueClientData(this._context)
    this._resumeCredentialLoader = new LeagueClientResumeCredentialLoader(
      path.join(app.getPath('userData'), LEAGUE_CLIENT_RESUME_CREDENTIAL_FILE),
      safeStorage
    )

    this._registerProtocol()
  }

  async onInit() {
    this._leagueClientData.init()
    const settingsApplied = this._setupState()
    this._ipcHandlers.register()
    // [lolps] 旧版把上次连接的整条命令行（连口令）存在设置里。先把它清干净再往下走：
    // 这一步做完之前这个模块不算启动完，窗口来读设置、用户导出设置都在它之后。
    const lastConnectedClient = await this._scrubLastConnectedClient()
    if (!lastConnectedClient) {
      // 不记得上次连的是哪个客户端，加密留着的那份口令也就对不上号了：不留
      await this._resumeCredentialLoader.clear()
    }
    this._watchConnection(settingsApplied, lastConnectedClient)
  }

  async onDispose() {
    this._manuallyDisconnected = true
    this._disconnect()
    this.events.clear()
    this._protocol.unregisterDomain('league-client')
    // [lolps] 刚连上就退出时，加密留着的那份连接信息可能还没写完：等它写完（或删完）再算清理结束
    await this._resumeCredentialLoader.whenIdle()
  }

  /**
   * [lolps] 读出设置里记的「上次连接的客户端」，顺手把旧版留下的口令清掉。
   *
   * 现在只存端口、进程号、大区和平台（last-connected-client.ts）。存着别的东西（旧版的整条命令行）
   * 就改写成这四项，认不出来就删掉；返回的也只有这四项，存着的口令无论如何不会被拿去连接。
   */
  private async _scrubLastConnectedClient(): Promise<UxClientInfo | null> {
    try {
      const stored = await this._settingService._getFromStorage(LAST_CONNECTED_CLIENT_KEY)
      if (stored === undefined || stored === null) {
        return null
      }

      const { client, clean } = readLastConnectedClient(stored)
      if (clean) {
        return client
      }

      if (client) {
        const rewritten = await this._settingService
          ._saveToStorage(LAST_CONNECTED_CLIENT_KEY, client)
          .then(
            () => true,
            () => false
          )
        if (rewritten) {
          return client
        }
      }

      // 认不出来，或者改写没成功：整条删掉，不让带口令的那一份留着
      await this._settingService._removeFromStorage(LAST_CONNECTED_CLIENT_KEY)
      return null
    } catch (error) {
      // 只记报错的那句话：整个错误对象里可能带着正在处理的那条设置
      this._logger.warn(
        'Failed to clean up the stored last connected client',
        error instanceof Error ? error.message : String(error)
      )
      return null
    }
  }

  /**
   * [lolps] 启动时接着连上次连接的那个客户端。
   *
   * 设置里只记着它的端口和进程号。口令先从主进程自己读到的命令行里取：同一个进程号、同一个端口的
   * 客户端还开着就连它，连的是自己读到的那一条。
   *
   * 读不到它的命令行时（只关了客户端的界面、客户端还开着——对局中常见；命令行是从界面进程上
   * 读的），改用程序自己加密留着的那份连接信息试一次，条件见 _takeResumeCredential。
   * 上游这时用的是存在设置里的整条命令行；设置里现在不存口令，所以另留了这一份。
   */
  private async _tryResumeConnection(last: UxClientInfo) {
    await this._leagueClientUx.update()
    const client = this._leagueClientUx.state.launchedClients.find(
      (c) => c.pid === last.pid && c.port === last.port
    )

    if (client) {
      // 日志只记端口、pid 和大区；authToken / riotClientAuthToken 是客户端密码，不能进日志
      this._logger.info('Trying to resume connection', toUxClientInfo(client))
      this.state.setConnectingClient(client)
      return
    }

    const kept = await this._takeResumeCredential(last)
    if (kept) {
      this._logger.info('Trying to resume connection', toUxClientInfo(kept))
      // 不等它连完：和上面一样，后面的自动连接、日志这些监听照常挂上
      void this._resumeOnce(kept)
    }
  }

  /**
   * [lolps] 加密留着的那份连接信息现在能不能用；能用就返回它，其余情况返回 null。
   *
   * 三条都成立才用：读不到这个进程号的命令行；这个进程号现在仍然是一个客户端进程
   * （LeagueClient.exe）；留着的那一份说的正是它（进程号和端口都对得上）。
   *
   * 确定已经不是它了（进程没了、进程号上换了别的程序或别的客户端）：口令和设置里的记录都删掉。
   * 对不上号的口令也删掉。只是没留口令（系统加密不可用、旧版升级上来）：什么都不动。
   */
  private async _takeResumeCredential(last: UxClientInfo): Promise<UxCommandLine | null> {
    // 读得到这个进程号的命令行，端口却不是记着的那个：这个进程号上已经是另一个客户端
    let gone = this._leagueClientUx.state.launchedClients.some((c) => c.pid === last.pid)

    if (!gone) {
      try {
        gone = !(await getPidsByName(LeagueClientMain.PROCESS_NAME)).includes(last.pid)
      } catch {
        // 查进程时出错：没法确认，口令不用，也不删。
        // 注意 Windows 上系统的进程快照失败时，底层返回的是空列表而不是出错，和「进程没了」分不出来，
        // 那种情况会走下面「已经不是它了」的分支（两样都删，等客户端界面打开后照常连接）。
        return null
      }
    }

    if (gone) {
      await this._forgetLastConnectedClient()
      return null
    }

    const kept = await this._resumeCredentialLoader.load()
    if (kept && kept.pid === last.pid && kept.port === last.port) {
      return kept
    }

    if (kept) {
      await this._resumeCredentialLoader.clear()
    }
    return null
  }

  /**
   * [lolps] 用加密留着的连接信息连一次。连不上（被拒绝、口令不认、超时，不管哪种）就把它删掉，
   * 不重试；之后等客户端界面打开，照常按读到的命令行连接。
   */
  private async _resumeOnce(kept: UxCommandLine) {
    try {
      await this._connectToLcu(kept)
    } catch (error) {
      await this._forgetLastConnectedClient()
      // 只记原因的代号（如 ECONNREFUSED）：错误对象和它的说明文字里可能带着连接地址
      const code = (error as NodeJS.ErrnoException | null)?.code
      this._logger.info(
        'Could not resume connection, the kept connection is dropped',
        ...(typeof code === 'string' && /^\w+$/.test(code) ? [code] : [])
      )
    }
  }

  /** [lolps] 上次连接的那个客户端已经不作数了：加密留着的口令和设置里记的那四项都删掉。 */
  private async _forgetLastConnectedClient() {
    await this._resumeCredentialLoader.clear()
    await this._settingService._removeFromStorage(LAST_CONNECTED_CLIENT_KEY).catch(() => {})
  }

  private _registerProtocol() {
    this._protocol.registerDomain('league-client', async (uri, req, context) => {
      const reqHeaders: Record<string, string> = {}
      req.headers.forEach((value, key) => {
        reqHeaders[key] = value
      })
      delete reqHeaders[AKARI_PROXY_REQUEST_ID_HEADER]
      const noRetry = reqHeaders[AKARI_NO_RETRY_HEADER] === '1'
      delete reqHeaders[AKARI_NO_RETRY_HEADER]

      try {
        const config: AxiosRequestConfig = {
          method: req.method,
          url: uri,
          data: req.body ? AkariProtocolMain.convertWebStreamToNodeStream(req.body) : undefined,
          validateStatus: () => true,
          responseType: 'stream',
          headers: reqHeaders,
          signal: context.signal,
          // [lolps] A second attempt after an uncertain write can cross a champion swap.
          ...(noRetry ? { 'axios-retry': { retries: 0 } } : {})
        }

        const res = await this.request(config)

        const resHeaders = Object.fromEntries(
          Object.entries(res.headers).filter(([_, value]) => typeof value === 'string')
        )

        return new Response(AkariProtocolMain.shouldNotHaveBody(res.status) ? null : res.data, {
          statusText: res.statusText,
          headers: resHeaders,
          status: res.status
        })
      } catch (error) {
        this._logger.warn(`Failed to LeagueClient request`, error)

        if (error instanceof LeagueClientLcuUninitializedError) {
          return new Response(JSON.stringify({ error: error.name }), {
            headers: { 'Content-Type': 'application/json' },
            status: 503
          })
        }

        return new Response((error as Error).message, {
          headers: { 'Content-Type': 'text/plain' },
          status: 500
        })
      }
    })
  }

  private async _setupState() {
    await this._settingService.applyToState()

    // [lolps] 同步给界面的是不含口令的那一份；完整的连接信息只留在主进程的 this.state 里。
    this._mobxUtils.propSync(LeagueClientMain.id, 'state', this.syncedState, [
      'auth',
      'connectionState',
      'connectingClient'
    ])
    this._mobxUtils.propSync(LeagueClientMain.id, 'settings', this.settings, ['autoConnect'])
  }

  async requestForRenderer(config: AxiosRequestConfig) {
    if (this.state.connectionState !== 'connected') {
      throw new LeagueClientLcuUninitializedError()
    }

    // 通过 IPC 调用的网络请求，则是不完整的可序列化信息
    try {
      const { config: c, request, ...rest } = await this._httpClient!.request(config)
      return { ...rest, config: { data: c.data, url: c.url } }
    } catch (error) {
      if (isAxiosError(error) && error.response) {
        const { config: c, request, ...rest } = error.response
        return { ...rest, config: { data: c.data, url: c.url } }
      }

      this._logger.warn('LeagueClient HTTP Client Error', error)
      throw error
    }
  }

  /**
   * [lolps] 连接界面里选中的那个客户端。界面只说进程号，口令由主进程从自己读到的命令行里取：
   * 命令行不再同步给界面，界面发来的其它字段一概不用。
   * @returns 这个客户端还在运行、已经开始连接时为 true
   */
  async connect(target: UxClientSelector) {
    if (this.state.connectionState === 'connected') {
      this._disconnect()
    }

    await this._leagueClientUx.update()
    const client = this._findLaunchedClient(target)
    // 刚刷新过的列表里已经没有它（客户端关掉了）：不连，也不留下连接目标
    this.state.setConnectingClient(client)
    return client !== null
  }

  private _findLaunchedClient(target: UxClientSelector) {
    return this._leagueClientUx.state.launchedClients.find((c) => c.pid === target.pid) ?? null
  }

  /**
   * [lolps] 当前连接的客户端的口令，只给设置里的调试页显示用。它不再随连接状态同步到各个窗口，
   * 要看的时候才取。
   */
  getAuthToken() {
    return this.state.auth?.authToken ?? null
  }

  disconnect() {
    this._manuallyDisconnected = true
    this._disconnect()
    // [lolps] 用户自己断开的：加密留着的口令随之删掉，下次启动不会拿它去连。
    // （程序退出走的是 onDispose，不经过这里，那一份留着给下次启动用。）
    void this._resumeCredentialLoader.clear()
  }

  subscribeLcuEndpoint(uri: string) {
    const newId = `__${this._rendererSubIncrement++}`
    const dispose = this._eventBus.on(uri, (data, params) => {
      this._ipc.sendEvent(LeagueClientMain.id, 'extra-lcu-event', newId, data, params)
    })
    this._rendererSubMap.set(newId, dispose)

    this._logger.debug(`Renderer subscribed to LCU event ${uri}, ID: ${newId}`)

    return newId
  }

  unsubscribeLcuEndpoint(subId: string) {
    const dispose = this._rendererSubMap.get(subId)
    if (dispose) {
      dispose()
      this._rendererSubMap.delete(subId)

      this._logger.debug(`Renderer unsubscribed from LCU event, ID: ${subId}`)

      return true
    }

    return false
  }

  /**
   * 断开与 LeagueClient 的连接, 主要是 WebSocket
   */
  private _disconnect() {
    if (this._webSocket) {
      this._webSocket.close()
    }

    this._webSocket = null
    this._httpClient = null
    this._leagueClientApi = null

    this.state.setDisconnected()
  }

  private async _watchConnection(
    settingsApplied: Promise<unknown>,
    lastConnectedClient: UxClientInfo | null
  ) {
    this._mobxUtils.reaction(
      () => this.state.connectingClient,
      (auth) => {
        if (!auth) {
          return
        }

        this._doConnectingLoop()
      }
    )

    // [lolps] 设置读完才知道自动连接开没开（原来不等，存着「关」的时候启动时也会去接着连）
    await settingsApplied.catch(() => {})

    if (this.settings.autoConnect && lastConnectedClient) {
      await this._tryResumeConnection(lastConnectedClient)
    }

    // 当客户端唯一时，自动连接到该 LeagueClient
    this._mobxUtils.reaction(
      () =>
        [
          this.settings.autoConnect,
          this._leagueClientUx.state.launchedClients,
          this.state.connectionState
        ] as const,
      async ([s, c, conn], prev) => {
        if (conn === 'connected') {
          return
        }

        // 抖动一下可以清除该状态
        if (prev && prev[0] === false && s === true) {
          this._manuallyDisconnected = false
        }

        if (s) {
          if (c.length === 1) {
            if (!this._manuallyDisconnected) {
              this.state.setConnectingClient(c[0])
            }
          } else {
            this.state.setConnectingClient(null)
          }
        }
      },
      { fireImmediately: true }
    )

    // 仅作为日志记录
    this._mobxUtils.reaction(
      () => [this.state.auth, this.state.connectionState] as const,
      ([a, s]) => {
        if (a) {
          // [lolps] 同上：任何日志级别都不记 authToken / riotClientAuthToken
          const { port, pid, region, rsoPlatformId } = a
          this._logger.debug(`LCU state changed: ${s}`, { port, pid, region, rsoPlatformId })
        } else {
          this._logger.debug(`LCU state changed: ${s}`, a)
        }
      },
      { equals: compareShallow }
    )

    /**
     * 在连接上之后，查询的速度放缓
     */
    this._mobxUtils.reaction(
      () => this.state.connectionState,
      (state) => {
        if (state === 'connected') {
          this._leagueClientUx.setPollInterval(LeagueClientUxMain.CLIENT_CMD_LONG_POLL_INTERVAL)
        } else {
          this._leagueClientUx.setPollInterval(
            LeagueClientUxMain.CLIENT_CMD_DEFAULT_POLL_INTERVAL,
            true
          )
        }
      }
    )
  }

  private async _doConnectingLoop() {
    while (true) {
      // 连接途中，目标丢失，停止连接
      if (!this.state.connectingClient) {
        break
      }

      // 目标连接对象已不在当前启动列表中，停止连接
      // [lolps] 原来这里和循环末尾有一条「只试一次、不看启动列表」的旁路，给「按存下来的口令重连」
      // 用。这个循环里的连接目标现在一定是主进程自己读到的命令行里的一条；启动时用加密留着的
      // 连接信息试的那一次不走这个循环，见 _resumeOnce。
      if (
        !this._leagueClientUx.state.launchedClients.find(
          (c) => c.pid === this.state.connectingClient?.pid
        )
      ) {
        this.state.setConnectingClient(null)
        break
      }

      try {
        await this._connectToLcu(this.state.connectingClient)
        this.state.setConnectingClient(null) // finished connecting!
        break
      } catch (error) {
        if ((error as any).code !== 'ECONNREFUSED') {
          this._ipc.sendEvent(LeagueClientMain.id, 'error-connecting', (error as any)?.message)
          this._logger.warn(`Error connecting to LC`, error)
          break
        }
      }

      await sleep(LeagueClientMain.CONNECT_TO_LC_RETRY_INTERVAL)
    }
  }

  private _wsPromisified(
    url: string,
    options: WebSocket.ClientOptions | ClientRequestArgs = {},
    timeout = 17500
  ): Promise<WebSocket> {
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, options)

      const timer = setTimeout(() => {
        ws.close()
        reject(new Error(`WebSocket connection timed out after ${timeout}ms`))
      }, timeout)

      ws.on('open', () => {
        clearTimeout(timer)
        resolve(ws)
      })

      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(timer)
        reject(new Error(`WebSocket unexpected response: ${res.statusCode} ${res.statusMessage}`))
      })

      ws.on('close', () => clearTimeout(timer))

      ws.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  private _cleanup() {
    if (this._webSocket && this._webSocket.readyState !== WebSocket.CLOSED) {
      this._webSocket.close()
      this._webSocket = null
    }
    this._httpClient = null
    this._leagueClientApi = null
  }

  /**
   * one-time attempt
   */
  private async _connectToLcu(cmd: UxCommandLine) {
    if (this.state.connectionState === 'connecting' || this.state.connectionState === 'connected') {
      return
    }

    // [lolps] 连不上时每 2 秒会重试一次并再记一行：只记端口、pid 和大区，不记两个 token
    const { port, pid, region, rsoPlatformId } = cmd

    this._logger.info('Target client', { port, pid, region, rsoPlatformId })

    this.state.setConnecting()

    const initWs = async () => {
      try {
        // in case of connection is not closed properly
        if (this._webSocket) {
          this._webSocket.close()
          this._webSocket = null
        }

        this._webSocket = await this._wsPromisified(
          `wss://riot:${cmd.authToken}@127.0.0.1:${cmd.port}`,
          {
            headers: {
              Authorization: `Basic ${Buffer.from(`riot:${cmd.authToken}`).toString('base64')}`
            },
            rejectUnauthorized: false
          }
        )

        for (const endpoint of SUBSCRIBED_LCU_ENDPOINTS) {
          this._webSocket.send(JSON.stringify([5, endpoint]))
        }

        this._webSocket.on('message', (msg) => {
          try {
            const data = JSON.parse(msg.toString())
            this._eventBus.emit(data[2].uri, data[2])
          } catch {}
        })

        this._webSocket.on('close', () => {
          this.state.setDisconnected()
          this._cleanup()
        })
      } catch (error) {
        throw error
      }
    }

    try {
      await initWs()
      await this._initHttpInstance(cmd)
      this.state.setConnected(cmd)
      // [lolps] 设置里只记认得出它的四项，不记口令：设置表任何窗口都读得到，导出设置时也会写进文件
      this._settingService
        ._saveToStorage(LAST_CONNECTED_CLIENT_KEY, toUxClientInfo(cmd))
        .catch(() => {})
      // [lolps] 完整的连接信息另外加密留一份，换掉上一个客户端的；只在启动时接着连用得上
      void this._resumeCredentialLoader.save(cmd)
    } catch (error) {
      this.state.setDisconnected()
      this._cleanup()
      throw error
    }
  }

  private async _initHttpInstance(auth: UxCommandLine) {
    this._httpClient = axios.create({
      baseURL: `https://127.0.0.1:${auth.port}`,
      headers: {
        Authorization: `Basic ${Buffer.from(`riot:${auth.authToken}`).toString('base64')}`
      },
      httpsAgent: new https.Agent({
        rejectUnauthorized: false
      }),
      httpAgent: new https.Agent(),
      timeout: LeagueClientMain.REQUEST_TIMEOUT_MS,
      proxy: false
    })

    axiosRetry(this._httpClient, { retries: 2 })

    try {
      await this._httpClient.get(LeagueClientMain.HTTP_PING_URL)
      this._leagueClientApi = new LeagueClientHttpApiAxiosHelper(this._httpClient)
    } catch (error) {
      if (isAxiosError(error) && (!error.response || (error.status && error.status >= 500))) {
        this._logger.warn(`Failed to execute PING operation`, error)
        throw error
      }
    }
  }

  async request<T = any, D = any>(config: AxiosRequestConfig<D>) {
    if (!this._httpClient) {
      throw new LeagueClientLcuUninitializedError()
    }

    if (config.url && config.url.startsWith('lol-game-data/assets')) {
      return this._limitedRequest(config, this._assetLimiter)
    } else {
      return this.http.request<T>(config)
    }
  }

  private async _limitedRequest<T = any, D = any>(config: AxiosRequestConfig<D>, limiter: PQueue) {
    const res = await limiter.add(() => this.http.request<T>(config))

    if (!res) {
      throw new Error('asset request failed')
    }

    return res
  }

  async writeItemSetsToDisk(itemSets: any[] | null, clearPrevious = true) {
    try {
      const { data: installDir } = await this.http.get('/data-store/v1/install-dir')

      let targetPath: string
      if (this.state.auth?.region === 'TENCENT') {
        targetPath = path.join(installDir, '..', 'Game', 'Config', 'Global', 'Recommended')
      } else {
        targetPath = path.join(installDir, 'Config', 'Global', 'Recommended')
      }

      if (fs.existsSync(targetPath)) {
        if (!fs.statSync(targetPath).isDirectory()) {
          throw new Error(`The path ${targetPath} is not a directory`)
        }
      } else {
        fs.mkdirSync(targetPath, { recursive: true })
      }

      // 清空之前的文件, 这些文件以 `akari1` 开头
      if (clearPrevious) {
        const files = fs.readdirSync(targetPath)
        const akariFiles = files.filter((file) =>
          file.startsWith(LeagueClientMain.FIXED_ITEM_SET_PREFIX)
        )

        for (const file of akariFiles) {
          fs.unlinkSync(path.join(targetPath, file))
        }
      }

      if (!itemSets) {
        return
      }

      for (const itemSet of itemSets) {
        const fileName = `${itemSet.uid}.json`
        const filePath = path.join(targetPath, fileName)

        this._logger.info(`Write item set to disk: ${filePath}`)

        fs.writeFileSync(filePath, JSON.stringify(itemSet), { encoding: 'utf-8' })
      }
    } catch (error) {
      this._logger.error(`Failed to write item set to local file`, error)
      throw error
    }
  }

  /**
   * 在连接之前, 先尝试获取一些召唤师信息
   *
   * [lolps] 界面只说进程号，口令由主进程自己取（同 connect）。
   */
  async peekClient(target: UxClientSelector) {
    const auth = this._findLaunchedClient(target)
    if (!auth) {
      return null
    }

    const c = axios.create({
      baseURL: `https://127.0.0.1:${auth.port}`,
      headers: {
        Authorization: `Basic ${Buffer.from(`riot:${auth.authToken}`).toString('base64')}`
      },
      httpsAgent: new https.Agent({
        rejectUnauthorized: false
      }),
      httpAgent: new https.Agent(),
      timeout: LeagueClientMain.REQUEST_TIMEOUT_MS,
      proxy: false
    })

    try {
      const { data: summoner } = await c.get<SummonerInfo>('/lol-summoner/v1/current-summoner')
      const { data: profileIcon, headers } = await c.get(
        `/lol-game-data/assets/v1/profile-icons/${summoner.profileIconId}.jpg`,
        { responseType: 'arraybuffer' }
      )

      const contentType = headers['content-type'] || 'image/jpeg'

      return {
        summoner,
        profileIcon: `data:${contentType};base64,${Buffer.from(profileIcon).toString('base64')}`
      }
    } catch (error) {
      this._logger.warn(`Failed to peek client`, auth.pid, error)
      return null
    }
  }

  /**
   * https://github.com/LeagueTavern/fix-lcu-window
   * 不知道现在是否需要
   */
  async fixWindowMethodA(config?: { baseHeight: number; baseWidth: number }) {
    if (!NATIVE_SUPPORT.adjustLeagueClientWindowSize.available) {
      return
    }

    const { data: zoom } = await this.http.get<number>('/riotclient/zoom-scale')

    adjustLeagueClientWindowSize(zoom, config)
  }
}
