import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { normalizeSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { CORE_INDEX_SECIDS, SandboxMarketCollector } from '../src/marketData.js';
import { MarketScanner } from '../src/scanner.js';
import { RADAR_ETF_POOL, scanSectorRotationRadar } from '../src/sectorRadar.js';
import { FinancialStore } from '../src/store.js';
import { tradingDateState } from '../src/tradingClock.js';

const day = '2026-12-15';
const at = (date, time) => Date.parse(`${date}T${time}:00+08:00`);
const target = normalizeSymbol('600000');
const index = normalizeSymbol('SH000001', 'index');
function fixtureDates(end = day, count = 365) {
  const dates = [];
  const cursor = new Date(end);
  while (dates.length < count) {
    const date = cursor.toISOString().slice(0, 10);
    if (tradingDateState(date) !== 'closed') dates.unshift(date);
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return dates;
}

async function openApp(root, options = {}) {
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, ...options });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body = {}) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const session = await post('/api/session', { token: new URL(app.launchUrl).hash.slice('#session='.length) });
    assert.equal(session.status, 200);
    headers.Authorization = 'Bearer ' + (await session.json()).session;
    return { app, post, get: path => fetch(app.origin + path, { headers }).then(response => response.json()) };
  } catch (error) {
    await app.close();
    throw error;
  }
}

function marketFixture({ now, dates, beforeDaily, rows }) {
  const primary = 'tencent', backup = 'sina';
  return (sandbox, store, options) => {
    const isolatedSandbox = sandbox && { withResident: (_profile, run) => run({ context: null }) };
    const market = new SandboxMarketCollector(isolatedSandbox, store, { ...options, now });
    const quote = instrument => {
      const last = dates.at(-1), previous = dates.at(-2);
      const bar = rows(instrument, last), prevBar = rows(instrument, previous);
      const isClosed = now() >= at(last, '15:00');
      return { ...bar, price: bar.close, prevClose: prevBar.close, pctChange: 0, name: instrument.kind === 'index' ? '指数' : '有效证券',
        code: instrument.code, quoteDate: last, quoteObservedAt: isClosed ? at(last, '15:00') : now(), source: 'tencent-sandbox' };
    };
    market.history.configure({ sources: [primary, backup].map(id => ({
      id, async bars(context, instrument, options) {
        assert.equal(context, null);
        if (id === backup && options.mode === 'qfq') return [];
        if (await beforeDaily?.(id, instrument, options) === false) return [];
        const through = options.through || dates.at(-1);
        return dates.filter(date => date <= through).slice(-options.limit).map(date => rows(instrument, date, options)).filter(Boolean);
      }
    })) });
    market.fetchQuoteWithFallback = async (_context, secid, _code) => quote(normalizeSymbol(secid));
    market.fetchTencentQuote = async (_context, tencentCode) => quote(normalizeSymbol(tencentCode));
    market.fetchTencentBatchIndices = async () => CORE_INDEX_SECIDS.map(secid =>
      quote(normalizeSymbol(secid, 'index')));
    market.fetchAnnouncementsCached = async () => [];
    market.fetchMainFlow = async () => null;
    market.emGet = async () => { throw new Error('测试中东财未连接'); };
    market.fetchSectors = async () => [];
    return market;
  };
}

const ordinaryBar = (instrument, date) => {
  const price = instrument.kind === 'index' ? 3000 : instrument.kind === 'etf' ? 1 : 10;
  return { date, open: price, high: price * 1.01, low: price * 0.99, close: price, volume: 1000, amount: 1000000 };
};

