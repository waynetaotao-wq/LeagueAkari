<template>
  <div style="padding: 12px">
    <div style="display: flex; gap: 12px; align-items: center; margin: 0 16px 12px">
      <NSelect
        v-model:value="scenario"
        :options="scenarios"
        style="width: 280px"
        aria-label="预览场景"
      />
      <span>模拟数据，仅用于布局和交互验证</span>
    </div>
    <DraftAdviceView
      v-if="context && target"
      :key="scenario"
      v-model:selected-role="selectedRole"
      v-model:selected-opponent="selectedOpponent"
      v-model:comfortable="comfortable"
      :context="context"
      :target="target"
      :role="role"
      :histories="histories"
      :bans="[]"
      :blind-bans="scenario === 'loading' ? [] : bans"
      :blind-bans-pending="scenario === 'loading'"
      :picks="picks"
      :champion-names="championNames"
      :pickable-ids="pickableIds"
      :player-names="{}"
      :loading="scenario === 'loading'"
      :history-loading="false"
      :history-statuses="{ [context.self.puuid]: ownGames.length ? 'ready' : 'empty' }"
      :history-scans="{ [context.self.puuid]: { source: 'sgp', scannedCount: ownGames.length } }"
      :failed="scenario === 'noStatistics'"
      :meta-failed="scenario === 'noStatistics'"
      :patch="meta ? meta.patch : null"
      :pooled-patch="scenario === 'newPatch' ? '16.22' : null"
      :lane-statistics="meta"
      :matchup-bracket="scenario === 'loading' ? null : 'all'"
      :loaded-players="0"
      :own-accounts="
        ['linkedAccounts', 'linkedMasteryOnly'].includes(scenario) ? accounts : undefined
      "
      :linked-evidence="linkedEvidence"
      :scoreboard="scoreboard"
      :scoreboard-open="['scoreboardOpen', 'scoreboardFew'].includes(scenario)"
      @link-account="linkAccount"
    />
    <div v-else style="padding: 16px">该模式不显示选人助手</div>
  </div>
</template>

<script setup lang="ts">
import { computeDraftScoreboard } from '@shared/shards/draft-journal/scoreboard'
import { NSelect } from 'naive-ui'
import { computed, ref, watch } from 'vue'

import DraftAdviceView from './DraftAdviceView.vue'
import {
  blindCandidates,
  buildBlindTargetPool,
  opponentChampionId,
  rankBlindBans
} from './blind-model'
import {
  createDraftFixture,
  createMatchupFixture,
  createMetaFixture,
  createOwnAccountsFixture,
  createRecordsFixture,
  historyFixture
} from './fixtures'
import {
  type ChampionMastery,
  DRAFT_HISTORY_QUEUES,
  type DraftRole,
  getDraftContext,
  rankPicks,
  readOwnHistory
} from './model'

/** [lolps] 单双排位 / 灵活排位（对手身份不可见）的预览。全部是模拟数据。 */
const props = withDefaults(defineProps<{ initialScenario?: string }>(), {
  initialScenario: 'banPhase'
})
const scenario = ref(props.initialScenario)
const selectedRole = ref<DraftRole | null>(null)
const selectedOpponent = ref<string | null>(null)
const comfortable = ref<number[] | null>(null)
watch(scenario, () => {
  selectedRole.value = null
  selectedOpponent.value = null
  comfortable.value = null
})
const scenarios = [
  { label: '单双 · 禁用阶段（没亮英雄）', value: 'banPhase' },
  { label: '单双 · 禁用阶段（已亮出劫）', value: 'banHover' },
  { label: '单双 · 队友正要禁同一个', value: 'banAllyIntent' },
  { label: '单双 · 我先选（对面还没亮）', value: 'firstPick' },
  { label: '单双 · 对位已亮出', value: 'opponentLocked' },
  { label: '单双 · 对位不确定（两个都可能）', value: 'opponentUnclear' },
  { label: '单双 · 我已锁定', value: 'selfLocked' },
  { label: '单双 · 补位到没玩过的位置', value: 'offRole' },
  { label: '单双 · 补位，但以前练过这路的英雄', value: 'offRoleMastery' },
  { label: '单双 · 老本命英雄（近期排位没玩）', value: 'oldMain' },
  { label: '单双 · 还没读到战绩', value: 'noHistory' },
  { label: '单双 · 版本统计没读到', value: 'noStatistics' },
  { label: '单双 · 新版本并入上个版本', value: 'newPatch' },
  { label: '单双 · 统计读取中', value: 'loading' },
  { label: '灵活 · 禁用阶段', value: 'flexBan' },
  { label: '单双 · 这些也是我的号（勾了一个）', value: 'linkedAccounts' },
  { label: '单双 · 勾选的号只有成就点数', value: 'linkedMasteryOnly' },
  { label: '单双 · 成绩单（收起成一行）', value: 'scoreboard' },
  { label: '单双 · 成绩单（展开）', value: 'scoreboardOpen' },
  { label: '单双 · 成绩单（样本不足）', value: 'scoreboardFew' },
  { label: '单双 · 成绩单（还没有记录）', value: 'scoreboardEmpty' }
]

