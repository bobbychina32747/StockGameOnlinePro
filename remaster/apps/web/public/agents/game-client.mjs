export const DEFAULT_ORIGIN = 'https://game.bobbycn.cc';
export const markets = ['CN', 'HK', 'US'];

function gameOrigin(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use an HTTPS game origin or a local HTTP origin, without credentials or a path.');
  }
  return url.origin;
}
function cents(value) { return Math.round(value * 100); }
function readScore(state, market) {
  const a = state.accounts?.[market];
  const clock = state.simulatedAt?.[market];
  if (!a?.id || a.market !== market || !clock?.date || !Number.isSafeInteger(state.worldVersion) ||
      ![a.initialEquity, a.equity, a.cash, a.debt].every(Number.isSafeInteger) ||
      !Array.isArray(a.positions) || !Array.isArray(state.orders) || !a.funds) {
    throw new Error('Missing account, market clock or marked equity in the game snapshot.');
  }
  return {
    accountId: a.id, market, observedAt: state.worldVersion,
    clock: {date: clock.date, day: clock.day, minute: clock.minute, phase: clock.phase},
    initialEquityCents: a.initialEquity, equityCents: a.equity, cashCents: a.cash,
    debtCents: a.debt, leverage: a.leverage,
    positions: a.positions.filter(p => p.quantity !== 0 || (p.shortQuantity ?? 0) !== 0).length,
    openOrders: state.orders.filter(o => ['pending', 'partial', 'open'].includes(o.status)).length,
    fundHoldings: Array.isArray(state.formal?.fundHoldings)
      ? state.formal.fundHoldings.filter(f => Number(f.shares) !== 0).length
      : Object.values(a.funds).filter(shares => shares !== 0).length
  };
}
function receipt(result, key) {
  if (typeof result?.success !== 'boolean') throw new Error('No final command receipt. Look up the original requestId.');
  const fill = result.data?.fill;
  const fees = result.data?.fees ?? fill?.fees;
  return {
    requestId: key, success: result.success, error: result.error || undefined,
    order: result.order || undefined,
    fill: fill ? {symbol: fill.symbol, side: fill.side, quantity: fill.quantity,
      priceCents: cents(fill.price), turnoverCents: cents(fill.totalCost),
      feeCents: fees?.totalFees == null ? undefined : cents(fees.totalFees)} : undefined,
    version: result.version
  };
}

export class GameClient {
  #username;
  #password;
  #sessions = new Map();
  constructor({origin = DEFAULT_ORIGIN, market = 'CN', username, password} = {}) {
    this.origin = gameOrigin(origin);
    if (!markets.includes(market)) throw new Error('Market must be CN, HK or US.');
    this.market = market;
    this.#username = username;
    this.#password = password;
  }

