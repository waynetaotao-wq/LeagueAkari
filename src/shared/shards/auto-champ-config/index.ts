import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { GameflowSession } from '@shared/types/league-client/gameflow'

export interface ChampionRunesConfig {
  primaryStyleId: number
  subStyleId: number
  selectedPerkIds: number[]
}

export interface SummonerSpellsConfig {
  spell1Id: number
  spell2Id: number
}

export const GAME_MODE_TYPE_MAP: Record<string, string> = {
  CLASSIC: 'normal',
  URF: 'urf',
  ARAM: 'aram',
  NEXUSBLITZ: 'nexusblitz',
  ULTBOOK: 'ultbook'
}

export interface PresetTarget {
  championId: number | null
  gameMode: string
  queueType: string
  assignedPosition?: string | null
}

// The same keys must decide both which presets the main process applies and which slots
// the recommendation window must leave alone. A lane can override just one of the two slots.
export function personalPresetKeys(target: Omit<PresetTarget, 'championId'>): string[] {
  if (target.gameMode === 'CLASSIC' && target.queueType?.startsWith('RANKED_')) {
    return [`ranked-${target.assignedPosition ?? 'undefined'}`, 'ranked-default']
  }
  const key = GAME_MODE_TYPE_MAP[target.gameMode]
  return key ? [key] : []
}

export function personalPresets(
  settings: {
    enabled: boolean
    runesV2: Record<number, Record<string, ChampionRunesConfig | null>>
    summonerSpells: Record<number, Record<string, SummonerSpellsConfig | null>>
  },
  target: PresetTarget
) {
  const id = target.championId
  let runes: ChampionRunesConfig | undefined
  let spells: SummonerSpellsConfig | undefined
  if (settings.enabled === true && id && id > 0) {
    for (const key of personalPresetKeys(target)) {
      runes ??= settings.runesV2[id]?.[key] ?? undefined
      spells ??= settings.summonerSpells[id]?.[key] ?? undefined
    }
  }
  return { runes, spells }
}

// A timer for an ordinary pick round may reach zero while another round is about to start.
// Only the end of finalization, or the client starting the game, closes the entire draft.
//
// [lolps] `flow.gameData.gameId` is deliberately not compared with `session.gameId`. The client
// writes the game-flow game id when a game starts and leaves it until the next one starts: in
// the champion select that follows a game it is still the PREVIOUS game's id (0 only until the
// first game of a client run). Measured 2026-12-28 in the client's own logs, eleven champion
// selects in a row. A comparison here stopped every personal preset and every automatic rune
// page, spell pair and item set from the second game on. That a champion select is running is
// said by the phase; which one it is, by the champion select session itself.
export function canConfigureSeat(
  session: ChampSelectSession | null,
  flow: GameflowSession | null,
  player: string | undefined,
  championId: number
) {
  if (
    !session ||
    !flow ||
    !player ||
    session.isSpectating ||
    session.skipChampionSelect ||
    !(championId > 0) ||
    flow.gameClient?.running ||
    (flow.phase && flow.phase !== 'ChampSelect') ||
    (flow.gameData.queue.id > 0 &&
      session.queueId > 0 &&
      flow.gameData.queue.id !== session.queueId)
  )
    return false
  const timer = session.timer
  if (
    timer?.phase === 'GAME_STARTING' ||
    (timer?.phase === 'FINALIZATION' && !timer.isInfinite && timer.adjustedTimeLeftInPhase <= 0)
  )
    return false
  const seat = session.myTeam.find((p) => p.cellId === session.localPlayerCellId)
  return !!seat && (!seat.puuid || seat.puuid === player) && seat.championId === championId
}
