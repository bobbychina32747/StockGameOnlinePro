require('reflect-metadata');
const {mkdtempSync, readdirSync, rmSync} = require('node:fs');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const Database = require('better-sqlite3');
const {DataSource, getMetadataArgsStorage} = require('typeorm');
const {Module} = require('@nestjs/common');
const {NestFactory} = require('@nestjs/core');
const {JwtService} = require('@nestjs/jwt');
const {migrateAccountWork} = require('../scripts/migrate-account-work.cjs');
const {WorkService} = require('../dist/src/modules/account/work.service');
const {AccountController} = require('../dist/src/modules/account/account.controller');
const {AccountService} = require('../dist/src/modules/account/account.service');
const {JwtStrategy} = require('../dist/src/modules/auth/strategies/jwt.strategy');
const {TradingEngineService} = require('../dist/src/core/trading-engine/trading-engine.service');
const {RiskManagerService} = require('../dist/src/core/risk-manager/risk-manager.service');
const {SeasonService} = require('../dist/src/modules/season/season.service');
const entitiesDir = join(__dirname, '../dist/src/infrastructure/database/entities');
for (const file of readdirSync(entitiesDir).filter(f => f.endsWith('.entity.js'))) require(join(entitiesDir, file));
const entities = getMetadataArgsStorage().tables.map(row => row.target);

