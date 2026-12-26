import {
  type AkariAchievement,
  computeAkariAchievements
} from '@renderer-shared/components/match-card/utils/akari-achievements'
import {
  type AkariGameTag,
  type AkariPositionWeights,
  type AkariScoreMode,
  type AkariScorePosition,
  computeAkariScores,
  resolveAkariScoreMode
} from '@renderer-shared/components/match-card/utils/akari-score'
import { buildAkariScoreInputs } from '@renderer-shared/components/match-card/utils/akari-score-input'
import { toBasicInfo } from '@shared/data-adapter/match-history/match-basic'
import { toParticipants } from '@shared/data-adapter/match-history/participants'
import type { LcuOrSgpGameSummary } from '@shared/data-adapter/wrapper'
import { isRankLogRemake } from '@shared/shards/rank-log'

// [lolps] 赛后小结弹窗：把一局的摘要整理成界面要显示的内容。纯计算，不碰任何状态。

const BOT_ID_PREFIX = 'bot:'

/**
 * 电脑玩家没有自己的账号：战绩里它们共用同一个标识（全 0、BOT 或干脆为空）。
 * 评分、名次和列表的行都按账号区分，共用标识会让几个电脑的分数互相覆盖、名次全是同一个。
 * 这里给每个共用或缺失的标识换成本局内唯一的一个（按参与者序号），真人的标识原样不动。
 */
export function withUniqueParticipantIds(summary: LcuOrSgpGameSummary): LcuOrSgpGameSummary {
  const ids: unknown[] =
    summary.source === 'sgp'
      ? (summary.data.json?.participants ?? []).map((participant) => participant.puuid)
      : (summary.data.participantIdentities ?? []).map((identity) => identity.player?.puuid)
  const counts = new Map<unknown, number>()
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
  const isShared = (id: unknown) =>
    typeof id !== 'string' ||
    !id ||
    id === 'BOT' ||
    /^0+(-0+)*$/.test(id) ||
    (counts.get(id) ?? 0) > 1
  if (!ids.some(isShared)) return summary

  if (summary.source === 'sgp') {
    return {
      ...summary,
      data: {
        ...summary.data,
        json: {
          ...summary.data.json,
          participants: summary.data.json.participants.map((participant) =>
            isShared(participant.puuid)
              ? { ...participant, puuid: `${BOT_ID_PREFIX}${participant.participantId}` }
              : participant
          )
        }
      }
    }
  }
  return {
    ...summary,
    data: {
      ...summary.data,
      participantIdentities: summary.data.participantIdentities.map((identity) =>
        isShared(identity.player?.puuid)
          ? {
              ...identity,
              player: { ...identity.player, puuid: `${BOT_ID_PREFIX}${identity.participantId}` }
            }
          : identity
      )
    }
  }
}

export interface PostGameRow {
  /** Unique within the game, bots included. */
  id: string
  isMe: boolean
  /** No account of its own: a bot. */
  isBot: boolean
  championId: number
  /** Riot ID; empty for a bot without a name. */
  name: string
  kills: number
  deaths: number
  assists: number
  /** null when the game is not rated: an early surrender or a remake. */
  rating: number | null
  position: AkariScorePosition
  badge: 'MVP' | 'SVP' | null
  /** Place among all ten by rating; 0 when not rated. */
  rank: number
  tag: AkariGameTag | null
  achievements: AkariAchievement[]
  win: boolean
}

export interface PostGameTeam {
  key: string
  isMine: boolean
  win: boolean
  kills: number
  deaths: number
  assists: number
  /** Best rating first. */
  rows: PostGameRow[]
}

export interface PostGameView {
  gameId: number
  queueId: number
  /** Seconds. */
  duration: number
  mode: AkariScoreMode
  source: LcuOrSgpGameSummary['source']
  /** 重开 / 中止：没有胜负，不评分，不发成就。 */
  remake: boolean
  /** Not rated: an early surrender or a remake. */
  unrated: boolean
  me: PostGameRow
  /** The player's own team first. */
  teams: PostGameTeam[]
}

export type PostGameViewResult =
  | { ok: true; view: PostGameView }
  /** 数据到了却没有可显示的内容：这个模式暂不支持，或对局数据里没有本人。 */
  | { ok: false; reason: 'unsupported-mode' | 'not-in-game' | 'unreadable' }

/** What the popup shows for one game, seen by the logged-in player. Never throws. */
export function buildPostGameView(
  original: LcuOrSgpGameSummary,
  myPuuid: string,
  weights: AkariPositionWeights
): PostGameViewResult {
  try {
    const summary = withUniqueParticipantIds(original)
    const basicInfo = toBasicInfo(summary)
    const mode = resolveAkariScoreMode(basicInfo)
    if (!basicInfo.isTwoTeam || !mode) return { ok: false, reason: 'unsupported-mode' }

    const participants = toParticipants(summary, basicInfo)
    const me = participants.find((participant) => participant.puuid === myPuuid)
    if (!me) return { ok: false, reason: 'not-in-game' }

    const { inputs, earlySurrender } = buildAkariScoreInputs(summary, participants)
    const scores = computeAkariScores(
      inputs,
      basicInfo.gameDuration,
      { earlySurrender, mode },
      weights
    )
    const achievements = computeAkariAchievements(inputs, basicInfo.gameDuration)
    const remake = isRankLogRemake(basicInfo.endOfGameResult, earlySurrender)

    const rowOf = (participant: (typeof participants)[number]): PostGameRow => {
      const score = scores.byPuuid.get(participant.puuid)
      return {
        id: participant.puuid,
        isMe: participant.puuid === myPuuid,
        isBot: participant.puuid.startsWith(BOT_ID_PREFIX),
        championId: participant.championId,
        name:
          participant.gameName && participant.tagLine
            ? `${participant.gameName}#${participant.tagLine}`
            : (participant.gameName ?? ''),
        kills: participant.kills,
        deaths: participant.deaths,
        assists: participant.assists,
        // 重开的对局只打了几分钟：分数、名次和标签都没有意义。
        rating: remake ? null : (score?.rating ?? null),
        position: score?.position ?? 'UNKNOWN',
        badge: remake ? null : (score?.badge ?? null),
        rank: remake ? 0 : (score?.rank ?? 0),
        tag: remake ? null : (score?.tag ?? null),
        achievements: remake ? [] : (achievements.get(participant.puuid) ?? []),
        win: participant.win
      }
    }

    const teams = [...new Set(participants.map((participant) => participant.teamIdentifier))]
      .map((key): PostGameTeam => {
        const members = participants.filter((participant) => participant.teamIdentifier === key)
        const sum = (pick: (participant: (typeof members)[number]) => number) =>
          members.reduce((total, participant) => total + pick(participant), 0)
        return {
          key,
          isMine: key === me.teamIdentifier,
          win: members[0]?.win ?? false,
          kills: sum((participant) => participant.kills),
          deaths: sum((participant) => participant.deaths),
          assists: sum((participant) => participant.assists),
          rows: members
            .map(rowOf)
            .sort(
              (a, b) => (a.rank || Number.MAX_SAFE_INTEGER) - (b.rank || Number.MAX_SAFE_INTEGER)
            )
        }
      })
      .sort((a, b) => Number(b.isMine) - Number(a.isMine))

    return {
      ok: true,
      view: {
        gameId: basicInfo.gameId,
        queueId: basicInfo.queueId,
        duration: basicInfo.gameDuration,
        mode,
        source: basicInfo.dataSource,
        remake,
        unrated: remake || scores.skipped !== null,
        me: rowOf(me),
        teams
      }
    }
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
}
