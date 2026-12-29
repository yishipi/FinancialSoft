import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { evaluateIntradayT0Status } from '../src/scanner.js';
import { weightedTradeCost } from '../public/format.js';
import { BACKTEST_STRATEGIES } from '../src/backtester.js';
import { computeStudy } from '../src/autoBacktest.js';
import { expectedTradingDates } from '../src/tradingClock.js';
import { marketHistoryVersion } from '../src/market/history.js';
import { resolveTradingCosts } from '../src/tradingCosts.js';
import { finalizedTestHistory, publishTestHistory } from './fixtures/published-daily.mjs';

const day = '2026-12-18';
const at = (time, date = day) => Date.parse(`${date}T${time}:00+08:00`);

async function fixture(t, clock, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-ux-'));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true,
    collectorFactory: () => ({ now: clock, ...extra }) });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { headers, method: 'POST', body: JSON.stringify(body) });
  const session = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
  headers.Authorization = 'Bearer ' + (await session.json()).session;
  return { ...app, post, get: async path => (await fetch(app.origin + path, { headers })).json() };
}

test('T04–06 当日成交核对预填、精确均价、部分锁定、跨日与修正隔离', async t => {
  assert.equal(weightedTradeCost(10, 100, '10.001', 100), 10.001);
  assert.equal(weightedTradeCost(1.001, 1, '1.002', 1), 1.002);
  assert.equal(weightedTradeCost(10.0004, 2, '10.001', 1), 10.001);
  let now = at('10:30');
  const { store, post, get } = await fixture(t, () => now);
  const item = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '登记', positionStatus: 'holding',
    costPrice: 10, holdingShares: 100, positionOpenedAt: '2026-12-14T09:35:00+08:00' });
  const revision = publishTestHistory(store, item.tencentCode, '2026-12-17');
  const signal = store.recordSignal({ capturedAt: new Date(now).toISOString(), targetKey: item.secid, targetKind: item.kind,
    targetName: item.name, price: 12, action: 'hold', actionLabel: '持仓', score: 50, confidence: 70, dimensions: [], reasons: [], risks: [],
    levels: { watchId: item.id, decisionRevision: item.decisionRevision, quoteDate: day, quoteObservedAt: now,
      decisionSettingsKey: decisionSettingsKey(store.settings()), marketHistoryRevision: revision, marketHistoryLastDate: '2026-12-17' } });
  const form = { id: item.id, decisionRevision: item.decisionRevision, expectedTradeDate: day,
    operation: 'add', executionShares: 100, executionPrice: '12.000' };
  const trade = params => post('/api/watchlist/position', { ...form, ...params });
  const proof = { prefilledSignalId: signal.id, prefilledQuoteObservedAt: now };
  const health = await get('/api/state?health=1');
  assert.ok(health.capabilities.positionTrades && health.latestSignals[item.secid].quoteCurrent);
  for (const invalid of [{ prefilledSignalId: signal.id }, { holdingShares: 10 }, { operation: 'fix' }, { executionShares: 0 },
    { trimmedOnce: true }, { stopLossSale: false }, { executionPrice: '10.0001' }]) assert.equal((await trade(invalid)).status, 400);
  now = at('10:41');
  assert.equal((await trade(proof)).status, 409);
  now = at('10:31');
  assert.equal((await trade(proof)).status, 200);
  assert.equal((await trade(proof)).status, 409);
  const after = store.watchItem(item.id);
  assert.deepEqual([after.costPrice, after.holdingShares, after.lockedShares, after.lockedSharesDate], [11, 200, 100, day]);
  const reduce = { operation: 'reduce', decisionRevision: after.decisionRevision };
  assert.equal((await trade({ ...reduce, executionShares: 101 })).status, 400);
  assert.equal((await trade({ ...reduce, operation: 'close', executionShares: 200 })).status, 400);
  for (const [date, time] of [['2026-12-19', '10:00'], ['2026-12-21', '08:00'], ['2026-10-01', '11:00']]) {
    now = at(time, date);
    assert.equal((await trade({ ...reduce, expectedTradeDate: date })).status, 409);
  }
  now = at('15:05');
  assert.equal((await trade(reduce)).status, 409, '越过定稿边界后昨天的证明立即失效');
  publishTestHistory(store, item.tencentCode, day);
  now = at('15:30');
  assert.equal((await trade(reduce)).status, 200);
  const rest = store.watchItem(item.id);
  assert.deepEqual([rest.holdingShares, rest.costPrice, rest.lockedShares, rest.lastStopLossAt, rest.peakPrice], [100,11,100,null,after.peakPrice]);
  const close = { operation: 'close', decisionRevision: rest.decisionRevision };
  now = at('10:00','2026-12-21');
  assert.equal((await trade(close)).status, 409);
  close.expectedTradeDate = '2026-12-21';
  store.db.prepare('UPDATE watchlist SET pendingValuationRebaseDate=? WHERE id=?').run(day,item.id);
  assert.equal((await trade(close)).status, 409);
  store.db.prepare('UPDATE watchlist SET pendingValuationRebaseDate=NULL WHERE id=?').run(item.id);
  assert.equal((await trade(close)).status, 200);
  assert.equal(store.watchItem(item.id).lastSellAt, new Date(now).toISOString());
});

