import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const helperDirectory = resolve('src/main/shards/desktop-focus/helper')
const readSource = (file: string) =>
  readFileSync(resolve(helperDirectory, file), 'utf8').replace(/\r\n/g, '\n')

describe('desktop focus helper program', () => {
  it('is the build of the source that is checked in', () => {
    // 和 scripts/build-desktop-focus-helper.mjs 里的算法一致：两份文件统一成 LF 后一起算。
    const hash = createHash('sha256')
      .update(
        [readSource('DesktopFocusHelper.cs'), readSource('DesktopFocusHelper.manifest')].join('\n'),
        'utf8'
      )
      .digest('hex')
    const binary = readFileSync(resolve('resources/akari-desktop-focus.exe'))

    // .NET 把字符串常量按 UTF-16 存在程序里。
    expect(
      binary.includes(Buffer.from(`akari-desktop-focus-source:${hash}`, 'utf16le')),
      'The helper source changed: run "node scripts/build-desktop-focus-helper.mjs" on Windows and commit resources/akari-desktop-focus.exe with it.'
    ).toBe(true)
  })

  it('stays inside the anti-cheat boundary', () => {
    const source = readSource('DesktopFocusHelper.cs')

    // 不模拟任何按键或鼠标，也不向别的窗口发消息
    expect(source).not.toMatch(
      /SendInput|keybd_event|mouse_event|SendKeys|PostMessage|SendMessage|PostThreadMessage/i
    )
    // 不打开、不读写、不注入任何其他进程
    expect(source).not.toMatch(
      /OpenProcess|ReadProcessMemory|WriteProcessMemory|VirtualAllocEx|CreateRemoteThread|SetWindowsHookEx|LoadLibrary/i
    )
  })
})
