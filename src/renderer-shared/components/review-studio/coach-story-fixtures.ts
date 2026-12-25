import type { ChampionDataDetails } from '@shared/data-adapter/champion-data'
import type {
  ChampDetails,
  ChampionSimple,
  Item,
  Perk,
  Style,
  SummonerSpell
} from '@shared/types/league-client/game-data'

import { parseReviewMatch } from './analysis'
import { isReviewCoreItem } from './match-facts'
import { classifyReviewItem } from './match-report'
import {
  addReviewEvent,
  createReviewFixture,
  reviewBuilding,
  reviewLevelUp,
  reviewMonster,
  reviewPurchase,
  reviewSkill,
  reviewTakedown,
  reviewWard,
  reviewWardKill
} from './test-fixtures'
import type { ReviewMatch } from './types'

// [lolps] 教练页预览和测试用的演示数据：一局带完整报告的对局、同一个人更早的几局、一份删减过的
// 符文书和装备表，以及替身统计来源的回答。全部是编的，文字只需要长得像客户端里的说明。

export const COACH_STORY_PUUID = 'player-8'
export const COACH_STORY_SERVER = 'COACH_STORY'
export const COACH_STORY_PATCH = '16.22'

const stats = (...lines: string[]) =>
  `<mainText><stats>${lines.join('<br>')}</stats><br><br></mainText>`
export const COACH_STORY_ITEMS = Object.fromEntries(
  [
    {
      id: 1055,
      name: '多兰之刃',
      description: stats('<attention> 10</attention> 攻击力', '<attention> 80</attention> 生命值'),
      priceTotal: 450,
      from: [] as number[],
      categories: ['Damage']
    },
    {
      id: 1036,
      name: '长剑',
      description: stats('<attention> 10</attention> 攻击力'),
      priceTotal: 350,
      from: [] as number[],
      categories: ['Damage']
    },
    {
      id: 3158,
      name: '明朗之靴',
      description: stats(
        '<attention> 10</attention> 技能急速',
        '<attention> 45</attention> 移动速度'
      ),
      priceTotal: 900,
      from: [1001],
      categories: ['Boots']
    },
    {
      id: 6699,
      name: '幽梦之灵',
      description:
        '<mainText><stats><attention> 55</attention> 攻击力<br><attention>18</attention> 穿甲</stats><br><br><active>幽影疾步</active><br>获得<speed>0移动速度</speed>，持续6秒。</mainText>',
      priceTotal: 3000,
      from: [1036, 1036],
      categories: ['Damage']
    }
  ].map((item) => [item.id, item as unknown as Item])
)

