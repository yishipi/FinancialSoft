import assert from 'node:assert/strict';
import { publishTestHistory, testHistoryLevels, testSignalLevels } from '../test-support/publishedHistory.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compareAllStrategies } from '../src/backtester.js';
import { buildDailyReviewSnapshot } from '../src/dailyReview.js';
import { computeTechnicalSnapshot } from '../src/indicators.js';
import { sessionVwap } from '../src/intradayBacktester.js';
import { AppError, normalizeSymbol, normalizeTradableSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { EXCHANGE_PRICE_LIMITS } from '../src/market/exchangeRules.js';
import { createGatewayDailySources } from '../src/market/gatewaySources.js';
import { prepareDailyReplay } from '../src/market/replay.js';
import { MarketHistory, extractSegmentedHistory, isPositionHistoryUsable, marketBasisBreaks, marketHistoryVersion } from '../src/market/history.js';
import { SandboxMarketCollector, parseIntradayBarRow } from '../src/marketData.js';
import { NotificationService } from '../src/notifier.js';
import { priceTick } from '../src/priceBasis.js';
import { evaluateLiveChandelierState, holdingValuationStatus } from '../src/positionRisk.js';
import { MarketScanner } from '../src/scanner.js';
import { CHANDELIER_EXIT_BASIS, decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { builtInExchangeHolidays, getMarketSession, getShanghaiTime, tradingDateState } from '../src/tradingClock.js';
import { currentWatchSignal, watchSignalPauseReason } from '../public/views/shared.js';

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

test('风格基准双源核验不能复用已有单源缓存，并与信号校验共用版本', async () => {
  const dates = tradingDays(6);
  const index = normalizeSymbol('SH000688', 'index');
  const now = () => Date.parse(dates.at(-1) + 'T16:00:00+08:00');
  const store = new FinancialStore(':memory:');
  try {
    const raw = dates.map(date => asBar(day(date, 1000)));
    let backupReady = false;
    const history = new MarketHistory(store, now, [
      { id: 'tencent', bars: async () => raw },
      { id: 'sina', bars: async () => backupReady ? raw : [] }
    ]);
    const unproved = await history.read({}, index, 5);
    assert.equal(marketHistoryVersion(unproved, dates.at(-1), { requireDualSource: true }), null);
    await assert.rejects(() => history.read({}, index, 5, { requireDualSource: true }), { code: 'data_unavailable' });
    backupReady = true;
    const proved = await history.read({}, index, 5, { requireDualSource: true });
    assert.deepEqual(proved.finalizedVendors, ['tencent', 'sina']);
    const levels = { activeStrategy: 'atr_vol_trend', marketHistoryRevision: proved.priceRevision, marketHistoryLastDate: dates.at(-1),
      effectiveStyleBenchmarkCode: index.tencentCode, styleBenchmarkHistoryRevision: proved.priceRevision, styleBenchmarkLastDate: dates.at(-1) };
    assert.equal(store.acceptsSignalHistory({ levels }, index.tencentCode, now(), []), true);
    assert.equal(store.acceptsSignalHistory({ levels: { ...levels, styleBenchmarkHistoryRevision: -1 } }, index.tencentCode, now(), []), false);
    const settingsBefore = decisionSettingsKey(store.settings());
    store.saveSettings({ tradingCosts: { minCommission: 0 } });
    assert.notEqual(decisionSettingsKey(store.settings()), settingsBefore);
  } finally {
    store.close();
  }
});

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

test('腾讯日 K 权益明细或除权标记修订会更新 SQLite 行情版本', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(102);
  const exIndex = 10, exDate = dates[exIndex], before = dates[exIndex - 1];
  const raw = dates.map((date, i) => day(date, i < exIndex ? 10 : 9.5));
  store.saveMarketReference(symbol.tencentCode, exDate, { referencePrevClose: 9.5, closePrice: 9.5 }, true);
  let event = { cqr: exDate, djr: before, FHcontent: '10派5元' };
  const context = { request: { get: async () => tencent(raw, dates.map(date =>
    date === exDate && event ? [...day(date, 9.5), event] : day(date, 9.5))) } };
  const history = new MarketHistory(store, () => Date.parse(`${dates.at(-1)}T16:00:00+08:00`));
  const refresh = () => history.read(context, symbol, dates.length, { force: true });
  const first = await refresh();
  assert.equal(first.adjusted[exIndex].exRightDistribution, '10派5元');
  const corporateReplay = snapshot => prepareDailyReplay({ rawBars: snapshot.raw, adjustedBars: snapshot.adjusted,
    kind: symbol.kind, allowCorporateActions: true });
  assert.equal(corporateReplay(first).corporateActions.get(exDate).dividend, 0.5);

  event = { cqr: exDate, djr: before };
  const withoutDistribution = await refresh();
  assert.notEqual(marketHistoryVersion(withoutDistribution), marketHistoryVersion(first));
  assert.equal(corporateReplay(withoutDistribution).days.get(dates.at(-1)).start, exIndex);

  event = undefined;
  const withoutMarker = await refresh();
  assert.notEqual(marketHistoryVersion(withoutMarker), marketHistoryVersion(withoutDistribution));
  assert.equal(marketHistoryVersion(store.readMarketHistory(symbol.tencentCode)), marketHistoryVersion(withoutMarker));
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
  let now = Date.parse(`${last}T16:00:00+08:00`);
  let independent = false;
  let lateOnly = false;
  const lookedUp = [];
  const history = new MarketHistory(store, () => now, [
    { id: 'primary', bars: async (_, __, { mode }) => (mode === 'raw' ? raw : qfq).slice(lateOnly ? 2 : 0) },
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
  assert.deepEqual(result.verifiedSegments.map(segment => segment.raw.map(bar => bar.date)), [[before], [newerExDate, last]]);
  assert.deepEqual(store.marketReferences(symbol.tencentCode), []);
  const withQuote = await history.read({}, symbol, 4, { quote: {
    quoteDate: last, quoteObservedAt: now, price: 9.7, open: 9.7, high: 9.7, low: 9.7, prevClose: 9.6, volume: 200
  } });
  assert.equal(withQuote.raw.at(-1).referencePrevClose, 9.6);
  assert.deepEqual(withQuote.verifiedSegments.at(-1).raw.at(-1), withQuote.raw.at(-1));
  now += 6 * 60_000;
  lateOnly = true;
  await assert.rejects(history.read({}, symbol, 4), { code: 'data_unavailable' });
  const retained = store.readMarketHistory(symbol.tencentCode);
  assert.deepEqual(retained.verifiedSegments, JSON.parse(JSON.stringify(withQuote.verifiedSegments)));
  assert.deepEqual(retained.unverifiedBoundaryDates, [olderExDate]);
});

test('网关可用新浪历史原始日 K 与东财前复权共同核验旧除权断点', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [before, olderExDate, newerExDate, last] = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'];
  const raw = [asBar(day(before, 20)), asBar(day(olderExDate)), asBar(day(newerExDate, 9.6)), asBar(day(last, 9.7))];
  const historicalAdjusted = [asBar(day(before, 9.6)), asBar(day(olderExDate, 9.6))];
  const adjusted = [...historicalAdjusted, ...raw.slice(2)].with(1, { ...historicalAdjusted[1], exRightPreviousDate: before });
  const requests = [];
  const client = {
    isCircuitOpen: () => false,
    dailyKline: async (tencentCode, { mode, provider, through }) => {
      requests.push({ mode, provider, through });
      let bars = [];
      if (provider === 'tencent') bars = (mode === 'raw' ? raw : adjusted).slice(0, through === olderExDate ? 2 : undefined);
      if (through === olderExDate && provider === 'eastmoney' && mode === 'qfq') bars = historicalAdjusted;
      if (through === olderExDate && provider === 'sina' && mode === 'raw') bars = raw.slice(0, 2);
      return { tencentCode, mode, upstreamVendor: provider, bars };
    }
  };
  const history = new MarketHistory(store, () => Date.parse(`${last}T16:00:00+08:00`), createGatewayDailySources(client));
  const result = await history.read({}, symbol, raw.length, { requireCurrent: true });
  assert.ok(requests.some(request => request.provider === 'sina' && request.mode === 'raw' && request.through === olderExDate));
  assert.equal(result.historicalExcludedThrough, olderExDate);
  assert.deepEqual(result.raw.map(bar => bar.date), [newerExDate, last]);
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

test('冷采集识别除权并暂停估值，确认实际账本后不会因重拉同一窗口再次暂停', async t => {
  const [before, date] = tradingDays(2);
  const now = Date.parse(date + 'T16:00:00+08:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new FinancialStore(':memory:');
  const quote = {
    quoteDate: date, quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'),
    price: 5, open: 5, high: 5, low: 5, prevClose: 5, name: '持仓测试'
  };
  const raw = [day(before), day(date, 5)];
  const adjusted = [day(before, 5), day(date, 5)];
  try {
    const market = collector(store, async url => url.includes('fqkline') ? tencent(raw, adjusted) : minuteClose(url, raw.at(-1)),
      () => now);
    market.fetchTencentQuote = async () => quote;
    const scanner = new MarketScanner(store, {}, market, { enabledChannels: () => [] });
    const item = store.saveWatchItem({ ...symbol, name: '持仓测试', positionStatus: 'holding',
      positionOpenedAt: before + 'T10:00:00+08:00', costPrice: 10, holdingShares: 100 });
    assert.equal(store.readMarketHistory(symbol.tencentCode), null);
    const paused = await scanner.scanSingleTarget(item.id);
    assert.equal(paused.action, 'hold');
    assert.match(paused.levels.dataPausedReason, /除权后待确认/);
    assert.equal(store.watchItem(item.id).pendingValuationRebaseDate, date);
    assert.deepEqual([store.watchItem(item.id).costPrice, store.watchItem(item.id).holdingShares], [10, 100]);
    const review = buildDailyReviewSnapshot(store, { reviewDate: date, nowMs: now });
    assert.equal(review.portfolio.holdings[0].valuationBasisPending, true);
    assert.equal(review.portfolio.totalPnlYuan, null);

    const { valuationBreakKey } = holdingValuationStatus(store.watchItem(item.id), store.readMarketHistory(symbol.tencentCode), date);
    store.updateWatchPosition(item.id, { positionStatus: 'holding', confirmCurrentBasis: true, valuationRebaseDate: date, valuationBreakKey,
      costPrice: 5, holdingShares: 200 });
    const version = store.readMarketHistory(symbol.tencentCode).priceRevision;
    const rebuilt = await market.history.read({ request: { get: async () => tencent(raw, adjusted) } }, symbol, 2, { quote, force: true });
    assert.equal(rebuilt.lastStockRebaseDate, date);
    assert.equal(rebuilt.priceRevision, version);
    assert.equal(store.watchItem(item.id).pendingValuationRebaseDate, null);
    const confirmed = await scanner.scanSingleTarget(item.id);
    assert.equal(confirmed.levels.positionQuotePending, true);
    const afterConfirmation = buildDailyReviewSnapshot(store, { reviewDate: date, nowMs: now }).portfolio;
    assert.equal(afterConfirmation.holdings[0].valuationBasisPending, false);
    assert.equal(afterConfirmation.totalPnlYuan, 0);
  } finally { store.close(); }
});

test('没有实时盘口时，以已核验权益披露在冷采集或已有缓存中补记除权', async t => {
  const [before, date] = tradingDays(2);
  const raw = [asBar(day(before, 10)), asBar(day(date, 9.99))];
  const adjusted = [asBar(day(before, 9.99)), { ...raw[1], exRightPreviousDate: before, exRightDistribution: '10派0.1元' }];
  for (const cached of [false, true]) {
    await t.test(cached ? '复用已缓存的日 K' : '首次发布日 K', async () => {
      const store = new FinancialStore(':memory:');
      try {
        const item = store.saveWatchItem({ ...symbol, name: '小额派现', positionStatus: 'holding',
          positionOpenedAt: before + 'T10:00:00+08:00', costPrice: 10, holdingShares: 100 });
        if (cached) store.publishMarketHistory(symbol, {
          kind: 'stock', raw, adjusted, checkedDate: date, checkedAfterClose: true, requestedCount: 2,
          priceRevision: 0, revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
        });
        const history = new MarketHistory(store, () => Date.parse(date + 'T16:00:00+08:00'), [{
          id: 'fixture', bars: async (_context, _symbol, { mode }) => cached ? [] : mode === 'qfq' ? adjusted : raw
        }]);
        const result = await history.read({}, symbol, 2);
        assert.equal(result.lastStockRebaseDate, date);
        assert.equal(store.watchItem(item.id).pendingValuationRebaseDate, date);
        assert.equal(store.readMarketHistory(symbol.tencentCode).priceRevision, 1);
      } finally { store.close(); }
    });
  }
});

test('盘口和权益说明缺失时仍暂停跨断点估值，并保留窗口裁剪前的证据', async t => {
  const [before, breakDate, date, nextDate] = tradingDays(4);
  let now = Date.parse(date + 'T16:00:00+08:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  let raw = [asBar(day(before, 20)), asBar(day(breakDate, 19)), asBar(day(date, 19))];
  let adjusted = [asBar(day(before, 19)), ...raw.slice(1)];
  const store = new FinancialStore(':memory:');
  try {
    const item = store.saveWatchItem({ ...symbol, name: '价格换口径', positionStatus: 'holding',
      positionOpenedAt: before + 'T10:00:00+08:00', costPrice: 20, holdingShares: 1000 });
    const history = new MarketHistory(store, () => now, [{
      id: 'fixture', bars: async (_context, _symbol, { mode }) => mode === 'qfq' ? adjusted : raw
    }]);
    const first = await history.read({}, symbol, 2, { requireCurrent: true });
    assert.equal(first.raw[0].date, breakDate);
    assert.equal(first.lastPriceBasisBreak.date, breakDate);
    assert.equal(first.lastStockRebaseDate, undefined);
    assert.equal(store.watchItem(item.id).pendingValuationRebaseDate, null);
    const holding = buildDailyReviewSnapshot(store, { reviewDate: date, nowMs: now }).portfolio.holdings[0];
    assert.equal(holding.close, 19);
    assert.equal(holding.valuationBasisPending, true);
    assert.match(holding.pausedReason, /价格口径不连续/);
    assert.equal(holding.pnlYuan, null);

    now = Date.parse(nextDate + 'T16:00:00+08:00');
    t.mock.timers.setTime(now);
    raw = adjusted = [asBar(day(date, 19)), asBar(day(nextDate, 19))];
    const rolled = await history.read({}, symbol, 2, { requireCurrent: true });
    assert.equal(rolled.raw[0].date, date);
    assert.deepEqual(rolled.lastPriceBasisBreak, first.lastPriceBasisBreak);
    const valuationBreakKey = rolled.lastPriceBasisBreak.key;
    assert.throws(() => store.updateWatchPosition(item.id, {
      positionStatus: 'holding', confirmCurrentBasis: true, valuationBreakKey, costPrice: 19
    }), /实际持仓股数/);
    store.updateWatchPosition(item.id, { positionStatus: 'holding', confirmCurrentBasis: true, valuationBreakKey,
      costPrice: 19, holdingShares: 1000 });
    const confirmed = buildDailyReviewSnapshot(store, { reviewDate: nextDate, nowMs: now }).portfolio.holdings[0];
    assert.equal(confirmed.valuationBasisPending, false);
    assert.equal(confirmed.pnlYuan, 0);
  } finally { store.close(); }
});

test('盘前确认不覆盖盘后发现的断点，旧凭证不能确认修订后的同日证据', async t => {
  const [before, date] = tradingDays(2);
  const at = time => Date.parse(`${date}T${time}:00+08:00`);
  t.mock.timers.enable({ apis: ['Date'], now: at('08:30') });
  let raw = [asBar(day(before, 20)), asBar(day(date, 19))];
  let adjusted = [asBar(day(before, 19)), raw[1]];
  const store = new FinancialStore(':memory:');
  try {
    const item = store.saveWatchItem({ ...symbol, name: '同日估值断点', positionStatus: 'holding',
      positionOpenedAt: before + 'T10:00:00+08:00', costPrice: 20, holdingShares: 1000 });
    const confirm = { positionStatus: 'holding', confirmCurrentBasis: true, holdingShares: 1000 };
    const morning = store.updateWatchPosition(item.id, { ...confirm, costPrice: 20 });
    t.mock.timers.setTime(at('16:00'));
    const history = new MarketHistory(store, () => Date.now(), [{
      id: 'fixture', bars: async (_context, _symbol, { mode }) => mode === 'qfq' ? adjusted : raw
    }]);
    const first = await history.read({}, symbol, 2, { requireCurrent: true });
    const readHolding = () => buildDailyReviewSnapshot(store, { reviewDate: date, nowMs: Date.now() }).portfolio.holdings[0];
    const initialHolding = readHolding();
    assert.equal(initialHolding.valuationBasisPending, true);
    assert.equal(initialHolding.pnlYuan, null);
    assert.throws(() => store.updateWatchPosition(item.id, { ...confirm, expectedRevision: morning.decisionRevision, costPrice: 20 }),
      { code: 'watch_revision_changed' });
    store.updateWatchPosition(item.id, { ...confirm, valuationBreakKey: first.lastPriceBasisBreak.key, costPrice: 19 });
    assert.equal(readHolding().pnlYuan, 0);
    await history.read({}, symbol, 2, { force: true });
    assert.equal(readHolding().valuationBasisPending, false);

    t.mock.timers.setTime(at('16:05'));
    raw = raw.with(1, { ...raw[1], high: 19.01 });
    adjusted = adjusted.with(1, raw[1]);
    const revised = await history.read({}, symbol, 2, { force: true });
    assert.notEqual(revised.lastPriceBasisBreak.key, first.lastPriceBasisBreak.key);
    assert.equal(readHolding().valuationBasisPending, true);
    assert.throws(() => store.updateWatchPosition(item.id, { ...confirm, valuationBreakKey: first.lastPriceBasisBreak.key, costPrice: 19 }),
      { code: 'watch_revision_changed' });
    store.updateWatchPosition(item.id, { ...confirm, valuationBreakKey: revised.lastPriceBasisBreak.key, costPrice: 19 });
    assert.equal(readHolding().pnlYuan, 0);
  } finally { store.close(); }
});

test('在途采集发布的跨日断点必须由持仓明确确认后才能恢复估值', async t => {
  const [openedDate, breakDate, date] = tradingDays(3);
  const at = time => Date.parse(`${date}T${time}:00+08:00`);
  t.mock.timers.enable({ apis: ['Date'], now: at('15:10') });
  const store = new FinancialStore(':memory:');
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  const raw = [asBar(day(openedDate, 20)), asBar(day(breakDate, 19)), asBar(day(date, 19))];
  const adjusted = [asBar(day(openedDate, 19)), ...raw.slice(1)];
  try {
    const item = store.saveWatchItem({ ...symbol, name: '在途采集估值', positionStatus: 'holding',
      positionOpenedAt: openedDate + 'T10:00:00+08:00', costPrice: 20, holdingShares: 1000 });
    const history = new MarketHistory(store, () => Date.now(), [{
      id: 'fixture', bars: async (_context, _symbol, { mode }) => {
        requested.resolve();
        await release.promise;
        return mode === 'qfq' ? adjusted : raw;
      }
    }]);
    const confirm = { positionStatus: 'holding', confirmCurrentBasis: true, holdingShares: 1000 };
    const refreshing = history.read({}, symbol, 3, { requireCurrent: true });
    let earlyConfirmation;
    try {
      await requested.promise;
      t.mock.timers.setTime(at('15:11'));
      earlyConfirmation = store.updateWatchPosition(item.id, { ...confirm, costPrice: 20 });
      t.mock.timers.setTime(at('15:12'));
    } finally {
      release.resolve();
      await refreshing;
    }

    assert.equal(earlyConfirmation.positionBasisBreakKey, null);
    const published = store.readMarketHistory(symbol.tencentCode);
    assert.equal(published.lastPriceBasisBreak.date, breakDate);
    const readHolding = () => buildDailyReviewSnapshot(store, { reviewDate: date, nowMs: Date.now() }).portfolio.holdings[0];
    assert.equal(readHolding().valuationBasisPending, true);
    assert.equal(readHolding().pnlYuan, null);
    assert.throws(() => store.updateWatchPosition(item.id, {
      ...confirm, expectedRevision: earlyConfirmation.decisionRevision, costPrice: 20
    }), { code: 'watch_revision_changed' });

    const valuationBreakKey = published.lastPriceBasisBreak.key;
    store.updateWatchPosition(item.id, { ...confirm, valuationBreakKey, costPrice: 19 });
    assert.equal(readHolding().valuationBasisPending, false);
    assert.equal(readHolding().pnlYuan, 0);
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


test('轮动逐日验证独立原价和停牌状态，末日漏报时仍保留早期覆盖', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const etf = normalizeTradableSymbol('510300', 'etf');
  const dates = tradingDays(8);
  const raw = dates.map(date => asBar(day(date)));
  const suspended = { ...raw[3], volume: 0 };
  let primary = raw.with(3, suspended);
  let backup = primary.with(4, raw[4]).slice(0, -1);
  let now = Date.parse(dates.at(-1) + 'T16:00:00+08:00');
  const history = new MarketHistory(store, () => now, [
    { id: 'tencent', bars: async () => primary },
    { id: 'sina', bars: async (_, __, { mode }) => mode === 'raw' ? backup : [] }
  ], { sourceDomain: 'gateway' });
  const read = async () => extractSegmentedHistory(await history.readRotation({}, etf, 8), { requireDailyProof: true });
  const proven = await read();
  assert.deepEqual(proven.verifiedSuspendedDates, [suspended.date]);
  assert.deepEqual(proven.verifiedSegments.flatMap(segment => segment.raw.map(bar => bar.date)),
    dates.slice(0, -1).filter(date => date !== suspended.date));
  assert.equal(store.readRotationHistory(etf.tencentCode, 'gateway').rotationVersion, proven.rotationVersion);
  assert.equal(store.readRotationHistory(etf.tencentCode, 'sandbox'), null);
  assert.equal(store.readMarketHistory(etf.tencentCode), null);

  // 当日断供不抹掉已核验日期；返回的旧版本也不能在另一个行情域使用。
  primary = backup = [];
  now += 6 * 60_000;
  assert.equal((await read()).rotationVersion, proven.rotationVersion);

  // 两源对停牌状态有冲突时，不能沿用此前的停牌证明。
  primary = raw.with(3, suspended);
  backup = raw;
  const revised = await read();
  assert.deepEqual(revised.verifiedSuspendedDates, []);
  assert.deepEqual(revised.verifiedSegments.flatMap(segment => segment.raw.map(bar => bar.date)),
    dates.filter(date => date !== suspended.date));
});

test('轮动缺量不能为正成交投票，旧规则生成的缓存需要重新核验', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const etf = normalizeTradableSymbol('510300', 'etf');
  const dates = tradingDays(8);
  const lastDate = dates.at(-1);
  const raw = dates.map(date => asBar(day(date)));
  let backup = raw.with(-1, { ...raw.at(-1), volume: null });
  let calls = 0;
  let now = Date.parse(lastDate + 'T16:00:00+08:00');
  const history = new MarketHistory(store, () => now, [
    { id: 'tencent', bars: async () => { calls++; return raw; } },
    { id: 'sina', bars: async (_ctx, _sym, { mode }) => mode === 'raw' ? backup : [] }
  ]);
  const read = () => history.readRotation({}, etf, raw.length);
  const extract = snap => extractSegmentedHistory(snap, { requireDailyProof: true });
  const pending = await read();
  assert.equal(pending.rotationProof[lastDate], undefined);
  assert.deepEqual(extract(pending).verifiedSegments.flatMap(segment => segment.raw.map(bar => bar.date)), dates.slice(0, -1));

  const legacy = { ...pending, tradeProofVersion: undefined, rotationProof: { ...pending.rotationProof, [lastDate]: ['sina', 'tencent'] } };
  store.saveRotationHistory(etf.tencentCode, 'sandbox', legacy);
  assert.equal(extract(legacy).ok, false);
  const before = calls;
  const rechecked = await read();
  assert.ok(calls > before, '仍在 TTL 内的旧版本也必须重新请求');
  assert.equal(rechecked.rotationProof[lastDate], undefined);

  now = rechecked.retryCoverageAt;
  backup = raw;
  const repaired = await read();
  assert.deepEqual(repaired.rotationProof[lastDate], ['sina', 'tencent']);
  assert.equal(extract(repaired).verifiedSegments.at(-1).raw.at(-1).date, lastDate);
});


test('第 9 套除权日盘中新建仓等定稿，随后以新口径锚定 ATR', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(24);
  const entryDate = dates.at(-1);
  const previousDate = dates.at(-2);
  const historical = dates.slice(0, -1).map(date => [date, 20, 20, 20.6, 19.4, 200]);
  const adjusted = historical.map(([date, open, close, high, low, volume]) =>
    [date, open / 2, close / 2, high / 2, low / 2, volume]);
  const entryBar = [entryDate, 10.2, 10.2, 10.3, 9.9, 200];
  const finalAdjusted = [...entryBar, { cqr: entryDate, djr: previousDate, FHcontent: '10送10股' }];
  let finalized = false;
  const clock = () => Date.parse(entryDate + (finalized ? 'T15:10:00+08:00' : 'T11:00:00+08:00'));
  const market = collector(store, async url => url.includes('fqkline')
    ? tencent(finalized ? historical.concat([entryBar]) : historical,
      finalized ? adjusted.concat([finalAdjusted]) : adjusted)
    : offline, clock);
  market.fetchTencentQuote = async () => ({
    name: '除权测试', quoteDate: entryDate, quoteObservedAt: finalized ? Date.parse(entryDate + 'T15:00:00+08:00') : clock(),
    prevClose: 10, price: 10.2, open: 10.2, high: 10.3, low: 9.9, volume: 200
  });
  const item = store.saveWatchItem({ ...symbol, name: '除权测试', positionStatus: 'holding', holdingShares: 100,
    preferredStrategy: 'atr_vol_trend', positionOpenedAt: entryDate + 'T10:00:00+08:00', costPrice: 10.2 });
  const getState = async () => {
    const bundle = await market.collectTargetBundle(item);
    assert.equal(bundle.dailyKlineAligned, true);
    return evaluateLiveChandelierState({ item, verifiedBars: bundle.chandelierDailyKline, nowMs: clock(),
      currentHistoryRevision: bundle.marketHistorySourceDomain + ':' + bundle.marketHistoryRevision });
  };
  assert.equal((await getState()).status, 'pending_init');
  finalized = true;
  const stop = await getState();
  assert.equal(stop.status, 'active');
  assert.equal(stop.stopLastFinalizedDate, entryDate);
  assert.ok(Math.abs(JSON.parse(stop.persist.stopInputSnapshot).atrAtEntry - 0.6) < 1e-6);
});


test('第 9 套长持仓从已核验游标恢复，首柱缺前收不会阻塞峰值核验', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(272);
  let today = dates[269];
  const clock = () => Date.parse(today + 'T16:00:00+08:00');
  const rows = dates.slice(10, 270).map((date, index) => [date, 10, 10, index === 1 ? 10.5 : 10.2, 9.8, 200]);
  const get = async url => url.includes('fqkline') ? tencent(rows) : offline;
  const market = collector(store, get, clock);
  market.fetchTencentQuote = async () => ({ name: '长持仓', quoteDate: today,
    quoteObservedAt: Date.parse(today + 'T15:00:00+08:00'), price: 10, prevClose: 10,
    open: 10, high: 10.2, low: 9.8, volume: 200 });
  const item = store.saveWatchItem({ ...symbol, name: '长持仓', positionStatus: 'holding',
    preferredStrategy: 'atr_vol_trend', positionOpenedAt: dates[0] + 'T10:00:00+08:00', costPrice: 10 });
  const read = async () => market.history.read({ request: { get } }, symbol, 260,
    { quote: await market.fetchTencentQuote(), force: true });
  const first = await read();
  const setCheckpoint = date => store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: item.positionOpenedAt,
    stopInitPrice: 9.4, stopEffectivePrice: 9.4, stopStage: 'init',
    stopLastFinalizedDate: date, stopHistoryRevision: 'sandbox:' + first.priceRevision,
    stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.3, peakHigh: 10.5 }) });
  setCheckpoint(rows[0][0]);
  const bundle = await market.collectTargetBundle(store.watchItem(item.id));
  assert.equal(bundle.positionBasisUnverified, false);
  assert.equal(bundle.holdingPeakEvidence.highAfterEntry, 10.5);

  const checkpoint = today;
  setCheckpoint(checkpoint);
  const advance = date => {
    today = date;
    rows.shift();
    rows.push([date, 10, 10, 10.2, 9.8, 200]);
  };
  const beforeVolumeRevision = store.watchItem(item.id);
  rows[20][5]++;
  advance(dates[270]);
  const firstScan = await market.collectTargetBundle(beforeVolumeRevision);
  const volumeRevision = store.readMarketHistory(symbol.tencentCode);
  const resumed = store.watchItem(item.id);
  assert.equal(volumeRevision.priceRevision, first.priceRevision + 1);
  assert.deepEqual(volumeRevision.revisionDates, []);
  assert.equal(resumed.stopHistoryRevision, 'sandbox:' + volumeRevision.priceRevision);
  assert.equal(resumed.stopEffectivePrice, 9.4);
  assert.equal(firstScan.positionBasisUnverified, false, '采集自行发布修订时首轮仍可续算');

  const revisedDate = today;
  rows.at(-1)[3] = 10.6;
  advance(dates[271]);
  const afterHigh = await market.collectTargetBundle(resumed);
  const highRevision = store.readMarketHistory(symbol.tencentCode);
  assert.deepEqual(highRevision.highRevisionDates, [revisedDate]);
  const pendingPeak = store.watchItem(item.id);
  assert.equal(pendingPeak.peakNeedsReview, 1);
  assert.equal(pendingPeak.stopLastFinalizedDate, checkpoint);
  assert.equal(afterHigh.positionBasisUnverified, false);
  assert.equal(afterHigh.holdingPeakEvidence.complete, false);
  assert.equal(store.restoreWatchPeakPrice(pendingPeak, afterHigh.holdingPeakEvidence).peakNeedsReview, 1);
  const state = evaluateLiveChandelierState({ item: pendingPeak, nowMs: clock(), verifiedBars: afterHigh.chandelierDailyKline,
    currentHistoryRevision: 'sandbox:' + highRevision.priceRevision });
  assert.equal(state.status, 'active');
  assert.equal(state.stopLastFinalizedDate, today);

  rows[20][3] = 10.7;
  const priceRevision = await read();
  assert.ok(priceRevision.revisionDates.includes(rows[20][0]));
  assert.equal(store.watchItem(item.id).stopEffectivePrice, null, '已推进区间被修订仍须撤销保护线');
});

test('过期吊灯检查点和强制重建都补齐建仓前成交量', async t => {
  for (const force of [false, true]) await t.test(force ? '强制重建不复用检查点' : '行情版本已变更', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const dates = tradingDays(80);
    const lastDate = dates.at(-1);
    const now = () => Date.parse(lastDate + 'T16:00:00+08:00');
    const bars = dates.map(date => ({ date, open: 10, high: 10.1, low: 9.9, close: 10, volume: 200 }));
    const missing = bars.with(35, { ...bars[35], volume: null });
    const item = store.saveWatchItem({ ...symbol, name: '检查点核验', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', holdingShares: 100, costPrice: 10, positionOpenedAt: dates[42] + 'T10:00:00+08:00' });
    store.publishMarketHistory(symbol, { kind: 'stock', raw: missing, adjusted: missing, priceRevision: 2,
      checkedDate: dates.at(-2), revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] });
    store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: item.positionOpenedAt,
      stopHistoryRevision: force ? 'sandbox:2' : 'sandbox:1', stopInitPrice: 9, stopEffectivePrice: 9, stopStage: 'init',
      stopLastFinalizedDate: dates.at(-2) });
    const market = collector(store, async () => offline, now);
    market.history.configure({ sourceDomain: 'sandbox', sources: [
      { id: 'tencent', bars: async (_ctx, sym) => sym.tencentCode === symbol.tencentCode ? missing : [] },
      { id: 'sina', bars: async (_ctx, sym, { mode }) => sym.tencentCode === symbol.tencentCode && mode === 'raw' ? bars : [] }
    ] });
    market.fetchTencentQuote = async () => ({ ...bars.at(-1), price: 10, prevClose: 10, name: item.name,
      quoteDate: lastDate, quoteObservedAt: Date.parse(lastDate + 'T15:00:00+08:00') });
    if (force) await market.rebuildTargetKlines(symbol);
    else await market.collectTargetBundle(store.watchItem(item.id));
    assert.equal(store.readMarketHistory(symbol.tencentCode).raw[35].volume, 200);
  });
});

