import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DESKTOP_FOCUS_STOP_TIMEOUT_MS } from './context'
import {
  DesktopFocusHelperExecutor,
  type DesktopFocusHelperExecutorOptions,
  type DesktopFocusHelperSpec
} from './helper-executor'

const GAME: DesktopFocusHelperSpec = {
  hideIcons: true,
  backdrop: false,
  gameProcessNames: ['League of Legends']
}

function createChild() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const written: string[] = []
  stdin.on('data', (chunk) => written.push(String(chunk)))

  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    written,
    // 被强行结束：来不及说「已收尾」
    kill: vi.fn(() => {
      child.emit('close', null)
      return true
    })
  })
  return child
}

function createExecutor(overrides: Partial<DesktopFocusHelperExecutorOptions> = {}) {
  const child = createChild()
  const logger = { info: vi.fn(), warn: vi.fn() }
  const spawnProcess = vi.fn(() => child)
  const execFileProcess = vi.fn()
  const executor = new DesktopFocusHelperExecutor({
    executablePath: 'helper.exe',
    markerPath: 'hidden.marker',
    parentProcessId: 42,
    logger,
    spawnProcess: spawnProcess as never,
    execFileProcess: execFileProcess as never,
    fileExists: () => false,
    ...overrides
  })
  return { child, executor, execFileProcess, logger, spawnProcess }
}

/** 让流里的数据先送达，再继续。 */
const settle = () => new Promise((resolve) => setImmediate(resolve))

afterEach(() => {
  vi.useRealTimers()
})

describe('starting the helper', () => {
  it('passes the task on the command line and keeps the helper outside the app process group', () => {
    const { executor, spawnProcess } = createExecutor()

    executor.start({ ...GAME, backdrop: true, targetProcessId: 77 })

    expect(spawnProcess).toHaveBeenCalledWith(
      'helper.exe',
      [
        'watch',
        '--parent-pid',
        '42',
        '--game',
        'League of Legends',
        '--target-pid',
        '77',
        '--icons',
        '1',
        '--backdrop',
        '1',
        '--interval',
        '150',
        '--grace',
        '250',
        '--marker',
        'hidden.marker'
      ],
      expect.objectContaining({ detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    )
  })

  it('reports a helper that cannot be started as gone without having restored anything', async () => {
    const { executor, logger } = createExecutor({
      spawnProcess: vi.fn(() => {
        throw new Error('blocked')
      }) as never
    })

    const session = executor.start(GAME)

    await expect(session.exited).resolves.toEqual({
      started: false,
      requested: false,
      clean: false,
      code: null
    })
    await expect(session.stop()).resolves.toBe(false)
    expect(logger.warn).toHaveBeenCalled()
  })

  it('says once that the helper has begun to work', async () => {
    const { child, executor } = createExecutor()
    const onReady = vi.fn()
    executor.start(GAME, { onReady })

    await settle()
    expect(onReady).not.toHaveBeenCalled()

    child.stdout.write('ready akari-desktop-focus-source:abc\r\nicons hidden\r\n')
    await settle()

    expect(onReady).toHaveBeenCalledTimes(1)
  })
})

describe('stopping the helper', () => {
  it('asks it to leave and learns that it put the desktop back itself', async () => {
    const { child, executor } = createExecutor()
    const session = executor.start(GAME)
    child.stdout.write('ready akari-desktop-focus-source:abc\r\nicons hidden\r\n')

    const stopping = session.stop()
    await settle()
    expect(child.written.join('')).toBe('exit\n')

    child.stdout.write('icons shown\r\nstopped exit-command\r\n')
    await settle()
    child.emit('close', 0)

    await expect(stopping).resolves.toBe(true)
    await expect(session.exited).resolves.toEqual({
      started: true,
      requested: true,
      clean: true,
      code: 0
    })
  })

  it('reads the last line even when it arrives without a line break', async () => {
    const { child, executor } = createExecutor()
    const session = executor.start(GAME)

    const stopping = session.stop()
    child.stdout.write('stopped stdin-closed')
    await settle()
    child.emit('close', 0)

    await expect(stopping).resolves.toBe(true)
  })

  it('ends a helper that does not leave and reports that the desktop still needs restoring', async () => {
    vi.useFakeTimers()
    const { child, executor } = createExecutor()
    const session = executor.start(GAME)

    const stopping = session.stop()
    await vi.advanceTimersByTimeAsync(DESKTOP_FOCUS_STOP_TIMEOUT_MS - 1)
    expect(child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(child.kill).toHaveBeenCalledTimes(1)
    await expect(stopping).resolves.toBe(false)
    await expect(session.exited).resolves.toEqual({
      started: false,
      requested: true,
      clean: false,
      code: null
    })
  })

  it('tells a helper that died on its own from one that was asked to leave', async () => {
    const { child, executor } = createExecutor()
    const session = executor.start(GAME)

    child.stdout.write('ready\nicons hidden\n')
    await settle()
    child.emit('close', 1)

    await expect(session.exited).resolves.toEqual({
      started: true,
      requested: false,
      clean: false,
      code: 1
    })
    // 之后再让它停：没有可停的了，也没有恢复过
    await expect(session.stop()).resolves.toBe(false)
  })

  it('treats a start failure reported by the system as a helper that never worked', async () => {
    const { child, executor } = createExecutor()
    const session = executor.start(GAME)

    child.emit('error', new Error('spawn ENOENT'))

    await expect(session.exited).resolves.toEqual({
      started: false,
      requested: false,
      clean: false,
      code: null
    })
  })
})

describe('one-shot restore', () => {
  type Callback = (error: Error | null, stdout: string, stderr: string) => void
  const answering = (error: Error | null, stdout: string) =>
    vi.fn((_file: string, _args: string[], _options: unknown, callback: Callback) =>
      callback(error, stdout, '')
    )

  it('does not start the helper when nothing was hidden by this app', async () => {
    const { executor, execFileProcess } = createExecutor()

    await expect(executor.restore(false)).resolves.toBe('nothing-to-restore')
    expect(execFileProcess).not.toHaveBeenCalled()
  })

  it('runs the helper when the marker of an unfinished run is there', async () => {
    const execFileProcess = answering(null, 'result restored\r\n')
    const { executor } = createExecutor({
      execFileProcess: execFileProcess as never,
      fileExists: (path) => path === 'hidden.marker'
    })

    await expect(executor.restore(false)).resolves.toBe('restored')
    expect(execFileProcess.mock.calls[0].slice(0, 2)).toEqual([
      'helper.exe',
      ['restore', '--marker', 'hidden.marker', '--force', '0']
    ])
  })

  it('ignores the marker when the user asks for the icons back', async () => {
    const execFileProcess = answering(null, 'result hidden-by-setting\r\n')
    const { executor } = createExecutor({ execFileProcess: execFileProcess as never })

    await expect(executor.restore(true)).resolves.toBe('hidden-by-setting')
    expect(execFileProcess.mock.calls[0][1]).toEqual([
      'restore',
      '--marker',
      'hidden.marker',
      '--force',
      '1'
    ])
  })

  it.each([
    ['the helper cannot run', new Error('blocked'), ''],
    ['the helper says something unknown', null, 'result surprise\r\n'],
    ['the helper says nothing', null, '']
  ])('reports a failure when %s', async (_name, error, stdout) => {
    const { executor } = createExecutor({ execFileProcess: answering(error, stdout) as never })

    await expect(executor.restore(true)).resolves.toBe('failed')
  })
})
