import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKTEST_STRATEGIES, compareAllStrategies } from '../src/backtester.js';
import { normalizeSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { marketHistoryVersion } from '../src/market/history.js';
import { DAILY_STRATEGY_IDS, invalidateAtrBacktest, pickMatrixWinner, sortBacktestResults } from '../public/views/backtest.js';
import { GLOSSARY, infoTip, STRATEGY_SHORT_NAMES, strategyTip } from '../public/views/shared.js';
import { builtInExchangeHolidays } from '../src/tradingClock.js';
import { createApi, createTransport } from '../public/api.js';

const closedDays = new Set(builtInExchangeHolidays());

test('控制台 API 使用具名调用并保留查询、授权、离线和错误契约', async () => {
  const saved = new Map();
  const requests = [];
  const errors = [];
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) };
  const transport = createTransport({ storage, fetchImpl: async (path, request) => {
    requests.push({ path, ...request });
    if (path === '/api/session') return Response.json({ session: 'test-session' });
    if (path === '/api/scan/now') return Response.json({ code: 'session_required', error: '已失效' }, { status: 401 });
    return Response.json({ ok: true });
  } });
  let offline = false;
  const api = createApi(transport, { beforeCommand() { if (offline) throw new Error('只读'); }, onError: error => errors.push(error) });
  await transport.bootstrapSession('launch');
  const signal = AbortSignal.timeout(1000);
  await api.getState({ reviewDate: '2026-06-01', health: true, signal });
  await api.getBacktestVersions(['SH600000', 'SZ159915'], { benchmarkCode: 'sh000300' });
  await api.saveWatchItem({ code: '600000', decisionRevision: 0 });
  assert.deepEqual(requests.map(({ path, method }) => [method, path]), [
    ['POST', '/api/session'],
    ['GET', '/api/state?health=1&reviewDate=2026-06-01'],
    ['GET', '/api/backtest/version?code=SH600000&code=SZ159915&benchmarkCode=sh000300'],
    ['POST', '/api/watchlist/save']
  ]);
  assert.equal(requests[1].signal, signal);
  assert.equal(requests[1].headers.Authorization, 'Bearer test-session');
  assert.deepEqual(JSON.parse(requests[3].body), { code: '600000', decisionRevision: 0 });
  offline = true;
  await assert.rejects(api.scanNow(), /只读/);
  assert.equal(requests.length, 4);
  offline = false;
  await assert.rejects(api.scanNow(), { status: 401, code: 'session_required' });
  assert.equal(saved.size, 0);
  assert.equal(errors.length, 2);

  const adapter = { request: async args => args };
  assert.deepEqual(await createApi(createTransport({ adapter })).getDailyReview('2026-06-01'), {
    method: 'GET', path: '/api/review/daily?date=2026-06-01', body: undefined, signal: undefined
  });

  // Remote HTTP 传输适配器：URL 归一化、按源持久化会话与 401 清理
  const remoteStore = new Map();
  const remoteStorage = {
    getItem: k => remoteStore.get(k),
    setItem: (k, v) => remoteStore.set(k, v),
    removeItem: k => remoteStore.delete(k)
  };
  const remoteCalls = [];
  const remoteTransport = createTransport({
    baseUrl: 'https://pulse.example.ts.net///',
    storage: remoteStorage,
    fetchImpl: async (url, req) => {
      remoteCalls.push({ url, ...req });
      if (url.endsWith('/api/session')) return Response.json({ session: 'remote-jwt-1' });
      if (url.endsWith('/api/scan/now')) return Response.json({ code: 'session_required', error: '过期' }, { status: 401 });
      return Response.json({ watchlist: [] });
    }
  });
  assert.equal(remoteTransport.mode, 'remote-http');
  await remoteTransport.bootstrapSession('remote-secret-token');
  assert.equal(remoteStore.get('finsoft_remote_session:https://pulse.example.ts.net'), 'remote-jwt-1');
  const remoteApi = createApi(remoteTransport);
  await remoteApi.getState();
  assert.equal(remoteCalls[1].url, 'https://pulse.example.ts.net/api/state');
  assert.equal(remoteCalls[1].headers.Authorization, 'Bearer remote-jwt-1');
  await assert.rejects(remoteApi.scanNow(), { status: 401, code: 'session_required' });
  assert.equal(remoteStore.size, 0);
  assert.throws(() => createTransport({ baseUrl: 'javascript:alert(1)', storage: remoteStorage }), /HTTP/);
});

function syntheticDailyBars(count = 130, base = 10, trend = 0.0025) {
  const bars = [];
  const start = new Date('2026-01-05T00:00:00Z');
  let price = base;
  while (bars.length < count) {
    const day = start.getUTCDay();
    const date = start.toISOString().slice(0, 10);
    if (day !== 0 && day !== 6 && !closedDays.has(date)) {
      const idx = bars.length;
      const wave = Math.sin(idx / 6) * 0.018;
      const open = +(price * (1 + wave * 0.25)).toFixed(3);
      const close = +(price * (1 + trend + wave)).toFixed(3);
      const high = +(Math.max(open, close) * 1.015).toFixed(3);
      const low = +(Math.min(open, close) * 0.985).toFixed(3);
      bars.push({
        date,
        open,
        high,
        low,
        close,
        volume: Math.round(1200000 * (1 + 0.4 * Math.abs(Math.sin(idx / 4)))),
        amount: Math.round(close * 1200000)
      });
      price = close;
    }
    start.setUTCDate(start.getUTCDate() + 1);
  }
  return bars;
}

