import assert from 'node:assert/strict';
import { publishTestHistory, testHistoryLevels } from './fixtures/published-daily.mjs';
import test from 'node:test';
import { analyzeTarget } from '../src/analyzer.js';
import { affordableBuyShares, compareAllStrategies, evaluateStrategySignal, isLimitUpPrice, runBacktest } from '../src/backtester.js';
import { buyAndHoldSeries, computePerformanceStats, decisionCoverage } from '../src/backtestMetrics.js';
import { calcBollinger } from '../src/indicators.js';
import { detectVerifiedExRightEvent, pointInTimeAdjustedWindow, prepareDailyReplay } from '../src/market/replay.js';
import { calcMarketVolumePriceRegime, calcVolumePriceFactors, prepareDailyStrategyFactors } from '../src/strategyFactors.js';
import { alignLatestDailyBar, syncLatestBar } from '../src/marketData.js';
import { evaluateHoldingRisk, evaluatePostSaleReentry } from '../src/positionRisk.js';
import { MarketScanner } from '../src/scanner.js';
import { evaluateSignalScorecard } from '../src/scorecard.js';
import { calcRSRS, olsRegression, precomputeRSRSSeries } from '../src/shortTermMath.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { tradingDateState } from '../src/tradingClock.js';

const symbol = { code: '600000', market: 'SH', kind: 'stock', secid: '1.600000', tencentCode: 'sh600000' };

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

function transform(bar, factor, offset = 0) {
  const price = k => bar[k] * factor + offset;
  return { ...bar, open: price('open'), close: price('close'), high: price('high'), low: price('low') };
}

function seedVerifiedSummary(store) {
  const date = '2025-03-03';
  const close = Date.parse(date + 'T15:00:00+08:00');
  const capturedAt = new Date(Date.parse(date + 'T15:10:00+08:00')).toISOString();
  store.saveMarketSnapshot({ capturedAt, sessionPhase: 'closed', score: 50, action: 'hold',
    summary: '大盘', payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 3000, levels: { quoteDate: date, quoteObservedAt: close,
      decisionSettingsKey: decisionSettingsKey(store.settings()),
      marketHistoryRevision: publishTestHistory(store, 'sh000001', date), marketHistoryLastDate: date } } } });
  return Date.parse(capturedAt);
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

