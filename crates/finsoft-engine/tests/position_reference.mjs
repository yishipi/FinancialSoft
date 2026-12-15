import assert from 'node:assert/strict';
import { join } from 'node:path';
import { analyzeTarget } from '../../../src/analyzer.js';
import { normalizeSymbol } from '../../../src/input.js';
import { startApp } from '../../../src/main.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';
import { prepareDailyStrategyFactors } from '../../../src/strategyFactors.js';
import { builtInExchangeHolidays } from '../../../src/tradingClock.js';

const root = process.argv[2];
const date = '2026-11-27';
const previous = '2026-11-26';
const time = (clock, day = date) => Date.parse(`${day}T${clock}:00+08:00`);
const closeTime = time('15:00');
let now = time('10:35');
const app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
  collectorFactory: () => ({ now: () => now }) });

try {
  const { store, scanner } = app;
  const watch = store.saveWatchItem({ ...normalizeSymbol('SH688001'), name: '华兴源创',
    positionStatus: 'holding', holdingShares: 300, costPrice: 10, positionOpenedAt: '2026-11-25T02:00:00.000Z' });
  const tencentCode = watch.tencentCode;
  const decisionKey = decisionSettingsKey(store.settings());
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const login = await post('/api/session', { token: new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session') });
  assert.equal(login.status, 200);
  headers.Authorization = `Bearer ${(await login.json()).session}`;

  const price = 8.5;
  const quote = { price, quoteDate: date, quoteObservedAt: time('10:30') };
  const history = (symbol, { domain = 'sandbox', finalizedSources = ['tencent', 'sina'], archivedThrough, revision = 3,
    last = previous } = {}) => {
    const bar = { date: last, open: 10, high: 10, low: 10, close: 10, volume: 1000 };
    const snapshot = { kind: symbol === tencentCode ? 'stock' : 'index', raw: [bar], adjusted: [bar],
      priceRevision: revision, finalizedDate: last, finalizedVendors: finalizedSources, archiveUnavailableThrough: archivedThrough };
    store.db.prepare('INSERT OR REPLACE INTO market_daily_history (symbol, valid, snapshot, sourceDomain) VALUES (?, 1, ?, ?)')
      .run(symbol, JSON.stringify(snapshot), domain);
  };
  const pause = target => {
    const data = { reason: '等待核验', watchId: target === 'MARKET' ? null : watch.id, startedAt: now };
    store.saveMarketScanPause(target, data);
    if (target === 'MARKET') scanner.marketDataError = data.reason;
    else scanner.targetDataErrors.set(target, data.reason);
  };
  const useMarket = (levels, payload) => {
    history('sh000001');
    const signal = { price, levels: { ...quote, marketHistoryRevision: 3, marketHistoryLastDate: previous, ...levels } };
    store.saveMarketSnapshot({ capturedAt: new Date(now).toISOString(), sessionPhase: 'trading',
      score: 50, action: 'hold', summary: '', payload: { signal, ...payload } });
  };
  const cases = [
    { label: '非法持仓状态', patch: { positionStatus: 'watching' }, status: 400 },
    { label: '股数不接受数字字符串', patch: { holdingShares: '100' }, status: 400 },
    { label: '股数不接受小数', patch: { holdingShares: 1.5 }, status: 400 },
    { label: '成交价不接受纯空格', patch: { lastSellPrice: '   ' }, status: 400 },
    { label: '成交价不接受数组', patch: { lastSellPrice: [8.5] }, status: 400 },
    { label: '止损标记仅接受布尔值', patch: { stopLossSale: 1 }, status: 400 },
    { label: '非法成交日期', patch: { lastSellAt: '2026-02-30' }, status: 400 },
    { label: '核对基准不接受空日期', patch: { confirmCurrentBasis: true, valuationRebaseDate: null }, status: 400 },
    { label: '不完整的自动填价凭证', patch: { prefilledQuoteObservedAt: undefined }, status: 400 },
    { label: '预填价格不同', patch: { lastSellPrice: 8.75 }, status: 409 },
    { label: '同槽位新观测已替换旧快照', levels: { quoteObservedAt: time('10:31') }, status: 409 },
    { label: '个股快照已经过期', now: time('10:36'), status: 409 },
    { label: '竞价未成交的参考价', now: time('09:20'), levels: { quoteObservedAt: time('09:19'), quoteTradePending: true },
      patch: { prefilledQuoteObservedAt: time('09:19') }, status: 409 },
    { label: '个股扫描暂停', mutate: () => pause(watch.secid), status: 409 },
    { label: '大盘扫描暂停', mutate: () => pause('MARKET'), status: 409 },
    { label: '资金流等参与评分的报价已过期', levels: { quoteDependencies: [{ ...quote, quoteObservedAt: time('10:29') }] }, status: 409 },
    { label: '沪深广度依赖已过期', mutate: () => useMarket({ quoteDependencies: [{ ...quote, quoteObservedAt: time('10:29') }] }), status: 409 },
    { label: '旧大盘快照的沪市依赖已过期', mutate: () => useMarket({}, { indices: [
      { ...quote, code: '000001', quoteObservedAt: time('10:29') }
    ] }), status: 409 },
    { label: '全局设置签名已改变', levels: { decisionSettingsKey: 'old' }, status: 409 },
    { label: '标的已停用', enabled: false, status: 409 },
    { label: '证券简称变为 ST', name: '*ST华兴', status: 409 },
    { label: '标的日线版本已改变', mutate: () => history(tencentCode, { revision: 4 }), status: 409 },
    { label: '日线来自其他数据域', mutate: () => history(tencentCode, { domain: 'gateway' }), status: 409 },
    { label: '纯网关日线缺另一家供应商定稿', domain: 'gateway', mutate: () => history(tencentCode, { domain: 'gateway',
      finalizedSources: ['tencent', 'tencent'] }), status: 409 },
    { label: '15:05 后必须采用当日定稿', now: time('15:05'), levels: { quoteObservedAt: closeTime },
      patch: { prefilledQuoteObservedAt: closeTime }, status: 409 },
    { label: '吊灯使用的风格已恢复主基准', chandelier: true,
      levels: { effectiveStyleBenchmarkCode: 'sh000852' }, mutate: () => { history('sh000688'); history('sh000852'); }, status: 409 },
    { label: '吊灯建仓预热期间仍有未决日线', chandelier: true, levels: { effectiveStyleBenchmarkCode: 'sh000688' },
      mutate: () => { history('sh000688'); history(tencentCode, { archivedThrough: previous }); }, status: 409 },
    { label: '科创主基准缺失时仍可采用双源备用风格', chandelier: true, levels: { effectiveStyleBenchmarkCode: 'sh000852' },
      mutate: () => history('sh000852'), status: 200 },
    { label: '有效预填价可以过账', status: 200 },
    { label: '行情暂停时仍可手填实际成交价', manual: true, mutate: () => pause('MARKET'),
      patch: { lastSellPrice: ' 9.25 ' }, status: 200 },
  ];
  const samples = [];
  for (const [index, sample] of cases.entries()) {
    const filename = `case-${index}.sqlite`;
    store.db.exec('DELETE FROM market_daily_history; DELETE FROM market_scan_pauses; DELETE FROM market_snapshots');
    scanner.targetDataErrors.clear();
    scanner.marketDataError = '';
    store.activeSourceDomain = sample.domain ?? 'sandbox';
    now = sample.now ?? time('10:35');
    history(tencentCode);
    store.db.prepare('UPDATE watchlist SET enabled=?, name=?, preferredStrategy=? WHERE id=?')
      .run(sample.enabled === false ? 0 : 1, sample.name ?? watch.name, sample.chandelier ? 'atr_vol_trend' : 'auto', watch.id);
    const before = store.watchItem(watch.id);
    const levels = { ...quote, watchId: watch.id, decisionRevision: before.decisionRevision,
      decisionSettingsKey: decisionKey, marketHistoryRevision: 3, marketHistoryLastDate: previous,
      ...(sample.chandelier ? { activeStrategy: 'atr_vol_trend', styleBenchmarkConfig: 'auto',
        styleBenchmarkHistoryRevision: 3, styleBenchmarkLastDate: previous } : {}), ...sample.levels };
    if (index === 0) {
      store.recordSignal({ targetKey: watch.secid, targetName: watch.name, targetKind: watch.kind,
        capturedAt: new Date(quote.quoteObservedAt).toISOString(), price, score: 50, action: 'hold',
        actionLabel: '持仓观察', confidence: 80, dimensions: [], reasons: [], risks: [], levels });
    } else {
      store.db.prepare('UPDATE latest_target_snapshots SET levels=? WHERE targetKey=?')
        .run(JSON.stringify(levels), watch.secid);
    }
    sample.mutate?.();
    const signalId = store.getLatestSnapshot(watch.secid).id;
    const input = { id: watch.id, decisionRevision: before.decisionRevision, positionStatus: 'sold_watch',
      lastSellPrice: ' 8.5 ', lastSellAt: '2026-11-27T02:30:00.000Z',
      ...(sample.manual ? {} : { prefilledSignalId: signalId, prefilledQuoteObservedAt: quote.quoteObservedAt }),
      ...sample.patch };
    store.db.prepare('VACUUM INTO ?').run(join(root, filename));
    const response = await post('/api/watchlist/position', input);
    const data = await response.json();
    const after = store.watchItem(watch.id);
    assert.equal(response.status, sample.status, `${sample.label}: ${JSON.stringify(data)}`);
    assert.deepEqual(response.ok ? data : { ...after }, response.ok ? { ...after } : { ...before });
    samples.push({ label: sample.label, filename, now, domain: store.activeSourceDomain, input,
      row: after, status: response.status, code: response.ok ? null : data.code });
  }
  process.stdout.write(JSON.stringify({ decisionKey, costs: store.settings().tradingCosts, samples,
    live: liveSamples(watch) }));
} finally {
  await app.close();
}

/** 用真实分析器产生可开仓信号，逐日核对冷却是否压制相同的买入机会。 */
function liveSamples(watch) {
  const dates = [];
  const holidays = new Set(builtInExchangeHolidays());
  const day = new Date('2026-01-05T00:00:00.000Z');
  while (dates.length < 130) {
    const date = day.toISOString().slice(0, 10);
    if (![0, 6].includes(day.getUTCDay()) && !holidays.has(date)) dates.push(date);
    day.setUTCDate(day.getUTCDate() + 1);
  }
  const sold = { ...watch, preferredStrategy: 'atr_vol_trend', positionStatus: 'sold_watch',
    lastStopLossAt: `${dates[120]}T06:00:00.000Z`, lastSellAt: `${dates[120]}T06:00:00.000Z`,
    lastSellPrice: 15 };
  const samples = [{ end: 124, intraday: false }, { end: 124, intraday: true }, { end: 125, intraday: false }];
  return samples.map(({ end, intraday }) => {
    const verified = dates.slice(0, end + 1);
    const prices = (start, growth, dailyVolume) => verified.map((date, i) => {
      const close = start * growth ** i;
      return { date, open: close * 0.992, close, high: close * 1.001, low: close * 0.991,
        volume: (i >= 124 ? 2.5 : 1) * dailyVolume, referencePrevClose: close / growth };
    });
    const stock = prices(10, 1.01, 1_000_000);
    const market = prices(3000, 1.003, 20_000_000);
    const finalized = verified.at(-1);
    const quoteDate = dates[end + Number(intraday)];
    const capturedAt = `${quoteDate}T${intraday ? '10:10' : '15:10'}:00+08:00`;
    const quote = { quoteDate, quoteObservedAt: Date.parse(capturedAt), price: stock.at(-1).close, prevClose: stock.at(-2).close };
    const bundle = { watchItem: sold, quote, capturedAt, dailyKline: stock, dailyKlineAligned: true,
      volumePriceDailyKline: intraday ? [] : stock, marketHistoryLastDate: finalized,
      styleBenchmark: { available: true, bars: market }, positionCalendar: { dates: verified } };
    const overview = { finalizedDailyBars: market, shKline: market };
    const analyzed = analyzeTarget(bundle, null, {}, overview);
    const candidate = analyzeTarget({ ...bundle, watchItem: { ...sold, lastStopLossAt: null } }, null, {}, overview);
    if (!intraday) {
      assert.ok(['buy', 'strong_buy'].includes(candidate.action), JSON.stringify({
        date: finalized, score: candidate.score, risks: candidate.risks, reasons: candidate.reasons }));
      assert.ok(candidate.reasons.some(text => text.includes('绑定策略买点')));
    }
    const cooling = end === 124;
    assert.equal(analyzed.risks.some(text => text.includes('5 个交易日冷却期')), cooling);
    assert.equal(analyzed.action, cooling ? 'hold' : candidate.action);
    const { subBars, ma20, ma20Prev, rsrs, kf, styleVp, styleGate, realizedVol20 } =
      prepareDailyStrategyFactors(stock, market, market);
    return { watch: sold, finalized, verified, intraday, candidate: candidate.action, action: analyzed.action, cooling,
      factors: intraday ? null : { subBars, ma20, ma20Prev, rsrs, kf, styleVp, styleGate, realizedVol20 } };
  });
}
