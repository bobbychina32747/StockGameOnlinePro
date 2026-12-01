import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { DebugModeService } from '../../common/debug-mode/debug-mode.service';
import { MarketDataService } from '../../core/market-data/market-data.service';
import { aiPortfolio } from '../../core/market-data/ai-portfolio';
import { TradingEngineService } from '../../core/trading-engine/trading-engine.service';
import { RiskManagerService } from '../../core/risk-manager/risk-manager.service';
import { runBacktest } from '../../core/backtest/backtest-engine';
import { BotPlayerService } from '../bots/bot-player.service';
import { TIMEOUT, withTimeout } from '../../common/with-timeout';
import { marketDateFor, marketSessionClosed, tradingMinuteIndex, tradingMinutesFor, realMarketClock } from '../../common/data/trading-calendar';
import { FundService } from '../fund/fund.service';

// G-4: 机器人旁路动作的硬上界（ms）——超过即放弃本 tick 的机器人动作，保证行情 tick 一定能往下走
const BOT_TICK_TIMEOUT_MS = 20000;
// G-4: tick 看门狗——检测"某个阶段卡住导致循环不再被调度"，并在日志里指名卡点后强制恢复调度
const TICK_WATCHDOG_INTERVAL_MS = 15000;

import { MarketGateway } from './market.gateway';
import { NewsService } from './news.service';

import * as constants_1 from '../../common/constants';
import * as market_utils_1 from '../../common/market-utils';

const { symbolMarket } = market_utils_1;

@Injectable()
export class MarketService {
    // 兼容原反编译产物的动态下标访问（this[counterKey]，counterKey = tickCounter/tickCounterHK/tickCounterUS）
    [key: string]: any;

    private readonly logger = new Logger(MarketService.name);
    private readonly marketData: MarketDataService;
    // 三服务器：HK/US 为自定义 provider 注入的独立 MarketDataService 实例
    private readonly marketDataHK: MarketDataService;
    private readonly marketDataUS: MarketDataService;
    private readonly engine: TradingEngineService;
    private readonly gateway: MarketGateway;
    private readonly newsService: NewsService;
    // 全局账户结算/强平/复盘依赖，provider 缺失时为 undefined（原 @Optional() 语义）
    private readonly riskManager: RiskManagerService;
    private readonly debugMode: DebugModeService;
    // Phase G-2: 机器人玩家（算法盘）——tick 内驱动、真实委托；provider 缺失时为 undefined（单测直接构造 MarketService）
    private readonly botPlayers: BotPlayerService;
    // 三服务器：全局价格聚合（riskManager 需全部市场价格）
    private allPrices: Record<string, any> = {};
    private tickCounter = 0;
    private tickCounterHK = 0;
    private tickCounterUS = 0;
    private processing = false;
    // G-4: tick 看门狗状态（当前阶段 / 本次 tick 起始时间 / 自愈次数）
    private tickStage = 'idle';
    private tickStartedAt = 0;
    private hungRecoveries = 0;
    private watchdogHandle: NodeJS.Timeout | null = null;
    // G-5: 可观测性——分阶段耗时 / tick 心跳 / 慢阶段计数（"哪一步慢、哪一步卡"事后可查）
    private stageTimings: Record<string, number> = {};
    private lastTickMs = 0;
    private lastTickCompletedAt = 0;
    private slowStageCount = 0;
    private completedTicks = 0;
    private lastTickAt = 0;
    private tickIntervalMs = 60000;
    // P1 开盘竞价：各市场最近一次竞价开盘价（dayOpen 基准合并用）+ 每市场当日竞价已执行标记
    private lastAuctionPrices: Record<string, any> = {};
    private lastAuctionDay: Record<string, number> = {};
    // Phase B: 盘后固定价格交易窗口跟踪（按 gameDay 防重入）
    private lastAfterHoursDay = -1;
    private activeTradingDays: Record<string, string> = {};
    private closedTradingDays: Record<string, string> = {};
    private processedMinutes: Record<string, string> = {};
    private initializedGameDays: Record<string, number> = {};
    private closingDays: Record<string, { day: number; prices: Record<string, number>; advanced: boolean }> = {};
    // P4 新闻错峰队列：开盘/收盘生成的新闻按 tick 逐条播报，避免同一时刻扎堆
    private newsQueue: Record<string, any[]> = { CN: [], HK: [], US: [] };

    constructor(
        marketData: MarketDataService,
        engine: TradingEngineService,
        gateway: MarketGateway,
        newsService: NewsService,
        @Optional() riskManager: RiskManagerService,
        @Inject('MarketDataHK') marketDataHK: MarketDataService,
        @Inject('MarketDataUS') marketDataUS: MarketDataService,
        debugMode: DebugModeService,
        config: ConfigService,
        // Phase G-2: 追加在参数表末尾 + @Optional()——既不改动既有参数顺序（手工构造的测试不受影响），
        // 也让 BotModule 缺失/未注册时行情照常运行（机器人是可选增强，不是行情的前置依赖）
        @Optional() botPlayers?: BotPlayerService,
        @Optional() private readonly funds?: FundService,
    ) {
        this.debugMode = debugMode;
        this.botPlayers = botPlayers;
        this.marketData = marketData;
        this.marketDataHK = marketDataHK;
        this.marketDataUS = marketDataUS;
        // 三服务器：全局价格聚合（riskManager 需全部市场价格）
        this.allPrices = {};
        this.tickCounterHK = 0;
        this.tickCounterUS = 0;
        this.engine = engine;
        this.gateway = gateway;
        this.newsService = newsService;
        this.riskManager = riskManager;
        this.logger = new Logger(MarketService.name);
        this.tickCounter = 0;
        this.processing = false;
        // P1 开盘竞价：各市场最近一次竞价开盘价（dayOpen 基准合并用）+ 每市场当日竞价已执行标记
        this.lastAuctionPrices = {};
        this.lastAuctionDay = {};
        // Phase B: 盘后固定价格交易窗口跟踪（按 gameDay 防重入）
        this.lastAfterHoursDay = -1;
        // P4 新闻错峰队列：开盘/收盘生成的新闻按 tick 逐条播报，避免同一时刻扎堆
        this.newsQueue = { CN: [], HK: [], US: [] };
        // P0 时间尺度：TICK_INTERVAL_MS 控制每个行情 tick 的真实间隔（1000=高速回放 1秒1分钟，60000=实时分钟级），钳制 200~60000
        const rawInterval = Number(config && config.get ? config.get('TICK_INTERVAL_MS', 60000) : 60000);
        this.tickIntervalMs = Math.min(Math.max(Number.isFinite(rawInterval) ? rawInterval : 60000, 200), 60000);
        // Phase A: 快档（<60000）会令日息/IPO/分红按游戏日 60 倍速失真——必须显式 SANDBOX_FAST=true 确认沙盒演示，否则拒绝启动
        if (this.tickIntervalMs < 60000 && String((config && config.get ? config.get('SANDBOX_FAST', '') : '') || '') !== 'true') {
            throw new Error(`TICK_INTERVAL_MS=${this.tickIntervalMs} < 60000 为沙盒高速回放（日息/IPO/分红按游戏日加速，与真实市场口径不符）。如确认用于演示/调试，请在 .env 显式设置 SANDBOX_FAST=true 后重启（或改用 start-fast.bat）。`);
        }
    }

