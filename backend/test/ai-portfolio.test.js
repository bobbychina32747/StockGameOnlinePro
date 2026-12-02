require('reflect-metadata');
const { randomBytes } = require('node:crypto');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { DataSource } = require('typeorm');
const { MarketController } = require('../dist/src/modules/market/market.controller');
const { MarketService } = require('../dist/src/modules/market/market.service');
const { MarketDataService } = require('../dist/src/core/market-data/market-data.service');
const { BotPlayerService } = require('../dist/src/modules/bots/bot-player.service');
const { RankingService } = require('../dist/src/modules/ranking/ranking.service');
const { SeasonService } = require('../dist/src/modules/season/season.service');
const { JwtStrategy } = require('../dist/src/modules/auth/strategies/jwt.strategy');
const { User } = require('../dist/src/infrastructure/database/entities/user.entity');
const { Account } = require('../dist/src/infrastructure/database/entities/account.entity');
const { Position } = require('../dist/src/infrastructure/database/entities/position.entity');
const { Order } = require('../dist/src/infrastructure/database/entities/order.entity');

let app, db, base, token, cn, hk, service, rankings;
const prices = { T1:30, F1:15, H1:80 };
const fetchPortfolio = (kind,id,market='CN',headers={Authorization:'Bearer '+token}) =>
  fetch(base+'/market/ai-portfolio?'+new URLSearchParams({kind,id,market}), {headers});

beforeAll(async () => {
  db = await new DataSource({type:'better-sqlite3',database:':memory:',synchronize:true,entities:[User,Account,Position,Order]}).initialize();
  const users = db.getRepository(User), accounts = db.getRepository(Account);
  await users.save([{id:'robot',username:'bot_alpha',password:'synthetic',isBot:true},
    {id:'player',username:'bot_lookalike',password:'synthetic',isBot:false}]);
  await accounts.save([{id:'cn-bot',userId:'robot',marketMode:'CN',cash:1100,shortCollateral:40,borrowed:150,initialEquity:1000},
    {id:'hk-bot',userId:'robot',marketMode:'HK',cash:800}, {id:'player-acct',userId:'player',marketMode:'CN',cash:58000}]);
  await db.getRepository(Position).save([{accountId:'cn-bot',symbol:'T1',longQty:10,longCost:8},
    {accountId:'cn-bot',symbol:'F1',shortQty:1,shortCost:10}]);
  cn = new MarketDataService(null,null,null,null,'CN');
  hk = new MarketDataService(null,null,null,null,'HK');
  cn.stocks.set('T1',{name:'芯澜半导体',code:'688001',price:30});
  cn.stocks.set('F1',{name:'江城银行',code:'600001',price:15});
  hk.stocks.set('H1',{name:'香港样本',code:'01234',price:80});
  const riskManager = {getCurrentPrices:()=>prices};
  service = Object.assign(Object.create(MarketService.prototype), {marketData:cn,marketDataHK:hk,
    riskManager,botPlayers:new BotPlayerService(users,accounts)});
  rankings = new RankingService(accounts,{find:async()=>[]},riskManager);
  const secret = randomBytes(32).toString('hex');
  token = new JwtService({secret}).sign({sub:'player'});
  class Fixture {}
  Module({controllers:[MarketController],providers:[
    {provide:MarketService,useValue:{getAiPortfolio:service.getAiPortfolio.bind(service)}},
    {provide:JwtStrategy,useFactory:()=>new JwtStrategy({get:()=>secret},users)},
  ]})(Fixture);
  app = await NestFactory.create(Fixture,{logger:false,abortOnError:false});
  await app.listen(0,'127.0.0.1');
  base = await app.getUrl();
});
afterAll(async () => {if (app) await app.close(); if (db?.isInitialized) await db.destroy();});

