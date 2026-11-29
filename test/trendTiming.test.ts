import { describe, it, expect } from 'vitest';
import type { Candle } from '../src/types.js';
import {
  equityStats,
  meetsTimingRule,
  simulateTiming,
  timingReport,
  timingSignal,
} from '../src/analysis/backtest/trendTiming.js';

const t0 = Date.parse('2020-01-01T00:00:00Z');
const DAY = 86400000;

/** opens 与 closes 分别给定 */
function bars(opens: number[], closes: number[] = opens): Candle[] {
  return opens.map((o, i) => ({
    symbol: 'SPY',
    open: o,
    high: Math.max(o, closes[i]),
    low: Math.min(o, closes[i]),
    close: closes[i],
    volume: 1,
    timestamp: new Date(t0 + i * DAY),
  }));
}

describe('timingSignal', () => {
  it('holds when the close is strictly above the average including the bar', () => {
    // 均线 3 根：10, 10, 13 → 平均 11，收盘 13 > 11
    const c = bars([10, 10, 13]);
    expect(timingSignal(c, 2, 3)).toBe(true);
    expect(timingSignal(bars([10, 10, 10]), 2, 3)).toBe(false);
    expect(timingSignal(c, 1, 3)).toBeUndefined();
  });
});

describe('simulateTiming', () => {
  // period = 2：第一个信号在第 1 根，持仓从第 2 根开盘开始
  // 收盘：  0:10  1:12（>11 持有） 2:9（<10.5 空仓） 3:12（>10.5 持有） 4:13 5:13
  // 开盘：  0:10  1:10  2:12  3:9  4:12  5:15
  const c = bars([10, 10, 12, 9, 12, 15], [10, 12, 9, 12, 13, 13]);

  it('buys and holds from the first eligible open to the last open', () => {
    const { hold } = simulateTiming(c, { period: 2, slippageBps: 0 });
    // 第 2 根开盘 12 → 第 5 根开盘 15
    expect(hold.equity.at(-1)).toBeCloseTo(15 / 12, 12);
    expect(hold.dates[0]).toEqual(c[2].timestamp);
    expect(hold.dates.at(-1)).toEqual(c[5].timestamp);
  });

  it('holds only after a close above the average, open to open', () => {
    const { timing } = simulateTiming(c, { period: 2, slippageBps: 0 });
    // 区间 2（12→9）：第 1 根信号持有 → ×0.75
    // 区间 3（9→12）：第 2 根信号空仓 → ×1
    // 区间 4（12→15）：第 3 根信号持有 → ×1.25
    expect(timing.equity).toHaveLength(4);
    expect(timing.equity.at(-1)).toBeCloseTo(0.75 * 1.25, 12);
    expect(timing.inMarket).toEqual([true, false, true]);
    expect(timing.switches).toBe(3); // 买、卖、买（最后的卖出不算切换）
  });

  it('charges slippage on every switch and on the final sale', () => {
    const k = 1 - 0.001; // 10 bps
    const { timing, hold } = simulateTiming(c, { period: 2, slippageBps: 10 });
    expect(timing.equity.at(-1)).toBeCloseTo(k * 0.75 * k * k * 1.25 * k, 12);
    expect(hold.equity.at(-1)).toBeCloseTo(k * (15 / 12) * k, 12);
  });

  it('credits a dividend when the position is held through the close before the ex-date', () => {
    const dividends = new Map([
      [c[3].timestamp.getTime(), 0.6], // 除息日第 3 根：区间 2 持有 → 得到
      [c[4].timestamp.getTime(), 0.9], // 除息日第 4 根：区间 3 空仓 → 得不到
    ]);
    const { timing, hold } = simulateTiming(c, {
      period: 2,
      slippageBps: 0,
      dividends,
    });
    // 区间 2：(9 + 0.6) ÷ 12 = 0.8；区间 4：1.25
    expect(timing.equity.at(-1)).toBeCloseTo(0.8 * 1.25, 12);
    // 一直持有：(9.6/12) × ((12 + 0.9)/9) × (15/12)
    expect(hold.equity.at(-1)).toBeCloseTo(0.8 * (12.9 / 9) * 1.25, 12);
  });
});