test('保存后重启才切换 simple，跨域后账本及归档仍在，旧风控和绑定失效并可重新计算', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-simple-roundtrip-'));
  let app;
  t.after(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  const fixedNow = () => at(day, '15:25');
  const collectorFactory = marketFixture({ now: fixedNow, dates: fixtureDates(), rows: ordinaryBar });
  let client = await openApp(root, { collectorFactory, compatLegacy: true });
  app = client.app;
  const item = app.store.saveWatchItem({ ...target, name: '往返测试', enabled: true, positionStatus: 'holding',
    holdingShares: 200, costPrice: 10, preferredStrategy: 'atr_vol_trend', positionOpenedAt: '2026-11-23T10:00:00+08:00' });
  const run = () => client.post('/api/backtest/run', { code: target.code, timeframe: 'day', days: 90 });
  const before = await run();
  const previousBacktest = await before.json();
  assert.equal(before.status, 200, previousBacktest.error);
  assert.equal(previousBacktest.canBind, true);
  const binding = previousBacktest.results.find(result => result.bindingToken && result.strategyId !== 'atr_vol_trend');
  assert.ok(binding);
  const checkpoint = (await client.post('/api/scan/target', { id: item.id }));
  assert.equal(checkpoint.status, 200);
  const stateBefore = await client.get('/api/state');
  assert.equal(stateBefore.watchlist.find(watch => watch.id === item.id).chandelierProtection.status, 'active');

  const signal = app.store.recentSignals({ targetKey: target.secid })[0] ?? app.store.pinSignalToHistory(app.store.getLatestSnapshot(target.secid));
  const historicId = app.store.recentSignals({ targetKey: target.secid })[0]?.id || signal?.id;
  assert.ok(historicId);
  const pause = () => {
    const snapshot = app.store.getLatestSnapshot(target.secid);
    app.store.upsertLatestSnapshot({ ...snapshot, price: 10.5, levels: { ...snapshot.levels,
      marketHistoryRevision: null, quoteUnverified: true, dataPausedReason: '待核验的参考报价' } });
  };
  pause();
  const reviewDir = join(root, 'reviews', day);
  await mkdir(reviewDir, { recursive: true });
  await writeFile(join(reviewDir, 'review.md'), '## 切域前的复盘', 'utf8');
  await app.close();
  app = null;
  client = await openApp(root, { collectorFactory, compatLegacy: true });
  app = client.app;

  const invalid = await client.post('/api/settings/save', { dataEngine: 'gateway' });
  assert.equal(invalid.status, 400);
  const save = await client.post('/api/settings/save', { dataEngine: 'simple' });
  assert.equal(save.status, 200);
  let state = await client.get('/api/state');
  assert.equal(state.dataEngine, 'legacy');
  assert.equal(state.latestSignals[target.secid].price, 10.5);
  assert.equal(state.latestSignals[target.secid].referenceQuoteCurrent, true);
  assert.equal(state.configuredDataEngine, 'simple');
  assert.equal(state.nextDataEngine, 'simple');
  assert.equal(app.store.activeSourceDomain, 'sandbox');
  assert.ok(app.sandbox);
  assert.equal(JSON.parse(await readFile(join(root, 'config.json'), 'utf8')).dataEngine, 'simple');

  await app.close();
  app = null;
  client = await openApp(root, { collectorFactory, marketMode: 'gateway', gatewayOptions: { managed: true } });
  app = client.app;
  state = await client.get('/api/state');
  assert.equal(state.dataEngine, 'simple');
  assert.equal(state.marketGateway.mode, 'simple');
  assert.equal(app.store.activeSourceDomain, 'simple');
  assert.equal(app.sandbox, null);
  assert.equal(app.gatewayManager, null);
  assert.deepEqual(state.sandboxes, []);
  assert.deepEqual(state.sandboxStates, []);
  const holding = state.watchlist.find(watch => watch.id === item.id);
  assert.equal(holding.holdingShares, 200);
  assert.equal(holding.costPrice, 10);
  assert.equal(holding.chandelierProtection.status, 'unavailable');
  assert.equal(holding.stopEffectivePrice, null);
  assert.equal(state.latestSignals[target.secid], undefined);
  assert.equal((await client.get('/api/state?health=1')).latestSignals[target.secid], undefined);
  assert.ok(state.recentSignals.some(row => row.id === historicId));
  assert.match((await client.get('/api/review/daily?date=' + day)).review.markdown, /切域前的复盘/);
  const staleBinding = await client.post('/api/watchlist/strategy', { code: target.code, strategy: binding.strategyId,
    bindingToken: binding.bindingToken, historyVersion: previousBacktest.historyVersion, bindingRunId: previousBacktest.bindingRunId });
  assert.equal(staleBinding.status, 409);

  const legacyEndpoints = ['gateway/mode', 'gateway/probe', 'sandboxes/open', 'sandboxes/close',
    'sandboxes/probe', 'sandboxes/verify', 'sandboxes/sleep', 'sandboxes/reset'];
  for (const route of legacyEndpoints) {
    const refused = await client.post('/api/' + route, { id: 'eastmoney', mode: 'hybrid' });
    assert.equal(refused.status, 409, route);
    assert.equal((await refused.json()).code, 'market_engine_conflict', route);
  }
  await assert.rejects(app.setMarketMode('gateway'), { status: 409, code: 'market_engine_conflict' });
  const rescanned = await client.post('/api/scan/target', { id: item.id });
  assert.equal(rescanned.status, 200);
  state = await client.get('/api/state?health=1');
  assert.equal(state.dataEngine, 'simple');
  assert.equal(state.watchlist.find(watch => watch.id === item.id).chandelierProtection.status, 'active');
  assert.match(app.store.watchItem(item.id).stopHistoryRevision, /^simple:/);
  const rebuilt = await run();
  assert.equal(rebuilt.status, 200);
  const newBacktest = await rebuilt.json();
  assert.ok(newBacktest.canBind);
  assert.notEqual(newBacktest.historyVersion, previousBacktest.historyVersion);
  const replayed = await client.post('/api/watchlist/strategy', { code: target.code, strategy: binding.strategyId,
    bindingToken: binding.bindingToken, historyVersion: previousBacktest.historyVersion, bindingRunId: previousBacktest.bindingRunId });
  assert.equal(replayed.status, 409);
  pause();

  assert.equal((await client.post('/api/settings/save', { dataEngine: 'legacy' })).status, 200);
  assert.equal((await client.get('/api/state')).dataEngine, 'simple');
  await app.close();
  app = null;
  client = await openApp(root, { collectorFactory, compatLegacy: true });
  app = client.app;
  state = await client.get('/api/state');
  assert.equal(state.dataEngine, 'legacy');
  assert.equal(app.store.activeSourceDomain, 'sandbox');
  assert.equal(app.store.readMarketHistory(target.tencentCode).valid, false);
  assert.equal(state.latestSignals[target.secid], undefined);
  assert.equal(state.watchlist.find(watch => watch.id === item.id).holdingShares, 200);
  assert.equal(state.watchlist.find(watch => watch.id === item.id).chandelierProtection.status, 'unavailable');
  assert.ok(state.recentSignals.some(row => row.id === historicId));
  assert.match((await client.get('/api/review/daily?date=' + day)).review.markdown, /切域前的复盘/);
});

