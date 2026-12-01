import type { CalendarMarket } from '../../common/data/trading-calendar';

export interface AiHolding {
    symbol: string;
    quantity: number;
    fallbackCost?: number;
}

interface PortfolioQuote {
    name: string;
    code: string;
    price?: number;
}

export function aiPortfolio(market: CalendarMarket, cash: number, collateral: number, debt: number,
    positions: AiHolding[], quote: (symbol: string) => PortfolioQuote) {
    const lots = positions.filter(pos => pos.quantity !== 0).map(pos => {
        const { name, code, price } = quote(pos.symbol);
        const quoted = Number.isFinite(price) && price > 0;
        const mark = quoted ? price : pos.fallbackCost;
        const marketValue = Number.isFinite(mark) && mark > 0 ? pos.quantity * mark : null;
        return { symbol: pos.symbol, name, code, quantity: pos.quantity, marketValue,
            estimated: !quoted && marketValue !== null };
    });
    const equity = lots.some(row => row.marketValue === null) ? null
        : cash + collateral - debt + lots.reduce((sum, row) => sum + row.marketValue, 0);
    const weight = (value: number | null) => equity !== null && equity > 0 && value !== null ? value / equity : null;
    lots.sort((a, b) => (b.marketValue === null ? -1 : Math.abs(b.marketValue))
        - (a.marketValue === null ? -1 : Math.abs(a.marketValue)) || a.symbol.localeCompare(b.symbol));
    return { market, cash, collateral, debt, equity, cashWeight: weight(cash),
        holdings: lots.map(row => ({ ...row, weight: weight(row.marketValue) })) };
}
