import { SUMMONER_SPELL_FLASH_ID, SUMMONER_SPELL_SMITE_ID } from '@shared/constants/summoner-spells'
import type { SpecialistGame } from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { Style, SummonerSpell } from '@shared/types/league-client/game-data'
import type { GameflowSession } from '@shared/types/league-client/gameflow'

import {
  MATCHUP_AUTO_APPLY_MIN_PROBABILITY,
  matchupSessionIdentityKey,
  resolveMatchupSessionIdentity
} from '../../matchup-lifecycle'
import { type Opponent, type ZedDraft, resolvePrediction } from './draft'

export type Slot = 'runes' | 'spells'
export type FlashPosition = 'recorded' | 'auto' | 'd' | 'f'
export type ImportOutcome =
  | 'applied'
  | 'same'
  | 'personal'
  | 'edited'
  | 'invalid'
  | 'noRoom'
  | 'pageConflict'
  | 'unconfirmed'
  | 'failed'
  | 'wrongPatch'
  | 'unknownPatch'
  | 'changed'
  | 'pending'
  | 'resources'
  | 'newer'
  | 'conflict'
export type ImportReport = Partial<Record<Slot, ImportOutcome>>
export const pageName = '[League Akari] Zed99'
export const slots: Slot[] = ['runes', 'spells']

export interface ImportTarget {
  key: string
  cell: number
  lane: string
  opponent: Opponent
  enemyCell: number
  lockedIds: string
  queue: number
  player: string
}

export function importTarget(
  draft: ZedDraft,
  opponent: Opponent,
  session: ChampSelectSession,
  player: string
): ImportTarget | null {
  const me = session.myTeam.find((p) => p.cellId === session.localPlayerCellId)
  const enemies = session.theirTeam.filter((p) => p.championId === opponent.id)
  if (!me || !player || enemies.length !== 1 || !draft.ids.includes(opponent.id)) return null
  return {
    key: draft.key,
    cell: me.cellId,
    lane: me.assignedPosition,
    opponent,
    enemyCell: enemies[0].cellId,
    lockedIds:
      opponent.reason === 'predicted'
        ? draft.ids
            .slice()
            .sort((a, b) => a - b)
            .join(',')
        : '',
    queue: session.queueId,
    player
  }
}

// Low-confidence guesses are useful for reading. Wait for the complete enemy team to import
// a prediction, and require the actual position data to support that particular champion.
export function reliableOpponent(draft: ZedDraft, opponent: Opponent, priors: RolePriors | null) {
  if (opponent.reason === 'preview') return false
  if (opponent.reason === 'assigned') return draft.assigned === opponent.id
  if (opponent.reason === 'manual')
    return draft.known?.source === 'manual' && draft.known.championId === opponent.id
  if (draft.ids.length !== 5 || !draft.eligible.length) return false
  const rates = draft.shared ? draft.shared.priors : priors
  if (
    !rates ||
    !draft.eligible.every((id) => Object.values(rates[id] ?? {}).some((n) => n && n > 0)) ||
    !(Number(rates[opponent.id]?.middle) > 0)
  )
    return false
  const guess = resolvePrediction(draft, priors)
  return (
    guess?.championId === opponent.id &&
    (guess.probability ?? 0) >= MATCHUP_AUTO_APPLY_MIN_PROBABILITY &&
    (!draft.known || (draft.known.probability ?? 0) >= MATCHUP_AUTO_APPLY_MIN_PROBABILITY)
  )
}

export function canWriteDraft(
  session: ChampSelectSession,
  flow: GameflowSession,
  expected: ImportTarget
) {
  if (expected.opponent.reason === 'preview') return false
  const phase = session.timer?.phase
  const queue = flow.gameData.queue
  const identity = resolveMatchupSessionIdentity({
    phase: 'ChampSelect',
    champSelectSession: session,
    gameflowSession: flow
  })
  if (
    !identity ||
    matchupSessionIdentityKey(identity) !== expected.key ||
    (flow.phase && flow.phase !== 'ChampSelect') ||
    flow.gameClient?.running ||
    session.isSpectating ||
    session.skipChampionSelect ||
    session.benchEnabled ||
    session.localPlayerCellId !== expected.cell ||
    session.queueId !== expected.queue ||
    (queue.id > 0 && session.queueId > 0 && queue.id !== session.queueId) ||
    (flow.gameData.gameId > 0 && session.gameId > 0 && flow.gameData.gameId !== session.gameId) ||
    queue.mapId !== 11 ||
    queue.gameMode !== 'CLASSIC' ||
    (flow.map?.id > 0 && flow.map.id !== 11) ||
    !['BAN_PICK', 'FINALIZATION'].includes(phase) ||
    (phase === 'FINALIZATION' &&
      !session.timer.isInfinite &&
      session.timer.adjustedTimeLeftInPhase <= 0)
  )
    return false
  const me = session.myTeam.find((p) => p.cellId === expected.cell)
  const enemy = session.theirTeam.find((p) => p.cellId === expected.enemyCell)
  if (
    me?.championId !== 238 ||
    (me.puuid && me.puuid !== expected.player) ||
    me.assignedPosition !== expected.lane ||
    enemy?.championId !== expected.opponent.id
  )
    return false
  const picks = session.actions.flat().filter((a) => a.type === 'pick')
  const locked = (cellId: number) =>
    picks.some((a) => a.actorCellId === cellId && a.completed && !a.isInProgress)
  // Some variants omit an entire team's action list. Only finalization can prove a lock there.
  const complete = (cellId: number, team: ChampSelectSession['myTeam']) =>
    locked(cellId) ||
    (phase === 'FINALIZATION' && !picks.some((a) => team.some((p) => p.cellId === a.actorCellId)))
  if (!complete(me.cellId, session.myTeam) || !complete(enemy.cellId, session.theirTeam))
    return false
  const mids = session.theirTeam.filter((p) => p.assignedPosition?.toLowerCase() === 'middle')
  if (expected.opponent.reason === 'assigned') return mids.length === 1 && mids[0] === enemy
  if (expected.opponent.reason === 'predicted') {
    const ids = session.theirTeam.map((p) => p.championId).sort((a, b) => a - b)
    return (
      !mids.length &&
      ids.length === 5 &&
      ids.join(',') === expected.lockedIds &&
      session.theirTeam.every((p) => complete(p.cellId, session.theirTeam)) &&
      !['top', 'jungle', 'bottom', 'utility'].includes(enemy.assignedPosition?.toLowerCase())
    )
  }
  return expected.opponent.reason === 'manual'
}

