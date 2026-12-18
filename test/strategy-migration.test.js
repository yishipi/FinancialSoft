import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { publishTestHistory, testSignalLevels } from './fixtures/published-daily.mjs';
import { normalizeSymbol } from '../src/input.js';
import { LEGACY_STRATEGY_LABELS, RETIRED_STRATEGY_IDS } from '../src/legacyStrategies.js';
import { startApp } from '../src/main.js';
import { MarketScanner } from '../src/scanner.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { currentWatchSignal } from '../public/views/shared.js';

const date = '2026-11-27';
const scanStart = Date.parse(`${date}T14:00:00+08:00`);
const bookFields = ['costPrice', 'holdingShares', 'peakPrice', 'positionOpenedAt', 'positionBasisAt'];
const book = item => bookFields.map(field => item[field]);

function seedWatch(store, code, strategy, positionStatus = 'holding') {
  const watch = store.saveWatchItem({ ...normalizeSymbol(code), name: `迁移验收 ${code}`, positionStatus,
    ...(positionStatus === 'holding' ? { holdingShares: 300, costPrice: 10, peakPrice: 12,
      positionOpenedAt: '2026-11-25T11:00:00+08:00' } : positionStatus === 'sold_watch' ? { lastSellPrice: 11 } : {}) });
  store.db.prepare('UPDATE watchlist SET preferredStrategy=?, positionBasisAt=? WHERE id=?').run(
    strategy, positionStatus === 'holding' ? '2026-11-26T10:00:00+08:00' : null, watch.id);
  return store.watchItem(watch.id);
}

function signalFor(store, item, now, action = 'sell') {
  return { targetKey: item.secid, targetName: item.name, targetKind: item.kind,
    capturedAt: new Date(now).toISOString(), price: 10, action, actionLabel: action === 'sell' ? '卖出' : '强卖',
    score: action === 'sell' ? 31 : 15, confidence: 82, dimensions: [], reasons: [], risks: [],
    levels: { ...testSignalLevels(store, item, now, date), activeStrategy: item.preferredStrategy === 'auto'
      ? store.settings().strategyMode : item.preferredStrategy } };
}

async function localApi(app) {
  const token = new URLSearchParams(new URL(app.launchUrl).hash.slice(1)).get('session');
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const response = await fetch(`${app.origin}/api/session`, { method: 'POST', headers, body: JSON.stringify({ token }) });
  assert.equal(response.status, 200);
  headers.Authorization = `Bearer ${(await response.json()).session}`;
  return async (path, input) => {
    const result = await fetch(app.origin + path, { headers, ...(input === undefined ? {} : {
      method: 'POST', body: JSON.stringify(input)
    }) });
    return { status: result.status, data: await result.json() };
  };
}

