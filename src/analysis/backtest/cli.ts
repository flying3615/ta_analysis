/**
 * 离线回测命令行：读取 daily_bars 导出文件，运行唐奇安策略，按 R 输出报告。
 * 文件读写通过 io 参数注入，便于在测试中完全在内存中运行；本模块不访问网络。
 */
import type { Candle } from '../../types.js';
import { buildCandles, parseBars, type LoadReport } from './barsLoader.js';
import { DonchianStrategy } from './strategies/DonchianStrategy.js';
import {
  MR_DECISION_RULE,
  MR_RULE,
  MeanReversionStrategy,
  meanReversionEligible,
  meanReversionExit,
} from './strategies/MeanReversionStrategy.js';
import {
  BREAKOUT_FILTERS,
  toDonchianFilter,
  type BreakoutFilter,
  type FilterName,
} from './donchianFilters.js';
import {
  EXIT_DECISION_RULE,
  runExitAttribution,
  type ArmStats,
  type ExitVerdict,
  type PeriodStats,
} from './exitAttribution.js';
import {
  SELECTION_DECISION_RULE,
  buildSelectionConditions,
  overlapShare,
} from './selectionConditions.js';
import {
  meetsFilterRule,
  splitTradesByFilter,
  type FilterComparison,
  type FilterSplit,
} from './filterComparison.js';
import {
  calibrateRandomEntry,
  runNullModel,
  runRandomEntry,
  type NullDistribution,
} from './nullModel.js';
import {
  RS_DECISION_RULE,
  buildRankTable,
  rankBuckets,
  relativeStrengthFilter,
  type RankTable,
} from './relativeStrength.js';
import {
  runPortfolioBacktest,
  type PortfolioResult,
  type RMetrics,
  type SymbolTrade,
} from './Portfolio.js';

export interface CliOptions {
  data: string;
  strategy: 'donchian' | 'donchian-plan' | 'mean-reversion';
  longOnly: boolean;
  commission: number;
  slippageBps: number;
  riskAtr: number;
  adjust: boolean;
  splitDate?: string;
  symbols?: string[];
  out?: string;
  compare: boolean;
  filters?: FilterName[];
  nullModel?: number; // 随机入场对照的种子数
  rsSplit?: boolean; // 按相对强弱拆分基准交易
  selectSplit?: boolean; // 按其他选股条件拆分基准交易
  exitAttribution?: number; // 出场归因的种子数
}

/** --rs-split 的随机入场对照使用的种子数（只作描述） */
const RS_CONTROL_SEEDS = 5;

const FILTER_NAMES = Object.keys(BREAKOUT_FILTERS) as FilterName[];

