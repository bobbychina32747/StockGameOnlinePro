require('reflect-metadata');
const { DataSource } = require('typeorm');
const { Kline } = require('../dist/src/infrastructure/database/entities/kline.entity');
const { MarketDataService } = require('../dist/src/core/market-data/market-data.service');
const { TradingEngineService } = require('../dist/src/core/trading-engine/trading-engine.service');
const { MarketService } = require('../dist/src/modules/market/market.service');
const { MarketController } = require('../dist/src/modules/market/market.controller');
const {
    HISTORY_CACHE_LIMITS, READ_PAGE_SIZE, WRITE_PAGE_SIZE, appendCandle, readCandles, persistCandleBatches,
} = require('../dist/src/core/market-data/history-cache');

const candle = (minute, close = minute + 100) => ({
    time: new Date(2024, 0, 1, 0, minute), open: 100, high: 111, low: 90, close, volume: 1234,
});
const series = n => Array.from({ length: n }, (_, i) => candle(i));
const stock = symbol => ({ symbol, kline1min: [], kline5min: [], klineDaily: [] });
let ds, repo, engine;
beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Kline], synchronize: true });
    await ds.initialize();
    repo = ds.getRepository(Kline);
    engine = new MarketDataService(null, repo, null, null);
    engine.logger = { log() {}, debug() {}, warn() {}, error: jest.fn() };
    engine.stocks.set('T1', stock('T1'));
});
afterEach(async () => {
    jest.restoreAllMocks();
    await ds.destroy();
});

test('restore preserves the latest day and other instruments, excludes foreign symbols and never deletes old rows', async () => {
    const minutes = HISTORY_CACHE_LIMITS['1min'] + 17;
    await persistCandleBatches(repo, 'T1', '1min', series(minutes));
    await persistCandleBatches(repo, 'T1', 'daily', [candle(60 * 1440)]);
    await persistCandleBatches(repo, 'T2', 'daily', [candle(32 * 1440)]);
    await persistCandleBatches(repo, 'H1', 'daily', [candle(82 * 1440)]);
    engine.stocks.set('T2', stock('T2'));
    engine.stocks.set('T3', stock('T3'));
    const find = jest.spyOn(repo, 'find');
    expect(await engine.restoreHistoryCache()).toBe(HISTORY_CACHE_LIMITS['1min'] + 2);
    expect(engine.gameDay).toBe(61);
    const bars = engine.getKlines('T1', '1min');
    expect(bars[0]).toEqual(candle(17));
    expect(bars.at(-1)).toEqual(candle(minutes - 1));
    expect(engine.getKlines('T3', 'daily')).toEqual([]);
    expect(await repo.count()).toBe(minutes + 3);
    expect(find.mock.calls.every(([q]) => q.take <= READ_PAGE_SIZE && typeof q.where.symbol === 'string')).toBe(true);
    expect(find.mock.calls.some(([q]) => q.where.time)).toBe(true);
});

test('a duplicate spanning the page boundary keeps MAX(id), no gaps or deletes, even on replay', async () => {
    await persistCandleBatches(repo, 'T1', '1min', series(READ_PAGE_SIZE + 1));
    await repo.insert({ ...candle(1, 777), id: 'zzzz', symbol: 'T1', timeframe: '1min' });
    const bars = await readCandles(repo, 'T1', '1min', READ_PAGE_SIZE + 1);
    expect(bars).toEqual([candle(0), candle(1, 777), ...series(READ_PAGE_SIZE + 1).slice(2)]);
    await persistCandleBatches(repo, 'T1', '1min', [candle(1, 778)]);
    expect((await repo.findOneBy({ id: 'zzzz' })).close).toBe(778);
    expect(await repo.count()).toBe(READ_PAGE_SIZE + 2);
});

test('a non-advancing time cursor aborts without looping or writing', async () => {
    const stale = { find: jest.fn().mockResolvedValue([candle(15)]) };
    await expect(readCandles(stale, 'T1', 'daily', 1, candle(15).time)).rejects.toThrow(/cursor/);
    expect(stale.find).toHaveBeenCalledTimes(1);
});

test('updates stay bounded for all timeframes, including the last candle at close', () => {
    for (const [tf, limit] of Object.entries(HISTORY_CACHE_LIMITS)) {
        const bars = series(limit);
        appendCandle(bars, candle(limit), tf);
        expect(bars).toHaveLength(limit);
        expect(bars[0]).toEqual(candle(1));
        expect(bars.at(-1)).toEqual(candle(limit));
    }
});

