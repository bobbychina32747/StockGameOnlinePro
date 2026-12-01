import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { Season, SeasonStatus, SeasonType } from '../../infrastructure/database/entities/season.entity';
import { EntryStatus, SeasonEntry } from '../../infrastructure/database/entities/season-entry.entity';
import { Account } from '../../infrastructure/database/entities/account.entity';
import { computeLiveEquity } from '../../common/live-equity';
import { publicBotIdentity } from '../../common/public-bot';

// Phase C: 模拟大赛 V1（快照净值赛 MVP：10 游戏日滚动赛季、手动报名、收益率排序、荣誉奖励、赛季中禁重置/划转/基金）
// 行情引擎注入：默认 CN 实例 + HK/US 字符串 token（与 market-data.module 工厂一致）
import { MarketDataService } from '../../core/market-data/market-data.service';

// Phase E: 赛季类型轮换表（teams 定稿顺序 biweekly→monthly→weekly：跨度变化可感知、避免连续短赛疲劳；
// 首位 biweekly 保证改造后首个新赛季仍为现口径 10 游戏日，线上无跳变）
const SEASON_TYPE_CYCLE: SeasonType[] = [SeasonType.BIWEEKLY, SeasonType.MONTHLY, SeasonType.WEEKLY];
const TYPE_DURATION_DAYS: Record<SeasonType, number> = { weekly: 5, biweekly: 10, monthly: 20 };

// Phase 13 P2: 判定"唯一约束冲突"这一种可幂等化的插入失败（仅此一类才做重查兜底，其余错误照抛不吞）
// better-sqlite3 → SQLITE_CONSTRAINT / SQLITE_CONSTRAINT_UNIQUE；postgres → 23505；mysql → ER_DUP_ENTRY(1062)
function isUniqueViolation(err: any): boolean {
    const e = (err && err.driverError) || err || {};
    const code = String(e.code || e.errno || '');
    const message = String(e.message || '');
    return /SQLITE_CONSTRAINT/i.test(code)
        || code === '23505'
        || code === 'ER_DUP_ENTRY'
        || code === '1062'
        || /UNIQUE constraint failed|duplicate key value|Duplicate entry/i.test(message);
}

@Injectable()
export class SeasonService {
    private readonly logger = new Logger(SeasonService.name);
    // Enrollment, settlement and work income must agree on when competition balances were captured.
    private settleChain: Promise<unknown> = Promise.resolve();

    withSeasonLock<T>(action: () => Promise<T>): Promise<T> {
        const result = this.settleChain.then(action);
        this.settleChain = result.then(() => undefined, () => undefined);
        return result;
    }

    constructor(
        @InjectRepository(Season) private readonly seasonRepo: Repository<Season>,
        @InjectRepository(SeasonEntry) private readonly entryRepo: Repository<SeasonEntry>,
        @InjectRepository(Account) private readonly accountRepo: Repository<Account>,
        @Inject(MarketDataService) private readonly marketData: MarketDataService,
        @Inject('MarketDataHK') private readonly marketDataHK: MarketDataService,
        @Inject('MarketDataUS') private readonly marketDataUS: MarketDataService,
    ) {}

    gameDays(): Record<string, number> {
        return {
            CN: Number((this.marketData && this.marketData.gameDay) || 0),
            HK: Number((this.marketDataHK && this.marketDataHK.gameDay) || 0),
            US: Number((this.marketDataUS && this.marketDataUS.gameDay) || 0),
        };
    }

    // G-3: 三市场最新价合并表（标的代码前缀 H*/U*/其余 天然不重叠，合并安全）。
    // 只读行情实例的公开访问器，不碰内部可变状态。
    private livePrices(): Record<string, number> {
        const prices: Record<string, number> = {};
        for (const md of [this.marketData, this.marketDataHK, this.marketDataUS]) {
            if (!md || typeof md.getTradableSymbols !== 'function')
                continue;
            for (const symbol of md.getTradableSymbols()) {
                const price = md.getLastPrice(symbol);
                if (price !== undefined)
                    prices[symbol] = price;
            }
        }
        return prices;
    }

