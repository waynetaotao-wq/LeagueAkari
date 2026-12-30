<template>
  <div v-if="research?.visible.value" class="mb-1 flex w-full">
    <MidlaneResearchPopover v-slot="{ open, close, blur, focusDetails, setTrigger, expanded }">
      <NButton
        :ref="setTrigger"
        class="mid-research-trigger"
        :aria-expanded="expanded"
        aria-label="查看中单研究提醒"
        @focus="open"
        @blur="blur"
        @keydown.down.prevent="focusDetails"
        @click.stop="open"
        @keydown.esc.stop="close"
      >
        <span class="flex w-full min-w-0 items-center gap-1.5 text-left">
          <ChampionIcon
            v-if="research.championId.value"
            :champion-id="research.championId.value"
            class="size-4 shrink-0 rounded-full"
          />
          <span class="min-w-0 flex-1 truncate text-[11px] leading-4 font-semibold">{{
            hasData ? briefing.headline : '中单研究'
          }}</span>
          <span
            class="max-w-3/5 shrink-0 truncate text-[10px] leading-4 text-black/55 dark:text-white/55"
            >{{ note }}</span
          >
        </span>
      </NButton>
    </MidlaneResearchPopover>
  </div>
</template>

<script setup lang="ts">
import ChampionIcon from '@renderer-shared/components/widgets/ChampionIcon.vue'
import { NButton } from 'naive-ui'
import { computed } from 'vue'

import { emptyDeepResult } from './analysis'
import { buildMidlaneBriefing } from './briefing'
import { useMidlaneResearch } from './context'
import MidlaneResearchPopover from './MidlaneResearchPopover.vue'
import { researchProgressText } from './progress'

const research = useMidlaneResearch()
const deep = computed(() => research?.state.result?.deep ?? emptyDeepResult())
const hasData = computed(() => deep.value.deepGames > 0)
const briefing = computed(() => buildMidlaneBriefing(deep.value))
const progressText = computed(() => (research ? researchProgressText(research.state) : ''))
// one line: the headline carries the finding, the note only says how much it rests on
const note = computed(() => {
  if (!hasData.value) return progressText.value
  return research?.state.phase === 'deep'
    ? `${deep.value.deepGames} 场 · 仍在分析`
    : `${deep.value.deepGames} 场`
})
</script>

<style scoped>
/* the same quiet strip as the jungle line above it: no accent colour, one row */
.mid-research-trigger {
  width: 100%;
  height: auto;
  min-height: 24px;
  padding: 3px 6px;
  border: 1px solid rgb(0 0 0 / 0.08);
  border-radius: 4px;
  background: rgb(0 0 0 / 0.04);
  color: var(--la-color-text-primary);
}
[data-theme='dark'] .mid-research-trigger {
  border-color: rgb(255 255 255 / 0.09);
  background: rgb(255 255 255 / 0.05);
}
.mid-research-trigger :deep(.n-button__content) {
  width: 100%;
  min-width: 0;
}
</style>
