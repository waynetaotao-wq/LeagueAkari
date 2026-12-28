<template>
  <section
    class="specialist mx-2 mb-1 shrink-0 rounded-md px-2 py-1.5 text-xs"
    :class="{ live: inGame }"
    :lang="resources.runtime.locale"
    :aria-label="t('opgg.specialist.title', { label: specialist.label, champion: own })"
  >
    <div class="card-heading flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
      <span class="shrink-0 text-[13px] font-bold tracking-wide">{{ specialist.label }}</span>
      <span v-if="!inGame" class="muted shrink-0">{{ t('opgg.specialist.queue') }}</span>
      <span v-else-if="target" class="versus muted">{{ t('opgg.specialist.live.versus') }}</span>
      <NDropdown
        v-if="enemyIds.length"
        trigger="click"
        :options="options"
        @select="emit('preview', Number($event))"
      >
        <NButton
          size="tiny"
          quaternary
          class="opponent min-w-0"
          :aria-label="t('opgg.specialist.choose')"
        >
          <ChampionIcon v-if="target" :champion-id="target.id" class="mr-1 size-4 rounded-full" />
          <span class="truncate">{{ target ? opponent : t('opgg.specialist.choose') }}</span>
          <NIcon class="ml-0.5"><ChevronDown /></NIcon>
        </NButton>
      </NDropdown>
      <span
        v-if="target"
        class="shrink-0"
        :class="target.reason === 'pending' ? 'caution' : 'muted'"
        >{{ reasonLabel }}</span
      >
      <span v-else class="muted min-w-0 truncate">{{ waiting }}</span>
      <template v-if="inGame && featured">
        <span class="date-divider divider" />
        <span class="game-date muted tabular-nums">{{ dateTime(featured.startedAt, false) }}</span>
        <span v-if="featured.patch" class="patch" :class="{ caution: older }">{{
          featured.patch
        }}</span>
        <span class="record tabular-nums" :class="featured.won ? 'won' : 'lost'">
          {{ t(featured.won ? 'opgg.specialist.win' : 'opgg.specialist.loss') }}
          {{ featured.kills }}/{{ featured.deaths }}/{{ featured.assists }}
        </span>
        <span v-if="selected" class="pinned accent">{{ t('opgg.specialist.live.pinned') }}</span>
      </template>
      <span v-if="!inGame && path.sales.length" class="caution shrink-0">{{
        t('opgg.specialist.changed')
      }}</span>
      <div class="actions ml-auto flex shrink-0 items-center gap-1">
        <NTooltip>
          <template #trigger>
            <span
              class="inline-flex shrink-0 items-center gap-1"
              role="status"
              :aria-label="status"
            >
              <NSpin v-if="loading" :size="12" />
              <span
                v-else
                class="size-1.5 rounded-full"
                :class="
                  healthy ? 'bg-emerald-600 dark:bg-emerald-400' : 'bg-amber-600 dark:bg-amber-400'
                "
              ></span>
              <span v-if="cached" class="caution">{{ t('opgg.specialist.cache') }}</span>
            </span>
          </template>
          {{ status }}
        </NTooltip>
        <template v-if="featured">
          <NButton size="tiny" type="primary" secondary @click="show = true">
            {{
              t(inGame ? 'opgg.specialist.live.details' : 'opgg.specialist.details', {
                count: rows.length
              })
            }}
          </NButton>
          <NButton
            size="tiny"
            quaternary
            circle
            :aria-label="
              t(collapsed ? 'opgg.specialist.expand' : 'opgg.specialist.collapse', {
                label: specialist.label
              })
            "
            :aria-expanded="!collapsed"
            @click="collapsed = !collapsed"
          >
            <template #icon
              ><NIcon><ChevronDown v-if="collapsed" /><ChevronUp v-else /></NIcon
            ></template>
          </NButton>
        </template>
      </div>
    </div>

    <div v-if="laneNote" class="caution mt-1" role="note">{{ laneNote }}</div>
    <slot :opponent="opponent" :featured="featured" />
    <div v-if="draftReference" class="accent mt-1 flex items-center gap-2">
      <span>{{ t('opgg.specialist.live.saved', { when: dateTime(draftReference) }) }}</span>
      <NButton text size="tiny" @click="emit('select', null)">{{
        t('opgg.specialist.live.cancel')
      }}</NButton>
    </div>
    <div v-if="target && !featured" class="muted mt-1" role="status">
      {{ emptyMessage }}
    </div>
    <div v-else-if="featured && inGame && !collapsed" class="mt-1">
      <div class="shop-track">
        <span v-if="opener.length" class="shop-group">
          <span class="muted mr-0.5">{{ t('opgg.specialist.opening') }}</span>
          <BuildIcon
            v-for="(step, i) in opener"
            :key="i"
            kind="item"
            :size="24"
            :id="step.itemId"
            :label="name('item', step.itemId)"
          />
        </span>
        <span v-if="early.length" class="shop-group early">
          <span class="clock">{{ early[0].minute }}′</span>
          <BuildIcon
            v-for="(step, i) in early"
            :key="i"
            kind="item"
            :size="23"
            :id="step.itemId"
            :label="name('item', step.itemId)"
          />
        </span>
        <span
          v-for="(step, i) in path.changes"
          :key="i"
          class="shop-group"
          :class="{ sale: step.action === 'sell' }"
        >
          <span class="clock">{{ step.minute }}′</span>
          <span v-if="step.action === 'sell'" class="lost">{{
            t('opgg.specialist.live.sell')
          }}</span>
          <BuildIcon kind="item" :size="25" :id="step.itemId" :label="name('item', step.itemId)" />
          <span class="item-name">{{ name('item', step.itemId) }}</span>
        </span>
        <template v-if="!path.buys.length && featured.finalItems.length">
          <span class="muted">{{ t('opgg.specialist.final') }}</span>
          <BuildIcon
            v-for="(id, i) in featured.finalItems"
            :key="i"
            kind="item"
            :id="id"
            :label="name('item', id)"
            :size="23"
          />
        </template>
      </div>
      <div v-if="liveNote" class="caution mt-1">{{ liveNote }}</div>
    </div>
    <div v-else-if="featured && !collapsed" class="mt-1 flex flex-col gap-1">
      <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span class="muted">{{ dateTime(featured.startedAt, false) }}</span>
        <span v-if="featured.patch" class="muted">{{ featured.patch }}</span>
        <span v-if="laneTag" class="muted">{{ laneTag }}</span>
        <span :class="featured.won ? 'won' : 'lost'">{{
          t(featured.won ? 'opgg.specialist.win' : 'opgg.specialist.loss')
        }}</span>
        <span class="font-semibold tabular-nums"
          >{{ featured.kills }}/{{ featured.deaths }}/{{ featured.assists }}</span
        >
        <span class="divider" />
        <span class="accent font-semibold">{{ name('perk', featured.keystone) }}</span>
        <template v-for="(group, i) in runeGroups" :key="i">
          <span v-if="i" class="divider" />
          <span class="inline-flex items-center gap-0.5">
            <BuildIcon
              v-for="(id, index) in group.ids"
              :key="index"
              :kind="group.kind"
              :id="id"
              :label="name(group.kind, id)"
              :size="i === 2 ? 16 : 19"
            />
          </span>
        </template>
        <span class="divider" />
        <BuildIcon
          v-for="id in featured.spells"
          :key="id"
          kind="spell"
          :id="id"
          :label="name('spell', id)"
          :size="18"
        />
      </div>
      <div class="flex flex-wrap items-center gap-x-1 gap-y-1">
        <template v-if="opener.length">
          <span class="muted">{{ t('opgg.specialist.starter') }}</span>
          <span class="inline-flex gap-0.5">
            <BuildIcon
              v-for="(entry, i) in opener"
              :key="i"
              kind="item"
              :id="entry.itemId"
              :label="name('item', entry.itemId)"
            />
          </span>
          <span class="divider" />
        </template>
        <template v-if="path.buys.length">
          <span class="muted">{{ t('opgg.specialist.path') }}</span>
          <span v-for="(step, i) in path.buys" :key="i" class="inline-flex items-center gap-0.5">
            <BuildIcon
              kind="item"
              :id="step.itemId"
              :label="name('item', step.itemId)"
              :size="20"
            />
            <span class="muted text-[11px] tabular-nums">{{ step.minute }}′</span>
          </span>
        </template>
        <template v-else>
          <span class="muted">{{ t('opgg.specialist.final') }}</span>
          <BuildIcon
            v-for="(id, i) in featured.finalItems"
            :key="i"
            kind="item"
            :id="id"
            :label="name('item', id)"
          />
        </template>
      </div>
      <div v-if="skipped || !featured.runes || !featured.purchases || older" class="caution">
        {{ note }}
      </div>
    </div>
    <SpecialistDetails
      v-if="show && featured && target"
      :key="target.id"
      :games="rows"
      :featured="featured"
      :opponent="opponent"
      :reason="target.reason"
      :reason-label="reasonLabel"
      :specialist="specialist"
      :current="history?.account"
      :unnamed="history?.unnamed"
      :own="own"
      :lane="knownLane"
      :catalogue="catalogue"
      :status="status"
      :name="name"
      :in-game="inGame"
      :pinned="selected"
      :draft-reference="draftReference"
      :conflicts="history?.conflicts"
      @select="emit('select', $event)"
      @close="show = false"
    />
  </section>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import {
  SPECIALIST_FALLBACK_LANE,
  type Specialist,
  type SpecialistHistory,
  type SpecialistLane,
  historyPending
} from '@shared/shards/specialist-builds'
import { ChevronDown, ChevronUp } from '@vicons/ionicons5'
import { useTranslation } from 'i18next-vue'
import { NButton, NDropdown, NIcon, NSpin, NTooltip } from 'naive-ui'
import { computed, ref, watch } from 'vue'

