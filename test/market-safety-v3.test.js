import assert from 'node:assert/strict';
import test from 'node:test';
import { MarketHistory, marketHistoryVersion } from '../src/market/history.js';
import { createHithinkDailySource, HithinkClient, parseHithinkAnnouncements, parseHithinkDaily } from '../src/market/hithink.js';
import { normalizeSymbol } from '../src/input.js';
import { httpEndpoint } from '../src/notificationChannels.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { NotificationService } from '../src/notifier.js';
import { FinancialStore } from '../src/store.js';

const symbol = normalizeSymbol('SH600000');
const date = '2026-12-15';
const now = () => Date.parse(date + 'T15:10:00+08:00');
const atClose = Date.parse(date + 'T15:00:00+08:00');
const bars = ['2026-12-14', date].map(date => ({ date, open: 10, low: 9.95, high: 10.2, close: 10.1, volume: 100 }));
const sameVendorQuote = {
  code: symbol.code, name: '浦发银行', quoteDate: date, quoteObservedAt: atClose,
  open: 10, low: 9.95, high: 10.2, price: 10.1, prevClose: 10.1, volume: 100, source: 'tencent-sandbox'
};
const source = (id, getBars = () => bars) => ({ id, bars: async (_context, _symbol, options) => getBars(options) });
const hithinkConfig = apiKey => ({ enabled: true, baseUrl: 'https://example.com', apiKey, timeoutMs: 5000 });
const row = { date_ms: Date.parse(date + 'T00:00:00+08:00'), open_price: 10, high_price: 10.2,
  low_price: 9.95, close_price: 10.1, volume: 10000 };

test('每种行情域均拒绝同厂镜像、缺日高盘口及错误日高，只接受独立收盘报价或原价日 K', async t => {
  for (const sourceDomain of ['sandbox', 'hybrid', 'gateway', 'direct', 'simple']) {
    await t.test(sourceDomain, async () => {
      const store = new FinancialStore(':memory:');
      try {
        const primary = source('tencent');
        const mirror = source('tencent');
        const history = new MarketHistory(store, now, [primary, mirror], { sourceDomain });
        for (const quote of [sameVendorQuote, { ...sameVendorQuote, source: 'sina-sandbox', high: null },
          { ...sameVendorQuote, source: 'sina-sandbox', high: 10.4 }]) {
          await assert.rejects(history.read(null, symbol, 2, { quote }), { code: 'data_unavailable' });
          assert.equal(marketHistoryVersion(store.readMarketHistory(symbol.tencentCode, { sourceDomain })), null);
        }
        const proved = await history.read(null, symbol, 2, { quote: { ...sameVendorQuote, source: 'sina-sandbox' } });
        assert.deepEqual(new Set(proved.finalizedVendors), new Set(['tencent', 'sina']));
        assert.ok(marketHistoryVersion(store.readMarketHistory(symbol.tencentCode, { sourceDomain }), date));
        assert.equal((await history.read(null, symbol, 2)).priceRevision, proved.priceRevision);
        await assert.rejects(history.read(null, symbol, 2, { force: true }), { code: 'data_unavailable' });
      } finally {
        store.close();
      }
    });
  }
});

test('旧 Key 成功、HTTP 429 和业务 4001 回包均不会进入新一代', async t => {
  for (const [status, payload] of [[200, { code: 0, data: { item: [] } }], [429, {}], [200, { code: 4001 }]]) {
    await t.test(String(status) + ':' + payload.code, async () => {
      const response = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const cli = new HithinkClient({ now, fetchImpl: async (_url, init) => {
        if (init.headers['X-api-key'] === 'before') {
          entered.resolve();
          return response.promise;
        }
        return Response.json({ code: 0, data: { item: ['after'] } });
      } });
      const old = cli.getData(hithinkConfig('before'), '/endpoint');
      const rejected = assert.rejects(old, { code: 'hithink_config_changed' });
      await entered.promise;
      const after = hithinkConfig('after');
      cli.bindConfig(after);
      response.resolve(Response.json(payload, { status }));
      await rejected;
      assert.deepEqual(await cli.getData(after, '/endpoint'), { item: ['after'] });
    });
  }
});

test('同花顺候选已返回时换 Key，等待第二家日 K 的旧任务不写入快照', async () => {
  const store = new FinancialStore(':memory:');
  const cli = new HithinkClient({ now });
  cli.bindConfig(hithinkConfig('before'));
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  try {
    const history = new MarketHistory(store, now, [source('hithink'), {
      id: 'tencent', async bars() {
        entered.resolve();
        return response.promise;
      }
    }], { configEpoch: () => cli.epoch });
    const pending = history.read(null, symbol, 2);
    const rejected = assert.rejects(pending, { code: 'hithink_config_changed' });
    await entered.promise;
    cli.bindConfig(hithinkConfig('after'));
    response.resolve(bars);
    await rejected;
    assert.equal(store.readMarketHistory(symbol.tencentCode), null);
  } finally {
    store.close();
  }
});

