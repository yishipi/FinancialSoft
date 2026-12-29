import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { startApp } from '../src/main.js';
import { IntradayStore, retentionCutoff } from '../src/intradayStore.js';
import { normalizeSymbol } from '../src/input.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { expectedTradingDates } from '../src/tradingClock.js';

const stock = normalizeSymbol('600789');
const symbol = stock.tencentCode;
const today = '2027-12-18', expired = '2026-12-18', kept = '2026-12-19';
const at = date => Date.parse(date + 'T09:30:00+08:00');

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-retention-'));
  let app, headers, clock = at(today);
  const post = (path, body) => fetch(app.origin + path, { headers, method: 'POST', body: JSON.stringify(body) });
  const get = path => fetch(app.origin + path, { headers });
  const launch = async () => {
    await app?.close();
    app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true,
      collectorFactory: () => ({ now: () => clock, marketMode: 'simple',
        collectMarketOverview: async () => { throw new Error('offline fixture'); } }) });
    headers = { Origin: app.origin, 'Content-Type': 'application/json' };
    const res = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
    headers.Authorization = 'Bearer ' + (await res.json()).session;
    return app;
  };
  t.after(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  return { app: await launch(), launch, get, setDate(date) { clock = at(date); },
    file: join(root, 'finsoft-intraday.sqlite'),
    preview: async days => (await get('/api/intraday/retention-preview?days=' + days)).json(),
    save: (days, token) => post('/api/settings/save', { intradayMinuteRetentionDays: days, intradayRetentionPreviewToken: token }) };
}

function seedDay(db, date) {
  db.prepare("INSERT INTO minute_bars VALUES (?,?,571,10,10,10,10,1,1000,'test')").run(symbol, date);
  db.prepare("INSERT INTO minute_day_meta VALUES (?,?,'test','stock',1,1,0,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1,0,0,'{}')").run(symbol, date);
}

test('含当天的自然日窗口、闰日、跨年、休市和五表孤立记录，超期写回被拒绝', async t => {
  assert.equal(retentionCutoff(365, today), kept);
  assert.equal(retentionCutoff(30, '2028-03-29'), '2028-02-29');
  assert.equal(retentionCutoff(30, '2028-01-01'), '2027-12-03');
  const minutes = new IntradayStore();
  t.after(() => minutes.close());
  const { db } = minutes;
  seedDay(db, kept);
  seedDay(db,expired);
  for (const domain of ['simple','gateway']) {
    db.prepare("INSERT INTO intraday_open_reference VALUES ('sh600111','2026-01-08',?,10,1,2)").run(domain);
    db.prepare("INSERT INTO intraday_observed_names VALUES ('sh600112','2026-01-09',?,'简称')").run(domain);
  }
  db.exec("INSERT INTO intraday_replay_cache VALUES ('sh600113','2026-01-09','k','{}','old')");
  db.exec("INSERT INTO minute_bars VALUES ('sh600114','2026-01-09',571,10,10,10,10,1,1000,'test')");
  const impact = await minutes.previewPruneImpact(365,today,new Set([symbol]));
  assert.deepEqual(impact, { days:365, today, cutoff:kept, earliestDate:'2026-01-08', symbolCount:5,
    holdingSymbolCount:1, tradingDays:3, estimatedRows:8 });
  assert.equal(await minutes.pruneExpired(365,today), true);
  const timestamp = at(expired);
  const quote = { quoteObservedAt: timestamp, quoteDate: expired, name:'旧股票', price:10, prevClose:10 };
  minutes.observeOpen(symbol,'simple',quote,timestamp);
  minutes.observeName(stock,'simple',quote);
  assert.equal(minutes.saveDayBars(stock,expired,{},{}),false);
  assert.ok(minutes.cachedReplay(symbol,expired,'k',() => assert.fail()).skippedReason);
  for (const table of ['minute_bars','minute_day_meta','intraday_replay_cache','intraday_observed_names','intraday_open_reference'])
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table + ' WHERE tradeDate<?').get(kept).n,0);
  assert.deepEqual(minutes.dates(symbol),[kept]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM minute_bars').get().n,1);
});

