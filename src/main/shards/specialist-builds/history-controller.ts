import type { SpecialistHistory, SpecialistHistoryUpdate } from '@shared/shards/specialist-builds'

import { loadCatalogue, verifyRuneRows } from './catalogue-loader'
import { DeeplolLoader } from './deeplol-loader'
import { HISTORY_CACHE_VERSION, type HistoryCacheLoader } from './history-cache'
import { loadLatest, mergeGames } from './history-loader'
import { OpggLoader } from './opgg-loader'
import { recentGames } from './records'
import { SourceError, type SpecialistFetch } from './transport'
import { offlineLabels, verifiedHistory } from './verified-history'

interface HistoryDependencies {
  fetch: SpecialistFetch
  version: string
  cache: Pick<HistoryCacheLoader, 'load' | 'save'>
  enabled: () => boolean
  notify: () => void
  warn: (message: string) => void
}

const empty: SpecialistHistory = {
  games: [],
  catalogue: null,
  checkedAt: null,
  refreshing: false,
  opgg: false,
  deeplol: false,
  partial: false,
  unavailable: false
}

export class SpecialistHistoryController {
  private _state = { ...empty }
  private _checked: number[] = []
  private _revision = 0
  private _snapshot: SpecialistHistoryUpdate['snapshot']
  private _nextPage = 1
  private _ready: Promise<void> | null = null
  private _timer: ReturnType<typeof setTimeout> | null = null
  private readonly _abort = new AbortController()
  private _nextCheck = 0
  private _failures = 0
  private _running: Promise<void> | null = null

  constructor(private readonly _deps: HistoryDependencies) {}

  start() {
    this._timer = setTimeout(() => {
      void this.read(true)
    }, 2500)
    this._timer.unref?.()
  }

  dispose() {
    if (this._timer) clearTimeout(this._timer)
    this._abort.abort()
  }

  async read(refresh: boolean): Promise<SpecialistHistory> {
    if (!this._enabled()) return { ...empty, unavailable: true }
    await (this._ready ??= this._restore())
    if (!this._enabled()) return { ...empty, unavailable: true }
    if (refresh && !this._running && Date.now() >= this._nextCheck) {
      this._state = { ...this._state, refreshing: true }
      this._running = this._refresh()
        .catch(() => {
          this._state = { ...this._state, opgg: false, deeplol: false, partial: true }
          this._schedule(false, false)
        })
        .finally(() => {
          this._running = null
          this._state = { ...this._state, refreshing: false }
          if (this._enabled()) this._deps.notify()
        })
    }
    const catalogue = this._state.catalogue ?? offlineLabels
    return {
      ...this._state,
      catalogue,
      games: recentGames(this._state.games, Date.now()).map((game) =>
        verifyRuneRows(game, catalogue)
      )
    }
  }

  // IPC status changes usually have no new games. Compare immutable rows so that
  // a correction or an expired game still invalidates the snapshot at equal length.
  async readUpdate(refresh: boolean, revision: unknown): Promise<SpecialistHistoryUpdate> {
    const { games, catalogue, ...status } = await this.read(refresh)
    const previous = this._snapshot
    if (
      !previous ||
      catalogue !== previous.catalogue ||
      games.length !== previous.games.length ||
      games.some((row, i) => row !== previous.games[i])
    ) {
      this._snapshot = { games, catalogue }
      this._revision++
    }
    return {
      ...status,
      revision: this._revision,
      ...(revision === this._revision ? {} : { snapshot: this._snapshot })
    }
  }

  private _enabled() {
    return !this._abort.signal.aborted && this._deps.enabled()
  }

