<template>
  <span
    class="inline-flex shrink-0 items-center justify-center align-middle"
    :aria-label="label"
    role="img"
  >
    <ItemDisplay v-if="kind === 'item' && resources.items.display(id)" :item-id="id" :size="size" />
    <PerkDisplay
      v-else-if="kind === 'perk' && resources.perks.display(id)"
      :perk-id="id"
      :size="size"
      :max-width="300"
    />
    <PerkstyleDisplay
      v-else-if="kind === 'style' && resources.perkStyles.display(id)"
      :perkstyle-id="id"
      :size="size"
    />
    <SummonerSpellDisplay
      v-else-if="kind === 'spell' && resources.summonerSpells.display(id)"
      :spell-id="id"
      :size="size"
    />
    <NTooltip v-else>
      <template #trigger>
        <span
          class="inline-flex items-center justify-center rounded bg-black/8 text-[10px] dark:bg-white/10"
          :style="{ height: size + 'px', minWidth: size + 'px' }"
          >{{ label.startsWith('#') ? '?' : label.slice(0, 2) }}</span
        >
      </template>
      {{ label }}
    </NTooltip>
  </span>
</template>

<script setup lang="ts">
import ItemDisplay from '@renderer-shared/components/widgets/ItemDisplay.vue'
import PerkDisplay from '@renderer-shared/components/widgets/PerkDisplay.vue'
import PerkstyleDisplay from '@renderer-shared/components/widgets/PerkstyleDisplay.vue'
import SummonerSpellDisplay from '@renderer-shared/components/widgets/SummonerSpellDisplay.vue'
import { useAkariResourceProvider } from '@renderer-shared/providers/akari-resource'
import { NTooltip } from 'naive-ui'

import type { IconKind } from './build-view'

const {
  id,
  kind,
  size = 19,
  label
} = defineProps<{ id: number; kind: IconKind; size?: number; label: string }>()
const resources = useAkariResourceProvider()
</script>