function observationEvidence() {
  return { version: 1, prevBar: { date: '2026-12-17', high: 10, low: 9.6, close: 9.8 },
    quote: { open: 9.8, high: 10.3, low: 9.8, prevClose: 9.8, limitDown: 8.82, limitUp: 10.78 },
    targetHmmSufficient: true, targetHmmState: 'range' };
}
const algorithms = { rBreaker: { pivot: 9.8, sSetup: 10.2, bSetup: 9.4 } };

test('T07 日内观察校验半场、吊灯和主波段优先级', () => {
  const watchItem = { id: 'A', positionStatus: 'holding', enabled: 1, decisionRevision: 1 };
  const status = (time, stamp, action = 'hold', hint = 't_sell', extra = {}) => evaluateIntradayT0Status({
    watchItem, now: at(time), signal: { price: 10, action, levels: { quoteDate: day, quoteObservedAt: at(stamp),
      watchId: 'A', decisionRevision: 1, sellableShares: 50, intradayEvidence: observationEvidence(), ...extra }, shortTerm: { algorithms, t0Hint: { action: hint, triggerSource: 'r_breaker' } } } });
  assert.equal(status('10:30','10:29').action, 't_sell');
  for (const time of ['09:17','11:30','12:35','14:57','15:10']) assert.equal(status(time,time).available, false);
  assert.equal(status('13:00','11:29').available, false);
  assert.equal(status('13:01','13:01','sell').available, false);
  assert.equal(status('13:01','13:01','hold','t_sell',{ sellableShares: 0 }).available, false);
  assert.equal(status('13:01','13:01','hold','t_buy',{ chandelierStop:{stopEffectivePrice:11} }).available,false);
});

test('T04/T11 浏览器抽屉登记和跨组回车首错，草稿不丢失', { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' }, async t => {
  let now = at('10:00','2026-12-17');
  const { store, sandbox, issueLaunchUrl } = await fixture(t, () => now);
  const item = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '登记测试', positionStatus: 'holding',
    costPrice: 10, holdingShares: 100, positionOpenedAt: '2026-12-14T10:00:00+08:00' });
  publishTestHistory(store, item.tencentCode, '2026-12-17');
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(issueLaunchUrl());
  await page.locator('nav [data-view=positions]').click();
  now = at('10:00');
  await page.locator('button.stock-name[data-detail-watch="' + item.id + '"]').click();
  await page.locator('[data-entry]').click();
  assert.match(await page.locator('#editor').innerText(), /2026-12-18 上海交易日/);
  await page.locator('[name=executionPrice]').fill('12');
  await page.locator('[name=executionShares]').fill('100');
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({state:'hidden'});
  assert.equal(store.watchItem(item.id).costPrice, 11);
  await page.locator('nav [data-view=settings]').click();
  await page.locator('[name=scanIntervalSeconds]').fill('2');
  await page.locator('[data-settings-tab=messages]').click();
  const port = page.locator('[name="smtp.port"]');
  await port.fill('0');
  await port.press('Enter');
  await page.locator('[name=scanIntervalSeconds]:focus').waitFor();
  await page.locator('#btn-save-settings').click();
  assert.equal(await port.inputValue(), '0');
  assert.equal(await page.locator('[name=scanIntervalSeconds]').inputValue(), '2');
  assert.deepEqual(errors, []);
});