    // S2 真实交易时段判断：周一至周五 9:30-11:30 / 13:00-15:00
    isTradingTime() {
        const now = new Date();
        const day = now.getDay();
        if (day === 0 || day === 6)
            return false; // 周末休市
        const minutes = now.getHours() * 60 + now.getMinutes();
        const morning = minutes >= 9 * 60 + 30 && minutes < 11 * 60 + 30;
        const afternoon = minutes >= 13 * 60 && minutes < 15 * 60;
        return morning || afternoon;
    }

    // S2 市场是否开市（供下单校验）；P1 支持按市场判断独立时段
    isMarketOpen(mode) {
        return constants_1.isTradingTimeFor(mode || 'CN');
    }

    // P4 修复：启动预热——把行情引擎内部价格/波动率/合成盘口立即同步到最新状态
    warmUpMarket(marketData) {
        if (!marketData)
            return;
        try {
            this.engine.setMarketGameDay?.(marketData.market || 'CN', marketData.gameDay);
            const prices = marketData.getPrices();
            if (!prices || Object.keys(prices).length === 0)
                return;
            this.engine.updatePrices(prices);
            this.engine.setDayOpen(Object.fromEntries(Object.keys(prices).map(symbol => [symbol, marketData.getDayOpen?.(symbol) || prices[symbol]])));
            // Phase B: 昨收同步（涨跌停/委托价校验基准）
            try {
                this.engine.setPrevCloses(marketData.getPrevCloses());
            }
            catch (e) { }
            try {
                this.engine.setVolatilities(marketData.getVolatilities());
            }
            catch (e) { }
            this.engine.refreshOrderBooks(prices);
            // Synthetic display depth cannot fill virtual AI orders. Seed actual
            // maker quotes immediately rather than waiting ten real minutes.
            marketData.refreshMarketMakers?.();
        }
        catch (e) {
            this.logger.warn('行情引擎预热失败: ' + (e && e.message ? e.message : e));
        }
    }

    async onModuleInit() {
        const initOptions = this.tickIntervalMs === 60000 && !this.debugMode.isMarketActive() ? { calendarNow: new Date() } : undefined;
        await this.marketData.init(initOptions);
        // 三服务器：HK/US 实例手动初始化（factory 创建不触发生命周期钩子）
        if (this.marketDataHK) {
            await this.marketDataHK.init(initOptions);
        }
        if (this.marketDataUS) {
            await this.marketDataUS.init(initOptions);
        }
        // P4 修复：引擎预热（最新价/波动率/合成盘口）——休市启动或调试模式开启后，订单与盘口立即可用，
        // 不再等第一个 tick（此前实时档首个 tick 需等 60s，市价单报"市场深度不足"）
        this.warmUpMarket(this.marketData);
        this.warmUpMarket(this.marketDataHK);
        this.warmUpMarket(this.marketDataUS);
        // S2 启动校准：交易中启动时 tickCounter 对齐当前真实时段分钟数（避免误触发开盘/日终）
        const now = new Date();
        this.tickCounter = tradingMinuteIndex('CN', now) ?? 0;
        this.tickCounterHK = tradingMinuteIndex('HK', now) ?? 0;
        this.tickCounterUS = tradingMinuteIndex('US', now) ?? 0;
        if (this.tickIntervalMs < 60000 || this.debugMode.isMarketActive()) {
            for (const [market, md, key] of [['CN',this.marketData,'tickCounter'],['HK',this.marketDataHK,'tickCounterHK'],['US',this.marketDataUS,'tickCounterUS']] as const) {
                const counter = md?.getResumeCounter?.() ?? 0;
                if (counter != null) {
                    this[key] = counter;
                    if (counter > 0) { this.initializedGameDays[market] = md.gameDay; this.lastAuctionDay[market] = md.gameDay; }
                }
            }
        }
        if(this.tickIntervalMs===60000&&!this.debugMode.isMarketActive()) {
            for(const [market,md] of [['CN',this.marketData],['HK',this.marketDataHK],['US',this.marketDataUS]] as const) {
                const saved=md?.calendarState;
                if(saved?.date)this.activeTradingDays[market]=saved.date;
                if(saved?.closing)this.closingDays[market]=saved.closing;
                if(saved?.closedDate)this.closedTradingDays[market]=saved.closedDate;
                if(saved?.processedMinute)this.processedMinutes[market]=saved.processedMinute;
                if(saved?.initializedDay!=null)this.initializedGameDays[market]=saved.initializedDay;
                if(saved?.lastAuctionDay!=null)this.lastAuctionDay[market]=saved.lastAuctionDay;
            }
        }
        // B1 用户成交 → 行情引擎回调（价格冲击 + 成交量并入当前K线）
        this.engine.setUserFillHook((fill) => {
            try {
                const marketData = this.marketDataFor(fill.symbol);
                marketData.applyUserFill(fill);
                const price = marketData.getLastPrice(fill.symbol);
                if (Number.isFinite(price) && price > 0) this.engine.updatePrices({ [fill.symbol]: price });
            }
            catch (e) { }
        });
        this.startTickLoop();
        // Phase G-2: 机器人玩家的行情回调（标的池 + 最新价）。注入而非反向依赖：机器人模块不认识行情服务，
        // 由行情侧提供只读取数，保证依赖方向仍是 行情 → 机器人 → 交易服务（无环）。
        if (this.botPlayers) {
            try {
                this.botPlayers.configure({
                    getSymbols: () => this.marketData.getTradableSymbols(),
                    getPrice: (symbol: string) => this.marketData.getLastPrice(symbol),
                    // 日内基准价必须与虚拟对手盘同源（dayOpen），否则机器人的"日内涨幅"信号口径会偏弱
                    getDayOpen: (symbol: string) => this.marketData.getDayOpen(symbol),
                });
                const st = this.botPlayers.getState ? this.botPlayers.getState() : null;
                this.logger.log('机器人玩家已接入: ' + (st ? `名册 ${st.rosterSize} 个（算法盘，与真人同权限同榜）` : '已配置'));
            }
            catch (e) {
                this.logger.warn('机器人玩家初始化失败: ' + (e && e.message ? e.message : e));
            }
        }
        this.logger.log('市场行情推送已启动（交易时段同步），tickCounter=' + this.tickCounter);
    }

