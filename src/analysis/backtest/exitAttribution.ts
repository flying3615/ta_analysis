/**
 * 出场归因：同一批入场，换成固定持有期出场，比较趋势跟踪的出场是否有价值。
 *
 * 规则在实现和运行之前写定，见 EXIT_DECISION_RULE。
 */
import type { Candle } from '../../types.js';
import type { BacktestConfig } from './Backtester.js';
import {
  computeRMetrics,
  type PortfolioResult,
  type RMetrics,
  type SymbolTrade,
} from './Portfolio.js';
import { calibrateRandomEntry, runRandomEntry } from './nullModel.js';

export const EXIT_DECISION_RULE =
  '判断标准（在看到数据之前确定）：' +
  'A 组 = 随机入场 + 唐奇安出场（收盘价跌破之前 20 根K线的最低价），即随机入场对照，' +
  '入场概率校准到唐奇安基准的交易数，20 个种子，只做多，风险单位 2 × ATR。' +
  'B 组 = 把 A 组的每一笔交易按同样的入场K线和入场价重放，改为固定持有 H 根K线：' +
  '在第 入场K线下标 + H 根K线开盘卖出，滑点与 A 组相同。' +
  'H = A 组全部交易（20 个种子合并）平均持有K线数，四舍五入，只用这一个 H。' +
  '入场K线下标 + H 超出数据范围，或 A 组在最后一根K线被强制平仓的交易，两组都不计入。' +
  'B 组可能与 A 组的下一笔入场重叠：这是"给定入场时比较出场"，不是可以实际执行的组合。' +
  '每个种子计算差值 = A 组平均 R − B 组平均 R。' +
  '样本内和样本外（2023-01-01 切分）都有 ≥ 19/20 个种子差值 > 0：趋势跟踪的出场提高了每笔期望；' +
  '都有 ≥ 19/20 个种子差值 < 0：固定持有更好；其他情况：平均值没有区别。' +
  '平均值没有区别不等于出场没有用：趋势跟踪的出场主要作用可能在尾部（截断亏损），' +
  '所以同时报告（只作描述）：R 中位数、胜率、第 5 百分位 R、最差一笔、最大回撤（R）、最长连亏。' +
  '限制：种子只改变入场的随机性，两组走的是同一段市场行情，19/20 只说明"在这段行情、随机入场下"成立。' +
  '描述性参考：唐奇安基准自己的交易做同样的重放（H = 基准平均持有K线数，四舍五入）；' +
  '股票池"只靠上涨"的参考 = 全部股票第 56 根K线之后每日开盘到次日开盘涨跌幅的平均值，' +
  '与两组的"每根持有K线平均收益率（%）"比较（两组的成交价也是开盘价）。这个参考同样受幸存者偏差影响。';

export interface ReplayCosts {
  slippageBps: number;
  commissionPerTrade: number;
}

export interface TradePair {
  a: SymbolTrade; // 原交易（趋势跟踪出场）
  b: SymbolTrade; // 同一入场，固定持有 H 根K线
}

/**
 * 把每笔交易按同样的入场K线和入场价重放，改为在第 entryIdx + H 根K线开盘卖出。
 * 超出数据范围、或原交易在最后一根K线被强制平仓的交易不计入。
 */
export function replayFixedHolding(
  trades: SymbolTrade[],
  dataBySymbol: Record<string, Candle[]>,
  holding: number,
  costs: ReplayCosts
): { pairs: TradePair[]; excluded: number } {
  const pairs: TradePair[] = [];
  let excluded = 0;
  for (const a of trades) {
    const candles = dataBySymbol[a.symbol];
    const exitIdx = a.entryIdx + holding;
    if (
      !candles ||
      exitIdx > candles.length - 1 ||
      a.exitIdx >= candles.length - 1
    ) {
      excluded++;
      continue;
    }
    const open = candles[exitIdx].open;
    const slip = open * (costs.slippageBps / 10000);
    const long = a.direction === 'long';
    const exitPrice = long ? open - slip : open + slip;
    const pnl =
      (long ? exitPrice - a.entryPrice : a.entryPrice - exitPrice) * a.qty;
    const netPnl = pnl - 2 * costs.commissionPerTrade;
    pairs.push({
      a,
      b: {
        ...a,
        exitIdx,
        exitDate: candles[exitIdx].timestamp,
        holdingBars: holding,
        exitPrice,
        pnl,
        netPnl,
        rMultiple:
          a.riskPerShare !== undefined && a.riskPerShare > 0 && a.qty > 0
            ? netPnl / (a.riskPerShare * a.qty)
            : undefined,
      },
    });
  }
  return { pairs, excluded };
}

