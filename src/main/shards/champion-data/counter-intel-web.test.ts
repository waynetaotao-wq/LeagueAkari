import type { AxiosInstance } from 'axios'
import { describe, expect, it, vi } from 'vitest'

import { buildCounterPageUrl, fetchLaneKillRates, isCounterPageScope } from './counter-intel-web'

const scope = {
  baseSlug: 'lux',
  position: 'middle' as const,
  region: 'kr',
  tier: 'emerald_plus',
  patch: '16.18',
  targets: [{ championId: 238, slug: 'zed' }]
}

function counterPage(
  locale: string,
  query: Partial<Record<string, string>> = {},
  scopeParams: Partial<Record<string, string>> = {},
  targetSlug = 'zed'
) {
  const element = (props: unknown) => ['$', 'span', null, props]
  return [
    element({
      sub: 'ranked',
      detail: 'counters',
      params: {
        game_region: 'kr',
        game_tier: 'emerald_plus',
        game_patch_version: '16.18',
        game_position: 'mid',
        ...scopeParams
      }
    }),
    element({
      href: {
        pathname: `${locale}/lol/champions/${targetSlug}/counters/mid`,
        query: {
          region: 'kr',
          tier: 'emerald_plus',
          patch: '16.18',
          target_champion: 'lux',
          ...query
        }
      }
    }),
    [
      element({ children: '46.18%' }),
      element({ children: 'Lane kill rate' }),
      element({ children: '53.82%' })
    ]
  ]
    .map((value, index) => `${index}:${JSON.stringify(value)}`)
    .join('\n')
}

describe('localized lane-kill responses', () => {
  it.each(['', '/zh-cn', '/ko'])(
    'keeps the same verified matchup for locale %s',
    async (locale) => {
      const http = {
        get: vi.fn().mockResolvedValue({ data: counterPage(locale) })
      } as unknown as AxiosInstance

      const rates = await fetchLaneKillRates(http, scope)

      expect(rates.get(238)).toEqual({ enemyPercent: 46.18, minePercent: 53.82 })
    }
  )

  it.each([{ target_champion: 'ahri' }, { region: 'global' }, { patch: '16.17' }, { tier: 'all' }])(
    'still rejects mismatched localized statistics: %j',
    async (query) => {
      const http = {
        get: vi.fn().mockResolvedValue({ data: counterPage('/zh-cn', query) })
      } as unknown as AxiosInstance

      const rates = await fetchLaneKillRates(http, scope)

      expect(rates.get(238)).toBeNull()
    }
  )
})

/**
 * 与真实页面同构的统计表（2026-12 实测的结构，数字是编的）：每行是一个元素，children 依次是
 * 左值、标签、右值和一根比例条；比例条的宽度写在 style 里，不是文本。
 */
function statsPage(rows: Array<[left: string, label: string, right: string]>) {
  const element = (props: unknown) => ['$', 'span', null, props]
  const table = [
    '$',
    'div',
    null,
    {
      children: rows.map(([left, label, right], index) => [
        '$',
        'div',
        String(index),
        {
          children: [
            element({ children: left }),
            element({ children: label }),
            element({ children: right }),
            ['$', 'div', null, { style: { width: '55.9%' }, children: '$undefined' }]
          ]
        }
      ])
    }
  ]
  return [...counterPage('').split('\n').slice(0, 2), `2:${JSON.stringify(table)}`].join('\n')
}

async function fetchZed(page: string) {
  const warnings: string[] = []
  const http = { get: vi.fn().mockResolvedValue({ data: page }) } as unknown as AxiosInstance
  const rates = await fetchLaneKillRates(http, {
    ...scope,
    onWarn: (message) => warnings.push(message)
  })
  return { rate: rates.get(238), warnings }
}

describe('lane-kill row', () => {
  it('reads the two values of the row that carries the label', async () => {
    const { rate } = await fetchZed(
      statsPage([
        ['44.10%', 'Lane kill rate', '55.90%'],
        ['1.90 : 1', 'KDA', '2.40 : 1'],
        ['47.50%', 'Kill participation', '40.20%']
      ])
    )

    expect(rate).toEqual({ enemyPercent: 44.1, minePercent: 55.9 })
  })

  it('does not borrow numbers from neighbouring rows when its own row has none', async () => {
    // 上下两行各有一个靠近标签的百分数，加起来 100.7，正好落在“像一对”的范围里。
    const { rate, warnings } = await fetchZed(
      statsPage([
        ['48.60%', 'Win rate', '51.40%'],
        ['-', 'Lane kill rate', '-'],
        ['49.30%', 'Kill participation', '50.20%']
      ])
    )

    expect(rate).toBeNull()
    expect(warnings).toEqual(['单杀率解析未命中 (target=zed): 单杀率一行没有成对的百分数'])
  })
})

