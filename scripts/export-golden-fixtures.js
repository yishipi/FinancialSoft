import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compareAllStrategies, runBacktest } from '../src/backtester.js';
import { normalizeSymbol } from '../src/input.js';
import { holdingSaleAvailability } from '../src/positionRisk.js';
import { runRotationBacktest } from '../src/rotationBacktester.js';
import { RADAR_ETF_POOL } from '../src/sectorRadar.js';
import { expectedTradingDates } from '../src/tradingClock.js';

const dates = expectedTradingDates('2026-01-05', '2026-12-31').slice(0, 190);
const symbol = normalizeSymbol('600000');
const round = (value, places = 2) => +value.toFixed(places);
const fees = { initialCapital: 15_000, commissionRate: 0.00025, minCommission: 5, slippageRate: 0.001 };
const priceFields = ['open', 'high', 'low', 'close'];

function flatBar(date, close) {
  return { date, open: close, high: close, low: close, close, volume: 1_000_000 };
}

/** 固定量价基准，用于单标和轮动的真实指标计算。 */
function marketBars(days) {
  let previous = 3200;
  return days.map((date, index) => {
    const open = round(previous * 1.001, 3);
    const close = round(previous * 1.003, 3);
    const bar = { date, open, close, high: round(close * (1.006 + 0.00025 * index), 3),
      low: round(open * 0.995, 3), volume: 30_000_000 + index * 150_000, referencePrevClose: previous };
    previous = close;
    return bar;
  });
}

function stockBars(days, closeAt, volumeAt) {
  return days.map((date, index) => {
    const close = round(closeAt(index));
    return { date, close, open: round(close * 0.992), high: round(close * 1.002),
      low: round(close * 0.991), volume: volumeAt(index) };
  });
}

function backtestOutput(result) {
  if (result.results) return { period: result.period, bestStrategyId: result.bestStrategyId, coverage: result.historyCoverage,
    strategies: result.results.map(backtestOutput) };
  return { strategyId: result.strategyId, returnPct: result.totalReturnPct, totalFees: result.totalFees,
    tradeCount: result.tradeCount, ...result.trace };
}

/** 从已披露的派现、送转日 K 和真实策略因子回放保护线及持仓权益。 */
function corporateActionFixture() {
  const market = marketBars(dates);
  const before = stockBars(dates, i => 10 * 1.009 ** i, i => i % 6 === 0 ? 2_300_000 : 1_000_000);
  const dividendIndex = 92;
  const splitIndex = 112;
  const transform = (bar, apply) => ({ ...bar, ...Object.fromEntries(priceFields.map(field => [field, round(apply(bar[field]), 3)])) });
  const rawBars = before.map((bar, index) => index < dividendIndex ? bar
    : transform(bar, price => (price - 0.5) / (index < splitIndex ? 1 : 2)));
  const bars = rawBars.map((bar, index) => {
    if (index < dividendIndex) return transform(bar, price => (price - 0.5) / 2);
    if (index === dividendIndex) {
      return { ...transform(bar, price => price / 2), exRightPreviousDate: dates[index - 1], exRightDistribution: '10派5元' };
    }
    if (index < splitIndex) return transform(bar, price => price / 2);
    if (index === splitIndex) return { ...bar, exRightPreviousDate: dates[index - 1], exRightDistribution: '10送10股' };
    return bar;
  });
  const input = { symbol, bars, rawBars, historyEvidence: { marketDailyBars: market, styleMarketDailyBars: market }, ...fees };
  const result = compareAllStrategies({ ...input, includeTrace: true });
  const atr = result.results.find(row => row.strategyId === 'atr_vol_trend').trace;
  assert.deepEqual([...new Set(atr.days.map(day => day.stage).filter(Boolean))], ['init', 'breakeven', 'chandelier']);
  assert.ok(atr.days.some(day => day.date === dates[dividendIndex] && day.shares > 0 && day.corporateAction?.dividend === 0.5));
  assert.ok(atr.days.some(day => day.date === dates[splitIndex] && day.shares > 0 && day.corporateAction?.splitRatio === 2));
  return { engine: 'compareAllStrategies', input, expected: backtestOutput(result) };
}

