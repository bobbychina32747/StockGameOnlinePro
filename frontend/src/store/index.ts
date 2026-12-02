import { create } from 'zustand';
import api, { setUnauthorizedHandler, setSessionRenewedHandler } from '../services/api.client';
import { gameTradingTime, tradingMinutesFor } from '../data/trading-calendar';

// localStorage 安全解析：数据损坏时回退默认值，避免整站崩溃
function safeParse<T>(raw: string | null, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

// ─── 用户/认证 Store ───
interface AuthState {
  token: string | null;
  user: { id: string; username: string; role: string } | null;
  setAuth: (token: string, user: { id: string; username: string; role: string }) => void;
  logout: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  token: localStorage.getItem('token'),
  user: safeParse<AuthState['user']>(localStorage.getItem('user'), null),
  setAuth: (token, user) => {
    if (useAuthStore.getState().user?.id !== user.id) {
      accountRequestVersion++;
      useAccountStore.setState({ account: null, positions: [] });
      useMarketStore.setState({ prices: {}, ticks: [], klines: {}, orderBook: {} });
    }
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(user));
    set({ token, user });
  },
  logout: () => {
    accountRequestVersion++;
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    set({ token: null, user: null });
    // 登出时重置账户/行情缓存，避免数据残留到下一个登录用户
    useAccountStore.setState({ account: null, positions: [] });
    useMarketStore.setState({ prices: {}, ticks: [], klines: {}, orderBook: {} });
  },
}));

// ─── 行情数据 Store ───
interface TickData {
  symbol: string;
  price: number;
  volume: number;
  timestamp: number;
  time?: string;
}

interface MarketState {
  prices: Record<string, number>;
  ticks: TickData[];
  klines: Record<string, Record<string, any[]>>;
  orderBook: Record<string, any>;
  marketRegime: string;
  gameDay: number;
  stocks: any[];
  setStocks: (stocks: any[]) => void;
  setPrices: (prices: Record<string, number>) => void;
  addTick: (tick: TickData) => void;
  addTicks: (ticks: TickData[]) => void;
  setKlines: (symbol: string, tf: string, data: any[]) => void;
  setOrderBook: (symbol: string, book: any) => void;
}

function realmSymbol(stocks: {symbol:string;market?:string}[], mode:string, selected:string) {
  const inRealm = (stock:{market?:string}) => (stock.market ?? 'CN') === mode;
  return stocks.some(stock => stock.symbol === selected && inRealm(stock)) ? selected : stocks.find(inRealm)?.symbol ?? '';
}

export const useMarketStore = create<MarketState>((set) => ({
  prices: {},
  ticks: [],
  klines: {},
  orderBook: {},
  marketRegime: 'sideways',
  gameDay: 0,
  stocks: [],
  setStocks: (stocks) => {
    set({ stocks });
    const ui = useUIStore.getState();
    const symbol = realmSymbol(stocks, ui.marketMode, ui.selectedSymbol);
    if (symbol !== ui.selectedSymbol) ui.setSelectedSymbol(symbol);
  },
  setPrices: (prices) => set({ prices }),
  addTick: (tick) => {
    useMarketStore.getState().addTicks([tick]);
  },
  // Phase C: 按 tick 批量 set（一次 setState 处理整批），消除"每 tick O(n) 全拷 + 逐条 set"的 GC 压力
  addTicks: (rawTicks) => {
    const valid = (rawTicks || []).filter((tick) =>
      typeof tick?.symbol === 'string' &&
      typeof tick?.price === 'number' && isFinite(tick.price) && tick.price >= 0 &&
      typeof tick?.volume === 'number' && isFinite(tick.volume) && tick.volume >= 0 &&
      typeof tick?.timestamp === 'number' && isFinite(tick.timestamp) &&
      tick.timestamp >= 0 && tick.timestamp <= 1e9
    );
    if (valid.length === 0) return;
    set((state) => {
      const prices = { ...state.prices };
      for (const t of valid) prices[t.symbol] = t.price;
      const ticks = [...state.ticks.slice(-100), ...valid].slice(-100);
      // Q5：由 tick 实时维护 1min K 线（tick=1分钟，后端 bar 时间公式同步复现）
      // S2 时段同步：TICKS_PER_DAY=240，1min 时间映射真实A股时段(0-119→9:30-11:30, 120-239→13:00-15:00)
      const klines = { ...state.klines };
      for (const tick of valid) {
        const market = tick.symbol.startsWith('H') ? 'HK' : tick.symbol.startsWith('U') ? 'US' : 'CN';
        const minutes = tradingMinutesFor(market);
        const time = tick.time && Number.isFinite(Date.parse(tick.time)) ? tick.time
          : gameTradingTime(market, Math.floor(tick.timestamp / minutes), tick.timestamp % minutes).toISOString();
        const symKlines = { ...(klines[tick.symbol] || {}) };
        const arr = (symKlines['1min'] || []).slice();
        const last = arr[arr.length - 1];
        if (last && new Date(last.time).getTime() === new Date(time).getTime()) {
          // 同一分钟：更新 close/high/low，累加 volume
          arr[arr.length - 1] = {
            ...last,
            close: tick.price,
            high: Math.max(last.high, tick.price),
            low: Math.min(last.low, tick.price),
            volume: last.volume + tick.volume,
          };
        } else {
          // Match the backend's minute bars: previous close opens the next candle.
          // Using the incoming close for all four prices makes every live candle flat.
          const open = Number.isFinite(last?.close) ? last.close
            : Number.isFinite(state.prices[tick.symbol]) ? state.prices[tick.symbol] : tick.price;
          arr.push({ time, open, high: Math.max(open, tick.price), low: Math.min(open, tick.price), close: tick.price, volume: tick.volume });
          // 大 cap：session 内头部不滚动（防 LoD 头部桶重排 = 历史只读）
          if (arr.length > 50000) arr.shift();
        }
        symKlines['1min'] = arr;
        klines[tick.symbol] = symKlines;
      }
      return { prices, ticks, klines };
    });
  },
  setKlines: (symbol, tf, data) =>
    set((state) => ({
      klines: {
        ...state.klines,
        [symbol]: { ...(state.klines[symbol] || {}), [tf]: data },
      },
    })),
  setOrderBook: (symbol, book) =>
    set((state) => ({ orderBook: { ...state.orderBook, [symbol]: book } })),
}));

