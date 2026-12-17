import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { createLocalHttpTransport, createRemoteHttpTransport } from '../public/api.js';
import { startApp } from '../src/main.js';
import { tradingDateState, latestCompletedTradingDate } from '../src/tradingClock.js';
import { HithinkClient } from '../src/market/hithink.js';
import { probeScreener } from '../scripts/probe-hithink-screener.mjs';
import { inspectFinalizedCandidate, screenerSources, mergeStocks, parseStock, scoringWindow, verifyFinalizedCandidate } from '../src/market/screenerSources.js';
import { evaluateUptrendCandidate, identifySectorLeaders, pctRank, scoreSectors, shortlist } from '../src/screenerFactors.js';
import { prepareDailyStrategyFactors } from '../src/strategyFactors.js';
import { ScreenerService } from '../src/screener.js';

const date = '2026-12-11';
const at = (day, hhmm) => Date.parse(day + 'T' + hhmm + ':00+08:00');
const closeTime = at(date, '15:00');
const now = at(date, '15:06');
const ctx = { now, requiredDate: date, holidays: [] };

function series() {
  const dates = [];
  for (let time = closeTime; dates.length < 121; time -= 86400000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (tradingDateState(day) !== 'closed') dates.unshift(day);
  }
  return dates.map((date, i) => {
    const close = (998 + 2 * i - (i >= 118 ? 22 : 0) + (i === 120 ? 41 : 0)) / 100;
    return { date, open: close, high: close + 0.05, low: close - 0.05, close, volume: 100 };
  });
}
const bars = series();
const last = bars.at(-1);
const row = { f12: '600100', f13: 1, f14: '测试股份', f2: last.close, f3: 3.54, f5: 100, f6: 4e8,
  f8: 3, f10: 1, f15: last.high, f16: last.low, f17: last.open, f18: bars.at(-2).close, f20: 1e10,
  f24: 12, f62: 500, f100: '测试行业', f124: closeTime / 1000 };
const stock = parseStock(row, ctx);
const raw = (vendorId, bar = last) => ({ vendorId, mode: 'raw', secid: stock.secid, bars: [bar] });
const proof = (reports, extra) => verifyFinalizedCandidate({ ...ctx, symbol: stock, liveQuote: stock, qfqBars: bars, rawReports: reports, ...extra });

test('沪深身份、限价、时效、名称与同刻冲突', () => {
  assert.deepEqual(parseStock({ ...row, f13: '1' }, ctx), stock);
  assert.equal(stock.limitUp, 13.35);
  for (const [f12, f13] of [['300750', '0'], ['688001', 1]]) assert.equal(parseStock({ ...row, f12, f13 }, ctx).limitUp, 14.57);
  for (const patch of [{ f12: '920001', f13: 0 }, { f12: '510300' }, { f13: 0 }, { f13: [1] }, { f18: null },
    { f124: 0 }, { f15: 15 }, ...['-', '--', 'ST试验', '退市样本', '600100', '�', 'null'].map(f14 => ({ f14 }))]) {
    assert.equal(parseStock({ ...row, ...patch }, ctx), null, JSON.stringify(patch));
  }
  assert.equal(mergeStocks([row, { ...row, f2: row.f2 + 0.01 }, row], ctx).conflictCount, 1);
  assert.equal(mergeStocks([row, { ...row, f2: row.f2 + 0.01, f124: row.f124 + 1 }], ctx).stocks[0].price, row.f2 + 0.01);
});

test('整窗先验日历、定稿不得补造，双源按证券/模式/真实供应商/成交状态核验', () => {
  const a = raw('tencent'), b = raw('sina');
  assert.equal(proof([a, b]), 'verified');
  assert.equal(proof([a, b], { qfqBars: [last] }), 'missing');
  assert.equal(proof([a, b], { liveQuote: { ...stock, volume: null } }), 'missing');
  for (const other of [a, { ...b, secid: '0.000001' }, { ...b, mode: 'qfq' }, raw('sina', bars.at(-2)), raw('sina', { ...last, volume: null })]) {
    assert.equal(proof([a, other]), 'missing');
  }
  assert.equal(proof([a, raw('sina', { ...last, high: last.high + 0.01 })]), 'conflict');
  assert.equal(proof([a, b], { liveQuote: { ...stock, price: stock.price + 0.01 } }), 'conflict');
  assert.equal(proof([a, b], { liveQuote: { ...stock, volume: 0 } }), 'conflict');
  const dirty = { ...last, date: '2026-12-05' };
  for (const bad of [dirty, last, { ...last, volume: -1 }, { ...last, date: '2026-12-18' }]) {
    const window = [...bars.slice(-65, -1), bad, last].sort((a, b) => a.date.localeCompare(b.date));
    assert.equal(scoringWindow(window, stock, ctx).status, 'missing');
    assert.equal(proof([a, { ...b, bars: window }]), 'missing');
  }
  assert.equal(scoringWindow(bars, stock, { ...ctx, holidays: [bars.at(-4).date] }).status, 'missing');
  assert.equal(scoringWindow(bars.slice(0, -1), stock, ctx).status, 'missing');
  assert.equal(scoringWindow(bars.slice(-64), stock, ctx).status, 'missing');
  for (const time of [now, at('2026-12-12', '14:00'), at('2026-12-14', '08:45')]) {
    const ready = scoringWindow(bars, stock, { ...ctx, now: time });
    assert.ok(ready.finalized);
    assert.equal(ready.bars.at(-1), last);
    const live = prepareDailyStrategyFactors(bars);
    assert.deepEqual(ready.bars, live.subBars);
    assert.ok(live.bollV2.buy2);
    assert.equal(evaluateUptrendCandidate(stock, ready.bars, { ...ctx, maxBias20Pct: 15 }).rawBollV2, 'BUY2');
  }
});