test('公告已取回后等待资金流时更换 Key，旧组合不能进入分析', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const now = () => at(day, '15:25');
  const collector = marketFixture({ now, dates: fixtureDates(), rows: ordinaryBar })(null, store, {
    marketMode: 'simple', hithinkFetch: async () => Response.json({ code: 0, data: { items: [{ date: day, title: '旧公告' }] } })
  });
  store.saveSettings({ hithink: { enabled: true, apiKey: 'before' } });
  collector.fetchAnnouncementsCached = SandboxMarketCollector.prototype.fetchAnnouncementsCached;
  const flow = Promise.withResolvers();
  collector.fetchMainFlow = () => flow.promise;
  const pending = collector.collectTargetBundle({ ...target, name: '浦发银行' });
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(collector.annCache.get(target.tencentCode).items[0].title, '旧公告');
    assert.equal(collector.history.pending.size, 0);
    store.saveSettings({ hithink: { apiKey: 'after' } });
    collector.resetHithinkClient();
  } finally {
    flow.resolve(null);
  }
  await assert.rejects(pending, { code: 'hithink_config_changed' });
});

test('simple 的完整与轻量状态均报告本地引擎就绪，无需启动网关进程', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-simple-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { app, get } = await openApp(root, { dataEngine: 'simple', marketMode: 'gateway' });
  try {
    assert.equal(app.gatewayManager, null);
    for (const path of ['/api/state', '/api/state?health=1']) {
      const { marketGateway } = await get(path);
      assert.equal(marketGateway.mode, 'simple');
      assert.equal(marketGateway.ready, true, path);
      assert.equal(marketGateway.running, true, path);
      assert.equal(marketGateway.managed, false);
      assert.equal(marketGateway.baseUrl, '');
    }
  } finally {
    await app.close();
  }
});

