import assert from 'node:assert/strict';
import { publishTestHistory, testHistoryLevels, testSignalLevels } from '../test-support/publishedHistory.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareAllStrategies } from '../src/backtester.js';
import { computeTechnicalSnapshot } from '../src/indicators.js';
import { sessionVwap } from '../src/intradayBacktester.js';
import { normalizeSymbol, normalizeTradableSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { EXCHANGE_PRICE_LIMITS } from '../src/market/exchangeRules.js';
import { prepareDailyReplay } from '../src/market/replay.js';
import { MarketHistory, isPositionHistoryUsable, marketBasisBreaks } from '../src/market/history.js';
import { SandboxMarketCollector, parseIntradayBarRow } from '../src/marketData.js';
import { priceTick } from '../src/priceBasis.js';
import { MarketScanner } from '../src/scanner.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { builtInExchangeHolidays, getMarketSession, getShanghaiTime, tradingDateState } from '../src/tradingClock.js';

const symbol = normalizeSymbol('SH600000');
const offline = { ok: () => false, status: () => 502 };
const json = data => ({ ok: () => true, json: async () => Array.isArray(data) || data == null ? data : { code: 0, ...data } });
const day = (date, price = 10) => [date, price, price, price, price, 200];
const asBar = ([date, open, close, high, low, volume]) => ({ date, open, close, high, low, volume });
const tencent = (raw, qfq = raw) => json({ data: { sh600000: { day: raw, qfqday: qfq } } });
const minuteClose = (url, row) => url.includes('mkline')
  ? json({ data: { sh600000: { m30: [[row[0].replaceAll('-', '') + '1500', row[2], row[2], row[2], row[2], 100]] } } }) : offline;

test('行情网关随包交易规则与 Node 使用的规则一致', async () => {
  const path = new URL('../services/market-gateway/app/market_rules.json', import.meta.url);
  const rules = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(rules.holidays, builtInExchangeHolidays());
  assert.deepEqual(rules.limits, EXCHANGE_PRICE_LIMITS);
  for (const kind of ['stock', 'etf', 'index']) assert.equal(rules.ticks[kind], priceTick(kind));
});

function collector(store, get, now) {
  return new SandboxMarketCollector({ withResident: (_sandbox, run) => run({ context: { request: { get } } }) }, store, { now });
}

function tradingDays(count) {
  const dates = [];
  const date = new Date('2025-01-02T00:00:00Z');
  for (; dates.length < count; date.setUTCDate(date.getUTCDate() + 1)) {
    const dateStr = date.toISOString().slice(0, 10);
    if (tradingDateState(dateStr) !== 'closed') dates.push(dateStr);
  }
  return dates;
}

function record(store, item, date, action = 'strong_sell', quoteObservedAt) {
  return store.recordSignal({
    targetKey: item.secid, targetName: item.name, targetKind: item.kind, action, actionLabel: '强卖', price: 10,
    score: 15, confidence: 80, capturedAt: date + 'T14:00:00+08:00', dimensions: [], reasons: [], risks: [],
    levels: { watchId: item.id, decisionRevision: item.decisionRevision, quoteDate: date, quoteObservedAt }
  }, { forceHistory: true });
}

test('每日首次读取核对 SQLite 日线，重启后保留新版本并撤销受影响的信号收益', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-daily-'));
  const file = join(dir, 'history.sqlite');
  const [first, changed, last, checkOne, checkTwo] = tradingDays(5);
  let rows = [day(first), day(changed), day(last)];
  let checkDate = checkOne;
  let requests = 0;
  const adjustments = new Set();
  let store = new FinancialStore(file);
  const market = () => collector(store, async url => {
    if (!url.startsWith('https://web.ifzq.gtimg.cn/') || !url.includes('fqkline')) return offline;
    const params = new URL(url).searchParams.get('param').split(',');
    assert.equal(params.length, 6);
    adjustments.add(params[5]);
    requests++;
    return tencent(rows);
  }, () => Date.parse(checkDate + 'T12:00:00+08:00'));
  try {
    const item = store.saveWatchItem({ ...symbol, name: '对账测试' });
    const signal = record(store, item, first);
    store.updateSignalEvaluation(signal.id, { evalRet1d: 0, evalRet3d: 3,
      evaluationEvidence: { evalRet1d: { baseDate: first, endDate: changed }, evalRet3d: { baseDate: first, endDate: last } } });
    await market().collectDailyHistory(symbol);
    await market().collectDailyHistory(symbol);
    assert.equal(requests, 2);
    assert.deepEqual(adjustments, new Set(['', 'qfq']));

    store.close();
    store = new FinancialStore(file);
    checkDate = checkTwo;
    rows = [day(first), day(changed, 10.1), day(last), day(checkOne)];
    const updated = await market().collectDailyHistory(symbol);
    assert.equal(updated.raw[1].close, 10.1);
    assert.deepEqual(store.readMarketHistory(symbol.tencentCode).revisionDates, [changed]);
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, null);
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet3d, null);
    assert.equal(requests, 4);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('除权日停用旧日 K，核验新复权后重建窗口且只清理该股票缓存', async () => {
  const dates = tradingDays(76);
  const before = dates.at(-2), exDate = dates.at(-1);
  const original = dates.slice(0, -1).map(date => day(date));
  let clock = Date.parse(before + 'T16:00:00+08:00');
  let adjusted = original;
  let prevClose = 10;
  const store = new FinancialStore(':memory:');
  const other = normalizeSymbol('601398');
  const market = collector(store, async url => {
    if (url.includes('fqkline') && url.includes('sh600000')) return tencent(original, adjusted);
    return offline;
  }, () => clock);
  market.fetchTencentQuote = async () => {
    const { dateStr } = getShanghaiTime(clock);
    return { name: '复权测试', price: prevClose, open: prevClose, high: prevClose, low: prevClose, prevClose, volume: 200,
      quoteDate: dateStr, quoteObservedAt: dateStr === before ? Date.parse(before + 'T15:00:00+08:00') : clock };
  };
  try {
    await market.collectDailyHistory(symbol);
    const prior = store.readMarketHistory(symbol.tencentCode);
    const item = store.saveWatchItem({ ...symbol, name: '除权缓存', positionStatus: 'holding',
      positionOpenedAt: dates[1] + 'T10:00:00+08:00', costPrice: 10, holdingShares: 200 });
    const signal = record(store, item, dates[2]);
    store.updateSignalEvaluation(signal.id, { evalRet1d: 1,
      evaluationEvidence: { evalRet1d: { baseDate: dates[2], endDate: dates[3] } } });
    for (const security of [symbol, other]) {
      store.upsertIntradayBars(security.secid, 'm60', [{ ...asBar(day(before)), ts: before + ' 15:00' }]);
      market.klineCache.set(`${security.tencentCode}:m60:320`, { fetchedAt: clock, bars: [] });
    }
    clock = Date.parse(exDate + 'T10:01:00+08:00');
    prevClose = 9.99;
    const stale = await market.collectTargetBundle(item);
    assert.equal(stale.marketHistoryInvalidated, true);
    assert.equal(stale.strategyDailyKline.length, 0);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);

    // 数据源只更新了已收盘的前复权柱，盘中报价足以核验新前收。
    adjusted = original.map(row => day(row[0], prevClose));
    const fresh = await market.collectTargetBundle(item);
    assert.equal(fresh.strategyDailyKline.length, 76);
    assert.equal(fresh.strategyDailyKline.at(-2).close, prevClose);
    assert.equal(fresh.positionBasisUnverified, true);
    assert.ok(fresh.marketHistoryRevision > prior.priceRevision);
    assert.equal(store.readMarketHistory(symbol.tencentCode).raw.at(-1).close, 10);
    assert.equal(store.getLatestSnapshot(symbol.secid), null);
    assert.equal(store.latestSignalsByTarget()[symbol.secid], undefined);
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, null);
    assert.equal(store.getSignal(signal.id).action, signal.action);
    assert.deepEqual([store.watchItem(item.id).costPrice, store.watchItem(item.id).holdingShares,
      store.watchItem(item.id).peakNeedsReview], [10, 200, 1]);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60').length, 0);
    assert.equal(store.listIntradayBars(other.secid, 'm60').length, 1);
    assert.equal(market.klineCache.has(`${symbol.tencentCode}:m60:320`), false);
    assert.equal(market.klineCache.has(`${other.tencentCode}:m60:320`), true);
  } finally { store.close(); }
});

