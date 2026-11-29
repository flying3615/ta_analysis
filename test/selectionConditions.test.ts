import { describe, it, expect } from 'vitest';
import type { Candle } from '../src/types.js';
import type { SymbolTrade } from '../src/analysis/backtest/Portfolio.js';
import type { BreakoutFilter } from '../src/analysis/backtest/donchianFilters.js';
import { donchianAtr } from '../src/analysis/backtest/strategies/DonchianStrategy.js';
import { buildCrossSectionRanks } from '../src/analysis/backtest/relativeStrength.js';
import {
  atrPct,
  buildSelectionConditions,
  dollarVolume,
  overlapShare,
  trendAboveAverage,
} from '../src/analysis/backtest/selectionConditions.js';

const t0 = Date.parse('2024-01-01T00:00:00Z');
const DAY = 86400000;

function candle(
  symbol: string,
  day: number,
  close: number,
  range = 2,
  volume = 1000
): Candle {
  return {
    symbol,
    open: close,
    high: close + range / 2,
    low: close - range / 2,
    close,
    volume,
    timestamp: new Date(t0 + day * DAY),
  };
}

/** 收盘价按 closes 给定，振幅 range，成交量 volume */
function series(
  symbol: string,
  closes: number[],
  range = 2,
  volume = 1000
): Candle[] {
  return closes.map((c, d) => candle(symbol, d, c, range, volume));
}

const flat = (n: number, v: number) => new Array<number>(n).fill(v);

describe('buildCrossSectionRanks', () => {
  it('ranks any value with the strict-below percentile', () => {
    const data = {
      A: series('A', flat(3, 10)),
      B: series('B', flat(3, 20)),
      C: series('C', flat(3, 30)),
    };
    const table = buildCrossSectionRanks(data, (c, i) => c[i].close, {
      minUniverse: 3,
    });
    const day = table.get(t0 + 2 * DAY)!;
    expect([day.get('A'), day.get('B'), day.get('C')]).toEqual([0, 0.5, 1]);
  });

  it('skips values that are undefined and dates below the minimum universe', () => {
    const data = {
      A: series('A', flat(3, 10)),
      B: series('B', flat(3, 20)),
      C: series('C', flat(3, 30)),
    };
    const table = buildCrossSectionRanks(
      data,
      (c, i) => (i >= 1 ? c[i].close : undefined),
      { minUniverse: 3 }
    );
    expect(table.has(t0)).toBe(false);
    expect(table.has(t0 + DAY)).toBe(true);
  });
});

describe('trendAboveAverage', () => {
  // 均线含信号K线：最后 3 根 = 9, 9, 12 → 平均 10，收盘 12 > 10
  const c = series('A', [1, 9, 9, 12]);

  it('compares the close with the average that includes the signal bar', () => {
    expect(trendAboveAverage(c, 3, 3)).toBe(true);
    expect(trendAboveAverage(series('A', [1, 10, 10, 10]), 3, 3)).toBe(false);
  });

  it('is undefined without enough bars', () => {
    expect(trendAboveAverage(c, 1, 3)).toBeUndefined();
  });
});

describe('atrPct and dollarVolume', () => {
  it('divides the 56-bar Wilder ATR by the close', () => {
    const closes = Array.from({ length: 80 }, (_, k) => 100 + (k % 7));
    const c = series('A', closes, 3);
    const atr = donchianAtr(c.slice(79 - 55, 80))!;
    expect(atrPct(c, 79)).toBeCloseTo(atr / c[79].close, 12);
    expect(atrPct(c, 54)).toBeUndefined();
  });

  it('averages close × volume over the last 20 bars including the signal bar', () => {
    const c = series('A', flat(25, 10)).map((x, k) => ({
      ...x,
      volume: k,
    }));
    // k = 5..24 的平均值 14.5，× 收盘 10
    expect(dollarVolume(c, 24)).toBeCloseTo(145, 12);
    expect(dollarVolume(c, 18)).toBeUndefined();
  });
});

/**
 * 4 只股票，每只 30 根K线：
 * - 波动（振幅）从 A 到 D 增大，收盘价相同 → ATR% A 最低
 * - 成交量从 A 到 D 增大 → 成交额 A 最低
 * - A、B 最后一根上涨（高于均线），C、D 最后一根下跌
 */
function universe(): Record<string, Candle[]> {
  const make = (s: string, range: number, volume: number, last: number) =>
    series(s, [...flat(29, 100), last], range, volume);
  return {
    A: make('A', 1, 100, 110),
    B: make('B', 2, 200, 110),
    C: make('C', 3, 300, 90),
    D: make('D', 4, 400, 90),
  };
}
const SMALL = {
  minHistory: 20,
  minUniverse: 4,
  trendPeriod: 10,
  atrWindow: 16,
  liquidityWindow: 5,
};

