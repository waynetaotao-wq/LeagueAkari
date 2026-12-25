import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import type { Game } from '@shared/types/league-client/match-history'
import type {
  DetailedParticipantFrame,
  SgpGameDetailsLol,
  SgpGameSummaryLol,
  SgpParticipantLol
} from '@shared/types/sgp/match-history'

// [lolps] 赛后小结弹窗的合成对局：测试和 Storybook 预览共用。数字全是编的，不来自任何真实对局。

export const POST_GAME_FIXTURE_PUUID = 'fixture-me'
/** 电脑玩家在战绩里共用的标识。 */
export const POST_GAME_FIXTURE_BOT_PUUID = '00000000-0000-0000-0000-000000000000'

export interface PostGameFixtureOptions {
  source?: 'sgp' | 'lcu'
  gameId?: number
  queueId?: number
  gameMode?: string
  mapId?: number
  /** Seconds. */
  duration?: number
  /** Epoch milliseconds; later games need a later start. */
  gameCreation?: number
  win?: boolean
  remake?: boolean
  /** The other side is played by bots that share one account id and have no Riot ID. */
  bots?: boolean
}

const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
const CHAMPIONS = [86, 64, 238, 51, 412, 122, 121, 103, 222, 117]
const NAMES = [
  'Quill',
  'Marrow',
  'Nightfall',
  'Tamsin',
  'Oriel',
  'Brask',
  'Vex',
  'Sable',
  'Juno',
  'Pim'
]
const KDA = [
  [3, 4, 6],
  [6, 3, 9],
  [11, 2, 5],
  [7, 5, 6],
  [1, 6, 14],
  [4, 6, 3],
  [5, 7, 6],
  [6, 5, 4],
  [4, 6, 5],
  [1, 4, 9]
]

function players(options: PostGameFixtureOptions) {
  const win = options.win ?? true
  const minutes = (options.duration ?? 1680) / 60
  return CHAMPIONS.map((championId, index) => {
    const isMine = index < 5
    const isBot = !isMine && options.bots === true
    const role = ROLES[index % 5]
    const [kills, deaths, assists] = options.remake ? [0, 0, 0] : KDA[index]
    const isSupport = role === 'UTILITY'
    const isJungle = role === 'JUNGLE'
    return {
      participantId: index + 1,
      // 本人排在中路。
      puuid:
        index === 2
          ? POST_GAME_FIXTURE_PUUID
          : isBot
            ? POST_GAME_FIXTURE_BOT_PUUID
            : `fixture-${index + 1}`,
      gameName: isBot ? '' : NAMES[index],
      tagLine: isBot ? '' : 'TEST',
      championId,
      role,
      teamId: isMine ? 100 : 200,
      win: isMine ? win : !win,
      kills,
      deaths,
      assists,
      level: Math.round(6 + minutes * 0.35 + kills * 0.2),
      damage: Math.round(minutes * (isSupport ? 260 : 620) + kills * 900),
      damageTaken: Math.round(minutes * (role === 'TOP' || isJungle ? 900 : 520) + deaths * 700),
      gold: Math.round(minutes * (isSupport ? 260 : 390) + kills * 300 + assists * 90),
      minions: isSupport
        ? Math.round(minutes * 1.1)
        : isJungle
          ? Math.round(minutes * 0.8)
          : Math.round(minutes * 7.2),
      jungle: isJungle ? Math.round(minutes * 5.5) : 0,
      vision: Math.round(minutes * (isSupport ? 2.3 : 0.8)),
      turretDamage: isSupport ? 400 : 1800 + kills * 250,
      cc: isSupport ? 34 : 12
    }
  })
}

type Player = ReturnType<typeof players>[number]