test('交易入口识别 A 股及场内 ETF 号段并拒绝指数、LOF、B 股和虚拟代码', () => {
  for (const code of ['600000', '000001', '300750', '688981', 'BJ920575']) {
    assert.equal(normalizeTradableSymbol(code).kind, 'stock');
  }
  for (const code of ['510300', '159915', '158001', '520500', '551900', '565000', '589001']) {
    assert.equal(normalizeTradableSymbol(code).kind, 'etf');
  }
  for (const code of ['SH000001', '399001', '501018', '519888', 'SZ161725', '159900', '900901', 'SZ120001', '830799']) {
    assert.throws(() => normalizeTradableSymbol(code), { status: 400 });
  }
  assert.throws(() => normalizeTradableSymbol('510300', 'stock'), { status: 400 });
});

test('除权日参考前收防止旧源回滚，并在重启后关联到迟到的收盘柱', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-reference-'));
  const file = join(root, 'test.sqlite');
  const dates = tradingDays(6);
  const exDate = dates[3], nextDate = dates[4];
  const raw = dates.map((date, i) => asBar(day(date, i < 3 ? 10 : 9.99)));
  const adjusted = dates.map(date => asBar(day(date, 9.99)));
  const at = (date, time) => Date.parse(`${date}T${time}:00+08:00`);
  let now = at(dates[2], '16:00');
  let catchup = false;
  let postRebase = false;
  let store = new FinancialStore(file);
  const source = { id: 'fixture', bars: async (_context, _symbol, { mode }) =>
    (mode === 'qfq' && postRebase ? adjusted : raw).slice(0, catchup ? 5 : 3) };
  const create = () => new MarketHistory(store, () => now, [source]);
  const quote = (quoteDate, time) => ({ quoteDate, quoteObservedAt: at(quoteDate, time), prevClose: 9.99, price: 9.99 });
  try {
    let history = create();
    await history.read({}, symbol, 3);
    now = at(exDate, '10:00');
    await assert.rejects(history.read({}, symbol, 3, { quote: quote(exDate, '10:00') }), { code: 'data_unavailable' });
    assert.equal(store.marketReferences(symbol.tencentCode, exDate)[0].confirmed, 0);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    postRebase = true;
    assert.equal((await history.read({}, symbol, 3, { quote: quote(exDate, '10:00') })).adjusted.at(-1).close, 9.99);
    assert.equal(store.marketReferences(symbol.tencentCode, exDate)[0].confirmed, 1);
    store.upsertIntradayBars(symbol.secid, 'm60', [{ ...raw[2], ts: `${dates[2]} 15:00` }]);
    postRebase = false;
    await assert.rejects(history.read({}, symbol, 6), { code: 'data_unavailable' });
    assert.equal(store.listIntradayBars(symbol.secid, 'm60').length, 1);
    assert.equal(store.readMarketHistory(symbol.tencentCode).adjusted.at(-1).close, 9.99);
    store.close();
    store = new FinancialStore(file);
    history = create();
    now = at(nextDate, '16:00');
    postRebase = catchup = true;
    const after = await history.read({}, symbol, 4, { quote: quote(nextDate, '15:00') });
    assert.equal(after.raw.find(bar => bar.date === exDate).referencePrevClose, 9.99);
    assert.equal(marketBasisBreaks(after.raw, after.adjusted, 'stock').has(exDate), true);
    assert.equal(isPositionHistoryUsable(after, dates[0], quote(nextDate, '15:00'), 'stock'), false);
    const rawWithoutExactExDate = after.raw.map(({ referencePrevClose, ...bar }) => bar);
    assert.equal(isPositionHistoryUsable({ ...after, raw: rawWithoutExactExDate }, dates[0], quote(nextDate, '15:00'), 'stock'), false);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('已知休市日的日 K 无法发布，即使与原始行情完全一致', async () => {
  const store = new FinancialStore(':memory:');
  const rows = [asBar(day('2025-03-07')), asBar(day('2025-03-08', 19))];
  const history = new MarketHistory(store, () => Date.parse('2025-03-09T16:00:00+08:00'),
    [{ id: 'fixture', bars: async () => rows }]);
  try {
    await assert.rejects(history.read({}, symbol, 2), { code: 'data_unavailable' });
    assert.equal(store.readMarketHistory(symbol.tencentCode), null);
  } finally { store.close(); }
});

test('未核验的历史盘口不会在次日进入日 K 或制造除权断点', async () => {
  const store = new FinancialStore(':memory:');
  const [first, earlier, bad, next] = tradingDays(4);
  const at = date => Date.parse(`${date}T10:00:00+08:00`);
  let now = at(earlier);
  let rows = [first];
  const history = new MarketHistory(store, () => now,
    [{ id: 'fixture', bars: async () => rows.map(date => asBar(day(date))) }]);
  const quote = (date, prevClose) => ({ quoteDate: date, quoteObservedAt: at(date), price: 10, prevClose });
  try {
    await history.read({}, symbol, 1, { quote: quote(earlier, 10), requireCurrent: true });
    rows.push(earlier);
    now = at(bad);
    await assert.rejects(history.read({}, symbol, 2, { quote: quote(bad, 9.2), requireCurrent: true }), { code: 'data_unavailable' });
    assert.equal(store.marketReferences(symbol.tencentCode, bad)[0].confirmed, 0);
    rows.push(bad);
    now = Date.parse(`${bad}T16:00:00+08:00`);
    const recovered = await history.read({}, symbol, 3, { requireCurrent: true });
    assert.equal(recovered.valid, true);
    assert.equal(recovered.raw.at(-1).date, bad);
    assert.equal(recovered.raw.at(-1).referencePrevClose, undefined);
    assert.equal(store.marketReferences(symbol.tencentCode, bad)[0].confirmed, 0);
    now = at(next);
    const revised = await history.read({}, symbol, 3, { quote: quote(next, 10), requireCurrent: true });
    assert.equal(revised.raw.at(-1).referencePrevClose, undefined);
    assert.equal(revised.raw.at(-2).referencePrevClose, 10);
    assert.deepEqual([...marketBasisBreaks(revised.raw, revised.adjusted, symbol.kind)], []);
  } finally { store.close(); }
});

test('日 K 不把零成交写成锚点，也不接受仅由异常复权差异解释的越界柱', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [first, second, last, stopped] = tradingDays(4);
  let now = Date.parse(`${stopped}T10:00:00+08:00`);
  let raw = [asBar(day(first)), asBar(day(second)), asBar(day(last))];
  const adjusted = raw.slice();
  const history = new MarketHistory(store, () => now, [{
    id: 'fixture', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? raw : adjusted
  }]);
  await history.read({}, symbol, 3, { quote: { price: 10, prevClose: 10, quoteDate: stopped, quoteObservedAt: now, volume: 0 } });
  assert.deepEqual(store.marketReferences(symbol.tencentCode, stopped), []);
  now = Date.parse(`${stopped}T15:10:00+08:00`);
  assert.equal((await history.read({}, symbol, 3)).raw.at(-1).date, last);
  raw = raw.with(1, { ...raw[1], high: 30 });
  await assert.rejects(history.read({}, symbol, 3, { force: true }), { code: 'data_unavailable' });
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  assert.equal(store.readMarketHistory(symbol.tencentCode).raw[1].high, 10);
});

test('需要单独确认历史更正的来源不能给当日前收冲突计票', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [first, changed, last, current] = tradingDays(4);
  const now = Date.parse(`${current}T10:00:00+08:00`);
  const raw = [first, changed, last].map(date => asBar(day(date)));
  const adjusted = raw.with(-1, asBar(day(last, 10.4)));
  let conflicting = true;
  store.saveMarketReference(symbol.tencentCode, changed, { referencePrevClose: 10, closePrice: 10 }, true);
  store.saveMarketReference(symbol.tencentCode, current, { referencePrevClose: 10 }, true);
  const history = new MarketHistory(store, () => now, [
    { id: 'one', bars: async (_context, _symbol, { mode }) => mode === 'qfq' ? adjusted : raw },
    { id: 'two', bars: async (_context, _symbol, { mode }) => {
      if (mode === 'qfq') return adjusted;
      return conflicting ? raw.with(1, asBar(day(changed, 10.1))) : raw;
    } }
  ]);
  const quote = { quoteDate: current, quoteObservedAt: now, price: 10.4, prevClose: 10.4, volume: 100 };
  await assert.rejects(history.read({}, symbol, 3, { quote }), /等待独立行情源确认/);
  assert.equal(store.marketReferences(symbol.tencentCode, current)[0].referencePrevClose, 10);
  conflicting = false;
  const verified = await history.read({}, symbol, 3, { quote });
  assert.equal(verified.valid, true);
  assert.equal(store.marketReferences(symbol.tencentCode, current)[0].referencePrevClose, 10.4);
});

