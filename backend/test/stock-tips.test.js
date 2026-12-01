const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const Database = require('better-sqlite3');
const { DataSource, EntitySchema } = require('typeorm');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { StockTip } = require('../dist/src/infrastructure/database/entities/stock-tip.entity');
const { StockTipsService } = require('../dist/src/modules/market/stock-tips.service');
const { StockTipsController } = require('../dist/src/modules/market/stock-tips.controller');
const { JwtStrategy } = require('../dist/src/modules/auth/strategies/jwt.strategy');
const { migrateStockTips } = require('../scripts/migrate-stock-tips.cjs');

const testUser = new EntitySchema({ name: 'TipTestUser', tableName: 'users', columns: {
  id: { type: String, primary: true }, username: { type: String }, isActive: { type: Boolean },
} });
const secret = randomBytes(32).toString('hex');
const jwt = new JwtService({ secret });
const example = { symbol:'H1', stance:'bullish', recipient:'小乙', requestId:'hk-tip-001' };
let app, db, directory, databasePath, endpoint;
const open = () => new DataSource({ type:'better-sqlite3', database:databasePath, entities:[StockTip, testUser] }).initialize();

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'game-private-tips-'));
  databasePath = path.join(directory, 'test.sqlite');
  const seed = new Database(databasePath);
  try {
    seed.exec(`
      CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT UNIQUE, isActive INTEGER);
      CREATE TABLE accounts(userId TEXT, marketMode TEXT, UNIQUE(userId,marketMode));
      CREATE TABLE stocks(id TEXT PRIMARY KEY, symbol TEXT UNIQUE, market TEXT, isActive INTEGER);
      INSERT INTO users VALUES ('a','小甲',1), ('b','小乙',1), ('c','小丙',1), ('onlyUS','美股角色',1), ('off','停用角色',0), ('burst','高频角色',1);
      INSERT INTO accounts VALUES ('a','HK'),('b','HK'),('c','HK'),('a','US'),('b','US'),('onlyUS','US'),('off','HK'),('burst','HK');
      INSERT INTO stocks VALUES ('1','H1','HK',1),('2','U1','US',1),('3','H2','HK',0);
    `);
    migrateStockTips(seed);
    migrateStockTips(seed);
  } finally { seed.close(); }
  db = await open();
  class TestModule {}
  Module({ controllers:[StockTipsController], providers:[
    StockTipsService, { provide:DataSource, useValue:db },
    { provide:JwtStrategy, useFactory:() => new JwtStrategy({get:() => secret}, db.getRepository('TipTestUser')) },
  ] })(TestModule);
  app = await NestFactory.create(TestModule, {logger:false, abortOnError:false});
  app.setGlobalPrefix('api');
  await app.listen(0,'127.0.0.1');
  endpoint = (await app.getUrl()) + '/api/market/stock-tips';
});
afterAll(async () => {
  if (app) await app.close();
  if (db?.isInitialized) await db.destroy();
  if (directory) fs.rmSync(directory, {recursive:true,force:true});
});
async function call(id, mode, body) {
  const response = await fetch(endpoint + '?mode=' + mode, {method:body ? 'POST':'GET',
    headers:{'Content-Type':'application/json', ...(id ? {Authorization:'Bearer '+jwt.sign({sub:id})} : {})},
    body:body ? JSON.stringify(body) : undefined});
  return {status:response.status, data:await response.json(), cache:response.headers.get('cache-control')};
}

test('real HTTP guard, private sender and recipient inboxes, and realm isolation', async () => {
  expect((await call(null,'HK')).status).toBe(401);
  expect((await call(null,'HK',example)).status).toBe(401);
  expect((await call('off','HK')).status).toBe(401);
  expect((await call('onlyUS','HK')).status).toBe(403);
  expect((await call('a','invalid')).status).toBe(400);
  const sends = await Promise.all([call('a','HK',example),call('a','HK',example)]);
  expect(sends).toEqual(Array(2).fill(expect.objectContaining({status:200,data:{success:true}})));
  const inbox = await call('a','HK');
  expect(inbox.cache).toBe('private, no-store');
  const {items} = inbox.data;
  expect(items).toHaveLength(1);
  expect(items[0]).toEqual({id:expect.any(String),symbol:'H1',stance:'bullish',sender:'小甲',recipient:'小乙',createdAt:expect.any(String)});
  expect(Number.isFinite(Date.parse(items[0].createdAt))).toBe(true);
  expect((await call('b','HK')).data.items).toEqual(items);
  expect((await call('c','HK')).data.items).toEqual([]);
  expect((await call('a','US')).data.items).toEqual([]);
  expect((await call('a','HK',{...example,stance:'neutral'})).status).toBe(409);
  expect((await call('a','US',{...example,symbol:'U1'})).status).toBe(409);
  const reopened = await open();
  try {
    const service = new StockTipsService(reopened);
    expect(await service.send('a','HK',example)).toEqual({success:true});
    expect((await service.list('b','HK')).items).toEqual(items);
  } finally { await reopened.destroy(); }
});

test('rejects self, free text, spoofed sender, inactive/foreign stock and recipients without that role', async () => {
  const initialItems = (await call('a','HK')).data.items;
  const changes = [{recipient:'小甲'},{recipient:'停用角色'},{recipient:'美股角色'},{recipient:'不存在'},
    {symbol:'U1'},{symbol:'H2'},{symbol:'UNKNOWN'},{stance:'some prose'},{message:'unsolicited text'},
    {sender:'小丙'},{requestId:'short'}];
  for (const patch of changes) {
    expect((await call('a','HK',{...example,requestId:'invalid-id',...patch})).status).toBe(400);
  }
  expect((await call('a','HK')).data.items).toEqual(initialItems);
});

test('two database connections enforce one rolling quota, including retries after reaching it', async () => {
  const second = await open();
  try {
    const services = [new StockTipsService(db), new StockTipsService(second)];
    const send = (key, index) => services[index % 2].send('burst','HK',{...example,requestId:key});
    const duplicate = await Promise.all(Array.from({length:12}, (_, index) => send('burst-same-key',index)));
    expect(duplicate.every(r=>r.success)).toBe(true);
    const submitted = await Promise.allSettled(Array.from({length:16}, (_,index)=>send('burst-unique-'+index,index)));
    expect(submitted.filter(r=>r.status==='fulfilled')).toHaveLength(9);
    expect(submitted.filter(r=>r.status==='rejected').map(r=>r.reason.getStatus())).toEqual(Array(7).fill(429));
    expect(await send('burst-same-key',0)).toEqual({success:true});
    expect((await services[1].list('burst','HK')).items).toHaveLength(10);
    await db.sql`UPDATE game_stock_tips SET "createdAt"='2000-01-01T00:00:00.000Z' WHERE "senderId"='burst'`;
    expect(await send('burst-later-key',0)).toEqual({success:true});
  } finally { await second.destroy(); }
});
