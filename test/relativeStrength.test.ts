import { describe, it, expect } from 'vitest';
import type { Candle } from '../src/types.js';
import type { SymbolTrade } from '../src/analysis/backtest/Portfolio.js';
import {
  buildRankTable,
  momentum,
  rankBuckets,
  relativeStrengthFilter,
} from '../src/analysis/backtest/relativeStrength.js';

const t0 = Date.parse('2024-01-01T00:00:00Z');
const DAY = 86400000;
const OPTS = { lookback: 10, skip: 2, minUniverse: 3 };

/** close[i] = 100 × (1 + slope × i)，可指定从第几天开始有K线 */
function series(symbol: string, slope: number, n = 20, start = 0): Candle[] {
  return Array.from({ length: n }, (_, k) => {
    const day = start + k;
    const close = 100 * (1 + slope * k);
    return {
      symbol,
      open: close,
      high: close,
      low: close,
      close,
      volume: 1000,
      timestamp: new Date(t0 + day * DAY),
    };
  });
}

const rankAt = (
  table: ReturnType<typeof buildRankTable>,
  symbol: string,
  day: number
) => table.get(t0 + day * DAY)?.get(symbol);

describe('momentum', () => {
  it('is close[i − skip] ÷ close[i − lookback] − 1', () => {
    const c = series('A', 0.1);
    // close[13] = 230, close[5] = 150
    expect(momentum(c, 15, 10, 2)).toBeCloseTo(230 / 150 - 1, 12);
  });

  it('is undefined without enough history', () => {
    const c = series('A', 0.1);
    expect(momentum(c, 9, 10, 2)).toBeUndefined();
  });
});

describe('buildRankTable', () => {
  const data = {
    A: series('A', 0.01),
    B: series('B', 0.02),
    C: series('C', 0.03),
    D: series('D', 0.04),
    E: series('E', 0.05),
  };

  it('ranks by the share of symbols with strictly lower momentum', () => {
    const table = buildRankTable(data, OPTS);
    expect(['A', 'B', 'C', 'D', 'E'].map(s => rankAt(table, s, 15))).toEqual([
      0, 0.25, 0.5, 0.75, 1,
    ]);
  });

  it('gives tied symbols the same, lower percentile', () => {
    const table = buildRankTable({ ...data, B2: series('B2', 0.02) }, OPTS);
    // 6 只：A < B = B2 < C < D < E
    expect(rankAt(table, 'B', 15)).toBeCloseTo(1 / 5, 12);
    expect(rankAt(table, 'B2', 15)).toBeCloseTo(1 / 5, 12);
    expect(rankAt(table, 'C', 15)).toBeCloseTo(3 / 5, 12);
  });

  it('ranks only the symbols that have a bar on that date', () => {
    const { E: _e, ...rest } = data;
    // E 在第 15 天没有K线（从第 16 天开始）
    const table = buildRankTable(
      { ...rest, E: series('E', 0.05, 20, 16) },
      OPTS
    );
    expect(rankAt(table, 'E', 15)).toBeUndefined();
    expect(rankAt(table, 'D', 15)).toBe(1); // 4 只中最高
  });

  it('leaves dates with too few rankable symbols undecided', () => {
    const table = buildRankTable(
      { A: data.A, B: data.B },
      { ...OPTS, minUniverse: 3 }
    );
    expect(rankAt(table, 'A', 15)).toBeUndefined();
  });

  it('does not use any close after the date', () => {
    const before = buildRankTable(data, OPTS);
    const changed = data.A.map((c, k) =>
      k > 15 ? { ...c, close: c.close * 10 } : c
    );
    const after = buildRankTable({ ...data, A: changed }, OPTS);
    for (const s of ['A', 'B', 'C', 'D', 'E']) {
      expect(rankAt(after, s, 15)).toBe(rankAt(before, s, 15));
    }
  });
});

describe('relativeStrengthFilter', () => {
  const data = {
    A: series('A', 0.01),
    B: series('B', 0.02),
    C: series('C', 0.03),
    D: series('D', 0.04),
    E: series('E', 0.05),
    F: series('F', 0.06),
  };
  const filter = relativeStrengthFilter(buildRankTable(data, OPTS));

  it('passes a long in the top 20% and fails the rest', () => {
    // 6 只：百分位 0, 0.2, 0.4, 0.6, 0.8, 1
    expect(filter.evaluate(data.E, 15, 'long')).toBe('pass');
    expect(filter.evaluate(data.F, 15, 'long')).toBe('pass');
    expect(filter.evaluate(data.D, 15, 'long')).toBe('fail');
  });

  it('passes a short in the bottom 20%', () => {
    expect(filter.evaluate(data.B, 15, 'short')).toBe('pass');
    expect(filter.evaluate(data.C, 15, 'short')).toBe('fail');
  });

  it('is undecided without a rank', () => {
    expect(filter.evaluate(data.A, 5, 'long')).toBe('undecided');
  });
});

function trade(symbol: string, signalIdx: number, r: number): SymbolTrade {
  return {
    symbol,
    signalIdx,
    entryIdx: signalIdx + 1,
    exitIdx: signalIdx + 3,
    entryDate: new Date(t0 + (signalIdx + 1) * DAY),
    exitDate: new Date(t0 + (signalIdx + 3) * DAY),
    holdingBars: 2,
    direction: 'long',
    entryPrice: 100,
    exitPrice: 100,
    qty: 1,
    pnl: r,
    netPnl: r,
    riskPerShare: 1,
    rMultiple: r,
  };
}

describe('rankBuckets', () => {
  const data = {
    A: series('A', 0.01),
    B: series('B', 0.02),
    C: series('C', 0.03),
    D: series('D', 0.04),
    E: series('E', 0.05),
  };
  const table = buildRankTable(data, OPTS);
  const dataBySymbol = data;

  it('groups trades by the signal-day percentile into quintiles', () => {
    const trades = [
      trade('A', 15, -1), // 0 → 第 1 组
      trade('B', 15, 1), // 0.25 → 第 2 组
      trade('C', 15, 2), // 0.5 → 第 3 组
      trade('E', 15, 3), // 1 → 第 5 组
      trade('E', 16, 5), // 1 → 第 5 组
      trade('A', 5, 9), // 无排名
    ];
    const { buckets, undecided } = rankBuckets(trades, dataBySymbol, table);
    expect(buckets.map(b => b.count)).toEqual([1, 1, 1, 0, 2]);
    expect(buckets[4].avgR).toBeCloseTo(4, 12);
    expect(buckets[0].avgR).toBeCloseTo(-1, 12);
    expect(undecided).toBe(1);
  });
});
