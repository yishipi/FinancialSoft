import assert from 'node:assert/strict';
import test from 'node:test';
import { MarketHistory, marketHistoryVersion } from '../src/market/history.js';
import { dailySources } from '../src/market/sources.js';
import { createHithinkDailySource, HithinkClient, parseHithinkAnnouncements, parseHithinkDaily, prefetchHithinkDailyBatch } from '../src/market/hithink.js';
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

test('15:05 之后双源定稿不使用盘中发起的同花顺缓存，即使回包延迟且 OHLC 未变', async t => {
  for (const delayed of [false, true]) await t.test(delayed ? '跨界回包' : '盘中已缓存', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const cutoff = atClose + 5 * 60_000;
    let time = cutoff - 1000;
    const clock = () => time;
    const settings = { hithink: hithinkConfig('key') };
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let calls = 0;
    const client = new HithinkClient({ now: clock, fetchImpl: async url => {
      const volume = time < cutoff ? 10000 : 90000;
      if (++calls === 2) started.resolve();
      if (delayed) await release.promise;
      return Response.json({ code: 0, data: { interval: '1d', adjust: new URL(url).searchParams.get('adjust'),
        item: [{ thscode: '600000.SH', item: [{ ...row, date_ms: row.date_ms - 86400000 }, { ...row, volume }] }] } });
    } });
    const daily = createHithinkDailySource(() => settings, { client, now: clock });
    const prefetch = prefetchHithinkDailyBatch([symbol], settings, { client, now: clock, limit: 5 });
    await started.promise;
    if (delayed) time = cutoff;
    release.resolve();
    await prefetch;
    time = cutoff;
    const history = new MarketHistory(store, clock, [daily, source('tencent', () => bars.with(-1, { ...bars.at(-1), volume: 900 }))]);
    const snapshot = await history.read(null, symbol, 2);
    assert.deepEqual(snapshot.finalizedVendors, ['hithink', 'tencent']);
    assert.equal(snapshot.raw.at(-1).volume, 900);
    assert.equal(calls, 4);
    await daily.bars(null, symbol, { mode: 'raw', day: date, limit: 2 });
    assert.equal(calls, 4);
    await daily.bars(null, symbol, { mode: 'raw', day: date, limit: 2, force: true });
    assert.equal(calls, 5);
  });
});

test('候选争议在途即暂停使用，换 Key 后不撤销原日线、轮动、持仓和评分证据', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const client = new HithinkClient({ now });
  const history = new MarketHistory(store, now, [source('tencent'), source('sina')], { configEpoch: () => client.epoch });
  const initial = await history.read(null, symbol, 2);
  const rotation = await history.readRotation(null, symbol, 2);
  const item = store.saveWatchItem({ ...symbol, enabled: true, name: '浦发银行', positionStatus: 'holding',
    holdingShares: 100, costPrice: 10, positionOpenedAt: bars[0].date + 'T10:00:00+08:00' });
  const signal = store.recordSignal({ targetKey: item.secid, targetName: item.name, targetKind: item.kind, action: 'buy',
    actionLabel: '买入', price: 10, score: 80, confidence: 80, capturedAt: bars[0].date + 'T14:00:00+08:00',
    dimensions: [], reasons: [], risks: [], levels: { quoteDate: bars[0].date } });
  store.updateSignalEvaluation(signal.id, { evalRet1d: 1, evaluationEvidence: { evalRet1d: { baseDate: bars[0].date, endDate: date } } });
  assert.equal(store.listEvaluatedSignals()[0].id, signal.id);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  history.configure({ sources: [
    source('hithink', () => bars.with(0, { ...bars[0], high: 10.25 })), source('tencent'),
    source('sina', async () => { entered.resolve(); await release.promise; return bars; })
  ] });
  const pending = history.read(null, symbol, 2, { force: true });
  const rejected = assert.rejects(pending, { code: 'hithink_config_changed' });
  await entered.promise;
  try {
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    assert.equal(store.acceptsMarketHistoryRevision(symbol.tencentCode, initial.priceRevision, date, now(), []), false);
    assert.equal(store.readRotationHistory(symbol.tencentCode), null);
    assert.deepEqual(store.listEvaluatedSignals(), []);
  } finally {
    client.reset();
    release.resolve();
    await rejected;
  }
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  assert.equal(store.readRotationHistory(symbol.tencentCode).rotationVersion, rotation.rotationVersion);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
  assert.deepEqual(store.marketReferences(symbol.tencentCode), []);
  assert.equal(store.watchItem(item.id).peakNeedsReview, item.peakNeedsReview);
  assert.equal(store.getLatestSnapshot(item.secid).id, signal.id);
  assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, 1);
  assert.equal(store.listEvaluatedSignals()[0].id, signal.id);
});

