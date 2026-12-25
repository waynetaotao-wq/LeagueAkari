import { type UxClientInfo, UxCommandLine, toUxClientInfo } from '@shared/shards/league-client-ux'
import { computedStruct, makeAutoObservable, observableStruct } from 'mobx'

export class LeagueClientUxSettings {
  useWmi = false

  constructor() {
    makeAutoObservable(this)
  }

  setUseWmi(s: boolean) {
    this.useWmi = s
  }
}

export class LeagueClientUxState {
  launchedClients: UxCommandLine[] = []

  /** 无法查询到 cmd 的情况，给出警告 */
  hasClientButNoCommandLine: boolean = false

  constructor() {
    makeAutoObservable(this, {
      launchedClients: observableStruct
    })
  }

  setLaunchedClients(c: UxCommandLine[]) {
    this.launchedClients = c
  }

  setHasClientButNoCommandLine(has: boolean) {
    this.hasClientButNoCommandLine = has
  }
}

/**
 * [lolps] What the renderers are told about the running clients: the same properties under the
 * same names, but each client only as its port, process id, region and platform. The command
 * lines with the two passwords stay in {@link LeagueClientUxState}, in the main process.
 */
export class LeagueClientUxSyncedState {
  constructor(private readonly _state: LeagueClientUxState) {
    makeAutoObservable<this, '_state'>(this, {
      _state: false,
      launchedClients: computedStruct
    })
  }

  get launchedClients(): UxClientInfo[] {
    return this._state.launchedClients.map(toUxClientInfo)
  }

  get hasClientButNoCommandLine() {
    return this._state.hasClientButNoCommandLine
  }
}
