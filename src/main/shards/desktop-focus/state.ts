import { makeAutoObservable } from 'mobx'

export class DesktopFocusSettings {
  /** 游戏窗口在最前面时隐藏桌面图标 */
  hideDesktopIcons: boolean = true

  /** 同时用纯黑盖住这块屏幕上游戏以外的地方 */
  blackBackdrop: boolean = false

  setHideDesktopIcons(value: boolean) {
    this.hideDesktopIcons = value
  }

  setBlackBackdrop(value: boolean) {
    this.blackBackdrop = value
  }

  constructor() {
    makeAutoObservable(this)
  }
}

export class DesktopFocusState {
  /** 当前平台是否支持（仅 Windows：依赖资源管理器的桌面窗口） */
  supported: boolean = false

  /** 正在演示效果（界面上的「预览」） */
  previewing: boolean = false

  /** 小助手程序起不来（文件不在、被安全软件拦截等）。它下一次正常开始工作时自动解除。 */
  helperUnavailable: boolean = false

  setSupported(supported: boolean) {
    this.supported = supported
  }

  setHelperUnavailable(unavailable: boolean) {
    this.helperUnavailable = unavailable
  }

  setPreviewing(previewing: boolean) {
    this.previewing = previewing
  }

  constructor() {
    makeAutoObservable(this)
  }
}
