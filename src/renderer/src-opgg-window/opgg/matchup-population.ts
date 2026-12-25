/**
 * [lolps] 对位数据所属人群的写法。所选人群的对位数据不够（样本不足，或六项不全）时，主进程会
 * 改用别的人群（主进程 matchup-population.ts：所选人群的上个补丁，再是全球同段位的上个补丁），
 * 窗口凡是展示这种数据的地方都用这里的写法标出来。
 */

type Translate = (key: string, options?: Record<string, unknown>) => string

export interface MatchupPopulationLike {
  region: string
  tier: string | number
  version?: string | null
}

/** 一小段里的空格换成不换行空格：整段要么都在这一行，要么整段换到下一行，不会从中间断开。 */
const keepTogether = (text: string) => text.replace(/ /g, '\u00A0')

/**
 * 「全球 · 翡翠 +」，与窗口顶部筛选框里的叫法一致；筛选框里没有的代号原样显示。
 * 给了所选补丁、而这份数据在别的补丁上时带上补丁：「全球 · 翡翠 + · 16.23 版本」。
 *
 * 大区、段位、补丁三段各自不可拆（keepTogether），段与段之间的「 · 」处可以换行：窄的地方会换行，
 * 不会把「16.23 版本」从中间截断。
 */
export function formatMatchupPopulation(
  t: Translate,
  population: MatchupPopulationLike,
  selectedVersion?: string | null
): string {
  const region = keepTogether(
    t(`opgg.filters.regions.${population.region}`, { defaultValue: population.region })
  )
  const tier = keepTogether(
    t(`opgg.filters.tiers.${population.tier}`, { defaultValue: String(population.tier) })
  )
  const version = population.version
  return version && selectedVersion !== undefined && version !== selectedVersion
    ? t('opgg.matchup.populationOnPatch', {
        region,
        tier,
        patch: keepTogether(t('opgg.matchup.patch', { patch: version }))
      })
    : t('opgg.matchup.population', { region, tier })
}
