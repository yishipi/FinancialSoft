import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { countLegacyMinuteBars, createLegacyMinuteArchive, legacyMinuteArchiveExists, seedLegacyMinuteBar } from '../test-support/legacyMinuteArchive.js';
import { MARKET_VERIFICATION_REQUIRED, normalizeSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { MarketGatewayClient } from '../src/market/gatewayClient.js';
import { MarketGatewayManager } from '../src/market/gatewayManager.js';
import { createGatewayDailySources } from '../src/market/gatewaySources.js';
import { MarketHistory } from '../src/market/history.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { MarketScanner } from '../src/scanner.js';
import { scanSectorRotationRadar } from '../src/sectorRadar.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { tradingDateState } from '../src/tradingClock.js';

function startMockGateway(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : null;
      const result = await handler({
        method: req.method,
        url: new URL(req.url, 'http://127.0.0.1'),
        headers: req.headers,
        body
      });
      res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result.json));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => server.close(done))
      });
    });
  });
}

async function connectConsole(app) {
  const token = new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session');
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const login = await fetch(app.origin + '/api/session', {
    method: 'POST', headers, body: JSON.stringify({ token }), signal: AbortSignal.timeout(5_000)
  });
  assert.equal(login.status, 200);
  headers.Authorization = 'Bearer ' + (await login.json()).session;
  return async (path, body) => {
    const response = await fetch(app.origin + path, {
      method: body === undefined ? 'GET' : 'POST', headers, signal: AbortSignal.timeout(8_000),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
}

for (const legacy of [false, true]) {
  test(`${legacy ? '旧库' : '空库'}完成日线扫盘、除权发布、行情域切换和回测`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'finsoft-daily-publish-'));
    const stock = normalizeSymbol('600000');
    const other = normalizeSymbol('601398');
    const days = [];
    for (let offset = 0; days.length < 175; offset++) {
      const date = new Date(Date.UTC(2025, 0, 2 + offset)).toISOString().slice(0, 10);
      if (tradingDateState(date) !== 'closed') days.push(date);
    }
    const before = days.at(-2), exDate = days.at(-1);
    let quoteDate = before, quoteTime = '15:00', sessionTime = '16:00', completedDate = before;
    let price = 10;
    const at = (day, time) => Date.parse(`${day}T${time}:00+08:00`);
    const now = () => at(quoteDate, sessionTime);
    const bar = (date, close) => ({ date, open: close, high: close + 0.5, low: close - 0.5, close, volume: 200 });
    const dailySource = id => ({ id, async bars(_ctx, symbol, { mode, limit }) {
      return days.filter(date => date <= completedDate).slice(-limit).map(date => {
        if (symbol.kind === 'index') return bar(date, 3000);
        if (date === exDate) {
          return { ...bar(date, price), referencePrevClose: price,
            exRightPreviousDate: before, exRightDistribution: '10派5元' };
        }
        return bar(date, mode === 'qfq' ? price : 10);
      });
    } });
    let app;
    try {
      if (legacy) {
        const oldDb = new DatabaseSync(join(root, 'finsoft.sqlite'));
        try {
          createLegacyMinuteArchive(oldDb);
          for (const symbol of [stock, other]) seedLegacyMinuteBar(oldDb, symbol.secid, bar(before, 10));
        } finally { oldDb.close(); }
      }
      app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
        collectorFactory: (sandbox, store, options) => new SandboxMarketCollector(sandbox, store, { ...options, now }),
        gatewayOptions: { managed: false, probeIntervalMs: 0,
          clientFactory: () => ({ health: async () => ({ status: 'ok' }), status: () => ({}) }) }
      });
      const { store } = app;
      const collector = app.scanner.collector;
      collector.sandboxRuntime.withResident = async (_sandbox, run) => run({ context: null });
      collector.fetchQuoteWithFallback = async () => ({ ...bar(quoteDate, price), price,
        name: '日线验收股票', prevClose: price, quoteDate, quoteObservedAt: at(quoteDate, quoteTime) });
      collector.fetchMainFlow = async () => null;
      collector.fetchAnnouncementsCached = async () => [];
      const sources = [dailySource('tencent'), dailySource('sina')];
      collector.history.configure({ sources });
      const call = await connectConsole(app);
      const item = store.saveWatchItem({ ...stock, name: '日线验收股票' });
      const scan = async () => {
        const response = await call('/api/scan/target', { id: item.id });
        assert.equal(response.status, 200, JSON.stringify(response.data));
        assert.equal(response.data.levels.dataPausedReason, '');
        assert.equal(response.data.price, price);
      };
      await scan();
      assert.equal(legacyMinuteArchiveExists(store.db), legacy);
      if (legacy) assert.equal(countLegacyMinuteBars(store.db, stock.secid), 1);

      quoteDate = exDate;
      quoteTime = sessionTime = '10:01';
      price = 9.5;
      await scan();
      assert.equal(store.readMarketHistory(stock.tencentCode).lastStockRebaseDate, exDate);
      if (legacy) {
        assert.equal(countLegacyMinuteBars(store.db, stock.secid), 0);
        seedLegacyMinuteBar(store.db, stock.secid, bar(before, 10));
      }
      const switched = await call('/api/gateway/mode', { mode: 'gateway' });
      assert.equal(switched.status, 200, JSON.stringify(switched.data));
      assert.equal(store.readMarketHistory(stock.tencentCode).valid, false);
      collector.history.configure({ sources });
      completedDate = exDate;
      quoteTime = '15:00';
      sessionTime = '16:00';
      const backtest = await call('/api/backtest/run', { code: stock.code, days: 90, benchmarkCode: 'sh000001', includeChart: true });
      assert.equal(backtest.status, 200, JSON.stringify(backtest.data));
      assert.equal(backtest.data.timeframe, 'day');
      assert.equal(backtest.data.period.endDate, exDate);
      assert.equal(backtest.data.period.tradingDays, 90);
      assert.ok(backtest.data.results.length > 0);
      assert.ok(backtest.data.historyVersion);
      assert.equal(store.readMarketHistory(stock.tencentCode).sourceDomain, 'gateway');
      assert.equal(legacyMinuteArchiveExists(store.db), legacy);
      if (legacy) {
        assert.equal(countLegacyMinuteBars(store.db, stock.secid), 0);
        assert.equal(countLegacyMinuteBars(store.db, other.secid), 1);
        const revisions = store.db.prepare('SELECT revision FROM intraday_revisions WHERE secid=?').get(stock.secid);
        assert.equal(revisions.revision, 4);
      }
    } finally {
      try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  });
}

test('MarketGatewayClient 鉴权、短熔断冷却、验证错误透传与停机接口', async () => {
  let now = Date.parse('2026-11-30T14:30:00+08:00');
  let mode = 'ok';
  let shutdownCalls = 0;
  const gateway = await startMockGateway(({ method, url, headers, body }) => {
    if (url.pathname === '/v1/health') {
      return { json: { ok: true, serverTime: now, data: { status: 'ok', uptimeSec: 10, providers: { tencent: { upstreamVendor: 'tencent', capabilities: {} } } } } };
    }
    if (headers['x-gateway-token'] !== 'secret-token') {
      return { status: 401, json: { ok: false, serverTime: now, error: { code: 'unauthorized', message: '令牌无效', retryable: false } } };
    }
    if (url.pathname === '/v1/shutdown' && method === 'POST') {
      shutdownCalls++;
      return { status: 202, json: { ok: true, serverTime: now, data: { shuttingDown: true } } };
    }
    if (mode === 'waf') {
      return { status: 502, json: { ok: false, serverTime: now, error: { code: MARKET_VERIFICATION_REQUIRED, message: '腾讯行情要求验证', retryable: true } } };
    }
    if (mode === 'down') {
      return { status: 502, json: { ok: false, serverTime: now, error: { code: 'provider_unavailable', message: '上游故障', retryable: true } } };
    }
    if (mode === 'offline') return { status: 503, json: {} };
    return {
      json: {
        ok: true,
        serverTime: now,
        source: 'gateway-tencent',
        upstreamVendor: 'tencent',
        degraded: false,
        warnings: [],
        data: {
          items: body.symbols.map(code => ({
            tencentCode: code, code: code.slice(2), name: '贵州茅台', source: 'gateway-tencent',
            upstreamVendor: 'tencent', quoteDate: '2026-11-30', quoteObservedAt: now - 5000,
            price: 1520.5, prevClose: 1508.0, open: 1510.0, high: 1525.0, low: 1506.2, volume: 28450, amount: 4318200000
          })),
          missing: []
        }
      }
    };
  });

  try {
    const client = new MarketGatewayClient({ baseUrl: gateway.baseUrl, token: 'secret-token', now: () => now, circuitCooldownMs: 30_000 });
    const health = await client.health();
    assert.equal(health.status, 'ok');
    const quotes = await client.batchQuotes(['sh600519']);
    assert.equal(quotes.items.length, 1);
    assert.equal(quotes.items[0].price, 1520.5);

    mode = 'waf';
    await assert.rejects(() => client.batchQuotes(['sh600519']), err => err.code === MARKET_VERIFICATION_REQUIRED);
    assert.equal(client.isCircuitOpen(), false);

    mode = 'down';
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => client.batchQuotes(['sh600519']), err => err.code === 'provider_unavailable');
    }
    assert.equal(client.isCircuitOpen(), false);

    mode = 'offline';
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => client.batchQuotes(['sh600519']), err => err.status === 503);
    }
    await client.health();
    assert.equal(client.isCircuitOpen(), true);
    await assert.rejects(() => client.batchQuotes(['sh600519']), err => err.code === 'gateway_circuit_open');

    now += 31_000;
    assert.equal(client.isCircuitOpen(), false);
    assert.equal(await client.shutdown(), true);
    assert.equal(shutdownCalls, 1);
  } finally {
    await gateway.close();
  }
});