test('a lost commit acknowledgement is retried exactly once for that page, preserving UUIDs', async () => {
    const bars = series(2 * WRITE_PAGE_SIZE + 1);
    const write = repo.upsert.bind(repo);
    const upsert = jest.spyOn(repo, 'upsert').mockImplementationOnce(async (...args) => {
        await write(...args);
        throw new Error('lost acknowledgement');
    });
    await persistCandleBatches(repo, 'T1', 'daily', bars);
    expect(upsert).toHaveBeenCalledTimes(4);
    expect(upsert.mock.calls.every(([rows]) => rows.length <= WRITE_PAGE_SIZE)).toBe(true);
    const ids = (await repo.find()).map(row => row.id).sort();
    expect(ids).toHaveLength(bars.length);
    await persistCandleBatches(repo, 'T1', 'daily', bars);
    expect((await repo.find()).map(row => row.id).sort()).toEqual(ids);
});

test('two failures stop the batch and an interrupted daily backfill resumes at its oldest successful page', async () => {
    const st = engine.stocks.get('T1');
    st.listDate = '2023-01-01';
    st.price = 100;
    st.klineDaily = [candle(0)];
    await persistCandleBatches(repo, 'T1', 'daily', st.klineDaily);
    const write = repo.upsert.bind(repo);
    const upsert = jest.spyOn(repo, 'upsert').mockImplementationOnce(write)
        .mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('still busy'));
    await expect(engine.generatePreHistoryForAll()).rejects.toThrow('still busy');
    expect(upsert).toHaveBeenCalledTimes(3);
    expect(await repo.count()).toBe(1 + WRITE_PAGE_SIZE);
    await engine.restoreHistoryCache();
    await engine.generatePreHistoryForAll();
    expect(st.klineDaily.length).toBe(261);
    expect(st.klineDaily[0].time).toEqual(new Date(2023, 0, 2));
    expect(st.klineDaily.at(-2).close).toBe(st.klineDaily.at(-1).open);
    await engine.generatePreHistoryForAll();
    expect(await repo.count()).toBe(261);
});

test('day close skips out-of-day bars and writes a single daily candle even after replay', async () => {
    const st = engine.stocks.get('T1');
    st.kline1min = [candle(-1), candle(10), candle(1439), candle(1440)];
    st.kline5min = [candle(10)];
    st.currentDaily = candle(0);
    await engine.persistTradingDay();
    await engine.persistTradingDay();
    expect(engine.logger.error).not.toHaveBeenCalled();
    expect(await repo.count()).toBe(4);
    expect(await readCandles(repo, 'T1', '1min', 100)).toEqual([candle(10), candle(1439)]);
});

test('chart pagination and minute/hour backtests use older data without growing the hot cache', async () => {
    const n = HISTORY_CACHE_LIMITS['1min'] + READ_PAGE_SIZE + 9;
    await persistCandleBatches(repo, 'T1', 'daily', [candle(2 * 1440)]);
    await persistCandleBatches(repo, 'T1', '1min', series(n));
    await engine.restoreHistoryCache();
    const market = Object.assign(Object.create(MarketService.prototype), { marketData: engine });
    const controller = new MarketController(market);
    const recent = controller.getKlines('T1', '1min');
    const older = await controller.getKlines('T1', '1min', recent[0].time.toISOString());
    expect(older).toHaveLength(READ_PAGE_SIZE);
    const hours = controller.getKlines('T1', '60min');
    const earlierHours = await controller.getKlines('T1', '60min', hours[0].time.toISOString());
    expect([...earlierHours, ...hours]).toEqual(await engine.getBacktestKlines('T1', '60min'));
    expect(older.at(-1)).toEqual(candle(READ_PAGE_SIZE + 8));
    expect(await controller.getKlines('T1', '1min', older[0].time.toISOString())).toEqual(series(9));
    expect(() => controller.getKlines('T1', 'daily', 'nonsense')).toThrow(/before/);
    expect(() => controller.getKlines('T1', 'weekly', '2024-01-01')).toThrow(/daily/);
    engine.stocks.get('T1').current1min = candle(n);
    expect((await controller.backtest('T1', 5, 20, '1min')).bars).toBe(n + 1);
    expect((await engine.getBacktestKlines('T1', '60min')).length).toBe(Math.ceil((n + 1) / 60));
    expect(engine.stocks.get('T1').kline1min).toHaveLength(HISTORY_CACHE_LIMITS['1min']);
});