test('长窗出现争议后在近窗补查中换 Key，不保留争议或未确认的参考价', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const client = new HithinkClient({ now });
  const window = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14', date]
    .map(date => ({ ...bars[0], date }));
  let near = 0;
  const sources = ['hithink', 'tencent'].map(id => source(id, ({ limit, mode }) => {
    if (limit > 3) {
      if (mode === 'qfq') return [];
      return id === 'tencent' ? window : window.with(1, { ...window[1], high: 10.3 });
    }
    if (!near++) client.reset();
    return window.slice(-limit);
  }));
  const history = new MarketHistory(store, now, sources, { configEpoch: () => client.epoch });
  await assert.rejects(history.read(null, symbol, 5, { quote: sameVendorQuote, fallbackLimit: 2 }),
    { code: 'hithink_config_changed' });
  assert.ok(near > 0);
  assert.deepEqual(store.marketReferences(symbol.tencentCode), []);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
  assert.equal(store.readMarketHistory(symbol.tencentCode), null);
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

test('腾讯日 K 不再请求 501 老镜像，且同厂来源已覆盖完整窗口时跳过冗余镜像', async () => {
  const tencentSources = dailySources.filter(item => item.id === 'tencent');
  assert.equal(tencentSources.length, 1);
  const visited = [];
  const context = {
    request: {
      get: async url => {
        visited.push(url);
        return { ok: () => true, status: () => 200, headers: () => ({}), json: async () => ({ code: 0, data: {} }) };
      }
    }
  };
  await tencentSources[0].bars(context, symbol, { mode: 'raw', limit: 2, day: date });
  assert.equal(visited.length, 1);
  assert.equal(new URL(visited[0]).hostname, 'proxy.finance.qq.com');
  assert.ok(visited.every(url => !/^(web\.)?ifzq\.gtimg\.cn$/.test(new URL(url).hostname)));

  const store = new FinancialStore(':memory:');
  try {
    let mirrorCalls = 0;
    const history = new MarketHistory(store, now, [
      source('tencent'),
      { id: 'tencent', async bars() { mirrorCalls++; throw Object.assign(new Error('501 WAF'), { code: 'market_verification_required' }); } },
      source('sina')
    ]);
    const proved = await history.read(null, symbol, 2);
    assert.deepEqual(new Set(proved.finalizedVendors), new Set(['tencent', 'sina']));
    assert.equal(mirrorCalls, 0);

    // 主镜像覆盖不足时仍可回退到同厂备用源（如网关回退直连）
    store.invalidateMarketHistory(symbol.tencentCode);
    let fallbackCalls = 0;
    const fallbackHistory = new MarketHistory(store, now, [
      source('tencent', () => bars.slice(-1)),
      source('tencent', () => { fallbackCalls++; return bars; }),
      source('sina')
    ]);
    const recovered = await fallbackHistory.read(null, symbol, 2, { force: true });
    assert.equal(recovered.raw.length, 2);
    assert.ok(fallbackCalls >= 1);
  } finally {
    store.close();
  }
});
