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

  /**
   * `lane`: the lane the champ select card followed, or null when it was only guessing.
   * `championId`: the champion that card was for.
   */
  rememberDraft(
    gameId: number,
    opponent: number,
    startedAt: number | null,
    lane: SpecialistLane | null,
    championId: number
  ) {
    return this._ipc.call<void>(
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'rememberDraft',
      gameId,
      opponent,
      startedAt,
      lane,
      championId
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

  // One snapshot per specialist: each history has its own revisions.
  private readonly _cache = new Map<
    number,
    { revision: number; data: NonNullable<SpecialistHistoryUpdate['snapshot']> }
  >()

  /**
   * The games of the specialist of `championId`. Asking is what makes the main process read
   * that account, so ask only while that champion's card is shown.
   */
  async getHistory(championId: number, refresh = false): Promise<SpecialistHistory> {
    // Pair a delta with the exact snapshot used for that request, even if IPC replies arrive out of order.
    const previous = this._cache.get(championId)
    const { revision, snapshot, ...status } = await this._ipc.call<SpecialistHistoryUpdate>(
      SPECIALIST_BUILDS_MAIN_NAMESPACE,
      'getHistoryUpdate',
      refresh,
      previous?.revision,
      championId
    )
    const data = snapshot ?? (revision === previous?.revision ? previous.data : null)
    if (!data) throw new Error('Missing specialist snapshot')
    const latest = this._cache.get(championId)
    if (!latest || revision >= latest.revision) this._cache.set(championId, { revision, data })
    return { ...status, ...data }
  }

  /** `fn` receives the champion whose history changed. */
  onHistoryUpdated(fn: (championId: number) => void) {
    return this._ipc.onEventVue(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'history-updated', fn)
  }

  /**
   * This window no longer shows the champion's card. The main process then ends a reading of
   * that specialist's sources it has under way, unless another window still shows the champion.
   */
  stopShowing(championId: number) {
    return this._ipc.call<void>(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'stopShowing', championId)
  }
}
