import type { OpggHttpApiAxiosHelper } from '@shared/http-api-axios-helper/opgg'
import type {
  CounterIntelParams,
  CounterIntelResult,
  MatchupBuildParams
} from '@shared/types/counter-intel'
import type { AxiosInstance } from 'axios'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChampionDataCounterIntel } from './counter-intel'

afterEach(() => {
  vi.useRealTimers()
})

const PARAMS: MatchupBuildParams = {
  myChampionId: 41,
  opponentChampionId: 887,
  position: 'top',
  region: 'kr',
  tier: 'emerald_plus',
  version: '16.17'
}

function response(
  version: string,
  spellPlay = 98,
  starterPlay = 83,
  matchupPlay = 88,
  matchupWin = 42
) {
  return {
    data: {
      data: {
        summary: { id: 41, positions: [] },
        counters: [{ champion_id: 887, play: matchupPlay, win: matchupWin }],
        summoner_spells: [{ ids: [4, 14], play: spellPlay, win: 44, pick_rate: 0.8991 }],
        rune_pages: [],
        runes: [],
        skill_masteries: [],
        starter_items: [{ ids: [1055, 2003], play: starterPlay, win: 37, pick_rate: 0.783 }],
        boots: [],
        core_items: [],
        last_items: []
      },
      meta: { version, cached_at: '2026-08-31 06:16:31' }
    }
  }
}

function genericResponse(version: string) {
  return response(version, 12_000, 11_000)
}

function createLogger() {
  return { info: vi.fn(), warn: vi.fn() }
}

function createSubject(
  getChampion: ReturnType<typeof vi.fn>,
  getChampions: ReturnType<typeof vi.fn> = vi.fn(),
  extra: { logger?: ReturnType<typeof createLogger>; web?: unknown } = {}
) {
  return new ChampionDataCounterIntel({
    logger: (extra.logger ?? createLogger()) as any,
    opggApi: { getChampion, getChampions } as unknown as OpggHttpApiAxiosHelper,
    web: (extra.web ?? {}) as AxiosInstance
  })
}

function counterResponse(version = '16.17') {
  return {
    data: {
      data: {
        // 基准英雄是 Gwen；win=Gwen 胜场，所以候选 Gangplank 胜场必须取 88 - 46。
        summary: { id: 887 },
        counters: [{ champion_id: 41, play: 88, win: 46 }]
      },
      meta: { version }
    }
  }
}

const INTEL_PARAMS: CounterIntelParams = {
  championId: 887,
  position: 'top',
  region: 'kr',
  tier: 'emerald_plus',
  version: '16.17'
}

/** 敌方对位 Gwen(887) 的克制表：两个候选，按场次都在单杀率抓取范围内。 */
function twoCounterResponse() {
  const body = counterResponse()
  body.data.data.counters = [
    { champion_id: 41, play: 88, win: 46 },
    { champion_id: 24, play: 60, win: 33 }
  ]
  return body
}

/** 结构与真实页面一致的最小单杀率页：口径记录、指回本对位的链接、标签所在的一行。 */
function laneKillPage(targetSlug: string, left = '46.18%', right = '53.82%') {
  const element = (props: unknown) => ['$', 'span', null, props]
  return [
    element({
      sub: 'ranked',
      detail: 'counters',
      params: {
        game_region: 'kr',
        game_tier: 'emerald_plus',
        game_patch_version: '16.17',
        game_position: 'top'
      }
    }),
    element({
      href: {
        pathname: `/lol/champions/${targetSlug}/counters/top`,
        query: { region: 'kr', tier: 'emerald_plus', patch: '16.17', target_champion: 'gwen' }
      }
    }),
    [
      '$',
      'div',
      '0',
      {
        children: [
          element({ children: left }),
          element({ children: 'Lane kill rate' }),
          element({ children: right })
        ]
      }
    ]
  ]
    .map((value, index) => `${index}:${JSON.stringify(value)}`)
    .join('\n')
}

