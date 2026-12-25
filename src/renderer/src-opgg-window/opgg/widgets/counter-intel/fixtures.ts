import type {
  MatchupBuildResult,
  MatchupPopulation,
  MatchupWidenReason,
  RolePriors
} from '@shared/types/counter-intel'
import type { Action } from '@shared/types/league-client/champ-select'

// Deliberate draft scenarios, not measured champion statistics.
export const draftPriors: RolePriors = {
  22: { bottom: 0.97, middle: 0.01, utility: 0.02 },
  41: { top: 0.55, middle: 0.45 },
  86: { top: 0.995, middle: 0.005 },
  64: { jungle: 1 },
  89: { utility: 1 }
}

export function draftSession(ids: number[], gameId = 101) {
  return {
    id: `draft-${gameId}`,
    gameId,
    localPlayerCellId: 0,
    // No pick actions: a champion on an enemy seat counts as picked (as in modes without a draft).
    actions: [] as Pick<Action, 'id' | 'actorCellId' | 'type' | 'completed' | 'championId'>[][],
    myTeam: [{ cellId: 0, championId: 238, assignedPosition: 'middle' }],
    theirTeam: Array.from({ length: 5 }, (_, index) => ({
      cellId: index + 5,
      championId: ids[index] ?? 0,
      championPickIntent: 0,
      assignedPosition: ''
    }))
  }
}

/**
 * The League client's own current data, as far as a build is checked against it: every rune, rune
 * tree, item and summoner spell the draft builds below use (and the two keystones tests swap in).
 */
export function draftCatalogue() {
  const known = (ids: number[]) =>
    Object.fromEntries(ids.map((id) => [id, { id }])) as Record<number, { id: number }>
  return {
    items: known([1055, 2003, 3158, 3142, 6692, 6694]),
    perks: known([8112, 8128, 8139, 8143, 8106, 8226, 8210, 5008, 5011]),
    perkstyles: { schemaVersion: 0, styles: known([8100, 8200]) },
    summonerSpells: known([4, 14])
  }
}

interface DraftQuery {
  myChampionId: number
  opponentChampionId: number
  position: 'middle'
  region: 'kr'
  tier: 'emerald_plus'
  version: string | null
}

const pick = (ids: number[]) => ({ ids, play: 10, win: 5, pick_rate: 1 })

/**
 * A verified, complete matchup build. With `population` it is the answer of another population,
 * used because the selected one had no verifiable sample (`refused`) or a verified build without
 * all six sections the automatic loadout needs (`incomplete`): the identity stays the query's.
 */
export function draftBuild(
  query: DraftQuery,
  population?: MatchupPopulation,
  reason: MatchupWidenReason = 'refused'
): MatchupBuildResult {
  const overlay = {
    summoner_spells: [pick([4, 14])],
    runes: [
      {
        ...pick([8112]),
        primary_page_id: 8100,
        primary_rune_ids: [8112, 8139, 8143, 8106],
        secondary_page_id: 8200,
        secondary_rune_ids: [8226, 8210],
        stat_mod_ids: [5008, 5008, 5011]
      }
    ],
    skill_masteries: [pick([1, 3, 2])],
    starter_items: [pick([1055, 2003])],
    boots: [pick([3158])],
    core_items: [pick([3142])],
    last_items: [pick([6694])]
  }
  return {
    ...query,
    sourceVersion: population?.version ?? '16.18',
    targetVerified: true,
    overlay,
    parsedSections: Object.keys(overlay),
    meta: population ? { play: 168, win: 81 } : { play: 10, win: 5 },
    ...(population ? { population, widenedBecause: reason } : {}),
    updatedAt: new Date().toISOString()
  }
}

/**
 * What the selected population usually has for a matchup while a patch is running: a verified
 * build with runes, boots and core items only. The other sections are empty, not general data.
 */
export function draftPartialBuild(query: DraftQuery): MatchupBuildResult {
  const complete = draftBuild(query)
  const kept = ['runes', 'boots', 'core_items']
  return {
    ...complete,
    overlay: Object.fromEntries(
      Object.entries(complete.overlay!).map(([section, rows]) => [
        section,
        kept.includes(section) ? rows : []
      ])
    ),
    parsedSections: kept,
    meta: { play: 83, win: 38 }
  }
}
