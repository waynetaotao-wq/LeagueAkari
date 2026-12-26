<template>
  <div class="learning">
    <div class="learning-head">
      <NButton text size="small" :aria-expanded="open" @click="open = !open">
        <span class="learning-label">{{ t('ongoingGame.flexDraft.learning.title') }}</span>
        <span class="state" :class="{ 'is-active': active.length > 0 }">{{ summary }}</span>
        <NIcon :size="14" :class="{ up: open }" aria-hidden="true"><ChevronDown /></NIcon>
      </NButton>
      <span v-if="error" class="error" role="alert">{{
        t('ongoingGame.flexDraft.learning.error')
      }}</span>
      <NSwitch
        size="small"
        :value="enabled"
        :loading="saving"
        :disabled="saving"
        :aria-label="t('ongoingGame.flexDraft.learning.title')"
        @update:value="emit('change', $event)"
      />
    </div>
    <div v-if="open" class="learning-body">
      <template v-if="enabled && learning">
        <div class="learning-grid">
          <div v-for="key in channels" :key="key" class="learning-channel">
            <div class="channel-line">
              <strong>{{ t(`ongoingGame.flexDraft.learning.${key}`) }}</strong>
              <span :class="{ 'is-active': learning.checks[key].status === 'active' }">
                {{ t(`ongoingGame.flexDraft.learning.status.${learning.checks[key].status}`) }}
              </span>
            </div>
            <div>{{ progress(learning.checks[key]) }}</div>
            <div v-if="learning.checks[key].status === 'collecting'">
              {{ t(`ongoingGame.flexDraft.learning.needs.${key}`) }}
            </div>
            <div v-if="learning.checks[key].tested >= learning.checks[key].needed" class="errors">
              {{ errors(learning.checks[key]) }}
            </div>
            <div v-if="effects[key]" class="effect">{{ effects[key] }}</div>
          </div>
        </div>
        <div>{{ t('ongoingGame.flexDraft.learning.scope', { count: learning.games }) }}</div>
        <div v-if="learning.withGold">
          {{ t('ongoingGame.flexDraft.learning.archive', { count: learning.withGold }) }}
        </div>
        <div>{{ t('ongoingGame.flexDraft.learning.method') }}</div>
      </template>
      <span v-else>{{
        t(
          !enabled
            ? 'ongoingGame.flexDraft.learning.offHint'
            : 'ongoingGame.flexDraft.learning.waitHint'
        )
      }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useTranslation } from 'i18next-vue'
import { ChevronDown } from '@vicons/ionicons5'
import { NButton, NIcon, NSwitch } from 'naive-ui'
import { computed, ref } from 'vue'

import type { DraftLearning, LearningCheck, LearningChannel } from './learning'

const props = defineProps<{
  enabled: boolean
  learning?: DraftLearning | null
  effects: Record<LearningChannel, string>
  saving?: boolean
  error?: boolean
}>()
const emit = defineEmits<{ change: [value: boolean] }>()
const { t } = useTranslation()
const open = ref(false)
const channels = ['pick', 'ban', 'opponent'] as const
const active = computed(() =>
  channels.filter((key) => props.enabled && props.learning?.checks[key].status === 'active')
)
const summary = computed(() => {
  if (!props.enabled) return t('ongoingGame.flexDraft.learning.off')
  if (!props.learning) return t('ongoingGame.flexDraft.learning.wait')
  const effects = active.value.filter((key) => props.effects[key])
  if (effects.length)
    return t('ongoingGame.flexDraft.learning.applied', {
      items: effects.map((key) => t(`ongoingGame.flexDraft.learning.${key}`)).join(' · ')
    })
  if (active.value.length)
    return t('ongoingGame.flexDraft.learning.ready', { count: props.learning.games })
  const state = channels.some((key) => props.learning?.checks[key].status === 'paused')
    ? 'paused'
    : channels.some((key) => props.learning?.checks[key].status === 'checking')
      ? 'checking'
      : 'collecting'
  return t(`ongoingGame.flexDraft.learning.brief.${state}`, { count: props.learning.games })
})
function progress(check: LearningCheck) {
  return check.tested >= check.needed
    ? t('ongoingGame.flexDraft.learning.tested', { count: check.tested })
    : t('ongoingGame.flexDraft.learning.progress', { tested: check.tested, needed: check.needed })
}
function errors(check: LearningCheck) {
  return t('ongoingGame.flexDraft.learning.errorPair', {
    before: check.baseline?.toFixed(4),
    after: check.adjusted?.toFixed(4)
  })
}
</script>

<style scoped>
.learning {
  margin-top: 8px;
  font-size: 12px;
}
.learning-head,
.channel-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
}
.learning-head :deep(.n-button__content) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-start;
  height: auto;
  gap: 6px;
  white-space: normal;
  line-height: 1.5;
  font-size: 12px;
}
.learning-head .n-button {
  max-width: calc(100% - 48px);
  height: auto;
}
.learning-label {
  font-weight: 600;
}
.up {
  transform: rotate(180deg);
}
.state,
.learning-body {
  color: color-mix(in srgb, var(--la-color-text-primary) 76%, transparent);
}
.learning-body {
  padding: 9px 0 3px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.learning-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 218px), 1fr));
  gap: 8px;
  margin-bottom: 8px;
}
.learning-channel {
  min-width: 0;
  padding: 8px 10px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--la-color-text-primary) 4%, transparent);
  font-variant-numeric: tabular-nums;
}
.channel-line {
  justify-content: space-between;
}
.channel-line strong,
.effect {
  color: var(--la-color-text-primary);
}
.is-active {
  color: var(--la-color-link);
}
.error {
  color: var(--la-color-danger, var(--la-color-text-primary));
}
</style>
