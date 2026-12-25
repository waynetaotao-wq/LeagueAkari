import { DRAFT_JOURNAL_MAX_RECORDS, type DraftRecordStatus } from '@shared/shards/draft-journal'
import { In, LessThan, MoreThan } from 'typeorm'

import type { StorageMain } from '../storage'
import { DraftAdviceRecordEntity } from '../storage/entities/DraftAdviceRecord'
import { DraftOwnAccountEntity } from '../storage/entities/DraftOwnAccount'
import type { DraftJournalOwner } from './context'

/** Reads and writes the two tables of the draft journal. Nothing here leaves the local database. */
export class DraftJournalEntityLoader {
  constructor(private readonly _storage: StorageMain) {}

  private get _manager() {
    return this._storage.dataSource.manager
  }

  /** Every account that has been logged in on this server, in a stable order. */
  listAccounts(sgpServerId: string) {
    return this._manager.find(DraftOwnAccountEntity, {
      where: { sgpServerId },
      order: { lastSeenAt: 'DESC', id: 'ASC' }
    })
  }

  findAccount(owner: DraftJournalOwner) {
    return this._manager.findOne(DraftOwnAccountEntity, { where: { ...owner } })
  }

  saveAccount(account: DraftOwnAccountEntity) {
    return this._manager.save(account)
  }

  /** Every account of one group becomes a member of another: the two are one person. */
  async joinPersonGroups(from: number, into: number) {
    if (from === into) return
    await this._manager.update(DraftOwnAccountEntity, { personId: from }, { personId: into })
  }

  /** A number no group of accounts uses yet. */
  async nextPersonId() {
    const row = await this._manager
      .createQueryBuilder(DraftOwnAccountEntity, 'account')
      .select('MAX(account.personId)', 'max')
      .getRawOne<{ max: number | null }>()
    return (row?.max ?? 0) + 1
  }

  findRecord(id: number) {
    return this._manager.findOne(DraftAdviceRecordEntity, { where: { id } })
  }

  /** The unfinished row of the same champion select, when the app was restarted during it. */
  findOpenRecord(owner: DraftJournalOwner, draftKey: string, since: number) {
    return this._manager.findOne(DraftAdviceRecordEntity, {
      where: { ...owner, draftKey, status: 'open', createdAt: MoreThan(since) },
      order: { createdAt: 'DESC', id: 'DESC' }
    })
  }

  /** Rows whose game result is still to be read: pending ones, and open ones left behind. */
  async findIncompleteRecords(owners: DraftJournalOwner[], staleBefore: number) {
    if (!owners.length) return []
    const sgpServerId = owners[0].sgpServerId
    const puuid = In(owners.map((owner) => owner.puuid))
    return this._manager.find(DraftAdviceRecordEntity, {
      where: [
        { sgpServerId, puuid, status: 'pending' satisfies DraftRecordStatus },
        {
          sgpServerId,
          puuid,
          status: 'open' satisfies DraftRecordStatus,
          updatedAt: LessThan(staleBefore)
        }
      ],
      order: { createdAt: 'ASC', id: 'ASC' }
    })
  }

  /** Newest first. */
  listRecords(owners: DraftJournalOwner[], limit = DRAFT_JOURNAL_MAX_RECORDS) {
    if (!owners.length) return Promise.resolve([])
    return this._manager.find(DraftAdviceRecordEntity, {
      where: { sgpServerId: owners[0].sgpServerId, puuid: In(owners.map((owner) => owner.puuid)) },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: limit
    })
  }

  saveRecord(record: DraftAdviceRecordEntity) {
    return this._manager.save(record)
  }

  /** Keeps the newest rows of the whole table, whoever they belong to. */
  async pruneRecords(keep = DRAFT_JOURNAL_MAX_RECORDS) {
    // The newest row that no longer fits: it and everything older goes.
    const [boundary] = await this._manager.find(DraftAdviceRecordEntity, {
      select: { id: true, createdAt: true },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: keep,
      take: 1
    })
    if (!boundary) return
    await this._manager
      .createQueryBuilder()
      .delete()
      .from(DraftAdviceRecordEntity)
      .where('createdAt < :createdAt OR (createdAt = :createdAt AND id <= :id)', {
        createdAt: boundary.createdAt,
        id: boundary.id
      })
      .execute()
  }
}