test('gateway 模式全程不启动 Playwright，且在 /api/state（含 health=1）暴露 marketGateway 状态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-gw-mode-'));
  const now = Date.parse('2026-11-30T14:30:00+08:00');
  const gateway = await startMockGateway(({ url, body }) => {
    if (url.pathname === '/v1/health') {
      return { json: { ok: true, serverTime: now, data: { status: 'ok', uptimeSec: 5, providers: { tencent: { upstreamVendor: 'tencent', capabilities: {} } } } } };
    }
    if (url.pathname === '/v1/quotes/batch') {
      return {
        json: {
          ok: true, serverTime: now, source: 'gateway-tencent', upstreamVendor: 'tencent',
          data: {
            items: body.symbols.map(code => ({
              tencentCode: code, code: code.slice(2), name: '贵州茅台', source: 'gateway-tencent',
              upstreamVendor: 'tencent', quoteDate: '2026-11-30', quoteObservedAt: now - 3000,
              price: 1520, prevClose: 1500, open: 1505, high: 1525, low: 1500, volume: 1000, amount: 152000000
            })),
            missing: []
          }
        }
      };
    }
    return { status: 404, json: { ok: false, error: { code: 'not_found', message: 'not found' } } };
  });

  let sandboxInvocations = 0;
  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    marketMode: 'gateway',
    gatewayOptions: { managed: false, baseUrl: gateway.baseUrl, token: '', probeIntervalMs: 0 },
    collectorFactory: (sandbox, store, opts) => {
      const guardedSandbox = { withResident: async () => { sandboxInvocations++; throw new Error('Playwright 不应在 gateway 模式下启动'); } };
      return new SandboxMarketCollector(guardedSandbox, store, { now: () => now, ...opts });
    }
  });

  try {
    const launchToken = new URL(app.launchUrl).hash.replace('#session=', '');
    const sessionRes = await fetch(`${app.origin}/api/session`, {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launchToken })
    });
    const { session } = await sessionRes.json();
    const authHeaders = { Authorization: `Bearer ${session}` };

    const healthState = await (await fetch(`${app.origin}/api/state?health=1`, { headers: authHeaders })).json();
    assert.equal(healthState.marketGateway.mode, 'gateway');
    assert.equal(healthState.marketGateway.ready, true);

    const fullState = await (await fetch(`${app.origin}/api/state`, { headers: authHeaders })).json();
    assert.equal(fullState.marketGateway.mode, 'gateway');

    const probeRes = await (await fetch(`${app.origin}/api/gateway/probe`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: app.origin, 'Content-Type': 'application/json' },
      body: '{}'
    })).json();
    assert.equal(probeRes.ready, true);
    assert.equal(fullState.marketGateway.ready, true);

    // 验证通过 gateway 批量拉取报价完全不触碰 Playwright 沙盒
    const batch = await app.scanner.collector.collectBatchQuotes([normalizeSymbol('sh600519')]);
    assert.equal(batch.get('sh600519')?.price, 1520);
    assert.equal(sandboxInvocations, 0);
  } finally {
    await app.close();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('SQLite sourceDomain 缓存隔离：从 gateway 回滚到 sandbox 失效异域缓存且不阻断恢复，持仓零丢失', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-rollback-'));
  const file = join(dir, 'finsoft.sqlite');
  const symbol = normalizeSymbol('sh600519');
  const now = Date.parse('2026-11-30T16:00:00+08:00');
  const gwBars = [
    { date: '2026-11-26', open: 10, close: 10, high: 10, low: 10, volume: 100 },
    { date: '2026-11-27', open: 10, close: 10, high: 10, low: 10, volume: 100 },
    { date: '2026-11-30', open: 10, close: 10.5, high: 10.6, low: 9.9, volume: 120 }
  ];
  const sandboxBars = [
    { date: '2026-11-26', open: 10, close: 10, high: 10, low: 10, volume: 100 },
    { date: '2026-11-27', open: 10, close: 10, high: 10, low: 10, volume: 100 },
    { date: '2026-11-30', open: 10, close: 10.2, high: 10.3, low: 9.9, volume: 110 }
  ];

  let store = new FinancialStore(file);
  try {
    store.syncMarketMode('gateway');
    const existing = store.findWatchBySecid(symbol.secid);
    const watch = store.saveWatchItem({ id: existing?.id, ...symbol, name: '贵州茅台', positionStatus: 'holding', costPrice: 10, holdingShares: 100 });
    const gwSource = { id: 'tencent', via: 'gateway', async bars() { return gwBars; } };
    const gwBackup = { ...gwSource, id: 'eastmoney' };
    const gwHistory = new MarketHistory(store, () => now, [gwSource, gwBackup], { sourceDomain: 'gateway' });
    const gwQuote = { quoteDate: '2026-11-30', quoteObservedAt: Date.parse('2026-11-30T15:00:00+08:00'), price: 10.5, prevClose: 10, open: 10, high: 10.6, low: 9.9, volume: 120 };
    const first = await gwHistory.read(null, symbol, 3, { quote: gwQuote, requireCurrent: true });
    assert.equal(first.raw.at(-1).close, 10.5);
    assert.equal(store.readMarketHistory(symbol.tencentCode).sourceDomain, 'gateway');
    assert.equal(store.marketReferences(symbol.tencentCode, '', { sourceDomain: 'gateway' }).length, 1);

    // 模拟回滚到 sandbox 模式重启
    store.close();
    store = new FinancialStore(file);
    store.syncMarketMode('sandbox');

    // 原 gateway 域日线已被置为失效，不会在 sandbox 模式被复用；且 gateway 的 confirmed 参考价不阻塞 sandbox 重建
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    assert.equal(store.marketReferences(symbol.tencentCode, '', { sourceDomain: 'sandbox' }).length, 0);

    let sandboxFetches = 0;
    const sbSource = { id: 'tencent', async bars() { sandboxFetches++; return sandboxBars; } };
    const sbHistory = new MarketHistory(store, () => now, [sbSource], { sourceDomain: 'sandbox' });
    const sbQuote = { source: 'sina-sandbox', quoteDate: '2026-11-30', quoteObservedAt: Date.parse('2026-11-30T15:00:00+08:00'), price: 10.2, prevClose: 10, open: 10, high: 10.3, low: 9.9, volume: 110 };
    const recovered = await sbHistory.read(null, symbol, 3, { quote: sbQuote, requireCurrent: true });
    assert.ok(sandboxFetches >= 2);
    assert.equal(recovered.raw.at(-1).close, 10.2);
    assert.equal(store.readMarketHistory(symbol.tencentCode).sourceDomain, 'sandbox');
    assert.ok(recovered.priceRevision > first.priceRevision);
    assert.equal(store.acceptsMarketHistoryRevision(symbol.tencentCode, first.priceRevision, '2026-11-30', now, []), false);
    assert.equal(store.marketReferences(symbol.tencentCode, '', { sourceDomain: 'gateway' })[0].closePrice, 10.5);

    // 持仓账本完整保留
    const afterWatch = store.watchItem(watch.id);
    assert.equal(afterWatch.positionStatus, 'holding');
    assert.equal(afterWatch.holdingShares, 100);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('MarketGatewayManager 托管启动探活与 /v1/shutdown 优雅关闭', async () => {
  let healthy = false;
  let shutdownCalled = false;
  let spawnedChild = null;
  let receivedToken = '';
  let instanceId = 'foreign';
  let holidays = '';
  let adjustedHolidays = '';

  const gateway = await startMockGateway(({ url, headers, method, body }) => {
    if (url.pathname === '/v1/health') {
      if (!healthy) return { status: 503, json: { ok: false, error: { code: 'starting', message: 'starting' } } };
      assert.equal(headers['x-gateway-token'], receivedToken);
      return { json: { ok: true, data: { status: 'ok', instanceId, uptimeSec: 1, providers: {} } } };
    }
    if (url.pathname === '/v1/calendar' && method === 'PUT') {
      adjustedHolidays = body.holidays;
      return { json: { ok: true } };
    }
    if (url.pathname === '/v1/shutdown' && method === 'POST') {
      assert.equal(headers['x-gateway-token'], receivedToken);
      shutdownCalled = true;
      setTimeout(() => {
        if (spawnedChild) {
          spawnedChild.exitCode = 0;
          spawnedChild.emit('exit', 0, null);
        }
      }, 20);
      return { status: 202, json: { ok: true, data: { shuttingDown: true } } };
    }
    return { status: 404, json: { ok: false } };
  });

  const fakeSpawn = (_bin, _args, opts) => {
    receivedToken = opts.env.MARKET_GATEWAY_TOKEN;
    assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'pipe']);
    const child = new EventEmitter();
    child.pid = 999999;
    child.exitCode = null;
    child.stderr = new EventEmitter();
    child.kill = () => {};
    spawnedChild = child;
    healthy = true;
    setTimeout(() => { instanceId = opts.env.MARKET_GATEWAY_INSTANCE; }, 80);
    return child;
  };

  try {
    const manager = new MarketGatewayManager({
      mode: 'hybrid',
      managed: true,
      baseUrl: gateway.baseUrl,
      startupTimeoutMs: 3_000,
      probeIntervalMs: 0,
      shutdownTimeoutMs: 1_000,
      holidaysProvider: () => holidays,
      spawnImpl: fakeSpawn
    });
    const started = await manager.start();
    assert.equal(started, true);
    assert.ok(receivedToken.length >= 20);
    assert.equal(manager.status().ready, true);
    assert.equal(manager.status().running, true);
    holidays = '2026-12-01';
    assert.equal(manager.available, false);
    await manager.syncCalendar();
    assert.equal(manager.available, true);
    assert.equal(adjustedHolidays, holidays);

    await manager.stop();
    assert.equal(shutdownCalled, true);
    assert.equal(manager.status().running, false);
    assert.equal(manager.status().ready, false);
  } finally {
    await gateway.close();
  }
});

test('createGatewayDailySources 保持真实上游供应商 ID 且支持四源独立日 K 与扩展端点读取', async () => {
  const now = Date.parse('2026-11-30T16:00:00+08:00');
  const seenProviders = [];
  let invalidKline = false;
  const gateway = await startMockGateway(({ url }) => {
    if (url.pathname === '/v1/market/overview') {
      return {
        json: {
          ok: true, serverTime: now, source: 'gateway-eastmoney', upstreamVendor: 'eastmoney', degraded: false,
          data: {
            indices: [{ secid: '1.000001', code: '000001', name: '上证指数', price: 3674.49, quoteDate: '2026-11-30', quoteObservedAt: now - 3_600_000 }],
            breadth: { up: 3500, down: 1200, flat: 100, upRatio: 74.47 }
          }
        }
      };
    }
    if (url.pathname === '/v1/fund-flow') {
      return {
        json: {
          ok: true, serverTime: now, source: 'gateway-eastmoney', upstreamVendor: 'eastmoney',
          data: { quoteDate: '2026-11-30', quoteObservedAt: now - 3_600_000, quoteUnverified: false, mainNetInflow: 8800000 }
        }
      };
    }
    if (url.pathname === '/v1/announcements') {
      return {
        json: {
          ok: true, serverTime: now, source: 'gateway-eastmoney', upstreamVendor: 'eastmoney',
          data: { tencentCode: 'sh600519', items: [{ date: '2026-11-30', title: '测试公告', url: 'https://example.com/1' }] }
        }
      };
    }
    const provider = url.searchParams.get('provider');
    seenProviders.push(provider);
    return {
      json: {
        ok: true,
        serverTime: now,
        source: `gateway-${provider}`,
        upstreamVendor: invalidKline ? 'tencent' : provider,
        data: {
          tencentCode: invalidKline ? 'sz000001' : url.searchParams.get('symbol'),
          mode: invalidKline ? 'raw' : url.searchParams.get('mode'),
          lastBarDate: '2026-11-30',
          bars: [{ date: '2026-11-30', open: 10, close: 10.5, high: 10.6, low: 9.9, volume: 120 }]
        }
      }
    };
  });
  try {
    const client = new MarketGatewayClient({ baseUrl: gateway.baseUrl });
    const [gwTencent, gwSina, gwEastmoney, gwSohu] = createGatewayDailySources(client);
    assert.deepEqual([gwTencent.id, gwSina.id, gwEastmoney.id, gwSohu.id], ['tencent', 'sina', 'eastmoney', 'sohu']);
    const sh = normalizeSymbol('sh600519');
    const bj = normalizeSymbol('bj920002');
    assert.equal((await gwTencent.bars(null, sh, { mode: 'qfq', limit: 10 })).length, 1);
    assert.equal((await gwEastmoney.bars(null, sh, { mode: 'qfq', limit: 10 })).length, 1);
    assert.equal((await gwEastmoney.bars(null, bj, { mode: 'raw', limit: 10 })).length, 1);
    assert.equal((await gwSina.bars(null, sh, { mode: 'raw', limit: 10 })).length, 1);
    assert.equal((await gwSina.bars(null, sh, { mode: 'qfq', limit: 10 })).length, 0);
    assert.equal((await gwSohu.bars(null, sh, { mode: 'raw', limit: 10 })).length, 1);
    assert.equal((await gwSohu.bars(null, bj, { mode: 'raw', limit: 10 })).length, 0);
    assert.deepEqual(seenProviders, ['tencent', 'eastmoney', 'eastmoney', 'sina', 'sohu']);
    invalidKline = true;
    assert.deepEqual(await gwEastmoney.bars(null, sh, { mode: 'qfq', limit: 10 }), []);

    const ov = await client.marketOverview();
    assert.equal(ov.breadth.upRatio, 74.47);
    const ff = await client.fundFlow('1.600519');
    assert.equal(ff.mainNetInflow, 8800000);
    const ann = await client.announcements('sh600519');
    assert.equal(ann.tencentCode, 'sh600519');
    assert.equal(ann.items[0].title, '测试公告');
  } finally {
    await gateway.close();
  }
});

test('沪深腾讯和新浪已完成定稿确认时不请求东财，北交所和前复权缺失时仍用东财', async () => {
  const day = '2026-11-30';
  const now = Date.parse(day + 'T16:00:00+08:00');
  const bars = ['2026-11-26', '2026-11-27', day].map(date => ({ date, open: 10, close: 10, high: 10, low: 10, volume: 100 }));
  const cases = [
    ['sh000001', false, ['tencent:raw', 'sina:raw']],
    ['sh600519', false, ['tencent:raw', 'tencent:qfq', 'sina:raw']],
    ['sh510300', false, ['tencent:raw', 'tencent:qfq', 'sina:raw']],
    ['bj920002', false, ['tencent:raw', 'tencent:qfq', 'eastmoney:raw', 'eastmoney:qfq']],
    ['sh600519', true, ['tencent:raw', 'tencent:qfq', 'sina:raw', 'eastmoney:raw', 'eastmoney:qfq']]
  ];
  for (const [code, missingQfq, expected] of cases) {
    const store = new FinancialStore(':memory:');
    const requests = [];
    const client = { isCircuitOpen: () => false, async dailyKline(tencentCode, { provider, mode }) {
      requests.push(`${provider}:${mode}`);
      return { tencentCode, mode, upstreamVendor: provider,
        bars: missingQfq && provider === 'tencent' && mode === 'qfq' ? [] : bars };
    } };
    try {
      const history = new MarketHistory(store, () => now, createGatewayDailySources(client), { sourceDomain: 'gateway' });
      const result = await history.read(null, normalizeSymbol(code), 2);
      assert.deepEqual(requests, expected, code);
      assert.equal(result.finalizedDate, day);
      assert.ok(result.finalizedVendors.includes(code.startsWith('bj') ? 'eastmoney' : 'sina'));
    } finally {
      store.close();
    }
  }
});

test('网关未就绪或熔断时日 K 仍可用腾讯和东财直连确认', async () => {
  const symbol = normalizeSymbol('sh000001');
  const rows = ['2026-11-26', '2026-11-27'].map(date => [date, 3000, 3001, 3010, 2990, 100]);
  for (const ready of [false, true]) {
    const store = new FinancialStore(':memory:');
    const client = { isCircuitOpen: () => ready, dailyKline: async () => assert.fail('不可用网关不应被请求') };
    const context = { request: { async get(url) {
      const data = url.includes('ifzq') ? { code: 0, data: { sh000001: { day: rows } } }
        : { data: { code: symbol.code, market: 1, klines: rows.map(row => row.join(',')) } };
      return { status: () => 200, ok: () => true, json: async () => data };
    } } };
    try {
      const collector = new SandboxMarketCollector({}, store, { marketMode: 'hybrid', gatewayClient: client,
        gatewayAvailable: () => ready, now: () => Date.parse('2026-11-30T10:00:00+08:00') });
      const history = await collector.history.read(context, symbol, 2, { requireCurrent: true });
      assert.equal(history.raw.at(-1).date, '2026-11-27');
      assert.deepEqual(history.finalizedVendors, ['tencent', 'eastmoney']);
      assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
    } finally {
      store.close();
    }
  }
});

test('网关定稿须由独立供应商确认，同供应商直连和网关不重复计数', async () => {
  const store = new FinancialStore(':memory:');
  let now = Date.parse('2026-11-30T15:10:00+08:00');
  const symbol = normalizeSymbol('sh000001');
  const day = '2026-11-30';
  let competingClose = 3100;
  const source = (id, close) => ({ id, async bars() {
    return [{ date: '2026-11-27', open: 3000, close: 3000, high: 3000, low: 3000, volume: 100 },
      { date: day, open: 3000, close: close(), high: 3100, low: 3000, volume: 100 }];
  } });
  try {
    store.syncMarketMode('gateway');
    const history = new MarketHistory(store, () => now, [source('tencent', () => 3000), source('tencent', () => 3000),
      source('eastmoney', () => competingClose)], { sourceDomain: 'gateway' });
    await assert.rejects(history.read(null, symbol, 2), /两家独立行情源确认/);
    assert.equal(store.readMarketHistory(symbol.tencentCode), null);
    now = Date.parse('2026-12-01T10:00:00+08:00');
    await assert.rejects(history.read(null, symbol, 2), /2026-11-30.*两家独立/);
    competingClose = 3000;
    const recovered = await history.read(null, symbol, 2);
    assert.deepEqual(recovered.finalizedVendors, ['tencent', 'eastmoney']);
    assert.ok(store.acceptsMarketHistoryRevision(symbol.tencentCode, recovered.priceRevision, day, now, []));
  } finally {
    store.close();
  }
});

test('大盘新定稿版本可接替稍晚的旧时间戳，旧信号仍不可推送', () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-30';
  const now = Date.parse(`${date}T16:00:00+08:00`);
  const quoteObservedAt = Date.parse(`${date}T15:00:00+08:00`);
  const symbol = normalizeSymbol('sh000001');
  const publish = (domain, revision) => {
    const bar = { date, open: 3000, high: 3010, low: 2990, close: 3000, volume: 100 };
    store.publishMarketHistory(symbol, finalizedTestHistory({ kind: 'index', raw: [bar], adjusted: [bar], priceRevision: revision,
      revisionDates: [], calendarRevisionDates: [], finalizedDate: date, finalizedVendors: ['tencent', 'sina'] }), { sourceDomain: domain });
  };
  const observe = (revision, stamp, session, action) => {
    const capturedAt = new Date(now).toISOString();
    const signal = { targetKey: 'MARKET', targetKind: 'market', targetName: '大盘', price: 3000, action,
      actionLabel: action, score: action === 'sell' ? 10 : 80, confidence: 70, capturedAt, dimensions: [], reasons: [], risks: [],
      levels: { quoteDate: date, quoteObservedAt: stamp, scanStartedAt: revision, scanSession: session,
        marketHistoryRevision: revision, marketHistoryLastDate: date, decisionSettingsKey: decisionSettingsKey(store.settings()) } };
    return store.recordMarketObservation({ capturedAt, sessionPhase: 'closed', score: signal.score, action, summary: '',
      payload: { marketDate: date, signal } }, { forceHistory: true, now });
  };
  try {
    store.syncMarketMode('sandbox');
    publish('sandbox', 0);
    assert.ok(observe(0, quoteObservedAt + 3000, 'old', 'buy').accepted);

    store.syncMarketMode('gateway');
    publish('gateway', 1);
    assert.equal(store.getLatestSnapshot('MARKET'), null);
    const recovered = observe(1, quoteObservedAt, 'new', 'buy');
    assert.equal(recovered.accepted, true);

    const later = observe(1, quoteObservedAt, 'next-process', 'sell');
    assert.ok(later.accepted);
    const scanner = new MarketScanner(store, {}, { now: () => now }, {});
    assert.doesNotThrow(() => scanner.assertSignalAvailable(later.signal));
    assert.throws(() => scanner.assertSignalAvailable(recovered.signal), /已有更新的信号/);

    publish('gateway', 2);
    assert.ok(observe(2, quoteObservedAt, 'next-process', 'buy').accepted);
    assert.equal(observe(1, quoteObservedAt + 5000, 'new', 'sell').accepted, false);
  } finally {
    store.close();
  }
});

