import 'reflect-metadata'

import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import type { MatchupPopulation } from '@shared/types/counter-intel'
import type { ChampSelectSession } from '@shared/types/league-client/champ-select'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { NButton, NSelect } from 'naive-ui'
import {
  computed,
  getCurrentInstance,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  watch
} from 'vue'

import { type OpggContext, OpggContextKey } from '../../context'
import {
  hasCompleteMatchupLoadout,
  matchupOverlay,
  matchupOverlayIdentity
} from '../../matchup-overlay'
import OpggCounterIntel from './OpggCounterIntel.vue'
import {
  draftBuild,
  draftCatalogue,
  draftPartialBuild,
  draftPriors,
  draftSession
} from './fixtures'

const rounds = [[], [22], [22, 41], [22, 41, 86], [22, 41, 86, 64, 89]]
const meta = {
  title: 'OP.GG/Progressive Draft',
  parameters: { akariStoryPanelMaxWidth: 560 },
  render: (_args, { parameters }) => ({
    components: { OpggCounterIntel, NButton, NSelect },
    setup() {
      const state = useLeagueClientStore()
      const globals = getCurrentInstance()!.appContext.config.globalProperties
      const previousManager = globals.$akariManager
      const previousSession = state.champSelect.session
      const previousPhase = state.gameflow.phase
      const championData = useChampionDataStore()
      const previousWiden = championData.settings.widenMatchupPopulation
      // `matchupWidenOff`: the stored switch for using another population is off.
      championData.settings.widenMatchupPopulation = parameters.matchupWidenOff !== true
      // `matchupPopulation`: another population has a usable build for the matchup.
      // `matchupIncomplete`: the selected population has a verified build of three sections;
      // without it (and with `matchupPopulation`) the selected population refuses the matchup.
      const elsewhere = parameters.matchupPopulation as MatchupPopulation | undefined
      const incomplete = parameters.matchupIncomplete === true
      // These stories start where the lane opponent is clear and its build is on screen.
      const round = ref(elsewhere || incomplete ? 3 : 1)
      const position = ref('mid')
      const host = ref<HTMLElement>()
      const mockIpc = {
        onEventVue: () => () => {},
        // The stand-in main process: it looks at another population only when asked to (`widen`).
        async call(_namespace: string, method: string, query: any) {
          if (method === 'counterIntel/rolePriors') return draftPriors
          if (method === 'counterIntel/matchupBuild') {
            if (elsewhere && query.widen)
              return draftBuild(query, elsewhere, incomplete ? 'incomplete' : 'refused')
            if (incomplete) return draftPartialBuild(query)
            return elsewhere
              ? {
                  ...draftBuild(query),
                  targetVerified: false,
                  overlay: null,
                  parsedSections: [],
                  meta: null
                }
              : draftBuild(query)
          }
          if (method === 'counterIntel/bzGuide') return { found: false }
          if (method === 'counterIntel/get')
            return { ...query, rows: [], laneKillAvailable: false, sourceVersion: '16.18' }
          throw new Error(`Unsupported preview request: ${method}`)
        },
        // ChampionDataRenderer: the main process stores the switch and syncs it back.
        async setWidenMatchupPopulation(enabled: boolean) {
          championData.settings.widenMatchupPopulation = enabled
        }
      }
      globals.$akariManager = { getInstance: () => mockIpc } as unknown as typeof previousManager
      provide(OpggContextKey, {
        region: ref('kr'),
        tier: ref('emerald_plus'),
        championId: ref(238),
        mode: ref('ranked'),
        position,
        version: ref('16.18'),
        effectiveSource: ref('opgg'),
        syncAutomaticLoadout: () => {},
        setMatchupLoadoutPending: () => {},
        setAutomaticLoadoutLane: () => {},
        windowShown: ref(true),
        changePosition: async (value: string) => {
          position.value = value
        }
      } as unknown as OpggContext)
      state.gameflow.phase = 'ChampSelect'
      // The client's current catalogue: a build of the previous patch is checked against it.
      // `matchupMissingItem` takes one of the build's items out of it.
      const { items, perks, perkstyles, summonerSpells } = state.gameData
      const catalogue = draftCatalogue()
      if (parameters.matchupMissingItem) delete catalogue.items[parameters.matchupMissingItem]
      Object.assign(state.gameData, catalogue)
      watch(
        round,
        (value) => {
          state.champSelect.session = draftSession(rounds[value]) as unknown as ChampSelectSession
        },
        { immediate: true }
      )
      // `expanded`: open the section (its 展开 switch is the first one) so that the matchup
      // controls, the widening switch among them, are on screen.
      onMounted(async () => {
        if (!parameters.expanded) return
        await nextTick()
        host.value?.querySelector<HTMLElement>('.n-switch')?.click()
      })
      onBeforeUnmount(() => {
        globals.$akariManager = previousManager
        state.champSelect.session = previousSession
        state.gameflow.phase = previousPhase
        Object.assign(state.gameData, { items, perks, perkstyles, summonerSpells })
        championData.settings.widenMatchupPopulation = previousWiden
      })
      return {
        host,
        round,
        options: [
          '未选人',
          '第一轮：倾向不足 10%，不作推测',
          '第二轮：低倾向候选（仅预览）',
          '第三轮：同一候选更明确',
          '五人选齐'
        ].map((label, value) => ({ label, value })),
        opponent: computed(() => matchupOverlayIdentity.value?.opponentChampionId ?? '等待'),
        automatic: computed(() =>
          hasCompleteMatchupLoadout(matchupOverlay.value) ? '对位构筑' : '通用构筑'
        )
      }
    },
    template: `<div>
      <div class="mb-2 text-xs opacity-70">模拟选人 · 示例倾向数据 · 不连接游戏</div>
      <NSelect v-model:value="round" :options="options" size="small" />
      <div class="my-2 flex gap-2">
        <NButton size="small" :disabled="round === 0" @click="round--">上一轮</NButton>
        <NButton size="small" :disabled="round === 4" @click="round++">下一轮</NButton>
      </div>
      <div ref="host"><OpggCounterIntel /></div>
      <div class="mt-2 text-xs opacity-70">预览对手 ID：{{ opponent }} · 自动配置：{{ automatic }}</div>
    </div>`
  })
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const Rounds: Story = {}
export const Narrow: Story = { parameters: { akariStoryPanelMaxWidth: 300 } }
/**
 * The usual case while a patch is running: the selected population has runes, boots and core items
 * for the matchup, its own previous patch has all sections. The note says the data of this patch
 * is incomplete; the complete build is shown and is what the automatic loadout writes.
 */
export const WidenedIncomplete: Story = {
  parameters: {
    matchupIncomplete: true,
    matchupPopulation: { region: 'kr', tier: 'emerald_plus', version: '16.17' }
  }
}
/** Incomplete, and the selected population's previous patch is thin too: the same rank worldwide. */
export const WidenedIncompleteWorldwide: Story = {
  parameters: {
    matchupIncomplete: true,
    matchupPopulation: { region: 'global', tier: 'emerald_plus', version: '16.17' }
  }
}
/** Incomplete, and no other population has a usable build: the three sections stay, as before. */
export const IncompleteNothingUsable: Story = { parameters: { matchupIncomplete: true } }
/** The open section with the switch for all widening, on (the default). */
export const WidenSwitchOn: Story = {
  parameters: {
    expanded: true,
    matchupIncomplete: true,
    matchupPopulation: { region: 'kr', tier: 'emerald_plus', version: '16.17' }
  }
}
/** The switch off: the selected population's own data only, exactly as before there was widening. */
export const WidenSwitchOff: Story = {
  parameters: {
    expanded: true,
    matchupWidenOff: true,
    matchupIncomplete: true,
    matchupPopulation: { region: 'kr', tier: 'emerald_plus', version: '16.17' }
  }
}
export const WidenSwitchNarrow: Story = {
  parameters: {
    akariStoryPanelMaxWidth: 300,
    expanded: true,
    matchupIncomplete: true,
    matchupPopulation: { region: 'kr', tier: 'emerald_plus', version: '16.17' }
  }
}
/** A population on the selected patch. No rung of today's ladder is; the wording leaves the patch out. */
export const WidenedWorldwide: Story = {
  parameters: { matchupPopulation: { region: 'global', tier: 'emerald_plus', version: '16.18' } }
}
/** Too few games in the selected population, a complete build worldwide on the previous patch. */
export const WidenedPreviousPatch: Story = {
  parameters: { matchupPopulation: { region: 'global', tier: 'emerald_plus', version: '16.17' } }
}
export const WidenedNarrow: Story = {
  parameters: {
    akariStoryPanelMaxWidth: 300,
    matchupPopulation: { region: 'global', tier: 'emerald_plus', version: '16.17' }
  }
}
/** The previous-patch build names an item the client no longer has: shown, not written automatically. */
export const WidenedUncheckedIds: Story = {
  parameters: {
    matchupPopulation: { region: 'global', tier: 'emerald_plus', version: '16.17' },
    matchupMissingItem: 6694
  }
}