test('opponent allocations follow fills and marks, including a cost-only mark, and stay within their realm',async()=>{
  const original = cn.aiLedger[0].cash;
  cn.onAiVirtualFill({tag:'AI1',orderId:'fixture',symbol:'T1',side:'buy',qty:10,price:20});
  cn.aiLedger[0].positions.set('DELISTED',{qty:2,cost:5});
  const body = await (await fetchPortfolio('opponent','AI1')).json();
  expect(body.cash).toBe(original-200);
  expect(body.equity).toBe(original+110);
  expect(cn.getAiOpponents().find(row=>row.id==='AI1').equity).toBe(body.equity);
  expect(body.holdings).toEqual([
    {symbol:'T1',code:'688001',name:'芯澜半导体',quantity:10,marketValue:300,weight:300/body.equity,estimated:false},
    {symbol:'DELISTED',code:'DELISTED',name:'DELISTED',quantity:2,marketValue:10,weight:10/body.equity,estimated:true},
  ]);
  expect(body.cashWeight+body.holdings.reduce((sum,row)=>sum+row.weight,0)).toBeCloseTo(1,10);
  expect(await (await fetchPortfolio('opponent','AI1','HK')).json()).toMatchObject({market:'HK',holdings:[],cashWeight:1});
  cn.onAiVirtualFill({tag:'AI1',orderId:'sell',symbol:'T1',side:'sell',qty:10,price:30});
  expect((await (await fetchPortfolio('opponent','AI1')).json()).holdings.map(row=>row.symbol)).toEqual(['DELISTED']);
});

test('ranked bot marks reconcile long and short inventory, collateral, cash and financing with live rankings',async()=>{
  const detail = await (await fetchPortfolio('bot','bot_alpha')).json();
  expect(detail).toMatchObject({market:'CN',cash:1100,debt:150,collateral:40,equity:1275,cashWeight:1100/1275});
  expect(detail.holdings.map(row=>[row.code,row.quantity,row.marketValue,row.weight])).toEqual([
    ['688001',10,300,300/1275], ['600001',-1,-15,-15/1275]]);
  await rankings.calculateRankings();
  expect(rankings.getRankings(1,'equity','CN',true)).toMatchObject([{botKey:'bot_alpha',username:'Alpha',totalEquity:detail.equity}]);
  const human = rankings.getRankings(50,'equity','CN').find(row=>!row.isBot);
  expect(human).not.toHaveProperty('botKey');
  const season = new SeasonService({findOne:async()=>({id:'season'})},
    {find:async()=>[{userId:'robot',accountId:'cn-bot',marketMode:'CN',startEquity:1000},
      {userId:'player',accountId:'player-acct',marketMode:'CN',startEquity:100000}]},db.getRepository(Account),cn,hk,null);
  const board = await season.leaderboard(null,'CN');
  expect(board.find(row=>row.userId==='robot')).toMatchObject({botKey:'bot_alpha',username:'Alpha',seasonPnl:275});
  expect(board.find(row=>row.userId==='player')).not.toHaveProperty('botKey');
  const cashOnly = await (await fetchPortfolio('bot','bot_alpha','HK')).json();
  expect(cashOnly).toEqual({market:'HK',cash:800,debt:0,collateral:0,equity:800,cashWeight:1,holdings:[]});
  expect(rankings.getRankings(1,'equity','HK',true)[0].totalEquity).toBe(cashOnly.equity);
  delete prices.F1;
  try {
    const missing = await (await fetchPortfolio('bot','bot_alpha')).json();
    expect(missing).toMatchObject({equity:null,cashWeight:null});
    expect(missing.holdings.map(row=>[row.marketValue,row.weight])).toEqual([[300,null],[null,null]]);
  } finally {prices.F1=15;}
});

test('only authenticated players can read an AI, and real players are excluded even with bot-like names',async()=>{
  expect((await fetchPortfolio('opponent','AI1','CN',{})).status).toBe(401);
  for(const [kind,id] of [['bot','bot_lookalike'],['bot','player'],['opponent','unknown']]) {
    expect((await fetchPortfolio(kind,id)).status).toBe(404);
  }
  expect((await fetchPortfolio('human','player')).status).toBe(400);
  expect((await fetchPortfolio('bot','bot_alpha','ALL')).status).toBe(400);
});