test('盘中修订后的日 K 可用仍新鲜的备用报价接替失效快照', () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-30';
  const lastDate = '2026-11-27';
  const now = Date.parse(date + 'T10:05:00+08:00');
  const symbol = normalizeSymbol('sh000001');
  const publish = (revision, close) => {
    const bars = [{ date: lastDate, open: 3000, high: 3010, low: 2990, close, volume: 100 }];
    store.publishMarketHistory(symbol, finalizedTestHistory({ kind: 'index', raw: bars, adjusted: bars, priceRevision: revision,
      revisionDates: revision > 1 ? [lastDate] : [], calendarRevisionDates: [] }));
  };
  const observe = (revision, time, details = {}) => {
    const capturedAt = new Date(now).toISOString();
    const signal = { targetKey: 'MARKET', targetKind: 'market', targetName: '大盘', price: 3000, action: 'hold',
      actionLabel: '观察', score: 50, confidence: 70, capturedAt, dimensions: [], reasons: [], risks: [],
      levels: { quoteDate: date, quoteObservedAt: Date.parse(date + 'T' + time + ':00+08:00'),
        marketHistoryRevision: revision, marketHistoryLastDate: lastDate, ...details } };
    return store.recordMarketObservation({ capturedAt, sessionPhase: 'morning', score: signal.score,
      action: signal.action, summary: '', payload: { marketDate: date, signal } }, { now, holidays: [] });
  };

  try {
    publish(1, 3000);
    assert.equal(observe(1, '10:04').accepted, true);
    publish(2, 3001);
    assert.equal(store.acceptsSignalHistory(store.getLatestSnapshot('MARKET'), symbol.tencentCode, now, []), false);
    assert.equal(observe(2, '09:57').accepted, false);
    assert.equal(observe(2, '10:03', { quoteUnverified: true }).accepted, false);
    assert.equal(observe(2, '10:03', { quoteDependencies: [
      { price: 10000, quoteDate: date, quoteObservedAt: Date.parse(date + 'T09:57:00+08:00') }
    ] }).accepted, false);
    assert.equal(observe(3, '10:05').accepted, false);
    assert.equal(observe(2, '10:03').accepted, true);
    assert.equal(observe(2, '10:02').accepted, false);
    assert.equal(observe(1, '10:05').accepted, false);
    assert.equal(store.getLatestSnapshot('MARKET').levels.marketHistoryRevision, 2);
    assert.equal(store.latestMarketSnapshot().payload.signal.levels.marketHistoryRevision, 2);
  } finally {
    store.close();
  }
});

