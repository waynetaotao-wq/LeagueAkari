import { useOpggStore } from '@opgg-window/shards/opgg/store'
import { useInstance } from '@renderer-shared/shards'
import { useAutoChampConfigStore } from '@renderer-shared/shards/auto-champ-config/store'
import { LeagueClientRenderer } from '@renderer-shared/shards/league-client'
import { useLeagueClientStore } from '@renderer-shared/shards/league-client/store'
import { useOpggWindowStore } from '@renderer-shared/shards/window-manager/store'
import {
  generatedRunePage,
  presetRunePageNaming,
  recommendationRunePageNaming
} from '@shared/shards/auto-champ-config/rune-page'
import type { SpecialistGame, SpecialistHistory } from '@shared/shards/specialist-builds'
import type { RolePriors } from '@shared/types/counter-intel'
import i18next from 'i18next'
import { type Ref, computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { useHasAutoChampConfig, useOpgg } from '../../context'
import { type MatchupSessionIdentity, areSameMatchupSession } from '../../matchup-lifecycle'
import { type Opponent, type SpecialistDraft, chosenByHand, describeDraft } from './draft'
import { type PageChoice, type SlotResult, importLoadout } from './import-executor'
import {
  HAND_BACK_SETTLE_MS,
  type HandBack,
  IMPORT_LIMIT_MS,
  type ImportOutcome,
  type ImportReport,
  type Slot,
  draftObstacle,
  handBack,
  importTarget,
  reliableOpponent,
  revokedByHand,
  runesFromGame,
  slots,
  spellsFromGame
} from './import-rules'
import { useSpecialistLog, useSpecialistNote } from './use-log'

interface ImportInputs {
  draft: Ref<SpecialistDraft | null>
  /** What the card shows, and the game shown for it. May be a temporary preview. */
  opponent: Ref<Opponent | null>
  featured: Ref<SpecialistGame | null>
  /**
   * The lane opponent and its game, whatever the card is previewing. A preview pauses the
   * import; whether a slot is handed back is still decided for the lane opponent.
   */
  laneOpponent?: Ref<Opponent | null>
  laneFeatured?: Ref<SpecialistGame | null>
  priors: Ref<RolePriors | null>
  /**
   * Whether role statistics that are not here yet can still arrive (the data source has them).
   * While they can, a prediction is not given up on before the picks end. True when left out.
   */
  statisticsExpected?: Ref<boolean>
  /**
   * The specialist's record, or null while it has not been read. Whether the card's window is
   * in view is deliberately not an input: with an import switched on the record is read and
   * the import is made behind a window that is minimized or put away, which is where the
   * window spends most of a real champion select (see `active` in use-specialist.ts).
   */
  history: Ref<SpecialistHistory | null>
}

// [lolps] How the app's two general writers name the rune pages they make, in the language the
// app runs in: what a page has to look like to be taken when the account has no room (see
// import-executor). Read when needed, so a change of language is followed.
const translate = (key: string, options?: { ns?: string }) =>
  String(i18next.t(key, { ...options }) ?? '')
const generalNamings = () => [
  recommendationRunePageNaming(translate),
  presetRunePageNaming(translate)
]

type Block = 'preview' | 'prediction' | 'lock' | 'client' | 'noSample' | 'conflict' | 'lane'
export interface ImportDisplay {
  reason?: Block
  report: ImportReport
  /** The slots that are switched on. */
  enabled: Slot[]
  /** Slots given back to the general auto-config for this champion select, and why. */
  handedBack: Partial<Record<Slot, HandBack>>
  retry: boolean
  choices?: PageChoice[]
}

interface Attempt extends SlotResult {
  opponent: number
  sample: string
}

// [lolps] Only an actual matchup change can replace a verified import automatically.
// Revisiting a preview, a rewritten session timer, or new public history must not undo edits.
// Everything is decided for the champion of the draft (`draft.championId`): the game of that
// champion's specialist is written for that champion and for no other.
export function useSpecialistImport(input: ImportInputs) {
  const league = useLeagueClientStore()
  const client = useInstance(LeagueClientRenderer)
  const settings = useOpggStore().frontendSettings
  const personal = useAutoChampConfigStore()
  const hasPreset = useHasAutoChampConfig()
  const windowStore = useOpggWindowStore()
  const note = useSpecialistNote()
  const { flashPosition, runLoadoutTask, handBackSpecialist } = useOpgg()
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
  // Per champion select. A slot the import has put its own content into is held to the end; a
  // slot it has handed back stays with the general auto-config unless the user imports by hand
  // or answers the hand-back in the matchup panel (see the watcher on the draft below).
  const held = shallowRef<Partial<Record<Slot, true>>>({})
  const released = shallowRef<Partial<Record<Slot, HandBack>>>({})
  // The champion whose slots `released` accounts for. Hand-backs are kept per champion for the
  // length of the champion select: trading away and back finds them as they were, and another
  // champion that has a specialist starts with none of the first one's.
  const subject = ref(0)
  const setAside = new Map<number, Partial<Record<Slot, HandBack>>>()
  watch(
    () => input.draft.value?.championId ?? 0,
    (champion) => {
      if (!champion || champion === subject.value) return
      if (subject.value) setAside.set(subject.value, released.value)
      released.value = setAside.get(champion) ?? {}
      subject.value = champion
    },
    { flush: 'sync', immediate: true }
  )
  // The champion the stored results (`attempts`, `held`) were obtained for.
  let loadoutChampion = 0
  const retry = ref(0)
  function forgetLoadout() {
    attempts.value = {}
    held.value = {}
    for (const slot of slots) {
      delete confirmed[slot]
      delete submitted[slot]
    }
  }
  // Trading the champion away can replace both slots with the new champion's loadout.
  // Returning to it must recheck the client. Missing seats and disconnects are not trades.
  // Keep prior hand-backs for the draft: only the user can reclaim a released slot.
  watch(
    () => {
      const session = league.champSelect.session
      const seat = session?.myTeam.find((p) => p.cellId === session.localPlayerCellId)
      if (!league.isConnected || !seat || (seat.puuid && seat.puuid !== player.value)) return null
      return seat.championId
    },
    (champion) => {
      if (!champion || champion <= 0) return
      // Results obtained for one champion say nothing about what the client holds for another.
      if (champion !== loadoutChampion) forgetLoadout()
      loadoutChampion = champion
    },
    { flush: 'sync', immediate: true }
  )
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
      forgetLoadout()
      released.value = {}
      setAside.clear()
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
  // The import's own content is in the slot (or may be): the general auto-config keeps out of it.
  function hold(slot: Slot) {
    if (!held.value[slot]) held.value = { ...held.value, [slot]: true }
    if (released.value[slot]) {
      const next = { ...released.value }
      delete next[slot]
      released.value = next
    }
  }

  // Whether an import can run for this opponent and game, or what is in the way.
  function assess(opponent: Opponent | null, game: SpecialistGame | null) {
    const draft = input.draft.value
    const flow = league.gameflow.session
    const session = league.champSelect.session
    const history = input.history.value
    if (!draft || !history || history.unavailable) return null
    if (game && history.conflicts?.includes(game.startedAt)) return 'conflict'
    if (!enabled.value.length) return null
    if (opponent?.reason === 'preview') return 'preview'
    if (!opponent) return 'lock'
    if (!game || game.opponentId !== opponent.id) {
      // [lolps] Older pages of an on-demand history are still on their way and the game may be
      // on one of them: nothing is said about this opponent yet. The end of the picks settles it.
      const picking = league.champSelect.session?.timer?.phase !== 'FINALIZATION'
      return history.filling && picking ? null : 'noSample'
    }
    // A lane the player is only assumed to hold never writes to the client.
    if (draft.assumedLane) return 'lane'
    if (!reliableOpponent(draft, opponent, input.priors.value)) return 'prediction'
    if (
      !league.isConnected ||
      !windowStore.settings.enabled ||
      !flow ||
      !session ||
      !player.value ||
      !flow.gameData.queue.type ||
      league.champSelect.disabledChampionIds.has(draft.championId)
    )
      return 'client'
    const target = importTarget(draft, opponent, session, player.value)
    const hero = league.champSelect.currentChampion
    if (!target || (hero && hero !== draft.championId) || draftObstacle(session, flow, target))
      return 'lock'
    const queue = flow.gameData.queue
    const presets = personal.settings.enabled
      ? hasPreset({
          championId: draft.championId,
          gameMode: queue.gameMode,
          queueType: queue.type,
          assignedPosition: target.seat
        })
      : null
    const blocked: ImportReport = {}
    const level = league.summoner.me?.summonerLevel ?? 0
    const { perkstyles, summonerSpells: spells } = league.gameData
    const styles = perkstyles.styles
    if (presets?.hasRunesConfig) blocked.runes = 'personal'
    else if (!runesFromGame(game, target.lane)) blocked.runes = 'otherLane'
    else if (flow.map?.properties?.suppressRunesMasteriesPerks) blocked.runes = 'invalid'
    else if (!Object.keys(styles).length) blocked.runes = 'resources'
    if (presets?.hasSummonerSpellsConfig) blocked.spells = 'personal'
    else if (!spellsFromGame(game, target.lane)) blocked.spells = 'otherLane'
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
      // A client catalogue can be replaced while a version or page read is pending.
      // Only changes to the rows used by this particular game invalidate that read.
      allowed.includes('runes') &&
        [game.primaryStyle, game.secondaryStyle].map((id) => {
          const tree = styles[id]
          return [
            tree?.id,
            tree?.allowedSubStyles,
            tree?.slots?.map((row) => [row.type, row.perks])
          ]
        }),
      allowed.includes('spells') &&
        game.spells.map((id) => {
          const spell = spells[id]
          return [spell?.id, spell?.gameModes, spell?.summonerLevel]
        }),
      allowed.includes('spells') ? flash.value : null,
      flow.map?.perPositionDisallowedSummonerSpells,
      flow.map?.perPositionRequiredSummonerSpells,
      retry.value
    ])
    return { key, target, flow, game, level, styles, spells, allowed, blocked, sample }
  }
  type Importable = Exclude<ReturnType<typeof assess>, string | null>
  const ready = computed(() => assess(input.opponent.value, input.featured.value))

  const requestKey = computed(() => {
    const state = ready.value
    return state && typeof state !== 'string' ? state.key : ''
  })
  // Do not mix runes from one game with spells from a later one, even when the
  // second switch was only enabled after a background refresh.
  const mixes = (state: Importable) =>
    state.allowed.some((slot) => {
      const last = attempts.value[slot]
      return (
        last?.opponent === state.game.opponentId &&
        last.sample !== state.sample &&
        (!!last.confirmed || last.outcome === 'unconfirmed' || last.outcome === 'edited')
      )
    })
  const sampleChanged = computed(() => {
    const state = ready.value
    return !!state && typeof state !== 'string' && mixes(state)
  })
  let requestedKey = ''
  let requestedPage: PageChoice | undefined
  function reapply(page?: PageChoice) {
    if (!display.value.retry || !requestKey.value) return
    if (page && !display.value.choices?.includes(page)) return
    const state = ready.value
    if (!state || typeof state === 'string') return
    // Reclaim only the slots being retried, synchronously. The general writer can be
    // waiting on a read in the same queue. Waiting until submit lets it write first.
    const retained = { ...released.value }
    const next = { ...attempts.value }
    for (const slot of state.allowed) {
      if (page && slot !== 'runes') continue
      delete retained[slot]
      delete next[slot]
    }
    released.value = retained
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
      // How a note about this request names its champion select, fixed when it starts.
      const about = input.draft.value ? describeDraft(input.draft.value) : ''
      const wanted = allowed.filter((slot) => {
        if (replacement) return slot === 'runes'
        // A slot handed back belongs to the general auto-config. Only the user takes it back.
        if (!explicit && released.value[slot]) return false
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
        if (result.confirmed || result.outcome === 'unconfirmed' || result.outcome === 'edited')
          hold(slot)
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
            // The time limit runs from here, the start of the requests, on an ordinary timer:
            // it ends them the way AbortSignal.timeout() did, and tests can advance it.
            const limit = new AbortController()
            const timer = setTimeout(
              () => limit.abort(new DOMException('The import took too long.', 'TimeoutError')),
              IMPORT_LIMIT_MS
            )
            try {
              return await importLoadout(client.httpClient, {
                game,
                flow,
                target,
                styles,
                spells,
                level,
                enabled: wanted,
                current,
                signal: AbortSignal.any([cancel.signal, limit.signal]),
                previous: explicit ? {} : { ...confirmed },
                submitted: explicit ? {} : { ...submitted },
                onSubmit: (slot, expected) => {
                  if (!current()) return
                  if (expected) submitted[slot] = expected
                  hold(slot)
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
                releases: input.history.value?.catalogue?.recentPatches,
                generated: (page) =>
                  generalNamings().some((naming) =>
                    generatedRunePage(page, naming, league.gameData.champions)
                  ),
                onNote: (text) => note(`Import note: ${about} opponent=${game.opponentId} ${text}`)
              })
            } finally {
              clearTimeout(timer)
            }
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

  // [lolps] A slot stays reserved for the import only while the import can still deliver it. The
  // reasons are decided for the lane opponent, so that browsing another matchup changes nothing.
  const due = computed(() => {
    const draft = input.draft.value
    const result: Partial<Record<Slot, HandBack>> = {}
    if (!draft || !enabled.value.length) return result
    // Slots still the import's to decide: not written by it, not handed back.
    const open = enabled.value.filter((slot) => !held.value[slot] && !released.value[slot])
    const previewing = input.opponent.value?.reason === 'preview'
    const finalization = league.champSelect.session?.timer?.phase === 'FINALIZATION'
    if (previewing && !input.laneOpponent) {
      // Nothing is known about the lane opponent here: only a preview left on to the end counts.
      if (finalization) for (const slot of open) result[slot] = 'preview'
      return result
    }
    const opponent = previewing ? input.laneOpponent!.value : input.opponent.value
    const game = previewing ? (input.laneFeatured?.value ?? null) : input.featured.value
    const state = previewing ? assess(opponent, game) : ready.value
    const importable = state && typeof state !== 'string' ? state : null
    const history = input.history.value
    const record = !!opponent && !!game && game.opponentId === opponent.id
    // A newer game is not imported by itself next to a slot that holds an older one.
    const newer = !!importable && mixes(importable)
    // The statistics a prediction rests on: the panel's when it is open, else the card's own.
    const rates = draft.shared ? draft.shared.priors : input.priors.value
    for (const slot of open) {
      let outcome: ImportOutcome | null = null
      if (importable) {
        const last = attempts.value[slot]
        outcome =
          importable.blocked[slot] ??
          (newer
            ? 'newer'
            : last?.opponent === importable.game.opponentId && last.sample === importable.sample
              ? last.outcome
              : null)
      }
      const reason = handBack({
        assumedLane: draft.assumedLane,
        ready: !!history && !history.unavailable,
        opponent: !!opponent,
        reliable: !!opponent && reliableOpponent(draft, opponent, input.priors.value),
        record,
        conflict: record && !!history?.conflicts?.includes(game!.startedAt),
        refreshing: !!history?.refreshing,
        filling: !!history?.filling,
        enemiesLocked: draft.ids.length === 5,
        finalization,
        writable: !!importable,
        awaitingStatistics:
          draft.eligible.length > 0 && !rates && (input.statisticsExpected?.value ?? true),
        previewing,
        outcome
      })
      if (reason) result[slot] = reason
    }
    return result
  })
  watch(
    () => slots.map((slot) => due.value[slot] ?? '').join('|'),
    (_reasons, _previous, onCleanup) => {
      if (!slots.some((slot) => due.value[slot])) return
      // A reason that does not hold for a moment was a state in passing, not a fact.
      const timer = setTimeout(() => {
        const next = { ...released.value }
        for (const slot of slots) {
          const reason = due.value[slot]
          if (reason && !held.value[slot]) next[slot] = reason
        }
        released.value = next
      }, HAND_BACK_SETTLE_MS)
      onCleanup(() => clearTimeout(timer))
    },
    { immediate: true }
  )
  // [lolps] The card's own advice has to keep working. A slot handed back for an unknown lane or
  // an unsure opponent tells the user to choose one in the matchup panel. When they then do so
  // by hand, the import looks at that slot once more: it is reserved again at once, imported if that
  // is now possible, and otherwise handed back again for whatever is in the way now. A new
  // automatic guess never does this, and every other hand-back stays until 重新导入.
  watch(
    () => input.draft.value,
    (next, previous) => {
      const chosen = chosenByHand(previous, next)
      if (!chosen.lane && !chosen.opponent) return
      // A set of hand-backs without the reasons this choice answers, or null if it has none.
      const answered = (set: Partial<Record<Slot, HandBack>>) => {
        const kept = { ...set }
        let revoked = false
        for (const slot of slots) {
          const reason = kept[slot]
          if (!reason || !revokedByHand(reason, chosen)) continue
          delete kept[slot]
          revoked = true
        }
        return revoked ? kept : null
      }
      const current = answered(released.value)
      if (current) released.value = current
      // What was unknown was the lane or the opponent, not the champion: the same choice answers
      // the same hand-back of every other champion looked at in this champion select. Going back
      // to one of them then finds those slots open, and the usual evaluation runs.
      for (const [champion, set] of setAside) {
        const kept = answered(set)
        if (kept) setAside.set(champion, kept)
      }
    },
    { flush: 'sync' }
  )
  // The general auto-config reads this before each of its own writes.
  watch(
    () =>
      [
        league.champSelect.session?.id ?? '',
        league.champSelect.session?.gameId ?? 0,
        // The report is about this champion's slots and nobody else's.
        subject.value,
        !!released.value.runes,
        !!released.value.spells,
        held.value
      ] as const,
    ([sessionId, gameId, championId, runes, spells, kept]) =>
      handBackSpecialist({ sessionId, gameId, championId, runes, spells }, kept),
    { immediate: true, flush: 'sync' }
  )
  onScopeDispose(() => handBackSpecialist(null))

  const display = computed<ImportDisplay>(() => {
    const state = ready.value
    const report: ImportReport = {}
    const handedBack: Partial<Record<Slot, HandBack>> = {}
    for (const slot of enabled.value)
      if (released.value[slot]) handedBack[slot] = released.value[slot]
    if (!state || typeof state === 'string')
      return {
        reason: state ?? undefined,
        report,
        enabled: enabled.value,
        handedBack,
        retry: false
      }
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
    // A slot handed back is not waiting for anything: it must not hide the manual import.
    const pending = enabled.value.some((slot) => !handedBack[slot] && report[slot] === 'pending')
    return {
      report,
      enabled: enabled.value,
      handedBack,
      choices: report.runes === 'noRoom' && !pending ? attempts.value.runes?.choices : undefined,
      retry: state.allowed.length > 0 && !pending
    }
  })
  // [lolps] Which lock a `blocked=lock` line is waiting for: the same checks `assess` made, named.
  // Without it a log of a real champion select cannot tell a pick that is still open from a
  // check that can never pass.
  function lockDetail() {
    const draft = input.draft.value
    const opponent = input.opponent.value
    const session = league.champSelect.session
    const flow = league.gameflow.session
    if (!draft || !session || !flow) return ''
    if (!opponent) return 'opponent'
    const target = importTarget(draft, opponent, session, player.value)
    if (!target) return 'target'
    const hero = league.champSelect.currentChampion
    if (hero && hero !== draft.championId) return 'champion'
    return draftObstacle(session, flow, target) ?? ''
  }
  useSpecialistLog(() => {
    const draft = input.draft.value
    const { reason, report, handedBack } = display.value
    const outcomes = slots.filter((slot) => report[slot]).map((slot) => `${slot}=${report[slot]}`)
    const given = slots.filter((slot) => handedBack[slot])
    if (!draft || (!reason && !outcomes.length && !given.length)) return ''
    const game = input.featured.value
    const parts = [
      `Import: ${describeDraft(draft)}`,
      `opponent=${input.opponent.value?.id ?? 'none'}`
    ]
    const detail = reason === 'lock' ? lockDetail() : ''
    if (reason) parts.push(`blocked=${reason}${detail && `:${detail}`}`)
    else if (outcomes.length)
      parts.push(...outcomes, `record=${game ? `${game.startedAt}/${game.lane}` : 'none'}`)
    if (given.length)
      parts.push(`handed back=${given.map((slot) => `${slot}:${handedBack[slot]}`).join(',')}`)
    return parts.join(' ')
  })
  return { display, reapply }
}
