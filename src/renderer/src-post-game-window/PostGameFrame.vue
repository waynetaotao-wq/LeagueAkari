<template>
  <div class="pg-root">
    <!-- 顶栏：可拖拽 -->
    <header class="pg-header">
      <span class="pg-title">{{ t('title') }}</span>
      <span v-if="weightsNote" class="pg-weights">{{ weightsNote }}</span>
      <NButton
        class="no-drag ml-auto"
        size="tiny"
        quaternary
        circle
        :title="t('close')"
        @click="emit('close')"
      >
        <template #icon>
          <NIcon><CloseIcon /></NIcon>
        </template>
      </NButton>
    </header>

    <!-- 没有内容可画时的一句话：等待、拉取中、失败，或这一局没有小结 -->
    <div v-if="notice" class="pg-center">
      <NSpin v-if="loading" size="small" />
      <div class="pg-hint">{{ notice }}</div>
      <NButton v-if="closable" class="no-drag" size="small" secondary @click="emit('close')">{{
        t('close')
      }}</NButton>
    </div>
    <slot v-else />
  </div>
</template>

<script setup lang="ts">
import { Close as CloseIcon } from '@vicons/ionicons5'
import { useTranslation } from 'i18next-vue'
import { NButton, NIcon, NSpin } from 'naive-ui'

// [lolps] 赛后小结弹窗的外框：标题栏，以及没有内容时居中的一句说明。

defineProps<{
  /** 评分权重的来源，标题旁的小字 */
  weightsNote?: string
  /** 有值时只显示这句话，不显示内容 */
  notice?: string | null
  loading?: boolean
  /** 这句话是最终状态（不是在等数据）：给一个关闭按钮 */
  closable?: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useTranslation(undefined, { keyPrefix: 'postGame' })
</script>

<style scoped>
.pg-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: #141416;
  color: #e6e6e6;
  font-size: 12px;
  user-select: none;
}
.pg-header {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  /* 高度预算见 PostGameSummary.vue：标题栏连底边一共 30 */
  height: 30px;
  box-sizing: border-box;
  padding: 0 10px 0 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  -webkit-app-region: drag;
}
.no-drag {
  -webkit-app-region: no-drag;
}
.pg-title {
  font-weight: 700;
  font-size: 13px;
  letter-spacing: 0.5px;
}
.pg-weights {
  font-size: 10px;
  color: rgba(255, 255, 255, 0.45);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pg-center {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 0 24px;
  text-align: center;
}
.pg-hint {
  color: rgba(255, 255, 255, 0.55);
  line-height: 1.6;
}
</style>
