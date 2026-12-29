import type { OngoingGameProviderValue } from '@renderer-shared/providers/ongoing-game/types'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import {
  type DraftAdviceRecordDto,
  type DraftAdviceSummary,
  type DraftOwnAccount,
  sanitizeDraftAdviceSnapshot
} from '@shared/shards/draft-journal'
import { createDefaultOngoingGamePanelPlayerCardTagSettings } from '@shared/shards/ongoing-game/settings'
import type { ChampSelectSession, ChampSelectTeam } from '@shared/types/league-client/champ-select'
import type { RankedStats } from '@shared/types/league-client/ranked'

import type { DraftMeta, LaneChampion } from './blind-model'
import { DRAFT_ROLES, type DraftQueueId, type DraftRole, type MatchupSample } from './model'

/**
 * Lane statistics shaped like the public source's (Korea, Emerald+): per lane a handful of
 * champions as [id, pick rate, win rate, ban rate, share of the champion's play in this lane].
 * The numbers follow what the source showed in patch 16.23, rounded; they are sample data.
 */
const LANES: Record<DraftRole, Array<[number, number, number, number, number]>> = {
  top: [
    [126, 0.096, 0.481, 0.176, 0.5],
    [777, 0.096, 0.488, 0.151, 0.46],
    [24, 0.086, 0.497, 0.131, 0.9],
    [897, 0.078, 0.48, 0.04, 0.96],
    [266, 0.067, 0.496, 0.034, 0.84],
    [54, 0.065, 0.515, 0.156, 0.9],
    [58, 0.063, 0.49, 0.03, 0.95],
    [39, 0.061, 0.511, 0.241, 0.7],
    [122, 0.046, 0.518, 0.087, 0.95],
    [86, 0.04, 0.51, 0.03, 0.9]
  ],
  jungle: [
    [64, 0.252, 0.501, 0.481, 0.98],
    [517, 0.088, 0.496, 0.249, 0.4],
    [254, 0.086, 0.498, 0.045, 0.98],
    [126, 0.085, 0.46, 0.176, 0.44],
    [59, 0.084, 0.5, 0.013, 0.94],
    [62, 0.075, 0.517, 0.062, 0.8],
    [234, 0.06, 0.5, 0.05, 0.97],
    [76, 0.05, 0.519, 0.085, 0.97],
    [60, 0.03, 0.524, 0.042, 0.97],
    [238, 0.028, 0.468, 0.246, 0.25]
  ],
  middle: [
    [4, 0.118, 0.516, 0.092, 0.92],
    [112, 0.105, 0.487, 0.117, 0.87],
    [103, 0.097, 0.512, 0.021, 0.97],
    [84, 0.093, 0.496, 0.201, 0.7],
    [517, 0.091, 0.481, 0.249, 0.42],
    [777, 0.08, 0.49, 0.151, 0.5],
    [238, 0.071, 0.506, 0.246, 0.65],
    [134, 0.068, 0.5, 0.03, 0.95],
    [61, 0.068, 0.49, 0.013, 0.97],
    [55, 0.047, 0.524, 0.053, 0.95],
    [142, 0.035, 0.523, 0.065, 0.97],
    [131, 0.035, 0.504, 0.016, 0.6]
  ],
  bottom: [
    [202, 0.271, 0.506, 0.067, 0.99],
    [145, 0.265, 0.5, 0.072, 0.98],
    [81, 0.253, 0.472, 0.151, 0.84],
    [498, 0.128, 0.511, 0.139, 0.998],
    [51, 0.093, 0.495, 0.05, 0.98],
    [236, 0.09, 0.49, 0.03, 0.9],
    [523, 0.074, 0.498, 0.039, 0.99],
    [222, 0.07, 0.5, 0.03, 0.99],
    [21, 0.07, 0.511, 0.021, 0.97],
    [22, 0.05, 0.497, 0.018, 0.9]
  ],
  utility: [
    [111, 0.146, 0.499, 0.214, 0.99],
    [117, 0.126, 0.495, 0.204, 0.99],
    [412, 0.123, 0.511, 0.152, 0.998],
    [43, 0.095, 0.482, 0.05, 0.98],
    [53, 0.093, 0.511, 0.271, 0.998],
    [89, 0.091, 0.519, 0.1, 0.99],
    [12, 0.088, 0.52, 0.036, 0.99],
    [497, 0.063, 0.519, 0.007, 0.99],
    [526, 0.043, 0.528, 0.016, 0.95],
    [16, 0.04, 0.5, 0.02, 0.98]
  ]
}