test('盘中量比不修改布林输入，RS20 只到 D，除权前收与成交三态独立核对', () => {
  const day = '2026-12-14', time = at(day, '10:30');
  const q = { ...stock, prevClose: last.close, quoteDate: day, quoteObservedAt: time };
  const intraday = { ...ctx, now: time };
  const window = scoringWindow(bars, q, intraday);
  assert.equal(window.finalized, false);
  const benchmarkBars = bars.map(b => ({ ...b, close: 100 }));
  const result = evaluateUptrendCandidate(q, window.bars, { ...ctx, maxBias20Pct: 15, benchmarkBars });
  assert.equal(result.volRatio20, 4);
  assert.equal(window.bars.at(-1).volume, 100);
  assert.equal(result.rs20Pct, (last.close / bars.at(-21).close - 1) * 100);
  const split = { ...last, high: last.high * 2, low: last.low * 2, open: last.open * 2, close: last.close * 2 };
  const extra = { ...intraday, liveQuote: q };
  const wrong = { ...last, high: last.high + 0.1 };
  assert.equal(proof([raw('sina', wrong), raw('tencent', wrong)], extra), 'conflict');
  assert.equal(proof([raw('tencent', split), raw('sina', split)], extra), 'verified');
  assert.equal(proof([raw('tencent'), raw('sina')], { ...extra, liveQuote: { ...q, prevClose: 1 } }), 'conflict');
  const zero = { ...last, high: last.close, low: last.close, volume: 0 };
  const z = [raw('tencent', zero), raw('sina', zero)];
  assert.equal(proof(z, extra), 'conflict');
  assert.equal(proof(z, { ...extra, qfqBars: bars.with(-1, zero) }), 'verified');
  for (const [clock, observed] of [['09:25', '09:25'], ['09:30', '09:29'], ['14:57', '14:56'], ['15:05', '15:00']]) {
    const now = at(day, clock);
    assert.equal(scoringWindow(bars, { ...q, quoteObservedAt: at(day, observed) },
      { now, requiredDate: latestCompletedTradingDate(now) }).status, 'missing');
  }
  const pending = scoringWindow(bars, { ...q, quoteObservedAt: at(day, '15:00') }, { ...ctx, now: at(day, '15:04') });
  assert.equal(pending.finalized, false);
});

test('并列分位、全跌、缺失因子与双料代表', () => {
  assert.equal(pctRank([], 3), null);
  assert.equal(pctRank([4], 4), 50);
  assert.equal(pctRank([1, 1, 2], 1), 25);
  assert.equal(scoreSectors([{ pctChange: 6 }])[0].strengthScore, 100);
  assert.equal(scoreSectors([{}])[0].strengthScore, null);
  assert.equal(identifySectorLeaders([stock]).coreLeader.leaderRole, 'dual');
  assert.deepEqual(identifySectorLeaders([{ ...stock, pctChange: -1 }]), { pioneerLeader: null, coreLeader: null });
});

test('同花顺低优先级最多两槽，排队取消回收，高优先级先行，按实际根数保护缓存', async () => {
  const gates = [];
  const client = new HithinkClient({ now: () => now, fetchImpl: async url => {
    const gate = Promise.withResolvers();
    gates.push({ key: new URL(url).pathname, ...gate });
    await gate.promise;
    return Response.json({ code: 0, data: {} });
  } });
  const cfg = { apiKey: 'dummy', baseUrl: 'https://example.invalid' };
  const call = (id, priority, signal) => client.getData(cfg, '/' + id, {}, { priority, signal });
  const abort = new AbortController();
  const jobs = [call(1, 'low'), call(2, 'low'), call(3, 'low'), call(4), call(5), call(6)];
  const cancelled = call(7, 'low', abort.signal);
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(gates.map(g => g.key), ['/1', '/2', '/4', '/5']);
  gates[0].resolve();
  await tick();
  assert.equal(gates[4].key, '/6');
  gates[1].resolve();
  await tick();
  assert.equal(gates[5].key, '/3');
  gates.forEach(g => g.resolve());
  await Promise.all(jobs);
  const key = ['600100.SH', 'qfq', date];
  client.setCachedDaily(...key, 262, bars.slice(-40), 0, now);
  assert.equal(client.getCachedDaily(...key, 120), null);
  client.setCachedDaily(...key, 120, bars.slice(-120), 0, now);
  assert.equal(client.getCachedDaily(...key, 120).length, 120);
  client.setCachedDaily(...key, 5, bars.slice(-5), 0, now);
  assert.equal(client.getCachedDaily(...key, 120).length, 120);
});

function upstream(url, options) {
  const u = new URL(url), get = k => u.searchParams.get(k);
  assert.equal(options.headers['X-api-key'], undefined);
  assert.equal(options.redirect, 'error');
  if (u.hostname === 'push2.eastmoney.com') {
    const boards = get('fs').startsWith('m:90');
    const diff = boards ? [{ f12: 'BK1234', f14: '测试行业', f3: 3, f62: 123, f104: 60, f105: 10, f124: row.f124 }]
      : Array.from({ length: 16 }, (_, i) => ({ ...row, f12: String(600100 + i) }));
    return Response.json({ data: { diff } });
  }
  if (u.hostname === 'proxy.finance.qq.com') {
    const [code, , , , limit, mode] = get('param').split(',');
    const data = bars.slice(-Number(limit)).map(b => [b.date, b.open, b.close, b.high, b.low, b.volume]);
    return Response.json({ code: 0, data: { [code]: { [mode + 'day']: data } } });
  }
  assert.equal(u.hostname, 'quotes.sina.cn');
  return Response.json(get('symbol') < 'sh600105' ? [] : [{ ...last, day: date, volume: last.volume * 100 }]);
}