/** 「这些也是我的号」：模拟两个在这台电脑上登录过的小号，预览里可以直接勾选。 */
const accounts = ref(createOwnAccountsFixture())
function linkAccount(puuid: string, linked: boolean) {
  accounts.value = accounts.value.map((account) =>
    account.puuid === puuid ? { ...account, linked } : account
  )
}
/** 已勾选小号的模拟战绩：另一批对局，编号不与主号重复。 */
const linkedGames = (puuid: string) =>
  historyFixture(
    puuid,
    [...Array(14).fill(103), ...Array(10).fill(61), ...Array(6).fill(4)],
    'middle',
    Date.now() - 3 * 86_400_000,
    420
  ).map((entry) =>
    entry.source === 'sgp'
      ? {
          ...entry,
          gameId: entry.gameId + 5000,
          data: { ...entry.data, json: { ...entry.data.json, gameId: entry.gameId + 5000 } }
        }
      : entry
  )
const scoreboard = computed(() =>
  scenario.value === 'scoreboard' || scenario.value === 'scoreboardOpen'
    ? computeDraftScoreboard(createRecordsFixture(46))
    : scenario.value === 'scoreboardFew'
      ? computeDraftScoreboard(createRecordsFixture(6))
      : scenario.value === 'scoreboardEmpty'
        ? computeDraftScoreboard([])
        : undefined
)

const CHAMPION_NAMES: Record<number, string> = {
  4: '卡牌大师',
  12: '牛头酋长',
  16: '众星之子',
  21: '赏金猎人',
  22: '寒冰射手',
  24: '武器大师',
  39: '刀锋舞者',
  43: '天启者',
  51: '皮城女警',
  53: '蒸汽机器人',
  54: '熔岩巨兽',
  55: '不祥之刃',
  58: '荒漠屠夫',
  59: '德玛西亚皇子',
  60: '蜘蛛女皇',
  61: '发条魔灵',
  62: '齐天大圣',
  64: '盲僧',
  76: '狂野女猎手',
  81: '探险家',
  84: '离群之刺',
  86: '德玛西亚之力',
  89: '曙光女神',
  103: '九尾妖狐',
  111: '深海泰坦',
  112: '奥术先驱',
  117: '仙灵女巫',
  122: '诺克萨斯之手',
  126: '未来守护者',
  131: '皎月女神',
  134: '暗黑元首',
  142: '暮光星灵',
  145: '虚空之女',
  202: '戏命师',
  222: '暴走萝莉',
  234: '破败之王',
  236: '圣枪游侠',
  238: '影流之主',
  254: '皮城执法官',
  266: '暗裔剑魔',
  412: '魂锁典狱长',
  497: '幻翎',
  498: '逆羽',
  517: '解脱者',
  523: '残月之肃',
  526: '镕铁少女',
  777: '封魔剑魂',
  897: '纳祖芒荣耀'
}
const championNames = CHAMPION_NAMES
const everyChampion = new Set(Object.keys(CHAMPION_NAMES).map(Number))

