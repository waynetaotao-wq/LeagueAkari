import { createManager } from '@renderer-shared/shards'
import { AkariApiRenderer } from '@renderer-shared/shards/akari-api'
import { AkariProtocolRenderer } from '@renderer-shared/shards/akari-protocol'
import { AppCommonRenderer } from '@renderer-shared/shards/app-common'
import { AutoChampConfigRenderer } from '@renderer-shared/shards/auto-champ-config'
import { AutoSelectRenderer } from '@renderer-shared/shards/auto-select'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { DraftJournalRenderer } from '@renderer-shared/shards/draft-journal'
import { ExtraAssetsRenderer } from '@renderer-shared/shards/extra-assets'
import { FeatureGatingRenderer } from '@renderer-shared/shards/feature-gating'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { KeyboardShortcutsRenderer } from '@renderer-shared/shards/keyboard-shortcut'
import {
  LeagueClientRenderer,
  LeagueClientRendererConfig
} from '@renderer-shared/shards/league-client'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { PiniaMobxUtilsRenderer } from '@renderer-shared/shards/pinia-mobx-utils'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { SetupInAppScopeRenderer } from '@renderer-shared/shards/setup-in-app-scope'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import { WindowManagerRenderer } from '@renderer-shared/shards/window-manager'

import { OpggRenderer } from './opgg'

const manager = createManager()

manager.use(AkariIpcRenderer)
manager.use(AkariApiRenderer)
manager.use(AkariProtocolRenderer)
manager.use(AppCommonRenderer)
manager.use(AutoChampConfigRenderer)
manager.use(AutoSelectRenderer)
manager.use(ChampionDataRenderer)
// [lolps] 只接收选人助手的精简建议（顶部那一条），不需要账号和记录
manager.use(DraftJournalRenderer, { panel: false })
manager.use(ExtraAssetsRenderer)
manager.use(FeatureGatingRenderer)
manager.use(KeyboardShortcutsRenderer)
manager.use(LeagueClientRenderer, {
  subscribeState: {
    gameData: true,
    gameflow: true,
    summoner: true,
    champSelect: true,
    chat: true,
    matchmaking: false,
    lobby: false,
    login: false,
    honor: false
  }
} as LeagueClientRendererConfig)
manager.use(LoggerRenderer)
manager.use(OpggRenderer)
manager.use(PiniaMobxUtilsRenderer)
manager.use(SettingUtilsRenderer)
manager.use(SetupInAppScopeRenderer)
manager.use(SpecialistBuildsRenderer)
manager.use(WindowManagerRenderer)

export { manager }