import BuildIcon from './BuildIcon.vue'
import SpecialistDetails from './SpecialistDetails.vue'
import {
  type IconKind,
  type SpecialistOpponent,
  dateTime,
  earlyComponents,
  labelFor,
  type matchupGames,
  milestones,
  newerSkipped
} from './build-view'

const props = defineProps<{
  /** The fixed public account the games belong to: its label is the title of the card. */
  specialist: Specialist
  history: SpecialistHistory | null
  failed: boolean
  target: SpecialistOpponent | null
  enemyIds: number[]
  manual: number
  /** The player's own lane in this game. Null while nothing names one. */
  lane: SpecialistLane | null
  /** `lane` is only the fallback used for a guess: nothing named the player's lane. */
  assumedLane?: boolean
  /** The enemy seat in the player's lane is known but has not locked a champion. */
  pendingLane: boolean
  matchup: ReturnType<typeof matchupGames>
  inGame?: boolean
  selected?: boolean
  draftReference?: number | null
}>()
const emit = defineEmits<{ preview: [id: number]; select: [startedAt: number | null] }>()
const { t } = useTranslation()
const resources = useAkariResourceProvider()
const collapsed = ref(false)
const show = ref(false)
const catalogue = computed(() => props.history?.catalogue ?? null)
const name = (kind: IconKind | 'champion', id: number) =>
  labelFor(kind, id, resources, catalogue.value, (key) =>
    t('opgg.specialist.shards.' + key, { defaultValue: `#${key}` })
  )
