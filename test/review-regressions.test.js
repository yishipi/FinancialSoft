import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { analyzeMarket, analyzeTarget, getIntradayProgress } from '../src/analyzer.js';
import { computePerformanceStats } from '../src/backtestMetrics.js';
import { publishTestHistory, testHistoryLevels, testSignalLevels } from '../test-support/publishedHistory.js';
import { compareAllStrategies, evaluateStrategySignal, getExchangeLimitPrices, runBacktest } from '../src/backtester.js';
import { calcRSI } from '../src/indicators.js';
import { AppError, decimal, isTradableSymbol, MARKET_VERIFICATION_REQUIRED, normalizeSymbol } from '../src/input.js';
import { compareIntradayStrategies, evaluateIntradaySignal, runIntradayBacktest, sessionVwap } from '../src/intradayBacktester.js';
import { aggregateIntradayByDay, intradayCloseTimes } from '../src/intradayKlines.js';
import { parseTencentQuotePayload, SandboxMarketCollector } from '../src/marketData.js';
import { canSellOnPurchaseDay, openingFillPrice } from '../src/market/exchangeRules.js';
import { backtestInputVersion, MarketHistory, marketBasisBreaks, marketHistoryVersion } from '../src/market/history.js';
import { quotePricesConsistent } from '../src/market/quote.js';
import { marketCoverage } from '../src/market/snapshot.js';
import { dailySources } from '../src/market/sources.js';
import { startApp, trayScanMessage } from '../src/main.js';
import { MarketScanner } from '../src/scanner.js';
import { BrowserSandboxRuntime } from '../src/sandbox.js';
import { NotificationService } from '../src/notifier.js';
import { restoreNotificationConfig } from '../src/notificationChannels.js';
import { previewCron } from '../src/cron.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { calcOvernightIntraday, calcPairsSpread, calcRBreaker } from '../src/shortTermMath.js';
import { upgradeExitOrder } from '../src/positionRisk.js';
import { evaluateSignalScorecard, summarizeScorecard } from '../src/scorecard.js';
import { currentRadarSnapshot, scanSectorRotationRadar } from '../src/sectorRadar.js';
import { FinancialStore } from '../src/store.js';
import { getMarketSession, getShanghaiTime, isMarketQuoteCurrent, tradingDateState } from '../src/tradingClock.js';
import { affordableBuyShares, halfSaleShares } from '../src/tradingCosts.js';

const symbol = normalizeSymbol('SH600000');
const offline = { ok: () => false, status: () => 502 };
const at = (date, time) => Date.parse(`${date}T${time}:00+08:00`);
const closedBar = (date, price = 10, volume = 100) => ({ date, open: price, high: price, low: price, close: price, volume });
const asRow = bar => [bar.date, bar.open, bar.close, bar.high, bar.low, bar.volume];
const json = data => ({ ok: () => true, json: async () => Array.isArray(data) || data == null ? data : { code: 0, ...data } });

function weekdays(count) {
  const dates = [];
  for (const date = new Date('2025-03-03'); dates.length < count; date.setUTCDate(date.getUTCDate() + 1)) {
    const dateStr = date.toISOString().slice(0, 10);
    if (tradingDateState(dateStr) !== 'closed') dates.push(dateStr);
  }
  return dates;
}

function quote(date, time, price = 10, prevClose = 10) {
  return { name: '行情测试', price, prevClose, open: price, high: price, low: price, quoteDate: date, quoteObservedAt: at(date, time) };
}

function marketFor(store, now, get = async () => offline, options = {}) {
  return new SandboxMarketCollector({ withResident: (_sandbox, run) => run({ context: { request: { get } } }) }, store, { now, ...options });
}

function stubBenchmarkHistory(market, raw, priceRevision = 0) {
  const snapshot = { raw, adjusted: raw, priceRevision };
  market.history.read = async (_context, _symbol, _limit, { useSnapshot } = {}) => useSnapshot ? useSnapshot(snapshot) : snapshot;
}

test('上证主源定稿与报价冲突时使用已匹配的备用日 K', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(260), date = dates.at(-1);
  const market = marketFor(store, () => at(date, '15:10'));
  const rows = dates.map(day => closedBar(day, 3300));
  const visited = [];
  market.history.sources = [
    { id: 'primary', bars: async () => {
      visited.push('primary');
      return rows.with(-1, { ...rows.at(-1), low: 3200, close: 3200 });
    } },
    { id: 'backup', bars: async () => { visited.push('backup'); return rows; } }
  ];
  market.fetchTencentBatchIndices = async () => [{ ...quote(date, '15:00', 3300, 3300), code: '000001' }];
  const overview = await market.collectMarketOverview();
  assert.deepEqual(visited, ['primary', 'backup']);
  assert.equal(overview.marketDataError, '');
  assert.equal(overview.shKline.at(-1).close, 3300);
  assert.equal(store.readMarketHistory('sh000001').raw.at(-1).close, 3300);
});

test('后续更正和显式重建都需要两家原始日 K 来源确认', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(5), correctedDay = dates[2];
  let now = at(correctedDay, '15:10'), primaryClose = 10, independentClose = 10;
  const source = (id, close) => ({ id, bars: async () => dates.filter(day => at(day, '15:05') <= now)
    .map(day => day === correctedDay ? { ...closedBar(day), close: close(), high: close() } : closedBar(day)) });
  const primary = source('tencent', () => primaryClose);
  const alternate = source('eastmoney', () => independentClose);
  const history = new MarketHistory(store, () => now, [primary, primary, alternate]);
  const original = await history.read({}, symbol, 3, { quote: quote(correctedDay, '15:00'), requireCurrent: true });
  const reference = () => store.marketReferences(symbol.tencentCode, correctedDay)[0].closePrice;
  assert.equal(reference(), 10);

  primaryClose = independentClose = 10.2;
  await assert.rejects(history.read({}, symbol, 4, { requireCurrent: true }), { code: 'data_unavailable' });
  assert.equal(reference(), 10);
  now = at(dates[3], '16:00');
  independentClose = 10;
  await assert.rejects(history.read({}, symbol, 4, { requireCurrent: true }), /行情源价格冲突/);
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  assert.equal(reference(), 10);

  independentClose = primaryClose;
  const revised = await history.read({}, symbol, 5, { requireCurrent: true });
  assert.equal(revised.raw.find(bar => bar.date === correctedDay).close, 10.2);
  assert.equal(reference(), 10.2);
  assert.ok(revised.priceRevision > original.priceRevision);

  primaryClose = 10.3;
  history.sources = [primary];
  await assert.rejects(history.read({}, symbol, 5, { force: true, requireCurrent: true }), { code: 'data_unavailable' });
  assert.equal(reference(), 10.2);
  independentClose = primaryClose;
  history.sources = [primary, alternate];
  const rebuilt = await history.read({}, symbol, 5, { force: true, requireCurrent: true });
  assert.equal(rebuilt.raw.find(bar => bar.date === correctedDay).close, 10.3);
  assert.equal(reference(), 10.3);
});

test('日线窗口中较早的确认价也受保护，独立来源须同意整组更正', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(6), older = dates[1], newer = dates[3];
  let now = at(older, '15:10');
  let primary = {}, alternate = {};
  const source = (id, updates) => ({ id, bars: async () => dates.filter(day => at(day, '15:05') <= now)
    .map(day => {
      const close = updates()[day] ?? 10;
      return { ...closedBar(day), close, high: close };
    }) });
  const history = new MarketHistory(store, () => now, [source('tencent', () => primary), source('eastmoney', () => alternate)]);
  await history.read({}, symbol, 4, { quote: quote(older, '15:00'), requireCurrent: true });
  now = at(newer, '15:10');
  await history.read({}, symbol, 4, { quote: quote(newer, '15:00'), requireCurrent: true });
  now = at(dates[4], '16:00');
  primary = { [older]: 10.2, [newer]: 10.3 };
  alternate = { [older]: 10.2 };
  await assert.rejects(history.read({}, symbol, 5, { requireCurrent: true }), { code: 'data_unavailable' });
  const closes = () => store.marketReferences(symbol.tencentCode).map(ref => ref.closePrice);
  assert.deepEqual(closes(), [10, 10]);
  alternate = { ...primary };
  const accepted = await history.read({}, symbol, 5, { requireCurrent: true });
  assert.deepEqual(accepted.raw.filter(bar => bar.date === older || bar.date === newer).map(bar => bar.close), [10.2, 10.3]);
  assert.deepEqual(closes(), [10.2, 10.3]);
});

test('东财单标按 f86 核验时效，单标与指数列表都拒绝同代码异市场', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(25), date = dates.at(-1), now = at(date, '10:30');
  const market = marketFor(store, () => now);
  market.fetchTencentQuote = async () => null;
  market.fetchTencentBatchIndices = async () => [];
  stubBenchmarkHistory(market, dates.slice(0, -1).map(day => closedBar(day, 3300)));
  const index = normalizeSymbol('SH000001');
  const single = { f43: 330000, f44: 331000, f45: 329900, f46: 330000,
    f57: '000001', f58: '上证指数', f59: 2, f60: 330000, f86: now / 1000, f107: 1, f124: 0 };
  const list = [{ f12: '000001', f13: 1, f14: '上证指数', f2: 3300, f15: 3310, f16: 3299, f17: 3300, f18: 3300,
    f124: now / 1000 }, { f12: '000001', f13: 0, f14: '异市场同代码', f2: 3300, f15: 3310, f16: 3299, f17: 3300,
    f18: 3300, f124: now / 1000 }, { f12: '000001', f14: '缺市场', f2: 3300, f124: now / 1000 }];
  market.emGet = async (_, url) => {
    const params = new URL(url).searchParams;
    if (url.includes('ulist')) {
      assert.ok(params.get('fields').split(',').includes('f13'));
      return { data: { diff: list } };
    }
    const fields = params.get('fields').split(',');
    assert.ok(fields.includes('f86') && fields.includes('f107'));
    return { data: single };
  };
  const fallback = await market.fetchQuoteWithFallback({}, index.secid, index.tencentCode, '');
  assert.equal(fallback.quoteObservedAt, now);
  assert.equal(fallback.price, 3300);
  assert.equal((await market.collectMarketOverview()).indices[0].name, '上证指数');
  single.f107 = 0;
  await assert.rejects(market.fetchEastmoneyQuote({}, index.secid, ''), { code: 'data_unavailable' });
  delete single.f107;
  await assert.rejects(market.fetchEastmoneyQuote({}, index.secid, ''), { code: 'data_unavailable' });
});

test('行情缺证据时，上证相对强弱和行业榜保持中性', () => {
  const date = '2026-11-27', capturedAt = new Date(at(date, '10:30')).toISOString();
  const target = { capturedAt, watchItem: { ...symbol, name: '测试', positionStatus: 'flat' },
    quote: { ...quote(date, '10:30', 10.5), pctChange: 5 }, dailyKline: [] };
  const missing = analyzeTarget(target, null);
  assert.equal(missing.dimensions.find(d => d.key === 'market').score, 50);
  assert.ok(!missing.reasons.some(reason => reason.includes('跑赢上证')));
  const flat = analyzeTarget(target, { score: 50, pctChange: 0 });
  assert.equal(flat.dimensions.find(d => d.key === 'market').score, 62);
  const overview = { capturedAt, marketDate: date, indices: [{ code: '000001', price: 3300, pctChange: 0 }],
    topSectors: Array.from({ length: 4 }, (_, i) => ({ name: `行业${i}`, pctChange: 3, mainNetInflow: 1e8 })) };
  assert.equal(analyzeMarket({ ...overview, sectorQuoteVerified: false }).dimensions.find(d => d.key === 'sector').score, 50);
  assert.equal(analyzeMarket({ ...overview, sectorQuoteVerified: true }).dimensions.find(d => d.key === 'sector').score, 72);
});

test('日线窗口给盘中占位预留一根，兼容限长来源且拒绝窗口中间缺行', async t => {
  const dates = weekdays(7), date = dates.at(-1);
  for (const cap of [Infinity, 6, 'raw-only']) {
    const store = new FinancialStore(':memory:');
    t.after(() => store.close());
    let now = at(dates.at(-2), '16:00');
    let rows = dates.slice(0, -1).map(day => closedBar(day));
    const counts = [];
    const history = new MarketHistory(store, () => now, [{ id: 'fixture', bars: async (_ctx, _sym, { limit, mode }) => {
      counts.push(limit);
      if (cap === 'raw-only') return (mode === 'qfq' ? rows.filter(bar => bar.date < date) : rows).slice(-6);
      return rows.slice(-Math.min(limit, cap));
    } }]);
    const prior = await history.read({}, symbol, 6, { requireCurrent: true });
    assert.equal(prior.raw.length, 6);
    now = at(date, '10:00');
    rows.push(closedBar(date));
    const morning = await history.read({}, symbol, 6, { requireCurrent: true });
    assert.equal(counts.at(-1), 8);
    assert.equal(morning.raw.length, cap === Infinity ? 6 : 5);
    assert.deepEqual(morning.raw.map(bar => bar.date), morning.adjusted.map(bar => bar.date));
    assert.equal(morning.raw.at(-1).date, dates.at(-2));
    rows = rows.filter(bar => bar.date !== dates[3]);
    await assert.rejects(history.read({}, symbol, 6, { force: true, requireCurrent: true }), { code: 'data_unavailable' });
  }
});

test('已定稿日高核验后供持仓使用，补齐停扫日峰值且排除建仓日前高点', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [prior, entry, missed, date] = weekdays(4);
  const market = marketFor(store, () => at(date, '15:10'));
  const bars = [{ ...closedBar(prior), high: 11 }, { ...closedBar(entry), high: 11 },
    { ...closedBar(missed), high: 10.60 }, { ...closedBar(date), high: 10.20 }];
  market.history.sources = [{ id: 'fixture', bars: async () => bars }];
  market.fetchTencentQuote = async () => ({ ...quote(date, '15:00'), high: 10.95 });
  market.fetchEastmoneyQuote = async () => ({ ...quote(date, '15:00'), high: null, source: 'eastmoney-sandbox' });
  const item = store.saveWatchItem({ ...symbol, name: '持仓测试', positionStatus: 'holding', costPrice: 10, positionOpenedAt: entry });
  const bundle = await market.collectTargetBundle(item);
  assert.equal(bundle.quote.source, 'eastmoney-sandbox');
  assert.equal(bundle.quote.high, 10.20);
  const scanner = new MarketScanner(store, {}, market, {});
  const signal = await scanner.scanSingleTarget(item.id);
  assert.equal(signal.action, 'hold');
  assert.equal(store.watchItem(item.id).peakPrice, 10.60);
});

test('越过已核验涨停价的定稿日高不会入库或抬高持仓峰值', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [entry, date] = weekdays(2);
  const market = marketFor(store, () => at(date, '15:10'));
  const rows = [closedBar(entry), closedBar(date)];
  market.history.sources = [{ id: 'primary', bars: async () => rows.with(-1, { ...rows.at(-1), high: 15 }) }];
  market.fetchTencentQuote = async () => ({ ...quote(date, '15:00'), high: null, limitDown: 9, limitUp: 11 });
  const item = store.saveWatchItem({ ...symbol, name: '定稿限价测试', positionStatus: 'holding', costPrice: 10, positionOpenedAt: entry });
  const scanner = new MarketScanner(store, {}, market, {});
  const rejected = await scanner.scanSingleTarget(item.id);
  assert.equal(rejected.action, 'hold');
  assert.ok(rejected.levels.dataPausedReason);
  assert.equal(store.watchItem(item.id).peakPrice, 10);
  assert.equal(store.readMarketHistory(symbol.tencentCode), null);

  market.history.sources.push({ id: 'backup', bars: async () => rows.with(-1, { ...rows.at(-1), high: 10.8 }) });
  const accepted = await scanner.scanSingleTarget(item.id);
  assert.equal(accepted.levels.dataPausedReason, '');
  assert.equal(store.readMarketHistory(symbol.tencentCode).raw.at(-1).high, 10.8);
  assert.equal(store.watchItem(item.id).peakPrice, 10.8);
});

test('持仓期间的旧定稿日高也按该日历史前收核验', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [entry, missed, date] = weekdays(3);
  const market = marketFor(store, () => at(date, '15:10'));
  const rows = [closedBar(entry), { ...closedBar(missed), high: 15 }, closedBar(date)];
  market.history.sources = [{ id: 'fixture', bars: async () => rows }];
  market.fetchTencentQuote = async () => quote(date, '15:00');
  const item = store.saveWatchItem({ ...symbol, name: '历史峰值测试', positionStatus: 'holding', costPrice: 10, positionOpenedAt: entry });
  const scanner = new MarketScanner(store, {}, market, {});
  const rejected = await scanner.scanSingleTarget(item.id);
  assert.equal(rejected.action, 'hold');
  assert.match(rejected.levels.dataPausedReason, /日 K/);
  assert.equal(store.watchItem(item.id).peakPrice, 10);
  assert.equal(store.readMarketHistory(symbol.tencentCode), null);
});

test('同日缓存和无实时报价锚点的日线回测都拒绝越界历史柱', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(95);
  const date = dates.at(-1);
  const clean = dates.map(day => closedBar(day));
  const dirty = clean.with(72, { ...clean[72], high: 15 });
  const market = marketFor(store, () => at(date, '16:00'));
  market.fetchQuoteWithFallback = async () => ({ ...quote(date, '14:30'), name: '历史验价' });
  market.history.sources = [{ id: 'bad', bars: async () => dirty }];
  store.publishMarketHistory(symbol, { raw: dirty, adjusted: dirty, kind: 'stock', checkedDate: date,
    checkedAfterClose: true, requestedCount: 120, retryCoverageAt: at(date, '16:05'), priceRevision: 0,
    revisionDates: [], calendarRevisionDates: [] });
  await assert.rejects(market.collectBacktestHistory(symbol), { code: 'data_unavailable' });
  assert.equal(store.readMarketHistory(symbol.tencentCode).valid, false);
  market.history.sources.push({ id: 'good', bars: async () => clean });
  const history = await market.collectBacktestHistory(symbol);
  assert.equal(history.rawBars[72].high, 10);
  assert.deepEqual(store.readMarketHistory(symbol.tencentCode).sources, ['good', 'good']);
  assert.equal(compareAllStrategies({ ...history, symbol }).historyCoverage.selectedBars, clean.length);
});

test('回测独立验证证券名称，过期的 ST 报价仍拦截且缺少名称时暂停', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(3);
  const date = dates.at(-1);
  const market = marketFor(store, () => at(date, '16:00'), async () => offline, { minutePricesEnabled: true });
  let name = '*ST测试';
  market.fetchQuoteWithFallback = async () => ({ ...quote(date, '14:30', 15), name });
  market.history.sources = [{ id: 'daily', bars: async () => dates.map(day => closedBar(day)) }];
  await assert.rejects(market.collectBacktestHistory(symbol), /ST/);
  await assert.rejects(market.collectIntradayBacktestHistory(symbol), /ST/);
  assert.equal(store.readMarketHistory(symbol.tencentCode), null);
  name = symbol.code;
  await assert.rejects(market.collectBacktestHistory(symbol), { code: 'data_unavailable' });
  name = '正常证券';
  const historical = await market.collectBacktestHistory(symbol);
  assert.equal(historical.name, name);
  assert.equal(historical.rawBars.at(-1).close, 10);
});

test('收盘分界后的回测重新读取已定稿日线', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(4);
  const date = dates.at(-1);
  let now = at(date, '15:04');
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const market = marketFor(store, () => now);
  market.fetchQuoteWithFallback = async () => ({ ...quote(date, '15:00'), name: '收盘回测' });
  market.history.sources = [{ id: 'daily', bars: async (_context, target) => {
    if (target.tencentCode === symbol.tencentCode) { started.resolve(); await finish.promise; }
    return dates.map(day => closedBar(day));
  } }];
  const running = market.collectBacktestHistory(symbol);
  await started.promise;
  now = at(date, '15:06');
  finish.resolve();
  assert.equal((await running).rawBars.at(-1).date, date);
  assert.equal(store.readMarketHistory(symbol.tencentCode).raw.at(-1).date, date);
});