    // 三服务器：单市场 tick 处理（行情生成/开盘事件/日终结算/挂单触发）
    async processMarket(market, marketData, counterKey) {
        let advanceCounter = false;
        try {
            const now = new Date();
            const realTime = this.tickIntervalMs === 60000 && !this.debugMode.isMarketActive();
            const calendar=realMarketClock(market,now);
            const tradingDay=calendar.date;
            if (this.closingDays[market]) {
                await this.finishMarketDay(market, marketData);
                if (realTime && this.activeTradingDays[market]) this.closedTradingDays[market] = this.activeTradingDays[market];
                if(marketData.calendarState){marketData.calendarState.closedDate=this.activeTradingDays[market];await marketData.persistRuntimeState?.(this[counterKey]||0,true);}
            }
            if (realTime && this.activeTradingDays[market] && this.closedTradingDays[market] !== this.activeTradingDays[market]
                && (this.activeTradingDays[market] !== tradingDay || calendar.sessionClosed)) {
                await this.finishMarketDay(market, marketData);
                this.closedTradingDays[market] = this.activeTradingDays[market];
                if(marketData.calendarState){marketData.calendarState.closedDate=this.activeTradingDays[market];await marketData.persistRuntimeState?.(this[counterKey]||0,true);}
            }
            // Phase B P1: 盘后固定价格交易窗口（仅 A 股 15:00-15:30）——不生成行情，下单由 HTTP 路径即时撮合；
            // 跨过 15:30 后一次性撤销未成交盘后申报（每天一次，按 gameDay 防重入）
            if (market === 'CN' && !this.debugMode.isMarketActive()) {
                const afterStage = constants_1.afterHoursStageFor('CN');
                if (afterStage === 'fixedPrice') {
                    if (this.lastAfterHoursDay !== marketData.gameDay) {
                        this.lastAfterHoursDay = marketData.gameDay;
                    }
                    return;
                }
                if (this.lastAfterHoursDay === marketData.gameDay) {
                    this.lastAfterHoursDay = -1;
                    try {
                        await this.engine.cancelAfterHoursOrders();
                    }
                    catch (e) {
                        this.logger.warn('盘后申报撤销失败: ' + (e && e.message ? e.message : e));
                    }
                }
            }
            // P1 三阶段集合竞价（仅 A 股 9:15-9:30）：整个窗口不生成连续行情
            // 9:15-9:20 可申报可撤单 / 9:20-9:25 可申报不可撤 / 9:25-9:30 撮合（每天仅一次，9:25 起执行）
            if(realTime&&['auction-open','auction-locked','pre-open'].includes(calendar.phase))await marketData.bindCalendarDate?.(tradingDay);
            const auctionStage = constants_1.auctionStageFor(market);
            if (!this.debugMode.isMarketActive() && auctionStage) {
                if (auctionStage === 'matching') {
                    // Phase A: 竞价按游戏日键（原按真实日期——快档下一天 60 个游戏日却只有一次竞价，与游戏日脱节）
                    if (this.lastAuctionDay[market] !== marketData.gameDay) {
                        this.lastAuctionDay[market] = marketData.gameDay;
                        await this.runOpeningAuctions(market, marketData);
                    }
                }
                return;
            }
            // P1: 各市场独立时段——非本市场交易时段（且非调试模式）直接跳过，不生成行情
            if (!this.debugMode.isMarketActive() && !constants_1.isTradingTimeFor(market)) {
                return;
            }
            if (realTime) {
                const minute = calendar.minute;
                if (minute === null || this.closedTradingDays[market] === tradingDay) return;
                const key = `${tradingDay}:${minute}`;
                if (this.processedMinutes[market] === key) return;
                this.processedMinutes[market] = key;
                this.activeTradingDays[market] = tradingDay;
                await marketData.bindCalendarDate?.(tradingDay);
                this[counterKey] = minute;
            }
            marketData.setTradingMinute?.(this[counterKey] || 0);
            this.engine.setMarketGameDay?.(market, marketData.gameDay);
            const bulletin = await marketData.publishDueRumor?.(this[counterKey] || 0);
            if (bulletin) this.gateway.broadcastNews(bulletin);
            // G-4: 细粒度阶段标签——看门狗报「卡在哪一步」时，粗粒度的 "CN" 不足以定位，
            // 这里把 tick 内每个可能长时间阻塞的 await 都标出来（行情生成/后处理/机器人/撮合/日初日终）
            this.tickStage = `${market}:generate`;
            const ticks = await this.timeStage(`${market}:generate`, () => marketData.generateTick());
            if (ticks.length === 0) return;
            advanceCounter = true;
            const prices = {};
            ticks.forEach((t) => { prices[t.symbol] = t.price; });
            // 聚合到全局（风控需全市场价格）
            Object.assign(this.allPrices, prices);
            this.engine.updatePrices(prices);
            // P2 滑点模型：同步个股波动率（OFI+波动率动态冲击成本）
            try {
                this.engine.setVolatilities(marketData.getVolatilities());
            }
            catch (e) { }
            this.engine.refreshOrderBooks(prices);
            this.gateway.broadcastTick(ticks);
            // P5 性能：价格先广播，AI 对手盘/行业传导/做市商等重计算随后串行执行
            // （不阻塞 WebSocket 推送；仍在 tick 循环内 await，与下一 tick 不交叠）
            try {
                // G-4: AI 对手盘/做市商/行业传导
                await this.timeStage(`${market}:postTick`, () => marketData.postTickProcessing());
            }
            catch (e) {
                this.logger.warn(`[` + market + `] 行情后处理异常: ` + (e && e.message ? e.message : e));
            }
            const counter = this[counterKey] || 0;
            if (this.initializedGameDays[market] !== marketData.gameDay) {
                this.initializedGameDays[market] = marketData.gameDay;
                // SECURITY: 日初先重置 T+1 再撮合挂单，避免首 tick 触发卖单被误判 T+1 取消
                if (market === 'CN') await this.engine.resetBoughtToday('CN', marketData.gameDay, counter === 0);
                // Phase B: 清理跨夜遗留的盘后申报（重启/异常兜底），并同步昨收（涨跌停基准）
                try {
                    await this.engine.cancelAfterHoursOrders();
                }
                catch (e) { }
                try {
                    this.engine.setPrevCloses(marketData.getPrevCloses());
                }
                catch (e) { }
                // Phase A P0#3: exDay 开盘除权（在竞价前执行，保证开盘价/竞价价均为除权后口径）
                try {
                    await marketData.applyExRights(marketData.gameDay);
                }
                catch (e) {
                    this.logger.warn(`[` + market + `] 除权执行异常: ` + (e && e.message ? e.message : e));
                }
                // P1 开盘集合竞价：按最大成交量原则形成开盘价并撮合交叉挂单（早于连续竞价）
                // P2: 当日已在盘前窗口竞价过则跳过（每天仅一次）
                if (counter === 0 && this.lastAuctionDay[market] !== marketData.gameDay) {
                    this.lastAuctionDay[market] = marketData.gameDay;
                    await this.runOpeningAuctions(market, marketData);
                }
            }
            // Phase G-2: 机器人玩家（算法盘）在撮合前下单——委托走 OrderService 全量校验（休市/涨跌停/购买力/T+1 一律照办），
            // 挂进盘口后由下方 checkPendingOrders 在本 tick 内参与撮合（与真人挂单同队列、同优先级、同费率）。
            // 只驱动 A 股账户（主战场）；异常必须吞在机器人侧——绝不允许假人把行情 tick 打断。
            // G-4: 再加一道**上界**——机器人是 tick 循环内的旁路副作用路径（下单→撮合→结算→落库），
            // 若其中某个 await 永不返回，串行递归的 tick 循环会永久停更（现象：进程活着、HTTP 正常、行情不动）。
            if (market === 'CN' && this.botPlayers) {
                try {
                    // G-4: 机器人真实下单链路（下单→撮合→结算→落库）
                    const r = await this.timeStage(`${market}:bots`, () => withTimeout(
                        this.botPlayers.runTick({ gameDay: marketData.gameDay, tick: marketData.tickCount, market }),
                        BOT_TICK_TIMEOUT_MS,
                    ));
                    if (r === TIMEOUT)
                        this.logger.warn(`[机器人] runTick 超过 ${BOT_TICK_TIMEOUT_MS}ms 未返回，本 tick 放弃机器人动作（行情继续）`);
                }
                catch (e) {
                    this.logger.warn('[机器人] tick 执行异常: ' + (e && e.message ? e.message : e));
                }
            }
            // G-4: 挂单撮合 + 结算
            const fills = await this.timeStage(`${market}:checkPending`, () => this.engine.checkPendingOrders());
            // Phase D: 广播前脱敏——剥离 counterFills 中对手方 accountId/orderId/mmId（全量广播泄露）
            fills.forEach((f) => { this.gateway.broadcastFill(market_utils_1.sanitizeFill(f)); });
            // 经济泡沫破灭广播
            const bursts = marketData.getBurstEvents();
            for (const b of bursts) {
                this.gateway.broadcastNews({
                    title: `💥 泡沫破灭：${b.industry} 板块崩盘`, description: `${b.reason}，板块股价向内在价值剧烈回归，谨防踩踏`, type: 'bearish', impact: {}, duration: 2,
                });
                this.logger.warn(`💥 [${market}] 泡沫破灭: ${b.industry}（${b.reason}）`);
                // 复盘：泡沫破灭教育卡
                if (this.riskManager) {
                    this.riskManager.addGlobalReview({
                        type: '泡沫破灭',
                        market, day: b.day, industry: b.industry, reason: b.reason, ratio: b.ratio,
                        title: `💥 ${b.industry} 板块泡沫破灭`, desc: `${b.reason}。板块股价正在向内在价值剧烈回归`, lesson: '泡沫破灭的教训：板块连续暴涨（涨幅远超基本面）时，任何细小抛售都可能引发连锁崩盘。识别泡沫：关注涨幅是否离谱、回调时是否放量下跌。破灭期不要抄底，等价格回归价值企稳后再介入',
                    });
                }
            }
            if (counter === 0) {
                // 玩法：热点/IPO/黑天鹅（各市场独立）
                await this.timeStage(`${market}:dayStart`, () => marketData.startNewDay());
                // P5 新股首日 ±44% 带宽（挂牌当日生效，次日自动恢复 ±10%）
                try {
                    this.engine.setIpoFirstDays(marketData.getIpoFirstDaySymbols());
                }
                catch (e) { }
                const events = marketData.getDayEvents();
                if (events && events.ipo && events.ipo.listed) {
                    for (const n of events.ipo.listed) {
                        // P4 错峰播报：入队而非立即广播
                        this.enqueueNews(market, {
                            title: `🚀 新股上市：${n.name}（${n.code}）`, description: `发行价 ${n.initialPrice} 元，所属行业 ${n.industry}，今日起可交易`, type: 'bullish', impact: {}, duration: 1,
                        });
                        this.logger.log(`🚀 新股上市: ${n.name}`);
                    }
                }
                if (events && events.swan) {
                    const good = events.swan.direction === 'good';
                    this.enqueueNews(market, {
                        title: good ? `🎉 利好：${events.swan.desc}` : `🦊 黑天鹅：${events.swan.desc}`, description: `影响：${events.swan.type === 'market' ? '全市场' : events.swan.type === 'industry' ? events.swan.industry + '板块' : events.swan.name} 约 ${events.swan.impact}%`, type: good ? 'bullish' : 'bearish', impact: {}, duration: 2,
                    });
                    if (good) this.logger.log(`🎉 政策红包: ${events.swan.desc}`);
                    else this.logger.warn(`🦊 黑天鹅: ${events.swan.desc}`);
                }
                // P1: dayOpen 基准 = 竞价开盘价（有竞价的股票），其余用首 tick 价格
                const openBase = { ...prices };
                Object.assign(openBase, this.lastAuctionPrices[market] || {});
                this.engine.setDayOpen(openBase);
                const state = marketData.getState();
                // P3 财报披露：按个股披露日历（nextReportDay 错峰）触发
                const n = marketData.generateReports();
                if (n > 0) {
                    this.logger.log(`📊 [` + market + `] 财报季: ${n} 家公司披露季度财报`);
                    this.enqueueNews(market, {
                        title: `📊 财报季：${n} 家公司披露季度财报`, description: '业绩预期差将影响相关个股走势，注意持仓基本面变化', type: 'neutral', impact: {}, duration: 2,
                    });
                }
                // P4 日间新闻错峰播报（generateDailyNews 不再内部即时广播）
                const news = this.newsService.generateDailyNews(state.marketRegime, marketData.gameDay, marketData);
                if (news) {
                    this.logger.log(`📰 [` + market + `] ${news.title}`);
                    this.enqueueNews(market, news);
                    if (news.insiderNews)
                        this.enqueueNews(market, news.insiderNews);
                }
            }
            if (!realTime && counter === tradingMinutesFor(market) - 1) {
                await this.finishMarketDay(market, marketData);
                if (realTime) this.closedTradingDays[market] = tradingDay;
            }
        } catch (e) {
            this.logger.error(`[` + market + `] Tick处理异常: ${e.message}`);
        } finally {
            if (advanceCounter) {
                const c = this[counterKey] || 0;
                this[counterKey] = (c + 1) % tradingMinutesFor(market);
                try {
                    if(this.tickIntervalMs===60000&&!this.debugMode.isMarketActive()&&marketData.calendarState)Object.assign(marketData.calendarState,{processedMinute:this.processedMinutes[market],initializedDay:this.initializedGameDays[market],lastAuctionDay:this.lastAuctionDay[market]});
                    await marketData.persistRuntimeState?.(this[counterKey], this[counterKey] === 0);
                }
                catch (e) { this.logger.error('行情与 AI 账本保存失败: ' + e.message); }
            }
        }
    }