  private async _restore() {
    const now = Date.now()
    const persisted = await this._deps.cache.load(now)
    const bundled = verifiedHistory(now)
    const data = persisted ?? bundled
    if (!data) return
    // A newer snapshot can invalidate an old cross-source match. Restore only missing games.
    const games =
      persisted && bundled ? mergeGames(persisted.games, bundled.games, now, true) : data.games
    this._state = {
      ...empty,
      games,
      catalogue: data.catalogue,
      checkedAt: data.checkedAt,
      partial: !!data.conflicts?.length,
      conflicts: data.conflicts
    }
    this._checked = data.checked
    this._nextPage = data.nextPage
    this._recheckRunes()
  }

  private _recheckRunes() {
    const catalogue = this._state.catalogue ?? offlineLabels
    const rejected = new Set<number>()
    this._state.games = this._state.games.map((game) => {
      const verified = verifyRuneRows(game, catalogue)
      if (game.runes && !verified.runes) rejected.add(game.startedAt)
      return verified
    })
    if (rejected.size) {
      this._checked = this._checked.filter((start) => !rejected.has(start))
      this._state.partial = true
    }
  }

  private _schedule(success: boolean, limited: boolean, started = Date.now()) {
    this._failures = success ? 0 : Math.min(4, this._failures + 1)
    this._nextCheck = limited
      ? Date.now() + 600000
      : started + Math.min(600000, 60000 * 2 ** this._failures)
  }

  private async _save() {
    if (!this._state.checkedAt || !this._enabled()) return
    try {
      await this._deps.cache.save({
        version: HISTORY_CACHE_VERSION,
        catalogue: this._state.catalogue,
        checked: this._checked,
        checkedAt: this._state.checkedAt,
        games: this._state.games,
        conflicts: this._state.conflicts,
        nextPage: this._nextPage
      })
    } catch {
      this._deps.warn('Zed99 本地缓存未能写入，本次继续使用内存中的对局。')
    }
  }

  private async _refresh() {
    const started = Date.now()
    const signal = AbortSignal.any([this._abort.signal, AbortSignal.timeout(30000)])
    const fetch: SpecialistFetch = (url, init) => {
      if (!this._enabled()) throw new SourceError()
      return this._deps.fetch(url, init)
    }
    const sources = {
      opgg: new OpggLoader(fetch, signal, this._deps.version),
      deep: new DeeplolLoader(fetch, signal)
    }
    const catalogue = loadCatalogue(fetch, signal, this._state.catalogue).catch(
      () => this._state.catalogue
    )
    const latest = await loadLatest(
      sources,
      this._state.games,
      this._checked,
      Date.now(),
      this._state.conflicts
    )
    if (!this._enabled()) return
    const { opgg, deeplol, partial, games } = latest
    this._schedule(opgg || deeplol, latest.limited, started)
    this._state = { ...this._state, opgg, deeplol, partial, games, conflicts: latest.conflicts }
    if (!opgg && !deeplol) {
      this._state.catalogue = await catalogue
      return
    }
    // More than one page may have elapsed between launches.
    if (deeplol && this._checked.length && !this._checked.some((t) => latest.checked.includes(t)))
      this._nextPage = 1
    this._checked = latest.checked
    this._state.checkedAt = Date.now()
    this._deps.notify()
    this._state.catalogue = await catalogue
    if (!this._enabled()) return
    this._recheckRunes()
    await this._save()
    // Deliver the first page immediately. Bound cold-start bandwidth, then resume from disk.
    const stop = Math.min(10, this._nextPage + (this._nextPage === 1 ? 4 : 1))
    while (latest.canBackfill && this._nextPage < stop && this._enabled() && !signal.aborted) {
      try {
        const page = await sources.deep.page(this._nextPage * 20)
        if (!this._enabled()) return
        this._nextPage = page.count < 20 ? 10 : this._nextPage + 1
        this._state = {
          ...this._state,
          games: mergeGames(this._state.games, page.games, Date.now()),
          partial: this._state.partial || page.incomplete
        }
        this._deps.notify()
        await this._save()
      } catch (error) {
        if (error instanceof SourceError && error.limited) this._schedule(false, true)
        this._state = { ...this._state, partial: true }
        break
      }
    }
  }
}