test('首次升级与缩短期限先确认，旧凭证不生效，持仓与历史事件保留，休市停扫时重启补做', async t => {
  const { app, save, preview, get, launch, setDate } = await setup(t);
  const { store, intraday } = app;
  const item = store.saveWatchItem({ ...stock, name:'测试持仓', positionStatus:'holding', holdingShares:300,
    costPrice:10, enabled:true, positionOpenedAt:'2026-12-14T10:00:00+08:00' });
  const minutes = intraday.minutes;
  seedDay(minutes.db,expired);
  seedDay(minutes.db,'2027-12-01');
  minutes.observeEvent(item, { levels:{ quoteDate:expired,quoteObservedAt:at(expired) },price:10 },
    {status:'eligible',action:'t_sell',effectivePolicy:'core_t0'},'simple',at(expired));
  const key = decisionSettingsKey(store.settings());
  const state = await (await get('/api/state')).json();
  assert.equal(state.settings.intradayMinuteRetentionDays,365);
  assert.equal(state.intradayRetention.enabled,false);
  assert.equal(state.capabilities.intradayRetentionDays,true);
  assert.equal(state.intradayRetention.earliestDate,expired);
  assert.equal(state.intradayRetention.archivedDays,2);
  for (const days of [29,1096,31.1,null,false,'365']) assert.equal((await save(days)).status,400);
  for (const value of ['29','1096','30.1','30&days=31']) assert.equal((await get('/api/intraday/retention-preview?days='+value)).status,400);
  assert.equal((await save(365)).status,409);
  const first = await preview(365);
  assert.equal(first.holdingSymbolCount,1);
  assert.equal(first.estimatedRows,2);
  minutes.db.exec("INSERT INTO intraday_observed_names VALUES ('sh600112','2026-01-09','gateway','测试')");
  assert.equal((await save(365,first.previewToken)).status,409);
  assert.equal((await save(365,(await preview(365)).previewToken)).status,200);
  await intraday.maintainRetention();
  const health = await (await get('/api/state?health=1')).json();
  assert.equal(health.intradayRetention.archivedDays,1);
  assert.equal(health.intradayRetention.cutoff,kept);
  const replay = await (await get('/api/intraday/replay?code=600789&date='+expired)).json();
  assert.match(replay.skippedReason,/仅保留观察/);
  assert.equal(replay.intraday_t0_events.length,1);
  const chart = await get('/api/intraday/chart?code=600789&date='+expired);
  assert.equal(chart.status,410);
  assert.equal((await chart.json()).code,'intraday_expired');
  assert.equal((await save(30)).status,409);
  assert.equal((await save(30,(await preview(31)).previewToken)).status,409);
  assert.equal((await save(30,(await preview(30)).previewToken)).status,200);
  await intraday.maintainRetention();
  assert.equal(key,decisionSettingsKey(store.settings()));
  assert.equal(store.findWatchBySecid(stock.secid).holdingShares,300);
  setDate('2028-01-01');
  const next = await launch();
  await next.intraday.maintainRetention();
  assert.equal(next.store.settings().intradayMinuteRetentionDays,30);
  assert.equal(next.intraday.minutes.coverage().archivedDays,0);
  assert.equal(next.intraday.minutes.events(symbol,expired).length,1);
  assert.equal((await save(1095)).status,200);
  assert.equal(next.intraday.minutes.coverage().archivedDays,0);
});

test('持写锁时快退并重试，停扫时跨日仍执行，主库无额外写入', async t => {
  const { app, file, setDate } = await setup(t);
  const { store, intraday } = app;
  const { db } = intraday.minutes;
  seedDay(db,expired);
  seedDay(db,kept);
  store.saveSettings({ intradayMinuteRetentionDays:365, intradayRetentionConfirmed:true });
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const count = () => db.prepare('SELECT COUNT(*) n FROM minute_bars').get().n;
  const lock = new DatabaseSync(file);
  try {
    lock.exec('BEGIN IMMEDIATE');
    const start = performance.now();
    await intraday.maintainRetention();
    assert.ok(performance.now() - start < 1000);
    assert.match(intraday.retentionStatus(store.settings()).error,/重试/);
    assert.equal(count(),2);
    assert.equal(changes(),before);
  } finally { lock.close(); }
  await intraday.maintainRetention();
  assert.equal(count(),1);
  assert.equal(intraday.retentionStatus(store.settings()).error,'');
  setDate('2027-12-19');
  await intraday.maintainRetention();
  assert.equal(count(),0);
  assert.equal(changes(),before);
});