    private async finishMarketDay(market: string, marketData: MarketDataService) {
        const closing = this.closingDays[market] ||= { day: marketData.gameDay, prices: marketData.getPrices(), advanced: false };
        const realTime=this.tickIntervalMs===60000&&!this.debugMode.isMarketActive();
        if(realTime&&marketData.calendarState){marketData.calendarState.closing=closing;await marketData.persistRuntimeState?.(0,true);}
        const closePrices = closing.prices;
        if (market === 'CN' && this.funds) {
            await this.funds.updateNavs(closing.day + 1, closePrices);
        }
        if (!closing.advanced) {
        try {
            await this.engine.snapshotDividendHolders(marketData.getDividends(marketData.gameDay + 1), marketData.gameDay + 1, market);
            await this.engine.payDividends(marketData.getDividends(marketData.gameDay), marketData.gameDay, market);
        } catch (e) {
            this.logger.error(`分红发放失败: ${e.message}`);
        }
        await this.timeStage(`${market}:dayEnd`, () => marketData.endOfDay());
        closing.advanced = true;
        if(realTime&&marketData.calendarState)await marketData.persistRuntimeState?.(0,true);
        const nightEvent = this.newsService.processNightEvent();
        if (nightEvent && nightEvent.impact !== 0) {
            if(realTime)marketData.applyCalendarNightShock?.(nightEvent.impact);else marketData.applyMarketwideShock(nightEvent.impact);
            this.enqueueNews(market, {
                title: `🌙 ${nightEvent.name}`, description: `隔夜影响: ${(nightEvent.impact * 100).toFixed(1)}%`, type: 'night', impact: {}, duration: 1,
            });
        }
        this.flushNewsQueue(market);
        }
        // 盘后固定价委托与账户估值使用收盘价，隔夜跳空留到下次开盘。
        this.engine.updatePrices(closePrices);
        const day = closing.day + 1;
        if (this.riskManager) {
            await this.engine.runExclusive(() => this.riskManager.settleAllAccounts(day, market));
        }
        const liquidated = await this.engine.forceLiquidateMarginalAccounts(market);
        if (this.riskManager && liquidated && liquidated.length > 0) {
            for (const l of liquidated) {
                const acct = await this.engine.getAccountById(l.accountId);
                if (acct) {
                    this.riskManager.addReview(acct.userId, {
                        type: '强平',
                        title: '💔 账户被强制平仓', desc: `保证金率跌破阈值（${(l.marginLevel * 100).toFixed(1)}%），所有持仓被强平`, lesson: '做空/融资仓位要预留充足保证金，避免满仓高杠杆，及时补足保证金。',
                    });
                }
            }
            this.riskManager.addGlobalReview({
                type: '市场警示',
                title: '💔 有玩家被强制平仓', desc: '高杠杆玩家因保证金不足被强平，市场风险释放', lesson: '杠杆会放大收益和损失。新手建议从无杠杆开始。',
            });
        }
        this.logger.log(`📅 [${market}] 第 ${day} 个交易日结束`);
        delete this.closingDays[market];
        if(realTime&&marketData.calendarState){delete marketData.calendarState.closing;marketData.calendarState.closedDate=this.activeTradingDays[market];await marketData.persistRuntimeState?.(0,true);}
    }