export const CLI_USAGE = `用法: node dist/scripts/run-backtest.js --data <bars.csv|bars.json> [选项]

  --strategy donchian|donchian-plan|mean-reversion
                                     唐奇安突破、突破 + 入场计划（默认 donchian），
                                     或均值回归（200 日均线之上 RSI(2) < 10，只做多）
  --long-only                        只做多
  --commission <n>                   每次开仓/平仓的固定手续费（默认 0）
  --slippage-bps <n>                 滑点，基点（默认 5）
  --risk-atr <n>                     风险单位 = n × ATR，只用于计算 R（默认 2）
  --split-date YYYY-MM-DD            按入场日期切分样本内/样本外
  --adjust                           按 adjusted_close / close 缩放价格（含分红调整；
                                     不加时与 stock-scanner 评估使用的价格一致）
  --symbols A,B,C                    只回测这些股票
  --out trades.csv                   导出每笔交易
  --compare                          对比 4 个过滤器：拆分基准交易，并附实际过滤后的运行结果
  --filter volume,structure,zone,volatility
                                     使用指定的过滤器组合（全部通过才入场）
  --null-model <n>                   随机入场对照：用 n 个随机种子，比较基准与随机入场（建议 20）
  --rs-split                         按信号日的相对强弱（12-1 动量）排名拆分基准交易，
                                     附五分位表和随机入场对照
  --select-split                     按长期趋势、低波动、流动性 3 个选股条件拆分基准交易，
                                     附与相对强弱的重叠和随机入场对照
  --exit-attribution <n>             出场归因：随机入场 + 唐奇安出场，与同一批入场 + 固定持有比较
                                     （n 个随机种子，建议 20；只用于 donchian，只做多）`;

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: Partial<CliOptions> = {
    strategy: 'donchian',
    longOnly: false,
    commission: 0,
    slippageBps: 5,
    riskAtr: 2,
    adjust: false,
    compare: false,
  };
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new Error(`${flag} 需要一个值`);
    }
    return v;
  };
  const number = (i: number, flag: string) => {
    const v = Number(value(i, flag));
    if (!Number.isFinite(v)) throw new Error(`${flag} 需要一个数字`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--data':
        opts.data = value(i++, flag);
        break;
      case '--strategy': {
        const s = value(i++, flag);
        if (
          s !== 'donchian' &&
          s !== 'donchian-plan' &&
          s !== 'mean-reversion'
        ) {
          throw new Error(
            `未知策略 ${s}，可选 donchian、donchian-plan 或 mean-reversion`
          );
        }
        opts.strategy = s;
        break;
      }
      case '--long-only':
        opts.longOnly = true;
        break;
      case '--adjust':
        opts.adjust = true;
        break;
      case '--commission':
        opts.commission = number(i++, flag);
        break;
      case '--slippage-bps':
        opts.slippageBps = number(i++, flag);
        break;
      case '--risk-atr':
        opts.riskAtr = number(i++, flag);
        break;
      case '--split-date': {
        const d = value(i++, flag);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
          throw new Error(`${flag} 的格式应为 YYYY-MM-DD`);
        }
        opts.splitDate = d;
        break;
      }
      case '--symbols':
        opts.symbols = value(i++, flag)
          .split(',')
          .map(s => s.trim().toUpperCase())
          .filter(Boolean);
        break;
      case '--out':
        opts.out = value(i++, flag);
        break;
      case '--compare':
        opts.compare = true;
        break;
      case '--rs-split':
        opts.rsSplit = true;
        break;
      case '--select-split':
        opts.selectSplit = true;
        break;
      case '--exit-attribution': {
        const n = number(i++, flag);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(`${flag} 需要一个正整数（随机种子数）`);
        }
        opts.exitAttribution = n;
        break;
      }
      case '--null-model': {
        const n = number(i++, flag);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(`${flag} 需要一个正整数（随机种子数）`);
        }
        opts.nullModel = n;
        break;
      }
      case '--filter': {
        const names = value(i++, flag)
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        for (const name of names) {
          if (!FILTER_NAMES.includes(name as FilterName)) {
            throw new Error(
              `未知过滤器 ${name}，可选 ${FILTER_NAMES.join(', ')}`
            );
          }
        }
        opts.filters = names as FilterName[];
        break;
      }
      default:
        throw new Error(`未知选项 ${flag}\n\n${CLI_USAGE}`);
    }
  }
  if (!opts.data) throw new Error(`缺少 --data\n\n${CLI_USAGE}`);
  if (opts.nullModel && (opts.compare || opts.filters)) {
    throw new Error('--null-model 不能与 --compare 或 --filter 同时使用');
  }
  if (
    opts.exitAttribution &&
    (opts.strategy !== 'donchian' ||
      opts.nullModel ||
      opts.compare ||
      opts.filters ||
      opts.rsSplit ||
      opts.selectSplit)
  ) {
    throw new Error(
      '--exit-attribution 只用于 --strategy donchian，不能与 --null-model、--compare、--filter、--rs-split 或 --select-split 同时使用'
    );
  }
  if (
    opts.strategy === 'mean-reversion' &&
    (opts.compare || opts.filters || opts.rsSplit || opts.selectSplit)
  ) {
    throw new Error(
      'mean-reversion 不能与 --compare、--filter、--rs-split 或 --select-split 同时使用（它们只适用于唐奇安）'
    );
  }
  if (
    opts.selectSplit &&
    (opts.rsSplit || opts.nullModel || opts.compare || opts.filters)
  ) {
    throw new Error(
      '--select-split 不能与 --rs-split、--null-model、--compare 或 --filter 同时使用'
    );
  }
  if (opts.rsSplit && (opts.nullModel || opts.compare || opts.filters)) {
    throw new Error(
      '--rs-split 不能与 --null-model、--compare 或 --filter 同时使用'
    );
  }
  if (opts.compare && opts.filters) {
    throw new Error('--compare 会自动对比全部过滤器，不能与 --filter 同时使用');
  }
  return opts as CliOptions;
}

const fmt = (v: number, digits = 2) =>
  Number.isFinite(v) ? v.toFixed(digits) : v > 0 ? '∞' : '-';

function metricsTable(m: RMetrics): string {
  const rows: [string, string][] = [
    ['交易数', String(m.tradeCount)],
    ['参与 R 统计', String(m.rTradeCount)],
    ['胜率', `${fmt(m.winRate * 100, 1)}%`],
    ['平均 R（期望值）', fmt(m.avgR, 3)],
    ['R 中位数', fmt(m.medianR, 3)],
    ['累计 R', fmt(m.totalR)],
    ['盈亏比（R）', fmt(m.profitFactor)],
    ['最长连亏', String(m.maxConsecutiveLosses)],
    ['最大回撤（R，近似）', fmt(m.maxDrawdownR)],
    ['平均持有K线数', fmt(m.avgHoldingBars, 1)],
  ];
  return [
    '| 指标 | 数值 |',
    '|---|---|',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
  ].join('\n');
}

function loadSection(report: LoadReport): string {
  const lines = [
    '## 数据',
    `股票数: ${report.symbols}`,
    `日期范围: ${report.firstDate ?? '-'} ~ ${report.lastDate ?? '-'}`,
    `读取行数: ${report.rowsRead}`,
    `跳过的不完整行: ${report.skippedIncomplete}`,
    `数据来源: ${Object.entries(report.sources)
      .map(([source, n]) => `${source} ${n}`)
      .join('，')}`,
    `由其他数据源补齐的天数: ${report.filledFromOtherSource}`,
  ];
  if (report.largeMoves.length > 0) {
    lines.push(
      '',
      `⚠️ 单日涨跌超过 30% 的K线 ${report.largeMoves.length} 根。` +
        '可能是真实的财报或事件跳空，也可能是拆股前后的价格混在一起' +
        '（例如 stock-scanner 只覆盖重新拉取的日期，拆股前的旧行会保留）。' +
        '可以对照已知拆股日期检查；如果是混价，请重新拉取该股票的完整历史，或用 --symbols 排除。',
      ...report.largeMoves
        .slice(0, 20)
        .map(m => `  ${m.symbol} ${m.date} ${m.changePct}%`)
    );
    if (report.largeMoves.length > 20) {
      lines.push(`  …… 共 ${report.largeMoves.length} 根`);
    }
  }
  if (report.gaps.length > 0) {
    lines.push(
      '',
      `⚠️ 数据缺口（相邻K线相隔超过 7 天）${report.gaps.length} 处。` +
        '跨缺口计算的通道和 ATR 不可靠，入场计划的到期也按K线数计算。',
      ...report.gaps
        .slice(0, 20)
        .map(g => `  ${g.symbol} ${g.from} → ${g.to}（${g.days} 天）`)
    );
    if (report.gaps.length > 20) {
      lines.push(`  …… 共 ${report.gaps.length} 处`);
    }
  }
  return lines.join('\n');
}

