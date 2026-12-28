import { describe, expect, it } from 'vitest'

import {
  LEGACY_SPECIALIST_RUNE_PAGES,
  SPECIALISTS,
  SPECIALIST_RUNE_PAGE,
  isSpecialistRunePage,
  isSpecialistRunePageTitle,
  specialistCacheFile,
  specialistFor,
  specialistLinks,
  specialistLogTag,
  specialistRiotId
} from './registry'

describe('the registry of specialists', () => {
  it('has one specialist per champion and finds it by the champion only', () => {
    const champions = SPECIALISTS.map((specialist) => specialist.championId)
    expect(new Set(champions).size).toBe(champions.length)
    for (const specialist of SPECIALISTS)
      expect(specialistFor(specialist.championId)).toBe(specialist)
    // Ahri, no champion, and values that are not a champion number at all.
    for (const other of [103, 0, -238, '238', null, undefined, NaN])
      expect(specialistFor(other)).toBeUndefined()
  })

  it('keeps Zed99 as it was: its label, its account, its start-up read and its cache file', () => {
    const zed = specialistFor(238)!
    expect(zed).toMatchObject({ label: 'Zed99', region: 'kr', prefetch: true })
    expect(specialistRiotId(zed)).toBe('Zed#99KR1')
    expect(specialistCacheFile(zed)).toBe('zed-kr-v1.json')
    expect(specialistLinks(zed)).toEqual({
      opgg: 'https://op.gg/lol/summoners/kr/Zed-99KR1',
      deeplol: 'https://www.deeplol.gg/summoner/kr/Zed-99KR1'
    })
    // Nobody else is read before its card is shown.
    expect(SPECIALISTS.filter((specialist) => specialist.prefetch)).toEqual([zed])
  })

  it('gives every other account a cache file of its own that changes with the account', () => {
    const files = SPECIALISTS.map(specialistCacheFile)
    expect(new Set(files).size).toBe(files.length)
    expect(files.every((file) => /^[\w-]+\.json$/.test(file))).toBe(true)
    const added = specialistFor(61)!
    const replaced = { ...added, identity: { ...added.identity, deeplol: 'f'.repeat(64) } }
    // The same champion handed to another account must not find the first account's games.
    expect(specialistCacheFile(replaced)).not.toBe(specialistCacheFile(added))
  })

  it('links to the public pages of an account whose name has spaces or is not Latin', () => {
    for (const specialist of SPECIALISTS) {
      const { opgg, deeplol } = specialistLinks(specialist)
      for (const link of [opgg, deeplol]) {
        const url = new URL(link)
        expect(url.protocol).toBe('https:')
        expect(link).not.toMatch(/[\s#]/)
        // The path names this account and nothing else.
        expect(decodeURIComponent(url.pathname)).toMatch(
          new RegExp(`/kr/${specialist.gameName}-${specialist.tagLine}$`)
        )
      }
      expect(new URL(opgg).hostname).toBe('op.gg')
      expect(new URL(deeplol).hostname).toBe('www.deeplol.gg')
    }
  })
})

describe('the rune page all specialists share', () => {
  it('is one page under one name, and still the same page under the name it had for Zed99', () => {
    expect(SPECIALIST_RUNE_PAGE.length).toBeLessThanOrEqual('[League Akari] Zed99'.length)
    expect(LEGACY_SPECIALIST_RUNE_PAGES).toContain('[League Akari] Zed99')
    expect(isSpecialistRunePage(SPECIALIST_RUNE_PAGE)).toBe(true)
    expect(isSpecialistRunePage('[League Akari] Zed99')).toBe(true)
    // A page of the general recommendations, or the user's own, is never ours.
    for (const name of ['[League Akari] Zed', '[League Akari] 劫 - 中路', 'Zed99', '', undefined])
      expect(isSpecialistRunePage(name)).toBe(false)
  })

  it('reserves its titles from the general writers under any label', () => {
    for (const title of [' 绝活实战', '绝活实战 ', 'Zed99', ' zed99'])
      expect(isSpecialistRunePageTitle(title)).toBe(true)
    for (const title of ['Zed', '劫', '绝活', ''])
      expect(isSpecialistRunePageTitle(title)).toBe(false)
  })
})

describe('how a log line names a specialist', () => {
  it('quotes the label, which may hold spaces', () => {
    expect(specialistLogTag(specialistFor(238)!)).toBe('champion=238 specialist="Zed99"')
    expect(specialistLogTag(specialistFor(268)!)).toBe('champion=268 specialist="지 훈"')
    expect(specialistLogTag({ ...specialistFor(61)!, label: 'a "b" c' })).toBe(
      'champion=61 specialist="a \\"b\\" c"'
    )
  })
})
