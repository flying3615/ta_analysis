import { describe, it, expect } from 'vitest';
import { parseCliArgs, runBacktestCli } from '../src/analysis/backtest/cli.js';

describe('parseCliArgs', () => {
  it('applies defaults', () => {
    expect(parseCliArgs(['--data', 'bars.csv'])).toEqual({
      data: 'bars.csv',
      strategy: 'donchian',
      longOnly: false,
      commission: 0,
      slippageBps: 5,
      riskAtr: 2,
      adjust: false,
      compare: false,
    });
  });

  it('reads every option', () => {
    const o = parseCliArgs([
      '--data',
      'b.json',
      '--strategy',
      'donchian-plan',
      '--long-only',
      '--commission',
      '1.5',
      '--slippage-bps',
      '10',
      '--risk-atr',
      '3',
      '--split-date',
      '2023-01-01',
      '--adjust',
      '--symbols',
      'aapl, MSFT',
      '--out',
      'trades.csv',
    ]);
    expect(o).toMatchObject({
      data: 'b.json',
      strategy: 'donchian-plan',
      longOnly: true,
      commission: 1.5,
      slippageBps: 10,
      riskAtr: 3,
      splitDate: '2023-01-01',
      adjust: true,
      symbols: ['AAPL', 'MSFT'],
      out: 'trades.csv',
    });
  });

  it('reads --null-model', () => {
    expect(parseCliArgs(['--data', 'x', '--null-model', '20']).nullModel).toBe(
      20
    );
    expect(() => parseCliArgs(['--data', 'x', '--null-model', '0'])).toThrow(
      /--null-model/
    );
    expect(() =>
      parseCliArgs(['--data', 'x', '--null-model', '5', '--compare'])
    ).toThrow(/--null-model/);
  });

  it('reads --compare and --filter', () => {
    expect(parseCliArgs(['--data', 'x', '--compare']).compare).toBe(true);
    expect(
      parseCliArgs(['--data', 'x', '--filter', 'volume, zone']).filters
    ).toEqual(['volume', 'zone']);
    expect(() => parseCliArgs(['--data', 'x', '--filter', 'magic'])).toThrow(
      /magic/
    );
    expect(() =>
      parseCliArgs(['--data', 'x', '--compare', '--filter', 'volume'])
    ).toThrow(/--compare/);
  });

  it('reads --rs-split', () => {
    expect(parseCliArgs(['--data', 'x', '--rs-split']).rsSplit).toBe(true);
    expect(() =>
      parseCliArgs(['--data', 'x', '--rs-split', '--compare'])
    ).toThrow(/--rs-split/);
    expect(() =>
      parseCliArgs(['--data', 'x', '--rs-split', '--null-model', '5'])
    ).toThrow(/--rs-split/);
  });

  it('reads --select-split', () => {
    expect(parseCliArgs(['--data', 'x', '--select-split']).selectSplit).toBe(
      true
    );
    expect(() =>
      parseCliArgs(['--data', 'x', '--select-split', '--rs-split'])
    ).toThrow(/--select-split/);
  });

  it('reads --strategy mean-reversion and rejects Donchian-only options with it', () => {
    expect(
      parseCliArgs(['--data', 'x', '--strategy', 'mean-reversion']).strategy
    ).toBe('mean-reversion');
    for (const extra of [
      ['--compare'],
      ['--filter', 'volume'],
      ['--rs-split'],
      ['--select-split'],
    ]) {
      expect(() =>
        parseCliArgs(['--data', 'x', '--strategy', 'mean-reversion', ...extra])
      ).toThrow(/mean-reversion/);
    }
  });

  it('reads --exit-attribution only with the plain Donchian strategy', () => {
    expect(
      parseCliArgs(['--data', 'x', '--exit-attribution', '20']).exitAttribution
    ).toBe(20);
    expect(() =>
      parseCliArgs(['--data', 'x', '--exit-attribution', '0'])
    ).toThrow(/--exit-attribution/);
    for (const extra of [
      ['--strategy', 'donchian-plan'],
      ['--strategy', 'mean-reversion'],
      ['--null-model', '5'],
      ['--compare'],
      ['--filter', 'volume'],
      ['--rs-split'],
      ['--select-split'],
    ]) {
      expect(() =>
        parseCliArgs(['--data', 'x', '--exit-attribution', '5', ...extra])
      ).toThrow(/--exit-attribution/);
    }
  });

  it('rejects a missing --data, an unknown option and a bad number', () => {
    expect(() => parseCliArgs([])).toThrow(/--data/);
    expect(() => parseCliArgs(['--data', 'x', '--bogus'])).toThrow(/--bogus/);
    expect(() => parseCliArgs(['--data', 'x', '--risk-atr', 'abc'])).toThrow(
      /--risk-atr/
    );
    expect(() => parseCliArgs(['--data', 'x', '--strategy', 'nope'])).toThrow(
      /nope/
    );
  });
});

