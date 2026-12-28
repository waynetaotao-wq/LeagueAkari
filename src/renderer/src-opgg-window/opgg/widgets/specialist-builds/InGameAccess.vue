<template>
  <NButton size="tiny" quaternary @click="open = true">{{ t('opgg.specialist.live.how') }}</NButton>
  <NModal
    v-if="open"
    v-model:show="open"
    preset="card"
    class="max-w-[92vw]"
    :style="{ width: '414px' }"
    size="small"
    :title="t('opgg.specialist.live.access', { label })"
  >
    <div class="flex flex-col gap-3 text-xs">
      <span>{{ t('opgg.specialist.live.find') }}</span>
      <span>{{ t('opgg.specialist.live.saveHint') }}</span>
      <div
        v-if="app.nativeSupport.nativeInput.available"
        class="flex flex-col gap-2 rounded-md bg-black/5 p-3 dark:bg-white/5"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold">{{ t('opgg.specialist.live.shortcut') }}</span>
          <ShortcutSelector
            :target-id="AkariOpggWindow.SHOW_WINDOW_SHORTCUT_TARGET_ID"
            :shortcut-id="hero.settings.showShortcut"
            @update:shortcut-id="setShortcut"
          />
        </div>
        <span v-if="hero.settings.showShortcut">{{
          t('opgg.specialist.live.heroKey', { key: hero.settings.showShortcut })
        }}</span>
        <span v-else>{{ t('opgg.specialist.live.setup') }}</span>
        <span v-if="panel.settings.enabled && panel.settings.showShortcut">{{
          t('opgg.specialist.live.panelKey', { key: panel.settings.showShortcut })
        }}</span>
      </div>
      <span>{{ t('opgg.specialist.live.direct') }}</span>
    </div>
  </NModal>
</template>

<script setup lang="ts">
import ShortcutSelector from '@main-window/components/ShortcutSelector.vue'
import { useInstance } from '@renderer-shared/shards'
import { useAppCommonStore } from '@renderer-shared/shards/app-common/store'
import { AkariOpggWindow, WindowManagerRenderer } from '@renderer-shared/shards/window-manager'
import {
  useOngoingGameWindowStore,
  useOpggWindowStore
} from '@renderer-shared/shards/window-manager/store'
import { useTranslation } from 'i18next-vue'
import { NButton, NModal, useMessage } from 'naive-ui'
import { ref } from 'vue'

// [lolps] This edits the existing window shortcut, never a separate game binding.
/** `label`: the specialist whose builds the card shows. */
defineProps<{ label: string }>()
const { t } = useTranslation()
const app = useAppCommonStore()
const hero = useOpggWindowStore()
const panel = useOngoingGameWindowStore()
const manager = useInstance(WindowManagerRenderer)
const message = useMessage()
const open = ref(false)
async function setShortcut(value: string | null) {
  if (!app.nativeSupport.nativeInput.available || value === hero.settings.showShortcut) return
  try {
    await manager.opggWindow.setShowShortcut(value)
  } catch {
    message.warning(t('opgg.specialist.live.keyFailed'))
  }
}
</script>
