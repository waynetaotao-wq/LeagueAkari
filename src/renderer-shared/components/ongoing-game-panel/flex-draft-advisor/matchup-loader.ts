import type { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import type { OpggBracket, OpggPopulation } from '@renderer-shared/utils/opgg-population'
import type {
  ChampionDataDetails,
  ChampionDataOverview,
  ChampionDataQuery
} from '@shared/data-adapter/champion-data'

import type { DraftMeta, LaneChampion } from './blind-model'
import { DRAFT_ROLES, type DraftRole, type MatchupSample } from './model'

type DataSource = Pick<ChampionDataRenderer, 'loadPatches' | 'loadDetails' | 'loadOverview'>
export interface DraftMatchups {
  patch: string | null
  /** The patch before it, when thin tables of the newest patch were filled in from it. */
  pooledPatch: string | null
  /** The rank range the tables were read for (always worldwide). */
  bracket: OpggBracket | null
  samples: Record<number, MatchupSample[]>
  failed: number[]
}

const QUERY = { source: 'opgg', mode: 'ranked' } satisfies ChampionDataQuery
/**
 * [lolps] Matchup tables are read worldwide: a single pair of champions needs hundreds of games
 * to mean anything, and one server alone seldom has them. See opgg-population.
 */
const MATCHUP_REGION = 'global'
/**
 * [lolps] The lanes' picture is taken from the player's own server when it has at least this many
 * games in its thinnest lane; below that the pick and win rates of single champions get too
 * noisy, and the same rank worldwide is read instead.
 */
const META_MIN_GAMES = 100_000
const CACHE_TTL = 5 * 60_000
/** A matchup needs this many games to count (the same threshold the ranking uses). */
const USABLE_GAMES = 50
/**
 * A table is thin when less than this share of its games is in matchups that can be used. That
 * is the normal state for the first days of a patch and for seldom played champions.
 */
const THIN_TABLE_SHARE = 0.95
/** The older patch is corrected for the champion's own win rate change, up to this much. */
const MAX_PATCH_SHIFT = 0.03
/** Below this many games on the new patch its own win rate is too noisy to correct with. */
const SHIFT_MIN_GAMES = 2000

export function readMatchupSamples(
  data: ChampionDataDetails,
  championId: number,
  role: DraftRole,
  patch: string
): MatchupSample[] | null {
  if (
    data.metadata.source !== 'opgg' ||
    data.metadata.mode !== 'ranked' ||
    data.metadata.patch !== patch ||
    data.championId !== championId ||
    data.summary.championId !== championId ||
    data.summary.position !== role ||
    !data.sections.positions?.some((position) => position.position === role) ||
    !Array.isArray(data.sections.matchups)
  )
    return null
  const duplicates = new Set<number>()
  const seen = new Set<number>()
  const result: MatchupSample[] = []
  for (const row of data.sections.matchups) {
    if (seen.has(row.championId)) duplicates.add(row.championId)
    seen.add(row.championId)
    const { games, wins } = row.performance
    if (
      !Number.isInteger(row.championId) ||
      row.championId <= 0 ||
      row.championId === championId ||
      games === null ||
      wins === null ||
      !Number.isSafeInteger(games) ||
      !Number.isSafeInteger(wins) ||
      games <= 0 ||
      wins < 0 ||
      wins > games
    )
      continue
    result.push({ championId: row.championId, games, wins })
  }
  return result.filter((row) => !duplicates.has(row.championId))
}

/** [lolps] Share of a table's games that sits in matchups large enough to be used. */
export function usableShare(samples: MatchupSample[]) {
  const total = samples.reduce((sum, row) => sum + row.games, 0)
  if (!total) return 0
  return (
    samples.filter((row) => row.games >= USABLE_GAMES).reduce((sum, row) => sum + row.games, 0) /
    total
  )
}

/**
 * [lolps] Fills a thin table of the newest patch with the same champion's table of the patch
 * before. The older games are first moved by the change of the champion's own win rate between
 * the two patches, so a buff or nerf does not come along unnoticed; without reliable win rates
 * they are added as they are.
 */
export function poolMatchupSamples(
  current: MatchupSample[],
  previous: MatchupSample[],
  winRates: { current: number | null; currentGames: number | null; previous: number | null }
): MatchupSample[] {
  const shift =
    winRates.current !== null &&
    winRates.previous !== null &&
    Number.isFinite(winRates.current) &&
    Number.isFinite(winRates.previous) &&
    (winRates.currentGames ?? 0) >= SHIFT_MIN_GAMES
      ? Math.min(MAX_PATCH_SHIFT, Math.max(-MAX_PATCH_SHIFT, winRates.current - winRates.previous))
      : 0
  const merged = new Map<number, MatchupSample>()
  for (const row of current) merged.set(row.championId, { ...row })
  for (const row of previous) {
    const wins = Math.min(row.games, Math.max(0, Math.round(row.wins + row.games * shift)))
    const existing = merged.get(row.championId)
    if (existing) {
      existing.games += row.games
      existing.wins += wins
    } else merged.set(row.championId, { championId: row.championId, games: row.games, wins })
  }
  return [...merged.values()]
}

/**
 * [lolps] Lane by lane: which champions are played there, how often and how well. Read from one
 * all-position overview. A champion without usable numbers for a lane is simply not listed there.
 */
export function readDraftMeta(
  data: ChampionDataOverview,
  patch: string,
  population: Pick<OpggPopulation, 'region' | 'tier'> = { region: 'global', tier: 'all' }
): DraftMeta | null {
  if (
    data.metadata.source !== 'opgg' ||
    data.metadata.mode !== 'ranked' ||
    data.metadata.patch !== patch ||
    !Array.isArray(data.sections.champions)
  )
    return null
  const lanes = Object.fromEntries(
    DRAFT_ROLES.map((role) => [role, [] as LaneChampion[]])
  ) as Record<DraftRole, LaneChampion[]>
  const seen = new Set<string>()
  for (const champion of data.sections.champions) {
    if (!Number.isInteger(champion.championId) || champion.championId <= 0) continue
    for (const position of champion.positions ?? []) {
      const role = DRAFT_ROLES.find((item) => item === position.position)
      const { pickRate, winRate, banRate, games, strengthTier } = position.performance
      const key = `${role}:${champion.championId}`
      if (
        !role ||
        seen.has(key) ||
        pickRate === null ||
        !Number.isFinite(pickRate) ||
        pickRate <= 0
      )
        continue
      seen.add(key)
      const rate = (value: number | null) =>
        value !== null && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
      lanes[role].push({
        championId: champion.championId,
        pickRate,
        winRate: rate(winRate),
        banRate: rate(banRate),
        games: games !== null && Number.isFinite(games) && games >= 0 ? games : null,
        share: rate(position.share),
        tier:
          typeof strengthTier === 'number' && Number.isFinite(strengthTier) ? strengthTier : null
      })
    }
  }
  // Every lane must be there: a partial answer would misplace the opponents' champions.
  if (DRAFT_ROLES.some((role) => lanes[role].length < 5)) return null
  for (const role of DRAFT_ROLES)
    lanes[role].sort((a, b) => b.pickRate - a.pickRate || a.championId - b.championId)
  return {
    patch,
    region: population.region,
    tier: population.tier,
    games: Math.min(
      ...DRAFT_ROLES.map((role) =>
        lanes[role].reduce((sum, champion) => sum + (champion.games ?? 0), 0)
      )
    ),
    lanes
  }
}

/** Per-panel cache. At most two public requests at once; identities never leave this feature. */
export class DraftMatchupLoader {
  /** Patch lists per region of the source: a server may get a patch a little before the rest. */
  private readonly _patches = new Map<string, { values: string[]; at: number }>()
  private readonly _patchRequests = new Map<
    string,
    { at: number; promise: Promise<string[] | null> }
  >()
  private _generation = 0
  private readonly _cache = new Map<
    string,
    { at: number; samples: MatchupSample[]; pooled: boolean }
  >()
  private readonly _metas = new Map<string, { at: number; value: DraftMeta }>()

  constructor(private readonly _source: DataSource) {}

  clear() {
    this._generation++
    this._patches.clear()
    this._patchRequests.clear()
    this._cache.clear()
    this._metas.clear()
  }

  /** Stops waiting when the caller gives up or the deadline passes, whatever the transport does. */
  private _bounded(signal: AbortSignal) {
    const deadline = new AbortController()
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Draft statistics timed out', 'TimeoutError')),
      30_000
    )
    const boundedSignal = AbortSignal.any([signal, deadline.signal])
    // IPC cancellation is best-effort. Stop waiting locally even if its reply is delayed.
    const wait = <T>(request: Promise<T>) => {
      return new Promise<T>((resolve, reject) => {
        const abort = () => reject(boundedSignal.reason)
        boundedSignal.addEventListener('abort', abort, { once: true })
        if (boundedSignal.aborted) abort()
        request.then(
          (value) => {
            boundedSignal.removeEventListener('abort', abort)
            resolve(value)
          },
          (error) => {
            boundedSignal.removeEventListener('abort', abort)
            reject(error)
          }
        )
      })
    }
    return { boundedSignal, wait, done: () => clearTimeout(timer) }
  }

  /** The newest patch first; null when the source has none or answers with something else. */
  private async _loadPatches(
    region: string,
    wait: <T>(request: Promise<T>) => Promise<T>,
    boundedSignal: AbortSignal
  ) {
    const cached = this._patches.get(region)
    if (cached && Date.now() - cached.at < CACHE_TTL) return cached.values
    // The lanes' statistics and the matchup tables ask at the same moment: one request serves
    // both. It belongs to neither caller, so neither giving up can take it from the other.
    let request = this._patchRequests.get(region)
    // A request that has gone unanswered this long is not worth joining: a caller arriving
    // late would spend its own whole time limit on it.
    if (!request || Date.now() - request.at >= 10_000) {
      const generation = this._generation
      const started = { at: Date.now(), promise: Promise.resolve<string[] | null>(null) }
      started.promise = this._source.loadPatches({ ...QUERY, region }).then((result) => {
        const values =
          result.status === 'success' && result.effectiveSource === 'opgg'
            ? result.data.filter((patch) => /^\d+\.\d+(?:\.\d+)?$/.test(patch))
            : []
        if (!values.length || values[0] !== result.data?.[0]) return null
        // An answer from before a forced refresh is still returned to those waiting for it,
        // but is not kept.
        if (generation === this._generation) this._patches.set(region, { values, at: Date.now() })
        return values
      })
      const forget = () => {
        if (this._patchRequests.get(region) === started) this._patchRequests.delete(region)
      }
      started.promise.then(forget, forget)
      this._patchRequests.set(region, started)
      request = started
    }
    const values = await wait(request.promise)
    boundedSignal.throwIfAborted()
    return values
  }

  /**
   * [lolps] The lanes' statistics for the local player's own server and rank. Null when they
   * cannot be read: the caller then has no basis for advice about anonymous opponents and says so.
   *
   * The player's own server comes first. When it holds too few games of that rank, the same rank
   * worldwide is read; when even that is thin (the first days of a patch), the patch before.
   * If nothing is large enough the largest one found is used rather than nothing.
   */
  async loadMeta(
    signal: AbortSignal,
    population: Pick<OpggPopulation, 'region' | 'tier'> = { region: 'global', tier: 'all' }
  ): Promise<DraftMeta | null> {
    signal.throwIfAborted()
    const { boundedSignal, wait, done } = this._bounded(signal)
    try {
      const attempts = [
        { region: population.region, patchesBack: 0 },
        ...(population.region !== MATCHUP_REGION
          ? [{ region: MATCHUP_REGION, patchesBack: 0 }]
          : []),
        { region: MATCHUP_REGION, patchesBack: 1 }
      ]
      let best: DraftMeta | null = null
      for (const { region, patchesBack } of attempts) {
        let value: DraftMeta | null = null
        try {
          const patch = (await this._loadPatches(region, wait, boundedSignal))?.[patchesBack]
          if (!patch) continue
          const key = `${region}:${population.tier}:${patch}`
          const cached = this._metas.get(key)
          if (cached && Date.now() - cached.at < CACHE_TTL) value = cached.value
          else {
            const result = await wait(
              this._source.loadOverview(
                { ...QUERY, region, tier: population.tier, patch, position: 'all' },
                { signal: boundedSignal }
              )
            )
            boundedSignal.throwIfAborted()
            if (result.status === 'success' && result.effectiveSource === 'opgg')
              value = readDraftMeta(result.data, patch, { region, tier: population.tier })
            if (value) {
              this._metas.set(key, { at: Date.now(), value })
              while (this._metas.size > 12) this._metas.delete(this._metas.keys().next().value!)
            }
          }
        } catch (error) {
          // One unreachable list must not hide the others; giving up or timing out ends it all.
          if (boundedSignal.aborted) throw error
        }
        if (!value) continue
        if (value.games >= META_MIN_GAMES) return value
        if (!best || value.games > best.games) best = value
      }
      return best
    } finally {
      done()
    }
  }

  async load(
    role: DraftRole,
    championIds: number[],
    signal: AbortSignal,
    onProgress?: (result: DraftMatchups) => void,
    bracket: OpggBracket = 'emerald_plus'
  ): Promise<DraftMatchups> {
    signal.throwIfAborted()
    const { boundedSignal, wait, done } = this._bounded(signal)
    const options = { signal: boundedSignal }
    try {
      const patches = await this._loadPatches(MATCHUP_REGION, wait, boundedSignal)
      if (!patches)
        return { patch: null, pooledPatch: null, bracket, samples: {}, failed: championIds }
      const [patch, previousPatch] = patches
      const output: DraftMatchups = { patch, pooledPatch: null, bracket, samples: {}, failed: [] }
      const ids = [...new Set(championIds)].slice(0, 10)
      const publish = () => {
        if (!boundedSignal.aborted)
          onProgress?.({ ...output, samples: { ...output.samples }, failed: [...output.failed] })
      }
      const cacheKey = (championId: number) => `${bracket}:${patch}:${role}:${championId}`
      // Publish every usable cached pick before starting requests that may be slow.
      const pending = ids.filter((championId) => {
        const cached = this._cache.get(cacheKey(championId))
        if (cached && Date.now() - cached.at < CACHE_TTL) {
          output.samples[championId] = cached.samples
          if (cached.pooled) output.pooledPatch = previousPatch ?? null
          return false
        }
        return true
      })
      publish()
      const details = async (championId: number, version: string) => {
        const result = await wait(
          this._source.loadDetails(
            { ...QUERY, region: MATCHUP_REGION, tier: bracket, patch: version, position: role },
            championId,
            options
          )
        )
        boundedSignal.throwIfAborted()
        if (result.status !== 'success' || result.effectiveSource !== 'opgg') return null
        const samples = readMatchupSamples(result.data, championId, role, version)
        return samples ? { samples, performance: result.data.summary.performance } : null
      }
      await Promise.all(
        Array.from({ length: Math.min(2, pending.length) }, async () => {
          while (pending.length && !boundedSignal.aborted) {
            const championId = pending.shift()!
            try {
              const current = await details(championId, patch)
              if (!current) {
                output.failed.push(championId)
              } else {
                let samples = current.samples
                let pooled = false
                // A thin table whose fill-in could not be read is used, but not kept: the next
                // look asks again instead of living with it for five minutes.
                let settled = true
                // Early in a patch, and for seldom played champions, most matchups are too
                // small to use: fill them from the patch before instead of leaving them blank.
                if (previousPatch && usableShare(samples) < THIN_TABLE_SHARE) {
                  const previous = await details(championId, previousPatch).catch(() => null)
                  boundedSignal.throwIfAborted()
                  if (previous?.samples.length) {
                    samples = poolMatchupSamples(samples, previous.samples, {
                      current: current.performance?.winRate ?? null,
                      currentGames: current.performance?.games ?? null,
                      previous: previous.performance?.winRate ?? null
                    })
                    pooled = true
                  } else if (!previous) settled = false
                }
                if (settled)
                  this._cache.set(cacheKey(championId), { at: Date.now(), samples, pooled })
                output.samples[championId] = samples
                if (pooled) output.pooledPatch = previousPatch
              }
            } catch {
              output.failed.push(championId)
            }
            publish()
          }
        })
      )
      signal.throwIfAborted()
      output.failed = ids.filter((id) => !Object.hasOwn(output.samples, id))
      // Keep the cache bounded across repeated lane changes and champion pools.
      while (this._cache.size > 60) this._cache.delete(this._cache.keys().next().value!)
      return output
    } finally {
      done()
    }
  }
}
