import { CalendarMarket, exchangeParts, exchangeTime, isExchangeTradingDate, TRADING_CALENDAR } from '../../common/data/trading-calendar';

const DAY = 86_400_000;
const MINUTE = 60_000;
const EPOCH = Date.UTC(2024, 0, 1);
const ARCHIVE_GAP = 60 * DAY;
const stamp = (bar: HistoryBar) => bar.time instanceof Date ? bar.time.getTime() : new Date(bar.time).getTime();
const isoDay = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

interface HistoryBar { time: Date }
interface StockHistory {
    symbol: string;
    klineDaily: HistoryBar[];
    kline1min: HistoryBar[];
    kline5min: HistoryBar[];
    currentDaily?: HistoryBar;
    current1min?: HistoryBar;
    current5min?: HistoryBar;
}

/** Stored in the market snapshot so later ticks and restarts keep the same join. */
export interface ArchiveJoin { split: number; firstSession: string; sourceOffset: number; sourceDays: number[] }

function firstAtOrAfter(bars: HistoryBar[], split: number) {
    let low = 0, high = bars.length;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (stamp(bars[mid]) < split) low = mid + 1;
        else high = mid;
    }
    return low;
}

/** Build one display calendar for all symbols. The stored OHLCV and game-day clock stay authoritative. */
export function archiveCalendar(market: CalendarMarket, stocks: Iterable<StockHistory>, session: string, gameDay: number, saved?: ArchiveJoin) {
    const years = Object.keys(TRADING_CALENDAR[market].holidays).map(Number);
    const coverageStart = Date.UTC(Math.min(...years), 0, 1) - DAY / 2;
    const sessionStart = Date.parse(session + 'T00:00:00Z');
    // Virtual days count every calendar day from the 2024 epoch. A database without
    // its runtime snapshot may instead have inferred its counter from a real candle.
    const virtualEnd = EPOCH + (gameDay + 2) * DAY;
    const split = saved?.split ?? (virtualEnd < sessionStart - ARCHIVE_GAP ? Math.max(coverageStart, virtualEnd) : coverageStart);
    const symbols = new Set<string>();
    const dailyTimes = new Set<number>(), minuteTimes = new Set<number>();
    let firstReal = Infinity;
    let firstCalendarOnly = Infinity;
    let legacyOffset: number | undefined = saved?.sourceOffset;

    for (const stock of stocks) {
        const windows = [
            {bars:stock.klineDaily ?? [], current:stock.currentDaily, times:dailyTimes},
            {bars:stock.kline1min ?? [], current:stock.current1min, times:minuteTimes},
            {bars:stock.kline5min ?? [], current:stock.current5min, times:minuteTimes},
        ].map(window => ({...window, end:firstAtOrAfter(window.bars, split)}));
        let lastOld = -Infinity, nextReal = Infinity;
        for (const {bars, current, end} of windows) {
            if (end) lastOld = Math.max(lastOld, stamp(bars[end-1]));
            if (bars[end]) nextReal = Math.min(nextReal, stamp(bars[end]));
            if (current) {
                const time = stamp(current);
                if (time < split) lastOld = Math.max(lastOld, time);
                else nextReal = Math.min(nextReal, time);
            }
        }
        if (!Number.isFinite(lastOld)) {
            firstCalendarOnly = Math.min(firstCalendarOnly, nextReal);
            continue;
        }
        // Modern listing prehistory also reaches back into 2024, but continues
        // through the split. Never close a later outage between real sessions.
        if (lastOld < EPOCH - DAY || Math.min(nextReal, sessionStart) - lastOld < ARCHIVE_GAP) continue;
        symbols.add(stock.symbol);
        firstReal = Math.min(firstReal, nextReal);
        // Original daily closes used the generating host's midnight (usually
        // UTC+8, sometimes UTC). Seeded listing bars can instead use the open.
        const daily = windows[0];
        const previous = daily.bars[daily.end-1] ?? daily.current;
        if (previous && legacyOffset === undefined) {
            const time = stamp(previous);
            if (time < split && time % (60 * MINUTE) === 0)
                legacyOffset = Math.round(time / DAY) * DAY - time;
        }
        for (const {bars, current, times, end} of windows) {
            for (let i = 0; i < end; i++) times.add(stamp(bars[i]));
            if (current && stamp(current) < split) times.add(stamp(current));
        }
    }
    if (!symbols.size) return null;
    if (!Number.isFinite(firstReal)) firstReal = firstCalendarOnly;
    const firstSession = saved?.firstSession ?? (Number.isFinite(firstReal) ? exchangeParts(market, new Date(firstReal)).date : session);
    const offset = legacyOffset ?? 480 * MINUTE;
    function sourceDay(time: number, daily: boolean) {
        const local = time + offset;
        const afterMidnight = !daily && market === 'US' && local % DAY <= 300 * MINUTE;
        return Math.floor(local / DAY) - Number(afterMidnight);
    }
    // Minute-only sessions can leave the bounded hot cache. Keep their calendar
    // slots so the remaining archive will still map to the same dates on restart.
    const days = new Set<number>(saved?.sourceDays);
    for (const time of dailyTimes) days.add(sourceDay(time, true));
    for (const time of minuteTimes) days.add(sourceDay(time, false));
    const sourceDays = [...days].sort((a,b) => b-a);
    const midnights = new Map<number, number>();
    let target = Date.parse(firstSession + 'T00:00:00Z') / DAY;
    for (const day of sourceDays) {
        let date: string, weekday: number;
        do {
            target--;
            date = isoDay(target);
            weekday = new Date(target * DAY).getUTCDay();
        } while (TRADING_CALENDAR[market].holidays[date.slice(0,4)]
            ? !isExchangeTradingDate(market, date) : weekday === 0 || weekday === 6);
        midnights.set(day, exchangeTime(market, date, 0).getTime());
    }
    return {
        join: {split, firstSession, sourceOffset: offset, sourceDays},
        project<T extends HistoryBar>(symbol: string, bar: T, daily: boolean): T & {sourceTime?: Date} {
            const time = stamp(bar);
            if (!symbols.has(symbol) || time >= split) return bar;
            const midnight = midnights.get(sourceDay(time, daily));
            if (midnight === undefined) return bar;
            let minute = daily ? 0 : Math.floor((time + offset) % DAY / MINUTE);
            // Early US archives used CN daytime hours. Later virtual US sessions
            // used the China evening and crossed midnight; retain their NY clock.
            if (!daily && market === 'US' && (minute <= 300 || minute >= 18 * 60))
                minute = exchangeParts(market, new Date(time + offset - 480 * MINUTE)).minute;
            return {...bar, sourceTime: bar.time, time: new Date(midnight + minute * MINUTE)};
        },
    };
}
