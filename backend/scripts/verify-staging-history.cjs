// Offline integration check. Run after compilation with
// node --max-old-space-size=512 scripts/verify-staging-history.cjs
// Add --saturated to fill all three cache windows for every instrument.
// Only a newly created temporary SQLite file and synthetic candles are used.
'use strict';
require('reflect-metadata');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { DataSource } = require('typeorm');
const { Stock } = require('../dist/src/infrastructure/database/entities/stock.entity');
const { Kline } = require('../dist/src/infrastructure/database/entities/kline.entity');
const { MarketDataService } = require('../dist/src/core/market-data/market-data.service');
const { HISTORY_CACHE_LIMITS, READ_PAGE_SIZE, WRITE_PAGE_SIZE } = require('../dist/src/core/market-data/history-cache');
const { STOCK_POOL, HK_POOL, US_POOL, IPO_POOL } = require('../dist/src/common/constants');

// Match the incident's row counts, distributing each timeframe across the pool.
const markets = [
    ['CN', [...STOCK_POOL, ...IPO_POOL], [413274, 84372, 125609]],
    ['HK', HK_POOL, [340800, 69580, 108102]],
    ['US', US_POOL, [398400, 81340, 147482]],
];
const saturated = process.argv.includes('--saturated');
if (saturated) {
    for (const [, pool, counts] of markets) counts[2] = pool.length * 11000;
}
const frames = ['1min', '5min', 'daily'];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgp-history-'));
const database = path.join(dir, 'synthetic.sqlite');
const ds = new DataSource({ type: 'better-sqlite3', database, entities: [Stock, Kline], synchronize: true });

function seed(db) {
    const stock = db.prepare('INSERT INTO stocks (id,symbol,name,initialPrice,mu) VALUES (?,?,?,100,0.01)');
    // One pre-listing anchor prevents random historical fills from changing the test size.
    const candles = db.prepare(`
        WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n+1 < @count)
        INSERT INTO klines (id,symbol,timeframe,time,open,high,low,close,volume)
        SELECT printf('%08x-1345-4571-9234-%012d', @series,n), @symbol,@tf,
               strftime('%Y-%m-%d %H:%M:%f', CASE WHEN n = 0 AND @tf = 'daily' THEN 0
                 ELSE @last - @step * (@count-1-n) END, 'unixepoch'),
               10.89+n*0.013,11.34+n*0.012,9.83+n*0.011,10.91+n*0.012,10000+n FROM seq`);
    let series = 0;
    for (const [, pool, counts] of markets) {
        db.transaction(() => {
            for (const [i, { symbol }] of pool.entries()) {
                stock.run(symbol, symbol, symbol);
                frames.forEach((tf, j) => candles.run({
                    series: ++series, symbol, tf,
                    count: Math.floor(counts[j] / pool.length) + Number(i < counts[j] % pool.length),
                    step: [60, 300, 86400][j], last: new Date(2024, 0, 61).getTime() / 1000,
                }));
            }
        })();
    }
}

async function verify() {
    await ds.initialize();
    const db = ds.driver.databaseConnection;
    assert.equal(path.resolve(db.name), database);
    seed(db);
    const repo = ds.getRepository(Kline);
    const source = await repo.count();
    assert.equal(source, saturated ? 2223766 : 1768959);
    let maxRead = 0, maxWrite = 0, heap = 0, rss = 0;
    const sample = () => {
        const m = process.memoryUsage();
        heap = Math.max(heap, m.heapUsed);
        rss = Math.max(rss, m.rss);
    };
    const find = repo.find.bind(repo);
    repo.find = async options => {
        const page = await find(options);
        maxRead = Math.max(maxRead, page.length);
        assert.ok(page.length <= READ_PAGE_SIZE);
        sample();
        return page;
    };
    const { Repository } = require('typeorm');
    const upsert = Repository.prototype.upsert;
    Repository.prototype.upsert = async function (page, options) {
        maxWrite = Math.max(maxWrite, page.length);
        assert.ok(page.length <= WRITE_PAGE_SIZE);
        const result = await upsert.call(this, page, options);
        sample();
        return result;
    };
    const cpuStart = process.cpuUsage();
    const started = Date.now();
    const engines = [];
    let retained = 0;
    for (const [market, pool, counts] of markets) {
        const engine = new MarketDataService(ds.getRepository(Stock), repo, null, null, market);
        engine.logger = { log() {}, debug() {}, warn() {}, error(message) { throw new Error(message); } };
        await engine.init();
        assert.equal(engine.gameDay, 61);
        assert.equal(engine.stocks.size, pool.length);
        for (const { symbol } of pool) {
            const s = engine.stocks.get(symbol);
            for (const [i, key] of ['kline1min', 'kline5min', 'klineDaily'].entries()) {
                assert.ok(s[key].length <= HISTORY_CACHE_LIMITS[frames[i]]);
                retained += s[key].length;
            }
        }
        engines.push(engine);
        console.log(market, 'ready', pool.length, 'instruments', counts.reduce((a, b) => a + b), 'archive rows');
    }
    assert.equal(retained, saturated ? 960640 : 581833);
    assert.equal(await repo.count(), source);
    const restoreMs = Date.now() - started;
    const restoreCpu = process.cpuUsage(cpuStart);
    const concurrent = await Promise.all(engines.map(async (engine, index) => {
        const [, pool, counts] = markets[index];
        const bars = await engine.getBacktestKlines(pool[0].symbol, '1min');
        assert.equal(bars.length, Math.ceil(counts[0] / pool.length));
        return bars.length;
    }));
    const closing = Date.now();
    const closeStart = process.cpuUsage();
    for (const engine of engines) {
        for (let minute = 0; minute < 240; minute++) {
            await engine.generateTick();
        }
        await engine.endOfDay();
        assert.equal(engine.gameDay, 62);
    }
    Repository.prototype.upsert = upsert;
    const after = await repo.count();
    // This version increments minuteCounter before aggregation (minutes 1..240).
    assert.equal(after, source + 76 * (240 + 49 + 1));
    assert.equal(maxWrite, WRITE_PAGE_SIZE);
    sample();
    const closeCpu = process.cpuUsage(closeStart);
    console.log(JSON.stringify({ node: process.version, saturated, source, retained, concurrent, added: after - source, maxRead, maxWrite,
        restoreCpuMs: Math.round((restoreCpu.user + restoreCpu.system) / 1000),
        closeCpuMs: Math.round((closeCpu.user + closeCpu.system) / 1000),
        restoreMs, closeMs: Date.now() - closing, sampledHeapMiB: Math.ceil(heap / 1048576),
        sampledRssMiB: Math.ceil(rss / 1048576), peakRssMiB: Math.ceil(process.resourceUsage().maxRSS / 1024) }));
    assert.ok(process.resourceUsage().maxRSS < 700 * 1024, 'peak RSS reached the staging memory limit');
}

verify().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(async () => {
    if (ds.isInitialized) await ds.destroy();
    for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(database + suffix, { force: true });
    fs.rmdirSync(dir);
});