function byName(filters: BreakoutFilter[], name: string) {
  const f = filters.find(x => x.name === name);
  if (!f) throw new Error(`no filter ${name}`);
  return f;
}

describe('buildSelectionConditions', () => {
  const data = universe();
  const filters = buildSelectionConditions(data, SMALL);
  const verdicts = (name: string) =>
    ['A', 'B', 'C', 'D'].map(s =>
      byName(filters, name).evaluate(data[s], 29, 'long')
    );

  it('builds the three pre-registered conditions', () => {
    expect(filters.map(f => f.name)).toEqual([
      'trend',
      'lowVolatility',
      'liquidity',
    ]);
  });

  it('passes trend when the close is above the average', () => {
    expect(verdicts('trend')).toEqual(['pass', 'pass', 'fail', 'fail']);
  });

  it('passes the lower half of ATR% and the upper half of dollar volume', () => {
    // 百分位 0, 1/3, 2/3, 1
    expect(verdicts('lowVolatility')).toEqual(['pass', 'pass', 'fail', 'fail']);
    expect(verdicts('liquidity')).toEqual(['fail', 'fail', 'pass', 'pass']);
  });

  it('passes both halves at exactly the 50th percentile', () => {
    const five = {
      ...universe(),
      E: series('E', [...flat(29, 100), 90], 5, 500),
    };
    const conds = buildSelectionConditions(five, { ...SMALL, minUniverse: 5 });
    // 5 只：C 的百分位正好是 0.5
    expect(byName(conds, 'lowVolatility').evaluate(five.C, 29, 'long')).toBe(
      'pass'
    );
    expect(byName(conds, 'liquidity').evaluate(five.C, 29, 'long')).toBe(
      'pass'
    );
  });

  it('makes every condition undecided before the common history minimum', () => {
    for (const f of filters) {
      expect(f.evaluate(data.A, 18, 'long')).toBe('undecided');
    }
  });

  it('makes every condition undecided when the universe is too small', () => {
    const { D: _d, ...three } = data;
    const small = buildSelectionConditions(three, SMALL);
    for (const f of small) {
      expect(f.evaluate(three.A, 29, 'long')).toBe('undecided');
    }
  });

  it('does not change a verdict when later bars change', () => {
    const longer = Object.fromEntries(
      Object.entries(data).map(([s, c]) => [
        s,
        [...c, candle(s, 30, s === 'A' ? 1 : 500, 50, 99999)],
      ])
    );
    const later = buildSelectionConditions(longer, SMALL);
    for (const name of ['trend', 'lowVolatility', 'liquidity']) {
      for (const s of ['A', 'B', 'C', 'D']) {
        expect(byName(later, name).evaluate(longer[s], 29, 'long')).toBe(
          byName(filters, name).evaluate(data[s], 29, 'long')
        );
      }
    }
  });
});

function trade(symbol: string, signalIdx: number): SymbolTrade {
  return {
    symbol,
    signalIdx,
    entryIdx: signalIdx + 1,
    exitIdx: signalIdx + 2,
    entryDate: new Date(t0 + (signalIdx + 1) * DAY),
    exitDate: new Date(t0 + (signalIdx + 2) * DAY),
    holdingBars: 1,
    direction: 'long',
    entryPrice: 1,
    exitPrice: 1,
    qty: 1,
    pnl: 0,
    netPnl: 0,
    riskPerShare: 1,
    rMultiple: 0,
  };
}

describe('overlapShare', () => {
  const data = universe();
  const filters = buildSelectionConditions(data, SMALL);

  it('is the share of pass trades that also pass the other filter', () => {
    const trades = ['A', 'B', 'C', 'D'].map(s => trade(s, 29));
    // 趋势通过：A、B；其中低波动也通过：A、B → 100%
    expect(
      overlapShare(
        trades,
        data,
        byName(filters, 'trend'),
        byName(filters, 'lowVolatility')
      )
    ).toBe(1);
    // 低波动通过：A、B；其中流动性通过：无 → 0
    expect(
      overlapShare(
        trades,
        data,
        byName(filters, 'lowVolatility'),
        byName(filters, 'liquidity')
      )
    ).toBe(0);
  });

  it('is undefined when no trade passes with both verdicts decided', () => {
    expect(
      overlapShare(
        [trade('A', 5)],
        data,
        byName(filters, 'trend'),
        byName(filters, 'liquidity')
      )
    ).toBeUndefined();
  });
});