const rune = (id: number, name: string, text: string, stat?: string) => ({
  id,
  name,
  shortDesc: text,
  longDesc: text,
  endOfGameStatDescs: stat ? [stat] : []
})
export const COACH_STORY_PERKS = Object.fromEntries(
  [
    rune(
      8112,
      '电刑',
      '3秒内命中同一英雄三次，造成额外<b>自适应伤害</b>。<br>冷却时间：20秒',
      '已造成伤害合计：@eogvar1@'
    ),
    rune(
      8128,
      '黑暗收割',
      '对生命值低于50%的英雄造成额外伤害并收割灵魂。<br>冷却时间：35秒',
      '已造成伤害合计：@eogvar1@'
    ),
    rune(8143, '猛然冲击', '位移或脱离潜行后，下一次伤害造成额外真实伤害。', '额外伤害：@eogvar1@'),
    rune(8126, '恶意中伤', '伤害行动受限的英雄时造成额外真实伤害。', '总伤害：@eogvar1@'),
    rune(
      8140,
      '恐怖纪念品',
      '每次参与击杀收集一个纪念品，提供饰品急速。',
      '已收集纪念品：@eogvar1@'
    ),
    rune(8137, '第六感', '感知附近没有被发现的守卫。', '已感知守卫：@eogvar1@'),
    rune(8106, '终极猎人', '大招获得技能急速，每层赏金猎人再提高一些。', '总叠加层数：@eogvar1@'),
    rune(8135, '寻宝猎人', '首次击杀每名敌方英雄时获得额外金币。', '已搜集金钱：@eogvar1@'),
    rune(
      8369,
      '先攻',
      '率先对英雄出手时造成额外伤害并获得金币。<br>冷却时间：25-15秒',
      '造成伤害：@eogvar1@'
    ),
    rune(
      8304,
      '神奇之鞋',
      '12分钟时获得一双免费的鞋子。',
      '鞋子送达时间：@eogvar1@:@eogvar2@@eogvar3@'
    ),
    rune(8306, '海克斯科技闪现罗网', '闪现冷却时可以引导一次海克斯闪现。'),
    rune(8345, '饼干配送', '每2分钟获得一块饼干，直到6分钟。', '已获得干粮：@eogvar1@'),
    rune(8313, '三重补药', '在3、6、9级各获得一瓶药剂。'),
    rune(8347, '星界洞悉', '+18 召唤师技能急速，+10 装备急速。'),
    rune(8316, '多面手', '每从装备获得一种不同的属性，获得技能急速。'),
    rune(5008, '适应之力', '+9 适应之力'),
    rune(5005, '攻击速度', '+10% 攻击速度'),
    rune(5007, '技能急速', '+8 技能急速'),
    rune(5010, '移动速度', '+2.5% 移动速度'),
    rune(5001, '成长生命值', '+10-180 生命值（随等级提升）'),
    rune(5011, '生命值', '+65 生命值'),
    rune(5013, '韧性和减速抗性', '+15% 韧性和减速抗性')
  ].map((entry) => [entry.id, entry as unknown as Perk])
)
const runeSlot = (type: string, perks: number[]) => ({ type, slotLabel: '', perks })
const SHARD_SLOTS = [
  runeSlot('kStatMod', [5008, 5005, 5007]),
  runeSlot('kStatMod', [5008, 5010, 5001]),
  runeSlot('kStatMod', [5011, 5013, 5001])
]
export const COACH_STORY_STYLES = {
  8100: {
    id: 8100,
    name: '主宰',
    tooltip: '爆发伤害与接近目标',
    slots: [
      runeSlot('kKeyStone', [8112, 8128]),
      runeSlot('kMixedRegularSplashable', [8126, 8143]),
      runeSlot('kMixedRegularSplashable', [8137, 8140]),
      runeSlot('kMixedRegularSplashable', [8135, 8106]),
      ...SHARD_SLOTS
    ]
  },
  8300: {
    id: 8300,
    name: '启迪',
    tooltip: '创造性的工具与打破规则',
    slots: [
      runeSlot('kKeyStone', [8369]),
      runeSlot('kMixedRegularSplashable', [8306, 8304]),
      runeSlot('kMixedRegularSplashable', [8313, 8345]),
      runeSlot('kMixedRegularSplashable', [8347, 8316]),
      ...SHARD_SLOTS
    ]
  }
} as unknown as Record<number, Style>
export const COACH_STORY_SPELLS = Object.fromEntries(
  [
    { id: 4, name: '闪现', cooldown: 300, description: '向光标方向传送一小段距离。' },
    { id: 12, name: '传送', cooldown: 300, description: '引导后传送到友方单位身边。' },
    { id: 14, name: '引燃', cooldown: 180, description: '持续造成真实伤害，并降低目标受到的治疗。' }
  ].map((spell) => [spell.id, { ...spell, gameModes: ['CLASSIC'] } as unknown as SummonerSpell])
)
/** The ten champions of the reviewed game: own side first, in the order of the fixture. */
const CHAMPIONS = [
  [238, '劫', ['assassin']],
  [122, '德莱厄斯', ['fighter', 'tank']],
  [64, '李青', ['fighter', 'assassin']],
  [51, '凯特琳', ['marksman']],
  [412, '锤石', ['support', 'tank']],
  [103, '阿狸', ['mage', 'assassin']],
  [114, '菲奥娜', ['fighter']],
  [59, '嘉文四世', ['tank', 'fighter']],
  [222, '金克丝', ['marksman']],
  [117, '璐璐', ['support', 'mage']]
] as const
export const COACH_STORY_CHAMPIONS = Object.fromEntries(
  CHAMPIONS.map(([id, name, roles]) => [id, { id, name, roles } as unknown as ChampionSimple])
)

