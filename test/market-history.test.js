import assert from 'node:assert/strict';
import { createLegacyMinuteArchive, seedLegacyMinuteBar, countLegacyMinuteBars } from '../test-support/legacyMinuteArchive.js';
import { withFixtureWitness, finalizedTestHistory, publishTestHistory, testHistoryLevels, testSignalLevels } from './fixtures/published-daily.mjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compareAllStrategies } from '../src/backtester.js';
import { buildDailyReviewSnapshot } from '../src/dailyReview.js';
import { computeTechnicalSnapshot } from '../src/indicators.js';
import { AppError, MARKET_VERIFICATION_REQUIRED, normalizeSymbol, normalizeTradableSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { EXCHANGE_PRICE_LIMITS } from '../src/market/exchangeRules.js';
import { createGatewayDailySources } from '../src/market/gatewaySources.js';
import { prepareDailyReplay } from '../src/market/replay.js';
import { MarketHistory, extractSegmentedHistory, isPositionHistoryUsable, marketBasisBreaks, marketHistoryVersion } from '../src/market/history.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { NotificationService } from '../src/notifier.js';
import { priceTick } from '../src/priceBasis.js';
import { evaluateLiveChandelierState, holdingValuationStatus } from '../src/positionRisk.js';
import { MarketScanner } from '../src/scanner.js';
import { evaluateSignalScorecard } from '../src/scorecard.js';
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
test('行情网关随包交易规则与 Node 使用的规则一致', async () => {
  const path = new URL('../services/market-gateway/app/market_rules.json', import.meta.url);
  const rules = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(rules.holidays, builtInExchangeHolidays());
  assert.deepEqual(rules.limits, EXCHANGE_PRICE_LIMITS);
  for (const kind of ['stock', 'etf', 'index']) assert.equal(rules.ticks[kind], priceTick(kind));
});

function collector(store, get, now, { fixtureWitness = false } = {}) {
  const market = new SandboxMarketCollector({ withResident: (_sandbox, run) => run({ context: { request: { get } } }) }, store, { now });
  if (fixtureWitness) market.history.configure({ sources: withFixtureWitness(market.history.sources) });
  return market;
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
    await assert.rejects(() => history.read({}, index, 5), { code: 'data_unavailable' });
    store.publishMarketHistory(index, { kind: 'index', raw, adjusted: raw, priceRevision: 0, revisionDates: [] });
    assert.equal(marketHistoryVersion(store.readMarketHistory(index.tencentCode), dates.at(-1)), null);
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
    if (!url.startsWith('https://proxy.finance.qq.com/') || !url.includes('newfqkline')) return offline;
    const params = new URL(url).searchParams.get('param').split(',');
    assert.equal(params.length, 6);
    adjustments.add(params[5]);
    requests++;
    return tencent(rows);
  }, () => Date.parse(checkDate + 'T12:00:00+08:00'), { fixtureWitness: true });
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
  }, () => clock, { fixtureWitness: true });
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
    createLegacyMinuteArchive(store.db);
    for (const security of [symbol, other]) seedLegacyMinuteBar(store.db, security.secid, asBar(day(before)));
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
    assert.equal(countLegacyMinuteBars(store.db, symbol.secid), 0);
    assert.equal(countLegacyMinuteBars(store.db, other.secid), 1);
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
  const create = () => new MarketHistory(store, () => now, withFixtureWitness([source]));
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
    createLegacyMinuteArchive(store.db);
    seedLegacyMinuteBar(store.db, symbol.secid, raw[2]);
    postRebase = false;
    await assert.rejects(history.read({}, symbol, 6), { code: 'data_unavailable' });
    assert.equal(countLegacyMinuteBars(store.db, symbol.secid), 1);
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
    withFixtureWitness([{ id: 'fixture', bars: async () => rows.map(date => asBar(day(date))) }]));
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
  const history = new MarketHistory(store, () => now, withFixtureWitness([{
    id: 'fixture', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? raw : adjusted
  }]));
  await history.read({}, symbol, 3, { quote: { price: 10, prevClose: 10, quoteDate: stopped, quoteObservedAt: now, volume: 0 } });
  assert.deepEqual(store.marketReferences(symbol.tencentCode, stopped), []);
  now = Date.parse(`${stopped}T15:10:00+08:00`);
  await assert.rejects(history.read({}, symbol, 3), { code: 'data_unavailable' });
  assert.deepEqual(store.marketReferences(symbol.tencentCode, stopped), []);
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
  await assert.rejects(history.read({}, symbol, 3, { quote }), /等待两家独立行情源确认/);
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
  const now = Date.parse(`${today}T10:00:00+08:00`);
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
  await assert.rejects(history.read({}, symbol, 3, { quote }), /等待两家独立行情源确认/);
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
  history.configure({ sources: withFixtureWitness(history.sources) });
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
      if (!through && mode === 'raw') return raw.slice(-1);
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
  independent = false;
  lookedUp.length = 0;
  const restarted = new MarketHistory(store, () => now, history.sources);
  const reused = await restarted.read({}, symbol, 4, { requireCurrent: true });
  assert.equal(reused.valid, true);
  assert.deepEqual(reused.exRightBoundaryProofs, result.exRightBoundaryProofs);
  assert.deepEqual(reused.exRightBoundaryProofs[olderExDate].rawVendors, ['primary', 'backup']);
  assert.deepEqual(reused.unverifiedBoundaryDates, [olderExDate]);
  assert.deepEqual(lookedUp, []);

  const original = raw[1];
  raw[1] = asBar(day(olderExDate, 10.1));
  now += 6 * 60_000;
  await assert.rejects(restarted.read({}, symbol, 4, { requireCurrent: true }), { message: new RegExp(olderExDate) });
  raw[1] = original;
  await restarted.read({}, symbol, 4, { requireCurrent: true });

  now += 6 * 60_000;
  lateOnly = true;
  await assert.rejects(restarted.read({}, symbol, 4), { code: 'data_unavailable' });
  const retained = store.readMarketHistory(symbol.tencentCode);
  assert.deepEqual(retained.verifiedSegments, JSON.parse(JSON.stringify(reused.verifiedSegments)));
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
      if (provider === 'sina' && mode === 'raw') bars = through === olderExDate ? raw.slice(0, 2) : raw.slice(-1);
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
  const history = new MarketHistory(store, () => now, withFixtureWitness([{
    id: 'fixture', bars: async () => rows.map(date => asBar(day(date)))
  }]));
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
    withFixtureWitness([{ id: 'fixture', bars: async (_context, _sym, { mode }) => after ? (mode === 'qfq' ? adjusted : raw) : raw.slice(0, 3) }]));
  try {
    await history.read({}, symbol, 3, { requireCurrent: true });
    const anotherSymbol = '1.601398';
    createLegacyMinuteArchive(store.db);
    seedLegacyMinuteBar(store.db, symbol.secid, raw[1]);
    seedLegacyMinuteBar(store.db, anotherSymbol, raw[1]);
    after = true;
    const next = await history.read({}, symbol, 4, { requireCurrent: true });
    assert.equal(next.lastStockRebaseDate, exDate);
    assert.equal(countLegacyMinuteBars(store.db, symbol.secid), 0);
    assert.equal(countLegacyMinuteBars(store.db, anotherSymbol), 1);
  } finally { store.close(); }
});

test('回测缺少预期最新收盘日时暂停，数据补齐后恢复', async () => {
  const [before, today] = tradingDays(2);
  const store = new FinancialStore(':memory:');
  let rows = [day(before)];
  let time = Date.parse(`${today}T10:00:00+08:00`);
  const market = collector(store, async url => url.includes('fqkline') ? tencent(rows) : offline,
    () => time, { fixtureWitness: true });
  market.fetchQuoteWithFallback = async () => ({ name: '回测标的' });
  try {
    await market.collectDailyHistory(symbol);
    time = Date.parse(`${today}T16:00:00+08:00`);
    await assert.rejects(market.collectBacktestHistory(symbol), { code: 'data_unavailable' });
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    rows.push(day(today));
    const fresh = await market.collectBacktestHistory(symbol);
    assert.equal(fresh.rawBars.at(-1).date, today);
    assert.ok(fresh.historyVersion);
  } finally { store.close(); }
});

test('同一收盘日缩为近窗再补回长窗，不能重用原长窗的回测版本', async () => {
  const dates = tradingDays(381);
  const nextDay = dates.pop();
  const lastDate = dates.at(-1);
  const revisedDate = dates.at(-330);
  let now = Date.parse(`${lastDate}T16:00:00+08:00`);
  let revisedClose = 10;
  const store = new FinancialStore(':memory:');
  try {
    const history = new MarketHistory(store, () => now, withFixtureWitness([{
      id: 'fixture', bars: async (_context, _symbol, { limit }) =>
        dates.slice(-limit).map(date => asBar(day(date, date === revisedDate ? revisedClose : 10)))
    }]));
    const original = await history.read({}, symbol, 360, { requireCurrent: true });
    const item = store.saveWatchItem({ ...symbol, name: '旧收益重验' });
    const signalDate = dates.at(-331);
    const signal = record(store, item, signalDate);
    store.updateSignalEvaluation(signal.id, { evalRet1d: 0,
      evaluationEvidence: { evalRet1d: { baseDate: signalDate, endDate: revisedDate } } });
    assert.equal(store.listEvaluatedSignals().length, 1);
    now = Date.parse(`${nextDay}T10:00:00+08:00`);
    const recent = await history.read({}, symbol, 260, { requireCurrent: true, recent: true });
    assert.equal(recent.raw.length, 260);
    assert.equal(recent.priceRevision, original.priceRevision);
    assert.equal(store.acceptsMarketHistoryRevision(symbol.tencentCode, original.priceRevision, lastDate, now, []), true);

    revisedClose = 10.1;
    const restored = await history.read({}, symbol, 360, { requireCurrent: true });
    assert.equal(restored.raw[0].date, original.raw[0].date);
    assert.equal(restored.raw.at(-1).date, original.raw.at(-1).date);
    assert.equal(restored.raw.find(bar => bar.date === revisedDate).close, 10.1);
    assert.notEqual(marketHistoryVersion(restored), marketHistoryVersion(original));
    assert.equal(restored.priceRevision, recent.priceRevision);
    assert.ok(restored.restoredHistoryDates.includes(revisedDate));
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, null);
    assert.equal(store.listEvaluatedSignals().length, 0);
    await evaluateSignalScorecard(store, {
      async collectDailyHistory(instrument, limit = 260) {
        const result = await history.read({}, instrument, limit, { requireCurrent: true });
        return { raw: result.raw.slice(-limit), adjusted: result.adjusted.slice(-limit), historyVersion: marketHistoryVersion(result) };
      }
    }, { nowMs: now });
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, 1);
  } finally { store.close(); }
});

test('补回被裁剪的日 K 时只撤销范围相交的旧持仓风控', async t => {
  const dates = tradingDays(430);
  const today = dates.pop();
  const finalized = dates.at(-1), amendedDate = dates.at(-300);
  for (const [name, opened, affectsPeak, affectsStop, restoreOnScan] of [
    ['建仓后高点被更正', dates.at(-340), true, true],
    ['只补回吊灯初始 ATR 窗口', dates.at(-245), false, true],
    ['补回数据早于本次持仓依赖区间', dates.at(-130), false, false],
    ['扫盘取回依赖行情后同次重算峰值和吊灯', dates.at(-340), true, false, true]
  ]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let now = Date.parse(`${finalized}T16:00:00+08:00`);
    let amended = false;
    const market = collector(store, async () => offline, () => now);
    market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { limit }) {
      return dates.slice(-limit).map(date => ({ ...asBar(day(date)), high:
        instrument.kind === 'stock' && !amended && date === amendedDate ? 11 : 10.2 }));
    } })) });
    const history = market.history;
    const before = await history.read({}, symbol, 420, { requireCurrent: true });
    const item = store.saveWatchItem({ ...symbol, name: '持仓历史恢复', preferredStrategy: 'atr_vol_trend', positionStatus: 'holding',
      holdingShares: 100, costPrice: 10, positionOpenedAt: `${opened}T10:00:00+08:00` });
    store.updateWatchPeakPrice(item.id, affectsPeak ? 11 : 10.2);
    if (!restoreOnScan) store.updateWatchChandelierState(item.id, { stopInitPrice: 9.4, stopEffectivePrice: affectsPeak ? 10.4 : 9.4,
      stopStage: affectsPeak ? 'chandelier' : 'init', stopAnchorBasisAt: item.positionOpenedAt,
      stopLastFinalizedDate: finalized, stopHistoryRevision: `sandbox:${before.priceRevision}`,
      stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.3, peakHigh: affectsPeak ? 11 : 10.2 }) });
    now = Date.parse(`${today}T10:05:00+08:00`);
    const near = await history.read({}, symbol, 260, { requireCurrent: true, recent: true });
    assert.ok(near.raw[0].date > amendedDate);
    const previousSignal = record(store, item, today, 'sell', now);
    assert.equal(store.isCurrentSignal(previousSignal), true);

    amended = true;
    const scan = async () => {
      market.fetchTencentQuote = async () => ({ ...asBar(day(today)), name: item.name, quoteDate: today,
        quoteObservedAt: now, price: 10, prevClose: 10 });
      await new MarketScanner(store, {}, market, {}).scanSingleTarget(item.id);
      const rebuilt = store.watchItem(item.id);
      assert.equal(rebuilt.peakPrice, 10.2);
      assert.equal(rebuilt.peakNeedsReview, 0);
      assert.equal(rebuilt.stopLastFinalizedDate, finalized);
      assert.ok(rebuilt.stopEffectivePrice < 10);
      assert.equal(rebuilt.decisionRevision, item.decisionRevision);
    };
    if (restoreOnScan) {
      await scan();
      assert.equal(store.isCurrentSignal(previousSignal), false);
      assert.ok(store.readMarketHistory(symbol.tencentCode).priceRevision > near.priceRevision);
      return;
    }
    const restored = await history.read({}, symbol, 420, { requireCurrent: true });
    assert.equal(restored.raw.find(bar => bar.date === amendedDate).high, 10.2);
    assert.equal(restored.priceRevision, near.priceRevision + Number(affectsPeak || affectsStop));
    assert.equal(store.readMarketHistory(symbol.tencentCode).priceRevision, restored.priceRevision);
    const holding = store.watchItem(item.id);
    assert.equal(Boolean(holding.peakNeedsReview), affectsPeak);
    assert.equal(holding.stopLastFinalizedDate, affectsStop ? null : finalized);
    assert.equal(holding.decisionRevision, item.decisionRevision);
    assert.equal(store.isCurrentSignal(previousSignal), !(affectsPeak || affectsStop));
    if (affectsPeak) await scan();
  });
});