test('价格越过已提供的限价即换源，盘中缺开高低时不生成日柱', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const [previous, date] = weekdays(2);
  const market = marketFor(store, () => at(date, '10:30'));
  market.history.sources = [{ id: 'fixture', bars: async () => [closedBar(previous)] }];
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:30', 7), open: 10, high: 10, limitDown: 9, limitUp: 11 });
  await assert.rejects(market.collectTargetBundle(symbol), { code: 'data_unavailable' });
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:30', 7), open: 10, high: 10 });
  await assert.rejects(market.collectTargetBundle(symbol), { code: 'data_unavailable' });
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:30', 7), open: 10, high: 10, limitDown: 7, limitUp: 13 });
  await assert.rejects(market.collectTargetBundle(symbol), { code: 'data_unavailable' });
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:30', 10), limitDown: 9, limitUp: 13 });
  await assert.rejects(market.collectTargetBundle(symbol), { code: 'data_unavailable' });
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:30', 10.8), open: null, high: null, low: null });
  const missing = await market.collectTargetBundle(symbol);
  assert.equal(missing.dailyKlineAligned, false);
  assert.equal(missing.dailyKline.length, 0);
  market.fetchEastmoneyQuote = async () => ({ ...quote(date, '10:30', 10.8), open: 10, high: 10.9, low: 9.9 });
  const recovered = await market.collectTargetBundle(symbol);
  assert.equal(recovered.dailyKlineAligned, true);
  assert.equal(recovered.dailyKline.at(-1).open, 10);
  assert.equal(recovered.dailyKline.at(-1).high, 10.9);
});

test('收盘追加保持修订号但淘汰盘中结果，定稿报价时间略早仍可接替', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(32), date = dates.at(-1);
  const etf = normalizeSymbol('SZ159915');
  let now = at(date, '15:02'), finalized = false;
  const market = marketFor(store, () => now);
  market.history.sources = [{ id: 'fixture', bars: async () => dates.slice(0, finalized ? dates.length : -1).map(day => closedBar(day)) }];
  market.fetchTencentQuote = async () => finalized ? quote(date, '15:00')
    : { ...quote(date, '15:01', 10.8), open: 10, low: 10 };
  const view = await market.collectDailyView(etf, 31);
  const item = { ...view.quote, dailyKlineAligned: true, tencentCode: etf.tencentCode,
    marketHistoryRevision: view.marketHistoryRevision, marketHistoryLastDate: view.marketHistoryLastDate };
  const radar = { all: [item] };
  const provisional = { levels: item };
  assert.equal(currentRadarSnapshot(radar, store, now).rankedCount, 1);
  assert.ok(store.acceptsSignalHistory(provisional, etf.tencentCode, now));

  finalized = true;
  now = at(date, '15:10');
  await market.collectDailyHistory(etf, 31);
  const published = await market.collectDailyView(etf, 31);
  assert.equal(published.marketHistoryRevision, view.marketHistoryRevision);
  assert.equal(published.marketHistoryLastDate, date);
  assert.equal(currentRadarSnapshot(radar, store, now).rankedCount, 0);
  assert.equal(store.acceptsSignalHistory(provisional, etf.tencentCode, now), false);
  const replacement = { levels: { ...published.quote, marketHistoryRevision: published.marketHistoryRevision, marketHistoryLastDate: date } };
  assert.ok(store.acceptsSignalHistory(replacement, etf.tencentCode, now));
  assert.ok(store.acceptsSignalObservation(replacement, provisional));
  assert.equal(store.acceptsSignalObservation(provisional, replacement), false);
});

test('东财日线和资金流拒绝缺失身份、同代码异交易所及异代码', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const index = normalizeSymbol('SH000001');
  const date = weekdays(2).at(-1);
  const daily = dailySources.find(source => source.id === 'eastmoney');
  let identity = {};
  const context = { request: { get: async () => json({ data: { ...identity, klines: [asRow(closedBar(date)).join(',')] } }) } };
  const market = marketFor(store, () => at(date, '10:30'));
  market.emGet = async () => ({ data: { ...identity, klines: [`${date} 10:30,123`] } });
  for (identity of [{}, { code: index.code }, { market: 0, code: index.code }, { market: 1, code: '600000' }]) {
    assert.deepEqual(await daily.bars(context, index, { mode: 'raw', limit: 1 }), []);
    assert.equal(await market.fetchMainFlow(context, index.secid), null);
  }
  identity = { market: 1, code: index.code };
  assert.equal((await daily.bars(context, index, { mode: 'raw', limit: 1 })).length, 1);
  assert.equal((await market.fetchMainFlow(context, index.secid)).mainNetInflow, 123);
});

test('配对价差只用有效且连续的最新共同交易日', () => {
  const dates = weekdays(31);
  const benchmark = dates.map((date, i) => closedBar(date, 10 + i * 0.2));
  const target = dates.map((date, i) => closedBar(date, 10 + i * 0.19 + Math.sin(i)));
  assert.ok(calcPairsSpread(target, benchmark));
  assert.equal(calcPairsSpread(target, benchmark.slice(0, -1)), null);
  assert.equal(calcPairsSpread(target, benchmark.with(-1, { ...benchmark.at(-1), close: null })), null);
  const missingDay = dates[9];
  const withoutDay = bars => bars.filter(bar => bar.date !== missingDay);
  assert.equal(calcPairsSpread(target, withoutDay(benchmark)), null);
  assert.equal(calcPairsSpread(withoutDay(target), withoutDay(benchmark)), null);
  assert.ok(calcPairsSpread(withoutDay(target), withoutDay(benchmark), 45, [missingDay]));
});

test('现价缺失时昨收不能生成成交、峰值或卖出提醒', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2025-03-04', now = at(date, '10:35');
  const market = marketFor(store, () => now);
  market.emGet = async () => ({ data: { f43: '-', f60: 1000, f59: 2, f57: symbol.code, f58: '测试', f86: now / 1000, f107: 1 } });
  const item = store.saveWatchItem({ ...symbol, name: '测试', positionStatus: 'holding', costPrice: 11, stopLossPrice: 10.5 });
  let sent = 0;
  const scanner = new MarketScanner(store, {}, market, { sendSignal: async () => { sent++; } });
  const em = await market.fetchEastmoneyQuote({}, item.secid, item.name);
  assert.equal(em.price, null);
  assert.equal(em.prevClose, 10);
  await assert.rejects(scanner.scanSingleTarget(item.id), { code: 'data_unavailable' });
  assert.equal(store.getLatestSnapshot(item.secid), null);
  assert.equal(store.watchItem(item.id).peakPrice, 11);
  assert.equal(sent, 0);
});

test('定稿收盘价约束指数选源，两市覆盖和涨平跌分别参与评分', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const days = weekdays(32), date = days.at(-1);
  const market = marketFor(store, () => at(date, '15:10'));
  const bars = days.map(day => closedBar(day, 3300));
  stubBenchmarkHistory(market, bars, 4);
  const codes = ['000001', '399001', '399006', '000300', '000852'];
  market.fetchTencentBatchIndices = async () => codes.map(code => ({ ...quote(date, '15:01', 3300, 3300), code,
    ...(code === '000001' ? { price: 3000, low: 3000 } : {}) }));
  const em = code => ({ f12: code, f13: code === '000001' ? 1 : 0, f2: 3300, f17: 3300, f18: 3300, f15: 3300, f16: 3300,
    f104: 1800, f105: 200, f106: 0, f124: at(date, '15:00') / 1000 });
  const diff = [em('000001')];
  market.emGet = async (_, url) => url.includes('ulist') ? { data: { diff } } : null;
  const partial = await market.collectMarketOverview();
  assert.equal(partial.marketDataError, '');
  assert.equal(partial.marketHistoryRevision, 4);
  assert.equal(partial.indices[0].source, 'eastmoney-sandbox');
  assert.equal(partial.indices[0].pctChange, 0);
  assert.deepEqual(partial.shKline.at(-1), bars.at(-1));
  assert.deepEqual(partial.breadth.coverage, { sh: true, sz: false });
  assert.equal(partial.breadth.upRatio, null);
  const score = overview => analyzeMarket(overview).dimensions.find(d => d.key === 'breadth').score;
  assert.equal(score(partial), 50);
  assert.doesNotMatch(analyzeMarket(partial).risks.join(' '), /全线收绿/);
  assert.equal(score({ ...partial, indices: partial.indices.map(i => ({ ...i, pctChange: -1 })) }), 36);
  diff.push({ ...em('399001'), f105: '-' });
  assert.equal((await market.collectMarketOverview()).breadth.coverage.sz, false);
  diff[1].f105 = 200;
  const both = await market.collectMarketOverview();
  assert.equal(both.breadth.upRatio, 90);
  assert.equal(score(both), 78);
  for (const row of diff) Object.assign(row, { f104: 0, f105: 0, f106: 2000 });
  const flat = await market.collectMarketOverview();
  assert.equal(flat.breadth.flatCount, 4000);
  assert.equal(flat.breadth.upRatio, null);
  assert.equal(score(flat), 50);
});

test('实盘发现 ST 即暂停，摘帽核验后沿用原账本恢复', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2025-03-04', now = at(date, '10:35');
  let name = '正常股票';
  let nameChecks = 0;
  const collector = { now: () => now, collectTargetName: async () => {
    nameChecks++;
    return { ...quote(date, '10:35'), name };
  }, collectTargetBundle: async () => ({
    capturedAt: new Date(now).toISOString(), quote: { ...quote(date, '10:35', name === '正常股票' ? 10 : 12), name },
    ...testHistoryLevels(store, symbol.tencentCode, now),
    dailyKline: [closedBar('2025-03-03')], dailyKlineAligned: true
  }) };
  const scanner = new MarketScanner(store, {}, collector, {});
  const item = store.saveWatchItem({ ...symbol, name, positionStatus: 'holding', costPrice: 10, positionOpenedAt: '2025-03-03' });
  const previous = await scanner.scanSingleTarget(item.id);
  for (const restricted of ['ST测试', '*ST测试', 'S*ST测试', 'XD＊ＳＴ测试', '退市测试', '测试退']) {
    assert.equal(isTradableSymbol({ ...symbol, name: restricted }), false);
  }
  name = '*ST测试';
  await assert.rejects(scanner.scanSingleTarget(item.id), /ST/);
  assert.equal(store.watchItem(item.id).name, name);
  assert.equal(store.watchItem(item.id).peakPrice, 10);
  assert.equal(store.getLatestSnapshot(item.secid).id, previous.id);
  assert.equal(store.latestSignalsByTarget(now)[item.secid], undefined);
  assert.throws(() => scanner.assertSignalAvailable(previous), { code: 'data_unavailable' });
  await assert.rejects(scanner.scanSingleTarget(item.id), /仍为 ST/);
  assert.equal(store.getLatestSnapshot(item.secid).id, previous.id);
  name = '正常股票';
  const recovered = await scanner.scanSingleTarget(item.id);
  assert.equal(nameChecks, 2);
  assert.equal(recovered.targetName, `${name} (${item.code})`);
  assert.equal(store.watchItem(item.id).costPrice, 10);
  assert.equal(store.watchItem(item.id).decisionRevision, item.decisionRevision + 2);
});

test('等待基准跨过五分钟时拒绝写峰值、历史信号及推送', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2025-03-04';
  let now = at(date, '10:35'), sent = 0;
  const collector = { now: () => now, collectTargetBundle: async () => {
    const capturedAt = new Date(now).toISOString();
    now = at(date, '10:41');
    return { capturedAt, quoteUnverified: false,
      quote: { ...quote(date, '10:35', 9), high: 11 }, dailyKline: [closedBar('2025-03-03')], dailyKlineAligned: true };
  } };
  const scanner = new MarketScanner(store, {}, collector, { sendSignal: async () => { sent++; } });
  const item = store.saveWatchItem({ ...symbol, name: '超时测试', positionStatus: 'holding', costPrice: 10,
    stopLossPrice: 9.5, positionOpenedAt: '2025-03-03' });
  await assert.rejects(scanner.scanSingleTarget(item.id), /报价已过期/);
  assert.equal(store.watchItem(item.id).peakPrice, 10);
  assert.equal(store.getLatestSnapshot(item.secid), null);
  assert.equal(store.recentSignals({ targetKey: item.secid }).length, 0);
  assert.equal(sent, 0);
});

test('平盘回测无唯一最优，短区间年化和不足窗口按真实天数报告', () => {
  const bars = weekdays(110).map(day => closedBar(day));
  const result = compareAllStrategies({ symbol, bars });
  assert.equal(result.bestStrategyId, null);
  assert.equal(result.historyCoverage.canCompare, true);
  assert.equal(result.historyCoverage.canRank, false);
  assert.equal(result.results.length, 9);
  assert.ok(result.results.every(r => r.tradeCount === 0 && r.excessReturnPct === 0));
  assert.match(result.diagnosis, /无差异/);
  assert.match(result.diagnosis, /持平/);
  assert.doesNotMatch(result.diagnosis, /跑输/);
  const curve = bars.slice(0, 15).map((b, i) => ({ date: b.date, equity: i === 14 ? 101 : 100, benchmark: 100 }));
  assert.equal(computePerformanceStats(curve, [], 100).annualReturnPct, +((1.01 ** (242 / 15) - 1) * 100).toFixed(2));
  const insufficient = rows => compareAllStrategies({ symbol, bars: rows });
  assert.throws(() => insufficient(bars.slice(0, 70)), /最长连续段仅 70 个/);
  assert.throws(() => insufficient([...bars.slice(0, 40), ...bars.slice(50, 80)]), /最长连续段仅 40 个/);
});

test('后续除权改写前复权历史时，旧价格区间的日线结果保持一致', () => {
  const dates = weekdays(100);
  const raw = dates.map((date, i) => closedBar(date, i < 85 ? 10 : 5));
  const earlier = raw.slice(0, 85);
  const baseline = compareAllStrategies({ symbol, bars: earlier, rawBars: earlier });
  const revised = compareAllStrategies({ symbol, bars: dates.map(date => closedBar(date, 5)), rawBars: raw });
  assert.deepEqual(revised.period, baseline.period);
  assert.deepEqual(revised.results.map(result => [result.trades, result.equityCurve]),
    baseline.results.map(result => [result.trades, result.equityCurve]));
});

test('先暂停全部实时建议和做 T，已核验报价恢复后继续判断', () => {
  const [before, date] = weekdays(2);
  const watchItem = { ...symbol, name: '验证', positionStatus: 'holding', positionOpenedAt: before, holdingShares: 100 };
  const input = { watchItem, quote: { ...quote(date, '11:00'), high: 10.3, low: 9.95 }, dailyKlineAligned: true,
    dailyKline: [{ ...closedBar(before), high: 10.1, low: 9.9 }] };
  assert.equal(analyzeTarget(input, null).shortTerm.t0Hint.action, 't_sell');
  for (const positionStatus of ['flat', 'sold_watch']) {
    const result = analyzeTarget({ ...input, watchItem: { ...watchItem, positionStatus } }, null);
    assert.equal(result.shortTerm.t0Hint.action, 'wait');
  }
  for (const unhealthy of [{ quoteUnverified: true }, { marketDataError: '大盘报价异常' },
    { dailyHistoryGap: { date: before } }]) {
    const result = analyzeTarget({ ...input, ...unhealthy }, null);
    assert.equal(result.action, 'hold');
    assert.equal(result.shortTerm.t0Hint.action, 'wait');
    assert.ok(result.levels.dataPausedReason);
  }
});

test('旧 Chrome 会话未关闭前，同配置目录不会重新进入采集', async () => {
  const runtime = new BrowserSandboxRuntime(tmpdir());
  let release;
  let closed = false;
  let entered = false;
  const closing = new Promise(resolve => { release = resolve; });
  runtime.residents.set('fixture', { closing: false, context: { close: async () => { await closing; closed = true; } } });
  runtime.ensureResident = async () => { entered = true; return { closed }; };
  const sleep = runtime.sleepResident('fixture');
  const open = runtime.withResident({ id: 'fixture' }, session => session.closed);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(entered, false);
  } finally {
    release();
    await sleep;
    assert.equal(await open, true);
  }
});

test('非交易时段调度保留探测成功的主沙盒，用户仍可手动休眠', async () => {
  const store = new FinancialStore(':memory:');
  const runtime = new BrowserSandboxRuntime(tmpdir());
  let closed = 0;
  const resident = { lastUsedAt: 0, context: { close: async () => { closed++; } } };
  runtime.residents.set('eastmoney', resident);
  runtime.ensureResident = async () => resident;
  const now = Date.now();
  const date = getShanghaiTime(now).dateStr;
  store.saveSettings({ holidays: date });
  const collector = new SandboxMarketCollector(runtime, store);
  collector.emGet = async () => ({ data: { diff: [{ f12: '000001', f13: 1, f2: 3300, f3: 0 }] } });
  const scanner = new MarketScanner(store, runtime, collector, {});
  try {
    assert.equal((await collector.probeSandbox('eastmoney')).ok, true);
    await scanner.tick();
    assert.equal(runtime.statusList(['eastmoney'])[0].state, 'resident');
    assert.equal(closed, 0);
    assert.equal(await runtime.sleepResident('eastmoney'), true);
    assert.equal(runtime.statusList(['eastmoney'])[0].state, 'idle');
    assert.equal(closed, 1);
  } finally { await scanner.stop(); store.close(); }
});

test('PushPlus HTML 内容保留换行并转义外部文字', async () => {
  const store = new FinancialStore(':memory:');
  store.saveSettings({ push: { pushplus: { enabled: true, token: 'fixture' } } });
  let body;
  const service = new NotificationService(store, {}, { fetchImpl: async (_url, init) => {
    body = JSON.parse(init.body);
    return json({ code: 200 });
  } });
  try {
    await service.sendSignal({ targetKey: symbol.secid, targetName: '测试', score: 50, actionLabel: '观望', reasons: ['<行情>'] }, null, '验证');
    assert.match(body.content, /<br>.*&lt;行情&gt;/);
    assert.doesNotMatch(body.content, /<行情>/);
  } finally { store.close(); }
});