    async ensureSeason() {
        let season = await this.seasonRepo.findOne({
            where: [{ status: SeasonStatus.ENROLLING }, { status: SeasonStatus.RUNNING }],
        });
        if (!season) {
            const settled = await this.seasonRepo.find({ where: { status: SeasonStatus.SETTLED } });
            settled.sort((a, b) => Number(b.seq) - Number(a.seq)); // fakeRepo 无 order 支持 → 服务内排序
            const seq = (settled.length ? Number(settled[0].seq) : 0) + 1;
            // Phase E: type 轮换决定 durationDays（durationDays 列保留供读侧零改动）
            const type = SEASON_TYPE_CYCLE[(seq - 1) % SEASON_TYPE_CYCLE.length];
            try {
                season = await this.seasonRepo.save(this.seasonRepo.create({
                    seq,
                    name: `第 ${seq} 赛季`,
                    status: SeasonStatus.ENROLLING,
                    anchorDay: '{}',
                    type,
                    durationDays: TYPE_DURATION_DAYS[type],
                }));
                this.logger.log(`🏆 新赛季开启: 第 ${seq} 赛季（${type}，${TYPE_DURATION_DAYS[type]} 游戏日）`);
            }
            catch (err) {
                // P2 并发：两个请求同时判定"无 enrolling/running 赛季"→ 各自算出同一 seq 并插入，
                // 后到者撞 @Unique(['seq']) 抛 DB 异常（对外 500）。唯一约束冲突即"对手已建好这一届"，
                // 重查并返回已存在的那一届（幂等：并发双方拿到同一赛季对象）。
                // 其它错误（DB 断连/锁超时/列缺失…）原样抛出，不用兜底掩盖真实故障
                if (!isUniqueViolation(err))
                    throw err;
                season = await this.seasonRepo.findOne({
                    where: [{ status: SeasonStatus.ENROLLING }, { status: SeasonStatus.RUNNING }],
                }) || await this.seasonRepo.findOne({ where: { seq } });
                if (!season)
                    throw err; // 冲突却查不到（对手已把它结算掉等极端时序）→ 保留原始错误现场
                this.logger.warn(`🏆 第 ${seq} 赛季并发创建冲突 → 复用已存在的赛季 ${season.id}`);
            }
        }
        return season;
    }

    async getCurrentSeason() {
        return this.ensureSeason();
    }

    // 报名：报名窗口（enrolling）内一键报名，三市场账户同时参赛；首个报名者触发开赛（anchorDay=当前各市场 gameDay）
    async enroll(userId: string) {
        return this.withSeasonLock(() => this.enrollInner(userId));
    }

    private async enrollInner(userId: string) {
        const season = await this.ensureSeason();
        if (season.status !== SeasonStatus.ENROLLING) {
            return { success: false, error: '当前赛季已开赛，报名已截止' };
        }
        const accounts = await this.accountRepo.find({ where: { userId } });
        const gameDays = this.gameDays();
        let created = 0;
        const entries = [];
        for (const account of accounts) {
            const mode = account.marketMode || 'CN';
            const existing = await this.entryRepo.findOne({ where: { seasonId: season.id, accountId: account.id } });
            if (existing) {
                entries.push(existing);
                continue;
            }
            const entry = await this.entryRepo.save(this.entryRepo.create({
                seasonId: season.id,
                userId,
                accountId: account.id,
                marketMode: mode,
                startEquity: Number(account.totalEquity),
                startDay: Number(account.currentDay) || gameDays[mode] || 0,
                status: EntryStatus.ACTIVE,
            }));
            entries.push(entry);
            created++;
        }
        if (entries.length === 0) {
            return { success: false, error: '账户不存在，无法报名' };
        }
        // 首个报名者触发开赛（anchorDay 定格各市场当前 gameDay）
        if (season.status === SeasonStatus.ENROLLING) {
            season.status = SeasonStatus.RUNNING;
            season.anchorDay = JSON.stringify(gameDays);
            await this.seasonRepo.save(season);
            this.logger.log(`🏆 ${season.name} 开赛（anchorDay=${season.anchorDay}，${season.durationDays} 游戏日）`);
        }
        return { success: true, season: { id: season.id, seq: season.seq, name: season.name, type: season.type, status: season.status, anchorDay: JSON.parse(season.anchorDay), durationDays: season.durationDays }, entries: entries.map((e) => e.id), created };
    }