/** A stand-in for the client's full champion entry: the coach reads the kits from these. */
export function coachStoryChampionDetails(id: number): ChampDetails {
  const champion = CHAMPIONS.find(([championId]) => championId === id)
  const name = champion?.[1] ?? `英雄 ${id}`
  const roles: readonly string[] = champion?.[2] ?? []
  const mage = roles.includes('mage')
  return {
    id,
    name,
    tacticalInfo: {
      style: 1,
      difficulty: 2,
      damageType: mage ? 'kMagic' : 'kPhysical',
      attackType: roles.includes('marksman') || mage ? 'ranged' : 'melee'
    },
    playstyleInfo: { damage: 3, durability: 1, crowdControl: 2, mobility: 2, utility: 1 },
    passive: { name: `${name}的被动`, description: '演示用的被动说明。' },
    spells: (['q', 'w', 'e', 'r'] as const).map((spellKey, index) => ({
      spellKey,
      name: `${name}的 ${spellKey.toUpperCase()}`,
      description: '演示用的技能说明。',
      cooldownCoefficients: index === 3 ? [120, 100, 80, 80, 80, 80] : [8, 8, 8, 8, 8, 8],
      maxLevel: index === 3 ? 3 : 5
    }))
  } as unknown as ChampDetails
}

const performance = (games: number, wins: number, pickRate: number | null = null) => ({
  games,
  wins,
  winRate: wins / games,
  pickRate,
  rank: null,
  averagePlacement: null,
  firstPlaceRate: null
})
/** What the stand-in statistics source says about one champion in the middle lane. */
export function coachStoryStatistics(championId: number, patch: string): ChampionDataDetails {
  return {
    metadata: { source: 'opgg', mode: 'ranked', patch, dataDate: null, updatedAt: null },
    championId,
    summary: {
      championId,
      position: 'middle',
      performance: {
        games: 16_860,
        wins: null,
        winRate: 0.504,
        pickRate: 0.073,
        banRate: null,
        kda: null,
        rank: null,
        rankChange: null,
        strengthTier: null,
        averagePlacement: null,
        firstPlaceRate: null
      },
      counterChampionIds: []
    },
    sections: {
      matchups: [
        { championId: 103, relationship: 'unknown' as const, performance: performance(260, 128) }
      ],
      summonerSpells: [
        { spellIds: [4, 14], performance: performance(11_900, 6045, 0.78) },
        { spellIds: [4, 12], performance: performance(2360, 1138, 0.155) }
      ],
      runePages: [
        {
          primaryStyleId: 8300,
          secondaryStyleId: 8100,
          primaryRuneIds: [8369, 8304, 8345, 8347],
          secondaryRuneIds: [8143, 8106],
          statShardIds: [5008, 5008, 5011],
          performance: performance(8420, 4336, 0.5)
        },
        {
          primaryStyleId: 8100,
          secondaryStyleId: 8300,
          primaryRuneIds: [8112, 8143, 8140, 8106],
          secondaryRuneIds: [8304, 8345],
          statShardIds: [5008, 5008, 5011],
          performance: performance(1660, 754, 0.1)
        }
      ],
      itemBuilds: [
        {
          slot: 'starting',
          options: [{ itemIds: [1055], performance: performance(6850, 3473, 0.44) }]
        },
        {
          slot: 'boots',
          options: [{ itemIds: [3158], performance: performance(12_100, 6232, 0.8) }]
        },
        { slot: 'last', options: [{ itemIds: [6699], performance: performance(9180, 4856) }] }
      ]
    }
  }
}