test('移动端 Chrome 底部导航、全屏弹窗、触控图表与前后台离线切换', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-mobile-'));
  const app = await startApp({ root, port: 0, marketMode: 'sandbox', autoSchedule: false, autoDailyReview: false });
  let browser;
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.clock.install();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      let hidden = false;
      Object.defineProperty(document, 'hidden', { get: () => hidden });
      window.setTestVisibility = next => {
        hidden = next;
        document.dispatchEvent(new Event('visibilitychange'));
      };
    });
    let stateReads = 0;
    let disconnected = false;
    await page.route('**/api/state*', route => {
      stateReads++;
      return disconnected ? route.abort('failed') : route.continue();
    });
    await page.goto(app.launchUrl);
    await page.locator('#btn-scan-now').waitFor();

    const nav = page.locator('nav');
    assert.equal(await nav.evaluate(el => getComputedStyle(el).position), 'fixed');
    assert.equal(await nav.locator('button:visible').count(), 5);
    assert.ok(await nav.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.equal(await page.locator('#workspace [style]').count(), 0);
    const navBox = await nav.boundingBox();
    assert.ok(Math.abs(navBox.y + navBox.height - 844) < 2);

    await page.evaluate(() => window.setTestVisibility(true));
    const readsWhileHidden = stateReads;
    await page.clock.runFor(16_000);
    assert.equal(stateReads, readsWhileHidden);
    let resume = page.waitForResponse('**/api/state');
    await page.evaluate(() => window.setTestVisibility(false));
    await resume;
    assert.equal(stateReads, readsWhileHidden + 1);
    await page.evaluate(() => { window.setTestVisibility(true); window.setTestVisibility(false); });
    await page.clock.runFor(250);
    assert.equal(stateReads, readsWhileHidden + 1);
    resume = page.waitForResponse('**/api/state');
    await page.clock.runFor(1000);
    await resume;

    disconnected = true;
    await page.clock.fastForward(60_000);
    await page.locator('#offline-status').waitFor();
    assert.match(await page.locator('#offline-status').textContent(), /只读缓存.*上次同步/);
    let scanCommands = 0;
    await page.route('**/api/scan/now', route => { scanCommands++; return route.abort(); });
    await page.locator('#btn-scan-now').tap();
    await page.locator('#notice').getByText(/只能查看上次同步的数据/).waitFor();
    assert.equal(scanCommands, 0);
    disconnected = false;
    await page.clock.fastForward(60_000);
    await page.locator('#offline-status').waitFor({ state: 'hidden' });

    await nav.locator('[data-view="settings"]').tap();
    const oldStateFetched = Promise.withResolvers();
    const deliverOldState = Promise.withResolvers();
    await page.route('**/api/state', async route => {
      const response = await route.fetch();
      oldStateFetched.resolve();
      await deliverOldState.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await nav.locator('[data-view="dashboard"]').tap();
    await oldStateFetched.promise;
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.locator('#offline-status').waitFor();
    const offlineMessage = await page.locator('#offline-status').textContent();
    const lateResponse = page.waitForResponse('**/api/state');
    deliverOldState.resolve();
    await (await lateResponse).finished();
    await page.locator('#btn-scan-now').tap();
    await page.locator('#notice').getByText(/只能查看上次同步的数据/).waitFor();
    assert.equal(await page.locator('#offline-status').textContent(), offlineMessage);
    assert.equal(await page.locator('.connection.online').count(), 0);
    assert.equal(scanCommands, 0);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.clock.runFor(1000);
    await page.locator('#offline-status').waitFor({ state: 'hidden' });

    await nav.locator('[data-view="positions"]').tap();
    await page.locator('#btn-add-watch').tap();
    const dialog = await page.locator('#editor').boundingBox();
    assert.ok(Math.abs(dialog.width - 390) < 2 && Math.abs(dialog.height - 844) < 2);
    const afterClose = page.waitForResponse('**/api/state');
    await page.locator('#editor .cancel').tap();
    await afterClose;

    const bars = syntheticDailyBars();
    const result = compareAllStrategies({ bars, symbol: normalizeSymbol('600000'), includeChart: true });
    await page.route('**/api/backtest/run', route => route.fulfill({ json: { ...result, canBind: false, timeframe: 'day' } }));
    await page.locator('[data-subview="watchlist"]').tap();
    await page.locator('[data-detail-watch]').first().tap();
    await page.locator('[data-full-backtest]').tap();
    await page.locator('#bt-form [name="code"]').fill('SH600000');
    await page.locator('#bt-form button[type="submit"]').tap();
    await page.locator('[data-bt-strat]').first().tap();
    const chart = page.locator('#bt-kline-box .kline-canvas');
    await chart.locator('canvas').first().waitFor();
    await chart.scrollIntoViewIfNeeded();
    const stage = await chart.boundingBox();
    assert.ok(stage.width <= 390);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const divider = chart.locator('.kline-sample-divider');
    const dividerLeft = await divider.evaluate(el => el.style.left);
    assert.ok(dividerLeft);
    const cdp = await page.context().newCDPSession(page);
    const y = Math.round(stage.y + 90);
    const x = Math.round(stage.x + 60);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let offset = 25; offset <= 125; offset += 25) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + offset, y }] });
      await page.clock.runFor(24);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForFunction(left => {
      const marker = document.querySelector('#bt-kline-box .kline-sample-divider');
      return marker && (marker.hidden || marker.style.left !== left);
    }, dividerLeft);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('DAILY_STRATEGY_IDS, STRATEGY_SHORT_NAMES, and GLOSSARY stay in sync with BACKTEST_STRATEGIES', () => {
  const backendIds = BACKTEST_STRATEGIES.map(s => s.id);
  assert.deepEqual(DAILY_STRATEGY_IDS, backendIds);
  for (const id of backendIds) {
    assert.ok(STRATEGY_SHORT_NAMES[id], `missing short name for ${id}`);
    assert.ok(GLOSSARY[`strat:${id}`], `missing plain-language tooltip for ${id}`);
  }
  const html = infoTip('rsrs', 'RSRS');
  assert.match(html, /class="info-tip"/);
  assert.match(html, /data-tip=/);
  assert.equal(/\bstyle\s*=/i.test(html), false);
  assert.equal(infoTip('strat:unknown'), '');
  assert.match(strategyTip('unknown', '新策略', '策略自身说明'), /策略自身说明/);
});

