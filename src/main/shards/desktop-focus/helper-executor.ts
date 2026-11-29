import {
  DESKTOP_FOCUS_RESTORE_RESULTS,
  type DesktopFocusRestoreResult
} from '@shared/shards/desktop-focus'
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

import type { AkariLogger } from '../logger-factory'
import {
  DESKTOP_FOCUS_POLL_INTERVAL_MS,
  DESKTOP_FOCUS_RESTORE_GRACE_MS,
  DESKTOP_FOCUS_RESTORE_TIMEOUT_MS,
  DESKTOP_FOCUS_STOP_TIMEOUT_MS
} from './context'

/** 这一次要小助手做什么。 */
export interface DesktopFocusHelperSpec {
  hideIcons: boolean
  backdrop: boolean
  /** 这些进程的窗口算作游戏窗口（进程名，不带 .exe）。 */
  gameProcessNames: readonly string[]
  /** 这个进程的窗口也算作游戏窗口（预览时指向本程序）。 */
  targetProcessId?: number
}

export interface DesktopFocusHelperExit {
  /** 它有没有真正开始工作过。没有 = 起不来（文件不在、被安全软件拦截、另一个还占着位置）。 */
  started: boolean
  /** 是我们让它走的，还是它自己没了（崩溃、被结束、起不来）。 */
  requested: boolean
  /** 它走之前说了「已收尾」：桌面已经由它自己恢复。没说就要补一次恢复。 */
  clean: boolean
  code: number | null
}

export interface DesktopFocusHelperSession {
  /** 让小助手恢复桌面并退出；返回它是否来得及自己恢复。 */
  stop(): Promise<boolean>
  /** 小助手结束时兑现，不论原因；不会拒绝。 */
  readonly exited: Promise<DesktopFocusHelperExit>
}

export interface DesktopFocusHelperHooks {
  /** 小助手说自己已经开始工作。 */
  onReady?: () => void
}

/** 控制器只依赖这两件事，测试时换成替身。 */
export interface DesktopFocusHelperRunner {
  start(spec: DesktopFocusHelperSpec, hooks?: DesktopFocusHelperHooks): DesktopFocusHelperSession
  restore(force: boolean): Promise<DesktopFocusRestoreResult>
}

export interface DesktopFocusHelperExecutorOptions {
  executablePath: string
  markerPath: string
  /** 本程序主进程的编号：它置顶的窗口不算「切走」。 */
  parentProcessId: number
  logger: Pick<AkariLogger, 'info' | 'warn'>
  spawnProcess?: typeof spawn
  execFileProcess?: typeof execFile
  fileExists?: (path: string) => boolean
}

export function buildWatchArguments(
  spec: DesktopFocusHelperSpec,
  options: Pick<DesktopFocusHelperExecutorOptions, 'markerPath' | 'parentProcessId'>
): string[] {
  return [
    'watch',
    '--parent-pid',
    String(options.parentProcessId),
    ...spec.gameProcessNames.flatMap((name) => ['--game', name]),
    ...(spec.targetProcessId ? ['--target-pid', String(spec.targetProcessId)] : []),
    '--icons',
    spec.hideIcons ? '1' : '0',
    '--backdrop',
    spec.backdrop ? '1' : '0',
    '--interval',
    String(DESKTOP_FOCUS_POLL_INTERVAL_MS),
    '--grace',
    String(DESKTOP_FOCUS_RESTORE_GRACE_MS),
    '--marker',
    options.markerPath
  ]
}

export function buildRestoreArguments(markerPath: string, force: boolean): string[] {
  return ['restore', '--marker', markerPath, '--force', force ? '1' : '0']
}

/**
 * [lolps] 启动和结束小助手程序（见 context.ts 说明）。只负责进程本身；什么时候启动由控制器决定。
 */
export class DesktopFocusHelperExecutor implements DesktopFocusHelperRunner {
  private readonly _spawn: typeof spawn
  private readonly _execFile: typeof execFile
  private readonly _fileExists: (path: string) => boolean