function service(options) {
  return new ScreenerService({ getSettings: () => ({}), getBenchmarkHistory: () => null, getSourceDomain: () => 'simple',
    isLiveScanBusy: () => false, now: () => now, fetchImpl: upstream, ...options });
}

test('前五缺证不抢占名额，共振前缀稳定，基准修订、日历和切域重算', async () => {
  let requests = 0, domain = 'simple', holidays = '';
  const history = { valid: true, sourceDomain: 'simple', proofCalendar: '[]', raw: bars.map(b => ({ ...b, close: 100 })),
    finalizedDate: date, priceRevision: 1, finalizedVendors: ['tencent', 'sina'] };
  const engine = service({ getBenchmarkHistory: () => history, getSourceDomain: () => domain,
    getSettings: () => ({ holidays }), fetchImpl: (...args) => { requests++; return upstream(...args); } });
  const five = { onlyBollV2: true, limit: 5 };
  const first = await engine.run('uptrend', five);
  assert.equal(first.verifiedItems.length, 5);
  assert.equal(first.verifiedItems[0].code, '600105');
  assert.equal(first.verifiedItems[0].bollV2Signal, 'BUY2');
  assert.ok(first.verifiedItems[0].rs20Pct > 0);
  assert.equal(first.stats.missingCount, 5);
  assert.equal(first.referenceItems.length, 0);
  const initial = requests;
  assert.deepEqual(await engine.run('uptrend', five), first);
  assert.equal(requests, initial);
  const ten = await engine.run('uptrend', { limit: 10 });
  assert.deepEqual(first.verifiedItems, ten.verifiedItems.slice(0, 5));
  assert.equal(ten.referenceItems.length, 5);
  assert.ok(ten.referenceItems.every(s => s.bollV2Signal === null && !s.verified && !('rawBollV2' in s)));
  const second = requests;
  history.priceRevision++;
  await engine.run('uptrend', five);
  assert.ok(requests > second);
  for (const change of [() => { domain = 'sandbox'; }, () => { domain = 'simple'; holidays = '2025-01-01'; },
    () => { holidays = ''; history.finalizedVendors.pop(); }]) {
    change();
    const res = await engine.run('uptrend', five);
    assert.equal(res.benchmarkDegraded, true);
    assert.equal(res.verifiedItems[0].rs20Pct, null);
  }
});

test('同参单飞，异参拒绝，跨定稿与换 Key 不交付，腾讯降级不捏造资金流', async () => {
  const client = new HithinkClient();
  let clock = at(date, '15:04'), calls = 0;
  const engine = service({ now: () => clock, hithinkClient: client, fetchImpl: async (...args) => {
    calls++;
    await tick();
    return upstream(...args);
  } });
  const first = engine.run('sectors', {});
  const second = engine.run('sectors', { force: '1' });
  await assert.rejects(engine.run('sectors', { type: 'concept' }), { code: 'screener_busy' });
  clock = now;
  await Promise.all([first, second].map(p => assert.rejects(p, { code: 'screener_changed' })));
  assert.equal(calls, 2);
  const old = engine.run('uptrend', {});
  client.reset();
  await assert.rejects(old, { code: 'hithink_config_changed' });
  const backup = service({ fetchImpl: async url => url.includes('eastmoney') ? Response.json({}) :
    Response.json({ data: { rank_list: [{ code: 'pt001', name: '板块', zdf: '1' }] } }) });
  const fallback = (await backup.run('sectors', {})).items[0];
  assert.equal(fallback.drilldownSupported, false);
  assert.equal(fallback.mainNetInflow, null);
  assert.equal(fallback.upRatio, null);
});

async function sandboxApp(t, screenerFetch = upstream) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-screen-'));
  const app = await startApp({ root, port: 0, marketMode: 'sandbox', autoSchedule: false, autoDailyReview: false, screenerFetch,
    collectorFactory: () => ({ now: () => now, hithinkClient: new HithinkClient(), lookupSymbol: async () => stock }) });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return app;
}

async function connect(app) {
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body, signal) => fetch(app.origin + path, { headers, signal, method: 'POST', body: JSON.stringify(body) });
  const session = await post('/api/session', { token: new URL(app.launchUrl).hash.slice('#session='.length) });
  headers.Authorization = 'Bearer ' + (await session.json()).session;
  return { post, get: path => fetch(app.origin + path, { headers }) };
}