test('轮动保留未核验的末日除权断层，等双源核验后才恢复该日', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const etf = normalizeTradableSymbol('510300', 'etf');
  const dates = tradingDays(7);
  const past = dates.slice(0, -1).map(date => asBar(day(date, 20)));
  const date = dates.at(-1);
  const prior = dates.at(-2);
  const adjusted = past.map(bar => asBar(day(bar.date, 10)));
  const finalRaw = asBar(day(date, 10));
  const finalAdjusted = { ...finalRaw, exRightPreviousDate: prior, exRightDistribution: '10送10股' };
  let stage = 0;
  const history = new MarketHistory(store, () => Date.parse((stage ? date : prior) + 'T16:00:00+08:00'), [
    { id: 'one', bars: async (_, __, { mode }) => {
      if (stage === 0) return past;
      if (stage === 2) return [];
      return mode === 'raw' ? past.concat(finalRaw) : adjusted.concat(finalAdjusted);
    } },
    { id: 'two', bars: async (_, __, { mode }) => {
      if (stage === 2) return [];
      if (stage !== 3) return mode === 'raw' ? past : [];
      return mode === 'raw' ? past.concat(finalRaw) : adjusted.concat(finalAdjusted);
    } }
  ]);
  const read = async () => extractSegmentedHistory(await history.readRotation({}, etf, 7), { requireDailyProof: true });
  const original = await read();
  stage = 1;
  const unavailable = await read();
  assert.deepEqual(unavailable.verifiedSegments.flatMap(segment => segment.raw),
    original.verifiedSegments.flatMap(segment => segment.raw));
  const firstRun = new FinancialStore(':memory:');
  try {
    let rawIncludesBoundary = true;
    const rawSource = history.sources[0];
    const cold = new MarketHistory(firstRun, history.now, [{
      id: rawSource.id,
      bars: async (...args) => {
        const bars = await rawSource.bars(...args);
        return !rawIncludesBoundary && args[2].mode === 'raw' ? bars.slice(0, -1) : bars;
      }
    }, history.sources[1]]);
    for (const includesBoundary of [true, false]) {
      rawIncludesBoundary = includesBoundary;
      // 两种请求都用全新的独立行情域，确保冷启动不依靠上一轮的证明。
      cold.configure({ sourceDomain: includesBoundary ? 'sandbox' : 'gateway' });
      const result = extractSegmentedHistory(await cold.readRotation({}, etf, 7), { requireDailyProof: true });
      assert.deepEqual(result.verifiedSegments.flatMap(segment => segment.raw), past);
      assert.deepEqual(result.unverifiedBoundaryDates, [date]);
    }
  } finally {
    firstRun.close();
  }
  assert.deepEqual(unavailable.unverifiedBoundaryDates, [date]);
  assert.notEqual(unavailable.rotationVersion, original.rotationVersion);
  stage = 2;
  assert.deepEqual((await read()).unverifiedBoundaryDates, [date], '断供期间也保留已发现的断层');
  stage = 3;
  const recovered = await read();
  assert.deepEqual(recovered.unverifiedBoundaryDates, []);
  assert.equal(recovered.verifiedSegments.at(-1).raw.at(-1).date, date);
});


