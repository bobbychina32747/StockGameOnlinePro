const Database = require('better-sqlite3');
const { MarketDataService } = require('../dist/src/core/market-data/market-data.service');
const { MarketRuntimeStore } = require('../dist/src/core/market-data/runtime-state');
const { MarketService } = require('../dist/src/modules/market/market.service');
const { MarketGateway } = require('../dist/src/modules/market/market.gateway');

function engine(market, runtimeStore) {
    const data = new MarketDataService(null, null, null, null, market);
    data.gameDay = 30;
    data.runtimeStore = runtimeStore;
    const symbol = { CN: 'T1', HK: 'H1', US: 'U1' }[market];
    data.stocks.set(symbol, {
        symbol, name: market + '测试企业', industry: '硬件', market, price: 100, intrinsic: 100,
        prevClose: 100, dayOpen: 100, dayHigh: 100, dayLow: 100, kline1min: [], kline5min: [], klineDaily: [],
    });
    // Inspect the price contribution of the report independently of random minute returns.
    data.generateTick = async () => [];
    return data;
}

function service(cn, hk, us) {
    const gateway = new MarketGateway();
    gateway.server = { emit: jest.fn() };
    const debug = { isMarketActive: () => true, getGlobalBypass: () => false };
    return { gateway, market: new MarketService(cn, {}, gateway, {}, null, hk, us, debug, { get: (_key, fallback) => fallback }) };
}

function runtime(db) {
    return new MarketRuntimeStore({ query: async (sql, params = []) => {
        const query = db.prepare(sql);
        return query.reader ? query.all(...params) : query.run(...params);
    } });
}

afterEach(() => jest.restoreAllMocks());

test.each([[0.1, 'confirmed', 1], [0.9, 'denied', -1]])(
    'market tick broadcasts the original and its stable finding across a SQLite restart: %s',
    async (decision, verification, direction) => {
        const db = new Database(':memory:');
        try {
            const store = runtime(db);
            const cn = engine('CN', store), hk = engine('HK', store), us = engine('US', store);
            const first = service(cn, hk, us);
            const random = jest.spyOn(Math, 'random').mockReturnValue(0.1).mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(decision);
            await first.market.processMarket('CN', cn, 'tickCounter');
            await first.market.processMarket('CN', cn, 'tickCounter');
            expect(first.gateway.server.emit).toHaveBeenCalledTimes(1);
            const initial = first.gateway.server.emit.mock.calls[0][1];
            expect(initial).toMatchObject({ market: 'CN', gameDay: 30, originDay: 30, targetedSymbol: 'T1', verification: 'unverified', type: 'neutral' });
            expect(first.market.getState().news).toEqual([initial]);
            expect(cn.stocks.get('T1').price).toBe(100);
            const serialized = JSON.stringify(first.market.getState());
            expect(serialized).not.toMatch(/"confirmed"|"denied"|"finding"|补充协议|续约文件|例行交付/);

            const restored = engine('CN', store);
            restored.restoreRuntimeState(await runtime(db).load('CN'));
            const next = service(restored, hk, us);
            expect(next.market.getState().news).toEqual([initial]);
            random.mockReturnValue(1 - decision);
            await next.market.processMarket('CN', restored, 'tickCounter');
            expect(next.gateway.server.emit).not.toHaveBeenCalled();
            restored.gameDay = 31;
            await next.market.processMarket('CN', restored, 'tickCounter');
            const finding = next.gateway.server.emit.mock.calls[0][1];
            expect(finding).toMatchObject({ storyId: initial.storyId, originDay: 30, gameDay: 31, targetedSymbol: 'T1', verification });
            expect(finding.id).not.toBe(initial.id);
            expect(finding.title).toContain('CN测试企业');
            const price = restored.stocks.get('T1').price;
            expect(Math.sign(price - 100)).toBe(direction);
            expect(restored.newsImpacts).toHaveLength(1);
            expect(next.market.getState().news).toEqual([finding, initial]);
            await next.market.processMarket('CN', restored, 'tickCounter');
            expect(next.gateway.server.emit).toHaveBeenCalledTimes(1);
            expect(restored.stocks.get('T1').price).toBe(price);

            const final = engine('CN', store);
            final.restoreRuntimeState(await runtime(db).load('CN'));
            expect(await final.publishDueRumor(0)).toBeNull();
            expect(final.getRumorHistory()).toEqual([finding, initial]);
            expect(final.stocks.get('T1').price).toBe(price);
            expect(final.newsImpacts).toHaveLength(1);
            expect(hk.stocks.get('H1').price).toBe(100);
            expect(us.stocks.get('U1').price).toBe(100);
            await next.market.processMarket('HK', hk, 'tickCounterHK');
            const other = next.gateway.server.emit.mock.calls[1][1];
            expect(other).toMatchObject({ market: 'HK', verification: 'unverified', targetedSymbol: 'H1' });
            expect(other.storyId).not.toBe(initial.storyId);
        } finally {
            db.close();
        }
    },
);

test('failed persistence and concurrent retries do not reroll, double charge, or expose an uncommitted report', async () => {
    const db = new Database(':memory:');
    try {
        const store = runtime(db);
        const data = engine('CN', store);
        await data.publishDueRumor(0);
        data.gameDay++;
        jest.spyOn(store, 'save').mockRejectedValueOnce(new Error('storage busy'));
        await expect(data.publishDueRumor(1)).rejects.toThrow('storage busy');
        expect(data.getRumorHistory()).toHaveLength(1);
        const price = data.stocks.get('T1').price;
        const [first, second] = await Promise.all([data.publishDueRumor(2), data.publishDueRumor(2)]);
        expect(first.originDay).toBe(30);
        expect(second).toBeNull();
        expect(data.getRumorHistory()).toHaveLength(2);
        expect(data.stocks.get('T1').price).toBe(price);
        expect(data.newsImpacts).toHaveLength(1);
    } finally {
        db.close();
    }
});