test('长窗缺前复权时重验近窗，网关仍要求最新收盘的独立证明', async t => {
  const dates = tradingDays(361);
  const latest = dates.at(-1);
  const now = () => Date.parse(`${latest}T16:00:00+08:00`);
  for (const sourceDomain of ['sandbox', 'gateway']) await t.test(sourceDomain, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'finsoft-price-conflict-'));
    const file = join(dir, 'history.sqlite');
    let store = new FinancialStore(file);
    let missingAdjusted = false;
    let missingLatest = false;
    let conflicting = false;
    let backupOffline = false;
    const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode, limit }) {
      if (backupOffline && id === 'two') return [];
      if (missingAdjusted && mode === 'qfq' && limit > 300) return [];
      const available = missingLatest ? dates.slice(0, -1) : dates;
      return available.slice(-limit).map(date => asBar(day(date, conflicting && id === 'two' && date === latest ? 10.1 : 10)));
    } }));
    try {
      const history = new MarketHistory(store, now, sources, { sourceDomain });
      await history.read({}, symbol, 260, { requireCurrent: true, recent: true });
      missingAdjusted = true;
      const recent = await history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
      assert.equal(recent.archiveLimited, true);
      assert.equal(recent.raw.length, 260);
      assert.equal(recent.raw.at(-1).date, latest);
      if (sourceDomain === 'gateway') assert.deepEqual(recent.finalizedVendors, ['one', 'two']);
      assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);

      conflicting = true;
      await assert.rejects(history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 }), /行情源价格冲突/);
      assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
      assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, sourceDomain).map(row => ({ ...row })),
        [{ date: latest, mode: 'raw' }]);
      store.close();
      store = new FinancialStore(file);
      const restarted = new MarketHistory(store, now, sources, { sourceDomain });
      backupOffline = true;
      await assert.rejects(restarted.read({}, symbol, 260, { requireCurrent: true, recent: true }), /行情源价格冲突/);
      assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);

      backupOffline = false;
      conflicting = false;
      const recovered = await restarted.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
      assert.equal(recovered.priceRevision, recent.priceRevision);
      assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, sourceDomain), []);

      missingLatest = true;
      await assert.rejects(restarted.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 }),
        { code: 'data_unavailable' });
      assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });
});

test('新交易日的短回测可回退到足量近窗，旧长窗缓存不影响绑定', async () => {
  const dates = tradingDays(405);
  let latest = dates.at(-2);
  let shortOnly = false;
  const calls = [];
  const root = await mkdtemp(join(tmpdir(), 'finsoft-short-backtest-'));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
    collectorFactory: (_sandbox, store) => {
      const market = collector(store, async () => offline, () => Date.parse(`${latest}T16:00:00+08:00`));
      market.fetchQuoteWithFallback = async () => ({ name: '短窗回测' });
      market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { limit }) {
        if (instrument.kind === 'stock') calls.push(limit);
        const cap = shortOnly && instrument.kind === 'stock' ? Math.min(limit, 260) : limit;
        return dates.filter(date => date <= latest).slice(-cap).map(date => asBar(day(date)));
      } })) });
      return market;
    } });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
    const long = await post('/api/backtest/run', { code: symbol.code, days: 300 });
    assert.equal(long.status, 200);
    assert.equal((await long.json()).period.tradingDays, 300);
    assert.ok(app.store.readMarketHistory(symbol.tencentCode).raw.length > 260);

    latest = dates.at(-1);
    shortOnly = true;
    calls.length = 0;
    const short = await post('/api/backtest/run', { code: symbol.code, days: 180 });
    const result = await short.json();
    assert.equal(short.status, 200, JSON.stringify(result));
    assert.equal(result.period.tradingDays, 180);
    assert.equal(result.period.endDate, latest);
    assert.equal(result.canBind, true);
    assert.ok(result.results.some(strategy => strategy.bindingToken));
    const saved = app.store.readMarketHistory(symbol.tencentCode);
    assert.equal(saved.valid, true);
    assert.equal(saved.raw.length, 260);
    assert.ok(calls.some(limit => limit > 262) && calls.some(limit => limit <= 262));
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('旧大盘信号的评分和交易日历共用已补回的上证长窗', async t => {
  const dates = tradingDays(381);
  const nextDay = dates.pop();
  const date = dates.at(-1);
  const signalDate = dates.at(-331);
  const endDate = dates.at(-330);
  let now = Date.parse(`${date}T16:00:00+08:00`);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const benchmark = normalizeSymbol('SH000001', 'index');
  const history = new MarketHistory(store, () => now, withFixtureWitness([{ id: 'fixture', bars: async (_context, _symbol, { limit }) =>
    dates.slice(-limit).map(dayDate => asBar(day(dayDate, dayDate === endDate ? 10.1 : 10))) }]));
  await history.read({}, benchmark, 360, { requireCurrent: true });
  const signal = store.recordSignal({ targetKey: 'MARKET', targetName: '大盘', targetKind: 'market',
    action: 'buy', actionLabel: '买入', price: 10, score: 75, confidence: 80, dimensions: [], reasons: [], risks: [],
    capturedAt: `${signalDate}T14:00:00+08:00`, levels: { quoteDate: signalDate } }, { forceHistory: true });
  now = Date.parse(`${nextDay}T10:00:00+08:00`);
  const requests = [];
  const result = await evaluateSignalScorecard(store, {
    async collectBenchmarkHistory(limit) {
      requests.push(limit);
      const snapshot = await history.read({}, benchmark, limit, { requireCurrent: true, recent: limit <= 260 });
      return { raw: snapshot.raw, adjusted: snapshot.adjusted, historyVersion: marketHistoryVersion(snapshot) };
    },
    async collectDailyHistory() { assert.fail('大盘标的应复用本轮上证交易日历的日 K'); }
  }, { nowMs: now });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(requests, [360]);
  assert.equal(store.readMarketHistory(benchmark.tencentCode).raw.length, 360);
  const evaluated = store.getSignalForEvaluation(signal.id);
  assert.equal(evaluated.evalRet1d, 1);
  assert.equal(evaluated.evaluationEvidence.evalRet1d.endDate, endDate);
});

test('评分卡自动重验失效长窗和此前缩窗的待评期限', async t => {
  const dates = tradingDays(380);
  const [baseDate, disputed] = dates.slice(-331, -329);
  const last = dates.at(-1);
  const now = Date.parse(`${last}T16:00:00+08:00`);
  for (const shrink of [false, true]) await t.test(shrink ? '近窗已发布' : '长窗已失效', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const market = collector(store, async () => offline, () => now);
    let split = false;
    const requests = [];
    market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, sym, { mode, limit }) {
      if (sym.kind === 'stock') requests.push(limit);
      if (split && sym.kind === 'stock' && id === 'one' && mode === 'qfq') return [];
      return dates.slice(-limit).map(date => asBar(day(date, sym.kind === 'stock' && date === disputed
        ? (split && id === 'two' && mode === 'raw' ? 10.2 : 10.1) : 10)));
    } })) });
    const refresh = () => market.history.read({}, symbol, 360, { requireCurrent: true, force: true });
    await refresh();
    const item = store.saveWatchItem({ ...symbol, name: '远期评分' });
    const signal = record(store, item, baseDate, 'buy');
    store.updateSignalEvaluation(signal.id, { evalRet1d: 1, evaluationEvidence: { evalRet1d: { baseDate, endDate: disputed } } });
    split = true;
    await assert.rejects(refresh, /行情源价格冲突/);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, null);
    if (shrink) {
      await market.history.read({}, symbol, 260, { requireCurrent: true, recent: true });
      assert.equal(store.readMarketHistory(symbol.tencentCode).raw.length, 260);
    }
    split = false;
    requests.length = 0;
    const evaluated = await evaluateSignalScorecard(store, market, { nowMs: now });
    assert.deepEqual(evaluated.errors, []);
    assert.ok(requests.some(limit => limit >= 331));
    assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, 1);
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
  });
});

test('首次复盘近窗外的旧信号时同步扩大标的和上证日历覆盖', async t => {
  const dates = tradingDays(370);
  const now = Date.parse(`${dates.at(-1)}T16:00:00+08:00`);
  const baseDate = dates.at(-320);
  const benchmark = normalizeSymbol('SH000001', 'index');
  for (const [name, legacy] of [['有明确行情日期', false], ['旧信号盘前取前一交易日', true]]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const market = collector(store, async () => offline, () => now);
    market.history.configure({ sources: withFixtureWitness([{ id: 'fixture', async bars(_context, _symbol, { limit }) {
      return dates.slice(-limit).map(date => asBar(day(date, date === dates.at(-319) ? 10.1 : 10)));
    } }]) });
    await market.collectDailyHistory(symbol, 260, { requireCurrent: true });
    await market.collectBenchmarkHistory(260, { requireCurrent: true });
    const item = store.saveWatchItem({ ...symbol, name: '复盘旧信号' });
    const signal = legacy ? store.recordSignal({ targetKey: item.secid, targetName: item.name, targetKind: item.kind,
      action: 'strong_sell', actionLabel: '强卖', price: 10, score: 15, confidence: 80,
      capturedAt: `${dates.at(-319)}T09:10:00+08:00`, dimensions: [], reasons: [], risks: [],
      levels: { watchId: item.id, decisionRevision: item.decisionRevision } }, { forceHistory: true }) : record(store, item, baseDate);
    assert.equal(store.getSignalForEvaluation(signal.id).evaluationEvidence, null);

    const scorecard = await evaluateSignalScorecard(store, market, { nowMs: now });
    const evaluated = store.getSignalForEvaluation(signal.id);
    assert.deepEqual(scorecard.errors, []);
    assert.equal(scorecard.updatedCount, 1);
    assert.equal(evaluated.evalRet1d, 1);
    assert.equal(evaluated.evalRet3d, 0);
    assert.equal(evaluated.evalRet5d, 0);
    assert.deepEqual(evaluated.evaluationEvidence.evalRet1d, { baseDate, endDate: dates.at(-319) });
    assert.equal(store.readMarketHistory(benchmark.tencentCode).raw[0].date, baseDate);
    assert.equal(store.readMarketHistory(symbol.tencentCode).raw[0].date, baseDate);
  });
});

test('补量长窗收到冲突价格时，近窗无数据也不能复用已有缓存', async t => {
  const dates = tradingDays(361);
  const date = dates.at(-1);
  let now = Date.parse(`${date}T16:00:00+08:00`);
  let retry = false;
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const requests = [];
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode, limit }) {
    requests.push(limit);
    if (retry && (limit <= 300 || mode === 'qfq')) return [];
    return dates.slice(-limit).map(dayDate => ({
      ...asBar(day(dayDate, retry && id === 'two' && dayDate === date ? 10.1 : 10)),
      volume: dayDate === date ? null : 200
    }));
  } }));
  const history = new MarketHistory(store, () => now, sources);
  const read = () => history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
  const original = await read();
  assert.equal(original.raw.length, 360);
  assert.equal(original.raw.at(-1).volume, null);
  retry = true;
  now = original.retryCoverageAt;
  requests.length = 0;
  await assert.rejects(read, /行情源价格冲突/);
  assert.ok(requests.every(limit => limit > 300), '已发现的近期争议应直接暂停');
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  assert.equal(store.acceptsMarketHistoryRevision(symbol.tencentCode, original.priceRevision, date, now, []), false);
});

test('网关重建收到供应商反向价格时不能继续沿用该供应商的旧定稿票', async t => {
  const dates = tradingDays(10);
  const date = dates.at(-1);
  let now = Date.parse(`${date}T16:00:00+08:00`);
  let competingClose = 10;
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode }) {
    if (competingClose !== 10 && id === 'one' && mode === 'qfq') return [];
    return dates.map(dayDate => asBar(day(dayDate, id === 'two' && mode === 'raw' && dayDate === date ? competingClose : 10)));
  } }));
  const history = new MarketHistory(store, () => now, sources, { sourceDomain: 'gateway' });
  const original = await history.read({}, symbol, 10, { requireCurrent: true });
  assert.deepEqual(original.finalizedVendors, ['one', 'two']);
  competingClose = 10.1;
  await assert.rejects(history.read({}, symbol, 10, { force: true, requireCurrent: true }), /行情源价格冲突/);
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
  competingClose = 10;
  now += 60_000;
  const restored = await history.read({}, symbol, 10, { requireCurrent: true });
  assert.deepEqual(restored.finalizedVendors, ['one', 'two']);
  assert.equal(restored.priceRevision, original.priceRevision);
  competingClose = 12;
  const quote = { price: 10, prevClose: 10, quoteDate: date, quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
  await assert.rejects(history.read({}, symbol, 10, { force: true, requireCurrent: true, quote }), { code: 'data_unavailable' });
  assert.equal(store.marketPriceConflicts(symbol.tencentCode, 'gateway').length, 0);
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
});

test('网关不能让已拒收的尾柱投票或续用该来源的旧票', async t => {
  const dates = tradingDays(8);
  const latest = dates.at(-1);
  const rows = dates.map(date => asBar(day(date)));
  let rejectBackup = true;
  const invalidPrior = { ...asBar(day(dates.at(-2), 8)), high: 15 };
  const first = { id: 'first', async bars() { return rows; } };
  const backup = { id: 'backup', async bars() { return rejectBackup ? rows.with(-2, invalidPrior) : rows; } };
  for (const cached of [false, true]) await t.test(cached ? '曾有双源，但备用源本轮被拒收' : '冷采集只有一家合格源', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    rejectBackup = !cached;
    const history = new MarketHistory(store, () => Date.parse(latest + 'T16:00:00+08:00'),
      [backup, first], { sourceDomain: 'gateway' });
    if (cached) {
      const previous = await history.read({}, symbol, dates.length, { requireCurrent: true });
      assert.deepEqual(previous.finalizedVendors, ['backup', 'first']);
    }
    rejectBackup = true;
    await assert.rejects(history.read({}, symbol, dates.length, { force: cached, requireCurrent: true }),
      { code: 'data_unavailable', status: 502 });
    assert.equal(store.readMarketHistory(symbol.tencentCode)?.valid ?? false, false);
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'gateway'), []);

    rejectBackup = false;
    const restored = await history.read({}, symbol, dates.length, { requireCurrent: true });
    assert.deepEqual(restored.finalizedVendors, ['backup', 'first']);
  });
});