function bySymbolTable(result: PortfolioResult): string {
  const rows = Object.entries(result.bySymbol).sort(
    ([, a], [, b]) => b.totalR - a.totalR
  );
  return [
    '| 股票 | K线数 | 交易数 | 胜率 | 平均 R | 累计 R |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      ([symbol, m]) =>
        `| ${symbol} | ${m.bars} | ${m.tradeCount} | ${fmt(m.winRate * 100, 1)}% | ${fmt(m.avgR, 3)} | ${fmt(m.totalR)} |`
    ),
  ].join('\n');
}

export function tradesToCsv(trades: SymbolTrade[]): string {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const lines = [
    'symbol,direction,entryDate,exitDate,holdingBars,entryPrice,exitPrice,netPnl,riskPerShare,rMultiple',
    ...[...trades]
      .sort((a, b) => a.entryDate.getTime() - b.entryDate.getTime())
      .map(t =>
        [
          t.symbol,
          t.direction,
          day(t.entryDate),
          day(t.exitDate),
          t.holdingBars,
          t.entryPrice.toFixed(4),
          t.exitPrice.toFixed(4),
          t.netPnl.toFixed(2),
          t.riskPerShare?.toFixed(4) ?? '',
          t.rMultiple?.toFixed(4) ?? '',
        ].join(',')
      ),
  ];
  return lines.join('\n') + '\n';
}

export interface CliIo {
  // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
  readFile: (path: string) => string;
  // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
  writeFile: (path: string, text: string) => void;
  /** 长时间运行时的进度信息（脚本输出到 stderr） */
  // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
  progress?: (message: string) => void;
}

const signed = (v: number, digits = 3) =>
  Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(digits) : '-';

/** 组内没有交易时显示 "-"，避免把 0 当成真实结果 */
const groupAvg = (g: { count: number; avgR: number }) =>
  g.count > 0 ? fmt(g.avgR, 3) : '-';

function splitTable(rows: [string, FilterSplit][]): string {
  return [
    '| 过滤器 | 通过 / 不通过 | 保留比例 | 通过组平均 R | 不通过组平均 R | 差值 | t 值 | 无法判断 |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map(
      ([label, s]) =>
        `| ${label} | ${s.pass.count} / ${s.fail.count} | ${fmt(s.keptFraction * 100, 0)}% | ` +
        `${groupAvg(s.pass)} | ${groupAvg(s.fail)} | ${s.diffR === undefined ? '-' : signed(s.diffR)} | ` +
        `${s.t === undefined ? '-' : signed(s.t, 2)} | ${s.undecided} |`
    ),
  ].join('\n');
}

function filteredRunTable(rows: [string, PortfolioResult][]): string {
  const oos = (r: PortfolioResult) =>
    r.outOfSample ? fmt(r.outOfSample.avgR, 3) : '-';
  return [
    '| 运行 | 交易数 | 平均 R | 样本外平均 R | 累计 R | 盈亏比 | 最大回撤（R） |',
    '|---|---|---|---|---|---|---|',
    ...rows.map(
      ([label, r]) =>
        `| ${label} | ${r.overall.tradeCount} | ${fmt(r.overall.avgR, 3)} | ${oos(r)} | ` +
        `${fmt(r.overall.totalR)} | ${fmt(r.overall.profitFactor)} | ${fmt(r.overall.maxDrawdownR)} |`
    ),
  ].join('\n');
}

function nullRow(label: string, d: NullDistribution): string {
  return (
    `| ${label} | ${fmt(d.baseline, 3)} | ${fmt(d.mean, 3)} | ${fmt(d.sd, 3)} | ` +
    `${fmt(d.min, 3)} ~ ${fmt(d.max, 3)} | ${Math.round(d.atOrAboveBaseline * d.values.length)} / ${d.values.length} | ` +
    `${d.z === undefined ? '-' : signed(d.z, 2)} |`
  );
}

const NULL_HEADER = [
  '| 区间 | 基准平均 R | 随机均值 | 随机标准差 | 随机范围 | 随机 ≥ 基准 | z |',
  '|---|---|---|---|---|---|---|',
];

export const NULL_DECISION_RULE =
  '判断标准（在看到数据之前确定）：只有样本内和样本外都满足"随机 ≥ 基准的比例 ≤ 5%"' +
  '（20 个种子时最多 1 个），才说明唐奇安突破本身有优势；否则基准的收益主要来自股票池上涨' +
  '和幸存者偏差，研究过滤器的意义不大。随机入场与唐奇安使用完全相同的出场规则和风险单位。';

export const DECISION_RULE =
  '判断标准（在看到数据之前确定）：一个过滤器值得移植到 Rust，需要同时满足 ' +
  '① 样本外差值 > 0 且 t > 2；② 样本内差值也 > 0；③ 全部交易的保留比例 ≥ 30%。' +
  '4 个过滤器 × 2 种模式 × 2 段样本里，凭运气出现一个"好看"的结果并不罕见，只满足其中一项不算数。';