test('窗口额外首柱的修订不影响窗口内更正的双源确认', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [outside, changed, middle, last, today] = tradingDays(5);
  const now = Date.parse(`${today}T16:00:00+08:00`);
  const raw = [asBar(day(outside, 10.1)), asBar(day(changed, 10.1)), asBar(day(middle)), asBar(day(last))];
  store.saveMarketReference(symbol.tencentCode, outside, { referencePrevClose: 10, closePrice: 10 }, true);
  store.saveMarketReference(symbol.tencentCode, changed, { referencePrevClose: 10, closePrice: 10 }, true);
  const history = new MarketHistory(store, () => now, [
    { id: 'one', bars: async () => raw },
    { id: 'two', bars: async () => raw.slice(1) }
  ]);
  const result = await history.read({}, symbol, 3);
  assert.equal(result.raw[0].date, changed);
  const [oldReference, correctedReference] = store.marketReferences(symbol.tencentCode);
  assert.equal(oldReference.closePrice, 10);
  assert.equal(correctedReference.closePrice, 10.1);
});

test('当日前收冲突时，只接受两家同源配对共同提交的同一组历史更正', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [first, changed, last, current] = tradingDays(4);
  const now = Date.parse(`${current}T10:00:00+08:00`);
  store.saveMarketReference(symbol.tencentCode, changed, { referencePrevClose: 10, closePrice: 10 }, true);
  store.saveMarketReference(symbol.tencentCode, current, { referencePrevClose: 10 }, true);
  let secondCorrection = 10.2;
  const provider = (id, correction) => ({ id, bars: async () => [asBar(day(first)), asBar(day(changed, correction())), asBar(day(last, 10.4))] });
  const history = new MarketHistory(store, () => now, [provider('one', () => 10.1), provider('two', () => secondCorrection)]);
  const quote = { quoteDate: current, quoteObservedAt: now, price: 10.4, prevClose: 10.4, volume: 100 };
  await assert.rejects(history.read({}, symbol, 3, { quote }), /等待独立行情源确认/);
  secondCorrection = 10.1;
  assert.equal((await history.read({}, symbol, 3, { quote })).valid, true);
  assert.deepEqual(store.marketReferences(symbol.tencentCode).map(({ date, closePrice, referencePrevClose }) =>
    [date, closePrice, referencePrevClose]), [[changed, 10.1, 10], [current, null, 10.4]]);
});