/** Sample lane statistics for anonymous-draft tests and previews. */
export function createMetaFixture(patch = '16.23'): DraftMeta {
  return {
    patch,
    region: 'na',
    tier: 'gold',
    games: 340_000,
    lanes: Object.fromEntries(
      DRAFT_ROLES.map((role) => [
        role,
        LANES[role].map(([championId, pickRate, winRate, banRate, share], index): LaneChampion => ({
          championId,
          pickRate,
          winRate,
          banRate,
          games: Math.round(pickRate * 500_000),
          share,
          tier: winRate >= 0.515 ? 1 : winRate >= 0.5 ? 2 : index < 3 ? 2 : 3
        }))
      ])
    ) as DraftMeta['lanes']
  }
}

/**
 * Sample matchup tables of four mid lane champions (Zed 238, Ahri 103, Sylas 517, Twisted Fate 4) against the
 * mid lane above, as [opponent, games, wins]. Shaped like the public source's tables; sample data.
 */
const MID_MATCHUPS: Record<number, Array<[number, number, number]>> = {
  4: [
    [112, 1500, 762],
    [103, 2509, 1237],
    [84, 1400, 720],
    [517, 1700, 901],
    [777, 1000, 498],
    [238, 1611, 799],
    [134, 1000, 507],
    [61, 1100, 561],
    [55, 800, 392],
    [142, 600, 290],
    [131, 650, 331]
  ],
  238: [
    [4, 1611, 812],
    [112, 1400, 721],
    [103, 1376, 700],
    [84, 1200, 588],
    [517, 1300, 683],
    [777, 900, 455],
    [134, 980, 485],
    [61, 896, 436],
    [55, 729, 352],
    [142, 584, 267],
    [131, 736, 338]
  ],
  103: [
    [4, 2509, 1272],
    [112, 1800, 936],
    [84, 1500, 783],
    [517, 1600, 846],
    [777, 1000, 512],
    [238, 1376, 676],
    [134, 1100, 562],
    [61, 1200, 616],
    [55, 894, 427],
    [142, 815, 365],
    [131, 700, 351]
  ],
  517: [
    [4, 1700, 799],
    [112, 1500, 735],
    [103, 1600, 754],
    [84, 1300, 637],
    [777, 950, 420],
    [238, 1300, 617],
    [134, 900, 441],
    [61, 1000, 505],
    [55, 794, 396],
    [142, 500, 235],
    [131, 600, 300]
  ]
}

export function createMatchupFixture(
  championIds: number[] = [238, 103, 517]
): Record<number, MatchupSample[]> {
  return Object.fromEntries(
    championIds.map((id) => [
      id,
      (MID_MATCHUPS[id] ?? []).map(([championId, games, wins]) => ({ championId, games, wins }))
    ])
  )
}

/**
 * Synthetic data for the preview and behavior tests; never installed in live state.
 *
 * 710 / 700: everyone is identified. 420 (solo/duo): only the local player (cell 2) is; teammates
 * keep their lane and pick intent but no identity, opponents show nothing until they lock in.
 * 440 (flex): teammates are identified, opponents are not.
 */