test('simple 扫盘失败保留行情暂停和报错，切回沙盒后保留原检查记录', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  store.syncDataEngine('legacy', 'sandbox');
  store.updateSandboxStatus('eastmoney', 'ok');
  const original = store.sandbox('eastmoney');
  store.syncDataEngine('simple', 'sandbox');
  const collector = new SandboxMarketCollector(null, store, { marketMode: 'simple', now: () => at(day, '10:15') });
  collector.collectMarketOverview = async () => { throw new Error('模拟断网'); };
  const scanner = new MarketScanner(store, null, collector, {});
  await assert.rejects(scanner.scanNow(), /模拟断网/);
  assert.match(scanner.marketDataError, /模拟断网/);
  assert.match(scanner.lastError, /模拟断网/);
  store.syncDataEngine('legacy', 'sandbox');
  assert.deepEqual(store.sandbox('eastmoney'), original);
});

test('显式引擎覆盖环境变量，未传参时环境变量覆盖已保存模式', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-simple-env-'));
  const previous = process.env.FINSOFT_DATA_ENGINE;
  let app;
  t.after(async () => {
    if (previous === undefined) delete process.env.FINSOFT_DATA_ENGINE;
    else process.env.FINSOFT_DATA_ENGINE = previous;
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  process.env.FINSOFT_DATA_ENGINE = 'SIMPLE';
  const common = { marketMode: 'sandbox', collectorFactory: () => ({ now: () => at(day, '15:30') }) };
  let client = await openApp(root, { ...common, dataEngine: 'legacy' });
  app = client.app;
  let state = await client.get('/api/state');
  assert.equal(state.dataEngine, 'legacy');
  assert.equal(state.configuredDataEngine, 'legacy');
  assert.equal(state.nextDataEngine, 'simple');
  assert.equal(state.dataEngineEnvOverride, true);
  await app.close();
  app = null;
  for (const value of ['SIMPLE', 'Simple', '  simple  ', 'invalid']) {
    process.env.FINSOFT_DATA_ENGINE = value;
    client = await openApp(root, common);
    app = client.app;
    state = await client.get('/api/state');
    const expected = value === 'invalid' ? 'legacy' : 'simple';
    assert.equal(state.dataEngine, expected, value);
    assert.equal(state.configuredDataEngine, 'legacy');
    assert.equal(state.nextDataEngine, expected);
    assert.equal(state.dataEngineEnvOverride, expected === 'simple');
    assert.equal(app.sandbox === null, expected === 'simple');
    assert.equal(app.gatewayManager, null);
    await app.close();
    app = null;
  }
});

test('simple 在 15:05 跨界重新取今日定稿，第二家原始行情停报则拒绝发布', async () => {
  const dates = fixtureDates();
  const previous = dates.at(-2);
  let clock = at(day, '10:00');
  let spareAvailable = true;
  let advanceClose = false;
  const store = new FinancialStore(':memory:');
  try {
    store.syncDataEngine('simple', 'gateway');
    const collector = marketFixture({ now: () => clock, dates, rows: ordinaryBar, beforeDaily(id) {
      if (advanceClose) {
        advanceClose = false;
        clock = at(day, '15:06');
      }
      return id !== 'sina' || spareAvailable;
    } })(null, store, { marketMode: 'simple' });
    const live = await collector.collectTargetBundle({ ...target, name: '浦发银行' });
    assert.equal(live.dailyKlineAligned, true);
    assert.equal(live.marketHistoryLastDate, previous);
    assert.equal(live.dailyKline.at(-1).date, day);
    clock = at(day, '15:04');
    advanceClose = true;
    const finalized = await collector.collectDailyHistory(target, 350);
    assert.equal(finalized.raw.at(-1).date, day);
    assert.deepEqual(store.readMarketHistory(target.tencentCode).finalizedVendors, ['tencent', 'sina']);
    spareAvailable = false;
    await assert.rejects(collector.rebuildTargetKlines(target), { code: 'data_unavailable' });
    store.invalidateMarketHistory(target.tencentCode);
    await assert.rejects(collector.collectDailyHistory(target, 350), { code: 'data_unavailable' });
  } finally {
    store.close();
  }
});

test('simple 同花顺限流后使用独立直连日 K，缺少双源时保持暂停', async () => {
  const store = new FinancialStore(':memory:');
  try {
    store.syncDataEngine('simple', 'sandbox');
    store.saveSettings({ hithink: { enabled: true, baseUrl: 'https://mock.example', apiKey: 'fake' } });
    const dates = fixtureDates();
    const now = () => at(day, '15:30');
    const toBars = instrument => dates.map(date => ordinaryBar(instrument, date));
    let hit = 0;
    const market = new SandboxMarketCollector(null, store, { marketMode: 'simple', now, hithinkFetch: async url => {
      assert.equal(new URL(url).origin, 'https://mock.example');
      hit++;
      return Response.json({}, { status: 429, headers: { 'Retry-After': '30' } });
    } });
    market.fetchQuoteWithFallback = async () => null;
    const sources = [market.hithinkDailySource, {
      id: 'tencent', bars: async (_context, instrument) => toBars(instrument)
    }, {
      id: 'sina', bars: async (_context, instrument, { mode }) => mode === 'raw' ? toBars(instrument) : []
    }];
    market.history.configure({ sources });
    assert.equal(await market.prefetchDailyHistory([target]), 0);
    assert.ok(hit >= 1);
    assert.ok(market.hithinkClient.throttledUntil > now());
    assert.ok((await market.collectDailyHistory(target)).historyVersion);
    assert.deepEqual(store.readMarketHistory(target.tencentCode).finalizedVendors, ['tencent', 'sina']);
    market.history.configure({ sources: sources.slice(0, 2) });
    store.invalidateMarketHistory(target.tencentCode);
    await assert.rejects(market.collectDailyHistory(target), { code: 'data_unavailable' });
  } finally {
    store.close();
  }
});

test('simple 雷达可核验 ETF，轮动逐日区分双源零成交和缺报', async () => {
  const store = new FinancialStore(':memory:');
  try {
    store.syncDataEngine('simple', 'gateway');
    const dates = fixtureDates();
    const etf = normalizeSymbol(RADAR_ETF_POOL[0].code, 'etf');
    const [gap, halted] = dates.slice(-9, -7);
    let rotation = false;
    const market = marketFixture({ now: () => at(day, '16:00'), dates, rows(instrument, date) {
      const bar = ordinaryBar(instrument, date);
      if (!rotation || instrument.tencentCode !== etf.tencentCode) return bar;
      if (date === gap) return null;
      return date === halted ? { ...bar, high: bar.close, low: bar.close, volume: 0 } : bar;
    } })(null, store, { marketMode: 'simple' });
    market.collectBatchQuotes = async () => new Map();
    const radar = await scanSectorRotationRadar(market, store);
    assert.equal(radar.rankedCount, RADAR_ETF_POOL.length);
    const series = store.readMarketHistory(etf.tencentCode);
    assert.equal(series.sourceDomain, 'simple');
    assert.deepEqual(series.finalizedVendors, ['tencent', 'sina']);
    rotation = true;
    const replay = await market.collectSegmentedBacktestHistory(etf, 160);
    assert.equal(replay.ok, true);
    assert.deepEqual(replay.verifiedSuspendedDates, [halted]);
    assert.ok(replay.verifiedSegments.every(segment => segment.raw.every(bar => bar.date !== gap && bar.date !== halted)));
    assert.ok(replay.verifiedSegments.some(segment => segment.raw.some(bar => bar.date === day)));
    assert.deepEqual(store.readRotationHistory(etf.tencentCode, 'simple').rotationProof[halted], ['sina', 'tencent']);
    assert.equal(store.readRotationHistory(etf.tencentCode, 'simple').rotationProof[gap], undefined);
  } finally {
    store.close();
  }
});

test('simple 除权日新仓等待新口径定稿，随后以新口径初始化吊灯', async () => {
  const store = new FinancialStore(':memory:');
  const dates = fixtureDates();
  let clock = at(day, '13:30');
  try {
    store.syncDataEngine('simple', 'sandbox');
    const now = () => clock;
    const market = marketFixture({ now, dates, rows(instrument, date, { mode = 'raw' } = {}) {
      const bar = ordinaryBar(instrument, date);
      if (instrument.kind !== 'stock') return bar;
      if (date === day) {
        const entry = { ...bar, open: 10.2, close: 10.2, high: 10.3, low: 9.9 };
        return mode === 'qfq' ? { ...entry, exRightPreviousDate: dates.at(-2), exRightDistribution: '10送10股' } : entry;
      }
      return mode === 'qfq' ? { ...bar, high: 10.3, low: 9.7 } : { ...bar, open: 20, high: 20.6, low: 19.4, close: 20 };
    } })(null, store, { marketMode: 'simple' });
    const quote = () => ({ ...ordinaryBar(target, day), open: 10.2, high: 10.3, low: 9.9, price: 10.2, prevClose: 10, code: target.code,
      quoteDate: day, quoteObservedAt: clock >= at(day, '15:00') ? at(day, '15:00') : clock,
      name: '除权测试', source: 'tencent-sandbox' });
    market.fetchQuoteWithFallback = async () => quote();
    market.fetchTencentQuote = async () => quote();
    const item = store.saveWatchItem({ ...target, name: '除权测试', positionStatus: 'holding', holdingShares: 100,
      costPrice: 10.2, preferredStrategy: 'atr_vol_trend', positionOpenedAt: day + 'T11:00:00+08:00' });
    const scanner = new MarketScanner(store, null, market, {});
    const live = await market.collectTargetBundle(item);
    assert.ok(live.dailyKlineAligned);
    assert.deepEqual(live.chandelierDailyKline, []);
    await scanner.scanSingleTarget(item.id);
    assert.equal(store.watchItem(item.id).stopEffectivePrice, null);
    clock = at(day, '15:15');
    await scanner.scanSingleTarget(item.id);
    const after = store.watchItem(item.id);
    assert.equal(after.stopLastFinalizedDate, day);
    assert.match(after.stopHistoryRevision, /^simple:/);
    assert.ok(after.stopInitPrice > 9 && after.stopInitPrice < 10);
  } finally {
    store.close();
  }
});

test('simple 长持仓可从近窗吊灯检查点续算，日线修订只撤销相交的评分期限', async () => {
  const store = new FinancialStore(':memory:');
  const dates = fixtureDates();
  const clock = at(day, '16:00');
  try {
    store.syncDataEngine('simple', 'sandbox');
    let amended = false;
    const [base, changed] = dates.slice(-6, -4);
    const latest = dates.at(-1);
    const calls = [];
    const market = marketFixture({ now: () => clock, dates, beforeDaily(_id, instrument, { limit }) {
      if (instrument.kind === 'stock') calls.push(limit);
    }, rows(instrument, date) {
      const bar = ordinaryBar(instrument, date);
      return amended && instrument.kind === 'stock' && date === changed ? { ...bar, close: 10.1 } : bar;
    } })(null, store, { marketMode: 'simple' });
    const verified = await market.collectDailyHistory(target);
    assert.equal(verified.raw.at(-1).date, latest);
    const positionOpenedAt = dates[0] + 'T10:00:00+08:00';
    const item = store.saveWatchItem({ ...target, name: '长持仓测试', positionStatus: 'holding', preferredStrategy: 'atr_vol_trend',
      holdingShares: 100, costPrice: 10, positionOpenedAt });
    store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: positionOpenedAt, stopInitPrice: 9.5, stopEffectivePrice: 9.5,
      stopStage: 'init', stopLastFinalizedDate: dates.at(-2), stopHistoryRevision: `simple:${store.readMarketHistory(target.tencentCode).priceRevision}`,
      stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.25, peakHigh: 10.1 }) });
    calls.length = 0;
    await new MarketScanner(store, null, market, {}).scanSingleTarget(item.id);
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, latest);
    assert.ok(calls.every(limit => limit <= 262));

    const save = (date, end) => {
      const saved = store.saveSignalHistory({ targetKey: target.secid, targetName: item.name, targetKind: 'stock', action: 'buy',
        actionLabel: '买入', price: 10, score: 75, confidence: 80, capturedAt: new Date(at(date, '15:12')).toISOString(),
        dimensions: [], reasons: [], risks: [], levels: { quoteDate: date } });
      store.updateSignalEvaluation(saved.id, { evalRet1d: 1, evaluationEvidence: { evalRet1d: { baseDate: date, endDate: end } } });
      assert.equal(store.getSignalForEvaluation(saved.id).evalRet1d, 1);
      return saved.id;
    };
    const affected = save(base, changed);
    const preserved = save(dates.at(-9), dates.at(-8));
    amended = true;
    const marketHistory = await market.history.read(null, target, 260, { force: true });
    assert.equal(marketHistory.raw.find(bar => bar.date === changed).close, 10.1);
    assert.equal(store.getSignalForEvaluation(affected).evalRet1d, null);
    assert.equal(store.getSignalForEvaluation(preserved).evalRet1d, 1);
  } finally {
    store.close();
  }
});