/** Data Dragon 两个请求加各对手的网页；page 决定每个对手的网页怎么回。 */
function createWeb(
  page: (targetSlug: string) => Promise<{ data: string }>,
  dataDragon = () => true
) {
  const get = vi.fn(async (url: string, _config?: { signal?: AbortSignal }) => {
    if (url.includes('ddragon')) {
      if (!dataDragon()) throw new Error('timeout of 8000ms exceeded')
      if (url.endsWith('versions.json')) return { data: ['16.17.1'] }
      return {
        data: {
          data: {
            Gwen: { key: '887', name: 'Gwen' },
            Gangplank: { key: '41', name: 'Gangplank' },
            Jax: { key: '24', name: 'Jax' }
          }
        }
      }
    }
    return page(new URL(url).searchParams.get('target_champion')!)
  })
  return { get }
}

describe('ChampionDataCounterIntel.get', () => {
  it('binds the counter table to the requested version and complements the base wins', async () => {
    const getChampion = vi.fn().mockResolvedValue(counterResponse())
    const subject = createSubject(getChampion)

    const result = await subject.get(1, {
      championId: 887,
      position: 'top',
      region: 'kr',
      tier: 'emerald_plus',
      version: '16.17'
    })

    expect(getChampion).toHaveBeenCalledWith('kr', 'ranked', 887, 'top', {
      tier: 'emerald_plus',
      version: '16.17',
      signal: expect.any(AbortSignal)
    })
    expect(result.version).toBe('16.17')
    expect(result.rows).toEqual([
      expect.objectContaining({ championId: 41, games: 88, myWinRate: 42 / 88 })
    ])
  })

  it('keeps counter-table caches separate across patches and lets refresh bypass them', async () => {
    const getChampion = vi
      .fn()
      .mockImplementation((_region, _mode, _champion, _position, options) =>
        Promise.resolve(counterResponse(options.version))
      )
    const subject = createSubject(getChampion)
    const params = {
      championId: 887,
      position: 'top' as const,
      region: 'kr',
      tier: 'emerald_plus'
    }

    await subject.get(1, { ...params, version: '16.17' })
    await subject.get(1, { ...params, version: '16.17' })
    await subject.get(1, { ...params, version: '16.16' })
    await subject.get(1, { ...params, version: '16.17', force: true })

    expect(getChampion).toHaveBeenCalledTimes(3)
  })

  it('fails closed when OP.GG returns a different patch than requested', async () => {
    const subject = createSubject(vi.fn().mockResolvedValue(counterResponse('16.17')))

    await expect(
      subject.get(1, {
        championId: 887,
        position: 'top',
        region: 'kr',
        tier: 'emerald_plus',
        version: '16.16'
      })
    ).rejects.toThrow('克制表补丁不匹配')
  })

  it('has no lane-kill stage to run or to fail when OP.GG lists no opponents for the lane', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // OP.GG 对没有数据的分路回的就是空的 counters（猜错对位时的常见情形）；此时 Data Dragon 不通也无妨。
    const body = counterResponse()
    body.data.data.counters = []
    const logger = createLogger()
    const web = createWeb(
      async (slug) => ({ data: laneKillPage(slug) }),
      () => false
    )
    const getChampion = vi.fn().mockResolvedValue(body)
    const subject = createSubject(getChampion, vi.fn(), { logger, web })

    const result = await subject.get(1, INTEL_PARAMS)

    expect(result).toMatchObject({ rows: [], laneKillAvailable: false })
    expect(web.get).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    // 这是确定的答复，不是没取全：照常保留八分钟。
    vi.setSystemTime(Date.now() + 7 * 60_000)
    expect(await subject.get(1, INTEL_PARAMS)).toBe(result)
    expect(getChampion).toHaveBeenCalledTimes(1)
  })

  it('keeps a table whose lane-kill stage failed for one minute only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let dataDragonUp = false
    const web = createWeb(
      async (slug) => ({ data: laneKillPage(slug) }),
      () => dataDragonUp
    )
    const getChampion = vi.fn().mockImplementation(async () => counterResponse())
    const subject = createSubject(getChampion, vi.fn(), { web })

    const degraded = await subject.get(1, INTEL_PARAMS)
    expect(degraded.laneKillAvailable).toBe(false)

    // 来源随后就恢复了：一分钟内仍是同一份结果，不重复打外网；过后重新取就补上了。
    dataDragonUp = true
    vi.setSystemTime(Date.now() + 59_000)
    expect(await subject.get(1, INTEL_PARAMS)).toBe(degraded)
    expect(getChampion).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + 2_000)
    const recovered = await subject.get(1, INTEL_PARAMS)
    expect(recovered.laneKillAvailable).toBe(true)
    expect(recovered.rows[0].laneKillRate).toBeCloseTo(0.5382)
    expect(getChampion).toHaveBeenCalledTimes(2)
  })

  it('keeps a table with one failed page for one minute too, and a complete one for eight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let jaxPageFails = true
    const web = createWeb(async (slug) => {
      if (slug === 'jax' && jaxPageFails) throw new Error('Request failed with status code 503')
      return { data: laneKillPage(slug) }
    })
    const getChampion = vi.fn().mockImplementation(async () => twoCounterResponse())
    const subject = createSubject(getChampion, vi.fn(), { web })

    const partial = await subject.get(1, INTEL_PARAMS)
    expect(partial.rows.map((row) => row.laneKillRate)).toEqual([expect.any(Number), null])

    jaxPageFails = false
    vi.setSystemTime(Date.now() + 61_000)
    const complete = await subject.get(1, INTEL_PARAMS)
    expect(complete.rows.map((row) => row.laneKillRate)).toEqual([
      expect.any(Number),
      expect.any(Number)
    ])
    expect(getChampion).toHaveBeenCalledTimes(2)

    vi.setSystemTime(Date.now() + 7 * 60_000)
    expect(await subject.get(1, INTEL_PARAMS)).toBe(complete)
    expect(getChampion).toHaveBeenCalledTimes(2)
  })

  it('returns the win rates with the finished lane-kill rows once the 10 second limit passes', async () => {
    vi.useFakeTimers()
    // Jax 的网页一直不回，也不理会取消。
    const web = createWeb((slug) =>
      slug === 'jax'
        ? new Promise<{ data: string }>(() => {})
        : Promise.resolve({ data: laneKillPage(slug) })
    )
    const logger = createLogger()
    const getChampion = vi.fn().mockImplementation(async () => twoCounterResponse())
    const subject = createSubject(getChampion, vi.fn(), { logger, web })

    let result: CounterIntelResult | undefined
    void subject.get(1, INTEL_PARAMS).then((value) => (result = value))
    await vi.advanceTimersByTimeAsync(9_000)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(result?.rows).toEqual([
      expect.objectContaining({
        championId: 41,
        myWinRate: expect.closeTo(42 / 88),
        laneKillRate: expect.closeTo(0.5382)
      }),
      expect.objectContaining({
        championId: 24,
        myWinRate: expect.closeTo(27 / 60),
        laneKillRate: null
      })
    ])
    expect(result?.laneKillAvailable).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('超过 10 秒'))
    // 没取完的请求同时被取消，不留在后台继续占着连接。
    const jaxRequest = web.get.mock.calls.find(([url]) => url.includes('target_champion=jax'))
    expect(jaxRequest?.[1]?.signal?.aborted).toBe(true)
  })
})

