/**
 * 指数择时：SPY 一直持有 vs 200 日均线规则。
 *
 * 规则在获取数据和运行之前写定，见 TIMING_RULE。
 */
import type { Candle } from '../../types.js';

export const TIMING_RULE =
  '规则（在获取数据之前确定）。这是对一个公开、广为人知的规则的复现，不是新发现：' +
  '2008、2020、2022 年的走势是已知的，事先写定规则不能消除这种事后认识。' +
  '① 信号：第 i 根K线收盘价 > 最近 200 根K线（含第 i 根）收盘价的简单平均（严格大于）为"持有"，否则为"空仓"。' +
  '② 持仓：第 i 根的信号决定从第 i+1 根开盘到第 i+2 根开盘的持仓。收益按开盘到开盘计算。' +
  '③ 成本：每次切换（买入或卖出）滑点 5 bps；空仓时现金收益为 0。' +
  '④ 一直持有：从同一根K线（第 200 根，即第一个有信号的K线的下一根）开盘买入，到同一根最后K线开盘卖出，买卖各付 5 bps。' +
  '⑤ 分红：如果能取得分红记录，持有期间按除息日计入（除息日前一天收盘时持有，就得到这笔分红），总收益为主要指标；' +
  '如果取不到，以价格收益为主要指标，并说明偏差：不计分红对一直持有更不利，现金收益为 0 对择时更不利。' +
  '⑥ 判断：择时只有同时满足下面三条，才算"风险调整后更好"：(a) 最大回撤更小；' +
  '(b) 全期 年化收益 ÷ |最大回撤| 更高；(c) 把评估区间按交易日等分成 3 段，至少 2 段中 (b) 也更高。' +
  '这只是一条价格序列、少数几次熊市，最大回撤取决于单个事件，所以没有统计显著性。' +
  '报告首先列出取舍：年化收益、最大回撤、最长水下时间、最差日历年、在场时间比例、切换次数。' +
  '没有考虑：税、真实的现金利率、实际执行时的心理和纪律。' +
  '如果接口只能取得约 10 年数据，评估区间不包括 2008 年，结论更弱。';

/** 第 i 根收盘价 > 最近 period 根（含第 i 根）收盘价的简单平均；K线不足时为 undefined */
export function timingSignal(
  candles: Candle[],
  i: number,
  period = 200
): boolean | undefined {
  if (i - period + 1 < 0 || i >= candles.length) return undefined;
  let sum = 0;
  for (let k = i - period + 1; k <= i; k++) sum += candles[k].close;
  return candles[i].close > sum / period;
}

export interface EquityCurve {
  equity: number[]; // 第 s … e 根开盘时的净值（含当时的成本）
  dates: Date[];
  inMarket: boolean[]; // 每个区间（第 t 根开盘 → 第 t+1 根开盘）是否持有
  switches: number; // 区间内的买卖切换次数（不含最后的卖出）
}

export interface TimingOptions {
  period?: number; // 默认 200
  slippageBps?: number; // 默认 5
  dividends?: Map<number, number>; // 除息日（UTC 毫秒）→ 每股分红
}

/**
 * 一直持有与均线择时。第 i 根的信号决定第 i+1 根开盘到第 i+2 根开盘的持仓；
 * 两者都从第 period 根开盘开始，到最后一根开盘结束。
 */