test('基线自选库原地升级后仍可编辑、更新状态和绑定策略', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-upgrade-'));
  const file = join(root, 'finsoft.sqlite');
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`CREATE TABLE watchlist (
      id TEXT PRIMARY KEY, code TEXT NOT NULL, market TEXT NOT NULL, secid TEXT NOT NULL UNIQUE,
      tencentCode TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      targetBuyPrice REAL, targetSellPrice REAL, stopLossPrice REAL, costPrice REAL, holdingShares REAL,
      preferredStrategy TEXT NOT NULL DEFAULT 'auto', positionStatus TEXT NOT NULL DEFAULT 'flat',
      peakPrice REAL, positionOpenedAt TEXT, trimmedOnce INTEGER NOT NULL DEFAULT 0, lastSellPrice REAL, lastSellAt TEXT,
      note TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL
    );
    INSERT INTO watchlist (id, code, market, secid, tencentCode, name, kind, createdAt)
      VALUES ('legacy', '600000', 'SH', '1.600000', 'sh600000', '旧自选', 'stock', '2025-01-03');
    INSERT INTO watchlist (id, code, market, secid, tencentCode, name, kind, createdAt, positionStatus, lastSellAt)
      VALUES ('legacy-sold', '600016', 'SH', '1.600016', 'sh600016', '旧卖出', 'stock', '2025-01-03', 'sold_watch', '2025-01-05');`);
  } finally { legacy.close(); }
  const store = new FinancialStore(file);
  try {
    const original = store.watchItem('legacy');
    assert.equal(original.decisionRevision, 0);
    assert.equal(original.name, '旧自选');
    assert.equal(original.hasOpenedPosition, 0);
    assert.equal(store.watchItem('legacy-sold').hasOpenedPosition, 1);
    assert.equal(store.saveWatchItem({ ...original, name: '已编辑' }).decisionRevision, 1);
    assert.equal(store.updateWatchPosition('legacy', { positionStatus: 'holding', costPrice: 10 }).decisionRevision, 2);
    assert.equal(store.setWatchPreferredStrategy('legacy', 'rsrs').decisionRevision, 3);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('腾讯前复权 day 回退可用，同代码改回股票时重新采集口径', async () => {
  const store = new FinancialStore(':memory:');
  const [first, last] = weekdays(2);
  const rows = [closedBar(first, 11), closedBar(last)].map(asRow);
  const adjusted = [closedBar(first), closedBar(last)].map(asRow);
  let hasAdjustment = false;
  const calls = [];
  const market = marketFor(store, () => at(last, '16:00'), async url => {
    calls.push(url);
    if (!url.includes('fqkline')) return offline;
    const code = new URL(url).searchParams.get('param').split(',')[0];
    const node = { day: rows };
    if (hasAdjustment && code === symbol.tencentCode) node.qfqday = adjusted;
    return json({ data: { [code]: node } });
  });
  try {
    assert.equal((await market.collectDailyHistory(symbol, 2)).adjusted[0].close, 11);
    assert.equal((await market.collectBenchmarkKline(2)).length, 2);
    await market.collectDailyHistory({ ...symbol, kind: 'index' }, 2);
    hasAdjustment = true;
    const stock = await market.collectDailyHistory(symbol, 2);
    assert.equal(stock.raw[0].close, 11);
    assert.equal(stock.adjusted[0].close, 10);
    assert.deepEqual(store.readMarketHistory(symbol.tencentCode).sources, ['tencent', 'tencent']);
    assert.equal(calls.some(url => url.includes('push2his.eastmoney.com')), false);
  } finally { store.close(); }
});

test('重建和后台日线更新按同一标的串行发布，后发更新从新版本对账', async () => {
  const store = new FinancialStore(':memory:');
  const [first, last] = weekdays(2);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let price = 10;
  let rebuildWaiting = false;
  const get = async url => {
    if (!url.includes('fqkline')) return offline;
    const code = new URL(url).searchParams.get('param').split(',')[0];
    const rows = [closedBar(first, price), closedBar(last)].map(asRow);
    return json({ data: { [code]: { day: rows } } });
  };
  const market = marketFor(store, () => at(last, '16:00'), get);
  const stage = market.history.stage.bind(market.history);
  market.history.stage = async (...args) => {
    const snapshot = await stage(...args);
    if (rebuildWaiting) {
      rebuildWaiting = false;
      started.resolve();
      await release.promise;
    }
    return snapshot;
  };
  try {
    await market.collectDailyHistory(symbol, 2);
    price = 10.8;
    rebuildWaiting = true;
    const rebuild = market.rebuildTargetKlines(symbol, { periods: [] });
    await started.promise;
    price = 11;
    const background = market.history.read({ request: { get } }, symbol, 2, { force: true });
    const advancedWhileRebuilding = await Promise.race([
      background.then(() => true),
      new Promise(resolve => setImmediate(() => resolve(false)))
    ]);
    release.resolve();
    await Promise.all([rebuild, background]);
    assert.equal(advancedWhileRebuilding, false);
    const saved = store.readMarketHistory(symbol.tencentCode);
    assert.equal(saved.raw[0].close, 11);
    assert.equal(saved.priceRevision, 2);
  } finally {
    release.resolve();
    store.close();
  }
});

test('分钟采集在途时重建排在其后，重建结果和缓存保持一致', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2025-03-03';
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let minuteRequests = 0;
  const market = marketFor(store, () => at(date, '16:00'), async url => {
    const [code] = (new URL(url).searchParams.get('param') ?? '').split(',');
    if (url.includes('fqkline')) return json({ data: { [code]: { day: [asRow({ ...closedBar(date), high: 10.1 })] } } });
    if (!url.includes('mkline')) return offline;
    const isFirstRequest = ++minuteRequests === 1;
    if (isFirstRequest) {
      started.resolve();
      await release.promise;
    }
    const m60 = intradayCloseTimes('m60').map(time =>
      [date + ' ' + time, time === '15:00' && !isFirstRequest ? 10.1 : 10, 10, 10.1, 10, 25]);
    return json({ data: { [code]: { m60 } } });
  }, { minutePricesEnabled: true });
  market.fetchQuoteWithFallback = async () => ({ name: '重建标的' });
  try {
    const background = market.collectIntradayBacktestHistory(symbol, 'm60');
    await started.promise;
    const rebuild = market.rebuildTargetKlines(symbol, { periods: ['m60'] });
    await new Promise(resolve => setImmediate(resolve));
    const requestsWhileCollecting = minuteRequests;
    release.resolve();
    await Promise.all([background, rebuild]);
    assert.equal(requestsWhileCollecting, 1);
    assert.equal(store.listIntradayBars(symbol.secid, 'm60').at(-1).open, 10.1);
    assert.equal(market.klineCache.has(`${symbol.tencentCode}:m60:320`), false);
  } finally {
    release.resolve();
    store.close();
  }
});

test('旧日线算出的扫盘结果不能在重建后回写持仓', async () => {
  const store = new FinancialStore(':memory:');
  const [first, date] = weekdays(2);
  let price = 10;
  const market = marketFor(store, () => at(date, '16:00'), async url => {
    if (!url.includes('fqkline')) return offline;
    const code = new URL(url).searchParams.get('param').split(',')[0];
    return json({ data: { [code]: { day: [{ ...closedBar(first), high: price }, closedBar(date)].map(asRow) } } });
  });
  market.fetchTencentQuote = async () => ({ ...quote(date, '15:00'), volume: 100 });
  const collect = market.collectTargetBundle.bind(market);
  market.collectTargetBundle = async (...args) => {
    const staleBundle = await collect(...args);
    price = 12;
    await market.rebuildTargetKlines(symbol, { periods: [] });
    return staleBundle;
  };
  try {
    const item = store.saveWatchItem({ ...symbol, name: '历史修订持仓', positionStatus: 'holding',
      costPrice: 10, positionOpenedAt: first + 'T10:00:00+08:00' });
    const scanner = new MarketScanner(store, {}, market, {});
    await assert.rejects(scanner.scanSingleTarget(item.id), /历史行情已更新/);
    assert.equal(store.watchItem(item.id).peakNeedsReview, 1);
    assert.equal(store.getLatestSnapshot(item.secid), null);
  } finally { store.close(); }
});

test('公告拒绝异标网关和东财响应，真正匹配的公告才写入缓存', async () => {
  const store = new FinancialStore(':memory:');
  let gatewayCalls = 0, directCalls = 0;
  let codes = [{ stock_code: '000001', market_code: '0' }, { stock_code: symbol.code, market_code: '0' }];
  const gatewayClient = {
    isCircuitOpen: () => false,
    async announcements() {
      gatewayCalls++;
      return { tencentCode: 'sz000001', items: [{ title: '其他标的公告' }] };
    }
  };
  const collector = new SandboxMarketCollector({}, store, { marketMode: 'hybrid', gatewayClient });
  collector.emGet = async () => {
    directCalls++;
    return { data: { list: [{ title: '测试公告', notice_date: '2026-11-30 00:00:00', codes }] } };
  };
  try {
    const read = () => collector.fetchAnnouncementsCached({}, symbol.code, 1000, symbol.tencentCode);
    await assert.rejects(read(), /公告返回的证券身份/);
    codes = [{ stock_code: symbol.code, market_code: '1' }];
    const accepted = await read();
    assert.deepEqual(accepted, [{ title: '测试公告', date: '2026-11-30' }]);
    assert.deepEqual(await read(), accepted);
    assert.equal(gatewayCalls, 2);
    assert.equal(directCalls, 2);
  } finally { store.close(); }
});

test('公告采集拒绝无日期，实时评分忽略缺失或无效日期', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-30';
  const observed = at(date, '15:00');
  const collector = new SandboxMarketCollector({}, store, { now: () => observed });
  const title = '某公司立案调查公告';
  let noticeDate = null;
  collector.emGet = async () => ({ data: { list: [{ title, notice_date: noticeDate,
    codes: [{ stock_code: symbol.code, market_code: '1' }] }] } });
  try {
    const read = () => collector.fetchAnnouncementsCached({}, symbol.code, 1000, symbol.tencentCode);
    await assert.rejects(read(), /公告日期缺失或无效/);
    noticeDate = `${date} 00:00:00`;
    const accepted = await read();
    assert.deepEqual(accepted, [{ title, date }]);
    const bundle = { watchItem: { ...symbol, name: '测试股票', positionStatus: 'flat' }, quote: quote(date, '15:00'),
      capturedAt: new Date(observed).toISOString(), dailyKline: [] };
    const risk = announcements => analyzeTarget({ ...bundle, announcements }, null, store.settings())
      .dimensions.find(({ key }) => key === 'riskValue').score;
    const invalid = [{ title }, { title, date: '2026-11-31' }];
    assert.equal(risk(invalid), risk([]));
    assert.equal(risk([...invalid, ...invalid, ...invalid, ...accepted]), risk([]) - 16);
  } finally { store.close(); }
});

test('指数使用自己的源时间且公告缓存和冷却使用注入时钟', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2025-03-03';
  let instant = at(date, '10:00');
  const market = marketFor(store, () => instant);
  const em = (code, value, pct, atTime) => ({ f2: value, f3: pct, f12: code, f13: code === '000001' ? 1 : 0, f124: atTime / 1000 });
  try {
    market.fetchTencentBatchIndices = async () => [
      { ...quote(date, '10:00', 3000, 3000), code: '000001' },
      { ...quote(date, '10:00', 10_200, 10_000), code: '399001', pctChange: 2 }
    ];
    stubBenchmarkHistory(market, [closedBar('2025-02-28', 3000)]);
    let annCalls = 0;
    const readEM = market.emGet.bind(market);
    market.emGet = async (_, url) => {
      if (url.includes('ulist')) return { data: { diff: [
        em('000001', 3000, 1, instant), em('399001', 7500, -5, at('2025-02-28', '15:00'))
      ] } };
      annCalls++;
      return { data: { list: [] } };
    };
    const overview = await market.collectMarketOverview();
    assert.equal(overview.capturedAt, new Date(instant).toISOString());
    assert.equal(overview.quoteUnverified, false);
    assert.equal(overview.indices.find(item => item.code === '399001').pctChange, 2);
    await market.fetchAnnouncementsCached({}, symbol.code, 1000);
    await market.fetchAnnouncementsCached({}, symbol.code, 1000);
    assert.equal(annCalls, 1);
    instant += 1001;
    await market.fetchAnnouncementsCached({}, symbol.code, 1000);
    assert.equal(annCalls, 2);
    let requests = 0;
    const context = { request: { get: async () => { requests++; return offline; } } };
    await assert.rejects(readEM(context, 'https://example.invalid'), /502/);
    await assert.rejects(readEM(context, 'https://example.invalid'), /冷却/);
    assert.equal(requests, 1);
    instant += 3 * 60_000;
    await assert.rejects(readEM(context, 'https://example.invalid'), /502/);
    assert.equal(requests, 2);
  } finally { store.close(); }
});

test('集合竞价和休市日使用相应时段行情', () => {
  const date = '2025-03-03';
  assert.equal(isMarketQuoteCurrent(quote(date, '09:18'), at(date, '09:20')), true);
  assert.equal(isMarketQuoteCurrent(quote(date, '09:25'), at(date, '09:29')), true);
  assert.equal(isMarketQuoteCurrent(quote('2025-02-28', '15:00'), at(date, '09:20')), false);
  assert.equal(isMarketQuoteCurrent(quote(date, '14:55'), at(date, '15:10')), false);
  assert.equal(isMarketQuoteCurrent(quote(date, '14:59'), at(date, '15:10')), false);
  assert.equal(isMarketQuoteCurrent(quote(date, '15:00'), at(date, '15:10')), true);
  assert.equal(getMarketSession(at('2027-02-12', '10:00')).phase, 'holiday');
  assert.equal(getMarketSession(at('2027-02-14', '10:00')).phase, 'weekend');
});

test('从集合竞价报价回退到已收盘报价，无有效大盘时任务不发送简报', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  const market = marketFor(store, () => at(date, '15:10'));
  market.fetchTencentQuote = async () => quote(date, '14:59');
  let fallback = 0;
  market.fetchEastmoneyQuote = async () => { fallback++; return quote(date, '15:00'); };
  let sends = 0;
  const scanner = new MarketScanner(store, {}, {}, { enabledChannels: () => ['bark'], sendSummary: async () => { sends++; } });
  scanner.scanNow = async () => ({ targets: [] });
  try {
    const confirmed = await market.fetchQuoteWithFallback({ request: { get: async () => offline } }, symbol.secid, symbol.tencentCode);
    assert.equal(confirmed.quoteObservedAt, at(date, '15:00'));
    assert.equal(fallback, 1);
    const plan = store.savePlan({ label: '收盘', cronExpression: '10 15 * * 1-5' });
    const result = await scanner.runCronPlan(plan);
    assert.equal(result.lastStatus, 'failed');
    assert.match(result.lastMessage, /已核验的大盘快照/);
    assert.equal(sends, 0);
  } finally { store.close(); }
});

test('成熟标的允许用少于 320 根的完整分钟窗口重建', async () => {
  const store = new FinancialStore(':memory:');
  const dates = weekdays(360);
  const minutes = dates.slice(-60).flatMap(date => intradayCloseTimes('m60').map(time => [`${date} ${time}`, 10, 10, 10, 10, 25]));
  const market = marketFor(store, () => at(dates.at(-1), '16:00'), async url => {
    const [code] = new URL(url).searchParams.get('param')?.split(',') ?? [];
    if (url.includes('fqkline')) return json({ data: { [code]: { day: dates.map(date => asRow(closedBar(date))) } } });
    if (url.includes('mkline')) return json({ data: { [code]: { m60: minutes } } });
    return offline;
  }, { minutePricesEnabled: true });
  try {
    const result = await market.rebuildTargetKlines(symbol, { periods: ['m60'] });
    assert.equal(result.dailyRawCount, 360);
    assert.deepEqual(result.intradayRanges.m60, { first: dates.at(-60), last: dates.at(-1), count: 240 });
  } finally { store.close(); }
});

test('竞价参考价仍可查看，只有成交报价更新持仓峰值', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  let time = '09:20';
  const market = marketFor(store, () => at(date, time), async url => url.includes('fqkline')
    ? json({ data: { sh600000: { day: [asRow(closedBar('2026-11-26'))] } } }) : offline);
  market.fetchTencentQuote = async () => time === '09:20'
    ? { ...quote(date, time, 11), open: 0, high: 0, low: 0, volume: 0 }
    : { ...quote(date, time), volume: 100 };
  const scanner = new MarketScanner(store, {}, market, {});
  try {
    const item = store.saveWatchItem({ ...symbol, name: '竞价持仓', positionStatus: 'holding',
      costPrice: 10, positionOpenedAt: '2026-11-26T14:00:00+08:00' });
    const indicative = await scanner.scanSingleTarget(item.id);
    assert.equal(indicative.price, 11);
    assert.equal(indicative.levels.quoteUnverified, false);
    assert.equal(indicative.levels.quoteTradePending, true);
    assert.equal(indicative.action, 'hold');
    assert.equal(store.watchItem(item.id).peakPrice, 10);
    time = '09:31';
    const opened = await scanner.scanSingleTarget(item.id);
    assert.equal(opened.levels.quoteTradePending, false);
    assert.notEqual(opened.action, 'sell');
    assert.equal(store.watchItem(item.id).peakPrice, 10);
  } finally { await scanner.stop(); store.close(); }
});

test('目标扫描仅使用本次采集时仍有效的大盘共振因子', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  const item = store.saveWatchItem({ ...symbol, name: '行情时效' });
  const sent = [];
  store.saveSettings({ buyThreshold: 51, strongBuyThreshold: 90, smtp: { enabled: true } });
  const scanner = new MarketScanner(store, {}, { now: () => at(date, '14:00'), collectTargetBundle: async () => ({
    ...testHistoryLevels(store, symbol.tencentCode, at(date, '14:00')),
    capturedAt: new Date(at(date, '14:00')).toISOString(), quote: quote(date, '14:00'), dailyKline: [closedBar(date)]
  }) }, { sendSignal: async signal => { sent.push(signal.action); return { sent: true }; } });
  const saveMarket = time => store.saveMarketSnapshot({ capturedAt: new Date(at(date, time)).toISOString(),
    sessionPhase: 'afternoon', action: 'strong_buy', score: 100, summary: '大盘',
    payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 3900, score: 100, pctChange: 2,
      levels: { quoteDate: date, quoteObservedAt: at(date, time), decisionSettingsKey: decisionSettingsKey(store.settings()),
        marketHistoryRevision: publishTestHistory(store, 'sh000001', '2026-11-26'), marketHistoryLastDate: '2026-11-26' } } } });
  try {
    saveMarket('09:31');
    const stale = await scanner.scanSingleTarget(item.id);
    assert.equal(stale.action, 'hold');
    assert.match(stale.levels.dataPausedReason, /大盘评分依赖的行情已过期/);
    assert.deepEqual(scanner.status().targetDataErrors, {});
    assert.deepEqual(sent, []);
    assert.equal(stale.dimensions.find(item => item.key === 'market').score, 50);
    saveMarket('13:59');
    const fresh = await scanner.scanSingleTarget(item.id);
    assert.equal(fresh.action, 'buy');
    assert.equal(fresh.dimensions.find(item => item.key === 'market').score, 100);
    assert.deepEqual(sent, ['buy']);
  } finally { await scanner.stop(); store.close(); }
});

test('资金流按各自时间核验，采集等待后已过期的报价仅供查看', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  let now = at(date, '14:00');
  let flowDate = '2026-11-26';
  let delay = false;
  const market = marketFor(store, () => now);
  market.fetchTencentQuote = async () => ({ ...quote(date, '14:00'), amount: 1e9 });
  market.history.sources = [{ id: 'fixture', bars: async () => [closedBar('2026-11-26')] }];
  market.emGet = async (_, url) => {
    if (!url.includes('fflow/kline')) return null;
    if (delay) now = at(date, '14:06');
    return { data: { code: symbol.code, market: 1, klines: [`${flowDate} 14:00,80000000,0,0,0,0`] } };
  };
  try {
    assert.equal((await market.collectTargetBundle(symbol)).quote.mainNetInflow, undefined);
    flowDate = date;
    assert.equal((await market.collectTargetBundle(symbol)).quote.mainNetRatio, 8);
    delay = true;
    const expired = await market.collectTargetBundle(symbol);
    assert.equal(expired.quoteUnverified, true);
    assert.equal(expired.quote.mainNetInflow, undefined);
  } finally { store.close(); }
});

test('资金流过期时拒绝展示或推送用它计算的旧买入信号', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(31), date = dates.at(-1);
  let now = at(date, '10:35');
  store.saveSettings({ strategyMode: 'swing', buyThreshold: 55 });
  const market = marketFor(store, () => now);
  market.history.sources = [{ id: 'fixture', bars: async () => dates.slice(0, -1).map(day => closedBar(day, 10, 10000)) }];
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:35'), volume: 10000, amount: 1e9 });
  market.fetchMainFlow = async () => ({ quoteDate: date, quoteObservedAt: at(date, '10:30'), mainNetInflow: 2e8 });
  const item = store.saveWatchItem({ ...symbol, name: '资金流时间测试' });
  const scanner = new MarketScanner(store, {}, market, { enabledChannels: () => [] });
  const saved = await scanner.scanSingleTarget(item.id);
  assert.equal(saved.action, 'buy');
  assert.deepEqual(saved.levels.quoteDependencies, [
    { price: 10, quoteDate: date, quoteObservedAt: at(date, '10:30'), quoteUnverified: false }
  ]);
  assert.doesNotThrow(() => scanner.assertSignalAvailable(saved));
  now = at(date, '10:36');
  assert.match(scanner.status({ [item.secid]: saved }).targetDataErrors[item.secid], /过期/);
  assert.throws(() => scanner.assertSignalAvailable(saved), { code: 'data_unavailable' });
  const fresh = await scanner.scanSingleTarget(item.id);
  assert.equal(fresh.action, 'hold');
  assert.deepEqual(fresh.levels.quoteDependencies, []);
});

