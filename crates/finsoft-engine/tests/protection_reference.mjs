import assert from 'node:assert/strict';
import { join } from 'node:path';
import { normalizeSymbol } from '../../../src/input.js';
import { startApp } from '../../../src/main.js';
import { prepareDailyReplay } from '../../../src/market/replay.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';
import { builtInExchangeHolidays } from '../../../src/tradingClock.js';

const root = process.argv[2];
const date = '2026-11-27';
const time = (day, hour) => Date.parse(`${day}T${hour}:00+08:00`);
const iso = timeMs => new Date(timeMs).toISOString();
const symbol = normalizeSymbol('SH600000');
const market = normalizeSymbol('sh000001');
const days = tradingDates(85);
const entry = days.at(-8);
const previous = days.at(-2);
const oldStop = { stopInitPrice: 9.6, stopEffectivePrice: 11.4, stopStage: 'chandelier',
  stopLastFinalizedDate: previous, stopHistoryRevision: 'sandbox:1',
  stopInputSnapshot: { atrAtEntry: 0.20, peakHigh: 12.1, commissionRate: 0.00025, minCommission: 5 } };
const oldPeak = { peakPrice: 11.8, entryDayPeak: 10.45, manualPeakPrice: 10.75, peakNeedsReview: 1 };
let now;
let ticks;
let bundle;
const app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
  collectorFactory: () => ({ now: () => ticks?.length ? ticks.shift() : now, collectTargetBundle: async () => bundle }) });