test('已拒收的尾柱不提供轮动证明或成交量证据', async t => {
  const etf = normalizeTradableSymbol('510300', 'etf');
  const dates = tradingDays(8);
  const latest = dates.at(-1);
  const rows = dates.map(date => asBar(day(date)));
  const invalidPrior = { ...asBar(day(dates.at(-2), 8)), high: 15 };
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  let now = Date.parse(latest + 'T16:00:00+08:00');
  let primary = rows;
  let backup = rows.with(-2, invalidPrior);
  const history = new MarketHistory(store, () => now, [
    { id: 'first', bars: async () => primary },
    { id: 'backup', bars: async () => backup }
  ]);
  const readRotation = () => history.readRotation({}, etf, rows.length);
  const first = await readRotation();
  assert.equal(first.rotationProof[latest], undefined);
  assert.deepEqual(first.rotationProof[dates[0]], ['backup', 'first']);

  now = first.retryCoverageAt;
  backup = rows;
  const verified = await readRotation();
  assert.deepEqual(verified.rotationProof[latest], ['backup', 'first']);
  now = verified.retryCoverageAt;
  backup = rows.with(-2, invalidPrior);
  const rechecked = await readRotation();
  assert.equal(rechecked.rotationProof[latest], undefined);
  assert.ok(!extractSegmentedHistory(rechecked, { requireDailyProof: true }).verifiedSegments
    .some(segment => segment.raw.some(bar => bar.date === latest)));

  backup = backup.with(-1, { ...rows.at(-1), volume: 0 });
  history.configure({ sources: [...history.sources, { id: 'spare', bars: async (_context, _symbol, { mode }) =>
    mode === 'raw' ? rows.slice(-1) : [] }] });
  const daily = await history.read({}, etf, rows.length, { force: true, requireCurrent: true });
  assert.equal(daily.raw.at(-1).volume, 200);
  assert.equal(Boolean(daily.raw.at(-1).volumeConflict), false);

  history.configure({ sources: history.sources.filter(source => source.id !== 'spare') });
  now = rechecked.retryCoverageAt;
  backup = rows;
  const restored = await readRotation();
  now = restored.retryCoverageAt;
  primary = rows.slice(-2);
  backup = [invalidPrior, rows.at(-1)];
  await assert.rejects(readRotation, { code: 'data_unavailable' });
  assert.equal(store.readRotationHistory(etf.tencentCode, 'sandbox'), null);
  primary = backup = [];
  await assert.rejects(readRotation, { code: 'data_unavailable' });
});

test('窗口不足的来源仍可提供有效末日成交反证', async t => {
  const dates = tradingDays(362);
  const latest = dates.at(-1);
  const bars = dates.map(date => asBar(day(date)));
  const now = () => Date.parse(`${latest}T16:00:00+08:00`);
  for (const force of [true, false]) await t.test(force ? '强制重建先收到短回包' : '扩窗已选出候选后才收到短回包', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let hasOpposition = false;
    const primary = { id: 'primary', async bars(_context, _symbol, { limit }) { return bars.slice(-Math.min(260, limit)); } };
    const backup = { id: 'backup', async bars(_context, _symbol, { mode }) {
      return mode === 'raw' ? [{ ...bars.at(-1), volume: hasOpposition ? 0 : 200 }] : [];
    } };
    const history = new MarketHistory(store, now, force ? [backup, primary] : [primary, backup]);
    const previous = await history.read({}, symbol, 260, { requireCurrent: true });
    assert.equal(previous.raw.at(-1).volume, 200);
    hasOpposition = true;

    const result = await history.read({}, symbol, force ? 260 : 360, { force, requireCurrent: true });
    assert.deepEqual(result.sources, ['primary', 'primary']);
    assert.equal(result.raw.length, 260);
    assert.equal(result.raw.at(-1).volume, null);
    assert.equal(result.raw.at(-1).volumeConflict, true);
    assert.equal(store.readMarketHistory(symbol.tencentCode).raw.at(-1).volumeConflict, true);
    assert.ok(result.priceRevision > previous.priceRevision);
  });
});

test('远端价格争议留档，近窗通过相同校验后可以独立发布', async t => {
  const dates = tradingDays(361);
  const lastDate = dates.at(-1);
  const contestedDate = dates.at(-330);
  const now = () => Date.parse(`${lastDate}T16:00:00+08:00`);
  let conflicted = false;
  let nearOffline = false;
  let changedLatestVolume = false;
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode, limit }) {
    if (nearOffline && limit <= 300) return [];
    if (conflicted && mode === 'qfq' && limit > 300) return [];
    return dates.slice(-limit).map(date => ({ ...asBar(day(date, conflicted && id === 'two' && date === contestedDate ? 10.1 : 10)),
      volume: changedLatestVolume && id === 'two' && date === lastDate ? 0 : 200 }));
  } }));
  const history = new MarketHistory(store, now, sources);
  await history.read({}, symbol, 260, { recent: true, requireCurrent: true });
  conflicted = true;
  nearOffline = true;
  const cached = await history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
  assert.equal(cached.raw.length, 260);
  assert.equal(cached.archiveUnavailableThrough, contestedDate);
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  nearOffline = false;
  const available = await history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
  assert.equal(available.archiveLimited, true);
  assert.equal(available.archiveUnavailableThrough, contestedDate);
  assert.equal(available.raw.length, 260);
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  assert.equal(store.marketPriceConflicts(symbol.tencentCode, 'sandbox')[0].date, contestedDate);
  changedLatestVolume = true;
  nearOffline = true;
  await assert.rejects(history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 }), { code: 'data_unavailable' });
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
});

test('近窗补取保留长窗的成交反证，两家近窗来源确认后才解除', async t => {
  const dates = tradingDays(361);
  const latest = dates.at(-1), remote = dates.at(-330);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  let expanding = false;
  let backupNearAvailable = false;
  let now = Date.parse(`${latest}T16:00:00+08:00`);
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode, limit }) {
    const long = expanding && limit > 300;
    if (long && mode === 'qfq') return [];
    if (expanding && !long && id === 'two' && !backupNearAvailable) return [];
    return dates.slice(-limit).map(date => ({
      ...asBar(day(date, long && id === 'two' && date === remote ? 10.1 : 10)),
      volume: long && mode === 'raw' && id === 'two' && date === latest ? 0 : 200
    }));
  } }));
  const history = new MarketHistory(store, () => now, sources);
  const original = await history.read({}, symbol, 260, { recent: true, requireCurrent: true });
  assert.equal(original.raw.at(-1).volume, 200);
  expanding = true;
  const read = () => history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
  const disputed = await read();
  assert.equal(disputed.archiveUnavailableThrough, remote);
  assert.equal(disputed.raw.at(-1).volume, null);
  assert.equal(disputed.raw.at(-1).volumeConflict, true);
  assert.equal(store.readMarketHistory(symbol.tencentCode).raw.at(-1).volumeConflict, true);

  now = disputed.retryCoverageAt;
  backupNearAvailable = true;
  const restored = await read();
  assert.equal(restored.raw.at(-1).volume, 200);
  assert.equal(Boolean(restored.raw.at(-1).volumeConflict), false);
  assert.deepEqual(restored.raw.at(-1).volumeResolution, { vendors: ['one', 'two'], dissentingRawVendors: ['two'] });
});

test('单源提出的历史收盘更正按影响日期隔离，近窗内仍阻断', async t => {
  const dates = tradingDays(377);
  const latest = dates.at(-1);
  const now = () => Date.parse(`${latest}T16:00:00+08:00`);
  for (const [name, correctedDate, remote] of [
    ['更正发生在近窗之外', dates.at(-310), true],
    ['更正发生在近窗之内', dates.at(-50), false]
  ]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    store.saveMarketReference(symbol.tencentCode, correctedDate, { referencePrevClose: 10, closePrice: 10 }, true);
    let corrected = false;
    const source = id => ({ id, async bars(_context, _instrument, { limit }) {
      return dates.slice(-limit).map(date => asBar(day(date, corrected && date === correctedDate ? 10.1 : 10)));
    } });
    const history = new MarketHistory(store, now, [source('primary'), {
      id: 'final-witness', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? [asBar(day(latest))] : []
    }]);
    const load = limit => history.read({}, symbol, limit, { requireCurrent: true, fallbackLimit: 260 });
    const previous = await load(360);
    corrected = true;
    if (remote) {
      const recent = await load(365);
      assert.equal(recent.raw.length, 260);
      assert.equal(recent.raw.at(-1).date, latest);
      assert.equal(recent.archiveUnavailableThrough, correctedDate);
      assert.ok(recent.priceRevision > previous.priceRevision);
    } else {
      await assert.rejects(load(365), { message: new RegExp(`${correctedDate} 历史收盘价更正`) });
    }
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, remote);
    assert.equal(store.marketReferences(symbol.tencentCode, correctedDate)[0].closePrice, 10);

    history.configure({ sources: [source('primary'), source('backup')] });
    const recovered = await load(365);
    assert.equal(recovered.raw.length, 365);
    assert.equal(recovered.raw.find(bar => bar.date === correctedDate).close, 10.1);
    assert.equal(store.marketReferences(symbol.tencentCode, correctedDate)[0].closePrice, 10.1);
  });
});

test('已登记价格争议立即作废缓存在轮动中的争议柱，并按期限撤下评分', async t => {
  const dates = tradingDays(6);
  const [first, next, , disputed, , final] = dates;
  const now = () => Date.parse(`${final}T16:00:00+08:00`);
  const etf = normalizeSymbol('sh510300', 'etf');
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  let phase = 'initial';
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode }) {
    if (phase === 'disputed' && id === 'one' && mode === 'qfq') return [];
    return dates.map(date => asBar(day(date, date === disputed && phase !== 'initial' && id === 'two' && mode === 'raw' ? 10.2 : 10.1)));
  } }));
  const history = new MarketHistory(store, now, sources);
  await history.read({}, etf, 6, { requireCurrent: true });
  const rotation = await history.readRotation({}, etf, 6);
  assert.ok(rotation.rotationProof[disputed]);
  const item = store.findWatchBySecid(etf.secid);
  const signal = record(store, item, first, 'buy');
  store.updateSignalEvaluation(signal.id, { evalRet1d: 1, evalRet3d: 1, evalRet5d: 1, evaluationEvidence: {
    evalRet1d: { baseDate: first, endDate: next }, evalRet3d: { baseDate: first, endDate: disputed },
    evalRet5d: { baseDate: first, endDate: final }
  } });

  phase = 'disputed';
  const coldRotation = new MarketHistory(store, () => now() + 6 * 60_000, sources);
  await assert.rejects(coldRotation.readRotation({}, etf, 6), /行情源价格冲突/);
  assert.equal(store.readMarketHistory(etf.tencentCode).valid, false);
  assert.equal(store.readRotationHistory(etf.tencentCode), null);
  await assert.rejects(history.readRotation({}, etf, 6), /行情源价格冲突/);
  const evaluated = store.getSignalForEvaluation(signal.id);
  assert.equal(evaluated.evalRet1d, 1);
  assert.equal(evaluated.evalRet3d, null);
  assert.equal(evaluated.evalRet5d, null);
  assert.equal(evaluated.evaluationEvidence.evalRet3d.pending, true);
  assert.equal(evaluated.evaluationEvidence.evalRet5d.pending, true);

  phase = 'initial';
  assert.ok((await history.readRotation({}, etf, 6)).rotationProof[disputed]);
  assert.equal(store.marketPriceConflicts(etf.tencentCode, 'sandbox').length, 0);
  await evaluateSignalScorecard(store, {
    async collectDailyHistory(instrument) { return history.read({}, instrument, 6); }
  }, { nowMs: now() });
  assert.equal(store.getSignalForEvaluation(signal.id).evalRet3d, 1);
  assert.equal(store.getSignalForEvaluation(signal.id).evalRet5d, 1);
});

test('历史除权断点经双源重新证实后清掉争议，仍排除除权日成交柱', async t => {
  const [before, disputed, newer, last] = tradingDays(4);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const raw = [asBar(day(before, 20)), asBar(day(disputed)), asBar(day(newer, 9.6)), asBar(day(last, 9.7))];
  const qfq = [asBar(day(before, 9.6)), { ...asBar(day(disputed, 9.6)), exRightPreviousDate: before }, ...raw.slice(2)];
  let conflicting = false;
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode }) {
    if (mode === 'qfq') return qfq;
    return conflicting && id === 'two' ? raw.with(1, asBar(day(disputed, 10.1))) : raw;
  } }));
  const history = new MarketHistory(store, () => Date.parse(`${last}T16:00:00+08:00`), sources);
  assert.equal((await history.read({}, symbol, 4)).historicalExcludedThrough, disputed);
  conflicting = true;
  await assert.rejects(history.read({}, symbol, 4, { force: true }), /行情源价格冲突/);
  assert.equal(store.marketPriceConflicts(symbol.tencentCode, 'sandbox')[0].date, disputed);
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  conflicting = false;
  const restored = await history.read({}, symbol, 4, { force: true });
  assert.equal(restored.valid, true);
  assert.equal(store.marketPriceConflicts(symbol.tencentCode, 'sandbox').length, 0);
  assert.deepEqual(restored.verifiedSegments.flatMap(segment => segment.raw.map(bar => bar.date)), [before, newer, last]);
  assert.ok(restored.unverifiedBoundaryDates.includes(disputed));
});

test('不可能的原价日高和相应的前复权柱不能制造价格争议', async t => {
  const dates = tradingDays(4);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const rows = dates.map(date => asBar(day(date)));
  for (const hasQfq of [false, true]) {
    const history = new MarketHistory(store, () => Date.parse(`${dates.at(-1)}T16:00:00+08:00`), [
      { id: 'bad', bars: async (_context, _symbol, { mode }) => {
        if (mode === 'raw') return rows.with(1, { ...rows[1], high: 15 });
        return hasQfq ? rows.map(bar => asBar(day(bar.date, 9.8))) : [];
      } },
      { id: 'complete', bars: async () => rows }
    ]);
    const accepted = await history.read({}, symbol, 4, { requireCurrent: true, force: true });
    assert.deepEqual(accepted.sources, ['complete', 'complete']);
    assert.equal(accepted.raw[1].high, 10);
    assert.equal(accepted.adjusted[1].high, 10);
    assert.equal(store.marketPriceConflicts(symbol.tencentCode, 'sandbox').length, 0);
  }
});

test('与已核验收盘锚点冲突的仅前复权窗口不参与争议', async t => {
  const dates = tradingDays(6);
  const date = dates.at(-1);
  const now = () => Date.parse(`${date}T16:00:00+08:00`);
  const rows = dates.map(date => asBar(day(date)));
  const staleAdjusted = dates.map(date => asBar(day(date, 9.8)));
  const quote = { ...rows.at(-1), source: 'sina-sandbox', price: 10, prevClose: 10, quoteDate: date,
    quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
  for (const useQuote of [true, false]) await t.test(useQuote ? '当日收盘报价' : '双源定稿原价', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const healthy = ['one', 'two'].map(id => ({ id, async bars(_context, _sym, { limit }) { return rows.slice(-limit); } }));
    const history = new MarketHistory(store, now, healthy);
    if (!useQuote) await history.read({}, symbol, 4, { requireCurrent: true, requireDualSource: true });
    history.configure({ sources: [
      { id: 'adjusted-only', async bars(_context, _sym, { mode, limit }) { return mode === 'qfq' ? staleAdjusted.slice(-limit) : []; } },
      ...healthy
    ] });
    const accepted = await history.read({}, symbol, 6, { requireCurrent: true, quote: useQuote ? quote : null, requireDualSource: !useQuote });
    assert.equal(accepted.adjusted.at(-1).close, 10);
    assert.equal(accepted.sources[1], 'one');
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
  });
});