test('simple 缺广度时保留缺失状态，不读取行业板块估算全市场覆盖', async () => {
  const store = new FinancialStore(':memory:');
  try {
    store.syncDataEngine('simple', 'sandbox');
    const market = marketFixture({ now: () => at(day, '16:00'), dates: fixtureDates(), rows: ordinaryBar })(
      null, store, { marketMode: 'simple' });
    const counts = [];
    market.fetchSectors = async (_context, _direction, limit) => {
      counts.push(limit);
      return [{ upCount: 80, downCount: 20 }];
    };
    const overview = await market.collectMarketOverview();
    assert.ok(overview.shKline.length);
    assert.deepEqual(counts, [8, 8]);
    assert.ok(store.readMarketHistory(index.tencentCode).valid);
    assert.equal(overview.breadth.estimated, undefined);
    assert.deepEqual(overview.breadth.coverage, { sh: false, sz: false });
  } finally {
    store.close();
  }
});

test('Chrome 可保存待重启的极简引擎，simple 隐藏旧通道操作，Rust native 隐藏引擎选项', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-simple-browser-'));
  let app;
  let browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  const options = { root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true,
    collectorFactory: () => ({ now: () => at(day, '15:30') }) };
  app = await startApp(options);
  browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
  const browserPage = async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    return { page, context };
  };
  let { page, context } = await browserPage();
  await page.goto(app.launchUrl);
  await page.locator('[data-view="settings"]').click();
  await page.locator('select[name="dataEngine"]').selectOption('simple');
  const settingsSaved = page.waitForResponse(response => response.url().endsWith('/api/settings/save') && response.status() === 200);
  await page.locator('#btn-save-settings').click();
  await settingsSaved;
  await page.getByText('当前运行：传统多通道。重启后：极简直连。').waitFor();
  await context.close();
  await app.close();
  app = null;
  app = await startApp(options);
  assert.equal(app.sandbox, null);
  ({ page, context } = await browserPage());
  await page.goto(app.launchUrl);
  await page.locator('[data-view="settings"]').click();
  await page.getByText(/当前运行：极简直连/).waitFor();
  assert.equal(await page.locator('[data-subview=sandboxes]').count(), 0);
  assert.equal(await page.locator('[data-market-mode]').count(), 0);
  assert.equal(await page.getByRole('heading', { name: '浏览器沙盒管理' }).count(), 0);
  await context.close();

  ({ page, context } = await browserPage());
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const state = await response.json();
    await route.fulfill({ response, json: { ...state, marketGateway: { ...state.marketGateway, mode: 'native' } } });
  });
  await page.goto(app.issueLaunchUrl());
  await page.locator('[data-view="settings"]').click();
  await page.locator('#settings-form').waitFor();
  assert.equal(await page.locator('select[name="dataEngine"]').count(), 0);
  await context.close();
});