const fixture = computed(() => {
  const { game, session } = createDraftFixture(scenario.value === 'flexBan' ? 440 : 420)
  const lock = (cellId: number, championId: number) => {
    const member = [...session.myTeam, ...session.theirTeam].find((p) => p.cellId === cellId)!
    member.championId = championId
    for (const action of session.actions.flat())
      if (action.type === 'pick' && action.actorCellId === cellId) {
        action.completed = true
        action.championId = championId
      }
  }
  const finishBans = () => {
    const banned = [64, 53, 39, 117, 126, 81, 84, 111, 517, 54]
    session.actions[0].forEach((action, index) => {
      action.completed = true
      action.isInProgress = false
      action.championId = banned[index]
    })
    session.timer.phase = 'BAN_PICK'
  }
  switch (scenario.value) {
    case 'banHover':
      session.myTeam[2].championPickIntent = 238
      break
    case 'banAllyIntent':
      session.actions[0][0].championId = 142
      session.myTeam[1].championPickIntent = 254
      break
    case 'firstPick':
      finishBans()
      session.localPlayerCellId = 0
      session.myTeam[0].assignedPosition = 'middle'
      session.myTeam[2].assignedPosition = 'top'
      break
    case 'opponentLocked':
      finishBans()
      lock(0, 266)
      lock(5, 103)
      lock(6, 62)
      break
    case 'opponentUnclear':
      finishBans()
      lock(0, 266)
      lock(5, 777)
      lock(6, 238)
      break
    case 'selfLocked':
      finishBans()
      lock(0, 266)
      lock(5, 103)
      lock(6, 62)
      lock(1, 254)
      lock(2, 238)
      break
    case 'offRole':
    case 'offRoleMastery':
      session.myTeam[2].assignedPosition = 'utility'
      session.myTeam[4].assignedPosition = 'middle'
      break
  }
  return { game, session }
})
const context = computed(() => getDraftContext(fixture.value.game, fixture.value.session))
const meta = computed(() => (scenario.value === 'noStatistics' ? null : createMetaFixture()))
const ownGames = computed(() =>
  scenario.value === 'noHistory'
    ? []
    : [
        ...historyFixture(
          'player-2',
          [...Array(22).fill(238), ...Array(9).fill(103), ...Array(4).fill(517)],
          'middle',
          Date.now(),
          420
        ),
        // A few flex games on top, with ids of their own.
        ...historyFixture('player-2', [238, 238, 103], 'middle', Date.now() - 86_400_000, 440).map(
          (entry) =>
            entry.source === 'sgp'
              ? {
                  ...entry,
                  gameId: entry.gameId + 1000,
                  data: {
                    ...entry.data,
                    json: { ...entry.data.json, gameId: entry.gameId + 1000 }
                  }
                }
              : entry
        )
      ]
)
const histories = computed(() =>
  context.value
    ? {
        [context.value.self.puuid]: readOwnHistory(
          [
            { puuid: context.value.self.puuid, history: ownGames.value },
            ...(scenario.value === 'linkedAccounts'
              ? accounts.value
                  .filter((account) => account.linked)
                  .map(({ puuid }) => ({ puuid, history: linkedGames(puuid) }))
              : [])
          ],
          Date.now(),
          DRAFT_HISTORY_QUEUES[context.value.queueId]
        )
      }
    : {}
)
/** 标题下那一行：勾选的号加进来多少局；只有成就点数时照实说。 */
const linkedEvidence = computed(() => {
  const ticked = accounts.value.filter((account) => account.linked).length
  if (
    !['linkedAccounts', 'linkedMasteryOnly'].includes(scenario.value) ||
    !context.value ||
    !ticked
  )
    return null
  const linked = histories.value[context.value.self.puuid]?.linked
  return {
    ticked,
    accounts: linked?.accounts ?? 0,
    games: linked?.games ?? 0,
    masteryOnly: scenario.value === 'linkedMasteryOnly' ? ticked : 0
  }
})
const role = computed(() => selectedRole.value ?? context.value?.self.position ?? null)
const target = computed(() =>
  context.value
    ? buildBlindTargetPool(
        context.value,
        role.value,
        meta.value,
        opponentChampionId(selectedOpponent.value) || null
      )
    : null
)
const pickableIds = computed(() =>
  [...everyChampion].filter(
    (id) =>
      !context.value?.banned.has(id) &&
      !context.value?.locked.has(id) &&
      !context.value?.allyIntents.has(id)
  )
)
/** Champion mastery of the made-up player: an old mid main and two supports from long ago. */
const mastery = computed((): Record<number, ChampionMastery> | null => {
  const day = 86_400_000
  if (scenario.value === 'oldMain')
    return {
      4: { championPoints: 286_000, lastPlayTime: Date.now() - 200 * day },
      238: { championPoints: 412_000, lastPlayTime: Date.now() - day }
    }
  // The ticked account has no recent ranked games, only an old main: Twisted Fate.
  if (scenario.value === 'linkedMasteryOnly')
    return { 4: { championPoints: 86_000, lastPlayTime: Date.now() - 40 * day } }
  if (scenario.value === 'offRoleMastery')
    return {
      412: { championPoints: 96_000, lastPlayTime: Date.now() - 400 * day },
      53: { championPoints: 31_000, lastPlayTime: Date.now() - 60 * day }
    }
  return null
})
const candidates = computed(() =>
  context.value
    ? blindCandidates(
        context.value,
        histories.value[context.value.self.puuid],
        role.value,
        comfortable.value,
        everyChampion,
        new Set(),
        meta.value,
        mastery.value
      )
    : []
)
const samples = computed(() =>
  scenario.value === 'loading'
    ? {}
    : createMatchupFixture(candidates.value.map((p) => p.championId))
)
const bans = computed(() =>
  context.value
    ? rankBlindBans(
        context.value,
        role.value,
        candidates.value,
        samples.value,
        meta.value,
        everyChampion,
        new Set()
      )
    : []
)
const picks = computed(() =>
  context.value && target.value
    ? rankPicks(candidates.value, target.value, samples.value, {
        context: context.value,
        selfRole: role.value
      })
    : []
)
</script>
