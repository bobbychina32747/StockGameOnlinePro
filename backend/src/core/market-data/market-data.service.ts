import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Stock } from '../../infrastructure/database/entities/stock.entity';
import { Kline } from '../../infrastructure/database/entities/kline.entity';
// Phase A: 分红事件落库（除权/发息持久化，防重启丢失）
import { DividendEvent } from '../../infrastructure/database/entities/dividend-event.entity';
import * as constants_1 from '../../common/constants';
import { TradingEngineService } from '../trading-engine/trading-engine.service';
import * as market_math_1 from './market-math';
// Phase B: 涨跌停统一区间函数（与撮合引擎/委托价校验共用）
import * as market_utils_1 from '../../common/market-utils';
import * as market_maker_1 from './market-maker';
import * as fundamentals_1 from './fundamentals';
import * as ai_opponents_1 from './ai-opponents';
import { type CalendarMarket, gameTradingTime, tradingMinutesFor, realTradingTime, exchangeTime, exchangeParts, exchangeSessions, completedTradingDates, realMarketClock, isExchangeTradingDate } from '../../common/data/trading-calendar';
import { calibratedShock, heavyTail, unifiedInstruments, intrabarRange } from '../../common/unified-market';
import { HISTORY_CACHE_LIMITS, restoreHistoryCache, persistCandleBatches } from './history-cache';
import { aiEntryScore, aiPolicyDirection, aiPortfolioRisk } from './ai-risk-policy';
import { aiPortfolio, type AiHolding } from './ai-portfolio';
import { dailyFactorDrift, dailyValueDrift } from './price-drift';
import { MarketRuntimeStore, encodeAiLedger, decodeAiLedger } from './runtime-state';
import { calibratedVolume, modeledFloatShares, eventVolumeIncrement } from '../../common/volume-model';
import { fiveMinuteHistory } from './candle-aggregation';
import { archiveCalendar, type ArchiveJoin } from './archive-calendar';
import { issueRumor, resolveRumor, type RumorArchive, type RumorBulletin } from './rumor-news';

// R5-⑧ 做市商库存风控阈值（每个做市商 / 每只标的的净库存上下限，单位：股）：
// 取 ±60,000 股 ≈ 单次报价量的几十倍（MM_PARAMS.quoteSize=800；任务书原按 500 股估的"百倍量级"，
// 实际报价量已调为 800，故本值为约 75 倍）——足以覆盖连续多轮报价撤换的正常做市吞吐，
// 又能防止报价被单向吃穿时库存无界累积（原实现只记股数、无上下限：
// 单边行情下做市商会退化成"无限吸货 / 无限供货"的对手盘）。
// 注：这是库存风控（触边只收窄报价边），不是价格干预——mmQuote 的定价/价差/库存偏斜一律不动。
const MM_INVENTORY_LIMIT = 60000;

// ─── G-3 修复：虚拟成交回调的"跨市场错投" ───────────────────────────────────
// 症状（线上日志高频刷屏）：
//   `AI 限价单成交但挂单记录缺失（账本已入账）` / `AI 限价卖单成交但无对应持仓`
// 根因：**三个市场共用一个撮合引擎**，而每个 MarketDataService 实例各自持有一份 AI 账本与做市商，
//   三份名册的 agent id 完全相同（AI1…AI10）。原实现每个实例各注册一次 `setVirtualFillHook`，
//   后注册者覆盖先注册者 → 哪个实例抢到钩子，就把**所有市场**的成交都记到自己的账本里：
//   港股 AI9 的卖单成交被记到 A 股 AI9 的账本上 → 挂单记录找不到（正常）且持仓也不存在（正常），
//   于是刷屏，同时做市商库存也被记到错误市场的做市商头上（真实账目被污染）。
// 修复：钩子只注册一次，且**按成交标的所属市场路由**到对应实例（symbolMarket：H*=HK / U*=US / 其余 CN）。
const marketDataInstances = new Map<string, any>();
const virtualHookOwner = new WeakMap<object, any>();

function dispatchVirtualFill(f: any) {
    if (!f)
        return;
    const market = market_utils_1.symbolMarket(f.symbol);
    // 只投给"成交标的所属市场"的实例：宁可漏更新也不能错投（错投 = 别的市场的账本被凭空改写）。
    // 单实例场景（单测/单市场部署）回退到唯一实例，保持既有行为。
    const target = marketDataInstances.get(market)
        || (marketDataInstances.size === 1 ? marketDataInstances.values().next().value : null);
    if (!target)
        return;
    try {
        target.onVirtualFill(f);
    }
    catch (e) {
        // 回调异常绝不能冒泡回撮合（否则一笔成交能把整个 tick 打断）
        target.logger?.warn?.('虚拟成交回调异常: ' + (e && e.message ? e.message : e));
    }
}

// 单市场状态快照（getState 返回值）；后三个可选字段由 MarketService 聚合三市场状态时附加
export interface MarketStateSnapshot {
    news?: Array<{ title: string; description: string; type: string; [key: string]: any }>;
    gameDay: number;
    tickCount: number;
    marketRegime: string;
    factors: Record<string, number>;
    hotTopics: any[];
    macroHistory: any[];
    industryCycles: Record<string, string>;
    fxRates: { CN: number; HK: number; US: number };
    isTradingTime: boolean;
    isPostCloseTrading: boolean;
    tickIntervalMs?: number;
    offHoursTrading?: boolean;
    // G-4: tick 健康度（当前阶段 / 是否卡住 / 自愈次数），由 MarketService 聚合时附加
    // G-5: 扩充可观测字段（上次耗时 / 各阶段耗时 / 慢阶段计数 / 心跳基准）
    tickHealth?: {
        stage: string;
        processing: boolean;
        sinceMs: number;
        hungRecoveries: number;
        completedTicks?: number;
        lastTickMs?: number;
        lastTickAt?: string | null;
        slowStageCount?: number;
        stageTimings?: Record<string, number>;
        tickIntervalMs?: number;
    };
    markets?: any;
}

@Injectable()
export class MarketDataService {
    // ─── 依赖（构造函数注入） ───
    private readonly stockRepo: Repository<Stock>;
    private readonly klineRepo: Repository<Kline>;
    private readonly dividendEventRepo: Repository<DividendEvent>;
    private readonly engine: TradingEngineService;
    private readonly market: CalendarMarket;
    private readonly logger: Logger;
    // ─── 行情状态 ───
    private stocks: Map<string, any>;
    private marketRegime: string;
    private tickCount: number;
    // 财报事件（真实化：按财报季生成并影响股价）
    private reports: Map<string, any>;
    // ─── 玩法引擎：热点题材 / IPO / 黑天鹅 / 分红 ───
    private hotTopics: any[];
    private hotDay: number;
    private ipoQueue: any[];
    private nextIpoDay: number;
    // P1 复权：累计前复权因子与分红事件序列（历史价格 × 因子 = 前复权价）
    private adjFactors: Map<string, any>;
    // Phase C: 指数除数（首次 getIndices 时初始化，保持点位连续）
    private indexDivisors: Record<string, number>;
    private dayEvents: any;
    private dividends: Map<string, any[]>;
    // gameDay 为对外可读字段（fund/season/market 服务与前端状态快照都会读它）；
    // 其余字段保持 private —— 重构前它们没有可见性修饰（等价于 public），这里是收紧后的显式契约
    gameDay: number;
    private factors: Record<string, number>;
    private isRunning: boolean;
    // 经济泡沫机制：破灭中的行业 + 破灭事件广播队列
    private burstingIndustries: Set<string>;
    private burstEvents: any[];
    private industryBubbleMap: Record<string, number>;
    private burstLastDay = new Map<string, number>();
    // AI 对手盘：机构/游资/散户市场参与者（每服务器独立，完全本地：规则策略 + 本地随机森林，零 API）
    // P4 具名对手盘 + 策略 + 绩效记账（净值/胜率/段位）
    private aiLedger: any[];
    private aiAgents: any[];
    private aiAdaptiveEnabled: boolean;
    private aiVolBucket: string;
    private runtimeStore: MarketRuntimeStore | null = null;
    private lastRuntimeSave = 0;
    private resumeCounter: number | null = null;
    // P4 订单流信号：机构/游资大单净流入（股数，逐日清零）
    private bigOrderFlow: Map<string, number>;
    private intervalHandle: any;
    // 性能优化：股票池配置缓存（消除每 tick 的 find O(n)）
    private poolBySymbol: Map<string, any>;
    // P2 做市商：每市场 2 个，双边报价 + 库存管理（mmQuote 定价，虚拟挂单进真实盘口）
    private marketMakers: { id: string; inventory: Map<string, number> }[];
    // P0-3: 虚拟成交回调注册标志（统一钩子：做市商 + AI 限价单共用，原先只注册做市商回调）
    private virtualHookRegistered: boolean;
    // P3 基本面：行业景气周期（四阶段马尔可夫）、新闻持久影响档案、宏观数据日历
    private industryCycles: Map<string, string>;
    private newsImpacts: any[];
    private rumors: RumorArchive = { pending: null, history: [] };
    private publishedRumors: RumorBulletin[] = [];
    private rumorToPublish: RumorBulletin | null = null;
    private savingRumor: Promise<void> | null = null;
    private macroEvents: any[];
    private macroHistory: any[];
    constructor(
        @InjectRepository(Stock) stockRepo: Repository<Stock>,
        @InjectRepository(Kline) klineRepo: Repository<Kline>,
        @InjectRepository(DividendEvent) dividendEventRepo: Repository<DividendEvent>,
        @Optional() engine: TradingEngineService,
        // market：CN 实例由 Nest 类 provider 构造、HK/US 由 module 工厂显式传参。
        // 反编译版签名的 design:paramtypes 只有 4 项（第 5 参 Nest 不解析 → 用默认值 'CN'）；
        // 真装饰器会为这个无标注参数补一项 Object/String 元数据，Nest 会当作令牌去解析并启动失败，
        // 故必须标 @Optional()：解析不到时注入 undefined → 默认值 'CN' 生效，与重构前行为一致。
        @Optional() market: CalendarMarket = 'CN',
    ) {
        this.stockRepo = stockRepo;
        this.market = market; // 三服务器：CN/HK/US 独立实例
        this.klineRepo = klineRepo;
        this.dividendEventRepo = dividendEventRepo;
        this.engine = engine;
        this.logger = new Logger(MarketDataService.name);
        this.stocks = new Map<string, any>();
        this.marketRegime = 'sideways';
        this.tickCount = 0;
        // 财报事件（真实化：按财报季生成并影响股价）
        this.reports = new Map<string, any[]>();
        // ─── 玩法引擎：热点题材 / IPO / 黑天鹅 / 分红 ───
        this.hotTopics = [];
        this.hotDay = -1;
        // IPO 池仅 A 股服务器使用（三服务器共用会重复上市同一新股 → UNIQUE 冲突）
        this.ipoQueue = this.market === 'CN' ? [...constants_1.IPO_POOL] : [];
        this.nextIpoDay = 30;
        // P1 复权：累计前复权因子与分红事件序列（历史价格 × 因子 = 前复权价）
        this.adjFactors = new Map<string, { factor: number, series: { day: number, factor: number }[] }>();
        // Phase C: 指数除数（首次 getIndices 时初始化，保持点位连续）
        this.indexDivisors = {};
        this.dayEvents = null;
        this.dividends = new Map<string, any[]>();
        this.gameDay = 0;
        this.factors = {} as Record<string, number>;
        this.isRunning = false;
        // 经济泡沫机制：破灭中的行业 + 破灭事件广播队列
        this.burstingIndustries = new Set();
        this.burstEvents = [];
        this.industryBubbleMap = {};
        // AI 对手盘：机构/游资/散户市场参与者（每服务器独立，完全本地：规则策略 + 本地随机森林，零 API）
        // P4 具名对手盘 + 策略 + 绩效记账（净值/胜率/段位）
        this.aiLedger = [];
        this.aiAgents = ai_opponents_1.AI_OPPONENT_DEFS.map((d) => ({ ...d }));
        for (const def of ai_opponents_1.AI_OPPONENT_DEFS) {
            this.aiLedger.push({
                cash: def.cash, initialCash: def.cash,
                positions: new Map<string, { qty: number, cost: number }>(),
                restingValue: 0, trades: 0, wins: 0, losses: 0, realizedPnl: 0,
                fills: 0,
                // P0-3: AI 限价挂单账本（orderId 追踪 + 冻结依据：活跃挂单剩余量/占用现金）
                restingOrders: [], restingSeq: 0,
                equityHistory: [],
                // Phase F 在线自适应状态（全内存，冷启原子复位为默认值；团队 C2/C10）
                params: ai_opponents_1.defaultAiParams(),
                perfMarks: [],
                treeHit: new Array(ai_opponents_1.RF_TREES.length).fill(0),
                treeMiss: new Array(ai_opponents_1.RF_TREES.length).fill(0),
                treeWeights: null,
            });
        }
        // Phase F 应急开关（团队 C5）：AI_ADAPTIVE_ENABLED=false → 参数回默认 + 系数全 1 + 树权重 null
        this.aiAdaptiveEnabled = String((typeof process !== 'undefined' && process.env ? process.env.AI_ADAPTIVE_ENABLED : '') || 'true') !== 'false';
        // Phase F: 最近一次 tick 聚合出的波动档（对外可见面用，团队 C1 要求暴露 volBucket）
        this.aiVolBucket = 'normal';
        // P4 订单流信号：机构/游资大单净流入（股数，逐日清零）
        this.bigOrderFlow = new Map<string, number>();
        this.intervalHandle = null;
        // 性能优化：股票池配置缓存（消除每 tick 的 find O(n)）
        this.poolBySymbol = new Map<string, any>();
        // P2 做市商：每市场 2 个，双边报价 + 库存管理（mmQuote 定价，虚拟挂单进真实盘口）
        this.marketMakers = [
            { id: 'MM1', inventory: new Map<string, number>() },
            { id: 'MM2', inventory: new Map<string, number>() },
        ];
        this.virtualHookRegistered = false;
        // P3 基本面：行业景气周期（四阶段马尔可夫）、新闻持久影响档案、宏观数据日历
        this.industryCycles = new Map<string, string>();
        this.newsImpacts = [];
        this.macroEvents = [];
        this.macroHistory = [];
    }
    async init(options: { calendarNow?: Date } = {}) {
        for (const f of constants_1.FACTOR_NAMES) {
            this.factors[f] = -0.02 + Math.random() * 0.04;
        }
        // Phase A: 加载未执行除权的分红事件（重启恢复 exDay 队列，防止丢除权/发息）
        try {
            if (this.dividendEventRepo) {
                const pending = await this.dividendEventRepo.find({ where: { applied: false } });
                for (const e of pending) {
                    const list = this.dividends.get(e.symbol) || [];
                    list.push({ id: e.id, perShare: Number(e.perShare), announceDay: Number(e.announceDay), exDay: Number(e.exDay), applied: !!e.applied });
                    this.dividends.set(e.symbol, list);
                }
                if (pending.length > 0)
                    this.logger.log('💧 已恢复 ' + pending.length + ' 条待除权分红事件');
            }
        }
        catch (e) {
            this.logger.warn('分红事件加载跳过: ' + (e && e.message ? e.message : e));
        }
        // 迁移：旧库补 industry/code/listDate/description 列（SQLite ALTER，幂等）
        const migrateCols = [
            ['market', 'varchar DEFAULT "CN"'],
            ['industry', 'varchar DEFAULT "综合"'],
            ['code', 'varchar DEFAULT ""'],
            ['listDate', 'varchar DEFAULT ""'],
            ['description', 'text DEFAULT ""'],
        ];
        for (const [col, def] of migrateCols) {
            try {
                await this.stockRepo.query(`ALTER TABLE stocks ADD COLUMN ${col} ${def}`);
            }
            catch (e) {
                // 列已存在时忽略
            }
        }
        // B1 多市场：统一池（init 按本服务器市场过滤）
        const ALL_POOL = [...constants_1.STOCK_POOL, ...constants_1.HK_POOL, ...constants_1.US_POOL];
        const POOL_FOR_THIS = this.market === 'HK' ? constants_1.HK_POOL : this.market === 'US' ? constants_1.US_POOL : ALL_POOL.filter((c) => !(c as any).market || (c as any).market === 'CN');
        // 迁移：按股票池补齐已存在股票的行业与 lore 字段
        try {
            for (const cfg of POOL_FOR_THIS) {
                await this.stockRepo.query(`UPDATE stocks SET market='${(((cfg as any).market || 'CN'))}', industry='${cfg.industry}', code='${cfg.code}', listDate='${cfg.listDate}', description='${(cfg.description || '').replace(/'/g, "''")}' WHERE symbol='${cfg.symbol}'`);
            }
        }
        catch (e) {
            // 表尚未就绪时忽略
        }
        let dbStocks = await this.stockRepo.find(); // 全部（含 inactive，避免重复创建 UNIQUE）
        // 迁移：只停用不在任何市场池的遗留股票（三服务器共用全池判断，避免互相误停）
        const ALL_SYMBOLS = new Set([...constants_1.STOCK_POOL, ...constants_1.HK_POOL, ...constants_1.US_POOL, ...constants_1.IPO_POOL].map((c) => c.symbol));
        for (const s of dbStocks) {
            if (!ALL_SYMBOLS.has(s.symbol)) {
                if (s.isActive) {
                    s.isActive = false;
                    await this.stockRepo.save(s);
                }
            }
            else if (!s.isActive) {
                // 池内 inactive（历史误停遗留）→ 重新激活
                s.isActive = true;
                await this.stockRepo.save(s);
            }
        }
        const poolSymbols = new Set(POOL_FOR_THIS.map((c) => c.symbol));
        dbStocks = dbStocks.filter((s) => poolSymbols.has(s.symbol));
        // 增量补齐：按 symbol 缺失创建（兼容旧库升级）
        const existingSymbols = new Set(dbStocks.map((s) => s.symbol));
        for (const cfg of POOL_FOR_THIS) {
            if (existingSymbols.has(cfg.symbol)) continue;
            const stock = this.stockRepo.create({
                symbol: cfg.symbol,
                name: cfg.name,
                initialPrice: cfg.initialPrice,
                mu: cfg.mu,
                sigma: cfg.sigma,
                theta: cfg.theta,
            });
            // 直接赋值（避免 create 对实例属性的过滤问题）
            stock.market = (((cfg as any).market || 'CN'));
            stock.industry = cfg.industry;
            stock.code = cfg.code;
            stock.listDate = cfg.listDate;
            stock.description = cfg.description || '';
            await this.stockRepo.save(stock);
            dbStocks.push(stock);
        }
        for (const cfg of POOL_FOR_THIS) {
            this.poolBySymbol.set(cfg.symbol, cfg);
        }
        // 加载已上市的 IPO 股票（DB 已有 → 仅内存，防重复创建 UNIQUE；独立查询不依赖已过滤的 dbStocks）
        // FIX(IPO重复): 已上市 IPO 仅 A 股服务器加载，避免 HK/US 实例重复持有（前端出现多个相同股票 + K线3倍落库）
        if (this.market === 'CN') {
            const ipoDbRows = await this.stockRepo.find({ where: { isActive: true } });
            for (const cfg of constants_1.IPO_POOL) {
                if (this.stocks.has(cfg.symbol))
                    continue;
                const dbRow = ipoDbRows.find((x) => x.symbol === cfg.symbol);
                if (!dbRow || !dbRow.isActive)
                    continue;
                const ipoPrice = Number(dbRow.initialPrice) || Number(cfg.initialPrice);
                this.poolBySymbol.set(cfg.symbol, cfg);
                const ipoBaseVol = Math.max(8000, Math.floor(ipoPrice * 120));
                this.stocks.set(cfg.symbol, {
                    symbol: cfg.symbol, name: cfg.name, industry: cfg.industry,
                    code: cfg.code || '', listDate: cfg.listDate || '', description: cfg.description || '',
                    price: ipoPrice, intrinsic: ipoPrice, volatility: Number(cfg.sigma) * 0.5, lastReturn: 0,
                    prevClose: ipoPrice, lastVolume: ipoBaseVol, avgVolume: ipoBaseVol, baseVolume: ipoBaseVol, prevVolume: ipoBaseVol,
                    dayOpen: ipoPrice, dayHigh: ipoPrice, dayLow: ipoPrice, dayVolume: 0, minuteCounter: 0,
                    kline1min: [], kline5min: [], klineDaily: [], current1min: null, current5min: null, currentDaily: null,
                    trendCounter: 0, trendDirection: 0, trendAccumulated: 0, isTrending: false,
                    // P3 基本面：财报状态（营收增速/净利率/ROE/一致预期）+ 披露日历 + 财报后漂移
                    fund: fundamentals_1.initFundamentals(),
                    nextReportDay: 5 + Math.floor(Math.random() * 30),
                    pead: null,
                });
                this.logger.log('📌 已加载已上市 IPO: ' + cfg.name);
            }
        }
        for (const s of dbStocks) {
            const price = Number(s.initialPrice);
            // 根据初始价格动态计算基准成交量（价格越高流动性越好）
            const baseVol = Math.max(8000, Math.floor(price * 120));
            this.stocks.set(s.symbol, {
                symbol: s.symbol,
                name: s.name,
                market: s.market || 'CN',
                industry: s.industry || '综合',
                code: s.code || '',
                listDate: s.listDate || '',
                description: s.description || '',
                price,
                intrinsic: Number(s.mu) > 0 ? Number(s.mu) : price,
                prevTickPrice: price,
                volatility: Number(s.sigma) * 0.5,
                lastReturn: 0,
                prevClose: price,
                lastVolume: baseVol,
                avgVolume: baseVol,
                baseVolume: baseVol,
                prevVolume: baseVol,
                dayOpen: price,
                dayHigh: price,
                dayLow: price,
                dayVolume: 0,
                minuteCounter: 0,
                kline1min: [],
                kline5min: [],
                klineDaily: [],
                current1min: null,
                current5min: null,
                currentDaily: null,
                trendCounter: 0,
                trendDirection: 0,
                trendAccumulated: 0,
                isTrending: false,
                // P3 基本面：财报状态 + 披露日历 + 财报后漂移；行业景气周期注册
                fund: fundamentals_1.initFundamentals(),
                nextReportDay: 5 + Math.floor(Math.random() * 30),
                pead: null,
            });
            if (!this.industryCycles.has(s.industry || '综合')) {
                this.industryCycles.set(s.industry || '综合', fundamentals_1.randomCyclePhase());
            }
        }
        // P3 宏观数据日历：按各事件 offset 排布首个披露日
        for (const def of fundamentals_1.MACRO_EVENT_DEFS) {
            this.macroEvents.push({ ...def, dueDay: def.offset + Math.floor(Math.random() * 5) });
        }
        // S1 历史持久化：若 klines 表已有历史则恢复，否则生成 30 天初始历史并落库
        // Restore the bounded cache with original timestamps for settlement and snapshots.
        // 三服务器：仅加载本市场的 K 线（原实现全表加载×3，277MB 库会产生数 GB 级瞬时内存峰值）
        const ownSymbols = [...this.stocks.keys()];
        const historyCount = await restoreHistoryCache(this.klineRepo, ownSymbols,
            (symbol, rows) => this.restoreFromHistory(rows, symbol));
        const dbType = this.klineRepo?.manager?.connection?.options?.type;
        let savedRuntime: any = null;
        if (dbType === 'sqlite' || dbType === 'better-sqlite3') {
            this.runtimeStore = new MarketRuntimeStore(this.klineRepo.manager);
            savedRuntime = await this.runtimeStore.load(this.market);
        }
        if (savedRuntime) {
            // Restore before warm-up: generating another random past would splice
            // incompatible OHLC into the real minute path captured by the snapshot.
            this.restoreRuntimeState(savedRuntime);
        } else if (historyCount > 0) {
            // 恢复的天数不足 30 天则补生成，完成后持久化运行窗口。
            const missingDays = Math.max(0, 30 - this.gameDay);
            for (let d = 0; d < missingDays; d++) {
                for (let t = 0; t < tradingMinutesFor(this.market); t++) {
                    await this.generateTick();
                }
                await this.endOfDay(true);
            }
            this.logger.log(`[S1] 已恢复行情缓存 ${historyCount} 条, 从第 ${this.gameDay} 个交易日继续（补齐 ${missingDays} 天；完整历史留在数据库）`);
        } else {
            const dates = options.calendarNow ? completedTradingDates(this.market as any, 30, options.calendarNow) : null;
            for (let d = 0; d < 30; d++) {
                if (dates) await this.bindCalendarDate(dates[d]);
                const minutes = dates ? exchangeSessions(this.market as any, dates[d]).reduce((sum, [start,end]) => sum + end-start, 0) : tradingMinutesFor(this.market);
                for (let t = 0; t < minutes; t++) {
                    await this.generateTick();
                }
                await this.endOfDay(true); // 预热结束后按标的分批持久化。
                if (dates) this.calendarState.closedDate = dates[d];
            }
            // 注意：不重置 gameDay，历史 30 天用 0..29，实时从 30 开始，避免 K 线时间戳重叠
            this.logger.log(`市场数据已初始化(首次): ${dbStocks.length} 只股票, 30天历史已生成`);
        }
        if (!savedRuntime && this.klineRepo?.save) {
            await this.persistInitialHistory();
            this.logger.log('初始行情窗口已持久化');
        }
        // P1 全生命周期历史：补齐上市日至 30 天窗口前的日线历史（周/月线由日线聚合，只落库一次）
        await this.seedUnifiedHistory();
        await this.generatePreHistoryForAll();
        if (historyCount && (this.calendarState.date || options.calendarNow)) {
            let session = this.calendarState.date;
            if (!session) {
                const clock = realMarketClock(this.market as any, options.calendarNow);
                session = isExchangeTradingDate(this.market as any, clock.date) && !clock.sessionClosed
                    ? clock.date : clock.nextOpen && exchangeParts(this.market as any, new Date(clock.nextOpen)).date;
            }
            if (session) this.prepareArchiveCalendar(session, !!this.calendarState.date);
        }
        // 恢复/生成后：确保最新价格作为开盘基准
        for (const st of this.stocks.values()) {
            const last = st.klineDaily[st.klineDaily.length - 1];
            if (!savedRuntime && historyCount > 0 && last && st.dayOpen === st.price) {
                st.price = last.close;
                st.prevClose = last.close;
                st.prevTickPrice = last.close;
                st.dayOpen = last.close;
                st.dayHigh = last.close;
                st.dayLow = last.close;
            }
        }
        if (!savedRuntime) await this.persistRuntimeState(0, true);
    }
    getResumeCounter() { return this.resumeCounter; }

