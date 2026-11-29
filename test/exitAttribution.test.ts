import { describe, it, expect } from 'vitest';
import type { Candle } from '../src/types.js';
import type { SymbolTrade } from '../src/analysis/backtest/Portfolio.js';
import {
  armStats,
  classifyExit,
  marketDriftPerBar,
  replayFixedHolding,
  roundedMeanHolding,
  runExitAttribution,
} from '../src/analysis/backtest/exitAttribution.js';
import { runPortfolioBacktest } from '../src/analysis/backtest/Portfolio.js';
import { DonchianStrategy } from '../src/analysis/backtest/strategies/DonchianStrategy.js';

const t0 = Date.parse('2020-01-01T00:00:00Z');
const DAY = 86400000;

function bars(symbol: string, opens: number[]): Candle[] {
  return opens.map((o, i) => ({
    symbol,
    open: o,
    high: o + 1,
    low: o - 1,
    close: o,
    volume: 1000,
    timestamp: new Date(t0 + i * DAY),
  }));
}

function trade(over: Partial<SymbolTrade>): SymbolTrade {
  return {
    symbol: 'A',
    signalIdx: 1,
    entryIdx: 2,
    exitIdx: 4,
    entryDate: new Date(t0 + 2 * DAY),
    exitDate: new Date(t0 + 4 * DAY),
    holdingBars: 2,
    direction: 'long',
    entryPrice: 100.1,
    exitPrice: 101,
    qty: 2,
    pnl: 1.8,
    netPnl: 1.8,
    riskPerShare: 5,
    rMultiple: 0.18,
    ...over,
  };
}

describe('replayFixedHolding', () => {
  const data = { A: bars('A', [100, 100, 100, 104, 106, 110, 120, 130]) };

  it('exits at the open of entryIdx + H with the same slippage', () => {
    const { pairs } = replayFixedHolding([trade({})], data, 3, {
      slippageBps: 10,
      commissionPerTrade: 0,
    });
    const b = pairs[0].b;
    // 第 5 根开盘 110，滑点 0.1% → 109.89
    expect(b.exitIdx).toBe(5);
    expect(b.holdingBars).toBe(3);
    expect(b.exitPrice).toBeCloseTo(109.89, 10);
    expect(b.netPnl).toBeCloseTo((109.89 - 100.1) * 2, 10);
    expect(b.rMultiple).toBeCloseTo(((109.89 - 100.1) * 2) / 10, 10);
    expect(b.exitDate).toEqual(data.A[5].timestamp);
    expect(pairs[0].a).toBeDefined();
  });

  it('charges the commission on both sides', () => {
    const { pairs } = replayFixedHolding([trade({})], data, 3, {
      slippageBps: 10,
      commissionPerTrade: 1,
    });
    expect(pairs[0].b.netPnl).toBeCloseTo((109.89 - 100.1) * 2 - 2, 10);
  });

  it('drops a pair whose fixed exit is past the data', () => {
    const { pairs, excluded } = replayFixedHolding([trade({})], data, 6, {
      slippageBps: 0,
      commissionPerTrade: 0,
    });
    expect(pairs).toHaveLength(0);
    expect(excluded).toBe(1);
  });

  it('drops a pair that A closed on the last bar', () => {
    const { pairs, excluded } = replayFixedHolding(
      [trade({ exitIdx: 7 })],
      data,
      3,
      { slippageBps: 0, commissionPerTrade: 0 }
    );
    expect(pairs).toHaveLength(0);
    expect(excluded).toBe(1);
  });
});

describe('armStats', () => {
  it('adds the 5th-percentile R, the worst R and percent returns', () => {
    const trades = Array.from({ length: 20 }, (_, k) =>
      trade({
        rMultiple: k - 5, // −5 … 14
        netPnl: k,
        entryPrice: 100,
        qty: 1,
        holdingBars: 2,
        exitDate: new Date(t0 + k * DAY),
      })
    );
    const s = armStats(trades);
    expect(s.worstR).toBe(-5);
    expect(s.p5R).toBe(-5); // 最近秩：第 ceil(0.05 × 20) = 1 个
    // 收益率 k%，平均 9.5%，每根持有K线 4.75%
    expect(s.avgPct).toBeCloseTo(9.5, 10);
    expect(s.pctPerBar).toBeCloseTo(4.75, 10);
    expect(s.metrics.tradeCount).toBe(20);
  });
});

