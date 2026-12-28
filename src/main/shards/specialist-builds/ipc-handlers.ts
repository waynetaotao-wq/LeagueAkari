import { SPECIALIST_BUILDS_MAIN_NAMESPACE } from '@shared/shards/specialist-builds'

import type { AkariIpcMain } from '../ipc'
import type { SpecialistHistories } from './history-controller'
import type { SpecialistMatchController } from './match-controller'

// `championId` selects the specialist. A champion that has none gets an empty, unavailable
// history and no request leaves the machine for it. The window that asks is told apart by the
// id of its page: a window asking for a fresh reading shows that champion's card, until it says
// it no longer does (`stopShowing`).
export function registerSpecialistBuildsIpc(
  ipc: AkariIpcMain,
  histories: SpecialistHistories,
  match: SpecialistMatchController
) {
  ipc.onCall(
    SPECIALIST_BUILDS_MAIN_NAMESPACE,
    'rememberDraft',
    (_, gameId, opponent, startedAt, lane, championId) =>
      match.rememberDraft(gameId, opponent, startedAt, lane, championId)
  )
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'preview', (_, gameId, opponent) =>
    match.preview(gameId, opponent)
  )
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'select', (_, gameId, opponent, startedAt) =>
    match.select(gameId, opponent, startedAt)
  )
  ipc.onCall(
    SPECIALIST_BUILDS_MAIN_NAMESPACE,
    'getHistory',
    (event, refresh: unknown, championId: unknown) =>
      histories.read(championId, refresh === true, event.sender.id)
  )
  ipc.onCall(
    SPECIALIST_BUILDS_MAIN_NAMESPACE,
    'getHistoryUpdate',
    (event, refresh: unknown, revision: unknown, championId: unknown) =>
      histories.readUpdate(championId, refresh === true, revision, event.sender.id)
  )
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'stopShowing', (event, championId: unknown) =>
    histories.stopShowing(championId, event.sender.id)
  )
}
