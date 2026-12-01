const { MarketDataService } = require('../dist/src/core/market-data/market-data.service');
const { exchangeParts } = require('../dist/src/common/data/trading-calendar');

const candle = (iso, price, volume) => ({
    time: new Date(iso), open: price, high: price + 2, low: price - 1, close: price + 1, volume,
});
const stock = (symbol, daily, minutes = [], five = []) => ({
    symbol, price: 20, klineDaily: daily, kline1min: minutes, kline5min: five,
});
const dates = (market, bars) => bars.map(b => exchangeParts(market, b.time).date);

test('old February sessions join the first October session, including holidays, sparse stocks and live aggregates', async () => {
    const service = new MarketDataService(null, null, null, null, 'CN');
    const old1 = candle('2024-02-15T16:00:00Z', 10, 18225);
    const old2 = candle('2024-02-16T16:00:00Z', 11, 20000); // Virtual Saturday.
    const firstLive = candle('2026-10-08T16:00:00Z', 12, 6241834);
    const later = candle('2026-10-11T16:00:00Z', 13, 0);
    const all = [old1, old2, firstLive, later];
    const minutes = [
        candle('2024-02-17T05:00:00Z', 11, 7), candle('2024-02-17T05:01:00Z', 12, 13),
        candle('2026-10-09T01:30:00Z', 12, 105000),
    ];
    service.stocks.set('C1', stock('C1', all, minutes));
    service.stocks.set('C2', stock('C2', [old1, later]));
    const raw = JSON.stringify(all);
    await service.bindCalendarDate('2026-11-30'); // Reloaded long after the cutover.
    const bars = service.getKlines('C1', 'daily');
    expect(dates('CN', bars)).toEqual(['2026-09-30','2026-10-08','2026-10-09','2026-10-12']);
    expect(dates('CN', service.getKlines('C2','daily'))).toEqual(['2026-09-30','2026-10-12']);
    expect(bars.slice(0,2).map(b=>b.sourceTime)).toEqual([old1.time, old2.time]);
    expect(bars.slice(2)).toEqual([firstLive, later]);
    expect(bars.map(({open,high,low,close,volume})=>[open,high,low,close,volume]))
        .toEqual(all.map(b=>[b.open,b.high,b.low,b.close,b.volume]));
    const week = service.getKlines('C1','weekly');
    expect(week.map(b=>b.volume)).toEqual([18225,6261834,0]);
    expect(week[1]).toMatchObject({open:11,close:13,low:10,high:14,sourceTime:old2.time});
    expect(service.getKlines('C1','monthly').map(b=>b.volume)).toEqual([18225,6261834]);
    expect(service.getKlines('C1','1min').map(b=>b.time.toISOString())).toEqual([
        '2026-10-08T05:00:00.000Z','2026-10-08T05:01:00.000Z','2026-10-09T01:30:00.000Z',
    ]);
    for (const frame of ['5min','60min']) {
        const grouped = service.getKlines('C1',frame);
        expect(dates('CN',grouped)).toEqual(['2026-10-08','2026-10-09']);
        expect(grouped.map(b=>b.volume)).toEqual([20,105000]);
    }
    service.stocks.get('C1').currentDaily = {...later,volume:45};
    expect(service.getKlines('C1','daily').map(b=>b.volume)).toEqual([18225,20000,6241834,45]);
    expect(service.getKlines('C1','monthly')[1].volume).toBe(6261879);
    expect(JSON.stringify(all)).toBe(raw);
    await service.bindCalendarDate('2026-12-01');
    expect(dates('CN',service.getKlines('C1','daily')).slice(0,2)).toEqual(['2026-09-30','2026-10-08']);
    expect(service.getKlines('C1','daily').map(b=>b.volume)).toEqual([18225,20000,6241834,45]);
});

test('US overnight minutes belong to one session, and a saved join survives later startup', async () => {
    const old = candle('2024-02-16T16:00:00Z', 15, 10);
    const minutes = [candle('2024-02-17T14:30:00Z',15,3), candle('2024-02-17T17:00:00Z',16,7)];
    const service = new MarketDataService(null,null,null,null,'US');
    service.stocks.set('U1',stock('U1',[old],minutes));
    expect(service.getKlines('U1','daily')[0].time).toEqual(old.time);
    await service.bindCalendarDate('2026-11-30');
    expect(dates('US',service.getKlines('U1','daily'))).toEqual(['2026-11-27']);
    expect(service.getKlines('U1','1min').map(b=>exchangeParts('US',b.time))).toEqual([
        {date:'2026-11-27',minute:570},{date:'2026-11-27',minute:720},
    ]);
    const restored = new MarketDataService(null,null,null,null,'US');
    restored.stocks.set('U1',stock('U1',[old],minutes));
    restored.calendarState.archiveJoin = JSON.parse(JSON.stringify(service.calendarState.archiveJoin));
    await restored.bindCalendarDate('2026-12-04');
    expect(restored.getKlines('U1','1min')).toEqual(service.getKlines('U1','1min'));
});

