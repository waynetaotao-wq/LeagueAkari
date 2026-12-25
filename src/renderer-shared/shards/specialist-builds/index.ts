import { Dep, Shard } from '@shared/akari-shard'
import {
  SPECIALIST_BUILDS_MAIN_NAMESPACE,
  type SpecialistHistory,
  type SpecialistHistoryUpdate,
  type SpecialistLane,
  type SpecialistReference
} from '@shared/shards/specialist-builds'

import { AkariIpcRenderer } from '../ipc'
import { PiniaMobxUtilsRenderer } from '../pinia-mobx-utils'
import { useSpecialistMatchStore } from './store'

@Shard(SpecialistBuildsRenderer.id)
export class SpecialistBuildsRenderer {
  static id = 'specialist-builds-renderer'
  constructor(
    @Dep(AkariIpcRenderer) private readonly _ipc: AkariIpcRenderer,
    @Dep(PiniaMobxUtilsRenderer) private readonly _sync: PiniaMobxUtilsRenderer
  ) {}

  async onInit() {
    await this._sync.sync(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'match', useSpecialistMatchStore())
  }

  /** `lane`: the lane the champ select card followed, or null when it was only guessing. */
  rememberDraft(
    gameId: number,
    opponent: number,
    startedAt: number | null,
    lane: SpecialistLane | null
  ) {
    return this._ipc.call<void>(
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'rememberDraft',
      gameId,
      opponent,
      startedAt,
      lane
    )
  }

  preview(gameId: number, opponent: number) {
    return this._ipc.call<void>(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'preview', gameId, opponent)
  }

  select({ gameId, opponent, startedAt }: SpecialistReference) {
    return this._ipc.call<void>(
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'select',
      gameId,
      opponent,
      startedAt
    )
  }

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
