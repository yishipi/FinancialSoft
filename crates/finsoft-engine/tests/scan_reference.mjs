import assert from 'node:assert/strict';
import { join } from 'node:path';
import { normalizeSymbol } from '../../../src/input.js';
import { startApp } from '../../../src/main.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';
import { builtInExchangeHolidays } from '../../../src/tradingClock.js';
import { publishTestHistory } from '../../../test-support/publishedHistory.js';

const root = process.argv[2];
const date = '2026-11-27';
const previous = '2026-11-26';
const time = (clock, day = date) => Date.parse(`${day}T${clock}:00+08:00`);
const iso = value => new Date(value).toISOString();
const symbol = normalizeSymbol('SH600000');
const quote = { price: 10, name: '浦发银行', quoteDate: date, quoteObservedAt: time('10:30'), prevClose: 10,
  pctChange: 0, high: 10, low: 10, open: 10, volume: 1000000 };
let now = time('10:35');
let bundle;
let ticks;
const app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
  collectorFactory: () => ({ now: () => ticks?.length ? ticks.shift() : now, collectTargetBundle: async () => bundle }) });

try {
  const { store } = app;
  const settings = store.settings();
  const key = decisionSettingsKey(settings);
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const login = await post('/api/session', { token: new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session') });
  assert.equal(login.status, 200);
  headers.Authorization = `Bearer ${(await login.json()).session}`;

  const cases = [
    { name: '盘中正常观察', action: 'hold' },
    { name: '正常触及止损', action: 'strong_sell', holding: true, stop: 9.5,
      quote: { price: 9.25, pctChange: -7.5, low: 9.25 } },
    { name: '当日新仓止损只观望', action: 'hold', holding: true, stop: 9.5, opened: time('09:35'),
      quote: { price: 9.25, pctChange: -7.5, low: 9.25 } },
    { name: '报价早于持仓登记', action: 'hold', holding: true, opened: time('10:34'), pause: '等待持仓登记后的有效报价' },
    { name: '竞价等待成交', action: 'hold', at: time('09:20'), quote: { quoteObservedAt: time('09:19'), volume: 0 },
      pause: '当前报价等待成交确认' },
    { name: '行情缺失只归档诊断', action: 'hold', aligned: false, pause: '日 K 暂无可核验的数据' },
    { name: '无法核验报价只归档诊断', action: 'hold', unverified: true, quote: { quoteObservedAt: null },
      pause: '无法核验当日标的报价', verificationRequired: true },
    { name: '市场涨跌进入大盘维度', action: 'hold', marketAt: time('10:34'), marketPct: -2.5 },
    { name: '完整日线量价与利好公告', bars: 'trending', marketAt: time('10:34'), marketPct: -0.25, marketScore: 85,
      quote: { price: 14.6, pctChange: 2.1, volumeRatio: 1.8, mainNetInflow: 10_000_000, mainNetRatio: 8.2, peDynamic: 18 },
      announcements: [{ date: previous, title: '关于回购股份方案的公告' }] },
    { name: '反转日线使用成交进度折算量比', bars: 'turning',
      quote: { price: 8.2, pctChange: -4.2, mainNetInflow: -10_000_000, mainNetRatio: -8.1, peDynamic: -3 },
      announcements: [{ date: previous, title: '监管函回复与股东增持公告' }] },
    { name: '第 9 套定稿放量买点', at: time('15:06'), last: date, bound: true, marketAt: time('15:00'), action: 'buy' },
    { name: '第 9 套止损冷却压住同一个真实买点', at: time('15:06'), last: date, bound: true,
      marketAt: time('15:00'), cooling: true, action: 'hold' },
    { name: '缺少已核验风格基准只归档暂停', at: time('15:06'), last: date, bound: true,
      marketAt: time('15:00'), styleMissing: true, action: 'hold', pause: '风格基准日 K 未通过双源核验，已暂停依赖风格的决策' },
    { name: '大盘过期暂停综合评分', action: 'hold', marketAt: time('10:25'), pause: '大盘评分依赖的行情已过期或未核验，请重新扫盘' },
    { name: '资金流依赖过期', action: 'hold', auxiliaryAt: time('10:25'), pause: '个股评分依赖的行情已过期，请重新扫描' },
    { name: '切到收盘定稿后昨日版本不可归档', status: 409,
      at: time('15:06'), quote: { quoteObservedAt: time('15:00') } },
    { name: '较早报价不能覆盖新快照', action: 'hold', latestAt: time('10:33'), retained: true },
    { name: '收盘定稿可替换较新的盘中观察', action: 'hold', at: time('15:06'),
      last: date, quote: { quoteObservedAt: time('15:00') }, latestAt: time('15:01') },
    { name: '报价在落库前过期', status: 409, publishAt: time('10:36'), expire: true },
  ];
  const samples = [];
  for (const [index, sample] of cases.entries()) {
    now = sample.at ?? time('10:35');
    ticks = null;
    store.db.exec('DELETE FROM watchlist; DELETE FROM market_snapshots; DELETE FROM market_scan_pauses; DELETE FROM signals; DELETE FROM latest_target_snapshots; DELETE FROM market_daily_history');
    app.scanner.marketDataError = '';
    app.scanner.targetDataErrors.clear();
    app.scanner.scanPauses.clear();
    const dailyKline = sample.bound ? dailyBars('breakout') : sample.bars ? dailyBars(sample.bars) : [];
    const indexBars = sample.bound ? dailyBars('index') : [];
    const styleBars = sample.bound && !sample.styleMissing ? indexBars : null;
    const watch = store.saveWatchItem({ ...symbol, name: quote.name,
      ...(sample.bound ? { preferredStrategy: 'atr_vol_trend', positionStatus: 'sold_watch', lastSellPrice: 19 } : {}),
      ...(sample.holding ? { positionStatus: 'holding', holdingShares: 100, costPrice: 10, stopLossPrice: sample.stop,
        positionOpenedAt: iso(sample.opened ?? time('10:00', previous)) } : {}) });
    if (sample.bound) {
      store.db.prepare('UPDATE watchlist SET lastSellAt=?, lastStopLossAt=? WHERE id=?').run(
        iso(time('10:00', dailyKline.at(-5).date)), sample.cooling ? iso(time('10:00', dailyKline.at(-5).date)) : null, watch.id);
    }
    const last = sample.last ?? previous;
    const revision = publishTestHistory(store, watch.tencentCode, last);
    const dailyQuote = (bars, quoteObservedAt) => {
      const bar = bars.at(-1);
      const prevClose = bars.at(-2).close;
      return { ...bar, prevClose, quoteObservedAt, quoteDate: bar.date, price: bar.close,
        pctChange: (bar.close / prevClose - 1) * 100 };
    };
    const currentQuote = { ...quote, ...(sample.bound ? dailyQuote(dailyKline, sample.marketAt) : sample.quote) };
    const announcements = sample.announcements ?? [];
    const auxiliary = sample.auxiliaryAt ? [{ price: 10, quoteDate: date, quoteObservedAt: sample.auxiliaryAt }] : [];
    bundle = {
      capturedAt: iso(now), quote: currentQuote, marketHistoryRevision: revision, marketHistoryLastDate: last,
      marketHistorySourceDomain: 'sandbox', dailyKlineAligned: sample.aligned ?? true, dailyKline, announcements,
      quoteDependencies: auxiliary, quoteUnverified: sample.unverified === true, verificationRequired: sample.verificationRequired === true,
    };
    if (sample.bound) {
      bundle.volumePriceDailyKline = dailyKline;
      if (styleBars) {
        publishBars(store, 'sh000300', styleBars, 2);
        bundle.styleBenchmark = { available: true, effectiveCode: 'sh000300', priceRevision: 2, lastDate: date, bars: styleBars };
      }
    }
    if (sample.marketAt) {
      const indexQuote = sample.bound ? dailyQuote(indexBars, sample.marketAt) : null;
      const marketRevision = sample.bound ? publishBars(store, 'sh000001', indexBars, 1) : publishTestHistory(store, 'sh000001', previous);
      const signal = { targetKey: 'MARKET', price: indexQuote?.price ?? 3900, score: sample.marketScore ?? 60,
        pctChange: indexQuote?.pctChange ?? sample.marketPct ?? 0,
        levels: { quoteDate: date, quoteObservedAt: sample.marketAt, decisionSettingsKey: key,
          marketHistoryRevision: marketRevision, marketHistoryLastDate: sample.bound ? date : previous } };
      store.saveMarketSnapshot({ capturedAt: iso(sample.marketAt), sessionPhase: 'morning',
        score: signal.score, action: 'hold', summary: '盘面',
        payload: { signal, ...(indexQuote ? { indices: [{ ...indexQuote, code: '000001', secid: '1.000001' }] } : {}) } });
    }
    if (sample.latestAt) {
      store.recordSignal({ targetKey: watch.secid, targetName: `${quote.name} (${watch.code})`, targetKind: watch.kind,
        price: 10, pctChange: 0, score: 51, action: 'hold', actionLabel: '观望 / 持有', confidence: 72,
        dimensions: [], reasons: [], risks: [], capturedAt: iso(sample.latestAt),
        levels: { watchId: watch.id, decisionRevision: watch.decisionRevision, decisionSettingsKey: key,
          quoteDate: date, quoteObservedAt: sample.latestAt, marketHistoryRevision: revision, marketHistoryLastDate: previous } },
      { forceHistory: true });
    }
    const filename = `scan-${index}.sqlite`;
    const before = store.getLatestSnapshot(watch.secid);
    store.db.prepare('VACUUM INTO ?').run(join(root, filename));
    if (sample.expire) ticks = [now, now, sample.publishAt];
    const response = await post('/api/scan/target', { id: watch.id });
    const result = await response.json();
    assert.equal(response.status, sample.status ?? 200, `${sample.name}: ${JSON.stringify(result)}`);
    const latest = store.getLatestSnapshot(watch.secid);
    const history = store.db.prepare('SELECT count(*) AS total FROM signals WHERE targetKey=?').get(watch.secid).total;
    if (response.ok) {
      if (sample.action) assert.equal(result.action, sample.action, sample.name);
      assert.equal(result.levels.dataPausedReason ?? '', sample.pause ?? '', sample.name);
      assert.equal(history, (sample.latestAt && !sample.retained) ? 2 : 1, sample.name);
      if (sample.retained) assert.equal(result.id, before.id);
      else assert.notEqual(result.id, before?.id);
    } else {
      assert.equal(history, 0, sample.name);
    }
    samples.push({ label: sample.name, filename, now, publishAt: sample.publishAt ?? now, expire: sample.expire ?? false,
      watch, input: { quote: currentQuote, capturedAt: now, revision, last, aligned: bundle.dailyKlineAligned,
        unverified: bundle.quoteUnverified, verificationRequired: bundle.verificationRequired, auxiliary, dailyKline,
        strategyBars: bundle.volumePriceDailyKline ?? [], indexBars, styleBars, hasStyle: Boolean(styleBars),
        announcements: announcements.map(item => item.title), shortTerm: latest?.shortTerm?.score ?? 50 },
      result, latest, history, retained: sample.retained ?? false, status: response.status,
      persistedPause: store.marketScanPauses().find(pause => pause.targetKey === watch.secid)?.reason ?? '' });
  }
  process.stdout.write(JSON.stringify({ key, costs: settings.tradingCosts, samples }));
} finally {
  await app.close();
}

/** 同一份连续交易日的真实 OHLC 输入供两端独立计算基础分。 */
function dailyBars(profile) {
  const holidays = new Set(builtInExchangeHolidays());
  const dates = [];
  const day = new Date(`${date}T00:00:00.000Z`);
  while (dates.length < 85) {
    const dayKey = day.toISOString().slice(0, 10);
    if (![0, 6].includes(day.getUTCDay()) && !holidays.has(dayKey)) dates.unshift(dayKey);
    day.setUTCDate(day.getUTCDate() - 1);
  }
  return dates.map((date, index) => {
    if (profile === 'breakout' || profile === 'index') {
      const close = profile === 'breakout' ? 10 * 1.01 ** index : 3000 * 1.003 ** index;
      return { date, open: close * 0.992, close, high: close * 1.001, low: close * 0.991,
        volume: index === 84 ? 2_500_000 : 1_000_000,
        referencePrevClose: close / (profile === 'breakout' ? 1.01 : 1.003) };
    }
    const close = profile === 'trending' ? 10 + index * 0.05 + Math.sin(index / 2) * 0.18 : 10 - index * 0.022 + Math.sin(index / 5) * 0.37;
    return { date, open: close - 0.03, close, high: close + 0.12, low: close - 0.12,
      volume: index === 84 ? 650_000 : 1_200_000 };
  });
}

function publishBars(store, code, bars, revision) {
  store.publishMarketHistory(normalizeSymbol(code), {
    kind: 'index', raw: bars, adjusted: bars, priceRevision: revision, revisionDates: [],
    finalizedDate: bars.at(-1).date, finalizedVendors: ['tencent', 'sina']
  });
  return revision;
}
