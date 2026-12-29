import { useInstance } from '@renderer-shared/shards'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import { type SpecialistHistory, specialistFor } from '@shared/shards/specialist-builds'
import { type Ref, computed, ref, shallowRef, watch } from 'vue'

/**
 * How long a champion has to stay shown before its specialist's two sources are asked for the
 * first time. Clicking through the champion grid passes over a champion in less than this, and
 * then nothing is requested for it.
 */
export const ON_DEMAND_SETTLE_MS = 400

/**
 * The games of the specialist of `championId`, read only while `visible`: asking is what makes
 * the main process contact that account's two public sources. Zed99, which is read ahead at
 * start-up, is checked at once as before; any other specialist first shows what is on disk and
 * asks the sources once the champion has stayed shown for ON_DEMAND_SETTLE_MS. While shown,
 * every history is checked again once a minute. When an on-demand champion is no longer shown,
 * the main process is told, so that it can end a reading it has under way for that account.
 *
 * `visible` is the caller's word for "this card is at work". The in-game card is at work while
 * it is on screen. The champion-select card is also at work out of view while an automatic
 * import is switched on, because the import needs the record whether or not anyone is looking.
 */
export function useSpecialistHistory(
  visible: Readonly<Ref<boolean>>,
  championId: Readonly<Ref<number>>
) {
  const builds = useInstance(SpecialistBuildsRenderer)
  // The champion whose history is on screen, or 0. A champion without a specialist has none.
  const shown = computed(() =>
    visible.value && specialistFor(championId.value) ? championId.value : 0
  )
  // What was read, and for which champion: one champion's games are never handed out as
  // another's, not even for the moment between a trade and the next reading.
  const loaded = shallowRef<{ champion: number; data: SpecialistHistory } | null>(null)
  const failure = ref(0)
  const history = computed(() =>
    shown.value && loaded.value?.champion === shown.value ? loaded.value.data : null
  )
  const failed = computed(() => !!shown.value && failure.value === shown.value)
  let requestId = 0
  // `fromDisk`: the first look at a history that is read on demand, before its sources are asked.
  async function check(refresh: boolean, fromDisk = false) {
    const champion = shown.value
    if (!champion) return
    const generation = ++requestId
    try {
      const data = await builds.getHistory(champion, refresh)
      // An answer that a later request, or another champion, has overtaken is dropped. One that
      // is kept is kept together with its champion: see `history` above.
      if (generation !== requestId) return
      // Nothing on disk and nothing read yet: stay in the loading state until the sources answer.
      if (fromDisk && !data.checkedAt && !data.games.length && !data.unavailable) return
      loaded.value = { champion, data }
      failure.value = 0
    } catch {
      if (generation === requestId) failure.value = champion
    }
  }
  builds.onHistoryUpdated((updated) => {
    if (updated === shown.value) void check(false)
  })
  watch(
    shown,
    (champion, _, onCleanup) => {
      // A fresh snapshot may have marked this game as disputed while we were hidden.
      loaded.value = null
      failure.value = 0
      if (!champion) return
      let settle: ReturnType<typeof setTimeout> | undefined
      const readAhead = !!specialistFor(champion)?.prefetch
      if (readAhead) void check(true)
      else {
        void check(false, true)
        settle = setTimeout(() => void check(true), ON_DEMAND_SETTLE_MS)
      }
      // Leave a small margin around the main process's one-minute deduplication window.
      const timer = setInterval(() => void check(true), 61000)
      onCleanup(() => {
        requestId++
        clearTimeout(settle)
        clearInterval(timer)
        // The champion is no longer shown here: another one is, the card or the window is hidden,
        // or champion select was left. The main process may be in the middle of reading this
        // account for nobody. Zed99 is read ahead whatever is shown, so nothing is said for it.
        if (!readAhead) void Promise.resolve(builds.stopShowing(champion)).catch(() => {})
      })
    },
    { immediate: true }
  )

  return { history, failed }
}
