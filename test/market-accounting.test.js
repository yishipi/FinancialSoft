import assert from 'node:assert/strict';
import { publishTestHistory, testHistoryLevels } from '../test-support/publishedHistory.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeTarget } from '../src/analyzer.js';
import { affordableBuyShares, compareAllStrategies, evaluateStrategySignal, isLimitUpPrice, runBacktest } from '../src/backtester.js';
import { buyAndHoldSeries, computePerformanceStats, decisionCoverage } from '../src/backtestMetrics.js';
import { calcBollinger } from '../src/indicators.js';
import { detectVerifiedExRightEvent, pointInTimeAdjustedWindow, prepareDailyReplay } from '../src/market/replay.js';
import { calcMarketVolumePriceRegime, calcVolumePriceFactors, prepareDailyStrategyFactors } from '../src/strategyFactors.js';
import { compareIntradayStrategies, findDailyMismatchDates, runIntradayBacktest } from '../src/intradayBacktester.js';
import { buildDailyCalendar, isIntradayBarGap } from '../src/intradayKlines.js';
import { alignLatestDailyBar, parseIntradayBarRow, SandboxMarketCollector, syncLatestBar } from '../src/marketData.js';
import { evaluateHoldingRisk, evaluatePostSaleReentry } from '../src/positionRisk.js';
import { MarketScanner } from '../src/scanner.js';
import { evaluateSignalScorecard } from '../src/scorecard.js';
import { calcRSRS, olsRegression, precomputeRSRSSeries } from '../src/shortTermMath.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { filterCompletedIntradayBars, tradingDateEvidence, tradingDateState } from '../src/tradingClock.js';

const symbol = { code: '600000', market: 'SH', kind: 'stock', secid: '1.600000', tencentCode: 'sh600000' };
const slots = ['10:30', '11:30', '14:00', '15:00'];

function tradingDates(count) {
  const dates = [];
  for (let i = 0; dates.length < count; i++) {
    const date = new Date(Date.UTC(2025, 0, 1 + i));
    const dateStr = date.toISOString().slice(0, 10);
    if (tradingDateState(dateStr) !== 'closed') dates.push(dateStr);
  }
  return dates;
}

function daily(date, close, open = close, high = Math.max(open, close), low = Math.min(open, close)) {
  return { date, open, close, high, low, volume: 10000 };
}

function minute(bar, slot) {
  const time = slots[slot];
  return { ...bar, time, ts: `${bar.date} ${time}` };
}

function transform(bar, factor, offset = 0) {
  const price = k => bar[k] * factor + offset;
  return { ...bar, open: price('open'), close: price('close'), high: price('high'), low: price('low') };
}

function seedVerifiedSummary(store) {
  const date = '2025-03-03';
  const close = Date.parse(date + 'T15:00:00+08:00');
  store.saveMarketSnapshot({ capturedAt: new Date(close).toISOString(), sessionPhase: 'closed', score: 50, action: 'hold',
    summary: '大盘', payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 3000, levels: { quoteDate: date, quoteObservedAt: close,
      decisionSettingsKey: decisionSettingsKey(store.settings()),
      marketHistoryRevision: publishTestHistory(store, 'sh000001', date), marketHistoryLastDate: date } } } });
  return close;
}

function verifiedPlanCollector(store, now, onlyCode = '') {
  const date = store.latestMarketSnapshot().payload.marketDate;
  const bars = tradingDates(30).map(day => daily(day, 10));
  return { now: () => now, async collectDailyView(symbol) {
    if (onlyCode && symbol.tencentCode !== onlyCode) return { bars: [] };
    return { bars, aligned: true, name: symbol.code, quote: { price: 10, quoteDate: date, quoteObservedAt: now },
      marketHistoryLastDate: date, marketHistoryRevision: publishTestHistory(store, symbol.tencentCode, date) };
  } };
}

test('日线整手买入计入最低佣金后选择资金可覆盖的最大手数', () => {
  assert.equal(affordableBuyShares(10_000, 10, 0.00025, false), 900);
  assert.equal(affordableBuyShares(10_005, 10, 0.00025, false), 1000);
});

test('日线回测的减半信号按实际成交标注整笔清仓或保留底仓', () => {
  const days = tradingDates(6);
  const series = [70, 70, 70, 72, 73, 73].map((price, i) => daily(days[i], price));
  const factors = series.map((_, i) => ({ subBars: series.slice(0, i + 1), subCloses: series.slice(0, i + 1).map(bar => bar.close),
    ma60: 60, rsi6: 75, atr: 0.1, rsrs: { rightSkewScore: 0.8 }, kf: { velocityPct: 0.4 }, hmm: { state: 'trend_up' } }));
  const preparedMarket = { series, factors, warmup: 1, benchmark: [1, 1, 1, 1, 1] };
  const replay = initialCapital => runBacktest({ symbol, strategyId: 'asymmetric_reentry', slippageRate: 0, initialCapital, preparedMarket });

  const singleLot = replay(10000);
  assert.equal(singleLot.trades[0].shares, 100);
  assert.equal(singleLot.openPosition, null);
  assert.match(singleLot.trades[0].reason, /按整笔清仓/);
  assert.doesNotMatch(singleLot.trades[0].reason, /减半|留底仓/);

  const twoLots = replay(15000);
  assert.equal(twoLots.trades[0].shares, 100);
  assert.equal(twoLots.openPosition.shares, 100);
  assert.match(twoLots.trades[0].reason, /部分卖出，保留底仓/);
});

test('平盘不产生伪方差，RSRS 的负斜率不反向给出看多', () => {
  const flat = Array(20).fill(1.3);
  assert.equal(olsRegression(flat, Array(20).fill(1.31)), null);
  assert.equal(calcBollinger(flat, 20, 2, { round: false }).percentB, 0.5);
  const bars = Array.from({ length: 78 }, (_, i) => {
    const low = 10 + (i % 18) * 0.01;
    return { low, high: i < 60 ? low + 0.5 : 10.5 - (i % 18) * 0.01 };
  });
  const result = calcRSRS(bars);
  assert.ok(result.beta < 0 && result.modifiedScore < 0);
  assert.ok(result.rightSkewScore < 0);
  assert.equal(result.signal, 'bearish');
});

test('跌停顺延的减半单在止损确认后升级为全卖并进入冷却', () => {
  const dates = tradingDates(11);
  const series = [10, 10, 10, 10.3, 10.4, 9.36, 9.50, 9.55, 9.55, 9.55, 9.55]
    .map((close, i) => daily(dates[i], close));
  const factors = series.map((_, i) => {
    const subBars = series.slice(0, i + 1);
    return { subBars, subCloses: subBars.map(bar => bar.close), hmm: { state: 'trend_up' },
      rsrs: { rightSkewScore: 1 }, kf: { velocityPct: 0.5 }, rsi6: 80 };
  });
  const result = runBacktest({ symbol, strategyId: 'asymmetric_reentry', slippageRate: 0, stopLossPct: 0.06,
    preparedMarket: { series, factors, benchmark: series.slice(1).map(() => 1), warmup: 1 } });
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].exitDate, dates[6]);
  assert.equal(result.trades[0].shares, 9900);
  assert.match(result.trades[0].reason, /动态止损/);
  assert.equal(result.openPosition, null);
});

test('追加回测区间之后的日 K 不改变分钟策略已有的成交', () => {
  const dates = tradingDates(70);
  let state = 1;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const priorDaily = dates.slice(0, 30).map((date, i) => {
    const price = 6 + 0.012 * i + 0.07 * Math.sin(i * 0.31);
    const range = 0.015 + 0.03 * next();
    return daily(date, price, price, price + range, price - range);
  });
  const intradayBars = dates.slice(30, 47).flatMap((date, day) => slots.map((_, slot) => {
    const price = 6.4 + Math.max(0, day * slots.length + slot - 30) * 0.004 + 0.004 * (next() - 0.5);
    return minute(daily(date, price, price, price + 0.02, price - 0.01), slot);
  }));
  const args = { intradayBars, symbol, strategyId: 'mtf_tail_momentum', slippageRate: 0 };
  const verifiedDaily = [...priorDaily, ...dates.slice(30, 47).map(date => {
    const bars = intradayBars.filter(bar => bar.date === date);
    return daily(date, bars.at(-1).close, bars[0].open, Math.max(...bars.map(bar => bar.high)), Math.min(...bars.map(bar => bar.low)));
  })];
  const stale = runIntradayBacktest({ ...args, dailyBars: priorDaily });
  assert.equal(stale.openPosition, null);
  const asOfPeriod = runIntradayBacktest({ ...args, dailyBars: verifiedDaily });
  const withFuture = runIntradayBacktest({
    ...args, dailyBars: [...verifiedDaily, ...dates.slice(47).map(date => daily(date, 6.5))]
  });
  assert.ok(asOfPeriod.openPosition);
  assert.deepEqual(withFuture.openPosition, asOfPeriod.openPosition);
  assert.deepEqual(withFuture.equityCurve, asOfPeriod.equityCurve);
});