test('单标盘中采集遇到上证首源滞后会启用备用源日历', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(6);
  const quoteDate = dates.at(-1);
  const now = () => Date.parse(quoteDate + 'T10:00:00+08:00');
  const market = collector(store, async () => offline, now);
  const bars = dates.slice(0, -1).map(date => asBar(day(date)));
  market.history.sources = [
    { id: 'primary', bars: async (_, symbol) => symbol.kind === 'index' ? bars.slice(0, -1) : bars },
    { id: 'backup', bars: async (_, symbol) => symbol.kind === 'index' ? bars : [] }
  ];
  market.fetchTencentQuote = async () => ({ name: '基准测试', quoteDate, quoteObservedAt: now(),
    price: 10, prevClose: 10, open: 10, high: 10, low: 10, volume: 200 });
  const bundle = await market.collectTargetBundle(symbol);
  assert.equal(bundle.dailyKlineAligned, true);
  const benchmark = store.readMarketHistory('sh000001');
  assert.equal(benchmark.raw.at(-1).date, dates.at(-2));
  assert.equal(benchmark.sources[0], 'backup');
});


test('风格基准停报时，个股定稿触发的吊灯仍可入账和推送，其他决策继续暂停', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(80);
  const date = dates.at(-1);
  const now = () => Date.parse(date + 'T16:00:00+08:00');
  const observed = Date.parse(date + 'T15:00:00+08:00');
  const bars = dates.map(day => ({ date: day, open: 10, close: day === date ? 9 : 10, high: 10, low: day === date ? 9 : 9.9, volume: 200 }));
  store.publishMarketHistory(symbol, { kind: 'stock', raw: bars, adjusted: bars, priceRevision: 1, revisionDates: [] });
  store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
    push: { bark: { enabled: true, deviceKey: 'fixture' } } });
  const item = store.saveWatchItem({ ...symbol, name: '吊灯测试', preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
  const delivered = [];
  let targetReady = true;
  const scanner = new MarketScanner(store, {}, {
    now,
    collectTargetBundle: async () => ({
      capturedAt: new Date(now()).toISOString(), quote: { ...bars.at(-1), price: 9, prevClose: 10, name: item.name,
        quoteDate: date, quoteObservedAt: observed },
      dailyKline: bars, dailyKlineAligned: targetReady, volumePriceDailyKline: bars, chandelierDailyKline: bars,
      marketHistoryRevision: 1, marketHistoryLastDate: date, marketHistorySourceDomain: 'sandbox', styleBenchmark: null
    })
  }, { sendSignal: async signal => { delivered.push(signal.id); return { sent: true }; } });

  const exit = await scanner.scanSingleTarget(item.id);
  assert.equal(exit.action, 'sell');
  assert.equal(exit.levels.decisionBasis, CHANDELIER_EXIT_BASIS);
  assert.equal(exit.levels.dataPausedReason, '');
  assert.equal(exit.levels.chandelierStop.isStopLoss, true);
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, date);
  assert.equal(store.latestSignalsByTarget(now())[item.secid]?.id, exit.id);
  assert.doesNotThrow(() => scanner.assertSignalAvailable(exit));
  assert.deepEqual(delivered, [exit.id]);
  assert.equal(store.acceptsSignalHistory({ ...exit, action: 'buy' }, item.tencentCode, now()), false);

  targetReady = false;
  const missingTarget = await scanner.scanSingleTarget(item.id);
  assert.equal(missingTarget.action, 'hold');
  assert.ok(missingTarget.levels.dataPausedReason);
  assert.equal(missingTarget.levels.decisionBasis, undefined);
  assert.deepEqual(delivered, [exit.id]);

  targetReady = true;
  store.updateWatchPosition(item.id, { positionStatus: 'flat', expectedRevision: item.decisionRevision });
  const noPosition = await scanner.scanSingleTarget(item.id);
  assert.equal(noPosition.action, 'hold');
  assert.match(noPosition.levels.dataPausedReason, /风格基准/);
  assert.equal(noPosition.levels.decisionBasis, undefined);
  assert.deepEqual(delivered, [exit.id]);
});