    // 赛季中禁重置/划转/基金（MVP 一刀切：有 active 报名的用户在 RUNNING 赛季中冻结这三项）
    async isBlocked(userId: string): Promise<boolean> {
        const season = await this.seasonRepo.findOne({ where: { status: SeasonStatus.RUNNING } });
        if (!season)
            return false;
        const entries = await this.entryRepo.find({ where: { seasonId: season.id, userId, status: EntryStatus.ACTIVE } });
        return entries.length > 0;
    }

    // 实时榜单：报名快照净值口径——合成收益率 = Σ(totalEquity-startEquity) / ΣstartEquity（本金差异免疫）
    async leaderboard(seasonId: string | null, market: string = 'ALL', limit: number = 20) {
        const season = seasonId ? await this.seasonRepo.findOne({ where: { id: seasonId } }) : await this.seasonRepo.findOne({ where: { status: SeasonStatus.RUNNING } });
        if (!season)
            return [];
        const entries = await this.entryRepo.find({ where: { seasonId: season.id } });
        // G-3 修复（与排行榜同一根因）：赛季榜原先直接读 accounts.totalEquity，而该字段只在日终结算时重估，
        // 于是赛季收益率在盘中永远是 0.00%（用户反馈"赚钱了榜上看不到"）。现按最新价重估，口径见 common/live-equity.ts。
        // 顺带消掉 N+1：原先每条 entry 各查一次账户 → 现在批量取账户（含持仓）一次查询。
        const accountIds = [...new Set(entries.map((e) => e.accountId).filter(Boolean))];
        const acctById = new Map<string, any>();
        if (accountIds.length) {
            const select = { id:true, cash:true, totalEquity:true, borrowed:true, shortCollateral:true,
                positions:{id:true,symbol:true,longQty:true,shortQty:true}, user:{username:true,isBot:true} } as const;
            const relations = ['positions', 'user'];
            const batch = await this.accountRepo.find({ where: { id: In(accountIds) }, relations, select });
            for (const a of batch || [])
                acctById.set(a.id, a);
            // 补齐兜底：简化仓储（单测 fake 的 where 比较是"按值相等"，认不出 In()）批量查不到时逐条查，
            // 原实现本来就是逐条 findOne——这里的批量只是省查询，语义不能依赖它
            for (const id of accountIds) {
                if (acctById.has(id))
                    continue;
                const one = await this.accountRepo.findOne({ where: { id }, relations, select });
                if (one)
                    acctById.set(one.id, one);
            }
        }
        const prices = this.livePrices();
        const byUser = new Map();
        for (const e of entries) {
            if (market !== 'ALL' && e.marketMode !== market)
                continue;
            if (!byUser.has(e.userId)) {
                byUser.set(e.userId, { userId: e.userId, startSum: 0, equitySum: 0 });
            }
            const row = byUser.get(e.userId);
            row.startSum += Number(e.startEquity);
            const account = acctById.get(e.accountId);
            if (account?.user?.isBot === true) row.botKey = account.user.username;
            const live = account ? computeLiveEquity(account, account.positions || [], prices) : null;
            row.equitySum += live === null ? Number(account ? account.totalEquity : e.startEquity) : live;
        }
        const rows = [...byUser.values()].map((r) => ({
            userId: r.userId,
            ...(r.botKey ? publicBotIdentity(r.botKey) : {}),
            seasonReturn: r.startSum > 0 ? ((r.equitySum - r.startSum) / r.startSum) * 100 : 0,
            seasonPnl: Number((r.equitySum - r.startSum).toFixed(2)),
        })).sort((a, b) => b.seasonReturn - a.seasonReturn).slice(0, Math.min(Math.max(Number(limit) || 20, 1), 100));
        return rows;
    }

