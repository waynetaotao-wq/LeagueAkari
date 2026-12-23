import { useInstance } from '@renderer-shared/shards'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import type { SpecialistHistory } from '@shared/shards/specialist-builds'
import { type Ref, ref, shallowRef, watch } from 'vue'

export function useSpecialistHistory(visible: Readonly<Ref<boolean>>) {
  const builds = useInstance(SpecialistBuildsRenderer)
  const history = shallowRef<SpecialistHistory | null>(null)
  const failed = ref(false)
  let requestId = 0
  async function check(refresh: boolean) {
    if (!visible.value) return
    const generation = ++requestId
    try {
      const data = await builds.getHistory(refresh)
      if (generation !== requestId || !visible.value) return
      history.value = data
      failed.value = false
    } catch {
      if (generation === requestId) failed.value = true
    }
  }
  builds.onHistoryUpdated(() => void check(false))
  watch(
    visible,
    (shown, _, onCleanup) => {
      if (!shown) {
        // A fresh snapshot may have marked this game as disputed while we were hidden.
        history.value = null
        failed.value = false
        return
      }
      void check(true)
      // Leave a small margin around the main process's one-minute deduplication window.
      const timer = setInterval(() => void check(true), 61000)
      onCleanup(() => {
        requestId++
        clearInterval(timer)
      })
    },
    { immediate: true }
  )

  return { history, failed }
}