export function createDraftFixture(queueId: DraftQueueId = 710) {
  const anonymousQueue = queueId === 420 || queueId === 440
  const member = (cellId: number): ChampSelectTeam => {
    const opponent = cellId >= 5
    const hidden = anonymousQueue && (opponent || (queueId === 420 && cellId !== 2))
    return {
      assignedPosition: anonymousQueue && opponent ? '' : DRAFT_ROLES[cellId % 5],
      cellId,
      championId: 0,
      championPickIntent: 0,
      gameName: hidden ? '' : cellId === 7 ? '对面中单' : `玩家${cellId + 1}`,
      internalName: '',
      isAutofilled: false,
      isHumanoid: true,
      nameVisibilityType: hidden ? 'HIDDEN' : 'VISIBLE',
      obfuscatedPuuid: hidden ? `obfuscated-${cellId}` : '',
      obfuscatedSummonerId: 0,
      pickMode: 0,
      pickTurn: cellId,
      playerAlias: '',
      playerType: 'PLAYER',
      puuid: hidden ? '' : `player-${cellId}`,
      selectedSkinId: 0,
      spell1Id: 4,
      spell2Id: 14,
      summonerId: hidden ? 0 : cellId + 1,
      tagLine: hidden ? '' : 'TEST',
      team: cellId < 5 ? 1 : 2,
      wardSkinId: 0
    }
  }
  const session: ChampSelectSession = {
    allowDuplicatePicks: false,
    allowLockedEvents: false,
    allowPlayerPickSameChampion: false,
    benchChampions: [],
    benchEnabled: false,
    boostableSkinCount: 0,
    counter: 0,
    disallowBanningTeammateHoveredChampions: true,
    isLegacyChampSelect: false,
    lockedEventIndex: -1,
    pickOrderSwaps: [],
    positionSwaps: [],
    showQuitButton: true,
    skipChampionSelect: false,
    allowBattleBoost: false,
    allowRerolling: false,
    allowSkinSelection: true,
    allowSubsetChampionPicks: false,
    hasSimultaneousBans: queueId !== 700,
    hasSimultaneousPicks: false,
    rerollsRemaining: 0,
    trades: [],
    chatDetails: {
      multiUserChatId: '',
      multiUserChatPassword: '',
      mucJwtDto: { channelClaim: '', domain: '', jwt: '', targetRegion: '' }
    },
    queueId,
    id: 'draft-101',
    gameId: 101,
    isSpectating: false,
    isCustomGame: false,
    localPlayerCellId: 2,
    myTeam: Array.from({ length: 5 }, (_, i) => member(i)),
    theirTeam: Array.from({ length: 5 }, (_, i) => member(i + 5)),
    bans: { myTeamBans: [], theirTeamBans: [], numBans: 0 },
    actions: [
      Array.from({ length: 10 }, (_, i) => ({
        actorCellId: i,
        championId: 0,
        completed: false,
        id: i,
        isAllyAction: i < 5,
        isInProgress: true,
        type: 'ban',
        duration: 30_000,
        pickTurn: i
      }))
    ],
    timer: {
      phase: 'BAN_PICK',
      adjustedTimeLeftInPhase: 30_000,
      internalNowInEpochMs: 0,
      isInfinite: false,
      totalTimeInPhase: 30_000
    }
  }
  if (queueId === 700) {
    const order: Array<['ban' | 'pick', number]> = [
      ['ban', 0],
      ['ban', 5],
      ['ban', 0],
      ['ban', 5],
      ['ban', 0],
      ['ban', 5],
      ['pick', 0],
      ['pick', 5],
      ['pick', 6],
      ['pick', 1],
      ['pick', 2],
      ['pick', 7],
      ['ban', 5],
      ['ban', 0],
      ['ban', 5],
      ['ban', 0],
      ['pick', 8],
      ['pick', 3],
      ['pick', 4],
      ['pick', 9]
    ]
    session.actions = order.map(([type, actorCellId], id) => [
      {
        actorCellId,
        type,
        id,
        championId: 0,
        completed: false,
        isAllyAction: actorCellId < 5,
        isInProgress: id === 0,
        duration: 30_000,
        pickTurn: id
      }
    ])
  }
  if (anonymousQueue) {
    // Everyone bans at once, then the usual 1-2-2-2-2-1 picks with blue side (cells 0-4) first.
    const pickTurns = [[0], [5, 6], [1, 2], [7, 8], [3, 4], [9]]
    let id = 10
    session.actions.push(
      ...pickTurns.map((cells) =>
        cells.map((actorCellId) => ({
          actorCellId,
          championId: 0,
          completed: false,
          id: id++,
          isAllyAction: actorCellId < 5,
          isInProgress: false,
          type: 'pick',
          duration: 30_000,
          pickTurn: id
        }))
      )
    )
  }
  const queueTypes: Record<DraftQueueId, string> = {
    700: 'CLASH',
    710: 'RANKED_PREMADE_5x5',
    420: 'RANKED_SOLO_5x5',
    440: 'RANKED_FLEX_SR'
  }
  const game: OngoingGameProviderValue = {
    settings: {
      enabled: true,
      matchHistoryLoadCount: 50,
      orderPlayerBy: 'position',
      showChampionUsage: 'none',
      showMatchHistoryItemBorder: false,
      showJunglePathing: false,
      showJunglePathingForAllPlayers: false,
      playerCardTags: createDefaultOngoingGamePanelPlayerCardTagSettings()
    },
    queryStage: {
      phase: 'champ-select',
      gameInfo: {
        queueId,
        queueType: queueTypes[queueId],
        gameMode: 'CLASSIC',
        // [lolps] As in a real champion select: the stage carries the client's game-flow game
        // id, which is still the id of the game before (the client's own logs of 2026-12-28;
        // 0 in the first champion select of a client run). The champion select is game 101.
        gameId: 100
      }
    },
    draft: null,
    teams: {
      'TEAM-100': session.myTeam.map((p) => p.puuid),
      'TEAM-200': session.theirTeam.map((p) => p.puuid)
    },
    championSelections: {},
    positionAssignments: {},
    mergedPremadeTeamMap: {},
    analysis: null,
    summoner: {},
    // The local player's rank decides which public statistics are read.
    rankedStats: {
      'player-2': {
        queueMap: {
          RANKED_SOLO_5x5: { tier: 'EMERALD', division: 'II', previousSeasonEndTier: 'PLATINUM' },
          RANKED_FLEX_SR: { tier: 'GOLD', division: 'I', previousSeasonEndTier: '' }
        }
      } as unknown as RankedStats
    },
    // Known and empty: nothing is added from it unless a test or preview fills it in.
    championMastery: { 'player-2': {} },
    savedInfo: {},
    cachedGames: {},
    gameDetails: {},
    matchHistory: {},
    matchHistoryLoadingState: {},
    draftMatchHistory: {},
    draftMatchHistoryLoadingState: {},
    spells: {},
    isConnected: true,
    isSpectating: false,
    streamerMode: false,
    selfPuuid: 'player-2',
    reloadPlayer: () => {},
    retryDraftHistories: () => {}
  }
  return { game, session }
}