test('前复权末日收盘相同但前收冲突时先拒绝该窗口', async t => {
  const dates = tradingDays(5);
  const date = dates.at(-1);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const rows = dates.map(date => asBar(day(date)));
  const wrongPrior = rows.with(-2, asBar(day(dates.at(-2), 9.8)));
  const history = new MarketHistory(store, () => Date.parse(`${date}T16:00:00+08:00`), [
    { id: 'adjusted-only', bars: async (_context, _symbol, { mode }) => mode === 'qfq' ? wrongPrior : [] },
    { id: 'healthy', bars: async () => rows }
  ]);
  const quote = { ...rows.at(-1), source: 'sina-sandbox', price: 10, prevClose: 10, quoteDate: date,
    quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
  const result = await history.read({}, symbol, 5, { quote, requireCurrent: true });
  assert.deepEqual(result.sources, ['healthy', 'healthy']);
  assert.equal(result.adjusted.at(-2).close, 10);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
});

test('除权日盘中和盘后排除旧口径的前复权来源', async t => {
  const dates = tradingDays(5);
  const last = dates.at(-1), prior = dates.at(-2);
  const raw = dates.map(date => asBar(day(date, date === last ? 10 : 20)));
  const adjusted = dates.map(date => asBar(day(date)));
  adjusted.at(-1).exRightPreviousDate = prior;
  const stale = { id: 'stale', async bars(_context, _symbol, { mode }) { return mode === 'qfq' ? raw.slice(0, -1) : []; } };
  const pair = { id: 'pair', async bars(_context, _symbol, { mode }) { return mode === 'raw' ? raw : adjusted; } };
  const rawOnly = { id: 'raw-only', async bars(_context, _symbol, { mode }) { return mode === 'raw' ? raw : []; } };
  for (const [name, time, withQuote, sourceDomain, requireCurrent] of [
    ['盘中按盘口前收核对除权当日口径', '10:05', true, 'sandbox', true],
    ['有收盘盘口时拒收少最新一柱的前复权', '16:00', true, 'sandbox', true],
    ['网关无盘口时拒收少最新一柱的前复权', '16:00', false, 'gateway', true],
    ['允许较早结果的历史读取也只比较相同截止日', '16:00', false, 'sandbox', false]
  ]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const now = () => Date.parse(`${last}T${time}:00+08:00`);
    const observedTime = time === '16:00' ? '15:00' : time;
    const quote = withQuote ? { ...raw.at(-1), price: 10, prevClose: 10, quoteDate: last,
      quoteObservedAt: Date.parse(`${last}T${observedTime}:00+08:00`) } : null;
    if (!withQuote) store.saveMarketReference(symbol.tencentCode, last, { referencePrevClose: 10, closePrice: 10 }, true, sourceDomain);
    const history = new MarketHistory(store, now, [stale, pair, rawOnly], { sourceDomain });
    const result = await history.read({}, symbol, time === '10:05' ? 4 : 5, { quote, requireCurrent });
    assert.deepEqual(result.sources, ['pair', 'pair']);
    assert.equal(result.adjusted.at(-1).close, 10);
    assert.equal(result.raw.at(-1).date, time === '10:05' ? prior : last);
    assert.equal(result.lastStockRebaseDate, last);
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, sourceDomain), []);
  });
});

test('强制重建用本轮双源原价拒绝错口径前复权并允许更正收盘', async t => {
  const dates = tradingDays(6);
  const date = dates.at(-1);
  const now = () => Date.parse(`${date}T16:00:00+08:00`);
  for (const finalPrice of [10, 10.1]) await t.test(finalPrice === 10 ? '原价不变' : '两家原价共同更正', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let current = 10;
    const healthy = ['pair', 'raw-only'].map(id => ({ id, async bars(_context, _symbol, { mode, limit }) {
      return id === 'raw-only' && mode === 'qfq' ? [] : dates.slice(-limit).map(d => asBar(day(d, d === date ? current : 10)));
    } }));
    const history = new MarketHistory(store, now, healthy, { sourceDomain: 'gateway' });
    await history.read({}, symbol, 4, { requireCurrent: true });
    current = finalPrice;
    const stale = { id: 'stale', async bars(_context, _symbol, { mode, limit }) {
      return mode === 'qfq' ? dates.slice(-limit).map(d => asBar(day(d, 9.8))) : [];
    } };
    for (const sources of [[stale, ...healthy], [...healthy, stale]]) {
      history.configure({ sources });
      const result = await history.read({}, symbol, 6, { requireCurrent: true, force: true });
      assert.deepEqual(result.finalizedVendors, ['pair', 'raw-only']);
      assert.equal(result.raw.at(-1).close, finalPrice);
      assert.equal(result.adjusted.at(-1).close, finalPrice);
      assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'gateway'), []);
    }
  });
});

test('普通网关采集以合格原价锚定前复权，结果不受返回顺序影响', async t => {
  const dates = tradingDays(6);
  const now = () => Date.parse(`${dates.at(-1)}T16:00:00+08:00`);
  const rows = dates.map(date => asBar(day(date)));
  const staleAdjusted = dates.map(date => asBar(day(date, 9.8)));
  const pair = { id: 'pair', async bars(_context, _symbol, { limit }) { return rows.slice(-limit); } };
  const rawOnly = { id: 'raw-only', async bars(_context, _symbol, { mode, limit }) {
    return mode === 'raw' ? rows.slice(-limit) : [];
  } };
  const stale = { id: 'stale', async bars(_context, _symbol, { mode }) { return mode === 'qfq' ? staleAdjusted : []; } };
  const bad = { id: 'invalid-raw', async bars(_context, _symbol, { mode }) {
    return mode === 'raw' ? rows.with(-1, { ...rows.at(-1), high: 15 }) : [];
  } };
  for (const [name, sources, warm] of [
    ['冷启动旧前复权先到', [stale, pair, rawOnly], false],
    ['冷启动有效配对先到', [pair, stale, rawOnly], false],
    ['已有缓存时拒收的原价不能破坏定稿锚点', [bad, stale, pair, rawOnly], true]
  ]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const history = new MarketHistory(store, now, [pair, rawOnly], { sourceDomain: 'gateway' });
    if (warm) await history.read({}, symbol, 4, { requireCurrent: true });
    history.configure({ sources });
    const result = await history.read({}, symbol, 6, { requireCurrent: true });
    assert.deepEqual(result.sources, ['pair', 'pair']);
    assert.deepEqual(result.finalizedVendors, ['pair', 'raw-only']);
    assert.deepEqual(result.adjusted, rows);
    assert.equal(store.readMarketHistory(symbol.tencentCode, { sourceDomain: 'gateway' }).valid, true);
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'gateway'), []);
  });
  await t.test('同一收盘锚点内的历史价格分歧仍暂停发布', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const date = dates.at(-2);
    const conflicting = { id: 'other-pair', async bars(_context, _symbol, { mode }) {
      return mode === 'raw' ? rows : rows.with(-2, asBar(day(date, 9.8)));
    } };
    const history = new MarketHistory(store, now, [pair, conflicting], { sourceDomain: 'gateway' });
    await assert.rejects(history.read({}, symbol, dates.length, { requireCurrent: true }), /行情源价格冲突/);
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'gateway').map(row => ({ ...row })), [{ date, mode: 'qfq' }]);
    assert.equal(store.readMarketHistory(symbol.tencentCode, { sourceDomain: 'gateway' }), null);
  });
});

test('除权两日补查的原价冲突进入统一登记，双源一致后才确认前收', async t => {
  const [before, exDate, after, last] = tradingDays(4);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const raw = [asBar(day(before, 20)), asBar(day(exDate, 9.8)), asBar(day(after, 9.7)), asBar(day(last, 9.7))];
  const adjusted = [asBar(day(before, 9.8)), { ...raw[1], exRightPreviousDate: before }, ...raw.slice(2)];
  let backupClose = 9.9;
  const history = new MarketHistory(store, () => Date.parse(`${last}T16:00:00+08:00`), [
    { id: 'primary', async bars(_context, _symbol, { mode }) { return mode === 'raw' ? raw : adjusted; } },
    { id: 'backup', supportsHistoricalThrough: true, async bars(_context, _symbol, { mode, through }) {
      if (!through && mode === 'raw') return raw.slice(-1);
      if (through !== exDate) return [];
      return mode === 'raw' ? [raw[0], asBar(day(exDate, backupClose))] : adjusted.slice(0, 2);
    } }
  ]);
  const reload = () => history.read({}, symbol, 4, { requireCurrent: true, force: true });
  await assert.rejects(reload, /行情源价格冲突/);
  const [dispute] = store.marketPriceConflicts(symbol.tencentCode, 'sandbox');
  assert.equal(dispute?.date, exDate);
  assert.equal(dispute?.mode, 'raw');
  assert.equal(store.readMarketHistory(symbol.tencentCode), null);
  assert.deepEqual(store.marketReferences(symbol.tencentCode), []);

  backupClose = 9.8;
  const restored = await reload();
  assert.equal(restored.raw[1].referencePrevClose, 9.8);
  assert.equal(store.marketReferences(symbol.tencentCode, exDate)[0].confirmed, 1);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
});

test('两次除权后两日补查与长窗的前复权按各自截止日核验', async t => {
  const dates = tradingDays(6);
  const [before, exDate, , priorToNextEx, nextExDate, last] = dates;
  const raw = [20, 10, 10, 10, 5, 5].map((price, i) => asBar(day(dates[i], price)));
  const adjusted = dates.map(date => asBar(day(date, 5)));
  adjusted[1].exRightPreviousDate = before;
  adjusted[4].exRightPreviousDate = priorToNextEx;
  const adjacentAdjusted = [asBar(day(before)), { ...asBar(day(exDate)), exRightPreviousDate: before }];
  for (const primaryFirst of [false, true]) await t.test(primaryFirst ? '长窗主源先补查' : '备用源先补查', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    store.saveMarketReference(symbol.tencentCode, nextExDate, { referencePrevClose: 5, closePrice: 5 }, true);
    let disagree = true;
    const ids = primaryFirst ? ['primary', 'backup'] : ['backup', 'primary'];
    const history = new MarketHistory(store, () => Date.parse(`${last}T16:00:00+08:00`),
      ids.map(id => ({ id, supportsHistoricalThrough: true, async bars(_context, _symbol, { mode, through }) {
        if (through === exDate) {
          if (mode === 'raw') return raw.slice(0, 2);
          return disagree && id === 'backup' ? adjacentAdjusted.with(0, asBar(day(before, 9.8))) : adjacentAdjusted;
        }
        if (through) return [];
        if (id !== 'primary') return mode === 'raw' ? raw.slice(-1) : [];
        return mode === 'raw' ? raw : adjusted;
      } })));
    const load = () => history.read({}, symbol, dates.length, { requireCurrent: true });
    await assert.rejects(load, { code: 'data_unavailable' });
    assert.equal(store.marketReferences(symbol.tencentCode, exDate).some(ref => ref.date === exDate), false);

    disagree = false;
    const result = await load();
    assert.equal(result.raw[1].referencePrevClose, 10);
    assert.equal(result.adjusted[1].close, 5);
    assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  });
});

