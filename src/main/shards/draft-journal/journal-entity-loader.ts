import { DRAFT_JOURNAL_MAX_RECORDS, type DraftRecordStatus } from '@shared/shards/draft-journal'
import { In, LessThan, MoreThan } from 'typeorm'

import type { StorageMain } from '../storage'
import { DraftAdviceRecordEntity } from '../storage/entities/DraftAdviceRecord'
import { DraftOwnAccountEntity } from '../storage/entities/DraftOwnAccount'
import type { DraftJournalOwner } from './context'

/** Journal tables and read-only access to the local player's review archive. */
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

  /**
   * review-studio/archive v1. The only admissible target of an owner's archive is that owner.
   * Use its exact indexed key. Parsing once into SQLite JSONB lets us skip all event payloads,
   * death coordinates, items and notes before anything crosses into the JS heap.
   */
  async listReviewRows({ puuid, sgpServerId }: DraftJournalOwner): Promise<unknown[]> {
    const scope = JSON.stringify([puuid, sgpServerId, puuid, sgpServerId])
    const rows: { projection: string }[] = await this._manager.query(
      `WITH archive AS MATERIALIZED (
         SELECT CASE WHEN typeof(value) = 'text' AND octet_length(value) <= ?
                         AND json_valid(value) THEN jsonb(value) END AS doc
         FROM "Settings" WHERE "key" = ?
       )
       SELECT CASE WHEN json_array_length(entry.value, '$.match.snapshots') = 3
                         AND json_array_length(entry.value, '$.match.quality.warnings') <= 100
                         AND json_type(entry.value, '$.match.events') = 'array'
                         AND json_array_length(entry.value, '$.match.events') <= 500
                   THEN json_extract(entry.value, '$.savedAt', '$.match.meta', '$.match.snapshots',
                                     '$.match.quality')
                   ELSE json_extract(entry.value, '$.savedAt', '$.match.meta')
              END AS projection
       FROM archive CROSS JOIN jsonb_each(archive.doc, '$.records') AS entry
       WHERE json_type(archive.doc, '$.version') = 'integer'
         AND json_extract(archive.doc, '$.version') = 1
         AND json_type(archive.doc, '$.records') = 'array'
         AND json_array_length(archive.doc, '$.records') <= 200
         AND entry.type = 'object'`,
      [32 * 1024 * 1024, `review-studio/archive:${scope}`]
    )
    return rows.map(({ projection }) => JSON.parse(projection) as unknown)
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