test('健康纯网关不被手动 Chrome 窗口阻塞，轮动雷达共用在途扫描', async () => {
  const store = new FinancialStore(':memory:');
  const gate = Promise.withResolvers();
  let scans = 0;
  try {
    store.saveSettings({ scanOutsideTradingHours: true });
    const scanner = new MarketScanner(store, { isManualOpen: () => true }, { marketMode: 'gateway' }, {});
    scanner._executeScan = async () => { scans++; return { errors: [] }; };
    await scanner.tick();
    assert.equal(scans, 1);

    let reads = 0;
    const collector = { async collectDailyView() { reads++; await gate.promise; return { bars: [] }; } };
    const first = scanSectorRotationRadar(collector, store);
    assert.equal(scanSectorRotationRadar(collector, store), first);
    gate.resolve();
    await assert.rejects(first, /未取得可核验/);
    assert.equal(reads, 18);
  } finally {
    gate.resolve();
    store.close();
  }
});

test('网关重启不复用上一个生命周期仍在途的探活', async () => {
  const oldHealth = Promise.withResolvers();
  let probes = 0;
  const manager = new MarketGatewayManager({ mode: 'gateway', managed: false, probeIntervalMs: 0,
    clientFactory: () => ({ health: () => ++probes === 1 ? oldHealth.promise : Promise.resolve({ status: 'ok' }) }) });
  const original = manager.start();
  try {
    await manager.stop();
    assert.equal(await manager.start(), true);
    oldHealth.resolve({ status: 'ok' });
    assert.equal(await original, false);
    assert.equal(manager.available, true);
    assert.equal(probes, 2);
  } finally {
    oldHealth.resolve({ status: 'ok' });
    await manager.stop();
  }
});

