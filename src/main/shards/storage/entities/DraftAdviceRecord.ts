import type { DraftRecordStatus } from '@shared/shards/draft-journal'
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm'

/**
 * [lolps] 选人助手的一次选人记录：当时给了什么建议、你怎么禁怎么选、赛后结果。
 *
 * `advice` 和 `outcome` 是 JSON 文本，里面只有英雄编号、分数和固定代码
 * （见 shared/shards/draft-journal），没有任何其他玩家的名字或标识。
 * `puuid` 是这条记录所属的本人账号，只留在本机。时间一律是毫秒时间戳。
 */
@Entity('DraftAdviceRecords')
@Index('draft_advice_records_owner_time_index', ['puuid', 'sgpServerId', 'createdAt'])
export class DraftAdviceRecordEntity {
  @PrimaryGeneratedColumn()
  id: number

  @Column({ type: 'varchar', nullable: false })
  puuid: string

  @Column({ type: 'varchar', nullable: false })
  sgpServerId: string

  /** 队列加客户端给这次选人的编号；只用来在同一次选人里找回这一行 */
  @Column({ type: 'varchar', nullable: false })
  draftKey: string

  @Column({ type: 'integer', nullable: false })
  createdAt: number

  @Column({ type: 'integer', nullable: false })
  updatedAt: number

  @Column({ type: 'integer', nullable: false })
  queueId: number

  @Column({ type: 'integer', nullable: true })
  gameId: number | null

  @Column({ type: 'varchar', nullable: false })
  status: DraftRecordStatus

  @Column({ type: 'text', nullable: false })
  advice: string

  @Column({ type: 'text', nullable: true })
  outcome: string | null

  /** 赛后去战绩里找这一局找了几次 */
  @Column({ type: 'integer', nullable: false })
  attempts: number

  /** 最近一次去战绩里找这一局的时间；找得越多，下一次隔得越久 */
  @Column({ type: 'integer', nullable: true })
  lookedAt: number | null
}
