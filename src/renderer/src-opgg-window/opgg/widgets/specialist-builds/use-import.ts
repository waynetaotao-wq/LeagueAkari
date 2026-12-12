import { useOpggStore } from '@opgg-window/shards/opgg/store'
import { useInstance } from '@renderer-shared/shards'
import { useAutoChampConfigStore } from '@renderer-shared/shards/auto-champ-config/store'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useOpggWindowStore } from '@renderer-shared/shards/window-manager/store'
import type { SpecialistGame, SpecialistHistory } from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import { type Ref, computed, ref, shallowRef, watch } from 'vue'

import { useHasAutoChampConfig, useOpgg } from '../../context'
import { type MatchupSessionIdentity, areSameMatchupSession } from '../../matchup-lifecycle'
import type { Opponent, ZedDraft } from './draft'
import { type PageChoice, type SlotResult, importLoadout } from './import-executor'
import {
  type ImportReport,
  type Slot,
  canWriteDraft,
  importTarget,
  reliableOpponent,
  slots
} from './import-rules'

interface ImportInputs {
  draft: Ref<ZedDraft | null>
  opponent: Ref<Opponent | null>
  priors: Ref<RolePriors | null>
  featured: Ref<SpecialistGame | null>
  history: Ref<SpecialistHistory | null>
  visible: Ref<boolean>
}

type Block = 'preview' | 'prediction' | 'lock' | 'client' | 'noSample' | 'conflict'
export interface ImportDisplay {
  reason?: Block
  report: ImportReport
  retry: boolean
  choices?: PageChoice[]
}

interface Attempt extends SlotResult {
  opponent: number
  sample: string
}