test('托管网关连续探活失联回收旧进程，恢复后重新就绪', { timeout: 12_000 }, async () => {
  let instanceId;
  let unhealthy = false;
  let foreign = false;
  const children = [];
  const manager = new MarketGatewayManager({
    mode: 'hybrid', probeIntervalMs: 0, shutdownTimeoutMs: 0,
    spawnImpl: (_bin, _args, options) => {
      instanceId = options.env.MARKET_GATEWAY_INSTANCE;
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']
      });
      children.push(child);
      return child;
    },
    clientFactory: () => ({
      async health() {
        if (unhealthy) throw new Error('fixture timeout');
        return { status: 'ok', instanceId: foreign ? 'different-instance' : instanceId,
          uptimeSec: 1, providers: { tencent: { capabilities: { quotes: { ready: false } } } } };
      },
      status: () => ({ circuitOpen: false }),
      shutdown: async () => false
    })
  });

  try {
    assert.equal(await manager.start(), true);
    unhealthy = true;
    for (let index = 0; index < 2; index++) assert.equal((await manager.probe()).running, true);
    unhealthy = false;
    assert.equal((await manager.probe()).ready, true); // 单个供应商降级仍是健康的网关进程。
    unhealthy = true;
    for (let index = 0; index < 2; index++) assert.equal((await manager.probe()).running, true);
    unhealthy = false;
    foreign = true;
    for (let index = 0; index < 3; index++) {
      const status = await manager.probe();
      assert.equal(status.ready, false);
      assert.equal(status.running, true);
    }
    foreign = false;
    unhealthy = true;
    for (let index = 0; index < 2; index++) assert.equal((await manager.probe()).restartAttempts, 0);
    const recovering = await manager.probe();
    assert.equal(recovering.running, false);
    assert.equal(recovering.restartAttempts, 1);
    assert.match(recovering.lastError, /fixture timeout/);
    unhealthy = false;
    for (let index = 0; index < 60 && children.length < 2; index++) await delay(50);
    assert.equal(children.length, 2);
    assert.equal((await manager.probe()).ready, true);
    assert.notEqual(manager.status().pid, children[0].pid);
  } finally {
    await manager.stop();
  }
});

test('网关首次启动和退避重启都回收一直未通过探活的子进程', { timeout: 12_000 }, async () => {
  let instanceId;
  const children = [];
  const manager = new MarketGatewayManager({
    mode: 'gateway', startupTimeoutMs: 350, probeIntervalMs: 0, shutdownTimeoutMs: 0,
    spawnImpl: (_bin, _args, options) => {
      instanceId = options.env.MARKET_GATEWAY_INSTANCE;
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']
      });
      children.push(child);
      return child;
    },
    clientFactory: () => ({
      async health() {
        if (children.length < 3) throw new Error('启动探活超时');
        return { status: 'ok', instanceId, uptimeSec: 1 };
      },
      status: () => ({ circuitOpen: false }),
      shutdown: async () => false
    })
  });
  try {
    assert.equal(await manager.start(), false);
    assert.match(manager.status().lastError, /启动超时/);
    assert.equal(manager.status().running, false);
    const deadline = Date.now() + 10_000;
    while (!manager.status().ready && Date.now() < deadline) await delay(50);
    assert.equal(manager.status().ready, true);
    assert.equal(manager.status().restartAttempts, 2);
    assert.equal(children.length, 3);
    assert.ok(children.slice(0, 2).every(child => child.exitCode != null || child.signalCode != null));
  } finally {
    await manager.stop();
  }
});

test('混合模式优先使用健康网关，并为无效报价按需启动直连', async () => {
  const now = Date.parse('2026-11-30T10:00:00+08:00');
  const store = new FinancialStore(':memory:');
  const symbol = normalizeSymbol('sh600519');
  let badQuote = false;
  let browserRequests = 0;
  const fields = Array(50).fill('');
  Object.assign(fields, { 1: 'Ticker', 2: symbol.code, 3: '10.2', 4: '10', 5: '10', 6: '100',
    30: '20261130100000', 33: '10.3', 34: '9.9' });
  const context = { request: { async get(url) {
    assert.match(url, /qt\.gtimg\.cn/);
    return { status: () => 200, ok: () => true, body: async () => Buffer.from(`v_sh600519="${fields.join('~')}";`) };
  } } };
  const sandbox = { async withResident(_sandbox, fn) { browserRequests++; return fn({ context }); } };
  const client = { isCircuitOpen: () => false, async batchQuotes() {
    return { items: [{ ...symbol, name: 'Ticker', nameVerified: true, price: badQuote ? null : 10.1, prevClose: 10,
      quoteUnverified: badQuote, quoteDate: '2026-11-30', quoteObservedAt: now }] };
  } };
  try {
    const collector = new SandboxMarketCollector(sandbox, store, { now: () => now, marketMode: 'hybrid', gatewayClient: client });
    assert.equal((await collector.lookupSymbol(symbol.secid, symbol.tencentCode)).price, 10.1);
    assert.equal(browserRequests, 0);
    badQuote = true;
    assert.equal((await collector.lookupSymbol(symbol.secid, symbol.tencentCode)).price, 10.2);
    assert.equal(browserRequests, 1);
  } finally {
    store.close();
  }
});

