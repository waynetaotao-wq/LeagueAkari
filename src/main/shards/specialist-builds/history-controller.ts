import {
  SPECIALISTS,
  type Specialist,
  type SpecialistHistory,
  type SpecialistHistoryUpdate,
  sameRiotId,
  specialistCacheFile,
  specialistFor,
  specialistLogTag
} from '@shared/shards/specialist-builds'
import { join } from 'node:path'

import {
  ACCOUNT_MEMORY_FILE,
  AccountMemory,
  type AccountStore,
  accountName,
  knownRiotIds
} from './account-memory'
import { CatalogueLoader, verifyRuneRows } from './catalogue-loader'
import { DeeplolLoader } from './deeplol-loader'
import { HISTORY_CACHE_VERSION, type HistoryCache, HistoryCacheLoader } from './history-cache'
import { loadLatest, mergeGames } from './history-loader'
import { type OpggEntry, OpggLoader } from './opgg-loader'
import { recentGames } from './records'
import { SourceError, type SpecialistFetch } from './transport'
import { bundledHistory, offlineLabels } from './verified-history'

type Cache = Pick<HistoryCacheLoader, 'load' | 'save'>

interface HistoryDependencies {
  /** The fixed public account whose games this history holds. */
  specialist: Specialist
  fetch: SpecialistFetch
  version: string
  cache: Cache
  /** Games shipped with the application for this specialist, if any. */
  bundled?: (now: number) => HistoryCache | null
  /** The label catalogue shared by every specialist's history. */
  catalogues?: CatalogueLoader
  /**
   * What was learnt about the account in earlier readings, so that it is still found after it
   * changed its Riot ID. Without one, what is learnt lasts as long as this history.
   */
  accounts?: AccountStore
  enabled: () => boolean
  notify: () => void
  warn: (message: string) => void
  info?: (message: string) => void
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

/**
 * How deep an on-demand history is read while its champion stays shown, in pages of twenty
 * source records: as deep as the first reading of a history that is read ahead.
 */
export const FIRST_DEPTH_PAGES = 5

/**
 * The pause before a whole page that follows another one in the same on-demand reading. Whoever
 * was only looking at the champion has moved on by then, and the notice ends the reading during
 * the pause, before the next 2.6 MB are asked for.
 */
export const FILL_PAUSE_MS = 2000

// A time limit that can be started again, on an ordinary timer.
function timeLimit(ms: number) {
  const controller = new AbortController()
  let timer = setTimeout(() => controller.abort(), ms)
  return {
    signal: controller.signal,
    restart() {
      clearTimeout(timer)
      timer = setTimeout(() => controller.abort(), ms)
    },
    clear: () => clearTimeout(timer)
  }
}

/** Waits `ms`, or until `signal` is aborted. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}

/**
 * The games of one specialist: its cache file, its two source readers, its refresh clock.
 *
 * A specialist marked `prefetch` (Zed99) is read ahead: its first reading goes on for four more
 * pages and nothing ends it early. Every other history is read on demand, for a champion some
 * window shows: the newest page first, then older pages one at a time with a pause before each
 * until the history is FIRST_DEPTH_PAGES deep, after that one older page at each check.
 * `cancel()` ends such a reading wherever it is.
 */
export class SpecialistHistoryController {
  private _state = { ...empty }
  private _checked: number[] = []
  private _revision = 0
  private _snapshot: SpecialistHistoryUpdate['snapshot']
  private _nextPage = 1
  private _ready: Promise<void> | null = null
  private _timer: ReturnType<typeof setTimeout> | null = null
  private readonly _abort = new AbortController()
  private readonly _catalogues: CatalogueLoader
  private _nextCheck = 0
  private _failures = 0
  private _running: Promise<void> | null = null
  /** Ends the reading that is under way, when that reading is an on-demand one. */
  private _reading: AbortController | null = null
  // On demand: older pages may be asked for. Not after a check that found no full newest page
  // or was told to slow down, and not after a page that failed, until the next check.
  private _canFill = true
  private readonly _accounts: AccountStore
  // What the log last said about the account's Riot ID, so that it says each thing once.
  private _reported: 'followed' | 'unnamed' | 'lost' | null = null

  constructor(private readonly _deps: HistoryDependencies) {
    this._catalogues = _deps.catalogues ?? new CatalogueLoader()
    this._accounts = _deps.accounts ?? new AccountMemory(null)
  }

  private get _onDemand() {
    return !this._deps.specialist.prefetch
  }