test('失效风格证据同时撤销ATR 波动吊灯绑定和最优高亮，即使旧对象已无 token', () => {
  const atr = { strategyId: 'atr_vol_trend', bindingToken: null, inSampleRankScore: 100 };
  const best = { strategyId: 'asymmetric_reentry', bindingToken: 'keep', inSampleRankScore: 90 };
  const next = { strategyId: 'vp_mean_reversion', inSampleRankScore: 70 };
  const data = { bestStrategyId: atr.strategyId, styleHistoryVersion: 'expired', results: [atr, best, next] };
  invalidateAtrBacktest(data);
  assert.equal(data.styleHistoryVersion, null);
  assert.equal(data.bestStrategyId, 'asymmetric_reentry');
  assert.equal(best.bindingToken, 'keep');
  assert.ok(atr.inSampleUnavailableReason);
  assert.ok(atr.comparisonUnavailableReason);
  const reduced = { bestStrategyId: atr.strategyId, styleHistoryVersion: 'expired', results: [atr, best] };
  invalidateAtrBacktest(reduced);
  assert.equal(reduced.bestStrategyId, null);
  assert.equal(best.bindingToken, 'keep');
});

test('pickMatrixWinner selects expected champion across highlight criteria and respects canCompare', () => {
  const sample = {
    bestStrategyId: 'vp_mean_reversion',
    historyCoverage: { canCompare: true },
    results: [
      { strategyId: 'vp_mean_reversion', totalReturnPct: 14, oosReturnPct: 5, excessReturnPct: 4, maxDrawdownPct: 6, sharpe: 1.4 },
      { strategyId: 'asymmetric_reentry', totalReturnPct: 22, oosReturnPct: 3, excessReturnPct: 12, maxDrawdownPct: 14, sharpe: 1.1 },
      { strategyId: 'atr_vol_trend', totalReturnPct: 9, oosReturnPct: 8.5, excessReturnPct: -1, maxDrawdownPct: 3.2, sharpe: 0.9 }
    ]
  };
  assert.equal(pickMatrixWinner(sample, 'best'), 'vp_mean_reversion');
  assert.equal(pickMatrixWinner(sample, 'totalReturnPct'), 'asymmetric_reentry');
  assert.equal(pickMatrixWinner(sample, 'oosReturnPct'), 'atr_vol_trend');
  assert.equal(pickMatrixWinner(sample, 'minDrawdown'), 'atr_vol_trend');
  assert.equal(pickMatrixWinner({ ...sample, historyCoverage: { canCompare: false } }, 'totalReturnPct'), '');
  const tied = { ...sample, bestStrategyId: null, results: sample.results.map(result => ({
    ...result, maxDrawdownPct: 0, totalReturnPct: 0, oosReturnPct: 0
  })) };
  for (const metric of ['totalReturnPct', 'oosReturnPct', 'minDrawdown']) assert.equal(pickMatrixWinner(tied, metric), '');
  assert.deepEqual(sortBacktestResults([
    { maxDrawdownPct: null }, { maxDrawdownPct: NaN }, { maxDrawdownPct: 3 }, { maxDrawdownPct: 2 }
  ], { key: 'maxDrawdownPct', dir: 'asc' }).map(item => item.maxDrawdownPct), [2, 3, null, NaN]);
});

test('矩阵所有排名标准至少需要两套合格策略，平盘无基准时不产生冠军', () => {
  const bars = syntheticDailyBars(110).map(({ date, volume }) => ({ date, open: 10, close: 10, high: 10, low: 10, volume }));
  const actual = compareAllStrategies({ bars, symbol: { code: '600000', kind: 'stock' } });
  const first = actual.results.find(row => row.strategyId === 'asymmetric_reentry');
  const bollV2 = actual.results.find(row => row.strategyId === 'boll_top_bottom_v2');
  assert.equal(actual.historyCoverage.canCompare, true);
  assert.equal(actual.bestStrategyId, null);
  assert.deepEqual(actual.results.filter(row => !row.comparisonUnavailableReason), [first, bollV2]);

  for (const [mode, metric] of [['best', 'inSampleRankScore'], ['totalReturnPct', 'totalReturnPct'],
    ['excessReturnPct', 'excessReturnPct'], ['oosReturnPct', 'oosReturnPct'], ['minDrawdown', 'maxDrawdownPct']]) {
    assert.equal(pickMatrixWinner(actual, mode), '', mode);
    assert.equal(pickMatrixWinner({ ...actual, bestStrategyId: first.strategyId, results: [first] }, mode), '', mode);
    assert.equal(pickMatrixWinner({ ...actual, results: [] }, mode), '', mode);
    const second = { ...first, strategyId: 'vp_mean_reversion', [metric]: mode === 'minDrawdown' ? 1 : -1 };
    assert.equal(pickMatrixWinner({ ...actual, bestStrategyId: first.strategyId, results: [first, second] }, mode), first.strategyId, mode);
    assert.equal(pickMatrixWinner({ ...actual, results: [first, { ...second, [metric]: first[metric] }] }, mode), '', mode);
  }
});

