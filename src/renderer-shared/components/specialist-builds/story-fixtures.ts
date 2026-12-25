import type {
  SpecialistGame,
  SpecialistHistory,
  SpecialistLane
} from '@shared/shards/specialist-builds'

import { type SpecialistOpponent, inGameBuild, matchupGames } from './build-view'

// Made-up games in the shape of the public records, for the stories of the Zed99 card. Only the
// champion, item, rune and spell numbers are real, so that a preview shows their names and icons.
export const STORY_NOW = 1798200000
export const DARIUS = 122
export const AHRI = 103
export const GAREN = 86
export const LEE_SIN = 64

function game(
  lane: SpecialistLane,
  opponentId: number,
  daysAgo: number,
  changes: Partial<SpecialistGame> = {}
): SpecialistGame {
  return {
    startedAt: STORY_NOW - daysAgo * 86400,
    duration: 1764,
    patch: '16.24',
    source: 'both',
    lane,
    opponentId,
    side: 'BLUE',
    won: true,
    kills: 9,
    deaths: 3,
    assists: 5,
    spells: [12, 4],
    primaryStyle: 8000,
    secondaryStyle: 8400,
    keystone: 8010,
    runes: {
      primary: [8010, 8009, 9105, 8299],
      secondary: [8473, 8242],
      shards: [5008, 5008, 5011]
    },
    purchases: [
      { minute: 1, itemId: 1055, action: 'buy' },
      { minute: 1, itemId: 2003, action: 'buy' },
      { minute: 5, itemId: 1037, action: 'buy' },
      { minute: 8, itemId: 1036, action: 'buy' },
      { minute: 11, itemId: 6692, action: 'buy' },
      { minute: 13, itemId: 3111, action: 'buy' },
      { minute: 18, itemId: 3071, action: 'buy' },
      { minute: 24, itemId: 6676, action: 'buy' }
    ],
    skills: [1, 3, 2, 1, 1, 4, 1, 3, 1, 3, 4, 3, 3],
    finalItems: [1055, 6692, 3111, 3071, 6676],
    ...changes
  }
}

export const storyGames: SpecialistGame[] = [
  // Darius: met in mid twice and once in the top lane.
  game('middle', DARIUS, 1, { spells: [14, 4], won: false, kills: 4, deaths: 6, assists: 2 }),
  game('middle', DARIUS, 6, { patch: '16.23' }),
  game('top', DARIUS, 9),
  // Garen: only ever met in mid.
  game('middle', GAREN, 3, { spells: [14, 4] }),
  game('middle', AHRI, 2, { spells: [14, 4] }),
  // Lee Sin: a jungle game, with Smite.
  game('jungle', LEE_SIN, 4, { spells: [11, 4] })
]

export interface StoryScene {
  /** The player's lane, or the fallback lane together with `assumedLane`. */
  lane: SpecialistLane | null
  assumedLane?: boolean
  pendingLane?: boolean
  target: SpecialistOpponent | null
  enemyIds?: number[]
  inGame?: boolean
}

/** The props of SpecialistCard for one scene. */
export function storyCard(scene: StoryScene) {
  const history: SpecialistHistory = {
    catalogue: null,
    games: storyGames,
    refreshing: false,
    checkedAt: STORY_NOW * 1000,
    opgg: true,
    deeplol: true,
    unavailable: false,
    partial: false
  }
  const opponent = scene.target?.id ?? 0
  return {
    history,
    failed: false,
    target: scene.target,
    enemyIds: scene.enemyIds ?? [DARIUS, LEE_SIN, AHRI],
    manual: 0,
    lane: scene.lane,
    assumedLane: scene.assumedLane ?? false,
    pendingLane: scene.pendingLane ?? false,
    inGame: scene.inGame ?? false,
    matchup: scene.inGame
      ? inGameBuild(storyGames, opponent, null, [], scene.lane)
      : matchupGames(storyGames, opponent, scene.lane)
  }
}