function bucketTable(rows: [string, ReturnType<typeof rankBuckets>][]): string {
  const first = rows[0]?.[1].buckets ?? [];
  const head = first.map(b => `${fmt(b.from * 100, 0)}–${fmt(b.to * 100, 0)}%`);
  return [
    `| 区间 | ${head.join(' | ')} | 无法判断 |`,
    `|---|${head.map(() => '---').join('|')}|---|`,
    ...rows.map(
      ([label, r]) =>
        `| ${label} | ${r.buckets
          .map(b => (b.count ? `${fmt(b.avgR, 3)}（${b.count}）` : '-'))
          .join(' | ')} | ${r.undecided} |`
    ),
  ].join('\n');
}

const mean = (xs: number[]) =>
  xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;

/** 随机入场各种子的拆分结果：通过组、不通过组平均 R 和差值的均值，以及差值范围 */
function controlRow(label: string, splits: FilterSplit[]): string {
  const diffs = splits
    .map(s => s.diffR)
    .filter((d): d is number => d !== undefined);
  const range = diffs.length
    ? `${signed(Math.min(...diffs))} ~ ${signed(Math.max(...diffs))}`
    : '-';
  return (
    `| ${label} | ${fmt(mean(splits.map(s => s.pass.count)), 0)} / ${fmt(mean(splits.map(s => s.fail.count)), 0)} | ` +
    `${fmt(mean(splits.map(s => s.pass.avgR)), 3)} | ${fmt(mean(splits.map(s => s.fail.avgR)), 3)} | ` +
    `${diffs.length ? signed(mean(diffs)) : '-'} | ${range} |`
  );
}

/** 随机入场对照：校准入场概率后，用 RS_CONTROL_SEEDS 个种子各跑一次 */
async function randomControlTrades(
  dataBySymbol: Record<string, Candle[]>,
  result: PortfolioResult,
  opts: CliOptions,
  io: CliIo
): Promise<{ probability: number; runs: SymbolTrade[][] }> {
  const runOptions = {
    backtestConfig: {
      commissionPerTrade: opts.commission,
      slippageBps: opts.slippageBps,
      warmupBars: 56,
    },
    riskAtrMultiple: opts.riskAtr,
  };
  const probability = await calibrateRandomEntry(
    dataBySymbol,
    result.overall.tradeCount,
    { ...runOptions, onProgress: io.progress }
  );
  const runs: SymbolTrade[][] = [];
  for (let seed = 1; seed <= RS_CONTROL_SEEDS; seed++) {
    const random = await runRandomEntry(
      dataBySymbol,
      probability,
      seed,
      runOptions
    );
    runs.push(random.trades);
    io.progress?.(`随机种子 ${seed}/${RS_CONTROL_SEEDS}`);
  }
  return { probability, runs };
}

// eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
type PickSplit = (c: FilterComparison) => FilterSplit | undefined;

/** 选股条件的事先写定标准（见 SELECTION_DECISION_RULE） */
const SELECTION_RULE_OPTIONS = {
  minT: 2.5,
  minKeptFraction: 0,
  minOosGroup: 300,
};

/** 把过滤器的结论反过来：用于统计不通过组 */
function negate(f: BreakoutFilter): BreakoutFilter {
  return {
    ...f,
    evaluate(history, i, direction) {
      const v = f.evaluate(history, i, direction);
      return v === 'undecided' ? v : v === 'pass' ? 'fail' : 'pass';
    },
  };
}

