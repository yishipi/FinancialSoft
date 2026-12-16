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
  validateHithinkBaseUrl
} from '../src/market/hithink.js';
import { MarketHistory } from '../src/market/history.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { startApp } from '../src/main.js';
import { buildOutboundReviewPayload } from '../src/reviewPayload.js';
import { FinancialStore } from '../src/store.js';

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
    if (u.pathname === '/api/a-share/prices/historical') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          timestamp: snapTs,
          item: [
            { date_ms: day1, open_price: 1470, high_price: 1490, low_price: 1465, close_price: 1480, volume: 200000 },
            { date_ms: day2, open_price: 1485, high_price: 1510, low_price: 1480, close_price: 1500, volume: 250000 }
          ]
        }
      });
    }
    if (u.pathname === '/api/fund/market/historical') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          timestamp: snapTs, thscode: '510300.SH', interval: '1d', adjust: null,
          item: [
            { date_ms: day1, open_price: 4.10, high_price: 4.15, low_price: 4.08, close_price: 4.12, volume: 5000000 },
            { date_ms: day2, open_price: 4.12, high_price: 4.18, low_price: 4.11, close_price: 4.16, volume: 6000000 }
          ]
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
    if (u.pathname === '/api/a-share/prices/historical') {
      return sendJson(res, 200, {
        code: 0, message: 'success',
        data: {
          timestamp: day2,
          item: [
            { date_ms: day1, open_price: 10.0, high_price: 10.2, low_price: 9.9, close_price: 10.0, volume: 100000 },
            { date_ms: day2, open_price: 10.1, high_price: 10.3, low_price: 10.0, close_price: 10.2, volume: 120000 }
          ]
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
    } finally {
      await app.close();
    }
  } finally {
    try { store?.close(); } catch {}
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