test('个股吊灯退出不依赖深市广度或资金流，展示和推送仍核验个股', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(80);
  const date = dates.at(-1);
  const now = () => Date.parse(date + 'T16:00:00+08:00');
  const observed = Date.parse(date + 'T15:00:00+08:00');
  const capturedAt = new Date(now()).toISOString();
  const bars = dates.map(day => ({ date: day, open: 10, high: 10, low: day === date ? 9 : 9.9,
    close: day === date ? 9 : 10, volume: 200 }));
  const sh = { kind: 'index', secid: '1.000001', tencentCode: 'sh000001' };
  const shBars = dates.map(date => ({ date, open: 3000, high: 3010, low: 2990, close: 3000, volume: 1000 }));
  for (const [instrument, raw] of [[symbol, bars], [sh, shBars]]) {
    store.publishMarketHistory(instrument, { kind: instrument.kind, raw, adjusted: raw, priceRevision: 1, revisionDates: [] });
  }
  store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
    push: { bark: { enabled: true, deviceKey: 'fixture' } } });
  const item = store.saveWatchItem({ ...symbol, name: '广度测试', preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
  const shQuote = { ...shBars.at(-1), secid: sh.secid, price: 3000, prevClose: 3000,
    quoteDate: date, quoteObservedAt: observed };
  function saveMarket(breadthObservedAt) {
    const breadth = { price: 10000, quoteDate: date, quoteObservedAt: breadthObservedAt };
    const market = { targetKey: 'MARKET', price: 3000, action: 'hold', score: 50, capturedAt,
      levels: { marketHistoryRevision: 1, marketHistoryLastDate: date, quoteDate: date, quoteObservedAt: observed,
        decisionSettingsKey: decisionSettingsKey(store.settings()), quoteDependencies: [shQuote, breadth] } };
    store.saveMarketSnapshot({ capturedAt, sessionPhase: 'closed', score: 50, action: 'hold', summary: '大盘',
      payload: { signal: market, indices: [shQuote] } });
  }
  const delivered = [];
  let auxiliaryObservedAt = observed;
  let quoteObservedAt = observed;
  const scanner = new MarketScanner(store, {}, {
    now,
    collectTargetBundle: async () => ({
      capturedAt, quote: { ...bars.at(-1), price: 9, prevClose: 10, name: item.name, quoteDate: date, quoteObservedAt },
      quoteUnverified: quoteObservedAt < observed, dailyKline: bars, dailyKlineAligned: true,
      volumePriceDailyKline: bars, chandelierDailyKline: bars,
      quoteDependencies: [{ price: 9, quoteDate: date, quoteObservedAt: auxiliaryObservedAt }],
      marketHistoryRevision: 1, marketHistoryLastDate: date, marketHistorySourceDomain: 'sandbox', styleBenchmark: null
    })
  }, { sendSignal: async (signal, market) => { delivered.push({ id: signal.id, market }); return { sent: true }; } });

  saveMarket(observed - 60_000);
  const first = await scanner.scanSingleTarget(item.id);
  const latest = store.latestSignalsByTarget(now());
  const status = scanner.status(latest, now());
  assert.match(status.marketDataError, /大盘评分依赖/);
  assert.throws(() => scanner.summarySnapshots(), { code: 'summary_market_unavailable' });
  assert.equal(first.action, 'sell');
  assert.equal(first.levels.decisionBasis, CHANDELIER_EXIT_BASIS);
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, date);
  assert.deepEqual(first.levels.quoteDependencies, []);
  assert.equal(first.levels.benchmarkHistoryRevision, undefined);
  assert.equal(first.shortTerm, null);
  assert.equal(watchSignalPauseReason(item, latest[item.secid], { scanner: status }), '');
  assert.equal(currentWatchSignal(item, latest[item.secid])?.id, first.id);
  assert.doesNotThrow(() => scanner.assertSignalAvailable(first));
  assert.deepEqual(delivered, [{ id: first.id, market: null }]);

  saveMarket(observed);
  auxiliaryObservedAt = observed - 60_000;
  const later = await scanner.scanSingleTarget(item.id);
  assert.equal(later.action, 'sell');
  assert.equal(later.levels.dataPausedReason, '');
  assert.deepEqual(later.levels.quoteDependencies, []);
  saveMarket(observed - 60_000);
  assert.doesNotThrow(() => scanner.assertSignalAvailable(later));

  quoteObservedAt = observed - 60_000;
  const unverified = await scanner.scanSingleTarget(item.id);
  assert.equal(unverified.action, 'hold');
  assert.match(unverified.levels.dataPausedReason, /标的报价/);
  assert.throws(() => scanner.assertSignalAvailable(later), { code: 'data_unavailable' });
});

test('吊灯不采信零成交的高低价，复牌日只按真实定稿收盘触发', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(82);
  const [before, zeroHigh, zeroLow, resumed] = dates.slice(-4);
  let clock = Date.parse(resumed + 'T11:00:00+08:00');
  const now = () => clock;
  const bars = dates.slice(0, -1).map(date => {
    const mark = date === zeroHigh ? 10.5 : date === zeroLow ? 9.45 : null;
    return mark == null ? { date, open: 10, high: 10.1, low: 9.9, close: 10, volume: 200 }
      : { date, open: mark, high: mark, low: mark, close: mark, volume: 0 };
  });
  const history = new MarketHistory(store, now, [{ id: 'daily', supports: () => true, bars: async () => bars }]);
  const snapshot = await history.read({}, symbol, bars.length, { requireCurrent: true });
  assert.equal(snapshot.raw.at(-1).volume, 0, '零成交日保留为日历证据');
  const item = store.saveWatchItem({ ...symbol, name: '停牌测试', preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
  const replayBars = historySnapshot => prepareDailyReplay({
    rawBars: historySnapshot.raw, adjustedBars: historySnapshot.adjusted, kind: 'stock', allowCorporateActions: true
  }).windowAt(historySnapshot.raw.length - 1, Infinity);
  const baseline = evaluateLiveChandelierState({ item, verifiedBars: replayBars(snapshot).slice(0, -2),
    calendarDates: dates, nowMs: Date.parse(before + 'T16:00:00+08:00') });
  const state = evaluateLiveChandelierState({ item, verifiedBars: replayBars(snapshot), calendarDates: dates,
    currentHistoryRevision: 'sandbox:' + snapshot.priceRevision, nowMs: now() });
  assert.equal(state.triggered, false);
  assert.equal(state.stopLastFinalizedDate, zeroLow);
  assert.equal(state.stopEffectivePrice, baseline.stopEffectivePrice);
  assert.equal(state.stopStage, baseline.stopStage);
  assert.equal(JSON.parse(state.persist.stopInputSnapshot).peakHigh, JSON.parse(baseline.persist.stopInputSnapshot).peakHigh);
  assert.ok(!state.dailyTrace.some(({ date }) => date === zeroHigh || date === zeroLow));
  store.updateWatchChandelierState(item.id, state.persist);
  const reopened = { date: resumed, open: 9.9, high: 9.9, low: 9.8, close: 9.9, volume: 100 };
  let historyView = snapshot;
  let quoteBar = reopened;
  const delivered = [];
  store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
    push: { bark: { enabled: true, deviceKey: 'fixture' } } });
  const scanner = new MarketScanner(store, {}, {
    now,
    collectTargetBundle: async () => ({
      capturedAt: new Date(now()).toISOString(), quote: { ...quoteBar, price: quoteBar.close, prevClose: 9.45,
        name: item.name, quoteDate: resumed, quoteObservedAt: now() },
      dailyKline: bars.at(-1).date === resumed ? bars : bars.concat(quoteBar), dailyKlineAligned: true,
      chandelierDailyKline: replayBars(historyView), marketHistoryRevision: historyView.priceRevision,
      marketHistoryLastDate: historyView.raw.at(-1).date, marketHistorySourceDomain: 'sandbox', styleBenchmark: null
    })
  }, { sendSignal: async signal => { delivered.push(signal.id); return { sent: true }; } });
  const intraday = await scanner.scanSingleTarget(item.id);
  assert.equal(intraday.action, 'hold');
  assert.equal(intraday.levels.chandelierStop.isStopLoss, false);
  assert.deepEqual(delivered, []);

  clock = Date.parse(resumed + 'T15:12:00+08:00');
  quoteBar = { ...reopened, low: 9, close: 9 };
  bars.push(quoteBar);
  historyView = await history.read({}, symbol, bars.length, { requireCurrent: true });
  const closed = await scanner.scanSingleTarget(item.id);
  assert.equal(closed.action, 'sell');
  assert.equal(closed.levels.chandelierStop.isStopLoss, true);
  assert.deepEqual(delivered, [closed.id]);

  bars.find(bar => bar.date === zeroLow).volume = 100;
  const corrected = await history.read({}, symbol, bars.length, { requireCurrent: true, force: true });
  assert.ok(corrected.revisionDates.includes(zeroLow));
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, null, '跨检查点的成交资格修正须撤销旧保护线');
});

