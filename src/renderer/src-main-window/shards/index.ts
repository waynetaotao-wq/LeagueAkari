import { createManager } from '@renderer-shared/shards'
import { AiCoachRenderer } from '@renderer-shared/shards/ai-coach'
import { AkariApiRenderer } from '@renderer-shared/shards/akari-api'
import { AkariNavigationRenderer } from '@renderer-shared/shards/akari-navigation'
import { AkariProtocolRenderer } from '@renderer-shared/shards/akari-protocol'
import { AppCommonRenderer } from '@renderer-shared/shards/app-common'
import { AutoChampConfigRenderer } from '@renderer-shared/shards/auto-champ-config'
import { AutoGameflowRenderer } from '@renderer-shared/shards/auto-gameflow'
import { AutoMiscRenderer } from '@renderer-shared/shards/auto-misc'
import { AutoSelectRenderer } from '@renderer-shared/shards/auto-select'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { ClientInstallationRenderer } from '@renderer-shared/shards/client-installation'
import { DesktopFocusRenderer } from '@renderer-shared/shards/desktop-focus'
import { DraftJournalRenderer } from '@renderer-shared/shards/draft-journal'
import { ExtraAssetsRenderer } from '@renderer-shared/shards/extra-assets'
import { FeatureGatingRenderer } from '@renderer-shared/shards/feature-gating'
import { FriendRequestTestRenderer } from '@renderer-shared/shards/friend-request-test'
import { GameClientRenderer } from '@renderer-shared/shards/game-client'
import { GameRefocusRenderer } from '@renderer-shared/shards/game-refocus'
import { InGameSendRenderer } from '@renderer-shared/shards/in-game-send'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { KeyboardShortcutsRenderer } from '@renderer-shared/shards/keyboard-shortcut'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { LeagueClientUxRenderer } from '@renderer-shared/shards/league-client-ux'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { MatchRatingRenderer } from '@renderer-shared/shards/match-rating'
import { NetworkRenderer } from '@renderer-shared/shards/network'
import { OngoingGameRenderer } from '@renderer-shared/shards/ongoing-game'
import { PiniaMobxUtilsRenderer } from '@renderer-shared/shards/pinia-mobx-utils'
import { RankLogRenderer } from '@renderer-shared/shards/rank-log'
import { RendererDebugRenderer } from '@renderer-shared/shards/renderer-debug'
import { RespawnTimerRenderer } from '@renderer-shared/shards/respawn-timer'
import { RiotClientRenderer } from '@renderer-shared/shards/riot-client'
import { SavedPlayerRenderer } from '@renderer-shared/shards/saved-player'
import { SelfUpdateRenderer } from '@renderer-shared/shards/self-update'
import { SettingUtilsRenderer } from '@renderer-shared/shards/setting-utils'
import { SetupInAppScopeRenderer } from '@renderer-shared/shards/setup-in-app-scope'
import { SgpRenderer } from '@renderer-shared/shards/sgp'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import { StorageRenderer } from '@renderer-shared/shards/storage'
import { WindowManagerRenderer } from '@renderer-shared/shards/window-manager'

import { LeagueClientPeekRenderer } from './league-client-peek'
import { MainWindowUiRenderer } from './main-window-ui'
import { PlayerTabsRenderer } from './player-tabs'
import { SelfHostedLcuDataRenderer } from './self-hosted-lcu-data'
import { SimpleNotificationsRenderer } from './simple-notifications'

const manager = createManager()

manager.use(AiCoachRenderer)
manager.use(AkariNavigationRenderer)
manager.use(AkariIpcRenderer)
manager.use(AkariApiRenderer)
manager.use(AkariProtocolRenderer)
manager.use(AppCommonRenderer)
manager.use(AutoChampConfigRenderer)
manager.use(AutoGameflowRenderer)
manager.use(AutoSelectRenderer)
manager.use(AutoMiscRenderer)
manager.use(ClientInstallationRenderer)
manager.use(ChampionDataRenderer)
manager.use(ExtraAssetsRenderer)
manager.use(FeatureGatingRenderer)
manager.use(FriendRequestTestRenderer)
manager.use(GameClientRenderer)
manager.use(InGameSendRenderer)
manager.use(KeyboardShortcutsRenderer)
manager.use(LeagueClientPeekRenderer)
manager.use(LeagueClientRenderer)
manager.use(LeagueClientUxRenderer)
manager.use(LoggerRenderer)
manager.use(MainWindowUiRenderer)
manager.use(NetworkRenderer)
manager.use(PlayerTabsRenderer)
manager.use(OngoingGameRenderer)
manager.use(PiniaMobxUtilsRenderer)
manager.use(RendererDebugRenderer)
manager.use(RespawnTimerRenderer)
manager.use(GameRefocusRenderer)
manager.use(DesktopFocusRenderer)
// [lolps] 选人助手在主窗口常驻运行：记录每次选人，并把建议转给英雄数据窗口
manager.use(DraftJournalRenderer, { hostAdvisor: true })
manager.use(MatchRatingRenderer)
manager.use(RankLogRenderer)
manager.use(RiotClientRenderer)
manager.use(SavedPlayerRenderer)
manager.use(SelfHostedLcuDataRenderer)
manager.use(SelfUpdateRenderer)
manager.use(SettingUtilsRenderer)
manager.use(SetupInAppScopeRenderer)
manager.use(SgpRenderer)
manager.use(SpecialistBuildsRenderer)
manager.use(SimpleNotificationsRenderer)
manager.use(StorageRenderer)
manager.use(WindowManagerRenderer)

export { manager }
