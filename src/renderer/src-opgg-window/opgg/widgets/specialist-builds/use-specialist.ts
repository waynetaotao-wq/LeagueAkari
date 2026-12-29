import { useOpggStore } from '@opgg-window/shards/opgg/store'
import { matchupGames, useSpecialistHistory } from '@renderer-shared/components/specialist-builds'
import { useInstance } from '@renderer-shared/shards'
import { ChampionDataRenderer } from '@renderer-shared/shards/champion-data'
import { CHAMPION_DATA_MAIN_NAMESPACE } from '@renderer-shared/shards/champion-data/context'
import { useChampionDataStore } from '@renderer-shared/shards/champion-data/store'
import { AkariIpcRenderer } from '@renderer-shared/shards/ipc'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { SpecialistBuildsRenderer } from '@renderer-shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import { LANE_ORDER, type LaneName } from '@shared/utils/lane-assignment'
import { useTranslation } from 'i18next-vue'
import { useMessage } from 'naive-ui'
import { computed, ref, shallowRef, watch } from 'vue'

import { useOpgg } from '../../context'
import { areSameMatchupSession } from '../../matchup-lifecycle'
import { describeCard, selectOpponent, specialistDraft, useDraftObservation } from './draft'
import { suppliesRoleStatistics } from './import-rules'
import { useSpecialistImport } from './use-import'
import { useSpecialistLog } from './use-log'

/**
 * [lolps] The whole logic of the champion select card. Everything follows the specialist of
 * the champion the player shows, hovers or holds (`draft.specialist`): its games, its label,
 * its import. For a champion without a specialist there is no draft and nothing happens.
 */