test('日线绩效按交易日切分样本，计入首日收益和最大回撤', () => {
  const dailyCurve = [
    { date: '2025-01-02', equity: 110, benchmark: 104 },
    { date: '2025-01-03', equity: 132, benchmark: 110 },
    { date: '2025-01-06', equity: 118.8, benchmark: 115 }
  ];
  const metrics = computePerformanceStats(dailyCurve, [{ netPnl: 10, returnPct: 10 }], 100);
  assert.equal(metrics.inSampleEnd, '2025-01-03');
  assert.equal(metrics.isReturnPct, 32);
  assert.equal(metrics.oosReturnPct, -10);
  assert.equal(metrics.isSharpe, 32.98);
  assert.equal(metrics.maxDrawdownPct, 10);
  assert.equal(metrics.profitLossRatio, null);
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

test('AI 复核完成前卖出或修改策略，旧自动提醒失效', async () => {
  const store = new FinancialStore(':memory:');
  try {
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable',
      llm: { enabled: true, triggerOnAlert: true }, push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    const item = store.saveWatchItem({ ...symbol, market: 'SH', name: '推送复核', positionStatus: 'holding',
      costPrice: 10, stopLossPrice: 9.5, positionOpenedAt: '2025-01-03' });
    const sends = [];
    for (const edit of [
      () => store.setWatchPreferredStrategy(item.id, 'asymmetric_reentry'),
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

test('样本外决策点不能用于日线策略选优', () => {
  const dates = tradingDates(80);
  const days = dates.map(date => daily(date, 10));
  const oosOnly = decisionCoverage(days, (_, i) => i > 60);
  assert.equal(oosOnly.usableSignalDays, 19);
  assert.equal(oosOnly.inSampleSignalBars, 0);
  assert.equal(oosOnly.canRank, false);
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

  const oversold = dates.slice(0, 85).map((d, i) => {
    const close = i < 79 ? 10 : 10 - 0.05 * (i - 78);
    return makeBar(d, close, i === 84 ? 650 : 1000, { high: close + 0.02, low: close - 0.05 });
  });
  for (const [market, expected] of [
    [[], 'hold'], [bullMarket.slice(0, 84), 'hold'], [bullMarket.map(bar => ({ ...bar, volume: null })), 'hold'],
    [bearMarket, 'hold'], [bullMarket, 'buy']
  ]) {
    const factors = prepareDailyStrategyFactors(oversold, market);
    const signal = evaluateStrategySignal('vp_mean_reversion', factors.subBars, factors.subCloses, false, factors.rsrs, 0, { preparedFactors: factors });
    assert.equal(signal.action, expected);
    if (expected === 'buy') assert.equal(signal.positionScale, 1);
  }
  const comparison = compareAllStrategies({ bars: stock, symbol });
  const unavailable = comparison.results.find(result => result.strategyId === 'vp_mean_reversion');
  assert.ok(unavailable.comparisonUnavailableReason);
  assert.ok(unavailable.inSampleUnavailableReason);
  assert.notEqual(comparison.bestStrategyId, unavailable.strategyId);

  const complete = compareAllStrategies({ bars: stock, symbol, historyEvidence: { marketDailyBars: bullMarket } });
  const splitDate = complete.results[0].inSampleEnd;
  const outOfSampleGap = bullMarket.map(bar => bar.date >= splitDate ? { ...bar, volume: null } : bar);
  const degraded = compareAllStrategies({ bars: stock, symbol, historyEvidence: { marketDailyBars: outOfSampleGap } });
  assert.equal(degraded.bestStrategyId, complete.bestStrategyId);
  const rankingInputs = report => report.results.map(r => [r.strategyId, r.inSampleUnavailableReason, r.isSharpe, r.isExcessReturnPct, r.isMaxDrawdownPct]);
  assert.deepEqual(rankingInputs(degraded), rankingInputs(complete));
  assert.ok(degraded.results.find(r => r.strategyId === 'vp_mean_reversion').comparisonUnavailableReason);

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

  // 4) 实盘绑定量价均值回归与回测使用同一套定稿大盘门禁
  const watchItem = { ...symbol, name: '量价均值回归', preferredStrategy: 'vp_mean_reversion', positionStatus: 'flat' };
  const last = oversold.at(-1);
  const bundle = {
    capturedAt: `${last.date}T15:00:00+08:00`, watchItem,
    quote: { price: last.close, prevClose: oversold.at(-2).close, pctChange: 4.5, quoteDate: last.date, quoteObservedAt: Date.parse(`${last.date}T15:00:00+08:00`) },
    dailyKline: oversold, strategyDailyKline: oversold, volumePriceDailyKline: oversold,
    marketHistoryLastDate: last.date, dailyKlineAligned: true
  };
  const liveBull = analyzeTarget(bundle, { score: 72, pctChange: 0.8 }, {}, { finalizedDailyBars: bullMarket.slice(0, 85) });
  const liveBear = analyzeTarget(bundle, { score: 45, pctChange: -1.8 }, {}, { finalizedDailyBars: bearMarket.slice(0, 85) });
  assert.equal(liveBull.action, 'buy');
  assert.equal(liveBear.action, 'hold');
  const intraday = analyzeTarget({ ...bundle, volumePriceDailyKline: [], marketHistoryLastDate: oversold.at(-2).date },
    { score: 72, pctChange: 0.8 }, {}, { shKline: bullMarket.slice(0, 85) });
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
    ma60: bar.close, atr: 0, boll: null, rsi6: 50,
    hmm: { state: i >= 3 ? 'downtrend' : 'trend_up' }, kf: { velocityPct: i === 1 ? 0.4 : 0 }
  }));
  const result = runBacktest({ symbol, strategyId: 'asymmetric_reentry', initialCapital: 1100, commissionRate: 0, slippageRate: 0,
    preparedMarket: { series, factors, warmup: 1, benchmark: [1, 1, 1, 1], corporateActions: new Map([[event.date, event]]) }
  });
  assert.deepEqual(result.trades.map(trade => [trade.entryDate, trade.entryPrice, trade.shares]), [[dates[2], 9.99, 200]]);

  const cashDividend = new Map([[dates[1], { dividend: 0.5, splitRatio: 1 }]]);
  const bars = [daily(dates[0], 10), daily(dates[1], 9.5), daily(dates[2], 19)];
  assert.deepEqual(buyAndHoldSeries(bars, cashDividend), [1, 1, 1.95]);
  assert.deepEqual(buyAndHoldSeries(bars.slice(1), cashDividend), [1, 2]);
});