test('旧库六套策略按仓位迁移，持仓账本保真，确认与清仓入口按版本清除提示', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-strategy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'finsoft.sqlite');
  const seed = new FinancialStore(file);
  const users = [];
  try {
    for (const [i, id] of RETIRED_STRATEGY_IDS.entries()) {
      users.push(seedWatch(seed, String(600100 + i), id), seedWatch(seed, String(600200 + i), id, 'flat'));
    }
    users.push(seedWatch(seed, '600300', 'rsrs', 'sold_watch'));
    const oldSignal = seed.recordSignal(signalFor(seed, users[0], scanStart));
    assert.equal(oldSignal.levels.activeStrategy, users[0].preferredStrategy);
    seed.db.exec('ALTER TABLE watchlist DROP COLUMN legacyStrategyMigrated');
  } finally { seed.close(); }

  const app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
    collectorFactory: () => ({ now: () => scanStart, lookupSymbol: async () => ({ name: '核验简称', price: 10,
      quoteDate: date, quoteObservedAt: scanStart }) }) });
  try {
    const { store } = app;
    const call = await localApi(app);
    for (const previous of users) {
      const current = store.watchItem(previous.id);
      assert.equal(current.preferredStrategy, 'auto');
      assert.equal(current.decisionRevision, previous.decisionRevision + 1);
      assert.equal(current.legacyStrategyMigrated, previous.positionStatus === 'holding' ? previous.preferredStrategy : null);
      assert.deepEqual(book(current), book(previous));
    }
    const response = await call('/api/state');
    assert.equal(response.status, 200);
    const { strategies, recentSignals, latestSignals } = response.data;
    assert.deepEqual(strategies.global, ['balanced', 'short_term', 'asymmetric_reentry', 'swing']);
    assert.deepEqual(new Set(strategies.target), new Set(['auto', 'balanced', 'short_term', 'swing', 'atr_vol_trend', 'vp_mean_reversion', 'asymmetric_reentry', 'boll_top_bottom_v2']));
    for (const id of RETIRED_STRATEGY_IDS) assert.equal(strategies.labels[id], LEGACY_STRATEGY_LABELS[id]);
    const holding = users.filter(item => item.positionStatus === 'holding');
    const item = holding[0];
    assert.equal(recentSignals.find(signal => signal.targetKey === item.secid).levels.activeStrategy, item.preferredStrategy);
    assert.equal(latestSignals[item.secid].levels.activeStrategy, item.preferredStrategy);
    assert.equal(currentWatchSignal(store.watchItem(item.id), latestSignals[item.secid]), null);
    const save = (watch, patch) => call('/api/watchlist/save', { code: watch.code, id: watch.id,
      decisionRevision: store.watchItem(watch.id).decisionRevision, ...patch });
    const ack = (watch, revision) => call('/api/watchlist/ack-migration', { id: watch.id, decisionRevision: revision });
    const edited = await save(item, { note: '保留迁移提醒', targetBuyPrice: 9, preferredStrategy: 'auto' });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    assert.equal(edited.data.legacyStrategyMigrated, item.preferredStrategy);
    const stale = await ack(item, edited.data.decisionRevision - 1);
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'watch_revision_changed');
    const confirmed = await ack(item, edited.data.decisionRevision);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.data.decisionRevision, edited.data.decisionRevision);
    assert.equal(confirmed.data.legacyStrategyMigrated, null);
    assert.deepEqual(book(confirmed.data), book(item));

    const switched = await save(holding[1], { preferredStrategy: 'vp_mean_reversion' });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.legacyStrategyMigrated, null);
    const bound = await call('/api/watchlist/strategy', { id: holding[2].id, strategy: 'atr_vol_trend',
      decisionRevision: store.watchItem(holding[2].id).decisionRevision });
    assert.equal(bound.status, 200, JSON.stringify(bound.data));
    assert.equal(bound.data.legacyStrategyMigrated, null);
    assert.equal((await call('/api/watchlist/strategy', { id: item.id, strategy: item.preferredStrategy })).status, 400);
    assert.equal((await save(item, { preferredStrategy: item.preferredStrategy })).status, 400);

    const flat = await save(holding[3], { positionStatus: 'flat' });
    assert.equal(flat.status, 200);
    assert.equal(flat.data.legacyStrategyMigrated, null);
    const position = (watch, patch) => call('/api/watchlist/position', { id: watch.id,
      decisionRevision: store.watchItem(watch.id).decisionRevision, ...patch });
    const sold = await position(holding[4], { positionStatus: 'sold_watch', lastSellPrice: 11 });
    assert.equal(sold.status, 200);
    assert.equal(sold.data.legacyStrategyMigrated, null);
    for (const watch of holding.slice(3, 5)) {
      const reopened = await position(watch, { positionStatus: 'holding', costPrice: 8, holdingShares: 100 });
      assert.equal(reopened.status, 200);
      assert.equal(reopened.data.legacyStrategyMigrated, null);
    }
    assert.equal(store.watchItem(holding[5].id).legacyStrategyMigrated, holding[5].preferredStrategy);
  } finally { await app.close(); }
  const reopened = new FinancialStore(file);
  try {
    const unacknowledged = users.filter(item => item.positionStatus === 'holding').at(-1);
    assert.equal(reopened.watchItem(unacknowledged.id).decisionRevision, unacknowledged.decisionRevision + 1);
    assert.equal(reopened.watchItem(unacknowledged.id).legacyStrategyMigrated, unacknowledged.preferredStrategy);
  } finally { reopened.close(); }
});

test('旧策略提醒不会重发，首次核验重新计冷却且同方向的强信号可升级', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-strategy-alert-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'finsoft.sqlite');
  let now = scanStart;
  let item, old, oldPositionKey;
  const seed = new FinancialStore(file);
  try {
    seed.saveSettings({ push: { bark: { enabled: true, deviceKey: '本地冷却测试' } } });
    item = seedWatch(seed, '600301', 'mean_reversion');
    old = seed.recordSignal(signalFor(seed, item, now));
    seed.upsertLatestSnapshot({ ...old, id: 'old-latest-only', emailed: true, llmReview: { verdict: '旧策略复核' } });
    oldPositionKey = `${item.id}:holding:${item.positionOpenedAt}`;
    seed.saveAlertState({ targetKey: item.secid, channel: 'bark', positionKey: oldPositionKey,
      lastAction: 'sell', lastScore: 31, lastAlertAction: 'sell', lastAlertedAt: Date.now(), lastAlertSignalId: old.id });
  } finally { seed.close(); }

  const store = new FinancialStore(file);
  try {
    const settings = store.settings();
    const historyRevision = publishTestHistory(store, 'sh000001', '2026-11-26');
    const market = { targetKey: 'MARKET', price: 3300, action: 'hold', score: 50, levels: {
      quoteDate: date, quoteObservedAt: now, decisionSettingsKey: decisionSettingsKey(settings),
      marketHistoryLastDate: '2026-11-26', marketHistoryRevision: historyRevision
    } };
    store.saveMarketSnapshot({ capturedAt: new Date(now).toISOString(), sessionPhase: 'trading', score: 50,
      action: 'hold', summary: '已核验大盘', payload: { marketDate: date, signal: market } });
    const sent = [];
    const scanner = new MarketScanner(store, {}, { now: () => now }, {
      async sendSignal(signal, _market, _reason, options) {
        sent.push(signal.action);
        return { sent: true, channels: options.channels };
      }
    });
    assert.equal(store.getAlertState(item.secid, 'bark', oldPositionKey), null);
    assert.equal(await scanner.maybeAlert(store.getLatestSnapshot(item.secid), market), false);
    assert.deepEqual(sent, []);
    const current = store.watchItem(item.id);
    now += 1000;
    const first = store.recordSignal(signalFor(store, current, now));
    assert.notEqual(first.id, 'old-latest-only');
    assert.equal(first.llmReview, null);
    assert.equal(first.emailed, false);
    assert.equal(first.levels.activeStrategy, 'balanced');
    assert.equal(await scanner.maybeAlert(first, market), true);
    now += 1000;
    const repeat = store.recordSignal(signalFor(store, current, now));
    assert.equal(await scanner.maybeAlert(repeat, market), false);
    now += 1000;
    const upgraded = store.recordSignal(signalFor(store, current, now, 'strong_sell'));
    assert.equal(await scanner.maybeAlert(upgraded, market), true);
    assert.deepEqual(sent, ['sell', 'strong_sell']);
    assert.equal(store.getSignal(old.id).levels.activeStrategy, 'mean_reversion');
  } finally { store.close(); }
});