const opponent = computed(() => (props.target ? name('champion', props.target.id) : ''))
// The player's own champion, as the texts name it.
const own = computed(() => name('champion', props.specialist.championId))
const rows = computed(() => props.matchup.rows)
const featured = computed(() => props.matchup.featured)
const laneName = (lane: SpecialistLane) => t('opgg.specialist.lanes.' + lane)
// The lane the player is known to hold. An assumed lane proves nothing about the record.
const knownLane = computed(() => (props.assumedLane ? null : props.lane))
const reasonLabel = computed(() => {
  if (!props.target) return ''
  return props.assumedLane && props.target.reason === 'predicted'
    ? t('opgg.specialist.reason.assumed', {
        lane: laneName(props.lane ?? SPECIALIST_FALLBACK_LANE)
      })
    : t('opgg.specialist.reason.' + props.target.reason)
})
// Records are matched by opponent only, so say when the shown game was played in another lane.
const laneNote = computed(() => {
  const game = featured.value
  if (!game || !knownLane.value || game.lane === knownLane.value) return ''
  return t('opgg.specialist.otherLane', {
    label: props.specialist.label,
    lane: laneName(game.lane),
    mine: laneName(knownLane.value)
  })
})
// With no lane of the player's to compare against, name the lane of the game instead.
const laneTag = computed(() =>
  featured.value && !knownLane.value ? laneName(featured.value.lane) : ''
)
const skipped = computed(() => newerSkipped(rows.value, featured.value))
const options = computed(() => [
  { key: 0, label: t('opgg.specialist.follow') },
  ...props.enemyIds.map((id) => ({
    key: id,
    label: name('champion', id) + (id === props.manual ? ' ✓' : '')
  }))
])
// Also while older pages of an on-demand history are on their way: until then the card says
// that it is reading, not that there is no game against the opponent.
const loading = computed(() => !props.failed && historyPending(props.history))
const healthy = computed(
  () => !!props.history?.opgg && props.history.deeplol && !props.history.partial && !props.failed
)
const cached = computed(
  () =>
    !!props.history?.games.length &&
    (props.failed || (!props.history?.opgg && !props.history?.deeplol))
)
// The account changed its Riot ID before this installation ever read it: waiting does not help,
// so the card says what does.
const lost = computed(() => !loading.value && !!props.history?.lost)
const status = computed(() => {
  const data = props.history
  if (!data?.checkedAt)
    return t(
      loading.value
        ? 'opgg.specialist.loading'
        : lost.value
          ? 'opgg.specialist.lost'
          : 'opgg.specialist.unavailable'
    )
  const state = loading.value
    ? 'loading'
    : lost.value
      ? 'lost'
      : cached.value
        ? 'offline'
        : healthy.value
          ? 'updated'
          : 'partial'
  return t('opgg.specialist.checked', {
    status: t('opgg.specialist.' + state),
    time: dateTime(data.checkedAt / 1000)
  })
})
const waiting = computed(() => {
  if (props.inGame)
    return t(props.enemyIds.length ? 'opgg.specialist.live.choose' : 'opgg.specialist.live.wait')
  if (props.pendingLane)
    return t('opgg.specialist.pendingLane', {
      lane: laneName(props.lane ?? SPECIALIST_FALLBACK_LANE)
    })
  return t(props.enemyIds.length ? 'opgg.specialist.unconfirmed' : 'opgg.specialist.wait')
})
const emptyMessage = computed(() => {
  if (loading.value) return t('opgg.specialist.loading')
  if (lost.value) return t('opgg.specialist.lost')
  if (cached.value) return t('opgg.specialist.noCachedMatch', { champion: opponent.value })
  if (props.failed || (!props.history?.opgg && !props.history?.deeplol))
    return t('opgg.specialist.unavailable')
  return t('opgg.specialist.noMatch', {
    own: own.value,
    champion: opponent.value,
    count: props.history.games.length
  })
})
const runeGroups = computed<{ kind: IconKind; ids: number[] }[]>(() => {
  const game = featured.value
  if (!game) return []
  if (!game.runes)
    return [
      { kind: 'perk', ids: [game.keystone] },
      { kind: 'style', ids: [game.secondaryStyle] }
    ]
  return [game.runes.primary, game.runes.secondary, game.runes.shards].map((ids) => ({
    kind: 'perk',
    ids
  }))
})
const opener = computed(
  () => featured.value?.purchases?.filter((e) => e.minute <= 1 && e.action === 'buy') ?? []
)
const path = computed(() =>
  milestones(
    featured.value?.purchases ?? null,
    catalogue.value,
    (id) => resources.items.display(id)?.totalPrice ?? 0
  )
)
const early = computed(() =>
  earlyComponents(featured.value?.purchases ?? null, path.value.changes[0])
)
const older = computed(
  () =>
    !!featured.value?.patch &&
    catalogue.value &&
    !catalogue.value.patch.startsWith(featured.value.patch + '.')
)
const liveNote = computed(() => {
  if (featured.value && props.history?.conflicts?.includes(featured.value.startedAt))
    return t('opgg.specialist.live.conflict')
  if (!featured.value?.purchases?.length) return t('opgg.specialist.noOrder')
  if (!path.value.buys.length) return t('opgg.specialist.live.noMajor')
  if (!props.selected && skipped.value) return t('opgg.specialist.live.previous')
  if (!featured.value.patch) return t('opgg.specialist.live.patchUnknown')
  if (older.value) return t('opgg.specialist.live.older')
  return ''
})
const note = computed(() => {
  if (skipped.value) return t('opgg.specialist.newerIncomplete')
  if (!featured.value?.runes || !featured.value?.purchases) return t('opgg.specialist.incomplete')
  return t('opgg.specialist.oldPatch')
})
watch(
  () => props.target?.id,
  () => {
    show.value = false
  }
)
</script>

