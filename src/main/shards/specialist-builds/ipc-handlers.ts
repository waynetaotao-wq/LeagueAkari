import { SPECIALIST_BUILDS_MAIN_NAMESPACE } from '@shared/shards/specialist-builds'

import type { AkariIpcMain } from '../ipc'
import type { SpecialistHistoryController } from './history-controller'
import type { SpecialistMatchController } from './match-controller'

export function registerSpecialistBuildsIpc(
  ipc: AkariIpcMain,
  history: SpecialistHistoryController,
  match: SpecialistMatchController
) {
  ipc.onCall(
    SPECIALIST_BUILDS_MAIN_NAMESPACE,
    'rememberDraft',
    (_, gameId, opponent, startedAt, lane) => match.rememberDraft(gameId, opponent, startedAt, lane)
  )
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'preview', (_, gameId, opponent) =>
    match.preview(gameId, opponent)
  )
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'select', (_, gameId, opponent, startedAt) =>
    match.select(gameId, opponent, startedAt)
  )
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'getHistory', (_event, refresh: unknown) =>
    history.read(refresh === true)
  )
  ipc.onCall(
    SPECIALIST_BUILDS_MAIN_NAMESPACE,
    'getHistoryUpdate',
    (_event, refresh: unknown, revision: unknown) => history.readUpdate(refresh === true, revision)
  )
}