/** 三套策略共用完整量价输入，均值回归夹具包含实际超卖买入与反弹卖出。 */
function strategyFixture() {
  const days = dates.slice(0, 160);
  const market = marketBars(days);
  const rawBars = stockBars(days, index => {
    if (index >= 116 && index <= 124) return (12 + 115 * 0.03) * 0.985 ** (index - 115);
    if (index > 124) return (12 + 115 * 0.03) * 0.985 ** 9 * 1.013 ** (index - 124);
    return 12 + Math.sin(index / 8) * 1.6 + index * 0.03;
  }, index => index >= 116 && index <= 124 ? 400_000 : 1_200_000);
  const input = { symbol, bars: rawBars, historyEvidence: { marketDailyBars: market, styleMarketDailyBars: market }, ...fees };
  const result = compareAllStrategies({ ...input, includeTrace: true });
  assert.equal(result.results.length, 4);
  for (const row of result.results) {
    assert.ok(row.trace.days.some(day => day.action === 'buy'), row.strategyId);
    assert.ok(row.trace.executions.some(fill => fill.side === 'buy'), row.strategyId);
  }
  assert.ok(result.results.find(row => row.strategyId === 'vp_mean_reversion').tradeCount > 0);
  return { engine: 'compareAllStrategies', input, expected: backtestOutput(result) };
}

/** 可控因子隔离撮合，验证涨停买单拒绝、跌停卖单顺延和真实佣金。 */
function executionFixture(minCommission) {
  const prices = [10, 10, 11, 10.8, 10.85, 10.1, 9.09, 9.3, 9.4, 9.4, 9.4];
  const series = prices.map((price, index) => flatBar(dates[index], price));
  const factors = series.map((_bar, index) => {
    const subBars = series.slice(0, index + 1);
    const enter = index === 1 || index === 3;
    return { subBars, subCloses: subBars.map(bar => bar.close), hmm: { state: 'trend_up' },
      rsrs: { rightSkewScore: enter ? 1 : 0 }, kf: { velocityPct: enter ? 0.5 : 0 }, rsi6: index >= 5 ? 80 : 50 };
  });
  const input = { symbol, strategyId: 'asymmetric_reentry', ...fees, minCommission, slippageRate: 0, stopLossPct: 0.06,
    preparedMarket: { series, factors, benchmark: series.slice(1).map(() => 1), warmup: 1 } };
  const result = runBacktest({ ...input, includeTrace: true });
  assert.deepEqual(result.trace.executions.map(({ date, side }) => [date, side]), [[dates[4], 'buy'], [dates[7], 'sell']]);
  assert.match(result.trace.executions[1].reason, /跌停顺延/);
  return { engine: 'runBacktest', input, expected: backtestOutput(result) };
}

/** 冻结买入日收盘信号到次日开盘成交，以及账本对新旧仓位的可卖数量。 */
function settlementFixture() {
  const item = { ...symbol, positionStatus: 'holding', positionOpenedAt: dates[2] + 'T09:30:00+08:00',
    holdingShares: 200, lockedShares: 100, lockedSharesDate: dates[3] };
  const series = [10, 10, 10, 10.2, 10.3].map((price, index) => flatBar(dates[index], price));
  const factors = series.map((_, index) => {
    const subBars = series.slice(0, index + 1);
    return { subBars, subCloses: subBars.map(bar => bar.close), marketGate: { available: true, state: 'bull_expand' },
      vp: { volReady: true, volRatio20: 0.6, clv: 0.6 }, boll: { percentB: index === 1 ? 0.1 : 0.8 },
      rsi6: index === 1 ? 28 : 75 };
  });
  const input = { symbol, strategyId: 'vp_mean_reversion', ...fees, slippageRate: 0,
    preparedMarket: { series, factors, benchmark: series.slice(1).map(() => 1), warmup: 1 },
    settlement: { item, dates: dates.slice(2, 5) } };
  const result = runBacktest({ ...input, includeTrace: true });
  assert.deepEqual(result.trace.executions.map(({ date, side }) => [date, side]), [[dates[2], 'buy'], [dates[3], 'sell']]);
  assert.equal(result.trace.days.find(day => day.date === dates[2]).action, 'sell');
  const saleAvailability = input.settlement.dates.map(date => ({ date, ...holdingSaleAvailability(item, date) }));
  assert.deepEqual(saleAvailability.map(day => day.shares), [0, 100, 200]);
  return { engine: 'runBacktest', input, expected: { ...backtestOutput(result), saleAvailability } };
}