// ─── 账户 Store ───
interface AccountState {
  account: any | null;
  positions: any[];
  fetchAccount: (mode?: string) => Promise<void>;
  setAccount: (data: any) => void;
}

let accountRequestVersion = 0;

export const useAccountStore = create<AccountState>((set) => ({
  account: null,
  positions: [],
  fetchAccount: async (mode: string = useUIStore.getState().marketMode) => {
    if (mode !== useUIStore.getState().marketMode) return;
    const requestVersion = ++accountRequestVersion;
    try {
      const data = await api.get(`/account?mode=${mode}`).then((r) => r.data);
      if (requestVersion !== accountRequestVersion) return;
      set({ account: data.account, positions: data.positions || [] });
    } catch (e) {
      console.error('获取账户失败', e);
    }
  },
  setAccount: (data) => {
    accountRequestVersion++;
    set({ account: data.account, positions: data.positions || [] });
  },
}));

// ─── UI Store ───
interface UIState {
  notifications: { id: number; message: string; type: 'info' | 'success' | 'error' }[];
  addNotification: (message: string, type?: 'info' | 'success' | 'error') => void;
  removeNotification: (id: number) => void;
  selectedSymbol: string;
  setSelectedSymbol: (s: string) => void;
  selectedTimeframe: string;
  setSelectedTimeframe: (tf: string) => void;
  marketMode: string;
  setMarketMode: (mode: string) => void;
  detailSymbol: string | null;
  setDetailSymbol: (s: string | null) => void;
  latestNews: string;
  setLatestNews: (news: string) => void;
  newsHistory: string[];
  addNews: (news: string) => void;
  favoriteSymbols: string[];
  toggleFavorite: (s: string) => void;
  notices: any[];
  addNotice: (item: any) => void;
  markNoticesRead: () => void;
  animEnabled: boolean;
  setAnimEnabled: (v: boolean) => void;
  debugMode: boolean;
  setDebugMode: (v: boolean) => void;
  debugGlobal: boolean;
  setDebugGlobal: (v: boolean) => void;
  // Phase B: 盘后固定价格交易窗口（CN 15:00-15:30，限价=收盘价）
  postCloseTrading: boolean;
  setPostCloseTrading: (v: boolean) => void;
  tutorialStep: number;
  tutorialDone: boolean;
  tutorialEvent: (event: string) => void;
  skipTutorial: () => void;
  density: 'standard' | 'compact';
  setDensity: (d: 'standard' | 'compact') => void;
  theme: 'dark' | 'light';
  setTheme: (t: 'dark' | 'light') => void;
  // A1 移动端：设备判断 + 底部Tab（行情/图表/交易）
  isMobile: boolean;
  setMobile: (v: boolean) => void;
  mobileTab: 'list' | 'chart' | 'trade';
  setMobileTab: (t: 'list' | 'chart' | 'trade') => void;
}

