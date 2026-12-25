import { type Ref, onMounted, ref, watch } from 'vue'

export type OpggWorkspace = 'data' | 'champ-select'

/**
 * [lolps] Which workspace tab of the champion-data window is selected: 选人助手 while a champion
 * select is available, 英雄数据 otherwise (the user can switch by hand in between).
 *
 * The data view holds the lane-opponent logic (matchup build, automatic loadout); the window keeps
 * it alive behind the other tab once it exists. The tab therefore always starts on the data view,
 * also when the page is created in the middle of a champion select, and only moves to 选人助手 once
 * the page is mounted (before anything is painted). Starting on 选人助手 directly would leave the
 * data view uncreated and the matchup build unrequested until the user opened the 英雄数据 tab.
 */
export function useWorkspaceTab(isChampSelectAvailable: Readonly<Ref<boolean>>) {
  const activeWorkspace = ref<OpggWorkspace>('data')

  watch(isChampSelectAvailable, (available) => {
    activeWorkspace.value = available ? 'champ-select' : 'data'
  })
  onMounted(() => {
    if (isChampSelectAvailable.value) activeWorkspace.value = 'champ-select'
  })

  return activeWorkspace
}
