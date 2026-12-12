<template>
  <section
    class="specialist mx-2 mb-1 shrink-0 rounded-md px-2 py-1.5 text-xs"
    :aria-label="t('opgg.specialist.title')"
  >
    <div class="flex min-w-0 items-center gap-1.5">
      <span class="shrink-0 text-[13px] font-bold tracking-wide">Zed99</span>
      <span class="muted shrink-0">{{ t('opgg.specialist.queue') }}</span>
      <NDropdown
        v-if="enemyIds.length"
        trigger="click"
        :options="options"
        @select="emit('preview', Number($event))"
      >
        <NButton size="tiny" quaternary class="min-w-0">
          <ChampionIcon v-if="target" :champion-id="target.id" class="mr-1 size-4 rounded-full" />
          <span class="truncate">{{ target ? opponent : t('opgg.specialist.choose') }}</span>
          <NIcon class="ml-0.5"><ChevronDown /></NIcon>
        </NButton>
      </NDropdown>
      <span v-if="target" class="muted shrink-0">{{
        t('opgg.specialist.reason.' + target.reason)
      }}</span>
      <span v-else class="muted min-w-0 truncate">{{ waiting }}</span>
      <span v-if="path.sales.length" class="caution shrink-0">{{
        t('opgg.specialist.changed')
      }}</span>
      <div class="min-w-0 flex-1" />
      <NTooltip>
        <template #trigger>
          <span class="inline-flex shrink-0 items-center gap-1" role="status" :aria-label="status">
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
          {{ t('opgg.specialist.details', { count: rows.length }) }}
        </NButton>
        <NButton
          size="tiny"
          quaternary
          circle
          :aria-label="t(collapsed ? 'opgg.specialist.expand' : 'opgg.specialist.collapse')"
          :aria-expanded="!collapsed"
          @click="collapsed = !collapsed"
        >
          <template #icon
            ><NIcon><ChevronDown v-if="collapsed" /><ChevronUp v-else /></NIcon
          ></template>
        </NButton>
      </template>
    </div>

    <div v-if="target && !featured" class="muted mt-1 truncate" role="status">
      {{ emptyMessage }}
    </div>
    <div v-else-if="featured && !collapsed" class="mt-1 flex flex-col gap-1">
      <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span class="muted">{{ dateTime(featured.startedAt, false) }}</span>
        <span v-if="featured.patch" class="muted">{{ featured.patch }}</span>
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
      <div
        v-if="featured !== rows[0] || !featured.runes || !featured.purchases || older"
        class="caution"
      >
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
      :catalogue="catalogue"
      :status="status"
      :name="name"
      @close="show = false"
    />
  </section>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import type { SpecialistHistory } from '@shared/shards/specialist-builds'
import { ChevronDown, ChevronUp } from '@vicons/ionicons5'
import { useTranslation } from 'i18next-vue'
import { NButton, NDropdown, NIcon, NSpin, NTooltip } from 'naive-ui'
import { computed, ref, watch } from 'vue'

import BuildIcon from './BuildIcon.vue'
import SpecialistDetails from './SpecialistDetails.vue'
import { type IconKind, dateTime, labelFor, matchupGames, milestones } from './build-view'
import type { Opponent } from './draft'

const props = defineProps<{
  history: SpecialistHistory | null
  failed: boolean
  target: Opponent | null
  enemyIds: number[]
  manual: number
  pendingMid: boolean
}>()
const emit = defineEmits<{ preview: [id: number] }>()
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
const matchup = computed(() => matchupGames(props.history?.games ?? [], props.target?.id ?? 0))
const rows = computed(() => matchup.value.rows)
const featured = computed(() => matchup.value.featured)
const options = computed(() => [
  { key: 0, label: t('opgg.specialist.follow') },
  ...props.enemyIds.map((id) => ({
    key: id,
    label: name('champion', id) + (id === props.manual ? ' ✓' : '')
  }))
])
const loading = computed(() => !props.failed && (!props.history || props.history.refreshing))
const healthy = computed(
  () => !!props.history?.opgg && props.history.deeplol && !props.history.partial && !props.failed
)
const cached = computed(
  () =>
    !!props.history?.games.length &&
    (props.failed || (!props.history?.opgg && !props.history?.deeplol))
)
const status = computed(() => {
  const data = props.history
  if (!data?.checkedAt)
    return t(loading.value ? 'opgg.specialist.loading' : 'opgg.specialist.unavailable')
  const state = loading.value
    ? 'loading'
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
const waiting = computed(() =>
  t(
    props.pendingMid
      ? 'opgg.specialist.pendingMid'
      : props.enemyIds.length
        ? 'opgg.specialist.unconfirmed'
        : 'opgg.specialist.wait'
  )
)
const emptyMessage = computed(() => {
  if (loading.value) return t('opgg.specialist.loading')
  if (cached.value) return t('opgg.specialist.noCachedMatch', { champion: opponent.value })
  if (props.failed || (!props.history?.opgg && !props.history?.deeplol))
    return t('opgg.specialist.unavailable')
  return t('opgg.specialist.noMatch', {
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
const older = computed(
  () =>
    !!featured.value?.patch &&
    catalogue.value &&
    !catalogue.value.patch.startsWith(featured.value.patch + '.')
)
const note = computed(() => {
  if (featured.value !== rows.value[0]) return t('opgg.specialist.newerIncomplete')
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