export function historyFixture(
  puuid: string,
  champions: number[],
  role: DraftRole = 'middle',
  now = Date.now(),
  queueId: DraftQueueId = 710
): LcuOrSgpGameSummary[] {
  return champions.map(
    (championId, index) =>
      ({
        source: 'sgp',
        gameId: index + 1,
        data: {
          json: {
            gameId: index + 1,
            gameCreation: now - (index + 1) * 3_600_000,
            gameDuration: 1800,
            queueId,
            mapId: 11,
            gameMode: 'CLASSIC',
            endOfGameResult: 'GameComplete',
            participants: [
              {
                puuid,
                championId,
                teamPosition: role.toUpperCase(),
                win: index % 3 !== 0,
                gameEndedInEarlySurrender: false
              }
            ]
          }
        }
      }) as LcuOrSgpGameSummary
  )
}

/** Made-up other accounts of the made-up player, for the "these are mine too" control. */
export function createOwnAccountsFixture(now = Date.now()): DraftOwnAccount[] {
  return [
    { puuid: 'own-b', displayName: '小号一#NA1', lastSeenAt: now - 2 * 86_400_000, linked: true },
    { puuid: 'own-c', displayName: '小号二#NA1', lastSeenAt: now - 9 * 86_400_000, linked: false }
  ]
}