  /** Reads ahead shortly after the application starts. Only for a specialist marked `prefetch`. */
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

  /**
   * No window shows this champion any more: an on-demand reading that is under way ends here.
   * Its requests in flight are aborted and none is started after this. What has arrived stays,
   * in memory and in the cache file. A history that is read ahead is never ended this way.
   */
  cancel() {
    if (this._onDemand) this._reading?.abort()
  }

  /**
   * `wanted` is asked once the disk has been read, just before a reading would begin: the
   * window that asked may have moved on to another champion in the meantime.
   */
  async read(refresh: boolean, wanted: () => boolean = () => true): Promise<SpecialistHistory> {
    if (!this._enabled()) return { ...empty, unavailable: true }
    await (this._ready ??= this._restore())
    if (!this._enabled()) return { ...empty, unavailable: true }
    // The newest games are looked at once a minute at most, and later after a failure. An
    // on-demand history that is still being filled goes on with its older pages in between.
    const check = Date.now() >= this._nextCheck
    if (refresh && !this._running && (check || this._filling()) && wanted()) {
      this._state = { ...this._state, refreshing: true }
      const reading = new AbortController()
      this._reading = reading
      this._running = this._refresh(reading.signal, check, wanted)
        .catch(() => {
          this._state = { ...this._state, opgg: false, deeplol: false, partial: true }
          this._schedule(false, false)
        })
        .finally(() => {
          this._running = null
          if (this._reading === reading) this._reading = null
          this._state = { ...this._state, refreshing: false }
          if (this._enabled()) this._deps.notify()
        })
    }
    const catalogue = this._state.catalogue ?? offlineLabels
    return {
      ...this._state,
      ...(this._filling() ? { filling: true } : {}),
      catalogue,
      games: recentGames(this._state.games, Date.now()).map((game) =>
        verifyRuneRows(game, catalogue)
      )
    }
  }

