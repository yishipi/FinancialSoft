import { dirname, join } from 'node:path';
import { analyzeTarget } from '../../../src/analyzer.js';
import { normalizeSymbol } from '../../../src/input.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';
import { FinancialStore } from '../../../src/store.js';
import { getMarketSession } from '../../../src/tradingClock.js';
import { publishTestHistory } from '../../../test-support/publishedHistory.js';

const file = process.argv[2];
const store = new FinancialStore(file);
const date = '2026-11-27';
const time = (clock, day = date) => Date.parse(`${day}T${clock}:00+08:00`);
try {
  store.db.exec('DELETE FROM watchlist');
  const item = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '浦发银行' });
  const settings = store.settings();
  const key = decisionSettingsKey(settings);
  const revision = publishTestHistory(store, item.tencentCode, '2026-11-26');
  store.db.prepare('VACUUM INTO ?').run(join(dirname(file), 'rust-scheduled.sqlite'));
  const samples = [];
  for (const clock of ['10:00', '10:01', '10:02', '10:29', '10:30', '10:31']) {
    const now = time(clock);
    const capturedAt = new Date(now).toISOString();
    const quote = { price: 10, prevClose: 10, open: 10, high: 10, low: 10,
      volume: 1_000, pctChange: 0, name: item.name, quoteDate: date, quoteObservedAt: now };
    const signal = analyzeTarget({ watchItem: item, quote, dailyKline: [], capturedAt }, null, settings);
    Object.assign(signal.levels, { watchId: item.id, decisionRevision: item.decisionRevision,
      decisionSettingsKey: key, marketHistoryRevision: revision, marketHistoryLastDate: '2026-11-26' });
    const before = store.getLatestSnapshot(item.secid);
    const saved = store.recordSignal(signal, { now });
    const count = store.db.prepare('SELECT count(*) AS count FROM signals WHERE targetKey=?').get(item.secid).count;
    samples.push({ now, quote, action: saved.action, score: saved.score, sameSlot: saved.id === before?.id, count });
  }
  const checks = ['09:14', '09:15', '11:30', '11:31', '12:59', '13:00', '15:00', '15:01'].map(clock => time(clock));
  checks.push(time('10:00', '2026-11-28'), time('10:00', '2026-10-01'));
  const sessions = checks.map(now => ({ now, runs: getMarketSession(now).isTrading }));
  process.stdout.write(JSON.stringify({ key, costs: settings.tradingCosts, revision, watch: item, samples, sessions }));
} finally {
  store.close();
}