test('历史除权越界柱由明确的除权日期和两家供应商的同口径前收共同核验', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [before, exDate, later] = tradingDays(3);
  const now = Date.parse(`${later}T16:00:00+08:00`);
  const raw = [asBar(day(before, 10)), asBar(day(exDate, 7.5)), asBar(day(later, 7.5))];
  const adjusted = raw.with(0, asBar(day(before, 7.5)));
  let marked = false;
  let secondReference = 7.4;
  const history = new MarketHistory(store, () => now, [
    { id: 'one', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? raw
      : marked ? adjusted.with(1, { ...adjusted[1], exRightPreviousDate: before }) : adjusted },
    { id: 'two', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? raw
      : adjusted.with(0, asBar(day(before, secondReference))) }
  ]);
  await assert.rejects(history.read({}, symbol, 3), { message: new RegExp(exDate) });
  marked = true;
  await assert.rejects(history.read({}, symbol, 3), { message: new RegExp(exDate) });
  secondReference = 7.5;
  assert.equal((await history.read({}, symbol, 3)).raw[1].referencePrevClose, 7.5);
  assert.equal(store.marketReferences(symbol.tencentCode, exDate)[0].confirmed, 1);
});

test('备用源补齐历史除权证据时重新核验主源，并同时确认前收冲突和历史更正', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [before, exDate, corrected, last, today] = tradingDays(5);
  const now = Date.parse(`${today}T10:00:00+08:00`);
  const raw = [asBar(day(before, 20)), asBar(day(exDate)), asBar(day(corrected, 10.1)), asBar(day(last, 10.4))];
  const qfq = raw.with(0, asBar(day(before))).with(1, { ...raw[1], exRightPreviousDate: before });
  store.saveMarketReference(symbol.tencentCode, corrected, { referencePrevClose: 10, closePrice: 10 }, true);
  store.saveMarketReference(symbol.tencentCode, today, { referencePrevClose: 10 }, true);
  const history = new MarketHistory(store, () => now, [
    { id: 'primary', bars: async (_, __, { mode }) => mode === 'raw' ? raw : qfq },
    { id: 'backup', bars: async (_, __, { mode }) => mode === 'raw' ? raw : raw.with(0, qfq[0]) }
  ]);
  const quote = { quoteDate: today, quoteObservedAt: now, price: 10.4, prevClose: 10.4, volume: 100 };
  const snapshot = await history.read({}, symbol, 4, { quote, requireCurrent: true });
  assert.equal(snapshot.raw.length, 4);
  assert.equal(snapshot.raw[1].referencePrevClose, 10);
  assert.equal(store.marketReferences(symbol.tencentCode, corrected)[0].closePrice, 10.1);
  assert.equal(store.marketReferences(symbol.tencentCode, today)[0].referencePrevClose, 10.4);
});

test('多次除权后缺少旧原始前收时，仅保留双源证实断点后的日 K', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [before, olderExDate, newerExDate, last] = tradingDays(4);
  const raw = [asBar(day(before, 20)), asBar(day(olderExDate)), asBar(day(newerExDate, 9.6)), asBar(day(last, 9.7))];
  const qfq = raw.with(0, asBar(day(before, 9.6))).with(1, { ...asBar(day(olderExDate, 9.6)), exRightPreviousDate: before });
  const now = Date.parse(`${last}T16:00:00+08:00`);
  let independent = false;
  const lookedUp = [];
  const history = new MarketHistory(store, () => now, [
    { id: 'primary', bars: async (_, __, { mode }) => mode === 'raw' ? raw : qfq },
    { id: 'backup', supportsHistoricalThrough: true, bars: async (_, __, { mode, through }) => {
      if (!independent || through !== olderExDate) return [];
      lookedUp.push(mode);
      return mode === 'raw' ? raw.slice(0, 2) : qfq.with(1, asBar(day(olderExDate, 9.6))).slice(0, 2);
    } }
  ]);
  await assert.rejects(history.read({}, symbol, 4), { message: new RegExp(olderExDate) });
  independent = true;
  const result = await history.read({}, symbol, 4, { requireCurrent: true });
  assert.deepEqual(lookedUp, ['raw', 'qfq']);
  assert.equal(result.historicalExcludedThrough, olderExDate);
  assert.deepEqual(result.raw.map(bar => bar.date), [newerExDate, last]);
  assert.deepEqual(store.marketReferences(symbol.tencentCode), []);
});

test('在交易日历删除日期与重新发布上证日 K 时，个股旧评分重新排队', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [first, removed, last, next] = tradingDays(4);
  const benchmark = normalizeSymbol('SH000001');
  let now = Date.parse(`${last}T15:10:00+08:00`);
  let rows = [first, removed, last];
  const history = new MarketHistory(store, () => now, [{
    id: 'fixture', bars: async () => rows.map(date => asBar(day(date)))
  }]);
  await history.read({}, benchmark, 3);
  const item = store.saveWatchItem({ ...symbol, name: '休市日期复验' });
  const signal = record(store, item, first);
  store.updateSignalEvaluation(signal.id, { evalRet1d: 12, evalRet3d: 14, evalRet5d: 15,
    evaluationEvidence: { evalRet1d: { baseDate: first, endDate: removed },
      evalRet3d: { baseDate: first, endDate: last }, evalRet5d: { baseDate: first, endDate: last } } });
  assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, 12);
  store.saveSettings({ holidays: removed });
  rows = [first, last, next];
  now = Date.parse(`${next}T15:10:00+08:00`);
  await history.read({}, benchmark, 3);
  const updated = store.getSignalForEvaluation(signal.id);
  assert.deepEqual([updated.evalRet1d, updated.evalRet3d, updated.evalRet5d], [null, null, null]);
  assert.ok(store.listSignalsForEvaluation().some(row => row.id === signal.id));
});