describe('ChampionDataCounterIntel.getRolePriors', () => {
  it('passes the patch to OP.GG and keys role-prior caches by patch', async () => {
    const getChampions = vi.fn().mockImplementation((_region, _mode, options) =>
      Promise.resolve({
        data: {
          data: [
            {
              id: 41,
              positions: [
                { name: 'TOP', stats: { play: 90 } },
                { name: 'MID', stats: { play: 10 } }
              ]
            }
          ],
          meta: { version: options.version }
        }
      })
    )
    const subject = createSubject(vi.fn(), getChampions)

    const first = await subject.getRolePriors('kr', 'emerald_plus', '16.17')
    await subject.getRolePriors('kr', 'emerald_plus', '16.17')
    await subject.getRolePriors('kr', 'emerald_plus', '16.16')

    expect(first[41]).toEqual({ top: 0.9, middle: 0.1 })
    expect(getChampions).toHaveBeenNthCalledWith(1, 'kr', 'ranked', {
      tier: 'emerald_plus',
      version: '16.17'
    })
    expect(getChampions).toHaveBeenNthCalledWith(2, 'kr', 'ranked', {
      tier: 'emerald_plus',
      version: '16.16'
    })
    expect(getChampions).toHaveBeenCalledTimes(2)
    getChampions.mockResolvedValueOnce({
      data: {
        data: [{ id: 41, positions: [{ name: 'MID', stats: { play: 100 } }] }],
        meta: { version: '16.17' }
      }
    })
    expect((await subject.getRolePriors('kr', 'emerald_plus', '16.17', true))[41]).toEqual({
      middle: 1
    })
    expect(getChampions).toHaveBeenCalledTimes(3)
  })

  it('rejects a table without any usable position count instead of caching it', async () => {
    const getChampions = vi.fn().mockResolvedValue({
      data: {
        data: [{ id: 41, positions: [{ name: 'TOP', stats: { play: 0 } }] }],
        meta: { version: '16.17' }
      }
    })
    const subject = createSubject(vi.fn(), getChampions)

    await expect(subject.getRolePriors('kr', 'emerald_plus', '16.17')).rejects.toThrow(
      '分路先验为空'
    )
    await expect(subject.getRolePriors('kr', 'emerald_plus', '16.17')).rejects.toThrow(
      '分路先验为空'
    )
    expect(getChampions).toHaveBeenCalledTimes(2)
  })
})