describe('equityStats', () => {
  const days = (n: number) => new Date(t0 + n * DAY);

  it('computes CAGR from calendar days', () => {
    const s = equityStats([1, 1.21], [days(0), days(730.5)]);
    expect(s.cagr).toBeCloseTo(0.1, 10);
  });

  it('measures the max drawdown and the longest time underwater', () => {
    // 峰值 2（第 1 天）→ 1.5（−25%）→ 回到 2 在第 10 天
    const s = equityStats(
      [1, 2, 1.5, 1.8, 2, 2.1],
      [days(0), days(1), days(3), days(6), days(10), days(11)]
    );
    expect(s.maxDrawdown).toBeCloseTo(0.25, 12);
    expect(s.longestUnderwaterDays).toBe(9);
  });

  it('counts an unrecovered drawdown up to the last date', () => {
    const s = equityStats([1, 2, 1], [days(0), days(5), days(20)]);
    expect(s.longestUnderwaterDays).toBe(15);
  });

  it('finds the worst calendar year', () => {
    const y = (iso: string) => new Date(`${iso}T00:00:00Z`);
    const s = equityStats(
      [1, 1.1, 0.88, 0.968],
      [y('2020-01-02'), y('2020-12-31'), y('2021-12-31'), y('2022-12-30')]
    );
    expect(s.worstYear?.year).toBe(2021);
    expect(s.worstYear?.ret).toBeCloseTo(-0.2, 12);
  });
});

describe('meetsTimingRule', () => {
  const st = (cagr: number, maxDrawdown: number) => ({
    cagr,
    maxDrawdown,
    longestUnderwaterDays: 0,
    finalMultiple: 1,
  });

  it('needs a smaller drawdown, a higher ratio overall and in 2 of 3 thirds', () => {
    const hold = {
      all: st(0.1, 0.34),
      thirds: [st(0.1, 0.2), st(0.1, 0.2), st(0.1, 0.2)],
    };
    const good = {
      all: st(0.08, 0.2),
      thirds: [st(0.08, 0.1), st(0.08, 0.1), st(0.01, 0.2)],
    };
    expect(meetsTimingRule(hold, good)).toBe(true);
    // 只有 1 段更好
    expect(
      meetsTimingRule(hold, {
        ...good,
        thirds: [st(0.08, 0.1), st(0.01, 0.2), st(0.01, 0.2)],
      })
    ).toBe(false);
    // 回撤不更小
    expect(meetsTimingRule(hold, { ...good, all: st(0.2, 0.34) })).toBe(false);
    // 全期比值不更高
    expect(meetsTimingRule(hold, { ...good, all: st(0.05, 0.2) })).toBe(false);
  });
});

describe('timingReport', () => {
  it('leads with the trade-off table and states the verdict and the data limits', () => {
    // 上涨 → 急跌 → 回升，共 320 根
    const closes = [
      ...Array.from({ length: 220 }, (_, k) => 100 + k * 0.5),
      ...Array.from({ length: 40 }, (_, k) => 210 - k * 2),
      ...Array.from({ length: 60 }, (_, k) => 130 + k),
    ];
    const text = timingReport(bars(closes), { slippageBps: 5 });
    expect(text).toContain('一直持有');
    expect(text).toContain('200 日均线');
    for (const label of [
      '年化收益',
      '最大回撤',
      '最长水下时间',
      '最差日历年',
      '在场时间',
      '切换次数',
    ]) {
      expect(text).toContain(label);
    }
    expect(text).toContain('第 1 段');
    expect(text).toMatch(/结论：择时(满足|不满足)事先写定的标准/);
    expect(text).toContain('价格收益（不含分红）');
    expect(text).toContain('事先写定规则不能消除');
  });
});

