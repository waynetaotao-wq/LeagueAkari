import { type QueryRunner, Table, TableIndex } from 'typeorm'

/**
 * [lolps] 定制版表结构 Version 3 - 选人记录
 *
 * - DraftOwnAccounts：在这台电脑上登录过的本人账号，以及用户勾选的「这些也是我的号」。
 * - DraftAdviceRecords：选人助手每一次选人给了什么建议、赛后结果如何。
 *
 * 两张都是新表，不改动已有的表；升级失败时整条升级链回滚，依赖它的功能自行停用。
 */
export async function lolpsV3_DraftJournal(queryRunner: QueryRunner) {
  const id = {
    name: 'id',
    type: 'integer',
    isPrimary: true,
    isGenerated: true,
    generationStrategy: 'increment' as const
  }

  await queryRunner.createTable(
    new Table({
      name: 'DraftOwnAccounts',
      columns: [
        id,
        { name: 'puuid', type: 'varchar', isNullable: false },
        { name: 'sgpServerId', type: 'varchar', isNullable: false },
        { name: 'displayName', type: 'varchar', isNullable: false },
        { name: 'lastSeenAt', type: 'integer', isNullable: false },
        { name: 'personId', type: 'integer', isNullable: true }
      ]
    })
  )
  await queryRunner.createIndex(
    'DraftOwnAccounts',
    new TableIndex({
      name: 'draft_own_accounts_unique',
      columnNames: ['puuid', 'sgpServerId'],
      isUnique: true
    })
  )

  await queryRunner.createTable(
    new Table({
      name: 'DraftAdviceRecords',
      columns: [
        id,
        { name: 'puuid', type: 'varchar', isNullable: false },
        { name: 'sgpServerId', type: 'varchar', isNullable: false },
        { name: 'draftKey', type: 'varchar', isNullable: false },
        { name: 'createdAt', type: 'integer', isNullable: false },
        { name: 'updatedAt', type: 'integer', isNullable: false },
        { name: 'queueId', type: 'integer', isNullable: false },
        { name: 'gameId', type: 'integer', isNullable: true },
        { name: 'status', type: 'varchar', isNullable: false },
        { name: 'advice', type: 'text', isNullable: false },
        { name: 'outcome', type: 'text', isNullable: true },
        { name: 'attempts', type: 'integer', isNullable: false, default: 0 },
        { name: 'lookedAt', type: 'integer', isNullable: true }
      ]
    })
  )
  await queryRunner.createIndex(
    'DraftAdviceRecords',
    new TableIndex({
      name: 'draft_advice_records_owner_time_index',
      columnNames: ['puuid', 'sgpServerId', 'createdAt']
    })
  )
}