function sgpParticipant(player: Player, remake: boolean) {
  return {
    participantId: player.participantId,
    puuid: player.puuid,
    riotIdGameName: player.gameName,
    riotIdTagline: player.tagLine,
    summonerName: player.gameName,
    profileIcon: 29,
    championId: player.championId,
    teamPosition: player.role,
    individualPosition: player.role,
    teamId: player.teamId,
    playerSubteamId: 0,
    subteamPlacement: 0,
    item0: 0,
    item1: 0,
    item2: 0,
    item3: 0,
    item4: 0,
    item5: 0,
    item6: 0,
    roleBoundItem: 0,
    playerAugment1: 0,
    playerAugment2: 0,
    playerAugment3: 0,
    playerAugment4: 0,
    playerAugment5: 0,
    playerAugment6: 0,
    spell1Id: 4,
    spell2Id: 14,
    perks: { statPerks: { defense: 0, flex: 0, offense: 0 }, styles: [] },
    champLevel: player.level,
    kills: player.kills,
    deaths: player.deaths,
    assists: player.assists,
    totalDamageDealtToChampions: player.damage,
    physicalDamageDealtToChampions: player.damage,
    magicDamageDealtToChampions: 0,
    trueDamageDealtToChampions: 0,
    totalDamageTaken: player.damageTaken,
    physicalDamageTaken: player.damageTaken,
    magicDamageTaken: 0,
    trueDamageTaken: 0,
    damageSelfMitigated: Math.round(player.damageTaken * 0.8),
    goldEarned: player.gold,
    goldSpent: Math.round(player.gold * 0.92),
    neutralMinionsKilled: player.jungle,
    totalMinionsKilled: player.minions,
    win: player.win,
    gameEndedInEarlySurrender: remake,
    gameEndedInSurrender: false,
    teamEarlySurrendered: false,
    damageDealtToTurrets: player.turretDamage,
    damageDealtToObjectives: player.turretDamage * 2,
    totalHeal: 1200,
    visionScore: player.vision,
    timeCCingOthers: player.cc,
    totalTimeSpentDead: player.deaths * 28,
    totalDamageShieldedOnTeammates: 0,
    totalHealsOnTeammates: 0,
    turretTakedowns: 1,
    firstBloodKill: false,
    largestKillingSpree: Math.min(player.kills, 4),
    doubleKills: player.kills >= 6 ? 1 : 0,
    tripleKills: 0,
    quadraKills: 0,
    pentaKills: 0,
    allInPings: 0,
    assistMePings: 0,
    basicPings: 0,
    commandPings: 0,
    dangerPings: 0,
    enemyMissingPings: 0,
    enemyVisionPings: 0,
    getBackPings: 0,
    holdPings: 0,
    needVisionPings: 0,
    onMyWayPings: 0,
    pushPings: 0,
    retreatPings: 0,
    visionClearedPings: 0,
    challenges: { soloKills: player.kills >= 6 ? 2 : 0 }
  } as unknown as SgpParticipantLol
}

function lcuStats(player: Player, remake: boolean) {
  return {
    playerSubteamId: 0,
    subteamPlacement: 0,
    item0: 0,
    item1: 0,
    item2: 0,
    item3: 0,
    item4: 0,
    item5: 0,
    item6: 0,
    roleBoundItem: 0,
    playerAugment1: 0,
    playerAugment2: 0,
    playerAugment3: 0,
    playerAugment4: 0,
    playerAugment5: 0,
    playerAugment6: 0,
    perk0: 0,
    perk1: 0,
    perk2: 0,
    perk3: 0,
    perk4: 0,
    perk5: 0,
    perkPrimaryStyle: 0,
    perkSubStyle: 0,
    champLevel: player.level,
    kills: player.kills,
    deaths: player.deaths,
    assists: player.assists,
    totalDamageDealtToChampions: player.damage,
    physicalDamageDealtToChampions: player.damage,
    magicDamageDealtToChampions: 0,
    trueDamageDealtToChampions: 0,
    totalDamageTaken: player.damageTaken,
    physicalDamageTaken: player.damageTaken,
    magicalDamageTaken: 0,
    trueDamageTaken: 0,
    damageSelfMitigated: Math.round(player.damageTaken * 0.8),
    goldEarned: player.gold,
    goldSpent: Math.round(player.gold * 0.92),
    neutralMinionsKilled: player.jungle,
    totalMinionsKilled: player.minions,
    win: player.win,
    gameEndedInEarlySurrender: remake,
    gameEndedInSurrender: false,
    teamEarlySurrendered: false,
    totalDamageDealtToTurrets: player.turretDamage,
    damageDealtToTurrets: player.turretDamage,
    damageDealtToObjectives: player.turretDamage * 2,
    totalHeal: 1200,
    visionScore: player.vision,
    visionWardsBoughtInGame: 1,
    wardsKilled: 2,
    turretKills: 1,
    timeCCingOthers: player.cc,
    firstBloodKill: false,
    largestKillingSpree: Math.min(player.kills, 4),
    doubleKills: player.kills >= 6 ? 1 : 0,
    tripleKills: 0,
    quadraKills: 0,
    pentaKills: 0
  }
}