    // 我的赛季信息（报名状态 + 实时收益）
    async myStatus(userId: string) {
        const season = await this.ensureSeason();
        const entries = await this.entryRepo.find({ where: { seasonId: season.id, userId } });
        const gameDays = this.gameDays();
        const anchor = JSON.parse(season.anchorDay || '{}');
        const daysLeft = season.status === SeasonStatus.RUNNING
            ? Math.max(0, Number(season.durationDays) - Math.max(0, gameDays.CN - (anchor.CN || 0), gameDays.HK - (anchor.HK || 0), gameDays.US - (anchor.US || 0)))
            : null;
        let myReturn = null;
        let myRank = null;
        if (entries.length > 0) {
            const board = await this.leaderboard(season.id, 'ALL', 100);
            myRank = board.findIndex((r) => r.userId === userId);
            const mine = board[myRank];
            if (mine)
                myReturn = Number(mine.seasonReturn.toFixed(2));
            myRank = myRank >= 0 ? myRank + 1 : null;
        }
        return {
            season: { id: season.id, seq: season.seq, name: season.name, type: season.type, status: season.status, anchorDay: anchor, durationDays: season.durationDays, daysLeft },
            enrolled: entries.length > 0,
            myReturn,
            myRank,
        };
    }

    // 结算：active 报名固化 finalEquity/finalReturn/排名；前三 seasonPoints +300/200/100；幂等（RUNNING 才执行，串行锁防并发）
    // Phase 13 P1: 发奖幂等改由持久化标记 entry.rewarded 承担（串行锁只覆盖进程内并发，覆盖不了中断重放），重放安全依据见 settleSeasonInner 内注释
    // Phase E: 奖励改记 seasonPoints（荣誉积分独立列）——tierScore 由 computeTier 每日覆盖为段位分，
    // 双语义冲突见 phaseE 方案 01；积分按用户计一次，账户层三市场同额累加仅为 V1 记账语义兼容
    rewardFor(rank: number) {
        if (rank === 1)
            return { medal: 'gold', points: 300 };
        if (rank === 2)
            return { medal: 'silver', points: 200 };
        if (rank === 3)
            return { medal: 'bronze', points: 100 };
        return null; // 前三开外无奖励（archive/points 共用查表，防常量漂移）
    }

    async settleSeason() {
        return this.withSeasonLock(() => this.settleSeasonInner());
    }