export function useSpecialist() {
  const league = useLeagueClientStore()
  const { t } = useTranslation()
  const message = useMessage()
  const championData = useInstance(ChampionDataRenderer)
  const dataStore = useChampionDataStore()
  const ipc = useInstance(AkariIpcRenderer)
  const builds = useInstance(SpecialistBuildsRenderer)
  const settings = useOpggStore().frontendSettings
  const { effectiveSource, region, tier, version, windowShown } = useOpgg()
  const observation = useDraftObservation()
  const draft = computed(() =>
    dataStore.availability.sources.opgg.enabled
      ? specialistDraft(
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
  // The champion the card is for, and the fixed public account behind it.
  const championId = computed(() => draft.value?.championId ?? 0)
  const specialist = computed(() => draft.value?.specialist ?? null)
  const pendingLane = computed(() => draft.value?.pendingLane ?? false)
  // The lane the opponent is looked up for, and whether it is only assumed.
  const lane = computed(() => draft.value?.lane ?? null)
  const assumedLane = computed(() => draft.value?.assumedLane ?? false)
  // The card is drawn only while its window is in front of the user.
  const visible = computed(() => !!key.value && windowShown.value)
  // [lolps] The automatic import does not wait for the window to be looked at. The window pops
  // up when a champion select starts and is usually minimized again within seconds (the logs
  // of 2026-12-28: at the moment the import became possible it was minimized in five of twelve
  // champion selects), and an import that only ran in view was given up as "not in time" each
  // time. With either import switched on, the card's logic runs for the whole champion select:
  // the public record is read, the role statistics are loaded and the import is made behind a
  // window that is minimized or put away. With both switched off nothing is read out of view.
  const importing = computed(
    () => settings.autoZed99Runes === true || settings.autoZed99Spells === true
  )
  const active = computed(() => !!key.value && (windowShown.value || importing.value))
  const priors = shallowRef<RolePriors | null>(null)
  const laneTarget = computed(() =>
    draft.value ? selectOpponent(draft.value, 0, priors.value) : null
  )
  const target = computed(() =>
    manual.value && draft.value
      ? selectOpponent(draft.value, manual.value, priors.value)
      : laneTarget.value
  )
  // Browsing or saving a shop timeline never changes the row used by auto-import.
  const reference = shallowRef<{ opponent: number; startedAt: number } | null>(null)
  const pinned = computed(() => {
    const sample = reference.value
    if (!sample || manual.value || sample.opponent !== target.value?.id) return null
    return sample.startedAt
  })
  function pin(startedAt: number | null) {
    if (!target.value || manual.value) return
    reference.value = startedAt === null ? null : { opponent: target.value.id, startedAt }
  }
  watch(laneTarget, (next) => {
    if (next && reference.value?.opponent !== next.id) reference.value = null
  })

  watch(
    [() => draft.value?.identity, () => league.summoner.me?.puuid],
    ([next, player], [previous, oldPlayer]) => {
      if (oldPlayer !== player || !areSameMatchupSession(previous, next)) {
        manual.value = 0
        reference.value = null
      }
    },
    { flush: 'sync' }
  )
  // Another champion means another specialist: a preview or a pinned game of the first one's
  // record says nothing about the second.
  watch(
    championId,
    (next, previous) => {
      if (next && previous && next !== previous) {
        manual.value = 0
        reference.value = null
      }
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
  // A preview is a look at another matchup while the card is in view, and it pauses the import.
  // Left on behind a window that was put away, it would cost the import for nothing.
  watch(
    windowShown,
    (shown) => {
      if (!shown) manual.value = 0
    },
    { flush: 'sync' }
  )

  // A window opened mid-draft can start in the assistant before the counter panel has ever mounted.
  const needPriors = computed(() => {
    if (!active.value || !draft.value?.eligible.length || draft.value.shared || !version.value)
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

  // Only remember the normal lane target for the loading screen. Inspecting a different
  // opponent here must never redirect Bz, change imports or override the actual roster.
  watch(
    () => {
      const current = draft.value
      const session = league.champSelect.session
      if (!current?.identity.gameId || !session) return null
      const sample = reference.value
      const opponent =
        laneTarget.value?.id ??
        (sample && current.eligible.includes(sample.opponent) ? sample.opponent : 0)
      // A card that stops running releases the draft priors. Never erase the last known
      // candidate just because those statistics are no longer loaded.
      if (!active.value && !opponent) return null
      const locked = session.actions
        .flat()
        .some(
          (action) =>
            action.type === 'pick' &&
            action.actorCellId === session.localPlayerCellId &&
            action.completed &&
            !action.isInProgress
        )
      if (!locked && session.timer?.phase !== 'FINALIZATION') return null
      return [
        current.identity.gameId,
        opponent,
        opponent === sample?.opponent ? sample.startedAt : null,
        // The lane this card followed, so that the in-game card follows the same one.
        current.assumedLane ? null : current.lane,
        // The champion this card is for: the main process drops what belongs to another.
        current.championId
      ] as const
    },
    (next, previous) => {
      if (!next || next.every((value, i) => value === previous?.[i])) return
      void builds.rememberDraft(...next).catch(() => {
        if (next[2] && next[2] === reference.value?.startedAt && visible.value) {
          reference.value = null
          message.warning(t('opgg.specialist.live.failed'))
        }
      })
    },
    { immediate: true }
  )

  // Read only while the card is running (shown, or importing out of view), and only for the
  // champion it is running for.
  const { history, failed } = useSpecialistHistory(active, championId)
  const matchup = computed(() =>
    matchupGames(history.value?.games ?? [], target.value?.id ?? 0, lane.value)
  )
  // The line says what the card holds; `shown=no` marks one that is working out of view.
  useSpecialistLog(() => {
    if (!active.value) return ''
    const line = describeCard(draft.value, target.value, matchup.value.rows)
    return line && !visible.value ? `${line} shown=no` : line
  })
  watch(matchup, ({ rows }) => {
    const sample = pinned.value
    if (!sample || !history.value) return
    const row = rows.find((game) => Math.abs(game.startedAt - sample) <= 2)
    if (!row?.purchases?.length || history.value.conflicts?.includes(row.startedAt))
      reference.value = null
  })
  const { display, reapply } = useSpecialistImport({
    draft,
    opponent: target,
    featured: computed(() => matchup.value.featured),
    // Browsing another matchup pauses the import, but never decides who gets a slot.
    laneOpponent: laneTarget,
    laneFeatured: computed(
      () => matchupGames(history.value?.games ?? [], laneTarget.value?.id ?? 0, lane.value).featured
    ),
    priors,
    // With a data source that has no role statistics there is nothing to wait for.
    statisticsExpected: computed(() => suppliesRoleStatistics(effectiveSource.value)),
    history
  })
  return {
    history,
    failed,
    manual,
    ids,
    target,
    visible,
    key,
    specialist,
    lane,
    assumedLane,
    pendingLane,
    pin,
    pinned,
    matchup,
    display,
    reapply
  }
}
