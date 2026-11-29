import { describe, it, expect } from 'vitest';
import type { Candle } from '../src/types.js';
import type { PositionContext } from '../src/analysis/backtest/Backtester.js';
import {
  MeanReversionStrategy,
  meanReversionEligible,
  meanReversionExit,
  rsiAt,
  wilderRsi,
} from '../src/analysis/backtest/strategies/MeanReversionStrategy.js';
import { RandomEntryStrategy } from '../src/analysis/backtest/strategies/RandomEntryStrategy.js';
import { donchianAtr } from '../src/analysis/backtest/strategies/DonchianStrategy.js';

const t0 = Date.parse('2020-01-01T00:00:00Z');
const DAY = 86400000;

function series(closes: number[]): Candle[] {
  return closes.map((c, i) => ({
    symbol: 'A',
    open: c,
    high: c + 1,
    low: c - 1,
    close: c,
    volume: 1000,
    timestamp: new Date(t0 + i * DAY),
  }));
}

/** 220 根稳定上涨，然后两天急跌：仍在 200 日均线之上，RSI(2) 很低 */
function uptrendThenDip(): number[] {
  const closes = Array.from({ length: 220 }, (_, k) => 100 + k);
  closes.push(closes[219] - 8, closes[219] - 16);
  return closes;
}

/** 220 根稳定下跌，然后两天急跌：在 200 日均线之下 */
function downtrendThenDip(): number[] {
  const closes = Array.from({ length: 220 }, (_, k) => 400 - k);
  closes.push(closes[219] - 8, closes[219] - 16);
  return closes;
}

describe('wilderRsi', () => {
  it('seeds with the simple average of the first changes, then smooths', () => {
    // 涨跌 +1, −0.5, +1.5：初值 涨 0.5 跌 0.25；之后 涨 1.0 跌 0.125
    expect(wilderRsi([10, 11, 10.5, 12], 2)).toBeCloseTo(100 - 100 / 9, 10);
  });

  it('is 100 without losses, 0 without gains and 50 when flat', () => {
    expect(wilderRsi([1, 2, 3, 4], 2)).toBe(100);
    expect(wilderRsi([4, 3, 2, 1], 2)).toBe(0);
    expect(wilderRsi([2, 2, 2, 2], 2)).toBe(50);
  });

  it('is undefined with too few closes', () => {
    expect(wilderRsi([1, 2], 2)).toBeUndefined();
  });
});

describe('rsiAt', () => {
  it('uses the last 51 closes including bar i', () => {
    const closes = Array.from({ length: 80 }, (_, k) => 100 + ((k * 7) % 5));
    const c = series(closes);
    expect(rsiAt(c, 79)).toBeCloseTo(wilderRsi(closes.slice(29, 80), 2)!, 12);
  });

  it('is undefined before bar 50', () => {
    expect(rsiAt(series(new Array(60).fill(1)), 49)).toBeUndefined();
  });
});

describe('MeanReversionStrategy entry', () => {
  it('buys a sharp dip above the 200-bar average', () => {
    const c = series(uptrendThenDip());
    const i = c.length - 1;
    const s = MeanReversionStrategy().generateSignal(c, i, undefined) as any;
    expect(s?.direction).toBe('long');
    expect(s.riskPerShare).toBeCloseTo(
      2 * donchianAtr(c.slice(i - 55, i + 1))!,
      12
    );
  });

  it('does not buy a dip below the 200-bar average', () => {
    const c = series(downtrendThenDip());
    expect(
      MeanReversionStrategy().generateSignal(c, c.length - 1, undefined)
    ).toBeNull();
  });

  it('does not buy without a low RSI', () => {
    const c = series(Array.from({ length: 222 }, (_, k) => 100 + k));
    expect(
      MeanReversionStrategy().generateSignal(c, c.length - 1, undefined)
    ).toBeNull();
  });

  it('does not change the signal when a later bar changes', () => {
    const closes = uptrendThenDip();
    const i = closes.length - 1;
    const a = MeanReversionStrategy().generateSignal(
      series([...closes, 1]),
      i,
      undefined
    ) as any;
    const b = MeanReversionStrategy().generateSignal(
      series([...closes, 9999]),
      i,
      undefined
    ) as any;
    expect(a?.direction).toBe('long');
    expect(b?.direction).toBe('long');
  });
});

describe('meanReversionExit', () => {
  const pos = (entryIdx: number): PositionContext => ({
    side: 'long',
    entryIdx,
    entryPrice: 100,
  });

  it('exits when the close is above the 5-bar average including the bar', () => {
    // 最后 5 根：10, 10, 10, 10, 11 → 平均 10.2，收盘 11 > 10.2
    const c = series([10, 10, 10, 10, 10, 11]);
    expect(meanReversionExit(c, 5, pos(5))?.direction).toBe('flat');
  });

  it('holds while the close is at or below the 5-bar average', () => {
    const c = series([10, 10, 10, 10, 10, 10]);
    expect(meanReversionExit(c, 5, pos(3))).toBeNull();
  });

  it('includes the current bar in the 5-bar average', () => {
    // 含当天：11, 11, 11, 11, 11 → 平均 11，收盘 11 不大于 11
    // 不含当天：5, 11, 11, 11, 11 → 平均 9.8，会误判为出场
    const c = series([5, 11, 11, 11, 11, 11]);
    expect(meanReversionExit(c, 5, pos(5))).toBeNull();
  });

  it('exits once the bar index is 9 bars past the entry', () => {
    const c = series(new Array(20).fill(10));
    expect(meanReversionExit(c, 18, pos(10))).toBeNull(); // 8 根
    expect(meanReversionExit(c, 19, pos(10))?.direction).toBe('flat'); // 9 根
  });

  it('is what the strategy returns while a position is open', () => {
    const c = series([10, 10, 10, 10, 10, 11]);
    expect(
      (MeanReversionStrategy().generateSignal(c, 5, pos(5)) as any)?.direction
    ).toBe('flat');
  });
});

describe('meanReversionEligible', () => {
  it('requires the close above the 200-bar average', () => {
    expect(meanReversionEligible(series(uptrendThenDip()), 221)).toBe(true);
    expect(meanReversionEligible(series(downtrendThenDip()), 221)).toBe(false);
    expect(meanReversionEligible(series(uptrendThenDip()), 198)).toBe(false);
  });
});

describe('RandomEntryStrategy with custom rules', () => {
  it('draws only on eligible bars and uses the given exit', () => {
    const c = series(new Array(80).fill(10));
    const eligibleBars = new Set([60, 70]);
    const strat = RandomEntryStrategy({
      probability: 1,
      seed: 1,
      symbol: 'A',
      eligible: (_h, i) => eligibleBars.has(i),
      exit: () => ({
        timestamp: new Date(0),
        direction: 'flat',
        reason: 'test',
      }),
    });
    const entries: number[] = [];
    for (let i = 0; i < 80; i++) {
      const s = strat.generateSignal(c.slice(0, i + 1), i, undefined) as any;
      if (s?.direction === 'long') entries.push(i);
    }
    expect(entries).toEqual([60, 70]);
    const exit = strat.generateSignal(c, 79, {
      side: 'long',
      entryIdx: 71,
      entryPrice: 10,
    }) as any;
    expect(exit?.reason).toBe('test');
  });
});
