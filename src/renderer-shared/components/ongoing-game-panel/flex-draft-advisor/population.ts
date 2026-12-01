/**
 * [lolps] 选人助手用哪一组公开统计：按本人所在的大区和段位来取。
 *
 * 实测（OP.GG 排位，16.23）同一条路在不同人群里常见的英雄差别很大：北美黄金及以下和韩服翡翠以上
 * 的登场分布有三到四成对不上，同一个英雄的胜率最多差九个点。所以「这一路常遇到谁、谁强」要看
 * 跟本人对局最接近的人群：本人的大区 + 本人的段位。
 *
 * 英雄对英雄的对位胜率需要的样本大得多（一组对位几百上千场才稳），所以对位表不按单个段位取，
 * 而是取全球范围里「中位数正好落在本人段位」的最宽一档，样本多几倍到十几倍。
 *
 * 这里只把大区和段位换成来源认的代号，不发出任何请求；请求里也只有大区、段位档、版本、位置和
 * 英雄编号，没有任何人的身份。
 */
import type { RankedStats } from '@shared/types/league-client/ranked'

/** One rank for the lanes' picture; everything from Master up is one group (tiny above it). */
export type DraftTier =
  'iron' | 'bronze' | 'silver' | 'gold' | 'platinum' | 'emerald' | 'diamond' | 'master_plus' | 'all'

/** A rank range for matchup tables: the widest one whose median rank is the player's own. */
export type DraftBracket =
  'ibsg' | 'all' | 'gold_plus' | 'emerald_plus' | 'diamond_plus' | 'master_plus'

export interface DraftPopulation {
  /** The player's own server as the source names it; 'global' when it has no such server. */
  region: string
  tier: DraftTier
  bracket: DraftBracket
  /** The client's own name of the rank (GOLD, …); null when the player has none. */
  rank: string | null
}

/** Client region / platform ids → the source's region names. Anything else reads worldwide. */
const REGIONS: Record<string, string> = {
  NA: 'na',
  NA1: 'na',
  EUW: 'euw',
  EUW1: 'euw',
  EUNE: 'eune',
  EUN1: 'eune',
  KR: 'kr',
  BR: 'br',
  BR1: 'br',
  JP: 'jp',
  JP1: 'jp',
  LA1: 'lan',
  LAN: 'lan',
  LA2: 'las',
  LAS: 'las',
  OC1: 'oce',
  OCE: 'oce',
  TR: 'tr',
  TR1: 'tr',
  RU: 'ru',
  PH: 'ph',
  PH2: 'ph',
  SG: 'sg',
  SG2: 'sg',
  TH: 'th',
  TH2: 'th',
  TW: 'tw',
  TW2: 'tw',
  VN: 'vn',
  VN2: 'vn',
  ME: 'me',
  ME1: 'me'
}

/**
 * Measured on the source (worldwide, ranked, 16.23), games per lane by rank: Iron 0.5M,
 * Bronze 1.9M, Silver 2.8M, Gold 3.6M, Platinum 3.5M, Emerald 2.6M, Diamond 1.1M, Master+ 0.8M.
 * Half of all games are at or below Gold, so "all ranks" is centred on Gold; "Gold and below" on
 * Silver; "Gold and above" on Platinum; and so on.
 */
const RANKS: Record<string, { tier: DraftTier; bracket: DraftBracket }> = {
  IRON: { tier: 'iron', bracket: 'ibsg' },
  BRONZE: { tier: 'bronze', bracket: 'ibsg' },
  SILVER: { tier: 'silver', bracket: 'ibsg' },
  GOLD: { tier: 'gold', bracket: 'all' },
  PLATINUM: { tier: 'platinum', bracket: 'gold_plus' },
  EMERALD: { tier: 'emerald', bracket: 'emerald_plus' },
  DIAMOND: { tier: 'diamond', bracket: 'diamond_plus' },
  MASTER: { tier: 'master_plus', bracket: 'master_plus' },
  GRANDMASTER: { tier: 'master_plus', bracket: 'master_plus' },
  CHALLENGER: { tier: 'master_plus', bracket: 'master_plus' }
}

export function draftRegion(region?: string | null, platformId?: string | null) {
  return (
    REGIONS[(platformId ?? '').trim().toUpperCase()] ??
    REGIONS[(region ?? '').trim().toUpperCase()] ??
    'global'
  )
}

/**
 * The rank that describes the games being played: the queue's own rank first, then the other
 * ranked queue, then where last season ended. No rank at all reads every rank together.
 */
export function draftRank(stats: RankedStats | null | undefined, queueId: number): string | null {
  const solo = stats?.queueMap?.RANKED_SOLO_5x5
  const flex = stats?.queueMap?.RANKED_FLEX_SR
  const [first, second] = queueId === 440 ? [flex, solo] : [solo, flex]
  const candidates = [
    first?.tier,
    second?.tier,
    first?.previousSeasonEndTier,
    second?.previousSeasonEndTier,
    stats?.highestPreviousSeasonEndTier
  ]
  for (const candidate of candidates) {
    const rank = (candidate ?? '').trim().toUpperCase()
    if (Object.hasOwn(RANKS, rank)) return rank
  }
  return null
}

export function draftPopulation(
  auth: { region?: string | null; rsoPlatformId?: string | null } | null | undefined,
  stats: RankedStats | null | undefined,
  queueId: number
): DraftPopulation {
  const rank = draftRank(stats, queueId)
  return {
    region: draftRegion(auth?.region, auth?.rsoPlatformId),
    ...(rank ? RANKS[rank] : { tier: 'all' as const, bracket: 'all' as const }),
    rank
  }
}