export function simulateTiming(
  candles: Candle[],
  options: TimingOptions = {}
): { hold: EquityCurve; timing: EquityCurve } {
  const { period = 200, slippageBps = 5, dividends } = options;
  const cost = 1 - slippageBps / 10000;
  const s = period;
  const e = candles.length - 1;
  if (e <= s) throw new Error(`需要至少 ${period + 2} 根K线`);

  const intervalReturn = (t: number) => {
    const o = candles[t].open;
    const div = dividends?.get(candles[t + 1].timestamp.getTime()) ?? 0;
    return (candles[t + 1].open + div) / o;
  };

  const dates = candles.slice(s, e + 1).map(c => c.timestamp);
  const hold: EquityCurve = {
    equity: [cost],
    dates,
    inMarket: [],
    switches: 1,
  };
  const timing: EquityCurve = {
    equity: [],
    dates,
    inMarket: [],
    switches: 0,
  };

  let tv = 1;
  let held = false;
  for (let t = s; t < e; t++) {
    const want = timingSignal(candles, t - 1, period) === true;
    if (want !== held) {
      tv *= cost;
      timing.switches++;
      held = want;
    }
    if (t === s) timing.equity.push(tv);
    const r = intervalReturn(t);
    if (held) tv *= r;
    timing.inMarket.push(held);

    const hv = hold.equity[hold.equity.length - 1] * r;
    hold.inMarket.push(true);
    if (t + 1 === e) {
      hold.equity.push(hv * cost);
      timing.equity.push(held ? tv * cost : tv);
    } else {
      hold.equity.push(hv);
      timing.equity.push(tv);
    }
  }
  return { hold, timing };
}

export interface EquityStats {
  cagr: number;
  maxDrawdown: number; // 正数，例如 0.34 表示 −34%
  longestUnderwaterDays: number; // 从峰值到重新回到峰值的最长日历天数（未恢复时算到最后）
  finalMultiple: number; // 最后净值 ÷ 第一个净值
  worstYear?: { year: number; ret: number };
}

export function equityStats(equity: number[], dates: Date[]): EquityStats {
  const n = equity.length;
  const first = equity[0];
  const last = equity[n - 1];
  const days = (dates[n - 1].getTime() - dates[0].getTime()) / 86400000;
  const finalMultiple = last / first;
  const cagr = days > 0 ? finalMultiple ** (365.25 / days) - 1 : 0;

  let peak = equity[0];
  let peakDate = dates[0].getTime();
  let maxDrawdown = 0;
  let longest = 0;
  for (let k = 1; k < n; k++) {
    const v = equity[k];
    const at = dates[k].getTime();
    if (v >= peak) {
      longest = Math.max(longest, (at - peakDate) / 86400000);
      peak = v;
      peakDate = at;
    } else {
      maxDrawdown = Math.max(maxDrawdown, 1 - v / peak);
    }
  }
  if (equity[n - 1] < peak) {
    longest = Math.max(longest, (dates[n - 1].getTime() - peakDate) / 86400000);
  }

  // 日历年收益：每年最后一个净值 ÷ 上一年最后一个净值（第一年用第一个净值）
  let worstYear: EquityStats['worstYear'];
  let base = first;
  for (let k = 0; k < n; k++) {
    const year = dates[k].getUTCFullYear();
    const lastOfYear = k === n - 1 || dates[k + 1].getUTCFullYear() !== year;
    if (!lastOfYear) continue;
    const ret = equity[k] / base - 1;
    if (!worstYear || ret < worstYear.ret) worstYear = { year, ret };
    base = equity[k];
  }

  return {
    cagr,
    maxDrawdown,
    longestUnderwaterDays: Math.round(longest),
    finalMultiple,
    worstYear,
  };
}

/** 把净值曲线按点数等分成 3 段，每段单独计算 */
export function thirds(curve: EquityCurve): EquityStats[] {
  const n = curve.equity.length;
  const cuts = [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1];
  return [0, 1, 2].map(k =>
    equityStats(
      curve.equity.slice(cuts[k], cuts[k + 1] + 1),
      curve.dates.slice(cuts[k], cuts[k + 1] + 1)
    )
  );
}

type RuleStats = Pick<EquityStats, 'cagr' | 'maxDrawdown'>;

const ratio = (s: RuleStats) =>
  s.maxDrawdown > 0 ? s.cagr / s.maxDrawdown : Infinity;