  constructor(private readonly _options: DesktopFocusHelperExecutorOptions) {
    this._spawn = _options.spawnProcess ?? spawn
    this._execFile = _options.execFileProcess ?? execFile
    this._fileExists = _options.fileExists ?? existsSync
  }

  start(
    spec: DesktopFocusHelperSpec,
    hooks: DesktopFocusHelperHooks = {}
  ): DesktopFocusHelperSession {
    const { logger } = this._options
    let child: ChildProcess

    try {
      child = this._spawn(this._options.executablePath, buildWatchArguments(spec, this._options), {
        // 不放进主进程的作业对象里：主进程被结束时它不会被一并结束，这样它才有机会把桌面恢复原样。
        // 它靠标准输入知道主进程还在不在，所以不会因此变成没人管的后台程序。
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore']
      })
    } catch (error) {
      logger.warn(`[DesktopFocus] helper could not be started: ${String(error)}`)
      return {
        stop: async () => false,
        exited: Promise.resolve({ started: false, requested: false, clean: false, code: null })
      }
    }

    let started = false
    let requested = false
    let clean = false
    let settled = false
    let buffer = ''
    let settle: (exit: DesktopFocusHelperExit) => void = () => {}
    const exited = new Promise<DesktopFocusHelperExit>((resolve) => {
      settle = (exit) => {
        if (settled) return
        settled = true
        resolve(exit)
      }
    })

    const handleLine = (line: string) => {
      if (!line) return
      logger.info(`[DesktopFocus] helper: ${line}`)
      if (line.startsWith('stopped ')) clean = true
      if (line.startsWith('ready') && !started) {
        started = true
        hooks.onReady?.()
      }
    }

    child.stdout?.setEncoding('latin1')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, index).trim())
        buffer = buffer.slice(index + 1)
      }
    })
    // 小助手已经不在时再往里写会报错：这本身不是问题，结束的原因由下面的事件说明。
    child.stdin?.on('error', () => {})
    child.once('error', (error) => {
      logger.warn(`[DesktopFocus] helper failed: ${String(error)}`)
      settle({ started, requested, clean: false, code: null })
    })
    // close 在输出读完之后才触发，这时「已收尾」那一行不会漏掉。
    child.once('close', (code) => {
      handleLine(buffer.trim())
      buffer = ''
      settle({ started, requested, clean, code })
    })

    const stop = async () => {
      requested = true
      if (settled) return (await exited).clean

      try {
        child.stdin?.write('exit\n')
        child.stdin?.end()
      } catch {
        // 已经退出
      }
      const timer = setTimeout(() => {
        logger.warn('[DesktopFocus] helper did not leave in time, ending it')
        child.kill()
      }, DESKTOP_FOCUS_STOP_TIMEOUT_MS)
      try {
        return (await exited).clean
      } finally {
        clearTimeout(timer)
      }
    }

    return { stop, exited }
  }

  /**
   * 一次性恢复桌面图标。平时只在有标记文件时才动（`force` 为假）：没有标记说明不是我们藏的，
   * 这时连小助手都不用启动。用户手动要求恢复时不看标记（`force` 为真）。
   */
  restore(force: boolean): Promise<DesktopFocusRestoreResult> {
    const { logger } = this._options

    if (!force && !this._fileExists(this._options.markerPath)) {
      return Promise.resolve('nothing-to-restore')
    }

    return new Promise((resolve) => {
      try {
        this._execFile(
          this._options.executablePath,
          buildRestoreArguments(this._options.markerPath, force),
          { timeout: DESKTOP_FOCUS_RESTORE_TIMEOUT_MS, encoding: 'latin1' },
          (error, stdout) => {
            if (error) {
              logger.warn(`[DesktopFocus] restore failed: ${String(error)}`)
              resolve('failed')
              return
            }
            const reported = /^result (\S+)/m.exec(String(stdout))?.[1]
            const result = DESKTOP_FOCUS_RESTORE_RESULTS.find((item) => item === reported)
            resolve(result ?? 'failed')
          }
        )
      } catch (error) {
        logger.warn(`[DesktopFocus] restore could not be started: ${String(error)}`)
        resolve('failed')
      }
    })
  }
}
