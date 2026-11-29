/**
 * 相对强弱（横截面动量）：在同一天的全部股票中，按 12-1 动量排名。
 *
 * 判断规则在实现和运行之前写定，见 RS_DECISION_RULE。
 */
import type { Candle } from '../../types.js';
import type { SymbolTrade } from './Portfolio.js';
import type { BreakoutFilter } from './donchianFilters.js';

export const RS_DECISION_RULE =
  '判断标准（在看到数据之前确定）：相对强弱 = 信号日前第 21 根K线的收盘价 ÷ 信号日前第 252 根K线的收盘价 − 1' +
  '（12-1 动量，跳过最近一个月）。在信号日有K线且历史足够的全部股票中排名，' +
  '百分位 = 动量严格低于它的股票数 ÷ (n − 1)；百分位 ≥ 0.8（前 20%）为通过。' +
  '当天可排名的股票少于 50 只，或本股历史不足 253 根K线时，无法判断；无法判断的交易不计入任何一组。' +
  '采用与过滤器相同的标准：① 样本外差值 > 0 且 t > 2；② 样本内差值也 > 0；③ 保留比例 ≥ 30%。' +
  'donchian 和 donchian-plan 两种模式都满足，才算通过。' +
  '这份数据已经被多次使用，所以通过只说明相对强弱值得在新数据上检验，不能作为最终确认。' +
  '五分位表和随机入场对照只作描述，不参与判断。';

export interface RankOptions {
  lookback?: number; // 默认 252
  skip?: number; // 默认 21
  minUniverse?: number; // 默认 50
}

/** 日期（UTC 毫秒）→ 股票 → 百分位 [0, 1] */
export type RankTable = Map<number, Map<string, number>>;

/** close[i − skip] ÷ close[i − lookback] − 1；历史不足或价格无效时为 undefined */
export function momentum(
  candles: Candle[],
  i: number,
  lookback = 252,
  skip = 21
): number | undefined {
  if (i - lookback < 0 || i >= candles.length) return undefined;
  const base = candles[i - lookback].close;
  const recent = candles[i - skip].close;
  if (!(base > 0) || !Number.isFinite(recent)) return undefined;
  return recent / base - 1;
}

/** 排好序的数组中第一个 ≥ value 的下标，即严格小于 value 的元素个数 */
function countBelow(sorted: number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/* eslint-disable no-unused-vars -- 函数类型参数名的误报 */
/** 第 i 根K线的取值；无法计算时返回 undefined */
export type BarValue = (candles: Candle[], i: number) => number | undefined;
/* eslint-enable no-unused-vars */

/**
 * 横截面排名：每个日期，在当天有K线且 value 有效的股票中排名。
 * 百分位 = 严格低于它的股票数 ÷ (n − 1)。可排名的股票少于 minUniverse 只的日期不收录。
 * value 只应使用第 i 根及之前的K线。
 */
export function buildCrossSectionRanks(
  dataBySymbol: Record<string, Candle[]>,
  value: BarValue,
  options: { minUniverse?: number } = {}
): RankTable {
  const { minUniverse = 50 } = options;
  const byDate = new Map<number, Map<string, number>>();
  for (const [symbol, candles] of Object.entries(dataBySymbol)) {
    for (let i = 0; i < candles.length; i++) {
      const v = value(candles, i);
      if (v === undefined || !Number.isFinite(v)) continue;
      const key = candles[i].timestamp.getTime();
      const day = byDate.get(key) ?? new Map<string, number>();
      byDate.set(key, day);
      day.set(symbol, v);
    }
  }
  const table: RankTable = new Map();
  for (const [key, day] of byDate) {
    const n = day.size;
    if (n < minUniverse || n < 2) continue;
    const sorted = [...day.values()].sort((a, b) => a - b);
    const ranks = new Map<string, number>();
    for (const [symbol, v] of day) {
      ranks.set(symbol, countBelow(sorted, v) / (n - 1));
    }
    table.set(key, ranks);
  }
  return table;
}

/** 按 12-1 动量的横截面排名 */
export function buildRankTable(
  dataBySymbol: Record<string, Candle[]>,
  options: RankOptions = {}
): RankTable {
  const { lookback = 252, skip = 21, minUniverse = 50 } = options;
  return buildCrossSectionRanks(
    dataBySymbol,
    (candles, i) => momentum(candles, i, lookback, skip),
    { minUniverse }
  );
}

/** 某根K线在排名表中的百分位；没有排名时为 undefined */
export function rankOf(table: RankTable, candle: Candle | undefined) {
  if (!candle) return undefined;
  return table.get(candle.timestamp.getTime())?.get(candle.symbol);
}

/** 做多：百分位 ≥ threshold 通过；做空：百分位 ≤ 1 − threshold 通过；没有排名时无法判断 */
export function relativeStrengthFilter(
  table: RankTable,
  options: { threshold?: number } = {}
): BreakoutFilter {
  const { threshold = 0.8 } = options;
  return {
    name: 'relativeStrength',
    label: '相对强弱前 20%',
    evaluate(history, i, direction) {
      const p = rankOf(table, history[i]);
      if (p === undefined) return 'undecided';
      const pass = (direction === 'long' ? p : 1 - p) >= threshold;
      return pass ? 'pass' : 'fail';
    },
  };
}

export interface RankBucket {
  from: number;
  to: number;
  count: number;
  avgR: number;
}

/** 按信号日百分位等分成 buckets 组，统计每组的平均 R（只作描述） */
export function rankBuckets(
  trades: SymbolTrade[],
  dataBySymbol: Record<string, Candle[]>,
  table: RankTable,
  buckets = 5
): { buckets: RankBucket[]; undecided: number } {
  const sums = Array.from({ length: buckets }, () => ({ n: 0, r: 0 }));
  let undecided = 0;
  for (const t of trades) {
    if (t.rMultiple === undefined || !Number.isFinite(t.rMultiple)) continue;
    const p = rankOf(table, dataBySymbol[t.symbol]?.[t.signalIdx]);
    if (p === undefined) {
      undecided++;
      continue;
    }
    const k = Math.min(Math.floor(p * buckets), buckets - 1);
    sums[k].n++;
    sums[k].r += t.rMultiple;
  }
  return {
    buckets: sums.map((s, k) => ({
      from: k / buckets,
      to: (k + 1) / buckets,
      count: s.n,
      avgR: s.n ? s.r / s.n : 0,
    })),
    undecided,
  };
}