test('除权后的前复权回写迟到时，按真实断点清理该股票分钟归档', async () => {
  const store = new FinancialStore(':memory:');
  const dates = tradingDays(4);
  const exDate = dates[2];
  const raw = dates.map((date, i) => asBar(day(date, i < 2 ? 10 : 9.5)));
  const adjusted = dates.map(date => asBar(day(date, 9.5)));
  let after = false;
  const history = new MarketHistory(store, () => Date.parse(`${dates[after ? 3 : 2]}T16:00:00+08:00`),
    [{ id: 'fixture', bars: async (_context, _sym, { mode }) => after ? (mode === 'qfq' ? adjusted : raw) : raw.slice(0, 3) }]);
  try {
    await history.read({}, symbol, 3, { requireCurrent: true });
    const minute = { ...raw[1], ts: `${dates[1]} 15:00` };
    const anotherSymbol = '1.601398';
    store.upsertIntradayBars(symbol.secid, 'm60', [minute]);
    store.upsertIntradayBars(anotherSymbol, 'm60', [minute]);
    after = true;
    const next = await history.read({}, symbol, 4, { requireCurrent: true });
    assert.equal(next.lastStockRebaseDate, exDate);
    assert.deepEqual(store.listIntradayBars(symbol.secid, 'm60'), []);
    assert.equal(store.listIntradayBars(anotherSymbol, 'm60').length, 1);
  } finally { store.close(); }
});

test('回测缺少预期最新收盘日时暂停，数据补齐后恢复', async () => {
  const [before, today] = tradingDays(2);
  const store = new FinancialStore(':memory:');
  let rows = [day(before)];
  const market = collector(store, async url => url.includes('fqkline') ? tencent(rows) : offline,
    () => Date.parse(`${today}T16:00:00+08:00`));
  market.fetchQuoteWithFallback = async () => ({ name: '回测标的' });
  try {
    await market.collectDailyHistory(symbol);
    await assert.rejects(market.collectBacktestHistory(symbol), { code: 'data_unavailable' });
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    rows.push(day(today));
    const fresh = await market.collectBacktestHistory(symbol);
    assert.equal(fresh.rawBars.at(-1).date, today);
    assert.ok(fresh.historyVersion);
  } finally { store.close(); }
});

test('手动重建拒绝缩短或现价口径不符，次日失败停用旧版本并可重试', async () => {
  const days = tradingDays(82);
  const dates = days.slice(0, 80);
  const raw = dates.map(date => day(date));
  let mode = 'healthy';
  let checkDate = days[80];
  const store = new FinancialStore(':memory:');
  const market = collector(store, async url => {
    if (!url.includes('fqkline')) return offline;
    if (mode === 'short') return tencent(raw.slice(-1));
    if (mode === 'wrong-basis') return tencent(raw, raw.map(row => day(row[0], 7)));
    return tencent(raw);
  }, () => Date.parse(checkDate + 'T12:00:00+08:00'));
  try {
    await market.collectDailyHistory(symbol, 360);
    mode = 'short';
    await assert.rejects(market.rebuildTargetKlines(symbol, { periods: [] }), { status: 502 });
    assert.equal(store.readMarketHistory(symbol.tencentCode).raw.length, 80);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
    mode = 'wrong-basis';
    checkDate = days[81];
    await assert.rejects(market.collectDailyHistory(symbol, 360), { status: 502 });
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    mode = 'healthy';
    assert.equal((await market.collectDailyHistory(symbol, 360)).raw.length, 80);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  } finally { store.close(); }
});

test('首次日线主源只返回一根时选择覆盖完整的备用源', async () => {
  const dates = tradingDays(125);
  const raw = dates.slice(0, 120).map(date => day(date));
  const store = new FinancialStore(':memory:');
  const market = collector(store, async url => {
    if (!url.includes('fqkline')) return offline;
    return tencent(url.includes('web.ifzq') ? raw.slice(-1) : raw);
  }, () => Date.parse(dates[124] + 'T16:00:00+08:00'));
  try {
    assert.equal((await market.collectDailyHistory(symbol, 120)).raw.length, 120);
  } finally { store.close(); }
});

test('同一交易日的陈旧报价触发备用源，仍过期时仅作展示', async () => {
  const [before, date] = tradingDays(2);
  const ts = time => Date.parse(date + 'T' + time + ':00+08:00');
  const quote = (price, time) => ({ name: '备用行情测试', price, quoteDate: date, quoteObservedAt: ts(time), open: 10, prevClose: 10, high: 10, low: 9 });
  let alternate = quote(10, '14:00');
  const store = new FinancialStore(':memory:');
  const market = collector(store, async url => {
    if (url.includes('fqkline')) return tencent([day(before)]);
    if (url.includes('mkline')) return json({ data: { sh600000: { m30: [
      [before.replaceAll('-', '') + '1500', 10, 10, 10, 10, 200]
    ] } } });
    return offline;
  }, () => ts('14:00'));
  try {
    market.fetchTencentQuote = async () => quote(9.2, '09:35');
    market.fetchEastmoneyQuote = async () => alternate;
    market.fetchTrends = async () => quote(7, '09:35');
    const current = await market.collectTargetBundle(symbol);
    assert.equal(current.quote.price, 10);
    assert.equal(current.trends, null);
    assert.deepEqual(current.min30Kline, []);
    alternate = quote(9.5, '10:00');
    const stale = await market.collectTargetBundle(symbol);
    assert.equal(stale.quote.price, 9.5);
    assert.equal(stale.quoteUnverified, true);
    const previousSignal = { price: 10, levels: { quoteDate: date, quoteObservedAt: ts('14:00') } };
    assert.equal(store.acceptsSignalQuote(previousSignal, ts('14:04')), true);
    assert.equal(store.acceptsSignalQuote(previousSignal, ts('14:06')), false);
  } finally { store.close(); }
});