describe('work income in a real game SQLite database', () => {
    let directory, file, db, work, season, risk, accountService, user, accounts, now;
    async function open(synchronize) {
        db = await new DataSource({type:'better-sqlite3', database:file, entities, synchronize}).initialize();
        const repo = name => db.getRepository(name);
        const engine = new TradingEngineService(repo('orders'), repo('accounts'), repo('positions'), repo('transactions'), repo('dividend_snapshots'));
        const market = {gameDay:1};
        season = new SeasonService(repo('seasons'), repo('season_entries'), repo('accounts'), market, market, market);
        work = new WorkService(db, engine, season);
        risk = new RiskManagerService(repo('accounts'), repo('daily_snapshots'), repo('positions'), repo('transactions'));
        accountService = new AccountService(repo('accounts'), repo('positions'), repo('transactions'), repo('fund_holdings'),
            repo('orders'), repo('reset_audit_logs'), risk, engine, null, repo('achievements'), season, db);
    }
    beforeEach(async () => {
        directory = mkdtempSync(join(tmpdir(),'stock-work-'));
        file = join(directory,'game.sqlite');
        now = Date.parse('2026-03-07T12:00:00Z');
        jest.spyOn(Date,'now').mockImplementation(() => now);
        await open(true);
        user = await db.getRepository('users').save({username:'fixture',password:'unused'});
        accounts = {};
        for (const marketMode of ['CN','HK','US']) accounts[marketMode] = await db.getRepository('accounts').save({userId:user.id,marketMode});
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        if (db?.isInitialized) await db.destroy();
        rmSync(directory,{recursive:true,force:true});
    });
    const act = (market, action) => work.act(user.id, market, action);
    const balance = market => db.getRepository('accounts').findOneByOrFail({id:accounts[market].id});
    const get = market => work.get(user.id,market);
    const denied = (action, code = 409) => expect(action).rejects.toMatchObject({status:code});

    test('the authenticated HTTP contract works on an existing game database after an additive migration', async () => {
        await db.destroy();
        const old = new Database(file);
        try {
            old.exec('DROP TABLE account_work_shifts'); // only the synthetic fixture predating work
            expect(migrateAccountWork(old)).toEqual({added:true});
        } finally { old.close(); }
        await open(false);
        const secret = 'synthetic-account-work-http-test-secret';
        class Root {}
        Module({controllers:[AccountController], providers:[
            {provide:AccountService,useValue:{}}, {provide:WorkService,useValue:work},
            {provide:JwtStrategy,useFactory:() => new JwtStrategy({get:() => secret},db.getRepository('users'))},
        ]})(Root);
        const app = await NestFactory.create(Root,{logger:false,abortOnError:false});
        try {
            app.setGlobalPrefix('api');
            await app.listen(0,'127.0.0.1');
            const url = await app.getUrl() + '/api/account/work?mode=HK';
            expect((await fetch(url)).status).toBe(401);
            const token = new JwtService({secret}).sign({sub:user.id});
            const headers = {Authorization:'Bearer '+token,'Content-Type':'application/json'};
            const call = async action => {
                const response = await fetch(url,{method:action?'POST':'GET', headers, ...(action?{body:JSON.stringify({action})}:{})});
                if (response.ok) expect(response.headers.get('cache-control')).toBe('no-store');
                return {status:response.status,data:await response.json()};
            };
            expect(await call()).toMatchObject({status:200,data:{state:'available'}});
            expect(await call('start')).toMatchObject({status:200,data:{state:'working',success:true}});
            expect(await call('collect')).toMatchObject({status:409});
            now += 900000;
            expect(await call('collect')).toMatchObject({status:200,data:{state:'paid',success:true,wage:200}});
            expect((await balance('HK')).cash).toBe(100200);
        } finally { await app.close(); }
    });

    test('starts once, survives restart, pays once, and keeps investment performance separate from the deposit', async () => {
        expect(await get('CN')).toEqual({state:'available',wage:200,durationSeconds:900,readyAt:null,availableAt:null});
        await denied(act('X','start'),400);
        await denied(act('CN','pay'),400);
        await denied(act('CN','collect'));
        const starts = await Promise.allSettled([act('CN','start'), act('CN','start')]);
        expect(starts.filter(r => r.status==='fulfilled')).toHaveLength(1);
        expect(starts.find(r => r.status==='rejected').reason.status).toBe(409);
        expect(await get('CN')).toMatchObject({state:'working',readyAt:'2026-03-07T12:15:00.000Z'});
        await denied(act('CN','collect'));
        await db.destroy(); await open(false);
        expect(await get('CN')).toMatchObject({state:'working',readyAt:'2026-03-07T12:15:00.000Z'});
        const repo = db.getRepository('accounts');
        await repo.update(accounts.CN.id,{cash:100100});
        await risk.dailySettlement(await balance('CN'),1,[]);
        now += 900000;
        const [payments] = await Promise.all([
            Promise.allSettled([act('CN','collect'),act('CN','collect')]), accountService.setLeverage(user.id,'CN',2),
        ]);
        expect(payments.filter(r => r.status==='fulfilled')).toHaveLength(1);
        expect(payments.find(r => r.status==='fulfilled').value).toMatchObject({success:true,state:'paid',availableAt:'2026-03-07T16:00:00.000Z'});
        expect(payments.find(r => r.status==='rejected').reason.status).toBe(409);
        expect(await balance('CN')).toMatchObject({cash:100300,leverage:2,totalEquity:100300,initialEquity:100200,peakEquity:100300,dayStartEquity:100300,totalPnl:100});
        expect(await balance('HK')).toMatchObject({cash:100000,initialEquity:100000});
        await risk.dailySettlement(await balance('CN'),2,[]);
        expect(await balance('CN')).toMatchObject({dailyPnl:0,totalPnl:100,totalTrades:0});
        const metrics = await risk.calculateMetrics(await balance('CN'),[]);
        expect(metrics.dailyReturns).toEqual([0.001,0]);
        expect(metrics.maxDrawdown).toBe(0);
        expect(metrics.totalReturn).toBeCloseTo(100/100200,10);
        expect(await db.getRepository('transactions').count()).toBe(0);
        await db.destroy(); await open(false);
        await denied(act('CN','collect'));
        expect((await balance('CN')).cash).toBe(100300);
    });

    test('midnight and DST follow the realm, and overnight collection occupies the new day', async () => {
        now = Date.parse('2026-03-08T04:55:00Z'); // New York 23:55, before spring-forward Sunday.
        await act('US','start');
        now += 900000;
        expect(await act('US','collect')).toMatchObject({state:'paid',availableAt:'2026-03-09T04:00:00.000Z'});
        await denied(act('US','start'));
        expect((await get('HK')).state).toBe('available');
        now = Date.parse('2026-03-09T03:59:59.999Z');
        await denied(act('US','start'));
        now++;
        expect(await act('US','start')).toMatchObject({state:'working'});
    });

    test('independent settlement queues and database connections cannot pay a second wage', async () => {
        const other = await new DataSource({type:'better-sqlite3',database:file,entities}).initialize();
        try {
            // Use WAL, like production; a competing stale reader must retry the operation.
            await db.query('PRAGMA journal_mode=WAL');
            await other.query('PRAGMA busy_timeout=50');
            await db.query('PRAGMA busy_timeout=50');
            const otherWorker = new WorkService(other, new TradingEngineService(), new SeasonService());
            for (const action of ['start','collect']) {
                const results = await Promise.allSettled([act('CN',action),otherWorker.act(user.id,'CN',action)]);
                expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
                expect([409,503]).toContain(results.find(item => item.status === 'rejected').reason.status);
                now += 900000;
            }
            expect(await balance('CN')).toMatchObject({cash:100200,initialEquity:100200});
            await denied(otherWorker.act(user.id,'CN','collect'));
        } finally { await other.destroy(); }
    });

    test('season enrollment and claiming observe the same starting equity, and a failed payment rolls back', async () => {
        await act('HK','start'); now += 900000;
        await db.query("CREATE TRIGGER fail_wage BEFORE UPDATE OF cash ON accounts BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
        await expect(act('HK','collect')).rejects.toThrow('synthetic failure');
        expect((await get('HK')).state).toBe('working');
        expect((await balance('HK')).cash).toBe(100000);
        await db.query('DROP TRIGGER fail_wage');
        const [entry, rejected] = await Promise.allSettled([season.enroll(user.id),act('HK','collect')]);
        expect(entry.value.success).toBe(true);
        expect(rejected.reason.status).toBe(409);
        expect(await get('HK')).toMatchObject({state:'season-blocked'});
        await denied(act('CN','start'));
        const hkEntry = await db.getRepository('season_entries').findOneByOrFail({accountId:accounts.HK.id});
        expect(hkEntry.startEquity).toBe(100000);
        await season.settleSeason();
        expect(await act('HK','collect')).toMatchObject({state:'paid'});
        expect((await db.getRepository('season_entries').findOneByOrFail({id:hkEntry.id})).finalReturn).toBe(0);
    });
});

test('the additive migration preserves old accounts and permits repeated execution', () => {
    const db = new Database(':memory:');
    try {
        db.exec("CREATE TABLE accounts(id varchar PRIMARY KEY, cash real); INSERT INTO accounts VALUES('old',12345.67)");
        expect(migrateAccountWork(db)).toEqual({added:true});
        db.exec("INSERT INTO account_work_shifts VALUES('old','2026-12-01',1,NULL,200)");
        expect(migrateAccountWork(db)).toEqual({added:false});
        expect(db.prepare('SELECT cash FROM accounts').get().cash).toBe(12345.67);
        expect(db.prepare('SELECT count(*) n FROM account_work_shifts').get().n).toBe(1);
        expect(() => db.exec("INSERT INTO account_work_shifts VALUES('old','2026-12-02',2,NULL,200)")).toThrow(/UNIQUE/);
    } finally { db.close(); }
});