test('过期批量报价先刷新腾讯单标，仍有效时直接复用', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  const market = marketFor(store, () => at(date, '14:00'));
  let primaryCalls = 0;
  const latest = quote(date, '14:00', 11);
  market.fetchTencentQuote = async () => { primaryCalls++; return latest; };
  try {
    assert.deepEqual(await market.fetchQuoteWithFallback({}, symbol.secid, symbol.tencentCode, '', quote(date, '13:54')), { ...latest, change: 1, pctChange: 10 });
    assert.equal(primaryCalls, 1);
    assert.deepEqual(await market.fetchQuoteWithFallback({}, symbol.secid, symbol.tencentCode, '', latest), { ...latest, change: 1, pctChange: 10 });
    assert.equal(primaryCalls, 1);
  } finally { store.close(); }
});

test('现价超过最高价时，实时批量和腾讯单标报价都让位于健康备用源', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  const market = marketFor(store, () => at(date, '14:00'));
  const invalid = { ...quote(date, '14:00', 20), open: 10, high: 11, low: 9 };
  const valid = { ...quote(date, '14:00', 10), high: 11, low: 9 };
  let backupCalls = 0;
  market.fetchTencentQuote = async () => invalid;
  market.fetchEastmoneyQuote = async () => { backupCalls++; return valid; };
  try {
    assert.deepEqual(await market.fetchQuoteWithFallback({}, symbol.secid, symbol.tencentCode, '', invalid), { ...valid, change: 0, pctChange: 0 });
    assert.equal(backupCalls, 1);
    market.fetchEastmoneyQuote = async () => invalid;
    await assert.rejects(market.fetchQuoteWithFallback({}, symbol.secid, symbol.tencentCode, '', invalid), { code: 'data_unavailable' });
  } finally { store.close(); }
});

test('实时前收与日 K 冲突时用备用报价恢复单标扫描', async () => {
  const store = new FinancialStore(':memory:');
  const [previous, date] = weekdays(2);
  const market = marketFor(store, () => at(date, '09:33'));
  market.history.sources = [{ id: 'fixture', bars: async () => [closedBar(previous)] }];
  market.fetchTencentQuote = async () => quote(date, '09:33', 10, 9);
  let backups = 0;
  market.fetchEastmoneyQuote = async () => { backups++; return quote(date, '09:33'); };
  try {
    const bundle = await market.collectTargetBundle(symbol);
    assert.equal(backups, 1);
    assert.equal(bundle.quote.prevClose, 10);
    assert.equal(bundle.dailyKlineAligned, true);
    assert.equal(bundle.dailyKlineError, '');
    assert.equal(store.marketReferences(symbol.tencentCode, date)[0].referencePrevClose, 10);
    const etf = normalizeSymbol('sz159915');
    const radar = await market.collectDailyView(etf, 160, quote(date, '09:33', 10, 9));
    assert.equal(radar.aligned, true);
    assert.equal(radar.quote.prevClose, 10);
    assert.equal(radar.marketHistoryRevision, store.readMarketHistory(etf.tencentCode).priceRevision);
    assert.equal(backups, 2);
  } finally { store.close(); }
});

test('大盘先按日 K 核验候选，再比较时间与涨跌幅', async () => {
  const store = new FinancialStore(':memory:');
  const dates = weekdays(26), date = dates.at(-1);
  const market = marketFor(store, () => at(date, '10:35'));
  stubBenchmarkHistory(market, dates.slice(0, -1).map(day => closedBar(day, 3300)));
  market.fetchTencentBatchIndices = async () => [{ ...quote(date, '10:35', 3300, 3000), code: '000001' }];
  market.emGet = async (_, url) => url.includes('ulist') ? { data: { diff: [{
    f12: '000001', f13: 1, f2: 3300, f3: -9, f15: 3301, f16: 3299, f17: 3300, f18: 3300, f124: at(date, '10:33') / 1000
  }] } } : null;
  try {
    const marketData = await market.collectMarketOverview();
    assert.equal(marketData.marketDataError, '');
    const index = marketData.indices.find(item => item.code === '000001');
    assert.equal(index.source, 'eastmoney-sandbox');
    assert.equal(index.pctChange, 0);
    assert.equal(index.change, 0);
    market.emGet = async () => null;
    market.fetchTencentQuote = async () => quote(date, '10:35', 3300, 3000);
    market.fetchEastmoneyQuote = async () => ({ ...quote(date, '10:34', 3333, 3300), code: '000001' });
    const backup = await market.collectMarketOverview();
    assert.equal(backup.marketDataError, '');
    assert.equal(backup.indices[0].pctChange, 1);
  } finally { store.close(); }
});

test('日线扫描跳过分钟价格源和旧归档，报价的错误涨跌幅和分钟输入均不能改变评分', async () => {
  const store = new FinancialStore(':memory:');
  const dates = weekdays(75), date = dates.at(-1);
  const requests = [];
  const market = marketFor(store, () => at(date, '10:35'), async url => { requests.push(url); return offline; });
  const raw = dates.slice(0, -1).map(day => closedBar(day));
  market.history.sources = [{ id: 'fixture', bars: async () => raw }];
  market.fetchTencentQuote = async () => ({ ...quote(date, '10:35'), pctChange: -9, change: -0.9 });
  try {
    store.upsertIntradayBars(symbol.secid, 'm30', [{ ...closedBar(date, 30), ts: `${date} 10:30` }]);
    const before = store.intradayArchiveRevision(symbol.secid, 'm30');
    const watch = store.saveWatchItem({ ...symbol, name: '日线测试' });
    const scanner = new MarketScanner(store, {}, market, {});
    const result = await scanner.scanSingleTarget(watch.id);
    assert.equal(result.levels.dataPausedReason, '');
    assert.equal(result.pctChange, 0);
    assert.equal(result.shortTerm.algorithms.vwapZ, null);
    assert.equal(store.intradayArchiveRevision(symbol.secid, 'm30'), before);
    const bundle = await market.collectTargetBundle(watch);
    assert.deepEqual(bundle.min30Kline, []);
    assert.equal(bundle.trends, null);
    assert.ok(requests.every(url => !/mkline|minute\/query|datalen=|klt=(15|30|60)\b/.test(url)));
    const injected = analyzeTarget({ ...bundle, minuteKlineError: '旧分钟记录缺柱',
      min30Kline: dates.map((day, i) => closedBar(day, 10 + i * i)),
      trends: { avgPrice: 3, aboveAvgRatio: 100 } }, null);
    assert.deepEqual(injected, analyzeTarget(bundle, null));
  } finally { store.close(); }
});

test('备用源也失败时才提供行情验证入口，并使用原主沙盒资料', async () => {
  const store = new FinancialStore(':memory:');
  const [previous, date] = weekdays(2);
  let blocked = true;
  const market = marketFor(store, () => at(date, '09:33'), async url => {
    if (!url.includes('fqkline')) return offline;
    const code = new URL(url).searchParams.get('param').split(',')[0];
    if (code !== symbol.tencentCode) return offline;
    if (!blocked && url.includes('ifzq.gtimg.cn')) return json({ data: { [code]: { day: [asRow(closedBar(previous))] } } });
    return { ok: () => false, status: () => 501, text: async () => '<script>location.href="https://waf.tencent.com/"</script>' };
  });
  market.fetchTencentQuote = async () => quote(date, '09:33');
  let opened;
  market.sandboxRuntime.openManual = async sandbox => { opened = sandbox; return { opened: true }; };
  try {
    const item = store.saveWatchItem({ ...symbol, name: '验证码测试' });
    const scanner = new MarketScanner(store, {}, market, {});
    const paused = await scanner.scanSingleTarget(item.id);
    assert.equal(paused.levels.verificationRequired, true);
    assert.equal(paused.action, 'hold');
    assert.equal(opened, undefined);
    assert.equal((await market.openMarketVerification()).opened, true);
    assert.equal(opened.id, 'eastmoney');
    assert.equal(new URL(opened.homeUrl).hostname, 'proxy.finance.qq.com');
    blocked = false;
    const recovered = await scanner.scanSingleTarget(item.id);
    assert.equal(recovered.levels.verificationRequired, false);
    assert.equal(recovered.levels.dataPausedReason, '');
  } finally { store.close(); }
});

test('股票缺简称或带负成交字段时切源，受限名称在读日 K 前暂停', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2026-11-30';
  const minute = '10:05';
  const item = store.saveWatchItem({ ...symbol, name: '旧简称' });
  const market = marketFor(store, () => at(date, minute));
  market.fetchTencentQuote = async () => ({ ...quote(date, minute), name: '600000' });
  let fallbackCalls = 0;
  market.fetchEastmoneyQuote = async () => {
    fallbackCalls++;
    return { ...quote(date, minute), name: '*ST新简称' };
  };
  market.history.read = async (_, security) => {
    assert.notEqual(security.tencentCode, symbol.tencentCode, '受限股票不得采集日 K');
    return { raw: [] };
  };
  const negative = [{ volume: -1 }, { volumeRatio: -1 }];
  for (const fields of [{ name: '' }, ...negative]) {
    const result = await market.collectTargetBundle(item, { ...quote(date, minute), ...fields });
    assert.equal(result.quote.name, '*ST新简称');
    assert.match(result.dailyKlineError, /ST/);
  }
  assert.equal(fallbackCalls, 3);
});

test('实时盘口验证页暂停单标并点亮首页验证入口，暂停跨重启且成功后解除', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-scan-pause-'));
  let store;
  const date = '2026-11-30', previous = '2026-11-27', now = at(date, '10:05');
  try {
    const dbPath = join(root, 'test.sqlite');
    store = new FinancialStore(dbPath);
    const item = store.saveWatchItem({ ...symbol, name: '待验证股票' });
    publishTestHistory(store, item.tencentCode, previous);
    store.recordSignal({ targetKey: item.secid, targetKind: item.kind, targetName: item.name, price: 10, action: 'buy',
      actionLabel: '买入', capturedAt: new Date(now).toISOString(), score: 80, confidence: 75, dimensions: [], reasons: [], risks: [],
      levels: testSignalLevels(store, item, now, date) });
    const verificationPage = '<html>https://waf.tencent.com/</html>';
    const buildCollector = () => marketFor(store, () => now, async url => url.startsWith('https://qt.gtimg.cn/')
      ? { ok: () => true, status: () => 200, headers: () => ({ 'content-type': 'text/html' }), text: async () => verificationPage }
      : offline);
    let scanner = new MarketScanner(store, {}, buildCollector(), {});
    await assert.rejects(scanner.scanSingleTarget(item.id), { code: MARKET_VERIFICATION_REQUIRED });
    assert.equal(scanner.status().verificationRequired, true);
    store.close();
    store = new FinancialStore(dbPath);
    const collector = buildCollector();
    scanner = new MarketScanner(store, {}, collector, {});
    assert.equal(scanner.status().verificationRequired, true);
    assert.match(scanner.status().targetDataErrors[item.secid], /验证/);
    assert.throws(() => scanner.assertSignalAvailable(store.getLatestSnapshot(item.secid)), { code: 'data_unavailable' });
    let opened;
    collector.sandboxRuntime.openManual = async sandbox => { opened = sandbox; };
    await collector.openMarketVerification();
    assert.equal(new URL(opened.homeUrl).hostname, 'qt.gtimg.cn');
    collector.collectTargetBundle = async watchItem => ({ watchItem, capturedAt: new Date(now).toISOString(), quote: quote(date, '10:05'),
      dailyKline: [closedBar(previous)], dailyKlineAligned: true, marketHistoryLastDate: previous, marketHistoryRevision: 0 });
    await scanner.scanSingleTarget(item.id);
    assert.equal(scanner.status().targetDataErrors[item.secid], undefined);
    assert.equal(scanner.status().verificationRequired, false);
    assert.deepEqual(store.marketScanPauses(), []);
  } finally {
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('分钟源不可用时，实时扫描只复用带预期时间的合法归档', async () => {
  const store = new FinancialStore(':memory:');
  const [previous, date] = weekdays(2);
  const market = marketFor(store, () => at(date, '10:16'), undefined, { minutePricesEnabled: true });
  market.history.sources = [{ id: 'fixture', bars: async () => [closedBar(previous)] }];
  market.fetchTencentQuote = async () => quote(date, '10:16');
  try {
    store.upsertIntradayBars(symbol.secid, 'm30', [{ ...closedBar(previous), ts: `${previous} 15:00` }]);
    assert.match((await market.collectTargetBundle(symbol)).minuteKlineError, /10:00/);
    store.upsertIntradayBars(symbol.secid, 'm30', [{ ...closedBar(date), ts: `${date} 10:00` }]);
    const bundle = await market.collectTargetBundle(symbol);
    assert.equal(bundle.minuteKlineError, '');
    assert.equal(bundle.min30Kline.at(-1).ts, `${date} 10:00`);
  } finally { store.close(); }
});

test('腾讯隐式 day 不能把已核验的复权断点覆盖掉', async () => {
  const store = new FinancialStore(':memory:');
  let checkDate = '2026-11-26';
  let hasQfq = true;
  const raw = [closedBar('2026-11-24', 12), closedBar('2026-11-25')];
  const adjusted = raw.map(bar => closedBar(bar.date));
  store.saveMarketReference(symbol.tencentCode, raw[1].date, { referencePrevClose: 10 }, true);
  const market = marketFor(store, () => at(checkDate, '16:00'), async url => {
    if (url.includes('fqkline')) {
      const node = hasQfq ? { day: raw.map(asRow), qfqday: adjusted.map(asRow) } : { day: raw.map(asRow) };
      return json({ data: { sh600000: node } });
    }
    if (url.includes('push2his.eastmoney.com')) {
      const rows = new URL(url).searchParams.get('fqt') === '1' ? adjusted : raw;
      return json({ data: { code: '600000', market: 1, klines: rows.map(bar => asRow(bar).join(',')) } });
    }
    return offline;
  });
  try {
    const first = await market.collectDailyHistory(symbol, 2);
    assert.equal(first.adjusted[0].close, 10);
    checkDate = '2026-11-27';
    hasQfq = false;
    const retry = await market.collectDailyHistory(symbol, 2);
    assert.equal(retry.adjusted[0].close, 10);
    assert.ok(marketBasisBreaks(retry.raw, retry.adjusted, 'stock').has('2026-11-25'));
    assert.deepEqual(store.readMarketHistory(symbol.tencentCode).sources, ['eastmoney', 'eastmoney']);
  } finally { store.close(); }
});

test('同日后到的真实限价更新缓存与版本，实际撮合遵循该价格', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  const rows = [closedBar('2026-11-26'), { ...closedBar(date), open: 10.5, high: 10.5 }];
  let reads = 0;
  const history = new MarketHistory(store, () => at(date, '16:00'), [{ id: 'test', bars: async () => { reads++; return rows; } }]);
  try {
    const first = await history.read({}, symbol, 2);
    const updated = await history.read({}, symbol, 2, {
      quote: { ...quote(date, '15:00'), open: 10.5, high: 10.5, limitUp: 10.5, limitDown: 9.5 }
    });
    assert.equal(reads, 2);
    assert.equal(updated.raw.at(-1).limitUp, 10.5);
    assert.equal(openingFillPrice(updated.raw.at(-1), 10, true, 0, symbol), null);
    assert.notEqual(marketHistoryVersion(updated), marketHistoryVersion(first));
  } finally { store.close(); }
});

test('延迟发布的基准收盘日 K 会在当天重新校验', async () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  let time = '15:06', calls = 0;
  const rows = ['2026-11-25', '2026-11-26', date].map(day => asRow(closedBar(day, 3000)));
  const market = marketFor(store, () => at(date, time), async url => {
    calls++;
    return url.includes('fqkline') ? json({ data: { sh000001: { day: rows.slice(0, time === '15:06' ? 2 : 3) } } }) : offline;
  });
  try {
    assert.equal((await market.collectBenchmarkKline(2)).at(-1).date, '2026-11-26');
    const oldCalls = calls;
    assert.equal((await market.collectBenchmarkKline(2)).at(-1).date, '2026-11-26');
    assert.equal(calls, oldCalls);
    time = '16:00';
    assert.equal((await market.collectBenchmarkKline(2)).at(-1).date, date);
    assert.ok(calls > oldCalls);
  } finally { store.close(); }
});

test('科创基金按核验的生效日限价回放，股票按板块申报量撮合', () => {
  for (const code of ['SH588080', 'SH588200', 'SH589230', 'SH589900', 'SZ159572', 'SZ158011']) {
    const fund = normalizeSymbol(code);
    assert.equal(openingFillPrice({ ...closedBar('2026-11-27', 1.12) }, 1, true, 0, fund), 1.12);
  }
  assert.equal(openingFillPrice({ ...closedBar('2026-11-27', 1.12) }, 1, true, 0, normalizeSymbol('SH510300')), null);
  const star = normalizeSymbol('SH688981');
  assert.equal(affordableBuyShares(10000, 78, 0, false, star), 0);
  assert.equal(affordableBuyShares(15683, 78, 0, false, star), 201);
  assert.equal(halfSaleShares(399, false, star), 0);
  assert.equal(halfSaleShares(403, false, star), 201);
  assert.equal(affordableBuyShares(1110, 10, 0, false, normalizeSymbol('BJ920001')), 110);
  const bars = weekdays(75).map((date, i) => closedBar(date, i >= 60 ? 78 : 80 + (i % 2) * 0.1));
  const result = runBacktest({ bars, rawBars: bars, symbol: star, strategyId: 'mean_reversion', slippageRate: 0, initialCapital: 10000 });
  assert.equal(result.sizingMode, 'whole_lot');
  assert.equal(result.openPosition, null);
  assert.equal(result.tradeCount, 0);
});

test('资金够实际买入时按整手撮合，预热后首日开盘价不改变股数', () => {
  const simulate = opening => runBacktest({ symbol, strategyId: 'dual_thrust', initialCapital: 10000, slippageRate: 0,
    bars: weekdays(92).map((date, i) => {
      const close = i <= 67 ? 98 : i === 68 ? 99 : i <= 84 ? 99.5 : 97;
      const open = i === 60 ? opening : i === 68 ? 98 : close;
      return { date, open, close, high: Math.max(open, close) + 0.1, low: Math.min(open, close) - 0.1, volume: 1000 };
    }) });
  for (const opening of [104, 99]) {
    const result = simulate(opening);
    assert.equal(result.sizingMode, 'whole_lot');
    assert.equal(result.openPosition.entryPrice, 99.5);
    assert.equal(result.openPosition.shares, 100);
  }
});

test('午休收盘和周末登记后允许扫描，带旧高点的报价不影响新持仓', async () => {
  const store = new FinancialStore(':memory:');
  let bundle;
  const scanner = new MarketScanner(store, {}, { now: () => Date.parse(bundle.capturedAt), collectTargetBundle: async () => bundle }, { enabledChannels: () => [] });
  try {
    const item = store.saveWatchItem({ ...symbol, name: '休市录入' });
    for (const [registered, date, time] of [
      ['2025-03-03T12:10:00+08:00', '2025-03-03', '11:30'],
      ['2025-03-03T15:10:00+08:00', '2025-03-03', '15:00'],
      ['2025-03-08T10:00:00+08:00', '2025-03-07', '15:00']
    ]) {
      store.updateWatchPosition(item.id, { positionStatus: 'holding', positionOpenedAt: registered, costPrice: 10 });
      bundle = { capturedAt: registered, ...testHistoryLevels(store, symbol.tencentCode, Date.parse(registered)),
        quote: { ...quote(date, time, 14), high: 20 }, dailyKline: [] };
      const signal = await scanner.scanSingleTarget(item.id);
      assert.equal(signal.levels.positionQuotePending, true);
      assert.equal(signal.action, 'hold');
      assert.equal(store.watchItem(item.id).peakPrice, 10);
    }
  } finally { await scanner.stop(); store.close(); }
});