test('API 入参、断连隔离、预算到期与账本零写入', async t => {
  let gate, conflict = false, timeout = false;
  let started = Promise.withResolvers();
  const abort = new AbortController();
  const app = await sandboxApp(t, async (url, options) => {
    if (gate) { started.resolve(); await gate.promise; }
    if (url.includes('sina.cn')) {
      if (timeout) {
        abort.abort();
        options.signal.throwIfAborted();
      }
      if (conflict) return Response.json([{ ...last, day: date, high: last.high + 1 }]);
    }
    return upstream(url, options);
  });
  const { post, get } = await connect(app);
  const path = '/api/screener/uptrend';
  const writes = () => app.store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  for (const input of [{ limit: 1 }, { onlyBollV2: 1 }, { force: '1' }, { minMarketCapYi: null }, { maxBias20Pct: 36 }]) {
    assert.equal((await post(path, input)).status, 400);
  }
  for (const query of ['sectors?type=bad', 'sectors?force=true', 'sector-stocks?code=600100', 'sector-stocks?code=bk1234&limit=1']) {
    assert.equal((await get('/api/screener/' + query)).status, 400);
  }
  const sector = await (await get('/api/screener/sector-stocks?code=bk1234&limit=5')).json();
  assert.equal(sector.items.length, 5);
  gate = Promise.withResolvers();
  const disconnected = new AbortController();
  const lost = post(path, {}, disconnected.signal);
  await started.promise;
  const running = post(path, {});
  const state = await get('/api/state?health=1');
  assert.equal(state.status, 200);
  disconnected.abort();
  await assert.rejects(lost, { name: 'AbortError' });
  gate.resolve();
  const success = await (await running).json();
  assert.equal(success.verifiedItems.length, 11);
  conflict = true;
  const rejected = await (await post(path, { force: true })).json();
  assert.equal(rejected.stats.conflictCount, 16);
  assert.equal(rejected.verifiedItems.length, 0);
  const deadline = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 15000 ? abort.signal : deadline(ms));
  timeout = true;
  const partial = await (await post(path, { force: true })).json();
  assert.equal(partial.partialBudgetExceeded, true);
  assert.equal(partial.verifiedItems.length, 0);
  t.mock.restoreAll();
  timeout = false;
  const original = app.scanner.collector.hithinkClient;
  gate = Promise.withResolvers();
  started = Promise.withResolvers();
  const stale = post(path, { force: true });
  await started.promise;
  original.reset();
  gate.resolve();
  assert.equal((await (await stale).json()).code, 'hithink_config_changed');
  assert.equal(writes(), before);
});

test('自选部分编辑、显式清空、重复新增、并发版本及持仓状态往返', async t => {
  const app = await sandboxApp(t);
  const { post } = await connect(app);
  const save = body => post('/api/watchlist/save', body);
  const patch = s => ({ id: s.id, decisionRevision: s.decisionRevision });
  const first = await (await save({ code: stock.code, enabled: false, preferredStrategy: 'atr_vol_trend',
    benchmarkCode: 'sh000300', targetBuyPrice: 10, targetSellPrice: 15, stopLossPrice: 9, createOnly: true })).json();
  assert.ok(first.id);
  const edited = await (await save({ ...patch(first), note: '仅备注' })).json();
  for (const k of ['enabled', 'preferredStrategy', 'benchmarkCode', 'targetBuyPrice', 'targetSellPrice', 'stopLossPrice']) {
    assert.equal(edited[k], first[k], k);
  }
  assert.equal((await save({ ...patch(first), note: '并发' })).status, 409);
  for (const key of ['enabled', 'note', 'preferredStrategy', 'benchmarkCode', 'positionStatus']) {
    assert.equal((await save({ ...patch(edited), [key]: null })).status, 400);
  }
  const cleared = await (await save({ ...patch(edited), stopLossPrice: null, note: '', enabled: true })).json();
  assert.equal(cleared.stopLossPrice, null);
  const opened = await (await post('/api/watchlist/open-position', { ...patch(cleared), costPrice: 10, holdingShares: 100 })).json();
  assert.equal(opened.positionStatus, 'holding');
  const saved = await (await save({ ...patch(opened), note: '仍持仓' })).json();
  assert.equal(saved.holdingShares, 100);
  const duplicate = await save({ code: stock.code, createOnly: true });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).existingStatus, 'holding');
  const position = body => post('/api/watchlist/position', body).then(r => r.json());
  const sold = await position({ ...patch(saved), positionStatus: 'sold_watch', lastSellPrice: 8, stopLossSale: true });
  assert.ok(sold.lastStopLossAt);
  const flat = await position({ ...patch(sold), positionStatus: 'flat' });
  assert.equal(flat.lastStopLossAt, sold.lastStopLossAt);
  assert.equal(flat.hasOpenedPosition, 1);
  assert.equal(flat.lastSellAt, null);
  assert.equal(flat.lastSellPrice, null);
});

