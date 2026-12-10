import type { AkariIpcMain } from '../ipc'

/** The part of a window's page this needs; Electron's `WebContents` fits. */
export interface AudienceMember {
  id: number
  once(event: 'destroyed', listener: () => void): unknown
}

/**
 * [lolps] The windows that get the lobby analysis events: those that asked for its data.
 *
 * These events carry whole match histories (6 to 11 MB each) and used to go to every window.
 * Only the main window and the in-game window show the analysis; the Mini, OP.GG and post-game
 * windows received each one, copied it across the bridge and dropped it, which cost them CPU and
 * memory at every lobby, champion select and game start.
 *
 * A window joins when it asks for the current data (`getAll`): what was sent before that is in
 * the answer it gets, what comes after reaches it as events.
 */
export class OngoingGameEventAudience {
  private readonly _ids = new Set<number>()

  constructor(private readonly _ipc: Pick<AkariIpcMain, 'sendEventToWebContents'>) {}

  add(member: AudienceMember) {
    if (this._ids.has(member.id)) {
      return
    }

    const { id } = member
    this._ids.add(id)
    member.once('destroyed', () => this._ids.delete(id))
  }

  send(namespace: string, eventName: string, ...args: unknown[]) {
    for (const id of this._ids) {
      this._ipc.sendEventToWebContents(id, namespace, eventName, ...args)
    }
  }
}

/**
 * The shard's own view of the IPC service: everything as before, except that events go to the
 * audience instead of every window.
 */
export function scopeEventsToAudience(ipc: AkariIpcMain, audience: OngoingGameEventAudience) {
  const scoped: AkariIpcMain = Object.create(ipc)
  scoped.sendEvent = (namespace, eventName, ...args) => audience.send(namespace, eventName, ...args)
  return scoped
}
