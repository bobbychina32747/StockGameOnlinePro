import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GameClient } from '../../remaster/apps/web/public/agents/game-client.mjs';

const kit = new URL('../../remaster/apps/web/public/agents/', import.meta.url);
const entry = name => fileURLToPath(new URL(name, kit));
async function fixture(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const data = {url:req.url, method:req.method, headers:req.headers, json};
    requests.push(data);
    try {
      const [status, output] = respond(data);
      res.writeHead(status, {'content-type':'application/json'});
      res.end(JSON.stringify(output));
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({message:error.message})); }
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => {server.closeAllConnections(); return new Promise(resolve => server.close(resolve));});
  return {origin:'http://127.0.0.1:'+server.address().port,requests};
}
function snapshot(id, at=1770000000000, equity=10000000) {
  return {worldVersion:at,simulatedAt:{HK:{date:'2026-12-01',day:67,minute:15,phase:'continuous'}},
    accounts:{HK:{id,market:'HK',initialEquity:10000000,equity,cash:10000000,debt:0,leverage:1,positions:[],funds:{money:0,etf:0}}},
    orders:[]};
}
test('a stdio player uses its own realm, returns cents and preserves command IDs', async t => {
  const upstream = await fixture(t, r => {
    switch(r.url) {
      case '/api/market/stocks': return [200,[{market:'HK',symbol:'H1',price:12.34},{market:'US',symbol:'U1',price:18.9}]];
      case '/api/v2/auth/login': return [200,{token:'realm-session',market:r.json.market}];
      case '/api/auth/login': return [200,{token:'board-session'}];
      case '/api/v2/commands': return [200,{success:r.json.input?.quantity!==2,order:{id:'one-order',status:'pending'}}];
      case '/api/v2/commands/replay-001': return [200,{found:false,pending:true}];
      case '/api/v2/state': return [200,snapshot('local-id')];
      case '/api/ranking?market=HK&sort=totalReturn&limit=20': return [200,[{rank:9,username:'fa***',isBot:false,totalEquity:103000,totalReturn:.03}]];
      default: throw new Error('unexpected route');
    }
  });
  const child=spawn(process.execPath,[entry('stockgame-mcp.mjs')],{stdio:['pipe','pipe','pipe'],
    env:{...process.env,STOCKGAME_ORIGIN:upstream.origin,STOCKGAME_MARKET:'HK',STOCKGAME_USERNAME:'test-user',STOCKGAME_PASSWORD:'test-only-passphrase'}});
  const output=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const completed=once(child,'exit');
  t.after(async()=>{child.stdin.end();await completed;});
  let id=0;
  async function call(method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const line=await output.next();assert.equal(line.done,false);
    assert.doesNotMatch(line.value,/test-only-passphrase|realm-session|board-session/);
    const message=JSON.parse(line.value);assert.equal(message.id,id);return message.result;
  }
  const use=(name,args={})=>call('tools/call',{name,arguments:args});
  assert.equal((await call('initialize',{protocolVersion:'2025-06-18'})).protocolVersion,'2025-06-18');
  const list=await call('tools/list',{});assert.equal(list.tools.length,12);
  assert.deepEqual(list.tools.filter(s=>!s.annotations.readOnlyHint).map(s=>s.name).sort(),['cancel_order','place_order']);
  const quotes=await use('quotes');assert.deepEqual(quotes.structuredContent.stocks,[{symbol:'H1',priceCents:1234}]);
  assert.equal(upstream.requests.length,1);
  const args={symbol:'H1',side:'buy',type:'limit',quantity:1,price:1234,requestId:'replay-001'};
  assert.equal((await use('place_order',{...args,market:'US'})).isError,true);
  assert.equal((await use('place_order',{...args,price:12.34})).isError,true);
  assert.equal((await use('place_order',{...args,requestId:'bad'})).isError,true);
  assert.equal(upstream.requests.length,1);
  assert.equal((await use('place_order',args)).structuredContent.order.id,'one-order');
  await use('place_order',args);
  const writes=upstream.requests.filter(r=>r.url==='/api/v2/commands');
  assert.equal(writes.length,2);assert.deepEqual(writes[0].json,writes[1].json);
  for(const r of writes){assert.equal(r.json.market,'HK');assert.equal(r.headers.authorization,'Bearer realm-session');assert.equal(r.headers['idempotency-key'],args.requestId);}
  assert.equal((await use('place_order',{...args,quantity:2,requestId:'reject-001'})).isError,true);
  assert.equal((await use('command_status',{requestId:args.requestId})).structuredContent.pending,true);
  const score=(await use('scorecard')).structuredContent;assert.equal(score.accountId,'local-id');assert.equal(score.equityCents,10000000);
  const [rank]=(await use('leaderboard')).structuredContent.rows;
  assert.deepEqual([rank.marketRank,rank.globalRank,rank.equityCents,rank.returnPct],[1,9,10300000,3]);
  assert.equal(upstream.requests.at(-1).headers.authorization,'Bearer board-session');
  assert.equal(upstream.requests.filter(r=>r.url==='/api/v2/auth/login').length,1);
});
test('a login cannot bind the player to the wrong realm, and public queries work without a password',async t=>{
  const upstream=await fixture(t,r=>r.url==='/api/v2/auth/login'?[200,{token:'wrong',market:'US'}]:[200,[]]);
  const publicClient=new GameClient({market:'HK',origin:upstream.origin});
  assert.equal((await publicClient.quotes()).total,0);
  await assert.rejects(publicClient.scorecard(),/Configure/);
  const client=new GameClient({market:'HK',origin:upstream.origin,username:'player',password:'local-only'});
  await assert.rejects(client.scorecard(),/account and market/);
  assert.ok(!upstream.requests.some(r=>r.url==='/api/v2/state'));
  assert.throws(()=>new GameClient({origin:'http://example.org'}),/HTTPS/);
});
test('the organizer CLI reads two accounts and closes its saved, BOM-compatible round',async t=>{
  let closing=false;
  const up=await fixture(t,r=>{
    if(r.url==='/api/v2/auth/login')return [200,{token:'player-'+r.json.username,market:'HK'}];
    if(r.url==='/api/v2/state'){
      const id=r.headers.authorization.slice('Bearer player-'.length);
      return [200,snapshot(id,1770000000000+(closing?60000:0),closing&&id==='two'?10100000:10000000)];
    }
    throw new Error('unexpected route');
  });
  const dir=await mkdtemp(join(tmpdir(),'stockgame-judge-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const roster=join(dir,'roster.json'),round=join(dir,'round.json');
  const data={market:'HK',players:[{label:'Strategy A',env:'TEAM_A'},{label:'Strategy B',env:'TEAM_B'}]};
  await writeFile(roster,'\ufeff'+JSON.stringify(data));
  const env={...process.env,STOCKGAME_ORIGIN:up.origin,TEAM_A_USERNAME:'one',TEAM_A_PASSWORD:'local-one',TEAM_B_USERNAME:'two',TEAM_B_PASSWORD:'local-two'};
  const run=action=>promisify(execFile)(process.execPath,[entry('compare.mjs'),action,roster,round],{env});
  await run('start');const baseline=await readFile(round,'utf8');
  await assert.rejects(run('start'));
  assert.equal(await readFile(round,'utf8'),baseline);
  closing=true;const {stdout}=await run('finish');const final=JSON.parse(stdout);
  assert.doesNotMatch(stdout+baseline,/local-one|local-two|Bearer|PASSWORD/);
  assert.deepEqual(final.results.map(r=>[r.label,r.returnPct,r.rank]),[['Strategy B',1,1],['Strategy A',0,2]]);
  assert.ok(final.closedAt>final.openedAt);
});
