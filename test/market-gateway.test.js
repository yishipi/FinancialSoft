import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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
    const sbQuote = { quoteDate: '2026-11-30', quoteObservedAt: Date.parse('2026-11-30T15:00:00+08:00'), price: 10.2, prevClose: 10, open: 10, high: 10.3, low: 9.9, volume: 110 };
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
    if (url.pathname === '/v1/kline/intraday') {
      return {
        json: {
          ok: true, serverTime: now, source: 'gateway-eastmoney', upstreamVendor: 'eastmoney',
          data: { period: '30m', lastTs: '2026-11-30 15:00', bars: [{ ts: '2026-11-30 15:00', date: '2026-11-30', open: 10, close: 10.5, high: 10.6, low: 9.9, volume: 120 }] }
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
    const intra = await client.intradayKline('sh600519', { period: '30m', limit: 10 });
    assert.equal(intra.bars.length, 1);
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
    store.publishMarketHistory(symbol, { kind: 'index', raw: [bar], adjusted: [bar], priceRevision: revision,
      revisionDates: [], calendarRevisionDates: [], finalizedDate: date, finalizedVendors: ['tencent', 'sina'] }, [], { sourceDomain: domain });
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
    store.publishMarketHistory(symbol, { kind: 'index', raw: bars, adjusted: bars, priceRevision: revision,
      revisionDates: revision > 1 ? [lastDate] : [], calendarRevisionDates: [] });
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
    store.publishMarketHistory(symbol, { raw: bars, adjusted: bars, kind: symbol.kind,
      priceRevision: 0, revisionDates: [], calendarRevisionDates: [] });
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