test('绑定策略以连续前复权股票日 K 计算并锁定 A 股入场当日的卖点', async () => {
  const store = new FinancialStore(':memory:');
  const dates = weekdays(75);
  const date = dates.at(-1);
  const adjusted = dates.map((point, i) => closedBar(point, i === 74 ? 9 : 10));
  const raw = adjusted.map((bar, i) => i < 73 ? closedBar(bar.date, 20) : bar);
  store.saveMarketReference(symbol.tencentCode, dates[73], { referencePrevClose: 10 }, true);
  const market = marketFor(store, () => at(date, '16:00'), async url => {
    if (new URL(url).searchParams.get('param')?.startsWith('sh600000,day')) {
      return json({ data: { sh600000: { day: raw.map(asRow), qfqday: adjusted.map(asRow) } } });
    }
    return url.includes('mkline') ? json({ data: { sh600000: { m30: [[date.replaceAll('-', '') + '1500', 9, 9, 9, 9, 100]] } } }) : offline;
  });
  market.fetchTencentQuote = async () => quote(date, '15:00', 9);
  try {
    const item = store.saveWatchItem({ ...symbol, name: '连续窗口', preferredStrategy: 'mean_reversion' });
    const bundle = await market.collectTargetBundle(item);
    assert.equal(bundle.dailyKline.length, 75);
    assert.equal(bundle.strategyDailyKline.length, 75);
    assert.match(analyzeTarget(bundle, null).reasons.join(' '), /绑定策略买点/);
    const rising = dates.map((point, i) => closedBar(point, i === 74 ? 10.3 : 10));
    const held = { ...bundle, dailyKline: rising, strategyDailyKline: rising, quote: quote(date, '15:00', 10.3),
      watchItem: { ...item, positionStatus: 'holding', costPrice: 10.3, positionOpenedAt: date + 'T10:00:00+08:00' } };
    assert.equal(analyzeTarget(held, null).action, 'hold');
    held.watchItem.positionOpenedAt = dates.at(-2) + 'T10:00:00+08:00';
    assert.equal(analyzeTarget(held, null).action, 'sell');
  } finally { store.close(); }
});

test('零成交不得撮合，分钟下单可完整用掉刚够一手的资金', () => {
  const dates = weekdays(75);
  const daily = dates.map((date, i) => closedBar(date, i >= 60 ? 9.6 : 10 + (i % 2) * .01, i === 61 ? 0 : 100));
  const dayRun = runBacktest({ bars: daily, rawBars: daily, symbol, strategyId: 'mean_reversion', slippageRate: 0 });
  assert.notEqual(dayRun.openPosition?.entryDate, dates[61]);
  const minutes = dates.slice(50, 66).flatMap(date => intradayCloseTimes('m60')
    .map(time => ({ ...closedBar(date), time, ts: `${date} ${time}` })));
  Object.assign(minutes[30], closedBar(minutes[30].date, 9.7));
  Object.assign(minutes[31], closedBar(minutes[31].date, 9.7, 0));
  const replay = initialCapital => {
    const days = dates.slice(0, 50).map(date => closedBar(date)).concat([...aggregateIntradayByDay(minutes, 'm60').values()]);
    return runIntradayBacktest({ intradayBars: minutes, dailyBars: days, rawDailyBars: days, marketDailyBars: days,
      symbol, strategyId: 'mtf_vwap_t0', timeframe: 'm60', initialCapital, slippageRate: 0 });
  };
  assert.equal(replay(975).trades.length, 0);
  minutes[31].volume = 100;
  const traded = replay(975);
  assert.equal(traded.fractionalSizing, false);
  assert.equal(traded.trades[0].shares, 100);
  assert.equal(traded.trades[0].entryDate, minutes[31].ts);
  assert.equal(getExchangeLimitPrices(1, '159915', 'etf', '2025-03-03').limitUp, 1.2);
  assert.equal(getExchangeLimitPrices(1, '159915', 'etf', '2020-08-21').limitUp, 1.1);
  assert.equal(openingFillPrice({ open: 1.12, volume: 100, date: '2025-03-03' }, 1, true, 0, normalizeSymbol('159915')), 1.12);
});

test('缺失分钟指标和横盘 RSI 不伪造策略信号', () => {
  const context = { bar: { close: 9.7, time: '10:30' }, dCtx: { regime: 'range' }, shares: 0,
    barsSinceSell: 2, lastSellPrice: 10, bollB: null, r6: null, vwapDiffPct: null };
  assert.equal(evaluateIntradaySignal('mtf_asymmetric_reentry', context), null);
  assert.equal(evaluateIntradaySignal('mtf_vwap_t0', { ...context, vwapDiffPct: -1 }), null);
  assert.match(evaluateIntradaySignal('mtf_vwap_t0', { ...context, shares: 100, r6: 77, canSellNext: true, unrealizedPct: 2 }).reason, /RSI6/);
  const closes = Array(30).fill(10);
  assert.equal(calcRSI(closes, 6), 50);
  assert.equal(evaluateStrategySignal('mean_reversion', closes.map(() => closedBar('')), closes, true, null, 5).action, 'hold');
  for (const [period, missingOpen] of [['m15', '10:00'], ['m30', '10:30']]) {
    const bar = { ...closedBar('2026-11-27'), time: missingOpen };
    assert.deepEqual(sessionVwap([bar], period), [null]);
    assert.deepEqual(sessionVwap([{ ...bar, time: intradayCloseTimes(period)[0] }, bar], period), [10, 10]);
  }
});

test('实盘加仓锁定新增份额，证券回转规则区分权益 ETF 与黄金 ETF', () => {
  const store = new FinancialStore(':memory:');
  const today = getShanghaiTime(Date.now()).dateStr;
  const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  const assess = watchItem => analyzeTarget({ watchItem, quote: { ...quote(today, '14:00', 9, 10), volume: 100 },
    capturedAt: new Date(at(today, '14:00')).toISOString(), dailyKline: [], dailyKlineAligned: true }, null);
  try {
    const stockEtf = store.saveWatchItem({ ...normalizeSymbol('SH510300'), id: store.findWatchBySecid('1.510300').id, name: '权益ETF',
      positionStatus: 'holding', positionOpenedAt: yesterday + 'T10:00:00+08:00', costPrice: 10, stopLossPrice: 9.5, holdingShares: 100 });
    const increased = store.updateWatchPosition(stockEtf.id, { positionStatus: 'holding', holdingShares: 200 });
    assert.equal(increased.lockedShares, 100);
    assert.equal(assess(increased).levels.sellableShares, 100);
    assert.match(assess(increased).risks[0], /最多可卖 100 股/);
    const reduced = store.updateWatchPosition(stockEtf.id, { positionStatus: 'holding', holdingShares: 100 });
    assert.equal(assess(reduced).action, 'hold');
    assert.equal(assess({ ...stockEtf, positionOpenedAt: today + 'T10:00:00+08:00' }).action, 'hold');
    const lockedStop = assess({ ...stockEtf, targetBuyPrice: 9.8, positionOpenedAt: `${today}T10:00:00+08:00` });
    assert.equal(lockedStop.action, 'hold');
    assert.ok(lockedStop.risks.some(reason => reason.includes('触发止损线')));
    assert.ok(!lockedStop.reasons.some(reason => reason.includes('触达目标买区')));
    assert.equal(assess({ ...stockEtf, ...normalizeSymbol('SH518880'), positionOpenedAt: today + 'T10:00:00+08:00' }).action, 'strong_sell');
    assert.equal(canSellOnPurchaseDay(normalizeSymbol('SZ159920'), '2026-11-27'), true);
    assert.equal(canSellOnPurchaseDay(normalizeSymbol('SZ159915'), '2026-11-27'), false);
    assert.equal(canSellOnPurchaseDay(normalizeSymbol('551900'), '2026-11-27'), true);
  } finally { store.close(); }
});

test('已撮合的竞价量按早盘进度使用，窄幅 ETF 与缺量比因子保留真实语义', () => {
  const date = '2026-11-30';
  assert.equal(getIntradayProgress(new Date(at(date, '09:25')).toISOString(), date), 0.12);
  assert.equal(getIntradayProgress(new Date(at(date, '09:29')).toISOString(), date), 0.12);
  assert.equal(getIntradayProgress(new Date(at(date, '09:25')).toISOString(), '2026-11-27'), 1);
  const levels = calcRBreaker({ close: 1, low: 1, high: 1.001 });
  assert.equal(new Set([levels.bBreak, levels.sSetup, levels.sEnter, levels.bEnter, levels.bSetup, levels.sBreak]).size, 6);
  const gap = { prevClose: 10, open: 10.4, price: 10.2, high: 10.4, low: 10.2 };
  assert.equal(calcOvernightIntraday([], gap).signal, 'neutral');
  assert.equal(calcOvernightIntraday([], { ...gap, volumeRatio: 1 }).signal, 'gap_fade_risk');
});

test('顺延减半可升级为策略全卖，普通全卖可升级为带冷却的止损', () => {
  const half = { side: 'sell_half' }, full = { side: 'sell' }, stop = { side: 'sell', isStopLoss: true };
  assert.equal(upgradeExitOrder(half, full), full);
  assert.equal(upgradeExitOrder(full, stop), stop);
  assert.equal(upgradeExitOrder(stop, half), stop);
});

test('卖出硬规则保留评分已经达到的强卖档位', () => {
  const dates = weekdays(90);
  const bars = dates.map((date, index) => closedBar(date, 30 - index * 0.2));
  const date = dates.at(-1);
  const price = bars.at(-1).close;
  const signal = analyzeTarget({
    capturedAt: new Date(at(date, '15:10')).toISOString(), dailyKlineAligned: true, dailyKline: bars,
    watchItem: { ...symbol, name: '强卖测试', positionStatus: 'holding', holdingShares: 100, targetSellPrice: price },
    quote: { ...quote(date, '15:00', price), pctChange: -7, volumeRatio: 3, peDynamic: -10, mainNetInflow: -1e8, mainNetRatio: -12 }
  }, { score: 0, pctChange: 0 }, { strongSellThreshold: 30 });
  assert.ok(signal.score <= 30, `强卖分数为 ${signal.score}`);
  assert.equal(signal.action, 'strong_sell');
  assert.ok(signal.reasons.some(reason => reason.includes('触达止盈目标')));
});

test('分钟回测只允许核验过的回转基金当日卖出', () => {
  const dates = weekdays(72);
  const minutes = dates.slice(50, 65).flatMap(date => intradayCloseTimes('m15')
    .map(time => ({ ...closedBar(date), time, ts: `${date} ${time}` })));
  for (const [i, price] of [[33, 9.7], [34, 9.7], [35, 10.4], [36, 10.3]]) {
    Object.assign(minutes[i], closedBar(minutes[i].date, price));
  }
  const daily = dates.slice(0, 50).map(date => closedBar(date)).concat([...aggregateIntradayByDay(minutes, 'm15').values()]);
  const replay = code => runIntradayBacktest({ intradayBars: minutes, dailyBars: daily, rawDailyBars: daily,
    marketDailyBars: daily, symbol: normalizeSymbol(code), strategyId: 'mtf_vwap_t0', timeframe: 'm15', slippageRate: 0 });
  assert.ok(replay('SH518880').trades.some(trade => trade.entryDay === trade.exitDay && trade.holdDays === 0));
  assert.ok(replay('SH510300').trades.every(trade => trade.entryDay < trade.exitDay));
});

test('有时间戳的同日信号和已到期复盘任务不被弱证据覆盖', async () => {
  const store = new FinancialStore(':memory:');
  const dates = weekdays(4);
  const raw = dates.map((date, i) => closedBar(date, 10 + i));
  const current = dates.at(-1);
  const base = { targetKey: symbol.secid, targetName: '队列核验', targetKind: symbol.kind, action: 'buy',
    actionLabel: '买入', score: 75, confidence: 80, price: 10, dimensions: [], reasons: [], risks: [] };
  try {
    const matured = store.recordSignal({ ...base, capturedAt: new Date(at(dates[0], '14:00')).toISOString(),
      levels: { quoteDate: dates[0], quoteObservedAt: at(dates[0], '14:00') } }, { forceHistory: true });
    let latest;
    for (let i = 0; i < 500; i++) {
      const instant = at(current, '14:00') + i * 1000;
      latest = store.recordSignal({ ...base, capturedAt: new Date(instant).toISOString(),
        levels: { quoteDate: current, quoteObservedAt: instant } }, { forceHistory: true });
    }
    const weakened = store.recordSignal({ ...base, action: 'hold', capturedAt: new Date(at(current, '14:10')).toISOString(),
      levels: { quoteDate: current, quoteUnverified: true } });
    assert.equal(weakened.id, latest.id);
    await evaluateSignalScorecard(store, {
      collectDailyHistory: async () => ({ raw, adjusted: raw }), collectBenchmarkKline: async () => raw
    }, { nowMs: at(current, '16:00') });
    assert.equal(store.getSignalForEvaluation(matured.id).evalRet1d, 10);
    assert.equal(store.getSignalForEvaluation(latest.id).evalRet1d, null);
  } finally { store.close(); }
});

test('复盘等待个股日 K 时，上证日 K 修订使旧评估无法回写', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const dates = weekdays(4);
  const raw = dates.map((date, index) => closedBar(date, 10 + index));
  const asHistory = (bars, kind, priceRevision) => ({ raw: bars, adjusted: bars, kind, priceRevision,
    revisionDates: priceRevision ? [dates[1]] : [], highRevisionDates: [], calendarRevisionDates: [] });
  const benchmark = normalizeSymbol('SH000001', 'index');
  store.publishMarketHistory(benchmark, asHistory(raw, 'index', 0));
  store.publishMarketHistory(symbol, asHistory(raw, 'stock', 0));
  const version = key => marketHistoryVersion(store.readMarketHistory(key));
  const signal = store.recordSignal({ targetKey: symbol.secid, targetName: '复盘', targetKind: symbol.kind, action: 'buy',
    actionLabel: '买入', score: 75, confidence: 80, price: 10, capturedAt: new Date(at(dates[0], '14:00')).toISOString(),
    dimensions: [], reasons: [], risks: [], levels: { quoteDate: dates[0], quoteObservedAt: at(dates[0], '14:00') } }, { forceHistory: true });
  const result = await evaluateSignalScorecard(store, {
    collectBenchmarkHistory: async () => ({ raw, historyVersion: version(benchmark.tencentCode) }),
    collectDailyHistory: async () => {
      store.publishMarketHistory(benchmark, asHistory(raw.with(1, closedBar(dates[1], 11.1)), 'index', 1));
      return { raw, adjusted: raw, historyVersion: version(symbol.tencentCode) };
    }
  }, { nowMs: at(dates.at(-1), '16:00'), forceRecalc: true });
  assert.equal(result.updatedCount, 0);
  assert.equal(store.getSignalForEvaluation(signal.id).evalRet1d, null);
});

