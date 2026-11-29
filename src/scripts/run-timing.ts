/**
 * SPY 一直持有 vs 200 日均线择时。
 * 用法: node dist/scripts/run-timing.js --data spy.csv [--symbol SPY] [--slippage-bps 5] [--dividends divs.csv] [--out report.md]
 * dividends 文件：每行 "YYYY-MM-DD,金额"（除息日），可以有表头。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { buildCandles, parseBars } from '../analysis/backtest/barsLoader.js';
import { timingReport } from '../analysis/backtest/trendTiming.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const data = arg('--data');
if (!data) {
  process.stderr.write('缺少 --data\n');
  process.exit(1);
}
const symbol = (arg('--symbol') ?? 'SPY').toUpperCase();
const slippageBps = Number(arg('--slippage-bps') ?? 5);
const divPath = arg('--dividends');

const rows = parseBars(readFileSync(data, 'utf8')).filter(
  r => r.symbol.toUpperCase() === symbol
);
const { dataBySymbol, report } = buildCandles(rows);
const candles = dataBySymbol[symbol];
if (!candles) {
  process.stderr.write(`数据中没有 ${symbol}\n`);
  process.exit(1);
}
if (report.gaps.length > 0) {
  process.stderr.write(
    `⚠️ 数据缺口 ${report.gaps.length} 处：${report.gaps
      .slice(0, 5)
      .map(g => `${g.from} → ${g.to}`)
      .join('，')}\n`
  );
}

let dividends: Map<number, number> | undefined;
if (divPath) {
  dividends = new Map();
  for (const line of readFileSync(divPath, 'utf8').split(/\r?\n/)) {
    const [date, amount] = line.split(',');
    const v = Number(amount);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && Number.isFinite(v)) {
      dividends.set(Date.parse(`${date}T00:00:00Z`), v);
    }
  }
}

const text = timingReport(candles, { slippageBps, dividends });
const out = arg('--out');
if (out) writeFileSync(out, text);
process.stdout.write(text);
