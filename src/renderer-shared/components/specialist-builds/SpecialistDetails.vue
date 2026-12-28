<template>
  <NModal
    :show="true"
    preset="card"
    class="specialist-details"
    :bordered="false"
    :style="{
      width: 'min(580px, calc(100vw - 24px))',
      marginTop: inGame ? 'max(12px, calc(50vh - 340px))' : undefined
    }"
    :content-style="{ padding: '0 14px 12px' }"
    :header-style="{ padding: '12px 14px' }"
    transform-origin="center"
    @update:show="onShow"
  >
    <template #header>
      <div class="detail-colors flex min-w-0 items-center gap-2 text-sm">
        <ChampionIcon :champion-id="specialist.championId" class="size-6 rounded-full" />
        <span class="truncate font-semibold">{{
          t('opgg.specialist.versus', { account, own, champion: opponent })
        }}</span>
        <span class="muted shrink-0 text-xs">{{ reasonLabel }}</span>
      </div>
    </template>
    <div class="detail-colors flex flex-col gap-2 text-xs" :lang="resources.runtime.locale">
      <div class="flex items-center gap-2">
        <NSelect
          class="min-w-0 flex-1"
          :value="menu?.value ?? game.startedAt"
          :options="menu?.options ?? options"
          @update:show="toggleMenu"
          size="small"
          :aria-label="t('opgg.specialist.selectGame')"
          @update:value="choose"
        />
        <NButton
          v-if="inGame && pinned"
          type="primary"
          size="tiny"
          secondary
          @click="emit('select', null)"
          >{{ t('opgg.specialist.live.follow') }}</NButton
        >
        <NButton
          v-else-if="!inGame && reason !== 'preview' && !disputed && game.purchases?.length"
          type="primary"
          size="tiny"
          secondary
          @click="emit('select', saved ? null : game.startedAt)"
          >{{ t(saved ? 'opgg.specialist.live.cancel' : 'opgg.specialist.live.save') }}</NButton
        >
        <span v-else class="muted shrink-0">{{
          t('opgg.specialist.count', { count: games.length })
        }}</span>
      </div>
      <span v-if="!inGame && draftReference" class="badge self-start">{{
        t('opgg.specialist.live.saved', { when: dateTime(draftReference) })
      }}</span>
      <NTabs v-if="inGame" v-model:value="tab" type="segment" size="small">
        <NTab name="shop" :tab="t('opgg.specialist.live.shop')" />
        <NTab name="runes" :tab="t('opgg.specialist.live.loadout')" />
      </NTabs>
      <NScrollbar
        :key="game.startedAt + tab"
        :style="{
          maxHeight: inGame
            ? 'min(500px, calc(100vh - 208px))'
            : draftReference
              ? 'calc(100vh - 195px)'
              : 'calc(100vh - 165px)'
        }"
      >
        <div class="flex flex-col gap-3 pr-1">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span class="badge">{{
              t('opgg.specialist.solo', { lane: laneName(game.lane) })
            }}</span>
            <span class="muted">{{ t('opgg.specialist.side.' + game.side) }}</span>
            <span class="tabular-nums">{{ duration }}</span>
            <span class="muted">{{ t('opgg.specialist.source.' + game.source) }}</span>
          </div>
          <div
            v-if="
              disputed || otherLane || games.length === 1 || older || !game.purchases || !game.runes
            "
            class="notice"
          >
            <div v-if="disputed" class="sale">{{ t('opgg.specialist.live.conflict') }}</div>
            <div v-if="otherLane">{{ otherLane }}</div>
            <div v-if="games.length === 1">{{ t('opgg.specialist.single') }}</div>
            <div v-if="older">{{ t('opgg.specialist.oldPatch') }}</div>
            <div v-if="!game.purchases || !game.runes">{{ t('opgg.specialist.incomplete') }}</div>
          </div>
          <div
            v-if="!disputed && comparison.count > 1 && (!inGame || tab === 'runes')"
            class="muted flex flex-wrap gap-x-3 gap-y-1"
          >
            <span>{{
              t('opgg.specialist.sameKeystone', {
                patch: game.patch,
                perk: name('perk', game.keystone),
                used: comparison.keystones,
                count: comparison.count
              })
            }}</span>
            <span v-if="comparison.first && comparison.itemGames > 1">{{
              t('opgg.specialist.sameFirst', {
                item: name('item', comparison.first),
                used: comparison.firstCount,
                count: comparison.itemGames
              })
            }}</span>
          </div>
          <div v-if="!inGame || tab === 'runes'" class="panel">
            <div v-for="row in runeRows" :key="row.label" class="build-line">
              <span class="muted inline-flex items-center gap-1">
                <BuildIcon
                  v-if="row.style"
                  kind="style"
                  :id="row.style"
                  :label="name('style', row.style)"
                  :size="16"
                />
                {{ row.label }}
              </span>
              <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                <span v-for="(id, i) in row.ids" :key="i" class="inline-flex items-center gap-1">
                  <BuildIcon :kind="row.kind" :id="id" :label="name(row.kind, id)" :size="20" />
                  <span :class="{ 'font-semibold': id === game.keystone }">{{
                    name(row.kind, id)
                  }}</span>
                </span>
                <span v-if="!row.ids.length" class="muted">{{ t('opgg.specialist.unknown') }}</span>
              </div>
            </div>
            <div v-if="game.skills?.length" class="build-line">
              <span class="muted">{{ t('opgg.specialist.skills') }}</span>
              <div class="flex min-w-0 flex-wrap gap-x-2 gap-y-1">
                <span
                  v-for="(group, index) in skillGroups"
                  :key="index"
                  class="inline-flex gap-0.5"
                >
                  <span
                    v-for="(key, i) in group"
                    :key="i"
                    class="skill"
                    :class="{ ultimate: key === 4 }"
                    >{{ 'QWER'[key - 1] }}</span
                  >
                </span>
              </div>
            </div>
          </div>

          <template v-if="!inGame || tab === 'shop'">
            <div class="flex flex-col gap-1.5">
              <div class="font-semibold">{{ t('opgg.specialist.order') }}</div>
              <div v-if="steps.buys.length" class="flex flex-wrap items-center gap-1">
                <template v-for="(step, index) in steps.buys" :key="index">
                  <span v-if="index" class="muted">›</span>
                  <span class="inline-flex items-center gap-1">
                    <BuildIcon
                      kind="item"
                      :id="step.itemId"
                      :label="name('item', step.itemId)"
                      :size="24"
                    />
                    {{ step.minute }}′
                  </span>
                </template>
              </div>
              <div v-if="steps.sales.length" class="sale flex flex-wrap gap-x-3 gap-y-1">
                <span
                  v-for="(sale, i) in steps.sales"
                  :key="i"
                  class="inline-flex items-center gap-1"
                >
                  <BuildIcon
                    kind="item"
                    :id="sale.itemId"
                    :label="name('item', sale.itemId)"
                    :size="17"
                  />
                  {{
                    t('opgg.specialist.majorSale', {
                      minute: sale.minute,
                      item: name('item', sale.itemId)
                    })
                  }}
                </span>
              </div>
              <span class="muted">{{
                t(
                  !game.purchases
                    ? 'opgg.specialist.noOrder'
                    : steps.buys.length
                      ? 'opgg.specialist.orderHint'
                      : 'opgg.specialist.noMajor'
                )
              }}</span>
            </div>
            <div v-if="groups.length" class="timeline">
              <div v-for="group in groups" :key="group.minute" class="build-line">
                <span class="muted tabular-nums">{{
                  group.minute <= 1
                    ? t('opgg.specialist.opening')
                    : t('opgg.specialist.minute', { minute: group.minute })
                }}</span>
                <div class="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
                  <span
                    v-for="(entry, i) in group.entries"
                    :key="i"
                    class="inline-flex items-center gap-1"
                    :class="{ sale: entry.action === 'sell' }"
                  >
                    <BuildIcon
                      kind="item"
                      :id="entry.itemId"
                      :label="name('item', entry.itemId)"
                      :size="19"
                    />
                    <span v-if="entry.action === 'sell'" class="font-semibold">{{
                      t('opgg.specialist.sold', { item: name('item', entry.itemId) })
                    }}</span>
                    <span v-else :class="{ 'font-semibold': large(entry.itemId) }">{{
                      name('item', entry.itemId)
                    }}</span>
                  </span>
                </div>
              </div>
            </div>
            <div class="panel">
              <div class="mb-2 font-semibold">{{ t('opgg.specialist.endInventory') }}</div>
              <div class="flex flex-wrap gap-x-3 gap-y-1.5">
                <span
                  v-for="(id, i) in game.finalItems"
                  :key="i"
                  class="inline-flex items-center gap-1"
                >
                  <BuildIcon kind="item" :id="id" :label="name('item', id)" :size="22" />
                  {{ name('item', id) }}
                </span>
                <span v-if="!game.finalItems.length" class="muted">{{
                  t('opgg.specialist.unknown')
                }}</span>
              </div>
            </div>
            <div class="muted">{{ t('opgg.specialist.method') }}</div>
          </template>
        </div>
      </NScrollbar>
      <div v-if="unnamed" class="muted" role="note">{{ t('opgg.specialist.unnamed') }}</div>
      <div v-else-if="renamedFrom" class="muted" role="note">
        {{ t('opgg.specialist.renamed', { was: renamedFrom, now: account }) }}
      </div>
      <div class="muted flex flex-wrap items-center gap-x-3 gap-y-1">
        <span class="grow">{{ status }}</span>
        <!-- Both sites address a profile by Riot ID: with none that is known to be the account's
             there is nowhere to link to. -->
        <template v-if="links">
          <NButton
            text
            tag="a"
            target="_blank"
            rel="noopener noreferrer"
            :href="links.opgg"
            size="tiny"
            >OP.GG ↗</NButton
          >
          <NButton
            text
            tag="a"
            target="_blank"
            rel="noopener noreferrer"
            :href="links.deeplol"
            size="tiny"
            >DEEPLOL ↗</NButton
          >
        </template>
      </div>
    </div>
  </NModal>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import {
  type Specialist,
  type SpecialistCatalogue,
  type SpecialistGame,
  type SpecialistLane,
  type SpecialistRiotId,
  specialistLinks,
  specialistRiotId
} from '@shared/shards/specialist-builds'
import { useTranslation } from 'i18next-vue'
import { NButton, NModal, NScrollbar, NSelect, NTab, NTabs } from 'naive-ui'
import { computed, ref, shallowRef } from 'vue'

