import { describe, expect, it } from 'vitest'

import {
  LEGACY_SPECIALIST_RUNE_PAGES,
  SPECIALISTS,
  SPECIALIST_RUNE_PAGE,
  isSpecialistRunePage,
  isSpecialistRunePageTitle,
  riotIdOf,
  sameRiotId,
  specialistCacheFile,
  specialistFor,
  specialistLinks,
  specialistLogTag,
  specialistRiotId,
  specialistRiotIds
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

  it('names and links the account under the Riot ID it goes by now, once it changed it', () => {
    const added = specialistFor(61)!
    const current = { gameName: '새 이름', tagLine: 'KR2' }
    expect(specialistRiotId(added, current)).toBe('새 이름#KR2')
    expect(specialistRiotId(added)).toBe('Stronger#kr51')
    const { opgg, deeplol } = specialistLinks(added, current)
    for (const link of [opgg, deeplol]) {
      expect(link).not.toMatch(/[\s#]/)
      expect(decodeURIComponent(new URL(link).pathname)).toMatch(/\/kr\/새 이름-KR2$/)
      // Nothing of the Riot ID it left is in the address.
      expect(link).not.toContain('Stronger')
    }
    expect(new URL(opgg).hostname).toBe('op.gg')
    expect(new URL(deeplol).hostname).toBe('www.deeplol.gg')
  })
})

describe('Riot IDs', () => {
  const added = specialistFor(61)!
  const registry = { gameName: 'Stronger', tagLine: 'kr51' }

  it('takes two short one-line parts without the separator, as they are written', () => {
    expect(riotIdOf('지 훈', 'KJH')).toEqual({ gameName: '지 훈', tagLine: 'KJH' })
    expect(riotIdOf(' a ', 'b')).toEqual({ gameName: ' a ', tagLine: 'b' })
    expect(riotIdOf('x'.repeat(48), 'y')).not.toBeNull()
    for (const [name, tag] of [
      ['', 'tag'],
      ['name', ''],
      ['na#me', 'tag'],
      ['name', '#'],
      ['na\nme', 'tag'],
      ['name', 'ta\u007fg'],
      ['x'.repeat(49), 'tag'],
      [undefined, 'tag'],
      ['name', null],
      [5, 'tag'],
      [{ toString: () => 'name' }, 'tag']
    ])
      expect(riotIdOf(name, tag)).toBeNull()
  })

  it('are the same only when both parts are written the same', () => {
    expect(sameRiotId(registry, { ...registry })).toBe(true)
    expect(sameRiotId(registry, { gameName: 'stronger', tagLine: 'kr51' })).toBe(false)
    expect(sameRiotId(registry, { gameName: 'Stronger', tagLine: 'KR51' })).toBe(false)
    expect(sameRiotId(registry, { gameName: 'Stronger ', tagLine: 'kr51' })).toBe(false)
    expect(sameRiotId(registry, undefined)).toBe(false)
    expect(sameRiotId(undefined, undefined)).toBe(false)
  })

  it('are asked for in the order given, then the registry’s, each once and three at most', () => {
    expect(specialistRiotIds(added)).toEqual([registry])
    const a = { gameName: 'A', tagLine: '1' }
    const b = { gameName: 'B', tagLine: '2' }
    const c = { gameName: 'C', tagLine: '3' }
    expect(specialistRiotIds(added, [a, b])).toEqual([a, b, registry])
    expect(specialistRiotIds(added, [a, undefined, { ...a }, registry, b])).toEqual([
      a,
      registry,
      b
    ])
    expect(specialistRiotIds(added, [a, b, c])).toEqual([a, b, c])
    // What cannot be a Riot ID is never asked for, and nothing but the two parts is passed on.
    expect(
      specialistRiotIds(added, [{ gameName: 'bad#', tagLine: 'x' }, { ...a, at: 5 } as typeof a])
    ).toEqual([a, registry])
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