test('Chrome 慢加载切页、选股登记、建仓、原生旧保存契约与 ETF 入口', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async t => {
  let degrade = false;
  const backup = fallbackFetch(8);
  const app = await sandboxApp(t, (...args) => (degrade ? backup : upstream)(...args));
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.clock.setFixedTime(new Date(now));
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let imports = 0;
    await page.route('**/views/screener.js', async route => {
      imports++;
      entered.resolve();
      await release.promise;
      await route.continue();
    });
    const nav = view => page.locator('nav [data-view=' + view + ']').click();
    await page.goto(app.launchUrl);
    await nav('screener');
    await entered.promise;
    await nav('watchlist');
    const arrived = page.waitForResponse('**/views/screener.js');
    release.resolve();
    await arrived;
    await page.locator('#btn-add-watch').waitFor();
    await nav('screener');
    await page.locator('[data-board=BK1234]').click();
    assert.equal(await page.locator('#pick-strategy').inputValue(), 'boll_top_bottom_v2');
    await page.locator('#pick-strategy').selectOption('atr_vol_trend');
    const stateRead = page.waitForResponse('**/api/state');
    await page.locator('[data-pick-watch="600100"]').click();
    await stateRead;
    await nav('watchlist');
    const item = app.store.findWatchBySecid(stock.secid);
    assert.equal(item.preferredStrategy, 'atr_vol_trend');
    await page.locator('[data-mark-buy="' + item.id + '"]').click();
    await page.getByLabel('建仓成交价（元）').fill('10');
    await page.getByLabel('建仓股数').fill('200');
    await page.locator('#editor-submit').click();
    await page.locator('nav [data-view=positions][aria-current]').waitFor();
    await page.locator('[data-mark-sell="' + item.id + '"]').waitFor();
    assert.equal(app.store.watchItem(item.id).holdingShares, 200);
    await nav('screener');
    assert.equal(await page.locator('#pick-strategy').inputValue(), 'atr_vol_trend');
    await page.locator('[data-screen-tab=uptrend]').click();
    await page.locator('#screen-form button').click();
    await page.getByText('双源核验 · BUY2').first().waitFor();
    degrade = true;
    await page.locator('#screen-form button').click();
    await page.getByText(/新浪成交额样本.*腾讯有效报价 8\/8/).waitFor();
    await page.getByText('双源核验 · BUY2').first().waitFor();
    await page.clock.setFixedTime(new Date(now + 61000));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.getByText(/结果已过期/).waitFor();
    await page.locator('#screen-form button').click();
    await page.getByText(/结果已过期/).waitFor();
    assert.equal(await page.locator('[data-pick-watch]').count(), 0);
    await page.clock.setFixedTime(new Date(now));
    const disabled = app.store.saveWatchItem({ ...stock, code: '600199', secid: '1.600199', tencentCode: 'sh600199',
      enabled: false, preferredStrategy: 'boll_top_bottom_v2', benchmarkCode: 'sh000300',
      targetBuyPrice: 9, targetSellPrice: 15, stopLossPrice: 8, note: '旧备注' });
    await page.route('**/api/state*', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), marketGateway: { mode: 'native' } } });
    });
    await page.reload();
    await page.locator('#btn-go-radar').click();
    await page.locator('#btn-scan-radar').waitFor();
    assert.equal(await page.locator('nav [data-view=screener]').isVisible(), false);
    assert.equal(imports, 1);
    await nav('watchlist');
    await page.locator('[data-detail-id="more-' + disabled.id + '"] summary').click();
    await page.locator('[data-edit-watch="' + disabled.id + '"]').click();
    await page.locator('#editor [name=note]').fill('只改备注');
    const sent = page.waitForRequest('**/api/watchlist/save');
    await page.locator('#editor-submit').click();
    const payload = (await sent).postDataJSON();
    assert.equal(payload.enabled, false);
    for (const key of ['benchmarkCode', 'preferredStrategy', 'targetBuyPrice', 'targetSellPrice', 'stopLossPrice', 'decisionRevision']) {
      assert.equal(payload[key], disabled[key]);
    }
    await page.locator('#editor').waitFor({ state: 'hidden' });
    // 保存成功后仍会异步刷新账本，等到原生端模拟请求完成后再释放浏览器上下文。
    await page.unrouteAll({ behavior: 'wait' });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('两种 HTTP 传输仅在指定 409 透传合法仓位', async () => {
  for (const transport of [createLocalHttpTransport, createRemoteHttpTransport]) {
    for (const [status, existingStatus] of [[409, 'flat'], [409, 'unknown'], [400, 'holding']]) {
      const api = transport({ storage: { getItem: () => '' }, baseUrl: 'http://localhost',
        fetchImpl: async () => Response.json({ code: 'watch_already_exists', existingStatus }, { status }) });
      await assert.rejects(api.request({ method: 'POST', path: '/api/watchlist/save' }), error =>
        error.existingStatus === (status === 409 && existingStatus === 'flat' ? 'flat' : undefined));
    }
  }
});

test('同花顺批量供前复权与 raw，忙时绕过，直连不携带密钥', async () => {
  let busy = false;
  const hits = [];
  const client = new HithinkClient({ now: () => now, fetchImpl: async (url, options) => {
    const params = new URL(url).searchParams;
    const adjust = params.get('adjust');
    const symbols = params.get('thscodes').split(',');
    hits.push([adjust, symbols.length, options.headers['X-api-key']]);
    const item = symbols.map(thscode => ({ thscode, item: bars.slice(adjust === 'forward' ? -90 : -5).map(b => ({
      date_ms: at(b.date, '15:00'), open_price: b.open, close_price: b.close,
      high_price: b.high, low_price: b.low, volume: b.volume * 100
    })) }));
    return Response.json({ code: 0, data: { interval: '1d', adjust, item } });
  } });
  const config = { enabled: true, apiKey: 'mock', baseUrl: 'https://example.invalid' };
  const engine = service({ hithinkClient: client, getSettings: () => ({ hithink: config }), isLiveScanBusy: () => busy });
  assert.equal((await engine.run('uptrend', {})).verifiedItems.length, 16);
  assert.equal(hits.length, 4);
  assert.ok(hits.every(([, size, key]) => size <= 10 && key === 'mock'));
  busy = true;
  assert.equal((await engine.run('uptrend', { force: true })).verifiedItems.length, 11);
  assert.equal(hits.length, 4);
});

test('同时新增同一证券，最后返回的请求不得覆盖首个保存的停用配置', async t => {
  const app = await sandboxApp(t);
  const { post } = await connect(app);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  app.scanner.collector.lookupSymbol = async () => {
    if (++calls === 1) {
      entered.resolve();
      await release.promise;
    }
    return stock;
  };
  const create = enabled => post('/api/watchlist/save', { code: stock.code, enabled, createOnly: true });
  const slow = create(true);
  await entered.promise;
  const fast = await create(false);
  release.resolve();
  assert.equal(fast.status, 200);
  const conflict = await slow;
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).existingStatus, 'flat');
  assert.deepEqual(app.store.listWatchlist().filter(s => s.secid === stock.secid).map(s => s.enabled), [0]);
});