test('Python 可执行文件缺失时清理子进程并安排重试', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-no-python-'));
  const manager = new MarketGatewayManager({ mode: 'gateway', pythonBin: join(dir, 'missing-python.exe'),
    startupTimeoutMs: 2000, probeIntervalMs: 0 });
  try {
    assert.equal(await manager.start(), false);
    const status = manager.status();
    assert.equal(status.running, false);
    assert.ok(status.restartAttempts >= 1);
    assert.match(status.lastError, /启动失败/);
  } finally {
    await manager.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('旧库首次进入网关失效异域窗口，迁移保留原有参考价', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-old-reference-'));
  const file = join(dir, 'finsoft.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE market_daily_references (
    symbol TEXT NOT NULL, date TEXT NOT NULL, referencePrevClose REAL NOT NULL,
    limitUp REAL, limitDown REAL, closePrice REAL, confirmed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(symbol, date));
    INSERT INTO market_daily_references VALUES ('sh600519', '2026-11-30', 10, 11, 9, 10.5, 1);`);
  legacy.close();
  const store = new FinancialStore(file);
  try {
    const symbol = normalizeSymbol('sh600519');
    const date = '2026-11-30';
    const bars = [{ date, open: 10, high: 10.5, low: 10, close: 10.5, volume: 100 }];
    store.publishMarketHistory(symbol, finalizedTestHistory({ raw: bars, adjusted: bars, kind: symbol.kind,
      priceRevision: 0, revisionDates: [], calendarRevisionDates: [] }));
    assert.equal(store.syncMarketMode('gateway').previousMode, null);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    store.saveMarketReference(symbol.tencentCode, date, { referencePrevClose: 10.3 }, false, 'gateway');
    assert.equal(store.marketReferences(symbol.tencentCode, date)[0].confirmed, 0);
    assert.equal(store.marketReferences(symbol.tencentCode, date, { sourceDomain: 'sandbox' })[0].closePrice, 10.5);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('网页实时热切换行情通道：sandbox ↔ gateway ↔ hybrid 持久化重启恢复与 sourceDomain 缓存隔离', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-hot-switch-'));
  const gateway = await startMockGateway(({ url }) => {
    if (url.pathname === '/v1/health') {
      return { json: { ok: true, serverTime: Date.now(), data: { status: 'ok', uptimeSec: 5, providers: { tencent: { upstreamVendor: 'tencent', capabilities: {} } } } } };
    }
    return { status: 404, json: { ok: false, error: { code: 'not_found', message: 'not found' } } };
  });
  let app = null;
  let restarted = null;
  const savedEnv = process.env.FINSOFT_MARKET_MODE;
  delete process.env.FINSOFT_MARKET_MODE;
  try {
    app = await startApp({
      root: dir,
      port: 0,
      autoSchedule: false,
      gatewayOptions: { managed: false, baseUrl: gateway.baseUrl, token: 'test-token', probeIntervalMs: 0 }
    });
    const call = await connectConsole(app);
    const initial = await call('/api/state?health=1');
    assert.equal(initial.status, 200);
    assert.equal(initial.data.marketGateway.mode, 'sandbox');
    assert.equal(initial.data.marketGateway.configuredMode, 'sandbox');
    assert.equal(initial.data.marketGateway.envOverride, false);
    assert.equal(initial.data.marketGateway.ready, false);
    assert.equal(app.gatewayManager, null);

    // 写入 sandbox 日线与持仓，验证热切换至 gateway 后异域缓存失效且持仓不丢失
    const symbol = normalizeSymbol('sh600519');
    const bars = [{ date: '2026-11-30', open: 1500, high: 1520, low: 1495, close: 1510, volume: 1000 }];
    app.store.publishMarketHistory(symbol, finalizedTestHistory({
      raw: bars, adjusted: bars, kind: symbol.kind, priceRevision: 1, revisionDates: [], calendarRevisionDates: []
    }), { sourceDomain: 'sandbox' });
    const watch = app.store.listWatchlist().find(item => item.tencentCode === 'sh600519');
    app.store.openInitialStockPosition(watch.id, { expectedRevision: watch.decisionRevision, costPrice: 1505, holdingShares: 100 });

    const toGateway = await call('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(toGateway.status, 200);
    assert.equal(toGateway.data.mode, 'gateway');
    assert.equal(toGateway.data.ready, true);
    assert.ok(app.gatewayManager);
    assert.equal(app.store.settings().marketMode, 'gateway');
    assert.equal(app.store.readMarketHistory('sh600519').valid, false);
    const afterSwitchWatch = app.store.watchItem(watch.id);
    assert.equal(afterSwitchWatch.positionStatus, 'holding');
    assert.equal(afterSwitchWatch.costPrice, 1505);
    assert.equal(afterSwitchWatch.holdingShares, 100);

    // gateway -> hybrid 复用同一个 gatewayManager 实例，不失效同域缓存
    app.store.publishMarketHistory(symbol, finalizedTestHistory({
      raw: bars, adjusted: bars, kind: symbol.kind, priceRevision: 2, revisionDates: [], calendarRevisionDates: [],
      finalizedDate: '2026-11-30', finalizedVendors: ['tencent', 'sina']
    }), { sourceDomain: 'gateway' });
    const gwManagerBeforeHybrid = app.gatewayManager;
    const toHybrid = await call('/api/gateway/mode', { mode: 'hybrid' });
    assert.equal(toHybrid.status, 200);
    assert.equal(toHybrid.data.mode, 'hybrid');
    assert.equal(toHybrid.data.ready, true);
    assert.equal(app.gatewayManager, gwManagerBeforeHybrid);
    assert.equal(app.store.readMarketHistory('sh600519').valid, true);

    // 重启后不传 marketMode 与环境变量，自动按 config.json 恢复为 hybrid
    await app.close();
    app = null;
    restarted = await startApp({
      root: dir,
      port: 0,
      autoSchedule: false,
      gatewayOptions: { managed: false, baseUrl: gateway.baseUrl, token: 'test-token', probeIntervalMs: 0 }
    });
    const callRestarted = await connectConsole(restarted);
    const restartedState = await callRestarted('/api/state?health=1');
    assert.equal(restartedState.data.marketGateway.mode, 'hybrid');
    assert.equal(restartedState.data.marketGateway.ready, true);
    assert.ok(restarted.gatewayManager);

    // 网页切回 sandbox：回收网关管理器，失效 gateway 域缓存，配置写回 sandbox
    const toSandbox = await callRestarted('/api/gateway/mode', { mode: 'sandbox' });
    assert.equal(toSandbox.status, 200);
    assert.equal(toSandbox.data.mode, 'sandbox');
    assert.equal(toSandbox.data.ready, false);
    assert.equal(restarted.gatewayManager, null);
    assert.equal(restarted.store.settings().marketMode, 'sandbox');
    assert.equal(restarted.store.readMarketHistory('sh600519').valid, false);
  } finally {
    if (savedEnv === undefined) delete process.env.FINSOFT_MARKET_MODE;
    else process.env.FINSOFT_MARKET_MODE = savedEnv;
    await app?.close();
    await restarted?.close();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('网页实时热切换并发与失败保护：网关启动失败保持原模式，在途探活拒绝切换', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-hot-switch-guard-'));
  let healthy = false;
  const probeStarted = Promise.withResolvers();
  const releaseSlowProbe = Promise.withResolvers();
  let slowProbeActive = false;
  const gateway = await startMockGateway(async ({ url }) => {
    if (url.pathname === '/v1/health') {
      if (slowProbeActive) {
        probeStarted.resolve();
        await releaseSlowProbe.promise;
      }
      if (!healthy) {
        return { status: 503, json: { ok: false, error: { code: 'provider_unavailable', message: '网关初始化失败' } } };
      }
      return { json: { ok: true, serverTime: Date.now(), data: { status: 'ok', uptimeSec: 3, providers: {} } } };
    }
    return { status: 404, json: { ok: false, error: { code: 'not_found', message: 'not found' } } };
  });

  let app = null;
  try {
    app = await startApp({
      root: dir,
      port: 0,
      autoSchedule: false,
      marketMode: 'sandbox',
      gatewayOptions: { managed: false, baseUrl: gateway.baseUrl, token: 'test-token', probeIntervalMs: 0 }
    });
    const post = await connectConsole(app);

    // 非法模式返回 400
    const bad = await post('/api/gateway/mode', { mode: 'unknown' });
    assert.equal(bad.status, 400);

    // 网关不可达时切至 gateway 失败并保持 sandbox 不变
    const failed = await post('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(failed.status, 502);
    assert.equal(failed.data.code, 'gateway_start_failed');
    assert.equal(app.gatewayManager, null);
    assert.equal(app.store.settings().marketMode, 'sandbox');

    // 恢复健康并切至 gateway
    healthy = true;
    const switched = await post('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.mode, 'gateway');

    // 发起慢探活期间并发切回 sandbox 应返回 409 busy 并维持原模式
    slowProbeActive = true;
    const probePromise = post('/api/gateway/probe', {});
    await Promise.race([probeStarted.promise, probePromise.then(() => assert.fail('探活未进入受控等待'))]);
    const conflict = await post('/api/gateway/mode', { mode: 'sandbox' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'busy');
    assert.equal(app.store.settings().marketMode, 'gateway');

    slowProbeActive = false;
    releaseSlowProbe.resolve();
    const probeDone = await probePromise;
    assert.equal(probeDone.status, 200);
    assert.equal(probeDone.data.ready, true);
  } finally {
    releaseSlowProbe.resolve();
    await app?.close();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('退出时取消在途热切换并回收尚未探活完成的托管子进程', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-exit-'));
  const probing = Promise.withResolvers();
  const health = Promise.withResolvers();
  let app, child, switching, closing;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox', gatewayOptions: {
      managed: true, probeIntervalMs: 0,
      spawnImpl() {
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
        return child;
      },
      clientFactory: () => ({
        health() {
          probing.resolve();
          return health.promise;
        },
        status: () => ({})
      })
    } });
    const post = await connectConsole(app);
    switching = post('/api/gateway/mode', { mode: 'gateway' });
    await Promise.race([probing.promise, switching.then(() => assert.fail('预期网关探活仍在进行'))]);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(2_500) });
    closing = app.close();
    await exited;
    health.resolve({ status: 'ok' });
    const response = await switching;
    assert.equal(response.status, 409);
    assert.equal(response.data.code, 'busy');
    await closing;
    assert.equal(app.gatewayManager, null);
    assert.equal(JSON.parse(await readFile(join(root, 'config.json'), 'utf8')).marketMode, 'sandbox');
  } finally {
    health.resolve({ status: 'ok' });
    if (child && child.exitCode == null && child.signalCode == null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await Promise.allSettled([switching, closing ?? app?.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test('热切换写入失败保留运行模式、配置和日线，后续可重试', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-rollback-'));
  let app, other;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox', gatewayOptions: {
      managed: false, probeIntervalMs: 0,
      clientFactory: () => ({ health: async () => ({ status: 'ok' }), status: () => ({}) })
    } });
    const call = await connectConsole(app);
    const sym = normalizeSymbol('sh600519');
    const bars = [{ date: '2026-11-30', open: 1500, high: 1520, low: 1495, close: 1510, volume: 1000 }];
    app.store.publishMarketHistory(sym, finalizedTestHistory({
      kind: sym.kind, raw: bars, adjusted: bars, priceRevision: 1, revisionDates: [], calendarRevisionDates: []
    }));
    const configPath = join(root, 'config.json');
    const originalConfig = await readFile(configPath, 'utf8');
    other = new DatabaseSync(join(root, 'finsoft.sqlite'));
    const assertRolledBack = async () => {
      const { data: { marketGateway } } = await call('/api/state?health=1');
      assert.equal(marketGateway.mode, 'sandbox');
      assert.equal(marketGateway.configuredMode, 'sandbox');
      assert.equal(app.gatewayManager, null);
      assert.equal(app.scanner.collector.marketMode, 'sandbox');
      assert.equal(app.store.activeSourceDomain, 'sandbox');
      assert.equal(app.store.readMarketHistory(sym.tencentCode).valid, true);
      assert.equal(other.prepare("SELECT value FROM settings WHERE key='lastMarketMode'").get().value, 'sandbox');
      assert.equal(await readFile(configPath, 'utf8'), originalConfig);
    };

    // 使用另一 SQLite 连接持有写锁，缩短测试等待时间。
    app.store.db.exec('PRAGMA busy_timeout=0');
    other.exec('BEGIN IMMEDIATE');
    try {
      assert.equal((await call('/api/gateway/mode', { mode: 'gateway' })).status, 500);
    } finally {
      other.exec('ROLLBACK');
    }
    await assertRolledBack();

    // 模拟配置文件替换失败，此时已经执行的日线失效也应回滚。
    const fileWrite = t.mock.method(app.store, 'writeConfigFile', () => { throw new Error('fixture config write failed'); });
    try {
      assert.equal((await call('/api/gateway/mode', { mode: 'gateway' })).status, 500);
    } finally {
      fileWrite.mock.restore();
    }
    await assertRolledBack();

    const exec = app.store.db.exec.bind(app.store.db);
    const commit = t.mock.method(app.store.db, 'exec', sql => {
      if (sql === 'COMMIT') throw new Error('fixture commit failed');
      return exec(sql);
    });
    try {
      assert.equal((await call('/api/gateway/mode', { mode: 'gateway' })).status, 500);
    } finally {
      commit.mock.restore();
    }
    await assertRolledBack();

    const switched = await call('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.configuredMode, 'gateway');
    assert.equal(app.store.readMarketHistory(sym.tencentCode).valid, false);
  } finally {
    other?.close();
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('进入纯网关释放空闲的常驻 Chrome，并重新调度旧源退避暂停的扫盘', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-idle-'));
  const time = Date.parse('2026-12-01T10:00:00+08:00');
  t.mock.timers.enable({ apis: ['Date'], now: time });
  let app;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox', gatewayOptions: {
      managed: false, probeIntervalMs: 0,
      clientFactory: () => ({ health: async () => ({ status: 'ok' }), status: () => ({}) })
    } });
    const call = await connectConsole(app);
    const collector = app.scanner.collector;
    const collect = t.mock.method(collector, 'collectMarketOverview', async () => ({
      marketDateSource: 'live_quote', marketDate: '2026-11-30', quoteUnverified: true
    }));
    for (let index = 0; index < 3; index++) {
      await app.scanner.tick();
      if (index < 2) t.mock.timers.tick(60_000);
    }
    assert.equal(collect.mock.callCount(), 3);
    assert.equal(app.scanner.nextScanAt, Date.now() + 900_000);

    let closeCount = 0;
    app.sandbox.residents.set('eastmoney', { keepAwake: true, context: { async close() { closeCount++; } } });
    assert.equal(await app.sandbox.sleepResident('eastmoney', { automatic: true }), false);
    const switched = await call('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(switched.status, 200);
    assert.equal(closeCount, 1);
    assert.equal(app.sandbox.statusList(['eastmoney'])[0].state, 'idle');
    assert.equal(app.scanner.status().session.isTrading, true);
    assert.ok(app.scanner.status().marketDataError);
    await app.scanner.tick();
    assert.equal(collect.mock.callCount(), 4);
    assert.equal(app.scanner.staleDateStreak, 1);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('扫盘、单标、定时计划、回测、雷达、复盘和重建在途时都拒绝热切换', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-active-'));
  let app;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox' });
    const call = await connectConsole(app);
    const collector = app.scanner.collector;
    const watch = app.store.listWatchlist().find(item => item.tencentCode === 'sh600519');
    const plan = app.store.savePlan({ label: '汇总', cronExpression: '10 15 * * 1-5' });
    app.store.recordSignal({
      targetKey: watch.secid, targetName: watch.name, targetKind: watch.kind, action: 'buy', actionLabel: '买入',
      score: 75, confidence: 80, price: 10, capturedAt: '2025-01-06T06:00:00.000Z',
      dimensions: [], reasons: [], risks: [], levels: {}
    }, { forceHistory: true });
    const unavailable = async () => { throw new Error('fixture source unavailable'); };
    const replace = (method, fn = unavailable) => t.mock.method(collector, method, fn);
    for (const method of ['collectDailyView', 'collectTargetBundle', 'collectBenchmarkHistory', 'collectBatchQuotes', 'collectMarketOverview']) {
      replace(method);
    }
    const security = { code: '600519', kind: 'stock' };
    const cases = [
      ['/api/scan/now', {}, 'collectMarketOverview'],
      ['/api/scan/target', { id: watch.id }, 'collectTargetBundle'],
      ['/api/plans/run', { id: plan.id }, 'collectBatchQuotes'],
      ['/api/backtest/run', security, 'collectBacktestHistory'],
      ['/api/radar/scan', {}, 'collectBatchQuotes'],
      ['/api/scorecard/evaluate', {}, 'collectBenchmarkHistory'],
      ['/api/kline/rebuild', { ...security, period: 'day' }, 'rebuildTargetKlines']
    ];
    for (const [path, body, method] of cases) {
      // 让定时计划走到雷达阶段，单独核对扫盘结束后的计划保护。
      const planScan = path === '/api/plans/run'
        ? t.mock.method(app.scanner, 'scanNow', async () => ({ targets: [], errors: [] }))
        : null;
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const mock = replace(method, async () => {
        started.resolve();
        await release.promise;
        return unavailable();
      });
      const work = call(path, body);
      try {
        await Promise.race([started.promise, work.then(result => assert.fail(path + ' 未进入采集：' + result.status))]);
        const conflict = await call('/api/gateway/mode', { mode: 'gateway' });
        assert.equal(conflict.status, 409, path);
        assert.equal(conflict.data.code, 'busy', path);
        assert.equal(app.store.settings().marketMode, 'sandbox');
      } finally {
        release.resolve();
        await work;
        mock.mock.restore();
        planScan?.mock.restore();
      }
    }
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('单标日 K 写入失败后，迟到的公告完成前保留扫盘锁，切换后清空旧域缓存', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-announcements-'));
  const announcing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const dailyFinished = Promise.withResolvers();
  const benchmarkFinished = Promise.withResolvers();
  const now = Date.parse('2026-12-01T10:00:00+08:00');
  const symbol = normalizeSymbol('sh600519');
  let app, other, scan;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'gateway',
      collectorFactory: (sandbox, store, options) => new SandboxMarketCollector(sandbox, store, { ...options, now: () => now }),
      gatewayOptions: { managed: false, probeIntervalMs: 0, clientFactory: () => ({
        health: async () => ({ status: 'ok' }), status: () => ({}), isCircuitOpen: () => false,
        async announcements() {
          announcing.resolve();
          await release.promise;
          return { tencentCode: symbol.tencentCode, items: [{ title: '网关公告', date: '2026-11-30' }] };
        }
      }) }
    });
    const call = await connectConsole(app);
    const watch = app.store.listWatchlist().find(item => item.tencentCode === symbol.tencentCode);
    const bars = [{ date: '2026-11-27', open: 1500, high: 1500, low: 1500, close: 1500, volume: 100 }];
    app.store.publishMarketHistory(symbol, finalizedTestHistory({
      raw: bars, adjusted: bars, kind: symbol.kind, priceRevision: 1, revisionDates: [], calendarRevisionDates: []
    }), { sourceDomain: 'gateway' });
    const collector = app.scanner.collector;
    t.mock.method(collector, 'fetchQuoteWithFallback', async () => ({
      source: 'gateway-tencent', name: watch.name, price: 1500, open: 1500, high: 1500, low: 1500, prevClose: 1500,
      quoteDate: '2026-12-01', quoteObservedAt: now
    }));
    t.mock.method(collector, 'fetchMainFlow', async () => null);
    collector.history.configure({ sources: [] });
    const readHistory = collector.history.read.bind(collector.history);
    t.mock.method(collector.history, 'read', async (context, requested, ...args) => {
      try {
        return await readHistory(context, requested, ...args);
      } catch (error) {
        if (requested.tencentCode === symbol.tencentCode) dailyFinished.resolve(error);
        throw error;
      } finally {
        if (requested.kind === 'index') benchmarkFinished.resolve();
      }
    });

    app.store.db.exec('PRAGMA busy_timeout=0');
    other = new DatabaseSync(join(root, 'finsoft.sqlite'));
    other.exec('BEGIN IMMEDIATE');
    scan = call('/api/scan/target', { id: watch.id });
    try {
      const [error] = await Promise.race([
        Promise.all([dailyFinished.promise, benchmarkFinished.promise, announcing.promise]),
        scan.then(() => assert.fail('公告结束前扫盘提前返回'))
      ]);
      assert.match(error.message, /database is locked/);
    } finally {
      other.exec('ROLLBACK');
    }
    const blocked = await call('/api/gateway/mode', { mode: 'sandbox' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'busy');
    release.resolve();
    assert.equal((await scan).status, 500);
    assert.equal(collector.annCache.get(symbol.tencentCode)?.items[0].title, '网关公告');

    assert.equal((await call('/api/gateway/mode', { mode: 'sandbox' })).status, 200);
    assert.equal(collector.annCache.has(symbol.tencentCode), false);
  } finally {
    release.resolve();
    await Promise.allSettled([scan]);
    other?.close();
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('浏览器验证与切换互斥，纯网关只允许当前模式显式开启浏览器回退', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-verification-'));
  const opening = Promise.withResolvers();
  const release = Promise.withResolvers();
  let app, verifying;
  try {
    const store = new FinancialStore(join(root, 'finsoft.sqlite'));
    store.saveMarketVerificationUrl('https://qt.gtimg.cn/');
    store.close();
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'hybrid', gatewayOptions: {
      managed: false, probeIntervalMs: 0,
      clientFactory: () => ({ health: async () => ({ status: 'ok' }), status: () => ({}) })
    } });
    const call = await connectConsole(app);
    const open = t.mock.method(app.sandbox, 'openManual', async () => {
      opening.resolve();
      await release.promise;
      return { opened: true };
    });
    verifying = call('/api/sandboxes/verify', {});
    await Promise.race([opening.promise, verifying.then(() => assert.fail('验证未进入受控等待'))]);
    const blocked = await call('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'busy');
    release.resolve();
    assert.equal((await verifying).status, 200);

    assert.equal((await call('/api/gateway/mode', { mode: 'gateway' })).status, 200);
    const collector = app.scanner.collector;
    const quote = t.mock.method(collector, 'fetchQuoteWithFallback', async () => ({}));
    await collector.lookupSymbol('1.600519', 'sh600519');
    assert.equal(quote.mock.calls[0].arguments[0], null);
    assert.equal((await call('/api/sandboxes/verify', {})).status, 200);
    await collector.lookupSymbol('1.600519', 'sh600519');
    assert.equal(typeof quote.mock.calls[1].arguments[0].withRequestContext, 'function');
    assert.equal(open.mock.callCount(), 2);
  } finally {
    release.resolve();
    await Promise.allSettled([verifying]);
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('网关未就绪时保持混合模式及 Chrome，恢复后复用原管理器切换', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-readiness-'));
  let app, healthy = true, circuitOpen = false, closed = 0;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'hybrid', gatewayOptions: {
      managed: false, probeIntervalMs: 0, clientFactory: () => ({
        health: async () => ({ status: healthy ? 'ok' : 'fail' }), status: () => ({ circuitOpen })
      })
    } });
    const call = await connectConsole(app);
    const manager = app.gatewayManager;
    assert.equal((await call('/api/gateway/mode', { mode: 'hybrid' })).status, 200);
    app.sandbox.residents.set('eastmoney', { keepAwake: true, context: { async close() { closed++; } } });

    const assertBlocked = async () => {
      const result = await call('/api/gateway/mode', { mode: 'gateway' });
      assert.equal(result.status, 503);
      assert.equal(result.data.code, 'gateway_not_ready');
      assert.equal(app.gatewayManager, manager);
      assert.equal(manager.mode, 'hybrid');
      assert.equal(app.scanner.collector.marketMode, 'hybrid');
      assert.equal(app.store.settings().marketMode, 'hybrid');
      assert.equal(closed, 0);
    };
    healthy = false;
    assert.equal((await call('/api/gateway/probe', {})).data.ready, false);
    await assertBlocked();

    healthy = true;
    circuitOpen = true;
    await call('/api/gateway/probe', {});
    await assertBlocked();

    circuitOpen = false;
    const switched = await call('/api/gateway/mode', { mode: 'gateway' });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.ready, true);
    assert.equal(switched.data.configuredMode, 'gateway');
    assert.equal(app.gatewayManager, manager);
    assert.equal(closed, 1);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Chrome 可保存环境变量选中的当前档，热切换按钮跨 8 秒轮询保持锁定', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1',
  timeout: 20_000
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-switch-browser-'));
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const previousEnv = process.env.FINSOFT_MARKET_MODE;
  process.env.FINSOFT_MARKET_MODE = 'hybrid';
  let app, browser, delayHealth = false;
  try {
    app = await startApp({ root, port: 0, autoSchedule: false, gatewayOptions: {
      managed: false, probeIntervalMs: 0,
      clientFactory: () => ({
        async health() {
          if (delayHealth) {
            started.resolve();
            await release.promise;
          }
          return { status: 'ok' };
        },
        status: () => ({})
      })
    } });
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage();
    await page.clock.install();
    await page.goto(app.launchUrl);
    await page.locator('nav [data-view=settings]').click();
    await page.locator('[data-subview=sandboxes]').click();
    const configLabel = page.locator('.algo-card .algo-desc strong');
    const selectedHybrid = page.locator('[data-market-mode="hybrid"][aria-pressed="true"]');
    assert.match(await selectedHybrid.innerText(), /保存/);
    assert.match(await configLabel.innerText(), /sandbox/);
    assert.match(await page.getByText(/优先于已保存模式/).innerText(), /FINSOFT_MARKET_MODE/);
    const previousManager = app.gatewayManager;
    await selectedHybrid.click();
    await page.waitForSelector('[data-market-mode="hybrid"]:not(:disabled)');
    assert.match(await configLabel.innerText(), /hybrid/);
    assert.equal(app.gatewayManager, previousManager);
    assert.equal(app.store.settings().marketMode, 'hybrid');

    await page.locator('[data-market-mode="sandbox"]').click();
    await page.waitForSelector('[data-market-mode="sandbox"][aria-pressed="true"]:not(:disabled)');
    delayHealth = true;
    let modeRequests = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/gateway/mode') modeRequests++;
    });
    const switchResponse = page.waitForResponse('**/api/gateway/mode');
    await page.locator('[data-market-mode="gateway"]').click();
    await Promise.race([started.promise, switchResponse.then(() => assert.fail('探活未进入受控等待'))]);
    const poll = page.waitForResponse('**/api/state');
    await page.clock.fastForward(8_000);
    await poll;
    const visibleModes = page.locator('[data-market-mode]:visible');
    assert.ok(await visibleModes.count() >= 4);
    assert.equal(await page.locator('[data-market-mode]:visible:disabled').count(), await visibleModes.count());
    assert.equal(modeRequests, 1);
    release.resolve();
    await page.waitForSelector('[data-market-mode="gateway"][aria-pressed="true"]:not(:disabled)');
    assert.match(await configLabel.innerText(), /gateway/);
    assert.equal(modeRequests, 1);
  } finally {
    if (previousEnv === undefined) delete process.env.FINSOFT_MARKET_MODE;
    else process.env.FINSOFT_MARKET_MODE = previousEnv;
    release.resolve();
    await browser?.close();
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