test('除权两日补查能把验证地址传到实盘，其他来源核验成功时可继续', async t => {
  const [before, exDate, after, last] = tradingDays(4);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const raw = [asBar(day(before, 20)), asBar(day(exDate, 9.8)), asBar(day(after, 9.7)), asBar(day(last, 9.7))];
  const qfq = [asBar(day(before, 9.8)), { ...raw[1], exRightPreviousDate: before }, ...raw.slice(2)];
  const now = () => Date.parse(`${last}T16:00:00+08:00`);
  const market = collector(store, async () => offline, now);
  const target = store.saveWatchItem({ ...symbol, name: '验证补查测试' });
  const verificationUrl = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
  const challenge = new AppError('历史行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
  challenge.verificationUrl = verificationUrl;
  let backupReady = false;
  market.history.configure({ sources: [
    { id: 'primary', bars: async (_context, instrument, { mode }) => instrument.kind === 'index' || mode === 'raw' ? raw : qfq },
    { id: 'challenge', supportsHistoricalThrough: true, async bars(_context, _symbol, { through }) {
      if (through === exDate) throw challenge;
      return [];
    } },
    { id: 'backup', supportsHistoricalThrough: true, async bars(_context, _symbol, { mode, through }) {
      if (!through && mode === 'raw') return raw.slice(-1);
      return backupReady && through === exDate ? (mode === 'raw' ? raw : qfq).slice(0, 2) : [];
    } }
  ] });
  market.fetchTencentQuote = async () => ({ ...raw.at(-1), price: 9.7, prevClose: 9.7, name: target.name,
    quoteDate: last, quoteObservedAt: Date.parse(`${last}T15:00:00+08:00`) });
  await assert.rejects(market.history.read({}, symbol, 4, { requireCurrent: true }), error =>
    error.code === MARKET_VERIFICATION_REQUIRED && error.verificationUrl === verificationUrl);
  const paused = await market.collectTargetBundle(target);
  assert.equal(paused.verificationRequired, true);
  assert.equal(market.hasPendingMarketVerification, true);
  assert.match(paused.dailyKlineError, /历史行情需要验证/);

  backupReady = true;
  const resumed = await market.collectTargetBundle(target);
  assert.equal(resumed.dailyKlineAligned, true);
  assert.equal(resumed.dailyKlineError, '');
  assert.equal(store.marketReferences(symbol.tencentCode, exDate)[0].confirmed, 1);
});

test('远端除权补查需要验证时回测继续使用已核验近窗并保留验证入口', async () => {
  const dates = tradingDays(380);
  const last = dates.at(-1), exDate = dates.at(-330), before = dates.at(-331);
  const root = await mkdtemp(join(tmpdir(), 'finsoft-archive-verify-'));
  const now = () => Date.parse(`${last}T16:00:00+08:00`);
  const verificationUrl = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
  const challenge = new AppError('历史行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
  challenge.verificationUrl = verificationUrl;
  const requests = [];
  let nearOffline = false;
  let market;
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
    collectorFactory: (_sandbox, store) => {
      market = collector(store, async () => offline, now);
      market.fetchQuoteWithFallback = async () => ({ name: '远端历史验证' });
      market.history.configure({ sources: [
        { id: 'primary', async bars(_context, instrument, { mode, limit }) {
          if (instrument.kind === 'index') return dates.slice(-limit).map(d => asBar(day(d)));
          requests.push(limit);
          if (nearOffline && limit <= 262) return [];
          return dates.slice(-limit).map(d => {
            const bar = asBar(day(d, mode === 'raw' && d < exDate ? 20 : 10));
            return mode === 'qfq' && d === exDate ? { ...bar, exRightPreviousDate: before } : bar;
          });
        } },
        { id: 'challenge', supportsHistoricalThrough: true, async bars(_context, _symbol, { mode, through }) {
          if (through === exDate) throw challenge;
          return !through && mode === 'raw' ? [asBar(day(last))] : [];
        } }
      ] });
      return market;
    } });
  try {
    await market.collectDailyHistory(symbol, 260, { requireCurrent: true });
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
    for (nearOffline of [false, true]) {
      requests.length = 0;
      const response = await post('/api/backtest/run', { code: symbol.code, days: 300 });
      const report = await response.json();
      assert.equal(response.status, 200, JSON.stringify(report));
      assert.equal(report.canBind, false);
      assert.equal(report.verificationRequired, true);
      assert.equal(app.store.marketVerificationUrl(), verificationUrl);
      assert.equal(app.store.readMarketHistory(symbol.tencentCode).valid, true);
      assert.equal(report.historyCoverage.availableBars, 260);
      assert.match(report.accountingWarning, new RegExp(exDate));
      assert.ok(requests.some(limit => limit > 360) && requests.some(limit => limit <= 262));
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('长窗整批触发验证时仍可返回独立核验的近窗和验证入口', async () => {
  const dates = tradingDays(405);
  let latest = dates.at(-2);
  let requireVerification = false;
  let shortMissingLatest = false;
  const requests = [];
  const verificationUrl = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
  const challenge = Object.assign(new AppError('长窗口需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 }), { verificationUrl });
  const root = await mkdtemp(join(tmpdir(), 'finsoft-long-window-verify-'));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
    collectorFactory: (_sandbox, store) => {
      const market = collector(store, async () => offline, () => Date.parse(`${latest}T16:00:00+08:00`));
      market.fetchQuoteWithFallback = async () => ({ name: '长窗验证测试' });
      market.history.configure({ sources: ['primary', 'backup'].map(id => ({ id, async bars(_context, instrument, { limit }) {
        let available = dates.filter(date => date <= latest);
        if (instrument.kind === 'stock') {
          requests.push(limit);
          if (requireVerification) {
            if (id === 'primary' && limit > 262) throw challenge;
            if (id === 'backup') available = available.slice(-260);
            if (shortMissingLatest) available = available.slice(0, -1);
          }
        }
        return available.slice(-limit).map(date => asBar(day(date)));
      } })) });
      return market;
    } });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
    const run = () => post('/api/backtest/run', { code: symbol.code, days: 300 });
    const baseline = await run();
    assert.equal(baseline.status, 200);
    assert.equal((await baseline.json()).period.tradingDays, 300);

    requireVerification = true;
    latest = dates.at(-1);
    requests.length = 0;
    const near = await run();
    const result = await near.json();
    assert.equal(near.status, 200, JSON.stringify(result));
    assert.equal(result.period.endDate, latest);
    assert.equal(result.historyCoverage.availableBars, 260);
    assert.equal(result.canBind, false);
    assert.equal(result.verificationRequired, true);
    assert.ok(requests.some(limit => limit > 262) && requests.some(limit => limit <= 262));
    assert.equal(app.store.marketVerificationUrl(), verificationUrl);
    assert.equal(app.store.readMarketHistory(symbol.tencentCode).valid, true);

    shortMissingLatest = true;
    const incomplete = await run();
    assert.equal(incomplete.status, 502);
    assert.equal(app.store.readMarketHistory(symbol.tencentCode).valid, false);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('长窗和近窗没有新证据时，验证提示和当天已核验的近窗可以并存', async t => {
  const dates = tradingDays(375);
  let latest = dates.at(-2);
  let phase = 'ready';
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const reported = [];
  const challenge = Object.assign(new AppError('行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 }),
    { verificationUrl: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get' });
  let changedTail;
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, _instrument, { limit, mode }) {
    if (phase !== 'ready') {
      if (id === 'one' && (phase === 'both' || limit <= 262)) throw challenge;
      if (id === 'two' && ((phase === 'matching-long' && limit > 262) || phase === 'matching-both')) {
        return [{ ...asBar(day(latest)), ...(mode === 'raw' ? changedTail : null) }];
      }
      return [];
    }
    return dates.filter(date => date <= latest).slice(-limit).map(date => asBar(day(date)));
  } }));
  const history = new MarketHistory(store, () => Date.parse(latest + 'T16:00:00+08:00'), sources,
    { sourceDomain: 'gateway', onArchiveVerification: error => reported.push(error.verificationUrl) });
  const read = () => history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
  const previous = await history.read({}, symbol, 260, { requireCurrent: true, recent: true });
  for (phase of ['both', 'near-only', 'matching-long', 'matching-both']) {
    reported.length = 0;
    const current = await read();
    assert.equal(current.raw.length, 260);
    assert.equal(current.priceRevision, previous.priceRevision);
    assert.deepEqual(current.finalizedVendors, ['one', 'two']);
    assert.equal(current.archiveVerificationRequired, true);
    assert.deepEqual(reported, [challenge.verificationUrl]);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  }
  latest = dates.at(-1);
  phase = 'both';
  await assert.rejects(read, { code: MARKET_VERIFICATION_REQUIRED });
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);

  for (const [name, change] of [
    ['收盘价有变化', asBar(day(latest, 10.1))],
    ['成交变停牌', { volume: 0 }],
    ['前收参考有变化', { referencePrevClose: 9.9 }]
  ]) await t.test(name, async () => {
    phase = 'ready';
    await history.read({}, symbol, 260, { requireCurrent: true, recent: true });
    phase = 'matching-long';
    changedTail = change;
    await assert.rejects(read, { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  });
});

test('盘中临时柱不使已核验近窗失效，已定稿的复权变更仍须重验', async t => {
  const dates = tradingDays(375);
  const today = dates.at(-1), latest = dates.at(-2);
  const now = Date.parse(`${today}T10:00:00+08:00`);
  const quote = { price: 10, prevClose: 10, open: 10, high: 10, low: 10, quoteDate: today, quoteObservedAt: now };
  const challenge = new AppError('行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
  for (const [name, includeFinalized, adjustedClose] of [
    ['尾柱一致且附带临时柱', true, 10],
    ['只返回临时柱', false, 10],
    ['临时柱之前的已定稿前复权价被改写', true, 9.8]
  ]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let expanding = false;
    const history = new MarketHistory(store, () => now, ['one', 'two'].map(id => ({ id, async bars(_context, _symbol, { mode, limit }) {
      if (!expanding) return dates.slice(0, -1).slice(-limit).map(date => asBar(day(date)));
      if (id === 'one') throw challenge;
      if (limit <= 300) return [];
      const provisional = asBar(day(today));
      return includeFinalized ? [asBar(day(latest, mode === 'qfq' ? adjustedClose : 10)), provisional] : [provisional];
    } })), { sourceDomain: 'gateway' });
    const original = await history.read({}, symbol, 260, { quote, recent: true, requireCurrent: true });
    expanding = true;
    const read = () => history.read({}, symbol, 360, { quote, requireCurrent: true, fallbackLimit: 260 });
    if (adjustedClose !== 10) {
      await assert.rejects(read, { code: MARKET_VERIFICATION_REQUIRED });
      assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
      return;
    }
    const recovered = await read();
    assert.deepEqual(recovered.raw, original.raw);
    assert.deepEqual(recovered.finalizedVendors, ['one', 'two']);
    assert.equal(recovered.archiveVerificationRequired, true);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  });
});

test('备用源首次返回短窗时保留验证提示，并补查更完整的近窗', async t => {
  const dates = tradingDays(405);
  const latest = dates.at(-1);
  const verificationUrl = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
  const challenge = Object.assign(new AppError('完整长窗需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 }), { verificationUrl });
  for (const [name, available, nearMode, expectedBars] of [
    ['备用源只返 120 根，补取 260 根', 120, 'full', 260],
    ['备用源已有 260 根，保留验证入口', 260, 'full', 260],
    ['补查全部无行情，保留本轮已核验的 120 根', 120, 'empty', 120],
    ['补查只返一致的 70 根，保留已核验的 120 根', 120, 'smaller', 120],
    ['补查给出更正的收盘价，使用重新核验的窗口', 120, 'corrected', 100],
    ['补查遇到近期真实价格冲突，不能复用先前候选', 120, 'conflict', null]
  ]) await t.test(name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'finsoft-partial-archive-verify-'));
    const requested = [];
    let verificationComplete = false;
    const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
      collectorFactory: (_sandbox, store) => {
        const market = collector(store, async () => offline, () => Date.parse(`${latest}T16:00:00+08:00`));
        market.fetchQuoteWithFallback = async () => ({ name: '备用短窗验证' });
        market.history.configure({ sources: ['primary', 'backup', 'witness'].map(id => ({ id, async bars(_context, instrument, { mode, limit }) {
          if (instrument.kind === 'index') return dates.slice(-limit).map(date => asBar(day(date)));
          requested.push(limit);
          if (verificationComplete) return dates.slice(-limit).map(date => asBar(day(date)));
          const short = limit <= 262;
          if (id === 'witness') {
            return mode !== 'raw' || (short && ['empty', 'conflict'].includes(nearMode)) ? [] : [asBar(day(latest, short && nearMode === 'corrected' ? 10.1 : 10))];
          }
          if (id === 'primary' && (!short || ['empty', 'smaller', 'corrected'].includes(nearMode))) throw challenge;
          if (short && nearMode === 'empty') return [];
          let count = id === 'backup' ? Math.min(available, limit) : limit;
          if (short && nearMode === 'smaller') count = 70;
          if (short && nearMode === 'corrected') count = 100;
          const changed = short && (nearMode === 'corrected' || (nearMode === 'conflict' && id === 'primary'));
          return dates.slice(-count).map(date => asBar(day(date, changed && date === latest ? 10.1 : 10)));
        } })) });
        return market;
      } });
    try {
      const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
      const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
      const token = new URL(app.launchUrl).hash.split('=')[1];
      headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
      const response = await post('/api/backtest/run', { code: symbol.code, days: 300 });
      const result = await response.json();
      assert.equal(requested.some(limit => limit <= 262), available < 260);
      assert.equal(app.store.marketVerificationUrl(), verificationUrl);
      if (expectedBars == null) {
        assert.equal(response.status, 502, JSON.stringify(result));
        assert.match(result.error, /行情源价格冲突/);
        assert.equal(app.store.readMarketHistory(symbol.tencentCode), null);
      } else {
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.equal(result.historyCoverage.availableBars, expectedBars);
        const saved = app.store.readMarketHistory(symbol.tencentCode);
        assert.equal(saved.raw.length, expectedBars);
        assert.equal(saved.raw.at(-1).close, nearMode === 'corrected' ? 10.1 : 10);
        assert.equal(result.verificationRequired, true);
        assert.equal(result.canBind, false);
        if (available === 260) {
          verificationComplete = true;
          const retried = await post('/api/backtest/run', { code: symbol.code, days: 300 });
          const full = await retried.json();
          assert.equal(retried.status, 200, JSON.stringify(full));
          assert.equal(full.period.tradingDays, 300);
          assert.equal(full.verificationRequired, false);
          assert.equal(full.canBind, true);
        }
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('网关长窗需要验证后，近窗仍必须重新取得两家原价证明', async t => {
  const dates = tradingDays(370);
  let latest = dates.at(-2);
  let challenged = false;
  let allowNearBackup = false;
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const challenge = new AppError('长窗口需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
  const history = new MarketHistory(store, () => Date.parse(`${latest}T16:00:00+08:00`),
    ['primary', 'backup'].map(id => ({ id, async bars(_context, _instrument, { limit }) {
      if (challenged && id === 'primary' && limit > 262) throw challenge;
      if (challenged && id === 'backup' && !allowNearBackup && limit <= 262) return [];
      if (challenged && id === 'backup' && limit > 262) throw challenge;
      return dates.filter(date => date <= latest).slice(-limit).map(date => asBar(day(date)));
    } })), { sourceDomain: 'gateway' });
  const load = () => history.read({}, symbol, 360, { requireCurrent: true, fallbackLimit: 260 });
  assert.equal((await load()).raw.length, 360);
  challenged = true;
  latest = dates.at(-1);
  await assert.rejects(load, /定稿日 K 尚未获得两家独立行情源确认/);
  assert.equal(store.readMarketHistory(symbol.tencentCode, { sourceDomain: 'gateway' }).valid, false);

  allowNearBackup = true;
  const restored = await load();
  assert.equal(restored.raw.length, 260);
  assert.equal(restored.finalizedDate, latest);
  assert.deepEqual(restored.finalizedVendors, ['primary', 'backup']);
  assert.equal(restored.archiveVerificationRequired, true);
});

test('有效吊灯检查点在建仓日超出近窗时仍可依靠近窗续算', async t => {
  const dates = tradingDays(361);
  const date = dates.at(-1);
  const now = () => Date.parse(`${date}T16:00:00+08:00`);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const rows = dates.slice(-260).map(date => ({ date, open: 10, high: 10.2, low: 9.8, close: 10, volume: 200 }));
  const market = collector(store, async () => offline, now);
  const quote = { ...rows.at(-1), price: 10, prevClose: 10, name: '长持仓续算', quoteDate: date,
    quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
  market.fetchTencentQuote = async () => quote;
  const requests = [];
  market.history.configure({ sources: withFixtureWitness([{ id: 'fixture', async bars(_context, instrument, { limit }) {
    if (instrument.kind === 'stock') requests.push(limit);
    return limit > 262 ? [] : rows.slice(-limit);
  } }]) });
  const snapshot = await market.history.read({}, symbol, 260, { quote, requireCurrent: true });
  const item = store.saveWatchItem({ ...symbol, name: quote.name, preferredStrategy: 'atr_vol_trend', positionStatus: 'holding',
    holdingShares: 100, costPrice: 10, positionOpenedAt: `${dates[0]}T10:00:00+08:00` });
  store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: item.positionOpenedAt, stopHistoryRevision: `sandbox:${snapshot.priceRevision}`,
    stopInitPrice: 9.4, stopEffectivePrice: 9.4, stopStage: 'init', stopLastFinalizedDate: dates.at(-2),
    stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.3, peakHigh: 10.2 }) });
  requests.length = 0;
  const bundle = await market.collectTargetBundle(store.watchItem(item.id));
  assert.equal(bundle.dailyKlineAligned, true);
  assert.equal(bundle.positionBasisUnverified, false);
  assert.equal(bundle.holdingPeakEvidence.highAfterEntry, 10.2);
  assert.equal(bundle.holdingPeakEvidence.complete, false);
  assert.ok(requests.every(limit => limit <= 262));
});

test('远端持仓争议撤销吊灯检查点和旧卖出建议，近窗可继续核验', async t => {
  const dates = tradingDays(500);
  const opened = dates.at(-410), disputed = dates.at(-390), date = dates.at(-1);
  const now = () => Date.parse(`${date}T16:00:00+08:00`);
  for (const [name, rebuildMode] of [
    ['下次扫盘自动核验争议并重算', 'none'],
    ['手动重建覆盖争议日和建仓预热', 'full'],
    ['手动重建只取得近窗时，仍可立即手动复核', 'partial'],
    ['手动重建首次发现争议时，来源恢复后立即补齐长窗', 'first-dispute']
  ]) await t.test(name, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const rows = dates.map(date => ({ date, open: 10, high: date === disputed ? 10.9 : 10.2, low: 9.8, close: 10, volume: 200 }));
    const market = collector(store, async () => offline, now);
    const quote = { ...rows.at(-1), price: 10, prevClose: 10, name: '长持仓争议', quoteDate: date,
      quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
    market.fetchTencentQuote = async () => quote;
    let phase = 'original';
    const requested = [];
    market.history.configure({ sources: ['one', 'two', 'recent'].map(id => ({ id, async bars(_context, instrument, { mode, limit }) {
      if (instrument.kind === 'stock') requested.push(limit);
      if (id === 'recent') return phase === 'first-dispute' && instrument.kind === 'stock' ? rows.slice(-260) : [];
      const conflicting = phase === 'disputed' || phase === 'first-dispute';
      if (conflicting && instrument.kind === 'stock' && mode === 'qfq' && limit > 300) return [];
      const count = phase === 'partial' && instrument.kind === 'stock' ? Math.min(260, limit) : limit;
      return rows.slice(-count).map(bar => instrument.kind === 'stock' && bar.date === disputed &&
        (phase === 'resolved' || (conflicting && id === 'two')) ? { ...bar, high: 10.3 } : bar);
    } })) });
    const item = store.saveWatchItem({ ...symbol, name: quote.name, preferredStrategy: 'atr_vol_trend', positionStatus: 'holding',
      holdingShares: 100, costPrice: 10, positionOpenedAt: `${opened}T10:00:00+08:00` });
    const recent = await market.history.read({}, symbol, 260, { quote, requireCurrent: true, recent: true });
    store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: item.positionOpenedAt, stopHistoryRevision: `sandbox:${recent.priceRevision}`,
      stopInitPrice: 9.4, stopEffectivePrice: 10.4, stopStage: 'chandelier', stopLastFinalizedDate: dates.at(-2),
      stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.3, peakHigh: 10.9 }) });
    const oldExit = { action: 'sell', targetKey: item.secid, levels: { activeStrategy: 'atr_vol_trend', decisionBasis: CHANDELIER_EXIT_BASIS,
      marketHistoryRevision: recent.priceRevision, marketHistoryLastDate: date } };
    assert.equal(store.acceptsSignalHistory(oldExit, symbol.tencentCode, now(), []), true);
    assert.equal((await market.collectTargetBundle(store.watchItem(item.id))).positionBasisUnverified, false);

    if (rebuildMode === 'first-dispute') {
      assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
      phase = 'first-dispute';
      const rebuilt = await market.rebuildTargetKlines(symbol);
      assert.equal(rebuilt.dailyRawCount, 260);
      assert.equal(rebuilt.unresolvedHoldingDisputeDate, disputed);
      assert.ok(store.readMarketHistory(symbol.tencentCode).archiveRequestedCount > 410);
    } else {
      phase = 'disputed';
      const fallback = await market.history.read({}, symbol, 490, { quote, requireCurrent: true, fallbackLimit: 260 });
      assert.equal(fallback.archiveUnavailableThrough, disputed);
    }
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
    assert.equal(store.watchItem(item.id).stopEffectivePrice, null);
    assert.equal(store.acceptsSignalHistory(oldExit, symbol.tencentCode, now(), []), false);
    const bundle = await market.collectTargetBundle(store.watchItem(item.id));
    assert.equal(bundle.dailyKlineAligned, true);
    assert.equal(bundle.chandelierDisputeDate, disputed);
    assert.deepEqual(bundle.chandelierDailyKline, []);
    const scanner = new MarketScanner(store, {}, market, {});
    const paused = await scanner.scanSingleTarget(item.id);
    assert.equal(paused.action, 'hold');
    assert.match(paused.levels.dataPausedReason, /已暂停吊灯保护线/);

    requested.length = 0;
    if (rebuildMode === 'partial') {
      phase = 'partial';
      const rebuilt = await market.rebuildTargetKlines(symbol);
      assert.equal(rebuilt.dailyRawCount, 260);
      assert.equal(rebuilt.unresolvedHoldingDisputeDate, disputed);
      assert.ok(store.readMarketHistory(symbol.tencentCode).archiveRequestedCount > 410);
      assert.equal(store.watchItem(item.id).stopEffectivePrice, null);
      requested.length = 0;
    }
    phase = 'resolved';
    if (rebuildMode === 'full') {
      const rebuilt = await market.rebuildTargetKlines(symbol);
      assert.ok(rebuilt.dailyRawCount > 410);
      assert.equal(rebuilt.unresolvedHoldingDisputeDate, undefined);
      assert.equal(store.marketPriceConflicts(symbol.tencentCode, 'sandbox').length, 0);
      assert.equal(store.watchItem(item.id).stopEffectivePrice, null, '不能恢复未经重算的旧保护价');
    }
    const resumed = await scanner.scanSingleTarget(item.id);
    assert.doesNotMatch(resumed.levels.dataPausedReason ?? '', /已暂停吊灯保护线/);
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, date, '恢复后应使用完整持仓历史重算至最新定稿日');
    assert.ok(requested.some(limit => limit > 410));
    const restored = await market.collectTargetBundle(store.watchItem(item.id));
    assert.equal(restored.chandelierDisputeDate, undefined);
    assert.equal(restored.positionBasisUnverified, false);
    assert.ok(restored.chandelierDailyKline.some(bar => bar.date === disputed && bar.high === 10.3));
  });
});

test('两源一致的远端越界柱仍暂停吊灯，补齐建仓 ATR 区间后重新计算', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = tradingDays(500);
  const date = dates.at(-1);
  const opened = dates.at(-410);
  const rejectedDate = dates.at(-425);
  const now = () => Date.parse(`${date}T16:00:00+08:00`);
  const rows = dates.map(date => ({ date, open: 10, high: 10.2, low: 9.8, close: 10, volume: 200 }));
  const market = collector(store, async () => offline, now);
  const quote = { ...rows.at(-1), name: '长窗核验', price: 10, prevClose: 10, quoteDate: date,
    quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
  market.fetchTencentQuote = async () => quote;
  let invalid = false;
  market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { limit }) {
    return rows.slice(-limit).map(bar => invalid && instrument.kind === 'stock' && bar.date === rejectedDate
      ? { ...bar, open: 12, high: 12, low: 12, close: 12 } : bar);
  } })) });
  const positionOpenedAt = `${opened}T10:00:00+08:00`;
  const item = store.saveWatchItem({ ...symbol, name: quote.name, preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', holdingShares: 100, costPrice: 10, positionOpenedAt });
  const history = await market.history.read({}, symbol, 260, { quote, requireCurrent: true, recent: true });
  store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: positionOpenedAt,
    stopHistoryRevision: `sandbox:${history.priceRevision}`, stopInitPrice: 9, stopEffectivePrice: 10.1,
    stopStage: 'chandelier', stopLastFinalizedDate: date, stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.3, peakHigh: 11 }) });
  invalid = true;
  const rebuilt = await market.rebuildTargetKlines(symbol);
  assert.equal(rebuilt.archiveLimited, true);
  assert.equal(rebuilt.archiveUnavailableThrough, rejectedDate);
  assert.equal(rebuilt.unresolvedHoldingDisputeDate, rejectedDate);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
  assert.equal(store.watchItem(item.id).stopEffectivePrice, null);
  const scanner = new MarketScanner(store, {}, market, {});
  const paused = await scanner.scanSingleTarget(item.id);
  assert.equal(paused.action, 'hold');
  assert.match(paused.levels.dataPausedReason, /已暂停吊灯保护线/);
  assert.equal(store.holdingRiskStatus(store.watchItem(item.id), now(), []).chandelierProtection.status, 'unavailable');
  invalid = false;
  const recovered = await scanner.scanSingleTarget(item.id);
  assert.doesNotMatch(recovered.levels.dataPausedReason ?? '', /已暂停吊灯保护线/);
  assert.equal(store.readMarketHistory(symbol.tencentCode).archiveUnavailableThrough, undefined);
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, date);
  assert.ok(store.watchItem(item.id).stopEffectivePrice < 10.1);
});

