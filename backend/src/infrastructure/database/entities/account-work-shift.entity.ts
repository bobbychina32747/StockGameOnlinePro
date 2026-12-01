import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Account } from './account.entity';

@Entity('account_work_shifts')
@Index('IDX_account_work_pending', ['accountId'], {unique: true, where: '"paidAt" IS NULL'})
export class AccountWorkShift {
    @PrimaryColumn('varchar')
    accountId: string;

    @ManyToOne(() => Account, { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'accountId' })
    account: Account;

    @PrimaryColumn('varchar')
    workDate: string;

    @Column('bigint')
    readyAt: number;

    @Column('bigint', { nullable: true })
    paidAt: number | null;

    @Column('int')
    wage: number;
}