  async #request(path, {method = 'GET', body, token, key, login = false} = {}) {
    const headers = {Accept: 'application/json', 'X-Game-Realm': this.market};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
    let response;
    try {
      response = await fetch(this.origin + path, {
        method, headers, body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(25000)
      });
    } catch {
      throw new Error('Game API connection failed.' + (key ? ' Check command_status with the same requestId before retrying.' : ''));
    }
    if (!response.ok) {
      let message = 'Game API HTTP ' + response.status;
      if (!login) {
        const detail = await response.json().catch(() => null);
        if (typeof detail?.message === 'string') message += ' — ' + detail.message.slice(0, 240);
      }
      if (key && response.status >= 500) message += ' Check command_status with the same requestId.';
      throw Object.assign(new Error(message), {status: response.status});
    }
    return response.json();
  }
  #token(api) {
    if (!this.#sessions.has(api)) {
      if (!this.#username || !this.#password) throw new Error('Configure STOCKGAME_USERNAME and STOCKGAME_PASSWORD for a dedicated game account.');
      const body = {username: this.#username, password: this.#password};
      if (api === 'v2') body.market = this.market;
      const login = this.#request(api === 'v2' ? '/api/v2/auth/login' : '/api/auth/login', {method:'POST', body, login:true})
        .then(value => {
          if (typeof value.token !== 'string' || !value.token || (api === 'v2' && value.market !== this.market)) {
            throw new Error('The game did not issue a session for this account and market.');
          }
          return value.token;
        }).catch(error => { this.#sessions.delete(api); throw error; });
      this.#sessions.set(api, login);
    }
    return this.#sessions.get(api);
  }
  async #authenticated(api, path, options) {
    const session = this.#token(api);
    const token = await session;
    try { return await this.#request(path, {...options, token}); }
    catch (error) {
      if (error.status !== 401) throw error;
      if (this.#sessions.get(api) === session) this.#sessions.delete(api);
      return this.#request(path, {...options, token: await this.#token(api)});
    }
  }
  async marketStatus() {
    const value = await this.#request('/api/market/state');
    const s = value.markets?.[this.market];
    if (!s) throw new Error('Game did not return this market.');
    return {market: this.market, gameDay: s.gameDay, isTradingTime: s.isTradingTime,
      offHoursTrading: !!value.offHoursTrading, clock: s.clock, regime: s.marketRegime};
  }
  async quotes({symbol, offset = 0, limit = 25} = {}) {
    const list = await this.#request('/api/market/stocks');
    const selected = list.filter(s => s.market === this.market && (!symbol || s.symbol === symbol));
    if (symbol && !selected.length) throw new Error('Symbol is unavailable in ' + this.market + '.');
    return {market: this.market, total: selected.length, offset,
      stocks: selected.slice(offset,offset+limit).map(s => ({symbol:s.symbol,name:s.name,industry:s.industry,
        priceCents:cents(s.price),changePct:s.changePct,volume:s.dayVolume}))};
  }
  async history(symbol, interval = 'day', limit = 30) {
    const bars = await this.#authenticated('v2','/api/v2/history/'+encodeURIComponent(symbol)+'?interval='+interval);
    return {market:this.market, symbol, interval, priceUnit:'cents', bars:bars.slice(-limit)};
  }
  book(symbol) { return this.#authenticated('v2','/api/v2/book/'+encodeURIComponent(symbol)); }
  async portfolio() {
    const state = await this.#authenticated('v2','/api/v2/state');
    const account = state.accounts?.[this.market];
    return {score:readScore(state,this.market),positions:account.positions, funds:account.funds,
      fundHoldings:state.formal?.fundHoldings?.map(f=>({fundId:f.fundId,shares:f.shares})),
      pendingOrders:state.orders.filter(o=>['pending','partial','open'].includes(o.status))};
  }
  async scorecard() { return (await this.portfolio()).score; }
  async activity(kind, limit=25) {
    const rows = await this.#authenticated('v2','/api/v2/activity/'+kind);
    if (kind === 'trades') return {trades:rows.slice(0,limit).map(t=>({
      orderId:t.orderId, symbol:t.symbol, side:t.side, quantity:t.quantity, priceCents:t.price,
      turnoverCents:cents(t.turnover), feeCents:cents(t.totalFees), createdAt:t.createdAt
    }))};
    return {orders:rows.slice(0,limit).map(o=>({id:o.id, symbol:o.symbol, type:o.type, side:o.side,
      quantity:o.quantity, filled:o.filledQty, status:o.status, averagePriceCents:o.averagePrice,
      limitPriceCents:o.price ?? undefined, createdAt:o.createdAt}))};
  }
  async leaderboard(limit=20) {
    const list = await this.#authenticated('legacy','/api/ranking?market='+this.market+'&sort=totalReturn&limit='+limit);
    return {market:this.market, rows:list.map((r,i)=>({marketRank:i+1, globalRank:r.rank, name:r.username,
      builtInBot:r.isBot, equityCents:cents(r.totalEquity),returnPct:+(r.totalReturn*100).toFixed(4)}))};
  }
  estimate(input) {
    return this.#authenticated('v2','/api/v2/orders/estimate',{method:'POST',body:{market:this.market,input}});
  }
  async command(command, requestId) {
    const result = await this.#authenticated('v2','/api/v2/commands',{method:'POST',key:requestId,body:{...command,market:this.market}});
    return receipt(result,requestId);
  }
  async commandStatus(requestId) {
    const r = await this.#authenticated('v2','/api/v2/commands/'+encodeURIComponent(requestId));
    return r.found ? {found:true,result:receipt(r.result,requestId)} : {found:false,pending:!!r.pending};
  }
}
