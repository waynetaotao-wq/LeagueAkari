import { Dep, IAkariShardInitDispose, Shard } from '@shared/akari-shard'
import type {
  DesktopFocusPreviewResult,
  DesktopFocusRestoreResult
} from '@shared/shards/desktop-focus'

import { AkariIpcRenderer } from '../ipc'
import { PiniaMobxUtilsRenderer } from '../pinia-mobx-utils'
import { SettingUtilsRenderer } from '../setting-utils'
import { useDesktopFocusStore } from './store'

export const DESKTOP_FOCUS_MAIN_NAMESPACE = 'desktop-focus-main'
export const DESKTOP_FOCUS_RENDERER_NAMESPACE = 'desktop-focus-renderer'

/** [lolps] 对局时保持桌面干净：渲染层的设置同步、预览与手动恢复入口 */
@Shard(DesktopFocusRenderer.id)
export class DesktopFocusRenderer implements IAkariShardInitDispose {
  static id = DESKTOP_FOCUS_RENDERER_NAMESPACE

  constructor(
    @Dep(AkariIpcRenderer) private readonly _ipc: AkariIpcRenderer,
    @Dep(PiniaMobxUtilsRenderer) private readonly _piniaMobxUtils: PiniaMobxUtilsRenderer,
    @Dep(SettingUtilsRenderer) private readonly _settingUtils: SettingUtilsRenderer
  ) {}

  async onInit() {
    const store = useDesktopFocusStore()
    await this._piniaMobxUtils.sync(DESKTOP_FOCUS_MAIN_NAMESPACE, 'settings', store.settings)
    await this._piniaMobxUtils.sync(DESKTOP_FOCUS_MAIN_NAMESPACE, 'state', store.state)
  }

  setHideDesktopIcons(value: boolean) {
    return this._settingUtils.set(DESKTOP_FOCUS_MAIN_NAMESPACE, 'hideDesktopIcons', value)
  }

  setBlackBackdrop(value: boolean) {
    return this._settingUtils.set(DESKTOP_FOCUS_MAIN_NAMESPACE, 'blackBackdrop', value)
  }

  /** 把本程序的窗口当作游戏窗口演示几秒。 */
  preview(): Promise<DesktopFocusPreviewResult> {
    return this._ipc.call(DESKTOP_FOCUS_MAIN_NAMESPACE, 'preview')
  }

  /** 万一图标没有回来时的手动补救。 */
  restoreDesktopIcons(): Promise<DesktopFocusRestoreResult> {
    return this._ipc.call(DESKTOP_FOCUS_MAIN_NAMESPACE, 'restoreDesktopIcons')
  }
}
