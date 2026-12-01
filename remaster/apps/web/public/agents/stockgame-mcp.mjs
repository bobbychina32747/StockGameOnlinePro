#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { GameClient } from './game-client.mjs';

const game = new GameClient({
  origin:process.env.STOCKGAME_ORIGIN, market:process.env.STOCKGAME_MARKET || 'CN',
  username:process.env.STOCKGAME_USERNAME, password:process.env.STOCKGAME_PASSWORD
});
const choice = (...values) => ({type:'string', enum:values});
const integer = (minimum, maximum) => ({type:'integer', minimum, maximum});
const symbol = {type:'string', minLength:1, maxLength:20, description:'Game ticker from quotes in this realm.'};
const requestId = {type:'string', pattern:'^[A-Za-z0-9_:-]{8,100}$', description:'Unique decision ID. Reuse it with the same input on a retry.'};
const order = {symbol, side:choice('buy','sell','short','cover'), type:choice('market','limit','stop','stop-limit','fok','ioc','iceberg'),
  quantity:integer(1,1000000), price: {...integer(1,100000000),description:'Limit price in integer cents, e.g. 1234 for 12.34.'},
  triggerPrice:{...integer(1,100000000),description:'Stop trigger price in integer cents.'}, displayQuantity:integer(1,999999)};
const orderRequired = ['symbol','side','type','quantity'];
const definitions = new Map();
function tool(name, description, properties, required, run, readOnly = true) {
  definitions.set(name,{run, schema:{name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
    annotations:{readOnlyHint:readOnly,destructiveHint:!readOnly,idempotentHint:true,openWorldHint:true}}});
}

tool('market_status','Game clock, current session and trading status in the configured realm.',{},[],()=>game.marketStatus());
tool('quotes','List simulated stocks in this realm or look up one ticker. Prices in cents, changePct in percent. Paginate using offset.',{symbol,offset:integer(0,100000),limit:integer(1,100)},[],a=>game.quotes(a));
tool('candles','Read the most recent OHLCV bars for one ticker. Prices in cents; time in Unix milliseconds.',{symbol,interval:choice('1m','5m','60m','day','week','month'),limit:integer(1,300)},['symbol'],a=>game.history(a.symbol,a.interval,a.limit));
tool('order_book','Read bids and asks for a ticker. Prices in cents, quantities in shares.',{symbol},['symbol'],a=>game.book(a.symbol));
tool('portfolio','Read the authenticated player’s marked equity, positions, funds and working orders. Monetary values are in cents.',{},[],()=>game.portfolio());
tool('scorecard','Read the player’s server-valued equity, initial capital and valuation time for a skill comparison.',{},[],()=>game.scorecard());
tool('activity','Read this player’s latest orders or fills, newest first. Monetary values are in cents.',{kind:choice('orders','trades'),limit:integer(1,100)},['kind'],a=>game.activity(a.kind,a.limit));
tool('leaderboard','Read the live game leaderboard for this realm. Player names are masked by the server. returnPct is a percentage.',{limit:integer(1,50)},[],a=>game.leaderboard(a.limit));
tool('estimate_order','Preview a simulated order including executable quantity and fees in cents. Does not place the order.',order,orderRequired,a=>game.estimate(a));
tool('place_order','Place a simulated order in the player’s realm. Prices in integer cents. A receipt may represent an open or partially filled order. Reuse the requestId after connection failures.',
  {...order,requestId},[...orderRequired,'requestId'],({requestId,...input})=>game.command({kind:'order',input},requestId),false);
tool('cancel_order','Cancel an existing order belonging to this player. Use a new requestId for the cancellation and reuse it on a retry.',
  {orderId:{type:'string',minLength:1,maxLength:100},requestId},['orderId','requestId'],a=>game.command({kind:'cancel',orderId:a.orderId},a.requestId),false);
tool('command_status','Look up the original order or cancellation receipt after a timeout. Pending means the outcome is still unknown.',{requestId},['requestId'],a=>game.commandStatus(a.requestId));

function validate(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
  for (const key of schema.required) if (!Object.hasOwn(args,key)) throw new Error('Missing '+key);
  for (const [key,v] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties,key)) throw new Error('Unknown argument: '+key);
    const s=schema.properties[key];
    if (s.type==='integer' && (!Number.isInteger(v) || v<s.minimum || v>s.maximum)) throw new Error('Invalid integer: '+key);
    if (s.type==='string' && (typeof v!=='string' || (s.minLength && !v.trim()) || v.length<(s.minLength??0) || v.length>(s.maxLength??Infinity) ||
        (s.pattern && !new RegExp(s.pattern).test(v)) || (s.enum && !s.enum.includes(v)))) throw new Error('Invalid value: '+key);
  }
}
const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
async function dispatch(request) {
  switch(request.method) {
    case 'initialize': return {protocolVersion:versions.includes(request.params?.protocolVersion)?request.params.protocolVersion:versions[0],
      capabilities:{tools:{}},serverInfo:{name:'stockgame-player',version:'1.0.0'},
      instructions:'Independent simulated player. Prices are in cents. Query command_status with the original requestId if the outcome of a write is uncertain.'};
    case 'ping': return {};
    case 'tools/list': return {tools:Array.from(definitions.values(),d=>d.schema)};
    case 'tools/call': {
      const def=definitions.get(request.params?.name);
      if (!def) throw Object.assign(new Error('Unknown tool'),{code:-32602});
      try {
        const args=request.params.arguments ?? {};
        validate(def.schema.inputSchema,args);
        const result=await def.run(args);
        return {content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,isError:result.success===false || result.valid===false};
      } catch(error) { return {content:[{type:'text',text:error.message}],isError:true}; }
    }
    default: throw Object.assign(new Error('Method not found'),{code:-32601});
  }
}
const send = response => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...response})+'\n');
for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  let request;
  try { request=JSON.parse(line); } catch { send({id:null,error:{code:-32700,message:'Parse error'}}); continue; }
  if (request?.jsonrpc!=='2.0' || typeof request.method!=='string' ||
      (request.id!==undefined && !['string','number'].includes(typeof request.id))) {
    send({id:null,error:{code:-32600,message:'Invalid Request'}}); continue;
  }
  if (request.id===undefined) continue;
  try { send({id:request.id,result:await dispatch(request)}); }
  catch(error) { send({id:request.id,error:{code:error.code??-32603,message:error.message}}); }
}
