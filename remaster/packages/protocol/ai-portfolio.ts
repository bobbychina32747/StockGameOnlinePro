import type { MarketId } from '../domain/types';

// Currency amounts in this read model use the realm's major currency unit.
export interface AiPortfolio {
  market: MarketId;
  cash: number;
  cashWeight: number | null;
  debt: number;
  collateral: number;
  fundsValue?: number;
  equity: number | null;
  holdings: Array<{
    symbol: string; name: string; code: string; quantity: number;
    marketValue: number | null; weight: number | null; estimated: boolean;
  }>;
}
