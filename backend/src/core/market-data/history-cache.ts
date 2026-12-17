import { In, LessThan, Repository } from 'typeorm';
import { Kline } from '../../infrastructure/database/entities/kline.entity';

// Only the latest bars are resident. Never prune the archive to fit the heap.
export const HISTORY_CACHE_LIMITS = { '1min': 1440, '5min': 1200, daily: 10000 } as const;
export const READ_PAGE_SIZE = 500;
export const WRITE_PAGE_SIZE = 100; // 9 columns per row, below SQLite's legacy 999 variable limit
export type Timeframe = keyof typeof HISTORY_CACHE_LIMITS;
export type Candle = Omit<Kline, 'id' | 'symbol' | 'timeframe'>;
const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/** Use the (symbol, timeframe, time) index. The first row of a tied timestamp
 * wins, matching the old MAX(id) rule without a destructive startup sweep. */
export async function readCandles(
    repo: Repository<Kline>, symbol: string, timeframe: Timeframe, limit: number, before?: Date,
): Promise<Candle[]> {
    const result: Candle[] = [];
    let cursor = before;
    while (result.length < limit) {
        const take = Math.min(READ_PAGE_SIZE, limit - result.length);
        const rows = await repo.find({
            where: cursor ? { symbol, timeframe, time: LessThan(cursor) } : { symbol, timeframe },
            order: { time: 'DESC', id: 'DESC' }, take,
        });
        if (cursor && rows.length && rows[0].time >= cursor) {
            throw new Error('K-line cursor did not advance for ' + symbol + '/' + timeframe);
        }
        for (const { time, open, high, low, close, volume } of rows) {
            if (!Number.isFinite(time.getTime()) || (cursor && time > cursor)) {
                throw new Error('Invalid K-line time order for ' + symbol + '/' + timeframe);
            }
            if (cursor && time.getTime() === cursor.getTime()) continue;
            result.push({ time, open, high, low, close, volume });
            cursor = time;
        }
        if (rows.length < take) break;
        await yieldToEventLoop();
    }
    return result.reverse();
}

export function appendCandle(bars: Candle[], candle: Candle, timeframe: Timeframe) {
    bars.push(candle);
    const overflow = bars.length - HISTORY_CACHE_LIMITS[timeframe];
    if (overflow > 0) bars.splice(0, overflow);
}

// A single market writer owns each symbol. Resolve legacy UUIDs by candle key
// on every attempt, including when a previous commit succeeded but threw.
async function writePage(repo: Repository<Kline>, symbol: string, timeframe: Timeframe, bars: Candle[]) {
    // Group in the database. Even thousands of legacy duplicates per time
    // must not produce more than one identity per input candle.
    const existing = await repo.createQueryBuilder('k')
        .select('k.time', 'time').addSelect('MAX(CAST(k.id AS TEXT))', 'id')
        .where({ symbol, timeframe, time: In(bars.map(bar => bar.time)) })
        .groupBy('k.time').getRawMany<{ time: string | Date, id: string }>();
    const driver = repo.manager.connection.driver;
    const timeColumn = repo.metadata.findColumnWithPropertyName('time');
    const ids = new Map(existing.map(row => [driver.prepareHydratedValue(row.time, timeColumn).getTime(), row.id]));
    const rows = bars.map(({ time, open, high, low, close, volume }) => ({
        id: ids.get(time.getTime()), symbol, timeframe, time, open, high, low, close, volume,
    }));
    await repo.upsert(rows, ['id']);
}

export async function retryWrite(write: () => Promise<void>) {
    try {
        await write();
    } catch {
        await yieldToEventLoop();
        await write();
    }
}

export async function persistCandleBatches(
    repo: Repository<Kline>, symbol: string, timeframe: Timeframe, bars: Candle[],
) {
    // Newest first so an interrupted prehistory fill can resume before the
    // oldest committed bar. Never materialize ORM entities for the whole day.
    for (let end = bars.length; end > 0;) {
        const start = Math.max(0, end - WRITE_PAGE_SIZE);
        const page = bars.slice(start, end);
        const unique = new Map(page.map(bar => [bar.time.getTime(), bar]));
        const batch = [...unique.values()];
        const write = () => writePage(repo, symbol, timeframe, batch);
        if (repo.queryRunner?.isTransactionActive) {
            // SQLite has one shared connection. Never yield to other requests
            // during a day transaction. Retry at the transaction boundary.
            await write();
        } else {
            await retryWrite(write);
            await yieldToEventLoop();
        }
        end = start;
        while (end && bars[end - 1].time.getTime() === page[0].time.getTime()) end--;
    }
}
