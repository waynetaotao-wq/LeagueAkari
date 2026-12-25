import type { UxClientSelector } from '@shared/shards/league-client-ux'
import type { AxiosRequestConfig } from 'axios'

import type { LeagueClientMainContext } from './context'

export class LeagueClientIpcHandlers {
  constructor(private readonly context: LeagueClientMainContext) {}

  register() {
    const { ipc, leagueClient, namespace } = this.context

    ipc.onCall(namespace, 'http-request', async (_, config: AxiosRequestConfig) => {
      return leagueClient.requestForRenderer(config)
    })

    // [lolps] 界面只发进程号（见 UxClientSelector）；这里只取这一个字段，别的一概不往下传
    ipc.onCall(namespace, 'connect', async (_, target: UxClientSelector) => {
      return leagueClient.connect({ pid: Number(target?.pid) })
    })

    ipc.onCall(namespace, 'disconnect', async () => {
      return leagueClient.disconnect()
    })

    ipc.onCall(
      namespace,
      'writeItemSetsToDisk',
      async (_, itemSets: any[] | null, clearPrevious: boolean) => {
        await leagueClient.writeItemSetsToDisk(itemSets, clearPrevious)
      }
    )

    ipc.onCall(namespace, 'fixWindowMethodA', async (_, config) => {
      await leagueClient.fixWindowMethodA(config)
    })

    ipc.onCall(namespace, 'subscribeLcuEndpoint', async (_, uri: string) => {
      return leagueClient.subscribeLcuEndpoint(uri)
    })

    ipc.onCall(namespace, 'unsubscribeLcuEndpoint', async (_, subId: string) => {
      return leagueClient.unsubscribeLcuEndpoint(subId)
    })

    ipc.onCall(namespace, 'peekClient', async (_, target: UxClientSelector) => {
      return leagueClient.peekClient({ pid: Number(target?.pid) })
    })

    // [lolps] 连接口令不再随状态同步给各个窗口；设置里的调试页要显示它时从这里取
    ipc.onCall(namespace, 'getAuthToken', async () => {
      return leagueClient.getAuthToken()
    })
  }
}