    // P4 修复：tick 节奏——调试模式（无视限制）休市期走 1s/tick 高速回放，
    // 正常交易时段按配置 TICK_INTERVAL_MS（1000 高速 / 60000 真实分钟级）
    tickDelay() {
        const anyTrading = constants_1.isTradingTimeFor('CN') || constants_1.isTradingTimeFor('HK') || constants_1.isTradingTimeFor('US');
        return constants_1.tickDelayMs(this.debugMode.isMarketActive(), anyTrading, this.tickIntervalMs);
    }

    async startTickLoop() {
        this.lastTickAt = this.tickIntervalMs===60000&&!this.debugMode.isMarketActive()?Math.floor(Date.now()/60000)*60000-60000:Date.now();
        const tick = async () => {
            // P4 修复：动态节奏——到点才跑；休眠期最多每 5s 重算一次 delay，
            // 调试模式开关/开盘时刻切换后 5s 内生效（旧实现要等满上一个 60s 定时器）
            const delay = this.tickDelay();
            const elapsed = this.tickIntervalMs===60000&&!this.debugMode.isMarketActive()?Math.floor(Date.now()/60000)*60000-this.lastTickAt:Date.now()-this.lastTickAt;
            if (elapsed < delay) {
                const wait = Math.min(Math.max(delay - elapsed, 500), 5000);
                setTimeout(tick, wait);
                return;
            }
            if (this.processing) {
                setTimeout(tick, 500);
                return;
            }
            this.processing = true;
            this.lastTickAt = this.tickIntervalMs===60000&&!this.debugMode.isMarketActive()?Math.floor(Date.now()/60000)*60000:Date.now();
            this.tickStartedAt = Date.now(); // G-4: 看门狗基准
            const tickT0 = Date.now();
            try {
                // P1: 全局不再统一门控，由 processMarket 按各市场独立时段判断
                // 三服务器：轮流处理 CN/HK/US（各自独立 gameDay/因子/事件/时段）
                // G-5: 每个市场总耗时 + 内部子阶段耗时都记（见 stageTimings）
                await this.timeStage('market:CN', () => this.processMarket('CN', this.marketData, 'tickCounter'));
                await this.timeStage('market:HK', () => this.processMarket('HK', this.marketDataHK, 'tickCounterHK'));
                await this.timeStage('market:US', () => this.processMarket('US', this.marketDataUS, 'tickCounterUS'));
                // 全局价格聚合 → 风控/保证金
                if (this.riskManager) {
                    await this.timeStage('riskManager', () => { this.riskManager.setMarketPrices(this.allPrices); });
                }
                // G-5: 整轮耗时 + 心跳（含"落后于 tick 间隔"的早期预警）
                this.lastTickMs = Date.now() - tickT0;
                this.lastTickCompletedAt = Date.now();
                this.completedTicks++;
                if (this.lastTickMs > this.tickIntervalMs) {
                    this.logger.warn(`[tick 落后] 本次 tick 用时 ${this.lastTickMs}ms > 间隔 ${this.tickIntervalMs}ms`
                        + `（第 ${this.completedTicks} 次完成）——行情节奏已跟不上，查 tickHealth.stageTimings 定位慢阶段`);
                }
                this.logTickHeartbeat();
            }
            catch (e) {
                // G-5: 异常必须带"卡在哪一步 + 已经跑了多久"，否则排障只能靠猜
                this.logger.error(`Tick处理异常（阶段 ${this.tickStage}，已用时 ${Date.now() - tickT0}ms，第 ${this.completedTicks + 1} 次 tick）`, e);
            }
            finally {
                this.tickStage = 'idle';
                this.processing = false;
                // 递归必须在 finally 内：try 内 return（休市）会跳过其后的 setTimeout
                setTimeout(tick, 500);
            }
        };
        // G-4: 看门狗——串行递归的 tick 循环一旦有 await 永不返回，processing 会永远为 true，
        // 循环再也不会被重新调度（现象：进程活着、HTTP 正常、排行榜照刷，但行情彻底不动且无报错）。
        // 这里周期性检查"本次 tick 是否已远超预算"，超了就指名卡在哪个阶段并**强制恢复调度**，
        // 把"永久停更"降级为"少一个 tick"。
        this.watchdogHandle = setInterval(() => {
            if (!this.processing)
                return;
            const budget = Math.max(this.tickIntervalMs * 3, 120000);
            const stalledMs = Date.now() - (this.tickStartedAt || Date.now());
            if (stalledMs <= budget)
                return;
            this.hungRecoveries++;
            const missed = Math.max(1, Math.floor(stalledMs / Math.max(this.tickIntervalMs, 1)));
            this.logger.error(`[看门狗] 行情 tick 卡在「${this.tickStage}」已达 ${Math.round(stalledMs / 1000)}s`
                + `（预算 ${Math.round(budget / 1000)}s，第 ${this.hungRecoveries} 次，约丢掉 ${missed} 个 tick，`
                + `上次完成 ${this.lastTickCompletedAt ? new Date(this.lastTickCompletedAt).toLocaleTimeString() : '—'}）`
                + ` → 丢弃该 tick 并强制恢复调度；各阶段耗时见 /api/market/state 的 tickHealth.stageTimings`);
            this.tickStage = 'idle';
            this.processing = false;
            this.lastTickAt = Date.now();
            setTimeout(() => { void tick(); }, 500);
        }, TICK_WATCHDOG_INTERVAL_MS);
        if (this.watchdogHandle && typeof this.watchdogHandle.unref === 'function')
            this.watchdogHandle.unref();
        // P4 修复：初始调度同样以 5s 为上限——实时档（60s）休眠期每 5s 醒来检查一次节奏，
        // 调试模式开启后首个 tick 在 5s 内生效（旧实现要等满第一个 60s 定时器）
        setTimeout(tick, Math.min(this.tickDelay(), 5000));
    }