test('按比例压测分钟库，批间可处理健康请求与手动扫盘', async t => {
  const { app, file, get } = await setup(t);
  const { store, intraday } = app;
  const { db } = intraday.minutes;
  const days = expectedTradingDates('2026-01-01','2026-12-01').slice(0,60);
  const symbols = 12;
  const insert = db.prepare(`WITH RECURSIVE slots(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM slots WHERE n<240)
    INSERT INTO minute_bars SELECT ?,?,n+570,10,10,10,10,1,1000,'test' FROM slots`);
  db.exec('BEGIN');
  for (let i=0;i<symbols;i++) for (const d of days) insert.run('sh'+(600000+i),d);
  db.exec('COMMIT');
  const count = () => db.prepare('SELECT COUNT(*) n FROM minute_bars').get().n;
  const rows = count();
  assert.equal(rows,172800);
  // 不发起实网请求，使用真实扫描器处理已收盘的上证样本。
  const index = normalizeSymbol('sh000001');
  const shKline = expectedTradingDates('2027-08-01','2027-12-17').map(date =>
    ({date, open:3000, high:3010, low:2990, close:3000, volume:10000}));
  const date = shKline.at(-1).date;
  store.db.exec('UPDATE watchlist SET enabled=0');
  store.publishMarketHistory(index,{kind:'index',raw:shKline,adjusted:shKline,priceRevision:1,revisionDates:[],
    proofCalendar:intraday.context(index).calendar,finalizedDate:date,finalizedVendors:['tencent','sina'],sources:['tencent','tencent']});
  app.scanner.collector.collectMarketOverview = async () => ({
    capturedAt:new Date(at(today)).toISOString(),marketDate:date,marketDateSource:'live_quote',
    shKline,marketHistoryRevision:1,marketHistoryLastDate:date,
    indices:[{...shKline.at(-1),secid:index.secid,code:index.code,price:3000,pctChange:0,
      quoteDate:date,quoteObservedAt:Date.parse(date+'T15:00:00+08:00')}]
  });
  const writes = () => store.db.prepare('SELECT total_changes() n').get().n;
  const before = writes();
  assert.equal((await intraday.previewRetention(365)).estimatedRows,rows);
  store.saveSettings({ intradayRetentionConfirmed:true });
  assert.equal(writes(),before);
  const start = performance.now();
  let done = false, yields = 0, maxWal = 0, maxDb = 0;
  const cleanup = intraday.maintainRetention().finally(() => { done = true; });
  const monitor = async () => {
    while (!done) {
      maxDb = Math.max(maxDb,statSync(file).size);
      maxWal = Math.max(maxWal,statSync(file+'-wal').size);
      await yieldLoop();
      yields++;
    }
  };
  const sample = monitor();
  const response = await get('/api/state?health=1');
  const healthMs = Math.round(performance.now()-start);
  assert.equal(response.status,200);
  assert.equal((await response.json()).intradayRetention.running,true);
  assert.equal(writes(),before);
  const scanStart = performance.now();
  const scan = await app.scanner.scanNow();
  assert.ok(scan.market);
  assert.deepEqual(scan.errors,[]);
  const scanMs = Math.round(performance.now()-scanStart);
  const afterScan = writes();
  await Promise.all([cleanup,sample]);
  assert.equal(writes(),afterScan);
  assert.ok(yields>5);
  assert.equal(count(),0);
  t.diagnostic(JSON.stringify({rows,maxDb,maxWal,elapsedMs:Math.round(performance.now()-start),healthMs,scanMs,yields}));
});