test('腾讯不复权坏行时使用新浪配对，第三方原始线不能冒充前复权', async () => {
  const dates = tradingDays(3);
  const rows = dates.slice(0, 2).map(date => day(date));
  let hasQfq = true;
  const store = new FinancialStore(':memory:');
  try {
    const market = collector(store, async url => {
      if (url.includes('fqkline')) return tencent([rows[0], ['2025-02-30', 10, 10, 10, 10, 200]], hasQfq ? rows : []);
      if (url.includes('getKLineData')) return json(rows.map(([date]) => ({ day: date, open: 10, close: 10, high: 10, low: 10, volume: 20_000 })));
      return offline;
    }, () => Date.parse(dates[2] + 'T12:00:00+08:00'));
    const result = await market.collectDailyHistory(symbol, 60);
    assert.deepEqual(result.raw, rows.map(asBar));
    assert.deepEqual(store.readMarketHistory(symbol.tencentCode).sources, ['sina', 'tencent']);
    hasQfq = false;
    await assert.rejects(market.rebuildTargetKlines(symbol, { periods: [] }), { status: 502 });
  } finally { store.close(); }
});

test('日线日历缺行和价格口径断点均隔离回测，旧版本窗口无法绕过预热', () => {
  const dates = tradingDays(170);
  const series = dates.map((date, i) => asBar(day(date, i < 85 ? 10 : 5)));
  const adjusted = dates.map(date => asBar(day(date, 5)));
  const raw = series.filter((_, i) => i !== 15);
  const replay = prepareDailyReplay({ rawBars: raw, adjustedBars: adjusted, marketDailyBars: series, kind: 'stock',
    snapshots: [{ observedAt: 0, bars: adjusted }] });
  assert.equal(replay.days.get(dates[16]).dateGap, true);
  assert.equal(replay.windowAt(raw.findIndex(bar => bar.date === dates[16])).length, 1);
  assert.equal(replay.basisBreaks.has(dates[85]), true);
  const result = compareAllStrategies({ bars: adjusted, rawBars: raw, historyEvidence: { marketDailyBars: series }, symbol });
  assert.equal(result.historyCoverage.selectedBars, 85);
  assert.ok(result.results.every(strategy => strategy.benchmarkReturnPct === 0 && strategy.startDate === dates[145]));
});

test('交易所日历区分法定休市和数据缺行', () => {
  const bars = ['2025-09-30', '2025-10-09', '2025-10-13'].map(date => asBar(day(date)));
  const replay = prepareDailyReplay({ rawBars: bars, adjustedBars: bars, marketDailyBars: bars, kind: 'stock' });
  assert.equal(getMarketSession(Date.parse('2025-10-08T10:00:00+08:00')).phase, 'holiday');
  assert.equal(replay.days.get('2025-10-09').dateGap, false);
  assert.equal(replay.days.get('2025-10-13').dateGap, true);
});

test('窄幅历史不能证明仿射映射连续时在第一次口径变化处切段', () => {
  const dates = tradingDays(150);
  const raw = dates.map((date, i) => asBar(day(date, i < 80 ? 10 : i < 145 ? 9 : 7.5)));
  const adjusted = dates.map((date, i) => asBar(day(date, i < 80 ? 8 : 7.5)));
  const replay = prepareDailyReplay({ rawBars: raw, adjustedBars: adjusted, marketDailyBars: raw, kind: 'stock' });
  assert.equal(replay.basisBreaks.has(dates[80]), true);
  assert.equal(compareAllStrategies({ bars: adjusted, rawBars: raw, symbol }).results[0].benchmarkReturnPct, 0);
  const [prior, current] = raw;
  const withReference = [prior, { ...current, referencePrevClose: 9.99 }];
  assert.equal(prepareDailyReplay({ rawBars: withReference, adjustedBars: raw.slice(0, 2), kind: 'stock' })
    .basisBreaks.has(current.date), true);
});

test('同一份上游复权窗口不会换算持仓成本，明确重置基准后才恢复风控', async () => {
  const [before, date] = tradingDays(2);
  const store = new FinancialStore(':memory:');
  const quote = {
    quoteDate: date, quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'),
    price: 5, open: 5, high: 5, low: 5, prevClose: 5, name: '持仓测试'
  };
  const raw = [day(before), day(date, 5)];
  const adjusted = [day(before, 5), day(date, 5)];
  try {
    const market = collector(store, async url => url.includes('fqkline') ? tencent(raw, adjusted) : minuteClose(url, raw.at(-1)),
      () => Date.parse(date + 'T16:00:00+08:00'));
    market.fetchTencentQuote = async () => quote;
    const scanner = new MarketScanner(store, {}, market, { enabledChannels: () => [] });
    const item = store.saveWatchItem({ ...symbol, name: '持仓测试', positionStatus: 'holding',
      positionOpenedAt: before + 'T10:00:00+08:00', costPrice: 10, holdingShares: 100 });
    const paused = await scanner.scanSingleTarget(item.id);
    assert.equal(paused.action, 'hold');
    assert.match(paused.risks.join(' '), /历史价格口径不连续/);
    assert.equal(store.watchItem(item.id).costPrice, 10);
    assert.equal(store.watchItem(item.id).holdingShares, 100);

    store.updateWatchPosition(item.id, { positionStatus: 'holding', positionOpenedAt: date + 'T14:00:00+08:00',
      costPrice: 5, holdingShares: 200 });
    const confirmed = await scanner.scanSingleTarget(item.id);
    assert.doesNotMatch(confirmed.risks.join(' '), /历史价格口径不连续/);
    assert.equal(confirmed.levels.peakPrice, 5);
    assert.equal(store.watchItem(item.id).peakPrice, 5);
  } finally { store.close(); }
});

