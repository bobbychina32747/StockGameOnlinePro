import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { siteAuthApi, GameSession } from './site-auth';
import { tokenAlgorithm } from './token-kind';

export interface AiPortfolio {
  market:string; cash:number; cashWeight:number|null; equity:number|null; debt:number; collateral:number;
  holdings:Array<{symbol:string;code:string;name:string;quantity:number;marketValue:number|null;weight:number|null;estimated:boolean}>;
}

const API_BASE = '/api';

const api = axios.create({
  baseURL: API_BASE,
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' },
});

// 自动注入 JWT Token
type SessionRequest = InternalAxiosRequestConfig & { retryWithToken?: string; playerId?: string };
api.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = localStorage.getItem('token');
  const request = config as SessionRequest;
  if (request.retryWithToken && request.retryWithToken !== token) {
    throw new axios.CanceledError('游戏账号已切换');
  }
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`;
    try { request.playerId = JSON.parse(localStorage.getItem('user') || 'null')?.id; }
    catch { request.playerId = undefined; }
  }
  return config;
});

// 401 统一登出回调（由 store 注册，避免 api.client ↔ store 循环依赖）
let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  unauthorizedHandler = fn;
}
let renewedHandler: ((session: GameSession) => void) | null = null;
export function setSessionRenewedHandler(fn: (session: GameSession) => void) {
  renewedHandler = fn;
}

// 401 时清除token并统一登出（Phase C：不再整页硬跳转，store 残留由 logout 清理）
api.interceptors.response.use(
  (res) => res,
  async (err: AxiosError) => {
    // 登录/注册接口的 401 由业务层处理（展示错误信息），不触发登出
    const url = err.config?.url || '';
    const isAuthRequest = url.includes('/auth/login') || url.includes('/auth/register');
    const currentToken = localStorage.getItem('token');
    const requestAuthorization = err.config?.headers?.Authorization;
    // 旧账号请求迟到时，不能清掉已切换的新账号会话。
    const belongsToCurrentSession = !!currentToken && requestAuthorization === `Bearer ${currentToken}`;
    if (err.response?.status === 401 && !isAuthRequest && belongsToCurrentSession) {
      const config = err.config as SessionRequest;
      if (tokenAlgorithm(currentToken) === 'EdDSA' && !config.retryWithToken && renewedHandler) {
        try {
          // A sleeping tab may miss the timer. Renew once before discarding its session.
          const session = await siteAuthApi.session();
          const latest = localStorage.getItem('token');
          if ('token' in session) {
            if (latest !== currentToken && latest !== session.token) return Promise.reject(err);
            if (latest === currentToken) renewedHandler(session);
            // A site cookie can now belong to a different player. Never replay the old player's request there.
            if (config.playerId !== session.user.id) return Promise.reject(err);
            config.retryWithToken = session.token;
            return api.request(config);
          }
          if (latest !== currentToken) return Promise.reject(err);
        } catch (renewError: any) {
          if (localStorage.getItem('token') !== currentToken || renewError.response?.status !== 401) {
            return Promise.reject(err);
          }
        }
      }
      if (unauthorizedHandler) unauthorizedHandler();
    }
    return Promise.reject(err);
  },
);

// ─── Auth ───
export const authApi = {
  login: (username: string, password: string, rememberMe = false) =>
    api.post<Pick<GameSession, 'token' | 'user'>>('/auth/login', { username, password, rememberMe }).then((r) => r.data),
  register: (username: string, password: string, rememberMe = false) =>
    api.post<Pick<GameSession, 'token' | 'user'> | { success: false; error: string }>(
      '/auth/register', { username, password, rememberMe },
    ).then((r) => r.data),
};

// ─── Phase C: 模拟大赛 ───
export const seasonApi = {
  enroll: () => api.post('/season/enroll').then((r) => r.data),
  current: () => api.get('/season/current').then((r) => r.data),
  leaderboard: (market: string = 'ALL', limit: number = 20) => api.get('/season/leaderboard', { params: { market, limit } }).then((r) => r.data),
  history: () => api.get('/season/history').then((r) => r.data),
};

// ─── Account (所有接口接受 mode 参数) ───
export const accountApi = {
  get: (mode: string = 'US') => api.get(`/account?mode=${mode}`).then((r) => r.data),
  metrics: (mode: string = 'US') => api.get(`/account/metrics?mode=${mode}`).then((r) => r.data),
  history: (mode: string = 'US') => api.get(`/account/history?mode=${mode}`).then((r) => r.data),
  transactions: (mode: string = 'US') => api.get(`/account/transactions?mode=${mode}`).then((r) => r.data),
  reviews: () => api.get(`/account/reviews`).then((r) => r.data),
  // Phase C: 成就服务端化
  achievements: () => api.get(`/account/achievements`).then((r) => r.data),
  unlockAchievement: (code: string) => api.post(`/account/achievements`, { code }).then((r) => r.data),
  setLeverage: (mode: string, leverage: number) =>
    api.post(`/account/leverage?mode=${mode}`, { leverage }).then((r) => r.data),
  reset: (mode: string, preset: string) =>
    api.post(`/account/reset?mode=${mode}`, { preset }).then((r) => r.data),
  transfer: (fromMode: string, toMode: string, amount: number) =>
    api.post(`/account/transfer?fromMode=${fromMode}&toMode=${toMode}`, { amount }).then((r) => r.data),
};

// ─── Trading (所有接口接受 mode 参数) ───
export const tradingApi = {
  placeOrder: (mode: string, data: {
    symbol: string; type: string; side: string; quantity: number; price?: number; triggerPrice?: number; displayQty?: number;
    // REFACTOR-5 E：可选幂等键（同账户同 id 重复提交 → 服务端返回既有订单 + duplicate:true）
    clientOrderId?: string;
  }) => api.post(`/trading/order?mode=${mode}`, data).then((r) => r.data),
  cancelOrder: (mode: string, id: string) =>
    api.delete(`/trading/order/${id}?mode=${mode}`).then((r) => r.data),
  getPending: (mode: string = 'US') =>
    api.get(`/trading/orders/pending?mode=${mode}`).then((r) => r.data),
  getHistory: (mode: string = 'US') =>
    api.get(`/trading/history?mode=${mode}`).then((r) => r.data),
};

// ─── Market ───
export const marketApi = {
  prices: () => api.get('/market/prices').then((r) => r.data),
  stocks: () => api.get('/market/stocks').then((r) => r.data),
  indices: () => api.get('/market/indices').then((r) => r.data),
  state: () => api.get('/market/state').then((r) => r.data),
  reports: (symbol?: string) => api.get(`/market/reports${symbol ? '?symbol=' + symbol : ''}`).then((r) => r.data),
  aiOpponents: (market?: string) => api.get('/market/ai-opponents', { params:{market} }).then((r) => r.data),
  aiPortfolio: (market:string,kind:'bot'|'opponent',id:string,signal:AbortSignal) =>
    api.get<AiPortfolio>('/market/ai-portfolio', { params:{market,kind,id}, signal }).then(r=>r.data),
  flowSignals: (symbol: string) => api.get(`/market/flow-signals?symbol=${symbol}`).then((r) => r.data),
  backtest: (params: any) => api.get('/market/backtest', { params }).then((r) => r.data),
  klines: (symbol: string, timeframe: string) =>
    api.get(`/market/klines?symbol=${symbol}&timeframe=${timeframe}`).then((r) => r.data),
  orderBook: (symbol: string) =>
    api.get(`/market/orderbook?symbol=${symbol}`).then((r) => r.data),
};

// ─── Admin（调试模式）───
export const adminApi = {
  debug: (on: boolean) => api.post(`/admin/debug`, { on }).then((r) => r.data),
  debugStatus: () => api.get(`/admin/debug`).then((r) => r.data),
  debugGlobal: (on: boolean) => api.post(`/admin/debug/global`, { on }).then((r) => r.data),
};

// ─── Ranking ───
export const rankingApi = {
  get: (limit = 20, sort?: string, market?: string, botsOnly = false) =>
    api.get('/ranking', {params:{limit,sort:sort || 'totalReturn',market:market || 'ALL',botsOnly}}).then(r=>r.data),
};

// ─── Fund ───
export const fundApi = {
  list: () => api.get('/fund').then((r) => r.data),
  subscribe: (id: string, amount: number, mode: string = 'US') =>
    api.post(`/fund/${id}/subscribe?amount=${amount}&mode=${mode}`).then((r) => r.data),
  redeem: (id: string, shares: number, mode: string = 'US') =>
    api.post(`/fund/${id}/redeem?shares=${shares}&mode=${mode}`).then((r) => r.data),
};

export default api;