test('自动扫盘在重试间隔内复用近窗，收盘定稿和手动扫描可立即核验', async t => {
  const dates = tradingDays(500);
  const today = dates.at(-1), yesterday = dates.at(-2), disputed = dates.at(-390), opened = dates.at(-410);
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  for (const item of store.listWatchlist()) store.deleteWatchItem(item.id, item.decisionRevision);
  const closeAt = Date.parse(`${today}T15:05:00+08:00`);
  let now = closeAt - 60_000;
  let resolved = false;
  let onlyNear = false;
  const requested = [];
  const market = collector(store, async () => offline, () => now);
  const currentQuote = () => ({ ...asBar(day(today)), high: 10.2, name: '远端争议测试', price: 10, prevClose: 10, quoteDate: today,
    quoteObservedAt: Math.min(now, Date.parse(`${today}T15:00:00+08:00`)) });
  market.fetchTencentQuote = async () => currentQuote();
  market.collectBatchQuotes = async () => new Map();
  market.collectMarketOverview = async () => ({ capturedAt: new Date(now).toISOString(), marketDate: today,
    marketDateSource: 'live_quote', indices: [], marketDataError: '测试中不使用大盘评分' });
  market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { mode, limit }) {
    const available = now < closeAt ? dates.slice(0, -1) : dates;
    if (instrument.kind === 'index') return available.slice(-limit).map(date => asBar(day(date)));
    requested.push(limit);
    if (!resolved && !onlyNear && mode === 'qfq' && limit > 300) return [];
    return available.slice(-(onlyNear ? Math.min(limit, 260) : limit)).map(date => ({ ...asBar(day(date)),
      high: date === disputed && id === 'one' && !resolved ? 10.9 : 10.2 }));
  } })) });
  const item = store.saveWatchItem({ ...symbol, name: currentQuote().name, preferredStrategy: 'atr_vol_trend', positionStatus: 'holding',
    holdingShares: 100, costPrice: 10, positionOpenedAt: `${opened}T10:00:00+08:00` });
  const initial = await market.history.read({}, symbol, 490, { quote: currentQuote(), requireCurrent: true, fallbackLimit: 260 });
  assert.equal(initial.archiveUnavailableThrough, disputed);
  assert.equal(initial.raw.at(-1).date, yesterday);
  const scanner = new MarketScanner(store, {}, market, {});
  const run = async (time, trigger = 'scheduled') => {
    now = time;
    requested.length = 0;
    return await scanner.scanNow({ trigger });
  };
  const confirmPaused = scan => {
    assert.match(scan.targets[0]?.levels?.dataPausedReason ?? '', /已暂停吊灯保护线/);
    assert.equal(store.watchItem(item.id).stopEffectivePrice, null);
  };
  confirmPaused(await run(closeAt - 30_000));
  assert.deepEqual(requested, []);

  confirmPaused(await run(closeAt));
  assert.ok(requested.some(limit => limit > 410));
  const refreshed = store.readMarketHistory(symbol.tencentCode);
  assert.equal(refreshed.raw.at(-1).date, today);
  assert.equal(refreshed.raw.length, 260);
  confirmPaused(await run(closeAt + 30_000));
  assert.deepEqual(requested, []);
  assert.equal(store.readMarketHistory(symbol.tencentCode).retryCoverageAt, refreshed.retryCoverageAt);

  onlyNear = true;
  confirmPaused(await run(refreshed.retryCoverageAt));
  assert.ok(requested.some(limit => limit > 410));
  const partial = store.readMarketHistory(symbol.tencentCode);
  assert.equal(partial.raw.length, 260);
  assert.ok(partial.archiveRequestedCount > 410);
  onlyNear = false;
  resolved = true;
  const manual = await run(now + 30_000, 'manual');
  assert.ok(requested.some(limit => limit > 410));
  assert.doesNotMatch(manual.targets[0]?.levels?.dataPausedReason ?? '', /已暂停吊灯保护线/);
  assert.equal(store.watchItem(item.id).stopLastFinalizedDate, today);
  assert.deepEqual(store.marketPriceConflicts(symbol.tencentCode, 'sandbox'), []);
});

test('定时扫盘在途时，手动和托盘请求合并为结束后的一次复核', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const scanner = new MarketScanner(store, {}, {}, {});
  const triggered = [];
  const gate = Promise.withResolvers();
  scanner._executeScan = async ({ trigger }) => {
    triggered.push(trigger);
    if (trigger === 'scheduled') await gate.promise;
    return { trigger };
  };
  const scheduled = scanner.scanNow({ trigger: 'scheduled' });
  const manual = scanner.scanNow({ trigger: 'manual' });
  const tray = scanner.scanNow({ trigger: 'tray' });
  assert.deepEqual(triggered, ['scheduled']);
  gate.resolve();
  const [automated, requested, repeated] = await Promise.all([scheduled, manual, tray]);
  assert.deepEqual(triggered, ['scheduled', 'manual']);
  assert.equal(automated.trigger, 'scheduled');
  assert.equal(requested.trigger, 'manual');
  assert.equal(repeated, requested);
});