import BuildIcon from './BuildIcon.vue'
import {
  type IconKind,
  type SpecialistOpponent,
  compareGames,
  dateTime,
  groupPurchases,
  milestones
} from './build-view'

const props = defineProps<{
  /** The fixed public account the games belong to. */
  specialist: Specialist
  /** The Riot ID that account goes by now, when it changed it since it was registered. */
  current?: SpecialistRiotId
  /** The account left the registered Riot ID and no newer one is known yet. */
  unnamed?: boolean
  /** The display name of that account's champion. */
  own: string
  games: SpecialistGame[]
  featured: SpecialistGame
  opponent: string
  reason: SpecialistOpponent['reason']
  reasonLabel: string
  /** The lane the player is known to hold, to say when a game was played in another one. */
  lane: SpecialistLane | null
  inGame?: boolean
  pinned?: boolean
  draftReference?: number | null
  conflicts?: number[]
  catalogue: SpecialistCatalogue | null
  status: string
  name: (kind: IconKind, id: number) => string
}>()
const emit = defineEmits<{ close: []; select: [startedAt: number | null] }>()
const { t } = useTranslation()
const resources = useAkariResourceProvider()
const tab = ref('shop')
// The header names the account and the links lead to it under the Riot ID it goes by now. While
// that is not known (it left the registered one, and nothing names a newer one yet), the header
// falls back to the card's title and there are no links: the registered Riot ID may be nobody's
// by now, or somebody else's.
const account = computed(() =>
  props.unnamed ? props.specialist.label : specialistRiotId(props.specialist, props.current)
)
const links = computed(() =>
  props.unnamed ? null : specialistLinks(props.specialist, props.current)
)
const renamedFrom = computed(() => (props.current ? specialistRiotId(props.specialist) : ''))
const selected = ref(props.draftReference ?? props.featured.startedAt)
function choose(startedAt: number) {
  const row = props.games.find((g) => Math.abs(g.startedAt - startedAt) <= 2)
  if (!row) return
  if (props.inGame) emit('select', row.startedAt)
  else selected.value = row.startedAt
}
// The full row can replace an OP.GG fallback with a slightly different rounded start.
const game = computed(() =>
  props.inGame
    ? props.featured
    : (props.games.find((g) => Math.abs(g.startedAt - selected.value) <= 2) ?? props.featured)
)
const saved = computed(
  () => !!props.draftReference && Math.abs(game.value.startedAt - props.draftReference) <= 2
)
const disputed = computed(() => props.conflicts?.includes(game.value.startedAt))
const laneName = (lane: SpecialistLane) => t('opgg.specialist.lanes.' + lane)
const otherLane = computed(() =>
  props.lane && game.value.lane !== props.lane
    ? t('opgg.specialist.otherLane', {
        label: props.specialist.label,
        lane: laneName(game.value.lane),
        mine: laneName(props.lane)
      })
    : ''
)
const older = computed(
  () =>
    game.value.patch && props.catalogue && !props.catalogue.patch.startsWith(game.value.patch + '.')
)
const duration = computed(
  () =>
    `${Math.floor(game.value.duration / 60)}:${String(game.value.duration % 60).padStart(2, '0')}`
)
const options = computed(() =>
  props.games.map((row) => ({
    value: row.startedAt,
    label: t('opgg.specialist.gameOption', {
      when: dateTime(row.startedAt),
      lane: laneName(row.lane),
      patch: row.patch ?? '—',
      result: t(row.won ? 'opgg.specialist.win' : 'opgg.specialist.loss'),
      score: `${row.kills}/${row.deaths}/${row.assists}`,
      rune: props.name('perk', row.keystone)
    })
  }))
)
// A page of history may arrive between opening the list and clicking a row.
// Freeze the visible choices only while browsing, then resolve against the live rows.
const menu = shallowRef<{ value: number; options: typeof options.value } | null>(null)
function toggleMenu(shown: boolean) {
  menu.value = shown ? { value: game.value.startedAt, options: options.value } : null
}
const groups = computed(() => groupPurchases(game.value.purchases))
const price = (id: number) => resources.items.display(id)?.totalPrice ?? 0
const large = (id: number) =>
  props.catalogue?.items[id] ? props.catalogue.largeItems.includes(id) : price(id) >= 2200