test('持仓期间的最高价更正后以原始日线重建峰值', async () => {
  const dates = tradingDays(5);
  let date = dates[3];
  let rows = dates.slice(0, 4).map(point => day(point));
  rows[2][3] = 11;
  const now = () => Date.parse(date + 'T16:00:00+08:00');
  const store = new FinancialStore(':memory:');
  const market = collector(store, async url => url.includes('fqkline') ? tencent(rows) : minuteClose(url, rows.at(-1)), now);
  try {
    market.fetchTencentQuote = async () => ({ name: '峰值复验', quoteDate: date, quoteObservedAt: now(), price: 10, open: 10, prevClose: 10, high: 10, low: 10 });
    const scanner = new MarketScanner(store, {}, market, { enabledChannels: () => [] });
    const item = store.saveWatchItem({ ...symbol, name: '峰值复验', costPrice: 10,
      positionOpenedAt: dates[0] + 'T10:00:00+08:00', positionStatus: 'holding' });
    assert.match((await scanner.scanSingleTarget(item.id)).levels.positionAdvice, /移动追踪止盈/);
    date = dates[4];
    rows = dates.map(point => day(point));
    const corrected = await scanner.scanSingleTarget(item.id);
    assert.equal(store.watchItem(item.id).peakPrice, 10);
    assert.doesNotMatch(corrected.levels.positionAdvice, /移动追踪止盈/);
  } finally { store.close(); }
});

test('日高修订重建自动峰值时保留用户登记的峰值', t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [entry, revised] = tradingDays(2);
  const item = store.saveWatchItem({ ...symbol, name: '手工峰值', positionStatus: 'holding',
    positionOpenedAt: entry, costPrice: 100, peakPrice: 120 });
  store.updateWatchPeakPrice(item.id, 125);
  const bars = [asBar(day(entry, 100)), asBar(day(revised, 105))];
  store.publishMarketHistory(symbol, { kind: symbol.kind, raw: bars, adjusted: bars, priceRevision: 1,
    revisionDates: [revised], calendarRevisionDates: [], highRevisionDates: [revised] });
  const pending = store.watchItem(item.id);
  assert.equal(pending.peakNeedsReview, 1);
  const restored = store.restoreWatchPeakPrice(pending, { entryDayHigh: 100, highAfterEntry: 105 });
  assert.equal(restored.peakPrice, 120);
  assert.equal(restored.peakNeedsReview, 0);
});

test('持仓 API 拒绝无效卖出日期并在基准重置时清除旧价位', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-position-'));
  const quoteTime = Date.parse('2025-03-03T15:00:00+08:00');
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: (_sandbox, store) => ({
    now: () => quoteTime + 10 * 60_000,
    lookupSymbol: async () => ({ name: '持仓基准复验', price: 10, quoteDate: '2025-03-03', quoteObservedAt: quoteTime }),
    collectTargetBundle: async watchItem => {
      return { watchItem, capturedAt: new Date(quoteTime).toISOString(), dailyKline: [], dailyKlineAligned: true,
        ...testHistoryLevels(store, watchItem.tencentCode, quoteTime + 10 * 60_000),
        quote: { price: 5, quoteDate: getShanghaiTime(quoteTime).dateStr, quoteObservedAt: quoteTime } };
    }
  }) });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = async (path, body) => {
      const response = await fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await post('/api/session', { token })).data.session;
    const input = { code: symbol.code, name: '持仓基准复验', costPrice: 10, stopLossPrice: 9, targetSellPrice: 12, targetBuyPrice: 8 };
    assert.equal((await post('/api/watchlist/save', { ...input, positionStatus: 'sold_watch', lastSellAt: 'bad-date' })).status, 400);
    const { data: item } = await post('/api/watchlist/save', { ...input, positionStatus: 'holding' });
    assert.equal((await post('/api/watchlist/save', { ...input, id: item.id, decisionRevision: item.decisionRevision, code: '601398' })).status, 400);
    const { data: reset } = await post('/api/watchlist/position', { id: item.id, decisionRevision: item.decisionRevision,
      positionStatus: 'holding', costPrice: 5, confirmCurrentBasis: true });
    assert.equal(reset.positionOpenedAt, item.positionOpenedAt);
    assert.ok(reset.positionBasisAt >= item.positionOpenedAt);
    assert.deepEqual([reset.stopLossPrice, reset.targetBuyPrice, reset.targetSellPrice], [null, null, null]);
    const scan = await post('/api/scan/target', { id: item.id });
    assert.equal(scan.status, 200);
    assert.equal(scan.data.action, 'hold');
    assert.equal(scan.data.levels.positionQuotePending, true);

    const { data: priced } = await post('/api/watchlist/save', { ...input, id: item.id, decisionRevision: reset.decisionRevision,
      positionStatus: 'sold_watch', lastSellPrice: 10 });
    assert.equal(priced.stopLossPrice, 9);
    const { status, data: sold } = await post('/api/watchlist/position', {
      id: item.id, decisionRevision: priced.decisionRevision, positionStatus: 'sold_watch', lastSellPrice: 5, confirmCurrentBasis: true
    });
    assert.equal(status, 200);
    assert.equal(sold.lastSellPrice, 5);
    assert.ok(sold.lastSellAt >= priced.lastSellAt);
    assert.deepEqual([sold.stopLossPrice, sold.targetBuyPrice, sold.targetSellPrice], [null, null, null]);

    const stock = app.store.saveWatchItem({ ...normalizeSymbol('SH600016'), name: '首笔建仓验证' });
    const opening = { id: stock.id, decisionRevision: stock.decisionRevision, costPrice: 10 };
    assert.equal((await post('/api/watchlist/open-position', { ...opening, holdingShares: 0 })).status, 400);
    const position = await post('/api/watchlist/open-position', { ...opening, holdingShares: 300 });
    assert.equal(position.status, 200);
    assert.equal(position.data.hasOpenedPosition, 1);
    assert.equal(position.data.holdingShares, 300);
    assert.equal((await post('/api/watchlist/open-position', { ...opening, holdingShares: 500 })).data.code, 'watch_revision_changed');
    const empty = await post('/api/watchlist/position', { id: stock.id, decisionRevision: position.data.decisionRevision, positionStatus: 'flat' });
    assert.equal(empty.data.hasOpenedPosition, 1);
    assert.equal((await post('/api/watchlist/open-position', {
      ...opening, decisionRevision: empty.data.decisionRevision, holdingShares: 100
    })).data.code, 'initial_position_unavailable');
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('日线缺量不产生量比，成交量更正会停用旧的信号行情版本', async () => {
  const dates = tradingDays(8);
  let rows = dates.slice(0, 7).map(date => day(date));
  const store = new FinancialStore(':memory:');
  const now = Date.parse(dates[6] + 'T16:00:00+08:00');
  const market = collector(store, async url => url.includes('fqkline') ? tencent(rows) : offline, () => now);
  try {
    await market.collectDailyHistory(symbol, 7);
    const previous = store.readMarketHistory(symbol.tencentCode);
    const missing = previous.raw.map(bar => ({ ...bar }));
    missing.at(-2).volume = null;
    assert.equal(computeTechnicalSnapshot(missing).volRatio5, null);
    missing.at(-2).volume = 200;
    missing.at(-1).volume = null;
    assert.equal(computeTechnicalSnapshot(missing).volRatio5, null);
    missing.at(-1).volume = 0;
    assert.equal(computeTechnicalSnapshot(missing).volRatio5, 0);
    const signal = { levels: { marketHistoryRevision: previous.priceRevision, marketHistoryLastDate: previous.raw.at(-1).date } };
    assert.equal(store.acceptsSignalHistory(signal, symbol.tencentCode, now), true);
    rows = rows.map((bar, i) => i === 2 ? [...bar.slice(0, 5), 300] : bar);
    await market.rebuildTargetKlines(symbol, { periods: [] });
    assert.equal(store.acceptsSignalHistory(signal, symbol.tencentCode, now), false);
  } finally { store.close(); }
});