// [lolps] Only an actual matchup change can replace a verified import automatically.
// Revisiting a preview, a rewritten session timer, or new public history must not undo edits.
export function useSpecialistImport(input: ImportInputs) {
  const league = useLeagueClientStore()
  const client = useInstance(LeagueClientRenderer)
  const settings = useOpggStore().frontendSettings
  const personal = useAutoChampConfigStore()
  const hasPreset = useHasAutoChampConfig()
  const windowStore = useOpggWindowStore()
  const { flashPosition, runLoadoutTask } = useOpgg()
  const flash = computed(() =>
    settings.zed99UseFlashPreference === true ? flashPosition.value : ('recorded' as const)
  )
  const enabled = computed(() =>
    slots.filter(
      (slot) => (slot === 'runes' ? settings.autoZed99Runes : settings.autoZed99Spells) === true
    )
  )
  const player = computed(() => league.summoner.me?.puuid ?? '')
  // The game id may arrive after champ select has started. Keep the previous
  // readback through that update and through a momentary disconnect in this draft.
  let owner: { player: string; identity: MatchupSessionIdentity } | undefined
  const attempts = shallowRef<Partial<Record<Slot, Attempt>>>({})
  const confirmed: Partial<Record<Slot, string>> = {}
  const submitted: Partial<Record<Slot, string>> = {}
  const retry = ref(0)
  watch(
    [player, () => input.draft.value?.identity],
    ([id, identity]) => {
      if (!id || !identity) return
      if (owner?.player === id && areSameMatchupSession(owner.identity, identity)) {
        owner.identity = {
          sessionId: identity.sessionId ?? owner.identity.sessionId,
          gameId: identity.gameId ?? owner.identity.gameId
        }
        return
      }
      owner = { player: id, identity }
      attempts.value = {}
      for (const slot of slots) {
        delete confirmed[slot]
        delete submitted[slot]
      }
    },
    { flush: 'sync', immediate: true }
  )
  watch(
    enabled,
    (active) => {
      const next = { ...attempts.value }
      for (const slot of slots) if (!active.includes(slot)) delete next[slot]
      attempts.value = next
    },
    { flush: 'sync' }
  )

  const ready = computed(() => {
    const draft = input.draft.value
    const opponent = input.opponent.value
    const game = input.featured.value
    const flow = league.gameflow.session
    const session = league.champSelect.session
    const history = input.history.value
    if (!draft || !input.visible.value || !history || history.unavailable) return null
    if (game && history.conflicts?.includes(game.startedAt)) return 'conflict'
    if (!enabled.value.length) return null
    if (opponent?.reason === 'preview') return 'preview'
    if (!opponent) return 'lock'
    if (!game || game.opponentId !== opponent.id) return 'noSample'
    if (!reliableOpponent(draft, opponent, input.priors.value)) return 'prediction'
    if (
      !league.isConnected ||
      !windowStore.settings.enabled ||
      !flow ||
      !session ||
      !player.value ||
      !flow.gameData.queue.type ||
      league.champSelect.disabledChampionIds.has(238)
    )
      return 'client'
    const target = importTarget(draft, opponent, session, player.value)
    const hero = league.champSelect.currentChampion
    if (!target || (hero && hero !== 238) || !canWriteDraft(session, flow, target)) return 'lock'
    const queue = flow.gameData.queue
    const presets = personal.settings.enabled
      ? hasPreset({
          championId: 238,
          gameMode: queue.gameMode,
          queueType: queue.type,
          assignedPosition: target.lane
        })
      : null
    const blocked: ImportReport = {}
    const level = league.summoner.me?.summonerLevel ?? 0
    const { perkstyles, summonerSpells: spells } = league.gameData
    const styles = perkstyles.styles
    if (presets?.hasRunesConfig) blocked.runes = 'personal'
    else if (flow.map?.properties?.suppressRunesMasteriesPerks) blocked.runes = 'invalid'
    else if (!Object.keys(styles).length) blocked.runes = 'resources'
    if (presets?.hasSummonerSpellsConfig) blocked.spells = 'personal'
    else if (!level || !Object.keys(spells).length) blocked.spells = 'resources'
    const allowed = enabled.value.filter((slot) => !blocked[slot])
    const sample = JSON.stringify([
      game.startedAt,
      game.patch,
      game.primaryStyle,
      game.secondaryStyle,
      game.runes,
      game.spells
    ])
    const key = JSON.stringify([
      target,
      allowed,
      sample,
      level,
      allowed.includes('spells') ? flash.value : null,
      flow.map?.perPositionDisallowedSummonerSpells,
      flow.map?.perPositionRequiredSummonerSpells,
      retry.value
    ])
    return { key, target, flow, game, level, styles, spells, allowed, blocked, sample }
  })

  const requestKey = computed(() => {
    const state = ready.value
    return state && typeof state !== 'string' ? state.key : ''
  })
  // Do not mix runes from one game with spells from a later one, even when the
  // second switch was only enabled after a background refresh.
  const sampleChanged = computed(() => {
    const state = ready.value
    if (!state || typeof state === 'string') return false
    return state.allowed.some((slot) => {
      const last = attempts.value[slot]
      return (
        last?.opponent === state.game.opponentId &&
        last.sample !== state.sample &&
        (!!last.confirmed || last.outcome === 'unconfirmed' || last.outcome === 'edited')
      )
    })
  })
  let requestedKey = ''
  let requestedPage: PageChoice | undefined
  function reapply(page?: PageChoice) {
    if (!display.value.retry || !requestKey.value) return
    if (page && !display.value.choices?.includes(page)) return
    const next = { ...attempts.value }
    if (page) delete next.runes
    else for (const slot of enabled.value) delete next[slot]
    requestedPage = page
    attempts.value = next
    retry.value++
    requestedKey = requestKey.value
  }

  watch(
    requestKey,
    (key, _, onCleanup) => {
      const state = ready.value
      const explicit = !!key && key === requestedKey
      const replacement = explicit ? requestedPage : undefined
      requestedKey = ''
      requestedPage = undefined
      if (!key || !state || typeof state === 'string' || (!explicit && sampleChanged.value)) return
      const { game, flow, target, styles, spells, level, allowed, sample } = state
      const wanted = allowed.filter((slot) => {
        if (replacement) return slot === 'runes'
        const last = attempts.value[slot]
        return (
          explicit ||
          !last ||
          last.opponent !== game.opponentId ||
          (!last.confirmed &&
            last.sample !== sample &&
            last.outcome !== 'unconfirmed' &&
            last.outcome !== 'edited')
        )
      })
      if (!wanted.length) return
      const cancel = new AbortController()
      const current = () => !cancel.signal.aborted && key === requestKey.value
      const set = (slot: Slot, result: SlotResult) => {
        if (result.confirmed) {
          confirmed[slot] = result.confirmed
          delete submitted[slot]
        }
        attempts.value = {
          ...attempts.value,
          [slot]: { ...result, opponent: game.opponentId, sample }
        }
      }
      const execute = async () => {
        if (!current()) return
        try {
          const results = await runLoadoutTask(async () => {
            if (!current()) return {}
            const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(4500)])
            return importLoadout(client.httpClient, {
              game,
              flow,
              target,
              styles,
              spells,
              level,
              enabled: wanted,
              current,
              signal,
              previous: explicit ? {} : { ...confirmed },
              submitted: { ...submitted },
              onSubmit: (slot, expected) => {
                if (!current()) return
                submitted[slot] = expected
                // If this request is interrupted and the previous target comes back, its
                // old success no longer proves what is in the client.
                const next = { ...attempts.value }
                delete next[slot]
                attempts.value = next
              },
              onResult: (slot, result) => {
                if (!current()) return
                set(slot, result)
              },
              replacement,
              flash: flash.value,
              releases: input.history.value?.catalogue?.recentPatches
            })
          })
          if (!current()) return
          for (const slot of wanted) {
            // Preflight failures and timeouts can return without a per-slot callback.
            const result = results[slot]
            const recorded = attempts.value[slot]
            if (!recorded || recorded.opponent !== game.opponentId || recorded.sample !== sample)
              set(slot, result ?? { outcome: 'failed' })
          }
        } catch {
          if (current()) for (const slot of wanted) set(slot, { outcome: 'failed' })
        }
      }
      // Coalesce adjacent lock/swap events. Predictions get a little more settling time.
      const timer = setTimeout(
        () => void execute(),
        explicit ? 0 : target.opponent.reason === 'predicted' ? 400 : 100
      )
      onCleanup(() => {
        clearTimeout(timer)
        cancel.abort()
      })
    },
    { immediate: true }
  )

  const display = computed<ImportDisplay>(() => {
    const state = ready.value
    const report: ImportReport = {}
    if (!state || typeof state === 'string')
      return { reason: state ?? undefined, report, retry: false }
    for (const slot of enabled.value) {
      const last = attempts.value[slot]
      report[slot] =
        state.blocked[slot] ??
        (sampleChanged.value
          ? 'newer'
          : !last || last.opponent !== state.game.opponentId || last.sample !== state.sample
            ? 'pending'
            : last.outcome)
    }
    const status = Object.values(report)
    return {
      report,
      choices:
        report.runes === 'noRoom' && !status.includes('pending')
          ? attempts.value.runes?.choices
          : undefined,
      retry: state.allowed.length > 0 && !status.includes('pending')
    }
  })
  return { display, reapply }
}
