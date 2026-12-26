import {
  DRAFT_JOURNAL_QUEUES,
  type DraftLinkedMastery,
  type DraftOwnAccount
} from '@shared/shards/draft-journal'
import { describeDraftRequestFailure } from '@shared/shards/ongoing-game/draft-history'
import { compareStructural } from 'mobx'

import { DraftOwnAccountEntity } from '../storage/entities/DraftOwnAccount'
import type { DraftJournalClientDataLoader } from './client-data-loader'
import {
  DRAFT_LINKED_MASTERY_TIMEOUT_MS,
  DRAFT_LINKED_MASTERY_TTL_MS,
  type DraftJournalMainContext,
  type DraftJournalOwner,
  currentDraftJournalOwner,
  currentDraftSession,
  isDraftAccountId,
  linkedDraftOwners,
  withTimeLimit
} from './context'
import type { DraftJournalEntityLoader } from './journal-entity-loader'

/**
 * 「这几个号都是我」。
 *
 * Remembers every account that logs in here, and keeps the groups the user ticked together.
 * Two accounts count as one person only because the user said so, for accounts of one server.
 *
 * A tick says "these two are the same person", so it joins whatever groups the two are in:
 * after "A is B" (said on A) and "C is B" (said on C) all three are one person, and each of
 * them shows the other two ticked. Unticking an account takes exactly that account out of the
 * group, whichever member it is unticked on, and at once.
 */
export class DraftOwnAccountsController {
  private _queue: Promise<unknown> = Promise.resolve()
  private _masteryRun: Promise<void> = Promise.resolve()
  private _masteryRunning = false
  private _masteryAgain = false
  private _login = 0
  private _masteryRequest?: AbortController
  private readonly _masteryReadAt = new Map<string, number>()
  private readonly _lifetime = new AbortController()

  constructor(
    private readonly _context: DraftJournalMainContext,
    private readonly _entities: DraftJournalEntityLoader,
    private readonly _client: DraftJournalClientDataLoader
  ) {}

  watch() {
    const { mobxUtils, leagueClient } = this._context
    mobxUtils.reaction(
      () => {
        const owner = currentDraftJournalOwner(this._context)
        const me = leagueClient.data.summoner.me
        if (!owner) return null
        return {
          ...owner,
          displayName:
            me?.gameName && me.tagLine
              ? `${me.gameName}#${me.tagLine}`
              : me?.gameName || me?.displayName || ''
        }
      },
      (identity, previous) => {
        if (
          identity?.puuid !== previous?.puuid ||
          identity?.sgpServerId !== previous?.sgpServerId
        ) {
          // Revoke the previous login's permission before any asynchronous database read.
          this._login++
          this._masteryRequest?.abort()
          this._publish(null, [])
        }
        void this._enqueue(() => this._remember(identity))
      },
      { fireImmediately: true, equals: compareStructural }
    )
    // Mastery of the ticked accounts is needed while a supported champion select is open.
    mobxUtils.reaction(
      () => [
        this._inSupportedSelect(),
        linkedDraftOwners(this._context)
          .map((account) => account.puuid)
          .join(',')
      ],
      () => this._startLinkedMastery(),
      { fireImmediately: true, equals: compareStructural }
    )
  }

  dispose() {
    this._lifetime.abort()
    this._masteryRequest?.abort()
  }

  /** Resolves once every write queued so far has been made. */
  whenIdle() {
    return this._queue
  }

  /** Resolves once the mastery of the ticked accounts has been read (or given up). */
  whenMasteryRead() {
    return this._masteryRun
  }

  /** One thing at a time: a tick must not race the bookkeeping of a login. */
  private _enqueue<T>(task: () => Promise<T>): Promise<T | undefined> {
    const run = this._queue.then(task).catch((error) => {
      // How it failed, and nothing else: no account names or ids in the log.
      this._context.logger.warn(
        `Own accounts could not be updated: ${describeDraftRequestFailure(error)}`
      )
      return undefined
    })
    this._queue = run
    return run
  }

  private _inSupportedSelect() {
    const { gameflow } = this._context.leagueClient.data
    return (
      gameflow.phase === 'ChampSelect' &&
      currentDraftSession(this._context) !== null &&
      DRAFT_JOURNAL_QUEUES.some((queueId) => queueId === gameflow.session?.gameData?.queue?.id)
    )
  }

  private async _remember(identity: (DraftJournalOwner & { displayName: string }) | null) {
    if (!identity) {
      this._publish(null, [])
      return
    }
    const { puuid, sgpServerId, displayName } = identity
    const row =
      (await this._entities.findAccount({ puuid, sgpServerId })) ??
      Object.assign(new DraftOwnAccountEntity(), { puuid, sgpServerId, personId: null })
    // A login that has not learnt its name yet keeps the one known from before.
    row.displayName = displayName || row.displayName || ''
    row.lastSeenAt = this._context.now()
    await this._entities.saveAccount(row)
    await this._refresh(identity)
  }

  private async _refresh(owner: DraftJournalOwner) {
    this._publish(owner, await this._entities.listAccounts(owner.sgpServerId))
  }

