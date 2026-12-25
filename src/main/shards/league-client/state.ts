import { type UxClientInfo, UxCommandLine, toUxClientInfo } from '@shared/shards/league-client-ux'
import { computedStruct, makeAutoObservable, observableRef, observableStruct } from 'mobx'

export type LcConnectionStateType = 'connecting' | 'connected' | 'disconnected'

export class LeagueClientSettings {
  autoConnect = true

  constructor() {
    makeAutoObservable(this)
  }

  setAutoConnect(s: boolean) {
    this.autoConnect = s
  }
}

export class LeagueClientState {
  connectionState: LcConnectionStateType = 'disconnected'

  auth: UxCommandLine | null = null

  /**
   * 用于表示当前正在连接的客户端, 如果其存在, 就尝试连接到这个客户端
   */
  connectingClient: UxCommandLine | null = null

  constructor() {
    makeAutoObservable(this, {
      auth: observableRef,
      connectingClient: observableStruct
    })
  }

  get isConnected() {
    return this.connectionState === 'connected'
  }

  setConnected(auth: UxCommandLine) {
    this.connectionState = 'connected'
    this.auth = auth
  }

  setConnecting() {
    this.connectionState = 'connecting'
    this.auth = null
  }

  setDisconnected() {
    this.connectionState = 'disconnected'
    this.auth = null
  }

  setConnectingClient(c: UxCommandLine | null) {
    this.connectingClient = c
  }
}

/**
 * [lolps] What the renderers are told about the connection: the same properties under the same
 * names, but the connected client and the one being connected to only as port, process id,
 * region and platform. The command lines with the two passwords stay in
 * {@link LeagueClientState}, where the other main-process modules read them.
 */
export class LeagueClientSyncedState {
  constructor(private readonly _state: LeagueClientState) {
    makeAutoObservable<this, '_state'>(this, {
      _state: false,
      auth: computedStruct,
      connectingClient: computedStruct
    })
  }

  get connectionState() {
    return this._state.connectionState
  }

  get auth(): UxClientInfo | null {
    return this._state.auth && toUxClientInfo(this._state.auth)
  }

  get connectingClient(): UxClientInfo | null {
    return this._state.connectingClient && toUxClientInfo(this._state.connectingClient)
  }
}