test('恢复远端原价争议后用新行情重建持仓峰值与建仓日吊灯证据', async t => {
  const dates = tradingDays(440);
  const opened = dates[75], date = dates.at(-1);
  const now = () => Date.parse(`${date}T16:00:00+08:00`);
  for (const entryConflict of [false, true]) await t.test(entryConflict ? '建仓日的吊灯峰值' : '普通持仓的盘中峰值', async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    const disputed = entryConflict ? opened : dates.at(-330);
    const rows = dates.map(date => ({ date, open: 10, high: date === disputed ? 11 : 10.2, low: 9.8, close: 10, volume: 200 }));
    const market = collector(store, async () => offline, now);
    const quote = { ...rows.at(-1), price: 10, prevClose: 10, name: '峰值复核测试', quoteDate: date,
      quoteObservedAt: Date.parse(`${date}T15:00:00+08:00`) };
    market.fetchTencentQuote = async () => quote;
    let phase = 'original';
    market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { mode, limit }) {
      if (phase === 'disputed' && instrument.kind === 'stock' && mode === 'qfq' && limit > 300) return [];
      return rows.slice(-limit).map(bar => instrument.kind === 'stock' && bar.date === disputed &&
        (phase === 'resolved' || (phase === 'disputed' && id === 'two')) ? { ...bar, high: 10.3 } : bar);
    } })) });
    const item = store.saveWatchItem({ ...symbol, name: quote.name, preferredStrategy: entryConflict ? 'atr_vol_trend' : 'asymmetric_reentry',
      positionStatus: 'holding', holdingShares: 100, costPrice: 10, peakPrice: 10.1, positionOpenedAt: `${opened}T10:00:00+08:00` });
    if (!entryConflict) store.updateWatchPeakPrice(item.id, 10.15, true);
    store.updateWatchPeakPrice(item.id, 11, entryConflict);
    const recent = await market.history.read({}, symbol, 260, { quote, requireCurrent: true, recent: true });
    if (entryConflict) store.updateWatchChandelierState(item.id, { stopAnchorBasisAt: item.positionOpenedAt,
      stopHistoryRevision: `sandbox:${recent.priceRevision}`, stopInitPrice: 9.2, stopEffectivePrice: 10.4,
      stopStage: 'chandelier', stopLastFinalizedDate: dates.at(-2), stopInputSnapshot: JSON.stringify({ atrAtEntry: 0.4, peakHigh: 11 }) });

    phase = 'disputed';
    await market.history.read({}, symbol, 430, { quote, requireCurrent: true, fallbackLimit: 260 });
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
    const parked = store.watchItem(item.id);
    assert.equal(parked.peakNeedsReview, 1);
    assert.equal(parked.entryDayPeak, entryConflict ? null : 10.15);
    assert.equal(parked.manualPeakPrice, 10.1);
    assert.equal(parked.stopEffectivePrice, null);

    phase = 'resolved';
    await market.history.read({}, symbol, 430, { quote, requireCurrent: true, force: true });
    const scanner = new MarketScanner(store, {}, market, {});
    const signal = await scanner.scanSingleTarget(item.id);
    const current = store.watchItem(item.id);
    assert.equal(current.peakNeedsReview, 0);
    assert.equal(current.peakPrice, entryConflict ? 10.2 : 10.3);
    if (entryConflict) {
      assert.equal(current.stopLastFinalizedDate, date);
      assert.equal(current.stopEffectivePrice, 9.2);
      assert.notEqual(signal.levels.decisionBasis, CHANDELIER_EXIT_BASIS);
    }
  });
});

test('长窗重复遇到同一旧断点保留近窗信号，近窗修订和越界仍使旧信号失效', async () => {
  const dates = tradingDays(324);
  const [olderExDate, nearExDate] = [dates[12], dates.at(-2)];
  const date = dates.at(-1);
  const now = Date.parse(`${date}T16:00:00+08:00`);
  const root = await mkdtemp(join(tmpdir(), 'finsoft-recent-history-'));
  const calls = [];
  let fault = '';
  let outage = false;
  let recentHigh = 10;
  const source = { id: 'fixture', bars: async (_context, instrument, { mode, limit }) => {
    if (instrument.kind === 'index') return dates.slice(-limit).map(value => asBar(day(value)));
    calls.push(limit);
    if (outage) return [];
    return dates.slice(-limit).map(value => {
      const bar = asBar(day(value, fault && mode === 'raw' && value < fault ? 20 : 10));
      if (value === nearExDate) bar.high = Math.max(bar.high, recentHigh);
      return bar;
    });
  } };
  let market;
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true, collectorFactory: (_sandbox, store) => {
    market = collector(store, async () => offline, () => now);
    market.history.configure({ sources: withFixtureWitness([source]) });
    market.fetchQuoteWithFallback = async () => ({ name: '近窗核验测试' });
    return market;
  } });
  try {
    const { store } = app;
    const snapshot = () => store.readMarketHistory(symbol.tencentCode);
    const currentSignal = () => ({ levels: { marketHistoryRevision: snapshot().priceRevision, marketHistoryLastDate: date } });
    const accepts = signal => store.acceptsSignalHistory(signal, symbol.tencentCode, now, []);
    const baseline = await market.collectBacktestHistory(symbol, 360);
    assert.equal(baseline.rawBars.length, dates.length);
    const longSignal = currentSignal();
    assert.equal(accepts(longSignal), true);

    fault = olderExDate;
    calls.length = 0;
    const shortened = await market.collectBacktestHistory(symbol, 380);
    assert.equal(shortened.rawBars.length, 260);
    assert.equal(shortened.rawBars[0].date, dates.at(-260));
    assert.equal(shortened.rawBars.at(-1).date, date);
    assert.equal(shortened.historyEvidence.archiveLimited, true);
    assert.equal(shortened.historyEvidence.archiveUnavailableThrough, olderExDate);
    assert.notEqual(shortened.historyVersion, baseline.historyVersion);
    assert.equal(accepts(longSignal), false);
    assert.ok(calls.some(limit => limit > 360) && calls.some(limit => limit <= 262));
    assert.equal(snapshot().valid, true);
    assert.equal((await market.collectDailyHistory(symbol, 260, { requireCurrent: true })).historyVersion, shortened.historyVersion);
    const nearSignal = currentSignal();
    assert.equal(accepts(nearSignal), true);

    outage = true;
    const retained = await market.collectBacktestHistory(symbol, 380);
    assert.equal(retained.historyVersion, shortened.historyVersion);
    assert.equal(snapshot().valid, true);
    outage = false;

    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
    const response = await post('/api/backtest/run', { code: symbol.code, days: 320 });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.historyCoverage.availableBars, 260);
    assert.match(result.accountingWarning, new RegExp(olderExDate));
    assert.equal(result.canBind, false);
    assert.equal(result.historyVersion, null);
    assert.ok(result.results.every(strategy => !strategy.bindingToken));
    assert.equal(accepts(nearSignal), true);
    assert.deepEqual(snapshot().revisionDates, []);

    for (const days of [180, 200]) {
      // 200 日加预热恰好用完 260 根，额外预取的两根不影响绑定资格。
      outage = days === 200;
      const shorterResponse = await post('/api/backtest/run', { code: symbol.code, days });
      const shorter = await shorterResponse.json();
      assert.equal(shorterResponse.status, 200, JSON.stringify(shorter));
      assert.equal(shorter.period.tradingDays, days);
      assert.equal(shorter.canBind, true);
      assert.ok(shorter.results.some(strategy => strategy.bindingToken));
      assert.doesNotMatch(shorter.accountingWarning, /本次只回测已核验的近窗/);
    }
    outage = false;

    recentHigh = 10.03;
    await market.collectBacktestHistory(symbol, 380);
    assert.equal(accepts(nearSignal), false);
    assert.deepEqual(snapshot().revisionDates, [nearExDate]);

    fault = nearExDate;
    await assert.rejects(market.collectBacktestHistory(symbol, 380), { message: new RegExp(nearExDate) });
    assert.equal(snapshot().valid, false);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('只有第 9 套风格基准的长窗不足时，普通策略仍可按完整区间绑定', async () => {
  const dates = tradingDays(410);
  const now = Date.parse(`${dates.at(-1)}T16:00:00+08:00`);
  const root = await mkdtemp(join(tmpdir(), 'finsoft-style-archive-'));
  const sources = ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { limit }) {
    if (instrument.tencentCode === 'sh000300' && limit > 300) return [];
    const count = instrument.tencentCode === 'sh600519' ? Math.min(limit, 260) : limit;
    return dates.slice(-count).map(date => asBar(day(date)));
  } }));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
    collectorFactory: (_sandbox, store) => {
      const market = collector(store, async () => offline, () => now);
      market.history.configure({ sources });
      market.fetchQuoteWithFallback = async () => ({ name: '风格基准长窗测试' });
      return market;
    } });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
    const response = await post('/api/backtest/run', { code: symbol.code, days: 340, benchmarkCode: 'sh000300' });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.period.tradingDays, 340);
    assert.equal(result.styleBenchmark.archiveLimited, true);
    assert.equal(result.verificationRequired, false);
    assert.equal(result.canBind, true);
    assert.equal(result.results.filter(row => row.bindingToken).length, 3);
    assert.doesNotMatch(result.accountingWarning, /本次只回测已核验的近窗/);
    const atr = result.results.find(row => row.strategyId === 'atr_vol_trend');
    assert.equal(atr.bindingToken, undefined);
    assert.match(atr.comparisonUnavailableReason, /风格基准日 K 未覆盖/);

    const truncatedResponse = await post('/api/backtest/run', { code: '600519', days: 320, benchmarkCode: 'sh000300' });
    const truncated = await truncatedResponse.json();
    assert.equal(truncatedResponse.status, 200, JSON.stringify(truncated));
    assert.equal(truncated.period.tradingDays, 200);
    assert.equal(app.store.readMarketHistory('sh600519').archiveLimited, undefined);
    assert.equal(truncated.canBind, false);
    assert.ok(truncated.results.every(row => !row.bindingToken));
    assert.match(truncated.accountingWarning, /日 K 覆盖不足/);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('上证或风格基准遇到验证页时，回测返回对应验证提示', async t => {
  const dates = tradingDays(410);
  const now = () => Date.parse(`${dates.at(-1)}T16:00:00+08:00`);
  const verificationUrl = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
  const challenge = Object.assign(new AppError('基准行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 }), { verificationUrl });
  for (const blocked of ['sh000001', 'sh000300']) {
    for (const nearAvailable of [true, false]) await t.test(`${blocked} ${nearAvailable ? '有近窗' : '全部受阻'}`, async t => {
      const store = new FinancialStore(':memory:');
      t.after(() => store.close());
      const market = collector(store, async () => offline, now);
      market.fetchQuoteWithFallback = async () => ({ name: '基准验证测试' });
      market.history.configure({ sources: ['one', 'two'].map(id => ({ id, async bars(_context, instrument, { limit }) {
        if (instrument.tencentCode === blocked && (!nearAvailable || limit > 300)) throw challenge;
        return dates.slice(-limit).map(date => asBar(day(date)));
      } })) });

      const result = await market.collectBacktestHistory(symbol, 360, { benchmarkConfig: 'sh000300', requiredBars: 358 });
      assert.equal(result.rawBars.length, 360);
      assert.equal(result.historyEvidence.archiveLimited, false);
      assert.equal(result.historyEvidence.benchmarkArchiveLimited, blocked === 'sh000001');
      assert.equal(result.styleBenchmark.available, blocked === 'sh000001' || nearAvailable);
      assert.equal(result.styleBenchmark.archiveLimited, blocked === 'sh000300' && nearAvailable);
      assert.equal(result.verificationRequired, true);
      assert.equal(store.marketVerificationUrl(), verificationUrl);
    });
  }
});

test('回测交付前风格基准换版时只撤下第 9 套的排名和绑定', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-style-ranking-'));
  const dates = tradingDays(210);
  const last = dates.at(-1);
  const sh = normalizeSymbol('SH000001', 'index');
  const style = normalizeSymbol('SH000300', 'index');
  const bar = (date, price, volume) => ({ date, volume, open: +(price * 0.997).toFixed(2), close: +price.toFixed(2),
    high: +(price * 1.002).toFixed(2), low: +(price * 0.991).toFixed(2) });
  const benchmark = dates.map((date, i) => bar(date, 3000 * (1 + i * 0.001), 200_000_000 + (i % 7 === 0 ? 100_000_000 : 0)));
  // 固定生成一段第 9 套有实际交易且样本内唯一领先的行情。
  let state = 21;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  let price = 10;
  const bars = dates.map((date, i) => {
    price *= 1.0015 + (random() - 0.5) * 0.019 + Math.sin(i / 7) * 0.003;
    return bar(date, price, Math.floor(120_000 * (0.55 + random() * 1.15)));
  });
  let updateDuringCollection = false;
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
    collectorFactory: (_sandbox, store) => {
      const publish = (instrument, raw, priceRevision) => store.publishMarketHistory(instrument, finalizedTestHistory({
        kind: instrument.kind, raw, adjusted: raw, priceRevision, revisionDates: [], finalizedDate: last, finalizedVendors: ['one', 'two']
      }));
      publish(symbol, bars, 1);
      publish(sh, benchmark, 1);
      publish(style, benchmark, 1);
      const historyVersion = instrument => marketHistoryVersion(store.readMarketHistory(instrument.tencentCode));
      return {
        now: () => Date.parse(`${last}T16:00:00+08:00`),
        async collectBacktestHistory(instrument) {
          const version = historyVersion(style);
          if (updateDuringCollection) publish(style, benchmark.map(row => bar(row.date, row.close * 0.9, row.volume)), 2);
          return { symbol: instrument, name: '风格排名测试', bars, rawBars: bars, historyVersion: historyVersion(symbol),
            benchmarkVersion: historyVersion(sh), historyEvidence: { marketDailyBars: benchmark, styleMarketDailyBars: benchmark },
            styleBenchmark: { available: true, effectiveCode: style.tencentCode, name: '沪深300', version } };
        }
      };
    } });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const token = new URL(app.launchUrl).hash.split('=')[1];
    headers.Authorization = 'Bearer ' + (await (await post('/api/session', { token })).json()).session;
    const run = async () => {
      const response = await post('/api/backtest/run', { code: symbol.code, days: 150, benchmarkCode: style.tencentCode });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    };
    const atrOf = result => result.results.find(strategy => strategy.strategyId === 'atr_vol_trend');
    const baseline = await run();
    assert.equal(baseline.bestStrategyId, 'atr_vol_trend');
    assert.ok(atrOf(baseline).bindingToken);

    updateDuringCollection = true;
    const updated = await run();
    const atr = atrOf(updated);
    assert.notEqual(updated.bestStrategyId, 'atr_vol_trend');
    assert.notEqual(updated.snapshotVersion, baseline.snapshotVersion);
    assert.equal(updated.canBind, true);
    assert.equal(updated.styleBenchmark.available, false);
    assert.equal(atr.inSampleRankScore, null);
    assert.match(atr.inSampleUnavailableReason, /风格基准日 K 已更新/);
    assert.equal(atr.bindingToken, undefined);
    assert.equal(updated.results.filter(strategy => strategy.bindingToken).length, 3);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('手动重建独立补采近窗，旧定稿票和本轮长窗都不能代替近窗证据', async t => {
  const dates = tradingDays(490);
  const later = dates.at(-1);
  const date = dates.at(-2);
  const disputed = dates.at(-330);
  const nearDate = dates.at(-50);
  const rows = dates.map(date => ({ date, open: 10, high: date === nearDate ? 10 : 10.2,
    low: date === nearDate ? 10 : 9.8, close: 10, volume: 200 }));
  for (const [mode, expectedValid] of [
    ['recover', true], ['single', true], ['short-candidate', true], ['short-proof', true], ['invalid-short-proof', true],
    ['price', false], ['volume', false], ['stale', false]
  ]) await t.test(mode, async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let currentDate = date;
    const market = collector(store, async () => offline, () => Date.parse(`${currentDate}T16:00:00+08:00`));
    market.fetchTencentQuote = async () => ({ ...rows.find(bar => bar.date === currentDate), price: 10, prevClose: 10,
      name: '近窗核验', quoteDate: currentDate, quoteObservedAt: Date.parse(`${currentDate}T15:00:00+08:00`) });
    const calls = [];
    let phase = 'healthy';
    market.history.configure({ sources: ['primary', 'secondary', 'short'].map(id => ({
      id, async bars(_context, _symbol, { mode: basis, limit }) {
        calls.push({ id, basis, limit });
        const active = rows.filter(bar => bar.date <= (phase === 'stale' ? date : currentDate));
        if (phase === 'healthy') return id === 'short' ? [] : active.slice(-limit);
        if (limit > 300) {
          if (id === 'short') return phase === 'short-candidate' ? active.slice(-260) : [];
          if (basis === 'qfq') return [];
          return active.slice(-limit).map(bar => bar.date === disputed && id === 'secondary' ? { ...bar, high: 10.4 } : bar);
        }
        if (id === 'short' || (id === 'secondary' && ['single', 'short-candidate', 'volume'].includes(phase))) return [];
        if (id === 'secondary' && ['short-proof', 'invalid-short-proof'].includes(phase)) {
          if (basis !== 'raw') return [];
          return active.slice(-20).map(bar => bar.date === currentDate && phase === 'invalid-short-proof'
            ? { ...bar, high: 10.4 } : bar);
        }
        return active.slice(-limit).map(bar => {
          if (bar.date !== nearDate) return bar;
          if (phase === 'price' && id === 'secondary') return { ...bar, high: 10.4 };
          if (phase === 'volume' && basis === 'raw') return { ...bar, volume: 0 };
          return bar;
        });
      }
    })) });
    const initial = await market.history.read({}, symbol, 260, { requireCurrent: true, requireDualSource: true });
    assert.deepEqual(initial.finalizedVendors, ['primary', 'secondary']);
    const prior = store.readMarketHistory(symbol.tencentCode);
    calls.length = 0;
    phase = mode === 'recover' ? 'partial' : mode;
    if (mode === 'stale') currentDate = later;
    if (mode === 'recover' || mode === 'short-proof') {
      const partial = await market.rebuildTargetKlines(symbol);
      assert.equal(partial.archiveLimited, true);
      assert.equal(partial.archiveUnavailableThrough, disputed);
      assert.equal(partial.dailyRawCount, 260);
      const saved = store.readMarketHistory(symbol.tencentCode);
      assert.equal(saved.archiveRequestedCount, 360);
      assert.deepEqual(saved.finalizedVendors, ['primary', 'secondary']);
      assert.ok(calls.some(call => call.limit === 261 && call.id === 'secondary' && call.basis === 'raw'));
      if (mode === 'recover') {
        currentDate = later;
        phase = 'healthy';
        const next = await market.history.read({}, symbol, 260, { requireCurrent: true, recent: true });
        assert.equal(next.raw.at(-1).date, later);
        assert.equal(next.archiveUnavailableThrough, disputed);
        const full = await market.rebuildTargetKlines(symbol);
        assert.equal(full.dailyRawCount, 360);
        assert.equal(full.archiveLimited, false);
        assert.equal(store.readMarketHistory(symbol.tencentCode).archiveUnavailableThrough, undefined);
      }
    } else {
      await assert.rejects(market.rebuildTargetKlines(symbol), mode === 'invalid-short-proof'
        ? { status: 502, message: /定稿日 K 尚未获得两家独立行情源确认/ } : { status: 502 });
      assert.deepEqual(store.readMarketHistory(symbol.tencentCode), { ...prior, valid: expectedValid });
    }
    assert.ok(calls.some(call => call.limit > 300));
    assert.ok(calls.some(call => call.limit === 261));
  });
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
  }, () => Date.parse(checkDate + 'T12:00:00+08:00'), { fixtureWitness: true });
  try {
    await market.collectDailyHistory(symbol, 360);
    mode = 'short';
    await assert.rejects(market.rebuildTargetKlines(symbol), { status: 502 });
    assert.equal(store.readMarketHistory(symbol.tencentCode).raw.length, 80);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
    mode = 'wrong-basis';
    checkDate = days[81];
    await assert.rejects(market.collectDailyHistory(symbol, 360), { status: 502 });
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
    mode = 'healthy';
    checkDate = days[80];
    assert.equal((await market.collectDailyHistory(symbol, 360)).raw.length, 80);
    assert.equal(store.readMarketHistory(symbol.tencentCode).valid, true);
  } finally { store.close(); }
});