  /** Hands the list to the panel and the ticked accounts to the history loader. */
  private _publish(owner: DraftJournalOwner | null, rows: DraftOwnAccountEntity[]) {
    const { state, ownAccountLinks } = this._context
    const live = currentDraftJournalOwner(this._context)
    // The login changed while the database was being read: the newer login publishes its own.
    if (owner && (live?.puuid !== owner.puuid || live.sgpServerId !== owner.sgpServerId)) return
    const me = owner ? rows.find((row) => row.puuid === owner.puuid) : undefined
    const accounts: DraftOwnAccount[] = rows
      .filter(
        (row) =>
          owner &&
          isDraftAccountId(row.puuid) &&
          row.puuid !== owner.puuid &&
          row.sgpServerId === owner.sgpServerId
      )
      .map((row) => ({
        puuid: row.puuid,
        displayName: row.displayName,
        lastSeenAt: row.lastSeenAt,
        // Every member of the group is ticked on every other member.
        linked: Boolean(me && me.personId !== null && row.personId === me.personId)
      }))
    const linked = accounts.filter((account) => account.linked)
    state.setAccounts(accounts)
    ownAccountLinks.set(
      owner ? linked.map(({ puuid }) => ({ puuid, sgpServerId: owner.sgpServerId })) : []
    )
    const kept = Object.fromEntries(
      Object.entries(state.linkedMastery).filter(([puuid]) =>
        linked.some((account) => account.puuid === puuid)
      )
    )
    if (Object.keys(kept).length !== Object.keys(state.linkedMastery).length)
      state.setLinkedMastery(kept)
    for (const puuid of this._masteryReadAt.keys())
      if (!Object.hasOwn(kept, puuid)) this._masteryReadAt.delete(puuid)
  }

  /** The user ticks or unticks one of the listed accounts. */
  setLinked(puuid: string, linked: boolean) {
    const login = this._login
    const requestedBy = currentDraftJournalOwner(this._context)
    return this._enqueue(async () => {
      const owner = currentDraftJournalOwner(this._context)
      if (
        !this._context.state.available ||
        !owner ||
        !isDraftAccountId(puuid) ||
        puuid === owner.puuid
      )
        return false
      if (
        login !== this._login ||
        !requestedBy ||
        requestedBy.puuid !== owner.puuid ||
        requestedBy.sgpServerId !== owner.sgpServerId
      )
        return false
      const rows = await this._entities.listAccounts(owner.sgpServerId)
      const live = currentDraftJournalOwner(this._context)
      if (
        login !== this._login ||
        live?.puuid !== owner.puuid ||
        live.sgpServerId !== owner.sgpServerId
      )
        return false
      const me = rows.find((row) => row.puuid === owner.puuid)
      // Only an account that has itself been logged in here, on this server, can be ticked.
      const other = rows.find((row) => row.puuid === puuid)
      if (!me || !other) return false
      if (!linked) {
        // Exactly this account leaves; whoever else is in the group stays together.
        if (other.personId !== null && other.personId === me.personId) {
          other.personId = null
          await this._entities.saveAccount(other)
        }
      } else if (me.personId !== null && other.personId !== null) {
        // Both already belong to somebody: the two groups are one person from now on.
        await this._entities.joinPersonGroups(other.personId, me.personId)
      } else if (me.personId !== null) {
        other.personId = me.personId
        await this._entities.saveAccount(other)
      } else {
        me.personId = other.personId ?? (await this._entities.nextPersonId())
        if (login !== this._login) return false
        other.personId = me.personId
        await this._entities.saveAccount(me)
        await this._entities.saveAccount(other)
      }
      await this._refresh(owner)
      return true
    }).then((done) => done === true)
  }

  /** One read of the mastery at a time; a change while it runs is picked up right after. */
  private _startLinkedMastery() {
    if (this._masteryRunning) {
      this._masteryAgain = true
      return
    }
    this._masteryRunning = true
    this._masteryRun = this._loadLinkedMastery().finally(() => {
      this._masteryRunning = false
      if (this._masteryAgain && !this._lifetime.signal.aborted) {
        this._masteryAgain = false
        this._startLinkedMastery()
      }
    })
  }

  /**
   * Asks the client, not the database, so it stays out of the write queue: a request that does
   * not come back must not keep a tick waiting, and is given up after its time limit.
   */
  private async _loadLinkedMastery() {
    const { state, logger } = this._context
    const login = this._login
    const identity = currentDraftJournalOwner(this._context)
    const permitted = (id: string) => {
      const live = currentDraftJournalOwner(this._context)
      return (
        login === this._login &&
        this._inSupportedSelect() &&
        identity &&
        live?.puuid === identity.puuid &&
        live.sgpServerId === identity.sgpServerId &&
        linkedDraftOwners(this._context).some((account) => account.puuid === id)
      )
    }
    for (const { puuid } of linkedDraftOwners(this._context)) {
      if (this._lifetime.signal.aborted || !this._inSupportedSelect()) return
      if (!permitted(puuid)) continue
      const now = this._context.now()
      const readAt = this._masteryReadAt.get(puuid)
      if (readAt !== undefined && now - readAt < DRAFT_LINKED_MASTERY_TTL_MS) continue
      let mastery: Record<number, DraftLinkedMastery>
      const request = new AbortController()
      this._masteryRequest = request
      try {
        mastery = await withTimeLimit(
          DRAFT_LINKED_MASTERY_TIMEOUT_MS,
          (signal) => this._client.loadMastery(puuid, signal),
          request.signal
        )
      } catch (error) {
        if (!request.signal.aborted)
          logger.warn(
            `Champion mastery of a linked account was not read: ${describeDraftRequestFailure(error)}`
          )
        continue
      } finally {
        this._masteryRequest = undefined
      }
      // Unticked while the answer was on its way.
      if (this._lifetime.signal.aborted || !permitted(puuid)) continue
      this._masteryReadAt.set(puuid, now)
      state.setLinkedMastery({ ...state.linkedMastery, [puuid]: mastery })
    }
  }
}
