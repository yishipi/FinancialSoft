import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DailyReviewService } from '../src/dailyReview.js';
import { sanitizeErrorMessage } from '../src/llm.js';
import {
  activeHithinkConfig,
  createHithinkDailySource,
  createHithinkNewsProvider,
  DEFAULT_HITHINK_BASE_URL,
  fetchHithinkAnnouncements,
  fetchHithinkQuote,
  HithinkClient,
  hithinkSupportsDaily,
  prefetchHithinkDailyBatch,
  validateHithinkBaseUrl
} from '../src/market/hithink.js';
import { MarketHistory } from '../src/market/history.js';
import { currentMarketSnapshot } from '../src/market/snapshot.js';
import { estimateBreadthFromSectors, SandboxMarketCollector } from '../src/marketData.js';
import { startApp } from '../src/main.js';
import { buildOutboundReviewPayload } from '../src/reviewPayload.js';
import { FinancialStore } from '../src/store.js';
import { isMarketQuoteCurrent } from '../src/tradingClock.js';

async function startMockServer(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    handler(req, res, seen.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...extraHeaders });
  res.end(body);
}

test('Hithink URL 校验、能力边界与 X-api-key 错误脱敏与 Rust 严格对齐', () => {
  assert.equal(validateHithinkBaseUrl(''), DEFAULT_HITHINK_BASE_URL);
  assert.equal(validateHithinkBaseUrl('https://fuyao.aicubes.cn/'), 'https://fuyao.aicubes.cn');
  assert.equal(validateHithinkBaseUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.throws(() => validateHithinkBaseUrl('http://fuyao.aicubes.cn'));
  assert.throws(() => validateHithinkBaseUrl('https://fuyao.aicubes.cn?api_key=1'));
  assert.throws(() => validateHithinkBaseUrl('https://user:pass@fuyao.aicubes.cn'));

  assert.equal(hithinkSupportsDaily({ kind: 'stock' }, 'raw'), true);
  assert.equal(hithinkSupportsDaily({ kind: 'stock' }, 'qfq'), true);
  assert.equal(hithinkSupportsDaily({ kind: 'index' }, 'raw'), true);
  assert.equal(hithinkSupportsDaily({ kind: 'index' }, 'qfq'), false);
  assert.equal(hithinkSupportsDaily({ kind: 'etf' }, 'raw'), false);
  assert.equal(hithinkSupportsDaily({ kind: 'etf' }, 'qfq'), true);

  assert.equal(activeHithinkConfig({ hithink: { enabled: false, apiKey: 'abc', baseUrl: DEFAULT_HITHINK_BASE_URL } }), null);
  assert.equal(activeHithinkConfig({ hithink: { enabled: true, apiKey: '', baseUrl: DEFAULT_HITHINK_BASE_URL } }), null);
  assert.equal(activeHithinkConfig({ hithink: { enabled: true, apiKey: 'abc', baseUrl: 'http://remote.example' } }), null);
  assert.deepEqual(
    activeHithinkConfig({ hithink: { enabled: true, apiKey: 'ht-secret', baseUrl: 'https://fuyao.aicubes.cn/', timeoutSeconds: 8 } }),
    { baseUrl: 'https://fuyao.aicubes.cn', apiKey: 'ht-secret', timeoutMs: 8000 }
  );

  const cleaned = sanitizeErrorMessage('HTTP 401 X-api-key: ht-token-999 Bearer sk-abcdefgh1234', 'raw-key-xyz');
  assert.ok(!cleaned.includes('ht-token-999'));
  assert.ok(!cleaned.includes('sk-abcdefgh1234'));
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('HithinkClient 覆盖快照、股票/ETF 日线、公告、重定向拒收、code=2003 脱敏与 code=4001 限流冷却', async () => {
  const day1 = Date.parse('2026-12-14T00:00:00+08:00');
  const day2 = Date.parse('2026-12-15T00:00:00+08:00');
  const snapTs = Date.parse('2026-12-15T15:00:00+08:00');
  let mode = 'ok';

  const mock = await startMockServer((req, res) => {
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'https://evil.example/steal' });
      res.end();
      return;
    }
    if (mode === 'auth_err') {
      return sendJson(res, 200, { code: 2003, message: 'invalid X-api-key: ht-test-key-xyz', data: null });
    }
    if (mode === 'rate_limit') {
      return sendJson(res, 200, { code: 4001, message: 'rate limited', data: null });
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/a-share/prices/snapshot') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          timestamp: snapTs,
          item: [{
            thscode: '600519.SH', ticker: '600519',
            last_price: 1500, prev_price: 1480, open_price: 1485, high_price: 1510, low_price: 1480,
            volume: 250000, turnover: 375000000
          }]
        }
      });
    }
    if (u.pathname === '/api/a-share/prices/historical-batch') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          interval: '1d', adjust: u.searchParams.get('adjust'),
          item: [{ thscode: u.searchParams.get('thscodes'), timestamp: snapTs, item: [
            { date_ms: day1, open_price: 1470, high_price: 1490, low_price: 1465, close_price: 1480, volume: 200000 },
            { date_ms: day2, open_price: 1485, high_price: 1510, low_price: 1480, close_price: 1500, volume: 250000 }
          ] }]
        }
      });
    }
    if (u.pathname === '/api/fund/market/historical-batch') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          interval: '1d', adjust: null,
          item: [{ thscode: u.searchParams.get('thscodes'), timestamp: snapTs, item: [
            { date_ms: day1, open_price: 4.10, high_price: 4.15, low_price: 4.08, close_price: 4.12, volume: 5000000 },
            { date_ms: day2, open_price: 4.12, high_price: 4.18, low_price: 4.11, close_price: 4.16, volume: 6000000 }
          ] }]
        }
      });
    }
    if (u.pathname === '/api/news/notice/list') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          items: [{ seq: '1', title: '贵州茅台：年度分红公告', date: '2026-12-15', pc_url: 'https://news.10jqka.com.cn/1.shtml' }]
        }
      });
    }
    sendJson(res, 404, { code: 3001, message: 'not found', data: null });
  });

  try {
    let clock = Date.parse('2026-12-15T15:10:00+08:00');
    const settings = { hithink: { enabled: true, baseUrl: mock.baseUrl, apiKey: 'ht-test-key-xyz', timeoutSeconds: 5 } };
    const client = new HithinkClient({ now: () => clock });
    const stock = { code: '600519', market: 'SH', tencentCode: 'sh600519', kind: 'stock' };
    const etf = { code: '510300', market: 'SH', tencentCode: 'sh510300', kind: 'etf' };

    const q = await fetchHithinkQuote(stock, settings, { client });
    assert.equal(q.source, 'hithink');
    assert.equal(q.nameVerified, false);
    assert.equal(q.quoteObservedAt, null);
    assert.equal(q.quoteDate, '');
    assert.equal(q.quoteUnverified, true);
    assert.equal(q.serverObservedAt, snapTs);
    assert.equal(isMarketQuoteCurrent(q, clock, []), false);
    assert.equal(q.price, 1500);
    assert.equal(q.volume, 2500); // 250000 股 -> 2500 手

    const src = createHithinkDailySource(() => settings, { client, now: () => clock });
    const rawBars = await src.bars(null, stock, { mode: 'raw', limit: 2, day: '2026-12-15' });
    assert.equal(rawBars.length, 2);
    assert.equal(rawBars[1].close, 1500);
    assert.equal(rawBars[1].volume, 2500);

    // ETF 不支持 raw，仅支持 qfq
    const etfRaw = await src.bars(null, etf, { mode: 'raw', limit: 2, day: '2026-12-15' });
    assert.deepEqual(etfRaw, []);
    const etfQfq = await src.bars(null, etf, { mode: 'qfq', limit: 2, day: '2026-12-15' });
    assert.equal(etfQfq.length, 2);
    assert.equal(etfQfq[1].volume, 60_000);

    const anns = await fetchHithinkAnnouncements(stock, settings, { client, limit: 5 });
    assert.deepEqual(anns, [{ title: '贵州茅台：年度分红公告', date: '2026-12-15' }]);

    // 禁止自动跟随重定向
    mode = 'redirect';
    await assert.rejects(() => fetchHithinkQuote(stock, settings, { client }), /重定向/);

    // code=2003 报错必须脱敏
    mode = 'auth_err';
    await assert.rejects(
      () => fetchHithinkQuote(stock, settings, { client }),
      err => !err.message.includes('ht-test-key-xyz') && err.message.includes('[REDACTED]')
    );

    // code=4001 触发 60 秒本地冷却，冷却期内不再向远端发包
    mode = 'rate_limit';
    const countBefore = mock.seen.length;
    await assert.rejects(() => fetchHithinkQuote(stock, settings, { client }), /4001|限流/);
    assert.equal(mock.seen.length, countBefore + 1);
    await assert.rejects(() => fetchHithinkQuote(stock, settings, { client }), /冷却/);
    assert.equal(mock.seen.length, countBefore + 1);

    // 校验所有请求都携带 X-api-key 请求头且 ETF 历史不传 adjust 参数
    assert.ok(mock.seen.every(r => r.headers['x-api-key'] === 'ht-test-key-xyz'));
    const etfReq = mock.seen.find(r => r.url.startsWith('/api/fund/market/historical'));
    assert.ok(etfReq && !etfReq.url.includes('adjust='));

    // 更换新 Key 后自动解除旧 Key 限流冷却并清空缓存
    mode = 'ok';
    const rotatedSettings = { hithink: { enabled: true, baseUrl: mock.baseUrl, apiKey: 'ht-rotated-key-999', timeoutSeconds: 5 } };
    const rotatedQuote = await fetchHithinkQuote(stock, rotatedSettings, { client });
    assert.equal(rotatedQuote.price, 1500);
    assert.equal(mock.seen.at(-1).headers['x-api-key'], 'ht-rotated-key-999');
  } finally {
    await mock.close();
  }
});

