import { Dep, Shard } from '@shared/akari-shard'
import {
  SPECIALIST_BUILDS_MAIN_NAMESPACE,
  type SpecialistHistory,
  type SpecialistHistoryUpdate
} from '@shared/shards/specialist-builds'

import { AkariIpcRenderer } from '../ipc'

@Shard(SpecialistBuildsRenderer.id)
export class SpecialistBuildsRenderer {
  static id = 'specialist-builds-renderer'
  constructor(@Dep(AkariIpcRenderer) private readonly _ipc: AkariIpcRenderer) {}

  private _cache: {
    revision: number
    data: NonNullable<SpecialistHistoryUpdate['snapshot']>
  } | null = null

  async getHistory(refresh = false): Promise<SpecialistHistory> {
    // Pair a delta with the exact snapshot used for that request, even if IPC replies arrive out of order.
    const previous = this._cache
    const { revision, snapshot, ...status } = await this._ipc.call<SpecialistHistoryUpdate>(
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'getHistoryUpdate',
      refresh,
      previous?.revision
    )
    const data = snapshot ?? (revision === previous?.revision ? previous.data : null)
    if (!data) throw new Error('Missing Zed99 snapshot')
    if (!this._cache || revision >= this._cache.revision) this._cache = { revision, data }
    return { ...status, ...data }
  }

  onHistoryUpdated(fn: () => void) {
    return this._ipc.onEventVue(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'history-updated', fn)
  }
}
