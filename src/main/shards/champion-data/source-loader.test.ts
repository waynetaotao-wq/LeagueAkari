import { OpggHttpApiAxiosHelper } from '@shared/http-api-axios-helper/opgg'
import axios from 'axios'
import { describe, expect, it, vi } from 'vitest'

import { ChampionDataMainSourceLoader } from './source-loader'

function setup(responseOverride?: (body: any) => void) {
  const requests: { url?: string; params: any }[] = []
  const body: any = {
    meta: { version: '16.18', cached_at: '2026-09-20T00:00:00Z' },
    data: {
      summary: {
        id: 103,
        average_stats: null,
        positions: [
          {
            name: 'MID',
            counters: [],
            stats: {
              play: 7,
              win_rate: 4 / 7,
              pick_rate: 0.1,
              ban_rate: 0.02,
              kda: 2,
              role_rate: 1,
              tier_data: { tier: 2, rank: 4, rank_prev: 5 }
            }
          }
        ]
      },
      skill_masteries: [
        {
          ids: ['Q', 'W', 'E'],
          play: 70,
          win: 40,
          pick_rate: 0.9,
          builds: [{ order: ['W', 'Q', 'E'], play: 7, win: 6, pick_rate: 0.2 }]
        }
      ],
      core_items: [],
      starter_items: [],
      boots: [],
      last_items: []
    }
  }
  responseOverride?.(body)
  const api = new OpggHttpApiAxiosHelper(
    axios.create({
      adapter: async (config) => {
        requests.push({ url: config.url, params: config.params })
        return { data: body, config, status: 200, statusText: 'OK', headers: {} }
      }
    })
  )
  const loader = new ChampionDataMainSourceLoader(
    { warn: vi.fn() } as any,
    api,
    {} as any,
    {} as any,
    {} as any
  )
  return { loader, requests, body }
}
const query = {
  source: 'opgg',
  mode: 'ranked',
  region: 'na',
  tier: 'diamond_plus',
  patch: '16.18',
  position: 'middle'
} as const

describe('champion data source integrity', () => {
  it('carries the selected region, tier, lane and patch to OP.GG and retains mastery statistics', async () => {
    const { loader, requests } = setup()
    const data = await loader.loadDetails('opgg', query, 103)
    expect(requests).toEqual([
      {
        url: '/api/na/champions/ranked/103/mid',
        params: { tier: 'diamond_plus', version: '16.18', target_champion: undefined }
      }
    ])
    expect(data?.summary?.performance.winRate).toBeCloseTo(4 / 7)
    expect(data?.sections.abilityBuilds?.[0]).toMatchObject({
      priorityPerformance: { games: 70, wins: 40 },
      performance: { games: 7, wins: 6 }
    })
  })

  it.each(['patch', 'champion', 'position'])(
    'rejects a different %s returned by the provider',
    async (field) => {
      const { loader } = setup((body) => {
        if (field === 'patch') body.meta.version = '16.17'
        if (field === 'champion') body.data.summary.id = 238
        if (field === 'position') body.data.summary.positions[0].name = 'TOP'
      })
      await expect(loader.loadDetails('opgg', query, 103)).rejects.toThrow(/OP.GG/)
    }
  )

  it('excludes other lanes from the filtered overview and rejects an unexpected patch', async () => {
    const { loader, body } = setup()
    const item = body.data.summary
    body.data = [item, { ...item, id: 86, positions: [{ ...item.positions[0], name: 'TOP' }] }]
    const overview = await loader.loadOverview('opgg', query)
    expect(overview.sections.champions.map((c) => c.championId)).toEqual([103])
    body.meta.version = '16.17'
    await expect(loader.loadOverview('opgg', query)).rejects.toThrow(/patch/)
  })
})

