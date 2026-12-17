import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { evaluateIntradayT0Status } from '../src/scanner.js';
import { weightedTradeCost } from '../public/format.js';
import { publishTestHistory } from './fixtures/published-daily.mjs';

const day = '2026-12-18';
const at = (time, date = day) => Date.parse(`${date}T${time}:00+08:00`);

async function fixture(t, clock, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-ux-'));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false,
    collectorFactory: () => ({ now: clock, ...extra }) });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { headers, method: 'POST', body: JSON.stringify(body) });
  const session = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
  headers.Authorization = 'Bearer ' + (await session.json()).session;
  return { ...app, post, get: async path => (await fetch(app.origin + path, { headers })).json() };
}

test('T04–06 当日成交核对预填、精确均价、部分锁定、跨日与修正隔离', async t => {
  assert.equal(weightedTradeCost(10, 100, '10.001', 100), 10.001);
  assert.equal(weightedTradeCost(1.001, 1, '1.002', 1), 1.002);
  assert.equal(weightedTradeCost(10.0004, 2, '10.001', 1), 10.001);
  let now = at('10:30');
  const { store, post, get } = await fixture(t, () => now);
  const item = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '登记', positionStatus: 'holding',
    costPrice: 10, holdingShares: 100, positionOpenedAt: '2026-12-14T09:35:00+08:00' });
  const revision = publishTestHistory(store, item.tencentCode, '2026-12-17');
  const signal = store.recordSignal({ capturedAt: new Date(now).toISOString(), targetKey: item.secid, targetKind: item.kind,
    targetName: item.name, price: 12, action: 'hold', actionLabel: '持仓', score: 50, confidence: 70, dimensions: [], reasons: [], risks: [],
    levels: { watchId: item.id, decisionRevision: item.decisionRevision, quoteDate: day, quoteObservedAt: now,
      decisionSettingsKey: decisionSettingsKey(store.settings()), marketHistoryRevision: revision, marketHistoryLastDate: '2026-12-17' } });
  const form = { id: item.id, decisionRevision: item.decisionRevision, expectedTradeDate: day,
    operation: 'add', executionShares: 100, executionPrice: '12.000' };
  const trade = params => post('/api/watchlist/position', { ...form, ...params });
  const proof = { prefilledSignalId: signal.id, prefilledQuoteObservedAt: now };
  const health = await get('/api/state?health=1');
  assert.ok(health.capabilities.positionTrades && health.latestSignals[item.secid].quoteCurrent);
  for (const invalid of [{ prefilledSignalId: signal.id }, { holdingShares: 10 }, { operation: 'fix' }, { executionShares: 0 },
    { trimmedOnce: true }, { stopLossSale: false }, { executionPrice: '10.0001' }]) assert.equal((await trade(invalid)).status, 400);
  now = at('10:41');
  assert.equal((await trade(proof)).status, 409);
  now = at('10:31');
  assert.equal((await trade(proof)).status, 200);
  assert.equal((await trade(proof)).status, 409);
  const after = store.watchItem(item.id);
  assert.deepEqual([after.costPrice, after.holdingShares, after.lockedShares, after.lockedSharesDate], [11, 200, 100, day]);
  const reduce = { operation: 'reduce', decisionRevision: after.decisionRevision };
  assert.equal((await trade({ ...reduce, executionShares: 101 })).status, 400);
  assert.equal((await trade({ ...reduce, operation: 'close', executionShares: 200 })).status, 400);
  for (const [date, time] of [['2026-12-19', '10:00'], ['2026-12-21', '08:00'], ['2026-10-01', '11:00']]) {
    now = at(time, date);
    assert.equal((await trade({ ...reduce, expectedTradeDate: date })).status, 409);
  }
  now = at('15:30');
  assert.equal((await trade(reduce)).status, 200);
  const rest = store.watchItem(item.id);
  assert.deepEqual([rest.holdingShares, rest.costPrice, rest.lockedShares, rest.lastStopLossAt, rest.peakPrice], [100,11,100,null,after.peakPrice]);
  const close = { operation: 'close', decisionRevision: rest.decisionRevision };
  now = at('10:00','2026-12-21');
  assert.equal((await trade(close)).status, 409);
  close.expectedTradeDate = '2026-12-21';
  store.db.prepare('UPDATE watchlist SET pendingValuationRebaseDate=? WHERE id=?').run(day,item.id);
  assert.equal((await trade(close)).status, 409);
  store.db.prepare('UPDATE watchlist SET pendingValuationRebaseDate=NULL WHERE id=?').run(item.id);
  assert.equal((await trade(close)).status, 200);
  assert.equal(store.watchItem(item.id).lastSellAt, new Date(now).toISOString());
});

test('T07 日内观察校验半场、吊灯和主波段优先级', () => {
  const watchItem = { id: 'A', positionStatus: 'holding', enabled: 1, decisionRevision: 1 };
  const status = (time, stamp, action = 'hold', hint = 't_sell', extra = {}) => evaluateIntradayT0Status({
    watchItem, now: at(time), signal: { price: 10, action, levels: { quoteDate: day, quoteObservedAt: at(stamp),
      watchId: 'A', decisionRevision: 1, sellableShares: 50, ...extra }, shortTerm: { t0Hint: { action: hint } } } });
  assert.equal(status('10:30','10:29').action, 't_sell');
  for (const time of ['09:17','11:30','12:35','14:57','15:10']) assert.equal(status(time,time).available, false);
  assert.equal(status('13:00','11:29').available, false);
  assert.equal(status('13:01','13:01','sell').available, false);
  assert.equal(status('13:01','13:01','hold','t_sell',{ sellableShares: 0 }).available, false);
  assert.equal(status('13:01','13:01','hold','t_buy',{ chandelierStop:{stopEffectivePrice:11} }).available,false);
});

test('T04/T11 浏览器抽屉登记和跨组回车首错，草稿不丢失', { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' }, async t => {
  const { store, sandbox, issueLaunchUrl } = await fixture(t, () => at('10:00'));
  const item = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '登记测试', positionStatus: 'holding',
    costPrice: 10, holdingShares: 100, positionOpenedAt: '2026-12-14T10:00:00+08:00' });
  publishTestHistory(store, item.tencentCode, '2026-12-17');
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(issueLaunchUrl());
  await page.locator('nav [data-view=positions]').click();
  await page.locator('button.stock-name[data-detail-watch="' + item.id + '"]').click();
  await page.locator('[data-entry]').click();
  await page.locator('[name=executionPrice]').fill('12');
  await page.locator('[name=executionShares]').fill('100');
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({state:'hidden'});
  assert.equal(store.watchItem(item.id).costPrice, 11);
  await page.locator('nav [data-view=settings]').click();
  await page.locator('[name=scanIntervalSeconds]').fill('2');
  await page.locator('[data-settings-tab=messages]').click();
  const port = page.locator('[name="smtp.port"]');
  await port.fill('0');
  await port.press('Enter');
  await page.locator('[name=scanIntervalSeconds]:focus').waitFor();
  await page.locator('#btn-save-settings').click();
  assert.equal(await port.inputValue(), '0');
  assert.equal(await page.locator('[name=scanIntervalSeconds]').inputValue(), '2');
  assert.deepEqual(errors, []);
});