/**
 * Made-up champion select records for the scoreboard preview: `count` mid lane selects in which
 * the guess, the pick and the result follow a fixed pattern. Not anybody's games.
 */
export function createRecordsFixture(count: number, now = Date.now()): DraftAdviceRecordDto[] {
  return Array.from({ length: count }, (_, index): DraftAdviceRecordDto => {
    const actual = [4, 115, 84, 112][index % 4]
    const guess = index % 5 === 4 ? 517 : actual
    const pick = index % 3 === 2 ? 61 : [238, 103][index % 2]
    const finished = index > 0
    const createdAt = now - index * 5 * 3_600_000
    const enemyChampionIds = [54, 517, actual, 202, 111]
    const result = index % 7 === 6 ? 'remake' : index % 5 < 3 ? 'win' : 'loss'
    return {
      id: index + 1,
      createdAt,
      completedAt: finished ? createdAt + 1_800_000 : undefined,
      queueId: index % 6 === 5 ? 440 : 420,
      gameId: 9000 + index,
      status: finished ? 'done' : 'pending',
      advice: sanitizeDraftAdviceSnapshot({
        queueId: index % 6 === 5 ? 440 : 420,
        mode: 'blind',
        role: 'middle',
        ban: {
          final: [4, 84, 55].map((championId) => ({ championId, reason: 'lane', score: 1 })),
          own: [index % 2 ? 55 : 126],
          ownSeen: [[4, 84, 55].map((championId) => ({ championId, reason: 'lane', score: 1 }))],
          done: true
        },
        pick: {
          atLock: { championId: pick, role: 'middle' },
          turnAt: createdAt + 60000,
          lockedAt: createdAt + 75000,
          atTurn: [238, 103, 517].map((championId) => ({ championId, kind: 'own', score: 0.02 })),
          own: pick
        },
        opponent: {
          // Every fourth select I locked in before the lane opponent had shown.
          atLock:
            index % 4 === 3 ? null : { championId: guess, source: 'locked', probability: 0.9 },
          final: { championId: index % 9 === 8 ? 517 : actual, source: 'locked', probability: 0.95 }
        },
        enemyPicks: enemyChampionIds,
        allBans: [126, 64, 53, 39, 117, 81, 89, 91, 22, index % 2 ? 55 : 1]
      })!,
      outcome: finished
        ? {
            result,
            ownChampionId: pick,
            playedRole: 'middle',
            laneOpponentChampionId: actual,
            enemyChampionIds
          }
        : null
    }
  })
}

/** What the short strip shows in the ban phase and once the lane opponent has locked in. */
export function createSummaryFixture(
  phase: 'ban' | 'pick' | 'locked' | 'loading'
): DraftAdviceSummary {
  const picking = phase === 'pick' || phase === 'locked'
  return {
    queueId: 420,
    mode: 'blind',
    role: 'middle',
    banState: picking ? 'finished' : 'active',
    bans:
      phase === 'loading'
        ? null
        : picking
          ? []
          : [
              { championId: 4, reason: 'lane', laneShare: 0.118, winRate: 0.516 },
              { championId: 84, reason: 'lane', laneShare: 0.093, winRate: 0.496 },
              { championId: 55, reason: 'strength', laneShare: 0.047, winRate: 0.524 }
            ],
    picks: (phase === 'locked' ? [103] : [103, 238, 517]).map((championId, index) => ({
      championId,
      kind: index === 2 ? ('mastery' as const) : ('own' as const),
      ranked: phase !== 'loading',
      outlook: (['favorable', 'even', 'unfavorable'] as const)[index],
      versus: picking
        ? { championId: 4, winRate: [0.507, 0.496, 0.47][index], games: [2509, 1611, 1700][index] }
        : null
    })),
    ownPick: phase === 'locked' ? 103 : 0,
    opponents: picking ? [{ championId: 4, probability: 0.93 }] : [],
    opponentSource: picking ? 'locked' : 'lane',
    statistics: phase === 'loading' ? 'loading' : 'ready'
  }
}
