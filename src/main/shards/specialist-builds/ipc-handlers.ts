import { SPECIALIST_BUILDS_MAIN_NAMESPACE } from '@shared/shards/specialist-builds'

import type { AkariIpcMain } from '../ipc'
import type { SpecialistHistoryController } from './history-controller'

export function registerSpecialistBuildsIpc(
  ipc: AkariIpcMain,
  history: SpecialistHistoryController
) {
  ipc.onCall(SPECIALIST_BUILDS_MAIN_NAMESPACE, 'getHistory', (_event, refresh: unknown) =>
    history.read(refresh === true)
  )
  ipc.onCall(
    SPECIALIST_BUILDS_MAIN_NAMESPACE,
    'getHistoryUpdate',
    (_event, refresh: unknown, revision: unknown) => history.readUpdate(refresh === true, revision)
  )
}