test('only one expanded backtest at a time per market and a failed read releases the slot', async () => {
    const st = engine.stocks.get('T1');
    st.kline5min = series(HISTORY_CACHE_LIMITS['5min']);
    jest.spyOn(repo, 'find').mockRejectedValueOnce(new Error('read failed'));
    const first = engine.getBacktestKlines('T1', '5min');
    await expect(engine.getBacktestKlines('T1', '5min')).rejects.toMatchObject({ status: 503 });
    await expect(first).rejects.toThrow('read failed');
    expect(await engine.getBacktestKlines('T1', '5min')).toHaveLength(HISTORY_CACHE_LIMITS['5min']);
});

test('staging override targets an isolated build with finite resource and restart limits', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const config = require('js-yaml').load(fs.readFileSync(path.join(__dirname, '../../deploy/staging/compose.backend.yml'), 'utf8'));
    expect(Object.keys(config.services)).toEqual(['backend']);
    const service = config.services.backend;
    expect(service.container_name).toBe('sgp-backend-staging');
    expect(service.image).toMatch(/^sgp-backend-staging:\$\{SGP_STAGING_REV:\?/);
    expect(service.build.context).toMatch(/^\.\/releases\/\$\{SGP_STAGING_REV:\?.+\}\/backend$/);
    expect(service.restart).toBe('on-failure:3');
    expect(service.cpus).toBe(0.5);
    expect(service.mem_limit).toBe('700m');
    expect(service.environment.NODE_OPTIONS).toBe('--max-old-space-size=512');
    expect(service.volumes).toBeUndefined();
    expect(service.ports).toBeUndefined();
});

test('a second stock failing mid-page rolls back both instruments, keeps the day and can be retried', async () => {
    const db = ds.driver.databaseConnection;
    const touched = jest.fn(() => 1);
    const pending = [{ symbol: 'T1', quantity: 100 }, { symbol: 'H1', quantity: 100 }];
    const trading = new TradingEngineService({ find: async () => pending }, null, null, null, null);
    trading.updatePrices({ T1: 100, H1: 100 });
    engine.engine = trading;
    db.function('observeFailure', touched);
    db.exec(`CREATE TRIGGER interrupt_close BEFORE INSERT ON klines
        WHEN NEW.symbol = 'T2' AND NEW.timeframe = '1min'
          AND (SELECT COUNT(*) FROM klines WHERE symbol = 'T2' AND timeframe = '1min') >= 100
        BEGIN SELECT observeFailure(); SELECT RAISE(ABORT, 'simulated failure'); END`);
    engine.stocks.set('T2', stock('T2'));
    for (const st of engine.stocks.values()) {
        st.kline1min = series(205);
        st.current1min = candle(205);
        st.currentDaily = candle(0);
        st.price = 100;
    }
    await expect(engine.endOfDay()).rejects.toThrow(/simulated failure/);
    expect(touched).toHaveBeenCalledTimes(2);
    expect(engine.gameDay).toBe(0);
    expect(engine.settlementBlocked).toBe(true);
    expect(await engine.generateTick()).toEqual([]);
    const order = { symbol: 'T1', quantity: 100, side: 'buy', type: 'market' };
    const account = { marketMode: 'CN', cash: 100000 };
    expect((await trading.submitOrder(order, account)).error).toMatch(/日结/);
    expect((await trading.submitClosingOrder(order, account, 100)).error).toMatch(/日结/);
    const shouldFill = jest.spyOn(trading, 'shouldFillNow').mockReturnValue(false);
    expect(await trading.checkPendingOrders()).toEqual([]);
    expect(shouldFill.mock.calls.map(([row]) => row.symbol)).toEqual(['H1', 'H1']);
    expect(await repo.count()).toBe(0);
    const restarted = new MarketDataService(null, repo, null, null);
    for (const symbol of ['T1','T2']) restarted.stocks.set(symbol, stock(symbol));
    expect(await restarted.restoreHistoryCache()).toBe(0);
    expect(restarted.gameDay).toBe(0);
    db.exec('DROP TRIGGER interrupt_close');
    await engine.endOfDay();
    expect(engine.settlementBlocked).toBe(false);
    shouldFill.mockClear();
    await trading.checkPendingOrders();
    expect(shouldFill.mock.calls.some(([row]) => row.symbol === 'T1')).toBe(true);
    expect(await restarted.restoreHistoryCache()).toBe(414);
    expect(restarted.gameDay).toBe(1);
});

test('legacy uncommitted minute rows do not overlap a replayed day', async () => {
    await persistCandleBatches(repo, 'T1', 'daily', [candle(0)]);
    await persistCandleBatches(repo, 'T1', '1min', [candle(10), candle(1450)]);
    await engine.restoreHistoryCache();
    expect(engine.getKlines('T1', '1min')).toEqual([candle(10)]);
    expect(await repo.count()).toBe(3);
});

