import { riotId, summonerName } from '@shared/utils/name'
import { compareShallow, runInAction } from 'mobx'

import {
  RESPAWN_TIMER_POLL_INTERVAL,
  RESPAWN_TIMER_REQUEST_TIMEOUT,
  type RespawnTimerMainContext
} from './context'

export class RespawnTimerController {
  private _timerId: NodeJS.Timeout | null = null
  private _isStarted = false
  /** [lolps] 还没有答复的查询；到时限或停止轮询时放弃，放弃之后才到的答复不再采用。 */
  private readonly _openRequests = new Set<AbortController>()

  constructor(private readonly context: RespawnTimerMainContext) {}

  watch() {
    this._watchGameflow()
  }

  dispose() {
    this._stopRespawnTimerPoll()
  }

  applyEnabledSettingSideEffect(enabled: boolean) {
    if (enabled && this.context.leagueClient.data.gameflow.phase === 'InProgress') {
      this._startRespawnTimerPoll()
    } else if (enabled === false) {
      this._stopRespawnTimerPoll()
    }
  }

  private _watchGameflow() {
    const { leagueClient, mobxUtils, settings, state } = this.context

    mobxUtils.reaction(
      () => [leagueClient.data.gameflow.phase, settings.enabled],
      ([phase, enabled]) => {
        if (phase === 'InProgress') {
          if (enabled) {
            this._startRespawnTimerPoll()
          }
        } else {
          runInAction(() => {
            state.info = {
              isDead: false,
              timeLeft: 0,
              totalTime: 0
            }
          })
          this._stopRespawnTimerPoll()
        }
      },
      { equals: compareShallow, fireImmediately: true }
    )
  }

  private async _queryRespawnTime() {
    const { gameClient, leagueClient, logger, state } = this.context

    if (!leagueClient.data.summoner.me) {
      logger.warn('Seems like summoner info is not loaded')
      return
    }

    // [lolps] 每次查询都有时限。停止轮询（对局结束、关掉开关）也会放弃它：之后才到的答复
    // 会把已经清空的计时重新写成「阵亡中」，等下一次清空时界面就又报一次「已复活」。
    const request = new AbortController()
    const timeout = setTimeout(() => request.abort(), RESPAWN_TIMER_REQUEST_TIMEOUT)
    this._openRequests.add(request)

    try {
      const playerList = (
        await gameClient.api.getLiveClientDataPlayerList({ signal: request.signal })
      ).data
      if (request.signal.aborted) {
        return
      }

      const self = playerList.find((p) => {
        if (p.riotId) {
          return p.riotId === riotId(leagueClient.data.summoner.me)
        }

        if (p.summonerName) {
          return summonerName(p.summonerName) === riotId(leagueClient.data.summoner.me)
        }

        return p.summonerName === leagueClient.data.summoner.me?.internalName
      })

      if (self) {
        if (!state.info.isDead && self.isDead) {
          runInAction(() => (state.info.totalTime = self.respawnTimer))
        }

        runInAction(() => {
          state.info = {
            isDead: self.isDead,
            timeLeft: self.respawnTimer,
            totalTime: state.info.totalTime
          }
        })
      }
    } catch {
    } finally {
      clearTimeout(timeout)
      this._openRequests.delete(request)
    }
  }

  private _startRespawnTimerPoll() {
    if (this._isStarted) {
      return
    }

    this.context.logger.info('Respawn timer polling started')

    this._isStarted = true
    this._queryRespawnTime()
    this._timerId = setInterval(() => this._queryRespawnTime(), RESPAWN_TIMER_POLL_INTERVAL)
  }

  private _stopRespawnTimerPoll() {
    if (!this._isStarted) {
      return
    }

    this.context.logger.info('Respawn timer polling stopped')

    this._isStarted = false
    if (this._timerId) {
      clearInterval(this._timerId)
      this._timerId = null
    }
    for (const request of this._openRequests) {
      request.abort()
    }
    this._openRequests.clear()

    // [lolps] 全部归零表示「不再跟踪」。界面靠 totalTime 把它和真正的复活分开
    // （@shared/shards/respawn-timer 的 hasRespawned），这里不要留下上一次阵亡的时长。
    runInAction(() => {
      this.context.state.info = {
        isDead: false,
        timeLeft: 0,
        totalTime: 0
      }
    })
  }
}