/** 事先写定的判断：回撤更小；全期 年化 ÷ |回撤| 更高；3 段中至少 2 段更高 */
export function meetsTimingRule(
  hold: { all: RuleStats; thirds: RuleStats[] },
  timing: { all: RuleStats; thirds: RuleStats[] }
): boolean {
  const better = timing.thirds.filter(
    (t, k) => ratio(t) > ratio(hold.thirds[k])
  ).length;
  return (
    timing.all.maxDrawdown < hold.all.maxDrawdown &&
    ratio(timing.all) > ratio(hold.all) &&
    better >= 2
  );
}

const pct = (v: number, digits = 1) =>
  `${v >= 0 ? '+' : ''}${(v * 100).toFixed(digits)}%`;
const day = (d: Date) => d.toISOString().slice(0, 10);

/** 一直持有 vs 200 日均线择时的报告（Markdown） */
export function timingReport(
  candles: Candle[],
  options: TimingOptions = {}
): string {
  const period = options.period ?? 200;
  const { hold, timing } = simulateTiming(candles, options);
  const all = {
    hold: equityStats(hold.equity, hold.dates),
    timing: equityStats(timing.equity, timing.dates),
  };
  const parts = { hold: thirds(hold), timing: thirds(timing) };
  const inMarket =
    timing.inMarket.filter(Boolean).length / (timing.inMarket.length || 1);
  const basis = options.dividends ? '总收益（含分红）' : '价格收益（不含分红）';

  const row = (label: string, h: string, t: string) =>
    `| ${label} | ${h} | ${t} |`;
  const statRows = (h: EquityStats, t: EquityStats) => [
    row('年化收益', pct(h.cagr, 2), pct(t.cagr, 2)),
    row('最大回撤', pct(-h.maxDrawdown), pct(-t.maxDrawdown)),
    row(
      '年化收益 ÷ |最大回撤|',
      (h.cagr / h.maxDrawdown).toFixed(2),
      (t.cagr / t.maxDrawdown).toFixed(2)
    ),
    row(
      '最长水下时间（日历天）',
      String(h.longestUnderwaterDays),
      String(t.longestUnderwaterDays)
    ),
    row(
      '最差日历年',
      h.worstYear ? `${h.worstYear.year} ${pct(h.worstYear.ret)}` : '-',
      t.worstYear ? `${t.worstYear.year} ${pct(t.worstYear.ret)}` : '-'
    ),
    row(
      '期末净值（倍）',
      h.finalMultiple.toFixed(3),
      t.finalMultiple.toFixed(3)
    ),
  ];

  const n = hold.equity.length;
  const cuts = [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1];
  const thirdSections = [0, 1, 2].map(
    k =>
      `### 第 ${k + 1} 段：${day(hold.dates[cuts[k]])} ~ ${day(hold.dates[cuts[k + 1]])}\n\n` +
      [
        '| 指标 | 一直持有 | 200 日均线择时 |',
        '|---|---|---|',
        ...statRows(parts.hold[k], parts.timing[k]),
      ].join('\n')
  );

  const ok = meetsTimingRule(
    { all: all.hold, thirds: parts.hold },
    { all: all.timing, thirds: parts.timing }
  );

  return (
    [
      `# SPY：一直持有 vs ${period} 日均线择时`,
      `评估区间 ${day(hold.dates[0])} ~ ${day(hold.dates[n - 1])}（${n} 个开盘价）· ${basis} · 滑点每次 ${options.slippageBps ?? 5} bps · 空仓时现金收益 0`,
      '## 全期\n\n' +
        [
          '| 指标 | 一直持有 | 200 日均线择时 |',
          '|---|---|---|',
          ...statRows(all.hold, all.timing),
          row('在场时间', '100%', pct(inMarket).replace('+', '')),
          row(
            '切换次数（买入 + 卖出）',
            String(hold.switches),
            String(timing.switches)
          ),
        ].join('\n'),
      '## 按交易日等分的 3 段\n\n' + thirdSections.join('\n\n'),
      `**结论：择时${ok ? '满足' : '不满足'}事先写定的标准。**`,
      TIMING_RULE,
    ].join('\n\n') + '\n'
  );
}