export const useUIStore = create<UIState>((set) => ({
  notifications: [],
  addNotification: (message, type = 'info') => {
    const id = Date.now();
    set((s) => ({ notifications: [...s.notifications, { id, message, type }] }));
    setTimeout(() => {
      set((s) => ({ notifications: s.notifications.filter((n) => n.id !== id) }));
    }, 3000);
  },
  removeNotification: (id) =>
    set((s) => ({ notifications: s.notifications.filter((n) => n.id !== id) })),
  selectedSymbol: localStorage.getItem('ss.symbol') || 'T1',
  setSelectedSymbol: (s) => { localStorage.setItem('ss.symbol', s); set({ selectedSymbol: s }); },
  selectedTimeframe: localStorage.getItem('ss.tf') || '1min',
  setSelectedTimeframe: (tf) => { localStorage.setItem('ss.tf', tf); set({ selectedTimeframe: tf }); },
  marketMode: localStorage.getItem('ss.mode') || 'CN', // B1 多市场：CN/HK/US
  setMarketMode: (mode) => {
    const current = useUIStore.getState();
    if (!['CN','HK','US'].includes(mode) || mode === current.marketMode) return;
    const symbol = realmSymbol(useMarketStore.getState().stocks, mode, current.selectedSymbol);
    accountRequestVersion++;
    useAccountStore.setState({ account:null, positions:[] });
    localStorage.setItem('ss.mode', mode);
    localStorage.setItem('ss.symbol', symbol);
    set({ marketMode:mode, selectedSymbol:symbol, detailSymbol:null, latestNews:'' });
  },
  detailSymbol: null,
  setDetailSymbol: (s) => set({ detailSymbol: s }),
  latestNews: '',
  setLatestNews: (news) => set({ latestNews: news }),
  newsHistory: [],
  favoriteSymbols: (localStorage.getItem('ss.fav') || '').split(',').filter(Boolean),
  toggleFavorite: (sym) =>
    set((s) => {
      const fav = s.favoriteSymbols.includes(sym)
        ? s.favoriteSymbols.filter((x) => x !== sym)
        : [...s.favoriteSymbols, sym];
      localStorage.setItem('ss.fav', fav.join(','));
      return { favoriteSymbols: fav };
    }),
  theme: (localStorage.getItem('ss.theme') as any) || 'dark',
  setTheme: (t) => { localStorage.setItem('ss.theme', t); set({ theme: t }); },
  isMobile: false,
  setMobile: (v) => set({ isMobile: v }),
  mobileTab: 'list',
  setMobileTab: (t) => set({ mobileTab: t }),
  // Q6 通知中心（localStorage 持久化，cap 50）
  notices: safeParse<any[]>(localStorage.getItem('ss.notices'), []),
  addNotice: (item) =>
    set((s) => {
      const notices = [{ id: Date.now() + Math.random(), read: false, time: Date.now(), ...item }, ...s.notices].slice(0, 50);
      localStorage.setItem('ss.notices', JSON.stringify(notices));
      return { notices };
    }),
  markNoticesRead: () =>
    set((s) => {
      const notices = s.notices.map((n) => ({ ...n, read: true }));
      localStorage.setItem('ss.notices', JSON.stringify(notices));
      return { notices };
    }),
  // Q12 设置：动画开关 + 字体密度
  animEnabled: localStorage.getItem('ss.anim') !== '0',
  setAnimEnabled: (v) => { localStorage.setItem('ss.anim', v ? '1' : '0'); set({ animEnabled: v }); },
  debugMode: false,
  setDebugMode: (v) => set({ debugMode: v }),
  // P6 全服休市交易（管理员开启后所有用户休市可下单）
  debugGlobal: false,
  setDebugGlobal: (v) => set({ debugGlobal: v }),
  // Phase B: 盘后固定价格交易窗口
  postCloseTrading: false,
  setPostCloseTrading: (v) => set({ postCloseTrading: v }),
  // 新手教程：7 步引导（localStorage 持久化）
  tutorialStep: Number(localStorage.getItem('ss.tut') || 0),
  tutorialDone: localStorage.getItem('ss.tutDone') === '1',
  tutorialEvent: (event) => {
    const done = localStorage.getItem('ss.tutDone') === '1';
    if (done) return;
    const cur = Number(localStorage.getItem('ss.tut') || 0);
    // 事件 → 步骤完成映射（0 welcome 需点下一步；1 buy；2 timeframe；3 limit；4 mode；5 tx）
    const eventMap: Record<string, number> = { buy: 1, timeframe: 2, limit: 3, mode: 4, tx: 5 };
    const target = eventMap[event];
    if (target != null && cur === target) {
      const next = cur + 1;
      localStorage.setItem('ss.tut', String(next));
      set({ tutorialStep: next });
    }
  },
  skipTutorial: () => {
    localStorage.setItem('ss.tut', '6');
    localStorage.setItem('ss.tutDone', '1');
    set({ tutorialStep: 6, tutorialDone: true });
  },
  density: (localStorage.getItem('ss.density') as any) || 'standard',
  setDensity: (d) => { localStorage.setItem('ss.density', d); set({ density: d }); },
  addNews: (news) =>
    set((s) => ({
      latestNews: news,
      newsHistory: [news, ...s.newsHistory].slice(0, 20),
    })),
}));

// Phase C: 401 统一走 logout（清 store 残留 + ProtectedRoute 自动跳登录，不再整页硬刷新）
setUnauthorizedHandler(() => {
  useAuthStore.getState().logout();
});
setSessionRenewedHandler(session => {
  useAuthStore.getState().setAuth(session.token, session.user);
});