    async persistInitialHistory() {
        // Persist bounded windows instrument by instrument before taking the
        // first snapshot, so restart can recover the generated minute path.
        for (const [symbol, st] of this.stocks) {
            for (const [timeframe, history] of [['1min',st.kline1min],['5min',st.kline5min],['daily',st.klineDaily]] as const) {
                const rows = history.map(bar => this.klineRepo.create({symbol,timeframe,time:bar.time,
                    open:bar.open,high:bar.high,low:bar.low,close:bar.close,volume:bar.volume}));
                await persistCandleBatches(this.klineRepo, rows);
            }
        }
    }

    restoreRuntimeState(saved: any) {
        if (saved.version !== 1 || saved.market !== this.market || !Number.isInteger(saved.gameDay)
            || (saved.gameDay < this.gameDay && !/^\d{4}-\d{2}-\d{2}$/.test(saved.calendarState?.date || '')) || saved.gameDay < 0 || !Number.isInteger(saved.tickCount)
            || !Number.isInteger(saved.counter) || saved.counter < 0 || saved.counter >= tradingMinutesFor(this.market)) {
            throw new Error('Invalid or stale market runtime snapshot');
        }
        const ledger = decodeAiLedger(saved.aiLedger, this.market, new Set(this.stocks.keys()));
        // Validate the entire snapshot before changing any live state.
        for (const [symbol, row] of Object.entries(saved.stocks) as [string, any][]) {
            if (!this.stocks.has(symbol)) throw new Error('Unknown snapshot symbol');
            for (const key of ['price','prevClose','dayOpen','dayHigh','dayLow','intrinsic']) {
                if (!(row[key] > 0) || !Number.isFinite(row[key])) throw new Error('Invalid runtime price');
            }
            for (const key of ['pendingCalendarOpen','pendingCalendarPrevClose']) {
                if (row[key] !== undefined && (!(row[key] > 0) || !Number.isFinite(row[key]))) throw new Error('Invalid pending session price');
            }
        }
        this.aiLedger = ledger; this.gameDay = saved.gameDay; this.tickCount = saved.tickCount;
        this.resumeCounter = saved.counter;
        this.calendarState = saved.calendarState || {};
        for (const [symbol, row] of Object.entries(saved.stocks) as [string, any][]) {
            const st = this.stocks.get(symbol);
            const { recent1min, current1min, current5min, currentDaily, ...state } = row;
            Object.assign(st, state);
            const decodeBar = bar => bar ? { ...bar, time: new Date(bar.time) } : null;
            const byTime = new Map(st.kline1min.map(bar => [new Date(bar.time).getTime(), bar]));
            for (const bar of recent1min || []) byTime.set(new Date(bar.time).getTime(), decodeBar(bar));
            if (current1min) byTime.delete(new Date(current1min.time).getTime());
            st.kline1min = [...byTime.values()].sort((a: any,b: any) => a.time - b.time).slice(-HISTORY_CACHE_LIMITS['1min']);
            if (current5min) st.kline5min = (st.kline5min || []).filter(bar => new Date(bar.time).getTime() !== new Date(current5min.time).getTime());
            if (currentDaily) st.klineDaily = (st.klineDaily || []).filter(bar => +new Date(bar.time) !== +new Date(currentDaily.time));
            st.current1min = decodeBar(current1min); st.current5min = decodeBar(current5min); st.currentDaily = decodeBar(currentDaily);
            // Older builds overwrote the displayed previous close at settlement.
            // Recover it only when a completed daily bar proves the calendar date.
            if (st.pendingCalendarOpen > 0 && !(st.pendingCalendarPrevClose > 0) && this.calendarState.date) {
                const daily = st.klineDaily;
                const latest = daily[daily.length - 1], previous = daily[daily.length - 2];
                const expectedTime = exchangeTime(this.market as any, this.calendarState.date, 0).getTime();
                if (latest && previous?.close > 0 && new Date(latest.time).getTime() === expectedTime) {
                    st.pendingCalendarPrevClose = st.prevClose;
                    st.prevClose = previous.close;
                }
            }
        }
        this.factors = saved.factors; this.hotTopics = saved.hotTopics;
        this.marketRegime = saved.marketRegime; this.industryCycles = new Map(saved.industryCycles);
        this.burstingIndustries = new Set(saved.burstingIndustries); this.burstLastDay = new Map(saved.burstLastDay);
        this.newsImpacts = saved.newsImpacts; this.macroEvents = saved.macroEvents;
        this.rumors = saved.rumors ?? { pending: null, history: [] };
        this.publishedRumors = this.rumors.history;
        this.indexDivisors = saved.indexDivisors;
        this.logger.log('已恢复行情与 AI 账本，交易日 ' + this.gameDay + '，分钟 ' + saved.counter);
    }