try {
  const { store, scanner } = app;
  const settings = store.settings();
  const key = decisionSettingsKey(settings);
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const login = await post('/api/session', { token: new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session') });
  assert.equal(login.status, 200);
  headers.Authorization = `Bearer ${(await login.json()).session}`;
  const cases = [
    { name: '建仓当天只记录登记后现价', intraday: true, opened: date, quote: { price: 10.3, high: 11 },
      peaks: { highAfterEntry: 0 }, expected: { peakPrice: 10.3, entryDayPeak: 10.3 } },
    { name: '停扫期间补回已核验原价日高', intraday: true, high: [days.at(-3), 10.7],
      peaks: { entryDayHigh: 10.5, highAfterEntry: 10.7 }, expected: { peakPrice: 10.7 } },
    { name: '历史更正后保留手工高点', intraday: true, state: oldPeak, high: [days.at(-3), 10.7],
      peaks: { entryDayHigh: 10.5, highAfterEntry: 10.7 }, expected: { peakPrice: 10.75, peakNeedsReview: 0 } },
    { name: '历史更正后建仓日证据冲突继续暂停峰值', intraday: true, state: { ...oldPeak, entryDayPeak: 10.6 },
      peaks: { entryDayHigh: 10.5, highAfterEntry: 10.5 }, expected: { peakPrice: 11.8, peakNeedsReview: 1 } },
    { name: '盘口在落库临界点过期不写峰值', intraday: true, expire: true, quote: { price: 10.3, high: 10.9 },
      expected: { peakPrice: 10, stopLastFinalizedDate: null } },
    { name: '首次定稿触发吊灯硬止损', atr: true, close: 9, action: 'sell', expected: { stopStage: 'init', stopLastFinalizedDate: date } },
    { name: '盘中跌破保护价沿用前日定稿', atr: true, intraday: true, quote: { price: 9.1, high: 10.2, low: 9.1 },
      expected: { stopStage: 'init', stopLastFinalizedDate: previous } },
    { name: '停牌占位只推进定稿日期', atr: true, halted: previous, close: 9, action: 'sell',
      expected: { stopLastFinalizedDate: date, peakPrice: 10.5 } },
    { name: '未核验成交量拦住后续定稿', atr: true, missingVolume: previous, close: 9.1,
      expected: { stopLastFinalizedDate: days.at(-3) }, gap: previous },
    { name: '定稿日中间缺柱拦住后续定稿', atr: true, missingBar: previous, state: { ...oldStop, stopLastFinalizedDate: days.at(-3) },
      expected: { stopLastFinalizedDate: days.at(-3) }, gap: previous },
    { name: '旧检查点同一版本可从近窗续算', atr: true, revision: 1, short: true, state: oldStop, close: 9.1, action: 'sell',
      expected: { stopInitPrice: 9.6, stopEffectivePrice: 11.4, stopStage: 'chandelier', stopLastFinalizedDate: date } },
    { name: '历史修订换版本后重放不沿用过高保护线', atr: true, revision: 2, state: oldStop,
      expected: { stopStage: 'init', stopLastFinalizedDate: date } },
    { name: '漏扫和历史修订跨改费率需要确认基准', atr: true, revision: 2, state: {
      ...oldStop, stopInputSnapshot: { ...oldStop.stopInputSnapshot, minCommission: 1, mutatedAt: iso(time(previous, '10:00')) }
    }, expected: { stopStage: 'needs_review', stopEffectivePrice: null, stopLastFinalizedDate: previous } },
    { name: '新口径买入当日仍无定稿保持待初始化', atr: true, intraday: true, opened: date, rebase: true,
      quote: { price: 10.2, high: 10.3, open: 10, low: 10 }, peaks: { highAfterEntry: 0 },
      expected: { stopStage: 'pending_init', stopInitPrice: null, peakPrice: 10.2 } },
  ];

  const samples = [];
  for (const [index, sample] of cases.entries()) {
    now = time(date, sample.intraday ? '10:35' : '15:10');
    ticks = null;
    store.db.exec('DELETE FROM watchlist; DELETE FROM market_snapshots; DELETE FROM market_scan_pauses; DELETE FROM signals; DELETE FROM latest_target_snapshots; DELETE FROM market_daily_history');
    scanner.marketDataError = '';
    scanner.targetDataErrors.clear();
    scanner.scanPauses.clear();
    const watch = store.saveWatchItem({ ...symbol, name: '浦发银行', preferredStrategy: sample.atr ? 'atr_vol_trend' : 'auto',
      positionStatus: 'holding', positionOpenedAt: iso(time(sample.opened ?? entry, '09:35')),
      costPrice: 10, holdingShares: 100 });
    const fields = Object.entries(sample.state ?? {});
    if (fields.length) {
      store.db.prepare(`UPDATE watchlist SET ${fields.map(([key]) => key + '=?').join(',')} WHERE id=?`)
        .run(...fields.map(([, value]) => typeof value === 'object' ? JSON.stringify(value) : value), watch.id);
      if (sample.state.stopStage) {
        store.db.prepare('UPDATE watchlist SET stopAnchorBasisAt=? WHERE id=?').run(watch.positionOpenedAt, watch.id);
      }
    }
    const last = sample.intraday ? previous : date;
    const allDates = days.filter(day => day <= last);
    const raw = (sample.short ? allDates.slice(-3) : allDates).filter(day => day !== sample.missingBar).map(day => {
      const price = sample.rebase ? 20 : day === date ? sample.close ?? 10 : 10;
      const halted = day === sample.halted;
      const high = halted ? price : sample.rebase ? 20.3 : sample.high?.[0] === day ? sample.high[1] : 10.5;
      return { date: day, open: halted ? price : sample.rebase ? 20 : 10, close: price,
        high, low: halted ? price : Math.min(price, sample.rebase ? 19.8 : 9.9),
        volume: halted ? 0 : day === sample.missingVolume ? null : 1_000_000,
        referencePrevClose: sample.rebase ? 20 : 10 };
    });
    const adjusted = sample.rebase ? raw.map(bar => ({ ...bar, open: bar.open / 2, close: bar.close / 2,
      low: bar.low / 2, high: bar.high / 2 })) : raw;
    const indexBars = allDates.map(date => ({ date, open: 3300, high: 3301, low: 3299, close: 3300, volume: 10_000_000 }));
    const revision = sample.revision ?? 1;
    store.publishMarketHistory(symbol, { kind: 'stock', raw, adjusted, priceRevision: revision, revisionDates: [] });
    store.publishMarketHistory(market, { kind: 'index', raw: indexBars, adjusted: indexBars, priceRevision: 1, revisionDates: [] });
    const before = store.watchItem(watch.id);
    const lastBar = raw.at(-1);
    const currentQuote = { quoteDate: date, quoteObservedAt: time(date, sample.intraday ? '10:30' : '15:00'), name: watch.name,
      price: sample.intraday ? 10 : lastBar.close, open: 10, high: sample.intraday ? 10.5 : lastBar.high,
      low: sample.intraday ? 9.9 : lastBar.low, prevClose: 10, volume: 1_000_000, pctChange: (lastBar.close / 10 - 1) * 100,
      ...sample.quote };
    const replay = prepareDailyReplay({ rawBars: raw, adjustedBars: adjusted, marketDailyBars: indexBars, kind: 'stock',
      allowCorporateActions: true });
    const chandelierDailyKline = sample.rebase ? [] : replay.windowAt(raw.length - 1, Infinity);
    const fixedPeaks = sample.peaks ?? { entryDayHigh: 10.5, highAfterEntry: 10.5, complete: !sample.short };
    bundle = { capturedAt: iso(now), quote: currentQuote, marketHistoryRevision: revision, marketHistoryLastDate: last,
      marketHistorySourceDomain: 'sandbox', dailyKlineAligned: true, dailyKline: [], chandelierDailyKline,
      holdingPeakEvidence: fixedPeaks, volumePriceDailyKline: [], quoteDependencies: [] };
    const filename = `protection-${index}.sqlite`;
    store.db.prepare('VACUUM INTO ?').run(join(root, filename));
    const publishAt = sample.expire ? time(date, '10:36') : now;
    if (sample.expire) ticks = [now, now, publishAt];
    const response = await post('/api/scan/target', { id: watch.id });
    const result = await response.json();
    assert.equal(response.status, sample.expire ? 409 : 200, `${sample.name}: ${JSON.stringify(result)}`);
    if (sample.action) assert.equal(result.action, sample.action, `${sample.name}: ${JSON.stringify(result.levels)}`);
    if (sample.gap) assert.equal(result.levels.chandelierStop.gapDetectedAt, sample.gap, sample.name);
    const after = store.watchItem(watch.id);
    for (const [key, value] of Object.entries(sample.expected)) assert.equal(after[key], value, `${sample.name} ${key}`);
    const latest = store.getLatestSnapshot(watch.secid);
    const history = store.db.prepare('SELECT count(*) AS total FROM signals WHERE targetKey=?').get(watch.secid).total;
    samples.push({ label: sample.name, filename, now, publishAt, expire: sample.expire ?? false, watch: before, after, protection: true,
      input: { quote: currentQuote, capturedAt: now, revision, last, aligned: true, unverified: false, verificationRequired: false,
        auxiliary: [], dailyKline: [], strategyBars: [], indexBars, styleBars: null, announcements: [],
        positionCalendar: allDates, shortTerm: latest?.shortTerm?.score ?? 50 },
      result, latest, history, status: response.status,
      persistedPause: store.marketScanPauses().find(pause => pause.targetKey === watch.secid)?.reason ?? '' });
  }
  process.stdout.write(JSON.stringify({ key, costs: settings.tradingCosts, samples }));
} finally {
  await app.close();
}

function tradingDates(count) {
  const closed = new Set(builtInExchangeHolidays());
  const result = [];
  const day = new Date(`${date}T00:00:00.000Z`);
  while (result.length < count) {
    const iso = day.toISOString().slice(0, 10);
    if (![0, 6].includes(day.getUTCDay()) && !closed.has(iso)) result.unshift(iso);
    day.setUTCDate(day.getUTCDate() - 1);
  }
  return result;
}
