import { useInstance } from '@renderer-shared/shards'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { CHAMPION_DATA_MAIN_NAMESPACE } from '@renderer-shared/shards/champion-data/context'
import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import type { SpecialistHistory } from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import { LANE_ORDER, type LaneName } from '@shared/utils/lane-assignment'
import { computed, ref, shallowRef, watch } from 'vue'

import { useOpgg } from '../../context'
import { matchupGames } from './build-view'
import { selectOpponent, useDraftObservation, zedDraft } from './draft'
import { useSpecialistImport } from './use-import'

export function useSpecialist() {
  const league = useLeagueClientStore()
  const championData = useInstance(ChampionDataRenderer)
  const dataStore = useChampionDataStore()
  const ipc = useInstance(AkariIpcRenderer)
  const builds = useInstance(SpecialistBuildsRenderer)
  const { effectiveSource, region, tier, version, windowShown } = useOpgg()
  const observation = useDraftObservation()
  const draft = computed(() =>
    dataStore.availability.sources.opgg.enabled
      ? zedDraft(
          league.gameflow.phase,
          league.champSelect.session,
          league.gameflow.session?.gameData.queue,
          observation?.value?.value
        )
      : null
  )
  const manual = ref(0)
  const key = computed(() => draft.value?.key ?? '')
  const ids = computed(() => draft.value?.ids ?? [])
  const pendingMid = computed(() => draft.value?.pendingMid ?? false)
  const visible = computed(() => !!key.value && windowShown.value)
  const priors = shallowRef<RolePriors | null>(null)
  const target = computed(() =>
    draft.value ? selectOpponent(draft.value, manual.value, priors.value) : null
  )

  watch(
    key,
    () => {
      manual.value = 0
    },
    { flush: 'sync' }
  )
  watch(
    () => (draft.value?.known?.source === 'manual' ? draft.value.known.championId : 0),
    (id, previous) => {
      if (id || previous) manual.value = 0
    },
    { flush: 'sync' }
  )
  watch(
    ids,
    (values) => {
      if (!values.includes(manual.value)) manual.value = 0
    },
    { flush: 'sync' }
  )

  // A window opened mid-draft can start in the assistant before the counter panel has ever mounted.
  const needPriors = computed(() => {
    if (!visible.value || !draft.value?.eligible.length || draft.value.shared || !version.value)
      return ''
    if (effectiveSource.value !== 'opgg' && effectiveSource.value !== 'lolps') return ''
    return [effectiveSource.value, region.value, tier.value, version.value].join('|')
  })
  watch(
    needPriors,
    (request, _, onCleanup) => {
      priors.value = null
      if (!request) return
      let cancelled = false
      let retry: ReturnType<typeof setTimeout> | undefined
      const load = async () => {
        try {
          let result: RolePriors = {}
          if (effectiveSource.value === 'opgg') {
            result = await ipc.call<RolePriors>(
              CHAMPION_DATA_MAIN_NAMESPACE,
              'counterIntel/rolePriors',
              region.value,
              tier.value,
              version.value
            )
          } else {
            const response = await championData.loadOverview({
              source: 'lolps',
              mode: 'ranked',
              region: region.value,
              tier: tier.value,
              patch: version.value!,
              position: 'all'
            })
            if (response.status !== 'success') throw new Error('Role data unavailable')
            for (const row of response.data.sections.champions) {
              for (const position of row.positions?.length ? row.positions : [row]) {
                if (!LANE_ORDER.includes(position.position as LaneName)) continue
                const rates = (result[row.championId] ??= {})
                rates[position.position as LaneName] = position.performance.games ?? 0
              }
            }
            for (const rates of Object.values(result)) {
              const total = Object.values(rates).reduce((sum, n) => sum + (n ?? 0), 0)
              if (total > 0) for (const lane of LANE_ORDER) rates[lane] = (rates[lane] ?? 0) / total
            }
          }
          if (!cancelled && needPriors.value === request) priors.value = result
        } catch {
          if (!cancelled && needPriors.value === request) retry = setTimeout(load, 15000)
        }
      }
      void load()
      onCleanup(() => {
        cancelled = true
        clearTimeout(retry)
      })
    },
    { immediate: true }
  )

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
  const matchup = computed(() => matchupGames(history.value?.games ?? [], target.value?.id ?? 0))
  const { display, reapply } = useSpecialistImport({
    draft,
    opponent: target,
    priors,
    history,
    visible,
    featured: computed(() => matchup.value.featured)
  })
  return {
    history,
    failed,
    manual,
    ids,
    target,
    visible,
    key,
    pendingMid,
    matchup,
    display,
    reapply
  }
}