test('冷却清理失败回滚整批迁移，故障移除后重启只迁移一次', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-strategy-rollback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'finsoft.sqlite');
  const seed = new FinancialStore(file);
  let watched;
  try {
    watched = [seedWatch(seed, '600301', 'mean_reversion'), seedWatch(seed, '600302', 'adaptive_short', 'flat')];
    for (const item of watched) {
      seed.saveAlertState({ targetKey: item.secid, channel: 'bark', lastAction: 'sell', lastScore: 31,
        lastAlertAction: 'sell', lastAlertedAt: Date.now() });
    }
    seed.db.exec(`CREATE TRIGGER fixture_failed_migration BEFORE DELETE ON alert_state
      WHEN OLD.targetKey='1.600302' BEGIN SELECT RAISE(ABORT, 'fixture cooldown delete failed'); END`);
  } finally { seed.close(); }
  assert.throws(() => new FinancialStore(file), /fixture cooldown delete failed/);
  const raw = new DatabaseSync(file);
  try {
    for (const item of watched) {
      const row = raw.prepare('SELECT preferredStrategy, legacyStrategyMigrated, decisionRevision FROM watchlist WHERE id=?').get(item.id);
      assert.equal(row.preferredStrategy, item.preferredStrategy);
      assert.equal(row.legacyStrategyMigrated, null);
      assert.equal(row.decisionRevision, item.decisionRevision);
      assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM alert_state WHERE targetKey=?').get(item.secid).count, 1);
    }
    raw.exec('DROP TRIGGER fixture_failed_migration');
  } finally { raw.close(); }
  for (let startup = 0; startup < 2; startup++) {
    const store = new FinancialStore(file);
    try {
      for (const item of watched) {
        assert.equal(store.watchItem(item.id).preferredStrategy, 'auto');
        assert.equal(store.watchItem(item.id).decisionRevision, item.decisionRevision + 1);
        assert.equal(store.getAlertState(item.secid, 'bark'), null);
      }
    } finally { store.close(); }
  }
});

test('Chrome 在看板和持仓提供策略迁移确认，流水保留原策略名称', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-strategy-ui-'));
  let app, browser;
  try {
    const seed = new FinancialStore(join(root, 'finsoft.sqlite'));
    let item;
    try {
      item = seedWatch(seed, '600301', 'rsrs');
      seed.recordSignal(signalFor(seed, item, scanStart));
    } finally { seed.close(); }
    app = await startApp({ root, port: 0, autoSchedule: false, marketMode: 'sandbox',
      collectorFactory: () => ({ now: () => scanStart }) });
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage();
    await page.goto(app.launchUrl);
    await page.locator('nav [data-view=positions]').click();
    await page.getByText(/原策略 RSRS.*已下线/).waitFor();
    await page.getByRole('button', { name: '去回测改绑' }).click();
    assert.equal(await page.locator('#bt-form [name=code]').inputValue(), 'SH600301');
    await page.locator('nav [data-view=positions]').click();
    await page.getByText(/原策略 RSRS.*已下线/).waitFor();
    const confirmed = page.waitForResponse('**/api/watchlist/ack-migration');
    await page.getByRole('button', { name: '确认使用当前策略' }).click();
    assert.equal((await confirmed).status(), 200);
    await page.getByRole('button', { name: '确认使用当前策略' }).waitFor({ state: 'detached' });
    assert.equal(app.store.watchItem(item.id).legacyStrategyMigrated, null);
    await page.locator('nav [data-view=backtest]').click();
    await page.locator('[data-subview=signals]').click();
    await page.getByText(LEGACY_STRATEGY_LABELS.rsrs, { exact: true }).waitFor();
  } finally {
    try { await browser?.close(); } finally {
      try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});