    // G-4: 只读诊断（供 /api/market/state 或运维查看：当前阶段 / 是否在处理 / 自愈次数）
    // G-5: 扩充为"卡点 + 上次耗时 + 各阶段耗时 + 慢阶段计数"，出问题不必再靠猜
    getTickHealth() {
        return {
            stage: this.tickStage,
            processing: !!this.processing,
            sinceMs: this.processing ? Math.max(0, Date.now() - (this.tickStartedAt || 0)) : 0,
            hungRecoveries: this.hungRecoveries,
            completedTicks: this.completedTicks,
            lastTickMs: this.lastTickMs,
            lastTickAt: this.lastTickCompletedAt ? new Date(this.lastTickCompletedAt).toISOString() : null,
            slowStageCount: this.slowStageCount,
            stageTimings: { ...this.stageTimings },
            tickIntervalMs: this.tickIntervalMs,
        };
    }

    // G-5: 阶段计时包装——每个可能变慢/卡住的 await 都过这里，耗时自动进 stageTimings；
    // 超过"慢阶段阈值"（tick 间隔的一半，且 ≥3s）就打 WARN：这是"行情越跑越慢"的早期预警，
    // 早于看门狗的硬阈值（3×间隔）触发，便于在彻底停更前就发现问题。
    private async timeStage<T>(stage: string, work: () => Promise<T> | T): Promise<T> {
        const t0 = Date.now();
        this.tickStage = stage;
        try {
            return await work();
        }
        finally {
            this.recordStageTiming(stage, Date.now() - t0);
        }
    }

