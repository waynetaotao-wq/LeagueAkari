import { describe, expect, it } from 'vitest'

import { type CollapsedBriefInput, GENERAL_BUILD_NOTE, collapsedBrief } from './collapsed-brief'

// [lolps] 2026-12-30. The matchup panel took three or four lines of a 688 pixel window while
// collapsed. It now takes one; what that one line may say, and what it must never hide, is here.
const base: CollapsedBriefInput = {
  summary: '对位构筑 vs 九尾妖狐（OP.GG · 599 场 · 胜率 48.4% · 7/7 项）',
  opponent: { name: '九尾妖狐', source: 'exact', percent: 100, preview: false },
  bz: null,
  build: 'complete',
  sections: { have: 7, total: 7 },
  stats: { games: 599, wins: 290 },
  unchecked: false,
  status: '对位构筑 vs 九尾妖狐（OP.GG · 599 场 · 胜率 48.4% · 7/7 项）'
}
const withOpponent = (opponent: Partial<NonNullable<CollapsedBriefInput['opponent']>>) => ({
  ...base,
  opponent: { ...base.opponent!, ...opponent }
})

describe('the matchup panel’s one line while collapsed', () => {
  it('names the opponent and how it was settled', () => {
    expect(collapsedBrief(base).headline).toBe('客户端分路：九尾妖狐')
    expect(collapsedBrief(withOpponent({ source: 'manual' })).headline).toBe('手动指定：九尾妖狐')
    expect(collapsedBrief(withOpponent({ source: 'estimate', percent: 61.6 })).headline).toBe(
      '推测对位：九尾妖狐（62%）'
    )
    expect(collapsedBrief(withOpponent({ source: 'estimate', percent: 0.4 })).headline).toBe(
      '推测对位：九尾妖狐（<1%）'
    )
  })

  it('says in green that the matchup build is in use, with its games and win rate', () => {
    expect(collapsedBrief(base).build).toEqual({ tone: 'good', text: '对位 599 场 · 48.4%' })
    // No numbers came with the build: still in use, nothing invented.
    for (const stats of [null, { games: 0, wins: 0 }])
      expect(collapsedBrief({ ...base, stats }).build).toEqual({ tone: 'good', text: '对位构筑' })
  })

  it('never shows green for a build auto-config does not use, and says what it uses instead', () => {
    // Shown, but held back: not checked against this client yet, or an id the client lacks.
    // The seven sections are all there, so this is not "incomplete".
    expect(collapsedBrief({ ...base, unchecked: true }).build).toEqual({
      tone: 'warn',
      text: `对位仅展示 · ${GENERAL_BUILD_NOTE}`
    })
    expect(collapsedBrief({ ...base, build: 'incomplete', unchecked: true }).build?.text).toBe(
      `对位仅展示 · ${GENERAL_BUILD_NOTE}`
    )
    // Some sections are missing: auto-config falls back to the general build.
    expect(
      collapsedBrief({ ...base, build: 'incomplete', sections: { have: 3, total: 7 } }).build
    ).toEqual({ tone: 'warn', text: `对位仅 3/7 项 · ${GENERAL_BUILD_NOTE}` })
    expect(GENERAL_BUILD_NOTE).toBe('自动配置暂用通用构筑')
  })

  it('marks a first guess in amber and never calls its build applied', () => {
    const guess = collapsedBrief(withOpponent({ source: 'estimate', percent: 30, preview: true }))
    expect(guess.headline).toBe('初步推测：九尾妖狐（30%）')
    expect(guess.preview).toBe(true)
    expect(guess.build).toEqual({ tone: 'warn', text: GENERAL_BUILD_NOTE })
    // A hand-picked or client-assigned opponent is never worded as a guess. Should the
    // preview flag be set for one all the same, the build is still not called applied: the
    // flag is what auto-config goes by.
    for (const source of ['manual', 'exact'] as const) {
      const settled = collapsedBrief(withOpponent({ source, preview: true }))
      expect(settled.preview).toBe(false)
      expect(settled.headline).not.toContain('初步推测')
      expect(settled.build).toEqual({ tone: 'warn', text: GENERAL_BUILD_NOTE })
      expect(collapsedBrief(withOpponent({ source })).build?.tone).toBe('good')
    }
  })

  it('keeps the Bz half sentence word for word', () => {
    expect(collapsedBrief({ ...base, bz: 'ready' }).bz).toBe('Bz 推荐已就绪')
    expect(collapsedBrief({ ...base, bz: 'record' }).bz).toBe('Bz 记录已自动展示')
    expect(collapsedBrief(base).bz).toBe('')
  })

  it('falls back to the build’s own sentence when there is no build to describe', () => {
    const off = collapsedBrief({ ...base, build: 'none', status: '对位替换已关闭，显示通用构筑' })
    expect(off.build).toEqual({ tone: 'muted', text: '对位替换已关闭，显示通用构筑' })
    expect(collapsedBrief({ ...base, build: 'none', status: '' }).build).toBeNull()
    // Nothing loaded: "held back" would describe a build that is not there.
    expect(
      collapsedBrief({ ...base, build: 'none', unchecked: true, status: '正在获取对位构筑…' }).build
    ).toEqual({ tone: 'muted', text: '正在获取对位构筑…' })
  })

  it('does not shorten anything while no opponent is settled', () => {
    for (const summary of ['等待对位确认', '已确认真实对位 vs 九尾妖狐，对位构筑锁定至对局结束']) {
      const brief = collapsedBrief({ ...base, opponent: null, summary, bz: 'ready' })
      // The whole sentence stays, and the status row below it is not replaced.
      expect(brief).toEqual({
        compact: false,
        headline: summary,
        preview: false,
        bz: '',
        build: null
      })
    }
  })
})