    async persistRuntimeState(counter: number, force = false) {
        if (!this.runtimeStore || (!force && Date.now() - this.lastRuntimeSave < 30000)) return;
        if (this.klineRepo?.save) {
            const rows = [];
            for (const [symbol, st] of this.stocks) {
                for (const [timeframe, current, history] of [['1min',st.current1min,st.kline1min],['5min',st.current5min,st.kline5min]] as const) {
                    const bar = current || history?.[history.length - 1];
                    if (bar) rows.push(this.klineRepo.create({symbol,timeframe,time:bar.time,open:bar.open,high:bar.high,low:bar.low,close:bar.close,volume:bar.volume}));
                }
            }
            await persistCandleBatches(this.klineRepo, rows);
        }
        const stocks = {};
        for (const [symbol, st] of this.stocks) {
            const row = {};
            for (const key of ['price','prevClose','prevTickPrice','dayOpen','dayHigh','dayLow','dayVolume','minuteCounter',
                'pendingCalendarOpen','pendingCalendarPrevClose','intrinsic','lastReturn','volatility','lastVolume','avgVolume','fund','calibratedVariance','volumeState','eventVolumeState','lastAmount','dayAmount','pead','nextReportDay','listedDay']) {
                if (st[key] !== undefined) row[key] = st[key];
            }
            row['recent1min'] = st.kline1min.slice(-90);
            for (const key of ['current1min','current5min','currentDaily']) row[key] = st[key];
            stocks[symbol] = row;
        }
        await this.runtimeStore.save(this.market, { version: 1, market: this.market, gameDay: this.gameDay, tickCount: this.tickCount,
            counter, calendarState:this.calendarState, stocks, aiLedger: encodeAiLedger(this.aiLedger), factors: this.factors, hotTopics: this.hotTopics,
            marketRegime: this.marketRegime, industryCycles: [...this.industryCycles], burstingIndustries: [...this.burstingIndustries],
            burstLastDay: [...this.burstLastDay], newsImpacts: this.newsImpacts, rumors: this.rumors, macroEvents: this.macroEvents, indexDivisors: this.indexDivisors });
        this.lastRuntimeSave = Date.now();
    }
    start() {
        if (this.isRunning)
            return;
        this.isRunning = true;
        this.intervalHandle = setInterval(() => {
            this.generateTick().catch(() => { });
        }, constants_1.MARKET.TICK_INTERVAL_MS);
        this.logger.log('行情生成已启动');
    }
    stop() {
        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
            this.intervalHandle = null;
        }
        this.isRunning = false;
        this.logger.log('行情生成已停止');
    }
    randn() {
        let u = 0, v = 0;
        while (u === 0)
            u = Math.random();
        while (v === 0)
            v = Math.random();
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    }
    clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }
    // ─── 私有辅助函数：GARCH波动率更新 ───
    updateVolatility(stock) {
        const prevVar = stock.volatility * stock.volatility;
        const leverageCoeff = stock.lastReturn < 0 ? 2.5 : 1.0;
        let newVar = constants_1.OU_PARAMS.garchOmega +
            constants_1.OU_PARAMS.garchAlpha * stock.lastReturn * stock.lastReturn * leverageCoeff +
            constants_1.OU_PARAMS.garchBeta * prevVar;
        if (isNaN(newVar) || !isFinite(newVar))
            newVar = 0.0001;
        newVar = Math.max(1e-8, newVar);
        stock.volatility = this.clamp(Math.sqrt(newVar), 0.008, 0.8);
    }
    // ─── 私有辅助函数：跳跃扩散（P1 厚尾升级：高频小跳并入连续项 + 低频大跳单独叠加） ───
    calcJump(dt, stock) {
        const stress = 1 + Math.min(2, Math.max(0, (stock.volatility - 0.03) * 15));
        return market_math_1.drawJump(dt, { ...constants_1.OU_PARAMS, stress }, undefined, this.randn.bind(this));
    }
    // ─── 私有辅助函数：因子影响 ───
    calcFactorImpact(stock) {
        let impact = 0;
        // 行业兜底：DB 无值时用股票池静态配置
        const industry = stock.industry
            || this.poolBySymbol.get(stock.symbol)?.industry
            || '综合';
        const sens = constants_1.INDUSTRY_SENSITIVITY[industry] || {};
        for (const [name, val] of Object.entries(this.factors)) {
            let weight = 1.0;
            if (name === '市场情绪') weight = 1.3;
            const industryWeight = sens[name];
            if (industryWeight) weight = industryWeight;
            impact += (val as number) * weight;
        }
        // 玩法：热点题材板块动量加成（持续数日）
        const hot = this.hotTopics.find((h) => h.industry === industry);
        if (hot)
            impact += hot.strength * 0.9;
        return impact;
    }
    // ─── 私有辅助函数：订单流不平衡影响 ───
    calcOFIImpact(stock) {
        if (!this.engine) return 0;
        try {
            const book = this.engine.getOrderBook(stock.symbol);
            if (book.asks.length > 0 && book.bids.length > 0) {
                const total = book.bids[0].size + book.asks[0].size;
                if (total > 0) {
                    const ofi = (book.bids[0].size - book.asks[0].size) / total;
                    return ofi * 0.0001;
                }
            }
        } catch (e) { }
        return 0;
    }
    // ─── 私有辅助函数：趋势检测 ───
    updateTrend(stock, priceChange) {
        const threshold = constants_1.OU_PARAMS.trendDetectionThreshold;
        let direction = 0;
        if (priceChange > threshold) direction = 1;
        else if (priceChange < -threshold) direction = -1;
        if (direction !== 0) {
            if (direction === stock.trendDirection) {
                stock.trendCounter++;
                stock.trendAccumulated += Math.abs(priceChange);
            } else {
                stock.trendDirection = direction;
                stock.trendCounter = 1;
                stock.trendAccumulated = Math.abs(priceChange);
            }
        } else {
            stock.trendDirection = 0; stock.trendCounter = 0; stock.trendAccumulated = 0;
        }
        stock.isTrending = stock.trendDirection !== 0 &&
            stock.trendCounter >= constants_1.OU_PARAMS.trendDetectionBars &&
            stock.trendAccumulated >= threshold * constants_1.OU_PARAMS.trendDetectionBars * 0.5;
    }
    // ─── 私有辅助函数：成交量 ───
    calcVolume(stock, regimes) {
        const calibrated = calibratedVolume(stock, this.market, tradingMinutesFor(this.market), this.randn.bind(this));
        if (calibrated !== null) return calibrated;
        const baseVol = stock.baseVolume || 10000;
        const volFactor = 1 + stock.volatility * 5;
        const regimeMul = regimes === 'bull' ? 1.4 : regimes === 'bear' ? 1.2 : 0.9;
        let volume = baseVol * volFactor * regimeMul * Math.exp(this.randn() * 0.6);
        volume = this.clamp(volume, 500, 150000);
        return Math.floor(volume);
    }

    async generateTick() {
        if (this.stocks.size === 0)
            return [];
        const results = [];
        const regimes = this.marketRegime;
        const params = constants_1.STATE_PARAMS[regimes];
        const dt = 1 / tradingMinutesFor(this.market);
        this.computeIndustryBubble();
        for (const industry of this.burstingIndustries) {
            if ((this.industryBubbleMap[industry] || 1) <= 1.1) this.burstingIndustries.delete(industry);
        }
        const stocksArr: any[] = [...this.stocks.values()];
        // 行业联动：同行业股票共享一部分随机冲击（板块同涨同跌、板块间分化）
        const industryShocks = {};
        const marketShock = heavyTail(this.randn.bind(this));
        const cfgBySymbol = this.poolBySymbol;
        for (const stock of stocksArr) {
            if (industryShocks[stock.industry] === undefined) {
                industryShocks[stock.industry] = heavyTail(this.randn.bind(this));
            }
        }
        for (const stock of stocksArr) {
            const cfg = cfgBySymbol.get(stock.symbol) || {};
            const previousPrice = Number(stock.price);
            const mu = Number(cfg.mu ?? 100);
            // P3 行业景气周期：估值中枢随阶段上下移，波动率随阶段放大（收缩期最动荡）
            const cycle = fundamentals_1.cycleEffects(this.industryCycles.get(stock.industry) || 'expansion');
            const effMu = mu * (1 + cycle.valuationBias);
            const calibrated = calibratedShock(stock, this.randn.bind(this), tradingMinutesFor(this.market), this.market, industryShocks[stock.industry], marketShock);
            if (calibrated === null) this.updateVolatility(stock);
            const shock = calibrated === null
                ? stock.volatility * params.volMult * cycle.volMul * this.randn() * Math.sqrt(dt) * 1.5 + industryShocks[stock.industry] * .004
                : calibrated * params.volMult * cycle.volMul;
            const { small: smallJump, big: bigJump } = this.calcJump(dt, stock);
            const factorImpact = this.calcFactorImpact(stock);
            const ofiImpact = this.calcOFIImpact(stock);
            const drift = params.driftBase * dt;
            let meanReversion = 0;
            let momentumBoost = 0;
            if (!stock.isTrending) {
                meanReversion = dailyValueDrift(stock.price, effMu, Number(cfg.theta ?? 0.15)) * dt;
            } else {
                momentumBoost = Number(stock.trendDirection || 0) * 0.01 * dt;
                // 经济泡沫积累：行业泡沫度越高追涨越强（受控）
                const ib = this.industryBubbleMap[stock.industry] || 1;
                if (ib > 1.3) {
                    momentumBoost += Number(stock.trendDirection || 0) * Math.min(0.03, (ib - 1) * 0.01) * dt;
                }
            }
            // 经济泡沫：破灭期向内在价值快速回归
            let burstDrift = 0;
            if (this.burstingIndustries.has(stock.industry)) {
                const intrinsic = Number(stock.intrinsic) || 1;
                const target = intrinsic * 1.05;
                if (stock.price > target) {
                    burstDrift = -Math.min(0.08, Math.log(stock.price / target) * 0.25) * dt;
                }
            }
            // P3 财报后漂移（PEAD）：披露后数日同向漂移，摊到每 tick
            const peadDrift = stock.pead && stock.pead.daysLeft > 0 ? Number(stock.pead.mag) / tradingMinutesFor(this.market) : 0;
            const continuousDrift = this.clamp(drift + dailyFactorDrift(factorImpact) * dt + meanReversion + momentumBoost + burstDrift + peadDrift,
                -0.03 * dt, 0.03 * dt);
            let priceChange = continuousDrift + shock + smallJump + ofiImpact;
            // 收紧单 tick 波动 ±2%：保证相邻 K 线价格区间贴近（消除图表割裂）
            priceChange = this.clamp(priceChange, -0.02, 0.02);
            // P1 厚尾：低频大跳（崩盘/脉冲）不受 ±2% 连续项限幅，在限幅后叠加（真实极端行情形态）
            priceChange += bigJump;
            let newPrice = stock.price * (1 + priceChange);
            if (isNaN(newPrice) || !isFinite(newPrice))
                newPrice = stock.price;
            newPrice = Math.max(0.5, newPrice);
            stock.price = newPrice;
            // B1 波动检测：记录本 tick 前价（用于事件驱动传导判断）
            // 价格安全网：单 tick 涨跌 ±10%（prevTickPrice 为本 tick 前价）
            if (stock.prevTickPrice && stock.prevTickPrice > 0) {
                const maxUp = stock.prevTickPrice * 1.1;
                const maxDn = stock.prevTickPrice * 0.9;
                if (stock.price > maxUp)
                    stock.price = maxUp;
                if (stock.price < maxDn)
                    stock.price = maxDn;
            }
            // Phase B P1#8: A股日涨跌停落地——按昨收基准全天钳制（涨停价=昨收×1.1 固定），
            // 逐 tick ±10% 只能约束相邻 bar，多次累计仍可突破当日带宽，这里做最终闸门
            if (market_utils_1.isCnSymbol(stock.symbol)) {
                const firstDay = Number(stock.listedDay) === Number(this.gameDay);
                const base = Number(stock.prevClose) > 0 ? Number(stock.prevClose) : (Number(stock.dayOpen) > 0 ? Number(stock.dayOpen) : stock.price);
                const band = market_utils_1.cnPriceLimits(base, firstDay);
                if (band) {
                    stock.price = this.clamp(stock.price, band.down, band.up);
                }
            }
            stock.prevTickPrice = stock.price;
            stock.lastReturn = stock.price / previousPrice - 1;
            this.updateTrend(stock, stock.lastReturn);
            // prevClose 保持"昨收"不变（涨跌幅基准），仅由 endOfDay 更新
            stock.lastVolume = this.calcVolume(stock, regimes);
            stock.lastAmount = stock.lastVolume * (previousPrice + stock.price) / 2;
            stock.dayAmount = (Number(stock.dayAmount) || Number(stock.dayVolume) * previousPrice || 0) + stock.lastAmount;
            stock.avgVolume = stock.avgVolume * 0.92 + stock.lastVolume * 0.08;
            stock.dayHigh = Math.max(stock.dayHigh, stock.price);
            stock.dayLow = Math.min(stock.dayLow, stock.price);
            stock.dayVolume += stock.lastVolume;
            this.updateKlines(stock);
            results.push({
                symbol: stock.symbol,
                price: stock.price,
                volume: stock.lastVolume,
                timestamp: this.tickCount,
                time: stock.current1min.time.toISOString(),
            });
            stock.minuteCounter++;
        }
        this.tickCount++;
        return results;
    }
    // ─── P5 性能：行情后处理（宏观反馈/行业传导/AI 对手盘/做市商/指数反馈）移出价格广播热路径 ───
    // 价格 tick 生成后先广播给前端，重计算在广播之后串行执行（await，不与下一 tick 交叠），
    // 避免 AI 对手盘下单/行业传导的 CPU 计算与 WebSocket 推送争抢事件循环。
    async postTickProcessing() {
        // 宏观反馈回路：个股表现 → 宏观因子（股票成为影响金融体系的真实嵌入体）
        this.updateMacroFeedback();
        // B1 复合反应 LoD：平稳期每 5 分钟传导，剧烈波动（黑天鹅等）立即传导
        if (this.tickCount % 5 === 0 || this.hasVolatileMove()) {
            this.updateIndustryLinks();
        }
        // AI 对手盘：机构/游资/散户交易行为（多空博弈，P2 订单流化）
        await this.applyAiTrading();
        // P2 做市商：每 refreshTicks 撤换双边报价（库存/波动率自适应）
        if (this.tickCount % market_maker_1.MM_PARAMS.refreshTicks === 0) {
            this.refreshMarketMakers();
        }
        this.updateIndexFeedback();
    }
    // ─── 经济泡沫：行业泡沫度 = 行业均价 / 行业内在价值 ───
    computeIndustryBubble() {
        const sumPrice = {};
        const sumIntr = {};
        const cnt = {};
        for (const st of this.stocks.values()) {
            const ind = st.industry || '其他';
            sumPrice[ind] = (sumPrice[ind] || 0) + Number(st.price);
            sumIntr[ind] = (sumIntr[ind] || 0) + (Number(st.intrinsic) || Number(st.price));
            cnt[ind] = (cnt[ind] || 0) + 1;
        }
        this.industryBubbleMap = {};
        for (const k of Object.keys(cnt)) {
            const intr = sumIntr[k] / cnt[k];
            this.industryBubbleMap[k] = intr > 0 ? (sumPrice[k] / cnt[k]) / intr : 1;
        }
    }
    // 每日泡沫破灭判定：泡沫度>2 的行业 5% 概率破灭
    maybeBurstBubble() {
        this.computeIndustryBubble();
        for (const [ind, ratioRaw] of Object.entries(this.industryBubbleMap)) {
            const ratio = ratioRaw as number;
            if (ratio > 2 && !this.burstingIndustries.has(ind) && Math.random() < 0.05) {
                this.triggerBurst(ind, '市场恐慌情绪蔓延');
            }
            else if (ratio > 1.5 && Math.random() < 0.01) {
                this.triggerBurst(ind, '获利盘集体出逃');
            }
        }
    }
    // 细小抛售触发（用户/AI 卖出时若泡沫度高则戳破）
    checkSellTrigger(industry) {
        const ratio = this.industryBubbleMap ? this.industryBubbleMap[industry] : 1;
        if (ratio > 2 && !this.burstingIndustries.has(industry) && Math.random() < 0.3) {
            this.triggerBurst(industry, '细小抛售引发连锁恐慌');
            return true;
        }
        return false;
    }
    triggerBurst(industry, reason) {
        if (this.burstingIndustries.has(industry))
            return;
        const lastDay = this.burstLastDay.get(industry);
        if (lastDay !== undefined && this.gameDay - lastDay < 3) return;
        this.burstLastDay.set(industry, this.gameDay);
        this.burstingIndustries.add(industry);
        this.burstEvents.push({ industry, reason, day: this.gameDay, market: this.market, ratio: this.industryBubbleMap[industry] });
        this.factors['市场情绪'] = Math.max(-0.15, (this.factors['市场情绪'] ?? 0) - 0.04);
        this.logger.warn('💥 泡沫破灭: ' + industry + '（' + reason + '）');
    }
    getBurstEvents() {
        const ev = this.burstEvents;
        this.burstEvents = [];
        return ev;
    }
    // ─── B1 波动检测：单 tick 任一股票涨跌 > 1.5%（黑天鹅/跳空/大单）→ 立即触发行业传导 ───
    hasVolatileMove() {
        for (const st of this.stocks.values()) {
            const prev = st.prevTickPrice || st.price;
            if (prev > 0 && Math.abs(st.price - prev) / prev > 0.015)
                return true;
        }
        return false;
    }
    // ─── P1-13/14/15: CN 涨跌停带（与撮合引擎/委托校验同一实现 cnPriceLimits：昨收基准 + 新股首日 ±44%/-36%） ───
    // 基准优先级与 generateTick 的日带宽闸门一致（昨收 > 今开 > 现价）；非 CN 返回 null → 调用方保持既有行为
    cnBandOf(stock) {
        if (!stock)
            return null;
        // HK/US（市场字段或 H/U 前缀代码）不夹紧，保持既有生成/跳空口径
        if (stock.market === 'HK' || stock.market === 'US')
            return null;
        if (!market_utils_1.isCnSymbol(stock.symbol))
            return null;
        const firstDay = Number(stock.listedDay) === Number(this.gameDay);
        const base = Number(stock.prevClose) > 0 ? Number(stock.prevClose)
            : (Number(stock.dayOpen) > 0 ? Number(stock.dayOpen) : Number(stock.price));
        if (!(base > 0))
            return null;
        return market_utils_1.cnPriceLimits(base, firstDay);
    }
    // ─── B1 用户成交计入行情：价格冲击 + 成交量并入当前 tick K 线 ───
    applyUserFill(fill) {
        const stock = this.stocks.get(fill.symbol);
        if (!stock)
            return;
        // Finite-depth executions use the last matched price. Legacy external callers
        // retain their turnover approximation; do not apply it on top of book impact.
        const turnover = Number(fill.filledQuantity) * Number(fill.avgPrice);
        const avgTurnover = (stock.avgVolume || 8000) * (Number(stock.price) || 1);
        const impact = Math.min(0.01, (turnover / Math.max(1, avgTurnover * 2)) * 0.5);
        // 方向大小写兼容：引擎成交 side 为小写（buy/sell/short/cover），AI/其他路径可能传大写
        const sideUp = String(fill.side || '').toUpperCase();
        const dir = (sideUp === 'BUY' || sideUp === 'COVER') ? 1 : -1;
        // 经济泡沫：细小抛售戳破泡沫
        if (dir < 0 && stock.industry) {
            this.checkSellTrigger(stock.industry);
        }
        const previousFillPrice = Number(stock.price);
        const matchedPrice = fill.execution?.model === 'finite-depth-v1' ? Number(fill.execution.lastPrice) : 0;
        let newPrice = matchedPrice > 0 ? matchedPrice : Math.max(0.5, stock.price * (1 + dir * impact));
        // P1-14: 冲击后成交价必须受涨跌停夹紧——原实现直接写回，同 tick 多笔成交可叠加越带，
        // 成交价越界会让日高/日低与前端涨跌幅失真（基准与引擎/委托校验同源）
        const band = this.cnBandOf(stock);
        if (band)
            newPrice = this.clamp(newPrice, band.down, band.up);
        stock.price = newPrice;
        // P1-14: 成交价计入日内高低（原实现只有 generateTick 的随机行情进 dayHigh/dayLow）
        stock.prevTickPrice = newPrice;
        stock.lastReturn = newPrice / previousFillPrice - 1;
        if (!Number.isFinite(Number(stock.dayHigh)) || stock.price > Number(stock.dayHigh))
            stock.dayHigh = stock.price;
        if (!Number.isFinite(Number(stock.dayLow)) || stock.price < Number(stock.dayLow))
            stock.dayLow = stock.price;
        // 成交量并入当前 K 线（本 tick 的购买售出纳入图表与总额计算）
        const qty = Number(fill.filledQuantity) || 0;
        stock.lastVolume += qty;
        stock.dayVolume += qty;
        const amount = qty * Number(fill.avgPrice || stock.price);
        stock.lastAmount = (Number(stock.lastAmount) || 0) + amount;
        stock.dayAmount = (Number(stock.dayAmount) || 0) + amount;
        const k1 = stock.current1min;
        if (k1) {
            k1.volume += qty;
            k1.high = Math.max(k1.high, stock.price);
            k1.low = Math.min(k1.low, stock.price);
            k1.close = stock.price;
        }
        const k5 = stock.current5min;
        if (k5) {
            k5.volume += qty;
            k5.high = Math.max(k5.high, stock.price);
            k5.low = Math.min(k5.low, stock.price);
            k5.close = stock.price;
        }
        const daily = stock.currentDaily;
        if (daily) {
            daily.volume += qty;
            daily.high = Math.max(daily.high, stock.price);
            daily.low = Math.min(daily.low, stock.price);
            daily.close = stock.price;
        }
    }
    // ─── B1 行业复合传导：行业动量按关联矩阵传导给相关行业（半导体涨 → 消费电子/软件跟涨） ───
    updateIndustryLinks() {
        const links = constants_1.INDUSTRY_LINKS;
        if (!links)
            return;
        // 各行业当日动量（平均涨跌幅）
        const mom = {};
        const counts = {};
        for (const st of this.stocks.values()) {
            const base = Number(st.dayOpen) || 1;
            const ret = (st.price - base) / base;
            mom[st.industry] = (mom[st.industry] || 0) + ret;
            counts[st.industry] = (counts[st.industry] || 0) + 1;
        }
        for (const k of Object.keys(mom)) {
            mom[k] /= counts[k] || 1;
        }
        // Daily momentum is a daily rate, not a fresh shock on every invocation.
        // Aggregate destinations before applying one bounded, minute-scaled move.
        const boosts: Record<string, number> = {};
        for (const [src, map] of Object.entries(links)) {
            const srcMom = mom[src];
            if (srcMom == null)
                continue;
            for (const [dst, w] of Object.entries(map)) {
                if (mom[dst] == null || dst === src)
                    continue;
                boosts[dst] = (boosts[dst] || 0) + srcMom * Number(w) * 0.15;
            }
        }
        const dt = 1 / tradingMinutesFor(this.market);
        for (const st of this.stocks.values()) {
            const boost = this.clamp(boosts[st.industry] || 0, -0.005, 0.005) * dt;
            const before = Number(st.price);
            if (!boost || !(before > 0)) continue;
            let next = Math.max(0.5, before * (1 + boost));
            const band = this.cnBandOf(st);
            if (band) next = this.clamp(next, band.down, band.up);
            st.price = next;
            st.lastReturn = (1 + (Number(st.lastReturn) || 0)) * (next / before) - 1;
            st.prevTickPrice = next;
            st.dayHigh = Math.max(Number(st.dayHigh) || next, next);
            st.dayLow = Math.min(Number(st.dayLow) || next, next);
            for (const bar of [st.current1min, st.current5min, st.currentDaily]) {
                if (!bar) continue;
                bar.close = next; bar.high = Math.max(bar.high, next); bar.low = Math.min(bar.low, next);
            }
        }
    }
    // ─── P0-3 虚拟成交回调：统一注册 + 按载荷分发 ───
    // 原先只在做市商块里注册（gate 在 mmHookRegistered）且只处理 mmId，AI 限价单成交无任何回调。
    // 现在只注册一个钩子：有 mmId → 做市商库存；否则有 tag → AI 账本（找不到就忽略）。
    // G-3 修复：注册前先把自己登记到「市场 → 实例」表；同一引擎只允许挂一次分发器（见文件头注释）。
    ensureVirtualFillHook() {
        if (!this.engine)
            return;
        marketDataInstances.set(this.market || 'CN', this);
        if (virtualHookOwner.get(this.engine))
            return; // 该引擎已有分发器（三市场共享同一引擎）——重复注册会互相覆盖，绝不能做
        try {
            this.engine.setVirtualFillHook((f) => dispatchVirtualFill(f));
            virtualHookOwner.set(this.engine, this);
            this.virtualHookRegistered = true;
        }
        catch (e) {
            this.logger.warn('虚拟成交回调注册失败: ' + (e && e.message ? e.message : e));
        }
    }
    onVirtualFill(f) {
        if (!f)
            return;
        if (f.mmId)
            this.onMmFill(f);
        else if (f.tag)
            this.onAiVirtualFill(f);
    }
    // P0-3: AI 账本活跃挂单（未过期口径与引擎 pruneExpiredVirtualOrders 一致：expiresAtTick > tickCount）；
    // 顺手清理到期/已吃完的记录——冻结的持仓与现金只在活跃期内占用
    activeAiResting(ledger) {
        const list = Array.isArray(ledger.restingOrders) ? ledger.restingOrders : (ledger.restingOrders = []);
        const tick = Number(this.tickCount) || 0;
        const kept = list.filter((o) => Number(o.expiresAtTick) > tick
            && Number(o.qty) - Number(o.filledQty || 0) > 0);
        // R5-⑪ 修复：必须「原地裁剪」而不是重建数组——调用点普遍持有该数组的别名（resting.push 挂新单），
        // 重建会让别名变孤儿数组，随后 push 的挂单一律不进账本（现金占用恒 0、成交回调报"挂单记录缺失"）。
        if (kept.length !== list.length) {
            list.length = 0;
            for (const o of kept)
                list.push(o);
        }
        return list;
    }
    // P0-3: 活跃买单的现金占用 Σ(剩余量 × 挂单价)——只读口径，不改写账本任何字段。
    // R5-⑪: 市价买单的现金闸门需要该值；此处**不得**调用 refreshAiRestingValue（其历史实现会重建数组，
    // 破坏调用点上方捕获的 resting 别名），故单列只读求和，供两处复用。
    aiRestingCash(ledger) {
        const tick = Number(this.tickCount) || 0;
        let sum = 0;
        for (const o of (Array.isArray(ledger.restingOrders) ? ledger.restingOrders : [])) {
            if (Number(o.expiresAtTick) <= tick)
                continue;
            const side = String(o.side || '').toLowerCase();
            if (side !== 'buy' && side !== 'cover')
                continue;
            const left = Number(o.qty) - Number(o.filledQty || 0);
            if (left > 0)
                sum += left * Number(o.price);
        }
        return Number.isFinite(sum) ? sum : 0;
    }
    // P0-3: restingValue 兼容字段——旧口径是"未平挂单市值 ×0.97 指数衰减近似"，已由精确占用取代；
    // 保留字段但改写为活跃买单的现金占用 Σ(剩余量 × 挂单价)，读到的值不再陈旧
    refreshAiRestingValue(ledger) {
        this.activeAiResting(ledger); // 先清理到期/已吃完的记录（冻结只在活跃期内占用）
        ledger.restingValue = this.aiRestingCash(ledger);
        return ledger.restingValue;
    }
    // ─── P0-3: AI 限价挂单成交入账（本次修复的核心：原先只有做市商回调，AI 挂单成交后账本完全不动） ───
    // 口径与 AI 市价单路径完全一致：不扣手续费（AI 无真实账户，费用口径差异见 applyAiTrading 注释）
    onAiVirtualFill(f) {
        const tag = f ? f.tag : null;
        if (!tag)
            return;
        const idx = this.aiAgents.findIndex((a) => a && a.id === tag);
        if (idx < 0)
            return; // 找不到 AI（历史挂单/其他市场实例）→ 忽略
        const ledger = this.aiLedger[idx];
        if (!ledger)
            return;
        const qty = Number(f.qty);
        const price = Number(f.price);
        // 载荷异常（NaN/非正数）必须挡在账本外——原实现无校验，一旦写进去就是 NaN 污染且不可回滚
        if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
            this.logger.warn(`AI 限价单成交载荷异常，跳过账本更新: tag=${tag} orderId=${f.orderId} qty=${f.qty} price=${f.price}`);
            return;
        }
        const symbol = f.symbol;
        const side = String(f.side || '').toLowerCase();
        ledger.fills = Number(ledger.fills || 0) + 1;
        if (side === 'buy' || side === 'cover') {
            ledger.cash = Number(ledger.cash) - qty * price;
            const pos = ledger.positions.get(symbol) || { qty: 0, cost: 0 };
            const newQty = Number(pos.qty) + qty;
            pos.cost = Number(pos.qty) > 0 ? (Number(pos.cost) * Number(pos.qty) + price * qty) / newQty : price;
            pos.qty = newQty;
            ledger.positions.set(symbol, pos);
        }
        else {
            ledger.cash = Number(ledger.cash) + qty * price;
            const pos = ledger.positions.get(symbol);
            if (pos) {
                // 平仓盈亏入账（平均成本法，与市价单路径同一口径）
                ai_opponents_1.recordAiTrade(ledger, (price - Number(pos.cost)) * qty);
                pos.qty = Number(pos.qty) - qty;
                if (pos.qty <= 0)
                    ledger.positions.delete(symbol);
                else
                    ledger.positions.set(symbol, pos);
            }
            else {
                // 无持仓的卖单成交：不再有持仓可减，仅提示（现金照记，与市价单路径口径一致）
                this.logger.warn(`AI 限价卖单成交但无对应持仓: tag=${tag} ${symbol} ${qty}股`);
            }
        }
        // 挂单簿记：部分成交累加 filledQty，全成则移出活跃集合（释放冻结）
        const list = Array.isArray(ledger.restingOrders) ? ledger.restingOrders : (ledger.restingOrders = []);
        const order = list.find((o) => o.orderId === f.orderId);
        if (order) {
            order.filledQty = Number(order.filledQty || 0) + qty;
            if (order.filledQty >= Number(order.qty) - 1e-9)
                ledger.restingOrders = list.filter((o) => o !== order);
        }
        else {
            this.logger.warn(`AI 限价单成交但挂单记录缺失（账本已入账）: tag=${tag} orderId=${f.orderId}`);
        }
        this.refreshAiRestingValue(ledger);
    }
    // ─── AI 对手盘（P4）：具名对手 + 本地策略（趋势/均值回归/动量/羊群/反转/噪声）+ 本地随机森林 ───
    // 完全本地运行，零外部 API。市价单吃掉真实挂单（AI 虚拟挂单 + 用户挂单），用户挂单触发真实结算；
    // 价格冲击与成交量走 applyUserFill；机构/游资成交计入大单净流入（订单流信号）。
    // 费用口径说明：AI 账本不扣手续费/印花税（历史口径，与市价单路径一致），因此 AI 与真实玩家的
    // 成本口径存在差异——若要统一，应作为独立口径变更（需同步调整 initialCash/绩效基准），不在本次修复范围。
    async applyAiTrading() {
        const arr = [...this.stocks.values()];
        if (arr.length === 0)
            return;
        // 先清理过期的 AI 虚拟挂单（TTL 到期自动撤单）
        // G-3: 只清理**本市场**标的——三市场共享引擎但 tickCount 各自独立（闭市市场不前进），
        // 全量清理会用本市场较大的 tick 把别市场尚未到期的虚拟挂单误删（虚拟流动性凭空消失）。
        if (this.engine) {
            try {
                this.engine.pruneExpiredVirtualOrders(this.tickCount, (s: string) => market_utils_1.symbolMarket(s) === this.market);
            }
            catch (e) { }
        }
        // P0-3: 成交回调统一注册（做市商 + AI 限价单共用；必须在挂单前完成，否则同 tick 成交无回调）
        this.ensureVirtualFillHook();
        // 每 tick 特征缓存（所有对手盘共用）：日内涨幅/波动率/OFI/行业周期/市场情绪
        const features = new Map<string, any>();
        for (const st of arr) {
            const rawOfi = this.engine ? this.calcOFIImpact(st) / 0.0001 : 0;
            features.set(st.symbol, ai_opponents_1.aiFeatures(
                st, rawOfi,
                this.industryCycles.get(st.industry) || 'expansion',
                this.factors['市场情绪'] ?? 0,
            ));
        }
        // Phase F: 波动档由当 tick 已有 features 聚合（零额外扫描）→ 与 marketRegime 复合成状态系数
        const volBucket = ai_opponents_1.volBucketOf([...features.values()]);
        this.aiVolBucket = volBucket;
        const coef = ai_opponents_1.regimeCoef(this.marketRegime, volBucket);
        for (let ai = 0; ai < this.aiAgents.length; ai++) {
            const agent = this.aiAgents[ai];
            const ledger = this.aiLedger[ai];
            // Score a previous prediction against a later observable price, not the AI's own vote.
            const prediction = ledger.treePrediction;
            if (this.aiAdaptiveEnabled && prediction && this.tickCount >= prediction.tick + 12) {
                const observed = Number(this.stocks.get(prediction.symbol)?.price);
                const outcome = Math.sign(observed - prediction.price);
                if (Number.isFinite(observed) && outcome !== 0) {
                    prediction.votes.forEach((vote, k) => {
                        if (Math.sign(vote) === outcome) ledger.treeHit[k]++;
                        else if (Math.sign(vote) === -outcome) ledger.treeMiss[k]++;
                    });
                }
                ledger.treePrediction = null;
            }
            // Phase F 在线自适应（团队 C1-C16）：参数由绩效 + regime 驱动，出口恒在钳制带内；
            // 关闭开关（AI_ADAPTIVE_ENABLED=false）时回落到默认参数与全 1 系数（零回归）
            const eff = this.aiAdaptiveEnabled
                ? ai_opponents_1.effectiveParams(agent, ledger.params, coef)
                : ai_opponents_1.effectiveParams(agent, ai_opponents_1.defaultAiParams(), ai_opponents_1.AI_COEF_BASE);
            // 确定性随机：salt 隔离用途 → 同一 (gameDay, tick, agent) 必然重放同一决策序列
            // P0-3: 原「未平挂单市值 ×0.97 指数衰减近似」删除，改为按活跃挂单精确占用
            // （见下方 pendingBuyCash / pendingSellQty，以及成交回调里的 filledQty 更新）
            const resting = this.activeAiResting(ledger);
            const risk = aiPortfolioRisk(ledger, this.stocks, resting, this.marketRegime);
            ledger.riskPeakEquity = risk.peak;
            if (risk.drawdown >= 0.08) {
                if (!ledger.riskRecovery || risk.equity < ledger.riskRecovery.anchor * 0.98) {
                    ledger.riskRecovery = { resumeDay: this.gameDay + 2, anchor: risk.equity };
                }
            } else if (risk.drawdown < 0.04) ledger.riskRecovery = null;
            // Inspect every held stock before the activity lottery or entry selection.
            let riskTarget;
            let worstLoss = 0;
            for (const [symbol, pos] of ledger.positions) {
                const st = this.stocks.get(symbol);
                if (!st || !(Number(pos.cost) > 0)) continue;
                const loss = Number(st.price) / Number(pos.cost) - 1;
                if (loss <= eff.stopLoss && (!riskTarget || loss < worstLoss)) {
                    riskTarget = st; worstLoss = loss;
                }
            }
            if (!riskTarget && risk.holdings > risk.exposureLimit * 1.05) {
                let largest = 0;
                for (const [symbol, pos] of ledger.positions) {
                    const st = this.stocks.get(symbol);
                    const value = Number(pos.qty) * Number(st?.price || 0);
                    if (st && value > largest) { largest = value; riskTarget = st; }
                }
            }
            if (!riskTarget && agent.type !== '机构') {
                for (const [symbol, pos] of ledger.positions) {
                    const st = this.stocks.get(symbol);
                    if (st && Number(pos.cost) > 0 && Number(st.price) / Number(pos.cost) - 1 >= eff.takeProfit) {
                        riskTarget = st; break;
                    }
                }
            }
            if (!riskTarget && ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'act')() > eff.activity) continue;
            // 选股：羊群/动量策略追热点行业（概率随 hotBias/regime 缩放）；均值回归选超跌；其余随机
            const pickRng = ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'pick');
            let target;
            if ((agent.strategy === 'herd' || agent.strategy === 'momentum') && this.hotTopics.length > 0) {
                const hotIndustry = this.hotTopics[0].industry;
                target = arr.find((st) => st.industry === hotIndustry && pickRng() < eff.hotProb) || arr[Math.floor(pickRng() * arr.length)];
            }
            else if (agent.strategy === 'meanrev') {
                target = arr.reduce((a, b) => {
                    const fa = features.get(a.symbol);
                    const fb = features.get(b.symbol);
                    return (fa.ret < fb.ret ? a : b);
                });
            }
            else {
                target = arr[Math.floor(pickRng() * arr.length)];
            }
            if (riskTarget) target = riskTarget;
            else {
                const candidates = arr.map(st => ({ st, score: aiEntryScore(agent.strategy, st, features.get(st.symbol), this.hotTopics.some(t => t.industry === st.industry)) }))
                    .filter(row => row.score !== null && Number.isFinite(row.score))
                    .sort((a, b) => b.score - a.score).slice(0, 5);
                if (candidates.length) target = candidates[Math.floor(pickRng() * candidates.length)].st;
            }
            const feats = features.get(target.symbol);
            // 羊群效应：热点行业 → 追涨正反馈（策略信号 + RF 融合）
            const hotFlag = this.hotTopics.length > 0 && this.hotTopics[0].industry === target.industry;
            let dir = ai_opponents_1.decideDirection(agent.strategy, feats, hotFlag,
                ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'dir'),
                { gain: eff.gain, treeWeights: ledger.treeWeights, herdBias: eff.herdWeight });
            dir = aiPolicyDirection(agent.strategy, target, feats, hotFlag, dir);
            // P3 行为树：游资/散户持仓止盈/止损；机构持仓过重(>现金60%)再平衡卖出
            // Phase F: 止盈/止损阈值改为绝对值参数（默认 5%/-3% 与现状一致），随绩效与 regime 平滑移动
            const priceNow = Number(target.price);
            const held = ledger.positions.get(target.symbol);
            const heldQty = held ? held.qty : 0;
            const heldCost = held ? held.cost : 0;
            if (heldQty > 0 && heldCost > 0) {
                const pnl = (priceNow - heldCost) / heldCost;
                if ((agent.type === '游资' || agent.type === '散户') && (pnl > eff.takeProfit || pnl < eff.stopLoss))
                    dir = -1;
            }
            if (agent.type === '机构' && heldQty * priceNow > ledger.cash * 0.6)
                dir = -1;
            if (riskTarget) dir = -1;
            if (dir > 0) {
                if (ledger.riskRecovery && this.gameDay < ledger.riskRecovery.resumeDay) continue;
                const entryScore = aiEntryScore(agent.strategy, target, feats, hotFlag);
                if (entryScore === -Infinity) continue;
                const lastEntry = ledger.entryTicks?.[target.symbol];
                if (lastEntry !== undefined && this.tickCount - lastEntry < 36) continue;
            }
            if (dir === 0)
                continue;
            // One outstanding prediction per agent; label it with the price observed 12 ticks later.
            if (this.aiAdaptiveEnabled && !ledger.treePrediction) {
                const votes = ai_opponents_1.treeVotes(feats);
                ledger.treePrediction = { tick: this.tickCount, symbol: target.symbol, price: priceNow, votes };
            }
            const side = dir > 0 ? 'buy' : 'sell';
            // P0-3: 该 AI 在同一标的上的活跃挂单占用（卖单冻结持仓、买单占用现金）
            let pendingSellQty = 0;
            let pendingBuyCash = 0;
            for (const o of resting) {
                if (o.symbol !== target.symbol)
                    continue;
                const left = Number(o.qty) - Number(o.filledQty || 0);
                if (left <= 0)
                    continue;
                if (String(o.side || '').toLowerCase() === 'sell')
                    pendingSellQty += left;
                else
                    pendingBuyCash += left * Number(o.price);
            }
            // P3 资金约束：买单受现金约束、卖单受持仓约束（Phase F: 规模随自适应系数缩放；
            // 账本闸门 0.8×cash 为硬约束，不参与参数化——团队 C9 红线）
            let qty = Math.round(eff.scale * (0.5 + ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'qty')()));
            if (side === 'buy') {
                // R5-⑪: 市价买单必须先扣除「活跃挂单的现金占用」，否则同一 tick 内
                // "挂买单（占用一部分现金）+ 市价买单（再按全额 cash 算量）"会叠加突破 0.8×cash 硬闸门。
                // 占用量取 aiRestingCash（= Σ 活跃买单 剩余量 × 挂单价，跨标的合计；只读、不重建数组）。
                // 余额 ≤ 0 时 qty ≤ 0 → 下方 continue 跳过该笔（只收紧，不放宽任何既有闸门）。
                const restingCash = this.aiRestingCash(ledger);
                qty = Math.min(qty, Math.floor((ledger.cash * 0.8 - restingCash) / Math.max(priceNow, 0.01)));
                const singleRoom = risk.singleLimit - heldQty * priceNow - (risk.bySymbol.get(target.symbol) || 0);
                const totalRoom = risk.exposureLimit - risk.holdings - risk.pendingBuys;
                qty = Math.min(qty, Math.floor(Math.max(0, Math.min(singleRoom, totalRoom)) / Math.max(priceNow * 1.005, 0.01)));
                // Technical strategies may participate in expensive but confirmed trends only at small size.
                if (Number(target.intrinsic) > 0 && priceNow > Number(target.intrinsic) * 1.35) {
                    const premiumRoom = Math.min(risk.equity * 0.02 - heldQty * priceNow - (risk.bySymbol.get(target.symbol) || 0),
                        risk.equity * 0.15 - risk.holdings - risk.pendingBuys);
                    qty = Math.min(qty, Math.floor(Math.max(0, premiumRoom) / Math.max(priceNow * 1.005, 0.01)));
                }
            }
            else {
                // P0-3: 可卖量 = 持仓 − 活跃卖单剩余量（卖单冻结）。市价分支也走这条口径，
                // 否则同一批股票会「挂单 + 市价单」重复卖出（原缺陷：跨日重复供货、股数不守恒）
                qty = Math.min(qty, heldQty - pendingSellQty);
            }
            if (qty <= 0)
                continue;
            if (!this.engine)
                continue;
            // P1-13: 报价区间改用与撮合引擎/委托校验同基准的涨跌停工具（昨收 + 新股首日 ±44%/-36%）——
            // 原实现用 dayOpen ±10% 硬编码，与引擎封板/委托校验口径不一致
            const band = this.cnBandOf(target);
            if (!riskTarget && ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'route')() < 0.67) {
                // 限价挂单进入盘口排队：机构贴价大单、游资中等、散户偏远小单；TTL 8~30 tick
                // Phase F: 挂单预算上限 = eff.restBudget（默认 0.6 = 现状；硬闸门 0.8×cash 在市价单侧不变）
                const offsetRng = ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'offset');
                const offsetPct = agent.type === '机构' ? 0.0005 + offsetRng() * 0.001
                    : agent.type === '游资' ? 0.001 + offsetRng() * 0.0015
                        : 0.0015 + offsetRng() * 0.002;
                let price = priceNow * (1 + dir * offsetPct);
                if (band) {
                    price = Math.min(Math.max(price, band.down), band.up);
                }
                const ttlTicks = 8 + Math.floor(ai_opponents_1.agentRng(this.gameDay, this.tickCount, agent.id, 'ttl')() * 22);
                // P0-3: 买单现金占用用精确值校验（Σ活跃买单占用 + 本单金额 ≤ cash × restBudget），
                // 卖单只受持仓冻结约束（不额外占用现金）
                if (side === 'buy' && this.aiRestingCash(ledger) + qty * price > ledger.cash * eff.restBudget)
                    continue; // 挂单预算约束
                // P0-3: 确定性 orderId（ai-<agentId>-<seq>）+ tag=agent.id —— 成交回调据此定位账本与挂单
                const seq = Number(ledger.restingSeq || 0) + 1;
                const orderId = `ai-${agent.id}-${seq}`;
                const orderPrice = Number(price.toFixed(2));
                try {
                    this.engine.placeVirtualOrder(target.symbol, side, orderPrice, qty, this.tickCount + ttlTicks, { orderId, tag: agent.id });
                    ledger.restingSeq = seq;
                    resting.push({
                        orderId, symbol: target.symbol, side, qty, price: orderPrice,
                        expiresAtTick: this.tickCount + ttlTicks, filledQty: 0,
                    });
                    this.refreshAiRestingValue(ledger);
                    if (side === 'buy') { ledger.entryTicks ||= {}; ledger.entryTicks[target.symbol] = this.tickCount; }
                }
                catch (e) { }
            }
            else {
                // 市价单吃真实盘口：AI 虚拟挂单 + 用户挂单；用户挂单被吃掉走真实结算
                try {
                    const fill = this.engine.executeVirtualMarketOrder(target.symbol, side, qty);
                    if (!fill)
                        continue;
                    // P0-3: 只结算真实挂单（virtual 单本身无账户，settleCounterFills 内部也会跳过；
                    // 这里先过滤，避免 AI 挂单成交被当成"结算失败"而误判——AI 挂单现在带 orderId 了）
                    const realFills = (fill.counterFills || []).filter((f) => f.orderId && !f.virtual);
                    if (realFills.length > 0) {
                        const settle = await this.engine.settleCounterFills(target.symbol, this.market, realFills);
                        // P1-9: 对手方结算失败 → 本笔对 AI 账本与行情都不生效（原实现被 catch 静默吞掉：
                        // 显示已成交却未入账，且仍改 AI 现金/持仓与价格冲击 → 股数资金不守恒）
                        if (settle && settle.ok === false) {
                            const detail = Array.isArray(settle.failed)
                                ? settle.failed.map((x) => (x && x.orderId ? `${x.orderId}:${x.error || ''}` : String(x))).join('; ')
                                : '';
                            this.logger.error(`AI 市价单对手方结算失败，本笔放弃入账: ${target.symbol} ${side} ${fill.filledQuantity}股 ${detail}`);
                            continue;
                        }
                    }
                    // 价格冲击 + 成交量并入 K 线（与用户成交同一路径，AI 抛售可戳破泡沫）
                    this.applyUserFill({ symbol: target.symbol, side, filledQuantity: fill.filledQuantity, avgPrice: fill.avgPrice, execution: fill.execution });
                    ledger.fills = Number(ledger.fills || 0) + 1;
                    // P3 更新资金/持仓账本；P4 平仓记入绩效（已实现盈亏/胜率）
                    if (side === 'buy') {
                        ledger.cash -= fill.totalCost ?? fill.filledQuantity * fill.avgPrice;
                        const pos = ledger.positions.get(target.symbol) || { qty: 0, cost: 0 };
                        const newQty = pos.qty + fill.filledQuantity;
                        pos.cost = pos.qty > 0 ? (pos.cost * pos.qty + fill.avgPrice * fill.filledQuantity) / newQty : fill.avgPrice;
                        pos.qty = newQty;
                        ledger.positions.set(target.symbol, pos);
                        ledger.entryTicks ||= {}; ledger.entryTicks[target.symbol] = this.tickCount;
                    }
                    else {
                        ledger.cash += fill.totalCost ?? fill.filledQuantity * fill.avgPrice;
                        ledger.entryTicks ||= {}; ledger.entryTicks[target.symbol] = this.tickCount;
                        const pos = ledger.positions.get(target.symbol);
                        if (pos) {
                            // 平仓盈亏入账（平均成本法）
                            ai_opponents_1.recordAiTrade(ledger, (fill.avgPrice - pos.cost) * fill.filledQuantity);
                            pos.qty -= fill.filledQuantity;
                            if (pos.qty <= 0)
                                ledger.positions.delete(target.symbol);
                            else
                                ledger.positions.set(target.symbol, pos);
                        }
                    }
                    // P4 订单流信号：机构/游资大单净流入（股数）
                    if (agent.type === '机构' || agent.type === '游资') {
                        const cur = this.bigOrderFlow.get(target.symbol) || 0;
                        this.bigOrderFlow.set(target.symbol, cur + (side === 'buy' ? fill.filledQuantity : -fill.filledQuantity));
                    }
                }
                catch (e) {
                    this.logger.warn('AI 市价单执行失败: ' + (e && e.message ? e.message : e));
                }
            }
        }
    }
    // ─── P4 AI 对手盘绩效：每日净值快照（endOfDay 调用）；Phase F 在同一入口做自适应更新 ───
    // 团队 C3/R8：每 AI_RETRAIN_EVERY(5) 游戏日执行「参数平滑 + RF 树权重重加权」，树结构/阈值/叶值冻结；
    // 日常只 push 快照（O(10)，不阻塞 tick）；关闭开关时整套自适应跳过（零回归）
    markAiEquityDaily() {
        const day = this.gameDay;
        const retrainDay = this.aiAdaptiveEnabled && day > 0 && day % ai_opponents_1.AI_RETRAIN_EVERY === 0;
        for (let i = 0; i < this.aiAgents.length; i++) {
            const agent = this.aiAgents[i];
            const ledger = this.aiLedger[i];
            let holdingsValue = 0;
            for (const [sym, pos] of ledger.positions.entries()) {
                holdingsValue += pos.qty * (this.getLastPrice(sym) ?? pos.cost);
            }
            const equity = Number(ledger.cash) + holdingsValue;
            ledger.equityHistory = (ledger.equityHistory || []).slice(-60);
            ledger.equityHistory.push({ day, equity: Math.round(equity) });
            // 绩效环形缓冲（容量 AI_PERF_WINDOW+1，供窗口收益/回撤/盈亏口径使用）
            ledger.perfMarks = [...(ledger.perfMarks || []), { day, equity: Math.round(equity), realizedPnl: Math.round(Number(ledger.realizedPnl) || 0) }].slice(-(ai_opponents_1.AI_PERF_WINDOW + 1));
            if (!this.aiAdaptiveEnabled)
                continue;
            if (retrainDay) {
                const score = ai_opponents_1.perfScoreOf(ledger.perfMarks, ai_opponents_1.winRateOf(ledger));
                const target = ai_opponents_1.applyPerfFeedback(ledger.params, score);
                ledger.params = ai_opponents_1.smoothParams(ledger.params, target);
                ledger.treeWeights = ai_opponents_1.adaptTreeWeights(ledger.treeHit, ledger.treeMiss);
                ledger.lastPerfScore = score;
            }
        }
        if (retrainDay) {
            const muts = this.aiLedger.map((l) => `${l.params.activityMul.toFixed(2)}/${l.params.scaleMul.toFixed(2)}`).join(' ');
            this.logger.debug(`[AI自适应] 第 ${day} 游戏日重训：regime=${this.marketRegime} 活跃/规模乘数 ${muts}`);
        }
    }
    // ─── P4 AI 对手盘排名（玩家可挑战的对手） ───
    getAiOpponents() {
        const out = [];
        for (let i = 0; i < this.aiAgents.length; i++) {
            const agent = this.aiAgents[i];
            const ledger = this.aiLedger[i];
            let holdingsValue = 0;
            for (const [sym, pos] of ledger.positions.entries()) {
                holdingsValue += pos.qty * (this.getLastPrice(sym) ?? pos.cost);
            }
            const equity = Number(ledger.cash) + holdingsValue;
            const initial = Number(ledger.initialCash) || Number(agent.cash) || 1;
            const equityReturn = (equity - initial) / initial;
            const winRate = ai_opponents_1.winRateOf(ledger);
            const perf = ai_opponents_1.tierFor(equityReturn, winRate, Number(ledger.trades) || 0);
            // Phase F 对外可见面（团队 C1：只露聚合档位 + 两个乘数；不露 takeProfit/stopLoss 等裸参数，防反推套利）
            const params = ledger.params || ai_opponents_1.defaultAiParams();
            out.push({
                id: agent.id,
                name: agent.name,
                type: agent.type,
                strategy: agent.strategy,
                strategyName: ai_opponents_1.STRATEGY_NAMES[agent.strategy] || agent.strategy,
                taunt: agent.taunt || '',
                equity: Math.round(equity),
                pnlPct: Number((equityReturn * 100).toFixed(2)),
                winRate: Number((winRate * 100).toFixed(1)),
                trades: Number(ledger.trades) || 0,
                fills: Number(ledger.fills) || 0,
                status: ledger.positions.size ? '持仓中' : ledger.riskRecovery && this.gameDay < ledger.riskRecovery.resumeDay ? '风控冷却' : '等待信号',
                tier: perf.tier,
                score: Number(perf.score.toFixed(1)),
                positions: ledger.positions.size,
                equityHistory: ledger.equityHistory || [],
                adaptive: {
                    enabled: this.aiAdaptiveEnabled,
                    regime: this.marketRegime,
                    regimeLabel: ai_opponents_1.REGIME_LABELS[this.marketRegime] || this.marketRegime,
                    vol: this.aiVolBucket,
                    volLabel: ai_opponents_1.VOL_BUCKET_LABELS[this.aiVolBucket] || this.aiVolBucket,
                    level: ai_opponents_1.mindsetOf(params.activityMul),
                    activityMul: Number(Number(params.activityMul).toFixed(2)),
                    scaleMul: Number(Number(params.scaleMul).toFixed(2)),
                },
            });
        }
        return out.sort((a, b) => b.pnlPct - a.pnlPct);
    }
    portfolioQuote(symbol: string) {
        const stock = this.stocks.get(symbol) ?? this.poolBySymbol.get(symbol);
        return { name: stock?.name || symbol, code: stock?.code || symbol, price: this.getLastPrice(symbol) };
    }

    opponentPortfolio(id: string) {
        const index = this.aiAgents.findIndex(agent => agent.id === id);
        if (index < 0) return null;
        const ledger = this.aiLedger[index];
        const positions: AiHolding[] = [];
        for (const [symbol, pos] of ledger.positions) {
            positions.push({ symbol, quantity: pos.qty, fallbackCost: pos.cost });
        }
        return aiPortfolio(this.market, Number(ledger.cash), 0, 0, positions, symbol => this.portfolioQuote(symbol));
    }

    // ─── P4 订单流信号公开化：OFI + 机构/游资大单净流入 + P5 券源池 ───
    getFlowSignals(symbol) {
        const book = this.engine ? this.engine.getOrderBook(symbol) : null;
        let ofi = 0;
        if (book && book.bids[0] && book.asks[0]) {
            const total = Number(book.bids[0].size) + Number(book.asks[0].size);
            if (total > 0)
                ofi = (Number(book.bids[0].size) - Number(book.asks[0].size)) / total;
        }
        const net = Math.round(this.bigOrderFlow.get(symbol) || 0);
        // P5 券源池：可融券数量与费率（做空博弈信号）
        let shortPool = null;
        try {
            if (this.engine)
                shortPool = this.engine.getShortPool(symbol);
        }
        catch (e) { }
        return {
            symbol,
            queueImbalance: Number(ofi.toFixed(3)),
            eventOfi: this.engine?.getOrderFlow?.(symbol) || null,
            // Legacy wire field retained for existing clients; it is static QI.
            ofi: Number(ofi.toFixed(3)),
            bigNetFlow: net,
            bigNetFlowWan: Number((net / 10000).toFixed(1)),
            label: ofi > 0.15 ? '买压' : ofi < -0.15 ? '卖压' : '均衡',
            shortAvailable: shortPool ? shortPool.available : null,
            shortFeeRate: shortPool ? shortPool.feeRate : null,
        };
    }
    // P5 动态汇率：HK/US 每日随机游走（±3% 波动带内），CN 恒为 1
    updateFxRate() {
        if (this.market !== 'HK' && this.market !== 'US')
            return;
        const rates = constants_1.getFxRates();
        const base = constants_1.FX_CNY_PER_UNIT[this.market];
        rates[this.market] = Math.max(base * 0.97, Math.min(base * 1.03, Number(rates[this.market]) + (Math.random() - 0.5) * base * 0.006));
        constants_1.setFxRates(rates);
    }
    // P5 A股新股首日集合（挂牌当日 ±44% 带宽，次日自然出集合）
    getIpoFirstDaySymbols() {
        return [...this.stocks.values()].filter((s) => s.listedDay === this.gameDay).map((s) => s.symbol);
    }
    // ─── B1 指数影响全局：跨市场指数平均变化 → 市场情绪因子（指数涨 → 情绪升 → 全市场偏多） ───
    updateIndexFeedback() {
        const idx = this.getIndices();
        if (!idx || idx.length === 0)
            return;
        let sum = 0;
        for (const i of idx) {
            sum += Number(i.changePct) || 0;
        }
        const avg = sum / idx.length; // 平均指数涨跌幅（%）
        // 削弱系数：% 转小数 + 极弱反馈（一天最多 ~0.003，防正反馈自激爆炸）
        const target = this.clamp(avg * 0.0025, -0.05, 0.05);
        this.factors['市场情绪'] = (this.factors['市场情绪'] ?? 0) * 0.98 + target * 0.02;
    }
    // ─── 宏观反馈：股票表现反向影响宏观因子（双向联动，缓慢平滑防自激震荡） ───
    updateMacroFeedback() {
        const arr = [...this.stocks.values()];
        if (arr.length === 0)
            return;
        const upRatio = arr.filter((s) => (s.lastReturn ?? 0) > 0).length / arr.length;
        const senti = (upRatio - 0.5) * 0.12;
        const macroStocks = arr.filter((s) => ['银行', '券商与金融科技', '保险', '有色与材料', '能源与煤炭', '地产与基建', '航空航运与物流'].includes(s.industry));
        const macroRet = macroStocks.length
            ? macroStocks.reduce((a, s) => a + (s.lastReturn ?? 0), 0) / macroStocks.length
            : 0;
        const indRet = arr.reduce((a, s) => a + (s.lastReturn ?? 0), 0) / arr.length;
        // 平滑更新（当前值 96% + 反馈 4%），并限制在合理区间
        const setFactor = (name, target) => {
            const cur = this.factors[name] ?? 0;
            this.factors[name] = this.clamp(cur * 0.96 + target * 0.04, -0.5, 0.5);
        };
        setFactor('市场情绪', senti * 2);
        setFactor('宏观经济', macroRet * 8);
        setFactor('行业景气', indRet * 8);
    }
    // ─── 指数体系：按成分股实时计算（基准点位 × 成分平均涨跌） ───
    getIndices() {
        // 三服务器：仅显示本市场指数
        const defs = [
            { code: '000001', name: '上证指数', base: 3100, market: 'CN', filter: () => true },
            { code: '399001', name: '深证成指', base: 10500, market: 'CN', filter: (s) => /^(000|002|300)/.test(s.code || '') },
            { code: '399006', name: '创业板指', base: 2200, market: 'CN', filter: (s) => /^300/.test(s.code || '') },
            { code: '000688', name: '科创50', base: 950, market: 'CN', filter: (s) => /^688/.test(s.code || '') },
            { code: '399999', name: '中证文娱', base: 1200, market: 'CN', filter: (s) => /^(G|V)/.test(s.symbol) },
            // B1 多市场指数
            { code: 'HSI', name: '恒生指数', market: 'HK', base: 18500, filter: (s) => s.market === 'HK' },
            { code: 'NDX', name: '纳斯达克', market: 'US', base: 16500, filter: (s) => s.market === 'US' && /^(U[1-4])/.test(s.symbol) },
            { code: 'DJI', name: '道琼斯', market: 'US', base: 38500, filter: (s) => s.market === 'US' && /^(U[5-8])/.test(s.symbol) },
        ];
        return defs.filter((d) => d.market === this.market || (d.market === 'CN' && this.market === 'CN')).map((d) => {
            const members = [...this.stocks.values()].filter((st) => d.filter(st));
            // Phase C: 自由流通市值加权（hash 稳定流通股本 × 价格 × 新股阶梯纳入权重）
            let weightedNow = 0;
            let weightedPrev = 0;
            for (const st of members) {
                const floatShares = this.floatSharesOf(st);
                const w = this.indexInclusionWeight(st);
                weightedNow += Number(st.price) * floatShares * w;
                const prev = Number(st.prevClose) || Number(st.dayOpen) || Number(st.price) || 1;
                weightedPrev += prev * floatShares * w;
            }
            if (weightedPrev <= 0)
                return { code: d.code, name: d.name, value: d.base, changePct: 0, members: members.length };
            // 除数法保持点位连续：divisor 每日收盘重算，新股阶梯纳入时也不会跳变
            if (!this.indexDivisors[d.code] || !Number.isFinite(this.indexDivisors[d.code])) {
                this.indexDivisors[d.code] = weightedNow / d.base;
            }
            const value = Number((weightedNow / this.indexDivisors[d.code]).toFixed(2));
            const change = (weightedNow / weightedPrev - 1) * 100;
            return {
                code: d.code,
                name: d.name,
                value,
                changePct: Number(change.toFixed(2)),
                members: members.length,
            };
        });
    }
    // Phase C: hash 稳定流通股本（万股，8000~12000）——公共 symbolHash（原内联循环上界取自 symbol.length）
    floatSharesOf(st) {
        if (st.floatShares && Number(st.floatShares) > 0)
            return Number(st.floatShares);
        st.floatShares = 8000 + (constants_1.symbolHash(st.symbol) % 4000);
        return st.floatShares;
    }
    // Phase C: 新股阶梯纳入——上市次日起 5 个游戏日内权重 0→1 线性（避免指数跳变，teams 定稿）
    indexInclusionWeight(st) {
        const listed = Number(st.listedDay);
        if (!Number.isFinite(listed) || listed <= 0)
            return 1; // 老股（无 listedDay 记录）全额权重
        const days = Number(this.gameDay) - listed;
        if (days <= 0)
            return 0;
        return Math.min(1, Math.max(0, (days - 1) / 5));
    }
    // S2 交易时段时间映射：0-119 → 9:30-11:30；120-239 → 13:00-15:00（真实A股时段）
    calendarState: {date?:string;closedDate?:string;processedMinute?:string;initializedDay?:number;lastAuctionDay?:number;closing?:{day:number;prices:Record<string,number>;advanced:boolean};archiveJoin?:ArchiveJoin} = {};
    private archive: ReturnType<typeof archiveCalendar>;
    private prepareArchiveCalendar(session: string, remember = true) {
        this.archive = archiveCalendar(this.market as any, this.stocks.values(), session, this.gameDay, this.calendarState.archiveJoin);
        if (remember && this.archive) this.calendarState.archiveJoin = this.archive.join;
    }
    applyCalendarNightShock(impact: number) {
        for(const stock of this.stocks.values())if(stock.pendingCalendarOpen>0){
            let price=Math.max(.5,stock.pendingCalendarOpen*(1+impact));
            const band=this.cnBandOf({...stock,prevClose:stock.pendingCalendarPrevClose??stock.prevClose});
            if(band)price=this.clamp(price,band.down,band.up);stock.pendingCalendarOpen=price;
        }
    }
    async bindCalendarDate(date: string) {
        this.calendarState ||= {};
        if(this.calendarState.date===date)return;
        const rows=[];
        for(const [symbol,stock] of this.stocks) {
            for(const [timeframe,key,history] of [['1min','current1min','kline1min'],['5min','current5min','kline5min'],['daily','currentDaily','klineDaily']]) {
                const bar=stock[key];
                if (bar) {
                    const saved = stock[history], last = saved[saved.length-1];
                    if (last && +new Date(last.time) === +new Date(bar.time)) saved.pop();
                    saved.push(bar);
                    if (this.klineRepo?.create) rows.push(this.klineRepo.create({symbol,timeframe,...bar}));
                    stock[key] = null;
                }
            }
            if(stock.pendingCalendarPrevClose>0){stock.prevClose=stock.pendingCalendarPrevClose;delete stock.pendingCalendarPrevClose;}
            if(stock.pendingCalendarOpen>0){stock.price=stock.pendingCalendarOpen;delete stock.pendingCalendarOpen;}
            stock.dayOpen=stock.price;stock.dayHigh=stock.price;stock.dayLow=stock.price;
            stock.dayVolume=0;stock.dayAmount=0;stock.prevTickPrice=stock.price;
        }
        if(rows.length)await persistCandleBatches(this.klineRepo,rows);
        if (!this.calendarState.date) this.prepareArchiveCalendar(date);
        this.calendarState.date=date;
    }
    tradingTime(day, minute) {
        if(this.calendarState?.date)return realTradingTime(this.market as any,this.calendarState?.date,minute);
        return gameTradingTime(this.market, day, minute);
    }
    setTradingMinute(minute: number) {
        for (const stock of this.stocks.values()) stock.minuteCounter = minute;
    }
    updateKlines(stock) {
        // 每 tick 即 1 分钟（TICKS_PER_DAY=240=A股真实交易分钟数），minuteCounter 每天 0 起
        const minute = stock.minuteCounter;
        const price = stock.price;
        const volume = stock.lastVolume;
        // 1min：用起始分钟索引判断（原实现用 getMinutes() 每小时回绕，产生重复时间戳）
        if (!stock.current1min || stock.current1min.startMinute !== minute) {
            if (stock.current1min) {
                stock.kline1min.push(stock.current1min);
                if (stock.kline1min.length > HISTORY_CACHE_LIMITS['1min'])
                    stock.kline1min.shift();
            }
            // 价格连续性：新 bar 的 open = 上一条 close（相邻 bar 区间自然交叠，消除图表割裂）
            const previousBar=stock.kline1min[stock.kline1min.length-1];
            const firstCalendarBar=this.calendarState?.date&&(!previousBar||exchangeParts(this.market as any,new Date(previousBar.time)).date!==this.calendarState.date);
            const prevClose1 = (minute === 0 || firstCalendarBar) && Number(stock.dayOpen) > 0 ? Number(stock.dayOpen)
                : stock.kline1min.length > 0 ? Number(stock.kline1min[stock.kline1min.length - 1].close) : price;
            stock.current1min = {
                startMinute: minute,
                time: this.tradingTime(this.gameDay, minute),
                open: prevClose1, high: Math.max(prevClose1, price), low: Math.min(prevClose1, price), close: price, volume: 0,
            };
        }
        const k1 = stock.current1min;
        k1.high = Math.max(k1.high, price);
        k1.low = Math.min(k1.low, price);
        k1.close = price;
        k1.volume += volume;
        const fiveIdx = Math.floor(minute / 5);
        // 5min：用起始五分钟索引判断（原实现用 getMinutes() 回绕，每个周期错误新建 bar）
        if (!stock.current5min || stock.current5min.startFiveIdx !== fiveIdx) {
            if (stock.current5min) {
                stock.kline5min.push(stock.current5min);
                if (stock.kline5min.length > HISTORY_CACHE_LIMITS['5min'])
                    stock.kline5min.shift();
            }
            stock.current5min = {
                startFiveIdx: fiveIdx,
                time: this.tradingTime(this.gameDay, fiveIdx * 5),
                open: k1.open, high: k1.high, low: k1.low, close: price, volume: 0,
            };
        }
        const k5 = stock.current5min;
        const range = unifiedInstruments.has(stock.symbol)
            ? intrabarRange(stock, this.market, tradingMinutesFor(this.market), k1.open, price, this.randn.bind(this))
            : {high:Math.max(k1.open,price),low:Math.min(k1.open,price)};
        const band = this.cnBandOf?.(stock);
        k1.high = Math.max(k1.high, band ? Math.min(band.up, range.high) : range.high);
        k1.low = Math.min(k1.low, band ? Math.max(band.down, range.low) : range.low);
        stock.dayHigh = Math.max(stock.dayHigh, k1.high);
        stock.dayLow = Math.min(stock.dayLow, k1.low);
        k5.high = Math.max(k5.high, k1.high);
        k5.low = Math.min(k5.low, k1.low);
        k5.close = price;
        k5.volume += volume;
        if (!stock.currentDaily) {
            stock.currentDaily = {
                time: this.calendarState?.date ? exchangeTime(this.market as any,this.calendarState?.date,0) : new Date(2024, 0, 1 + this.gameDay),
                open: stock.dayOpen, high: stock.dayHigh, low: stock.dayLow, close: price, volume: stock.dayVolume,
            };
        }
        else {
            stock.currentDaily.high = stock.dayHigh;
            stock.currentDaily.low = stock.dayLow;
            stock.currentDaily.close = price;
            stock.currentDaily.volume = stock.dayVolume;
        }
    }
    // S1 从 klines 表恢复历史（1min/5min/daily + gameDay + 价格）
    // P1 全生命周期历史：按上市日补齐 2024-01-01（游戏纪元）之前的日线历史
    // 随机游走 + 漂移校准到既有首根日线开盘价，保证与游戏内历史无缝衔接；只落库一次（存在即跳过）
    async seedUnifiedHistory() {
        const batch = [];
        const realDates = this.calendarState.date ? completedTradingDates(this.market as any, 120, exchangeTime(this.market as any, this.calendarState.date, 0)) : null;
        const historicalTime = (day: number, minute: number) => realDates
            ? realTradingTime(this.market as any, realDates[day - (this.gameDay - 120)], minute)
            : this.tradingTime(day, minute);
        for (const stock of this.stocks.values()) {
            const instrument = unifiedInstruments.get(stock.symbol);
            if (!instrument || stock.klineDaily.length || !/^(R|NX)/.test(stock.symbol)) continue;
            // New listings receive bounded synthetic history. Existing prices and history are untouched.
            const daily = []; let close = stock.price;
            for (let day = this.gameDay - 1; day >= this.gameDay - 120; day--) {
                const move = Math.max(-.08, Math.min(.08, heavyTail(this.randn.bind(this)) * instrument.volatility));
                const open = close / (1 + move), wick = Math.abs(this.randn()) * instrument.volatility * .15;
                daily.unshift({ time: historicalTime(day, 0), open, close,
                    high: Math.max(open, close) * (1 + wick), low: Math.min(open, close) * (1 - wick),
                    volume: Math.floor(stock.baseVolume * tradingMinutesFor(this.market)) }); close = open;
            }
            stock.klineDaily = daily;
            const minutes = []; close = stock.price;
            const length = realDates ? exchangeSessions(this.market as any, realDates[realDates.length-1]).reduce((sum,[start,end]) => sum+end-start,0) : tradingMinutesFor(this.market);
            for (let minute = length - 1; minute >= 0; minute--) {
                const move = heavyTail(this.randn.bind(this)) * instrument.volatility / Math.sqrt(length);
                const open = close / (1 + move);
                minutes.unshift({ time: historicalTime(this.gameDay - 1, minute), open, close,
                    high: Math.max(open, close), low: Math.min(open, close), volume: stock.baseVolume }); close = open;
            }
            stock.kline1min = minutes;
            for (const bar of daily) batch.push({ symbol: stock.symbol, timeframe: 'daily', ...bar });
            for (const bar of minutes) batch.push({ symbol: stock.symbol, timeframe: '1min', ...bar });
            for (let i = 0; i < minutes.length; i += 5) {
                const group = minutes.slice(i, i + 5);
                const bar = { time: group[0].time, open: group[0].open, close: group[group.length - 1].close,
                    high: Math.max(...group.map(b => b.high)), low: Math.min(...group.map(b => b.low)), volume: group.reduce((sum, b) => sum + b.volume, 0) };
                stock.kline5min.push(bar); batch.push({ symbol: stock.symbol, timeframe: '5min', ...bar });
            }
        }
        for (let offset = 0; offset < batch.length; offset += 500) await this.klineRepo.save(batch.slice(offset, offset + 500));
        if (batch.length) this.logger.log(`统一股票池已补齐 ${batch.length} 根合成历史K线；旧行情未改写`);
    }
    async generatePreHistoryForAll() {
        const legacyBase = new Date(2024, 0, 1).getTime();
        const batch = [];
        let total = 0;
        for (const stock of this.stocks.values()) {
            if (/^(R|NX)/.test(stock.symbol) && unifiedInstruments.has(stock.symbol)) continue;
            if (!stock.klineDaily || stock.klineDaily.length === 0)
                continue;
            const oldest = new Date(stock.klineDaily[0].time).getTime();
            const realCalendar = !!this.calendarState.date;
            const BASE = realCalendar ? Date.parse(exchangeParts(this.market as any,new Date(oldest)).date+'T12:00:00Z') : legacyBase;
            const listYear = parseInt((stock.listDate || '2010').slice(0, 4), 10) || 2010;
            // 旧的日线补齐仍按工作日近似；实时模式锚定首根已有日线，虚拟模式沿用 2024 起点。
            let tradingDays = 0;
            for (let t = realCalendar ? new Date(Date.UTC(listYear,0,1,12)) : new Date(listYear, 0, 1); t.getTime() < BASE; realCalendar ? t.setUTCDate(t.getUTCDate()+1) : t.setDate(t.getDate() + 1)) {
                const wd = realCalendar ? t.getUTCDay() : t.getDay();
                if (wd !== 0 && wd !== 6)
                    tradingDays++;
            }
            if (tradingDays <= 0)
                continue;
            tradingDays = Math.min(tradingDays, 9000);
            // 从窗口起点向前回推 tradingDays 个工作日（上限 9000 天≈34 年）。
            const dates = [];
            const cursor = realCalendar ? new Date(BASE-86400000) : new Date(2023, 11, 31);
            while (dates.length < tradingDays) {
                const wd = realCalendar ? cursor.getUTCDay() : cursor.getDay();
                if (wd !== 0 && wd !== 6)
                    dates.push(realCalendar ? exchangeTime(this.market as any,cursor.toISOString().slice(0,10),0) : new Date(cursor));
                if(realCalendar)cursor.setUTCDate(cursor.getUTCDate()-1);else cursor.setDate(cursor.getDate() - 1);
            }
            dates.reverse();
            if (oldest <= dates[0].getTime())
                continue; // 已有更早历史
            const needDates = dates.filter((x) => x.getTime() < oldest);
            if (needDates.length === 0)
                continue;
            const target = Number(stock.klineDaily[0].open) || Number(stock.price);
            const cfg = this.poolBySymbol.get(stock.symbol);
            const startPrice = Number(cfg && cfg.initialPrice) || Number(stock.price) || target;
            const n = needDates.length;
            const drift = n > 0 ? Math.pow(Math.max(0.05, target) / Math.max(0.05, startPrice), 1 / n) - 1 : 0;
            const sigmaDaily = Math.min(0.05, Math.max(0.008, Number(cfg && cfg.sigma || 0.02) * 3));
            const dailyVolume = (stock.baseVolume || 8000) * tradingMinutesFor(this.market);
            let prev = startPrice;
            const bars = [];
            for (const dt of needDates) {
                const ret = drift + sigmaDaily * this.randn();
                const open = prev;
                const close = Math.max(0.1, open * (1 + ret));
                const high = Math.max(open, close) * (1 + Math.abs(this.randn()) * sigmaDaily * 0.5);
                const low = Math.min(open, close) * (1 - Math.abs(this.randn()) * sigmaDaily * 0.5);
                const vol = Math.round(dailyVolume * (0.5 + Math.random()));
                bars.push({ time: dt, open: Number(open.toFixed(2)), high: Number(high.toFixed(2)), low: Number(low.toFixed(2)), close: Number(close.toFixed(2)), volume: vol });
                prev = close;
            }
            // 无缝衔接：整体缩放使末根 close = 既有首根 open
            if (bars.length > 0) {
                const lastClose = bars[bars.length - 1].close;
                const firstOpen = Number(stock.klineDaily[0].open);
                if (lastClose > 0 && firstOpen > 0) {
                    const scale = firstOpen / lastClose;
                    for (const b of bars) {
                        b.open = Number((b.open * scale).toFixed(2));
                        b.high = Number((b.high * scale).toFixed(2));
                        b.low = Number((b.low * scale).toFixed(2));
                        b.close = Number((b.close * scale).toFixed(2));
                    }
                }
                stock.klineDaily = [...bars, ...stock.klineDaily];
                for (const b of bars) {
                    try {
                        batch.push(this.klineRepo.create({
                            symbol: stock.symbol, timeframe: 'daily',
                            time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
                        }));
                    }
                    catch (e) { }
                }
                total += bars.length;
                this.logger.log('全生命周期历史: ' + stock.symbol + ' 补 ' + bars.length + ' 根日线（自 ' + (stock.listDate || '上市') + '）');
            }
        }
        // SECURITY: 40 万行一次性 save 会触发 Maximum call stack size exceeded，按 2000 行分批落库
        if (batch.length > 0) {
            const CHUNK = 2000;
            let saved = 0;
            for (let i = 0; i < batch.length; i += CHUNK) {
                const chunk = batch.slice(i, i + CHUNK);
                try {
                    await this.klineRepo.save(chunk);
                    saved += chunk.length;
                }
                catch (e) {
                    this.logger.error('全生命周期日线落库失败（批次 ' + i + '）: ' + (e && e.message ? e.message : e));
                }
            }
            this.logger.log('全生命周期日线落库完成: ' + saved + '/' + batch.length);
        }
        this.logger.log('全生命周期历史补齐完成，共 ' + total + ' 根日线');
    }
    restoreFromHistory(rows, symbol?: string) {
        const BASE = new Date(2024, 0, 1).getTime();
        const DAY_MS = 86400000;
        const byStock = {};
        for (const r of rows) {
            if (!byStock[r.symbol])
                byStock[r.symbol] = { '1min': [], '5min': [], daily: [] };
            const bar = {
                time: new Date(r.time),
                open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume,
            };
            if (r.timeframe === '1min') byStock[r.symbol]['1min'].push(bar);
            else if (r.timeframe === '5min') byStock[r.symbol]['5min'].push(bar);
            else byStock[r.symbol].daily.push(bar);
        }
        const dedupe = (arr) => {
            return [...new Map(arr.map(b => [new Date(b.time).getTime(), b])).values()];
        };
        let maxDay = -1;
        for (const st of this.stocks.values()) {
            if (symbol && st.symbol !== symbol) continue;
            const h = byStock[st.symbol] || { '1min': [], '5min': [], daily: [] };
            st.kline1min = dedupe(h['1min']);
            st.kline5min = dedupe(h['5min']);
            st.klineDaily = dedupe(h.daily);
            for (const d of st.klineDaily) {
                const day = Math.floor((new Date(d.time).getTime() - BASE) / DAY_MS);
                if (day > maxDay)
                    maxDay = day;
            }
        }
        this.gameDay = symbol ? Math.max(this.gameDay, maxDay + 1) : maxDay + 1;
    }
    async endOfDay(skipPersist = false) {
        // 内在价值每日微增（基本面缓慢向好，泡沫度相对下降）
        for (const st of this.stocks.values()) {
            st.intrinsic = (Number(st.intrinsic) || Number(st.price)) * 1.001;
        }
        const batchKlines = [];
        // P1 隔夜跳空：每市场每夜一次的市场级冲击（先于个股循环计算，全市场共享）
        const overnightMarketShock = market_math_1.drawOvernightMarketShock(undefined, this.randn.bind(this));
        for (const stock of this.stocks.values()) {
            const closedStats={prevClose:stock.prevClose,dayOpen:stock.dayOpen,dayHigh:stock.dayHigh,dayLow:stock.dayLow,dayVolume:stock.dayVolume,dayAmount:stock.dayAmount,lastAmount:stock.lastAmount};
            // S1 持久化：1min / 5min / daily 全部落库（重启可恢复历史）
            const persistBar = (timeframe, bar) => {
                try {
                    batchKlines.push(this.klineRepo.create({
                        symbol: stock.symbol,
                        timeframe,
                        time: bar.time,
                        open: bar.open,
                        high: bar.high,
                        low: bar.low,
                        close: bar.close,
                        volume: bar.volume,
                    }));
                } catch (e) { }
            };
            if (stock.current1min) {
                stock.kline1min.push(stock.current1min);
                // FIX(K线重复): 不再单独落库，统一由下方「当天完整落库」写入，避免最后一根 1min 被重复落库
                stock.current1min = null;
            }
            if (stock.current5min) {
                stock.kline5min.push(stock.current5min);
                stock.current5min = null;
            }
            if (stock.currentDaily) {
                stock.klineDaily.push(stock.currentDaily);
                if (stock.klineDaily.length > HISTORY_CACHE_LIMITS.daily) stock.klineDaily.shift();
                if (!skipPersist)
                    persistBar('daily', stock.currentDaily);
                stock.currentDaily = null;
            }
            if (stock.kline1min.length > HISTORY_CACHE_LIMITS['1min']) stock.kline1min.splice(0, stock.kline1min.length - HISTORY_CACHE_LIMITS['1min']);
            if (stock.kline5min.length > HISTORY_CACHE_LIMITS['5min']) stock.kline5min.splice(0, stock.kline5min.length - HISTORY_CACHE_LIMITS['5min']);
            // P1 隔夜跳空模型：昨收=今日收盘，开盘=昨收×(1+缺口)；缺口写入 lastReturn 让 GARCH 感知隔夜冲击
            // 市场级冲击×个股β + 个股级厚尾冲击；CN 受 ±10% 涨跌停约束（涨停/跌停开盘标记）
            const lastClose = stock.price;
            stock.prevClose = lastClose;
            const overnightCfg = this.poolBySymbol.get(stock.symbol) || {};
            const overnight = market_math_1.drawOvernightGap({
                symbol: stock.symbol,
                market: overnightCfg.market || this.market,
                beta: Math.max(0.4, Math.min(2.5, (Number(overnightCfg.sigma) || 0.02) / 0.02)),
            }, overnightMarketShock, undefined, this.randn.bind(this));
            let gappedOpen = Math.max(0.5, lastClose * (1 + overnight.gap));
            // P1-15: 开盘价写回前按涨跌停夹紧（与引擎/委托校验同基准，prevClose 已更新为 lastClose）——
            // 原实现不夹紧：新股首日（±44%）/旧口径下可写出越带开盘价；HK/US 仍走 market-math 的 ±25% 缺口口径
            const openBand = this.cnBandOf(stock);
            if (openBand)
                gappedOpen = this.clamp(gappedOpen, openBand.down, openBand.up);
            stock.price = gappedOpen;
            stock.dayOpen = gappedOpen;
            stock.lastReturn = overnight.gap;
            stock.prevTickPrice = gappedOpen;
            if (overnight.tag) {
                this.logger.warn(`[隔夜] ${stock.symbol} ${overnight.tag} ${(overnight.gap * 100).toFixed(2)}%`);
            }
            if(this.calendarState?.date){stock.pendingCalendarPrevClose=lastClose;stock.pendingCalendarOpen=stock.price;stock.price=lastClose;stock.prevTickPrice=lastClose;}
            stock.dayHigh = stock.price;
            stock.dayLow = stock.price;
            stock.dayVolume = 0;
            stock.dayAmount = 0;
            stock.lastAmount = 0;
            stock.minuteCounter = 0;
            stock.isTrending = false;
            stock.trendCounter = 0;
            stock.trendDirection = 0;
            stock.trendAccumulated = 0;
            if(this.calendarState?.date)Object.assign(stock,closedStats);
        }
        // S1 补：当天完整 1min/5min 落库（current 只是最后一根，完整历史必须全量）
        if (!skipPersist) {
            const dayStart = this.calendarState?.date ? exchangeTime(this.market as any,this.calendarState?.date,0).getTime() : new Date(2024, 0, 1 + this.gameDay).getTime();
            for (const stock of this.stocks.values()) {
                for (const bar of stock.kline1min) {
                    if (new Date(bar.time).getTime() >= dayStart) {
                        try {
                            batchKlines.push(this.klineRepo.create({
                                symbol: stock.symbol, timeframe: '1min',
                                time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
                            }));
                        } catch (e) { }
                    }
                }
                for (const bar of stock.kline5min) {
                    if (new Date(bar.time).getTime() >= dayStart) {
                        try {
                            batchKlines.push(this.klineRepo.create({
                                symbol: stock.symbol, timeframe: '5min',
                                time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
                            }));
                        } catch (e) { }
                    }
                }
            }
        }
        // 批量写入（daily + 当天完整 1min/5min）
        if (batchKlines.length > 0) {
            try {
                await persistCandleBatches(this.klineRepo, batchKlines);
            } catch (e) {
                this.logger.error('K线落库失败（第1次）: ' + (e && e.message ? e.message : e));
                try {
                    await persistCandleBatches(this.klineRepo, batchKlines);
                } catch (e2) {
                    this.logger.error('K线落库失败（重试仍失败，今日K线可能丢失）: ' + (e2 && e2.message ? e2.message : e2));
                }
            }
        }
        // ─── P3 每日基本面管线：行业周期演化 → 基本面演化/PEAD 递减 → 宏观日历 → 新闻持久影响衰减 ───
        this.evolveIndustryCycles();
        this.evolveFundamentalsDaily();
        this.runMacroCalendar();
        this.applyPersistentNewsImpacts();
        // ─── P4 AI 对手盘：每日净值快照 + 大单净流入清零（次日重新统计） ───
        this.markAiEquityDaily();
        this.bigOrderFlow.clear();
        // ─── P5 动态汇率：HK/US 每日随机游走（±3% 波动带） ───
        this.updateFxRate();
        this.updateMarketRegime();
        this.decayFactors();
        this.gameDay++;
    }
    updateMarketRegime() {
        const probs = constants_1.STATE_TRANSITIONS[this.marketRegime];
        const rand = Math.random();
        let cumulative = 0;
        for (const state of ['bull', 'bear', 'sideways']) {
            cumulative += probs[state];
            if (rand < cumulative) {
                this.marketRegime = state;
                break;
            }
        }
    }
    decayFactors() {
        for (const f of constants_1.FACTOR_NAMES) {
            this.factors[f] *= 0.95;
            this.factors[f] += (Math.random() - 0.5) * 0.008;
            this.factors[f] = this.clamp(this.factors[f], -0.2, 0.2);
        }
    }
    // ─── P3 每日基本面管线（endOfDay 调用） ───
    evolveIndustryCycles() {
        for (const [industry, phase] of this.industryCycles.entries()) {
            this.industryCycles.set(industry, fundamentals_1.nextCyclePhase(phase));
        }
    }
    evolveFundamentalsDaily() {
        for (const st of this.stocks.values()) {
            if (!st.fund)
                st.fund = fundamentals_1.initFundamentals();
            fundamentals_1.evolveFundamentals(st.fund, this.industryCycles.get(st.industry) || 'expansion', this.randn.bind(this));
            // 财报后漂移递减
            if (st.pead && st.pead.daysLeft > 0)
                st.pead.daysLeft--;
        }
    }
    // 宏观数据日历：CPI/PMI/议息/就业 定时披露，surprise 传导（市场因子 + 行业敏感度 + 数日持续）
    runMacroCalendar() {
        const day = this.gameDay;
        for (const ev of this.macroEvents) {
            if (ev.dueDay > day)
                continue;
            const roll = fundamentals_1.rollMacroEvent(ev, this.randn.bind(this));
            const surprise = roll.surprise;
            const bearishBoost = surprise < 0 ? 1.2 : 1.0;
            // 市场级因子：立即冲击 + 持久衰减（4 日几何衰减）
            this.applyFactorImpulse(ev.marketFactor, surprise * 0.02 * bearishBoost);
            this.newsImpacts.push({
                label: roll.name, mode: 'factor', factor: ev.marketFactor,
                initial: surprise * 0.012 * bearishBoost, daysLeft: 4, decay: 0.7,
            });
            // 行业敏感度传导：立即冲击 + 持久衰减
            let touched = 0;
            for (const st of this.stocks.values()) {
                const sens = ev.industries[st.industry];
                if (!sens)
                    continue;
                this.applyEventPrice(st, st.price * (1 + surprise * 0.004 * sens));
                touched++;
            }
            this.newsImpacts.push({
                label: roll.name + '·行业传导', mode: 'macro-industries',
                industries: ev.industries, initial: surprise * 0.0025 * bearishBoost, daysLeft: 4, decay: 0.7,
            });
            this.macroHistory.unshift({ ...roll, day });
            this.macroHistory = this.macroHistory.slice(0, 30);
            this.logger.warn(`🏛 [宏观] ${roll.name}: 预期 ${roll.expected} 实际 ${roll.actual}（surprise ${roll.surprise}，波及 ${touched} 只股票）`);
            ev.dueDay = day + ev.cadence;
        }
    }
    // 新闻因果链：持久影响档案按几何衰减逐日注入（利好利空的定价过程持续数日）
    applyPersistentNewsImpacts() {
        const totalDays = (imp) => Math.max(1, (Number(imp.totalDays) || Number(imp.daysLeft)));
        const keep = [];
        for (const imp of this.newsImpacts) {
            const total = totalDays(imp);
            const t = total - imp.daysLeft;
            const factor = imp.initial * fundamentals_1.newsDecayFactor(t, total, imp.decay);
            if (imp.mode === 'factor') {
                this.applyFactorImpulse(imp.factor, factor);
            }
            else if (imp.mode === 'industry' || imp.mode === 'macro-industries') {
                for (const st of this.stocks.values()) {
                    const sens = imp.mode === 'macro-industries' ? (imp.industries[st.industry] || 0) : (st.industry === imp.industry ? 1 : 0);
                    if (!sens)
                        continue;
                    this.applyEventPrice(st, st.price * (1 + factor * sens));
                }
            }
            else if (imp.mode === 'symbol' && imp.symbol) {
                const st = this.stocks.get(imp.symbol);
                if (st)
                    this.applyEventPrice(st, st.price * (1 + factor));
            }
            imp.daysLeft--;
            if (imp.daysLeft > 0)
                keep.push(imp);
        }
        this.newsImpacts = keep;
    }
    // P3 注册持久新闻影响：首日 40% 已即时冲击，剩余 60% 按几何衰减分摊到 duration 天
    registerNewsImpact(news, mode, target, initialDailyBase) {
        const duration = Math.max(1, Number(news.duration) || 1);
        const norm = (1 - 0.7) / (1 - Math.pow(0.7, duration)); // 每日首日归一化
        const entry: any = {
            label: news.title || '新闻',
            mode,
            initial: initialDailyBase * norm * 0.6,
            daysLeft: duration,
            totalDays: duration,
            decay: 0.7,
        };
        if (mode === 'industry')
            entry.industry = target;
        if (mode === 'symbol')
            entry.symbol = target;
        if (mode === 'factor')
            entry.factor = target;
        this.newsImpacts.push(entry);
    }
    getPrices() {
        const prices = {};
        for (const [sym, state] of this.stocks) {
            prices[sym] = state.price;
        }
        return prices;
    }
    // P2 滑点模型用：每 tick 同步个股波动率给撮合引擎
    getVolatilities() {
        const out = {};
        for (const [sym, state] of this.stocks) {
            out[sym] = state.volatility;
        }
        return out;
    }
    // ─── P2 做市商：双边报价 + 库存管理 + 波动率自适应价差，每 refreshTicks 撤换一次 ───
    refreshMarketMakers() {
        if (!this.engine)
            return;
        // P0-3: 成交回调统一注册（做市商库存 + AI 账本共用同一钩子，去掉原先只注册做市商回调的局部 gate）
        this.ensureVirtualFillHook();
        const currentTick = this.tickCount;
        const p = market_maker_1.MM_PARAMS;
        for (const mm of this.marketMakers) {
            for (const stock of this.stocks.values()) {
                const inv = Number(mm.inventory.get(stock.symbol)) || 0;
                const liquidity = this.clamp(Math.sqrt((Number(stock.avgVolume) || Number(stock.baseVolume) || 10000)
                    / Math.max(1, Number(stock.baseVolume) || 10000)), .5, 2);
                const q = market_maker_1.mmQuote(stock.price, stock.volatility, inv, { ...p, quoteSize: Math.round(p.quoteSize * liquidity) });
                const bidId = `MMB-${mm.id}-${stock.symbol}`;
                const askId = `MMA-${mm.id}-${stock.symbol}`;
                // 撤旧报价 → 挂新报价（TTL 到期由引擎 prune 兜底）
                this.engine.removeRestingOrder(stock.symbol, bidId);
                this.engine.removeRestingOrder(stock.symbol, askId);
                // R5-⑧ 库存风控：本单成交会把库存顶穿上限 → 只报卖边；会击穿下限 → 只报买边；
                // 区间内维持双边。判定用"当前库存 ± 本次报量"，避免贴在限额上时仍挂出越界的边。
                const canBid = inv + Number(q.size) <= MM_INVENTORY_LIMIT;
                const canAsk = inv - Number(q.size) >= -MM_INVENTORY_LIMIT;
                if (canBid)
                    this.engine.placeVirtualOrder(stock.symbol, 'buy', q.bid, q.size, currentTick + p.ttlTicks, { orderId: bidId, mmId: mm.id });
                if (canAsk)
                    this.engine.placeVirtualOrder(stock.symbol, 'sell', q.ask, q.size, currentTick + p.ttlTicks, { orderId: askId, mmId: mm.id });
                // 触及限额只打 debug（每 refreshTicks 一次，不刷屏）
                if (!canBid || !canAsk) {
                    this.logger.debug(`[MM库存风控] ${mm.id} ${stock.symbol} 库存=${inv} 报价量=${q.size}`
                        + `${canBid ? '' : ' 暂停买边(顶上限)'}${canAsk ? '' : ' 暂停卖边(触下限)'} 限额=±${MM_INVENTORY_LIMIT}`);
                }
            }
        }
    }
    onMmFill(f) {
        for (const mm of this.marketMakers) {
            if (mm.id !== f.mmId)
                continue;
            // R5-⑧: 成交载荷异常（NaN/非正）不得写进库存——NaN 会让后续"库存判断"全部失效
            const qty = Number(f.qty);
            if (!Number.isFinite(qty) || qty <= 0) {
                this.logger.warn(`做市商成交载荷异常，跳过库存更新: mm=${f.mmId} ${f.symbol} qty=${f.qty}`);
                return;
            }
            const cur = Number(mm.inventory.get(f.symbol)) || 0;
            // MM 挂 sell 被吃 → 库存减少；挂 buy 被吃 → 库存增加
            const next = cur + (f.side === 'sell' ? -qty : qty);
            // R5-⑧: 单笔成交（含跳空/大额成交）同样受上下限约束——越界即 clamp 回区间，
            // 否则一笔巨量成交就把库存顶出风控区间，下一轮报价的边判定失去意义
            const clamped = Math.max(-MM_INVENTORY_LIMIT, Math.min(MM_INVENTORY_LIMIT, next));
            if (clamped !== next) {
                this.logger.debug(`[MM库存风控] ${mm.id} ${f.symbol} 成交后库存 ${next} 越界，已收敛到 ${clamped}`);
            }
            mm.inventory.set(f.symbol, clamped);
            return;
        }
    }
    // P1: 昨收价映射（开盘集合竞价的参考基准）
    getPrevCloses() {
        const out = {};
        for (const [sym, state] of this.stocks) {
            out[sym] = Number(state.prevClose) || Number(state.dayOpen) || Number(state.price) || 1;
        }
        return out;
    }
    // Phase G-2: 机器人玩家的行情只读取数。
    // 为什么不直接把 stocks 提成 public：那是可写 Map，外部拿到就能改价改量（等于给假人开后门改行情）。
    // 这里只暴露"读"：标的池 + 最新价（非法/非正一律 undefined，由调用方跳过该标的）。
    getTradableSymbols(): string[] {
        return [...this.stocks.keys()];
    }
    getLastPrice(symbol: string): number | undefined {
        const st = this.stocks.get(symbol);
        const price = Number(st && st.price);
        return Number.isFinite(price) && price > 0 ? price : undefined;
    }
    getDayOpen(symbol: string): number | undefined {
        const st = this.stocks.get(symbol);
        const open = Number(st && st.dayOpen);
        return Number.isFinite(open) && open > 0 ? open : undefined;
    }
    // P1: 开盘集合竞价结果写回 dayOpen（今开 = 竞价开盘价）
    setAuctionDayOpens(auctionPrices) {
        for (const [sym, price] of Object.entries(auctionPrices)) {
            const st = this.stocks.get(sym);
            if (st && Number.isFinite(Number(price)) && Number(price) > 0) {
                st.dayOpen = Number(price);
            }
        }
    }
    // SECURITY: 全市场冲击写回引擎内部价格（原夜间事件只改 getPrices 返回副本，下一 tick 被覆盖失效）
    applyMarketwideShock(pct) {
        const factor = 1 + Number(pct);
        for (const st of this.stocks.values()) {
            this.applyEventPrice(st, Number(st.price) * factor);
            st.dayOpen = st.price;
        }
        this.logger.log('🌙 隔夜事件冲击全市场 ' + (Number(pct) * 100).toFixed(2) + '%（已写回内部价格）');
    }
    // 股票列表：名称/行业/现价/涨跌幅/今开/高低/成交量（用于前端行情列表）
    getStockList() {
        this.computeIndustryBubble();
        const list = [];
        for (const state of this.stocks.values()) {
            const floatShares = modeledFloatShares(state, this.market, tradingMinutesFor(this.market));
            const prevClose = Number(state.prevClose) || Number(state.dayOpen) || 1;
            const adj = this.adjFactors.get(state.symbol) || { factor: 1, series: [] };
            list.push({
                symbol: state.symbol,
                market: state.market || 'CN',
                adjFactor: Number(adj.factor),
                adjustmentSeries: adj.series.map((s) => ({ day: s.day, factor: s.factor })),
                name: state.name || state.symbol,
                code: state.code || '',
                listDate: state.listDate || '',
                description: state.description || '',
                industry: state.industry
                    || this.poolBySymbol.get(state.symbol)?.industry
                    || '综合',
                price: Number(state.price.toFixed(2)),
                changePct: Number((((state.price - prevClose) / prevClose) * 100).toFixed(2)),
                dayOpen: Number(state.dayOpen.toFixed(2)),
                dayHigh: Number(state.dayHigh.toFixed(2)),
                dayLow: Number(state.dayLow.toFixed(2)),
                dayVolume: state.dayVolume,
                dayAmount: Number(state.dayAmount) || 0,
                amountSource: 'simulated activity plus matched fills; background amount estimated from minute midpoint',
                volumeSource: 'simulated-plus-matched',
                relativeVolume: (Number(state.lastVolume) || 0) / Math.max(1, Number(state.avgVolume) || 1),
                modeledFloatShares: floatShares,
                modeledTurnoverPct: floatShares ? Number(state.dayVolume || 0) / floatShares * 100 : null,
                fundamentals: state.fund ? { ...state.fund } : null,
                intrinsic: Number(state.intrinsic) || null,
                previousClose: prevClose,
                priceLimits: this.cnBandOf(state),
            });
        }
        return list;
    }
    getKlines(symbol, timeframe) {
        const stock = this.stocks.get(symbol);
        if (!stock)
            return [];
        const withCurrent = (history, current) => {
            const bars = [...history];
            if (current) {
                const last = bars[bars.length - 1];
                if (last && +new Date(last.time) === +new Date(current.time)) bars.pop();
                bars.push(current);
            }
            return bars;
        };
        const project = (bars, daily) => this.archive ? bars.map(bar => this.archive.project(symbol, bar, daily)) : bars;
        const agg = (bars, group) => {
            const out = [];
            let cur = null;
            for (const b of bars) {
                const g = group(b.time);
                if (!cur || cur.g !== g) {
                    if (cur)
                        out.push(cur.bar);
                    cur = { g, bar: { time: b.time, ...(b.sourceTime ? {sourceTime: b.sourceTime} : {}),
                        open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume } };
                }
                else {
                    cur.bar.high = Math.max(cur.bar.high, b.high);
                    cur.bar.low = Math.min(cur.bar.low, b.low);
                    cur.bar.close = b.close;
                    cur.bar.volume += b.volume;
                }
            }
            if (cur)
                out.push(cur.bar);
            return out;
        };
        switch (timeframe) {
            case '1min':
                return project(withCurrent(stock.kline1min, stock.current1min), false);
            case '5min':
                return project(fiveMinuteHistory(withCurrent(stock.kline5min, stock.current5min),
                    withCurrent(stock.kline1min, stock.current1min)), false);
            case '60min': {
                const minutes = project(withCurrent(stock.kline1min, stock.current1min), false);
                return agg(minutes, time => Math.floor(+new Date(time) / 3_600_000));
            }
            case 'daily':
                return project(withCurrent(stock.klineDaily, stock.currentDaily), true);
            case 'weekly':
            case 'monthly': {
                const daily = project(withCurrent(stock.klineDaily, stock.currentDaily), true);
                return agg(daily, time => {
                    const date = new Date(time);
                    const civil = this.calendarState.date || this.archive
                        ? Date.parse(exchangeParts(this.market as any, date).date)
                        : Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
                    // 1970-01-05 was a Monday.
                    return timeframe === 'weekly' ? Math.floor((civil / 86_400_000 - 4) / 7) : new Date(civil).toISOString().slice(0, 7);
                });
            }
        }
    }
    // 单市场状态快照的显式契约：后三个字段由 market.service 聚合三市场状态时附加（见 MarketService.getState）
    getState(): MarketStateSnapshot {
        return {
            gameDay: this.gameDay,
            tickCount: this.tickCount,
            marketRegime: this.marketRegime,
            factors: { ...this.factors },
            hotTopics: [...this.hotTopics],
            // P3: 宏观数据日历（最近 30 条披露）与行业景气周期（供前端展示）
            macroHistory: [...this.macroHistory],
            industryCycles: { ...Object.fromEntries(this.industryCycles.entries()) },
            // P5: 动态汇率（HK/US 逐日演化，划转即时使用）
            fxRates: constants_1.getFxRates(),
            // P1: 本市场实时开市状态（含节假日历判断），供前端休市遮罩/下单禁用使用
            isTradingTime: constants_1.isTradingTimeFor(this.market),
            // Phase B: 盘后固定价格交易窗口（仅 CN 15:00-15:30）
            isPostCloseTrading: constants_1.afterHoursStageFor(this.market) !== null,
        };
    }
    applyFactorImpulse(factor, impact) {
        if (this.factors[factor] !== undefined) {
            this.factors[factor] += impact;
            this.factors[factor] = this.clamp(this.factors[factor], -0.2, 0.2);
        }
    }
    // Every news/report shock uses the same daily band and observable candle state.
    applyEventPrice(stock: any, proposedPrice: number) {
        const before = Number(stock.price);
        if (!(before > 0) || !Number.isFinite(proposedPrice)) return;
        // Daily macro/news processing runs after the closing candles are final.
        // Accumulate its relative move in the next open, preserving that close.
        if (this.calendarState?.date && stock.pendingCalendarOpen > 0) {
            const reference = stock.pendingCalendarPrevClose ?? before;
            const band = this.cnBandOf({...stock, prevClose: reference});
            let next = Math.max(0.5, stock.pendingCalendarOpen * proposedPrice / before);
            if (band) next = this.clamp(next, band.down, band.up);
            stock.pendingCalendarOpen = next;
            stock.lastReturn = next / reference - 1;
            return;
        }
        const band = this.cnBandOf(stock);
        let next = Math.max(0.5, proposedPrice);
        if (band) next = this.clamp(next, band.down, band.up);
        stock.price = next;
        stock.lastReturn = next / before - 1;
        stock.prevTickPrice = next;
        stock.dayHigh = Math.max(Number(stock.dayHigh) || next, next);
        stock.dayLow = Math.min(Number(stock.dayLow) || next, next);
        // Closed-session events affect the next opening, not the previous bar's
        // volume. During a minute, keep all observable aggregates consistent.
        const extra = stock.current1min ? eventVolumeIncrement(stock, this.market, tradingMinutesFor(this.market), before, next) : 0;
        if (extra) {
            stock.lastVolume = (Number(stock.lastVolume) || 0) + extra;
            stock.dayVolume = (Number(stock.dayVolume) || 0) + extra;
            stock.dayAmount = (Number(stock.dayAmount) || 0) + extra * (before + next) / 2;
            stock.lastAmount = (Number(stock.lastAmount) || 0) + extra * (before + next) / 2;
        }
        for (const bar of [stock.current1min, stock.current5min, stock.currentDaily]) {
            if (!bar) continue;
            bar.close = next;
            bar.high = Math.max(Number(bar.high) || next, next);
            bar.low = Math.min(Number(bar.low) || next, next);
            bar.volume = (Number(bar.volume) || 0) + extra;
        }
    }
    // ─── P3 财报基本面模型：按个股披露日历触发；surprise = 披露增速 vs 分析师一致预期 ───
    // 五档分级（大超/略超/符合/略低/大低）→ 披露日跳空 + 财报后漂移(PEAD 5日) + 一致预期修正
    generateReports() {
        const due = [];
        for (const st of this.stocks.values()) {
            if (!st.fund)
                st.fund = fundamentals_1.initFundamentals();
            if (st.nextReportDay === undefined || st.nextReportDay === null || st.nextReportDay > this.gameDay)
                continue;
            due.push(st);
        }
        for (const st of due) {
            const quarter = 'Q' + (1 + (Math.floor(this.gameDay / 45) % 4));
            const report: any = fundamentals_1.makeEarningsReport(st.fund, this.gameDay, quarter, this.randn.bind(this));
            const cls = report.surpriseClass;
            // 披露日跳空（分级）+ 财报后漂移 + 一致预期修正
            const shock = fundamentals_1.earningsShock(cls);
            this.applyEventPrice(st, st.price * (1 + shock));
            // Selected earnings events had median volume 3.37x; shrink its square
            // root to a bounded pulse instead of treating all news as that extreme.
            st.eventVolumeState = { boost: 1.84, remaining: 30 };
            st.pead = { mag: fundamentals_1.peadDaily(cls), daysLeft: 5 };
            fundamentals_1.reviseConsensus(st.fund, cls);
            // 分红与盈利能力挂钩：高净利率公司更大概率派现，派现额随利润放大
            const dividendProb = st.fund.netMargin > 0.10 ? 0.5 : st.fund.netMargin > 0.05 ? 0.3 : 0.12;
            if (Math.random() < dividendProb) {
                const perShare = Number(Math.max(0.1, 0.3 + st.fund.netMargin * 8).toFixed(2));
                this.recordDividend(st.symbol, perShare, this.gameDay);
                report.dividend = perShare;
            }
            else {
                report.dividend = 0;
            }
            report.company = st.name;
            report.code = st.code;
            report.symbol = st.symbol;
            report.industryPhase = this.industryCycles.get(st.industry) || 'expansion';
            // 下一披露日：约一个季度（45±随机游戏日，错峰披露）
            st.nextReportDay = this.gameDay + 45 + Math.floor(Math.random() * 25);
            const list = this.reports.get(st.symbol) || [];
            list.push(report);
            this.reports.set(st.symbol, list);
            this.logger.log(`📊 [财报] ${st.symbol} ${report.surpriseLabel}（增速 ${(report.revenueGrowth * 100).toFixed(1)}% vs 预期 ${(report.consensusGrowth * 100).toFixed(1)}%，冲击 ${(shock * 100).toFixed(2)}%）`);
        }
        return due.length;
    }
    getReports(symbol) {
        return symbol ? (this.reports.get(symbol) || []) : [...this.reports.values()].flat();
    }
    // ─── 玩法：每天开盘刷新（热点/IPO/黑天鹅），由 market.service 在 tickCounter===0 调用 ───
    async startNewDay() {
        this.maybeBurstBubble();
        this.refreshHotTopics();
        const ipo = await this.maybeListIPO();
        const swan = this.maybeBlackSwan();
        this.dayEvents = { ipo, swan };
    }
    getDayEvents() {
        const e = this.dayEvents;
        this.dayEvents = null;
        return e;
    }
    // 热点题材：60% 概率生成 1-2 个热点板块（持续 1-3 天）
    refreshHotTopics() {
        const today = this.gameDay;
        // 移除到期热点
        this.hotTopics = this.hotTopics.filter((h) => h.day + h.duration > today);
        // 生成新热点
        if (this.hotTopics.length < 2 && Math.random() < 0.6) {
            const industries = [...new Set([...this.stocks.values()].map((x) => x.industry).filter(Boolean))];
            if (industries.length > 0) {
                const count = Math.random() < 0.4 ? 2 : 1;
                for (let i = 0; i < count; i++) {
                    const industry = industries[Math.floor(Math.random() * industries.length)];
                    if (!this.hotTopics.some((h) => h.industry === industry)) {
                        this.hotTopics.push({
                            industry,
                            strength: 0.3 + Math.random() * 0.3,
                            day: today,
                            duration: 1 + Math.floor(Math.random() * 3),
                        });
                    }
                }
            }
        }
    }
    // IPO：每 30 天上市 1-2 只新股（首日高波动）
    async maybeListIPO() {
        // 重启后清理已上市的（防止重复上市 UNIQUE 冲突）
        this.ipoQueue = this.ipoQueue.filter((cfg) => cfg && !this.stocks.has(cfg.symbol));
        if (this.ipoQueue.length === 0 || this.gameDay < this.nextIpoDay)
            return null;
        const count = Math.min(2, this.ipoQueue.length);
        const listed = [];
        for (let i = 0; i < count; i++) {
            const cfg = this.ipoQueue.shift();
            if (!cfg)
                break;
            const price = Number(cfg.initialPrice);
            // SECURITY: 落库失败不能产生 unhandledRejection 崩进程，改为记录并继续
            try {
                await this.createStockInMemory(cfg, price);
            } catch (e) {
                this.logger.error('IPO 落库失败: ' + cfg.symbol + ' ' + (e && e.message ? e.message : e));
                continue;
            }
            // 首日高波动
            const st = this.stocks.get(cfg.symbol);
            if (st)
                st.volatility = Number(cfg.sigma) * 1.6;
            listed.push(cfg);
            this.logger.log('🚀 新股上市: ' + cfg.name + ' (' + cfg.code + ') 发行价 ' + price + ' 元');
        }
        this.nextIpoDay = this.gameDay + 10; // S2 节奏适配：真实日同步后缩短（30游戏日≈6周太慢）
        return { listed };
    }
    // 黑天鹅：3% 概率，市场级/板块级/个股级冲击
    // C1 事件：40% 利好（政策红包/行业利好/个股重大利好），60% 利空（黑天鹅）
    maybeBlackSwan() {
        if (Math.random() > 0.03)
            return null;
        const arr = [...this.stocks.values()];
        if (arr.length === 0)
            return null;
        const good = Math.random() < 0.4;
        const direction = good ? 'good' : 'bad';
        const roll = Math.random();
        if (roll < 0.35) {
            // 市场级：±2~4%
            const impact = good ? 2 + Math.random() * 2 : -(2 + Math.random() * 2);
            for (const st of arr) {
                this.applyEventPrice(st, st.price * (1 + impact / 100));
            }
            this.factors['市场情绪'] = this.clamp((this.factors['市场情绪'] ?? 0) + (good ? 0.08 : -0.08), -0.2, 0.2);
            return { type: 'market', impact, direction, desc: good ? '政策红包：央行降准降息，市场全面利好' : '系统性风险：市场恐慌性抛售' };
        }
        else if (roll < 0.8) {
            // 板块级：±5~8%
            const industries = [...new Set(arr.map((x) => x.industry))];
            const industry = industries[Math.floor(Math.random() * industries.length)];
            const impact = good ? 5 + Math.random() * 3 : -(5 + Math.random() * 3);
            for (const st of arr) {
                if (st.industry === industry) {
                    this.applyEventPrice(st, st.price * (1 + impact / 100));
                }
            }
            this.factors['行业景气'] = this.clamp((this.factors['行业景气'] ?? 0) + (good ? 0.05 : -0.05), -0.2, 0.2);
            return { type: 'industry', impact, direction, industry, desc: good ? industry + '行业重大利好：政策扶持或技术突破' : industry + '行业重大利空：监管或技术事故冲击' };
        }
        else {
            // 个股级：±10~15%
            const st = arr[Math.floor(Math.random() * arr.length)];
            const impact = good ? 10 + Math.random() * 5 : -(10 + Math.random() * 5);
            this.applyEventPrice(st, st.price * (1 + impact / 100));
            return { type: 'stock', impact, direction, symbol: st.symbol, name: st.name, desc: good ? st.name + '重大利好：拿下超级订单或新品发布' : st.name + '突发利空：造假指控或重大事故' };
        }
    }
    // 内存/DB 双写创建股票（init 与 IPO 共用）
    async createStockInMemory(cfg, price) {
        if (this.stocks.has(cfg.symbol)) return; // 双保险：已存在跳过
        const stock = this.stockRepo.create({
            symbol: cfg.symbol,
            name: cfg.name,
            code: cfg.code || '',
            listDate: cfg.listDate || (this.gameDay + '-xx-xx'),
            industry: cfg.industry,
            description: cfg.description || '',
            initialPrice: price,
            mu: cfg.mu || price,
            sigma: cfg.sigma || 0.025,
            theta: cfg.theta || 0.12,
            isActive: true,
        });
        await this.stockRepo.save(stock);
        this.poolBySymbol.set(cfg.symbol, cfg);
        const baseVol = Math.max(8000, Math.floor(price * 120));
        this.stocks.set(cfg.symbol, {
            symbol: cfg.symbol, name: cfg.name, industry: cfg.industry,
            code: cfg.code || '', listDate: cfg.listDate || '', description: cfg.description || '',
            price, intrinsic: price, // 内在价值（泡沫锚点）：初始=发行价，每日微增
            volatility: Number(cfg.sigma) * 0.5, lastReturn: 0,
            prevClose: price, lastVolume: baseVol, avgVolume: baseVol, baseVolume: baseVol, prevVolume: baseVol,
            dayOpen: price, dayHigh: price, dayLow: price, dayVolume: 0, minuteCounter: 0,
            kline1min: [], kline5min: [], klineDaily: [], current1min: null, current5min: null, currentDaily: null,
            trendCounter: 0, trendDirection: 0, trendAccumulated: 0, isTrending: false,
            // P3 基本面：IPO 新股财报状态；P5 挂牌日（首日 ±44% 带宽标记）
            fund: fundamentals_1.initFundamentals(),
            nextReportDay: this.gameDay + 40 + Math.floor(Math.random() * 20),
            pead: null,
            listedDay: this.gameDay,
        });
        if (!this.industryCycles.has(cfg.industry)) {
            this.industryCycles.set(cfg.industry, fundamentals_1.randomCyclePhase());
        }
    }
    // 分红：财报日登记（announceDay），除权在 exDay 开盘执行，发息按 exDay-1 收盘持仓快照
    // Phase A P0#3: 修复"除权日买入白拿全额股息"的无风险套利——A股式：登记日（exDay-1）收盘持有者享息
    // P1-10: 落库不再 fire-and-forget——Promise 挂在 ev.persist 上，由 applyExRights 除权前 await，
    // 保证 ev.id 已回填、DB 行确实被标 applied（原实现重启后 init 重载 applied:false → 重复除权 + 复权因子二次累计）
    recordDividend(symbol, perShare, announceDay) {
        const perShareNum = Number(perShare);
        // 异常分红额直接拒绝登记：NaN/非正数会污染 price/prevClose/复权因子，且无法回滚
        if (!Number.isFinite(perShareNum) || perShareNum <= 0) {
            this.logger.warn(`分红登记忽略异常金额: ${symbol} perShare=${perShare}`);
            return null;
        }
        const exDay = Number(announceDay) + 1;
        const list = this.dividends.get(symbol) || [];
        // P1-10: 同 (symbol, exDay) 重复登记 → 复用已有事件（幂等，防同一天二次除权）
        const dup = list.find((d) => Number(d.exDay) === exDay);
        if (dup)
            return dup;
        const ev: any = { perShare: perShareNum, announceDay: Number(announceDay), exDay, applied: false, persist: null };
        list.push(ev);
        this.dividends.set(symbol, list);
        ev.persist = this.persistDividendEvent(symbol, ev);
        return ev;
    }
    // P1-10: 幂等落库（DB UNIQUE(symbol, exDay)）——已有行只同步 id/applied 状态，不重复插入
    async persistDividendEvent(symbol, ev) {
        if (!this.dividendEventRepo)
            return ev;
        try {
            const existing = await this.dividendEventRepo.findOne({ where: { symbol, exDay: Number(ev.exDay) } });
            if (existing) {
                if (existing.id)
                    ev.id = existing.id;
                // 库中已除权过（重启恢复场景）→ 直接继承 applied，applyExRights 不再重复执行
                ev.applied = !!existing.applied;
                return ev;
            }
            const row = await this.dividendEventRepo.save(this.dividendEventRepo.create({
                symbol, perShare: Number(ev.perShare), announceDay: Number(ev.announceDay), exDay: Number(ev.exDay), applied: false,
            }));
            if (row && row.id)
                ev.id = row.id;
        }
        catch (e) {
            this.logger.warn('分红事件落库失败: ' + (e && e.message ? e.message : e));
        }
        return ev;
    }
    // Phase A: exDay 开盘除权——调价 + 前复权因子（原 recordDividend 即时调价逻辑迁移至此，
    // 由 market.service 在每个游戏日 counter===0 竞价前调用）
    async applyExRights(gameDay) {
        let applied = 0;
        const appliedIds = [];
        // P1-10: 落库失败/未回填 id 的事件按幂等键 (symbol, exDay) 兜底标记
        const appliedKeys = [];
        for (const [symbol, list] of this.dividends.entries()) {
            const st = this.stocks.get(symbol);
            if (!st)
                continue; // 其他市场的分红事件由对应市场实例处理
            for (const ev of list) {
                if (ev.applied || Number(ev.exDay) !== Number(gameDay))
                    continue;
                const perShare = Number(ev.perShare);
                if (!Number.isFinite(perShare) || perShare <= 0) {
                    this.logger.warn(`除权跳过异常分红额: ${symbol} perShare=${ev.perShare}`);
                    continue;
                }
                // P1-10: 先等落库 Promise 结算（回填 id / 同步库中 applied）再执行除权，
                // 否则除权时 ev.id 常为空 → 按 id 的 applied 更新落空 → 重启后重复除权
                if (ev.persist) {
                    try {
                        await ev.persist;
                    }
                    catch (e) { }
                }
                if (ev.applied)
                    continue; // 库中该事件已 applied=true → 幂等跳过
                const before = Number(st.price);
                st.price = Math.max(0.5, before - perShare);
                // R5-⑫: 除权是"同一存量按比例折算"，日内高低/今开必须同比例缩放——
                // 原实现只调 price/prevClose，dayHigh/dayLow 仍是除权前值（如 10.00）而 price=9.50，
                // 导致"当日最高价高于开盘价一档"、振幅统计与前端图表同步偏高。
                // 口径：ratio = 除权后价 / 除权前价（含 0.5 保底），dayOpen 一并缩放为"除权后当日基准"
                // （竞价前 applyExRights 调用，随后 setAuctionDayOpens 会用竞价开盘价覆盖今开）。
                // 复权因子累计逻辑不在此处改动（下方 info.factor 计算保持原口径）。
                const ratio = before > 0 ? st.price / before : 1;
                if (ratio > 0 && ratio !== 1) {
                    const scale = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) * ratio : null);
                    const high = scale(st.dayHigh);
                    const low = scale(st.dayLow);
                    const open = scale(st.dayOpen);
                    // 兜底保证 dayHigh >= price >= dayLow（缩放后仍可能因历史脏值/保底价反向）
                    if (high !== null)
                        st.dayHigh = Math.max(st.price, high);
                    if (low !== null)
                        st.dayLow = Math.min(st.price, low);
                    if (open !== null)
                        st.dayOpen = open;
                }
                // P1-15: 除权同时按每股分红下调昨收（prevClose -= perShare，保底 >0），
                // 使除权日涨跌幅/涨跌停基准不含分红缺口（原实现只调 price，次日开盘即"凭空跌"一块钱）
                const prevBefore = Number(st.prevClose);
                if (Number.isFinite(prevBefore) && prevBefore > 0) {
                    const newPrev = prevBefore - perShare;
                    if (newPrev > 0)
                        st.prevClose = newPrev;
                }
                // P1 复权：累计前复权因子（除权当日起历史价格按新因子折算，消除分红跳空）——口径不变
                if (before > 0) {
                    const info = this.adjFactors.get(symbol) || { factor: 1, series: [] };
                    info.factor = info.factor * (st.price / before);
                    info.series.push({ day: Number(gameDay), factor: info.factor });
                    this.adjFactors.set(symbol, info);
                }
                ev.applied = true;
                applied++;
                if (ev.id)
                    appliedIds.push(ev.id);
                else
                    appliedKeys.push({ symbol, exDay: Number(ev.exDay) });
            }
        }
        if (this.dividendEventRepo && (appliedIds.length > 0 || appliedKeys.length > 0)) {
            try {
                // 按 id 精确标记，避免误标其他市场同 exDay 的事件
                for (const id of appliedIds) {
                    await this.dividendEventRepo.update({ id }, { applied: true });
                }
                // P1-10: 无 id 时按 UNIQUE(symbol, exDay) 兜底更新，避免库里留下 applied:false 脏行
                for (const key of appliedKeys) {
                    await this.dividendEventRepo.update({ symbol: key.symbol, exDay: key.exDay }, { applied: true });
                }
            }
            catch (e) {
                this.logger.warn('分红除权状态落库失败: ' + (e && e.message ? e.message : e));
            }
        }
        if (applied > 0)
            this.logger.log('💧 除权执行: ' + applied + ' 只股票（第 ' + gameDay + ' 个交易日）');
        return applied;
    }
    getDividends(day) {
        const out = [];
        for (const [symbol, list] of this.dividends.entries()) {
            for (const d of list) {
                if (Number(d.exDay) === Number(day))
                    out.push({ symbol, perShare: d.perShare, day: d.exDay });
            }
        }
        return out;
    }
    // 随机取一只股票（新闻占位符填充用）
    getRandomStock() {
        const arr = [...this.stocks.values()];
        return arr.length ? arr[Math.floor(Math.random() * arr.length)] : null;
    }

    getRumorHistory() {
        return this.publishedRumors;
    }

    async publishDueRumor(counter: number): Promise<RumorBulletin | null> {
        if (this.savingRumor) {
            await this.savingRumor;
            return null;
        }
        const day = this.gameDay;
        if (!this.rumorToPublish) {
            if (day <= (this.rumors.history[0]?.gameDay ?? -1)) return null;
            let bulletin: RumorBulletin;
            if (this.rumors.pending) {
                bulletin = resolveRumor(this.rumors.pending, day);
                this.applyNewsImpact(bulletin);
                this.rumors.pending = null;
            } else {
                if (day % 3 !== 0) return null;
                const stock = this.getRandomStock();
                if (!stock) return null;
                this.rumors.pending = issueRumor(this.market, day, stock);
                bulletin = this.rumors.pending.original;
            }
            this.rumors.history = [bulletin, ...this.rumors.history].slice(0, 40);
            this.rumorToPublish = bulletin;
        }
        // Store the private finding, public bulletin and price impact in one realm snapshot.
        // A failed save retries this same change without rolling again or moving the price twice.
        const bulletin = this.rumorToPublish;
        this.savingRumor = this.persistRuntimeState(counter, true);
        try {
            await this.savingRumor;
            this.publishedRumors = this.rumors.history;
            this.rumorToPublish = null;
            return bulletin;
        } finally {
            this.savingRumor = null;
        }
    }
    // P3 新闻因果链：首日即时冲击（40%）+ 持久影响档案（60% 按几何衰减分摊数日）
    // 新闻 → 因子冲击 + 定向个股/行业价格冲击，利好利空的定价过程持续数日（不再一次性打完）
    applyNewsImpact(news) {
        // Phase B P1#10: 方向修正——仅 bullish/insider 上涨、bearish 下跌、neutral 等其余类型方向为 0（不再必涨）
        const direction = news.type === 'bullish' || news.type === 'insider' ? 1 : news.type === 'bearish' ? -1 : 0;
        const strength = 0.5 + Math.random() * 0.6; // 0.5%~1.1%
        // 1) 宏观因子：立即冲击（与旧行为一致）
        if (news.impact) {
            for (const [factor, val] of Object.entries(news.impact)) {
                this.applyFactorImpulse(factor, val);
            }
        }
        // 2) 定向个股/行业：首日 40% 即时 + 60% 持久衰减（中性新闻 direction=0 不产生价格冲击）
        if (direction !== 0 && news.targetedSymbol) {
            const immediate = direction * strength * 0.01 * 0.4;
            const st = this.stocks.get(news.targetedSymbol);
            if (st) {
                this.applyEventPrice(st, st.price * (1 + immediate));
            }
            this.registerNewsImpact(news, 'symbol', news.targetedSymbol, direction * strength * 0.01);
        }
        else if (direction !== 0 && news.targetedIndustry) {
            const immediate = direction * strength * 0.004 * 0.4;
            for (const st of this.stocks.values()) {
                if (st.industry === news.targetedIndustry) {
                    this.applyEventPrice(st, st.price * (1 + immediate));
                }
            }
            this.registerNewsImpact(news, 'industry', news.targetedIndustry, direction * strength * 0.004);
        }
        // 3) 纯因子新闻（无定向目标）：因子冲击的持久衰减部分
        if (!news.targetedSymbol && !news.targetedIndustry && news.impact) {
            const factor = Object.keys(news.impact)[0];
            if (factor) {
                this.registerNewsImpact(news, 'factor', factor, Number(news.impact[factor] || 0) * 0.4);
            }
        }
    }
}
