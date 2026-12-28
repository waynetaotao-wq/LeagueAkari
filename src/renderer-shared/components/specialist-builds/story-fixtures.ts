import {
  type Specialist,
  type SpecialistGame,
  type SpecialistHistory,
  type SpecialistLane,
  type SpecialistRiotId,
  specialistFor
} from '@shared/shards/specialist-builds'

import { type SpecialistOpponent, inGameBuild, matchupGames } from './build-view'

// Made-up games in the shape of the public records, for the stories of the specialist card. Only
// the champion, item, rune and spell numbers are real, so that a preview shows their names and
// icons. The two specialists are entries of the registry: Zed99, and one added with it.
export const STORY_NOW = 1798200000
export const ZED99 = specialistFor(238)!
export const STRONGER = specialistFor(61)!
export const DARIUS = 122
export const AHRI = 103
export const GAREN = 86
export const LEE_SIN = 64
export const SYNDRA = 134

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

// A mage's page and shop path, for the specialist of another champion.
const mage: Partial<SpecialistGame> = {
  kills: 5,
  deaths: 2,
  assists: 11,
  primaryStyle: 8200,
  secondaryStyle: 8300,
  keystone: 8229,
  runes: {
    primary: [8229, 8226, 8210, 8237],
    secondary: [8345, 8347],
    shards: [5008, 5008, 5011]
  },
  purchases: [
    { minute: 1, itemId: 1056, action: 'buy' },
    { minute: 1, itemId: 2003, action: 'buy' },
    { minute: 5, itemId: 3802, action: 'buy' },
    { minute: 9, itemId: 6655, action: 'buy' },
    { minute: 12, itemId: 3020, action: 'buy' },
    { minute: 19, itemId: 4645, action: 'buy' },
    { minute: 26, itemId: 3089, action: 'buy' }
  ],
  skills: [1, 2, 3, 1, 1, 4, 1, 2, 1, 2, 4, 2, 2],
  finalItems: [1056, 6655, 3020, 4645, 3089]
}

/** The record of the second specialist: mid games only, as that account plays. */
export const strongerGames: SpecialistGame[] = [
  game('middle', AHRI, 1, mage),
  game('middle', AHRI, 5, { ...mage, patch: '16.23', won: false, kills: 2, deaths: 5 }),
  game('middle', SYNDRA, 2, { ...mage, keystone: 8230, runes: null })
]

export interface StoryScene {
  /** Whose games the card shows. Zed99 when left out. */
  specialist?: Specialist
  /** The player's lane, or the fallback lane together with `assumedLane`. */
  lane: SpecialistLane | null
  assumedLane?: boolean
  pendingLane?: boolean
  target: SpecialistOpponent | null
  enemyIds?: number[]
  inGame?: boolean
  /** The account changed its Riot ID and is followed: the (made-up) one it goes by now. */
  renamedTo?: SpecialistRiotId
  /** The account left the registered Riot ID and has not played since: no name is known. */
  unnamed?: boolean
  /** The account changed its Riot ID before it was ever read here: nothing can be read. */
  lost?: boolean
}

/** The props of SpecialistCard for one scene. */
export function storyCard(scene: StoryScene) {
  const specialist = scene.specialist ?? ZED99
  const games = scene.lost ? [] : specialist === STRONGER ? strongerGames : storyGames
  const history: SpecialistHistory = {
    catalogue: null,
    games,
    refreshing: false,
    checkedAt: scene.lost ? null : STORY_NOW * 1000,
    // Followed by its identifier without a name: the source that needs a name cannot be asked.
    opgg: !scene.lost && !scene.unnamed,
    deeplol: !scene.lost,
    unavailable: false,
    partial: !!scene.lost || !!scene.unnamed,
    ...(scene.renamedTo ? { account: scene.renamedTo } : {}),
    ...(scene.unnamed ? { unnamed: true } : {}),
    ...(scene.lost ? { lost: true } : {})
  }
  const opponent = scene.target?.id ?? 0
  return {
    specialist,
    history,
    failed: false,
    target: scene.target,
    enemyIds:
      scene.enemyIds ??
      (specialist === STRONGER ? [AHRI, LEE_SIN, SYNDRA] : [DARIUS, LEE_SIN, AHRI]),
    manual: 0,
    lane: scene.lane,
    assumedLane: scene.assumedLane ?? false,
    pendingLane: scene.pendingLane ?? false,
    inGame: scene.inGame ?? false,
    matchup: scene.inGame
      ? inGameBuild(games, opponent, null, [], scene.lane)
      : matchupGames(games, opponent, scene.lane)
  }
}
