import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { expectedTradingDates } from '../src/tradingClock.js';
import { marketHistoryVersion } from '../src/market/history.js';
import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import { computePerformanceStats, classifyOosStatus } from '../src/backtestMetrics.js';
import { POOL, variantMarket, riskBreakdown, evaluateWindow, evaluateStep3Gate, isolatedPath } from '../scripts/eval-wave-strategies.mjs';
import { prepareDailyMarket, runBacktest, compareAllStrategies, selectInSampleWinner } from '../src/backtester.js';
import { FinancialStore } from '../src/store.js';
import { summarizeScorecard } from '../src/scorecard.js';
import { invalidateAtrBacktest } from '../public/views/backtest.js';
import { hasOosBreakdown, oosBadge } from '../public/views/shared.js';

const D = '2026-12-17';
const stock = { ...normalizeSymbol('sh600000'), name: '浦发银行', enabled: true, benchmarkCode: 'sh000300' };
const market = normalizeSymbol('sh000001', 'index');
const style = normalizeSymbol('sh000300', 'index');
const atr = 'atr_vol_trend';
function series(n = 360) {
  return expectedTradingDates('2024-01-01', D, []).slice(-n).map((date, i) => {
    const close = +(12 + i * .01 + .4 * Math.sin(i / 4)).toFixed(2);
    return { date, open: close, close, high: +(close + .1).toFixed(2), low: +(close - .1).toFixed(2), volume: 900 + i };
  });
}

test('T1 跨界盈利、后段亏损，回撤从切点净值重启，减仓按卖出逐笔计', () => {
  const curve = [100, 200, 110, 112, 115, 118, 120, 110, 110, 110].map((equity, i) =>
    ({ date: '2026-11-' + (11 + i), equity, benchmark: i < 7 ? 100 : 105, holding: i < 7 }));
  const trade = { entryDate: curve[0].date, exitDate: curve[7].date, netPnl: 10 };
  const stats = computePerformanceStats(curve, [trade], 100);
  assert.deepEqual([stats.inSampleEnd, stats.oosStart, stats.isTradingDays, stats.oosTradingDays], [curve[6].date, curve[7].date, 7, 3]);
  assert.deepEqual([stats.oosReturnPct, stats.oosExcessReturnPct, stats.oosMaxDrawdownPct], [-8.33, -13.33, 8.33]);
  assert.deepEqual([stats.oosTradeCount, stats.oosCrossBoundaryTradeCount, stats.oosWinRatePct, stats.oosHoldingDays], [1, 1, 100, 0]);
  curve[7].holding = true;
  const split = computePerformanceStats([...curve.slice(0, 7), { ...curve[7], equity: 90 }, ...curve.slice(7)],
    [trade, { ...trade, exitDate: curve[8].date, netPnl: -1 }], 100);
  assert.deepEqual([split.oosTradeCount, split.oosWinRatePct, split.oosHoldingDays, split.oosMaxDrawdownPct], [2, 50, 1, 25]);
  for (const points of [curve.with(8, { ...curve[8], holding: undefined }), curve.map(({ holding, ...p }) => p)]) {
    const sample = computePerformanceStats(points, [], 100);
    assert.equal(sample.oosHoldingDays, null);
    assert.equal(sample.oosWinRatePct, null);
    assert.notEqual(classifyOosStatus(sample), 'inactive');
  }
});