test('首次日线主源只返回一根时选择覆盖完整的备用源', async () => {
  const dates = tradingDays(125);
  const raw = dates.slice(0, 120).map(date => day(date));
  const store = new FinancialStore(':memory:');
  const market = collector(store, async url => {
    if (url.includes('proxy.finance.qq.com')) return tencent(raw.slice(-1));
    if (url.includes('push2his.eastmoney.com')) {
      return json({ data: { market: 1, code: '600000', klines: raw.map(row => row.join(',')) } });
    }
    return offline;
  }, () => Date.parse(dates[119] + 'T16:00:00+08:00'), { fixtureWitness: true });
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
    market.history.configure({ sources: [...market.history.sources, { id: 'fixture-raw-witness',
      bars: async (_context, _symbol, { mode }) => mode === 'raw' ? rows.slice(-1).map(asBar) : [] }] });
    const result = await market.collectDailyHistory(symbol, 60);
    assert.deepEqual(result.raw, rows.map(asBar));
    assert.deepEqual(store.readMarketHistory(symbol.tencentCode).sources, ['sina', 'tencent']);
    hasQfq = false;
    await assert.rejects(market.rebuildTargetKlines(symbol), { status: 502 });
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
    const market = collector(store, async url => url.includes('fqkline') ? tencent(raw, adjusted) : offline,
      () => now, { fixtureWitness: true });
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
        if (cached) store.publishMarketHistory(symbol, finalizedTestHistory({
          kind: 'stock', raw, adjusted, checkedDate: date, checkedAfterClose: true, requestedCount: 2,
          priceRevision: 0, revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
        }));
        const history = new MarketHistory(store, () => Date.parse(date + 'T16:00:00+08:00'), withFixtureWitness([{
          id: 'fixture', bars: async (_context, _symbol, { mode }) => cached ? [] : mode === 'qfq' ? adjusted : raw
        }]));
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
    const history = new MarketHistory(store, () => now, withFixtureWitness([{
      id: 'fixture', bars: async (_context, _symbol, { mode }) => mode === 'qfq' ? adjusted : raw
    }]));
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
    const history = new MarketHistory(store, () => Date.now(), withFixtureWitness([{
      id: 'fixture', bars: async (_context, _symbol, { mode }) => mode === 'qfq' ? adjusted : raw
    }]));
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
    const history = new MarketHistory(store, () => Date.now(), withFixtureWitness([{
      id: 'fixture', bars: async (_context, _symbol, { mode }) => {
        requested.resolve();
        await release.promise;
        return mode === 'qfq' ? adjusted : raw;
      }
    }]));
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
  const market = collector(store, async url => url.includes('fqkline') ? tencent(rows) : offline, now, { fixtureWitness: true });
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
  store.publishMarketHistory(symbol, finalizedTestHistory({ kind: symbol.kind, raw: bars, adjusted: bars, priceRevision: 1,
    revisionDates: [revised], calendarRevisionDates: [], highRevisionDates: [revised] }));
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
  const market = collector(store, async url => url.includes('fqkline') ? tencent(rows) : offline, () => now, { fixtureWitness: true });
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
    await market.rebuildTargetKlines(symbol);
    assert.equal(store.acceptsSignalHistory(signal, symbol.tencentCode, now), false);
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

test('历史日 K 更正后，自动 AI 复核的在途结果不会写入原信号', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const item = store.saveWatchItem({ ...symbol, name: '自动复核测试' });
  store.saveSettings({ alertOnWatchlistSignal: true, smtp: { enabled: true }, llm: { enabled: true, triggerOnAlert: true } });
  const date = '2025-01-02';
  const now = Date.parse(date + 'T14:00:00+08:00');
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const scanner = new MarketScanner(store, {}, { now: () => now }, { sendSignal: () => assert.fail('旧信号不能推送') }, {
    llmReviewer: async () => { entered.resolve(); return finish.promise; }
  });
  const signal = store.recordSignal({ ...record(store, item, date), levels: testSignalLevels(store, item, now, date) }, { forceHistory: true });
  const attempt = scanner.maybeAlert(signal, null);
  await Promise.race([entered.promise, attempt.then(() => assert.fail('未发起自动 AI 复核'))]);
  const original = store.readMarketHistory(symbol.tencentCode);
  const bar = { ...original.raw[0], high: 10.1 };
  store.publishMarketHistory(symbol, { ...original, raw: [bar], adjusted: [bar],
    priceRevision: 1, revisionDates: [bar.date] });
  finish.resolve({ verdict: '观望', summary: '已失效的旧日 K' });
  assert.equal(await attempt, false);
  assert.equal(store.getSignal(signal.id).llmReview, null);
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


test('除权日盘中轮动保留前复权截止日，仍能使用截至昨日的区间', async t => {
  const dates = tradingDays(7);
  const today = dates.pop(), yesterday = dates.at(-1);
  const etf = normalizeSymbol('SH510300', 'etf');
  const original = dates.map(date => asBar(day(date, 2)));
  const adjusted = dates.map(date => asBar(day(date, 1.96)))
    .concat({ ...asBar(day(today, 1.96)), exRightPreviousDate: yesterday });
  for (const ids of [['today', 'yesterday'], ['yesterday', 'today']]) await t.test(ids.join(' → '), async t => {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let during = false;
    let now = Date.parse(`${yesterday}T16:00:00+08:00`);
    const history = new MarketHistory(store, () => now, ids.map(id => ({ id, async bars(_context, _instrument, { mode, limit }) {
      if (!during || id === 'yesterday') return original.slice(-limit);
      return (mode === 'qfq' ? adjusted : original.concat(asBar(day(today, 1.96)))).slice(-limit);
    } })));
    const baseline = await history.read({}, etf, dates.length, { requireCurrent: true });
    during = true;
    now = Date.parse(`${today}T10:05:00+08:00`);
    const rotation = await history.readRotation({}, etf, dates.length);
    assert.equal(rotation.raw.at(-1).date, yesterday);
    assert.equal(rotation.raw.length, dates.length);
    assert.deepEqual(rotation.adjusted, original);
    assert.equal(Object.keys(rotation.rotationProof).length, dates.length);
    assert.deepEqual(store.marketPriceConflicts(etf.tencentCode, 'sandbox'), []);
    assert.equal(marketHistoryVersion(store.readMarketHistory(etf.tencentCode)), marketHistoryVersion(baseline));
  });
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

  const legacy = { ...pending, tradeProofVersion: 2, rotationProof: { ...pending.rotationProof, [lastDate]: ['sina', 'tencent'] } };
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
    : offline, clock, { fixtureWitness: true });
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
  const market = collector(store, get, clock, { fixtureWitness: true });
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
    store.publishMarketHistory(symbol, finalizedTestHistory({ kind: 'stock', raw: missing, adjusted: missing, priceRevision: 2,
      checkedDate: dates.at(-2), revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] }));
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
    { id: 'backup', bars: async (_, symbol) => symbol.kind === 'index' ? bars : [] },
    { id: 'final-witness', bars: async (_, __, { mode }) => mode === 'raw' ? bars.slice(-1) : [] }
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
  store.publishMarketHistory(symbol, finalizedTestHistory({ kind: 'stock', raw: bars, adjusted: bars, priceRevision: 1, revisionDates: [] }));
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
    store.publishMarketHistory(instrument, finalizedTestHistory({ kind: instrument.kind, raw, adjusted: raw, priceRevision: 1, revisionDates: [] }));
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
  const history = new MarketHistory(store, now, withFixtureWitness([{ id: 'daily', supports: () => true, bars: async () => bars }]));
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
      store.publishMarketHistory(instrument, finalizedTestHistory({ kind: instrument.kind, raw, adjusted: raw, priceRevision: 1, revisionDates: [] }));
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
  const history = new MarketHistory(store, now, withFixtureWitness([{ id: 'daily', supports: () => true, bars: async () => { reads++; return bars; } }]));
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
  const history = new MarketHistory(store, () => clock, withFixtureWitness([{ id: 'primary',
    bars: async () => { calls++; return createBars(date, volume); }
  }]));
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
    let spare;
    const history = new MarketHistory(store, () => clock, [
      { id: 'tencent', bars: async () => bars },
      { id: 'sina', bars: async (_context, _symbol, { mode }) => mode === 'raw' ? spare ??
        [{ ...bars.at(-1), volume: null }] : [] }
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
    }
    const conflict = await read(quote);
    assert.equal(conflict.valid, true, '上游暂不可用时保留已核验的价格');
    assert.equal(conflict.raw.at(-1).volume, null);
    assert.equal(conflict.raw.at(-1).volumeConflict, true);
    assert.equal(store.watchItem(item.id).stopLastFinalizedDate, null);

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
        return backupAvailable ? through(raw) : [{ ...through(raw).at(-1), volume: null }];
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
        if (mode !== 'raw') return [];
        if (sym.kind === 'index') return shBars;
        backupReads++;
        return dual ? raw.with(-1, { ...raw.at(-1), volume: 0 }) : [{ ...raw.at(-1), volume: null }];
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
    const item = store.saveWatchItem({ ...symbol, name: '共用成交闸门测试', preferredStrategy: dual ? 'atr_vol_trend' : 'asymmetric_reentry',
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
  store.publishMarketHistory(index, finalizedTestHistory({ kind: 'index', raw: shBars, adjusted: shBars, priceRevision: 1, revisionDates: [] }));
  store.publishMarketHistory(symbol, finalizedTestHistory({ kind: 'stock', raw, adjusted: raw, priceRevision: 1, revisionDates: [] }));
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
  store.publishMarketHistory(symbol, finalizedTestHistory({ kind: 'stock', raw: raw.with(-2, { ...raw.at(-2), volume: null, volumeConflict: true }),
    adjusted: raw, priceRevision: 2, revisionDates: [previous] }));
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
  const history = new MarketHistory(store, () => clock, withFixtureWitness([{ id: 'daily', bars: async () => {
    calls++;
    if (unavailable) throw new Error('上游暂不可用');
    return conflict ? bars.with(-1, { ...bars.at(-1), close: 9.8 }) : bars;
  } }]));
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
