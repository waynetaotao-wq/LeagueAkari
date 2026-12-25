<template>
  <div class="coach-copy" :class="{ 'coach-copy-secondary': !primary }">
    <div class="coach-copy-actions">
      <NText v-if="!primary" depth="3" class="text-xs">{{
        t(texts.sent === undefined ? 'coach.copy.also' : 'coach.copy.alsoSent')
      }}</NText>
      <NButton
        v-for="(choice, index) in choices"
        :key="choice"
        :class="`coach-copy-${choice}`"
        :type="primary && index === 0 ? 'primary' : 'default'"
        :secondary="!(primary && index === 0)"
        :size="primary ? 'medium' : 'tiny'"
        :title="choice === 'short' ? t('coach.copy.shortHint') : undefined"
        @click="copy(choice)"
        >{{ t(`coach.copy.${choice}`, { chars: size(choice) }) }}</NButton
      >
    </div>
    <NText v-if="primary && texts.short !== undefined" depth="3" class="text-xs">{{
      t('coach.copy.shortHint')
    }}</NText>
    <!-- 接入了服务时，「开始复盘」那一行已经说了还在读取，这里不重复 -->
    <NText v-if="primary && loading" depth="3" class="text-xs">{{ t('coach.copy.loading') }}</NText>

    <div v-if="outcome" class="coach-copy-notice" role="status" aria-live="polite">
      <template v-if="outcome.copied">
        <NText type="success">{{
          t(`coach.copy.done.${outcome.choice}`, { chars: outcome.chars })
        }}</NText>
        <NText v-if="outcome.loading" type="warning" class="text-xs">{{
          t('coach.copy.copiedWhileLoading')
        }}</NText>
        <NText v-else-if="outcome.statisticsMissing" type="warning" class="text-xs">{{
          t('coach.copy.copiedWithoutStatistics')
        }}</NText>
      </template>
      <template v-else>
        <NText type="error">{{ t('coach.copy.failed') }}</NText>
        <NInput
          type="textarea"
          size="small"
          readonly
          :value="outcome.text"
          :autosize="{ minRows: 3, maxRows: 6 }"
          :input-props="{ 'aria-label': t('coach.copy.manual') }"
        />
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { writeClipboardText } from '@renderer-shared/utils/clipboard'
import { useTranslation } from 'i18next-vue'
import { NButton, NInput, NText } from 'naive-ui'
import { computed, shallowRef } from 'vue'

import type { ReviewCoachVariant } from './coach-format'

// [lolps] 「复制给 AI」：不用密钥、不用接入任何服务。把程序本来要发给 AI 服务的内容（提示词加
// 第一条消息）放到剪贴板上，用户自己粘贴到 Claude、豆包、ChatGPT 这类聊天应用里发送。
// 排位参考没读到也照样能复制：复制的内容自己会写明没有，这里再用一句话告诉用户。

/**
 * `full` and `short` are what a review started now would send. `sent` is what the conversation
 * on screen sent when it started; it is offered under an answer, where "what would be sent now"
 * is a different text.
 */
type CopyChoice = ReviewCoachVariant | 'sent'
const CHOICES: readonly CopyChoice[] = ['full', 'short', 'sent']

const props = defineProps<{
  /** The texts on offer, each the whole thing put on the clipboard: instructions, then the game. */
  texts: Partial<Record<CopyChoice, string>>
  /** Copying is the main way to use the coach here: no AI service is connected. */
  primary: boolean
  /** Ranked statistics or champion abilities are still being read; a copy made now lacks them. */
  loading: boolean
  /** The ranked statistics could not be had; the copied text says so itself. */
  statisticsMissing: boolean
}>()
const { t } = useTranslation(undefined, { keyPrefix: 'reviewStudio' })

const choices = computed(() => CHOICES.filter((choice) => props.texts[choice] !== undefined))
const size = (choice: CopyChoice) => (props.texts[choice] ?? '').length.toLocaleString()

/** What the last click did. A failed copy keeps the text, so it can still be copied by hand. */
type CopyOutcome =
  | {
      copied: true
      choice: CopyChoice
      chars: string
      loading: boolean
      statisticsMissing: boolean
    }
  | { copied: false; text: string }
const outcome = shallowRef<CopyOutcome | null>(null)
let attempts = 0

async function copy(choice: CopyChoice) {
  // 复制的是点下去那一刻的内容；提示里说的也是那一刻的情况，之后读到的统计不算在内。
  const text = props.texts[choice] ?? ''
  // 「还在读取」「没取到统计」说的是现在的数据；已经发出去的那一份里有什么早就定了，不提这些。
  const current = choice !== 'sent'
  const loading = current && props.loading
  const statisticsMissing = current && props.statisticsMissing
  const attempt = ++attempts
  let result: CopyOutcome
  try {
    await writeClipboardText(text)
    result = {
      copied: true,
      choice,
      chars: text.length.toLocaleString(),
      loading,
      statisticsMissing
    }
  } catch {
    result = { copied: false, text }
  }
  // 连点两次时只报最后一次的结果。
  if (attempt === attempts) outcome.value = result
}
</script>

<style scoped>
.coach-copy,
.coach-copy-notice {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
}
.coach-copy-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.coach-copy-secondary,
.coach-copy-secondary .coach-copy-notice {
  gap: 6px;
}
.coach-copy-secondary .coach-copy-actions {
  gap: 8px;
}
.coach-copy-notice {
  font-size: 13px;
  line-height: 1.7;
}
</style>
