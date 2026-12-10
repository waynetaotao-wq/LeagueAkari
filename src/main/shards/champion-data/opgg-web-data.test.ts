import { describe, expect, it } from 'vitest'

import { isCounterPageScope, parseLaneKillPair } from './counter-intel-web'
import { parseOpggMayhemAugments, parseOpggMayhemItems, readOpggFlightRoots } from './opgg-web-data'

const node = (type: string, props: unknown) => ['$', type, null, props]
/** A Flight text row: the length is in UTF-8 bytes and no newline follows the text. */
const textRow = (id: string, text: string) =>
  `${id}:T${Buffer.byteLength(text).toString(16)},${text}`
function page(section: string, content: unknown, mode = 'aram_mayhem', slug = 'ekko') {
  const flight = `0:${JSON.stringify(node('$L1', { sub: mode, detail: section, params: { game_patch_version: '16.18' } }))}\n1:${JSON.stringify(content)}\n`
  return `<link rel="canonical" href="https://op.gg/lol/modes/aram-mayhem/${slug}/${section}"/><script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`
}
describe('OP.GG Mayhem public page contract', () => {
  it('reads all four item sections from the localized Mayhem page in source order', () => {
    const sections = [
      [
        '核心装备',
        [
          [3134, 126697, 6696, 6699],
          [3134, 6692, 6696]
        ]
      ],
      ['鞋子', [[3158], [3111]]],
      ['出门装', [[1036, 3134]]],
      ['装备', [[126697], [6696]]]
    ] as const
    const content = sections.map(([title, builds]) =>
      node('section', {
        children: [
          node('div', { children: node('div', { children: title }) }),
          node('div', {
            children: node('$L64', {
              mode: 'aram_mayhem',
              data: builds.map((ids) => ({ ids, play: '396', win_rate: 52.02 }))
            })
          })
        ]
      })
    )
    const localized = page('items', content).replace(
      'https://op.gg/lol/',
      'https://op.gg/zh-cn/lol/'
    )
    const result = parseOpggMayhemItems(localized, 'ekko')
    expect(
      result.itemBuilds.map(({ slot, options }) => [slot, options.map((o) => o.itemIds)])
    ).toEqual([
      ['core', sections[0][1]],
      ['boots', sections[1][1]],
      ['starting', sections[2][1]],
      ['last', sections[3][1]]
    ])
    expect(
      result.itemBuilds.every((s) => s.options.every((o) => o.performance.winRate === null))
    ).toBe(true)
    expect(() => parseOpggMayhemItems(localized, 'zed')).toThrow(/identity/)
    expect(() =>
      parseOpggMayhemItems(localized.replaceAll('aram_mayhem', 'aram'), 'ekko')
    ).toThrow()
  })

  it('restores only mode-bound recommendations, without presenting hidden rates as Mayhem statistics', () => {
    const rows = [{ ids: [3152, 2510, 4645], play: '65', win_rate: 56.9, pick_rate: 13.66 }]
    const content = node('section', {
      children: [
        node('div', { children: 'Core builds' }),
        node('$L2', { data: rows, mode: 'aram_mayhem' })
      ]
    })
    const parsed = parseOpggMayhemItems(page('items', content), 'ekko')
    expect(parsed).toMatchObject({
      patch: '16.18',
      itemBuilds: [
        {
          slot: 'core',
          options: [{ itemIds: [3152, 2510, 4645], performance: { games: null, winRate: null } }]
        }
      ]
    })
    expect(() => parseOpggMayhemItems(page('items', content, 'aram'), 'ekko')).toThrow()
    expect(() => parseOpggMayhemItems(page('items', content), 'zed')).toThrow()
    expect(() =>
      parseOpggMayhemItems(page('items', node('$L2', { data: rows, mode: 'aram' })), 'ekko')
    ).toThrow()
  })
  it('keeps Mayhem resources with the augment and rejects unsafe icons and broken rows', () => {
    const content = node('$L1', {
      data: [
        {
          id: 1029,
          tier: 0,
          performance: 99.96,
          popular: 5.52,
          name: '虚幻武器',
          rarity: 4,
          smallIcon: 'https://opgg-static.akamaized.net/test.png',
          desc: '技能<OnHit>攻击特效</OnHit>。'
        },
        {
          id: 1129,
          tier: 1,
          performance: 82,
          popular: 2,
          name: '另一强化',
          smallIcon: 'javascript:bad()'
        },
        { id: 22, tier: 0, performance: 20, popular: 150 }
      ]
    })
    const parsed = parseOpggMayhemAugments(page('augments', content), 'ekko')
    expect(parsed.augments).toHaveLength(2)
    expect(parsed.augments[0]).toMatchObject({
      augmentId: 1029,
      tier: 0,
      performanceScore: 99.96,
      performance: { winRate: null },
      display: { name: '虚幻武器', rarity: 'kPrismatic', description: '技能攻击特效。' }
    })
    expect(parsed.augments[1].display?.iconPath).toBeUndefined()
  })
})