describe('ChampionDataCounterIntel.getChampionSlug', () => {
  it('logs why the slug table could not be read, and stays quiet when the caller cancelled', async () => {
    const logger = createLogger()
    const web = createWeb(
      async () => ({ data: '' }),
      () => false
    )
    const subject = createSubject(vi.fn(), vi.fn(), { logger, web })

    expect(await subject.getChampionSlug(887)).toBeNull()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timeout of 8000ms exceeded'))

    logger.warn.mockClear()
    const controller = new AbortController()
    controller.abort()
    expect(await subject.getChampionSlug(887, controller.signal)).toBeNull()
    expect(web.get).toHaveBeenLastCalledWith(expect.any(String), { signal: controller.signal })
    expect(logger.warn).not.toHaveBeenCalled()
  })
})

describe('ChampionDataCounterIntel.getMatchupBuild', () => {
  it('uses the requested target and keeps the base champion win direction', async () => {
    const getChampion = vi
      .fn()
      .mockResolvedValueOnce(response('16.17'))
      .mockResolvedValueOnce(genericResponse('16.17'))
    const subject = createSubject(getChampion)

    const result = await subject.getMatchupBuild(PARAMS)

    expect(getChampion).toHaveBeenCalledWith('kr', 'ranked', 41, 'top', {
      tier: 'emerald_plus',
      version: '16.17',
      targetChampion: 887
    })
    expect(getChampion).toHaveBeenCalledWith('kr', 'ranked', 41, 'top', {
      tier: 'emerald_plus',
      version: '16.17'
    })
    expect(result.meta).toEqual({ play: 88, win: 42 })
    expect(result.targetVerified).toBe(true)
    expect(result.overlay?.summoner_spells).toEqual([
      { ids: [4, 14], play: 98, win: 44, pick_rate: 0.8991 }
    ])
  })

  it('keys the cache by version and lets a forced refresh bypass it', async () => {
    const getChampion = vi
      .fn()
      .mockImplementation((_region, _mode, _champion, _position, options) =>
        Promise.resolve(
          options.targetChampion ? response(options.version) : genericResponse(options.version)
        )
      )
    const subject = createSubject(getChampion)

    await subject.getMatchupBuild(PARAMS)
    await subject.getMatchupBuild(PARAMS)
    await subject.getMatchupBuild({ ...PARAMS, version: '16.16' })
    await subject.getMatchupBuild({ ...PARAMS, force: true })

    expect(getChampion).toHaveBeenCalledTimes(6)
  })

  it('fails closed on a generic large-sample response and remembers that for one minute only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const getChampion = vi
      .fn()
      .mockImplementation((_region, _mode, _champion, _position, options) =>
        Promise.resolve(
          options.targetChampion ? response('16.17', 12_000, 11_000) : genericResponse('16.17')
        )
      )
    const subject = createSubject(getChampion)

    const first = await subject.getMatchupBuild(PARAMS)
    const second = await subject.getMatchupBuild(PARAMS)

    expect(first).toMatchObject({ overlay: null, targetVerified: false })
    // 一分钟内原样返回，不再打外网。
    expect(second).toBe(first)
    expect(getChampion).toHaveBeenCalledTimes(2)

    // 过后重新取：拒绝不会像通过校验的结果那样保留十分钟。
    vi.setSystemTime(Date.now() + 61_000)
    expect(await subject.getMatchupBuild(PARAMS)).toMatchObject({
      overlay: null,
      targetVerified: false
    })
    expect(getChampion).toHaveBeenCalledTimes(4)
  })

  it('fails closed when OP.GG ignores target_champion and returns the generic build', async () => {
    // 截图级真实形态：meta 与通用构筑样本都约 1600，旧的 4x 阈值会误判为可信。
    const ignoredTarget = response('16.17', 1641, 1600, 1626, 782)
    const getChampion = vi.fn().mockResolvedValue(ignoredTarget)
    const subject = createSubject(getChampion)

    const first = await subject.getMatchupBuild(PARAMS)
    // 强制刷新绕过一分钟的记忆，重新取到的仍然不通过。
    const second = await subject.getMatchupBuild({ ...PARAMS, force: true })

    expect(first).toMatchObject({ overlay: null, targetVerified: false })
    expect(second).toMatchObject({ overlay: null, targetVerified: false })
    expect(getChampion).toHaveBeenCalledTimes(4)
  })

  it('shares one request between identical concurrent calls and logs a rejection once per minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const logger = createLogger()
    const rejections = () =>
      logger.info.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('拒绝未验证对位数据'))
    // 猜错对位时的典型情形：对手不在 counters 里，target 答复与通用答复一样大。
    const getChampion = vi.fn().mockImplementation(async () => {
      const body = response('16.17', 4_000, 3_600)
      body.data.data.counters = [{ champion_id: 266, play: 400, win: 200 }]
      return body
    })
    const subject = createSubject(getChampion, vi.fn(), { logger })

    const [first, second] = await Promise.all([
      subject.getMatchupBuild(PARAMS),
      subject.getMatchupBuild(PARAMS)
    ])
    const third = await subject.getMatchupBuild(PARAMS)

    expect(first).toMatchObject({ overlay: null, targetVerified: false })
    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(getChampion).toHaveBeenCalledTimes(2)
    // 预期内的回退不是告警；日志带上口径和实际估计的场次，而不是 games=0。
    expect(logger.warn).not.toHaveBeenCalled()
    expect(rejections()).toHaveLength(1)
    expect(rejections()[0]).toContain('lane=top region=kr tier=emerald_plus version=16.17')
    expect(rejections()[0]).toContain('estimate=4523 baselineEstimate=4523 listedMin=400')

    // 强制刷新会重新取，但一分钟内不重复记日志；过了一分钟再被拒绝才记第二条。
    await subject.getMatchupBuild({ ...PARAMS, force: true })
    expect(getChampion).toHaveBeenCalledTimes(4)
    expect(rejections()).toHaveLength(1)

    vi.setSystemTime(Date.now() + 61_000)
    await subject.getMatchupBuild(PARAMS)
    expect(getChampion).toHaveBeenCalledTimes(6)
    expect(rejections()).toHaveLength(2)
  })

  describe('opponent missing from the counters list', () => {
    /** 对手(887)不在任何一份 counters 里；target 给出 target 答复两个区块各自的 [场次, 胜场]。 */
    function unlistedOpponent(
      baselineCounters: { champion_id: number; play: number; win: number }[],
      target: { spells: readonly [number, number]; starters: readonly [number, number] }
    ) {
      return vi.fn().mockImplementation((_region, _mode, _champion, _position, options) => {
        const body = options.targetChampion ? response('16.17') : genericResponse('16.17')
        body.data.data.counters = baselineCounters
        if (options.targetChampion) {
          const [spellPlay, spellWin] = target.spells
          const [starterPlay, starterWin] = target.starters
          body.data.data.summoner_spells = [
            { ids: [4, 14], play: spellPlay, win: spellWin, pick_rate: 0.8462 }
          ]
          body.data.data.starter_items = [
            { ids: [1055, 2003], play: starterPlay, win: starterWin, pick_rate: 0.9231 }
          ]
        }
        return Promise.resolve(body)
      })
    }
    const listed = [
      { champion_id: 266, play: 900, win: 450 },
      { champion_id: 24, play: 40, win: 19 }
    ]
    const rare = { spells: [11, 5], starters: [12, 6] } as const

    it('verifies a rare matchup that is smaller than every listed opponent', async () => {
      const subject = createSubject(unlistedOpponent(listed, rare))

      const result = await subject.getMatchupBuild(PARAMS)

      expect(result).toMatchObject({ targetVerified: true, meta: { play: 11, win: 5 } })
      expect(result.overlay?.summoner_spells).toHaveLength(1)
    })

    it('does not verify the general build from a smaller snapshot', async () => {
      // target 被忽略，回的是较小旧快照里的通用构筑（约 5400 场，对通用约 1.3 万场）：
      // 各区母体彼此对齐、也比通用小一半以上，但一个没进榜的对手不可能比榜上最少的 40 场还多。
      const subject = createSubject(
        unlistedOpponent(listed, { spells: [4_600, 2_300], starters: [5_000, 2_500] })
      )

      const result = await subject.getMatchupBuild(PARAMS)

      expect(result).toMatchObject({ overlay: null, targetVerified: false, meta: null })
    })

    it('does not verify anything when the baseline has no counters list to bound the sample', async () => {
      const subject = createSubject(unlistedOpponent([], rare))

      const result = await subject.getMatchupBuild(PARAMS)

      expect(result).toMatchObject({ overlay: null, targetVerified: false, meta: null })
    })
  })

  it('fails closed when target and baseline counter anchors drift beyond the same-snapshot limit', async () => {
    const target = response('16.17')
    const baseline = genericResponse('16.17')
    baseline.data.data.counters[0] = { champion_id: 887, play: 100, win: 48 }
    const getChampion = vi.fn().mockResolvedValueOnce(target).mockResolvedValueOnce(baseline)
    const subject = createSubject(getChampion)

    const result = await subject.getMatchupBuild(PARAMS)

    expect(result).toMatchObject({ overlay: null, targetVerified: false })
  })

  it('rejects target and baseline responses from different patches even in latest mode', async () => {
    const getChampion = vi
      .fn()
      .mockResolvedValueOnce(response('16.17'))
      .mockResolvedValueOnce(genericResponse('16.16'))
    const subject = createSubject(getChampion)

    await expect(subject.getMatchupBuild({ ...PARAMS, version: null })).rejects.toThrow(
      '对位与基线补丁不一致'
    )
  })
})