test('排名第一最后返回仍保留首位，5 条与 10 条前缀相同', async () => {
  const order = [];
  const engine = service({ fetchImpl: async (url, opts) => {
    if (!url.includes('sina.cn')) return upstream(url, opts);
    const code = new URL(url).searchParams.get('symbol');
    if (code === 'sh600100') await tick();
    order.push(code);
    return Response.json([{ ...last, day: date, volume: last.volume * 100 }]);
  } });
  const five = await engine.run('uptrend', { limit: 5 });
  assert.equal(order.at(-1), 'sh600100');
  assert.equal(five.verifiedItems[0].code, '600100');
  const ten = await engine.run('uptrend', { limit: 10 });
  assert.deepEqual(five.verifiedItems, ten.verifiedItems.slice(0, 5));
});

const failed = () => new Response('', { status: 502 });
const sinaRows = n => Array.from({ length: n }, (_, i) => ({ code: String(600100 + i),
  symbol: 'sh' + (600100 + i), amount: 1e9 - i, name: '忽略目录名称', ticktime: '15:00:00' }));
function qqLine(key, overrides = {}) {
  const fields = Object.assign(Array(50).fill(''), {
    0: 1, 1: 'QuoteCo', 2: key.slice(2), 3: last.close, 4: row.f18, 5: last.open, 6: 100, 30: '20261211150000',
    32: -55, 33: last.high, 34: last.low, 37: 40000, 38: 3, 45: 100
  }, overrides);
  return `v_${key}="${fields.join('~')}";`;
}
const html = body => new Response(body, { headers: { 'Content-Type': 'text/html; charset=gbk' } });
function fallbackFetch(n, qq, trace = []) {
  return async (url, opts) => {
    const host = new URL(url).hostname;
    trace.push({ host, opts });
    if (host === 'push2.eastmoney.com') return failed();
    if (host === 'vip.stock.finance.sina.com.cn') return Response.json(sinaRows(n));
    if (host === 'qt.gtimg.cn') {
      const keys = url.split('q=')[1].split(',');
      return qq ? qq(keys, opts) : html(keys.map(key => qqLine(key)).join('\n'));
    }
    return upstream(url, opts);
  };
}

test('原价票不足才补新浪，未知成交量保留价格反证，补拉中换 Key 立即取消且不缓存', async () => {
  const verdict = inspectFinalizedCandidate({ ...ctx, symbol: stock, liveQuote: stock, qfqBars: bars,
    rawReports: [raw('hithink', { ...last, volume: null }), raw('tencent'), raw('tencent')] });
  assert.deepEqual(verdict, { status: 'missing', validVotes: 1, dependencyReady: true });
  const cfg = { hithink: { enabled: true, apiKey: 'fixture', baseUrl: 'https://example.invalid' } };
  let mode = 'unknown', sina = 0, requests = 0, aborted = false;
  const client = new HithinkClient({ now: () => now, fetchImpl: async url => {
    const params = new URL(url).searchParams;
    const adjust = params.get('adjust');
    if (adjust === 'forward') return failed();
    const item = [{ thscode: '600100.SH', item: [{ date_ms: closeTime, open_price: last.open,
      high_price: last.high + (mode === 'conflict' ? 0.02 : 0), low_price: last.low, close_price: last.close,
      volume: mode === 'verified' || mode === 'tencentDown' ? 10000 : null }] }];
    return Response.json({ code: 0, data: { interval: '1d', adjust, item } });
  } });
  const engine = service({ hithinkClient: client, getSettings: () => cfg, fetchImpl: async (url, opts) => {
    requests++;
    if (url.includes('eastmoney') && !url.includes('m%3A90')) return Response.json({ data: { diff: [row] } });
    if (url.includes('quotes.sina.cn')) {
      sina++;
      if (mode === 'change') {
        opts.signal.addEventListener('abort', () => { aborted = true; });
        client.reset();
        opts.signal.throwIfAborted();
      }
      return Response.json([{ ...last, day: date, volume: 10000 }]);
    }
    if (url.includes('proxy.finance') && !url.includes('qfq') && ['zero', 'tencentDown'].includes(mode)) return failed();
    return upstream(url, opts);
  } });
  for (const [scenario, calls, verified, conflicts] of [
    ['unknown', 1, 1, 0], ['conflict', 0, 0, 1], ['zero', 0, 0, 0], ['verified', 0, 1, 0], ['tencentDown', 1, 1, 0]
  ]) {
    mode = scenario;
    sina = 0;
    client.reset();
    const result = await engine.run('uptrend', { force: true });
    assert.deepEqual([sina, result.stats.verified, result.stats.conflictCount], [calls, verified, conflicts], scenario);
    if (mode === 'unknown') assert.ok(!client.getCachedDaily('600100.SH', 'raw', date, 1));
  }
  client.reset();
  mode = 'change';
  await assert.rejects(engine.run('uptrend', {}), { code: 'hithink_config_changed', status: 409 });
  assert.equal(aborted, true);
  const previous = requests;
  mode = 'unknown';
  assert.equal((await engine.run('uptrend', {})).stats.verified, 1);
  assert.ok(requests > previous);
});

