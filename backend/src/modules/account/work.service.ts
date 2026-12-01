import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { CalendarMarket, exchangeParts, exchangeTime } from '../../common/data/trading-calendar';
import { TradingEngineService } from '../../core/trading-engine/trading-engine.service';
import { Account } from '../../infrastructure/database/entities/account.entity';
import { AccountWorkShift } from '../../infrastructure/database/entities/account-work-shift.entity';
import { Season, SeasonStatus } from '../../infrastructure/database/entities/season.entity';
import { EntryStatus, SeasonEntry } from '../../infrastructure/database/entities/season-entry.entity';
import { SeasonService } from '../season/season.service';

const WAGE = 200;
const DURATION_SECONDS = 15 * 60;

function realm(mode: string): CalendarMarket {
    if (mode === 'CN' || mode === 'HK' || mode === 'US') return mode;
    throw new BadRequestException('区服无效');
}

function status(shift: AccountWorkShift | null, market: CalendarMarket, today: string, blocked: boolean) {
    const base = {wage: WAGE, durationSeconds: DURATION_SECONDS, readyAt: null, availableAt: null};
    if (blocked) return {...base, state: 'season-blocked' as const};
    if (shift && shift.paidAt == null) {
        return {...base, state: 'working' as const, wage: shift.wage, readyAt: new Date(Number(shift.readyAt)).toISOString()};
    }
    if (shift && exchangeParts(market, new Date(Number(shift.paidAt))).date === today) {
        const tomorrow = new Date(Date.parse(today + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
        return {...base, state: 'paid' as const, wage: shift.wage, availableAt: exchangeTime(market, tomorrow, 0).toISOString()};
    }
    return {...base, state: 'available' as const};
}

@Injectable()
export class WorkService {
    constructor(@InjectDataSource() private readonly db: DataSource, private readonly engine: TradingEngineService,
        private readonly seasons: SeasonService) {}

    private async context(manager: EntityManager, userId: string, market: CalendarMarket) {
        const account = await manager.getRepository(Account).findOneBy({userId, marketMode: market});
        if (!account) throw new NotFoundException('区服账户不存在');
        const shift = await manager.getRepository(AccountWorkShift).findOne({where: {accountId: account.id}, order: {workDate: 'DESC'}});
        const blocked = await manager.getRepository(SeasonEntry).createQueryBuilder('entry')
            .innerJoin(Season, 'season', 'season.id = entry.seasonId')
            .where('entry.userId = :userId AND entry.status = :active AND season.status IN (:...statuses)',
                {userId, active: EntryStatus.ACTIVE, statuses: [SeasonStatus.ENROLLING, SeasonStatus.RUNNING]}).getExists();
        const now = Date.now();
        const today = exchangeParts(market, new Date(now)).date;
        return {account, shift, now, today, current: status(shift, market, today, blocked)};
    }

    async get(userId: string, mode: string) {
        const market = realm(mode);
        return this.engine.runExclusive(async () => (await this.context(this.db.manager, userId, market)).current);
    }

    async act(userId: string, mode: string, action: unknown) {
        const market = realm(mode);
        if (action !== 'start' && action !== 'collect') throw new BadRequestException('工作操作无效');
        return this.seasons.withSeasonLock(() => this.engine.runExclusive(() => this.db.transaction(async manager => {
            const {account, shift, now, today, current} = await this.context(manager, userId, market);
            if (current.state === 'season-blocked') throw new ConflictException('参赛期间暂停工作和领薪');
            if (current.state === 'paid') throw new ConflictException('今天的工资已领取');
            const shifts = manager.getRepository(AccountWorkShift);
            if (action === 'start') {
                if (current.state !== 'available') throw new ConflictException('已有一班工作，请先领取工资');
                const next = shifts.create({accountId: account.id, workDate: today, readyAt: now + DURATION_SECONDS * 1000, paidAt: null, wage: WAGE});
                await shifts.insert(next);
                return {...status(next, market, today, false), success: true};
            }
            if (!shift || current.state !== 'working') throw new ConflictException('请先开始工作');
            if (now < Number(shift.readyAt)) throw new ConflictException('工作尚未完成');
            const paid = await shifts.update({accountId: account.id, workDate: shift.workDate, paidAt: IsNull()}, {paidAt: now});
            if (paid.affected !== 1) throw new ConflictException('工资已领取');
            // A wage is an external contribution. Net worth and its cost bases move together.
            for (const key of ['cash', 'totalEquity', 'initialEquity', 'dayStartEquity', 'peakEquity'] as const) {
                account[key] = Number(account[key]) + shift.wage;
            }
            await manager.save(account);
            return {...status({...shift, paidAt: now}, market, today, false), success: true};
        }))).catch(error => {
            const code = error?.driverError?.code;
            if (typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))) {
                throw new ServiceUnavailableException('账本正在结算，请刷新工作状态后重试');
            }
            if (action === 'start' && ['SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY', '23505'].includes(code)) {
                throw new ConflictException('今天已有工作记录，请刷新工作状态');
            }
            throw error;
        });
    }
}