test('同花顺更换密钥期间不会缓存旧公告或旧请求的备用源公告', async t => {
  for (const viaFallback of [false, true]) await t.test(viaFallback ? '备用源仍在途' : '同花顺仍在途', async () => {
    const store = new FinancialStore(':memory:');
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const response = title => ({ code: 0, data: { items: [{ date, title }] } });
    try {
      store.saveSettings({ hithink: hithinkConfig('before') });
      const collector = new SandboxMarketCollector(null, store, { now, hithinkFetch: async (_url, init) => {
        if (init.headers['X-api-key'] !== 'before') return Response.json(response('新配置公告'));
        if (viaFallback) return Response.json({ code: 4001 });
        entered.resolve();
        return reply.promise;
      } });
      collector.emGet = async () => {
        assert.equal(viaFallback, true);
        entered.resolve();
        return reply.promise;
      };
      const read = () => collector.fetchAnnouncementsCached(null, symbol.code, 1000, symbol.tencentCode);
      const pending = read();
      const rejected = assert.rejects(pending, { code: 'hithink_config_changed' });
      await entered.promise;
      store.saveSettings({ hithink: hithinkConfig('after') });
      collector.resetHithinkClient();
      reply.resolve(viaFallback
        ? { data: { list: [{ notice_date: date, title: '备用源旧公告', codes: [{ stock_code: symbol.code, market_code: '1' }] }] } }
        : Response.json(response('旧密钥公告')));
      await rejected;
      assert.equal(collector.annCache.size, 0);
      assert.deepEqual((await read()).map(item => item.title), ['新配置公告']);
    } finally {
      store.close();
    }
  });
});

test('同花顺批量日线要求分组代码、周期和复权准确，单标允许缺少可选回显', async () => {
  const endpoint = '/api/a-share/prices/historical-batch';
  let data;
  const input = { mode: 'raw', limit: 1, day: date };
  const client = new HithinkClient({ now, fetchImpl: async url => {
    assert.equal(new URL(url).pathname, endpoint);
    assert.equal(new URL(url).searchParams.get('thscodes'), '600000.SH');
    return Response.json({ code: 0, data });
  } });
  const daily = createHithinkDailySource(() => ({ hithink: hithinkConfig('key') }), { client, now });
  const group = { thscode: '600000.SH', item: [row] };
  for (const [adjust, interval, item] of [
    ['none', '1d', [{ item: [row] }]], ['forward', '1d', [group]], ['none', '15m', [group]],
    ['none', '1d', [{ ...group, thscode: '000001.SZ' }]]
  ]) {
    data = { adjust, interval, item };
    assert.deepEqual(await daily.bars(null, symbol, input), []);
  }
  data = { adjust: 'none', interval: '1d', item: [group] };
  assert.equal((await daily.bars(null, symbol, input)).at(-1).date, date);
  assert.equal(parseHithinkDaily({ item: [row] }, symbol, { ...input, endDate: date }).at(-1).date, date);
  assert.deepEqual(parseHithinkDaily({ adjust: 'forward', item: [row] }, symbol, { ...input, endDate: date }), []);
});

test('同花顺公告跳过未来日期并继续收齐合法公告', () => {
  const items = [{ date: '2099-12-15', title: '未来公告' }, { date, title: '今日公告' },
    { date: '2099-12-16', title: '另一未来公告' }, { date: '2026-12-14', title: '昨日公告' }];
  assert.deepEqual(parseHithinkAnnouncements({ items }, 2, { maxDate: date }).map(a => a.title), ['今日公告', '昨日公告']);
});

test('四个 HTTP 通道拒绝 307/308，Bark 在配置与发送端均拒绝非回环 HTTP', async () => {
  const config = {
    bark: { serverUrl: 'http://localhost:1234', deviceKey: 'bark-test' },
    wxpusher: { appToken: 'wx-test', uids: 'uid' },
    pushplus: { token: 'pp-test' },
    serverchan: { sendKey: 'sc-test' }
  };
  const store = new FinancialStore(':memory:');
  let calls = 0;
  let status = 307;
  try {
    const notifier = new NotificationService(store, {}, { fetchImpl: async (_url, init) => {
      calls++;
      assert.equal(init.redirect, 'manual');
      return new Response(null, { status, headers: { Location: 'https://example.org/' } });
    } });
    for (status of [307, 308]) {
      for (const [channel, settings] of Object.entries(config)) {
        await assert.rejects(notifier.testChannel(channel, settings), { code: 'notify_failed', message: /重定向/ });
      }
    }
    assert.equal(calls, 8);
    for (const url of ['http://192.168.1.1', 'http://127.0.0.2', 'https://user@example.org', 'https://example.org/?x']) {
      assert.throws(() => httpEndpoint(url, 'Bark'));
      await assert.rejects(notifier.testChannel('bark', { ...config.bark, serverUrl: url }));
    }
    assert.equal(httpEndpoint('http://[::1]:1234', 'Bark'), 'http://[::1]:1234');
    assert.equal(calls, 8);
  } finally {
    store.close();
  }
});