    async settleSeasonInner() {
        const season = await this.seasonRepo.findOne({ where: { status: SeasonStatus.RUNNING } });
        if (!season)
            return { success: false, error: '无进行中的赛季' };
        const entries = await this.entryRepo.find({ where: { seasonId: season.id, status: EntryStatus.ACTIVE } });
        const byUser = new Map();
        for (const e of entries) {
            const account = await this.accountRepo.findOne({ where: { id: e.accountId } });
            e.finalEquity = Number(account ? account.totalEquity : e.startEquity);
            e.finalReturn = Number(e.startEquity) > 0 ? (Number(e.finalEquity) - Number(e.startEquity)) / Number(e.startEquity) : 0;
            e.status = EntryStatus.SETTLED;
            if (!byUser.has(e.userId)) {
                byUser.set(e.userId, { userId: e.userId, startSum: 0, equitySum: 0 });
            }
            const row = byUser.get(e.userId);
            row.startSum += Number(e.startEquity);
            row.equitySum += Number(e.finalEquity);
        }
        const ranking = [...byUser.values()]
            .map((r) => ({ userId: r.userId, ret: r.startSum > 0 ? (r.equitySum - r.startSum) / r.startSum : 0 }))
            .sort((a, b) => b.ret - a.ret);
        // P1 结算幂等（重放安全）：settleChain 只防进程内并发重入，不防"中断后重放"——旧实现把发奖放在
        // "读 RUNNING 赛季"之后、"落 season.status=SETTLED"之前，中途抛错/进程重启会再次读到 RUNNING 并重复发分。
        // 依据：entry.rewarded 与 finalRank/finalEquity 在同一次 save 落库，标记即"本届该用户已发分"的持久凭据，
        // 重放时命中已标记 → 跳过发分（不重复）；未标记的 entry 照常发分（不丢发）。
        // 这里整届读取全部 entries（而非仅 active）是为了覆盖"上一轮只落库了一部分 entry（status=settled, rewarded=true），
        // 其余仍是 active"的半成品状态：只看 active 会把已发分的用户当新人再发一次。
        const seasonEntries = await this.entryRepo.find({ where: { seasonId: season.id } });
        const rewardedUsers = new Set(seasonEntries.filter((e) => e.rewarded).map((e) => e.userId));
        for (const e of entries) {
            const row = ranking.find((r) => r.userId === e.userId);
            e.finalRank = row ? ranking.indexOf(row) + 1 : null;
            // 前三 seasonPoints 奖励（荣誉体系，不印钱；与 V1 一致：该用户全部市场账户同额累加，用户级每届只发一次）
            if (e.finalRank !== null && e.finalRank <= 3) {
                if (!rewardedUsers.has(e.userId)) {
                    const reward = this.rewardFor(e.finalRank);
                    const accounts = await this.accountRepo.find({ where: { userId: e.userId } });
                    for (const account of accounts) {
                        account.seasonPoints = Number(account.seasonPoints || 0) + reward.points;
                        await this.accountRepo.save(account);
                    }
                    rewardedUsers.add(e.userId); // 同用户其余市场 entry（同一循环后续命中）不再二次发分
                }
                e.rewarded = true; // 幂等标记：与 finalRank 同一次 save 落库，重放时上一分支不再进入
            }
            // 同一实体一次 save：status/finalEquity/finalReturn/finalRank/rewarded 一起落库（无中间半状态）
            await this.entryRepo.save(e);
        }
        season.status = SeasonStatus.SETTLED;
        season.endedAt = new Date();
        season.settledAt = new Date();
        await this.seasonRepo.save(season);
        this.logger.log(`🏆 ${season.name} 结算完成：${ranking.length} 名选手，冠军 ${ranking[0] ? ranking[0].userId : '无'}（${ranking[0] ? (ranking[0].ret * 100).toFixed(2) : 0}%）`);
        return { success: true, season: { seq: season.seq, name: season.name }, top3: ranking.slice(0, 3).map((r) => ({ userId: r.userId, ret: Number((r.ret * 100).toFixed(2)) })) };
    }

    // 调度检查：任一市场 gameDay 跑满时长 → 结算 + 自动开新赛季
    async maybeSettleByClock() {
        const season = await this.seasonRepo.findOne({ where: { status: SeasonStatus.RUNNING } });
        if (!season)
            return null;
        const gameDays = this.gameDays();
        const anchor = JSON.parse(season.anchorDay || '{}');
        const elapsed = Math.max(0, gameDays.CN - (anchor.CN || 0), gameDays.HK - (anchor.HK || 0), gameDays.US - (anchor.US || 0));
        if (elapsed >= Number(season.durationDays)) {
            const result = await this.settleSeason();
            await this.ensureSeason();
            return result;
        }
        return null;
    }

    async history() {
        const settled = await this.seasonRepo.find({ where: { status: SeasonStatus.SETTLED }, order: { seq: 'DESC' }, take: 5 });
        const out = [];
        for (const s of settled) {
            const entries = await this.entryRepo.find({ where: { seasonId: s.id, status: EntryStatus.SETTLED } });
            const champs = entries.filter((e) => e.finalRank === 1).map((e) => ({ userId: e.userId, finalReturn: Number(e.finalReturn) * 100, finalRank: e.finalRank }));
            // as const 仅为满足 Map 构造泛型的元组推断（纯类型层，运行时无差异）
            const uniq = [...new Map(champs.map((c) => [c.userId, c] as const)).values()];
            out.push({ seq: s.seq, name: s.name, type: s.type, settledAt: s.settledAt, champions: uniq });
        }
        return out;
    }