async function selectionSections(args: {
  result: PortfolioResult;
  dataBySymbol: Record<string, Candle[]>;
  splitDate?: Date;
  splitLabel?: string;
  opts: CliOptions;
  io: CliIo;
}): Promise<string[]> {
  const { result, dataBySymbol, splitDate, splitLabel, opts, io } = args;
  const conditions = buildSelectionConditions(dataBySymbol);
  const split = (trades: SymbolTrade[], f: BreakoutFilter) =>
    splitTradesByFilter(trades, dataBySymbol, f, splitDate, {
      undecidedAs: 'exclude',
    });
  const base = conditions.map(f => [f, split(result.trades, f)] as const);
  const rows = (pick: PickSplit) =>
    base.map(([f, c]) => [f.label, pick(c)!] as [string, FilterSplit]);

  const sections = [
    '## 选股条件拆分（主要对比）\n\n' +
      '对基准的每笔交易，在信号日判断选股条件，比较通过组和不通过组的 R。' +
      '3 个条件使用同一批交易（共同样本），无法判断的交易不计入任何一组，只在最后一列计数。\n\n' +
      `### 全部交易\n\n${splitTable(rows(c => c.all))}`,
  ];
  if (splitDate) {
    sections.push(
      `### 样本内（入场日 < ${splitLabel}）\n\n${splitTable(rows(c => c.inSample))}`,
      `### 样本外（入场日 ≥ ${splitLabel}）\n\n${splitTable(rows(c => c.outOfSample))}`
    );
  }
  sections.push(
    '**是否满足事先写定的标准（本模式）：**\n\n' +
      base
        .map(
          ([f, c]) =>
            `- ${f.label}：${meetsFilterRule(c, SELECTION_RULE_OPTIONS) ? '满足' : '不满足'}`
        )
        .join('\n')
  );

  // 与相对强弱的重叠（只作描述）
  const rs = relativeStrengthFilter(buildRankTable(dataBySymbol));
  const pct = (v: number | undefined) =>
    v === undefined ? '-' : `${fmt(v * 100, 1)}%`;
  sections.push(
    '## 与相对强弱前 20% 的重叠（只作描述）\n\n' +
      '通过组（或不通过组）的交易中，信号日同时在相对强弱前 20% 的比例。两组比例差得越多，条件和动量越相关。\n\n' +
      [
        '| 条件 | 通过组中 | 不通过组中 |',
        '|---|---|---|',
        ...conditions.map(
          f =>
            `| ${f.label} | ${pct(overlapShare(result.trades, dataBySymbol, f, rs))} | ` +
            `${pct(overlapShare(result.trades, dataBySymbol, negate(f), rs))} |`
        ),
      ].join('\n')
  );

  // 随机入场对照（只作描述）
  const { probability, runs } = await randomControlTrades(
    dataBySymbol,
    result,
    opts,
    io
  );
  const controlLines: string[] = [];
  for (const [f, c] of base) {
    const controls = runs.map(trades => split(trades, f));
    const periods: [string, PickSplit][] = [['全部', x => x.all]];
    if (splitDate) {
      periods.push(['样本内', x => x.inSample], ['样本外', x => x.outOfSample]);
    }
    for (const [period, pick] of periods) {
      controlLines.push(
        controlRow(`${f.label}：基准，${period}`, [pick(c)!]),
        controlRow(
          `${f.label}：随机，${period}`,
          controls.map(x => pick(x)!)
        )
      );
    }
  }
  sections.push(
    '## 随机入场对照（只作描述）\n\n' +
      `对随机入场的交易做同样的拆分。入场概率校准为每根K线 ${probability.toExponential(3)}，` +
      `出场规则和风险单位与基准相同，只做多。随机行为 ${RS_CONTROL_SEEDS} 个种子的均值。` +
      '解读见判断标准的最后一段。\n\n' +
      [
        '| 运行 | 通过 / 不通过 | 通过组平均 R | 不通过组平均 R | 差值 | 差值范围 |',
        '|---|---|---|---|---|---|',
        ...controlLines,
      ].join('\n'),
    SELECTION_DECISION_RULE
  );
  return sections;
}

async function relativeStrengthSections(args: {
  result: PortfolioResult;
  dataBySymbol: Record<string, Candle[]>;
  table: RankTable;
  splitDate?: Date;
  splitLabel?: string;
  opts: CliOptions;
  io: CliIo;
}): Promise<string[]> {
  const { result, dataBySymbol, table, splitDate, splitLabel, opts, io } = args;
  const filter = relativeStrengthFilter(table);
  const split = (trades: SymbolTrade[]): FilterComparison =>
    splitTradesByFilter(trades, dataBySymbol, filter, splitDate, {
      undecidedAs: 'exclude',
    });
  const base = split(result.trades);
  const label = filter.label;

  const sections = [
    '## 相对强弱拆分（主要对比）\n\n' +
      '对基准的每笔交易，在信号日查它的 12-1 动量在当天全部股票中的百分位，' +
      '前 20% 为通过组，其余为不通过组。无法判断的交易不计入任何一组，只在最后一列计数。\n\n' +
      `### 全部交易\n\n${splitTable([[label, base.all]])}`,
  ];
  if (base.inSample && base.outOfSample) {
    sections.push(
      `### 样本内（入场日 < ${splitLabel}）\n\n${splitTable([[label, base.inSample]])}`,
      `### 样本外（入场日 ≥ ${splitLabel}）\n\n${splitTable([[label, base.outOfSample]])}`
    );
  }
  sections.push(
    `**本模式${meetsFilterRule(base) ? '满足' : '不满足'}事先写定的标准。**`
  );

  // 五分位（只作描述）
  const cut = splitDate?.getTime();
  const bucketRows: [string, ReturnType<typeof rankBuckets>][] = [
    ['全部', rankBuckets(result.trades, dataBySymbol, table)],
  ];
  if (cut !== undefined) {
    bucketRows.push(
      [
        '样本内',
        rankBuckets(
          result.trades.filter(t => t.entryDate.getTime() < cut),
          dataBySymbol,
          table
        ),
      ],
      [
        '样本外',
        rankBuckets(
          result.trades.filter(t => t.entryDate.getTime() >= cut),
          dataBySymbol,
          table
        ),
      ]
    );
  }
  sections.push(
    '## 按相对强弱五分位（只作描述）\n\n' +
      '每格为平均 R（交易数）。百分位越高，信号日的 12-1 动量越强。\n\n' +
      bucketTable(bucketRows)
  );

  // 随机入场对照（只作描述）
  const { probability, runs } = await randomControlTrades(
    dataBySymbol,
    result,
    opts,
    io
  );
  const controls = runs.map(split);
  const controlRows = [
    controlRow('基准：全部', [base.all]),
    controlRow(
      `随机：全部（${RS_CONTROL_SEEDS} 个种子）`,
      controls.map(c => c.all)
    ),
  ];
  if (base.inSample && base.outOfSample) {
    controlRows.push(
      controlRow('基准：样本内', [base.inSample]),
      controlRow(
        '随机：样本内',
        controls.map(c => c.inSample!)
      ),
      controlRow('基准：样本外', [base.outOfSample]),
      controlRow(
        '随机：样本外',
        controls.map(c => c.outOfSample!)
      )
    );
  }
  sections.push(
    '## 随机入场对照（只作描述）\n\n' +
      `对随机入场的交易做同样的拆分。入场概率校准为每根K线 ${probability.toExponential(3)}，` +
      `出场规则和风险单位与基准相同，只做多。随机行为 ${RS_CONTROL_SEEDS} 个种子的均值。` +
      '如果随机入场的差值和基准差不多，说明差距来自选股本身，而不是"突破 + 相对强弱"。\n\n' +
      [
        '| 运行 | 通过 / 不通过 | 通过组平均 R | 不通过组平均 R | 差值 | 差值范围 |',
        '|---|---|---|---|---|---|',
        ...controlRows,
      ].join('\n'),
    RS_DECISION_RULE
  );
  return sections;
}

