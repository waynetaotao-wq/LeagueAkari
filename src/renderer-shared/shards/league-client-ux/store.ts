import type { UxClientInfo } from '@shared/shards/league-client-ux'
import { defineStore } from 'pinia'
import { shallowReactive, shallowRef } from 'vue'

export const useLeagueClientUxStore = defineStore('shard:league-client-ux-renderer', () => {
  const settings = shallowReactive({
    useWmi: false
  })

  // [lolps] 只有端口、进程号、大区和平台：客户端的口令留在主进程，不同步到界面。
  const launchedClients = shallowRef<UxClientInfo[]>([])
  const hasClientButNoCommandLine = shallowRef(false)

  return {
    settings,
    launchedClients,
    hasClientButNoCommandLine
  }
})