const D = '2026-12-17';
const market = normalizeSymbol('sh000001', 'index');
const style = normalizeSymbol('sh000300', 'index');
const stock = { ...normalizeSymbol('sh600000'), name: '浦发银行', enabled: true, benchmarkCode: 'sh000300' };
const bars = expectedTradingDates('2025-01-01', D, []).slice(-360).map((date, i) => {
  const close = +(12 + i * .01 + .4 * Math.sin(i / 5)).toFixed(2);
  return { date, open: close, close, high: +(close + .1).toFixed(2), low: +(close - .1).toFixed(2), volume: 900 + i };
});
function daily(symbol, raw = bars) {
  return finalizedTestHistory({ valid: true, kind: symbol.kind, raw, adjusted: raw, priceRevision: 1,
    revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
}
function publish(store, symbol, patch = {}) {
  store.publishMarketHistory(symbol, { ...daily(symbol), ...patch }, { sourceDomain: store.activeSourceDomain });
}
async function waitStudy(get, condition = s => s?.strategies) {
  for (let i = 0; i < 100; i++) {
    const s = (await get('/api/state')).autoBacktests[stock.secid];
    if (condition(s)) return s;
    await new Promise(resolve => setTimeout(resolve, 12));
  }
  assert.fail('体检未交付符合条件的结果');
}

test('T02 仅最新定稿连续段参评，剔除预热，缺风格不阻断其他策略', () => {
  const run = (raw, index = bars, sector = null) =>
    computeStudy(stock, daily(stock, raw), daily(market, index), sector, [], resolveTradingCosts({}, {}), D);
  for (const n of [75, 149]) assert.equal(run(bars.slice(-n)).status, 'pending_history');
  for (const n of [150, 260, 360]) {
    const s = run(bars.slice(-n));
    assert.equal(s.period?.tradingDays, n - 60, s.reason);
    assert.equal(s.status, 'partial');
    assert.ok(s.comparableCount > 0);
    assert.equal(s.strategies.find(r => r.strategyId === 'atr_vol_trend').totalReturnPct, undefined);
  }
  assert.equal(run(bars, bars.slice(5)).status, 'pending_history');
  const history = { ...daily(stock, bars.filter(b => b.date !== bars.at(-80).date)), unverifiedBoundaryDates: [bars.at(-80).date] };
  assert.equal(computeStudy(stock, history, daily(market), null, [], {}, D).status, 'pending_history');
});

test('T01/T03 体检零外部采集零写库，争议撤下及复用，费率和跨收盘日失效', async t => {
  let now = at('10:00');
  let calls = 0;
  const { store, get } = await fixture(t, () => now, { collectBacktestHistory: () => { calls++; throw Error(); } });
  const item = store.saveWatchItem(stock);
  const read = async () => (await get('/api/state')).autoBacktests[item.secid];
  publish(store, item);
  assert.equal((await read()).status, 'pending_history');
  for (const symbol of [market, style]) publish(store, symbol);
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const original = await waitStudy(get);
  assert.equal(original.watchId, item.id);
  assert.equal(original.strategies.length, BACKTEST_STRATEGIES.length);
  assert.ok(original.strategies.every(s => !s.bindingToken && !s.trades && !s.equityCurve));
  const light = await get('/api/state?health=1');
  store.saveSettings({ intradayT0DefaultPolicy: 'core_t0', intradayT0Targets: { [item.secid]: 'off' } });
  const unchanged = (await get('/api/state')).autoBacktests[item.secid];
  assert.deepEqual(unchanged, original, '做 T 偏好不使体检结果或代次失效');
  assert.equal(light.autoBacktests, undefined);
  const detail = await get('/api/state?health=1&studyId=' + item.id);
  assert.deepEqual(Object.keys(detail.autoBacktests), [item.secid]);
  assert.equal(detail.autoBacktests[item.secid].generation, original.generation);
  assert.equal(light.autoBacktestGeneration[item.secid], original.generation);
  now += 1000;
  for (const symbol of [item, market, style, normalizeSymbol('sh600006')]) {
    await store.withMarketPriceCheck(symbol, store.activeSourceDomain ?? 'sandbox', () => {}, async check => {
      check.conflicts.push({ date: D, mode: 'raw' });
      const s = await read();
      if (symbol === style) {
        assert.equal(s.status, 'partial');
        assert.match(s.strategies.find(r => r.strategyId === 'atr_vol_trend').comparisonUnavailableReason, /风格/);
      } else if (symbol === market || symbol === item) assert.ok(!s.strategies);
      else assert.equal(s.generation, original.generation);
      check.conflicts.length = 0;
    });
    assert.equal((await read()).generation, original.generation);
  }
  assert.equal(calls, 0);
  assert.equal(changes(), before);
  store.saveSettings({ alertCooldownMinutes: 27 });
  assert.equal((await read()).generation, original.generation);
  store.saveSettings({ tradingCosts: { ...store.settings().tradingCosts, minCommission: 2 } });
  const updated = await waitStudy(get, s => s?.costs?.minCommission === 2);
  assert.notEqual(updated.evaluatedAt, original.evaluatedAt);
  now = at('15:05');
  assert.equal((await read()).status, 'pending_history');
  now = at('10:30');
  publish(store, item, { finalizedVendors: ['sina', 'sina'] });
  assert.equal((await read()).status, 'pending_history');
  store.deleteWatchItem(item.id, item.decisionRevision);
  assert.equal(await read(), undefined);
  const next = store.saveWatchItem(stock);
  assert.equal((await read()).watchId, next.id);
  assert.notEqual(next.id, item.id);
});

test('T09 主动与只读回测同口径，凭证绑定原自选，不得省略身份复用或跨删除重加', async t => {
  const now = at('10:00');
  let replace;
  const { store, get, post } = await fixture(t, () => now, {
    lookupSymbol: async () => ({ name: stock.name, price: 12, quoteDate: day, quoteObservedAt: now }),
    collectBacktestHistory: async () => {
      replace?.();
      return { name: stock.name, bars, rawBars: bars, historyVersion: marketHistoryVersion(daily(stock)),
        benchmarkVersion: marketHistoryVersion(daily(market)), historyEvidence: { marketDailyBars: bars } };
    }
  });
  const item = store.saveWatchItem(stock);
  for (const symbol of [market, item]) publish(store, symbol);
  const summary = await waitStudy(get);
  const identity = { expectedWatchId: item.id, expectedDecisionRevision: item.decisionRevision };
  const run = () => post('/api/backtest/run', { code: stock.tencentCode, ...identity, includeChart: true });
  const result = await (await run()).json();
  assert.equal(result.canBind, true, result.error);
  for (const s of summary.strategies.filter(r => !r.comparisonUnavailableReason)) {
    const match = result.results.find(r => r.strategyId === s.strategyId);
    for (const k of ['totalReturnPct','winRatePct','excessReturnPct','tradeCount','maxDrawdownPct','inSampleRankScore']) {
      assert.equal(s[k], match[k], s.strategyId + k);
    }
  }
  const chosen = result.results.find(r => r.bindingToken);
  const bind = { id: item.id, decisionRevision: item.decisionRevision, strategy: chosen.strategyId,
    bindingRunId: result.bindingRunId, historyVersion: result.historyVersion, bindingToken: chosen.bindingToken };
  assert.equal((await post('/api/watchlist/strategy', bind)).status, 409);
  const changedWatch = store.setWatchPreferredStrategy(item.id, 'auto', item.decisionRevision);
  assert.equal((await run()).status, 409);
  identity.expectedDecisionRevision = changedWatch.decisionRevision;
  assert.equal((await post('/api/watchlist/strategy', { ...bind, ...identity, decisionRevision: changedWatch.decisionRevision })).status, 409);
  replace = () => {
    store.deleteWatchItem(item.id, changedWatch.decisionRevision);
    store.saveWatchItem(stock);
  };
  const changed = await (await run()).json();
  assert.equal(changed.canBind, false);
  assert.ok(changed.results.every(r => !r.bindingToken));
  assert.equal((await run()).status, 409);
});

test('T08 独立做 T 通知总开关、单条抑制、并发及逐渠道冷却退避，不写波段记录', async t => {
  let now = at('10:00');
  const { scanner, store, get, post } = await fixture(t, () => now);
  const save = alertOnIntradayT0 => post('/api/settings/save', { alertOnIntradayT0 });
  assert.equal((await get('/api/state')).settings.alertOnIntradayT0, false);
  assert.equal((await save('false')).status, 400);
  const position = { ...stock, positionStatus: 'holding', costPrice: 10, holdingShares: 200,
    positionOpenedAt: '2026-12-15T09:30:00+08:00' };
  const item = store.saveWatchItem(position);
  const push = store.settings().push;
  store.saveSettings({ push: { ...push, bark: { ...push.bark, enabled: true }, pushplus: { ...push.pushplus, enabled: true } } });
  const signal = { targetKey: item.secid, action: 'hold', price: 10, levels: { quoteDate: day, watchId: item.id,
    sellableShares: 200, intradayEvidence: observationEvidence(), decisionRevision: item.decisionRevision }, shortTerm: { algorithms, t0Hint: { action: 't_sell', triggerSource: 'r_breaker', label: '高抛' } } };
  scanner.currentIntraday = s => evaluateIntradayT0Status({ signal: s, watchItem: store.watchItem(item.id), now });
  const calls = [];
  scanner.notifier.sendSignal = async (s, market, note, { channels }) => {
    calls.push(channels);
    return { channels: calls.length === 1 ? ['bark'] : channels };
  };
  function notify(options) {
    signal.levels.quoteObservedAt = now;
    return scanner.notifyIntraday(signal, options);
  }
  assert.equal(await notify(), false);
  assert.equal((await save(true)).status, 200);
  assert.equal((await get('/api/state')).settings.alertOnIntradayT0, true);
  assert.equal(await notify({ suppressPerSignalAlert: true }), false);
  store.saveSettings({ alertOnWatchlistSignal: false });
  assert.equal(await notify(), false);
  store.saveSettings({ alertOnWatchlistSignal: true });
  assert.deepEqual(await Promise.all([notify(), notify()]), [true, false]);
  now += 30000;
  await save(true);
  assert.equal(await notify(), false);
  now = at('10:05');
  assert.equal(await notify(), true);
  assert.deepEqual(calls, [['bark','pushplus'],['pushplus']]);
  now = at('10:36');
  assert.equal(await notify(), false, '做 T 冷却不能短于 60 分钟');
  const next = store.saveWatchItem({ ...position, id: item.id, expectedRevision: item.decisionRevision,
    positionOpenedAt: '2026-12-16T10:00:00+08:00' });
  signal.levels.decisionRevision = next.decisionRevision;
  assert.equal(await notify(), true);
  assert.deepEqual(calls.at(-1), ['bark','pushplus']);
  scanner.endModeSwitch(true);
  assert.equal(await notify(), false, '切域后当日两次成功额度仍保留');
  store.saveSettings({ intradayT0AlertBudget: { maxSellAlertsPerDay: 3 } });
  const delayed = Promise.withResolvers();
  scanner.notifier.sendSignal = () => delayed.promise;
  const old = notify();
  scanner.endModeSwitch(true);
  delayed.resolve({ channels: ['bark','pushplus'] });
  await old;
  scanner.notifier.sendSignal = async () => ({ channels: ['bark','pushplus'] });
  assert.equal(await notify(), true, '旧通道迟到的回执不能污染新通道');
  assert.equal(await notify(), false);
  now = at('14:57');
  assert.equal(await notify(), false);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM alert_state').get().n, 0);
});

test('T12 收盘计划和手动验准独立计时，停用计划无隐式启动，切域清理', async t => {
  const { store, scanner, get, post } = await fixture(t, () => at('15:10'));
  const close = store.plan('plan-close');
  assert.equal(close.cronExpression, '10 15 * * 1-5');
  for (const p of store.listPlans()) store.savePlan({ ...p, enabled: false });
  assert.equal((await get('/api/state')).scorecardRun, null);
  assert.equal(store.duePlans(at('15:10')).length, 0);
  scanner.scanNow = async () => ({ targets: [], errors: [] });
  await scanner.runCronPlan(store.savePlan(close), at('15:10'));
  const last = () => get('/api/state').then(s => s.scorecardRun);
  assert.deepEqual(await last(), { status: 'empty', trigger: 'plan', completedAt: new Date(at('15:10')).toISOString() });
  let forced = false;
  store.listSignalsForEvaluation = (_, options) => {
    forced = options.forceRecalc;
    return [{ id: 'scorecard-sample', price: 15, action: 'buy', targetKey: stock.secid, targetKind: 'stock', targetName: stock.name, capturedAt: '2026-12-07T15:00:00+08:00' }];
  };
  scanner.collector.collectDailyKline = async () => { throw new Error('未核验'); };
  await post('/api/scorecard/evaluate', {});
  assert.ok(forced);
  assert.equal((await last()).trigger, 'manual');
  assert.equal((await last()).status, 'failed');
  assert.match((await last()).reason, /日线/);
  scanner.collector.collectDailyKline = async (sym, limit, { adjust }) => {
    if (adjust === 'qfq') throw new Error('前复权不可用');
    return bars;
  };
  await post('/api/scorecard/evaluate', {});
  assert.equal((await last()).status, 'partial');
  scanner.collector.collectDailyKline = async () => bars;
  assert.equal((await post('/api/scorecard/evaluate', {})).status, 200);
  assert.equal((await last()).status, 'success');
  scanner.endModeSwitch(true);
  assert.equal(await last(), null);
});

test('T09 浏览器抽屉体检和完整回测分区，只能主动绑定当前自选', { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' }, async t => {
  const now = at('10:00');
  const { store, sandbox, issueLaunchUrl, get } = await fixture(t, () => now, {
    lookupSymbol: async () => ({ name: stock.name, price: 12, quoteDate: day, quoteObservedAt: now }),
    collectBacktestHistory: async () => ({ name: stock.name, bars, rawBars: bars, historyVersion: marketHistoryVersion(daily(stock)),
      benchmarkVersion: marketHistoryVersion(daily(market)), historyEvidence: { marketDailyBars: bars } })
  });
  const item = store.saveWatchItem(stock);
  for (const symbol of [market, item]) publish(store, symbol);
  await waitStudy(get);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(issueLaunchUrl());
  await page.locator('nav [data-view=watchlist]').click();
  await page.locator('button.stock-name[data-detail-watch="' + item.id + '"]').first().click();
  await page.locator('[data-study] table').waitFor();
  assert.equal(await page.locator('[data-study] [data-study-bind]').count(), 0);
  await page.locator('[data-run-study]').click();
  const btn = page.locator('[data-study-bind]').first();
  await btn.waitFor();
  await page.locator('[data-study-plot]').last().click();
  const chosen = await btn.getAttribute('data-study-bind');
  page.on('dialog', d => d.accept());
  await btn.click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  assert.equal(store.watchItem(item.id).preferredStrategy, chosen);
  assert.deepEqual(errors, []);
});

test('T03 首日、覆盖版本、同版本异代码风格切换和来源域独立失效', async t => {
  let now = at('10:00');
  const { store, get } = await fixture(t, () => now);
  const item = store.saveWatchItem({ ...stock, benchmarkCode: 'sh000688' });
  const primary = normalizeSymbol('sh000688', 'index');
  const backup = normalizeSymbol('sh000852', 'index');
  assert.equal(marketHistoryVersion(daily(primary)), marketHistoryVersion(daily(backup)));
  for (const sym of [market, backup, item]) publish(store, sym);
  const first = await waitStudy(get);
  now += 1000;
  publish(store, primary);
  const current = await waitStudy(get, s => s?.evaluatedAt === now);
  assert.notEqual(current.generation, first.generation);
  const read = async () => (await get('/api/state')).autoBacktests[item.secid];
  now += 1000;
  await store.withMarketPriceCheck(primary, store.activeSourceDomain, () => {}, async check => {
    check.invalidate = true;
    try {
      for (let i = 0; i < 2; i++) {
        const summary = await read();
        assert.equal(summary.status, 'partial');
        assert.equal(summary.strategies.find(s => s.strategyId === 'atr_vol_trend').totalReturnPct, undefined);
      }
    } finally { check.invalidate = false; }
  });
  assert.equal((await read()).generation, current.generation);
  publish(store, item, daily(item, bars.slice(10)));
  const shorter = await waitStudy(get, s => s?.period?.tradingDays === 290);
  assert.notEqual(shorter.generation, current.generation);
  now += 1000;
  publish(store, item, { ...daily(item, bars.slice(10)), coverageRevision: 1 });
  const restored = await waitStudy(get, s => s?.evaluatedAt === now);
  assert.notEqual(restored.generation, shorter.generation);
  store.syncMarketMode(store.activeSourceDomain === 'gateway' ? 'sandbox' : 'gateway');
  assert.equal((await read()).status, 'pending_history');
  store.saveWatchItem({ ...stock, id: item.id, expectedRevision: item.decisionRevision, enabled: false });
  assert.equal(await read(), undefined);
});

test('当日成交必须有当前交易日历下的最新双源定稿，拒绝时保持持仓原样', async t => {
  const { store, post } = await fixture(t, () => at('10:00'));
  const item = store.saveWatchItem({ ...stock, positionStatus: 'holding', costPrice: 10, holdingShares: 200,
    positionOpenedAt: '2026-12-01T10:00:00+08:00' });
  const trade = operation => post('/api/watchlist/position', { id: item.id, decisionRevision: item.decisionRevision,
    expectedTradeDate: day, operation, executionShares: operation === 'close' ? 200 : 100, executionPrice: '12' });
  for (const invalid of [daily(stock, bars.slice(0,-2)), { finalizedVendors: ['sina','sina'] },
    { finalizedDate: bars.at(-2).date }, { proofCalendar: JSON.stringify(['2026-12-10']) }]) {
    publish(store, item, invalid);
    assert.ok(store.readMarketHistory(item.tencentCode).valid);
    for (const op of ['add','reduce','close']) {
      const res = await trade(op);
      assert.equal(res.status, 409);
      assert.equal((await res.json()).code, 'trade_basis_pending');
    }
    assert.deepEqual(store.watchItem(item.id), item);
  }
  publish(store, item);
  assert.equal((await trade('reduce')).status, 200);
});

test('日内观察价差随大盘和个股核验资格暂停，展示参考价不能用于对照', async t => {
  const now = at('10:00');
  const { store, scanner, get } = await fixture(t, () => now, {
    collectTargetBundle: async w => ({ capturedAt: new Date(now).toISOString(), watchItem: w,
      quote: { ...bars.at(-1), price: 15, prevClose: 15, name: w.name, quoteDate: day, quoteObservedAt: now },
      dailyKline: bars, volumePriceDailyKline: bars, dailyKlineAligned: true,
      marketHistoryRevision: 1, marketHistoryLastDate: D, marketHistorySourceDomain: 'sandbox', announcements: [] })
  });
  const item = store.saveWatchItem({ ...stock, positionStatus: 'holding', holdingShares: 200, costPrice: 15,
    positionOpenedAt: '2026-12-01T10:00:00+08:00' });
  for (const sym of [item, market]) publish(store, sym);
  scanner.currentIntraday = () => ({ status: 'eligible', available: true, action: 't_sell', reason: '受控触发' });
  await scanner.scanSingleTarget(item.id);
  const data = await get('/api/state');
  const raw = data.latestSignals[item.secid];
  assert.equal(data.intradayT0Events[0].changePct, 0);
  const compare = (levels, status = {}) => scanner.intradayEvents(data.watchlist, {
    [item.secid]: { ...raw, price: 16.5, quoteCurrent: true, referenceQuoteCurrent: true, levels: { ...raw.levels, ...levels } }
  }, now, [], { targetDataErrors: {}, ...status })[0];
  assert.equal(compare({}).changePct, 10);
  for (const flag of ['quoteUnverified','positionQuotePending','quoteTradePending']) {
    assert.equal(compare({ [flag]: true }).changePct, null);
  }
  assert.equal(compare({}, { marketDecisionError: '大盘暂停' }).comparedAt, null);
  scanner.marketDataError = '大盘暂停';
  assert.equal((await get('/api/state')).intradayT0Events[0].changePct, null);
});

test('停用自选可打开详情、只读回测和手动记账，无自动成绩和绑定许可', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async t => {
  const { store, get, sandbox, issueLaunchUrl } = await fixture(t, () => at('10:00'), {
    collectBacktestHistory: async () => ({ name: stock.name, bars, rawBars: bars, historyVersion: marketHistoryVersion(daily(stock)),
      benchmarkVersion: marketHistoryVersion(daily(market)), historyEvidence: { marketDailyBars: bars } })
  });
  const item = store.saveWatchItem({ ...stock, positionStatus: 'holding', enabled: false, holdingShares: 100, costPrice: 12,
    positionOpenedAt: '2026-12-01T10:00:00+08:00' });
  for (const sym of [item, market]) publish(store, sym);
  assert.equal((await get('/api/state')).autoBacktests[item.secid], undefined);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(issueLaunchUrl());
  await page.locator('nav [data-view=positions]').click();
  await page.locator('button.stock-name[data-detail-watch="' + item.id + '"]').click();
  await page.locator('[data-live]').getByText(/已停用监控/).waitFor();
  assert.ok(await page.locator('[data-full-backtest]').isEnabled());
  const response = page.waitForResponse('**/api/backtest/run');
  await page.locator('[data-run-study]').click();
  const result = await (await response).json();
  assert.equal(result.canBind, false);
  assert.ok(result.results.every(s => !s.bindingToken));
  await page.locator('[data-study-plot]').first().waitFor();
  assert.equal(await page.locator('[data-study-bind]').count(), 0);
  await page.locator('[data-entry]').click();
  await page.locator('[name=executionPrice]').fill('11');
  await page.locator('[name=executionShares]').fill('100');
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({ state:'hidden' });
  assert.equal(store.watchItem(item.id).holdingShares, 200);
  assert.equal(store.watchItem(item.id).enabled, 0);
});