test('real prehistory crossing the virtual boundary and genuine gaps on the exchange clock keep their timestamps', async () => {
    const service = new MarketDataService(null,null,null,null,'HK');
    const bars = ['2024-12-29T16:00:00Z','2024-12-30T16:00:00Z','2025-01-01T16:00:00Z',
        '2026-02-11T16:00:00Z','2026-10-08T16:00:00Z'].map((iso,i)=>candle(iso,10+i,100+i));
    service.stocks.set('H1',stock('H1',bars));
    service.stocks.set('H2',stock('H2',bars.slice(-2)));
    await service.bindCalendarDate('2026-11-30');
    expect(service.getKlines('H1','daily')).toEqual(bars);
    expect(service.getKlines('H2','daily')).toEqual(bars.slice(-2));
});

test('minute-only legacy caches share the market cutover with instruments that have only exchange-clock history', async () => {
    const service = new MarketDataService(null,null,null,null,'HK');
    const old = candle('2024-02-17T05:00:00Z',10,75);
    const live = candle('2026-10-19T16:00:00Z',30,900);
    service.stocks.set('H1',stock('H1',[],[old]));
    service.stocks.set('H2',stock('H2',[live]));
    await service.bindCalendarDate('2026-12-01');
    // Oct 19 was closed in HK. The previous session was Friday Oct 16.
    expect(service.getKlines('H1','1min')[0]).toMatchObject({
        sourceTime:old.time, time:new Date('2026-10-16T05:00:00Z'), volume:75,
    });
    expect(service.getKlines('H2','daily')).toEqual([live]);
});

test('evicting the last old minute does not move an earlier daily candle after restart', async () => {
    const daily = candle('2024-02-15T16:00:00Z',10,100);
    const minute = candle('2024-02-17T01:30:00Z',11,7);
    const service = new MarketDataService(null,null,null,null,'CN');
    service.stocks.set('C1',stock('C1',[daily],[minute]));
    await service.bindCalendarDate('2026-10-09');
    const restored = new MarketDataService(null,null,null,null,'CN');
    restored.stocks.set('C1',stock('C1',[daily],[]));
    restored.calendarState.archiveJoin = JSON.parse(JSON.stringify(service.calendarState.archiveJoin));
    await restored.bindCalendarDate('2026-11-03');
    expect(dates('CN',restored.getKlines('C1','daily'))).toEqual(['2026-09-30']);
});

test('fresh daily listing history uses a full session of volume and keeps the existing boundary candle', async () => {
    const repository = {create:r=>r, save:async rows=>rows};
    const service = new MarketDataService(null,repository,null,null,'CN');
    const first = candle('2026-01-05T16:00:00Z',20,135);
    const item = {...stock('C1',[first]),listDate:'2026-01-01',baseVolume:100};
    service.stocks.set('C1',item);
    service.calendarState.date='2026-01-06';
    await service.generatePreHistoryForAll();
    expect(item.klineDaily.length).toBeGreaterThan(1);
    for(const b of item.klineDaily.slice(0,-1)) {
        expect(b.volume).toBeGreaterThanOrEqual(12000);
        expect(b.volume).toBeLessThanOrEqual(36000);
    }
    expect(item.klineDaily.at(-1)).toBe(first);
});

test('SQLite startup aligns a legacy-only archive, then restores an overlapping live snapshot at the actual cutover', async () => {
    const {DataSource} = require('typeorm');
    const {Stock} = require('../dist/src/infrastructure/database/entities/stock.entity');
    const {Kline} = require('../dist/src/infrastructure/database/entities/kline.entity');
    const {DividendEvent} = require('../dist/src/infrastructure/database/entities/dividend-event.entity');
    const {HK_POOL} = require('../dist/src/common/constants');
    const pool = [...HK_POOL];
    HK_POOL.splice(0, HK_POOL.length, {...pool[0],listDate:'2026-01-01'});
    const db = new DataSource({type:'better-sqlite3',database:':memory:',entities:[Stock,Kline,DividendEvent],synchronize:true});
    try {
        await db.initialize();
        const repo = db.getRepository(Kline), symbol = HK_POOL[0].symbol;
        const create = () => new MarketDataService(db.getRepository(Stock),repo,db.getRepository(DividendEvent),null,'HK');
        const old = candle('2024-02-16T16:00:00Z',15,12726);
        const live = candle('2026-10-25T16:00:00Z',16,7200000);
        await repo.save({symbol,timeframe:'daily',...old});
        const first = create();
        await first.init({calendarNow:new Date('2026-10-21T02:00:00Z')});
        expect(dates('HK',first.getKlines(symbol,'daily'))).toEqual(['2026-10-20']);
        expect(first.calendarState.archiveJoin).toBeUndefined();
        await first.bindCalendarDate('2026-10-26');
        first.stocks.get(symbol).currentDaily = live;
        const expected = first.getKlines(symbol,'daily');
        expect(dates('HK',expected)).toEqual(['2026-10-23','2026-10-26']);
        await repo.save({symbol,timeframe:'daily',...live});
        await first.persistRuntimeState(0,true);
        const restored = create();
        restored.generateTick = () => {throw Error('unexpected regeneration');};
        await restored.init({calendarNow:new Date('2026-12-01T02:00:00Z')});
        expect(restored.getKlines(symbol,'daily')).toEqual(expected);
        expect(restored.gameDay).toBe(first.gameDay);
        const stored = await repo.find({where:{symbol,timeframe:'daily'},order:{time:'ASC'}});
        expect(stored.map(b=>[b.time,b.volume])).toEqual([[old.time,12726],[live.time,7200000]]);
    } finally {
        HK_POOL.splice(0,HK_POOL.length,...pool);
        if (db.isInitialized) await db.destroy();
    }
});