    // Phase E V2: 赛程日历——DB 当前赛季（enrolling/running）+ 合成未来届（不落库）。
    // 时间语义：快档下游戏日与真实日历解耦，startDay 为相对今日的偏移（估算值，文档已注明）。
    // 注意：fakeRepo 无 order 支持 → 服务内显式按 seq 排序，勿依赖仓库层排序。
    async schedule(count: number = 6) {
        const gameDays = this.gameDays();
        const current = await this.seasonRepo.findOne({
            where: [{ status: SeasonStatus.ENROLLING }, { status: SeasonStatus.RUNNING }],
        });
        const out = [];
        let seq = 1;
        let nextStart = 0; // 下届 startDay（相对 today）
        if (current) {
            seq = Number(current.seq);
            const anchor = JSON.parse(current.anchorDay || '{}');
            const duration = Number(current.durationDays);
            const elapsed = current.status === SeasonStatus.RUNNING
                ? Math.max(0, Number(gameDays.CN) - Number(anchor.CN || 0), Number(gameDays.HK) - Number(anchor.HK || 0), Number(gameDays.US) - Number(anchor.US || 0))
                : 0;
            out.push({
                seq, name: current.name, type: current.type, status: current.status,
                startDay: 0, durationDays: duration,
                daysLeft: current.status === 'running' ? Math.max(0, duration - elapsed) : null,
                anchorDay: current.status === 'running' ? anchor : null,
            });
            nextStart = Math.max(0, duration - elapsed);
        }
        else {
            const settled = await this.seasonRepo.find({ order: { seq: 'DESC' }, take: 1 });
            seq = settled.length ? Number(settled[0].seq) : 0;
        }
        const want = Math.max(0, Math.min(Number.isFinite(Number(count)) && Number(count) > 0 ? Number(count) : 6, 100) - out.length);
        for (let i = 0; i < want; i++) {
            seq += 1;
            const type = SEASON_TYPE_CYCLE[(seq - 1) % SEASON_TYPE_CYCLE.length];
            out.push({ seq, name: `第 ${seq} 赛季`, type, status: 'upcoming', startDay: nextStart, durationDays: TYPE_DURATION_DAYS[type], daysLeft: null });
            nextStart += TYPE_DURATION_DAYS[type];
        }
        return { today: gameDays, seasons: out };
    }

    // Phase E V2: 战绩档案——最小口径两点曲线（报名起点+结算终点；season_entries 无逐日净值、
    // daily_snapshots 无 accountId 无法归属账户，逐日曲线裁到 V3）；档案用结算时固化值，不回溯账户现值
    async archive(seasonId: string, userId: string) {
        const season = await this.seasonRepo.findOne({ where: { id: seasonId } });
        if (!season || season.status !== SeasonStatus.SETTLED) {
            return { success: false, error: '赛季不存在或未结算' };
        }
        const entries = await this.entryRepo.find({ where: { seasonId: season.id, status: EntryStatus.SETTLED } });
        const byUser = new Map();
        for (const e of entries) {
            const row = byUser.get(e.userId) || { userId: e.userId, startSum: 0, equitySum: 0, bestRank: null };
            row.startSum += Number(e.startEquity);
            row.equitySum += Number(e.finalEquity);
            if (e.finalRank !== null && e.finalRank !== undefined && (row.bestRank === null || Number(e.finalRank) < Number(row.bestRank)))
                row.bestRank = Number(e.finalRank);
            byUser.set(e.userId, row);
        }
        const rows = [...byUser.values()]
            .map((r) => ({ userId: r.userId, startSum: r.startSum, equitySum: r.equitySum, ret: r.startSum > 0 ? (r.equitySum - r.startSum) / r.startSum : 0, bestRank: r.bestRank }))
            .sort((a, b) => b.ret - a.ret);
        const championRow = rows.length ? rows[0] : null;
        const champion = championRow ? { userId: championRow.userId, ret: Number((championRow.ret * 100).toFixed(2)) } : null;
        const toCurve = (row) => [
            { point: '报名', equity: Number(row.startSum.toFixed(2)) },
            { point: '结算', equity: Number(row.equitySum.toFixed(2)) },
        ];
        const championEntries = championRow ? entries.filter((e) => e.userId === championRow.userId).map((e) => ({ marketMode: e.marketMode, startEquity: Number(e.startEquity), finalEquity: Number(e.finalEquity), ret: Number((e.finalReturn || 0) * 100).toFixed(2) })) : null;
        let mine = null;
        const myRow = rows.find((r) => r.userId === userId);
        if (myRow) {
            const rank = rows.indexOf(myRow) + 1;
            const reward = this.rewardFor(rank);
            const myEntries = entries.filter((e) => e.userId === userId).map((e) => ({ marketMode: e.marketMode, startEquity: Number(e.startEquity), finalEquity: Number(e.finalEquity), ret: Number((e.finalReturn || 0) * 100).toFixed(2) }));
            mine = {
                rank,
                ret: Number((myRow.ret * 100).toFixed(2)),
                medal: reward ? reward.medal : null,
                points: reward ? reward.points : 0,
                curve: toCurve(myRow),
                entries: myEntries,
            };
        }
        return {
            success: true,
            season: { seq: season.seq, name: season.name, type: season.type, settledAt: season.settledAt, entriesCount: entries.length, champion },
            mine,
            championCurve: championRow ? { userId: championRow.userId, entries: championEntries, curve: toCurve(championRow) } : null,
        };
    }

