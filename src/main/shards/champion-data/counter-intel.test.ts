import type { OpggHttpApiAxiosHelper } from '@shared/http-api-axios-helper/opgg'
import type {
  CounterIntelParams,
  CounterIntelResult,
  MatchupBuildParams,
  MatchupBuildResult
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
    expect(result.patchComparison).toBeUndefined()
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

describe('ChampionDataCounterIntel.getMatchupBuild, widening the population', () => {
  /**
   * How one population answers for this matchup: no verifiable sample, two verified sections, all
   * six sections the client needs (from 88 games, or from this many), or a failed request.
   */
  type Answer = 'refused' | 'partial' | 'complete' | { completeWithGames: number } | Error

  const SELECTED = 'kr/emerald_plus/16.17'
  /** The first rung: the selected region and rank on the previous patch. */
  const OWN_PREVIOUS = 'kr/emerald_plus/16.16'
  /** The second rung: the same rank worldwide on the previous patch. */
  const WORLDWIDE_PREVIOUS = 'global/emerald_plus/16.16'
  const WIDE: MatchupBuildParams = { ...PARAMS, widen: true }
  const SIX_SECTIONS = [
    'summoner_spells',
    'runes',
    'starter_items',
    'boots',
    'core_items',
    'last_items'
  ]

  /**
   * Every section describes the same `games` games of a matchup the counters list has with
   * `matchupGames` games; `spells` tells populations apart.
   */
  function completeBody(
    version: string,
    games: number,
    spells: [number, number],
    matchupGames = 88
  ) {
    const row = (ids: number[]) => ({ ids, play: games, win: Math.round(games / 2), pick_rate: 1 })
    const body = response(version, 98, 83, matchupGames, Math.round(matchupGames * 0.48))
    Object.assign(body.data.data, {
      summoner_spells: [row(spells)],
      rune_pages: [
        {
          ...row([]),
          id: 8010,
          builds: [
            {
              ...row([]),
              id: 8010,
              primary_page_id: 8000,
              primary_rune_ids: [8010, 9111, 9104, 8299],
              secondary_page_id: 8400,
              secondary_rune_ids: [8444, 8451],
              stat_mod_ids: [5005, 5008, 5011]
            }
          ]
        }
      ],
      starter_items: [row([1055, 2003])],
      boots: [row([3047])],
      core_items: [row([3078, 3053, 3071])],
      last_items: [row([3026])]
    })
    return body
  }

  function createWorld(
    answers: Record<string, Answer>,
    versions: string[] | Error = ['16.17', '16.16']
  ) {
    const getChampion = vi.fn(
      async (
        region: string,
        _mode: string,
        _champion: number,
        _position: string,
        options: { tier?: string; version?: string; targetChampion?: number }
      ) => {
        const answer = answers[`${region}/${options.tier}/${options.version ?? 'latest'}`]
        if (answer === undefined) {
          throw new Error(`Unexpected population ${region}/${options.tier}/${options.version}`)
        }
        if (answer instanceof Error) throw answer
        const version = options.version ?? '16.17'
        if (answer === 'complete') {
          return options.targetChampion
            ? completeBody(version, 90, region === 'global' ? [4, 14] : [4, 12])
            : completeBody(version, 12_000, [4, 14])
        }
        if (typeof answer === 'object') {
          const games = answer.completeWithGames
          return options.targetChampion
            ? completeBody(version, games, [4, 14], games)
            : completeBody(version, 12_000, [4, 14], games)
        }
        if (answer === 'partial') {
          return options.targetChampion ? response(version) : genericResponse(version)
        }
        // The source ignored the target: both answers are the general build.
        return response(version, 12_000, 11_000)
      }
    )
    const getVersions = vi.fn(async (_region: string, _mode: string) => {
      if (versions instanceof Error) throw versions
      return { data: { data: versions } }
    })
    const logger = createLogger()
    const subject = new ChampionDataCounterIntel({
      logger: logger as any,
      opggApi: { getChampion, getVersions } as unknown as OpggHttpApiAxiosHelper,
      web: {} as AxiosInstance
    })
    /** The populations asked about so far, in order (each costs a target and a baseline request). */
    const asked = () =>
      getChampion.mock.calls
        .filter(([, , , , options]) => options.targetChampion)
        .map(
          ([region, , , , options]) => `${region}/${options.tier}/${options.version ?? 'latest'}`
        )
    return { subject, getChampion, getVersions, logger, asked }
  }

  it('asks nothing more when the selected population has a complete build', async () => {
    const world = createWorld({ [SELECTED]: 'complete' })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(result).toMatchObject({ targetVerified: true, region: 'kr', tier: 'emerald_plus' })
    expect(result.parsedSections).toEqual(SIX_SECTIONS)
    expect(result.population).toBeUndefined()
    expect(result.widenedBecause).toBeUndefined()
    expect(world.getChampion).toHaveBeenCalledTimes(2)
    expect(world.getVersions).not.toHaveBeenCalled()
  })

  it('uses a complete build of the selected population as it is, however few games it has', async () => {
    // The thirty-game floor is for other populations; the selected one answers by the usual checks.
    const world = createWorld({ [SELECTED]: { completeWithGames: 12 } })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(result).toMatchObject({ targetVerified: true, meta: { play: 12 } })
    expect(result.population).toBeUndefined()
    expect(world.asked()).toEqual([SELECTED])
  })

  it('looks for a complete build when the selected population has a verified part of one only', async () => {
    // Two verified sections: shown, but the automatic loadout would write the general build.
    const world = createWorld({ [SELECTED]: 'partial', [OWN_PREVIOUS]: 'complete' })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS])
    // One look at the selected region's patch list, and four champion requests in all.
    expect(world.getVersions).toHaveBeenCalledTimes(1)
    expect(world.getVersions).toHaveBeenCalledWith('kr', 'ranked')
    expect(world.getChampion).toHaveBeenCalledTimes(4)
    // The identity is still the request's; the population is the one the numbers belong to.
    expect(result).toMatchObject({
      targetVerified: true,
      region: 'kr',
      tier: 'emerald_plus',
      version: '16.17',
      sourceVersion: '16.16',
      population: { region: 'kr', tier: 'emerald_plus', version: '16.16' },
      widenedBecause: 'incomplete'
    })
    expect(result.parsedSections).toEqual(SIX_SECTIONS)
    expect(world.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('改用 region=kr tier=emerald_plus version=16.16')
    )
  })

  it('keeps the selected population’s own part of a build when no rung has a usable one', async () => {
    const world = createWorld({
      [SELECTED]: 'partial',
      [OWN_PREVIOUS]: 'partial',
      [WORLDWIDE_PREVIOUS]: { completeWithGames: 12 }
    })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS, WORLDWIDE_PREVIOUS])
    // Exactly what a caller that does not widen gets: the same object, its own sections.
    expect(result).toBe(await world.subject.getMatchupBuild(PARAMS))
    expect(result).toMatchObject({ targetVerified: true, sourceVersion: '16.17' })
    expect(result.parsedSections).toEqual(['summoner_spells', 'starter_items'])
    expect(result.population).toBeUndefined()
    expect(result.widenedBecause).toBeUndefined()
  })

  it.each(['refused', 'partial'] as const)(
    'answers for the selected population only unless the caller asked to widen (%s)',
    async (own) => {
      // The AI coach asks without widening, for the population it names in its material.
      const world = createWorld({
        [SELECTED]: own,
        [OWN_PREVIOUS]: 'complete',
        [WORLDWIDE_PREVIOUS]: 'complete'
      })

      const result = await world.subject.getMatchupBuild(PARAMS)

      expect(result.targetVerified).toBe(own === 'partial')
      expect(result.population).toBeUndefined()
      expect(result.widenedBecause).toBeUndefined()
      expect(world.asked()).toEqual([SELECTED])
      expect(world.getChampion).toHaveBeenCalledTimes(2)
      expect(world.getVersions).not.toHaveBeenCalled()
    }
  )

  it('uses the selected region and rank on the previous patch for a refused matchup too', async () => {
    const world = createWorld({ [SELECTED]: 'refused', [OWN_PREVIOUS]: 'complete' })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS])
    expect(result).toMatchObject({
      targetVerified: true,
      version: '16.17',
      sourceVersion: '16.16',
      population: { region: 'kr', tier: 'emerald_plus', version: '16.16' },
      widenedBecause: 'refused'
    })
    expect(result.parsedSections).toEqual(SIX_SECTIONS)
  })

  it('goes on to the same rank worldwide when the selected population’s previous patch is thin', async () => {
    const world = createWorld({
      [SELECTED]: 'refused',
      [OWN_PREVIOUS]: { completeWithGames: 12 },
      [WORLDWIDE_PREVIOUS]: { completeWithGames: 64 }
    })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS, WORLDWIDE_PREVIOUS])
    // Each region's own patch list is read once.
    expect(world.getVersions.mock.calls.map(([region]) => region)).toEqual(['kr', 'global'])
    expect(result).toMatchObject({
      targetVerified: true,
      sourceVersion: '16.16',
      meta: { play: 64 },
      population: { region: 'global', tier: 'emerald_plus', version: '16.16' },
      widenedBecause: 'refused'
    })
    expect(world.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('改用 region=global tier=emerald_plus version=16.16')
    )
  })

  it('has one rung only when the selected region is already worldwide', async () => {
    const world = createWorld({
      'global/emerald_plus/16.17': 'partial',
      [WORLDWIDE_PREVIOUS]: 'complete'
    })

    const result = await world.subject.getMatchupBuild({ ...WIDE, region: 'global' })

    expect(world.asked()).toEqual(['global/emerald_plus/16.17', WORLDWIDE_PREVIOUS])
    expect(world.getVersions).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      region: 'global',
      population: { region: 'global', tier: 'emerald_plus', version: '16.16' },
      widenedBecause: 'incomplete'
    })
  })

  it('never replaces the general page with a part of a build from another population', async () => {
    // On both rungs the matchup verifies with two sections only. Showing that would empty the
    // other sections on screen while the general build is what gets written: the answer stays the
    // selected population's own refusal.
    const world = createWorld({
      [SELECTED]: 'refused',
      [OWN_PREVIOUS]: 'partial',
      [WORLDWIDE_PREVIOUS]: 'partial'
    })

    const result = await world.subject.getMatchupBuild(WIDE)

    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS, WORLDWIDE_PREVIOUS])
    expect(result).toMatchObject({ targetVerified: false, overlay: null, region: 'kr' })
    expect(result.population).toBeUndefined()
    expect(result).toBe(await world.subject.getMatchupBuild(PARAMS))
  })

  it.each([
    [29, false],
    [30, true]
  ])(
    'needs at least thirty games behind a complete build of another population (%i games)',
    async (games, used) => {
      const world = createWorld({
        [SELECTED]: 'refused',
        [OWN_PREVIOUS]: { completeWithGames: games },
        [WORLDWIDE_PREVIOUS]: 'refused'
      })

      const result = await world.subject.getMatchupBuild(WIDE)

      expect(result.targetVerified).toBe(used)
      expect(result.population).toEqual(
        used ? { region: 'kr', tier: 'emerald_plus', version: '16.16' } : undefined
      )
      expect(result.meta?.play).toBe(used ? games : 88)
      // Too few games on the first rung: the second is still asked.
      expect(world.asked()).toEqual(
        used ? [SELECTED, OWN_PREVIOUS] : [SELECTED, OWN_PREVIOUS, WORLDWIDE_PREVIOUS]
      )
    }
  )

  it('takes every section and the win record from the one population it uses', async () => {
    // The selected population has two verified sections and its own win record (61 of 88); the
    // answer from the previous patch must not carry any of that.
    const world = createWorld({ [SELECTED]: 'partial', [OWN_PREVIOUS]: 'complete' })
    world.getChampion.mockImplementationOnce(async () => response('16.17', 98, 83, 88, 61))

    const own = await world.subject.getMatchupBuild(PARAMS)
    expect(own).toMatchObject({ targetVerified: true, meta: { play: 88, win: 61 } })
    const result = await world.subject.getMatchupBuild(WIDE)

    expect(result.population).toEqual({ region: 'kr', tier: 'emerald_plus', version: '16.16' })
    expect(result.meta).toEqual({ play: 88, win: 42 })
    expect(result.patchComparison).toEqual({
      version: '16.17',
      same: ['starter_items'],
      changed: [{ section: 'summoner_spells', ids: [4, 14], pickRate: 0.8991 }]
    })
    const overlay = result.overlay as Record<string, { ids?: number[]; play: number }[]>
    // The previous patch's own spells (4, 12), not the two the selected patch had verified (4, 14).
    expect(overlay.summoner_spells).toEqual([{ ids: [4, 12], play: 90, win: 45, pick_rate: 1 }])
    for (const section of result.parsedSections) {
      expect(overlay[section].every((row) => row.play === 90)).toBe(true)
    }
    // And the selected population's own answer is still its own.
    expect(await world.subject.getMatchupBuild(PARAMS)).toBe(own)
  })

  it('keeps the refusal when no population verifies, and does not ask again for a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const world = createWorld({
      [SELECTED]: 'refused',
      [OWN_PREVIOUS]: 'refused',
      [WORLDWIDE_PREVIOUS]: 'refused'
    })

    const first = await world.subject.getMatchupBuild(WIDE)
    expect(first).toMatchObject({ targetVerified: false, overlay: null, region: 'kr' })
    expect(first.population).toBeUndefined()
    // The cap for one matchup: the selected population and two rungs, two requests each, and one
    // look at the patch list of each of the two regions. Eight requests.
    expect(world.getChampion).toHaveBeenCalledTimes(6)
    expect(world.getVersions).toHaveBeenCalledTimes(2)

    vi.setSystemTime(Date.now() + 30_000)
    expect(await world.subject.getMatchupBuild(WIDE)).toBe(first)
    expect(world.getChampion).toHaveBeenCalledTimes(6)

    // Refusals are forgotten after a minute: everything is asked again, the patch lists are not.
    vi.setSystemTime(Date.now() + 31_000)
    expect(await world.subject.getMatchupBuild(WIDE)).toMatchObject({ targetVerified: false })
    expect(world.getChampion).toHaveBeenCalledTimes(12)
    expect(world.getVersions).toHaveBeenCalledTimes(2)
  })

  it('keeps a usable build for ten minutes while checking the selected population again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const answers: Record<string, Answer> = { [SELECTED]: 'refused', [OWN_PREVIOUS]: 'complete' }
    const world = createWorld(answers)

    const first = await world.subject.getMatchupBuild(WIDE)
    expect(first).toMatchObject({ population: { version: '16.16' }, widenedBecause: 'refused' })
    expect(first.patchComparison).toBeUndefined()
    expect(world.getChampion).toHaveBeenCalledTimes(4)

    // The refusal of the selected population has expired: it alone is asked again. It now has a
    // verified part of a build; the build found before still stands, for the reason of the day.
    answers[SELECTED] = 'partial'
    vi.setSystemTime(Date.now() + 5 * 60_000)
    expect(await world.subject.getMatchupBuild(WIDE)).toMatchObject({
      population: { region: 'kr', tier: 'emerald_plus', version: '16.16' },
      widenedBecause: 'incomplete',
      patchComparison: {
        version: '16.17',
        same: ['starter_items'],
        changed: [{ section: 'summoner_spells', ids: [4, 14], pickRate: 0.8991 }]
      }
    })
    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS, SELECTED])

    // Once the selected population has a complete build it is used, whatever was found before.
    answers[SELECTED] = 'complete'
    vi.setSystemTime(Date.now() + 11 * 60_000)
    const own = await world.subject.getMatchupBuild(WIDE)
    expect(own).toMatchObject({ targetVerified: true, region: 'kr', sourceVersion: '16.17' })
    expect(own.population).toBeUndefined()
    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS, SELECTED, SELECTED])
  })

  it('stops at a failed request: no further rung, no retry within the minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const world = createWorld({
      [SELECTED]: 'partial',
      [OWN_PREVIOUS]: new Error('timeout of 8000ms exceeded'),
      [WORLDWIDE_PREVIOUS]: 'complete'
    })

    const first = await world.subject.getMatchupBuild(WIDE)

    // What the selected population has is the answer; the worldwide rung is not tried.
    expect(first).toMatchObject({ targetVerified: true, sourceVersion: '16.17' })
    expect(first.population).toBeUndefined()
    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS])
    expect(world.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('timeout of 8000ms exceeded')
    )

    expect(await world.subject.getMatchupBuild(WIDE)).toBe(first)
    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS])
    expect(world.logger.warn).toHaveBeenCalledTimes(1)
  })

  it('stops waiting after six seconds with the selected answer, and keeps the late one for later', async () => {
    vi.useFakeTimers()
    const world = createWorld({
      [SELECTED]: 'partial',
      [OWN_PREVIOUS]: { completeWithGames: 12 },
      [WORLDWIDE_PREVIOUS]: 'complete'
    })
    // The worldwide answer is very slow.
    const answer = world.getChampion.getMockImplementation()!
    world.getChampion.mockImplementation(async (region, mode, champion, position, options) => {
      if (region === 'global') await new Promise((resolve) => setTimeout(resolve, 20_000))
      return answer(region, mode, champion, position, options)
    })

    let result: MatchupBuildResult | undefined
    void world.subject.getMatchupBuild(WIDE).then((value) => (result = value))
    await vi.advanceTimersByTimeAsync(5_900)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    // The automatic loadout is waiting for this answer: it gets the selected population's own
    // (its two sections; the general build is written), not the thin build of the first rung.
    expect(result).toMatchObject({ targetVerified: true, sourceVersion: '16.17' })
    expect(result!.parsedSections).toEqual(['summoner_spells', 'starter_items'])
    expect(result!.population).toBeUndefined()
    expect(world.logger.warn).toHaveBeenCalledWith(expect.stringContaining('超过 6 秒未答复'))

    // The slow answer still arrives and is remembered: a minute later it is there without
    // another request to that population.
    await vi.advanceTimersByTimeAsync(61_000)
    const later = await world.subject.getMatchupBuild(WIDE)
    expect(later.population).toEqual({ region: 'global', tier: 'emerald_plus', version: '16.16' })
    expect(world.asked().filter((population) => population === WORLDWIDE_PREVIOUS)).toHaveLength(1)
  })

  it('keeps the selected answer when the patch list cannot be read', async () => {
    const world = createWorld(
      { [SELECTED]: 'refused', [OWN_PREVIOUS]: 'complete', [WORLDWIDE_PREVIOUS]: 'complete' },
      new Error('Network Error')
    )

    const result = await world.subject.getMatchupBuild(WIDE)

    // Without knowing the previous patch nothing can be asked, and nothing is guessed.
    expect(world.asked()).toEqual([SELECTED])
    expect(world.getVersions).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ targetVerified: false, overlay: null })
    expect(result.population).toBeUndefined()
  })

  it('does not reach into the previous season, and has no rung for the oldest patch', async () => {
    const newSeason = createWorld({ 'kr/emerald_plus/17.1': 'refused' }, ['17.1', '16.24'])
    await newSeason.subject.getMatchupBuild({ ...WIDE, version: '17.1' })
    expect(newSeason.asked()).toEqual(['kr/emerald_plus/17.1'])

    const oldest = createWorld({ 'kr/emerald_plus/16.16': 'partial' })
    const result = await oldest.subject.getMatchupBuild({ ...WIDE, version: '16.16' })
    expect(oldest.asked()).toEqual(['kr/emerald_plus/16.16'])
    expect(result).toMatchObject({ targetVerified: true, sourceVersion: '16.16' })
    expect(result.population).toBeUndefined()
  })

  it('puts the rungs on the patch the selected population answered with when none was requested', async () => {
    const world = createWorld({ 'kr/emerald_plus/latest': 'partial', [OWN_PREVIOUS]: 'complete' })

    const result = await world.subject.getMatchupBuild({ ...WIDE, version: null })

    expect(world.asked()).toEqual(['kr/emerald_plus/latest', OWN_PREVIOUS])
    expect(result).toMatchObject({
      version: null,
      sourceVersion: '16.16',
      population: { region: 'kr', tier: 'emerald_plus', version: '16.16' }
    })
  })

  it('drops the old fallback and refreshes the version list when latest rolls over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const latest = { ...WIDE, version: null }
    const world = createWorld({
      'kr/emerald_plus/latest': 'refused',
      [OWN_PREVIOUS]: 'complete',
      [SELECTED]: 'complete'
    })
    expect((await world.subject.getMatchupBuild(latest)).sourceVersion).toBe('16.16')
    // The selected sample expires before its ten-minute fallback. OP.GG now answers on 16.18.
    vi.setSystemTime(Date.now() + 61_000)
    world.getChampion
      .mockResolvedValueOnce(response('16.18'))
      .mockResolvedValueOnce(genericResponse('16.18'))
    world.getVersions.mockResolvedValueOnce({ data: { data: ['16.18', '16.17'] } })
    const updated = await world.subject.getMatchupBuild(latest)
    expect(updated).toMatchObject({
      version: null,
      sourceVersion: '16.17',
      population: { version: '16.17' },
      patchComparison: { version: '16.18' }
    })
    expect(world.getVersions).toHaveBeenCalledTimes(2)
    expect(world.asked()).toEqual([
      'kr/emerald_plus/latest',
      OWN_PREVIOUS,
      'kr/emerald_plus/latest',
      SELECTED
    ])
  })

  it('recovers in a minute if the version list trails the already available patch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const versions = ['16.16', '16.15']
    const world = createWorld({ [SELECTED]: 'partial', [OWN_PREVIOUS]: 'complete' }, versions)
    const own = await world.subject.getMatchupBuild(WIDE)
    expect(own.population).toBeUndefined()
    versions.unshift('16.17')
    vi.setSystemTime(Date.now() + 61_000)
    const refreshed = await world.subject.getMatchupBuild(WIDE)
    expect(refreshed.population?.version).toBe('16.16')
    expect(world.asked()).toEqual([SELECTED, OWN_PREVIOUS])
  })

  it('shares the requests of identical concurrent calls and lets a forced refresh ask again', async () => {
    const world = createWorld({ [SELECTED]: 'partial', [OWN_PREVIOUS]: 'complete' })

    const [first, second] = await Promise.all([
      world.subject.getMatchupBuild(WIDE),
      world.subject.getMatchupBuild(WIDE)
    ])
    expect(second).toBe(first)
    expect(world.getChampion).toHaveBeenCalledTimes(4)
    // Answered from what is remembered, as often as it is asked.
    expect(await world.subject.getMatchupBuild(WIDE)).toBe(first)
    expect(world.getChampion).toHaveBeenCalledTimes(4)

    const refreshed = await world.subject.getMatchupBuild({ ...WIDE, force: true })
    expect(refreshed.population).toEqual({ region: 'kr', tier: 'emerald_plus', version: '16.16' })
    expect(world.getChampion).toHaveBeenCalledTimes(8)
    // The patch list is not part of a refresh.
    expect(world.getVersions).toHaveBeenCalledTimes(1)
  })

  it('leaves each population’s own answer unlabelled for callers that ask for it directly', async () => {
    const world = createWorld({ [SELECTED]: 'partial', [OWN_PREVIOUS]: 'complete' })
    await world.subject.getMatchupBuild(WIDE)

    // The coach asks for its own populations without widening; both answers are remembered.
    const selected = await world.subject.getMatchupBuild(PARAMS)
    const previous = await world.subject.getMatchupBuild({ ...PARAMS, version: '16.16' })

    expect(selected).toMatchObject({ version: '16.17', targetVerified: true })
    expect(selected.parsedSections).toEqual(['summoner_spells', 'starter_items'])
    expect(previous).toMatchObject({ version: '16.16', targetVerified: true })
    expect(previous.parsedSections).toEqual(SIX_SECTIONS)
    for (const own of [selected, previous]) {
      expect(own.population).toBeUndefined()
      expect(own.widenedBecause).toBeUndefined()
    }
    expect(world.getChampion).toHaveBeenCalledTimes(4)
  })
})