/** 一只股票：56 根平稳K线后突破上涨，再回落跌破 20 日低点 */
function csvFor(symbol: string): string[] {
  const rows: string[] = [];
  const day = (i: number) =>
    new Date(Date.UTC(2020, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  const closes: number[] = new Array(56).fill(105);
  for (let k = 0; k < 10; k++) closes.push(112 + 3 * k);
  for (let k = 0; k < 25; k++) closes.push(110 - k);
  closes.forEach((c, i) => {
    const [h, l] = i < 56 ? [110, 100] : [c + 1, c - 1];
    rows.push(`${symbol},${day(i)},yahoo,${c},${h},${l},${c},1000000,,1,`);
  });
  return rows;
}

function memoryIo(files: Record<string, string>) {
  const written: Record<string, string> = {};
  return {
    written,
    io: {
      readFile: (path: string) => {
        if (!(path in files)) throw new Error(`no such file ${path}`);
        return files[path];
      },
      writeFile: (path: string, text: string) => {
        written[path] = text;
      },
    },
  };
}

const header =
  'symbol,trading_date,source,open,high,low,close,volume,adjusted_close,is_complete,missing_reason';

describe('runBacktestCli', () => {
  const csv = [header, ...csvFor('AAA'), ...csvFor('BBB')].join('\n');

  it('prints the data report and the R metrics', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      ['--data', 'bars.csv', '--long-only'],
      io
    );

    expect(text).toContain('股票数: 2');
    expect(text).toContain('DonchianBreakout');
    expect(text).toMatch(/交易数\s*\|\s*2/);
    expect(text).toContain('AAA');
    expect(text).toContain('BBB');
  });

  it('writes the trades as CSV when --out is given', async () => {
    const { io, written } = memoryIo({ 'bars.csv': csv });
    await runBacktestCli(
      ['--data', 'bars.csv', '--long-only', '--out', 't.csv'],
      io
    );

    const lines = written['t.csv'].trim().split('\n');
    expect(lines[0]).toBe(
      'symbol,direction,entryDate,exitDate,holdingBars,entryPrice,exitPrice,netPnl,riskPerShare,rMultiple'
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^AAA,long,2020-02-27,/);
  });

  it('limits the run to --symbols', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      ['--data', 'bars.csv', '--long-only', '--symbols', 'bbb'],
      io
    );
    expect(text).toContain('股票数: 1');
    expect(text).not.toMatch(/^\|\s*AAA/m);
  });

  it('reports in-sample and out-of-sample results with --split-date', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      ['--data', 'bars.csv', '--long-only', '--split-date', '2020-03-01'],
      io
    );
    expect(text).toContain('样本内');
    expect(text).toContain('样本外');
  });

  it('compares every filter against the baseline trades with --compare', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      [
        '--data',
        'bars.csv',
        '--long-only',
        '--compare',
        '--split-date',
        '2020-03-01',
      ],
      io
    );
    expect(text).toContain('拆分基准交易');
    for (const label of [
      '放量突破',
      '结构趋势一致',
      '上方无供给区',
      '波动率不极端',
    ]) {
      expect(text).toContain(label);
    }
    expect(text).toContain('实际过滤后运行');
    // 合成数据成交量恒定，放量突破的通过组为空：平均 R 和差值都显示为 "-"
    expect(text).toMatch(
      /\| 放量突破 \| 0 \/ \d+ \| 0% \| - \| -?[\d.]+ \| - \| - \|/
    );
    expect(text).toContain('判断标准');
  });

  it('applies a filter combination with --filter', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      ['--data', 'bars.csv', '--long-only', '--filter', 'volume'],
      io
    );
    expect(text).toContain('过滤器: 放量突破');
    // 合成数据的成交量恒定，突破日不放量，所以没有交易
    expect(text).toMatch(/交易数\s*\|\s*0/);
  });

  it('compares the baseline with random entries using --null-model', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const progress: string[] = [];
    const text = await runBacktestCli(
      [
        '--data',
        'bars.csv',
        '--long-only',
        '--null-model',
        '2',
        '--split-date',
        '2020-03-01',
      ],
      { ...io, progress: (m: string) => progress.push(m) }
    );
    expect(text).toContain('随机入场对照');
    expect(text).toContain('随机 ≥ 基准');
    expect(text).toContain('逐年');
    expect(text).toContain('判断标准');
    expect(progress.some(m => m.includes('随机种子 2/2'))).toBe(true);
  });

  it('splits the baseline by relative strength using --rs-split', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      [
        '--data',
        'bars.csv',
        '--long-only',
        '--rs-split',
        '--split-date',
        '2020-03-01',
      ],
      io
    );
    expect(text).toContain('相对强弱拆分');
    expect(text).toContain('相对强弱前 20%');
    expect(text).toContain('五分位');
    expect(text).toContain('随机入场对照');
    expect(text).toContain('12-1 动量');
    // 合成数据只有 2 只股票、91 根K线，排名全部无法判断，不计入任何一组
    expect(text).toMatch(
      /\| 相对强弱前 20% \| 0 \/ 0 \| 0% \| - \| - \| - \| - \| 2 \|/
    );
    expect(text).toContain('不满足');
  });

  it('splits the baseline by the selection conditions using --select-split', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      [
        '--data',
        'bars.csv',
        '--long-only',
        '--select-split',
        '--split-date',
        '2020-03-01',
      ],
      io
    );
    expect(text).toContain('选股条件拆分');
    for (const label of ['长期趋势', '低波动', '流动性']) {
      expect(text).toContain(label);
    }
    expect(text).toContain('相对强弱前 20% 的重叠');
    expect(text).toContain('随机入场对照');
    expect(text).toContain('t > 2.5');
    // 合成数据历史太短，全部无法判断
    expect(text).toMatch(
      /\| 长期趋势 \| 0 \/ 0 \| 0% \| - \| - \| - \| - \| 2 \|/
    );
    expect(text).toMatch(/长期趋势：不满足/);
  });

  it('runs the mean-reversion strategy with its own null model', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      [
        '--data',
        'bars.csv',
        '--strategy',
        'mean-reversion',
        '--null-model',
        '2',
      ],
      io
    );
    expect(text).toContain('MeanReversion');
    expect(text).toContain('每笔平均收益率');
    expect(text).toContain('上升趋势中随便哪一天');
    expect(text).toContain('RSI(2) < 10');
    expect(text).not.toContain('唐奇安突破本身有优势');
  });

  it('compares the trend exit with a fixed holding using --exit-attribution', async () => {
    const { io } = memoryIo({ 'bars.csv': csv });
    const text = await runBacktestCli(
      [
        '--data',
        'bars.csv',
        '--long-only',
        '--exit-attribution',
        '2',
        '--split-date',
        '2020-03-01',
      ],
      io
    );
    expect(text).toContain('出场归因');
    expect(text).toContain('固定持有');
    expect(text).toContain('第 5 百分位 R');
    expect(text).toContain('唐奇安基准自己的交易');
    expect(text).toContain('每根持有K线');
    expect(text).toMatch(/结论：(趋势跟踪的出场|固定持有|平均值没有区别)/);
    expect(text).toContain('只用这一个 H');
  });
});