describe('roundedMeanHolding', () => {
  it('rounds the mean holding to the nearest bar', () => {
    const h = (...bars: number[]) =>
      roundedMeanHolding(bars.map(b => trade({ holdingBars: b })));
    expect(h(1, 2)).toBe(2); // 1.5
    expect(h(1, 2, 2)).toBe(2); // 1.67
    expect(h(1, 1, 2)).toBe(1); // 1.33
  });
});

describe('classifyExit', () => {
  const diffs = (pos: number, n = 20) =>
    Array.from({ length: n }, (_, k) => (k < pos ? 0.1 : -0.1));

  it('needs 19 of 20 seeds in the same direction in both periods', () => {
    expect(classifyExit(diffs(19), diffs(20))).toBe('exit-better');
    expect(classifyExit(diffs(18), diffs(20))).toBe('no-difference');
    expect(classifyExit(diffs(1), diffs(0))).toBe('fixed-better');
    expect(classifyExit(diffs(20), diffs(0))).toBe('no-difference');
  });

  it('does not count a zero difference in either direction', () => {
    const zeros = new Array<number>(20).fill(0);
    expect(classifyExit(zeros, zeros)).toBe('no-difference');
  });
});

describe('marketDriftPerBar', () => {
  it('averages open-to-next-open returns from the warm-up bar on', () => {
    // 预热 1 根：使用 i = 1, 2 → (110/100 − 1, 121/110 − 1) = 10%, 10%
    const data = { A: bars('A', [50, 100, 110, 121]) };
    const d = marketDriftPerBar(data, 1, new Date(t0 + 2 * DAY));
    expect(d.all).toBeCloseTo(10, 10);
    expect(d.inSample).toBeCloseTo(10, 10); // i = 1
    expect(d.outOfSample).toBeCloseTo(10, 10); // i = 2
  });
});

/** 带趋势和回落的随机游走，用于端到端检查 */
function walk(symbol: string, n: number, seed: number): Candle[] {
  let s = seed;
  const r = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p = Math.max(1, p * (1 + (r() - 0.48) * 0.05));
    return {
      symbol,
      open: o,
      high: Math.max(o, p) * 1.01,
      low: Math.min(o, p) * 0.99,
      close: p,
      volume: 1000,
      timestamp: new Date(t0 + i * DAY),
    };
  });
}

describe('runExitAttribution', () => {
  it('replays every random trade with H = the rounded mean holding', async () => {
    const data = { A: walk('A', 600, 3), B: walk('B', 600, 7) };
    const config = { slippageBps: 5, commissionPerTrade: 0, warmupBars: 56 };
    const baseline = await runPortfolioBacktest(
      data,
      () => DonchianStrategy({ longOnly: true }),
      { ...config, allowShort: false }
    );
    const res = await runExitAttribution(data, baseline, {
      seeds: 3,
      backtestConfig: config,
      splitDate: new Date(t0 + 300 * DAY),
    });
    const allA = res.seedRuns.flatMap(s => s.aTrades);
    const meanHold = allA.reduce((x, t) => x + t.holdingBars, 0) / allA.length;
    expect(res.holding).toBe(Math.round(meanHold));
    expect(res.seedRuns).toHaveLength(3);
    for (const run of res.seedRuns) {
      expect(run.pairs.length + run.excluded).toBe(run.aTrades.length);
      expect(run.pairs.every(p => p.b.holdingBars === res.holding)).toBe(true);
    }
    expect(res.inSampleDiffs).toHaveLength(3);
    expect(res.donchian.holding).toBe(
      Math.round(
        baseline.trades.reduce((x, t) => x + t.holdingBars, 0) /
          baseline.trades.length
      )
    );
  });
});