test('Chrome UI: ⓘ tooltips, watchlist inline strategy switcher, cross-page jump, OOS split line, and watchlist × all-algorithms matrix', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-ui-matrix-'));
  const marketBars = syntheticDailyBars(360, 3200, 0.0012);
  const etfBars = syntheticDailyBars(360, 1.15, 0.0022);
  const stockBars = syntheticDailyBars(360, 24.5, 0.0018);
  const lastDate = marketBars.at(-1).date;
  const now = new Date(`${lastDate}T15:30:00+08:00`).getTime();
  const quoteFor = (bar, name) => ({
    name,
    price: bar.close,
    prevClose: bar.open,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    pctChange: +(((bar.close / bar.open) - 1) * 100).toFixed(2),
    change: +(bar.close - bar.open).toFixed(3),
    volume: bar.volume,
    amount: bar.amount,
    quoteDate: lastDate,
    quoteTime: '15:00:00',
    quoteObservedAt: new Date(`${lastDate}T15:00:00+08:00`).getTime()
  });

  const styleIndex = { secid: '1.000300', tencentCode: 'sh000300', kind: 'index' };
  let includeStyle = false;
  let delayedHistory = null;
  const app = await startApp({
    root,
    port: 0,
    autoSchedule: false,
    compatLegacy: true,
    collectorFactory: (_sandbox, store) => ({
      now: () => now,
      lookupSymbol: async (_secid, tencentCode) => {
        if (tencentCode === 'sh512880') return quoteFor(etfBars.at(-1), '证券ETF');
        return quoteFor(stockBars.at(-1), '测试银行');
      },
      rebuildTargetKlines: async symbol => {
        const history = store.readMarketHistory(symbol.tencentCode);
        store.publishMarketHistory(symbol, finalizedTestHistory({ ...history, priceRevision: history.priceRevision + 1,
          revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] }));
        return { symbol, dailyQfqCount: history.adjusted.length };
      },
      collectBacktestHistory: async symbol => {
        if (delayedHistory) {
          delayedHistory.started.resolve();
          await delayedHistory.release.promise;
        }
        const series = symbol.tencentCode === 'sh512880' ? etfBars : stockBars;
        store.publishMarketHistory({ tencentCode: 'sh000001', kind: 'index' }, finalizedTestHistory({
          raw: marketBars, adjusted: marketBars, priceRevision: 1, kind: 'index',
          revisionDates: [], highRevisionDates: [], calendarRevisionDates: []
        }));
        store.publishMarketHistory(symbol, finalizedTestHistory({
          raw: series, adjusted: series, priceRevision: 1, kind: symbol.kind,
          revisionDates: [], highRevisionDates: [], calendarRevisionDates: []
        }));
        const withStyle = includeStyle && symbol.tencentCode === 'sh512880';
        if (withStyle) store.publishMarketHistory(styleIndex, finalizedTestHistory({
          raw: marketBars, adjusted: marketBars, priceRevision: 1, kind: 'index',
          finalizedDate: lastDate, finalizedVendors: ['tencent', 'sina'],
          revisionDates: [], highRevisionDates: [], calendarRevisionDates: []
        }));
        return {
          symbol,
          name: symbol.tencentCode === 'sh512880' ? '证券ETF' : '测试银行',
          bars: series,
          rawBars: series,
          historyEvidence: { marketDailyBars: marketBars, styleMarketDailyBars: withStyle ? marketBars : null },
          styleBenchmark: withStyle ? { effectiveCode: 'sh000300', name: '沪深300', available: true,
            version: marketHistoryVersion(store.readMarketHistory('sh000300'), lastDate, { requireDualSource: true }) } : null,
          historyVersion: marketHistoryVersion(store.readMarketHistory(symbol.tencentCode)),
          benchmarkVersion: marketHistoryVersion(store.readMarketHistory('sh000001'))
        };
      }
    })
  });

  let browser;
  try {
    const etfItem = app.store.saveWatchItem({
      code: '512880', market: 'SH', secid: '1.512880', tencentCode: 'sh512880',
      name: '证券ETF', kind: 'etf', enabled: true, preferredStrategy: 'auto'
    });
    app.store.saveWatchItem({
      code: '600000', market: 'SH', secid: '1.600000', tencentCode: 'sh600000',
      name: '测试银行', kind: 'stock', enabled: true, preferredStrategy: 'auto'
    });

    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage({ viewport: { width: 1150, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.clock.install();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', ev => {
        window.__cspViolations.push(`${ev.violatedDirective}:${ev.blockedURI || 'inline'}`);
      });
    });

    await page.goto(app.launchUrl);
    await page.locator('#btn-scan-now').waitFor();

    // 折叠费用项校验失败时先展开，再由浏览器定位原字段。
    await page.locator('nav [data-view="backtest"]').click();
    await page.locator('#bt-form [name="code"]').fill('SH512880');
    const testCollapsedCommission = async (form, detailId) => {
      const details = page.locator(`[data-detail-id="${detailId}"]`);
      const minimum = page.locator(`${form} [name="minCommission"]`);
      if (!await details.evaluate(el => el.open)) await details.locator('summary').click();
      await minimum.fill('-5');
      await details.locator('summary').click();
      await page.locator(form).evaluate(el => el.requestSubmit());
      assert.equal(await details.evaluate(el => el.open), true);
      assert.equal(await minimum.evaluate(el => el === document.activeElement && !el.validity.valid), true);
      await minimum.fill('');
      await details.locator('summary').click();
    };
    await testCollapsedCommission('#bt-form', 'bt-cost-fold');
    await page.locator('[data-subview="rotation"]').click();
    await testCollapsedCommission('#rot-form', 'rot-cost-fold');
    await page.locator('[data-subview="backtest"]').click();
    await page.locator('nav [data-view="dashboard"]').click();

    // 1. ⓘ 专业术语悬停说明（零 CSP 报错、内容准确）
    const tipIcon = page.locator('.info-tip').first();
    await tipIcon.hover();
    const floatingTip = page.locator('#floating-tip');
    await floatingTip.waitFor({ state: 'visible' });
    assert.match(await floatingTip.textContent(), /大盘多维评分/);
    await tipIcon.click();
    await page.locator('h1').hover();
    assert.equal(await floatingTip.isVisible(), true);
    await tipIcon.click();
    await floatingTip.waitFor({ state: 'hidden' });

    // 推送请求跨轮询保留禁用和请求锁，测试不发出真实简报。
    const postStarted = Promise.withResolvers();
    const allowPost = Promise.withResolvers();
    let sends = 0;
    await page.route('**/api/mail/summary', async route => {
      sends++;
      postStarted.resolve();
      await allowPost.promise;
      await route.fulfill({ json: { sent: true, channels: ['smtp', 'bark'], failed: ['wxpusher:简报超时'],
        fallbackCount: 0, fallbackFailed: ['测试标的 bark:发送失败'], fallbackDeferred: ['另一标的 bark'] } });
    });
    try {
      await page.locator('#btn-send-summary').click();
      await postStarted.promise;
      const refreshed = page.waitForResponse('**/api/state');
      await page.clock.fastForward(60_000);
      await refreshed;
      await page.locator('#btn-send-summary:disabled').waitFor();
      assert.equal(sends, 1);
    } finally {
      allowPost.resolve();
    }
    await page.locator('#btn-send-summary:not(:disabled)').waitFor();
    const partialSummary = page.locator('#notice.error');
    await partialSummary.waitFor({ state: 'visible' });
    assert.match(await partialSummary.textContent(), /即时简报部分送达.*wxpusher.*测试标的 bark.*另一标的 bark/);
    await page.unroute('**/api/mail/summary');
    await page.route('**/api/mail/summary', route => route.fulfill({ json: { sent: true, channels: ['bark'] } }));
    await page.locator('#btn-send-summary').click();
    const summarySuccess = page.getByText('即时汇总简报已推送', { exact: true });
    await summarySuccess.waitFor({ state: 'visible' });
    assert.equal(await summarySuccess.getAttribute('class'), 'notice');

    // 2. 自选页：内联策略切换 + 无重复成本价 + 点击「回测」跨页自动回测
    await page.locator('nav [data-view="positions"]').click();
    await page.locator('[data-subview="watchlist"]').click();
    const etfRow = page.getByRole('row', { name: /证券ETF/ });
    assert.equal(await etfRow.getByText('成本价：').count(), 0);
    await etfRow.locator('details.action-menu summary').click();
    const stratSelect = etfRow.locator('[data-quick-strategy]');
    await page.route('**/api/watchlist/strategy', route => route.fulfill({
      status: 400, json: { code: 'invalid_request', error: '受控保存失败' }
    }), { times: 1 });
    await stratSelect.selectOption('vp_mean_reversion');
    await page.getByText('受控保存失败').waitFor();
    assert.equal(await stratSelect.inputValue(), 'auto');
    assert.equal(app.store.watchItem(etfItem.id).preferredStrategy, 'auto');
    await stratSelect.selectOption('vp_mean_reversion');
    await page.getByText(/实盘策略切换为/).waitFor();
    assert.equal(app.store.watchItem(etfItem.id).preferredStrategy, 'vp_mean_reversion');
    // 点击 Toast 立即关闭
    await page.locator('#notice').click();
    await page.locator('#notice').waitFor({ state: 'hidden' });

    // 点击行内「回测」按钮跨页跳转并自动执行单标回测，检验 70%/30% OOS 分割线、离线 K 线图与静态署名
    const dashboardRun = page.waitForResponse('**/api/backtest/run');
    await etfRow.getByRole('button', { name: '回测', exact: true }).click();
    const dashboardResult = await (await dashboardRun).json();
    await page.getByText(/回测完成：证券ETF/).waitFor();
    assert.equal(await page.locator('.svg-oos-band').count(), 1);
    assert.equal(await page.locator('.svg-split-line').count(), 1);
    await page.locator('#bt-kline-box .kline-canvas canvas').first().waitFor();
    assert.equal(dashboardResult.chart.priceTick, 0.001);
    const lastEtfBar = dashboardResult.chart.bars.at(-1);
    assert.ok((await page.locator('.kline-readout').textContent()).includes(`收 ${lastEtfBar.close.toFixed(3)}`));
    assert.match(await page.locator('#bt-kline-box .kline-attribution').textContent(), /TradingView Lightweight Charts/);
    await page.locator('#bt-kline-box .kline-sample-divider').waitFor();
    const bollingerLayer = page.locator('#bt-kline-box [data-chart-layer="boll"]');
    assert.equal(await bollingerLayer.isChecked(), false);
    await bollingerLayer.check();
    assert.equal(await bollingerLayer.isChecked(), true);
    const tradedStrategy = dashboardResult.results.find(result => result.trades.length && result.markers?.length);
    assert.ok(tradedStrategy, '图表用例必须有实际成交及标记');
    await page.locator('[data-bt-strat="' + tradedStrategy.strategyId + '"]').click();
    const tradeDate = page.locator('[data-chart-trade]').first();
    assert.ok(await tradeDate.count(), '已成交策略必须提供图表定位按钮');
    const date = await tradeDate.getAttribute('data-chart-trade');
    await tradeDate.click();
    assert.ok((await page.locator('.kline-readout').textContent()).startsWith(date));
    assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
    await page.locator('[data-bt-sort="totalReturnPct"]').click();
    assert.match(await page.locator('[data-bt-sort="totalReturnPct"]').textContent(), /▼/);

    const totalWatch = app.store.listWatchlist().filter(w => w.enabled).length;
    // 批量回测保留可核验的区间值，逐指标检查高亮和表尾统计。
    await page.locator('[data-subview="matrix"]').click();
    await page.getByRole('heading', { name: '回测矩阵', exact: true }).waitFor();
    assert.equal(await page.locator('nav [aria-current]').getAttribute('data-view'), 'backtest');
    assert.equal(await page.locator('[data-subview=matrix]').getAttribute('aria-pressed'), 'true');
    const batchStarted = Promise.withResolvers();
    const releaseBatch = Promise.withResolvers();
    let batchRequests = 0;
    const countBacktests = request => {
      if (new URL(request.url()).pathname === '/api/backtest/run') batchRequests++;
    };
    page.on('request', countBacktests);
    const withIncompleteVolume = async route => {
      batchStarted.resolve();
      await releaseBatch.promise;
      const response = await route.fetch();
      const result = await response.json();
      const volumeTrend = result.results.find(item => item.strategyId === 'vp_mean_reversion');
      volumeTrend.inSampleUnavailableReason = '';
      volumeTrend.comparisonUnavailableReason = '样本外量价缺失';
      delete volumeTrend.bindingToken;
      const { code } = route.request().postDataJSON();
      if (code === 'SH600000') result.bestStrategyId = 'vp_mean_reversion';
      else if (result.bestStrategyId === 'vp_mean_reversion') result.bestStrategyId = null;
      if (code === 'SH512880') {
        for (const item of result.results.filter(row => row.strategyId !== 'asymmetric_reentry')) {
          item.inSampleUnavailableReason = item.comparisonUnavailableReason = '测试：缺少复盘所需量价';
          delete item.bindingToken;
        }
      }
      await route.fulfill({ response, json: result });
    };
    await page.route('**/api/backtest/run', withIncompleteVolume);
    try {
      await page.locator('#btn-batch-watchlist').click();
      await batchStarted.promise;
      await page.locator('#matrix-form [name="initialCapital"]').fill('10000');
      await page.locator('nav [data-view="positions"]').click();
      await page.locator('[data-subview="watchlist"]').click();
      await etfRow.getByRole('button', { name: '回测', exact: true }).click();
      assert.equal(await page.locator('#bt-form [name="code"]').inputValue(), 'SH512880');
      await page.locator('[data-subview="matrix"]').click();
    } finally {
      releaseBatch.resolve();
    }
    await page.getByText(new RegExp(`自选全算法矩阵生成完成：成功 ${totalWatch} 只`)).waitFor({ timeout: 15_000 });
    await page.unroute('**/api/backtest/run', withIncompleteVolume);
    assert.equal(batchRequests, totalWatch);
    page.off('request', countBacktests);
    assert.equal(await page.locator('#matrix-form [name="initialCapital"]').inputValue(), '10000');
    assert.match(await page.locator('#bt-matrix-section .hint.mb-8').innerText(), /资金 ¥100,000/);
    assert.equal(await page.locator('#bt-matrix-section thead th.matrix-algo-th').count(), BACKTEST_STRATEGIES.length);
    assert.equal(await page.locator('#bt-matrix-section tbody tr').count(), totalWatch);
    const drawdownWinners = await page.locator('#bt-matrix-section .matrix-cell-best').count();
    assert.ok(drawdownWinners > 0 && drawdownWinners <= totalWatch);
    assert.equal(await page.locator('#bt-matrix-section tfoot .matrix-summary-row').count(), 1);
    const volumeTrendFooter = page.locator('#bt-matrix-section tfoot td').nth(DAILY_STRATEGY_IDS.indexOf('vp_mean_reversion') + 1);
    assert.equal(await page.locator('.matrix-cell-best[data-matrix-inspect-strat="vp_mean_reversion"]').count(), 1);
    assert.match(await volumeTrendFooter.innerText(), new RegExp(`最优 1/${totalWatch - 1}`));
    assert.match(await volumeTrendFooter.innerText(), /区间均值 --/);
    const loneCandidate = page.locator('[data-matrix-inspect-secid="1.512880"][data-matrix-inspect-strat="asymmetric_reentry"]');
    const loneFooter = page.locator('#bt-matrix-section tfoot td').nth(DAILY_STRATEGY_IDS.indexOf('asymmetric_reentry') + 1);
    for (const mode of ['totalReturnPct', 'oosReturnPct', 'minDrawdown', 'best']) {
      await page.locator(`[data-matrix-mode="${mode}"]`).click();
      assert.doesNotMatch(await loneCandidate.getAttribute('class'), /matrix-cell-best/);
      assert.match(await loneCandidate.locator('.matrix-cell-ret').innerText(), /%/);
      assert.match(await loneFooter.innerText(), /均收益/);
      assert.doesNotMatch(await loneFooter.innerText(), new RegExp(`最优 \\d+/${totalWatch}(?!\\d)`));
    }

    // 无变化的轮询保留输入控件与横向滚动。断线时降级为历史查看。
    const desktopViewport = page.viewportSize();
    await page.setViewportSize({ width: 540, height: desktopViewport.height });
    const versionResponse = () => page.waitForResponse(response => response.url().includes('/api/backtest/version?'));
    const matrixField = page.locator('#matrix-form [name="initialCapital"]');
    await matrixField.focus();
    await matrixField.evaluate(el => { el.dataset.focusProbe = 'before-poll'; });
    const matrixScroller = page.locator('#bt-matrix-section .table-scroll');
    await matrixScroller.evaluate(el => { el.scrollLeft = 180; });
    const scrollBeforePoll = await matrixScroller.evaluate(el => el.scrollLeft);
    assert.ok(scrollBeforePoll > 0);
    const valid = versionResponse();
    await page.clock.fastForward(60_000);
    await (await valid).finished();
    await page.clock.runFor(50);
    assert.equal(await matrixField.evaluate(el => el === document.activeElement && el.dataset.focusProbe), 'before-poll');
    assert.equal(await matrixScroller.evaluate(el => el.scrollLeft), scrollBeforePoll);
    await page.setViewportSize(desktopViewport);

    await page.route('**/api/state', route => route.abort('failed'));
    await page.clock.fastForward(60_000);
    await page.getByText('本机服务离线，历史结果仅供查看，已暂停排名与绑定。').waitFor();
    assert.equal(await page.locator('.matrix-summary-row, .matrix-cell-best, [data-matrix-bind-secid]').count(), 0);
    assert.ok(await page.locator('[data-matrix-inspect-secid]').count() > 0);
    await page.unroute('**/api/state');
    await page.clock.fastForward(60_000);
    await page.locator('.matrix-summary-row').waitFor();

    // 切换高亮标准到「最低回撤」并点击某单元格查看详情
    await page.locator('[data-matrix-mode="minDrawdown"]').click();
    assert.ok(await page.locator('#bt-matrix-section .matrix-cell-best').count() <= totalWatch);
    assert.equal(await page.locator('.matrix-cell-best[data-matrix-inspect-strat="vp_mean_reversion"]').count(), 0);
    assert.equal(await volumeTrendFooter.innerText(), '--');

    // 旧单标请求继续更新匹配的矩阵行，详情保持用户后来选择的标的和策略。
    await page.locator('nav [data-view="backtest"]').click();
    await page.locator('[data-subview="rotation"]').click();
    await page.locator('[data-subview="matrix"]').click();
    await page.locator('[data-matrix-inspect-secid="1.600000"]').first().click();
    assert.equal(await page.locator('[data-subview="backtest"]').getAttribute('aria-pressed'), 'true');
    await page.getByText(/回测适配诊断 · 测试银行/).waitFor();
    const delayedRunStarted = Promise.withResolvers();
    const releaseDelayedRun = Promise.withResolvers();
    await page.route('**/api/backtest/run', async route => {
      delayedRunStarted.resolve();
      await releaseDelayedRun.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await page.locator('#bt-form button[type="submit"]').click();
      await delayedRunStarted.promise;
      await page.locator('[data-subview="matrix"]').click();
      await page.locator('[data-matrix-inspect-secid="1.512880"][data-matrix-inspect-strat="asymmetric_reentry"]').click();
      await page.getByText(/回测适配诊断 · 证券ETF/).waitFor();
    } finally {
      releaseDelayedRun.resolve();
    }
    await page.locator('#bt-form button[type="submit"]:not(:disabled)').waitFor();
    assert.equal(await page.locator('#bt-form [name="code"]').inputValue(), 'SH512880');
    assert.equal(await page.getByText(/回测适配诊断 · 证券ETF/).count(), 1);
    assert.equal(await page.locator('.row-selected[data-bt-strat="asymmetric_reentry"]').count(), 1);
    await page.locator('[data-subview="matrix"]').click();
    assert.equal(await page.locator('[data-matrix-inspect-secid="1.600000"][data-matrix-inspect-strat="vp_mean_reversion"]')
      .getByText('区间量价缺失 · 区间指标仅供查看').count(), 0);

    await page.locator('[data-matrix-inspect-secid="1.600000"]').first().click();
    await page.getByText(/回测适配诊断 · 测试银行/).waitFor();
    await page.locator('#bt-form [name="initialCapital"]').fill('10000');
    await page.locator('#bt-form [name="days"]').selectOption('180');
    const single = page.waitForResponse('**/api/backtest/run');
    await page.locator('#bt-form button[type="submit"]').click();
    assert.equal((await (await single).json()).costs.initialCapital, 10_000);
    await page.getByText(/初始资金 ¥10,000 ·/).waitFor();
    await page.locator('[data-subview="matrix"]').click();
    await page.locator('[data-matrix-inspect-secid="1.600000"]').first().click();
    await page.getByText(/初始资金 ¥100,000 ·/).waitFor();
    await page.locator('[data-subview="matrix"]').click();

    // 矩阵内直接将测试银行绑定为某策略
    const bindBtn = page.locator('[data-matrix-bind-secid="1.600000"]').first();
    const bindStrat = await bindBtn.getAttribute('data-matrix-bind-strat');
    await bindBtn.click();
    await page.getByText(/已将 测试银行 实盘策略绑定为/).waitFor();
    assert.equal(app.store.findWatchBySecid('1.600000').preferredStrategy, bindStrat);

    app.store.invalidateMarketHistory('sh512880');
    const health = page.waitForResponse(response => response.url().includes('/api/backtest/version?'));
    await page.clock.fastForward(60_000);
    await health;
    const staleCell = page.locator('.matrix-stale [data-matrix-inspect-secid="1.512880"]').first();
    await staleCell.waitFor();
    assert.equal(await page.locator('[data-matrix-bind-secid="1.512880"]').count(), 0);
    await staleCell.click();
    await page.getByText('行情已更新，此结果仅供查看，请重新回测后绑定。').waitFor();
    assert.equal(await page.locator('[data-bind-strat]').count(), 0);
    await page.locator('[data-subview="matrix"]').click();
    const retest = page.waitForRequest('**/api/backtest/run');
    await page.locator(`[data-matrix-retry="${etfItem.id}"]`).click();
    const retryBody = (await retest).postDataJSON();
    assert.equal(retryBody.initialCapital, 100_000);
    assert.equal(retryBody.days, 300);
    await page.getByText('单标矩阵数据已更新').waitFor();

    const removed = app.store.findWatchBySecid('1.600000');
    app.store.deleteWatchItem(removed.id, removed.decisionRevision);
    await page.locator('[data-subview="matrix"]').click();
    const removedRefresh = page.waitForResponse('**/api/state');
    await page.clock.fastForward(60_000);
    await removedRefresh;
    await page.locator('[data-matrix-inspect-secid="1.600000"]').first().waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-matrix-bind-secid="1.600000"]').count(), 0);

    // 重建还在进行时切到矩阵。完成后主动恢复按钮并同步失效标记。
    await page.locator('[data-matrix-inspect-secid="1.512880"]').first().click();
    const rebuildStarted = Promise.withResolvers();
    const releaseRebuild = Promise.withResolvers();
    await page.route('**/api/kline/rebuild', async route => {
      rebuildStarted.resolve();
      await releaseRebuild.promise;
      await route.continue();
    }, { times: 1 });
    try {
      if (!await page.locator('[data-detail-id="bt-troubleshoot"]').evaluate(el => el.open)) {
        await page.locator('[data-detail-id="bt-troubleshoot"] summary').click();
      }
      await page.locator('#btn-bt-rebuild').click();
      await rebuildStarted.promise;
      await page.locator('[data-subview="matrix"]').click();
      await page.locator('#btn-batch-watchlist:disabled').waitFor();
    } finally { releaseRebuild.resolve(); }
    await page.locator('#btn-batch-watchlist:not(:disabled)').waitFor();
    await page.locator('.matrix-stale [data-matrix-inspect-secid="1.512880"]').first().waitFor();

    // 冻结矩阵的 5 元最低佣金，启动 0 元单标后在计算途中改回 5 元。
    includeStyle = true;
    const primed = page.waitForResponse('**/api/backtest/run');
    await page.locator('[data-matrix-retry="' + etfItem.id + '"]').click();
    const primedResult = await (await primed).json();
    assert.equal(primedResult.costs.minCommission, 5);
    assert.ok(primedResult.styleHistoryVersion);
    await page.getByText('单标矩阵数据已更新').waitFor();

    app.store.saveSettings({ tradingCosts: { minCommission: 0 } });
    await page.locator('nav [data-view="backtest"]').click();
    const minCommission = page.locator('#bt-form [name="minCommission"]');
    const minPlaceholder = amount => page.waitForFunction(amount =>
      document.querySelector('#bt-form [name="minCommission"]')?.placeholder?.endsWith(' ' + amount), amount);
    await page.clock.fastForward(60_000);
    await minPlaceholder(0);
    await page.locator('#bt-form [name="code"]').fill('SH512880');
    await page.locator('#bt-form [name="days"]').selectOption('300');
    await page.locator('#bt-form [name="initialCapital"]').fill('100000');
    await page.locator('[data-detail-id="bt-cost-fold"] summary').click();
    await minCommission.fill('');
    delayedHistory = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const inexpensiveRun = page.waitForResponse('**/api/backtest/run');
    try {
      await page.locator('#bt-form button[type="submit"]').click();
      await delayedHistory.started.promise;
      app.store.saveSettings({ tradingCosts: { minCommission: 5 } });
      await page.clock.fastForward(60_000);
      await minPlaceholder(5);
    } finally {
      delayedHistory.release.resolve();
      delayedHistory = null;
    }
    assert.equal((await (await inexpensiveRun).json()).costs.minCommission, 0);
    await page.getByText(/最低佣金 ¥0 .*免五/).waitFor();
    await page.locator('[data-subview="matrix"]').click();
    const styleCell = page.locator('[data-matrix-inspect-secid="1.512880"][data-matrix-inspect-strat="atr_vol_trend"]');
    // 补图直接失败或返回带验证标记的结果时，都复用现有验证弹窗。
    await page.route('**/api/backtest/run', route => route.fulfill({ status: 502,
      json: { code: 'market_verification_required', error: '基准行情需要验证' } }), { times: 1 });
    const openDetailWithVerification = async () => {
      const dialog = page.waitForEvent('dialog', { timeout: 5000 });
      page.once('dialog', confirmation => confirmation.dismiss());
      const [confirmation] = await Promise.all([dialog, styleCell.click()]);
      assert.match(confirmation.message(), /腾讯行情要求浏览器验证/);
    };
    await openDetailWithVerification();
    await page.getByText('基准行情需要验证', { exact: true }).waitFor();
    await page.locator('[data-subview="matrix"]').click();
    await page.route('**/api/backtest/run', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), verificationRequired: true } });
    }, { times: 1 });
    await openDetailWithVerification();
    await page.getByText(/最低佣金 ¥5 ·/).waitFor();
    await page.locator('#bt-kline-box .kline-canvas canvas').first().waitFor();

    // 仅风格基准更新，矩阵保留其余策略，并显示单行重测和准确失效原因。
    await page.locator('[data-subview="matrix"]').click();
    app.store.invalidateMarketHistory('sh000300');
    await page.clock.fastForward(60_000);
    await page.getByText('ATR 波动吊灯基准已更新').waitFor();
    await page.locator('[data-matrix-retry="' + etfItem.id + '"]').waitFor();
    const reason = '风格基准配置或日 K 已更新，请重新回测以绑定ATR 波动吊灯策略';
    assert.equal(await styleCell.getByText(reason, { exact: true }).count(), 1);
    assert.equal(await styleCell.locator('[data-matrix-bind-strat]').count(), 0);
    assert.ok(await page.locator('[data-matrix-bind-secid="1.512880"]').count() > 0);
    await styleCell.click();
    assert.equal(await page.locator('[data-bt-strat="atr_vol_trend"]').getByText(reason, { exact: true }).count(), 1);

    // 离开回测页后无残留 K 线 Canvas，全过程零 CSP 违例、零 pageerror
    await page.locator('nav [data-view="dashboard"]').click();
    assert.equal(await page.locator('.kline-canvas canvas').count(), 0);

    // 空仓提交忽略隐藏的非法仓位输入，账本也清空已有的成本和数量。
    app.store.updateWatchPosition(etfItem.id, { positionStatus: 'holding', holdingShares: 100, costPrice: 1 });
    await page.locator('nav [data-view="positions"]').click();
    const updatedWatchState = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state' && response.ok());
    await page.clock.fastForward(60_000);
    await updatedWatchState;
    const more = page.locator(`[data-detail-id="more-${etfItem.id}"]`);
    await page.locator('tr').filter({ has: more }).getByText('持仓中', { exact: true }).waitFor();
    if (!await more.evaluate(el => el.open)) await more.locator('summary').click();
    await more.getByRole('button', { name: '编辑', exact: true }).click();
    const holdingShares = page.locator('#editor-form [name="holdingShares"]');
    await holdingShares.fill('-100');
    await page.locator('#editor-form [name="positionStatus"]').selectOption('flat');
    assert.equal(await holdingShares.isDisabled(), true);
    const watchResponse = page.waitForResponse('**/api/watchlist/save');
    await page.locator('#editor-submit').click();
    const savedWatch = await watchResponse;
    assert.equal(savedWatch.status(), 200);
    assert.equal(Object.hasOwn(savedWatch.request().postDataJSON(), 'holdingShares'), false);
    assert.equal(Object.hasOwn(savedWatch.request().postDataJSON(), 'costPrice'), false);
    assert.equal(app.store.watchItem(etfItem.id).holdingShares, null);
    assert.equal(app.store.watchItem(etfItem.id).costPrice, null);
    await page.locator('#editor').waitFor({ state: 'hidden' });

    await page.locator('nav [data-view="settings"]').click();
    await page.locator('[data-settings-tab=messages]').click();
    await page.locator('[data-smtp-preset="qq"]').click();
    assert.equal(await page.locator('#settings-dirty-tag').isVisible(), true);
    const confirmation = page.waitForEvent('dialog').then(async dialog => {
      assert.match(dialog.message(), /系统设置尚未保存/);
      await dialog.dismiss();
    });
    await page.locator('nav [data-view="dashboard"]').click();
    await confirmation;
    assert.equal(await page.locator('#settings-dirty-tag').isVisible(), true);

    // 保存等待期间的新输入是下一份草稿，只在下一次保存时提交。
    await page.locator('[data-settings-tab=general]').click();
    const settingsMinimum = page.locator('#settings-form [name="tradingCosts.minCommission"]');
    const saveButton = page.locator('#btn-save-settings');
    const saveStarted = Promise.withResolvers();
    const releaseSave = Promise.withResolvers();
    await page.route('**/api/settings/save', async route => {
      saveStarted.resolve();
      await releaseSave.promise;
      await route.continue();
    }, { times: 1 });
    await settingsMinimum.fill('1');
    try {
      await saveButton.click();
      await saveStarted.promise;
      await settingsMinimum.fill('9');
    } finally {
      releaseSave.resolve();
    }
    await page.waitForFunction(() => !document.querySelector('#btn-save-settings').disabled);
    assert.equal(app.store.settings().tradingCosts.minCommission, 1);
    assert.equal(await settingsMinimum.inputValue(), '9');
    assert.equal(await page.locator('#settings-dirty-tag').isVisible(), true);
    await saveButton.click();
    await page.locator('#settings-dirty-tag').waitFor({ state: 'hidden' });
    assert.equal(app.store.settings().tradingCosts.minCommission, 9);

    assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
