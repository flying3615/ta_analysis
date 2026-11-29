/**
 * 其他选股条件：长期趋势、低波动、流动性。
 *
 * 判断规则在实现和运行之前写定，见 SELECTION_DECISION_RULE。
 */
import type { Candle } from '../../types.js';
import type { SymbolTrade } from './Portfolio.js';
import type { BreakoutFilter } from './donchianFilters.js';
import { buildCrossSectionRanks, rankOf } from './relativeStrength.js';
import { donchianAtr } from './strategies/DonchianStrategy.js';

export const SELECTION_DECISION_RULE =
  '判断标准（在看到数据之前确定）：检验 3 个选股条件，全部只用信号K线及之前的数据。' +
  '① 长期趋势：信号日收盘价 > 最近 200 根K线（含信号K线）收盘价的简单平均。' +
  '② 低波动：ATR% = 最近 56 根K线（含信号K线）的 Wilder ATR ÷ 信号日收盘价，' +
  '在信号日全部可排名股票中的百分位（与相对强弱相同的公式：严格低于它的股票数 ÷ (n − 1)）≤ 0.5 为通过。' +
  '③ 流动性：最近 20 根K线（含信号K线）收盘价 × 成交量的平均值，百分位 ≥ 0.5 为通过。' +
  '共同样本：信号K线之前不足 252 根K线（即历史不足 253 根）的交易，或当天可排名股票少于 50 只时，' +
  '所有条件都算无法判断，不计入任何一组，保证 3 个条件在同一批交易上比较。' +
  '一个条件通过需要同时满足：(a) 样本外差值 > 0 且 t > 2.5（检验 3 个条件，门槛高于单个检验的 2）；' +
  '(b) 样本内差值 > 0；(c) 样本外通过组和不通过组各至少 300 笔交易。' +
  '(c) 代替之前的"保留比例 ≥ 30%"：固定比例的排名规则保留的比例由规则本身决定，' +
  '那个条件对排名规则不合理（相对强弱检验中发现，在本次运行之前确定）。' +
  'donchian 和 donchian-plan 两种模式都满足才算通过。' +
  '这份数据已经被多次使用，通过只说明这个条件值得在新数据上检验。' +
  '随机入场对照（同样的 5 个种子，按每个条件拆分）只作描述，事先确定的解读：' +
  '基准和随机入场都有相近的正差值 → 条件对任何入场都有效，是选股规则；' +
  '只有基准有正差值 → 效果来自条件与突破的配合；' +
  '只有随机入场有正差值 → 条件对唐奇安入场没有帮助。' +
  '与相对强弱前 20% 的重叠比例只作描述。';

export interface SelectionOptions {
  minHistory?: number; // 共同样本：信号K线及之前至少这么多根，默认 253
  minUniverse?: number; // 默认 50
  trendPeriod?: number; // 默认 200
  atrWindow?: number; // 默认 56
  liquidityWindow?: number; // 默认 20
}

/** 第 i 根收盘价 > 最近 period 根（含第 i 根）收盘价的简单平均；K线不足时为 undefined */
export function trendAboveAverage(
  candles: Candle[],
  i: number,
  period = 200
): boolean | undefined {
  if (i - period + 1 < 0 || i >= candles.length) return undefined;
  let sum = 0;
  for (let k = i - period + 1; k <= i; k++) sum += candles[k].close;
  return candles[i].close > sum / period;
}

/** 最近 window 根（含第 i 根）的 Wilder ATR ÷ 第 i 根收盘价 */
export function atrPct(
  candles: Candle[],
  i: number,
  window = 56
): number | undefined {
  if (i - window + 1 < 0 || i >= candles.length) return undefined;
  const atr = donchianAtr(candles.slice(i - window + 1, i + 1));
  const close = candles[i].close;
  if (atr === undefined || !(close > 0)) return undefined;
  return atr / close;
}

/** 最近 window 根（含第 i 根）收盘价 × 成交量的平均值 */
export function dollarVolume(
  candles: Candle[],
  i: number,
  window = 20
): number | undefined {
  if (i - window + 1 < 0 || i >= candles.length) return undefined;
  let sum = 0;
  for (let k = i - window + 1; k <= i; k++) {
    sum += candles[k].close * candles[k].volume;
  }
  return sum / window;
}

/**
 * 3 个事先写定的选股条件。共同样本：信号K线历史不足 minHistory 根，
 * 或当天的波动率或流动性排名无法得到（可排名股票不足）时，3 个条件都无法判断。
 */
export function buildSelectionConditions(
  dataBySymbol: Record<string, Candle[]>,
  options: SelectionOptions = {}
): BreakoutFilter[] {
  const {
    minHistory = 253,
    minUniverse = 50,
    trendPeriod = 200,
    atrWindow = 56,
    liquidityWindow = 20,
  } = options;
  const volTable = buildCrossSectionRanks(
    dataBySymbol,
    (c, i) => atrPct(c, i, atrWindow),
    { minUniverse }
  );
  const liqTable = buildCrossSectionRanks(
    dataBySymbol,
    (c, i) => dollarVolume(c, i, liquidityWindow),
    { minUniverse }
  );
  const inSample = (history: Candle[], i: number) =>
    i >= minHistory - 1 &&
    rankOf(volTable, history[i]) !== undefined &&
    rankOf(liqTable, history[i]) !== undefined;

  const make = (
    name: string,
    label: string,
    // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
    verdict: (history: Candle[], i: number) => boolean | undefined
  ): BreakoutFilter => ({
    name,
    label,
    evaluate(history, i) {
      if (!inSample(history, i)) return 'undecided';
      const v = verdict(history, i);
      if (v === undefined) return 'undecided';
      return v ? 'pass' : 'fail';
    },
  });

  return [
    make('trend', '长期趋势', (h, i) => trendAboveAverage(h, i, trendPeriod)),
    make('lowVolatility', '低波动', (h, i) => {
      const p = rankOf(volTable, h[i]);
      return p === undefined ? undefined : p <= 0.5;
    }),
    make('liquidity', '流动性', (h, i) => {
      const p = rankOf(liqTable, h[i]);
      return p === undefined ? undefined : p >= 0.5;
    }),
  ];
}

/**
 * 通过 a 的交易中，同时通过 b 的比例（只算两个都能判断的交易）。只作描述。
 */
export function overlapShare(
  trades: SymbolTrade[],
  dataBySymbol: Record<string, Candle[]>,
  a: BreakoutFilter,
  b: BreakoutFilter
): number | undefined {
  let passA = 0;
  let both = 0;
  for (const t of trades) {
    const candles = dataBySymbol[t.symbol];
    if (!candles) continue;
    const history = candles.slice(0, t.signalIdx + 1);
    const va = a.evaluate(history, t.signalIdx, t.direction);
    const vb = b.evaluate(history, t.signalIdx, t.direction);
    if (va !== 'pass' || vb === 'undecided') continue;
    passA++;
    if (vb === 'pass') both++;
  }
  return passA > 0 ? both / passA : undefined;
}
