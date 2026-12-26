import {
  type RankLogEntryDto,
  type RankLogQueryDto,
  type RankLogQueueType,
  normalizeRankLogLimit
} from '@shared/shards/rank-log'
import {
  type FindOptionsWhere,
  In,
  IsNull,
  LessThan,
  LessThanOrEqual,
  MoreThan,
  MoreThanOrEqual,
  Not
} from 'typeorm'

import type { StorageMain } from '../storage'
import { RankLogEntry } from '../storage/entities/RankLogEntry'
import type { RankLogOwner } from './context'

/** Reads and writes the rank log rows of one account. All queries are scoped by owner. */
export class RankLogEntryLoader {
  constructor(private readonly _storage: StorageMain) {}

  private get _manager() {
    return this._storage.dataSource.manager
  }

  /** Newest first. */
  async query(query: RankLogQueryDto): Promise<RankLogEntryDto[]> {
    const where: FindOptionsWhere<RankLogEntry> = {
      puuid: query.puuid,
      sgpServerId: query.sgpServerId
    }
    if (query.queueType) {
      where.queueType = query.queueType
    }

    const entries = await this._manager.find(RankLogEntry, {
      where,
      order: { occurredAt: 'DESC', id: 'DESC' },
      take: normalizeRankLogLimit(query.limit)
    })
    return entries.map(
      ({ puuid: _puuid, sgpServerId: _sgpServerId, pendingGames: _pendingGames, ...entry }) => entry
    )
  }

  /** The most recent row that carries a rank reading for this queue. */
  findLatestSnapshot(owner: RankLogOwner, queueType: RankLogQueueType) {
    return this._manager.findOne(RankLogEntry, {
      where: { ...owner, queueType, observedAt: Not(IsNull()) },
      order: { observedAt: 'DESC', id: 'DESC' }
    })
  }

  /** The rank reading right before the given row's reading, in the same queue. */
  async findSnapshotBefore(entry: RankLogEntry) {
    if (entry.observedAt === null) {
      return null
    }

    const candidates = await this._manager.find(RankLogEntry, {
      where: {
        puuid: entry.puuid,
        sgpServerId: entry.sgpServerId,
        queueType: entry.queueType,
        observedAt: LessThanOrEqual(entry.observedAt)
      },
      order: { observedAt: 'DESC', id: 'DESC' },
      take: 4
    })
    return (
      candidates.find(
        (candidate) =>
          candidate.id !== entry.id &&
          (candidate.observedAt! < entry.observedAt! || candidate.id < entry.id)
      ) ?? null
    )
  }

  findGame(owner: RankLogOwner, gameId: number) {
    return this._manager.findOne(RankLogEntry, { where: { ...owner, gameId } })
  }

  /** An earlier unresolved reading may itself be delayed. Stop at the last identified
   * game or the first non-game reading (baseline, gap, adjustment), whichever is newer. */
  async attributionStart(owner: RankLogOwner, queueType: RankLogQueueType, observedAt: number) {
    const before = { ...owner, queueType, observedAt: LessThan(observedAt) }
    const anchor = await this._manager.findOne(RankLogEntry, {
      where: [
        { ...before, gameId: Not(IsNull()) },
        { ...before, kind: Not('game') }
      ],
      order: { observedAt: 'DESC', id: 'DESC' }
    })
    return anchor && (anchor.gameId === null ? anchor.observedAt : anchor.occurredAt)
  }

  /** A later counter increment with a known game also bounds earlier pending readings.
   * The game's end time is a strict limit, regardless of when the counters were seen. */
  async nextGameEnd(owner: RankLogOwner, queueType: RankLogQueueType, observedAt: number) {
    const next = await this._manager.findOne(RankLogEntry, {
      where: {
        ...owner,
        queueType,
        kind: 'game',
        gameId: Not(IsNull()),
        observedAt: MoreThan(observedAt)
      },
      order: { observedAt: 'ASC', id: 'ASC' }
    })
    return next?.occurredAt ?? Infinity
  }

  findGames(owner: RankLogOwner, ids: number[]) {
    return this._manager.find(RankLogEntry, { where: { ...owner, gameId: In(ids) } })
  }

  /** History games that no rank change has been attached to yet. */
  findUnattributedGames(owner: RankLogOwner, queueType: RankLogQueueType) {
    return this._manager.find(RankLogEntry, {
      where: { ...owner, queueType, kind: 'game', gameId: Not(IsNull()), observedAt: IsNull() }
    })
  }

  /** Single-game rank changes whose game is not known yet, oldest first. */
  findUnidentifiedGames(owner: RankLogOwner) {
    return this._manager.find(RankLogEntry, {
      where: { ...owner, kind: 'game', gameId: IsNull() },
      order: { observedAt: 'ASC', id: 'ASC' }
    })
  }

  /** Recent changes may still be waiting for *either* a game id or the complete facts.
   * A permanently unidentifiable change must not keep future games polling. */
  hasGamesWithoutFacts(owner: RankLogOwner, since: number) {
    return this._manager.exists(RankLogEntry, {
      where: { ...owner, kind: 'game', observedAt: MoreThanOrEqual(since), championId: IsNull() }
    })
  }

  save(entry: RankLogEntry) {
    return this._manager.save(entry)
  }

  /** Losing the reading or recording it twice is worse than leaving it unresolved. */
  mergeReadings(pairs: { reading: RankLogEntry; game: RankLogEntry }[]) {
    return this._manager.transaction(async (manager) => {
      for (const { reading, game } of pairs) {
        await manager.save(game)
        await manager.delete(RankLogEntry, reading.id)
      }
    })
  }

  detachReading(game: RankLogEntry, reading: RankLogEntry) {
    return this._manager.transaction(async (manager) => {
      await manager.save(game)
      await manager.save(reading)
    })
  }
}