  // IPC status changes usually have no new games. Compare immutable rows so that
  // a correction or an expired game still invalidates the snapshot at equal length.
  async readUpdate(
    refresh: boolean,
    revision: unknown,
    wanted?: () => boolean
  ): Promise<SpecialistHistoryUpdate> {
    const { games, catalogue, ...status } = await this.read(refresh, wanted)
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

  /**
   * On demand: the newest page is there and older pages are still to be read before the history
   * is as deep as it gets while its champion stays shown. A game that is missing from it may be
   * on one of them. Never so for a history that is read ahead.
   */
  private _filling() {
    return (
      this._onDemand &&
      this._canFill &&
      !!this._state.checkedAt &&
      this._nextPage < FIRST_DEPTH_PAGES
    )
  }

  /**
   * Brings the status in line with what is known about the account: the Riot ID it goes by now
   * when that is no longer the registry's (`account`), that it left the registry's without a
   * newer one being known yet (`unnamed`), or that it cannot be found at all (`lost`). The log
   * says which of the three, once each time it changes, and never a Riot ID or an identifier.
   */
  private async _account(lost = false) {
    const { specialist } = this._deps
    const { account, unnamed } = accountName(specialist, await this._accounts.known(specialist))
    const changed =
      !!this._state.lost !== lost ||
      !!this._state.unnamed !== !!unnamed ||
      !!account !== !!this._state.account ||
      (!!account && !sameRiotId(account, this._state.account))
    if (changed) {
      const next: SpecialistHistory = { ...this._state }
      delete next.account
      delete next.unnamed
      delete next.lost
      if (account) next.account = account
      if (unnamed) next.unnamed = true
      if (lost) next.lost = true
      this._state = next
    }
    const report = lost ? 'lost' : account ? 'followed' : unnamed ? 'unnamed' : null
    if (report && report !== this._reported) {
      const tag = `Account: ${specialistLogTag(specialist)}`
      if (report === 'lost') this._deps.warn(`${tag} found=no`)
      else this._deps.info?.(`${tag} renamed=yes name=${account ? 'known' : 'unknown'}`)
    }
    this._reported = report
    return changed
  }

  private async _restore() {
    const now = Date.now()
    const persisted = await this._deps.cache.load(now)
    const bundled = this._deps.bundled?.(now) ?? null
    const data = persisted ?? bundled
    if (data) {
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
    // The profile links have to lead to the account's current Riot ID before the first reading.
    await this._account()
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
      this._deps.warn(
        `绝活实战 ${specialistLogTag(this._deps.specialist)}：本地缓存未能写入，本次继续使用内存中的对局。`
      )
    }
  }

  /**
   * One reading. `ended`: aborted by `cancel()`, never for a history that is read ahead.
   * `check`: the newest games are due to be looked at; if not, this reading only goes on filling
   * an on-demand history. `wanted`: whether a window still shows the champion.
   */
  private async _refresh(ended: AbortSignal, check: boolean, wanted: () => boolean) {
    const started = Date.now()
    // Read ahead: 30 seconds for the whole reading. On demand a reading that fills goes on for
    // longer, so the 30 seconds count for the check and again for every older page.
    const limit = this._onDemand ? timeLimit(30000) : null
    try {
      const signal = AbortSignal.any([
        this._abort.signal,
        ended,
        limit?.signal ?? AbortSignal.timeout(30000)
      ])
      const fetch: SpecialistFetch = (url, init) => {
        // Nothing is started for a reading that was ended.
        if (!this._enabled() || ended.aborted) throw new SourceError()
        return this._deps.fetch(url, init)
      }
      // What earlier readings learnt about the account: the identifier it keeps and the Riot IDs
      // it was found under, for the case that the registry's no longer leads to it.
      const known = await this._accounts.known(this._deps.specialist)
      const deep = new DeeplolLoader(fetch, signal, this._deps.specialist, known)
      const older = check
        ? await this._check(
            deep,
            new OpggLoader(
              fetch,
              signal,
              this._deps.version,
              this._deps.specialist,
              knownRiotIds(this._deps.specialist, known)
            ),
            fetch,
            signal,
            ended,
            started
          )
        : true
      if (older === null) return
      if (limit) await this._fill(deep, ended, signal, limit, wanted, check)
      else await this._ahead(deep, signal, older)
    } finally {
      limit?.clear()
    }
  }

  /**
   * The newest games: OP.GG's list and DEEPLOL's newest page. Answers whether older pages can
   * follow, or null when the reading is over (switched off, ended, or neither source answered).
   */
  private async _check(
    deep: DeeplolLoader,
    opggLoader: OpggLoader,
    fetch: SpecialistFetch,
    signal: AbortSignal,
    ended: AbortSignal,
    started: number
  ): Promise<boolean | null> {
    // The newest page is asked for once. The other source's list may have to wait for it: see
    // `_listed`.
    let newest: Promise<unknown> | undefined
    const sources = {
      deep: {
        page: (offset: number, checked?: number[]) => {
          const page = deep.page(offset, checked)
          if (!offset) newest ??= page
          return page
        }
      },
      opgg: {
        history: () => this._listed(opggLoader, deep, () => newest),
        game: (entry: OpggEntry) => opggLoader.game(entry)
      }
    }
    const catalogue = this._catalogues
      .load(fetch, signal, this._state.catalogue)
      .catch(() => this._state.catalogue)
    const latest = await loadLatest(
      sources,
      this._state.games,
      this._checked,
      Date.now(),
      this._state.conflicts
    )
    // The newest record may carry a Riot ID that has not answered in this reading: that one is
    // asked for too, because only a Riot ID the account answers to is its name.
    let slowed = false
    if (latest.deeplol) await deep.settle().catch(() => void (slowed = true))
    // Kept for the next reading, whatever becomes of this one: the identifier the account was
    // read by, what each source answered about the Riot IDs it was asked for, and the Riot ID
    // on the newest record. What follows from them is decided in one place (`advance`).
    await this._accounts.learn(this._deps.specialist, {
      at: Math.floor(Date.now() / 1000),
      id: deep.id,
      seen: deep.newest,
      deeplol: deep.answers(),
      opgg: opggLoader.answers()
    })
    if (!this._enabled()) return null
    if (slowed) {
      latest.limited = true
      latest.canBackfill = false
    }
    const { opgg, deeplol, partial, games } = latest
    // A reading that was ended before both sources had answered is no check of them. It sets no
    // wait before the next one, so that the reading begins at once when the champion is shown
    // again. Only a source that asked for fewer requests is still obeyed.
    const unfinished = ended.aborted && !(opgg && deeplol)
    if (!unfinished || latest.limited) this._schedule(opgg || deeplol, latest.limited, started)
    // Ended before the newest page had arrived: an OP.GG list alone proves no game, so nothing
    // was received that could be kept. Nothing changes, and neither source counts as failed.
    if (unfinished && !deeplol) return null
    this._canFill = latest.canBackfill
    this._state = { ...this._state, opgg, deeplol, partial, games, conflicts: latest.conflicts }
    // Lost: both sources answered for every Riot ID this installation knows, and each answer
    // was that it is nobody's or somebody else's, with no identifier remembered to go on by.
    // A source that is down, slow or cut off says no such thing; once the account is lost it
    // stays so until a source reads it again, whatever makes the readings in between fail.
    await this._account(
      !opgg && !deeplol && ((deep.missing && opggLoader.missing) || !!this._state.lost)
    )
    if (!opgg && !deeplol) {
      this._state.catalogue = await catalogue
      return null
    }
    // More than one page may have elapsed between launches.
    if (deeplol && this._checked.length && !this._checked.some((t) => latest.checked.includes(t)))
      this._nextPage = 1
    this._checked = latest.checked
    this._state.checkedAt = Date.now()
    this._deps.notify()
    this._state.catalogue = await catalogue
    if (!this._enabled()) return null
    this._recheckRunes()
    await this._save()
    return latest.canBackfill
  }

  /**
   * OP.GG's list of the account's newest games. It can only be asked by Riot ID. When it knows
   * nobody (or only somebody else) under every Riot ID this installation has for the account,
   * the other source's newest page may carry one that was not asked for yet: the name the
   * account took since. That one is asked for in the same reading, once the page is there.
   */
  private async _listed(
    opgg: OpggLoader,
    deep: DeeplolLoader,
    newest: () => Promise<unknown> | undefined
  ) {
    try {
      return await opgg.history()
    } catch (error) {
      if (!opgg.missing) throw error
      await newest()?.catch(() => {})
      const carried = deep.newest
      if (!carried) throw error
      try {
        return await opgg.retry(carried)
      } catch (again) {
        // What made the list fail stays the reason, unless the source now asks for fewer requests.
        throw again instanceof SourceError && again.limited ? again : error
      }
    }
  }

  /** Read ahead (Zed99): the first reading goes on for four more pages, a later one for one. */
  private async _ahead(deep: DeeplolLoader, signal: AbortSignal, canBackfill: boolean) {
    // Deliver the first page immediately. Bound cold-start bandwidth, then resume from disk.
    const stop = Math.min(10, this._nextPage + (this._nextPage === 1 ? 4 : 1))
    while (canBackfill && this._nextPage < stop && this._enabled() && !signal.aborted) {
      try {
        const page = await deep.page(this._nextPage * 20)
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

  /**
   * On demand: older pages, one whole page at a time. While the history is not yet
   * FIRST_DEPTH_PAGES deep and a window still shows the champion, this goes on page after page,
   * with a pause before every whole page that follows another one in the same reading. Once that
   * depth is reached, a check adds one older page, and none if it had to download the newest
   * page again. A page that fails stops the filling until the next check. A page that was cut
   * off with the reading is no failure: it is read when the champion is shown again.
   */
  private async _fill(
    deep: DeeplolLoader,
    ended: AbortSignal,
    signal: AbortSignal,
    limit: ReturnType<typeof timeLimit>,
    wanted: () => boolean,
    checked: boolean
  ) {
    const going = () =>
      this._canFill && this._nextPage < 10 && this._enabled() && !signal.aborted && wanted()
    while (going()) {
      if (this._nextPage >= FIRST_DEPTH_PAGES && (!checked || deep.pages > 0)) return
      if (deep.pages > 0) {
        await pause(FILL_PAUSE_MS, signal)
        if (!going()) return
      }
      limit.restart()
      try {
        const page = await deep.page(this._nextPage * 20)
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
        if (ended.aborted) return
        this._canFill = false
        if (error instanceof SourceError && error.limited) this._schedule(false, true)
        this._state = { ...this._state, partial: true }
        return
      }
    }
  }
}

/**
 * How long a window counts as showing a champion after it last asked for a fresh reading. The
 * windows ask every 61 seconds while the card is shown: one that went away without saying so
 * (closed, reloaded) stops counting after two missed checks.
 */
export const VIEWER_TTL_MS = 150_000

interface HistoriesDependencies {
  fetch: SpecialistFetch
  version: string
  /** The folder that holds one cache file per specialist. */
  directory: string
  /** Where a specialist's games are kept, in place of its file in `directory`. */
  cache?: (specialist: Specialist) => Cache
  /** What is remembered about the accounts, in place of its file in `directory`. */
  accounts?: AccountStore
  enabled: () => boolean
  /** A specialist's games or reading status changed. */
  notify: (championId: number) => void
  warn: (message: string) => void
  info?: (message: string) => void
}

/**
 * [lolps] One history per specialist, made the first time it is asked for. A specialist marked
 * `prefetch` (Zed99) is read ahead at start-up as before. Every other account is contacted only
 * for a champion a window shows: a window asking for a fresh reading is what says so, and it
 * says when it stops (`stopShowing`). When no window shows the champion any more, the reading
 * that is under way for it is ended. A champion without a specialist has no history and causes
 * no request at all.
 */
export class SpecialistHistories {
  private readonly _controllers = new Map<number, SpecialistHistoryController>()
  private readonly _catalogues = new CatalogueLoader()
  // One memory of the accounts for all histories: one small file next to the cache files.
  private readonly _accounts: AccountStore
  // Which windows show an on-demand champion, and when each last asked for a fresh reading.
  private readonly _viewers = new Map<number, Map<unknown, number>>()
  private _disposed = false

  constructor(private readonly _deps: HistoriesDependencies) {
    this._accounts =
      _deps.accounts ?? new AccountMemory(join(_deps.directory, ACCOUNT_MEMORY_FILE), _deps.warn)
  }

  start() {
    for (const specialist of SPECIALISTS) if (specialist.prefetch) this._of(specialist)?.start()
  }

  dispose() {
    this._disposed = true
    for (const controller of this._controllers.values()) controller.dispose()
  }

  /** `viewer` identifies the window that asks. */
  async read(championId: unknown, refresh: boolean, viewer?: unknown): Promise<SpecialistHistory> {
    const specialist = specialistFor(championId)
    const history = this._of(specialist)
    if (!specialist || !history) return { ...empty, unavailable: true }
    return history.read(refresh, this._wanted(specialist, refresh, viewer))
  }

  async readUpdate(
    championId: unknown,
    refresh: boolean,
    revision: unknown,
    viewer?: unknown
  ): Promise<SpecialistHistoryUpdate> {
    const specialist = specialistFor(championId)
    const history = this._of(specialist)
    if (specialist && history)
      return history.readUpdate(refresh, revision, this._wanted(specialist, refresh, viewer))
    const { games, catalogue, ...status } = { ...empty, unavailable: true }
    return { ...status, revision: 0, snapshot: { games, catalogue } }
  }

  /**
   * The window `viewer` no longer shows this champion: another champion is shown, the card or
   * the window is hidden, champion select was left. If no other window shows it, the reading
   * under way for it ends. Says nothing to a history that is read ahead.
   */
  stopShowing(championId: unknown, viewer: unknown) {
    const specialist = specialistFor(championId)
    if (!specialist || specialist.prefetch) return
    this._viewers.get(specialist.championId)?.delete(viewer)
    if (!this._shown(specialist.championId)) this._controllers.get(specialist.championId)?.cancel()
  }

  // A window that asks for a fresh reading of an on-demand history is showing its champion. The
  // answer is whether a reading may still begin once the disk has been read.
  private _wanted(specialist: Specialist, refresh: boolean, viewer: unknown) {
    if (specialist.prefetch || viewer === undefined) return undefined
    const { championId } = specialist
    if (refresh) {
      let viewers = this._viewers.get(championId)
      if (!viewers) this._viewers.set(championId, (viewers = new Map()))
      viewers.set(viewer, Date.now())
    }
    return () => this._shown(championId)
  }

  private _shown(championId: number) {
    const viewers = this._viewers.get(championId)
    if (!viewers) return false
    const now = Date.now()
    for (const [viewer, asked] of viewers) if (now - asked > VIEWER_TTL_MS) viewers.delete(viewer)
    return viewers.size > 0
  }

  private _of(specialist: Specialist | undefined) {
    if (!specialist || this._disposed) return undefined
    const { championId } = specialist
    let controller = this._controllers.get(championId)
    if (!controller) {
      const { directory, notify, cache, ...shared } = this._deps
      controller = new SpecialistHistoryController({
        ...shared,
        accounts: this._accounts,
        specialist,
        cache:
          cache?.(specialist) ??
          new HistoryCacheLoader(join(directory, specialistCacheFile(specialist)), championId),
        bundled: (now) => bundledHistory(specialist, now),
        catalogues: this._catalogues,
        notify: () => notify(championId)
      })
      this._controllers.set(championId, controller)
    }
    return controller
  }
}