test('手动复盘报告基准失败、全部失败和部分完成，未评估记录保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-scorecard-status-'));
  const dates = weekdays(4);
  const raw = dates.map((date, index) => closedBar(date, 10 + index));
  let mode = 'benchmark';
  const bad = normalizeSymbol('SH600519');
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: () => ({
    now: () => at(dates.at(-1), '16:00'),
    collectBenchmarkHistory: async () => {
      if (mode === 'benchmark') throw new Error('基准行情断开');
      return { raw };
    },
    collectDailyHistory: async target => {
      if (mode === 'target' || (mode === 'partial' && target.secid === bad.secid)) throw new Error('个股行情断开');
      return { raw, adjusted: raw };
    }
  }) });
  try {
    let session;
    const post = (path, data) => fetch(app.origin + path, { method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session}` } : {}) },
      body: JSON.stringify(data) });
    const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
    session = (await auth.json()).session;
    const evaluate = () => post('/api/scorecard/evaluate', {});
    const empty = await (await evaluate()).json();
    assert.equal(empty.pendingCount, 0);
    assert.deepEqual(empty.errors, []);
    const saved = [symbol, bad].map(item => app.store.recordSignal({
      targetKey: item.secid, targetName: item.code, targetKind: item.kind, action: 'buy', actionLabel: '买入', score: 80,
      confidence: 70, price: 10, capturedAt: new Date(at(dates[0], '15:00')).toISOString(),
      dimensions: [], reasons: [], risks: [], levels: { quoteDate: dates[0], quoteObservedAt: at(dates[0], '15:00') }
    }, { forceHistory: true }));
    app.store.updateSignalEvaluation(saved[1].id, { evalRet1d: 5 });

    const benchmarkFailed = await evaluate();
    assert.equal(benchmarkFailed.status, 502);
    assert.match((await benchmarkFailed.json()).error, /大盘日 K 读取失败/);
    mode = 'target';
    const targetsFailed = await evaluate();
    assert.equal(targetsFailed.status, 502);
    assert.match((await targetsFailed.json()).error, /个股行情断开/);
    mode = 'partial';
    const partial = await evaluate();
    assert.equal(partial.status, 200);
    const report = await partial.json();
    assert.equal(report.updatedCount, 1);
    assert.equal(report.checkedTargets, 1);
    assert.equal(report.errors[0].target, bad.code);
    assert.equal(app.store.getSignalForEvaluation(saved[1].id).evalRet1d, 5);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('轮动雷达缺少可用于核验的行情存储时返回明确错误', async () => {
  await assert.rejects(scanSectorRotationRadar({}), { status: 400, message: /需要行情存储/ });
  await assert.rejects(scanSectorRotationRadar({}, null), { status: 400, message: /需要行情存储/ });
});

test('轮动榜在读取时剔除上一日和已过时的排名样本', () => {
  const store = new FinancialStore(':memory:');
  const date = '2026-11-27';
  const snapshot = { all: [
    { ...quote('2026-11-26', '15:00'), code: '510300', radarScore: 95 },
    { ...quote(date, '10:00'), code: '159915', radarScore: 60, turningStrong: true, dailyKlineAligned: true,
      tencentCode: 'sz159915', marketHistoryRevision: publishTestHistory(store, 'sz159915', '2026-11-26'), marketHistoryLastDate: '2026-11-26' },
    { ...quote(date, '10:00'), code: '518880', radarScore: 90, dailyKlineAligned: false }
  ] };
  const current = currentRadarSnapshot(snapshot, store, at(date, '10:01'));
  assert.deepEqual(current.leaders.map(item => item.code), ['159915']);
  assert.equal(current.rankedCount, 1);
  assert.equal(current.scannedCount, 3);
  assert.deepEqual(currentRadarSnapshot(snapshot, store, at(date, '10:06')).leaders, []);
  store.close();
});

test('轮动榜跳过连续窗口不足的 ETF，保留其他已核验标的', async () => {
  const store = new FinancialStore(':memory:');
  const dates = weekdays(36);
  const date = dates.at(-1), missing = dates.at(-4);
  const market = marketFor(store, () => at(date, '16:00'));
  const supported = ['sh510300', 'sz159915'];
  market.fetchTencentQuote = async (_context, code) => supported.includes(code) ? quote(date, '15:00') : null;
  market.history.sources = [{ id: 'fixture', bars: async (_context, sym) => supported.includes(sym.tencentCode)
    ? dates.filter(day => sym.tencentCode !== 'sh510300' || day !== missing).map(day => closedBar(day)) : [] }];
  try {
    const result = await scanSectorRotationRadar(market, store);
    assert.deepEqual(result.leaders.map(item => item.code), ['159915']);
    assert.equal(result.poolSize, 18);
    const successful = store.latestRadarSnapshot();
    store.saveMarketSnapshot({ capturedAt: successful.capturedAt, sessionPhase: 'closed', score: 50, action: 'hold', summary: '大盘',
      payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 10, levels: { ...quote(date, '15:00'),
        decisionSettingsKey: decisionSettingsKey(store.settings()),
        marketHistoryRevision: publishTestHistory(store, 'sh000001', date), marketHistoryLastDate: date } } } });
    assert.equal(store.summarySnapshots({ now: market.now() }).radar.leaders.length, 1);
    const challenge = new AppError('行情源要求验证', { status: 502, code: MARKET_VERIFICATION_REQUIRED });
    const collect = market.collectDailyView.bind(market);
    market.collectDailyView = async () => { throw challenge; };
    await assert.rejects(scanSectorRotationRadar(market, store), { code: MARKET_VERIFICATION_REQUIRED });
    assert.deepEqual(store.latestRadarSnapshot(), successful);
    const paused = currentRadarSnapshot(successful, store, market.now());
    assert.equal(paused.error, challenge.message);
    assert.equal(paused.capturedAt, successful.capturedAt);
    assert.deepEqual(paused.leaders, []);
    assert.equal(store.summarySnapshots({ now: market.now() }).radar, null);
    market.collectDailyView = collect;
    assert.equal((await scanSectorRotationRadar(market, store)).rankedCount, 1);
    assert.equal(store.radarFailure(), null);
    store.invalidateMarketHistory('sz159915');
    assert.equal(currentRadarSnapshot(successful, store, market.now()).rankedCount, 0);
    assert.equal(store.summarySnapshots({ now: market.now() }).radar, null);
    publishTestHistory(store, 'sz159915', date, successful.leaders[0].marketHistoryRevision + 1);
    assert.deepEqual(currentRadarSnapshot(successful, store, market.now()).leaders, []);
    const scanner = new MarketScanner(store, {}, market, {});
    const signal = { ...store.latestMarketSnapshot().payload.signal, targetKey: 'MARKET' };
    assert.ok(scanner.marketDecision().currentMarketSignal);
    store.invalidateMarketHistory('sh000001');
    assert.equal(scanner.marketDecision().currentMarketSignal, null);
    assert.throws(() => scanner.assertSignalAvailable(signal), /日 K/);
    assert.deepEqual(store.summarySnapshots({ now: market.now() }), { market: null, signals: [], radar: null });
    publishTestHistory(store, 'sh000001', date, 1);
    assert.equal(scanner.marketDecision().currentMarketSignal, null);
  } finally { store.close(); }
});

test('过期信号从待复盘和已有统计退出，全局阈值变更阻止在途推送', async () => {
  const store = new FinancialStore(':memory:');
  const item = store.saveWatchItem({ ...symbol, name: '信号核验' });
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let sent = 0;
  const date = '2025-03-03', now = at(date, '15:05');
  const scanner = new MarketScanner(store, {}, { now: () => now }, { sendSignal: async () => { sent++; return { sent: true }; } },
    { llmReviewer: async () => { entered.resolve(); return finish.promise; } });
  const base = { targetName: '测试', action: 'buy', actionLabel: '买入', score: 75, confidence: 80, price: 10,
    capturedAt: '2025-03-03T15:05:00+08:00', dimensions: [], reasons: [], risks: [] };
  try {
    const stale = store.recordSignal({ ...base, targetKey: 'MARKET', targetKind: 'market', levels: { quoteUnverified: true } });
    store.updateSignalEvaluation(stale.id, { evalRet1d: 3 });
    assert.equal(store.listSignalsForEvaluation(500, { forceRecalc: true }).length, 0);
    assert.equal(summarizeScorecard(store).evaluatedTotal, 0);
    store.saveSettings({ buyThreshold: 70, strongBuyThreshold: 90, alertOnWatchlistSignal: true,
      smtp: { enabled: true }, llm: { enabled: true, triggerOnAlert: true } });
    const signal = store.recordSignal({ ...base, targetKey: item.secid, targetKind: item.kind,
      levels: { ...testSignalLevels(store, item, now, date), quoteObservedAt: at(date, '15:00') } });
    const pushing = scanner.maybeAlert(signal, null);
    await Promise.race([entered.promise, pushing.then(() => assert.fail('未进入 AI 复核'))]);
    store.saveSettings({ buyThreshold: 85 });
    finish.resolve(null);
    assert.equal(await pushing, false);
    assert.equal(sent, 0);
  } finally { finish.resolve(null); await scanner.stop(); store.close(); }
});

test('页面与手动推送同步校验报价时效和设置版本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-push-validation-'));
  const date = '2026-11-27';
  const now = at(date, '10:20');
  const sent = [];
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: () => ({ now: () => now }),
    mailOptions: { createTransport: () => ({ sendMail: async message => { sent.push(message.subject); return { messageId: 'fixture' }; } }) } });
  try {
    const { store } = app;
    store.saveSettings({ smtp: { enabled: true, host: 'fixture.test', user: 'user@example.test', pass: 'fixture', to: 'receiver@example.test' } });
    const item = store.saveWatchItem({ ...symbol, name: '推送核验' });
    const historyLevels = testHistoryLevels(store, item.tencentCode, now);
    const save = time => store.recordSignal({ capturedAt: new Date(at(date, time)).toISOString(), targetKey: item.secid,
      targetName: item.name, targetKind: item.kind, action: 'strong_sell', actionLabel: '强卖', price: 9, score: 14,
      confidence: 90, dimensions: [], reasons: [], risks: [], levels: { watchId: item.id, decisionRevision: item.decisionRevision,
        ...historyLevels, quoteDate: date, quoteObservedAt: at(date, time), decisionSettingsKey: decisionSettingsKey(store.settings()) }
    }, { forceHistory: true });
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
    headers.Authorization = `Bearer ${(await auth.json()).session}`;
    const reason = async () => (await (await fetch(app.origin + '/api/state', { headers })).json()).scanner.targetDataErrors[item.secid];
    const send = signal => post('/api/signals/email', { id: signal.id });
    const stale = save('10:10');
    assert.match(await reason(), /过期/);
    assert.equal((await send(stale)).status, 409);
    const fresh = save('10:20');
    assert.equal(await reason(), undefined);
    assert.equal((await send(fresh)).status, 200);
    assert.equal(sent.length, 1);
    assert.equal((await post('/api/settings/save', { sellThreshold: 10, strongSellThreshold: 5 })).status, 200);
    assert.match(await reason(), /决策设置已变更/);
    assert.equal((await send(fresh)).status, 409);
    assert.equal(sent.length, 1);
    const oldKey = JSON.stringify(JSON.parse(decisionSettingsKey(store.settings())).slice(0, -1));
    const oldMode = store.recordSignal({ ...fresh, id: undefined, levels: { ...fresh.levels, decisionSettingsKey: oldKey } }, { forceHistory: true });
    assert.equal((await send(oldMode)).status, 409);
    assert.equal(sent.length, 1);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('状态接口独立撤下过期指数和过期广度，保留仍有效的另一市数据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-market-expiry-'));
  const date = '2026-11-27';
  let now = at(date, '10:34');
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: () => ({ now: () => now }) });
  try {
    const auth = await fetch(app.origin + '/api/session', { method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: new URL(app.launchUrl).hash.split('=')[1] }) });
    const headers = { Authorization: `Bearer ${(await auth.json()).session}` };
    const store = app.store;
    const index = (code, time, breadthTime) => ({ code, ...quote(date, time), amount: 4e11,
      breadthQuote: { ...quote(date, breadthTime), upCount: 900, downCount: 100, flatCount: 0 } });
    const level = { ...quote(date, '10:34'), decisionSettingsKey: decisionSettingsKey(store.settings()),
      marketHistoryRevision: publishTestHistory(store, 'sh000001', '2026-11-26'),
      marketHistoryLastDate: '2026-11-26' };
    const capturedAt = new Date(now).toISOString();
    store.saveMarketSnapshot({ capturedAt, sessionPhase: 'morning', score: 50, action: 'hold', summary: '行情',
      payload: { marketDate: date, signal: { targetKey: 'MARKET', price: 10, levels: level },
        indices: [index('000001', '10:34', '10:34'), index('399001', '10:30', '10:29')] } });
    const state = async () => (await fetch(app.origin + '/api/state', { headers })).json();
    const initial = (await state()).marketSnapshot.payload;
    assert.equal(initial.breadth.upRatio, 90);
    assert.equal(initial.totalAmount, 8e11);
    now = at(date, '10:35');
    const staleBreadth = (await state()).marketSnapshot.payload;
    assert.equal(staleBreadth.indices.length, 2);
    assert.equal(staleBreadth.totalAmount, 8e11);
    assert.deepEqual(staleBreadth.breadth.coverage, { sh: true, sz: false });
    assert.equal(staleBreadth.breadth.upRatio, null);
    now = at(date, '10:36');
    const later = await state();
    assert.ok(later.currentMarketSignal);
    assert.deepEqual(later.marketSnapshot.payload.indices.map(item => item.code), ['000001']);
    assert.equal(later.marketSnapshot.payload.totalAmount, 0);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('广度先于两市指数过期时，大盘建议与简报同步暂停', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2026-11-27';
  let now = at(date, '10:34');
  store.saveSettings({ buyThreshold: 55 });
  const index = (code, time, breadthTime) => ({ code, ...quote(date, time, 3300, 3300), pctChange: 0, amount: 4e11,
    breadthQuote: { ...quote(date, breadthTime, 3300, 3300), upCount: 900, downCount: 100, flatCount: 0 } });
  const indices = [index('000001', '10:34', '10:34'), index('399001', '10:34', '10:29')];
  const collector = { now: () => now, collectMarketOverview: async () => ({
    capturedAt: new Date(now).toISOString(), marketDate: date, indices, ...marketCoverage(indices, now, []),
    marketHistoryRevision: publishTestHistory(store, 'sh000001', '2026-11-26'), marketHistoryLastDate: '2026-11-26'
  }) };
  const scanner = new MarketScanner(store, {}, collector, { enabledChannels: () => [] });
  const scanned = await scanner.scanNow({ trigger: 'manual' });
  assert.equal(scanned.market.action, 'buy');
  assert.deepEqual(scanned.market.levels.quoteDependencies.map(quote => quote.quoteObservedAt),
    [at(date, '10:34'), at(date, '10:34'), at(date, '10:34'), at(date, '10:29')]);
  assert.ok(scanner.summarySnapshots().market);
  now = at(date, '10:35');
  assert.ok(indices.every(index => isMarketQuoteCurrent(index, now)));
  assert.equal(scanner.marketDecision().currentMarketSignal, null);
  assert.equal(store.summarySnapshots({ now }).market, null);
  assert.throws(() => scanner.summarySnapshots(), { code: 'summary_market_unavailable' });
  assert.throws(() => scanner.assertSignalAvailable(scanned.market), { code: 'data_unavailable' });
});

test('只剩上证时，旧个股信号仍保留原上证报价时间', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2026-11-27', prior = '2026-11-26';
  let now = at(date, '10:30'), benchmarkTime = '10:30', batchBlocked = false;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const collector = {
    now: () => now,
    collectMarketOverview: async () => ({
      capturedAt: new Date(now).toISOString(), marketDate: date,
      indices: [{ ...quote(date, benchmarkTime, 3300, 3230), code: '000001', pctChange: 2.17 }],
      shKline: [closedBar(prior, 3230)],
      marketHistoryRevision: publishTestHistory(store, 'sh000001', prior), marketHistoryLastDate: prior
    }),
    collectBatchQuotes: async () => {
      if (batchBlocked) { entered.resolve(); await release.promise; }
      return new Map();
    },
    collectTargetBundle: async item => ({
      capturedAt: new Date(now).toISOString(), watchItem: item,
      quote: { ...quote(date, '10:35', 10.7), pctChange: 7 }, dailyKline: [closedBar(prior)], dailyKlineAligned: true,
      marketHistoryRevision: publishTestHistory(store, item.tencentCode, prior), marketHistoryLastDate: prior
    })
  };
  const scanner = new MarketScanner(store, {}, collector, { enabledChannels: () => [] });
  const first = await scanner.scanNow({ trigger: 'manual' });
  assert.equal(first.market.levels.quoteDependencies[0].quoteObservedAt, at(date, '10:30'));
  const item = store.saveWatchItem({ ...symbol, name: '独立上证依赖测试' });
  now = at(date, '10:35');
  const saved = await scanner.scanSingleTarget(item.id);
  assert.equal(saved.levels.quoteDependencies[0].quoteObservedAt, at(date, '10:30'));
  assert.doesNotThrow(() => scanner.assertSignalAvailable(saved));
  now = at(date, '10:36');
  benchmarkTime = '10:36';
  batchBlocked = true;
  const replacing = scanner.scanNow({ trigger: 'manual' });
  try {
    await Promise.race([entered.promise, replacing.then(() => assert.fail('新大盘已刷新但标的尚未重算'))]);
    assert.ok(scanner.marketDecision().currentMarketSignal);
    assert.match(scanner.status({ [item.secid]: saved }).targetDataErrors[item.secid], /过期/);
    assert.throws(() => scanner.assertSignalAvailable(saved), { code: 'data_unavailable' });
  } finally {
    release.resolve();
    await replacing;
  }
});

test('较旧备用大盘报价不能回退看板、简报或本轮个股依据', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2026-11-27', prior = '2026-11-26';
  let now = at(date, '10:34'), observed = '10:34', price = 3350;
  let degraded = false;
  const item = store.saveWatchItem({ ...symbol, name: '大盘排序测试' });
  publishTestHistory(store, 'sh000001', prior);
  publishTestHistory(store, item.tencentCode, prior);
  const collector = { now: () => now, collectMarketOverview: async () => ({
    capturedAt: new Date(now).toISOString(), marketDate: date, quoteUnverified: degraded,
    indices: [{ ...quote(date, observed, price, 3300), code: '000001', pctChange: (price / 3300 - 1) * 100 }],
    shKline: [], marketHistoryRevision: 0, marketHistoryLastDate: prior
  }), collectTargetBundle: async watchItem => ({ watchItem, capturedAt: new Date(now).toISOString(),
    dailyKline: [closedBar(prior)], dailyKlineAligned: true, quote: quote(date, '10:35'),
    marketHistoryRevision: 0, marketHistoryLastDate: prior }) };
  const scanner = new MarketScanner(store, {}, collector, { enabledChannels: () => [] });
  const first = await scanner.scanNow({ trigger: 'manual' });
  observed = '10:32';
  price = 3280;
  now = at(date, '10:35');
  const second = await scanner.scanNow({ trigger: 'manual' });
  assert.equal(second.market.id, first.market.id);
  assert.equal(second.market.price, 3350);
  assert.equal(store.getLatestSnapshot('MARKET').id, store.latestMarketSnapshot().payload.signal.id);
  assert.equal(scanner.marketDecision().currentMarketSignal.price, 3350);
  assert.equal(scanner.summarySnapshots().market.payload.signal.price, 3350);
  assert.equal(second.targets[0].levels.quoteDependencies[0].quoteObservedAt, at(date, '10:34'));
  degraded = true;
  const failed = await scanner.scanNow({ trigger: 'manual' });
  assert.equal(failed.market.id, first.market.id);
  assert.match(failed.errors[0].error, /无法核验/);
  assert.equal(scanner.marketDecision().currentMarketSignal, null);
  assert.equal(failed.targets[0].action, 'hold');
  assert.throws(() => scanner.summarySnapshots(), { code: 'summary_market_unavailable' });
  assert.equal(new MarketScanner(store, {}, collector, {}).marketDecision().currentMarketSignal, null);
  degraded = false;
  observed = '10:35';
  assert.ok((await scanner.scanNow({ trigger: 'manual' })).errors.every(error => error.target !== '大盘'));
  assert.ok(scanner.summarySnapshots().market);
});

test('同动作复用实时快照 ID 时，定时简报使用已经核验的新观察', t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const date = '2026-11-27', prior = '2026-11-26';
  const item = store.saveWatchItem({ ...symbol, name: '简报快照测试' });
  publishTestHistory(store, 'sh000001', prior);
  publishTestHistory(store, item.tencentCode, prior);
  const signal = (price, time, targetKey = item.secid) => ({ targetKey, targetName: item.name, targetKind: 'stock',
    capturedAt: new Date(at(date, time)).toISOString(), price, pctChange: 1, score: 75, action: 'buy', actionLabel: '买入',
    confidence: 75, dimensions: [], reasons: [], risks: [], levels: { watchId: item.id, decisionRevision: item.decisionRevision,
      quoteDate: date, quoteObservedAt: at(date, time), decisionSettingsKey: decisionSettingsKey(store.settings()),
      marketHistoryRevision: 0, marketHistoryLastDate: prior } });
  const market = signal(3300, '10:34', 'MARKET');
  store.recordMarketObservation({ ...market, summary: '已核验大盘', sessionPhase: 'morning',
    payload: { signal: market, marketDate: date, indices: [{ ...market.levels, code: '000001', price: 3300 }] } });
  store.recordSignal(signal(10, '10:30'));
  const older = store.recordSignal(signal(10.1, '10:33'));
  const newer = store.recordSignal(signal(10.8, '10:35'));
  assert.equal(older.id, newer.id);
  assert.equal(store.summarySnapshots({ now: at(date, '10:35'), scanned: [older] }).signals[0].price, 10.8);
  assert.equal(store.summarySnapshots({ now: at(date, '10:35') }).signals[0].price, 10.8);
});

test('托盘协议区分正常、部分失败和等待行情验证', () => {
  const market = { summary: '大盘正常', levels: {} };
  assert.equal(trayScanMessage({ market, errors: [] }).type, 'scan_done');
  const incomplete = trayScanMessage({ market, errors: [{ target: '浦发银行', error: '缺少日 K' },
    { target: '另一标的', error: '行情要求验证', verificationRequired: true }] });
  assert.equal(incomplete.type, 'scan_error');
  assert.match(incomplete.message, /浦发银行.*缺少日 K.*控制台完成行情验证/);
  assert.equal(trayScanMessage({ market: null }).type, 'scan_error');
  assert.match(trayScanMessage({ market: { levels: { dataPausedReason: '指数尚未核验' } } }).message, /指数尚未核验/);
});

test('成交 API 在写入前拒绝不匹配、暂停或已过期的自动报价，仍接受手填价格', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-prefill-'));
  const date = '2026-11-27';
  let now = at(date, '10:35');
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: () => ({ now: () => now }) });
  try {
    const { store, scanner } = app;
    const item = store.saveWatchItem({ ...symbol, name: '成交登记', positionStatus: 'holding', costPrice: 10,
      positionOpenedAt: '2026-11-25' });
    const quoteObservedAt = at(date, '10:30');
    const signal = store.recordSignal({ capturedAt: new Date(quoteObservedAt).toISOString(), targetKey: item.secid,
      targetName: item.name, targetKind: item.kind, action: 'hold', actionLabel: '持仓观察', price: 8.5, score: 50,
      confidence: 80, dimensions: [], reasons: [], risks: [], levels: { watchId: item.id, decisionRevision: item.decisionRevision,
        quoteDate: date, quoteObservedAt, decisionSettingsKey: decisionSettingsKey(store.settings()),
        marketHistoryRevision: publishTestHistory(store, item.tencentCode, '2026-11-26'),
        marketHistoryLastDate: '2026-11-26' } });
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
    headers.Authorization = `Bearer ${(await auth.json()).session}`;
    const base = { id: item.id, decisionRevision: item.decisionRevision, positionStatus: 'sold_watch' };
    const proof = { prefilledSignalId: signal.id, prefilledQuoteObservedAt: quoteObservedAt };
    assert.doesNotThrow(() => scanner.assertPositionPrefillAvailable(item, { signalId: signal.id, quoteObservedAt, price: 8.5 }));
    const rejected = async body => {
      const response = await post('/api/watchlist/position', { ...base, lastSellPrice: 8.5, ...proof, ...body });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'position_prefill_expired');
      assert.equal(store.watchItem(item.id).positionStatus, 'holding');
    };
    await rejected({ lastSellPrice: 8.7 });
    scanner.targetDataErrors.set(item.secid, '历史行情待核验');
    await rejected({});
    scanner.targetDataErrors.delete(item.secid);
    now = at(date, '10:36');
    await rejected({});
    assert.equal((await post('/api/watchlist/position', { ...base, lastSellPrice: 9.25 })).status, 200);
    assert.equal(store.watchItem(item.id).lastSellPrice, 9.25);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('回测从当前收盘日和对应归档取版本，修正休市日后恢复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-version-'));
  const days = weekdays(161);
  const raw = days.slice(0, -1).map(date => closedBar(date));
  const required = days.at(-1), prior = raw.at(-1).date;
  let now = at(prior, '16:00');
  let observedName = '回测标的';
  let benchmarkReady = false;
  let missingBenchmarkDate = raw.at(-60).date;
  let market, store;
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: (_sandbox, dataStore) => {
    store = dataStore;
    market = marketFor(store, () => now);
    market.fetchQuoteWithFallback = async () => ({ ...quote(prior, '15:00'), name: observedName });
    market.history.sources = [{ id: 'fixture', bars: async (_context, sym, { limit }) => {
      if (sym.tencentCode === symbol.tencentCode) return raw.slice(-limit);
      return benchmarkReady && sym.tencentCode === 'sh000001'
        ? raw.filter(bar => bar.date !== missingBenchmarkDate).slice(-limit).map(bar => ({ ...bar, volume: null })) : [];
    } }];
    return market;
  } });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
    assert.equal(auth.status, 200);
    headers.Authorization = `Bearer ${(await auth.json()).session}`;
    const version = async timeframe => {
      const result = await fetch(`${app.origin}/api/backtest/version?code=600000&timeframe=${timeframe}`, { headers });
      assert.equal(result.status, 200);
      return (await result.json()).historyVersion;
    };
    const run = timeframe => post('/api/backtest/run', { code: '600000', days: 90, timeframe });
    const noBenchmark = await run('day');
    assert.equal(noBenchmark.status, 200);
    const readOnly = await noBenchmark.json();
    assert.equal(readOnly.canBind, false);
    assert.equal(readOnly.historyVersion, null);
    assert.ok(readOnly.results.every(result => !result.bindingToken));
    assert.match(readOnly.accountingWarning, /上证基准日 K 未覆盖/);
    benchmarkReady = true;
    const gapResponse = await run('day');
    assert.equal(gapResponse.status, 200);
    const gap = await gapResponse.json();
    assert.equal(gap.canBind, false);
    assert.ok(gap.results.every(result => !result.bindingToken));
    assert.match(gap.accountingWarning, /上证基准日 K 未覆盖/);
    missingBenchmarkDate = '';
    await market.rebuildTargetKlines(normalizeSymbol('SH000001', 'index'));
    const dailyResult = await run('day');
    assert.equal(dailyResult.status, 200);
    const report = await dailyResult.json();
    const dailyVersion = report.historyVersion;
    assert.ok(dailyVersion);
    assert.equal(await version('day'), dailyVersion);
    observedName = '*ST回测标的';
    const refusedBind = await post('/api/watchlist/strategy', { code: '600000', strategy: 'rsrs',
      name: '普通标的', historyVersion: dailyVersion });
    assert.equal(refusedBind.status, 400);
    assert.match((await refusedBind.json()).error, /ST/);
    observedName = '回测标的';
    const secondReport = await (await run('day')).json();
    assert.equal(secondReport.historyVersion, dailyVersion);
    assert.notEqual(secondReport.bindingRunId, report.bindingRunId);
    const backtestBinding = { code: '600000', historyVersion: dailyVersion, bindingRunId: report.bindingRunId };
    const ready = report.results.find(result => result.strategyId === 'rsrs');
    const unavailable = report.results.find(result => result.strategyId === 'market_vp_trend');
    assert.ok(ready.bindingToken);
    assert.ok(unavailable.comparisonUnavailableReason);
    assert.equal(unavailable.bindingToken, undefined);
    for (const payload of [
      { strategy: 'market_vp_trend' },
      { strategy: 'market_vp_trend', bindingToken: ready.bindingToken },
      { strategy: 'rsrs' },
      { strategy: 'rsrs', bindingRunId: secondReport.bindingRunId, bindingToken: ready.bindingToken }
    ]) {
      const denied = await post('/api/watchlist/strategy', { ...backtestBinding, ...payload });
      assert.equal(denied.status, 409);
      assert.equal((await denied.json()).code, 'backtest_strategy_unavailable');
    }
    const acceptedBind = await post('/api/watchlist/strategy', {
      ...backtestBinding, strategy: 'rsrs', bindingToken: ready.bindingToken
    });
    assert.equal(acceptedBind.status, 200);
    assert.equal((await acceptedBind.json()).preferredStrategy, 'rsrs');

    const minuteRows = raw.slice(-21).flatMap(bar => intradayCloseTimes('m60')
      .map(time => ({ ...bar, time, ts: `${bar.date} ${time}`, volume: 25 })));
    store.upsertIntradayBars(symbol.secid, 'm60', minuteRows);
    for (const period of ['m15', 'm30', 'm60']) {
      for (const response of [await run(period), await post('/api/kline/rebuild', { code: '600000', period }),
        await fetch(`${app.origin}/api/backtest/version?code=600000&timeframe=${period}`, { headers })]) {
        assert.equal(response.status, 409);
        assert.equal((await response.json()).code, 'minute_prices_disabled');
      }
    }
    const rebuilt = await post('/api/kline/rebuild', { code: '600000', period: 'all' });
    assert.equal(rebuilt.status, 200);
    assert.deepEqual((await rebuilt.json()).intradayCounts, {});
    assert.equal(store.intradayArchiveStats(symbol.secid, 'm60').count, minuteRows.length);
    const rebuiltVersion = await version('day');
    assert.notEqual(rebuiltVersion, dailyVersion);

    now = at(required, '16:00');
    assert.equal(await version('day'), null);
    const realBacktest = market.collectBacktestHistory.bind(market);
    now = at(required, '15:04');
    market.collectBacktestHistory = async (...args) => {
      const result = await realBacktest(...args);
      now = at(required, '15:06');
      return result;
    };
    const acrossClose = await run('day');
    assert.equal(acrossClose.status, 502);
    assert.match((await acrossClose.json()).error, new RegExp(required));
    market.collectBacktestHistory = realBacktest;
    const bind = () => post('/api/watchlist/strategy', { code: '600000', strategy: 'rsrs', historyVersion: rebuiltVersion });
    assert.equal((await bind()).status, 409);
    assert.equal((await run('day')).status, 502);
    assert.equal((await post('/api/kline/rebuild', { code: '600000', period: 'day' })).status, 502);
    assert.equal((await market.collectDailyHistory(symbol)).raw.at(-1).date, prior);
    assert.equal((await bind()).status, 409);

    store.saveSettings({ holidays: required });
    const restored = await run('day');
    assert.equal(restored.status, 200);
    const restoredVersion = (await restored.json()).historyVersion;
    assert.ok(restoredVersion);
    assert.notEqual(restoredVersion, dailyVersion);
    assert.equal(await version('day'), restoredVersion);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('报价和数值边界区分指数占位限价、非法前收和竞价撮合阶段', () => {
  const fields = Array(50).fill('');
  for (const [i, value] of Object.entries({ 1: '上证指数', 2: '000001', 3: 3300, 4: 3300,
    30: '20261130101500', 47: -1, 48: -1 })) fields[i] = value;
  const payload = fields.join('~');
  assert.equal(quotePricesConsistent(parseTencentQuotePayload(payload, '', '000001', 'index')), true);
  assert.equal(quotePricesConsistent(parseTencentQuotePayload(payload, '', '000001', 'stock')), false);
  for (const value of [-10, Infinity, NaN]) {
    assert.equal(quotePricesConsistent({ price: 999, prevClose: value }, symbol), false);
  }
  for (const value of ['', '  ', false, true, []]) assert.throws(() => decimal(value, '费率'));
  assert.equal(decimal('0.002', '费率'), 0.002);
  const date = '2026-11-30';
  assert.equal(isMarketQuoteCurrent(quote(date, '09:24'), at(date, '09:26')), false);
  assert.equal(isMarketQuoteCurrent(quote(date, '09:25'), at(date, '09:29')), true);
  assert.deepEqual(previewCron('10 15 * * 1-5', 1, at(date, '14:30')).times, [at(date, '15:10')]);
});

test('损坏的本地配置保留原文，更换端点不能继承通知密钥', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-invalid-config-'));
  let store;
  try {
    store = new FinancialStore(join(root, 'test.sqlite'));
    store.saveSettings({ smtp: { host: 'smtp.original.test', pass: 'secret-fixture' },
      push: { bark: { serverUrl: 'https://original.test', deviceKey: 'bark-fixture' } } });
    const settings = store.settings();
    assert.throws(() => restoreNotificationConfig('smtp', { host: 'smtp.other.test' }, settings), /重新输入密钥/);
    assert.throws(() => restoreNotificationConfig('bark', { serverUrl: 'https://other.test', deviceKey: '********' }, settings), /重新输入密钥/);
    assert.throws(() => restoreNotificationConfig('bark', { serverUrl: 'file:///tmp', deviceKey: 'new-fixture' }, settings), /HTTP/);
    assert.throws(() => restoreNotificationConfig('smtp', [], settings), /格式无效/);
    await writeFile(store.configFile, '{"smtp":', 'utf8');
    assert.throws(() => store.settings(), { code: 'invalid_config_file', status: 409 });
    assert.throws(() => store.saveSettings({ buyThreshold: 75 }), { code: 'invalid_config_file' });
    assert.equal(await readFile(store.configFile, 'utf8'), '{"smtp":');
  } finally {
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('旧持仓升级时保留来源未拆分的较高登记峰值', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-manual-peak-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = join(root, 'test.sqlite');
  const original = new FinancialStore(database);
  const item = original.saveWatchItem({ ...symbol, name: '升级前持仓', positionStatus: 'holding', costPrice: 10, peakPrice: 12 });
  original.close();
  const legacy = new DatabaseSync(database);
  legacy.exec('ALTER TABLE watchlist DROP COLUMN manualPeakPrice');
  legacy.close();
  const upgraded = new FinancialStore(database);
  try {
    assert.equal(upgraded.watchItem(item.id).manualPeakPrice, 12);
  } finally { upgraded.close(); }
});

test('旧回测区段只能查看，过期或受限的名称不能新增自选，摘帽后可恢复监控', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-review-identity-'));
  const dates = weekdays(151);
  const raw = dates.filter((_, i) => i !== 145).map(date => closedBar(date));
  const date = dates.at(-1);
  const now = at(date, '16:00');
  let observed = { ...quote(dates.at(-2), '15:00'), name: '普通证券' };
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: (_sandbox, store) => ({
    now: () => now, lookupSymbol: async () => observed, collectTargetName: async () => observed,
    collectBacktestHistory: async () => {
      store.publishMarketHistory(symbol, { raw, adjusted: raw, kind: symbol.kind, priceRevision: 0,
        revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
      return { name: '普通证券', bars: raw, rawBars: raw, historyVersion: marketHistoryVersion(store.readMarketHistory(symbol.tencentCode)) };
    }
  }) });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
    headers.Authorization = `Bearer ${(await auth.json()).session}`;
    const input = { code: 'SH600000', name: '填写别名', enabled: true };
    assert.equal((await post('/api/watchlist/lookup', input)).status, 502);
    observed = { ...quote(date, '15:00'), name: '*ST测试' };
    assert.equal((await post('/api/watchlist/save', input)).status, 400);
    assert.equal(app.store.findWatchBySecid(symbol.secid), null);
    const watched = app.store.saveWatchItem({ ...symbol, name: observed.name, enabled: false });
    observed = { ...observed, name: '普通证券' };
    assert.equal((await post('/api/scan/target', { id: watched.id })).status, 409);
    const fresh = app.store.watchItem(watched.id);
    assert.equal(fresh.name, '普通证券');
    const enabled = await post('/api/watchlist/save', { ...input, id: fresh.id, decisionRevision: fresh.decisionRevision });
    assert.equal(enabled.status, 200);
    assert.equal((await enabled.json()).name, '普通证券');
    observed = { ...quote(dates.at(-2), '15:00'), name: '普通证券' };
    assert.equal((await post('/api/watchlist/strategy', { id: watched.id, strategy: 'rsrs' })).status, 502);
    observed = { ...quote(date, '15:00'), name: '*ST测试' };
    assert.equal((await post('/api/watchlist/strategy', { id: watched.id, strategy: 'rsrs' })).status, 400);
    assert.equal(app.store.watchItem(watched.id).preferredStrategy, 'auto');
    observed = { ...quote(date, '15:00'), name: '普通证券' };
    const response = await post('/api/backtest/run', { code: input.code, days: 120 });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.period.endDate, dates[144]);
    assert.equal(result.canBind, false);
    assert.equal(result.historyVersion, null);
    const oldVersion = backtestInputVersion(marketHistoryVersion(app.store.readMarketHistory(symbol.tencentCode)), null, []);
    assert.equal((await post('/api/watchlist/strategy', { code: input.code, historyVersion: oldVersion, strategy: 'rsrs' })).status, 409);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('分钟回测零交易不选冠军，预热后仅一个交易日无法比较', () => {
  const days = weekdays(85).map(date => closedBar(date, 10, 400));
  const minutesFor = (bars, timeframe, firstOffset = 0) => bars.flatMap((bar, i) => {
    const slots = intradayCloseTimes(timeframe);
    return slots.slice(i === 0 ? firstOffset : 0).map(time => ({
      ...bar, time, ts: `${bar.date} ${time}`, volume: bar.volume / slots.length
    }));
  });
  const basis = { symbol, dailyBars: days, rawDailyBars: days, marketDailyBars: days };
  const result = compareIntradayStrategies({ ...basis, intradayBars: minutesFor(days.slice(-25), 'm60') });
  assert.equal(result.historyCoverage.canCompare, true);
  assert.ok(result.results.every(strategy => strategy.tradeCount === 0));
  assert.equal(result.bestStrategyId, null);
  assert.throws(() => compareIntradayStrategies({ ...basis, timeframe: 'm15',
    intradayBars: minutesFor(days.slice(-3), 'm15', 3) }), { code: 'insufficient_history' });
});

test('分钟回测遇到小额派现标记也分段，持仓与净值不跨除权拼接', () => {
  const days = weekdays(65).map(date => closedBar(date, 10, 400));
  const ex = 44;
  const intradayBars = days.flatMap(bar => intradayCloseTimes('m60').map(time => ({ ...bar,
    time, ts: `${bar.date} ${time}`, volume: 100 })));
  const adjusted = days.with(ex, { ...days[ex], exRightPreviousDate: days[ex - 1].date, exRightDistribution: '10派0.1元' });
  const result = compareIntradayStrategies({ symbol, intradayBars, rawDailyBars: days, marketDailyBars: days, dailyBars: adjusted });
  assert.equal(result.period.endDate.slice(0, 10), days.at(-1).date);
  assert.equal(result.historyCoverage.selectedBars, (days.length - ex) * 4);
  assert.ok(result.period.startDate >= days[ex].date);
  assert.ok(result.diagnosis.includes(`价格口径断点：${days[ex].date}`));
});

test('回测采集期间休市日或已发布行情改变时拒绝交付旧结果', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-backtest-input-'));
  const raw = weekdays(161).map(date => closedBar(date));
  const now = at(raw.at(-1).date, '16:00');
  let gate;
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: (_, store) => ({
    now: () => now,
    async collectBacktestHistory() {
      if (!store.readMarketHistory(symbol.tencentCode)) {
        store.publishMarketHistory(symbol, { raw, adjusted: raw, kind: symbol.kind, priceRevision: 0,
          revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
      }
      const current = store.readMarketHistory(symbol.tencentCode);
      const historyVersion = marketHistoryVersion(current);
      gate.started.resolve();
      await gate.unblock.promise;
      return { name: '测试股票', bars: current.adjusted, rawBars: current.raw, historyVersion };
    }
  }) });
  try {
    const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const auth = await post('/api/session', { token: new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session') });
    headers.Authorization = `Bearer ${(await auth.json()).session}`;
    for (const change of [() => app.store.saveSettings({ holidays: raw.at(-5).date }),
      () => app.store.invalidateMarketHistory(symbol.tencentCode)]) {
      gate = { started: Promise.withResolvers(), unblock: Promise.withResolvers() };
      const run = post('/api/backtest/run', { code: '600000', days: 90 });
      await gate.started.promise;
      change();
      gate.unblock.resolve();
      const response = await run;
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'backtest_history_changed');
    }
  } finally {
    gate?.unblock.resolve();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Chrome 轮询抢占导航请求仍完成渲染，Cron 只展示当前预览', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-navigation-race-'));
  const app = await startApp({ root, port: 0, autoSchedule: false });
  let browser;
  const releaseState = Promise.withResolvers(), releaseCron = Promise.withResolvers();
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage();
    await page.clock.install();
    await page.goto(app.launchUrl);
    await page.locator('#btn-scan-now').waitFor();
    await page.locator('nav [data-view=settings]').click();
    let count = 0;
    const stateStarted = Promise.withResolvers();
    await page.route('**/api/state', async route => {
      if (++count === 1) {
        stateStarted.resolve();
        await releaseState.promise;
      }
      await route.continue();
    });
    await page.locator('nav [data-view=backtest]').click();
    await stateStarted.promise;
    await page.getByText('正在核验最新行情…', { exact: true }).waitFor();
    await page.clock.fastForward(8000);
    await page.locator('#bt-form').waitFor();
    assert.equal(await page.locator('#workspace').getAttribute('aria-busy'), 'false');
    releaseState.resolve();
    await page.locator('nav [data-view=signals]').click();
    const cronStarted = Promise.withResolvers();
    await page.route('**/api/cron/preview', async route => {
      const { expression } = route.request().postDataJSON();
      if (expression === '10 15 * * 1-5') {
        cronStarted.resolve();
        await releaseCron.promise;
        await route.fulfill({ status: 400, json: { error: '旧预览失败' } });
      } else await route.fulfill({ json: { times: [at('2026-11-30', '11:35')] } });
    });
    await page.locator('#btn-add-plan').click();
    await cronStarted.promise;
    await page.locator('[name=cronExpression]').fill('35 11 * * 1-5');
    const preview = page.locator('#cron-preview-box');
    await preview.getByText(/11:35/).waitFor();
    const older = page.waitForResponse(response => response.url().endsWith('/api/cron/preview') && response.status() === 400);
    releaseCron.resolve();
    await older;
    await page.waitForLoadState('networkidle');
    assert.match(await preview.textContent(), /11:35/);
  } finally {
    releaseState.resolve();
    releaseCron.resolve();
    await browser?.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Chrome 加载拆分视图，重建后的历史版本在任一窗口都不可再绑定', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-views-'));
  const bars = weekdays(360).map(date => closedBar(date));
  let now = at(bars.at(-1).date, '16:00');
  let revision = 0;
  let verificationOpened = 0;
  const app = await startApp({ root, port: 0, autoSchedule: false, collectorFactory: (_sandbox, store) => ({
    now: () => now,
    collectMarketOverview: async () => { throw new AppError('行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 }); },
    lookupSymbol: async () => ({ ...quote(bars.at(-1).date, '15:00'), name: '回测验证' }),
    openMarketVerification: async () => { verificationOpened++; return { opened: true }; },
    collectBacktestHistory: async symbol => {
      const history = store.readMarketHistory(symbol.tencentCode) ?? { raw: bars, adjusted: bars, kind: symbol.kind, priceRevision: revision };
      store.publishMarketHistory(symbol, { ...history, revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] });
      return { symbol, name: '回测验证', bars: history.adjusted, rawBars: history.raw, historyEvidence: { marketDailyBars: [] },
        historyVersion: marketHistoryVersion(store.readMarketHistory(symbol.tencentCode)), benchmarkVersion: marketHistoryVersion(store.readMarketHistory('sh000001')) };
    },
    rebuildTargetKlines: async symbol => {
      revision++;
      const updated = bars.with(-1, closedBar(bars.at(-1).date, 10 + revision * 0.01));
      store.publishMarketHistory(symbol, { raw: updated, adjusted: updated, priceRevision: revision, kind: symbol.kind,
        revisionDates: [updated.at(-1).date], highRevisionDates: [], calendarRevisionDates: [] });
      return { symbol, dailyQfqCount: bars.length, intradayCounts: {}, clearedIntradayRows: 0,
        unresolvedHoldingDisputeDate: revision === 1 ? bars[0].date : undefined };
    }
  }), mailOptions: { createTransport: () => ({ sendMail: async () => ({ messageId: 'fixture' }) }) },
    notifyOptions: { fetchImpl: async () => Response.json({ code: 200 }) } });
  let browser;
  try {
    const marker = '<b data-radar-fixture>文本</b>';
    const day = bars.at(-1).date;
    const advice = '已核验的大盘策略指引';
    const marketSignal = { targetKey: 'MARKET', score: 55, action: 'hold', price: 10, capturedAt: new Date(now).toISOString(),
      dimensions: [], reasons: [], levels: { quoteDate: day, quoteObservedAt: at(day, '15:00'), decisionSettingsKey: decisionSettingsKey(app.store.settings()),
        marketHistoryRevision: publishTestHistory(app.store, 'sh000001', day), marketHistoryLastDate: day },
      shortTerm: { regime: { state: 'range', label: '震荡', confidence: 60 }, advice } };
    const liveIndex = { quoteDate: day, quoteObservedAt: at(day, '15:00'), amount: 4e11,
      breadthQuote: { ...quote(day, '15:00'), upCount: 900, downCount: 100, flatCount: 0 } };
    app.store.saveMarketSnapshot({ capturedAt: marketSignal.capturedAt, sessionPhase: 'closed', score: 55, action: 'hold', summary: advice,
      payload: { marketDate: day, signal: marketSignal,
        indices: [{ ...liveIndex, name: '上证指数', code: '000001', price: 3300.31, pctChange: 3, change: 96.12 },
          { ...liveIndex, name: '深证成指', code: '399001', price: 12340 },
          { ...liveIndex, name: '未核验指数', code: '399006', price: 9000, quoteUnverified: true }] } });
    const leader = { name: '轮动验证', code: '159915', price: 1, pctChange: 2, ret5d: 3, radarScore: 70,
      quoteDate: day, quoteObservedAt: at(day, '15:00'), tencentCode: 'sz159915', dailyKlineAligned: true,
      marketHistoryRevision: publishTestHistory(app.store, 'sz159915', day), marketHistoryLastDate: day };
    app.store.saveRadarSnapshot({ all: [leader, { ...leader, name: marker, code: '<em>代码</em>', rsrs: 1, turningStrong: true }] });
    app.store.saveSettings({ push: { bark: { enabled: true, deviceKey: 'local-test-only' } } });
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.launchUrl);
    await page.getByText(/已开启推送.*Bark/).waitFor();
    await page.getByText('3300.31', { exact: true }).waitFor();
    assert.equal(await page.getByText('未核验指数', { exact: false }).count(), 0);
    assert.equal(await page.getByText('90%', { exact: true }).count(), 1);
    assert.equal(await page.getByText('8000 亿', { exact: true }).count(), 1);
    await page.getByText(marker, { exact: false }).first().waitFor();
    assert.equal(await page.locator('[data-radar-fixture]').count(), 0);
    for (const view of ['watchlist', 'signals', 'sandboxes', 'settings', 'backtest']) {
      if (view === 'backtest') {
        const decline = page.waitForEvent('dialog').then(dialog => dialog.dismiss());
        await page.locator('nav [data-view="backtest"]').click();
        await decline;
        assert.equal(await page.locator('nav [aria-current="page"]').getAttribute('data-view'), 'settings');
        page.once('dialog', dialog => dialog.accept());
      }
      await page.locator(`nav [data-view="${view}"]`).click();
      assert.equal(await page.locator('nav [aria-current="page"]').getAttribute('data-view'), view);
      if (view === 'settings') {
        await page.locator('[name="smtp.host"]').fill('smtp.fixture.test');
        await page.locator('[name="smtp.user"]').fill('user@example.test');
        await page.locator('[name="smtp.pass"]').fill('smtp-draft');
        await page.locator('[name="smtp.to"]').fill('receiver@example.test');
        await page.locator('[name="push.bark.deviceKey"]').fill('bark-draft');
        await page.locator('#btn-test-mail').click();
        await page.getByText('测试邮件已发送，请查收收件箱', { exact: true }).waitFor();
        await page.locator('[data-test-push=bark]').click();
        await page.getByText(/Bark\(iOS\) 测试推送已发送/).waitFor();
        assert.equal(await page.locator('[name="smtp.host"]').inputValue(), 'smtp.fixture.test');
        assert.equal(await page.locator('[name="smtp.pass"]').inputValue(), 'smtp-draft');
        assert.equal(await page.locator('[name="push.bark.deviceKey"]').inputValue(), 'bark-draft');
        assert.equal(app.store.settings().push.bark.deviceKey, 'local-test-only');
      }
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.locator('#bt-timeframe-select option').evaluateAll(options => options.map(option => option.value)), ['day']);
    await page.locator('#bt-form [name=code]').fill('600123');
    await page.locator('#bt-form [name=initialCapital]').fill('230000');
    await page.locator('#bt-form .cost-fold summary').click();
    await page.locator('#bt-form [name=commissionWan]').fill('9.5');
    await page.locator('nav [data-view=watchlist]').click();
    await page.locator('nav [data-view=backtest]').click();
    assert.equal(await page.locator('#bt-form [name=code]').inputValue(), '600123');
    assert.equal(await page.locator('#bt-form [name=initialCapital]').inputValue(), '230000');
    assert.equal(await page.locator('#bt-form [name=commissionWan]').inputValue(), '9.5');
    const draftFields = ['code', 'initialCapital', 'commissionWan', 'slippagePct'];
    for (const name of draftFields) await page.locator(`#bt-form [name=${name}]`).fill('');
    await page.locator('nav [data-view=watchlist]').click();
    await page.locator('nav [data-view=backtest]').click();
    for (const name of draftFields) assert.equal(await page.locator(`#bt-form [name=${name}]`).inputValue(), '');
    await page.locator('[data-bt-tab=factors]').click();
    await page.getByText(advice, { exact: true }).waitFor();
    const originalBuyThreshold = app.store.settings().buyThreshold;
    app.store.saveSettings({ buyThreshold: 72 });
    await page.getByText(advice, { exact: true }).waitFor({ state: 'detached', timeout: 12_000 });
    await page.locator('nav [data-view=dashboard]').click();
    assert.equal(await page.getByText(advice, { exact: true }).count(), 0);
    assert.equal(await page.getByText('3300.31', { exact: true }).count(), 0);
    assert.equal(await page.getByText('90%', { exact: true }).count(), 0);
    assert.equal(await page.getByText('8000 亿', { exact: true }).count(), 0);
    app.store.saveSettings({ buyThreshold: originalBuyThreshold });
    await page.locator('nav [data-view=backtest]').click();
    await page.locator('[data-bt-tab=single]').click();
    await page.locator('#bt-form input[name=code]').fill('SH600000');
    const defaultRun = page.waitForResponse(response => new URL(response.url()).pathname === '/api/backtest/run');
    await page.locator('#bt-form button[type=submit]').click();
    const defaultResponse = await defaultRun;
    assert.equal(defaultResponse.ok(), true);
    const defaults = await defaultResponse.json();
    assert.equal(defaults.costs.initialCapital, 100000);
    assert.equal(defaults.costs.commissionRate, 0.00025);
    assert.equal(defaults.costs.slippageRate, 0.001);
    await page.locator('[data-bind-strat]').first().waitFor();
    await page.locator('#bt-form [name=commissionWan]').fill('0');
    await page.locator('#bt-form [name=slippagePct]').fill('0');
    const zeroRun = page.waitForResponse(response => new URL(response.url()).pathname === '/api/backtest/run');
    await page.locator('#bt-form button[type=submit]').click();
    const zeroResponse = await zeroRun;
    assert.equal(zeroResponse.ok(), true);
    const zeroCost = await zeroResponse.json();
    assert.equal(zeroCost.costs.commissionRate, 0);
    assert.equal(zeroCost.costs.slippageRate, 0);
    await page.locator('#bt-form [name=initialCapital]').fill('125000');
    await page.locator('#bt-form [name=commissionWan]').fill('7.2');
    await page.locator('#bt-form [name=slippagePct]').fill('0.03');
    const preciseRun = page.waitForResponse(response => new URL(response.url()).pathname === '/api/backtest/run');
    await page.locator('#bt-form button[type=submit]').click();
    const preciseResponse = await preciseRun;
    assert.equal(preciseResponse.ok(), true);
    const precise = await preciseResponse.json();
    assert.equal(precise.costs.initialCapital, 125000);
    assert.equal(precise.costs.commissionRate, 0.00072);
    assert.equal(precise.costs.slippageRate, 0.0003);

    const second = await browser.newPage();
    second.setDefaultTimeout(6000);
    await second.goto(app.issueLaunchUrl());
    await second.locator('nav [data-view=backtest]').click();
    await second.locator('#bt-form input[name=code]').fill('SH600000');
    await second.locator('#btn-bt-rebuild').click();
    await second.getByText(/已重建 600000 本地K线.*日 K 仍待核验，吊灯保护线继续暂停/).waitFor();
    await page.getByText(/请重新运行回测/).waitFor({ timeout: 12_000 });
    assert.equal(await page.locator('[data-bind-strat]').count(), 0);
    assert.equal(app.store.findWatchBySecid(symbol.secid), null);
    await page.locator('#bt-form button[type=submit]').click();
    await page.getByText(/回测完成：回测验证/).waitFor();
    const freshButton = page.locator('[data-bind-strat]').first();
    const preferredStrategy = await freshButton.getAttribute('data-bind-strat');
    await freshButton.click();
    await page.getByText(/已将 回测验证 实盘策略绑定/).waitFor();
    assert.equal(app.store.findWatchBySecid(symbol.secid).preferredStrategy, preferredStrategy);
    await page.locator('#bt-form input[name=initialCapital]').fill('125000');
    await second.locator('#bt-form button[type=submit]').click();
    await second.locator(`[data-bt-strat="${preferredStrategy}"]`).getByText('已设实盘').waitFor({ timeout: 12_000 });
    const alternative = second.locator('[data-bind-strat]').first();
    const otherStrategy = await alternative.getAttribute('data-bind-strat');
    assert.notEqual(otherStrategy, preferredStrategy);
    await alternative.click();
    await page.locator(`[data-bt-strat="${otherStrategy}"]`).getByText('已设实盘').waitFor({ timeout: 12_000 });
    assert.equal(await page.locator('#bt-form input[name=initialCapital]').inputValue(), '125000');
    await page.locator('#btn-bt-rebuild').click();
    await page.getByText(/已重建 600000 本地K线/).waitFor();
    assert.equal(await page.locator('[data-bind-strat]').count(), 0);
    const watch = app.store.findWatchBySecid(symbol.secid);
    app.store.recordSignal({ targetKey: watch.secid, targetName: watch.name, targetKind: watch.kind,
      capturedAt: new Date(now).toISOString(), price: 12, action: 'sell', actionLabel: '旧卖出提示', score: 20,
      confidence: 90, levels: { watchId: watch.id, decisionRevision: watch.decisionRevision }, dimensions: [], reasons: [], risks: [] });
    await page.reload();
    await page.getByText(/已开启推送.*Bark/).waitFor();
    await page.locator('nav [data-view="watchlist"]').click();
    const stale = page.getByRole('row', { name: /回测验证/ });
    await stale.getByRole('button', { name: '建仓', exact: true }).click();
    const openingForm = page.getByRole('dialog');
    const shares = openingForm.getByLabel('建仓股数');
    assert.equal(await shares.evaluate(field => field.validity.valueMissing), true);
    await openingForm.getByLabel('建仓成交价（元）').fill('10');
    await shares.fill('300');
    await openingForm.getByRole('button', { name: '保存' }).click();
    await stale.getByRole('button', { name: '更新持仓' }).waitFor();
    const opened = app.store.watchItem(watch.id);
    assert.equal(opened.holdingShares, 300);
    assert.equal(opened.lockedShares, 300);
    assert.equal(opened.costPrice, 10);
    assert.ok(opened.positionOpenedAt);
    assert.equal(await stale.getByText('旧卖出提示').count(), 0);
    assert.equal(await stale.getByText('待扫描').count(), 1);
    assert.equal(await stale.getByText('12.00', { exact: true }).count(), 0);
    app.store.recordSignal({ targetKey: watch.secid, targetName: watch.name, targetKind: watch.kind,
      capturedAt: new Date(now).toISOString(), price: 8.5, action: 'hold', actionLabel: '行情判断已暂停', score: 50,
      confidence: 0, levels: { watchId: watch.id, decisionRevision: opened.decisionRevision, dataPausedReason: '报价已过期' },
      dimensions: [], reasons: [], risks: [] });
    await page.reload();
    await page.locator('nav [data-view="watchlist"]').click();
    await stale.getByText('报价已过期', { exact: true }).waitFor();
    assert.equal(await stale.getByText('8.500', { exact: true }).count(), 0);
    await stale.getByRole('button', { name: '标记卖出', exact: true }).click();
    assert.equal(await page.getByRole('dialog').getByLabel('实际卖出价（元）').inputValue(), '');
    await page.keyboard.press('Escape');
    app.store.recordSignal({ targetKey: watch.secid, targetName: watch.name, targetKind: watch.kind,
      capturedAt: new Date(now).toISOString(), price: 8.5, action: 'hold', actionLabel: '持仓观察', score: 50, confidence: 60,
      levels: { watchId: watch.id, decisionRevision: opened.decisionRevision, quoteDate: day, quoteObservedAt: at(day, '15:00'),
        decisionSettingsKey: decisionSettingsKey(app.store.settings()), marketHistoryLastDate: day,
        marketHistoryRevision: app.store.readMarketHistory(watch.tencentCode).priceRevision },
      dimensions: [], reasons: [], risks: [] });
    await page.reload();
    await page.locator('nav [data-view="watchlist"]').click();
    await stale.getByText('8.500', { exact: true }).waitFor();
    const statePath = '**/api/state';
    await page.route(statePath, route => route.abort());
    await stale.getByText('本机服务离线，实时行情已暂停', { exact: true }).waitFor({ timeout: 12_000 });
    assert.equal(await stale.getByText('8.500', { exact: true }).count(), 0);
    await stale.getByRole('button', { name: '标记卖出', exact: true }).click();
    assert.equal(await page.getByRole('dialog').getByLabel('实际卖出价（元）').inputValue(), '');
    await page.keyboard.press('Escape');
    await page.unroute(statePath);
    await stale.getByText('8.500', { exact: true }).waitFor({ timeout: 12_000 });
    const healthPath = '**/api/state?health=1';
    const saleDialog = page.getByRole('dialog');
    const saleInput = saleDialog.getByLabel('实际卖出价（元）');
    await stale.getByRole('button', { name: '标记卖出', exact: true }).click();
    assert.equal(await saleInput.inputValue(), '8.5');
    await page.route(healthPath, route => route.abort());
    await saleDialog.getByRole('button', { name: '保存', exact: true }).click();
    await saleDialog.getByText('参考行情已失效，请填写实际成交价。', { exact: true }).waitFor();
    assert.equal(await saleInput.inputValue(), '');
    assert.equal(app.store.watchItem(watch.id).positionStatus, 'holding');
    await page.unroute(healthPath);
    await page.route(statePath, route => route.abort());
    await page.keyboard.press('Escape');
    await stale.getByText('本机服务离线，实时行情已暂停', { exact: true }).waitFor();
    assert.equal(await stale.getByText('8.500', { exact: true }).count(), 0);
    await page.unroute(statePath);
    await stale.getByText('8.500', { exact: true }).waitFor({ timeout: 12_000 });
    await page.getByText(/自动扫描已暂停 ·/).waitFor();
    await stale.getByRole('button', { name: '标记卖出', exact: true }).click();
    assert.equal(await saleInput.inputValue(), '8.5');
    const positionPath = '**/api/watchlist/position';
    const beforeSubmit = now;
    let sentProof;
    await page.route(positionPath, route => {
      sentProof = route.request().postDataJSON();
      now = at(weekdays(91).at(-1), '10:00');
      return route.continue();
    });
    await saleDialog.getByRole('button', { name: '保存', exact: true }).click();
    await saleDialog.getByText('参考行情已更新、过期或暂停，请填写实际成交价。', { exact: true }).waitFor();
    assert.equal(sentProof.prefilledSignalId, app.store.getLatestSnapshot(watch.secid).id);
    assert.equal(sentProof.prefilledQuoteObservedAt, at(day, '15:00'));
    assert.equal(await saleInput.inputValue(), '');
    assert.equal(app.store.watchItem(watch.id).positionStatus, 'holding');
    now = beforeSubmit;
    await page.unroute(positionPath);
    await page.keyboard.press('Escape');
    await stale.getByText('8.500', { exact: true }).waitFor();
    await stale.getByRole('button', { name: '标记卖出', exact: true }).click();
    assert.equal(await saleInput.inputValue(), '8.5');
    await saleInput.fill('9.25');
    await stale.evaluate(row => { row.dataset.healthFixture = 'retained'; });
    await page.route(healthPath, route => route.abort());
    await saleDialog.getByText('行情已失效，已保留手动填写的成交价。', { exact: true }).waitFor({ timeout: 12_000 });
    assert.equal(await saleInput.inputValue(), '9.25');
    assert.equal(await stale.getAttribute('data-health-fixture'), 'retained');
    await page.unroute(healthPath);
    await page.keyboard.press('Escape');
    await stale.getByText('8.500', { exact: true }).waitFor({ timeout: 12_000 });
    await page.locator('nav [data-view="settings"]').click();
    const releaseRefresh = Promise.withResolvers();
    await page.route(statePath, async route => {
      await releaseRefresh.promise;
      await route.abort();
    });
    await page.locator('nav [data-view="dashboard"]').click();
    await page.getByText('正在核验最新行情…', { exact: true }).waitFor();
    await page.locator('nav [data-view="watchlist"]').click();
    await page.getByText('正在核验最新行情…', { exact: true }).waitFor();
    assert.equal(await page.getByText('8.500', { exact: true }).count(), 0);
    releaseRefresh.resolve();
    await stale.getByText('本机服务离线，实时行情已暂停', { exact: true }).waitFor();
    await page.unroute(statePath);
    await stale.getByText('8.500', { exact: true }).waitFor({ timeout: 12_000 });
    await stale.locator('details.action-menu summary').click();
    const clearPosition = stale.getByRole('button', { name: '清空仓位' });
    page.once('dialog', dialog => dialog.dismiss());
    await clearPosition.click();
    assert.equal(app.store.watchItem(watch.id).positionStatus, 'holding');
    page.once('dialog', dialog => dialog.accept());
    await clearPosition.click();
    await stale.getByRole('button', { name: '标记买入' }).waitFor();
    assert.equal(await stale.getByRole('button', { name: '建仓', exact: true }).count(), 0);
    await page.locator('nav [data-view="dashboard"]').click();
    const prompt = page.waitForEvent('dialog').then(async dialog => {
      assert.equal(dialog.type(), 'confirm');
      assert.match(dialog.message(), /打开东方财富主沙盒/);
      await dialog.accept();
    });
    await page.locator('#btn-scan-now').click();
    await prompt;
    await page.getByText(/请在 Chrome 窗口完成验证/).waitFor();
    assert.equal(verificationOpened, 1);
    await page.locator('#btn-go-radar').click();
    assert.equal(await page.locator('[data-bt-tab=rotation]').getAttribute('aria-selected'), 'true');
    await page.locator('[data-bt-tab=single]').click();
    await page.locator('#bt-form input[name=code]').fill('SH600000');
    await page.route('**/api/backtest/run', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), verificationRequired: true } });
    }, { times: 1 });
    const archivePrompt = page.waitForEvent('dialog').then(async dialog => {
      assert.equal(dialog.type(), 'confirm');
      assert.match(dialog.message(), /重试当前操作/);
      await dialog.dismiss();
    });
    await page.locator('#bt-form button[type=submit]').click();
    await archivePrompt;
    await page.getByText(/回测完成：回测验证/).waitFor();
    assert.equal(verificationOpened, 1, '取消验证后仍保留已完成的回测');
    await page.locator('nav [data-view="dashboard"]').click();
    await page.route('**/api/backtest/version?*', route => route.fulfill({ status: 401, json: { error: '授权已失效', code: 'session_required' } }));
    await page.locator('#btn-go-radar').click();
    await page.locator('#workspace').getByRole('heading', { name: '控制台授权已失效' }).waitFor();
    assert.equal(await page.locator('#bt-form').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
