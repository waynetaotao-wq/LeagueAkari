import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm'

/**
 * [lolps] 在这台电脑上用本程序登录过的账号。只存在本机数据库里，不写日志、不发给任何外部服务。
 *
 * `personId` 相同（且不为空）的几个账号，是用户自己勾选过「这些也是我的号」的一组；
 * 程序从不自己判断两个账号是不是同一个人。
 */
@Entity('DraftOwnAccounts')
@Index('draft_own_accounts_unique', ['puuid', 'sgpServerId'], { unique: true })
export class DraftOwnAccountEntity {
  @PrimaryGeneratedColumn()
  id: number

  @Column({ type: 'varchar', nullable: false })
  puuid: string

  @Column({ type: 'varchar', nullable: false })
  sgpServerId: string

  /** 最近一次登录时的名字#标签 */
  @Column({ type: 'varchar', nullable: false })
  displayName: string

  /** 毫秒时间戳 */
  @Column({ type: 'integer', nullable: false })
  lastSeenAt: number

  @Column({ type: 'integer', nullable: true })
  personId: number | null
}
