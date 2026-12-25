<template>
  <NPopover trigger="click" placement="bottom-end" :show-arrow="false">
    <template #trigger>
      <NButton size="small" secondary :type="linkedCount ? 'primary' : 'default'">
        {{
          linkedCount
            ? t('ongoingGame.flexDraft.accounts.buttonLinked', { count: linkedCount })
            : t('ongoingGame.flexDraft.accounts.button')
        }}
      </NButton>
    </template>
    <div class="own-accounts">
      <strong>{{ t('ongoingGame.flexDraft.accounts.title') }}</strong>
      <div class="own-accounts-list">
        <NCheckbox
          v-for="(account, index) in accounts"
          :key="account.puuid"
          :checked="account.linked"
          @update:checked="emit('link', account.puuid, $event)"
        >
          <span class="own-accounts-name">{{
            hideNames || !account.displayName
              ? t('ongoingGame.flexDraft.accounts.anonymous', { index: index + 1 })
              : account.displayName
          }}</span>
          <span class="own-accounts-muted">{{
            t('ongoingGame.flexDraft.accounts.lastSeen', {
              date: dayjs(account.lastSeenAt).format('MM-DD')
            })
          }}</span>
        </NCheckbox>
      </div>
      <div class="own-accounts-muted">{{ t('ongoingGame.flexDraft.accounts.hint') }}</div>
    </div>
  </NPopover>
</template>

<script setup lang="ts">
import type { DraftOwnAccount } from '@shared/shards/draft-journal'
import dayjs from 'dayjs'
import { useTranslation } from 'i18next-vue'
import { NButton, NCheckbox, NPopover } from 'naive-ui'
import { computed } from 'vue'

/**
 * [lolps] 「这些也是我的号」：列出在这台电脑上登录过的同大区其他账号，默认都不勾。
 * 勾选与否只由用户决定；这里只负责显示和把勾选动作交出去。
 */
const props = defineProps<{
  accounts: DraftOwnAccount[]
  /** Streamer mode: account names are not put on screen. */
  hideNames?: boolean
}>()
const emit = defineEmits<{ link: [puuid: string, linked: boolean] }>()
const { t } = useTranslation()
const linkedCount = computed(() => props.accounts.filter((account) => account.linked).length)
</script>

<style scoped>
.own-accounts {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 300px;
  font-size: 12px;
}
.own-accounts-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.own-accounts-name {
  margin-right: 8px;
}
.own-accounts-muted {
  color: color-mix(in srgb, var(--la-color-text-primary) 65%, transparent);
  font-size: 11px;
  line-height: 1.5;
}
</style>