/** 使用正式 18 只 ETF 池，固定起点，保留全量换仓、逐日权益及基准。 */
function rotationFixture() {
  const marketDailyBars = marketBars(dates);
  const pool = RADAR_ETF_POOL;
  const etfBars = Object.fromEntries(pool.map(({ code }, index) => {
    let previous = 2;
    const bars = dates.map((date, day) => {
      const step = index === 0 && day >= 80 ? 0.013 : index === 1 ? 0.005 : 0.002 + index * 0.00002;
      const open = round(previous * (1 + step * 0.3), 3);
      const close = round(previous * (1 + step), 3);
      const bar = { date, open, close, high: round(close * 1.008, 3), low: round(open * 0.992, 3),
        volume: 2_000_000, referencePrevClose: previous };
      previous = close;
      return bar;
    });
    return [code, bars];
  }));
  const input = { pool, etfBars, marketDailyBars, days: 125, startDateOverride: dates[65], ...fees };
  const etfHistoryMap = Object.fromEntries(pool.map(({ code, listedDate }) => [code, { ok: true, listedDate,
    verifiedSegments: [{ raw: etfBars[code], adjusted: etfBars[code] }],
    unverifiedBoundaryDates: [], verifiedSuspendedDates: [] }]));
  const result = runRotationBacktest({ ...input, etfHistoryMap, includeTrace: true });
  assert.equal(result.coverage.usableEtfCount, 18);
  assert.ok(result.benchmarks.hs300Available && result.benchmarks.equalWeightAvailable);
  assert.ok(result.rebalanceTrace.some(row => row.action === 'switch'));
  assert.ok(result.trace.executions.some(row => row.side === 'sell'));
  return { engine: 'runRotationBacktest', input, expected: { period: result.period,
    metrics: result.metrics, benchmarks: result.benchmarks, rebalances: result.rebalanceTrace, ...result.trace } };
}

/** 输出固定输入和未舍入轨迹。检查模式验证已提交夹具可以精确重建。 */
function main() {
  const min5 = executionFixture(5);
  const min0 = executionFixture(0);
  assert.ok(min5.expected.totalFees > min0.expected.totalFees);
  const fixtures = {
    'corporate-actions': corporateActionFixture(), strategies: strategyFixture(),
    'execution-min-5': min5, 'execution-min-0': min0, 't-plus-one': settlementFixture(), 'etf-rotation': rotationFixture()
  };
  const check = process.argv.includes('--check');
  const root = new URL('../fixtures/golden/', import.meta.url);
  if (!check) mkdirSync(root, { recursive: true });
  for (const [name, { engine, input, expected }] of Object.entries(fixtures)) {
    const file = new URL(name + '.json', root);
    const content = ['{', '  "schemaVersion": 1,', '  "engine": ' + JSON.stringify(engine) + ',',
      '  "input": ' + JSON.stringify(input) + ',', '  "expected": ' + JSON.stringify(expected, null, 2).replaceAll('\n', '\n  '), '}', ''].join('\n');
    if (check) assert.equal(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'), content, fileURLToPath(file));
    else writeFileSync(file, content);
  }
  console.log(`${Object.keys(fixtures).length} 个黄金夹具${check ? '一致' : '已导出'}`);
}

main();