export interface ArmStats {
  metrics: RMetrics;
  p5R: number; // 第 5 百分位 R（最近秩）
  worstR: number;
  avgPct: number; // 每笔平均净收益率（%）
  pctPerBar: number; // 每笔平均净收益率 ÷ 平均持有K线数（%）
}

export function armStats(trades: SymbolTrade[]): ArmStats {
  const metrics = computeRMetrics(trades);
  const rs = trades
    .map(t => t.rMultiple)
    .filter((r): r is number => r !== undefined && Number.isFinite(r))
    .sort((x, y) => x - y);
  const pcts = trades
    .filter(t => t.entryPrice > 0 && t.qty > 0)
    .map(t => (t.netPnl / (t.entryPrice * t.qty)) * 100);
  const avgPct = pcts.length
    ? pcts.reduce((s, p) => s + p, 0) / pcts.length
    : 0;
  return {
    metrics,
    p5R: rs.length ? rs[Math.max(0, Math.ceil(0.05 * rs.length) - 1)] : 0,
    worstR: rs.length ? rs[0] : 0,
    avgPct,
    pctPerBar: metrics.avgHoldingBars > 0 ? avgPct / metrics.avgHoldingBars : 0,
  };
}

export type ExitVerdict = 'exit-better' | 'fixed-better' | 'no-difference';

/* eslint-disable no-unused-vars -- 函数类型参数名的误报 */
type NumberTest = (x: number) => boolean;
type PickStats = (p: PeriodStats) => ArmStats | undefined;
/* eslint-enable no-unused-vars */

/** 样本内和样本外都有 ≥ 95% 的种子同方向（20 个种子时 ≥ 19 个） */
export function classifyExit(
  inSampleDiffs: number[],
  outOfSampleDiffs: number[]
): ExitVerdict {
  const share = (xs: number[], pick: NumberTest) =>
    xs.length ? xs.filter(pick).length / xs.length : 0;
  const both = (pick: NumberTest) =>
    share(inSampleDiffs, pick) >= 0.95 && share(outOfSampleDiffs, pick) >= 0.95;
  if (both(d => d > 0)) return 'exit-better';
  if (both(d => d < 0)) return 'fixed-better';
  return 'no-difference';
}

export interface Drift {
  all: number;
  inSample?: number;
  outOfSample?: number;
}

/** 全部股票从第 warmup 根K线起，每日开盘到次日开盘涨跌幅的平均值（%）；按第 i 根的日期切分 */
export function marketDriftPerBar(
  dataBySymbol: Record<string, Candle[]>,
  warmup = 56,
  splitDate?: Date
): Drift {
  const cut = splitDate?.getTime();
  const sum = { all: [0, 0], in: [0, 0], out: [0, 0] };
  for (const candles of Object.values(dataBySymbol)) {
    for (let i = warmup; i < candles.length - 1; i++) {
      const o = candles[i].open;
      if (!(o > 0)) continue;
      const r = (candles[i + 1].open / o - 1) * 100;
      sum.all[0] += r;
      sum.all[1]++;
      if (cut !== undefined) {
        const bucket = candles[i].timestamp.getTime() < cut ? sum.in : sum.out;
        bucket[0] += r;
        bucket[1]++;
      }
    }
  }
  const avg = ([s, n]: number[]) => (n ? s / n : 0);
  const drift: Drift = { all: avg(sum.all) };
  if (cut !== undefined) {
    drift.inSample = avg(sum.in);
    drift.outOfSample = avg(sum.out);
  }
  return drift;
}

export interface PeriodStats {
  all: ArmStats;
  inSample?: ArmStats;
  outOfSample?: ArmStats;
}

function periodStats(trades: SymbolTrade[], splitDate?: Date): PeriodStats {
  const out: PeriodStats = { all: armStats(trades) };
  if (splitDate) {
    const cut = splitDate.getTime();
    out.inSample = armStats(trades.filter(t => t.entryDate.getTime() < cut));
    out.outOfSample = armStats(
      trades.filter(t => t.entryDate.getTime() >= cut)
    );
  }
  return out;
}