const selection = (perk: number, var1 = 0) => ({ perk, var1, var2: 0, var3: 0 })
/** Kills, deaths and assists as the four kills of the invented game add up, by participant. */
const SCORES: Record<number, { kills: number; deaths: number; assists: number }> = {
  8: { kills: 2, deaths: 2, assists: 0 },
  3: { kills: 1, deaths: 1, assists: 1 },
  9: { kills: 1, deaths: 1, assists: 1 },
  2: { kills: 0, deaths: 0, assists: 1 },
  10: { kills: 0, deaths: 0, assists: 1 },
  7: { kills: 0, deaths: 0, assists: 1 }
}

/**
 * One invented 28-minute game of a mid laner: a solo kill, two deaths, a lost dragon, a tower
 * and three shop trips, with runes, spells and items for all ten players. `index` 0 is the
 * reviewed game; higher numbers are earlier games of the same player with slightly other numbers.
 */
function coachStoryFixture(index: number) {
  const win = index % 3 === 1
  const fixture = createReviewFixture({ gameId: 70_000 + index, win, duration: 1680 })
  const { summary, details } = fixture
  summary.json.gameCreation = Date.UTC(2026, 10, 12, 20) - index * 5_400_000
  summary.json.gameVersion = `${COACH_STORY_PATCH}.1`
  summary.json.participants.forEach((participant, slot) => {
    const own = participant.participantId === 8
    Object.assign(participant, {
      championId: CHAMPIONS[slot][0],
      ...(SCORES[participant.participantId] ?? { kills: 0, deaths: 0, assists: 0 }),
      champLevel: 13 + (slot % 4),
      totalMinionsKilled: 150 + slot * 9 + (own ? index * 3 : 0),
      neutralMinionsKilled: slot % 5 === 2 ? 120 : 4,
      goldEarned: 9000 + slot * 420 + (own ? index * 90 : 0),
      goldSpent: 8600 + slot * 400,
      totalDamageDealtToChampions: 12_000 + slot * 1500 + (own ? index * 400 : 0),
      physicalDamageDealtToChampions: 9000 + slot * 900,
      magicDamageDealtToChampions: 2400 + slot * 500,
      trueDamageDealtToChampions: 600 + slot * 100,
      totalDamageTaken: 14_000 + slot * 900,
      physicalDamageTaken: 6000 + slot * 400,
      magicDamageTaken: 7000 + slot * 400,
      trueDamageTaken: 1000 + slot * 100,
      visionScore: 14 + slot * 3,
      wardsPlaced: 6 + slot,
      wardsKilled: slot % 3,
      visionWardsBoughtInGame: slot % 3,
      totalTimeSpentDead: 60 + slot * 12,
      item0: 6699,
      item1: 3158,
      item2: 1036,
      spell1Id: 4,
      spell2Id: slot % 2 ? 12 : 14,
      spell1Casts: 90 + slot,
      spell2Casts: 40 + slot,
      spell3Casts: 55 + slot,
      spell4Casts: 8,
      summoner1Casts: 4,
      summoner2Casts: 3,
      perks: {
        statPerks: { offense: 5008, flex: 5008, defense: 5011 },
        styles: [
          {
            description: 'primaryStyle',
            style: 8100,
            selections: [
              selection(8112, 1400 + index * 60),
              selection(8143, 900),
              selection(8140, 9),
              selection(8106, 5)
            ]
          },
          {
            description: 'subStyle',
            style: 8300,
            selections: [selection(8304), selection(8345, 3)]
          }
        ]
      },
      challenges: {
        soloKills: own ? 1 : 0,
        skillshotsHit: 30 + slot,
        skillshotsDodged: 20 + slot,
        turretPlatesTaken: slot % 4
      }
    })
  })
  for (const frame of details.json.frames) {
    const minute = frame.timestamp / 60_000
    const own = frame.participantFrames['8']
    own.minionsKilled = Math.round(minute * (7.4 + (index % 4) * 0.3))
    own.totalGold = Math.round(500 + minute * (340 + (index % 5) * 12))
  }
  for (const event of [
    reviewPurchase(6_000, 1055),
    reviewPurchase(250_000 + index * 4000, 1036),
    reviewPurchase(620_000 + index * 9000, 6699),
    reviewPurchase(905_000, 3158),
    reviewLevelUp(95_000, 2),
    reviewLevelUp(100_000, 2, 3),
    reviewLevelUp(165_000, 3),
    reviewLevelUp(330_000, 6),
    reviewLevelUp(352_000, 6, 3),
    reviewLevelUp(790_000, 11),
    reviewLevelUp(760_000, 11, 3),
    ...[1, 2, 3, 1, 1, 4, 1, 3, 1, 3, 4, 3, 3, 2, 2].map((slot, order) =>
      reviewSkill(20_000 + order * 62_000, slot)
    ),
    reviewWard(130_000),
    reviewWard(420_000, 'CONTROL_WARD'),
    reviewWardKill(505_000),
    reviewTakedown(205_000, 8, 3, {
      position: { x: 7300, y: 7400 },
      received: [
        { participantId: 8, spellSlot: 0, physicalDamage: 310 },
        { participantId: 8, basic: true, physicalDamage: 140 },
        { participantId: 8, spellSlot: 5, spellName: 'summonerdot', trueDamage: 90 }
      ]
    }),
    reviewTakedown(612_000, 3, 8, {
      assists: [9],
      position: { x: 9800, y: 4500 },
      received: [
        { participantId: 3, type: 'CHAMPION', spellSlot: 0, magicDamage: 380 },
        { participantId: 3, type: 'CHAMPION', spellSlot: 3, magicDamage: 420 },
        { participantId: 9, type: 'CHAMPION', basic: true, physicalDamage: 190 }
      ],
      dealt: [{ participantId: 8, type: 'CHAMPION', physicalDamage: 240 }]
    }),
    reviewMonster(650_000, 'DRAGON', 9, { subType: 'FIRE_DRAGON' }),
    reviewBuilding(840_000, 200, 8, { assists: [10] }),
    reviewTakedown(905_000, 8, 9, { assists: [10, 2], position: { x: 9700, y: 4600 } }),
    reviewTakedown(1_190_000, 9, 8, { assists: [3, 7], position: { x: 5200, y: 10_300 } }),
    reviewMonster(1_320_000, 'BARON_NASHOR', 9, { position: { x: 5000, y: 10_400 } })
  ])
    addReviewEvent(details, event)
  addReviewEvent(details, {
    type: 'CHAMPION_SPECIAL_KILL',
    timestamp: 205_000,
    killerId: 8,
    position: { x: 7300, y: 7400 },
    killType: 'KILL_FIRST_BLOOD'
  })
  return fixture
}

function parse(index: number): ReviewMatch {
  const { summary, details } = coachStoryFixture(index)
  const parsed = parseReviewMatch(summary, details, COACH_STORY_PUUID, COACH_STORY_SERVER, {
    coreItem: (itemId) => isReviewCoreItem(COACH_STORY_ITEMS[itemId]),
    itemKind: (itemId) => classifyReviewItem(COACH_STORY_ITEMS[itemId])
  })
  if (!parsed.ok) throw new Error(parsed.reason)
  return parsed.match
}

/** The reviewed game, and eight earlier games of the same player kept on this device. */
export function coachStoryGames(): { match: ReviewMatch; archive: ReviewMatch[] } {
  return { match: parse(0), archive: Array.from({ length: 8 }, (_, index) => parse(index + 1)) }
}