test('全量扫盘和定时简报各自保留独立的吊灯退出', async t => {
  const dates = tradingDays(81);
  const [date, nextDay] = dates.slice(-2);
  const observed = Date.parse(date + 'T15:00:00+08:00');
  const bars = dates.slice(0, -1).map(day => ({ date: day, open: 10, high: 10, low: day === date ? 9 : 9.9,
    close: day === date ? 9 : 10, volume: 200 }));
  const sh = { kind: 'index', secid: '1.000001', tencentCode: 'sh000001' };
  const shBars = bars.map(bar => ({ ...bar, open: 3000, high: 3010, low: 2990, close: 3000 }));
  const cases = [
    { name: '全量扫盘指数返回为空', trigger: 'manual', emptyIndices: true, individual: 1 },
    { name: '盘中大盘未更新但个股已有今日成交', trigger: 'scheduled', laggingIndex: true, individual: 1 },
    { name: '定时简报广度过期，补发一次', expiredBreadth: true, individual: 1 },
    { name: '定时简报发送成功，无需补发', individual: 0, digest: 1 },
    { name: '简报所有通道均失败，单独补发', digestFailure: true, individual: 1, digest: 1 },
    { name: '简报等待中持仓已清空，旧止损不补发', expiredBreadth: true, closePosition: true, individual: 0 }
  ];
  for (const options of cases) await t.test(options.name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    for (const item of store.listWatchlist()) store.deleteWatchItem(item.id, item.decisionRevision);
    for (const [instrument, raw] of [[symbol, bars], [sh, shBars]]) {
      store.publishMarketHistory(instrument, { kind: instrument.kind, raw, adjusted: raw, priceRevision: 1, revisionDates: [] });
    }
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
      push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    const item = store.saveWatchItem({ ...symbol, name: '定时退出测试', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
    const now = () => Date.parse(options.laggingIndex ? nextDay + 'T11:00:00+08:00' : date + 'T16:00:00+08:00');
    const capturedAt = new Date(now()).toISOString();
    const indices = [
      { ...shBars.at(-1), code: '000001', secid: sh.secid, price: 3000, pctChange: 0, quoteDate: date, quoteObservedAt: observed },
      { code: '399001', price: 10000, pctChange: 0, quoteDate: date, quoteObservedAt: observed - (options.expiredBreadth ? 60000 : 0) }
    ];
    let collected = 0, digests = 0;
    const sent = [];
    const scanner = new MarketScanner(store, {}, {
      now,
      collectMarketOverview: async () => {
        if (options.emptyIndices) throw new AppError('大盘指数返回为空', { code: 'data_unavailable', status: 502 });
        return { capturedAt, marketDate: date, marketDateSource: 'live_quote', indices, shKline: shBars,
          marketHistoryRevision: 1, marketHistoryLastDate: date };
      },
      collectTargetBundle: async () => {
        collected++;
        const current = options.laggingIndex
          ? { date: nextDay, open: 9.1, high: 9.2, close: 9.1, low: 9, volume: 100 }
          : bars.at(-1);
        return { capturedAt, quote: { ...current, price: current.close, prevClose: options.laggingIndex ? 9 : 10,
          name: item.name, quoteDate: current.date, quoteObservedAt: options.laggingIndex ? now() : observed },
          dailyKline: options.laggingIndex ? bars.concat(current) : bars, dailyKlineAligned: true,
          chandelierDailyKline: bars, marketHistoryRevision: 1, marketHistoryLastDate: date, marketHistorySourceDomain: 'sandbox' };
      },
      collectDailyView: async () => {
        const current = store.watchItem(item.id);
        if (options.closePosition && current.positionStatus === 'holding') {
          store.updateWatchPosition(item.id, { positionStatus: 'flat', expectedRevision: current.decisionRevision });
        }
        return { bars: [], aligned: false };
      }
    }, { enabledChannels: () => ['bark'],
      sendSignal: async signal => { sent.push(signal); return { sent: true }; },
      sendSummary: async (_market, signals) => {
        digests++;
        assert.ok(signals.some(signal => signal.targetKey === item.secid && signal.action === 'sell'));
        if (options.digestFailure) throw new AppError('汇总推送失败', { code: 'notify_failed', status: 502 });
        return { channels: ['bark'] };
      }
    });
    if (options.trigger) {
      if (options.laggingIndex) {
        scanner.staleDateDay = nextDay;
        scanner.staleDateStreak = 2;
      }
      const scan = await scanner.scanNow({ trigger: options.trigger });
      assert.equal(scan.targets[0]?.action, 'sell');
      assert.equal(scan.errors[0]?.target, '大盘');
      assert.equal(scanner.marketDecision().currentMarketSignal, null);
      assert.equal(scanner.detectedHolidayDate, '');
    } else {
      const plan = store.savePlan({ label: '收盘', cronExpression: '10 15 * * 1-5' });
      const run = await scanner.runCronPlan(plan, now());
      if (options.expiredBreadth) {
        assert.match(run.lastMessage, /已暂停简报/);
        assert.equal(run.lastStatus, options.individual ? 'partial' : 'failed');
      }
      if (options.individual) {
        assert.match(run.lastMessage, /已单独推送 1 条/);
        assert.equal(run.lastStatus, 'partial');
        if (options.expiredBreadth) await scanner.runCronPlan(run, now());
      }
    }
    assert.ok(collected > 0);
    assert.equal(digests, options.digest ?? 0);
    assert.equal(sent.length, options.individual);
    if (sent.length) assert.equal(sent[0].levels.decisionBasis, CHANDELIER_EXIT_BASIS);
  });
});

test('实盘缺量停在上一检查点，同日收盘盘口可修补缓存并恢复止损', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(81);
  const [before, date, nextDay] = dates.slice(-3);
  let clock = Date.parse(date + 'T16:00:00+08:00');
  const now = () => clock;
  const bars = dates.slice(0, -1).map(day => ({ date: day, open: 10, high: 10, low: day === date ? 9 : 9.9,
    close: day === date ? 9 : 10, volume: day === date ? null : 200 }));
  let reads = 0;
  const history = new MarketHistory(store, now, [{ id: 'daily', supports: () => true, bars: async () => { reads++; return bars; } }]);
  const item = store.saveWatchItem({ ...symbol, name: '缺量测试', preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
  store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
    push: { bark: { enabled: true, deviceKey: 'fixture' } } });
  const quote = { ...bars.at(-1), price: 9, prevClose: 10, name: item.name, quoteDate: date,
    quoteObservedAt: Date.parse(date + 'T15:00:00+08:00') };
  const staged = await history.stage({}, symbol, bars.length, { quote: { ...quote, volume: 250 }, requireCurrent: true });
  assert.equal(staged.raw.at(-1).volume, 250, '冷采集也可使用同日收盘盘口补量');
  const first = await history.read({}, symbol, bars.length, { quote, requireCurrent: true });
  let sent = 0;
  const scanner = new MarketScanner(store, {}, { now,
    collectTargetBundle: async () => {
      const snap = await history.read({}, symbol, bars.length, { quote, requireCurrent: true });
      const replay = prepareDailyReplay({ rawBars: snap.raw, adjustedBars: snap.adjusted,
        kind: 'stock', allowCorporateActions: true });
      return { capturedAt: new Date(now()).toISOString(), quote, dailyKline: snap.raw, dailyKlineAligned: true,
        chandelierDailyKline: replay.windowAt(snap.raw.length - 1, Infinity), marketHistoryRevision: snap.priceRevision,
        marketHistoryLastDate: snap.raw.at(-1).date, marketHistorySourceDomain: 'sandbox' };
    }
  }, { sendSignal: async () => { sent++; return { sent: true }; } });
  const pending = await scanner.scanSingleTarget(item.id);
  assert.equal(pending.action, 'hold');
  assert.match(pending.levels.dataPausedReason, /日 K 成交量未核验/);
  assert.equal(pending.levels.chandelierStop.gapDetectedAt, date);
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, before);
  assert.equal(sent, 0);

  const readsBefore = reads;
  const stale = await history.read({}, symbol, bars.length, {
    quote: { ...quote, volume: 250, quoteObservedAt: quote.quoteObservedAt - 60000 }, requireCurrent: true
  });
  assert.equal(stale.raw.at(-1).volume, null);
  quote.volume = 250;
  const complete = await scanner.scanSingleTarget(item.id);
  assert.equal(complete.action, 'sell');
  assert.equal(complete.levels.chandelierStop.gapDetectedAt, null);
  const updated = store.readMarketHistory(symbol.tencentCode);
  assert.equal(updated.raw.at(-1).volume, 250);
  assert.equal(updated.priceRevision, first.priceRevision + 1);
  assert.equal(reads, readsBefore);
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, date);
  assert.equal(sent, 1);

  clock = Date.parse(nextDay + 'T16:00:00+08:00');
  bars.push({ date: nextDay, open: 9.2, high: 9.5, low: 9.1, close: 9.5, volume: 200 });
  const renewed = await history.read({}, symbol, bars.length, { requireCurrent: true });
  assert.equal(renewed.raw.at(-2).volume, 250, '上游仍缺量时保留先前已核验的同口径成交量');
});

test('同分止损按持仓隔离，旧仓的送达与迟到回执不影响新仓', async t => {
  for (const lateReceipt of [false, true]) await t.test(lateReceipt ? '旧仓发送中重新建仓' : '旧仓已送达后重新建仓', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const date = '2025-05-07';
    const now = () => Date.parse(date + 'T16:00:00+08:00');
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
      push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    publishTestHistory(store, symbol.tencentCode, date, 1);
    const old = store.saveWatchItem({ ...symbol, name: '重新建仓测试', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: '2025-04-21T10:00:00+08:00' });
    const stop = item => store.recordSignal({ targetKey: item.secid, targetKind: 'stock', targetName: item.name,
      price: 9, score: 32, action: 'sell', actionLabel: '吊灯卖出', confidence: 0,
      capturedAt: new Date(now()).toISOString(), dimensions: [], reasons: [], risks: [],
      levels: { quoteDate: date, quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'), watchId: item.id,
        decisionRevision: item.decisionRevision, marketHistoryRevision: 1, marketHistoryLastDate: date,
        decisionSettingsKey: decisionSettingsKey(store.settings()), activeStrategy: 'atr_vol_trend',
        decisionBasis: CHANDELIER_EXIT_BASIS }
    }, { forceHistory: true });
    const gate = Promise.withResolvers();
    t.after(gate.resolve);
    const delivered = [];
    const scanner = new MarketScanner(store, {}, { now }, { sendSignal: async signal => {
      delivered.push(signal.id);
      if (lateReceipt && delivered.length === 1) await gate.promise;
      return { sent: true };
    } });
    const first = stop(old);
    const firstPush = scanner.maybeAlert(first, null);
    assert.deepEqual(delivered, [first.id]);
    if (!lateReceipt) assert.equal(await firstPush, true);
    const flat = store.updateWatchPosition(old.id, { positionStatus: 'flat', expectedRevision: old.decisionRevision });
    const newHolding = store.updateWatchPosition(old.id, { positionStatus: 'holding', positionOpenedAt: '2025-05-06T10:00:00+08:00',
      costPrice: 10, holdingShares: 100, expectedRevision: flat.decisionRevision });
    const newStop = stop(newHolding);
    gate.resolve();
    if (lateReceipt) {
      assert.equal(await firstPush, true);
      assert.equal(store.getAlertState(symbol.secid, 'bark'), null, '迟到回执只写历史信号');
      assert.equal(store.getSignal(first.id).emailed, true);
    }
    assert.equal(await scanner.maybeAlert(newStop, null), true);
    const edited = store.updateWatchPosition(old.id, { positionStatus: 'holding', costPrice: 9.8, expectedRevision: newHolding.decisionRevision });
    assert.equal(await scanner.maybeAlert(stop(edited), null), false, '同一仓位改成本不重置去重');
    assert.deepEqual(delivered, [first.id, newStop.id]);
  });
});

