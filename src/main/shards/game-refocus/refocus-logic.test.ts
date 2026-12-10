import { describe, expect, it } from 'vitest'

import {
  RespawnRefocusTracker,
  buildActivateWindowScript,
  encodePowershellCommand,
  shouldActivate
} from './refocus-logic'

/** 人在游戏里时的采样 */
const inGame = (isDead: boolean, respawnTimer: number) => ({
  isDead,
  respawnTimer,
  gameInFront: true
})

/** 人在别的窗口时的采样 */
const elsewhere = (isDead: boolean, respawnTimer: number) => ({
  isDead,
  respawnTimer,
  gameInFront: false
})

describe('RespawnRefocusTracker', () => {
  it('does nothing while alive (game start, normal play)', () => {
    const t = new RespawnRefocusTracker(2)
    expect(t.observe(inGame(false, 0))).toBe('none')
    expect(t.observe(inGame(false, 0))).toBe('none')
    expect(t.armed).toBe(false)
  })

  it('fires exactly once per death, at the lead window', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(inGame(false, 0))
    expect(t.observe(inGame(true, 12))).toBe('none')
    expect(t.observe(inGame(true, 6.4))).toBe('none')
    expect(t.observe(inGame(true, 2.9))).toBe('none')
    expect(t.observe(inGame(true, 1.8))).toBe('fire')
    // 仍处死亡状态的后续采样不再触发
    expect(t.observe(inGame(true, 1.2))).toBe('none')
    expect(t.observe(inGame(true, 0.4))).toBe('none')
    // 复活后不再触发，且武装解除
    expect(t.observe(inGame(false, 0))).toBe('none')
    expect(t.armed).toBe(false)
  })

  it('re-arms on the next death', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(inGame(false, 0))
    t.observe(inGame(true, 5))
    expect(t.observe(inGame(true, 1))).toBe('fire')
    t.observe(inGame(false, 0))
    t.observe(inGame(true, 20))
    expect(t.observe(inGame(true, 2))).toBe('fire')
  })

  it('pulls the player back when they left the game only after dying', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(inGame(false, 0))
    // 死后才切去别的窗口：这正是要切回的情况
    expect(t.observe(elsewhere(true, 30))).toBe('none')
    expect(t.observe(elsewhere(true, 10))).toBe('none')
    expect(t.observe(elsewhere(true, 1.9))).toBe('fire')
  })

  it('leaves the player alone when they had already left the game while alive', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(inGame(false, 0))
    // 活着时就切走了（回消息等），之后英雄阵亡
    t.observe(elsewhere(false, 0))
    expect(t.observe(elsewhere(true, 20))).toBe('none')
    expect(t.armed).toBe(false)
    expect(t.observe(elsewhere(true, 1.5))).toBe('none')
    expect(t.observe(elsewhere(true, 0.3))).toBe('none')
    expect(t.observe(elsewhere(false, 0))).toBe('none')
  })

  it('decides per death: back in the game before the next death arms again', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(elsewhere(false, 0))
    expect(t.observe(elsewhere(true, 1))).toBe('none')
    // 复活后回到了游戏里，下一次死亡照常切回
    t.observe(inGame(false, 0))
    expect(t.observe(elsewhere(true, 1))).toBe('fire')
  })

  it('uses the state of the moment when the first sample already finds the player dead', () => {
    const inFront = new RespawnRefocusTracker(2)
    expect(inFront.observe(inGame(true, 9))).toBe('none')
    // 之后切走也仍按第一次看到时的状态
    expect(inFront.observe(elsewhere(true, 1.5))).toBe('fire')

    const away = new RespawnRefocusTracker(2)
    expect(away.observe(elsewhere(true, 9))).toBe('none')
    // 之后自己回到游戏再离开，也不会补武装
    expect(away.observe(inGame(true, 5))).toBe('none')
    expect(away.observe(elsewhere(true, 1.5))).toBe('none')
  })

  it('does not fire after the respawn when the lead window was missed between two polls', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(inGame(false, 0))
    expect(t.observe(elsewhere(true, 3.5))).toBe('none')
    // 下一次采样已经复活：人已经活了，不再抢前台
    expect(t.observe(elsewhere(false, 0))).toBe('none')
    expect(t.observe(elsewhere(false, 0))).toBe('none')
    expect(t.armed).toBe(false)
  })

  it('fires immediately when first seen already inside the lead window', () => {
    const t = new RespawnRefocusTracker(2)
    expect(t.observe(inGame(true, 1.5))).toBe('fire')
  })

  it('treats malformed timers as 0 and never throws', () => {
    const t = new RespawnRefocusTracker(2)
    expect(t.observe(inGame(true, Number.NaN))).toBe('fire')
    expect(t.observe(inGame(false, Number.NaN))).toBe('none')
  })

  it('reset clears an armed death and the remembered foreground state', () => {
    const t = new RespawnRefocusTracker(2)
    t.observe(inGame(false, 0))
    t.observe(inGame(true, 10))
    expect(t.armed).toBe(true)
    t.reset()
    expect(t.armed).toBe(false)
    // 复位后上一局“人在游戏里”的记录不带入新一局：一上来就死着且人在别处，不武装
    expect(t.observe(elsewhere(true, 1))).toBe('none')
  })
})

describe('shouldActivate', () => {
  it('skips when the game is known to be in foreground', () => {
    expect(shouldActivate(true, true)).toBe(false)
    expect(shouldActivate(true, false)).toBe(true)
  })

  it('activates conservatively when foreground cannot be detected', () => {
    expect(shouldActivate(false, false)).toBe(true)
    expect(shouldActivate(false, true)).toBe(true)
  })
})

describe('buildActivateWindowScript', () => {
  it('only performs window activation, never input simulation', () => {
    const script = buildActivateWindowScript(4321)
    expect(script).toContain('AppActivate($targetPid)')
    expect(script).toContain('SetForegroundWindow')
    expect(script).toContain('$targetPid = 4321')
    // 反作弊边界：不得出现任何按键 / 鼠标模拟
    expect(script).not.toMatch(/SendKeys|keybd_event|SendInput|mouse_event/i)
    // 不得打开游戏进程或读它的内存
    expect(script).not.toMatch(/OpenProcess|ReadProcessMemory/i)
    // 不得改写 PowerShell 保留变量 $PID
    expect(script).not.toMatch(/\$pid\s*=/i)
  })

  it('reports a failed activation through its exit code', () => {
    const script = buildActivateWindowScript(4321)
    // 兜底那条路的结果也要算数，最后按结果给退出码
    expect(script).toMatch(/\$ok = \[AkariRefocus\.Win32\]::SetForegroundWindow\(/)
    expect(script.split('\n').slice(-2)).toEqual(['if (-not $ok) { exit 1 }', 'exit 0'])
  })

  it('rejects invalid pids', () => {
    expect(() => buildActivateWindowScript(0)).toThrow()
    expect(() => buildActivateWindowScript(-5)).toThrow()
    expect(() => buildActivateWindowScript(Number.NaN)).toThrow()
  })

  it('encodes as UTF-16LE base64 for -EncodedCommand', () => {
    const encoded = encodePowershellCommand('Write-Host 1')
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe('Write-Host 1')
  })
})
