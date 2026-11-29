import { defineStore } from 'pinia'
import { shallowReactive } from 'vue'

export const useDesktopFocusStore = defineStore('shard:desktop-focus-renderer', () => {
  const settings = shallowReactive({
    hideDesktopIcons: true,
    blackBackdrop: false
  })

  const state = shallowReactive({
    supported: false,
    previewing: false,
    helperUnavailable: false
  })

  return {
    settings,
    state
  }
})