test('简报优先展示吊灯退出，溢出的退出只补发给未覆盖的通道', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  for (const item of store.listWatchlist()) store.deleteWatchItem(item.id, item.decisionRevision);
  const date = '2025-05-07';
  const now = () => Date.parse(date + 'T16:00:00+08:00');
  const capturedAt = new Date(now()).toISOString();
  store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', smtp: { enabled: true },
    push: { bark: { enabled: true, deviceKey: 'fixture' } } });
  const levels = { quoteDate: date, quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'),
    decisionSettingsKey: decisionSettingsKey(store.settings()), marketHistoryRevision: 1, marketHistoryLastDate: date,
    quoteDependencies: [] };
  publishTestHistory(store, 'sh000001', date, 1);
  store.saveMarketSnapshot({ capturedAt, sessionPhase: 'closed', score: 50, action: 'hold', summary: '大盘',
    payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 3000, action: 'hold', score: 50, levels } } });
  const signals = ['600001', '600004', '600006', '600007', '600008', '600009', '600010', '600011', '600000'].map(code => {
    const sym = normalizeSymbol('SH' + code);
    publishTestHistory(store, sym.tencentCode, date, 1);
    const item = store.saveWatchItem({ ...sym, name: '保护测试' + code, preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 100 });
    return store.recordSignal({ targetKey: item.secid, targetName: item.name, targetKind: item.kind, price: 9,
      score: 32, action: 'sell', actionLabel: '吊灯卖出', confidence: 0, capturedAt, dimensions: [], reasons: [], risks: [],
      levels: { ...levels, watchId: item.id, decisionRevision: item.decisionRevision, activeStrategy: 'atr_vol_trend',
        decisionBasis: CHANDELIER_EXIT_BASIS }
    }, { forceHistory: true });
  });
  const smtpDigests = [], smtpIndividual = [], bark = [];
  let failBarkDigest = false;
  let failBarkSignal = false;
  const notifier = new NotificationService(store, {
    sendSummaryDigest: async (_market, rows) => { smtpDigests.push(rows.map(signal => signal.id)); },
    sendSignalAlert: async signal => { smtpIndividual.push(signal.id); return { sent: true }; }
  }, { fetchImpl: async (_url, request) => {
    const message = JSON.parse(request.body);
    bark.push(message);
    const digest = message.title.startsWith('【A股脉搏】');
    if (digest ? failBarkDigest : failBarkSignal) return Response.json({ code: 500, message: '发送失败' });
    return Response.json({ code: 200 });
  } });
  const exit = signals.at(-1);
  const ordinary = signals.slice(0, -1).map(signal => ({ ...signal, action: 'hold', actionLabel: '观望' }));
  const priority = await notifier.sendSummary(store.latestMarketSnapshot(), ordinary.concat(exit));
  assert.match(bark[0].body.split('\n')[1], new RegExp(exit.targetName));
  assert.equal(priority.signalIdsByChannel.bark.length, 8);
  assert.equal(priority.signalIdsByChannel.smtp.length, 9);

  const radarBars = tradingDays(30).slice(0, -1).concat(date).map(day => asBar([day, 1, 1, 1, 1, 100]));
  const scanner = new MarketScanner(store, {}, { now, collectDailyView: async sym => {
    publishTestHistory(store, sym.tencentCode, date, 1);
    return { bars: radarBars, aligned: true, quote: { price: 1, quoteDate: date, quoteObservedAt: levels.quoteObservedAt },
      marketHistoryRevision: 1, marketHistoryLastDate: date };
  } }, notifier);
  scanner.scanNow = async () => ({ targets: signals, errors: [] });
  failBarkSignal = true;
  assert.equal(await scanner.maybeAlert(exit, null), true, '首次只有邮件成功');
  const smtpState = store.getAlertState(exit.targetKey, 'smtp');
  const barkState = store.getAlertState(exit.targetKey, 'bark');
  assert.equal(smtpState.lastAlertAction, 'sell');
  assert.equal(barkState.lastAlertAction, '');
  assert.equal(barkState.failCount, 1);
  assert.ok(barkState.retryAfter > Date.now());
  failBarkSignal = false;
  assert.equal(await scanner.maybeAlert(exit, null, { channels: ['bark'] }), false, 'Bark 尚在独立退避中');
  store.saveAlertState({ ...barkState, retryAfter: Date.now() - 1 });
  const plan = store.savePlan({ label: '收盘', cronExpression: '10 15 * * 1-5' });
  failBarkSignal = true;
  const partial = await scanner.runCronPlan(plan, now());
  assert.equal(partial.lastStatus, 'partial');
  assert.match(partial.lastMessage, /吊灯退出补发失败.*bark/);
  assert.equal(smtpDigests.at(-1).length, 9);
  assert.equal(bark.at(-2).body.includes(exit.targetName), false, '第九个退出超出短简报容量');
  assert.match(bark.at(-1).title, new RegExp(exit.targetName));
  failBarkSignal = false;
  const deferred = await scanner.runCronPlan(partial, now());
  assert.equal(deferred.lastStatus, 'partial');
  assert.match(deferred.lastMessage, /吊灯退出补发等待重试.*bark/);
  assert.ok(bark.at(-1).title.startsWith('【A股脉搏】'), '退避期间只送达简报');

  store.saveAlertState({ ...store.getAlertState(exit.targetKey, 'bark'), retryAfter: Date.now() - 1 });
  const result = await scanner.runCronPlan(deferred, now());
  assert.equal(result.lastStatus, 'succeeded');
  assert.match(result.lastMessage, /已单独推送 1 条吊灯退出/);
  assert.match(bark.at(-1).title, new RegExp(exit.targetName), '超出的退出通过 Bark 单独送达');
  assert.equal(store.getAlertState(exit.targetKey, 'bark').lastAlertAction, 'sell');
  assert.equal(store.getAlertState(exit.targetKey, 'bark').failCount, 0);
  assert.deepEqual(smtpIndividual, [exit.id], '邮件此前已送达，本轮补发不再发送邮件');

  failBarkDigest = true;
  const messagesBefore = bark.length;
  const instant = await scanner.sendCurrentSummary('即时汇总');
  assert.deepEqual(instant.channels, ['smtp']);
  assert.equal(instant.fallbackCount, 0, 'Bark 已通过上一轮简报和补发拿到全部止损');
  assert.equal(bark.length, messagesBefore + 1);
  assert.deepEqual(smtpIndividual, [exit.id]);
});

test('同一通道的简报确认送达后，迟到的逐条失败保留成功回执', async t => {
  for (const timing of ['snapshot-current', 'snapshot-replaced', 'failure-first']) await t.test(timing, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const date = '2025-05-07';
    const now = () => Date.parse(date + 'T16:00:00+08:00');
    const capturedAt = new Date(now()).toISOString();
    const item = store.saveWatchItem({ ...symbol, name: '回执测试', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: '2025-05-06T10:00:00+08:00' });
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
      push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    for (const code of ['sh000001', symbol.tencentCode]) publishTestHistory(store, code, date, 1);
    const levels = { quoteDate: date, quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'), decisionSettingsKey: decisionSettingsKey(store.settings()),
      marketHistoryRevision: 1, marketHistoryLastDate: date, quoteDependencies: [] };
    store.saveMarketSnapshot({ capturedAt, sessionPhase: 'closed', score: 50, action: 'hold', summary: '大盘',
      payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 3000, action: 'hold', score: 50, levels } } });
    const observation = { targetKey: symbol.secid, targetName: item.name, targetKind: 'stock', price: 9.1,
      score: 32, action: 'sell', actionLabel: '卖出', confidence: 80, capturedAt, dimensions: [], reasons: [], risks: [],
      levels: { ...levels, watchId: item.id, decisionRevision: item.decisionRevision, activeStrategy: 'atr_vol_trend',
        decisionBasis: CHANDELIER_EXIT_BASIS, scanStartedAt: 1 } };
    const signal = store.recordSignal(observation);
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const summaryStarted = Promise.withResolvers(), finishSummary = Promise.withResolvers();
    const notifier = new NotificationService(store, {}, { fetchImpl: async (_url, request) => {
      if (JSON.parse(request.body).title.includes('回执并发简报')) {
        summaryStarted.resolve();
        await finishSummary.promise;
        return Response.json({ code: 200 });
      }
      started.resolve();
      await finish.promise;
      return Response.json({ code: 500, message: '逐条发送失败' });
    } });
    const scanner = new MarketScanner(store, {}, { now }, notifier);
    const individual = scanner.maybeAlert(signal, null);
    let summary;
    try {
      await started.promise;
      summary = scanner.sendCurrentSummary('回执并发简报');
      await summaryStarted.promise;
      if (timing !== 'snapshot-current') {
        const updated = store.recordSignal({ ...observation, levels: { ...observation.levels, scanStartedAt: 2 } });
        assert.notEqual(updated.id, signal.id);
      }
      if (timing === 'failure-first') {
        finish.resolve();
        await individual;
        assert.equal(store.getAlertState(symbol.secid, 'bark'), null, '旧观察的失败不为当前观察设置退避');
      }
      finishSummary.resolve();
      assert.deepEqual((await summary).signalIdsByChannel.bark, [signal.id]);
    } finally {
      finish.resolve();
      finishSummary.resolve();
      await Promise.all([individual, summary]);
    }
    const receipt = store.getAlertState(symbol.secid, 'bark');
    if (timing === 'snapshot-current') {
      assert.equal(receipt.lastAlertSignalId, signal.id);
      assert.equal(receipt.lastAlertAction, 'sell');
      assert.equal(receipt.failCount, 0);
      assert.equal(receipt.retryAfter, 0);
    } else {
      assert.equal(receipt, null, '历史回执不覆盖当前通道状态');
    }
    assert.deepEqual(store.signalDeliveryChannels(signal.id), ['bark']);
    assert.equal(store.getSignal(signal.id).emailed, true);
    assert.match(store.getSignal(signal.id).emailStatus, /已通过简报推送/);
  });
});