test('逐页核验不把脏页、冲突、硬条件不符和缺字段混同，不提前切新浪', async () => {
  let mode = 'valid', fallbacks = 0;
  const engine = service({ fetchImpl: async (url, opts) => {
    const params = new URL(url).searchParams;
    if (url.includes('vip.stock')) { fallbacks++; return failed(); }
    if (!url.includes('eastmoney') || params.get('fs').startsWith('m:90')) return upstream(url, opts);
    const second = params.get('pn') === '2';
    const diff = [{ ...row }];
    if (mode === 'empty' && second) return failed();
    if (mode === 'dirty' && second) diff[0].f124 = at(date, '10:00') / 1000;
    if (mode === 'conflict' && second) diff[0].f2 -= 0.01;
    if (mode === 'reject') diff[0].f8 = 0.4;
    if (mode === 'missing') diff[0].f20 = null;
    return Response.json({ data: { diff } });
  } });
  const run = () => engine.run('uptrend', { force: true, minMarketCapYi: 0 });
  assert.equal((await run()).candidateScope, 'eastmoney_dual_rank');
  for (mode of ['dirty', 'empty']) {
    const result = await run();
    assert.equal(result.degraded, true);
    assert.equal(result.candidateScope, 'eastmoney_partial');
    assert.deepEqual(result.missingRankLists, ['ret60d_page2']);
    assert.deepEqual(result.rankPages[1], { id: 'ret60d_page2', validCount: 0, rawCount: mode === 'dirty' ? 1 : 0 });
    assert.equal(result.stats.unique, 1);
  }
  mode = 'conflict';
  assert.equal((await run()).stats.conflictCount, 1);
  mode = 'reject';
  const rejected = await run();
  assert.equal(rejected.stats.hardRejected, 1);
  assert.equal(rejected.degraded, false);
  mode = 'missing';
  const missing = await run();
  assert.equal(missing.stats.missingHardFields, 1);
  assert.equal(missing.stats.hardChecked, 0);
  assert.equal(missing.degraded, true);
  assert.equal(missing.stats.shortlisted, 0);
  assert.equal(fallbacks, 0);
});

test('新浪榜只取代码，腾讯按 40/40/20 独立验证，WAF 不污染账本和主采集器', async t => {
  const chunks = [], trace = [];
  const fetchImpl = fallbackFetch(100, keys => {
    chunks.push(keys.length);
    if (chunks.length === 2) return html('<html>waf.tencent.com</html>');
    return html(keys.map(key => qqLine(key)).join(''));
  }, trace);
  const app = await sandboxApp(t, fetchImpl);
  const { post } = await connect(app);
  const writes = () => app.store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  const result = await (await post('/api/screener/uptrend', { limit: 5 })).json();
  assert.deepEqual(chunks, [40, 40, 20]);
  assert.equal(result.candidateScope, 'sina_amount_top100_degraded');
  assert.deepEqual(result.missingRankLists, ['ret60d_top200']);
  assert.deepEqual([result.sinaCount, result.tencentValidCount], [100, 60]);
  assert.ok(result.hotSectorDegraded && result.degraded);
  assert.equal(result.stats.shortlisted, 45);
  assert.equal(result.verifiedItems.length, 5);
  const first = result.verifiedItems[0];
  assert.ok(first.pctChange > 0 && first.ret60d === null && first.name === 'QuoteCo');
  assert.ok(trace.every(({ opts }) => opts.redirect === 'error' && !new Headers(opts.headers).has('X-api-key')));
  assert.equal(writes(), before);
  assert.ok(!app.scanner.status().verificationRequired);
  const ranked = shortlist(Array.from({ length: 60 }, (_, i) => ({ ...stock, ret60d: null, amount: 4e8 + i })),
    { minAmountYi: 3, minMarketCapYi: 50 });
  assert.deepEqual(ranked.map(s => s.amount), Array.from({ length: 45 }, (_, i) => 4e8 + 59 - i));
});

test('腾讯 GBK 实名、外层市场与批次、内码、限价、缺字段和验证页', async () => {
  const get = qq => screenerSources(fallbackFetch(9, qq), AbortSignal.timeout(5000), ctx).sinaSample();
  const sample = await get(keys => {
    const text = [qqLine(keys[0], { 1: 'NAME' }), qqLine('sz600101'), qqLine(keys[2], { 2: '000001' }),
      qqLine(keys[3], { 1: '' }), qqLine(keys[4], { 1: '*STCo' }), qqLine(keys[5], { 45: '' }),
      qqLine(keys[6], { 38: '' }), qqLine(keys[7], { 33: 99 }), qqLine('sh600199')].join('');
    const [start, end] = text.split('NAME');
    return html(Buffer.concat([Buffer.from(start), Buffer.from('b2e2cad4', 'hex'), Buffer.from(end)]));
  });
  assert.deepEqual(sample.stocks.map(s => s.code), ['600100', '600105', '600106']);
  assert.equal(sample.stocks[0].name, '测试');
  assert.equal(sample.stocks[1].marketCap, null);
  assert.equal(sample.stocks[2].turnoverRate, null);
  const stats = {};
  assert.equal(shortlist(sample.stocks, { minMarketCapYi: 0, minAmountYi: 1 }, stats).length, 1);
  assert.equal(stats.missingHardFields, 2);
  for (const junk of ['<html>', 'waf.tencent.com']) {
    assert.equal((await get(() => new Response(junk + qqLine('sh600100')))).stocks.length, 0);
  }
});

test('新浪逆序、过期、重复、空表、腾讯全失败均返回 502，板块下钻不串用新浪', async () => {
  for (const rows of [sinaRows(2).reverse(), [{ ...sinaRows(1)[0], ticktime: '10:01:00' }], [{ ...sinaRows(1)[0], date: '2026-01-01' }],
    [...sinaRows(1), ...sinaRows(1)], [], sinaRows(1)]) {
    let attempts = 0;
    const engine = service({ fetchImpl: async url => {
      if (!url.includes('vip.stock')) return failed();
      attempts++;
      return Response.json(rows);
    } });
    await assert.rejects(engine.run('uptrend', {}), { status: 502, code: 'data_unavailable' });
    await assert.rejects(engine.run('sector-stocks', { code: 'BK1234' }), { status: 502 });
    assert.equal(attempts, 1);
  }
});