describe('Mayhem detail loading', () => {
  function setupMayhem(
    augmentPatch: string | null = '16.19',
    extra: {
      logger?: { warn: ReturnType<typeof vi.fn> }
      getSlug?: (championId: number, signal?: AbortSignal) => Promise<string | null>
      onApiRequest?: (url: string) => void
      augmentsApiFails?: boolean
    } = {}
  ) {
    const api = new OpggHttpApiAxiosHelper(
      axios.create({
        adapter: async (config) => {
          extra.onApiRequest?.(config.url ?? '')
          if (extra.augmentsApiFails && config.url?.endsWith('/aram-augments'))
            throw new Error('Request failed with status code 502')
          return {
            data: {
              data: config.url?.endsWith('/tiers')
                ? [{ id: 238, champion_id: 238, tier: 3, rank: 80 }]
                : []
            },
            config,
            status: 200,
            statusText: 'OK',
            headers: {}
          }
        }
      })
    )
    const node = (type: string, props: unknown) => ['$', type, null, props]
    const web = axios.create({
      adapter: async (config) => {
        const section = config.url?.endsWith('/items') ? 'items' : 'augments'
        if (section === 'augments' && !augmentPatch) throw new Error('Augment page unavailable')
        const content =
          section === 'items'
            ? node('section', {
                children: [
                  node('div', { children: '核心装备' }),
                  node('$L64', { mode: 'aram_mayhem', data: [{ ids: [3134, 126697, 6696, 6699] }] })
                ]
              })
            : node('$L65', {
                data: [{ id: 1029, tier: 0, performance: 90, popular: 5, name: '虚幻武器' }]
              })
        const flight = `0:${JSON.stringify(node('$L1', { sub: 'aram_mayhem', detail: section, params: { game_patch_version: section === 'items' ? '16.19' : augmentPatch } }))}\n1:${JSON.stringify(content)}\n`
        const data = `<link rel="canonical" href="https://op.gg/zh-cn/lol/modes/aram-mayhem/zed/${section}"/><script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`
        return { data, config, status: 200, statusText: 'OK', headers: {} }
      }
    })
    return new ChampionDataMainSourceLoader(
      (extra.logger ?? { warn: vi.fn() }) as any,
      api,
      {} as any,
      {} as any,
      { http: web, getSlug: extra.getSlug ?? (async () => 'zed') }
    )
  }

  it.each(['16.19', null])(
    'keeps localized item builds when the augment page patch is %s',
    async (patch) => {
      const details = await setupMayhem(patch).loadDetails('opgg', { mode: 'aram_mayhem' }, 238)
      expect(details).toMatchObject({
        championId: 238,
        metadata: { source: 'opgg', mode: 'aram_mayhem', patch: '16.19' },
        sections: {
          itemBuilds: [
            {
              slot: 'core',
              options: [
                { itemIds: [3134, 126697, 6696, 6699], performance: { games: null, winRate: null } }
              ]
            }
          ]
        }
      })
      expect(details?.sections.augments).toHaveLength(patch ? 1 : 0)
    }
  )

  it('does not combine item and augment pages from different patches', async () => {
    const details = await setupMayhem('16.18').loadDetails('opgg', { mode: 'aram_mayhem' }, 238)
    expect(details?.metadata.patch).toBe('16.18')
    expect(details?.sections.augments).toHaveLength(1)
    expect(details?.sections.itemBuilds).toBeUndefined()
  })

  it('sends the JSON requests without waiting for the slug lookup, which follows the caller signal', async () => {
    let answerSlug: (slug: string) => void = () => {}
    const getSlug = vi.fn(() => new Promise<string | null>((resolve) => (answerSlug = resolve)))
    const apiRequests: string[] = []
    const controller = new AbortController()
    const loading = setupMayhem('16.19', {
      getSlug,
      onApiRequest: (url) => apiRequests.push(url)
    }).loadDetails('opgg', { mode: 'aram_mayhem' }, 238, { signal: controller.signal })

    // The slug source has not answered yet; both JSON requests are already out.
    await vi.waitFor(() => expect(apiRequests).toHaveLength(2))
    expect(getSlug).toHaveBeenCalledWith(238, controller.signal)

    answerSlug('zed')
    expect((await loading)?.sections.itemBuilds).toHaveLength(1)
  })

  it('logs a failed augments request instead of dropping it silently', async () => {
    const logger = { warn: vi.fn() }
    const details = await setupMayhem('16.19', { logger, augmentsApiFails: true }).loadDetails(
      'opgg',
      { mode: 'aram_mayhem' },
      238
    )

    expect(details?.sections.itemBuilds).toHaveLength(1)
    expect(logger.warn).toHaveBeenCalledWith(
      'Mayhem augments API failed; continuing with partial data',
      expect.anything()
    )
  })
})