async function fixture(t, missingVolume = false) {
  const root = await mkdtemp(join(tmpdir(), 'wave-test-'));
  const reference = series(), bars = missingVolume ? reference.with(300, { ...reference[300], volume: null }) : reference;
  const history = sym => {
    const raw = sym === stock ? bars : reference;
    return finalizedTestHistory({ valid: true, kind: sym.kind, raw, adjusted: raw, priceRevision: 1,
      revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
  };
  const hist = { name: stock.name, bars, rawBars: bars, historyVersion: marketHistoryVersion(history(stock)),
    benchmarkVersion: marketHistoryVersion(history(market)),
    styleBenchmark: { available: true, effectiveCode: style.tencentCode, version: marketHistoryVersion(history(style)) },
    historyEvidence: { marketDailyBars: reference, styleMarketDailyBars: reference } };
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true,
    collectorFactory: () => ({ now: () => Date.parse('2026-12-18T10:00:00+08:00'), collectBacktestHistory: async () => hist }) });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const item = app.store.saveWatchItem(stock);
  for (const sym of [market, stock, style]) app.store.publishMarketHistory(sym, history(sym), { sourceDomain: app.store.activeSourceDomain });
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  async function request(path, body) {
    const res = await fetch(app.origin + path, { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, 200, data.error);
    return data;
  }
  headers.Authorization = 'Bearer ' + (await request('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] })).session;
  const study = async () => (await request('/api/state')).autoBacktests[stock.secid];
  for (let i = 0; i < 150; i++) {
    if ((await study())?.strategies) return { ...app, hist, item, study, request };
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('体检尚未完成');
}

test('T2a 后段缺量不撤销样本内冠军，撤销绑定和诊断', async t => {
  const { hist, study, request } = await fixture(t, true);
  const auto = await study();
  const manual = compareAllStrategies({ ...hist, symbol: stock });
  const delivered = await request('/api/backtest/run', { code: stock.tencentCode });
  assert.ok(delivered.canBind && delivered.results.some(r => r.bindingToken));
  for (const data of [auto, manual, delivered]) {
    assert.equal(data.bestStrategyId, 'vp_mean_reversion');
    const row = (data.results || data.strategies).find(r => r.strategyId === data.bestStrategyId);
    assert.ok(row.comparisonUnavailableReason && !row.inSampleUnavailableReason && !row.bindingToken);
    assert.equal(row.oosStatus, null);
    assert.match(oosBadge(row, data.bestStrategyId), /样本外资料不足/);
    assert.equal(row.oosStart, hist.bars[270].date);
  }
});

test('T2b 状态互斥，缺失数据不赚取延续标签，后段不参与排名或破同分', () => {
  const base = { oosTradingDays: 10, oosHoldingDays: 3, oosTradeCount: 2, oosReturnPct: 1, oosExcessReturnPct: 0, oosMaxDrawdownPct: 3 };
  const classify = patch => classifyOosStatus({ ...base, ...patch }, { isBest: true });
  assert.equal(classify({}), 'consistent');
  for (const patch of [{ oosTradingDays: 0 }, { oosReturnPct: null }, { comparisonUnavailableReason: 'gap' }]) assert.equal(classify(patch), null);
  assert.equal(classify({ oosTradeCount: 0, oosHoldingDays: 0 }), 'inactive');
  assert.equal(classify({ oosTradeCount: 0, oosMaxDrawdownPct: 12 }), 'weak');
  assert.equal(classify({ oosTradeCount: 0 }), 'open_only');
  assert.equal(classify({ oosReturnPct: -1, oosExcessReturnPct: -3 }), 'weak');
  for (const patch of [{ oosMaxDrawdownPct: null }, { oosExcessReturnPct: null }, { oosExcessReturnPct: -5 }]) assert.equal(classify(patch), 'neutral');
  const a = { strategyId: 'a', inSampleRankScore: 2, oosReturnPct: -90 };
  const b = { strategyId: 'b', inSampleRankScore: 1, oosReturnPct: 90 };
  assert.equal(selectInSampleWinner([b, a], true).bestStrategyId, 'a');
  assert.equal(selectInSampleWinner([b, { ...a, inSampleRankScore: 1 }], true).bestStrategyId, null);
});

test('T3a 风格争议可恢复，交付撤证与前端重选保持一致', async t => {
  const { hist, study, request, store } = await fixture(t);
  const before = await study();
  for (const api of ['/api/state', '/api/state?health=1']) {
    const { capabilities } = await request(api);
    assert.ok(capabilities.backtestOosBreakdown && capabilities.scorecardAttribution);
  }
  assert.ok(before.strategies.find(s => s.strategyId === atr).oosStatus);
  await store.withMarketPriceCheck(style, store.activeSourceDomain ?? 'sandbox', () => {}, async check => {
    check.conflicts.push({ date: D, mode: 'raw' });
    const partial = await study();
    const row = partial.strategies.find(s => s.strategyId === atr);
    assert.deepEqual([row.oosStatus, row.inSampleRankScore], [null, null]);
    assert.ok(row.inSampleUnavailableReason && row.comparisonUnavailableReason);
    check.conflicts.length = 0;
  });
  assert.deepEqual(await study(), before);
  hist.styleBenchmark.version = 'old';
  const result = await request('/api/backtest/run', { code: stock.tencentCode });
  assert.equal(result.bestStrategyId, selectInSampleWinner(result.results.filter(r => r.strategyId !== atr), true).bestStrategyId);
  const revoked = result.results.find(r => r.strategyId === atr);
  assert.ok(revoked.inSampleUnavailableReason && !revoked.bindingToken && revoked.oosStatus === null);
  const rows = [atr, 'a', 'b'].map((strategyId, i) => ({ strategyId, inSampleRankScore: 3 - i,
    oosTradingDays: 3, oosReturnPct: 1, oosExcessReturnPct: 0, oosMaxDrawdownPct: 2, oosStatus: i ? 'neutral' : 'consistent' }));
  const data = { results: rows, bestStrategyId: atr };
  invalidateAtrBacktest(data);
  assert.deepEqual(rows.map(r => r.oosStatus), [null, 'consistent', 'neutral']);
  assert.equal(hasOosBreakdown({}, [{ oosReturnPct: 1 }]), false);
});

function archive(t) {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const insert = store.db.prepare(`INSERT INTO signals(id,targetKey,targetName,targetKind,capturedAt,price,score,action,actionLabel,
    confidence,dimensions,reasons,risks,levels,evalRet1d,evalRet3d,evaluationVersion,evaluationEvidence)
    VALUES(?,?,'A',?,?,10,90,?,'买入',90,'[]','[]','[]',?,?,?,?,?)`);
  const add = (id, d3, { key = id, kind = 'stock', action = 'buy', ms = 0, strategy, date = D, d1 = null, version = 1, evidence = {} } = {}) =>
    insert.run(id, key, kind, new Date(Date.parse('2026-12-21T08:00:00+08:00') + ms).toISOString(), action,
      JSON.stringify({ quoteDate: date, activeStrategy: strategy }), d1, d3, version, JSON.stringify(evidence));
  return { store, add };
}

test('T4a 501 条归档跨过老榜截断，同日首条缺证不借用，日期冲突及周末无报价日排除', t => {
  const { store, add } = archive(t);
  add('first', -1, { strategy: 'a' });
  add('later', 2, { key: 'first', action: 'strong_buy', strategy: 'a', ms: 1 });
  for (let i = 0; i < 499; i++) add(String(i), 0, { ms: i + 2 });
  const sc = summarizeScorecard(store);
  assert.equal(sc.buyStats.d3.count, 500);
  assert.equal(sc.buyStats.d3.winRate, 0.2);
  assert.equal(sc.byStrategy.find(r => r.strategyId === 'a').buyD3AvgReturn, -1);
  assert.equal(store.listSignalsForEvaluation(500, { forceRecalc: true }).length, 501);
  add('z', 10, { key: 'tie', strategy: 'b' });
  add('a', null, { key: 'tie', strategy: 'b', d1: 3 });
  add('stale', 20, { strategy: 'b', version: 0 });
  add('unverified', 20, { date: null, evidence: { evalRet1d: { pending: true, baseDate: D } } });
  add('conflict', 20, { evidence: { evalRet1d: { baseDate: D }, evalRet3d: { baseDate: '2026-12-18' } } });
  const full = summarizeScorecard(store);
  const b = full.byStrategy.find(r => r.strategyId === 'b');
  assert.deepEqual([full.unattributedCount, b.eventCount, b.buyD1Count, b.buyD3Count, b.buyD3NetWinRate], [2, 2, 1, 0, null]);
});

test('T4b 大盘独立排除，未知策略保留，股票与 ETF 抵费均计平', t => {
  const { store, add } = archive(t);
  add('MARKET', 12, { kind: 'market' });
  const empty = summarizeScorecard(store);
  assert.deepEqual(empty.byStrategy, []);
  assert.equal(empty.dedupedBuyStats.d3.netWinRate, null);
  add('stock', .3);
  add('fund', .25, { kind: 'etf' });
  add('sale', -.3, { key: 'stock', action: 'sell' });
  const sc = summarizeScorecard(store);
  assert.deepEqual([sc.excludedNonTradableCount, sc.dedupedEventTotal, sc.byStrategy[0].strategyId], [1, 3, 'unknown']);
  assert.deepEqual([sc.feeAssumption.stockRoundTripPct, sc.feeAssumption.etfRoundTripPct], [.3, .25]);
  assert.deepEqual(sc.dedupedBuyStats.d3, { count: 2, winRate: 100, avgReturn: .28, netWinRate: 0, netAvgReturn: 0 });
  assert.deepEqual(sc.dedupedSellStats.d3, { count: 1, winRate: 100, avgReturn: -.3 });
});

test('T5a Chrome 新建与旧绑定、双栏和旧端降级、归因与原始口径', { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' }, async t => {
  const { sandbox, item, store, study, issueLaunchUrl } = await fixture(t);
  const old = store.saveWatchItem({ ...normalizeSymbol('sz000001'), name: '平安银行', preferredStrategy: 'boll_top_bottom_v2' });
  const first = await study();
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let legacy = false;
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const report = data.autoBacktests?.[item.secid];
    if (report?.strategies) {
      const best = report.strategies.find(s => s.strategyId === report.bestStrategyId);
      best.oosStatus = 'weak';
      if (legacy) for (const s of report.strategies) {
        delete s.oosStatus;
        delete s.oosMaxDrawdownPct;
      }
    }
    if (legacy) {
      delete data.capabilities.backtestOosBreakdown;
      delete data.capabilities.scorecardAttribution;
    }
    await route.fulfill({ json: data });
  });
  const nav = async view => {
    await page.locator('nav [data-view="' + (view === 'signals' ? 'backtest' : view) + '"]').evaluate(el => el.click());
    if (view === 'signals') await page.locator('[data-subview=signals]').click();
  };
  const close = async () => { await page.keyboard.press('Escape'); await page.locator('#editor').waitFor({ state: 'hidden' }); };
  const select = page.locator('#editor [name=preferredStrategy]');
  const summary = page.locator('.study-summary[data-detail-watch="' + item.id + '"]');
  await page.goto(issueLaunchUrl());
  await nav('watchlist');
  assert.match(await summary.textContent(), /跟随全局组合.*样本内领先参考/);
  await page.locator('#btn-add-watch').click();
  assert.equal(await select.inputValue(), 'auto');
  const hint = page.locator('[data-watch-strategy-hint]');
  assert.ok(await hint.isHidden());
  await select.selectOption('boll_top_bottom_v2');
  assert.ok(await hint.isVisible());
  assert.match(await hint.textContent(), /6.5%/);
  await close();
  await page.locator('[data-edit-watch="' + old.id + '"]').evaluate(el => el.click());
  assert.equal(await select.inputValue(), 'boll_top_bottom_v2');
  await close();
  await summary.click();
  const table = page.locator('[data-study] .study-comparison');
  await table.waitFor();
  assert.equal(await table.locator('th').count(), 5);
  assert.match(await page.locator('[data-study]').innerText(), new RegExp(first.strategies[0].oosStart));
  assert.equal(await page.locator('[data-study] .oos-caution').count(), 1);
  assert.match(await table.innerText(), /样本外转弱/);
  await page.locator('[data-run-study]').click();
  await page.locator('[data-study-run] .study-comparison').waitFor();
  assert.ok(await page.locator('.study-comparison').evaluateAll(tables => tables.every(table =>
    [...table.rows].every(row => [...row.cells].reduce((n, cell) => n + cell.colSpan, 0) === table.rows[0].cells.length))));
  assert.equal(await page.locator('.study-comparison [style]').count(), 0);
  await close();
  await nav('signals');
  await page.getByText(/按触发时启用策略分组/).waitFor();
  assert.ok(await page.locator('#workspace').getByText(/原始记录汇总/).isVisible());
  assert.match(await page.locator('#workspace').innerText(), /估算净胜率/);
  await page.locator('[data-theme-mode=dark]').evaluate(el => el.click());
  await page.setViewportSize({ width: 390, height: 840 });
  legacy = true;
  await page.reload();
  await nav('watchlist');
  await summary.click();
  await table.waitFor();
  assert.equal(await table.locator('th').count(), 4);
  await close();
  await nav('signals');
  await page.locator('#btn-eval-scorecard').waitFor();
  assert.doesNotMatch(await page.locator('#workspace').innerText(), /估算净胜率/);
  assert.deepEqual(errors, []);
});

const sampleClock = Date.parse(D + 'T16:00:00+08:00');
const sample = raw => ({ rawBars: raw, bars: raw, styleBenchmark: { available: true, requestedCode: 'sh000688',
  effectiveCode: 'sh000852', fallbackUsed: true }, historyEvidence: { marketDailyBars: raw, styleMarketDailyBars: raw } });

test('T7a 固定池、独立窗口、基准回退、未来数据隔离与生产路径拒绝', () => {
  assert.equal(new Set(POOL).size, 24);
  assert.equal(POOL.filter(code => normalizeSymbol(code).kind === 'etf').length, 8);
  const raw = series(560);
  const result = evaluateWindow(stock, sample(raw), sampleClock, []);
  assert.deepEqual([result.isTradingDays, result.oosTradingDays, result.oosStart, result.effectiveStyle, result.fallbackUsed],
    [350, 150, raw[410].date, 'sh000852', true]);
  assert.ok(result.pair && result.migration.complete);
  assert.equal(evaluateWindow(stock, sample(raw.slice(1)), sampleClock, []).status, 'insufficient_days');
  const changed = raw.with(-1, { ...raw.at(-1), close: raw.at(-1).high });
  const priorDecisions = bars => {
    const prepared = prepareDailyMarket(bars, bars, sample(bars).historyEvidence, stock.kind);
    return variantMarket(prepared, 'B').factors.slice(60, -1).map(f => [f.marketGate.state, f.bollV2.buy1, f.bollV2.buy2]);
  };
  assert.deepEqual(priorDecisions(raw), priorDecisions(changed));
  const noGate = sample(raw);
  noGate.historyEvidence.marketDailyBars = raw.filter((_, i) => i !== 440);
  const excluded = evaluateWindow(stock, noGate, sampleClock, []);
  assert.ok(excluded.missingGateDays > 0 && !excluded.pair);
  assert.equal(excluded.migration.complete, false);
  const local = join(tmpdir(), 'mock-local');
  for (const name of ['FinancialSoft', 'financialsoft/output.json', 'a/../FinancialSoft/archive']) {
    assert.throws(() => isolatedPath(join(local, name), local), /生产目录/);
  }
});

test('T7b 同日双买仅屏蔽 BUY1，SELL1/2 和止损顺延同源，完整跟踪超过 40 次退出', () => {
  const raw = series(560).map(({ date }, i) => {
    // 买入当日收盘跌 7%，次日跌停阻塞，再次日恢复。每十天重复一次。
    const phase = i % 10;
    const open = phase === 2 ? 8.37 : phase === 3 ? 9 : 10;
    const close = phase === 1 ? 9.3 : phase === 2 ? 8.37 : phase === 3 ? 9.1 : 10;
    return { date, open, close, high: Math.max(open, close), low: Math.min(open, close), volume: 10000 };
  });
  const prepared = prepareDailyMarket(raw, raw, sample(raw).historyEvidence, stock.kind);
  for (const [i, f] of prepared.factors.entries()) {
    if (!f) continue;
    f.ma60 = 11;
    f.marketGate = { available: true, state: 'range_shrink' };
    f.bollV2 = { ready: true, obvReady: true, buy1: i % 10 === 0, buy2: i % 10 === 0, sell1: i % 10 === 4, sell2: i % 10 === 5 };
    Object.freeze(f.bollV2);
  }
  const run = preparedMarket => runBacktest({ symbol: stock, strategyId: 'boll_top_bottom_v2', preparedMarket, includeChart: true, includeTrace: true });
  const production = run(prepared);
  const base = run(variantMarket(prepared, 'base'));
  assert.deepEqual(base, production);
  assert.equal(base.trades.length, 40);
  const stops = base.markers.filter(m => m.type === 'stop');
  assert.ok(stops.length > 40);
  assert.equal(stops.length, base.trace.executions.filter(e => e.side === 'sell').length);
  assert.equal(stops[0].time, raw[63].date);
  const b = variantMarket(prepared, 'B');
  assert.equal(b.factors[60].bollV2.buy1, false);
  assert.equal(b.factors[60].bollV2.buy2, true);
  assert.equal(prepared.factors[60].bollV2.buy1, true);
  assert.deepEqual(run(b).trace.days, production.trace.days);
  assert.deepEqual(run(b).markers.filter(m => m.type === 'stop'), stops);
  for (const sell of ['sell1', 'sell2']) {
    const trial = variantMarket(prepared, 'base');
    trial.series = trial.series.map(bar => ({ ...bar, open: 10, close: 10, high: 10, low: 10 }));
    trial.factors[61].bollV2[sell] = true;
    for (const arm of ['base', 'A', 'B']) {
      const exit = run(variantMarket(trial, arm)).markers[1];
      assert.equal(exit.type, 'sell');
      assert.equal(exit.time, raw[62].date);
    }
  }
  prepared.factors[60].marketGate.state = 'bear_weak';
  for (const arm of ['A', 'B']) {
    const changed = variantMarket(prepared, arm);
    assert.ok(!changed.factors[60].bollV2.buy1 && !changed.factors[60].bollV2.buy2);
    assert.ok(changed.factors[64].bollV2.sell1 && changed.factors[65].bollV2.sell2);
  }
  const days = [100, 90, 90, 81].map((equity, i) => ({ date: String(i), equity, cash: equity }));
  const group = riskBreakdown({ trace: { days, executions: [] }, markers: [], isTradingDays: 1 },
    ['bear_weak', 'range_shrink', 'bear_weak']).groups.bear_weak;
  assert.equal(group.worstSegmentDrawdownPct, 10);
  assert.equal(group.lossSumPct, 20);
});

test('T7c 硬门槛按日期去重，配对差值使用固定精度，三个条件须同时达标', () => {
  const base = { oosReturnPct: 2, oosMaxDrawdownPct: 8.01, oosTradeCount: 100, oosHoldingDays: 50, stops: 3, cashPct: 66 };
  const check = (change, count = 18, active = count, bear = 15) => evaluateStep3Gate(Array.from({ length: count }, (_, i) => ({
    base: { ...base, oosTradeCount: i < active ? 100 : 0 }, bearDates: Array.from({ length: bear }, (_, j) => j),
    A: { ...base, oosMaxDrawdownPct: 5.01, oosTradeCount: 50, ...change }
  })), 'A').status;
  assert.equal(check({}), 'pass');
  for (const args of [[17], [18, 0], [18, 9], [18, 18, 0], [18, 18, 14]]) assert.equal(check({}, ...args), 'insufficient_evidence');
  for (const changes of [{ oosReturnPct: 1.99 }, { oosMaxDrawdownPct: 5.02 }, { oosTradeCount: 49 }]) {
    assert.equal(check(changes), 'fail');
  }
});
