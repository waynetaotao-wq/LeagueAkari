import { createManager } from '@renderer-shared/shards'
import { AkariApiRenderer } from '@renderer-shared/shards/akari-api'
import { AkariProtocolRenderer } from '@renderer-shared/shards/akari-protocol'
import { AppCommonRenderer } from '@renderer-shared/shards/app-common'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { DraftJournalRenderer } from '@renderer-shared/shards/draft-journal'
import { FeatureGatingRenderer } from '@renderer-shared/shards/feature-gating'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { OngoingGameRenderer } from '@renderer-shared/shards/ongoing-game'
import { PiniaMobxUtilsRenderer } from '@renderer-shared/shards/pinia-mobx-utils'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { SetupInAppScopeRenderer } from '@renderer-shared/shards/setup-in-app-scope'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import { WindowManagerRenderer } from '@renderer-shared/shards/window-manager'

const manager = createManager()

manager.use(AkariIpcRenderer)
manager.use(AkariApiRenderer)
manager.use(AkariProtocolRenderer)
manager.use(AppCommonRenderer)
manager.use(ChampionDataRenderer)
manager.use(DraftJournalRenderer)
manager.use(FeatureGatingRenderer)
manager.use(LeagueClientRenderer)
manager.use(LoggerRenderer)
manager.use(OngoingGameRenderer)
manager.use(PiniaMobxUtilsRenderer)
manager.use(SettingUtilsRenderer)
manager.use(SetupInAppScopeRenderer) // 并非使用, 仅满足 LeagueClientRenderer 的依赖需求
manager.use(SgpRenderer)
manager.use(SpecialistBuildsRenderer)
manager.use(WindowManagerRenderer)

export { manager }