const VERDICT_TEXT: Record<ExitVerdict, string> = {
  'exit-better': '趋势跟踪的出场提高了每笔期望',
  'fixed-better': '固定持有更好',
  'no-difference': '平均值没有区别',
};

async function exitAttributionSections(args: {
  result: PortfolioResult;
  dataBySymbol: Record<string, Candle[]>;
  splitDate?: Date;
  splitLabel?: string;
  opts: CliOptions;
  io: CliIo;
}): Promise<string[]> {
  const { result, dataBySymbol, splitDate, splitLabel, opts, io } = args;
  const res = await runExitAttribution(dataBySymbol, result, {
    seeds: opts.exitAttribution!,
    riskAtrMultiple: opts.riskAtr,
    splitDate,
    backtestConfig: {
      commissionPerTrade: opts.commission,
      slippageBps: opts.slippageBps,
      warmupBars: 56,
    },
    onProgress: io.progress,
  });
  const runs = res.seedRuns;
  const avgOf = (xs: number[]) => mean(xs);
  const pairsMean = avgOf(runs.map(r => r.pairs.length));
  const excludedMean = avgOf(runs.map(r => r.excluded));

  // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
  type Pick = (p: PeriodStats) => ArmStats | undefined;
  const periods: [string, Pick, number[]][] = [
    ['全部', p => p.all, res.allDiffs],
  ];
  if (splitDate) {
    periods.push(
      [`样本内（< ${splitLabel}）`, p => p.inSample, res.inSampleDiffs],
      [`样本外（≥ ${splitLabel}）`, p => p.outOfSample, res.outOfSampleDiffs]
    );
  }
  const n = runs.length;
  const mainRows = periods.map(([label, pick, diffs]) => {
    const a = avgOf(runs.map(r => pick(r.a)!.metrics.avgR));
    const b = avgOf(runs.map(r => pick(r.b)!.metrics.avgR));
    return (
      `| ${label} | ${fmt(a, 3)} | ${fmt(b, 3)} | ${signed(avgOf(diffs))} | ` +
      `${signed(Math.min(...diffs))} ~ ${signed(Math.max(...diffs))} | ` +
      `${diffs.filter(d => d > 0).length} / ${n} | ${diffs.filter(d => d < 0).length} / ${n} |`
    );
  });

  // 尾部指标（只作描述）：各种子的均值，全部交易
  const tailRow = (label: string, stats: ArmStats[]) => {
    // eslint-disable-next-line no-unused-vars -- 函数类型参数名的误报
    const m = (f: (s: ArmStats) => number) => avgOf(stats.map(f));
    return (
      `| ${label} | ${fmt(
        m(s => s.metrics.avgR),
        3
      )} | ${fmt(
        m(s => s.metrics.medianR),
        3
      )} | ` +
      `${fmt(m(s => s.metrics.winRate) * 100, 1)}% | ${fmt(
        m(s => s.p5R),
        2
      )} | ${fmt(
        m(s => s.worstR),
        2
      )} | ` +
      `${fmt(
        m(s => s.metrics.maxDrawdownR),
        1
      )} | ${fmt(
        m(s => s.metrics.maxConsecutiveLosses),
        1
      )} | ` +
      `${fmt(
        m(s => s.metrics.avgHoldingBars),
        1
      )} | ${signed(m(s => s.avgPct))}% | ${signed(
        m(s => s.pctPerBar),
        4
      )}% |`
    );
  };
  const tailHeader = [
    '| 组 | 平均 R | R 中位数 | 胜率 | 第 5 百分位 R | 最差一笔 R | 最大回撤（R） | 最长连亏 | 平均持有K线数 | 每笔收益率 | 每根持有K线收益率 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];

  const d = res.donchian;
  const donchianRows = periods.map(([label, pick]) => {
    const a = pick(d.a)!.metrics.avgR;
    const b = pick(d.b)!.metrics.avgR;
    return `| ${label} | ${fmt(a, 3)} | ${fmt(b, 3)} | ${signed(a - b)} |`;
  });

  const driftRows = periods.map(([label, pick], k) => {
    const drift = [res.drift.all, res.drift.inSample, res.drift.outOfSample][k];
    const a = avgOf(runs.map(r => pick(r.a)!.pctPerBar));
    const b = avgOf(runs.map(r => pick(r.b)!.pctPerBar));
    return (
      `| ${label} | ${drift === undefined ? '-' : signed(drift, 4)}% | ${signed(a, 4)}% | ${signed(b, 4)}% | ` +
      `${signed(pick(d.a)!.pctPerBar, 4)}% | ${signed(pick(d.b)!.pctPerBar, 4)}% |`
    );
  });

  return [
    '## 出场归因\n\n' +
      `A 组：随机入场 + 唐奇安出场（入场概率每根K线 ${res.probability.toExponential(3)}，${n} 个种子）。` +
      `B 组：A 组的同一批交易，固定持有 H = ${res.holding} 根K线（A 组持有K线数的中位数为 ${res.holdingMedian}）。` +
      `每个种子平均 ${fmt(pairsMean, 0)} 对交易，另有 ${fmt(excludedMean, 0)} 笔超出数据范围或在最后一根K线平仓，两组都不计入。\n\n` +
      [
        '| 区间 | A 平均 R | B 平均 R | 差值（A − B） | 差值范围 | 差值 > 0 的种子 | 差值 < 0 的种子 |',
        '|---|---|---|---|---|---|---|',
        ...mainRows,
      ].join('\n') +
      `\n\n**结论：${VERDICT_TEXT[res.verdict]}。**`,
    '## 尾部和风险（只作描述）\n\n' +
      '全部交易，各种子的均值。最大回撤和最长连亏按出场日期排列，没有考虑同时持仓。\n\n' +
      [
        ...tailHeader,
        tailRow(
          'A：唐奇安出场',
          runs.map(r => r.a.all)
        ),
        tailRow(
          `B：固定持有 ${res.holding} 根`,
          runs.map(r => r.b.all)
        ),
      ].join('\n'),
    '## 唐奇安基准自己的交易（只作描述）\n\n' +
      `把唐奇安基准的交易按同样的入场重放，固定持有 ${d.holding} 根K线（基准平均持有K线数），不计入 ${d.excluded} 笔。\n\n` +
      [
        '| 区间 | 唐奇安出场平均 R | 固定持有平均 R | 差值 |',
        '|---|---|---|---|',
        ...donchianRows,
      ].join('\n') +
      '\n\n' +
      [
        ...tailHeader,
        tailRow('唐奇安入场 + 唐奇安出场', [d.a.all]),
        tailRow(`唐奇安入场 + 固定持有 ${d.holding} 根`, [d.b.all]),
      ].join('\n'),
    '## 与"只靠上涨"比较（只作描述）\n\n' +
      '每根持有K线的平均收益率（%）。"股票池"= 全部股票第 56 根K线之后每日开盘到次日开盘的平均涨跌幅，' +
      '即一直持有全部股票、不做任何选择时每天平均得到的收益。这个参考同样受幸存者偏差影响。\n\n' +
      [
        '| 区间 | 股票池 | 随机 A | 随机 B | 唐奇安 A | 唐奇安 B |',
        '|---|---|---|---|---|---|',
        ...driftRows,
      ].join('\n'),
    EXIT_DECISION_RULE,
  ];
}

/** 每笔净收益率（净盈亏 ÷ 入场金额）的平均值和中位数 */
function returnPctLine(trades: SymbolTrade[]): string {
  const rs = trades
    .filter(t => t.entryPrice > 0 && t.qty > 0)
    .map(t => (t.netPnl / (t.entryPrice * t.qty)) * 100)
    .sort((a, b) => a - b);
  if (rs.length === 0) return '每笔平均收益率：-';
  const avg = rs.reduce((s, r) => s + r, 0) / rs.length;
  const mid = rs[Math.floor(rs.length / 2)];
  return `每笔平均收益率（净）：${signed(avg, 3)}%，中位数 ${signed(mid, 3)}%`;
}

export async function runBacktestCli(
  argv: string[],
  io: CliIo
): Promise<string> {
  const opts = parseCliArgs(argv);
  const rows = parseBars(io.readFile(opts.data)).filter(
    r => !opts.symbols || opts.symbols.includes(r.symbol.toUpperCase())
  );
  const { dataBySymbol, report } = buildCandles(rows, { adjust: opts.adjust });

  const mode = opts.strategy === 'donchian-plan' ? 'entryPlan' : 'breakout';
  const meanReversion = opts.strategy === 'mean-reversion';
  const splitDate = opts.splitDate
    ? new Date(`${opts.splitDate}T00:00:00Z`)
    : undefined;
  const run = (filterNames?: FilterName[]) => {
    const undecided: Record<string, number> = {};
    const filters = filterNames?.map(n => BREAKOUT_FILTERS[n]);
    const resultPromise = runPortfolioBacktest(
      dataBySymbol,
      () =>
        meanReversion
          ? MeanReversionStrategy({ riskAtrMultiple: opts.riskAtr })
          : DonchianStrategy({
              mode,
              longOnly: opts.longOnly,
              riskAtrMultiple: opts.riskAtr,
              filter: filters
                ? toDonchianFilter(filters, undecided)
                : undefined,
            }),
      {
        commissionPerTrade: opts.commission,
        slippageBps: opts.slippageBps,
        allowShort: !opts.longOnly,
        warmupBars: 56,
        splitDate,
      }
    );
    return resultPromise.then(result => ({ result, undecided }));
  };

  const strategyName = meanReversion
    ? 'MeanReversion'
    : mode === 'entryPlan'
      ? 'DonchianEntryPlan'
      : 'DonchianBreakout';
  const { result, undecided } = await run(opts.filters);

  const sections = [
    `# 回测报告：${strategyName}${opts.longOnly ? '（只做多）' : ''}`,
    loadSection(report),
  ];
  if (opts.filters) {
    const labels = opts.filters.map(n => BREAKOUT_FILTERS[n].label).join('、');
    const undecidedText = opts.filters
      .map(n => `${BREAKOUT_FILTERS[n].label} ${undecided[n] ?? 0}`)
      .join('，');
    sections.push(
      `过滤器: ${labels}（全部通过才入场；无法判断的按通过处理：${undecidedText}）`
    );
  }
  sections.push(`## 全部交易\n\n${metricsTable(result.overall)}`);
  if (meanReversion) {
    sections.push(returnPctLine(result.trades));
  }
  if (result.inSample && result.outOfSample) {
    sections.push(
      `## 样本内（入场日 < ${opts.splitDate}）\n\n${metricsTable(result.inSample)}`,
      `## 样本外（入场日 ≥ ${opts.splitDate}）\n\n${metricsTable(result.outOfSample)}`
    );
  }

  if (opts.nullModel) {
    const nm = await runNullModel(dataBySymbol, result, {
      seeds: opts.nullModel,
      riskAtrMultiple: opts.riskAtr,
      splitDate,
      backtestConfig: {
        commissionPerTrade: opts.commission,
        slippageBps: opts.slippageBps,
        warmupBars: 56,
      },
      onProgress: io.progress,
      ...(meanReversion
        ? {
            eligible: meanReversionEligible,
            exit: meanReversionExit,
            calibrationRounds: 3,
          }
        : {}),
    });
    const rowsOut = [nullRow('全部', nm.overall)];
    if (nm.inSample && nm.outOfSample) {
      rowsOut.push(
        nullRow(`样本内（< ${opts.splitDate}）`, nm.inSample),
        nullRow(`样本外（≥ ${opts.splitDate}）`, nm.outOfSample)
      );
    }
    sections.push(
      '## 随机入场对照\n\n' +
        `入场概率校准为每根K线 ${nm.probability.toExponential(3)}；` +
        `基准交易数 ${nm.baselineTrades}，随机平均交易数 ${fmt(nm.nullTradesMean, 0)}；` +
        `随机种子 ${nm.seeds} 个。出场规则和风险单位与基准相同，只做多。\n\n` +
        [...NULL_HEADER, ...rowsOut].join('\n'),
      '### 逐年（按入场年份）\n\n' +
        [
          ...NULL_HEADER,
          ...Object.entries(nm.byYear).map(([y, d]) => nullRow(y, d)),
        ].join('\n'),
      ...(meanReversion ? [MR_RULE, MR_DECISION_RULE] : [NULL_DECISION_RULE])
    );
  } else if (opts.rsSplit) {
    sections.push(
      ...(await relativeStrengthSections({
        result,
        dataBySymbol,
        table: buildRankTable(dataBySymbol),
        splitDate,
        splitLabel: opts.splitDate,
        opts,
        io,
      }))
    );
  } else if (opts.exitAttribution) {
    sections.push(
      ...(await exitAttributionSections({
        result,
        dataBySymbol,
        splitDate,
        splitLabel: opts.splitDate,
        opts,
        io,
      }))
    );
  } else if (opts.selectSplit) {
    sections.push(
      ...(await selectionSections({
        result,
        dataBySymbol,
        splitDate,
        splitLabel: opts.splitDate,
        opts,
        io,
      }))
    );
  } else if (opts.compare) {
    const splits = FILTER_NAMES.map(
      n =>
        [
          BREAKOUT_FILTERS[n].label,
          splitTradesByFilter(
            result.trades,
            dataBySymbol,
            BREAKOUT_FILTERS[n],
            splitDate
          ),
        ] as const
    );
    sections.push(
      '## 拆分基准交易（主要对比）\n\n' +
        '对基准的每笔交易，在它的突破日判断过滤器是否通过，比较两组的 R。' +
        '差值 = 通过组平均 R − 不通过组平均 R；|t| > 2 大致对应 95% 置信度。\n\n' +
        `### 全部交易\n\n${splitTable(splits.map(([l, c]) => [l, c.all]))}`
    );
    if (splitDate) {
      sections.push(
        `### 样本内（入场日 < ${opts.splitDate}）\n\n${splitTable(splits.map(([l, c]) => [l, c.inSample!]))}`,
        `### 样本外（入场日 ≥ ${opts.splitDate}）\n\n${splitTable(splits.map(([l, c]) => [l, c.outOfSample!]))}`
      );
    }
    const filteredRuns: [string, PortfolioResult][] = [
      ['基准（无过滤）', result],
    ];
    for (const n of FILTER_NAMES) {
      filteredRuns.push([BREAKOUT_FILTERS[n].label, (await run([n])).result]);
    }
    sections.push(
      '## 实际过滤后运行（交易路径不同，不是基准的子集）\n\n' +
        '过滤器拒绝一次突破后，策略可能做一笔基准当时因持仓而错过的交易，所以这里的数字只作参考。\n\n' +
        filteredRunTable(filteredRuns),
      DECISION_RULE
    );
  } else {
    sections.push(`## 各股票\n\n${bySymbolTable(result)}`);
  }

  if (result.skipped.length > 0) {
    sections.push(
      `## 跳过的股票\n\n${result.skipped.map(s => `- ${s.symbol}: ${s.reason}`).join('\n')}`
    );
  }
  sections.push(
    'R = 净盈亏 ÷ (风险单位 × 股数)，风险单位为 ' +
      `${opts.riskAtr} × ATR，只用于换算，不是实际执行的止损。` +
      '最大回撤按出场日期累计 R 计算，没有考虑同时持仓。'
  );

  if (opts.out) {
    io.writeFile(opts.out, tradesToCsv(result.trades));
    sections.push(`已导出 ${result.trades.length} 笔交易到 ${opts.out}`);
  }
  return sections.join('\n\n') + '\n';
}
