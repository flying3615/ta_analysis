/**
 * 均值回归（顺大势，逆小势）：长期上升趋势中的短期超卖买入，回到短期均线之上卖出。
 *
 * 规则在实现和运行之前写定，见 MR_RULE 和 MR_DECISION_RULE。
 */
import type { Candle } from '../../../types.js';
import type { PositionContext, Signal, Strategy } from '../Backtester.js';
import { trendAboveAverage } from '../selectionConditions.js';
import { ENTRY_CHANNEL_SESSIONS, donchianAtr } from './DonchianStrategy.js';

export const MR_RULE =
  '规则（在看到数据之前确定），只做多，全部只用信号K线及之前的数据：' +
  '① 趋势：信号日收盘价 > 最近 200 根K线（含信号K线）收盘价的简单平均。' +
  '② 超卖：RSI(2) < 10。RSI(2) 用最近 51 个收盘价（含信号K线，即 50 个涨跌幅）计算：' +
  '前 2 个涨跌幅的简单平均作为初值，之后按 Wilder 方法平滑（平均 = (前值 × 1 + 本次) ÷ 2）；' +
  '平均跌幅为 0 时 RSI = 100（平均涨幅也为 0 时 RSI = 50）。' +
  '空仓且 ① ② 同时满足时，在下一根K线开盘买入。' +
  '③ 出场：收盘价 > 最近 5 根K线（含当天）收盘价的简单平均；' +
  '或者持有到第 9 根K线收盘（当前K线下标 − 入场K线下标 ≥ 9）仍未出场。两者都在下一根K线开盘卖出，所以最多持有 10 根K线。' +
  '④ 没有价格止损。风险单位 = 2 × 最近 56 根K线的 Wilder ATR（与唐奇安相同），只用于换算 R。';

export const MR_DECISION_RULE =
  '判断标准（在看到数据之前确定）：随机入场对照只在"空仓且收盘价 > 200 日均线"的K线上抽随机数，' +
  '使用相同的出场规则和风险单位，入场概率校准到基准交易数。' +
  '它检验的是"RSI(2) < 10 的那一天，是否比上升趋势中随便哪一天更好"。' +
  '在 bars-all.csv 上只作筛选：样本内和样本外（2023-01-01 切分）都满足"随机 ≥ 基准的种子 ≤ 1/20"，才算通过筛选。' +
  '最终检验在新数据上进行，见 backtest-new-data-protocol.md。' +
  '描述性检查（不参与判断）：滑点 15 bps 时的结果；每笔平均收益率（%）。';

/** RSI 使用的收盘价个数（含信号K线） */
export const RSI_WINDOW = 51;
const RSI_PERIOD = 2;
const TREND_PERIOD = 200;
const EXIT_AVERAGE = 5;
/** 当前K线下标 − 入场K线下标达到这个值时出场 */
export const MAX_HOLD_INDEX = 9;
const RSI_ENTRY = 10;

/**
 * Wilder RSI：前 period 个涨跌幅的简单平均作为初值，之后按 Wilder 方法平滑。
 * 平均跌幅为 0 时为 100；平均涨幅也为 0 时为 50。
 */
export function wilderRsi(closes: number[], period = 2): number | undefined {
  if (closes.length < period + 2) return undefined;
  let gain = 0;
  let loss = 0;
  for (let k = 1; k <= period; k++) {
    const d = closes[k] - closes[k - 1];
    gain += Math.max(d, 0) / period;
    loss += Math.max(-d, 0) / period;
  }
  for (let k = period + 1; k < closes.length; k++) {
    const d = closes[k] - closes[k - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/** 第 i 根K线的 RSI(2)，用最近 51 个收盘价（含第 i 根）；不足时为 undefined */
export function rsiAt(candles: Candle[], i: number): number | undefined {
  if (i - RSI_WINDOW + 1 < 0 || i >= candles.length) return undefined;
  return wilderRsi(
    candles.slice(i - RSI_WINDOW + 1, i + 1).map(c => c.close),
    RSI_PERIOD
  );
}

/** 收盘价在 200 日均线之上：均值回归和它的随机入场对照都只在这样的K线上入场 */
export function meanReversionEligible(history: Candle[], i: number): boolean {
  return trendAboveAverage(history, i, TREND_PERIOD) === true;
}

/** 出场：收盘价 > 5 日均线（含当天），或已持有到 i − entryIdx ≥ 9 */
export function meanReversionExit(
  history: Candle[],
  i: number,
  position: PositionContext
): Signal | null {
  const held = i - position.entryIdx;
  if (held >= MAX_HOLD_INDEX) {
    return {
      timestamp: history[i].timestamp,
      direction: 'flat',
      reason: `持有 ${held} 根K线，到期出场`,
    };
  }
  if (i - EXIT_AVERAGE + 1 < 0) return null;
  let sum = 0;
  for (let k = i - EXIT_AVERAGE + 1; k <= i; k++) sum += history[k].close;
  return history[i].close > sum / EXIT_AVERAGE
    ? {
        timestamp: history[i].timestamp,
        direction: 'flat',
        reason: '收盘价回到 5 日均线之上',
      }
    : null;
}

export function MeanReversionStrategy(
  params: { riskAtrMultiple?: number } = {}
): Strategy {
  const { riskAtrMultiple = 2 } = params;
  return {
    name: 'MeanReversion',
    generateSignal(history, i, position) {
      if (position) return meanReversionExit(history, i, position);
      if (!meanReversionEligible(history, i)) return null;
      const rsi = rsiAt(history, i);
      if (rsi === undefined || !(rsi < RSI_ENTRY)) return null;
      const atr = donchianAtr(history.slice(i - ENTRY_CHANNEL_SESSIONS, i + 1));
      if (atr === undefined) return null;
      return {
        timestamp: history[i].timestamp,
        direction: 'long',
        riskPerShare: riskAtrMultiple * atr,
        reason: `200 日均线之上，RSI(2) = ${rsi.toFixed(1)}`,
      };
    },
  };
}