/** One finished game in the shape of the given source, seen from `POST_GAME_FIXTURE_PUUID`. */
export function createPostGameSummary(options: PostGameFixtureOptions = {}): LcuOrSgpGameSummary {
  const gameId = options.gameId ?? 880_001
  const remake = options.remake === true
  const basics = {
    gameId,
    gameCreation: options.gameCreation ?? 1_790_000_000_000,
    gameDuration: remake ? 215 : (options.duration ?? 1680),
    gameMode: options.gameMode ?? 'CLASSIC',
    gameType: 'MATCHED_GAME',
    gameVersion: '16.24.1',
    mapId: options.mapId ?? 11,
    queueId: options.queueId ?? 420,
    endOfGameResult: 'GameComplete'
  }
  const roster = players(options)

  if (options.source === 'lcu') {
    return {
      gameId,
      source: 'lcu',
      data: {
        ...basics,
        participants: roster.map((player) => ({
          participantId: player.participantId,
          teamId: player.teamId,
          championId: player.championId,
          spell1Id: 4,
          spell2Id: 14,
          stats: lcuStats(player, remake)
        })),
        participantIdentities: roster.map((player) => ({
          participantId: player.participantId,
          player: {
            puuid: player.puuid,
            gameName: player.gameName,
            tagLine: player.tagLine,
            summonerName: player.gameName,
            profileIcon: 29
          }
        })),
        teams: []
      } as unknown as Game
    }
  }

  return {
    gameId,
    source: 'sgp',
    data: {
      metadata: {
        product: 'LOL',
        tags: [],
        participants: roster.map((player) => player.puuid),
        timestamp: '2026-12-01T00:00:00Z',
        data_version: '2',
        info_type: 'summary',
        match_id: `FIXTURE_${gameId}`,
        private: false
      },
      json: {
        ...basics,
        gameEndTimestamp: basics.gameCreation + basics.gameDuration * 1000,
        gameName: '',
        gameStartTimestamp: basics.gameCreation,
        participants: roster.map((player) => sgpParticipant(player, remake)),
        platformId: 'FIXTURE',
        seasonId: 16,
        teams: [],
        tournamentCode: ''
      }
    } as SgpGameSummaryLol
  }
}

/**
 * The server timeline that belongs to an SGP summary of `createPostGameSummary`: one frame a
 * minute and no events. Enough for the review studio to read the game and reduce it to its
 * per-game numbers.
 *
 * @param options.csPerMinute the logged-in player's minions a minute; everybody else gets 7
 */
export function createPostGameTimeline(
  summary: SgpGameSummaryLol,
  options: { csPerMinute?: number } = {}
): SgpGameDetailsLol {
  const { gameId, gameDuration, participants } = summary.json
  return {
    metadata: { ...summary.metadata, info_type: 'timeline' },
    json: {
      endOfGameResult: 'GameComplete',
      frameInterval: 60_000,
      gameId,
      participants: participants.map(({ participantId, puuid }) => ({ participantId, puuid })),
      frames: Array.from({ length: Math.floor(gameDuration / 60) + 1 }, (_, minute) => ({
        timestamp: minute * 60_000,
        events: [],
        participantFrames: Object.fromEntries(
          participants.map((participant) => [
            String(participant.participantId),
            {
              participantId: participant.participantId,
              totalGold: 500 + minute * 320,
              minionsKilled:
                minute *
                (participant.puuid === POST_GAME_FIXTURE_PUUID ? (options.csPerMinute ?? 7) : 7),
              jungleMinionsKilled: 0,
              position: { x: 7000 + participant.participantId * 10, y: 7000 },
              level: Math.min(18, 1 + Math.floor(minute / 2)),
              xp: minute * 400,
              championStats: { health: 800 }
            } as DetailedParticipantFrame
          ])
        )
      }))
    }
  }
}