export interface SeedRun {
  seed: number;
  aTrades: SymbolTrade[]; // A 组全部交易（含不计入的）
  pairs: TradePair[];
  excluded: number;
  a: PeriodStats; // 只算成对的交易
  b: PeriodStats;
}

export interface ExitAttributionResult {
  probability: number;
  holding: number; // H
  holdingMedian: number; // A 组持有K线数的中位数（参考）
  seedRuns: SeedRun[];
  allDiffs: number[];
  inSampleDiffs: number[];
  outOfSampleDiffs: number[];
  verdict: ExitVerdict;
  donchian: {
    holding: number;
    excluded: number;
    a: PeriodStats;
    b: PeriodStats;
  };
  drift: Drift;
}

/** 平均持有K线数，四舍五入：H 的定义 */
export function roundedMeanHolding(trades: SymbolTrade[]): number {
  return trades.length
    ? Math.round(trades.reduce((s, t) => s + t.holdingBars, 0) / trades.length)
    : 0;
}

export async function runExitAttribution(
  dataBySymbol: Record<string, Candle[]>,
  baseline: PortfolioResult,
  options: {
    seeds: number;
    backtestConfig: Partial<BacktestConfig>;
    splitDate?: Date;
    riskAtrMultiple?: number;
    // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
    onProgress?: (message: string) => void;
  }
): Promise<ExitAttributionResult> {
  const { seeds, backtestConfig, splitDate, riskAtrMultiple, onProgress } =
    options;
  const costs: ReplayCosts = {
    slippageBps: backtestConfig.slippageBps ?? 5,
    commissionPerTrade: backtestConfig.commissionPerTrade ?? 0,
  };
  const runOptions = { backtestConfig, riskAtrMultiple };

  // A 组：随机入场 + 唐奇安出场
  const probability = await calibrateRandomEntry(
    dataBySymbol,
    baseline.overall.tradeCount,
    { ...runOptions, onProgress }
  );
  const aRuns: SymbolTrade[][] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const r = await runRandomEntry(dataBySymbol, probability, seed, runOptions);
    aRuns.push(r.trades);
    onProgress?.(`随机种子 ${seed}/${seeds}：交易数 ${r.overall.tradeCount}`);
  }
  const allA = aRuns.flat();
  const holding = roundedMeanHolding(allA);
  const sortedHold = allA.map(t => t.holdingBars).sort((x, y) => x - y);
  const holdingMedian = sortedHold.length
    ? sortedHold[Math.floor(sortedHold.length / 2)]
    : 0;

  // B 组：同一批交易，固定持有 H 根K线
  const avgR = (s: ArmStats | undefined) => s?.metrics.avgR ?? 0;
  const seedRuns: SeedRun[] = aRuns.map((aTrades, k) => {
    const { pairs, excluded } = replayFixedHolding(
      aTrades,
      dataBySymbol,
      holding,
      costs
    );
    return {
      seed: k + 1,
      aTrades,
      pairs,
      excluded,
      a: periodStats(
        pairs.map(p => p.a),
        splitDate
      ),
      b: periodStats(
        pairs.map(p => p.b),
        splitDate
      ),
    };
  });
  const diffs = (pick: PickStats) =>
    seedRuns.map(r => avgR(pick(r.a)) - avgR(pick(r.b)));
  const inSampleDiffs = diffs(p => p.inSample);
  const outOfSampleDiffs = diffs(p => p.outOfSample);

  // 描述性：唐奇安基准自己的交易
  const dHolding = roundedMeanHolding(baseline.trades);
  const d = replayFixedHolding(baseline.trades, dataBySymbol, dHolding, costs);

  return {
    probability,
    holding,
    holdingMedian,
    seedRuns,
    allDiffs: diffs(p => p.all),
    inSampleDiffs,
    outOfSampleDiffs,
    verdict: splitDate
      ? classifyExit(inSampleDiffs, outOfSampleDiffs)
      : 'no-difference',
    donchian: {
      holding: dHolding,
      excluded: d.excluded,
      a: periodStats(
        d.pairs.map(p => p.a),
        splitDate
      ),
      b: periodStats(
        d.pairs.map(p => p.b),
        splitDate
      ),
    },
    drift: marketDriftPerBar(dataBySymbol, 56, splitDate),
  };
}
