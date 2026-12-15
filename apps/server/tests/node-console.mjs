import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startApp } from '../../../src/main.js';
import { normalizeSymbol } from '../../../src/input.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';

const [command, root] = process.argv.slice(2);
const date = '2026-11-27';
const day = `${date}T07:05:00.000Z`;
const version = '12345678-1234-1234-1234-123456789012';
const body = '# 隔离验收用盘后复盘\n\n保留这份归档。\n';
const stock = normalizeSymbol('SH600000', 'stock');
const makeApp = () => startApp({ root, port: 0, marketMode: 'sandbox', autoSchedule: false, autoDailyReview: false });

if (command === 'try-lock') {
  try {
    const app = await makeApp();
    await app.close();
    process.stdout.write(JSON.stringify({ acquired: true }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ acquired: false, code: error.code }));
  }
} else {
  const app = await makeApp();
  try {
    if (command === 'seed') {
      app.store.db.exec('DELETE FROM watchlist');
      const watch = app.store.saveWatchItem({ ...stock, name: '浦发银行', positionStatus: 'holding',
        holdingShares: 300, costPrice: 10, positionOpenedAt: `${date}T02:00:00.000Z` });
      app.store.writeConfigFile({ ...app.store.settings(), strategyMode: 'swing', marketMode: 'hybrid',
        scanIntervalSeconds: 17, holidays: '2027-01-06，2027-01-08;bad date',
        buyThreshold: 66, strongBuyThreshold: 84, sellThreshold: 33, strongSellThreshold: 18,
        tradingCosts: { commissionRate: '0.000001', minCommission: '0', slippageRate: 0.002 },
        smtp: { enabled: true, host: 'example.invalid', user: 'fixture@example.invalid', pass: 'fixture-smtp-secret', to: 'recipient@example.invalid' },
        push: { bark: { enabled: true, deviceKey: 'fixture-bark-secret' } },
        llm: { enabled: true, apiKey: 'fixture-ai-secret' }, reservedFeature: { unknownSecret: 'fixture-future-secret' }
      });
      const dir = join(root, 'reviews', date, 'runs', version);
      await mkdir(dir, { recursive: true });
      await writeFile(join(root, 'reviews', date, 'report.json'), JSON.stringify({ version }));
      await writeFile(join(dir, 'review.md'), body);
      await writeFile(join(dir, 'meta.json'), JSON.stringify({ status: 'done', reviewDate: date, title: '隔离验收复盘' }));
      await writeFile(join(dir, 'snapshot.json'), JSON.stringify({ reviewDate: date, savedAt: day }));
      const signal = app.store.recordSignal({ targetKey: stock.secid, targetName: '浦发银行', targetKind: 'stock',
        capturedAt: day, price: 10, pctChange: 0, score: 60, action: 'hold', actionLabel: '观望 / 持有', confidence: 70,
        dimensions: [], reasons: [], risks: [], levels: { quoteDate: date } }, { forceHistory: true });
      app.store.updateSignalEmail(signal.id, { emailed: true, emailStatus: '隔离验收', deliveredChannels: ['smtp'], deliveredAt: Date.parse(day) });
      const cases = [];
      for (const patch of [{}, { commissionRate: 1e-7, minCommission: 5 }, { commissionRate: false, minCommission: '0x10' },
        { commissionRate: '0.001', minCommission: ' ', slippageRate: 0 }]) {
        const saved = app.store.settings();
        const input = { ...saved, tradingCosts: { ...saved.tradingCosts, ...patch } };
        app.store.writeConfigFile(input);
        const resolved = app.store.settings();
        cases.push({ input, key: decisionSettingsKey(resolved), costs: resolved.tradingCosts });
        app.store.writeConfigFile(saved);
      }
      const apiStatuses = await testNodeAuth(app);
      process.stdout.write(JSON.stringify({ watch, signalId: signal.id, key: decisionSettingsKey(app.store.settings()), cases, apiStatuses, date }));
    } else if (command === 'inspect') {
      const session = await login(app);
      const review = await fetch(`${app.origin}/api/review/daily?date=${date}`, { headers: { Authorization: `Bearer ${session}` } });
      assert.equal(review.status, 200);
      const report = (await review.json()).review;
      const watch = app.store.findWatchBySecid(stock.secid);
      const receipts = app.store.db.prepare('SELECT channel, signalId FROM signal_deliveries ORDER BY deliveredAt').all();
      process.stdout.write(JSON.stringify({ watch, review: { version: report?.reportVersion, body: report?.markdown },
        key: decisionSettingsKey(app.store.settings()), receipts }));
    }
  } finally { await app.close(); }
}

function token(app) { return new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session'); }
function post(app, path, body, extra = {}) {
  return fetch(`${app.origin}${path}`, { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json', ...extra }, body });
}

async function login(app) {
  const response = await post(app, '/api/session', JSON.stringify({ token: token(app) }));
  assert.equal(response.status, 200);
  return (await response.json()).session;
}

async function testNodeAuth(app) {
  const get = await fetch(`${app.origin}/api/state?health=1`);
  const origin = await post(app, '/api/session', JSON.stringify({ token: token(app) }), { Origin: 'http://127.0.0.1:1' });
  const type = await post(app, '/api/session', '{}', { 'Content-Type': 'text/plain' });
  const invalid = await post(app, '/api/session', '[]');
  const session = await login(app);
  const reused = await post(app, '/api/session', JSON.stringify({ token: token(app) }));
  const cron = await post(app, '/api/cron/preview', JSON.stringify({ expression: '10 15 * * 1-5', count: 2 }), { Authorization: `Bearer ${session}` });
  return Promise.all([get, origin, type, invalid, reused, cron].map(async res => ({ status: res.status, code: (await res.json()).code ?? null })));
}