test('旧的聚合通知状态升级后独立保存各通道状态', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-alert-channels-'));
  const path = join(dir, 'data.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE alert_state (
    targetKey TEXT PRIMARY KEY, lastAction TEXT NOT NULL, lastScore INTEGER NOT NULL,
    lastAlertedAt INTEGER NOT NULL DEFAULT 0, lastAlertAction TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO alert_state (targetKey, lastAction, lastScore, lastAlertedAt, lastAlertAction)
  VALUES ('1.600000', 'sell', 32, 1234, 'sell');`);
  db.close();
  const store = new FinancialStore(path);
  try {
    assert.equal(store.getAlertState(symbol.secid).lastAlertedAt, 1234);
    assert.equal(store.getAlertState(symbol.secid, 'bark'), null);
    store.saveAlertState({ targetKey: symbol.secid, channel: 'smtp', lastAction: 'sell', lastScore: 32, lastAlertedAt: 2000, lastAlertAction: 'sell' });
    store.saveAlertState({ targetKey: symbol.secid, channel: 'bark', lastAction: 'sell', lastScore: 32, failCount: 1, retryAfter: 3000 });
  } finally {
    store.close();
  }
  const reopened = new FinancialStore(path);
  try {
    assert.equal(reopened.getAlertState(symbol.secid, 'smtp').lastAlertAction, 'sell');
    assert.equal(reopened.getAlertState(symbol.secid, 'bark').retryAfter, 3000);
    reopened.resetAlertFailures();
    assert.equal(reopened.getAlertState(symbol.secid, 'bark').failCount, 0);
    assert.equal(reopened.getAlertState(symbol.secid, 'smtp').lastAlertedAt, 2000);
  } finally {
    reopened.close();
  }
});

test('缺量日 K 到期普通重试，并可从同价格口径的备用原始日 K 补齐', async t => {
  const dates = tradingDays(80);
  const date = dates.at(-1);
  const createBars = (missingDate, volume) => dates.map(day => ({ date: day, open: 10, high: 10,
    low: day === date ? 9 : 9.9, close: day === date ? 9 : 10,
    volume: day === missingDate ? volume : 200 }));
  const quote = { price: 9, prevClose: 10, quoteDate: date, quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'),
    open: 10, high: 10, low: 9, volume: null };
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  let clock = Date.parse(date + 'T15:10:00+08:00'), volume = null, calls = 0;
  const history = new MarketHistory(store, () => clock, [{ id: 'primary',
    bars: async () => { calls++; return createBars(date, volume); }
  }]);
  const read = () => history.read({}, symbol, dates.length, { quote, requireCurrent: true });
  const first = await read();
  assert.equal(first.raw.at(-1).volume, null);
  const coldCalls = calls;
  volume = 200;
  clock = first.retryCoverageAt - 1;
  assert.equal((await read()).raw.at(-1).volume, null);
  assert.equal(calls, coldCalls);
  clock = first.retryCoverageAt;
  const repaired = await read();
  assert.equal(repaired.raw.at(-1).volume, 200);
  assert.equal(repaired.priceRevision, first.priceRevision + 1);
  assert.ok(calls > coldCalls);

  const missingDate = dates.at(-3);
  const otherStore = new FinancialStore(':memory:');
  t.after(() => otherStore.close());
  let backupCalls = 0;
  const primary = { id: 'primary', bars: async () => createBars(missingDate, null) };
  const wrongPrices = { id: 'different_basis', bars: async (_ctx, _symbol, { mode }) => mode === 'raw'
    ? createBars(missingDate, 900).map(bar => bar.date === missingDate ? { ...bar, low: 9.6 } : bar) : [] };
  const spare = { id: 'spare', bars: async (_ctx, _symbol, { mode }) => {
    if (mode !== 'raw') return [];
    backupCalls++;
    return createBars(missingDate, 200);
  } };
  const backupHistory = new MarketHistory(otherStore, () => clock, [primary, wrongPrices, spare]);
  const filled = await backupHistory.read({}, symbol, dates.length, { quote, requireCurrent: true, volumeFrom: dates[20] });
  assert.equal(filled.raw.find(bar => bar.date === missingDate).volume, 200);
  assert.ok(backupCalls > 0);
  assert.deepEqual(filled.sources, ['primary', 'primary'], '保留主源价格配对，只补成交量');
});

test('同日收盘盘口与零成交日 K 冲突时暂停，备用原始日 K 确认成交后恢复', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(80);
  const [previous, date] = dates.slice(-2);
  let clock = Date.parse(date + 'T15:10:00+08:00');
  const bars = volume => dates.map(day => day === date
    ? { date: day, open: 9, high: 9, low: 9, close: 9, volume }
    : { date: day, open: 10, high: 10.1, low: 9.9, close: 10, volume: 200 });
  let spareVolume, primaryOffline = false, primaryCalls = 0, spareCalls = 0;
  const history = new MarketHistory(store, () => clock, [
    { id: 'primary', bars: async () => {
      primaryCalls++;
      return primaryOffline ? [] : bars(0);
    } },
    { id: 'spare', bars: async (_context, _symbol, { mode }) => {
      if (mode !== 'raw') return [];
      spareCalls++;
      return spareVolume == null ? [] : bars(spareVolume);
    } }
  ]);
  const quote = { ...bars(null).at(-1), source: 'tencent-sandbox', price: 9, prevClose: 10, quoteDate: date,
    quoteObservedAt: Date.parse(date + 'T15:00:00+08:00') };
  const holdings = store.saveWatchItem({ ...symbol, name: '成交冲突测试', preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
  const read = () => history.read({}, symbol, dates.length, { quote, requireCurrent: true, volumeFrom: dates[20] });
  const stop = snapshot => evaluateLiveChandelierState({ item: store.watchItem(holdings.id), verifiedBars: snapshot.raw,
    calendarDates: dates, currentHistoryRevision: 'sandbox:' + snapshot.priceRevision, nowMs: clock });
  const cachedZero = await read();
  assert.equal(cachedZero.raw.at(-1).volume, 0);
  assert.equal(spareCalls, 0);
  store.updateWatchChandelierState(holdings.id, stop(cachedZero).persist);
  assert.equal(store.watchItem(holdings.id).stopLastFinalizedDate, date);

  quote.volume = 200;
  const pending = await read();
  assert.ok(spareCalls > 0, '出现矛盾时立即重查，不等待缺量冷却');
  assert.equal(pending.raw.at(-1).volume, null);
  assert.equal(pending.raw.at(-1).volumeConflict, true);
  assert.equal(pending.valid, true, '只有成交事实待核验');
  assert.equal(store.watchItem(holdings.id).stopLastFinalizedDate, null, '冲突使已越过该日的检查点失效');
  const risk = stop(pending);
  assert.equal(risk.triggered, false);
  assert.equal(risk.stopLastFinalizedDate, previous);
  assert.match(risk.gapReason, /成交证据冲突/);
  const count = primaryCalls;
  assert.equal((await read()).raw.at(-1).volume, null, '既有矛盾不能只用同一盘口声明消除');
  assert.equal(primaryCalls, count);

  primaryOffline = true;
  clock = pending.retryCoverageAt;
  const unresolved = await read();
  assert.equal(unresolved.raw.at(-1).volume, null);
  assert.equal(unresolved.raw.at(-1).volumeConflict, true);
  primaryOffline = false;
  clock = unresolved.retryCoverageAt;
  spareVolume = 200;
  const repaired = await read();
  assert.equal(repaired.raw.at(-1).volume, 200);
  assert.equal(Boolean(repaired.raw.at(-1).volumeConflict), false);
  assert.equal(stop(repaired).triggered, true);

  spareVolume = undefined;
  const nextDay = tradingDays(dates.length + 1).at(-1);
  clock = Date.parse(nextDay + 'T11:00:00+08:00');
  const retained = await read();
  assert.equal(retained.raw.at(-1).volume, 200, '原主源重复零成交且备用缺报，保留已核验的成交结论');
  assert.equal(retained.priceRevision, repaired.priceRevision);
  assert.deepEqual(retained.raw.at(-1).volumeResolution, {
    vendors: ['spare', 'tencent'], dissentingRawVendors: ['primary']
  });
  spareVolume = 0;
  const corrected = await history.read({}, symbol, dates.length, { force: true, requireCurrent: true, volumeFrom: dates[20] });
  assert.equal(corrected.raw.at(-1).volume, 0, '原支持方改报零成交后，按两家原始来源的新证据修订');
});

test('成交状态已确认后，强制重建仍采纳独立来源一致的成交量更正', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(16);
  const date = dates.at(-1);
  const now = () => Date.parse(date + 'T16:00:00+08:00');
  const base = dates.map(day => ({ date: day, open: 10, high: 10, low: 10, close: 10, volume: 200 }));
  const bars = volume => base.with(-1, { ...base.at(-1), volume });
  let primary = 0, backup = 200;
  const history = new MarketHistory(store, now, [
    { id: 'tencent', bars: async () => bars(primary) },
    { id: 'sina', bars: async (_ctx, _sym, { mode }) => mode === 'raw' ? bars(backup) : [] }
  ]);
  const quote = { ...base.at(-1), price: 10, prevClose: 10, quoteDate: date, source: 'tencent-sandbox',
    quoteObservedAt: Date.parse(date + 'T15:00:00+08:00') };
  const read = (volume, force = false) => history.read({}, symbol, dates.length,
    { quote: { ...quote, volume }, force, requireCurrent: true });
  const initial = await read(200);
  assert.equal(initial.raw.at(-1).volume, 200);
  assert.deepEqual(initial.raw.at(-1).volumeResolution.dissentingRawVendors, ['tencent']);
  primary = 900;
  assert.equal((await read(900, true)).raw.at(-1).volume, 200, '同一家供应商的盘口与日 K 不能确认新数量');
  backup = 900;
  const updated = await read(900, true);
  assert.equal(updated.raw.at(-1).volume, 900);
  assert.deepEqual(updated.raw.at(-1).volumeResolution.dissentingRawVendors, []);
  assert.ok(updated.priceRevision > initial.priceRevision);
});

test('收盘盘口报零且日 K 报有成交时，跨日及价格修订仍等待独立证据', async t => {
  for (const cached of [false, true]) await t.test(cached ? '已有定稿柱因盘口冲突待核验' : '次日单源下修一档日低', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const dates = tradingDays(81);
    const [previous, date, nextDay] = dates.slice(-3);
    const bars = dates.slice(0, -1).map(day => day === date
      ? { date: day, open: 9.1, high: 9.1, low: 9.1, close: 9.1, volume: 200 }
      : { date: day, open: 10, high: 10.1, low: 9.9, close: 10, volume: 200 });
    let clock = Date.parse(date + 'T15:10:00+08:00');
    let primaryAvailable = true;
    let spare;
    const history = new MarketHistory(store, () => clock, [
      { id: 'tencent', bars: async () => primaryAvailable ? bars : [] },
      { id: 'sina', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? spare ?? [] : [] }
    ]);
    const quote = { ...bars.at(-1), price: 9.1, prevClose: 10, name: '收盘冲突测试', quoteDate: date,
      quoteObservedAt: Date.parse(date + 'T15:00:00+08:00'), volume: 0, source: 'gateway-tencent', upstreamVendor: 'tencent' };
    const item = store.saveWatchItem({ ...symbol, name: quote.name, preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
      push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    const read = quote => history.read({}, symbol, bars.length, { quote, requireCurrent: true });
    if (cached) {
      const first = await read({ ...quote, quoteObservedAt: quote.quoteObservedAt - 60_000 });
      assert.equal(first.raw.at(-1).volume, 200, '收盘前的零成交盘口不作定稿证据');
      store.updateWatchChandelierState(item.id, evaluateLiveChandelierState({ item, verifiedBars: first.raw,
        calendarDates: dates, currentHistoryRevision: 'sandbox:' + first.priceRevision, nowMs: clock }).persist);
      assert.equal(store.watchItem(item.id).stopLastFinalizedDate, date);
      primaryAvailable = false;
    }
    const conflict = await read(quote);
    assert.equal(conflict.valid, true, '上游暂不可用时保留已核验的价格');
    assert.equal(conflict.raw.at(-1).volume, null);
    assert.equal(conflict.raw.at(-1).volumeConflict, true);
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, null);

    primaryAvailable = true;
    if (!cached) bars[bars.length - 1] = { ...bars.at(-1), low: 9.09 };
    clock = Date.parse(nextDay + 'T11:00:00+08:00');
    const live = { date: nextDay, price: 9.9, open: 9.8, high: 9.9, low: 9.7, close: 9.9, prevClose: 9.1,
      volume: 300, name: quote.name, quoteDate: nextDay, quoteObservedAt: clock };
    let sent = 0;
    const scanner = new MarketScanner(store, {}, { now: () => clock, collectTargetBundle: async () => {
      const current = await read(live);
      const replay = prepareDailyReplay({ rawBars: current.raw, adjustedBars: current.adjusted,
        kind: symbol.kind, allowCorporateActions: true });
      return { capturedAt: new Date(clock).toISOString(), quote: live, dailyKline: current.raw.concat(live), dailyKlineAligned: true,
        chandelierDailyKline: replay.windowAt(current.raw.length - 1, Infinity), marketHistoryRevision: current.priceRevision,
        marketHistoryLastDate: date, marketHistorySourceDomain: 'sandbox' };
    } }, { sendSignal: async () => { sent++; return { sent: true }; } });
    const pending = await scanner.scanSingleTarget(item.id);
    assert.equal(pending.action, 'hold');
    assert.match(pending.levels.dataPausedReason, /成交证据冲突/);
    const contested = store.readMarketHistory(symbol.tencentCode).raw.at(-1);
    assert.equal(contested.volumeConflict, true);
    if (!cached) {
      assert.equal(contested.low, 9.09);
      assert.equal(contested.volumeQuote, null, '旧盘口不用于修订后的价格口径');
    }
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, previous);
    assert.equal(sent, 0);

    clock = store.readMarketHistory(symbol.tencentCode).retryCoverageAt;
    live.quoteObservedAt = clock;
    spare = cached ? bars.with(-1, { ...bars.at(-1), volume: 0 }) : bars;
    const recovered = await scanner.scanSingleTarget(item.id);
    const finalized = store.readMarketHistory(symbol.tencentCode).raw.at(-1);
    assert.equal(Boolean(finalized.volumeConflict), false);
    assert.equal(finalized.volume, cached ? 0 : 200);
    assert.equal(recovered.action, cached ? 'hold' : 'sell', '确认零成交跳过止损，确认有成交才使用该收盘价');
    assert.equal(sent, cached ? 0 : 1);
  });
});

test('新持仓的 ATR 锚点成交未知时暂停，补齐建仓前成交证据后恢复', async t => {
  for (const conflict of [false, true]) await t.test(conflict ? '成交冲突' : '上游缺量', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const dates = tradingDays(85);
    const [anchorDate, entryDate, exitDate] = dates.slice(-3);
    let checkingDate = anchorDate;
    let clock = Date.parse(anchorDate + 'T15:10:00+08:00');
    const market = collector(store, async () => offline, () => clock);
    const raw = dates.map(date => date === exitDate
      ? { date, open: 9.3, high: 9.35, low: 9.25, close: 9.25, volume: 200 }
      : { date, open: 10, high: 10.1, low: 9.9, close: 10, volume: 200 });
    const index = dates.map(date => ({ date, open: 3000, close: 3000, high: 3010, low: 2990, volume: 1000 }));
    let backupAvailable = false;
    let backupReads = 0;
    const through = bars => bars.filter(bar => bar.date <= checkingDate);
    market.history.configure({ sources: [
      { id: 'tencent', bars: async (_ctx, sym) => sym.kind === 'index' ? through(index) : through(conflict ? raw :
        raw.map(bar => bar.date === anchorDate ? { ...bar, volume: null } : bar)) },
      { id: 'sina', bars: async (_ctx, sym, { mode }) => {
        if (mode !== 'raw') return [];
        if (sym.kind === 'index') return through(index);
        backupReads++;
        return backupAvailable ? through(raw) : [];
      } }
    ] });
    const quote = volume => ({ ...raw.find(bar => bar.date === checkingDate), price: raw.find(bar => bar.date === checkingDate).close,
      volume, prevClose: 10, name: '建仓锚点测试', quoteDate: checkingDate, source: 'tencent-sandbox',
      quoteObservedAt: Date.parse(checkingDate + 'T15:00:00+08:00') });
    const initial = await market.history.read({}, symbol, 260, { quote: quote(conflict ? 0 : null), requireCurrent: true });
    assert.equal(initial.raw.at(-1).volume, null);
    assert.equal(Boolean(initial.raw.at(-1).volumeConflict), conflict);
    const item = store.saveWatchItem({ ...symbol, name: quote(200).name, preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 100, positionOpenedAt: entryDate + 'T10:00:00+08:00' });
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
      push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    market.fetchTencentQuote = async () => quote(200);
    let sent = 0;
    const scanner = new MarketScanner(store, {}, market, { sendSignal: async () => { sent++; return { sent: true }; } });

    checkingDate = entryDate;
    clock = Date.parse(entryDate + 'T15:10:00+08:00');
    const beforeFirstScan = backupReads;
    await scanner.scanSingleTarget(item.id);
    const waiting = store.watchItem(item.id);
    assert.equal(waiting.stopStage, 'pending_init');
    assert.equal(waiting.stopInitPrice, null);
    assert.ok(backupReads > beforeFirstScan, '首次扫描会尝试从备用源补齐建仓前的成交量');
    if (conflict) {
      store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: item.positionOpenedAt,
        stopInitPrice: 9.6, stopEffectivePrice: 9.6, stopStage: 'init', stopLastFinalizedDate: entryDate,
        stopHistoryRevision: waiting.stopHistoryRevision, stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.2, peakHigh: 10 }) });
    }
    checkingDate = exitDate;
    clock = Date.parse(exitDate + 'T15:10:00+08:00');
    const paused = await scanner.scanSingleTarget(item.id);
    assert.equal(paused.action, 'hold');
    assert.match(paused.levels.dataPausedReason, /日 K 成交(证据冲突|量未核验)/);
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, null);
    assert.equal(sent, 0);

    clock = store.readMarketHistory(symbol.tencentCode).retryCoverageAt;
    backupAvailable = true;
    const recovered = await scanner.scanSingleTarget(item.id);
    assert.equal(recovered.action, 'sell');
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, exitDate);
    assert.equal(sent, 1);
  });
});

test('原始日 K 成交状态相反时保留价格证明，所有策略暂停卖出', async t => {
  for (const mode of ['网关双源冷采集', '已有双源价格证明，次日单源改报成交', '盘口与日 K 冲突与普通止损']) await t.test(mode, async t => {
    const dual = mode !== '盘口与日 K 冲突与普通止损';
    const warm = mode === '已有双源价格证明，次日单源改报成交';
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const dates = tradingDays(81);
    const [date, nextDate] = dates.slice(-2);
    const quoteDate = dual ? nextDate : date;
    let nowMs = Date.parse(quoteDate + (dual ? 'T11:00:00+08:00' : 'T16:00:00+08:00'));
    const now = () => nowMs;
    const clock = Date.parse(quoteDate + (dual ? 'T11:00:00+08:00' : 'T15:00:00+08:00'));
    const raw = dates.slice(0, -1).map(day => day === date
      ? { date: day, open: 9.1, high: 9.1, low: 9.1, close: 9.1, volume: dual && !warm ? 200 : 0 }
      : { date: day, open: 10, high: 10.1, low: 9.9, close: 10, volume: 200 });
    const index = normalizeSymbol('sh000001', 'index');
    const shBars = raw.map(bar => ({ ...bar, open: 3000, close: 3000, high: 3010, low: 2990, volume: 1000 }));
    const market = collector(store, async () => offline, now);
    if (dual) store.syncMarketMode('gateway');
    let backupReads = 0;
    market.history.configure({ sourceDomain: dual ? 'gateway' : 'sandbox', sources: [
      { id: 'tencent', bars: async (_ctx, sym) => sym.kind === 'index' ? shBars : raw },
      { id: 'sina', bars: async (_ctx, sym, { mode }) => {
        if (mode !== 'raw' || !dual) return [];
        if (sym.kind === 'index') return shBars;
        backupReads++;
        return raw.with(-1, { ...raw.at(-1), volume: 0 });
      } }
    ] });
    if (warm) {
      const nextSession = nowMs;
      nowMs = Date.parse(date + 'T16:00:00+08:00');
      const confirmed = await market.history.read({}, symbol, 260, { requireCurrent: true });
      assert.deepEqual(confirmed.finalizedVendors, ['tencent', 'sina']);
      assert.equal(confirmed.raw.at(-1).volume, 0);
      nowMs = nextSession;
      raw[raw.length - 1] = { ...raw.at(-1), volume: 200 };
    }
    const item = store.saveWatchItem({ ...symbol, name: '共用成交闸门测试', preferredStrategy: dual ? 'atr_vol_trend' : 'rsrs',
      positionStatus: 'holding', holdingShares: 100, costPrice: 10, stopLossPrice: 9.5, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
    market.fetchTencentQuote = async () => ({ ...(dual ? { open: 9.8, high: 9.95, low: 9.7, price: 9.95, prevClose: 9.1 } :
      { ...raw.at(-1), price: 9.1, prevClose: 10 }), volume: 200, name: item.name, source: 'tencent-sandbox',
      quoteDate, quoteObservedAt: clock });
    store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
      push: { bark: { enabled: true, deviceKey: 'fixture' } } });
    if (!dual) {
      const sh = await market.history.read({}, index, 80, { requireCurrent: true });
      const levels = { quoteDate, quoteObservedAt: clock, decisionSettingsKey: decisionSettingsKey(store.settings()),
        marketHistoryRevision: sh.priceRevision, marketHistoryLastDate: date, quoteDependencies: [] };
      store.saveMarketSnapshot({ capturedAt: new Date(now()).toISOString(), sessionPhase: 'closed', score: 50, action: 'hold', summary: '大盘',
        payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 3000, action: 'hold', score: 50, levels } } });
    }
    let sent = 0;
    const previousBackupReads = backupReads;
    const scanner = new MarketScanner(store, {}, market, { sendSignal: async () => { sent++; return { sent: true }; } });
    const signal = await scanner.scanSingleTarget(item.id);
    const snapshot = store.readMarketHistory(symbol.tencentCode);
    if (dual) assert.deepEqual(snapshot.finalizedVendors, ['tencent', 'sina']);
    assert.equal(snapshot.raw.at(-1).volume, null);
    assert.equal(snapshot.raw.at(-1).volumeConflict, true);
    assert.equal(signal.action, 'hold');
    assert.match(signal.levels.dataPausedReason, /日 K 成交证据冲突/);
    if (warm) assert.ok(backupReads > previousBackupReads, '复用旧价格证明时仍重新请求独立成交证据');
    assert.equal(sent, 0);
  });
});

test('同日历史换版后，全量扫盘返回当前暂停诊断而非旧卖出快照', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  for (const item of store.listWatchlist()) store.deleteWatchItem(item.id, item.decisionRevision);
  const dates = tradingDays(82);
  const [previous, date] = dates.slice(-2);
  const now = () => Date.parse(date + 'T16:00:00+08:00');
  const quoteObservedAt = Date.parse(date + 'T15:00:00+08:00');
  const capturedAt = new Date(now()).toISOString();
  const raw = dates.map(day => day === date
    ? { date: day, open: 9.1, close: 9.1, high: 9.1, low: 9.1, volume: 200 }
    : { date: day, open: 10, close: 10, high: 10.1, low: 9.9, volume: 200 });
  const index = normalizeSymbol('sh000001', 'index');
  const shBars = raw.map(bar => ({ ...bar, open: 3000, close: 3000, high: 3010, low: 2990 }));
  store.publishMarketHistory(index, { kind: 'index', raw: shBars, adjusted: shBars, priceRevision: 1, revisionDates: [] });
  store.publishMarketHistory(symbol, { kind: 'stock', raw, adjusted: raw, priceRevision: 1, revisionDates: [] });
  const item = store.saveWatchItem({ ...symbol, name: '扫盘版本测试', preferredStrategy: 'atr_vol_trend', positionStatus: 'holding',
    costPrice: 10, holdingShares: 100, positionOpenedAt: dates[20] + 'T10:00:00+08:00' });
  store.saveSettings({ alertOnWatchlistSignal: true, alertMinLevel: 'actionable', llm: { enabled: false },
    push: { bark: { enabled: true, deviceKey: 'fixture' } } });
  let sent = 0;
  const scanner = new MarketScanner(store, {}, { now, collectMarketOverview: async () => ({ capturedAt, marketDate: date,
    marketDateSource: 'live_quote', shKline: shBars, marketHistoryRevision: 1, marketHistoryLastDate: date,
    indices: [{ ...shBars.at(-1), secid: index.secid, code: index.code, price: 3000, quoteDate: date, quoteObservedAt, pctChange: 0 }] }),
    collectTargetBundle: async () => {
      const snapshot = store.readMarketHistory(symbol.tencentCode);
      return { capturedAt, quote: { ...raw.at(-1), price: 9.1, prevClose: 10, name: item.name, quoteDate: date, quoteObservedAt },
        dailyKline: snapshot.raw, dailyKlineAligned: true, chandelierDailyKline: snapshot.raw,
        marketHistoryRevision: snapshot.priceRevision, marketHistoryLastDate: date };
    }
  }, { sendSignal: async () => { sent++; return { sent: true }; } });
  const previousScan = (await scanner.scanNow()).targets[0];
  assert.equal(previousScan.action, 'sell');
  store.publishMarketHistory(symbol, { kind: 'stock', raw: raw.with(-2, { ...raw.at(-2), volume: null, volumeConflict: true }),
    adjusted: raw, priceRevision: 2, revisionDates: [previous] });
  const scan = await scanner.scanNow();
  assert.match(scan.errors[0].error, /日 K 成交证据冲突/);
  assert.equal(scan.targets[0].action, 'hold');
  assert.equal(scan.targets[0].levels.marketHistoryRevision, 2);
  assert.notEqual(scan.targets[0].id, previousScan.id);
  assert.equal(store.getSignal(previousScan.id).action, 'sell');
  assert.equal(sent, 1);
});

test('没有取得新行情的补量重试保留价格版本，收到冲突价格仍拒收', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(80);
  const date = dates.at(-1);
  let clock = Date.parse(date + 'T15:10:00+08:00'), unavailable = false, conflict = false, calls = 0;
  const bars = dates.map(day => ({ date: day, open: 10, high: 10,
    low: day === date ? 9 : 9.9, close: day === date ? 9 : 10, volume: day === date ? null : 200 }));
  const quote = { ...bars.at(-1), price: 9, prevClose: 10, quoteDate: date,
    quoteObservedAt: Date.parse(date + 'T15:00:00+08:00') };
  const history = new MarketHistory(store, () => clock, [{ id: 'daily', bars: async () => {
    calls++;
    if (unavailable) throw new Error('上游暂不可用');
    return conflict ? bars.with(-1, { ...bars.at(-1), close: 9.8 }) : bars;
  } }]);
  const read = () => history.read({}, symbol, dates.length, { quote, requireCurrent: true });
  const initial = await read();
  clock = initial.retryCoverageAt;
  unavailable = true;
  const pending = await read();
  assert.equal(pending.raw.at(-1).close, 9);
  assert.equal(pending.raw.at(-1).volume, null);
  assert.equal(pending.priceRevision, initial.priceRevision);
  assert.ok(store.acceptsMarketHistoryRevision(symbol.tencentCode, initial.priceRevision, date, clock, []));
  assert.ok(pending.retryCoverageAt > clock);
  const lastCalls = calls;
  await read();
  assert.equal(calls, lastCalls);

  unavailable = false;
  conflict = true;
  clock = pending.retryCoverageAt;
  await assert.rejects(read, { code: 'data_unavailable' });
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
});