test('新浪名单仅用时间排除明显滞后，午休与盘前不按自然分钟误杀', async () => {
  for (const [day, hm, stamp] of [[date, '12:00', '11:29:00'], ['2026-12-14', '09:10', '15:00:00']]) {
    const now = at(day, hm);
    const sample = await screenerSources(async url => url.includes('vip.stock')
      ? Response.json([{ ...sinaRows(1)[0], ticktime: stamp }])
      : html(qqLine('sh600100', { 30: hm === '12:00' ? '20261211113000' : '20261211150000' })),
    AbortSignal.timeout(5000), { now, holidays: [], requiredDate: latestCompletedTradingDate(now, []) }).sinaSample();
    assert.equal(sample.tencentValidCount, 1);
  }
});

test('候选超时给备源留下时间，最后一批中断仍可用已取得的报价完成双源日 K 核验', async t => {
  const primary = new AbortController(), candidates = new AbortController();
  const deadline = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 3500 ? primary.signal : ms === 6000 ? candidates.signal : deadline(ms));
  let em = 0, chunk = 0, other = 0;
  const fallback = fallbackFetch(90, (keys, opts) => {
    if (++chunk === 3) {
      candidates.abort();
      opts.signal.throwIfAborted();
    }
    return html(keys.map(key => qqLine(key)).join(''));
  });
  const engine = service({ fetchImpl: async (url, opts) => {
    if (url.includes('eastmoney')) {
      if (++em === 5) primary.abort();
      return new Promise((_, reject) => {
        opts.signal.throwIfAborted();
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
      });
    }
    if (url.includes('getRank')) other++;
    opts.signal.throwIfAborted();
    return fallback(url, opts);
  } });
  const result = await engine.run('uptrend', { limit: 5 });
  assert.deepEqual([em, chunk, other, result.tencentValidCount], [5, 3, 0, 80]);
  assert.equal(result.stats.verified, 5);
  assert.equal(result.partialBudgetExceeded, false);
  await assert.rejects(engine.run('uptrend', { force: true }), { code: 'data_unavailable' });
});

test('行情有效期按交易分钟与交易阶段截断，旧页不续期，整页过时报缺页', async () => {
  for (const [start, observed, seconds] of [
    ['10:05', '10:00', 10], ['12:20', '11:29', 30], ['14:56', '14:56', 10],
    ['14:59', '14:59', 10], ['15:04', '15:00', 10]
  ]) {
    let clock = at(date, start) + 50000, calls = 0;
    const engine = service({ now: () => clock, fetchImpl: async url => {
      calls++;
      const flow = new URL(url).searchParams.get('fid') === 'f62';
      return Response.json({ data: { diff: [{ f12: 'BK1234', f14: '测试行业', f3: 2, f124:
        (flow ? at(date, '08:00') : at(date, observed)) / 1000 + 2 }] } });
    } });
    const result = await engine.run('sectors', {});
    assert.equal(Date.parse(result.validUntil), clock + seconds * 1000, start);
    assert.deepEqual(result.missingRankLists, ['flow_page1']);
    clock += seconds * 1000 - 1;
    assert.equal(await engine.run('sectors', {}), result);
    if (start === '10:05') {
      clock++;
      await assert.rejects(engine.run('sectors', {}), { code: 'data_unavailable' });
      assert.equal(calls, 5);
    }
  }
});

test('同花顺探针按批核对乱序、漏码及跨市场成分，鉴权或限流后停止，不泄漏密钥', async () => {
  const key = 'never-log-test-key', log = [], requests = [];
  let concurrent = 0;
  const fetchImpl = async (url, opts) => {
    requests.push({ url, opts });
    assert.equal(++concurrent, 1);
    await tick();
    concurrent--;
    let item;
    if (url.pathname.includes('catalog')) {
      const start = url.searchParams.get('tag') === 'industry' ? 800000 : 810000;
      item = Array.from({ length: 60 }, (_, i) => ({ thscode: start + i + '.TI', name: key }));
    } else if (url.pathname.includes('snapshot')) {
      item = url.searchParams.get('thscodes').split(',').reverse().map(thscode => ({ thscode }));
      if (item.length === 50) item.pop();
    } else {
      item = Array.from({ length: 101 }, (_, i) => ({ thscode: i ? 600100 + i + '.SH' : '920001.BJ' }));
    }
    return Response.json({ code: 0, data: { item, timestamp: now } });
  };
  assert.equal(await probeScreener({ apiKey: key, fetchImpl, log: line => log.push(line) }), false);
  assert.equal(requests.length, 11);
  assert.ok(requests.every(({ url, opts }) => url.origin === 'https://fuyao.aicubes.cn' && opts.redirect === 'error' &&
    opts.headers['X-api-key'] === key && !url.href.includes(key)));
  assert.ok(!log.join('').includes(key));
  const summaries = log.map(line => JSON.parse(line));
  assert.deepEqual(summaries.filter(x => x.requested).map(x => x.requested.length), [1, 20, 50, 100, 20, 20]);
  assert.equal(summaries[4].missing.length, 1);
  assert.equal(summaries[4].reordered, true);
  assert.equal(summaries[8].other, 1);
  assert.equal(summaries.at(-1).largeSampleOver100, true);
  for (const code of [2001, 4001]) {
    let calls = 0;
    assert.equal(await probeScreener({ apiKey: key, fetchImpl: async () => {
      calls++;
      return Response.json({ code, message: key });
    }, log: line => assert.ok(!line.includes(key)) }), false);
    assert.equal(calls, 1);
  }
});