export function clientPatch(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,2})\.(\d{1,2})(?:\.\d+){0,3}$/.exec(value.trim())
  return match && Number(match[1]) > 0 && Number(match[2]) > 0
    ? `${Number(match[1])}.${Number(match[2])}`
    : null
}

export function allowedPatch(
  gamePatch: string | null,
  local: string,
  releases?: readonly string[]
) {
  if (!gamePatch) return false
  if (gamePatch === local) return true
  const [year, number] = local.split('.').map(Number)
  if (number > 1) return gamePatch === `${year}.${number - 1}`
  // No guessing the last release of a season.
  const index = releases?.indexOf(local) ?? -1
  return index >= 0 && releases?.[index + 1] === gamePatch && gamePatch.startsWith(`${year - 1}.`)
}

export function runePage(game: SpecialistGame, styles: Record<number, Style>) {
  const { primaryStyle, secondaryStyle, runes } = game
  const primary = styles[primaryStyle]
  const secondary = styles[secondaryStyle]
  if (
    !runes ||
    primary?.id !== primaryStyle ||
    secondary?.id !== secondaryStyle ||
    !primary.allowedSubStyles.includes(secondaryStyle) ||
    primaryStyle === secondaryStyle ||
    runes.primary.length !== 4 ||
    runes.secondary.length !== 2 ||
    runes.shards.length !== 3 ||
    runes.primary[0] !== game.keystone ||
    new Set([...runes.primary, ...runes.secondary]).size !== 6
  )
    return null
  const regular = (tree: Style) => tree.slots.filter((s) => s.type === 'kMixedRegularSplashable')
  const stat = primary.slots.filter((s) => s.type === 'kStatMod')
  const rows = [primary.slots.find((s) => s.type === 'kKeyStone'), ...regular(primary)]
  const secondaryRows = regular(secondary)
  const sub = runes.secondary.map((id) => secondaryRows.findIndex((row) => row.perks.includes(id)))
  if (
    !runes.primary.every((id, i) => rows[i]?.perks.includes(id)) ||
    sub.some((i) => i < 0) ||
    sub[0] === sub[1] ||
    !runes.shards.every((id, i) => stat[i]?.perks.includes(id))
  )
    return null
  return {
    primaryStyleId: primaryStyle,
    subStyleId: secondaryStyle,
    selectedPerkIds: [...runes.primary, ...runes.secondary, ...runes.shards]
  }
}

function positionSpells(map: object | undefined): number[] | null {
  if (!map) return []
  const result: number[] = []
  for (const [key, value] of Object.entries(map)) {
    if (!['middle', 'mid'].includes(key.toLowerCase())) continue
    if (!Array.isArray(value?.spells) || !value.spells.every(Number.isInteger)) return null
    result.push(...value.spells)
  }
  return result
}

export function spellPair(
  game: SpecialistGame,
  spells: Record<number, SummonerSpell>,
  level: number,
  map: GameflowSession['map'],
  current: { spell1Id: number; spell2Id: number },
  preference: FlashPosition
) {
  const ids = game.spells
  const banned = positionSpells(map?.perPositionDisallowedSummonerSpells)
  const required = positionSpells(map?.perPositionRequiredSummonerSpells)
  if (
    !banned ||
    !required ||
    ids.length !== 2 ||
    ids[0] === ids[1] ||
    !Number.isFinite(level) ||
    ids.some(
      (id) =>
        spells[id]?.id !== id ||
        !spells[id].gameModes.includes('CLASSIC') ||
        !(spells[id].summonerLevel <= level) ||
        id === SUMMONER_SPELL_SMITE_ID ||
        banned.includes(id)
    ) ||
    required.some((id) => !ids.includes(id))
  )
    return null
  const flash = SUMMONER_SPELL_FLASH_ID
  // Preserve both recorded slots for non-Flash games. A Flash preference must never add Flash.
  if (preference !== 'recorded' && ids.includes(flash)) {
    const slot =
      preference === 'd'
        ? 0
        : preference === 'f'
          ? 1
          : current.spell1Id === flash
            ? 0
            : current.spell2Id === flash
              ? 1
              : ids.indexOf(flash)
    if (ids[slot] !== flash) return { spell1Id: ids[1], spell2Id: ids[0] }
  }
  return { spell1Id: ids[0], spell2Id: ids[1] }
}