test('MarketHistory 与 SandboxMarketCollector 支持腾讯 + 同花顺双源定稿、ETF 仅 qfq 及公告故障回退', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-hithink-node-'));
  const day1 = Date.parse('2026-12-14T00:00:00+08:00');
  const day2 = Date.parse('2026-12-15T00:00:00+08:00');
  let failNotice = false;
  const mock = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/a-share/prices/historical-batch') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          interval: '1d', adjust: u.searchParams.get('adjust'),
          item: [{ thscode: u.searchParams.get('thscodes'), timestamp: day2, item: [
            { date_ms: day1, open_price: 10.0, high_price: 10.2, low_price: 9.9, close_price: 10.0, volume: 100000 },
            { date_ms: day2, open_price: 10.1, high_price: 10.3, low_price: 10.0, close_price: 10.2, volume: 120000 }
          ] }]
        }
      });
    }
    if (u.pathname === '/api/news/notice/list') {
      if (failNotice) return sendJson(res, 200, { code: 4001, message: 'rate limit', data: null });
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: { items: [{ title: '平安银行：同花顺官方公告', date: '2026-12-15' }] }
      });
    }
    sendJson(res, 404, { code: 3001, message: 'not found', data: null });
  });

  let store;
  try {
    store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    store.saveSettings({ hithink: { enabled: true, baseUrl: mock.baseUrl, apiKey: 'ht-dual-key', timeoutSeconds: 5 } });
    const now = () => Date.parse('2026-12-15T15:10:00+08:00');
    const stock = { code: '000001', market: 'SZ', secid: '0.000001', tencentCode: 'sz000001', kind: 'stock' };
    const tencentStub = {
      id: 'tencent',
      supportsHistoricalThrough: true,
      async bars() {
        return [
          { date: '2026-12-14', open: 10.0, high: 10.2, low: 9.9, close: 10.0, volume: 1000 },
          { date: '2026-12-15', open: 10.1, high: 10.3, low: 10.0, close: 10.2, volume: 1200 }
        ];
      }
    };
    const htSource = createHithinkDailySource(() => store.settings({ strict: false }), { now });
    const history = new MarketHistory(store, now, [tencentStub, htSource], { sourceDomain: 'gateway' });
    const snap = await history.read(null, stock, 2, {
      requireCurrent: true,
      quote: {
        code: '000001', name: '平安银行', quoteDate: '2026-12-15',
        quoteObservedAt: Date.parse('2026-12-15T15:00:00+08:00'),
        price: 10.2, prevClose: 10.0, open: 10.1, high: 10.3, low: 10.0, volume: 1200
      }
    });
    assert.equal(snap.valid, true);
    assert.equal(snap.raw.at(-1).close, 10.2);
    assert.ok(snap.finalizedVendors.includes('tencent') && snap.finalizedVendors.includes('hithink'));

    // 公告优先走同花顺，同花顺限流时回退东财
    const collector = new SandboxMarketCollector({}, store, { now });
    let emCalls = 0;
    collector.emGet = async () => {
      emCalls++;
      return {
        data: {
          list: [{
            title: '平安银行：东财回退公告',
            notice_date: '2026-12-15 00:00:00',
            codes: [{ stock_code: '000001', market_code: '0' }]
          }]
        }
      };
    };
    const fromHt = await collector.fetchAnnouncementsCached({}, '000001', 1000, 'sz000001');
    assert.deepEqual(fromHt, [{ title: '平安银行：同花顺官方公告', date: '2026-12-15' }]);
    assert.equal(emCalls, 0);

    collector.annCache.clear();
    failNotice = true;
    const fromEm = await collector.fetchAnnouncementsCached({}, '000001', 1000, 'sz000001');
    assert.deepEqual(fromEm, [{ title: '平安银行：东财回退公告', date: '2026-12-15' }]);
    assert.equal(emCalls, 1);
  } finally {
    try { store?.close(); } catch {}
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Node 设置接口端点绑定脱敏 + DailyReviewService 默认接入同花顺持仓公告与快讯（禁用回退 none，故障降级 unavailable）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-hithink-review-'));
  const flashTs = Date.parse('2026-12-15T14:30:00+08:00');
  let failAll = false;
  const mock = await startMockServer((req, res) => {
    if (failAll) return sendJson(res, 200, { code: 2003, message: 'invalid key ht-news-key', data: null });
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/news/notice/list') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          items: [
            { title: '<b>平安银行</b>：重要公告 https://evil.example/x', date: '2026-12-15' },
            { title: '过旧公告不应入选', date: '2026-12-01' }
          ]
        }
      });
    }
    if (u.pathname === '/api/news/flash/list') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          items: [
            { id: '1', seq: '10', title: '央行开展逆回购 [查看](https://evil.example)', summary: '维持流动性 <script>x</script>', create_time_ms: flashTs },
            { id: '2', seq: '9', title: '过期快讯', summary: '不入选', create_time_ms: Date.parse('2026-12-10T10:00:00+08:00') }
          ]
        }
      });
    }
    sendJson(res, 404, { code: 3001, message: 'not found', data: null });
  });

  let store;
  try {
    store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    store.saveWatchItem({ code: '000001', market: 'SZ', secid: '0.000001', tencentCode: 'sz000001', name: '平安银行', kind: 'stock' });
    const watch = store.findWatchBySecid('0.000001');
    store.updateWatchPosition(watch.id, { positionStatus: 'holding', costPrice: 10, holdingShares: 500 });

    // 1. 默认未启用同花顺时，新闻提供器返回 disabled / none，不发起网络请求
    const provider = createHithinkNewsProvider(() => store.settings({ strict: false }), () => store.listWatchlist());
    assert.equal(provider.id, 'none');
    assert.deepEqual(
      await provider.fetchNewsContext({ reviewDate: '2026-12-15', signal: AbortSignal.timeout(5000) }),
      { status: 'disabled', provider: 'none', items: [] }
    );
    assert.equal(mock.seen.length, 0);

    // 2. 启用同花顺后，优先拉取持仓公告并补充 A 股快讯，且经出站白名单剥离 HTML/URL/Markdown
    store.saveSettings({ hithink: { enabled: true, baseUrl: mock.baseUrl, apiKey: 'ht-news-key', timeoutSeconds: 8 } });
    assert.equal(provider.id, 'hithink');
    const ctx = await provider.fetchNewsContext({ reviewDate: '2026-12-15', signal: AbortSignal.timeout(5000) });
    assert.equal(ctx.status, 'ok');
    assert.equal(ctx.provider, 'hithink');
    assert.equal(ctx.items.length, 2);
    assert.equal(ctx.items[0].source, '同花顺公告');
    assert.deepEqual(ctx.items[0].symbols, ['CN.SZ.000001']);
    assert.equal(ctx.items[1].source, '同花顺快讯');

    const outbound = buildOutboundReviewPayload({ reviewDate: '2026-12-15', newsContext: ctx }, { includeExactAmounts: false });
    const text = JSON.stringify(outbound.newsContext);
    assert.ok(!text.includes('https://evil.example'));
    assert.ok(!text.includes('<script>'));
    assert.ok(!text.includes('<b>'));
    assert.ok(text.includes('CN.SZ.000001'));
    assert.ok(text.includes('央行开展逆回购'));

    // 3. 上游鉴权失效/断网时降级 unavailable，绝不抛出未捕获异常
    failAll = true;
    const degraded = await provider.fetchNewsContext({ reviewDate: '2026-12-15', signal: AbortSignal.timeout(5000) });
    assert.deepEqual(degraded, { status: 'unavailable', provider: 'hithink', items: [] });

    // 4. DailyReviewService 默认构造自动绑定该动态提供器
    const reviewSvc = new DailyReviewService({ store, reviewsDir: join(dir, 'reviews') });
    assert.equal(reviewSvc.newsProvider.id, 'hithink');

    // 5. HTTP 设置接口：脱敏展示、同端点掩码可保存、换端点带掩码拒绝、远程明文 http 拒绝
    store.close();
    const app = await startApp({ port: 0, root: dir, autoSchedule: false, autoDailyReview: false });
    try {
      const origin = app.origin;
      const launchToken = app.launchUrl.split('#session=')[1];
      const sessRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ token: launchToken })
      });
      const { session } = await sessRes.json();
      const post = (path, body) => fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: `Bearer ${session}` },
        body: JSON.stringify(body)
      });

      const badHttp = await post('/api/settings/save', { hithink: { enabled: true, baseUrl: 'http://fuyao.aicubes.cn', apiKey: 'k' } });
      assert.equal(badHttp.status, 400);

      const sameMask = await post('/api/settings/save', { hithink: { enabled: true, baseUrl: mock.baseUrl, apiKey: '********', timeoutSeconds: 9 } });
      assert.equal(sameMask.status, 200);
      const saved = await sameMask.json();
      assert.equal(saved.hithink.apiKey, '********');
      assert.equal(saved.hithink.hasKey, true);
      assert.equal(saved.hithink.timeoutSeconds, 9);

      const changedMask = await post('/api/settings/save', { hithink: { enabled: true, baseUrl: 'https://evil.example', apiKey: '********' } });
      assert.equal(changedMask.status, 400);

      // 更换地址但省略 apiKey 同样必须按端点绑定拒绝，不能静默清空原密钥
      const changedOmitKey = await post('/api/settings/save', { hithink: { enabled: true, baseUrl: 'https://evil.example' } });
      assert.equal(changedOmitKey.status, 400);

      // 与运行时 validateHithinkBaseUrl 同口径拒绝带空查询/空片段的地址
      const badQueryTail = await post('/api/settings/save', { hithink: { enabled: true, baseUrl: 'https://fuyao.aicubes.cn?', apiKey: 'k' } });
      assert.equal(badQueryTail.status, 400);
      const badHashTail = await post('/api/settings/save', { hithink: { enabled: true, baseUrl: 'https://fuyao.aicubes.cn#', apiKey: 'k' } });
      assert.equal(badHashTail.status, 400);
    } finally {
      await app.close();
    }
  } finally {
    try { store?.close(); } catch {}
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P0/P1/P2：指数成交量 /100、historical-batch 预取命中缓存、direct 模式免沙盒免网关、高价股 qfq 尾差容差与板块广度兜底', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-p012-'));
  const day1 = Date.parse('2026-12-14T00:00:00+08:00');
  const day2 = Date.parse('2026-12-15T00:00:00+08:00');
  const snapTs = Date.parse('2026-12-15T15:00:00+08:00');

  const mock = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/a-share-index/prices/snapshot') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          timestamp: snapTs,
          item: [{
            thscode: '000001.SH', ticker: '000001',
            last_price: 3622.14, prev_price: 3600.0, open_price: 3605.0, high_price: 3630.0, low_price: 3598.0,
            volume: 41306780000, turnover: 650000000000
          }]
        }
      });
    }
    if (u.pathname === '/api/fund/market/historical-batch') {
      const codes = (u.searchParams.get('thscodes') || '').split(',').filter(Boolean);
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          interval: '1d', adjust: null,
          item: codes.map(thscode => ({
            thscode,
            timestamp: snapTs,
            item: [
              { date_ms: day1, open_price: 4.10, high_price: 4.15, low_price: 4.08, close_price: 4.12, volume: 5000000 },
              { date_ms: day2, open_price: 4.12, high_price: 4.18, low_price: 4.11, close_price: 4.16, volume: 6000000 }
            ]
          }))
        }
      });
    }
    if (u.pathname === '/api/a-share-index/prices/historical-batch') {
      const codes = (u.searchParams.get('thscodes') || '').split(',').filter(Boolean);
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          interval: '1d', adjust: null,
          item: codes.map(thscode => ({
            thscode,
            timestamp: snapTs,
            item: [
              { date_ms: day1, open_price: 3590, high_price: 3610, low_price: 3580, close_price: 3600, volume: 38000000000 },
              { date_ms: day2, open_price: 3605, high_price: 3630, low_price: 3598, close_price: 3622.14, volume: 41306780000 }
            ]
          }))
        }
      });
    }
    sendJson(res, 404, { code: 3001, message: 'not found', data: null });
  });

  let store;
  try {
    const now = () => Date.parse('2026-12-15T15:10:00+08:00');
    const settings = { hithink: { enabled: true, baseUrl: mock.baseUrl, apiKey: 'ht-batch-key', timeoutSeconds: 5 } };
    const client = new HithinkClient({ now });

    // 1. P0：指数快照成交量按实测口径统一 /100 折算为手
    const idxQuote = await fetchHithinkQuote({ code: '000001', market: 'SH', tencentCode: 'sh000001', kind: 'index' }, settings, { client });
    assert.equal(idxQuote.volume, 413067800);

    // 2. P2-A：12 只 ETF 分 2 批（10 + 2）+ 1 只指数批量预取，随后 createHithinkDailySource.bars 命中缓存零额外请求
    const etfs = Array.from({ length: 12 }, (_, i) => ({
      code: String(510300 + i), market: 'SH', tencentCode: `sh${510300 + i}`, kind: 'etf'
    }));
    const idxSym = { code: '000001', market: 'SH', tencentCode: 'sh000001', kind: 'index' };
    const beforeBatch = mock.seen.length;
    const cachedCount = await prefetchHithinkDailyBatch([...etfs, idxSym], settings, {
      modes: ['raw', 'qfq'], limit: 2, day: '2026-12-15', client, now
    });
    assert.equal(cachedCount, 13);
    assert.equal(mock.seen.length - beforeBatch, 3); // 2 批 ETF + 1 批指数

    const afterBatch = mock.seen.length;
    const htSrc = createHithinkDailySource(() => settings, { client, now });
    const cachedEtf = await htSrc.bars(null, etfs[11], { mode: 'qfq', limit: 2, day: '2026-12-15' });
    const cachedIdx = await htSrc.bars(null, idxSym, { mode: 'raw', limit: 2, day: '2026-12-15' });
    assert.equal(cachedEtf.length, 2);
    assert.equal(cachedIdx.length, 2);
    assert.equal(cachedIdx[1].volume, 413067800); // 指数日线成交量同样 /100
    assert.equal(mock.seen.length, afterBatch); // 全部命中预取缓存，0 次额外 HTTP 请求

    // 3. P2-B：direct 域惰性双源 + 高价股 qfq 跨同花顺 0.005% 尾差不误报冲突，真 10% 差异仍报冲突
    store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    store.syncMarketMode('direct');
    const mt = { code: '600519', market: 'SH', secid: '1.600519', tencentCode: 'sh600519', kind: 'stock' };
    let qqCalls = 0;
    const htStock = {
      id: 'hithink',
      supportsHistoricalThrough: true,
      async bars(_ctx, _sym, { mode }) {
        return mode === 'qfq'
          ? [
              { date: '2026-12-11', open: 1465.0, high: 1475.0, low: 1460.0, close: 1470.074, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ]
          : [
              { date: '2026-12-11', open: 1495.0, high: 1505.0, low: 1490.0, close: 1500.0, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ];
      }
    };
    const qqStock = {
      id: 'tencent',
      supportsHistoricalThrough: true,
      async bars(_ctx, _sym, { mode }) {
        qqCalls++;
        return mode === 'qfq'
          ? [
              { date: '2026-12-11', open: 1465.0, high: 1475.0, low: 1460.0, close: 1470.0, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ]
          : [
              { date: '2026-12-11', open: 1495.0, high: 1505.0, low: 1490.0, close: 1500.0, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ];
      }
    };
    const lazyHistory = new MarketHistory(store, now, [htStock, qqStock], { sourceDomain: 'direct' });
    const quoteMt = {
      code: '600519', name: '贵州茅台', quoteDate: '2026-12-15',
      quoteObservedAt: snapTs, price: 1514.02, prevClose: 1505.21, open: 1506.0, high: 1520.0, low: 1500.0, volume: 2500
    };
    const lazySnap = await lazyHistory.read(null, mt, 3, { requireCurrent: true, quote: quoteMt });
    assert.equal(lazySnap.valid, true);
    assert.ok(qqCalls > 0); // 盘口来源未核验，必须拉取第二家独立原价日 K。
    assert.deepEqual(lazySnap.finalizedVendors, ['hithink', 'tencent']);

    // 强制双源核验时，同花顺 1470.074 与腾讯 1470.0 的 0.005% 尾差不触发误报价格争议
    const dualSnap = await lazyHistory.read(null, mt, 3, { requireCurrent: true, requireDualSource: true, force: true, quote: quoteMt });
    assert.equal(dualSnap.valid, true);
    assert.ok(qqCalls > 0);
    assert.deepEqual(store.marketPriceConflicts('sh600519', 'direct'), []);

    // OCR 回归 1：同花顺临时失败回退至腾讯时，原价一致且前复权尾差在 0.05% 内绝不能误报除权换口径（stockRebaseDate）
    const qqOnlyHistory = new MarketHistory(store, now, [qqStock, {
      id: 'sina', bars: async (context, instrument, options) => options.mode === 'raw' ? qqStock.bars(context, instrument, options) : []
    }], { sourceDomain: 'direct' });
    const fallbackSnap = await qqOnlyHistory.read(null, mt, 3, { requireCurrent: true, force: true, quote: quoteMt });
    assert.equal(fallbackSnap.valid, true);
    assert.deepEqual(fallbackSnap.sources, ['tencent', 'tencent']);
    assert.equal(fallbackSnap.stockRebaseDate ?? null, null);
    assert.equal(fallbackSnap.lastStockRebaseDate ?? null, null);

    // OCR 回归 2：即使观测表含 hithink，两个非同花顺源（tencent vs eastmoney）之间 0.04% 的前复权差异仍按严格 tick/2 拦截，不放宽容差
    const emDiffStock = {
      id: 'eastmoney',
      supportsHistoricalThrough: true,
      async bars(_ctx, _sym, { mode }) {
        return mode === 'qfq'
          ? [
              { date: '2026-12-11', open: 1465.0, high: 1475.0, low: 1460.0, close: 1470.60, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ]
          : [
              { date: '2026-12-11', open: 1495.0, high: 1505.0, low: 1490.0, close: 1500.0, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ];
      }
    };
    const conflictSym = { code: '600520', market: 'SH', secid: '1.600520', tencentCode: 'sh600520', kind: 'stock' };
    const quoteMt2 = { ...quoteMt, code: '600520' };
    const leakCheckHistory = new MarketHistory(store, now, [
      { id: 'hithink', supportsHistoricalThrough: true, async bars(_ctx, _sym, { mode }) {
        return mode === 'qfq'
          ? [
              { date: '2026-12-11', open: 1445.0, high: 1455.0, low: 1440.0, close: 1450.0, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ]
          : [
              { date: '2026-12-11', open: 1495.0, high: 1505.0, low: 1490.0, close: 1500.0, volume: 1900 },
              { date: '2026-12-14', open: 1500.0, high: 1510.0, low: 1495.0, close: 1505.21, volume: 2000 },
              { date: '2026-12-15', open: 1506.0, high: 1520.0, low: 1500.0, close: 1514.02, volume: 2500 }
            ];
      } },
      qqStock,
      emDiffStock
    ], { sourceDomain: 'direct' });
    await assert.rejects(
      () => leakCheckHistory.read(null, conflictSym, 3, { requireCurrent: true, requireDualSource: true, force: true, quote: quoteMt2 }),
      /价格冲突/
    );

    // 4. P2-C：东财广度缺失时由腾讯板块榜软降级估算，不伪造官方 coverage.sh/sz，且绝不穿透 AI 复盘出站白名单
    const est = estimateBreadthFromSectors([
      { code: 'hy1', name: '半导体', upCount: 80, downCount: 20 },
      { code: 'hy1', name: '半导体', upCount: 80, downCount: 20 }, // 重复项应去重
      { code: 'hy2', name: '银行', upCount: 20, downCount: 80 }
    ]);
    assert.deepEqual(est, { estimated: true, source: 'tencent-sectors', upCount: 100, downCount: 100, flatCount: 0, totalCount: 200, upRatio: 50 });
    const snapView = currentMarketSnapshot({
      payload: {
        indices: [{ code: '000001', price: 3622.14, quoteDate: '2026-12-15', quoteObservedAt: snapTs, quoteUnverified: false }],
        breadth: { coverage: { sh: false, sz: false }, ...est }
      }
    }, now(), []);
    assert.equal(snapView.payload.breadth.estimated, true);
    assert.equal(snapView.payload.breadth.upRatio, 50);
    assert.deepEqual(snapView.payload.breadth.coverage, { sh: false, sz: false });

    const outboundEstimated = buildOutboundReviewPayload({
      reviewDate: '2026-12-15',
      market: { finalized: true, breadth: snapView.payload.breadth }
    });
    assert.deepEqual(outboundEstimated.market.breadth, {
      upCount: null, downCount: null, flatCount: null, totalCount: null, upRatio: null,
      coverage: { sh: false, sz: false }
    });

    const outboundOfficial = buildOutboundReviewPayload({
      reviewDate: '2026-12-15',
      market: {
        finalized: true,
        breadth: { coverage: { sh: true, sz: true }, upCount: 3000, downCount: 1500, flatCount: 100, totalCount: 4600, upRatio: 66.67 }
      }
    });
    assert.equal(outboundOfficial.market.breadth.upRatio, 66.67);
    assert.deepEqual(outboundOfficial.market.breadth.coverage, { sh: true, sz: true });

    // 5. P1：direct 模式热切换与持久化，零 Chrome 沙盒与零 Python 网关子进程
    store.close();
    store = null;
    let residentCalls = 0;
    const app = await startApp({
      port: 0,
      root: dir,
      marketMode: 'direct',
      autoSchedule: false,
      autoDailyReview: false,
      sandboxOptions: { launchPersistentContext: async () => { residentCalls++; throw new Error('direct 模式禁止启动 Chrome'); } }
    });
    try {
      const origin = app.origin;
      const launchToken = app.launchUrl.split('#session=')[1];
      const sessRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ token: launchToken })
      });
      const { session } = await sessRes.json();
      const stRes = await fetch(`${origin}/api/state?health=1`, { headers: { Authorization: `Bearer ${session}` } });
      const st = await stRes.json();
      assert.equal(st.marketGateway.mode, 'direct');
      assert.equal(st.marketGateway.ready, true);
      assert.equal(st.marketGateway.managed, false);
      assert.equal(app.gatewayManager, null);
      assert.equal(residentCalls, 0);

      // 热切换 direct -> sandbox -> direct
      const switchMode = mode => fetch(`${origin}/api/gateway/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: `Bearer ${session}` },
        body: JSON.stringify({ mode })
      }).then(r => r.json());
      assert.equal((await switchMode('sandbox')).mode, 'sandbox');
      assert.equal((await switchMode('direct')).mode, 'direct');
      assert.equal(app.store.settings().marketMode, 'direct');
      assert.equal(app.gatewayManager, null);
    } finally {
      await app.close();
    }
  } finally {
    try { store?.close(); } catch {}
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('股票含除权跳变时同花顺缺权益明细会继续选用腾讯前复权，且旧库无明细快照可自动自愈', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-ht-exright-'));
  let store;
  try {
    store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    const sym = { code: '601319', market: 'SH', secid: '1.601319', tencentCode: 'sh601319', kind: 'stock' };
    const nowTs = Date.parse('2026-11-09T15:10:00+08:00');
    const now = () => nowTs;
    const rawBars = [
      { date: '2026-11-04', open: 7.35, high: 7.42, low: 7.32, close: 7.38, volume: 500000 },
      { date: '2026-11-05', open: 7.37, high: 7.43, low: 7.33, close: 7.41, volume: 533031 },
      { date: '2026-11-06', open: 7.25, high: 7.28, low: 7.18, close: 7.26, volume: 549234 },
      { date: '2026-11-09', open: 7.26, high: 7.35, low: 7.24, close: 7.31, volume: 510000 }
    ];
    const htQfq = [
      { date: '2026-11-04', open: 7.24, high: 7.31, low: 7.21, close: 7.27, volume: 500000 },
      { date: '2026-11-05', open: 7.26, high: 7.32, low: 7.22, close: 7.30, volume: 533031 },
      { date: '2026-11-06', open: 7.25, high: 7.28, low: 7.18, close: 7.26, volume: 549234 },
      { date: '2026-11-09', open: 7.26, high: 7.35, low: 7.24, close: 7.31, volume: 510000 }
    ];
    const qqQfq = htQfq.map(b => b.date === '2026-11-06'
      ? { ...b, exRightPreviousDate: '2026-11-05', exRightDistribution: '10派1.1元' }
      : { ...b });
    let qqCalls = 0;
    const htSource = {
      id: 'hithink', supportsHistoricalThrough: true,
      async bars(_ctx, _sym, { mode }) { return mode === 'qfq' ? htQfq.map(b => ({ ...b })) : rawBars.map(b => ({ ...b })); }
    };
    const qqSource = {
      id: 'tencent', supportsHistoricalThrough: true,
      async bars(_ctx, _sym, { mode }) { qqCalls++; return mode === 'qfq' ? qqQfq.map(b => ({ ...b })) : rawBars.map(b => ({ ...b })); }
    };
    const quote = {
      code: '601319', name: '中国人保', source: 'tencent-sandbox', quoteDate: '2026-11-09',
      quoteObservedAt: Date.parse('2026-11-09T15:00:00+08:00'),
      price: 7.31, prevClose: 7.26, open: 7.26, high: 7.35, low: 7.24, volume: 510000
    };
    // 1. 即使同花顺 + 收盘盘口已凑齐双源定稿，存在未解释除权跳变时仍须继续取腾讯权益明细
    const mh = new MarketHistory(store, now, [htSource, qqSource], { sourceDomain: 'sandbox' });
    const snap = await mh.read(null, sym, 4, { quote });
    assert.ok(qqCalls > 0, '含未解释除权跳变时不应在同花顺早停');
    assert.equal(snap.sources[1], 'tencent');
    assert.equal(snap.adjusted.find(b => b.date === '2026-11-06')?.exRightDistribution, '10派1.1元');

    // 2. 模拟旧版已落库的同花顺快照（无 exRightDistribution、无 exRightCheckedAt），下一次常规 read 自动升级并递增版本
    store.publishMarketHistory(sym, {
      raw: rawBars, adjusted: htQfq, kind: 'stock', checkedDate: '2026-11-09', checkedAfterClose: true,
      requestedCount: 4, sources: ['hithink', 'hithink'], valid: true, priceRevision: 1,
      retryCoverageAt: nowTs + 300_000, finalizedDate: '2026-11-09', finalizedVendors: ['hithink', 'tencent'],
      proofCalendar: '[]', revisionDates: []
    }, { sourceDomain: 'sandbox' });
    const beforeRev = store.readMarketHistory(sym.tencentCode).priceRevision;
    assert.equal(beforeRev, 1);
    qqCalls = 0;
    const healed = await mh.read(null, sym, 4, { quote });
    assert.ok(qqCalls > 0, '旧库无权益明细快照应在常规读取时触发自愈');
    assert.equal(healed.sources[1], 'tencent');
    assert.equal(healed.adjusted.find(b => b.date === '2026-11-06')?.exRightDistribution, '10派1.1元');
    assert.ok(healed.priceRevision > beforeRev, '补齐权益明细后须递增 priceRevision 使旧体检缓存失效');
  } finally {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
