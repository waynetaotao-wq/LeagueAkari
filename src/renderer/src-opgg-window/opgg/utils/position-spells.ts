import { SUMMONER_SPELL_SMITE_ID } from '@shared/constants/summoner-spells'
import type { GameflowSession } from '@shared/types/league-client/gameflow'
import type { LaneName } from '@shared/utils/lane-assignment'

// How the client's map data may name each position, lower-cased.
const POSITION_KEYS: Record<LaneName, readonly string[]> = {
  top: ['top'],
  jungle: ['jungle'],
  middle: ['middle', 'mid'],
  bottom: ['bottom', 'bot'],
  utility: ['utility', 'support']
}

function positionSpells(map: object | undefined, lanes: readonly LaneName[]): number[] | null {
  if (!map) return []
  const keys = lanes.flatMap((lane) => POSITION_KEYS[lane])
  const result: number[] = []
  for (const [key, value] of Object.entries(map)) {
    if (!keys.includes(key.toLowerCase())) continue
    if (!Array.isArray(value?.spells) || !value.spells.every(Number.isInteger)) return null
    result.push(...value.spells)
  }
  return result
}

export type PositionSpellRules = Partial<
  Pick<
    GameflowSession['map'],
    'perPositionDisallowedSummonerSpells' | 'perPositionRequiredSummonerSpells'
  >
>

/** 玩家手动选择的分路和客户端分配的位置均须适用。这里只检查，不改动技能及顺序。 */
export function spellsFitPositions(
  ids: readonly number[],
  lanes: readonly LaneName[],
  map?: PositionSpellRules
): boolean {
  const banned = positionSpells(map?.perPositionDisallowedSummonerSpells, lanes)
  const required = positionSpells(map?.perPositionRequiredSummonerSpells, lanes)
  if (
    !banned ||
    !required ||
    ids.some((id) => banned.includes(id)) ||
    required.some((id) => !ids.includes(id))
  )
    return false
  // Whatever the map data lists: Smite goes to a jungle seat only, and a jungle seat needs it.
  return lanes.every((lane) => ids.includes(SUMMONER_SPELL_SMITE_ID) === (lane === 'jungle'))
}
