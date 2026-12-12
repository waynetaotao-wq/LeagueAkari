import { Dep, Shard } from '@shared/akari-shard'
import {
  SPECIALIST_BUILDS_MAIN_NAMESPACE,
  type SpecialistHistory
} from '@shared/shards/specialist-builds'

import { AkariIpcRenderer } from '../ipc'

@Shard(SpecialistBuildsRenderer.id)
export class SpecialistBuildsRenderer {
  static id = 'specialist-builds-renderer'
  constructor(@Dep(AkariIpcRenderer) private readonly _ipc: AkariIpcRenderer) {}

  getHistory(refresh = false) {
    return this._ipc.call<SpecialistHistory>(
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'getHistory',
      refresh
    )
  }

  onHistoryUpdated(fn: () => void) {
    return this._ipc.onEventVue(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'history-updated', fn)
  }
}