test('a duplicate across write pages keeps the last value', async () => {
    const bars = series(WRITE_PAGE_SIZE);
    await persistCandleBatches(repo, 'T1', '1min', [candle(0, 88), ...bars]);
    expect(await readCandles(repo, 'T1', '1min', WRITE_PAGE_SIZE)).toEqual(bars);
});

test('a backtest spanning a new tick uses a consistent snapshot of the current candle', async () => {
    const st = engine.stocks.get('T1');
    const n = HISTORY_CACHE_LIMITS['1min'];
    st.kline1min = series(n);
    st.current1min = candle(n);
    const pending = engine.getBacktestKlines('T1', '1min');
    st.current1min.close = 888;
    st.kline1min.push(st.current1min);
    st.current1min = candle(n + 1);
    expect((await pending).at(-1)).toEqual(candle(n));
});

test('fresh and resumed initialization keep 30 days of minute history available on demand', async () => {
    const constants = require('../dist/src/common/constants');
    const one = { ...constants.STOCK_POOL[0], listDate: '2024-01-01' };
    const saved = constants.STOCK_POOL.splice(0, constants.STOCK_POOL.length, one);
    try {
        const stocks = { query: jest.fn(), find: async () => [{ ...one, isActive: true }] };
        const build = () => {
            const svc = new MarketDataService(stocks, repo, null, null);
            svc.logger = { log() {}, debug() {}, warn() {}, error() {} };
            return svc;
        };
        const initial = build();
        await initial.init();
        expect(initial.gameDay).toBe(30);
        expect(await repo.count()).toBe(30 * 290);
        expect(initial.getKlines(one.symbol, '1min')).toHaveLength(1440);
        expect(await initial.getBacktestKlines(one.symbol, '1min')).toHaveLength(7200);
        expect(await initial.getBacktestKlines(one.symbol, '5min')).toHaveLength(1470);
        const reloaded = build();
        await reloaded.init();
        expect(reloaded.gameDay).toBe(30);
        expect(await repo.count()).toBe(30 * 290);
        expect(reloaded.getKlines(one.symbol, '1min')).toEqual(initial.getKlines(one.symbol, '1min')
            .map(({ startMinute, ...rest }) => rest));
        // Simulate a previous bootstrap that committed through day 29 in this in-memory DB only.
        const { MoreThanOrEqual } = require('typeorm');
        await repo.delete({ symbol: one.symbol, time: MoreThanOrEqual(new Date(2024, 0, 30)) });
        const lastClose = (await readCandles(repo, one.symbol, 'daily', 1))[0].close;
        const partial = build();
        const tick = partial.generateTick.bind(partial);
        jest.spyOn(partial, 'generateTick').mockImplementationOnce(() => {
            const first = partial.stocks.get(one.symbol);
            expect(first.dayOpen).toBe(lastClose);
            expect(first.prevClose).toBe(lastClose);
            return tick();
        });
        await partial.init();
        expect(partial.generateTick).toHaveBeenCalledTimes(240);
        expect(await repo.count()).toBe(30 * 290);
    } finally {
        constants.STOCK_POOL.splice(0, constants.STOCK_POOL.length, ...saved);
    }
});

test('a failed close freezes the tick counter and no more processing runs for the affected market', async () => {
    const data = {
        settlementBlocked: false,
        generateTick: jest.fn(async () => [{ symbol: 'H1', price: 10 }]),
        getDividends: () => [], getVolatilities: () => ({}), getBurstEvents: () => [], postTickProcessing: async () => {},
        async endOfDay() { this.settlementBlocked = true; throw new Error('simulated DB error'); },
    };
    const trading = {
        snapshotDividendHolders() {}, payDividends() {},
        updatePrices() {}, setVolatilities() {}, refreshOrderBooks() {}, checkPendingOrders: async () => [],
    };
    const market = Object.assign(Object.create(MarketService.prototype), {
        allPrices: {}, debugMode: { isMarketActive: () => true }, timeStage: (_, cb) => cb(),
        newsService: { processNightEvent: () => null }, flushNewsQueue() {},
        engine: trading, gateway: { broadcastTick() {} }, logger: { error: jest.fn(), warn() {} }, tickCounterHK: 239,
    });
    await market.processMarket('HK', data, 'tickCounterHK');
    expect(market.logger.error.mock.calls).toEqual([[expect.stringContaining('simulated DB error')]]);
    expect(data.settlementBlocked).toBe(true);
    expect(market.tickCounterHK).toBe(239);
    await market.processMarket('HK', data, 'tickCounterHK');
    expect(data.generateTick).toHaveBeenCalledTimes(1);
});