    // 单独抽出来便于单测（也便于将来把耗时上报到外部监控）
    recordStageTiming(stage: string, ms: number) {
        this.stageTimings[stage] = Math.max(0, Math.round(ms));
        const budget = Math.max(this.tickIntervalMs * 0.5, 3000);
        if (ms > budget) {
            this.slowStageCount++;
            this.logger.warn(`[慢阶段] ${stage} 耗时 ${Math.round(ms)}ms（阈值 ${Math.round(budget)}ms，tick 间隔 ${this.tickIntervalMs}ms）`
                + `——若持续变慢会拖垮行情节奏，可查 tickHealth.stageTimings`);
        }
    }

    // G-5: tick 心跳——每 N 个 tick 一行汇总日志（默认 5，TICK_HEARTBEAT_EVERY=0 关闭）。
    // 作用：行情正常时它只占极少量日志；卡死时"心跳停了"本身就是最直接的证据，
    // 且最后一行心跳里的阶段耗时能说明此前是否已经在变慢。
    logTickHeartbeat() {
        const every = Number(process.env.TICK_HEARTBEAT_EVERY ?? 5);
        if (!Number.isFinite(every) || every <= 0 || this.completedTicks % every !== 0)
            return;
        // 只列"有意义的"子阶段（≥ SUB_STAGE_LOG_MS）：60s 档下心跳每 5 tick 一行，
        // 若把所有 0ms 阶段都打出来会刷屏且淹没有效信息；完整耗时可随时查 tickHealth.stageTimings
        const SUB_STAGE_LOG_MS = 20;
        const markets = Object.entries(this.stageTimings)
            .filter(([k]) => k.startsWith('market:'))
            .map(([k, v]) => `${k}=${v}ms`);
        const slowSubs = Object.entries(this.stageTimings)
            .filter(([k, v]) => !k.startsWith('market:') && Number(v) >= SUB_STAGE_LOG_MS)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}=${v}ms`);
        this.logger.log(`[tick#${this.completedTicks}] 总耗时 ${this.lastTickMs}ms | ${markets.join(' ')}`
            + ` | 子阶段${slowSubs.length ? '：' + slowSubs.join(' ') : `均 <${SUB_STAGE_LOG_MS}ms`}`
            + ` | 自愈 ${this.hungRecoveries} 慢阶段 ${this.slowStageCount}`);
    }

    // P4 新闻错峰：入队 + 每 tick 播报一条
    enqueueNews(market, item) {
        if (!item)
            return;
        const q = this.newsQueue[market] || (this.newsQueue[market] = []);
        q.push({ ...item, market });
    }

    flushNewsQueue(market) {
        const q = this.newsQueue[market];
        if (!q || q.length === 0)
            return;
        const item = q.shift();
        try {
            this.gateway.broadcastNews(item);
        }
        catch (e) {
            this.logger.warn('新闻播报失败: ' + ((e && e.message) || e));
        }
    }

    // P1 开盘集合竞价：对每只有挂单的股票按最大成交量原则定价并撮合，用户成交走真实结算
    async runOpeningAuctions(market, marketData) {
        const prevCloses = marketData.getPrevCloses();
        const auctionPrices = {};
        const realFills: Record<string, any[]> = {};
        for (const symbol of Object.keys(prevCloses)) {
            let result;
            try {
                await this.engine.waitForExecution?.(symbol);
                result = this.engine.runOpeningAuction(symbol, prevCloses[symbol]);
            }
            catch (e) {
                this.logger.warn('集合竞价失败 ' + symbol + ': ' + ((e && e.message) || e));
                continue;
            }
            if (!result || result.fills.length === 0)
                continue;
            auctionPrices[symbol] = result.auctionPrice;
            for (const f of result.fills) {
                if (!f.virtual && f.orderId) {
                    (realFills[symbol] = realFills[symbol] || []).push(f);
                }
            }
            this.logger.log('🔔 [' + market + '] 开盘竞价: ' + symbol + ' @ ' + result.auctionPrice + '（成交 ' + Math.floor(result.fills.length / 2) + ' 对）');
        }
        // Phase B P1#11: 修复参数错位（原 settleCounterFills(market, realFills) 令 mode=数组、counterFills=undefined
        // → 竞价成交从未结算）；改为按 symbol 两阶段结算：全量预校验→队列内逐条结算，失败挂单放回盘口恢复 PENDING
        for (const [symbol, fills] of Object.entries(realFills)) {
            try {
                await this.engine.settleAuctionFills(symbol, fills);
            }
            catch (e) {
                this.logger.warn('集合竞价结算失败 ' + symbol + ': ' + ((e && e.message) || e));
                try {
                    await this.engine.rollbackAuctionFills(symbol, fills);
                }
                catch (e2) {
                    this.logger.error('集合竞价回滚失败 ' + symbol + ': ' + ((e2 && e2.message) || e2));
                }
            }
        }
        this.lastAuctionPrices[market] = auctionPrices;
        if (Object.keys(auctionPrices).length > 0) {
            marketData.setAuctionDayOpens(auctionPrices);
        }
    }

    // 三服务器路由：按股票代码前缀选择对应市场实例（H→HK，U→US，其他→CN）
    marketDataFor(symbol) {
        return symbolMarket(symbol) === 'HK' ? this.marketDataHK : symbolMarket(symbol) === 'US' ? this.marketDataUS : this.marketData;
    }

    getKlines(symbol, timeframe) {
        return this.marketDataFor(symbol).getKlines(symbol, timeframe);
    }

    getOrderBook(symbol) {
        return this.engine.getOrderBook(symbol);
    }

    getPrices() {
        // 三服务器合并
        const all = {};
        for (const md of [this.marketData, this.marketDataHK, this.marketDataUS]) {
            if (md)
                Object.assign(all, md.getPrices());
        }
        return all;
    }

    getStocks() {
        // 三服务器合并（前端按市场过滤）
        const all = [];
        for (const md of [this.marketData, this.marketDataHK, this.marketDataUS]) {
            if (md)
                all.push(...md.getStockList());
        }
        return all;
    }

    getIndices() {
        // 三服务器合并（前端按市场过滤显示）
        const all = [];
        for (const md of [this.marketData, this.marketDataHK, this.marketDataUS]) {
            if (md)
                all.push(...md.getIndices());
        }
        return all;
    }

    getState() {
        // 合并：当前市场用 CN（前端市场切换时按各自 state 展示）
        const cn = this.marketData.getState();
        // P0: 暴露 tick 间隔，前端据此标注「高速回放」或「实时行情」
        // P4 修复：调试模式休市期为 1s/tick 高速回放（与 tickDelay() 一致）
        const anyTradingNow = constants_1.isTradingTimeFor('CN') || constants_1.isTradingTimeFor('HK') || constants_1.isTradingTimeFor('US');
        cn.tickIntervalMs = constants_1.tickDelayMs(this.debugMode.isMarketActive(), anyTradingNow, this.tickIntervalMs);
        // P6: 全服休市交易状态（所有客户端据此解锁休市下单）
        cn.offHoursTrading = !!this.debugMode.getGlobalBypass();
        // G-4: 暴露 tick 健康度（当前阶段/是否卡住/自愈次数）——"行情不动了"这类问题一眼可判：
        // processing=true 且 sinceMs 很大 = 某个阶段卡住；hungRecoveries 增长 = 看门狗已自愈过
        cn.tickHealth = this.getTickHealth();
        const rumors = [this.marketData, this.marketDataHK, this.marketDataUS]
            .flatMap(engine => engine?.getRumorHistory?.() ?? []);
        cn.news = [...(this.gateway.recentNews || []).filter(item => !item.storyId), ...rumors]
            .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt))).slice(0, 120);
        // 浅拷贝避免循环引用（markets.CN 不能引用 cn 自身）
        cn.markets = {
            CN: { ...cn },
            HK: this.marketDataHK ? this.marketDataHK.getState() : null,
            US: this.marketDataUS ? this.marketDataUS.getState() : null,
        };
        for(const market of ['CN','HK','US'] as const)if(cn.markets[market])cn.markets[market].clock={...realMarketClock(market),realtime:!this.debugMode.isMarketActive()&&this.tickIntervalMs===60000};
        return cn;
    }

    getReports(symbol) {
        return this.marketDataFor(symbol).getReports(symbol);
    }

    // P4 AI 对手盘：三服务器合并排名（完全本地策略，零外部 API）
    getAiOpponents(market?: string) {
        const all = [];
        for (const [index, md] of [this.marketData, this.marketDataHK, this.marketDataUS].entries()) {
            if (md && (!market || market === ['CN', 'HK', 'US'][index]))
                all.push(...(md.getAiOpponents() || []).map(row => ({ ...row, market: ['CN', 'HK', 'US'][index] })));
        }
        return all.sort((a, b) => b.pnlPct - a.pnlPct);
    }

    async getAiPortfolio(market: string, kind: string, id: string) {
        if (market !== 'CN' && market !== 'HK' && market !== 'US') throw new BadRequestException('区服无效');
        if ((kind !== 'opponent' && kind !== 'bot') || typeof id !== 'string' || !id.trim() || id.length > 80) {
            throw new BadRequestException('AI 选择无效');
        }
        const engine = { CN: this.marketData, HK: this.marketDataHK, US: this.marketDataUS }[market];
        if (!engine) throw new ServiceUnavailableException('行情尚未就绪');
        if (kind === 'opponent') {
            const portfolio = engine.opponentPortfolio(id);
            if (!portfolio) throw new NotFoundException('AI 不存在');
            return portfolio;
        }
        const account = await this.botPlayers?.findBotAccount(id, market);
        if (!account) throw new NotFoundException('AI 不存在');
        const positions = account.positions.flatMap(pos => [
            { symbol: pos.symbol, quantity: Number(pos.longQty) },
            { symbol: pos.symbol, quantity: -Number(pos.shortQty) },
        ]);
        const prices = this.riskManager?.getCurrentPrices();
        return aiPortfolio(market, Number(account.cash), Number(account.shortCollateral), Number(account.borrowed),
            positions, symbol => ({ ...engine.portfolioQuote(symbol), price: prices?.[symbol] }));
    }

    // P4 订单流信号：OFI + 机构/游资大单净流入（按股票所属市场路由）
    getFlowSignals(symbol) {
        return this.marketDataFor(symbol).getFlowSignals(symbol);
    }

    // ─── B2 回测：多策略 + 真实手续费 + 滑点 + 基准（Phase 6 委托纯引擎） ───
    backtest(symbol: string, fast: string | number = 5, slow: string | number = 20, timeframe: string = '1min', strategy: string = 'ma_cross', slippageBps: string | number = 0, period: string | number = 14, momentumN: string | number = 10) {
        const klines = this.marketDataFor(symbol).getKlines(symbol, timeframe);
        const mode = symbolMarket(symbol);
        // 引擎只用 close 序列；费率/滑点口径与实盘一致（回测≈实盘）
        const bars = klines.map((k) => ({ open: 0, high: 0, low: 0, close: Number(k.close) }));
        return runBacktest(bars, {
            symbol,
            timeframe,
            strategy: (['ma_cross', 'rsi_reversal', 'momentum'].includes(strategy) ? strategy : 'ma_cross') as any, // 白名单校验后传入引擎
            fast: Number(fast), slow: Number(slow),
            rsiPeriod: Number(period), momentumN: Number(momentumN),
            feeMode: mode,
            slippageBps: Number(slippageBps) > 0 ? Number(slippageBps) : undefined, // 0=按市场默认滑点
            lotSize: mode === 'US' ? 1 : 100,
        });
    }
}