test('行情校验阻止坏分钟价格进入或重新读出归档', () => {
  const store = new FinancialStore(':memory:');
  try {
    const good = parseIntradayBarRow(['202611231030', '10', '10', '10.1', '9.9', '100']);
    assert.ok(good);
    assert.equal(parseIntradayBarRow(['202611231130', '10', '', '10.1', '9.9', '100']), null);
    assert.equal(parseIntradayBarRow(['202611311030', '10', '10', '10.1', '9.9', '100']), null);
    assert.equal(store.upsertIntradayBars(symbol.secid, 'm60', [good, { ...good, close: 0 }]), 1);
    store.db.prepare(`INSERT INTO intraday_bars
      (secid, period, barTime, barDate, open, close, high, low, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(symbol.secid, 'm60', '2026-11-23 11:30', '2026-11-23', 10, 0, 10.1, 9.9, 100);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), [good]);
  } finally {
    store.close();
  }
});

async function scorecardResult(raw, qfq, price, previous = null, quoteDate = '', benchmark = []) {
  const store = new FinancialStore(':memory:');
  try {
    const sig = store.saveSignalHistory({
      targetKey: symbol.secid, targetName: '复权测试', targetKind: 'stock', capturedAt: '2026-11-20T14:00:00+08:00',
      price, score: 78, action: 'buy', actionLabel: '买入', confidence: 80, dimensions: [], reasons: [], risks: [],
      levels: { quoteDate }
    });
    if (previous != null) {
      store.updateSignalEvaluation(sig.id, typeof previous === 'object' ? previous : { evalRet1d: previous });
    }
    await evaluateSignalScorecard(store, {
      async collectBenchmarkKline() { return benchmark; },
      async collectDailyKline(_symbol, _limit, { adjust }) {
        if (adjust === 'raw') return raw;
        if (qfq === null) throw new Error('前复权行情临时不可用');
        return qfq;
      }
    }, { nowMs: Date.parse('2026-11-28T15:10:00+08:00'), forceRecalc: true });
    return store.getSignal(sig.id);
  } finally {
    store.close();
  }
}

test('Scorecard 支持窄幅仿射，跨价格口径断点或缺行的期限停评', async () => {
  const [a, b, c, d] = ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25'];
  const narrow = [daily(a, 10, 10, 10.02, 9.98), daily(b, 10.95, 10.94, 10.97, 10.91)];
  const narrowQfq = narrow.map(bar => transform(bar, 0.5, -0.5));
  assert.equal((await scorecardResult(narrow, narrowQfq, 10.99)).evalRet1d, -0.36);
  const dividend = [daily(a, 10), daily(b, 8), daily(c, 8.09), daily(d, 8.18)];
  const qfq = [daily(a, 8), dividend[1], ...dividend.slice(2)];
  assert.equal((await scorecardResult(dividend, qfq, 10.21)).evalRet3d, null);
  const smallDividend = [daily(a, 10), daily(b, 9.99)];
  const smallDividendQfq = [daily(a, 9.99), {
    ...smallDividend[1], exRightPreviousDate: a, exRightDistribution: '10派0.1元'
  }];
  const rechecked = await scorecardResult(smallDividend, smallDividendQfq, 10, {
    evalRet1d: -0.1, evaluationEvidence: { evalRet1d: { baseDate: a, endDate: b } }
  });
  assert.equal(rechecked.evalRet1d, null);
  assert.equal(rechecked.evaluationEvidence.evalRet1d.pending, true);
  const complete = [daily(a, 10), daily(b, 10.2), daily(c, 9)];
  assert.equal((await scorecardResult(complete, complete, 10)).evalRet1d, 2);
  assert.equal((await scorecardResult(complete, null, 10, 2)).evalRet1d, 2);
  assert.equal((await scorecardResult([complete[0], complete[2]], complete, 10, -10)).evalRet1d, null);
  const split = [daily(a, 10), daily(b, 5)];
  assert.equal((await scorecardResult(split, [daily(a, 5), daily(b, 5)], 10)).evalRet1d, null);
  assert.equal((await scorecardResult(split, null, 10, {
    evalRet1d: 0, evaluationEvidence: { evalRet1d: { baseDate: a, endDate: b } }
  })).evalRet1d, null);
  assert.equal((await scorecardResult(split, null, 10, -50)).evalRet1d, null);
  assert.equal((await scorecardResult(split, null, 10)).evalRet1d, null);
});

test('Scorecard 遇到显式信号日缺行会清除错评，补齐后按除权日现价重算', async () => {
  const [prev, quoteDate, next, later, end] = ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'];
  const raw = [
    daily(prev, 10), { ...daily(quoteDate, 5), corporateAction: { splitRatio: 2 } },
    daily(next, 5.1), daily(later, 5.2), daily(end, 5.3)
  ];
  const qfq = [daily(prev, 5), ...raw.slice(1)];
  const removeQuoteDate = bars => bars.filter(bar => bar.date !== quoteDate);
  const missing = await scorecardResult(removeQuoteDate(raw), removeQuoteDate(qfq), 5, 104, quoteDate);
  assert.equal(missing.evalRet1d, null);
  const shortSource = [raw[0], raw[2]];
  const missingWithBenchmark = await scorecardResult(shortSource, [qfq[0], qfq[2]], 5, { evalRet3d: 112 }, quoteDate, raw.slice(0, 3));
  assert.equal(missingWithBenchmark.evalRet3d, null);
  const restored = await scorecardResult(raw, qfq, 5, null, quoteDate);
  assert.equal(restored.evalRet1d, 2);
  assert.equal(restored.evalRet3d, 6);
});

test('定时评分卡自动重核已评满的旧口径结果，重核前隐藏旧值', async () => {
  const dates = ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30'];
  const raw = dates.map((date, index) => daily(date, index ? 9.99 : 10));
  const adjusted = dates.map(date => daily(date, 9.99));
  adjusted[1] = { ...adjusted[1], exRightPreviousDate: dates[0], exRightDistribution: '10派0.1元' };
  const store = new FinancialStore(':memory:');
  try {
    const save = (date, price) => store.saveSignalHistory({
      targetKey: '1.510300', targetName: '评分卡测试ETF', targetKind: 'etf', action: 'buy', actionLabel: '买入',
      capturedAt: date + 'T14:00:00+08:00', price, score: 78, confidence: 80,
      dimensions: [], reasons: [], risks: [], levels: { quoteDate: date }
    });
    const crossed = save(dates[0], 10);
    const eligible = save(dates[1], 9.99);
    const writeOld = store.db.prepare('UPDATE signals SET evalRet1d=?, evalRet3d=?, evalRet5d=? WHERE id=?');
    writeOld.run(-0.1, -0.1, -0.1, crossed.id);
    writeOld.run(-1, -1, -1, eligible.id);
    assert.equal(store.getSignalForEvaluation(crossed.id).evalRet1d, null);
    assert.deepEqual(store.listEvaluatedSignals(), []);

    const result = await evaluateSignalScorecard(store, {
      async collectBenchmarkKline() { return raw; },
      async collectDailyKline(_symbol, _limit, { adjust }) { return adjust === 'raw' ? raw : adjusted; }
    }, { nowMs: Date.parse('2026-12-02T16:00:00+08:00') });
    assert.equal(result.updatedCount, 2);
    const rechecked = store.getSignalForEvaluation(crossed.id);
    assert.equal(rechecked.evalRet1d, null);
    assert.equal(rechecked.evaluationEvidence.evalRet1d.pending, true);
    assert.deepEqual(store.listEvaluatedSignals().map(signal => [signal.id, signal.evalRet1d, signal.evalRet3d, signal.evalRet5d]),
      [[eligible.id, 0, 0, 0]]);
  } finally { store.close(); }
});

test('基准确认个股两路同时缺少 T+1 时，Scorecard 不顺移评估日期', async () => {
  const [base, next, later] = ['2026-11-20', '2026-11-23', '2026-11-24'];
  const bars = [daily(base, 10), daily(next, 10.1), daily(later, 11)];
  const partial = [bars[0], bars[2]];
  const missing = await scorecardResult(partial, partial, 10, 10, base, bars);
  assert.equal(missing.evalRet1d, null);
  assert.equal((await scorecardResult(bars, bars, 10, null, base, bars)).evalRet1d, 1);
});

test('单点和序列 RSRS 在预热边界使用相同的历史前缀', () => {
  const bars = tradingDates(45).map((date, i) =>
    daily(date, 11, 11, 12 + i / 8 + Math.sin(i * 0.43), 8 + i / 12 + Math.sin(i * 0.39)));
  const series = precomputeRSRSSeries(bars);
  for (const n of [21, 22, 23, 24, 45]) {
    assert.deepEqual(series[n - 1], calcRSRS(bars.slice(0, n)));
  }
  assert.ok(series[22]);
});

test('卖后回接共用精确阈值，显式同价卖出刷新交易日窗口', () => {
  const params = { price: 9.68, lastSellPrice: 10, barsSinceSell: 25, regime: 'range', ma60: 9.7, rsi6: 38 };
  assert.equal(evaluatePostSaleReentry(params), 'dip_reentry');
  assert.equal(evaluatePostSaleReentry({ ...params, barsSinceSell: 26 }), null);
  assert.equal(evaluatePostSaleReentry({ ...params, price: 9.681 }), null);
  const breakout = { ...params, price: 10.3, regime: 'trend_up', rsrsScore: 0.8, kalmanVelocity: 0.2, dayReturn: 0.04 };
  assert.equal(evaluatePostSaleReentry(breakout), 'breakout_reentry');
  assert.equal(evaluatePostSaleReentry({ ...breakout, kalmanVelocity: 0.19 }), null);

  const store = new FinancialStore(':memory:');
  try {
    const prior = store.saveWatchItem({
      ...symbol, market: 'sh', name: '测试', positionStatus: 'sold_watch', lastSellPrice: 10, lastSellAt: '2026-09-01T02:00:00Z'
    });
    const edited = store.saveWatchItem({ ...prior, note: '只编辑备注' });
    assert.equal(edited.lastSellAt, prior.lastSellAt);
    const secondSale = store.updateWatchPosition(prior.id, { positionStatus: 'sold_watch', lastSellPrice: 10 });
    assert.ok(Date.parse(secondSale.lastSellAt) > Date.parse(prior.lastSellAt));
  } finally {
    store.close();
  }
});

test('实时补 K 按同口径更新完整价格柱，保留无可靠配对的历史序列', () => {
  const date = '2026-11-20';
  const bars = [daily(date, 4.975, 4.9, 5.02, 4.75)];
  const quote = { quoteDate: date, price: 11, open: 10.95, high: 11.01, low: 10.9 };
  assert.deepEqual(syncLatestBar(bars, quote), bars);
  assert.deepEqual(syncLatestBar(bars, { ...quote, quoteDate: '2026-11-23', prevClose: 10 }), bars);
  const matched = [daily(date, 10.98, 10.95, 11.02, 10.89)];
  const result = syncLatestBar(matched, quote);
  assert.equal(result[0].high, 11.01);
  assert.equal(result[0].low, 10.9);
});

test('回测绩效共用日末切分与首日收益，分钟回撤保留日内低点', () => {
  const curve = [
    { date: '2025-01-02 10:30', day: '2025-01-02', equity: 90, benchmark: 100 },
    { date: '2025-01-02 15:00', day: '2025-01-02', equity: 110, benchmark: 104 },
    { date: '2025-01-03 10:30', day: '2025-01-03', equity: 70, benchmark: 102 },
    { date: '2025-01-03 15:00', day: '2025-01-03', equity: 132, benchmark: 110 },
    { date: '2025-01-06 10:30', day: '2025-01-06', equity: 105, benchmark: 107 },
    { date: '2025-01-06 15:00', day: '2025-01-06', equity: 118.8, benchmark: 115 }
  ];
  const trades = [{ netPnl: 10, returnPct: 10 }];
  const metrics = computePerformanceStats(curve, trades, 100);
  const dailyCurve = curve.filter(point => point.date.endsWith('15:00')).map(point => ({
    date: point.day, equity: point.equity, benchmark: point.benchmark
  }));
  const dailyMetrics = computePerformanceStats(dailyCurve, trades, 100);
  for (const field of ['inSampleEnd', 'isSharpe', 'sharpe', 'oosReturnPct', 'profitLossRatio']) {
    assert.equal(metrics[field], dailyMetrics[field]);
  }
  assert.equal(metrics.inSampleEnd, '2025-01-03');
  assert.equal(metrics.isReturnPct, 32);
  assert.equal(metrics.oosReturnPct, -10);
  assert.equal(metrics.isSharpe, 32.98);
  assert.equal(metrics.maxDrawdownPct, 36.36);
  assert.equal(dailyMetrics.maxDrawdownPct, 10);
  assert.equal(metrics.profitLossRatio, null);
});

test('完整区间对账清理多余时间戳，已核验的口径修正保留更早归档', () => {
  // 1) 盘中 10:15 仅保留已定稿分钟K（剔除正在形成的 10:30 柱）；15:10 收盘后全部保留
  const sampleBars = [
    { ts: '2026-11-26 15:00', date: '2026-11-26', time: '15:00', open: 10, close: 10, high: 10.1, low: 9.9, volume: 100 },
    { ts: '2026-11-27 10:30', date: '2026-11-27', time: '10:30', open: 10, close: 10.2, high: 10.3, low: 9.95, volume: 200 }
  ];
  assert.equal(filterCompletedIntradayBars(sampleBars, Date.parse('2026-11-27T10:15:00+08:00')).length, 1);
  assert.equal(filterCompletedIntradayBars(sampleBars, Date.parse('2026-11-27T15:10:00+08:00')).length, 2);

  const store = new FinancialStore(':memory:');
  try {
    // 先写入早期归档 + 区间内一条「幽灵时间戳 10:45」+ 一条旧价数据
    const dates = tradingDates(4);
    const early = slots.map(tm => ({ ts: `${dates[0]} ${tm}`, date: dates[0], time: tm, open: 10, close: 10, high: 10.1, low: 9.9, volume: 100 }));
    const overlapOld = [
      ...slots.map(tm => ({ ts: `${dates[1]} ${tm}`, date: dates[1], time: tm, open: 10, close: 10, high: 10.1, low: 9.9, volume: 100 })),
      ...slots.map(tm => ({ ts: `${dates[2]} ${tm}`, date: dates[2], time: tm, open: 10, close: 10.05, high: 10.1, low: 9.9, volume: 100 }))
    ];
    store.upsertIntradayBars(symbol.secid, 'm60', [...early, ...overlapOld]);
    store.db.prepare('INSERT INTO intraday_bars VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(symbol.secid, 'm60', `${dates[1]} 10:45`, dates[1], 10, 10, 10.1, 9.9, 50);

    // 2) 上游同区间修正了 dates[2] 15:00 收盘价，且不包含幽灵时间戳 10:45
    const upstreamClean = [
      ...slots.map(tm => ({ ts: `${dates[1]} ${tm}`, date: dates[1], time: tm, open: 10, close: 10, high: 10.1, low: 9.9, volume: 100 })),
      ...slots.map(tm => ({ ts: `${dates[2]} ${tm}`, date: dates[2], time: tm, open: 10, close: tm === '15:00' ? 10.08 : 10.05, high: 10.1, low: 9.9, volume: 100 }))
    ];
    const rep1 = store.reconcileIntradayBars(symbol.secid, 'm60', upstreamClean);
    assert.equal(rep1.deletedGhosts, 1, 'must remove ghost timestamp inside [minTs, maxTs]');
    assert.equal(rep1.updatedCount, 1, 'must update corrected bar price');
    assert.equal(rep1.driftDetected, false);
    const list1 = store.listIntradayBars(symbol.secid, 'm60');
    assert.equal(list1.length, 12, 'early 4 bars preserved + 8 reconciled bars, ghost removed');
    assert.ok(list1.every(b => b.time !== '10:45'));

    // 3) 已确认的区间内价格修正无需删掉区间以外的归档。
    const driftedUpstream = upstreamClean.map(b => transform(b, 0.5));
    const rep2 = store.reconcileIntradayBars(symbol.secid, 'm60', driftedUpstream);
    assert.equal(rep2.driftDetected, true, 'systematic basis shift must trigger driftDetected');
    const list2 = store.listIntradayBars(symbol.secid, 'm60');
    assert.equal(list2.length, 12);
    assert.ok(list2.slice(0, 4).every(b => b.close === 10));
    assert.ok(list2.slice(4).every(b => b.close < 6));
  } finally {
    store.close();
  }
});

test('分钟归档与不复权日K跨周期锚点核验：自动排除价格不符的脏归档日并支持一键重建本地K线', async () => {
  const dates = tradingDates(20);
  const rawDaily = dates.map((d, i) => {
    const p = +(10 + i * 0.05).toFixed(2);
    return daily(d, p, p, +(p + 0.1).toFixed(2), +(p - 0.1).toFixed(2));
  });
  const intraday = dates.flatMap((d, di) => slots.map(tm => {
    // 故意污染第 3 个交易日（位于长段之前）的归档收盘价（10.15 -> 13.50，与不复权日K严重不符）
    const p = di === 2 ? 13.5 : rawDaily[di].close;
    return minute(daily(d, p, p, +(p + 0.05).toFixed(2), +(p - 0.05).toFixed(2)), slots.indexOf(tm));
  }));

  const mismatches = findDailyMismatchDates(intraday, rawDaily, 'm60');
  assert.deepEqual([...mismatches], [dates[2]], 'must pinpoint the exact archived day disagreeing with raw daily K-line');

  const comp = compareIntradayStrategies({
    intradayBars: intraday,
    dailyBars: rawDaily,
    rawDailyBars: rawDaily,
    symbol,
    timeframe: 'm60',
    name: '跨周期锚点核验测试'
  });
  assert.deepEqual(comp.mismatchDates, [dates[2]]);
  assert.ok(comp.diagnosis.includes('核对不一致'), 'diagnosis must warn about mismatched archived day');
  assert.ok(comp.period.startDate >= dates[3], 'backtest segment must exclude dirty day and start cleanly after it');

  // 重建只替换核验区间。旧样本早于上游窗口，必须保留。
  const store = new FinancialStore(':memory:');
  try {
    store.upsertIntradayBars(symbol.secid, 'm60', intraday);
    store.upsertIntradayBars(symbol.secid, 'm30', intraday);
    let minuteResponse = 'empty';
    let dailyClose = '10.1';
    const collector = new SandboxMarketCollector({
      async withResident(_sb, run) {
        return run({
          context: {
            request: {
              async get(url) {
                if (url.includes('fqkline')) {
                  return {
                    ok: () => true,
                    async json() {
                      return {
                        code: 0,
                        data: {
                          sh600000: {
                            day: [['2026-11-20', '10', dailyClose, '10.2', '9.9', '1000']],
                            qfqday: [['2026-11-20', '10', dailyClose, '10.2', '9.9', '1000']]
                          }
                        }
                      };
                    }
                  };
                }
                if (url.includes('mkline')) {
                  if (minuteResponse === 'failure' || url.includes(',m30,')) return { ok: () => false, status: () => 502 };
                  return {
                    ok: () => true,
                    async json() {
                      return {
                        code: 0,
                        data: {
                          sh600000: {
                            m60: minuteResponse === 'empty' ? [] : [
                              ['202611201030', '10', '10.05', '10.1', '9.95', '250'],
                              ['202611201130', '10.05', '10.08', '10.12', '10.0', '250'],
                              ['202611201400', '10.08', '10.09', '10.15', '10.02', '250'],
                              ['202611201500', '10.09', '10.1', '10.2', '10.05', '250']
                            ].slice(0, minuteResponse === 'short' ? 1 : 4)
                          }
                        }
                      };
                    }
                  };
                }
                return { ok: () => false, status: () => 404 };
              }
            }
          }
        });
      }
    }, store, { minutePricesEnabled: true, now: () => Date.parse('2026-11-20T16:00:00+08:00') });
    const oldM60 = store.listIntradayBars(symbol.secid, 'm60');
    const oldM30 = store.listIntradayBars(symbol.secid, 'm30');
    const dayOnly = await collector.rebuildTargetKlines(symbol, { periods: [] });
    assert.equal(dayOnly.clearedIntradayRows, 0);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), oldM60);
    await assert.rejects(collector.rebuildTargetKlines(symbol, { periods: ['m60'] }), { status: 502 });
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), oldM60);
    minuteResponse = 'short';
    dailyClose = '10.11';
    await assert.rejects(collector.rebuildTargetKlines(symbol, { periods: ['m60'] }), /无完整且可核验的交易日/);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), oldM60);
    assert.equal((await collector.collectDailyKline(symbol, 360, { adjust: 'raw' })).at(-1).close, 10.1);
    assert.equal((await collector.collectDailyKline(symbol, 360)).at(-1).close, 10.1);
    assert.equal(collector.klineCache.has(`${symbol.tencentCode}:m60:320`), false);
    dailyClose = '10.1';
    minuteResponse = 'ready';
    await assert.rejects(collector.rebuildTargetKlines(symbol, { periods: ['m60', 'm30'] }), { status: 502 });
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), oldM60);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm30'), oldM30);
    const inWindow = slots.map((_, i) => minute(daily('2026-11-20', 9), i));
    store.upsertIntradayBars(symbol.secid, 'm60', inWindow);
    collector.klineCache.set('sh600000:day:qfq:260', { fetchedAt: Date.now(), bars: [{ date: '2020-01-01', close: 1 }] });
    const rebuilt = await collector.rebuildTargetKlines(symbol, { periods: ['m60'] });
    assert.equal(rebuilt.cacheEvicted, 1);
    assert.equal(rebuilt.clearedIntradayRows, inWindow.length);
    assert.equal(rebuilt.dailyQfqCount, 1);
    assert.equal(rebuilt.dailyRawCount, 1);
    assert.equal(rebuilt.intradayCounts.m60, 4);
    const after = store.listIntradayBars(symbol.secid, 'm60');
    assert.equal(after.length, oldM60.length + 4);
    assert.deepEqual(after.slice(0, -4), oldM60);
    assert.equal(after.at(-1).close, 10.1);
    assert.equal(after.at(-1).volume, inWindow.at(-1).volume);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm30'), oldM30);
  } finally {
    store.close();
  }
});

test('缺中间分钟柱的当天不会因为未覆盖日内极值被整天排除', () => {
  const dates = tradingDates(13);
  const rawDailyBars = dates.map((date, day) => daily(date, 10, 10, day === 1 ? 10.6 : 10));
  const intradayBars = dates.flatMap(date => slots.map((_, slot) => minute(daily(date, 10), slot)))
    .filter(bar => bar.ts !== `${dates[1]} 11:30`);
  const comparison = compareIntradayStrategies({ intradayBars, dailyBars: rawDailyBars, rawDailyBars, symbol });
  assert.deepEqual(comparison.mismatchDates, []);
  assert.equal(comparison.period.barCount, 16);
});

test('自动对账保留合法本地分钟柱，且拒绝与日 K 口径不符的上游覆盖', async () => {
  const dates = tradingDates(18);
  const original = dates.flatMap(date => slots.map((_, slot) => minute(daily(date, 10), slot)));
  const day = dates.map(date => [date, 10, 10, 10, 10, 100]);
  const store = new FinancialStore(':memory:');
  let divergent = false;
  try {
    store.upsertIntradayBars(symbol.secid, 'm60', original);
    const collector = new SandboxMarketCollector({
      async withResident(_sb, run) {
        return run({ context: { request: {
          async get(url) {
            let sh600000;
            if (url.includes('fqkline')) sh600000 = { day, qfqday: day };
            else if (url.includes('mkline')) {
              sh600000 = { m60: original.slice(-40).map((bar, i) => {
                const p = divergent ? 5 : 10;
                return [bar.ts.replace(/\D/g, ''), p, !divergent && i === 15 ? '' : p, p, p, bar.volume];
              }) };
            } else return { ok: () => false, status: () => 502 };
            return { ok: () => true, async json() { return { code: 0, data: { sh600000 } }; } };
          }
        } } });
      }
    }, store, { minutePricesEnabled: true, now: () => Date.parse(`${dates.at(-1)}T16:00:00+08:00`) });
    collector.fetchQuoteWithFallback = async () => ({ name: '对账标的' });
    const partial = await collector.collectIntradayBacktestHistory(symbol);
    assert.equal(partial.reconcileReport.upstreamUnavailable, true);
    assert.deepEqual(partial.intradayBars, original);
    collector.klineCache.delete('sh600000:m60:320');
    divergent = true;
    const rejected = await collector.collectIntradayBacktestHistory(symbol);
    assert.equal(rejected.reconcileReport.upstreamUnavailable, true);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), original);
  } finally {
    store.close();
  }
});

test('盘中缓存跨过分钟收盘边界时重新采集定稿价再写入归档', async () => {
  const date = '2026-11-27';
  const initial = Date.parse(`${date}T11:29:59+08:00`);
  const finalized = Date.parse(`${date}T11:31:00+08:00`);
  const store = new FinancialStore(':memory:');
  let requests = 0;
  let now = initial;
  try {
    const collector = new SandboxMarketCollector({
      async withResident(_sb, run) {
        return run({ context: { request: {
          async get(url) {
            if (url.includes('fqkline')) {
              const code = new URL(url).searchParams.get('param').split(',')[0];
              return { ok: () => true, json: async () => ({ code: 0, data: { [code]: { day: [['2026-11-26', 10, 10, 10, 10, 100]] } } }) };
            }
            if (!url.includes('mkline') || !url.includes('proxy.finance.qq.com')) return { ok: () => false, status: () => 502 };
            requests++;
            const close = now === initial ? 10.2 : 10.8;
            return { ok: () => true, async json() {
              return { code: 0, data: { sh600000: { m30: [
                ['202611261500', 10, 10, 10, 10, 100],
                ['202611271100', 10, 10, 10, 10, 100],
                ['202611271130', 10, close, close, 10, 100]
              ] } } };
            } };
          }
        } } });
      }
    }, store, { minutePricesEnabled: true, now: () => now });
    const scan = (price, quoteObservedAt) => collector.collectTargetBundle(symbol, {
      name: '行情测试', quoteDate: date, quoteObservedAt, price, prevClose: 10, open: 10, high: price, low: 10
    });
    const first = await scan(10, initial);
    assert.equal(store.listIntradayBars(symbol.secid, 'm30').filter(bar => bar.date === date).length, 1);
    assert.equal(first.min30Kline.at(-1).time, '11:00');
    now = finalized;
    await scan(10.8, finalized - 60_000);
    assert.equal(requests, 2);
    assert.equal(store.listIntradayBars(symbol.secid, 'm30').at(-1).close, 10.8);
  } finally {
    store.close();
  }
});

test('归档拒绝午休分钟柱和单根未核验的价格漂移', () => {
  const store = new FinancialStore(':memory:');
  try {
    const date = '2026-11-20';
    const original = minute(daily(date, 10), 0);
    store.upsertIntradayBars(symbol.secid, 'm60', [original]);
    const collector = new SandboxMarketCollector({}, store, { minutePricesEnabled: true });
    const incoming = { finalized: [transform(original, 0.5)], complete: true };
    const rejected = collector.archiveIntradaySnapshot(symbol.secid, 'm60', incoming, []);
    assert.deepEqual(rejected.reconcileReport.conflictTimes, [original.ts]);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60')[0].close, 10);
    collector.archiveIntradaySnapshot(symbol.secid, 'm60', incoming, [daily(date, 5)]);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60')[0].close, 5);

    const prices = [10, 10, 10, 10, 100];
    assert.equal(parseIntradayBarRow(['202611201230', ...prices], 'm60'), null);
    assert.ok(parseIntradayBarRow(['202611200945', ...prices], 'm15'));
    assert.ok(parseIntradayBarRow(['202611201330', ...prices], 'm30'));
    assert.ok(parseIntradayBarRow(['202611201400', ...prices], 'm60'));
    assert.equal(store.upsertIntradayBars(symbol.secid, 'm60', [{ ...original, ts: `${date} 12:30` }]), 0);
    store.db.prepare('INSERT INTO intraday_bars VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(symbol.secid, 'm60', `${date} 12:30`, date, ...prices);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60').map(bar => bar.time), ['10:30']);
  } finally {
    store.close();
  }
});

test('同日开盘相同时仍须用前收检查整个日 K 口径', () => {
  const dates = tradingDates(35);
  const quoteDate = dates.at(-1);
  const quote = { quoteDate, price: 5, open: 5, high: 5, low: 5, prevClose: 5 };
  const stale = dates.map(date => daily(date, date === quoteDate ? 5 : 10));
  assert.equal(alignLatestDailyBar(stale, quote, symbol).aligned, false);
  const fresh = alignLatestDailyBar(dates.map(date => daily(date, 5)), quote, symbol);
  assert.equal(fresh.aligned, true);
  const result = analyzeTarget({ watchItem: symbol, quote, dailyKline: fresh.bars, dailyKlineAligned: fresh.aligned });
  assert.equal(result.levels.ma20, 5);
});

test('北交所新旧信号和删除自选后的旧信号都按原市场复盘', async () => {
  const [base, next, end] = tradingDates(3);
  const store = new FinancialStore(':memory:');
  try {
    const targets = [
      ['0.920001', { market: 'BJ', code: '920001' }, 'bj920001'],
      ['0.920002', undefined, 'bj920002'],
      ['0.920003', undefined, 'bj920003'],
      ['0.000001', undefined, 'sz000001']
    ];
    for (const [targetKey, identity] of targets) {
      store.saveSignalHistory({
        targetKey, targetName: '市场测试', targetKind: 'stock', capturedAt: base + 'T15:00:00+08:00', price: 10,
        score: 75, action: 'buy', actionLabel: '买入', confidence: 80, dimensions: [], reasons: [], risks: [],
        levels: { quoteDate: base, symbol: identity }
      });
    }
    const legacy = store.saveWatchItem({
      code: '920002', market: 'BJ', secid: '0.920002', tencentCode: 'bj920002', name: '旧自选', kind: 'stock'
    });
    const requests = [];
    const collector = { async collectDailyKline(sym) {
      requests.push(sym.tencentCode);
      return [daily(base, 10), daily(next, 10.1)];
    } };
    await evaluateSignalScorecard(store, collector, { nowMs: Date.parse(end + 'T16:00:00+08:00') });
    store.deleteWatchItem(legacy.id);
    await evaluateSignalScorecard(store, collector, { nowMs: Date.parse(end + 'T16:00:00+08:00'), forceRecalc: true });
    assert.deepEqual([...new Set(requests)].sort(), targets.map(row => row[2]).sort());
    assert.equal(requests.filter(code => code === 'bj920002').length, 4);
    assert.ok(store.listEvaluatedSignals().every(signal => signal.evalRet1d === 1));
    assert.equal(store.listEvaluatedSignals().length, targets.length);
  } finally {
    store.close();
  }
});

test('实盘卖出当日观察，下一交易日可回接', () => {
  const dates = tradingDates(83);
  const today = dates.at(-1);
  const bars = dates.map((date, i) => {
    const close = +(19.38 + Math.sin(i * 1.5) * 0.08).toFixed(3);
    return daily(date, close, close, close + 0.12, close - 0.12);
  });
  bars[bars.length - 1] = daily(today, 19.28, 19.32, 19.35, 19.25);
  const watchItem = { ...symbol, positionStatus: 'sold_watch', lastSellPrice: 20, lastSellAt: today + 'T10:00:00+08:00',
    stopLossPrice: 19.9, targetSellPrice: 19.1 };
  const args = { dailyKline: bars, quote: { quoteDate: today, price: 19.28, high: 19.35, low: 19.25 } };
  assert.equal(analyzeTarget({ ...args, watchItem }).levels.reentryHint.type, 'waiting');
  const reentry = analyzeTarget({ ...args, watchItem: { ...watchItem, lastSellAt: dates.at(-2) + 'T10:00:00+08:00' } });
  assert.equal(reentry.levels.reentryHint.type, 'dip_reentry');
  assert.ok(['buy', 'strong_buy'].includes(reentry.action));
  assert.equal(analyzeTarget({ ...args, watchItem: { ...watchItem, lastSellAt: dates.at(-27) + 'T10:00:00+08:00' } }).levels.reentryHint.type, 'waiting');
});

test('T+1 标的空仓时不可提示日内做 T，已有底仓时保留机会', () => {
  const prior = '2026-11-26', date = '2026-11-27';
  const dailyKline = [daily(prior, 10, 10, 10.5, 9.5), daily(date, 10, 10, 10, 9)];
  const bundle = { dailyKline, capturedAt: date + 'T10:00:00+08:00',
    quote: { price: 10, quoteDate: date, prevClose: 10, open: 10, high: 10, low: 9 } };
  assert.equal(analyzeTarget({ ...bundle, watchItem: { ...symbol, positionStatus: 'flat' } }).shortTerm.t0Hint.action, 'wait');
  assert.equal(analyzeTarget({ ...bundle, watchItem: { ...symbol, positionStatus: 'holding',
    holdingShares: 100, costPrice: 10, positionOpenedAt: prior } }).shortTerm.t0Hint.action, 't_buy');
});

test('计划并发共用一次推送，失败后释放并可重试', async () => {
  const store = new FinancialStore(':memory:');
  const now = seedVerifiedSummary(store);
  let sent = 0;
  let fail = false;
  try {
    const scanner = new MarketScanner(store, {}, verifiedPlanCollector(store, now), {
      enabledChannels: () => ['smtp'],
      async sendSummary() {
        sent++;
        if (fail) throw new Error('暂时不可用');
        return { channels: ['smtp'] };
      }
    });
    scanner.scanNow = async () => ({ targets: [] });
    const a = store.savePlan({ label: '午盘', cronExpression: '0 12 * * 1-5' });
    const b = store.savePlan({ label: '收盘', cronExpression: '0 15 * * 1-5' });
    const [one, same] = await Promise.all([scanner.runCronPlan(a), scanner.runCronPlan(a)]);
    assert.deepEqual(one, same);
    assert.equal(sent, 1);
    fail = true;
    assert.equal((await scanner.runCronPlan(a)).lastStatus, 'failed');
    fail = false;
    const retry = await Promise.all([scanner.runCronPlan(a), scanner.runCronPlan(b)]);
    assert.ok(retry.every(plan => plan.lastStatus === 'succeeded'));
    assert.equal(sent, 4);
  } finally {
    store.close();
  }
});

test('定时计划保留雷达和复盘失败，有无推送通道都报告部分完成', async () => {
  const store = new FinancialStore(':memory:');
  const now = seedVerifiedSummary(store);
  let channels = ['smtp'];
  const scanner = new MarketScanner(store, {}, {
    now: () => now,
    async collectDailyView() { throw new Error('ETF 行情不可用'); },
    async collectBenchmarkHistory() { throw new Error('基准行情不可用'); }
  }, {
    enabledChannels: () => channels,
    async sendSummary(market, signals, label, radar) {
      assert.ok(market);
      assert.equal(radar, null);
      return { channels };
    }
  });
  try {
    const item = store.listWatchlist()[0];
    store.saveSignalHistory({ targetKey: item.secid, targetName: item.name, targetKind: item.kind,
      action: 'buy', actionLabel: '买入', confidence: 80, score: 80, price: 10,
      capturedAt: '2025-02-20T06:00:00.000Z', dimensions: [], reasons: [], risks: [], levels: { quoteDate: '2025-02-20' } });
    scanner.scanNow = async () => ({ targets: [], errors: [{ target: '自选标的', error: '报价不可用' }] });
    const plan = store.savePlan({ label: '收盘汇总', cronExpression: '10 15 * * 1-5' });
    const first = await scanner.runCronPlan(plan, now);
    assert.equal(first.lastStatus, 'partial');
    assert.match(first.lastMessage, /已推送至 smtp.*扫盘.*轮动雷达未完成.*复盘未完成.*基准行情不可用/);
    channels = [];
    const second = await scanner.runCronPlan(first, now);
    assert.equal(second.lastStatus, 'partial');
    assert.match(second.lastMessage, /未启用任何推送通道.*轮动雷达未完成.*复盘未完成/);
  } finally {
    await scanner.stop();
    store.close();
  }
});

test('定时计划仍发送已核验的部分雷达结果，并记录有效数量', async () => {
  const store = new FinancialStore(':memory:');
  const now = seedVerifiedSummary(store);
  let channels = ['smtp'];
  const scanner = new MarketScanner(store, {}, verifiedPlanCollector(store, now, 'sh510300'), {
    enabledChannels: () => channels,
    async sendSummary(_market, _signals, _label, radar) {
      assert.equal(radar.rankedCount, 1);
      assert.equal(radar.poolSize, 18);
      return { channels };
    }
  });
  try {
    scanner.scanNow = async () => ({ targets: [], errors: [] });
    const plan = store.savePlan({ label: '收盘汇总', cronExpression: '10 15 * * 1-5' });
    const pushed = await scanner.runCronPlan(plan, now);
    assert.equal(pushed.lastStatus, 'partial');
    assert.match(pushed.lastMessage, /已推送至 smtp.*轮动雷达仅核验 1\/18 只 ETF/);
    channels = [];
    const collected = await scanner.runCronPlan(pushed, now);
    assert.equal(collected.lastStatus, 'partial');
    assert.match(collected.lastMessage, /未启用任何推送通道.*轮动雷达仅核验 1\/18 只 ETF/);
  } finally {
    await scanner.stop();
    store.close();
  }
});

test('分钟归档只删除已核验日期，读取和统计排除同一批旧坏数据', async () => {
  const store = new FinancialStore(':memory:');
  try {
    const raw = tradingDates(3).map(date => daily(date, 10));
    const rows = dailyBars => dailyBars.flatMap(bar => slots.map((_, i) => minute(bar, i)));
    const partial = [raw[0], raw[2]];
    const finalized = rows(partial);
    const snapshot = { bars: finalized, finalized, complete: true };
    const dailyRows = partial.map(bar => [bar.date, bar.open, bar.close, bar.high, bar.low, bar.volume]);
    const minuteRows = rows(raw).map(bar => [bar.ts.replace(/[- :]/g, ''), bar.open, bar.close, bar.high, bar.low, bar.volume]);
    const context = { request: { async get(url) {
      const node = url.includes('mkline') ? { m60: minuteRows } : { day: dailyRows, qfqday: dailyRows };
      return { ok: () => true, async json() { return { code: 0, data: { [symbol.tencentCode]: node } }; } };
    } } };
    const collector = new SandboxMarketCollector({ withResident: (_, fn) => fn({ context }) }, store,
      { minutePricesEnabled: true, now: () => Date.parse(`${raw.at(-1).date}T16:00:00+08:00`) });
    store.upsertIntradayBars(symbol.secid, 'm60', rows(raw));
    const rebuilt = await collector.rebuildTargetKlines(symbol, { periods: ['m60'] });
    assert.equal(rebuilt.clearedIntradayRows, 8);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), rows(raw));
    const reconciled = collector.archiveIntradaySnapshot(symbol.secid, 'm60', snapshot, partial);
    assert.equal(reconciled.reconcileReport.deletedGhosts, 0);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), rows(raw));
    const insert = store.db.prepare('INSERT INTO intraday_bars VALUES (?,?,?,?,?,?,?,?,?)');
    insert.run(symbol.secid, 'm60', '2026-04-18 12:30', '2026-04-18', 10, 10, 10, 10, 100);
    insert.run(symbol.secid, 'm60', '2026-02-30 15:00', '2026-02-30', 10, 10, 10, 10, 100);
    assert.deepEqual(store.intradayArchiveStats(symbol.secid, 'm60'), {
      count: 12, firstDate: raw[0].date, lastDate: raw[2].date, tradingDays: 3
    });
  } finally {
    store.close();
  }
});

test('分钟回测在缺少除权日的前复权配对时切段', () => {
  const dates = tradingDates(41);
  const rawDailyBars = dates.map((date, i) => daily(date, i < 13 ? 10 : 5));
  const intradayBars = rawDailyBars.flatMap(bar => slots.map((_, i) => minute(bar, i)));
  const dailyBars = dates.filter((_, i) => i !== 13).map(date => daily(date, 5));
  const result = compareIntradayStrategies({ intradayBars, rawDailyBars, dailyBars, symbol });
  assert.equal(result.results[0].benchmarkReturnPct, 0);
  assert.match(result.results[0].gapNotice, new RegExp(dates[13]));
});

test('基准不可用时 Scorecard 不用 T+2 补位，已有错评退出有效样本', async () => {
  const [base, next, later] = ['2026-11-20', '2026-11-23', '2026-11-24'];
  const data = [daily(base, 10), daily(next, 10.1), daily(later, 11)];
  const missing = [data[0], data[2]];
  const pending = await scorecardResult(missing, missing, 10, 10, base);
  assert.equal(pending.evalRet1d, null);
  assert.equal(pending.evaluationEvidence.evalRet1d.pending, true);
  const restored = await scorecardResult(data, data, 10, null, base, data);
  assert.equal(restored.evalRet1d, 1);
  assert.deepEqual(restored.evaluationEvidence.evalRet1d, { baseDate: base, endDate: next });
});

test('汇总任务完成后保留运行中编辑的新计划时间', async () => {
  const store = new FinancialStore(':memory:');
  const now = seedVerifiedSummary(store);
  const pending = Promise.withResolvers();
  const sending = Promise.withResolvers();
  try {
    const scanner = new MarketScanner(store, {}, verifiedPlanCollector(store, now), {
      enabledChannels: () => ['smtp'],
      async sendSummary() {
        sending.resolve();
        await pending.promise;
        return { channels: ['smtp'] };
      }
    });
    scanner.scanNow = async () => ({ targets: [] });
    const initial = store.savePlan({ label: '汇总', cronExpression: '0 12 * * 1-5' });
    const executing = scanner.runCronPlan(initial);
    await sending.promise;
    const edited = store.savePlan({ id: initial.id, label: initial.label, cronExpression: '0 15 * * 1-5' });
    pending.resolve();
    const result = await executing;
    assert.equal(result.nextAt, edited.nextAt);
    assert.equal(result.cronExpression, edited.cronExpression);
    assert.equal(result.lastStatus, 'succeeded');
  } finally {
    pending.resolve();
    store.close();
  }
});

test('日 K 的价格区间无法证明单根中间分钟柱可覆盖原值', () => {
  const store = new FinancialStore(':memory:');
  try {
    const date = '2026-11-20';
    const original = minute(daily(date, 10), 2);
    const disputed = minute(daily(date, 5), 2);
    const dailyBar = daily(date, 10, 10, 10, 5);
    store.upsertIntradayBars(symbol.secid, 'm60', [original]);
    const collector = new SandboxMarketCollector({}, store, { minutePricesEnabled: true });
    const report = collector.archiveIntradaySnapshot(symbol.secid, 'm60', { finalized: [disputed], complete: true }, [dailyBar]);
    assert.deepEqual(report.reconcileReport.conflictTimes, [original.ts]);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60')[0].close, 10);
    const smallChange = { ...minute(daily(date, 9.9), 2), volume: 30 };
    collector.archiveIntradaySnapshot(symbol.secid, 'm60', { finalized: [smallChange], complete: true }, [dailyBar]);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60')[0].close, 10);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60')[0].volume, original.volume);
    const confirmed = slots.map((_, i) => i === 2 ? disputed : minute(daily(date, 10), i));
    collector.archiveIntradaySnapshot(symbol.secid, 'm60', { finalized: confirmed, complete: true }, [dailyBar]);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60')[2].close, 5);
  } finally {
    store.close();
  }
});

test('旧行情或较早发起的同时间行情不能回写持仓和最新信号', async () => {
  const store = new FinancialStore(':memory:');
  try {
    const item = store.saveWatchItem({ ...symbol, market: 'SH', name: '顺序', positionStatus: 'holding', costPrice: 10,
      positionOpenedAt: '2026-11-24' });
    const historyLevels = testHistoryLevels(store, item.tencentCode, Date.parse('2026-11-26T14:00:00+08:00'));
    const requests = [];
    const scanner = new MarketScanner(store, {}, {
      now: () => Date.parse('2026-11-26T14:00:00+08:00'),
      collectTargetBundle() {
        const request = Promise.withResolvers();
        requests.push(request);
        return request.promise;
      }
    }, { enabledChannels: () => [] });
    const bundle = (date, price) => ({
      capturedAt: new Date().toISOString(), ...historyLevels,
      quote: { quoteDate: date, quoteObservedAt: Date.parse(date + 'T14:00:00+08:00'), price }, dailyKline: [], min30Kline: []
    });
    for (const olderDate of ['2026-11-25', '2026-11-26']) {
      const outOfOrder = scanner.scanSingleTarget(item.id);
      const accepted = scanner.scanSingleTarget(item.id);
      const older = requests.shift();
      requests.shift().resolve(bundle('2026-11-26', 25));
      await accepted;
      older.resolve(bundle(olderDate, 35));
      assert.equal((await outOfOrder).price, 25);
    }
    assert.equal(store.watchItem(item.id).peakPrice, 25);
    assert.equal(store.getLatestSnapshot(symbol.secid).levels.quoteDate, '2026-11-26');
  } finally {
    store.close();
  }
});

test('跨日断层依据独立交易日，收盘后仍剔除未来柱', () => {
  const [day1, day2, day3] = ['2026-11-23', '2026-11-24', '2026-11-25'];
  const a = daily(day1, 10), b = daily(day2, 10), c = daily(day3, 10);
  const prior = minute(a, 3), current = minute(c, 0);
  assert.equal(isIntradayBarGap(prior, current, 'm60', buildDailyCalendar([a, c])), true);
  assert.equal(isIntradayBarGap(prior, current, 'm60', buildDailyCalendar([a, c], [], [a, b, c])), true);
  assert.equal(isIntradayBarGap(prior, current, 'm60', buildDailyCalendar([a, c], [], [a, c])), true);
  assert.equal(isIntradayBarGap(prior, current, 'm60', buildDailyCalendar([a, c], [], [a, c], [day2])), false);
  assert.deepEqual(filterCompletedIntradayBars([prior, current], Date.parse(day1 + 'T16:00:00+08:00')), [prior]);
});

test('墙钟回拨后的新扫描只按上游时间和同会话顺序比较', () => {
  const store = new FinancialStore(':memory:');
  try {
    const date = '2026-11-30';
    const last = { levels: { quoteDate: date, quoteObservedAt: 100, scanStartedAt: 300, scanSession: 'before-restart' } };
    const current = { levels: { ...last.levels, scanStartedAt: 200 } };
    assert.equal(store.acceptsSignalObservation(current, last), false);
    current.levels.scanSession = 'after-restart';
    assert.equal(store.acceptsSignalObservation(current, last), true);
    current.levels.quoteObservedAt = 99;
    assert.equal(store.acceptsSignalObservation(current, last), false);
  } finally {
    store.close();
  }
});

test('逐条推送的在途扫描结束后，定时简报另行执行静默扫描', async () => {
  const store = new FinancialStore(':memory:');
  const scanner = new MarketScanner(store, {}, {}, {});
  const finished = Promise.withResolvers();
  const calls = [];
  scanner._executeScan = async ({ suppressPerSignalAlert }) => {
    calls.push(suppressPerSignalAlert);
    if (!suppressPerSignalAlert) await finished.promise;
    return suppressPerSignalAlert;
  };
  try {
    const ordinary = scanner.scanNow();
    const summary = scanner.scanNow({ trigger: 'cron:plan', suppressPerSignalAlert: true });
    assert.deepEqual(calls, [false]);
    finished.resolve();
    assert.equal(await ordinary, false);
    assert.equal(await summary, true);
    assert.deepEqual(calls, [false, true]);
  } finally {
    finished.resolve();
    await scanner.stop();
    store.close();
  }
});

test('退出等待汇总和单标任务，并阻止新任务进入', async () => {
  const store = new FinancialStore(':memory:');
  const now = seedVerifiedSummary(store);
  const sending = Promise.withResolvers(), sent = Promise.withResolvers(), market = Promise.withResolvers();
  try {
    const item = store.saveWatchItem({ ...symbol, market: 'SH', name: '退出测试' });
    const plan = store.savePlan({ label: '汇总', cronExpression: '0 12 * * 1-5' });
    const scanner = new MarketScanner(store, {}, { now: () => now, collectTargetBundle: () => market.promise }, {
      enabledChannels: () => ['smtp'],
      async sendSummary() { sending.resolve(); await sent.promise; return { channels: ['smtp'] }; }
    });
    scanner.scanNow = async () => ({ targets: [] });
    const work = scanner.runCronPlan(plan);
    const single = scanner.scanSingleTarget(item.id);
    await sending.promise;
    let stopped = false;
    const stop = scanner.stop().then(() => { stopped = true; });
    await assert.rejects(scanner.scanSingleTarget(item.id), /正在退出/);
    assert.equal(stopped, false);
    sent.resolve();
    await work;
    assert.equal(stopped, false);
    market.resolve({ capturedAt: new Date(now).toISOString(), ...testHistoryLevels(store, item.tencentCode, now),
      quote: { price: 10, quoteDate: '2025-03-03', quoteObservedAt: now }, dailyKline: [], min30Kline: [] });
    await Promise.all([single, stop]);
  } finally {
    store.close();
  }
});

test('采集中的换仓隔离旧报价，无日期回退不能覆盖已确认快照', async () => {
  const store = new FinancialStore(':memory:');
  try {
    const item = store.saveWatchItem({ ...symbol, market: 'SH', name: '换仓核验', positionStatus: 'flat' });
    const pending = Promise.withResolvers();
    let bundle = pending.promise;
    const scanner = new MarketScanner(store, {}, { now: () => Date.parse('2025-01-03T14:00:00+08:00'), collectTargetBundle: () => bundle }, { enabledChannels: () => [] });
    const scan = scanner.scanSingleTarget(item.id);
    store.updateWatchPosition(item.id, { positionStatus: 'holding', positionOpenedAt: '2025-01-03', costPrice: 10 });
    const historyLevels = testHistoryLevels(store, item.tencentCode, Date.parse('2025-01-03T14:00:00+08:00'));
    const quoteBundle = (date, price) => ({ capturedAt: new Date().toISOString(), ...historyLevels,
      quote: { quoteDate: date, price, quoteObservedAt: date ? Date.parse(date + 'T14:00:00+08:00') : null }, dailyKline: [], min30Kline: [] });
    pending.resolve(quoteBundle('2025-01-02', 15));
    await assert.rejects(scan, /状态已变更/);
    assert.equal(store.watchItem(item.id).peakPrice, 10);

    bundle = Promise.resolve(quoteBundle('2025-01-03', 11));
    const saved = await scanner.scanSingleTarget(item.id);
    bundle = Promise.resolve(quoteBundle('', 15));
    assert.equal((await scanner.scanSingleTarget(item.id)).id, saved.id);
    assert.equal(store.watchItem(item.id).peakPrice, 11);
  } finally { store.close(); }
});

test('网络分钟刷新失败后，正常采集入口可读取并回测已核验的本地窗口', async () => {
  const store = new FinancialStore(':memory:');
  try {
    const days = tradingDates(80).map(date => daily(date, 10));
    const collector = new SandboxMarketCollector({ withResident: (_, run) => run({ context: {} }) }, store,
      { minutePricesEnabled: true, now: () => Date.parse(`${days.at(-1).date}T16:00:00+08:00`) });
    const archive = days.slice(-20).flatMap(bar => slots.map((_, i) => minute(bar, i)));
    store.upsertIntradayBars(symbol.secid, 'm60', archive);
    collector.history.sources = [
      { id: 'primary', bars: async (_, symbol) => symbol.kind === 'index' ? days.slice(0, -1) : days },
      { id: 'backup', bars: async (_, symbol) => symbol.kind === 'index' ? days : [] }
    ];
    Object.assign(collector, { fetchQuoteWithFallback: async () => ({ name: '归档标的' }),
      fetchIntradaySnapshotCached: async () => { throw new Error('离线'); } });
    const history = await collector.collectIntradayBacktestHistory(symbol, 'm60');
    assert.equal(history.fetchedCount, 0);
    assert.equal(history.intradayBars.length, 80);
    assert.equal(history.marketDailyBars.at(-1).date, days.at(-1).date);
    assert.equal(store.readMarketHistory('sh000001').sources[0], 'backup');
    assert.match(compareIntradayStrategies({ ...history, timeframe: 'm60' }).diagnosis, /使用本地至/);
  } finally { store.close(); }
});

test('AI 复核完成前卖出或修改策略，旧自动提醒失效', async () => {
  const store = new FinancialStore(':memory:');
  try {
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable',
      llm: { enabled: true, triggerOnAlert: true }, push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    const item = store.saveWatchItem({ ...symbol, market: 'SH', name: '推送复核', positionStatus: 'holding',
      costPrice: 10, stopLossPrice: 9.5, positionOpenedAt: '2025-01-03' });
    const sends = [];
    for (const edit of [
      () => store.setWatchPreferredStrategy(item.id, 'rsrs'),
      () => store.updateWatchPosition(item.id, { positionStatus: 'sold_watch', lastSellPrice: 9 })
    ]) {
      const reviewStarted = Promise.withResolvers();
      const release = Promise.withResolvers();
      const instant = Date.parse('2025-01-06T14:00:00+08:00');
      const scanner = new MarketScanner(store, {}, { now: () => instant, collectTargetBundle: async () => ({
        ...testHistoryLevels(store, item.tencentCode, instant),
        capturedAt: new Date(instant).toISOString(), quote: { quoteDate: '2025-01-06', quoteObservedAt: instant, price: 9 }, dailyKline: [], min30Kline: []
      }) }, { async sendSignal(signal) { sends.push(signal.action); return { sent: true }; } }, {
        llmReviewer() { reviewStarted.resolve(); return release.promise; }
      });
      const scan = scanner.scanSingleTarget(item.id);
      await Promise.race([reviewStarted.promise, scan.then(() => assert.fail('扫描未进入 AI 复核'))]);
      edit();
      release.resolve({ verdict: '赞同卖出' });
      const signal = await scan;
      assert.equal(signal.action, 'strong_sell');
      assert.equal(signal.emailed, false);
    }
    assert.deepEqual(sends, []);
  } finally { store.close(); }
});

test('日线输入缺失时分钟策略不参与排名，样本外决策点也不能用于选优', () => {
  const dates = tradingDates(80);
  const days = dates.map(date => daily(date, 10));
  const intradayBars = days.slice(-20).flatMap(bar => slots.map((_, i) => minute(bar, i)));
  const result = compareIntradayStrategies({ intradayBars, dailyBars: days, marketDailyBars: days,
    historyEvidence: { marketDailyBars: days }, rawDailyBars: [], requireDailyBasis: true, symbol });
  assert.equal(result.bestStrategyId, null);
  assert.equal(result.historyCoverage.usableSignalBars, 0);
  assert.equal(result.historyCoverage.canRank, false);
  assert.match(result.diagnosis, /不复权日K缺失/);
  const oosOnly = decisionCoverage(days, (_, i) => i > 60);
  assert.equal(oosOnly.usableSignalDays, 19);
  assert.equal(oosOnly.inSampleSignalBars, 0);
  assert.equal(oosOnly.canRank, false);
});

test('平盘日的价格证据不能覆盖分钟成交量，新柱仍按行情入档', () => {
  const store = new FinancialStore(':memory:');
  try {
    const quote = daily('2025-01-06', 10);
    const old = { ...minute(quote, 2), volume: 100 };
    const newBar = { ...minute(quote, 3), volume: 200 };
    store.upsertIntradayBars(symbol.secid, 'm60', [old]);
    const collector = new SandboxMarketCollector({}, store, { minutePricesEnabled: true });
    const result = collector.archiveIntradaySnapshot(symbol.secid, 'm60', {
      finalized: [{ ...old, volume: 1 }, newBar], complete: true
    }, [quote]);
    assert.deepEqual(result.reconcileReport.volumeConflictTimes, [old.ts]);
    assert.equal(result.reconcileReport.updatedCount, 0);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60').map(bar => bar.volume), [100, 200]);
  } finally { store.close(); }
});

test('复盘撤销按各期限已保存的基准日和期末日判断', () => {
  const store = new FinancialStore(':memory:');
  try {
    const signal = store.saveSignalHistory({ targetKey: symbol.secid, targetName: '盘前复盘', targetKind: 'stock',
      capturedAt: '2025-01-06T08:00:00+08:00', price: 10, score: 80, action: 'buy', actionLabel: '买入',
      confidence: 80, dimensions: [], reasons: [], risks: [], levels: {} });
    store.updateSignalEvaluation(signal.id, { evalRet1d: -20, evalRet3d: -15, evaluationEvidence: {
      evalRet1d: { baseDate: '2025-01-03', endDate: '2025-01-06' },
      evalRet3d: { baseDate: '2025-01-03', endDate: '2025-01-08' }
    } });
    store.invalidateSignalEvaluation(symbol.secid, '2025-01-07');
    assert.equal(store.getSignal(signal.id).evalRet1d, -20);
    assert.equal(store.getSignal(signal.id).evalRet3d, null);
    store.invalidateSignalEvaluation(symbol.secid, '2025-01-06');
    assert.equal(store.getSignal(signal.id).evalRet1d, null);
    assert.equal(store.getSignal(signal.id).evaluationEvidence.evalRet1d.pending, true);
  } finally { store.close(); }
});

test('大盘量价闸门阻止空头态买入、支持量价共振与时间止损，且绝不泄露未来大盘行情', () => {
  const dates = tradingDates(110);
  const makeBar = (date, close, volume = 1000, { open = close * 0.995, high = close * 1.01, low = close * 0.99 } = {}) => ({
    date, open: +open.toFixed(3), close: +close.toFixed(3), high: +high.toFixed(3), low: +low.toFixed(3), volume
  });

  // 1) 构造上行放量大盘 vs 下行空头大盘
  const bullMarket = dates.map((d, i) => makeBar(d, 3000 + i * 6, i >= 80 ? 1500 : 1000));
  const bearMarket = dates.map((d, i) => makeBar(d, i < 50 ? 3300 : 3300 - (i - 50) * 14, i >= 80 ? 1800 : 1000, {
    open: (i < 50 ? 3300 : 3300 - (i - 50) * 14) * 1.015,
    high: (i < 50 ? 3300 : 3300 - (i - 50) * 14) * 1.02,
    low: (i < 50 ? 3300 : 3300 - (i - 50) * 14) * 0.995
  }));

  // 构造一只在第 90 日放量突破的个股
  const stock = dates.map((d, i) => {
    if (i < 89) return makeBar(d, 10 + (i % 5) * 0.05 + i * 0.015, 1000);
    if (i === 89) return makeBar(d, 12.1, 2200, { open: 11.55, high: 12.15, low: 11.5 });
    return makeBar(d, 12.1 + (i - 89) * 0.08, 1300);
  });

  const sub90 = stock.slice(0, 90);
  const bullFactors = prepareDailyStrategyFactors(sub90, bullMarket.slice(0, 90));
  const bearFactors = prepareDailyStrategyFactors(sub90, bearMarket.slice(0, 90));
  assert.equal(bullFactors.marketGate.state, 'bull_expand');
  assert.equal(bearFactors.marketGate.state, 'bear_weak');
  assert.equal(bullFactors.vp.volReady, true);
  assert.ok(bullFactors.vp.volRatio20 >= 1.8);

  const bullSignal = evaluateStrategySignal('market_vp_trend', bullFactors.subBars, bullFactors.subCloses, false, bullFactors.rsrs, 0, { preparedFactors: bullFactors });
  const bearSignal = evaluateStrategySignal('market_vp_trend', bearFactors.subBars, bearFactors.subCloses, false, bearFactors.rsrs, 0, { preparedFactors: bearFactors });
  assert.equal(bullSignal.action, 'buy');
  assert.equal(bullSignal.positionScale, 1);
  assert.equal(bearSignal.action, 'hold');
  for (const market of [[], bullMarket.slice(0, 89), bullMarket.map(bar => ({ ...bar, volume: null }))]) {
    const factors = prepareDailyStrategyFactors(sub90, market);
    assert.equal(factors.marketGate.available, false);
    assert.equal(evaluateStrategySignal('market_vp_trend', factors.subBars, factors.subCloses, false, factors.rsrs, 0, {
      preparedFactors: factors
    }).action, 'hold');
  }
  const oversold = dates.slice(0, 85).map((d, i) => {
    const close = i < 79 ? 10 : 10 - 0.05 * (i - 78);
    return makeBar(d, close, i === 84 ? 650 : 1000, { high: close + 0.02, low: close - 0.05 });
  });
  for (const [market, expected] of [[[], 'hold'], [bullMarket, 'buy']]) {
    const factors = prepareDailyStrategyFactors(oversold, market);
    assert.equal(evaluateStrategySignal('vp_mean_reversion', factors.subBars, factors.subCloses, false, factors.rsrs, 0, {
      preparedFactors: factors
    }).action, expected);
  }
  const comparison = compareAllStrategies({ bars: stock, symbol });
  for (const id of ['market_vp_trend', 'vp_mean_reversion']) {
    const result = comparison.results.find(result => result.strategyId === id);
    assert.ok(result.comparisonUnavailableReason);
    assert.ok(result.inSampleUnavailableReason);
    assert.notEqual(comparison.bestStrategyId, id);
  }

  const complete = compareAllStrategies({ bars: stock, symbol, historyEvidence: { marketDailyBars: bullMarket } });
  const splitDate = complete.results[0].inSampleEnd;
  const outOfSampleGap = bullMarket.map(bar => bar.date >= splitDate ? { ...bar, volume: null } : bar);
  const degraded = compareAllStrategies({ bars: stock, symbol, historyEvidence: { marketDailyBars: outOfSampleGap } });
  assert.equal(degraded.bestStrategyId, complete.bestStrategyId);
  const rankingInputs = report => report.results.map(r => [r.strategyId, r.inSampleUnavailableReason, r.isSharpe, r.isExcessReturnPct, r.isMaxDrawdownPct]);
  assert.deepEqual(rankingInputs(degraded), rankingInputs(complete));
  assert.ok(degraded.results.find(r => r.strategyId === 'market_vp_trend').comparisonUnavailableReason);

  // 2) 零前视校验：向大盘追加未来暴跌日（date > signalDate），当日状态与决策必须完全一致
  const bullWithFutureCrash = [
    ...bullMarket.slice(0, 90),
    makeBar(dates[90], 2500, 5000, { open: 3400, high: 3400, low: 2500 })
  ];
  const regimeBefore = calcMarketVolumePriceRegime(bullMarket.slice(0, 90), sub90);
  const regimeWithFuture = calcMarketVolumePriceRegime(bullWithFutureCrash, sub90);
  assert.deepEqual(regimeWithFuture, regimeBefore);

  // 3) vp_mean_reversion 时间止损：持有满 7 日且未脱离成本区自动退出
  const flatBars = dates.slice(0, 80).map(d => makeBar(d, 10, 1000));
  const flatFactors = prepareDailyStrategyFactors(flatBars, bullMarket.slice(0, 80));
  const timeStop = evaluateStrategySignal('vp_mean_reversion', flatFactors.subBars, flatFactors.subCloses, true, flatFactors.rsrs, 7, {
    preparedFactors: flatFactors, unrealized: 0.004
  });
  assert.equal(timeStop.action, 'sell');
  assert.match(timeStop.reason, /时间止损/);
  const noVolume = flatBars.with(-1, { ...flatBars.at(-1), volume: null });
  const noVolumeFactors = prepareDailyStrategyFactors(noVolume, []);
  const noVolumeStop = evaluateStrategySignal('vp_mean_reversion', noVolume, noVolumeFactors.subCloses, true,
    noVolumeFactors.rsrs, 7, { preparedFactors: noVolumeFactors, unrealized: 0.004 });
  assert.equal(noVolumeStop.action, 'sell');
  assert.match(noVolumeStop.reason, /时间止损/);

  // 4) 实盘 analyzeTarget 绑定 market_vp_trend 同步读取 marketOverview.shKline
  const watchItem = { ...symbol, name: '量价共振', preferredStrategy: 'market_vp_trend', positionStatus: 'flat' };
  const last = sub90.at(-1);
  const bundle = {
    capturedAt: `${last.date}T15:00:00+08:00`, watchItem,
    quote: { price: last.close, prevClose: sub90.at(-2).close, pctChange: 4.5, quoteDate: last.date, quoteObservedAt: Date.parse(`${last.date}T15:00:00+08:00`) },
    dailyKline: sub90, strategyDailyKline: sub90, volumePriceDailyKline: sub90,
    marketHistoryLastDate: last.date, dailyKlineAligned: true
  };
  const liveBull = analyzeTarget(bundle, { score: 72, pctChange: 0.8 }, {}, { finalizedDailyBars: bullMarket.slice(0, 90) });
  const liveBear = analyzeTarget(bundle, { score: 45, pctChange: -1.8 }, {}, { finalizedDailyBars: bearMarket.slice(0, 90) });
  assert.equal(liveBull.action, 'buy');
  assert.equal(liveBear.action, 'hold');
  const intraday = analyzeTarget({ ...bundle, volumePriceDailyKline: [], marketHistoryLastDate: sub90.at(-2).date },
    { score: 72, pctChange: 0.8 }, {}, { shKline: bullMarket.slice(0, 90) });
  assert.equal(intraday.action, 'hold');
  assert.ok(intraday.risks.some(risk => risk.includes('等待当日定稿')));
});

test('已核验的现金分红与送转除权复原连续回测，保持零前视与财富守恒，未标注断点仍硬切段', () => {
  const dates = tradingDates(150);
  const exDivIdx = 90;
  const exSplitIdx = 120;
  const dividend = 0.5;
  const splitRatio = 2;

  // 构造真实价格轨迹：0..89 恒定 10.00；第 90 日纯现金分红 0.50 -> 9.50；第 120 日 10送10 -> 4.75
  const raw = dates.map((date, i) => {
    const close = i < exDivIdx ? 10 : i < exSplitIdx ? 9.5 : 4.75;
    return { date, open: close, high: close * 1.09, low: close * 0.91, close, volume: 10000 };
  });
  const adjusted = dates.map((date, i) => {
    const bar = { ...raw[i] };
    if (i < exDivIdx) {
      for (const k of ['open', 'high', 'low', 'close']) bar[k] = +((bar[k] - dividend) / splitRatio).toFixed(4);
    } else if (i < exSplitIdx) {
      for (const k of ['open', 'high', 'low', 'close']) bar[k] = +(bar[k] / splitRatio).toFixed(4);
    }
    if (i === exDivIdx) Object.assign(bar, { exRightPreviousDate: dates[exDivIdx - 1], exRightDistribution: '10派5元' });
    if (i === exSplitIdx) Object.assign(bar, { exRightPreviousDate: dates[exSplitIdx - 1], exRightDistribution: '10送10股' });
    return bar;
  });

  // 1) 未开启 allowCorporateActions 时保持原有切段行为；开启后识别现金分红与拆股且不断链
  const strictReplay = prepareDailyReplay({ rawBars: raw, adjustedBars: adjusted, marketDailyBars: raw, kind: 'stock' });
  assert.equal(strictReplay.basisBreaks.has(dates[exDivIdx]), true);
  assert.equal(strictReplay.days.get(dates[exDivIdx]).unexplained, true);

  const corpReplay = prepareDailyReplay({ rawBars: raw, adjustedBars: adjusted, marketDailyBars: raw, kind: 'stock', allowCorporateActions: true });
  assert.equal(corpReplay.corporateActions.get(dates[exDivIdx])?.type, 'cash_dividend');
  assert.equal(corpReplay.corporateActions.get(dates[exDivIdx])?.dividend, 0.5);
  assert.equal(corpReplay.corporateActions.get(dates[exSplitIdx])?.type, 'split');
  assert.equal(corpReplay.corporateActions.get(dates[exSplitIdx])?.splitRatio, 2);
  assert.equal(corpReplay.days.get(dates.at(-1)).start, 0);

  // 未标注 exRightPreviousDate 的价格跳变绝不被当作除权放行
  const unmarked = adjusted.map(({ exRightPreviousDate, ...rest }) => rest);
  const unmarkedReplay = prepareDailyReplay({ rawBars: raw, adjustedBars: unmarked, marketDailyBars: raw, kind: 'stock', allowCorporateActions: true });
  assert.equal(unmarkedReplay.corporateActions.size, 0);
  assert.equal(unmarkedReplay.days.get(dates[exDivIdx]).unexplained, true);

  // 2) 全收益买入持有基准跨分红与拆股财富守恒（总收益 = 0%）
  const nav = buyAndHoldSeries(raw.slice(60), corpReplay.corporateActions);
  assert.ok(Math.abs(nav.at(-1) - 1) < 1e-6);

  // 3) 时点前复权窗口严格零前视：截至第 89 日不受第 90 日/第 120 日未来除权影响
  const winBeforeDiv = pointInTimeAdjustedWindow(raw, exDivIdx - 1, corpReplay.corporateActions, 120);
  assert.equal(winBeforeDiv.at(-1).close, 10);
  assert.equal(winBeforeDiv[0].close, 10);
  const winAfterDiv = pointInTimeAdjustedWindow(raw, exDivIdx, corpReplay.corporateActions, 120);
  assert.equal(winAfterDiv.at(-1).close, 9.5);
  assert.equal(winAfterDiv.at(-2).close, 9.5);
  const winAfterSplit = pointInTimeAdjustedWindow(raw, exSplitIdx, corpReplay.corporateActions, 120);
  assert.equal(winAfterSplit.at(-2).volume, 20_000);
  assert.equal(winAfterSplit.at(-1).volume, 10_000);
  assert.equal(raw[exSplitIdx - 1].volume, 10_000);

  // 4) 完整 150 日回测不断链，覆盖至最后一天且包含除权复原说明
  const bt = compareAllStrategies({ bars: adjusted, rawBars: raw, historyEvidence: { marketDailyBars: raw }, symbol });
  assert.equal(bt.historyCoverage.selectedBars, 150);
  assert.equal(bt.period.endDate, dates.at(-1));
  assert.equal(bt.results[0].benchmarkReturnPct, 0);
  assert.match(bt.sizingNote, /已按权益明细复原 2 次分红\/送转/);
});

test('窄幅除权同时符合派现和送转时保留价格口径断点', () => {
  const before = { date: '2026-06-01', open: 10, close: 10, high: 10.01, low: 9.99, volume: 1000 };
  const after = { date: '2026-06-02', open: 8.33, close: 8.33, high: 8.34, low: 8.32, volume: 1200, referencePrevClose: 8.33 };
  const replay = prepareDailyReplay({ rawBars: [before, after], adjustedBars: [
    { ...before, open: 8.33, close: 8.33, high: 8.34, low: 8.33 },
    { ...after, exRightPreviousDate: before.date }
  ], kind: 'stock', allowCorporateActions: true });
  assert.equal(replay.corporateActions.size, 0);
  assert.equal(replay.days.get(after.date).unexplained, true);
  assert.deepEqual(replay.windowAt(1), [after]);
});

test('送转按披露权益入账，买入成交价不随除权改写，派息留作现金', () => {
  const dates = tradingDates(5);
  const series = [
    daily(dates[0], 10.01),
    daily(dates[1], 10.01),
    daily(dates[2], 10.01, 9.99, 10.99, 8.99),
    { ...daily(dates[3], 5.01), referencePrevClose: 5.01 },
    daily(dates[4], 5.01)
  ];
  const prior = { ...daily(dates[2], 5.01, 5, 5.5, 4.5) };
  const onDay = { ...series[3], exRightPreviousDate: dates[2], exRightDistribution: '10送10股' };
  const event = detectVerifiedExRightEvent(series[2], prior, series[3], onDay, 'stock');
  assert.equal(event.splitRatio, 2);
  assert.equal(detectVerifiedExRightEvent(series[2], prior, series[3], { ...onDay, exRightDistribution: '10送9股' }, 'stock'), null);
  assert.equal(detectVerifiedExRightEvent(series[2], prior, series[3], { ...onDay, exRightDistribution: undefined }, 'stock'), null);

  const factors = series.map((bar, i) => ({
    subBars: series.slice(0, i + 1), subCloses: [], rsrs: { rightSkewScore: i === 1 ? 1 : i === 3 ? -1 : 0 },
    ma20: bar.close - 0.01, atr: 0
  }));
  const result = runBacktest({ symbol, strategyId: 'rsrs', initialCapital: 1100, commissionRate: 0, slippageRate: 0,
    preparedMarket: { series, factors, warmup: 1, benchmark: [1, 1, 1, 1], corporateActions: new Map([[event.date, event]]) }
  });
  assert.deepEqual(result.trades.map(trade => [trade.entryDate, trade.entryPrice, trade.shares]), [[dates[2], 9.99, 200]]);

  const cashDividend = new Map([[dates[1], { dividend: 0.5, splitRatio: 1 }]]);
  const bars = [daily(dates[0], 10), daily(dates[1], 9.5), daily(dates[2], 19)];
  assert.deepEqual(buyAndHoldSeries(bars, cashDividend), [1, 1, 1.95]);
  assert.deepEqual(buyAndHoldSeries(bars.slice(1), cashDividend), [1, 2]);
});