    // Phase E V2: 赛季积分榜——用户级口径取 max(各账户 seasonPoints)（V1 结算对三市场账户同额累加，
    // sum 会把单场胜利计 ×3 失真）；consecutiveWins 由已结算 entries 推导（从最近一届往回数连续冠军）
    async points(limit: number = 20) {
        const settled = await this.seasonRepo.find({ where: { status: SeasonStatus.SETTLED } });
        settled.sort((a, b) => Number(b.seq) - Number(a.seq)); // fakeRepo 无 order，服务内排序
        const users = new Set<string>();
        const entryAll: { seasonSeq: number; userId: string; finalRank: number }[] = [];
        for (const s of settled) {
            const es = await this.entryRepo.find({ where: { seasonId: s.id, status: EntryStatus.SETTLED } });
            for (const e of es) {
                users.add(e.userId);
                entryAll.push({ seasonSeq: Number(s.seq), userId: e.userId, finalRank: e.finalRank });
            }
        }
        const pointsByUser = new Map();
        for (const u of users) {
            // 逐用户查询（fake 天然支持等值 where，避免 In 兼容面扩散）
            const accounts = await this.accountRepo.find({ where: { userId: u } });
            pointsByUser.set(u, accounts.reduce((m, a) => Math.max(m, Number(a.seasonPoints || 0)), 0));
        }
        // consecutiveWins：按赛季 seq 降序推每个用户从最近一届往回数连续冠军届数，遇非冠军即断
        const bySeason = new Map();
        for (const e of entryAll) {
            const arr = bySeason.get(e.seasonSeq) || [];
            arr.push(e);
            bySeason.set(e.seasonSeq, arr);
        }
        const winsByUser = new Map();
        for (const u of users) {
            let wins = 0;
            for (const s of settled) { // settled 已按 seq 降序
                const es = bySeason.get(Number(s.seq)) || [];
                const mine = es.find((e) => e.userId === u);
                if (!mine)
                    continue; // 未参赛的届跳过（不打断连续夺冠）
                if (Number(mine.finalRank) === 1)
                    wins += 1;
                else
                    break;
            }
            winsByUser.set(u, wins);
        }
        const rows = [...users]
            .map((u) => ({ userId: u, points: pointsByUser.get(u) || 0, consecutiveWins: winsByUser.get(u) || 0 }))
            .sort((a, b) => b.points - a.points || b.consecutiveWins - a.consecutiveWins);
        return rows.slice(0, Math.min(Math.max(Number(limit) || 20, 1), 100)).map((r, i) => ({ rank: i + 1, ...r }));
    }
}