describe('why a lane-kill page was not used', () => {
  it.each([
    ['a different statistics scope', counterPage('', {}, { game_patch_version: '16.17' }), '口径'],
    ['no link back to this matchup', counterPage('', { target_champion: 'ahri' }), '链接'],
    [
      'no lane-kill block at all',
      counterPage('').split('\n').slice(0, 2).join('\n'),
      '没有单杀率标签'
    ],
    [
      'two values that are not a pair',
      statsPage([['47.25%', 'Lane kill rate', '40.75%']]),
      '两侧之和不在 98.5–101.5（47.25% + 40.75%）'
    ]
  ])('says so in the warning: %s', async (_case, page, reason) => {
    const { rate, warnings } = await fetchZed(page)

    expect(rate).toBeNull()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('单杀率解析未命中 (target=zed): ')
    expect(warnings[0]).toContain(reason)
  })
})

describe('statistics scope records', () => {
  const page = (...patches: string[]) => {
    const [, link, stats] = counterPage('').split('\n')
    const scopes = patches.map((patch, index) =>
      counterPage('', {}, { game_patch_version: patch })
        .split('\n')[0]
        .replace(/^0:/, `${index + 10}:`)
    )
    return [...scopes, link, stats].join('\n')
  }
  const target = scope.targets[0]

  it('accepts a page whose scope records all match', () => {
    expect(isCounterPageScope(page('16.18'), scope, target)).toBe(true)
    expect(isCounterPageScope(page('16.18', '16.18'), scope, target)).toBe(true)
  })

  it.each([[['16.17', '16.18']], [['16.18', '16.17']]])(
    'rejects a page with a mismatching record whatever the order: %j',
    (patches) => {
      expect(isCounterPageScope(page(...patches), scope, target)).toBe(false)
    }
  )
})

describe('lane-kill fetch when the site is unreachable', () => {
  const targets = Array.from({ length: 16 }, (_, index) => ({
    championId: index + 1,
    slug: `champion${index + 1}`
  }))

  it('stops after three consecutive network failures and leaves the rest without a rate', async () => {
    const warnings: string[] = []
    const http = { get: vi.fn().mockRejectedValue(new Error('Network Error')) }

    const rates = await fetchLaneKillRates(http as unknown as AxiosInstance, {
      ...scope,
      targets,
      onWarn: (message) => warnings.push(message)
    })

    // 五个并发里前三个失败就停；已发出的不追回，但其余对手不再逐个试。
    expect(http.get.mock.calls.length).toBeLessThan(10)
    expect([...rates.values()]).toEqual(targets.map(() => null))
    expect(warnings.filter((message) => message.includes('本次不再抓取'))).toHaveLength(1)
  })

  it('keeps going while failures are not consecutive', async () => {
    let call = 0
    const http = {
      get: vi.fn().mockImplementation(async (url: string) => {
        // 每三个请求成功一个：始终凑不满连续三次失败。
        if (++call % 3 !== 0) throw new Error('Network Error')
        return { data: counterPage('', {}, {}, new URL(url).searchParams.get('target_champion')!) }
      })
    }

    const rates = await fetchLaneKillRates(http as unknown as AxiosInstance, { ...scope, targets })

    expect(http.get).toHaveBeenCalledTimes(16)
    expect([...rates.values()].filter(Boolean)).toHaveLength(5)
  })
})

describe('buildCounterPageUrl', () => {
  it('binds the lane-kill page to region, tier, patch and target', () => {
    expect(
      buildCounterPageUrl({
        slug: 'gwen',
        position: 'top',
        region: 'kr',
        tier: 'emerald_plus',
        patch: '16.17',
        targetSlug: 'gangplank'
      })
    ).toBe(
      'https://op.gg/lol/champions/gwen/counters/top?region=kr&tier=emerald_plus&patch=16.17&target_champion=gangplank'
    )
  })

  it('omits the patch only for the explicit latest-patch scope', () => {
    const url = buildCounterPageUrl({
      slug: 'gwen',
      position: 'top',
      region: 'kr',
      tier: 'emerald_plus',
      patch: null,
      targetSlug: 'gangplank'
    })

    expect(url).not.toContain('patch=')
  })
})