const steps = computed(() => milestones(game.value.purchases, props.catalogue, price))
const comparison = computed(() =>
  compareGames(
    game.value,
    props.games.filter((row) => !props.conflicts?.includes(row.startedAt)),
    large
  )
)
const skillGroups = computed(() => {
  const levels = game.value.skills ?? []
  return Array.from({ length: Math.ceil(levels.length / 6) }, (_, i) =>
    levels.slice(i * 6, i * 6 + 6)
  )
})
const runeRows = computed<{ style?: number; label: string; kind: IconKind; ids: number[] }[]>(
  () => {
    const g = game.value
    return [
      {
        style: g.primaryStyle,
        label: props.name('style', g.primaryStyle),
        kind: 'perk',
        ids: g.runes?.primary ?? [g.keystone]
      },
      {
        style: g.secondaryStyle,
        label: props.name('style', g.secondaryStyle),
        kind: 'perk',
        ids: g.runes?.secondary ?? []
      },
      { label: t('opgg.specialist.stats'), kind: 'perk', ids: g.runes?.shards ?? [] },
      { label: t('opgg.specialist.spells'), kind: 'spell', ids: g.spells }
    ]
  }
)
function onShow(value: boolean) {
  if (!value) emit('close')
}
</script>

<style scoped>
.detail-colors {
  --accent: #086851;
  --muted: #56615f;
  --sale: #ac3a4d;
  --stroke: color-mix(in srgb, currentColor 12%, transparent);
}
[data-theme='dark'] .detail-colors {
  --accent: #79e0bb;
  --muted: #b4bec7;
  --sale: #ffa8b1;
}
.muted {
  color: var(--muted);
}
.sale {
  color: var(--sale);
}
.badge,
.skill,
.panel,
.notice {
  border-radius: 5px;
}
.badge,
.ultimate {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.badge {
  padding: 2px 6px;
  font-weight: 600;
}
.notice,
.panel {
  padding: 8px 10px;
  background: color-mix(in srgb, currentColor 4%, transparent);
}
.notice {
  border-left: 2px solid var(--accent);
}
.build-line {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 5px;
  align-items: center;
}
.detail-colors:lang(zh) .build-line {
  grid-template-columns: 70px minmax(0, 1fr);
}
.panel .build-line + .build-line {
  margin-top: 8px;
}
.timeline .build-line {
  padding: 6px 0;
  border-top: 1px solid var(--stroke);
}
.skill {
  display: inline-flex;
  justify-content: center;
  width: 15px;
  line-height: 19px;
  font-weight: 600;
  border: 1px solid var(--stroke);
  font-size: 11px;
}
.ultimate {
  border-color: var(--accent);
}
</style>