<style scoped>
.specialist {
  --accent: #086851;
  --muted: #52615e;
  --warning: #905207;
  --loss: #ad3945;
  --stroke: color-mix(in srgb, var(--accent) 22%, transparent);
  border: 1px solid var(--stroke);
  background: linear-gradient(
    105deg,
    color-mix(in srgb, var(--accent) 7%, transparent),
    transparent 93%
  );
  color: var(--la-color-text-primary);
  line-height: 1.35;
}
[data-theme='dark'] .specialist {
  --accent: #77e5bd;
  --muted: #b1bdc4;
  --warning: #e9c487;
  --loss: #ff9da2;
}
.live {
  container-type: inline-size;
}
.live .card-heading {
  flex-wrap: nowrap;
}
.live .opponent {
  flex: 0 1 auto;
  overflow: hidden;
}
.live .opponent :deep(.n-button__content) {
  min-width: 0;
}
.live .opponent :deep(.champion-icon-container),
.live .opponent :deep(.n-icon) {
  flex-shrink: 0;
}
.live .actions {
  padding-left: 4px;
}
.live .sale {
  padding: 1px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--loss) 8%, transparent);
}
.patch {
  font-variant-numeric: tabular-nums;
  border-radius: 4px;
  padding: 1px 4px;
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.shop-track {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 8px;
}
.shop-group {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.shop-group + .shop-group::before {
  content: '›';
  font-size: 16px;
  color: var(--muted);
  margin-right: 4px;
}
.clock {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--accent);
}
.sale .clock,
.sale .item-name {
  color: var(--loss);
}
.item-name {
  margin-left: 2px;
  font-weight: 500;
}
@container (width < 910px) {
  .live:lang(en) .item-name {
    display: none;
  }
}
@container (width < 640px) {
  .record {
    display: none;
  }
  .shop-track {
    column-gap: 5px;
  }
  .card-heading {
    column-gap: 4px;
  }
  .versus,
  .date-divider {
    display: none;
  }
  .live .pinned {
    font-size: 11px;
  }
  .live .opponent {
    padding-inline: 3px;
  }
  .live .actions {
    padding-left: 0;
  }
  .shop-group + .shop-group::before {
    margin-right: 1px;
  }
}
@container (width < 575px) {
  .card-heading:has(.pinned) .game-date,
  .live:lang(en) .game-date,
  .live:lang(en) .card-heading:has(.pinned) .patch {
    display: none;
  }
}
@container (width < 460px) {
  .game-date,
  .record,
  .patch {
    display: none;
  }
}
.muted {
  color: var(--muted);
}
.accent,
.won {
  color: var(--accent);
}
.lost {
  color: var(--loss);
}
.caution {
  color: var(--warning);
}
.divider {
  height: 14px;
  border-left: 1px solid var(--stroke);
}
</style>