describe('OP.GG Flight text rows', () => {
  // 真实页面里有几条 1KB 以上的内联脚本，以文本行给出：正文自带换行，结尾不换行，下一条记录紧跟其后。
  const script = `(function () {\n  var gate = "é 中文 😀";\n7:{"sub":"ranked","detail":"counters"}\n})();`

  it('reads the record right after a text row and never reads the text itself as records', () => {
    const raw = `0:{"first":1}\n${textRow('1a', script)}2:{"second":2}\n3:{"third":3}\n`

    expect(readOpggFlightRoots(raw)).toEqual([{ first: 1 }, { second: 2 }, { third: 3 }])
  })

  it('does the same for the payload embedded in a full page', () => {
    const flight = `0:${JSON.stringify(node('$L1', { sub: 'aram_mayhem', detail: 'items', params: { game_patch_version: '16.18' } }))}\n${textRow('1a', script)}1:${JSON.stringify(
      node('section', {
        children: [
          node('div', { children: 'Core builds' }),
          node('$L2', { data: [{ ids: [3152, 2510] }], mode: 'aram_mayhem' })
        ]
      })
    )}\n`
    // 整页里 Flight 文本被切成若干段：这里故意把文本行拦腰切开。
    const cut = flight.indexOf('var gate')
    const raw = `<link rel="canonical" href="https://op.gg/lol/modes/aram-mayhem/ekko/items"/>${[
      flight.slice(0, cut),
      flight.slice(cut)
    ]
      .map((chunk) => `<script>self.__next_f.push(${JSON.stringify([1, chunk])})</script>`)
      .join('')}`

    expect(parseOpggMayhemItems(raw, 'ekko').itemBuilds).toMatchObject([
      { slot: 'core', options: [{ itemIds: [3152, 2510] }] }
    ])
  })

  it('keeps the lane-kill scope check working when the scope record follows a text row', () => {
    const args = {
      baseSlug: 'ahri',
      position: 'middle' as const,
      region: 'kr',
      tier: 'emerald_plus',
      patch: '16.18',
      targets: []
    }
    const raw = `${textRow('1a', script)}0:${JSON.stringify(node('$L1', { sub: 'ranked', detail: 'counters', params: { game_region: 'kr', game_tier: 'emerald_plus', game_patch_version: '16.18', game_position: 'mid' } }))}\n1:${JSON.stringify(node('$L2', { href: { pathname: '/lol/champions/zed/counters/mid', query: { region: 'kr', tier: 'emerald_plus', patch: '16.18', target_champion: 'ahri' } } }))}\n`

    expect(isCounterPageScope(raw, args, { championId: 238, slug: 'zed' })).toBe(true)
  })

  it('reads nothing past a text row that is cut short', () => {
    const raw = `0:{"first":1}\n1a:T400,${script}\n2:{"second":2}\n`

    expect(readOpggFlightRoots(raw)).toEqual([{ first: 1 }])
  })
})

it('rejects lane-kill values when the rendered scope or matchup differs, even for a successful response', () => {
  const args = {
    baseSlug: 'ahri',
    position: 'middle' as const,
    region: 'kr',
    tier: 'emerald_plus',
    patch: '16.18',
    targets: []
  }
  const target = { championId: 238, slug: 'zed' }
  const raw = `0:${JSON.stringify(node('$L1', { sub: 'ranked', detail: 'counters', params: { game_region: 'kr', game_tier: 'emerald_plus', game_patch_version: '16.18', game_position: 'mid' } }))}\n1:${JSON.stringify(node('$L2', { href: { pathname: '/lol/champions/zed/counters/mid', query: { region: 'kr', tier: 'emerald_plus', patch: '16.18', target_champion: 'ahri' } } }))}\n2:${JSON.stringify([node('span', { children: '48.94%' }), node('span', { children: 'Lane kill rate' }), node('span', { children: '51.06%' })])}`
  expect(isCounterPageScope(raw, args, target)).toBe(true)
  expect(parseLaneKillPair(raw)).toEqual({ leftPercent: 48.94, rightPercent: 51.06 })
  expect(isCounterPageScope(raw, { ...args, patch: '16.17' }, target)).toBe(false)
  expect(isCounterPageScope(raw, args, { championId: 7, slug: 'leblanc' })).toBe(false)
})
