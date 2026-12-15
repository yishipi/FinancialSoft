import assert from 'node:assert/strict';
import { join } from 'node:path';
import { normalizeSymbol } from '../../../src/input.js';
import { startApp } from '../../../src/main.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';

const root = process.argv[2];
const date = '2026-11-27';
const time = clock => Date.parse(`${date}T${clock}:00+08:00`);
const symbol = normalizeSymbol('SH600000');
const bar = (date, close = 10) => ({ date, open: 10, high: close, low: 10, close, volume: 1000 });
const history = ['2026-11-24', '2026-11-25', '2026-11-26'].map(day => bar(day));
const current = bar(date, 10.1);
let now = time('10:00');
let bundle;
const app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
  collectorFactory: () => ({ now: () => now, collectTargetBundle: async () => bundle }) });

// Run the real Node scan route on the same input that will be published by the Rust scheduler.
try {
  const { store } = app;
  store.db.exec('DELETE FROM watchlist');
  const watch = store.saveWatchItem({ ...symbol, name: '浦发银行' });
  const settings = store.settings();
  const key = decisionSettingsKey(settings);
  store.db.prepare('VACUUM INTO ?').run(join(root, 'shadow.sqlite'));
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const auth = await post('/api/session', { token: new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session') });
  assert.ok(auth.ok);
  headers.Authorization = `Bearer ${(await auth.json()).session}`;
  const samples = [];
  for (const clock of ['10:00', '10:01', '10:03', '15:07']) {
    now = time(clock);
    const finalized = clock === '15:07';
    const raw = finalized ? [...history.slice(1), current] : history;
    const last = raw.at(-1).date;
    store.publishMarketHistory(symbol, { raw, adjusted: raw, source: 'tencent', priceRevision: 0,
      finalizedDate: last, finalizedVendors: ['tencent', 'sina'], revisionDates: [], calendarRevisionDates: [] });
    const quote = { ...current, name: watch.name, price: current.close, prevClose: 10, pctChange: 1,
      quoteDate: date, quoteObservedAt: finalized ? time('15:00') : now };
    bundle = { capturedAt: new Date(now).toISOString(), quote, dailyKline: finalized ? raw : [...raw, current],
      dailyKlineAligned: true, marketHistoryRevision: 0, marketHistoryLastDate: last, marketHistorySourceDomain: 'sandbox' };
    const response = await post('/api/scan/target', { id: watch.id });
    assert.ok(response.ok, `${clock} ${response.status} ${response.ok ? '' : await response.text()}`);
    const signal = await response.json();
    samples.push({ now, finalized, raw, quote, price: signal.price, score: signal.score, action: signal.action });
  }
  process.stdout.write(JSON.stringify({ watch, key, costs: settings.tradingCosts, samples }));
} finally {
  await app.close();
}
