import type { DesktopFocusMainContext } from './context'
import type { DesktopFocusController } from './desktop-focus-controller'

export class DesktopFocusIpcHandlers {
  constructor(
    private readonly _context: DesktopFocusMainContext,
    private readonly _controller: DesktopFocusController
  ) {}

  register() {
    const { ipc, namespace } = this._context

    // 两个调用在不支持的系统上都由控制器直接回答 unsupported。
    ipc.onCall(namespace, 'preview', () => {
      return this._controller.preview()
    })

    ipc.onCall(namespace, 'restoreDesktopIcons', () => {
      return this._controller.restoreNow()
    })
  }
}