test('缺成交量可以补齐，真实零成交保持零，VWAP 遇到缺量暂停', () => {
  const [date, next] = tradingDays(2);
  const row = (d, time, price, volume) => parseIntradayBarRow([`${d} ${time}`, price, price, price, price, volume], 'm60');
  const missing = row(date, '10:30', 10);
  const zero = row(date, '11:30', 11, 0);
  const nonzero = row(date, '14:00', 20, 50);
  const store = new FinancialStore(':memory:');
  try {
    store.reconcileIntradayBars(symbol.secid, 'm60', [missing, zero, nonzero]);
    assert.deepEqual(sessionVwap(store.listIntradayBars(symbol.secid, 'm60')), [null, null, null]);
    store.reconcileIntradayBars(symbol.secid, 'm60', [{ ...missing, volume: 50 }, { ...zero, volume: 100 }]);
    const bars = store.listIntradayBars(symbol.secid, 'm60');
    assert.deepEqual(bars.map(bar => bar.volume), [50, 0, 50]);
    assert.deepEqual(sessionVwap([...bars, row(next, '10:30', 15, 50)]), [10, 10, 15, 15]);
  } finally { store.close(); }
});

test('AI 复核期间关闭自动提醒后不会发出在途信号', async () => {
  const store = new FinancialStore(':memory:');
  try {
    const item = store.saveWatchItem({ ...symbol, name: '提醒测试' });
    store.saveSettings({ alertOnWatchlistSignal: true, smtp: { enabled: true },
      llm: { enabled: true, triggerOnAlert: true } });
    const began = Promise.withResolvers(), finish = Promise.withResolvers();
    let sent = 0;
    const date = '2025-01-02', now = Date.parse(date + 'T14:00:00+08:00');
    const scanner = new MarketScanner(store, {}, { now: () => now }, { sendSignal: async () => { sent++; return { sent: true }; } },
      { llmReviewer: async () => { began.resolve(); return finish.promise; } });
    const baseline = record(store, item, date);
    const signal = store.recordSignal({ ...baseline, levels: testSignalLevels(store, item, now, date) }, { forceHistory: true });
    const sending = scanner.maybeAlert(signal, null);
    await Promise.race([began.promise, sending.then(() => assert.fail('扫描未进入 AI 复核'))]);
    store.saveSettings({ alertOnWatchlistSignal: false });
    finish.resolve(null);
    assert.equal(await sending, false);
    assert.equal(sent, 0);
  } finally { store.close(); }
});

test('运行汇总只包含当次和当前大盘日期的启用标的，旧配置不会从历史回退', () => {
  const dates = tradingDays(2);
  const last = dates[1];
  const close = Date.parse(last + 'T15:00:00+08:00');
  const now = close + 10 * 60_000;
  const store = new FinancialStore(':memory:');
  try {
    const item = store.saveWatchItem({ ...symbol, name: '汇总测试' });
    const other = store.saveWatchItem({ ...normalizeSymbol('SH601398'), name: '已过期' });
    store.saveMarketSnapshot({ capturedAt: new Date(close).toISOString(), sessionPhase: 'closed', score: 50,
      action: 'hold', summary: '大盘', payload: { marketDate: last,
        signal: { targetKey: 'MARKET', price: 3000, levels: { quoteDate: last, quoteObservedAt: close,
          decisionSettingsKey: decisionSettingsKey(store.settings()),
          marketHistoryRevision: publishTestHistory(store, 'sh000001', last), marketHistoryLastDate: last } } } });
    const liveRadar = { code: '159915', price: 1, quoteDate: last, quoteObservedAt: close, tencentCode: 'sz159915', dailyKlineAligned: true,
      marketHistoryRevision: publishTestHistory(store, 'sz159915', last), marketHistoryLastDate: last };
    const staleRadar = { ...liveRadar, code: '510300', quoteDate: dates[0] };
    const radar = { leaders: [liveRadar, staleRadar] };
    const live = store.recordSignal({ ...record(store, item, last, 'strong_sell', close),
      levels: testSignalLevels(store, item, now, last) }, { forceHistory: true });
    const stale = record(store, other, dates[0]);
    const summary = store.summarySnapshots({ scanned: [live, stale], radar, now });
    assert.deepEqual(summary.signals.map(signal => signal.id), [live.id]);
    assert.deepEqual(summary.radar.leaders, [liveRadar]);
    assert.deepEqual(store.summarySnapshots({ now }).signals.map(signal => signal.id), [live.id]);
    assert.deepEqual(store.summarySnapshots({ radar, now: Date.parse('2025-01-06T10:00:00+08:00') }),
      { market: null, signals: [], radar: null });
    store.saveWatchItem({ ...item, enabled: false });
    assert.deepEqual(store.summarySnapshots({ scanned: [live, stale], now }).signals, []);
    store.deleteWatchItem(item.id);
    assert.deepEqual(store.summarySnapshots({ now }).signals, []);
  } finally { store.close(); }
});
