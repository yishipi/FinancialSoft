import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateIntradayT0Status as evaluate, intradayEvidence } from '../src/intradayT0.js';
import { calcRBreaker } from '../src/shortTermMath.js';
import { normalizeSymbol } from '../src/input.js';

const day = '2026-12-18';
const at = time => Date.parse(day + 'T' + time + ':00+08:00');
const stock = normalizeSymbol('600789');
const holding = { ...stock, name: '测试持仓', enabled: true, positionStatus: 'holding', costPrice: 10, holdingShares: 300,
  positionOpenedAt: '2026-12-14T10:00:00+08:00' };
const prev = { date: '2026-12-17', high: 10.2, low: 9.8, close: 10 };
function sample(buy = true, options = {}) {
  const now = at(options.time || '10:00');
  const watchItem = { ...holding, id: 'a', decisionRevision: 1, ...options.item };
  const quote = { quoteDate: day, quoteObservedAt: now, open: 10, prevClose: 10,
    ...(buy ? { price: 9.9, high: 10.1, low: 9.55 } : { price: 10.1, high: 10.45, low: 9.9 }), ...options.quote };
  const bar = options.bar || prev;
  const signal = { price: quote.price, action: options.wave || 'hold', targetKey: watchItem.secid,
    levels: { watchId: watchItem.id, decisionRevision: 1, quoteDate: day, quoteObservedAt: now, sellableShares: 100 },
    shortTerm: { regime: { state: 'range' },
      t0Hint: { action: buy ? 't_buy' : 't_sell', triggerSource: options.overnight ? 'overnight' : 'r_breaker', label: buy ? '低吸' : '高抛' },
      algorithms: { rBreaker: calcRBreaker(bar, quote.price, quote.high, quote.low),
        overnight: { signal: buy ? 'weak_to_strong' : 'gap_fade_risk', rIntraday: 0 } } } };
  signal.levels.intradayEvidence = intradayEvidence(watchItem, { dailyKline: Array(25).fill(bar), quote }, signal);
  const marketSignal = { levels: { marketRegimeBars: 25 }, shortTerm: { regime: { state: 'range' } } };
  return { signal, watchItem, marketSignal, settings: { intradayT0DefaultPolicy: options.policy || 'core_t0' }, now };
}

test('A 旧信号强制重扫，模型样本正向证明，大盘变化即时撤销低吸', () => {
  for (const policy of ['conservative','core_t0']) {
    const x = sample(true, { policy });
    const ev = x.signal.levels.intradayEvidence;
    assert.equal(evaluate(x).action, 't_buy');
    x.marketSignal.shortTerm.regime.state = 'downtrend';
    assert.equal(evaluate(x).reasonCode, 'market_downtrend');
    x.marketSignal.shortTerm.regime.state = 'trend_up';
    x.marketSignal.levels.marketRegimeBars = 24;
    assert.equal(evaluate(x).reasonCode, 'market_insufficient');
    delete x.marketSignal.levels.marketRegimeBars;
    assert.equal(evaluate(x).reasonCode, 'market_missing');
    x.marketSignal = sample().marketSignal;
    ev.targetHmmSufficient = false;
    assert.equal(evaluate(x).reasonCode, 'target_insufficient');
    ev.targetHmmSufficient = true;
    ev.targetHmmState = 'unknown';
    assert.equal(evaluate(x).reasonCode, 'target_unknown');
    delete x.signal.levels.intradayEvidence;
    assert.equal(evaluate(x).reasonCode, 'evidence_missing');
    x.signal.shortTerm = null;
    x.signal.levels.dataPausedReason = '日线暂停';
    assert.equal(evaluate(x).reason, '日线暂停');
    delete x.signal.levels.dataPausedReason;
    Object.assign(x.signal, { action: 'sell' });
    x.signal.levels.decisionBasis = 'chandelier_exit';
    assert.equal(evaluate(x).reasonCode, 'main_defense_triggered');
    x.settings.intradayT0DefaultPolicy = 'off';
    assert.equal(evaluate(x).status, 'off');
  }
});

test('A 双触、单触中轴、风险优先级和冲突均不重写原始候选', () => {
  for (const buy of [true,false]) {
    for (const overnight of [true,false]) {
      const x = sample(buy, { overnight, quote: { high: 10.45, low: 9.55, price: buy ? 10.3 : 9.9 } });
      const before = structuredClone(x.signal);
      assert.equal(evaluate(x).reasonCode, 'whipsaw_dual_touch_guard');
      assert.equal(evaluate(x).action, 'wait');
      assert.deepEqual(x.signal, before);
    }
    const cross = sample(buy, { wave: buy ? 'strong_sell' : 'buy' });
    assert.equal(evaluate(cross).riskConflict, true);
    assert.equal(evaluate(cross).pushEligible, false);
    assert.equal(evaluate(cross).displayEligible, true);
    cross.settings.intradayT0DefaultPolicy = 'conservative';
    assert.equal(evaluate(cross).action, 'wait');
    assert.equal(evaluate(sample(buy, { quote: { price: buy ? 10.1 : 9.9 } })).reasonCode, 'rbreaker_pivot_guard');
    for (const status of ['triggered','locked','paused','needs_review']) {
      const x = sample(buy);
      x.signal.levels.effectiveDefense = { close: { status } };
      assert.equal(evaluate(x).status, 'paused');
    }
    const x = sample(buy);
    x.signal.levels.sellableShares = 0;
    assert.equal(evaluate(x).reasonCode, 'no_inventory');
  }
  const x = sample();
  x.signal.levels.effectiveDefense = { immediate: { status: 'intraday_breached' } };
  assert.equal(evaluate(x).reasonCode, 'chandelier_breached');
});

test('A 复权振幅、较窄限价、隔夜复算及半场边界', () => {
  const overnight = (quote, time, bar) => evaluate(sample(true, { quote, time, overnight: true, bar }));
  assert.equal(overnight({ limitDown: 9, price: 9.18, low: 9.1, prevClose: 9.5 }).reasonCode, 'deep_drop');
  assert.equal(overnight({ limitDown: 9, price: 9.19, low: 9.1, prevClose: 9.5 }).action, 't_buy');
  assert.equal(overnight({ price: 10.30, high: 10.35 }, '13:29').action, 't_buy');
  assert.equal(overnight({ price: 10.31, high: 10.35 }).action, 'wait');
  assert.equal(overnight({ open: 9.47, low: 9.4 }).reasonCode, 'overnight_guard');
  assert.equal(overnight({}, '13:30').reasonCode, 'overnight_guard');
  assert.equal(overnight({}, '14:57').reasonCode, 'session');
  for (const [high, low, pass] of [[10.09,9.91,true],[10.08,9.91,false],[10,10,false]]) {
    const x = overnight({}, '10:15', { ...prev, high, low });
    assert.equal(x.pushEligible, pass);
  }
  const etf = sample(true, { item: normalizeSymbol('510300'), bar: { ...prev, high: 10.04, low: 9.96 } });
  assert.equal(evaluate(etf).reasonCode, 'min_amplitude_guard');
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { decisionSettingsKey } from '../src/signalActions.js';

async function setup(t, now = () => at('10:00')) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-core-'));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true, collectorFactory: () => ({ now }) });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { headers, method: 'POST', body: JSON.stringify(body) });
  const res = await post('/api/session', { token: new URL(app.launchUrl).hash.split('=')[1] });
  headers.Authorization = 'Bearer ' + (await res.json()).session;
  return { ...app, post, get: async path => (await fetch(app.origin + path, { headers })).json(),
    item: app.store.saveWatchItem(holding) };
}

test('B 同一连续命中只扣一次，预算耗尽仍允许失败渠道补发一次', async t => {
  let now = at('10:00');
  const { store, scanner, item } = await setup(t, () => now);
  store.saveSettings({ alertOnIntradayT0: true, alertOnWatchlistSignal: true, intradayT0DefaultPolicy: 'core_t0',
    push: { bark: { enabled: true }, pushplus: { enabled: true } } });
  const x = sample();
  x.watchItem = item;
  Object.assign(x.signal.levels, { watchId: item.id, decisionRevision: item.decisionRevision });
  scanner.currentIntraday = () => evaluate(x);
  const requests = [];
  scanner.notifier.sendSignal = async (signal, market, note, { channels, intraday }) => {
    requests.push(channels);
    assert.ok(intraday.alignedWithWave);
    return { channels: requests.length === 1 ? ['bark'] : [] };
  };
  const send = wave => {
    x.now = x.signal.levels.quoteObservedAt = now;
    return scanner.notifyIntraday(x.signal, { wave });
  };
  x.signal.action = 'sell';
  assert.equal(await send(), false);
  x.signal.action = 'buy';
  const quiet = { delivered: [], failed: [], deferred: [] };
  for (const k of ['delivered','failed','deferred']) assert.equal(await send({ ...quiet, [k]: ['bark'] }), false);
  assert.equal(requests.length, 0);
  assert.equal(await send(quiet), true);
  now = at('10:04');
  assert.equal(await send(), false);
  now = at('10:05');
  await send();
  now = at('10:11');
  await send();
  assert.deepEqual(requests, [['bark','pushplus'],['pushplus']]);
  x.signal.shortTerm.t0Hint.action = 'wait';
  await send();
  now = at('11:01');
  x.signal.shortTerm.t0Hint.action = 't_buy';
  await send();
  assert.equal(requests.length, 2);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM alert_state').get().n, 0);
});

test('B 波段渠道与 SMTP 不夹带日内提醒，独立通知正文相同', async t => {
  const { scanner, store } = await setup(t);
  const { notifier } = scanner;
  const pushes = [], mails = [];
  store.saveSettings({ smtp: { enabled: true }, push: { bark: { enabled: true } } });
  notifier.mailService.buildTransport = () => ({ sendMail: async msg => mails.push(msg) });
  notifier.sendPushChannel = async (channel, cfg, title, body) => { pushes.push({ title, body }); return { channel, ok: true }; };
  const x = sample(false, { wave: 'sell' });
  const intraday = evaluate(x);
  const signal = { ...x.signal, intradayT0: intraday, capturedAt: new Date(x.now).toISOString(), score: 25,
    actionLabel: '减仓', targetName: '测试股', dimensions: [], reasons: ['观察（冲高回落做T卖点）'] };
  await notifier.sendSignal(signal, null, '手动推送');
  assert.equal(mails.length, 1);
  assert.doesNotMatch(mails[0].html + pushes[0].body, /做\s*T/);
  await notifier.sendSignal(signal, null, '', { intraday });
  assert.match(mails[1].subject, /底仓做T·高抛.*与主策略同向/);
  assert.match(mails[1].text, /T\+1/);
  assert.equal(mails[1].text, pushes[1].body);
  await notifier.sendSignal(signal, null, '', { intraday: { ...intraday, canSellSameDay: true } });
  assert.match(mails[2].text, /当日买入可当日卖出/);
});

import { estimateLeg, IntradayLegs } from '../src/intradayLegs.js';
import { resolveTradingCosts } from '../src/tradingCosts.js';

test('C 双向现金流、最低佣金、合法 tick 和独立可达性', () => {
  const leg = { legAction: 't_sell', mode: 'executed', refPrice: 10, shares: 100,
    feeSnapshot: { ...resolveTradingCosts(), stampDutyRate: 0.0005 } };
  const calc = (p, limitDown = 9, limitUp = 11, kind = 'stock') => estimateLeg(leg, kind, p, { limitDown, limitUp });
  for (const [action, even, lose, target, miss] of [['t_sell',9.88,9.89,9.80,9.81],['t_buy',10.12,10.11,10.20,10.19]]) {
    leg.legAction = action;
    assert.equal(calc(even).breakevenBackPrice, even);
    assert.equal(calc(even).targetBackPrice, target);
    assert.ok(calc(even).netSpreadPct >= 0 && calc(lose).netSpreadPct < 0);
    assert.equal(calc(target).inTargetZone, true);
    assert.equal(calc(miss).inTargetZone, false);
    assert.ok(calc(target).netSpreadPct >= 0.8 && calc(miss).netSpreadPct < 0.8);
    leg.mode = 'simulation';
    assert.ok(calc(even).netSpreadPct < 0);
    leg.mode = 'executed';
  }
  assert.equal(calc(10,9,10.1).inTargetZone, null);
  leg.legAction = 't_sell';
  assert.ok(calc(9.97).netSpreadPct < 0);
  const partial = calc(9.88,9.85);
  assert.equal(partial.breakevenReachable, true);
  assert.equal(partial.breakevenBackPrice, 9.88);
  assert.equal(partial.targetReachable, false);
  assert.equal(partial.inTargetZone, null);
  leg.shares = null;
  for (const k of ['netSpreadPct','targetBackPrice','breakevenBackPrice','inTargetZone']) assert.equal(calc(9.8)[k], null);
  leg.shares = 50000;
  assert.ok(calc(9.97).netSpreadPct > 0);
  leg.refPrice = 1.001;
  leg.feeSnapshot = { commissionRate: 0, slippageRate: 0, minCommission: 0, stampDutyRate: 0 };
  assert.equal(calc(1,0.9,1.1,'etf').targetBackPrice, 0.992);
  assert.equal(calc(1,0.9,1.1,'etf').breakevenBackPrice, 1.001);
});

const policyPath = '/api/intraday-t0/policy';
const legPath = '/api/intraday-t0/leg';
const inputFor = item => ({ watchId: item.id, decisionRevision: item.decisionRevision, expectedLegId: null,
  expectedTradeDate: day, refPrice: 10, shares: 100, mode: 'executed', legAction: 't_sell' });

test('C 持仓单键补丁双窗口保护、设置校验、指纹隔离与删除失败回滚', async t => {
  const { store, item, post, get } = await setup(t);
  const key = decisionSettingsKey(store.settings());
  const policy = { watchId: item.id, decisionRevision: item.decisionRevision, expectedPolicy: null, policy: 'core_t0' };
  assert.equal((await post(policyPath, { ...policy, expectedPolicy: undefined })).status, 400);
  assert.equal((await post(policyPath, policy)).status, 200);
  assert.equal((await post(policyPath, policy)).status, 409);
  for (const input of [{intradayT0DefaultPolicy:'bad'}, {intradayT0Targets:{}}, {intradayT0AlertBudget:{maxBuyAlertsPerDay:4}},
    {intradayT0AlertBudget:{sameDirectionCooldownMinutes:59}}]) assert.equal((await post('/api/settings/save',input)).status,400);
  assert.equal((await post('/api/settings/save',{intradayT0DefaultPolicy:'off',intradayT0AlertBudget:{maxBuyAlertsPerDay:0}})).status,200);
  const full = await get('/api/state');
  assert.equal(full.intradayT0PolicySummary.overridden,1);
  assert.equal(full.settings.intradayT0AlertBudget.maxBuyAlertsPerDay,0);
  assert.equal(decisionSettingsKey(store.settings()),key);
  assert.equal(store.watchItem(item.id).decisionRevision,item.decisionRevision);
  const write = store.writeConfigFile;
  store.writeConfigFile = () => { throw new Error('只读配置'); };
  try { assert.throws(() => store.deleteWatchItem(item.id,item.decisionRevision), /只读配置/); }
  finally { store.writeConfigFile = write; }
  assert.equal(store.watchItem(item.id).id,item.id);
  store.deleteWatchItem(item.id,item.decisionRevision);
  assert.equal(store.settings().intradayT0Targets[item.secid],undefined);
});

test('C 午休登记、旧窗口覆盖/清除、版本变更、当日清理与账本隔离', async t => {
  let now = at('12:05');
  const { store, item, scanner, post, get } = await setup(t, () => now);
  const state = async () => (await get('/api/state?health=1')).watchlist.find(w => w.id === item.id);
  const input = inputFor(item);
  for (const extra of [{ expectedLegId:undefined }, { refPrice:10.005,mode:'simulation' }, { shares:0 }])
    assert.equal((await post(legPath,{ ...input,...extra })).status,400);
  const first = await (await post(legPath,{ ...input, refPrice:10.005 })).json();
  assert.ok(first.legId);
  assert.equal((await state()).intradayT0Leg.legId,first.legId);
  assert.equal((await post(legPath,input)).status,409);
  const replace = { ...input, expectedLegId:first.legId };
  const two = await Promise.all([post(legPath,replace),post(legPath,replace)]);
  assert.deepEqual(two.map(r=>r.status).sort(),[200,409]);
  const fresh = (await state()).intradayT0Leg;
  assert.equal((await post(legPath+'/clear',{ watchId:item.id,legId:first.legId })).status,409);
  assert.deepEqual(store.watchItem(item.id),item);
  const edited = store.updateWatchPosition(item.id,{ expectedRevision:item.decisionRevision, positionStatus:'holding', costPrice:10,holdingShares:400 });
  assert.equal((await state()).intradayT0Leg.status,'paused_revision');
  now = at('15:30');
  assert.equal((await post(legPath,{ ...inputFor(edited),expectedLegId:fresh.legId })).status,200);
  scanner.endModeSwitch(true);
  assert.equal((await state()).intradayT0Leg,null);
  assert.equal((await post(legPath,inputFor(edited))).status,200);
  now += 86400000;
  assert.equal((await state()).intradayT0Leg,null);
  assert.equal((await post(legPath,{ ...inputFor(edited),expectedTradeDate:'2026-12-19' })).status,409);
});

test('C 回接无需第二次算法触发，方向风险、持仓数量、失效均可撤销到区', () => {
  const x = sample(false, { quote: { price:10.25 } });
  const legs = new IntradayLegs();
  const item = x.watchItem;
  const scanner = { effectiveHolidays: () => [] };
  const input = { ...inputFor(item), legAction:'t_buy', shares:200 };
  legs.save(item,input,scanner,x.settings,x.now);
  const status = () => legs.status(x,day);
  x.signal.shortTerm.t0Hint.action = 'wait';
  assert.match(status().quantityWarning,/100\/200/);
  assert.equal(status().inTargetZone,null);
  x.signal.levels.sellableShares = 200;
  assert.equal(status().inTargetZone,true);
  x.signal.action = 'buy';
  assert.equal(status().inTargetZone,null);
  x.signal.action = 'hold';
  x.marketPause = '大盘暂停';
  assert.equal(status().netSpreadPct,null);
  x.marketPause = '';
  x.signal.levels.effectiveDefense = { status:'triggered' };
  assert.equal(status().inTargetZone,null);
  item.positionOpenedAt = day + 'T09:35:00+08:00';
  assert.equal(status(),null);
});

test('C Chrome 抽屉四档、草稿与手工跟踪、旧端兼容', { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' }, async t => {
  const { sandbox, issueLaunchUrl, store, item } = await setup(t);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(12000);
  await page.clock.install();
  const open = async () => {
    await page.goto('about:blank');
    await page.goto(issueLaunchUrl());
    await page.locator('nav [data-view=positions]').click();
    await page.locator('button.stock-name[data-detail-watch="' + item.id + '"]').click();
    await page.locator('[data-entry]').waitFor();
  };
  await open();
  const policy = page.locator('[data-t0-policy]');
  for (const value of ['conservative','core_t0','off','','core_t0']) {
    const saved = page.waitForResponse(r => r.url().endsWith(policyPath));
    await policy.selectOption(value);
    assert.equal((await saved).status(),200);
    await page.locator('[data-t0-panel]:enabled').waitFor();
    assert.equal(store.settings().intradayT0Targets[item.secid] ?? '',value);
  }
  await open();
  assert.equal(await policy.inputValue(),'core_t0');
  await page.locator('[data-t0-panel] summary').click();
  await page.locator('[data-t0-price]').fill('10.01');
  await page.locator('[data-t0-shares]').fill('120');
  const tick = page.waitForResponse(r => r.url().includes('/api/state?health=1'));
  await page.clock.fastForward(8100);
  await tick;
  assert.equal(await page.locator('[data-t0-price]').inputValue(),'10.01');
  assert.equal(await page.locator('[data-t0-shares]').inputValue(),'120');
  await page.locator('[data-t0-save]').click();
  await page.locator('[data-t0-clear]:visible').waitFor();
  assert.match(await page.locator('[data-t0-result]').innerText(), /120 股/);
  assert.equal(store.watchItem(item.id).costPrice,10);
  await page.setViewportSize({width:390,height:820});
  assert.ok(await page.locator('[data-t0-panel]').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.locator('[data-t0-clear]').click();
  await page.locator('[data-t0-clear]').waitFor({ state:'hidden' });
  await page.setViewportSize({width:1280,height:800});
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    delete json.capabilities.coreIntradayT0;
    await route.fulfill({ response, json });
  });
  await open();
  assert.equal(await policy.count(),0);
  await page.keyboard.press('Escape');
  await page.locator('nav [data-view=settings]').click();
  assert.equal(await page.locator('[name=intradayT0DefaultPolicy]').count(),0);
  const saving = page.waitForRequest(r => r.url().endsWith('/api/settings/save'));
  await page.locator('#btn-save-settings').click();
  assert.equal('intradayT0DefaultPolicy' in (await saving).postDataJSON(),false);
  await page.unrouteAll({ behavior: 'wait' });
  await page.close();
  assert.deepEqual(errors,[]);
});

import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import { expectedTradingDates } from '../src/tradingClock.js';

test('A–C 扫盘证据经 SQLite 读回，单刷大盘可让完整与轻量状态同时撤销低吸', async t => {
  const { store, scanner, get, post, item } = await setup(t);
  const market = normalizeSymbol('sh000001','index');
  const dates = expectedTradingDates('2025-01-01',prev.date).slice(-180);
  const bars = dates.map(date => ({ ...prev,date,open:10,volume:12000 }));
  for (const w of store.listWatchlist()) if (w.id !== item.id) store.deleteWatchItem(w.id,w.decisionRevision);
  for (const sym of [item,market]) store.publishMarketHistory(sym,finalizedTestHistory({ valid:true, kind:sym.kind,
    raw:bars,adjusted:bars,priceRevision:1,revisionDates:[],calendarRevisionDates:[],highRevisionDates:[] }));
  const now = at('10:00');
  const capturedAt = new Date(now).toISOString();
  const common = { capturedAt, marketHistoryRevision:1, marketHistoryLastDate:prev.date };
  const quote = { price:9.99,prevClose:10,high:10.1,low:9.55,open:10,quoteDate:day,quoteObservedAt:now,volume:500,pctChange:-0.1 };
  scanner.collector.collectMarketOverview = async () => ({ ...common, marketDate:day,marketDateSource:'live_quote',
    shKline:bars, indices:[{ ...market,...quote,price:10,pctChange:0 }] });
  scanner.collector.collectTargetBundle = async w => ({ ...common,watchItem:w, quote:{ ...quote,name:w.name },
    dailyKline:[...bars,{...quote,date:day,close:quote.price}], dailyKlineAligned:true,announcements:[] });
  store.saveSettings({intradayT0DefaultPolicy:'core_t0'});
  const scan = await scanner.scanNow({trigger:'manual', suppressPerSignalAlert:true});
  assert.deepEqual(scan.errors,[]);
  assert.equal(scan.market.levels.marketRegimeBars,bars.length);
  const before = (await get('/api/state')).latestSignals[item.secid];
  assert.equal(before.levels.intradayEvidence.prevBar.date,prev.date);
  assert.equal(before.intradayT0.action,'t_buy',JSON.stringify(before.intradayT0));
  assert.equal((await post(legPath,{ ...inputFor(item),refPrice:10.5 })).status,200);
  const live = await get('/api/state?health=1');
  assert.equal(live.watchlist[0].intradayT0Leg.inTargetZone,true);
  const snapshot = store.latestMarketSnapshot();
  snapshot.payload.signal.shortTerm.regime.state = 'downtrend';
  store.saveMarketSnapshot(snapshot);
  for (const path of ['/api/state','/api/state?health=1']) {
    const data = await get(path);
    const after = data.latestSignals[item.secid];
    assert.equal(after.intradayT0.reasonCode,'market_downtrend');
    assert.equal(data.watchlist[0].intradayT0Leg.inTargetZone,null);
    assert.equal(after.score,before.score);
    assert.equal(after.action,before.action);
  }
});

test('A 当日回转 ETF、普通底仓与卖出保护边界', () => {
  const x = sample(true,{ item:normalizeSymbol('518880') });
  x.signal.levels.sellableShares = 0;
  assert.equal(evaluate(x).canSellSameDay,true);
  assert.equal(evaluate(x).action,'t_buy');
  x.watchItem = { ...x.watchItem,...normalizeSymbol('510300') };
  assert.equal(evaluate(x).action,'wait');
  const y = sample(false, { quote:{ high:10.5,low:10.04,price:10.1 } });
  assert.equal(evaluate(y).reasonCode,'near_low');
  y.signal.levels.intradayEvidence.quote.low = 10;
  assert.equal(evaluate(y).action,'t_sell');
  y.signal.levels.intradayEvidence.quote.prevClose = null;
  assert.equal(evaluate(y).reasonCode,'quote_missing');
  assert.equal(evaluate(sample(false,{overnight:true,quote:{open:10.5}})).reasonCode,'overnight_guard');
});

test('B 全失败释放预算、零限额与退出重入，跨上海交易日重置', async t => {
  let now = at('10:00');
  const { store, scanner, item } = await setup(t, () => now);
  const x = sample(false);
  const settings = maxSellAlertsPerDay => store.saveSettings({ alertOnIntradayT0:true, alertOnWatchlistSignal:true,
    intradayT0AlertBudget:{maxSellAlertsPerDay}, push:{bark:{enabled:true}} });
  settings(0);
  let calls = 0;
  scanner.notifier.sendSignal = async () => ({ channels: ++calls === 1 ? [] : ['bark'] });
  scanner.currentIntraday = () => evaluate(x);
  const notify = async time => {
    now = x.now = x.signal.levels.quoteObservedAt = at(time);
    return scanner.notifyIntraday(x.signal);
  };
  assert.equal(await notify('10:00'),false);
  assert.equal(calls,0);
  settings(2);
  assert.equal(await notify('10:01'),false);
  assert.equal(await notify('10:04'),false);
  assert.equal(calls,1);
  assert.equal(await notify('10:06'),true);
  assert.equal(await notify('11:07'),false);
  x.signal.shortTerm.t0Hint.action = 'wait';
  await notify('11:08');
  x.signal.shortTerm.t0Hint.action = 't_sell';
  assert.equal(await notify('11:09'),true);
  assert.equal(calls,3);
  assert.equal(scanner.intradayEvents([item],{},now,[],{targetDataErrors:{}})[0].count,2);
  now = x.now = x.signal.levels.quoteObservedAt = Date.parse('2026-12-21T10:00:00+08:00');
  x.signal.levels.quoteDate = '2026-12-21';
  assert.equal(await scanner.notifyIntraday(x.signal),true);
});

test('OCR 回归：同向波段已送达后，同一次连续命中在后续扫盘不再补发重复做 T 通知', async t => {
  let now = at('10:00');
  const { store, scanner, item } = await setup(t, () => now);
  const market = normalizeSymbol('sh000001', 'index');
  const dates = expectedTradingDates('2025-01-01', prev.date).slice(-180);
  const bars = dates.map(date => ({ ...prev, date, open: 10, volume: 12000 }));
  for (const w of store.listWatchlist()) if (w.id !== item.id) store.deleteWatchItem(w.id, w.decisionRevision);
  for (const sym of [item, market]) store.publishMarketHistory(sym, finalizedTestHistory({ valid: true, kind: sym.kind,
    raw: bars, adjusted: bars, priceRevision: 1, revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] }));
  // 设目标卖价 10.05 让波段动作为 sell（非硬止损），同时当日冲高 10.45 回落至 10.10 触发 R-Breaker 高抛做 T
  const watched = store.saveWatchItem({ ...item, id: item.id, expectedRevision: item.decisionRevision, targetSellPrice: 10.05 });
  store.saveSettings({ alertOnIntradayT0: true, alertOnWatchlistSignal: true, intradayT0DefaultPolicy: 'core_t0',
    push: { bark: { enabled: true } } });
  let quoteHigh = 10.45;
  let quotePrice = 10.10;
  const makeQuote = () => ({ price: quotePrice, prevClose: 10, high: quoteHigh, low: 9.9, open: 10,
    quoteDate: day, quoteObservedAt: now, volume: 500, pctChange: +((quotePrice / 10 - 1) * 100).toFixed(2) });
  scanner.collector.collectMarketOverview = async () => ({ capturedAt: new Date(now).toISOString(),
    marketHistoryRevision: 1, marketHistoryLastDate: prev.date, marketDate: day, marketDateSource: 'live_quote',
    shKline: bars, indices: [{ ...market, ...makeQuote(), price: 10, high: 10.05, low: 9.95, pctChange: 0 }] });
  scanner.collector.collectTargetBundle = async w => {
    const q = makeQuote();
    return { capturedAt: new Date(now).toISOString(), marketHistoryRevision: 1, marketHistoryLastDate: prev.date,
      watchItem: w, quote: { ...q, name: w.name },
      dailyKline: [...bars, { ...q, date: day, close: q.price }], dailyKlineAligned: true, announcements: [] };
  };
  const deliveries = [];
  scanner.notifier.sendSignal = async (signal, _m, _n, { channels, intraday } = {}) => {
    deliveries.push({ kind: intraday ? 'intraday' : 'wave', action: intraday ? intraday.action : signal.action });
    return { sent: true, channels };
  };
  await scanner.scanNow({ trigger: 'manual', suppressPerSignalAlert: true });
  // 第 1 次正式扫盘：同向波段卖出送达，不发独立做 T，且标记当次连续命中已被波段覆盖
  now = at('10:01');
  await scanner.scanSingleTarget(watched.id);
  assert.deepEqual(deliveries, [{ kind: 'wave', action: 'sell' }]);
  // 30 秒后第 2 次扫盘（同一次连续命中）：波段去重不重发，做 T 也不应补发重复通知
  now += 30_000;
  await scanner.scanSingleTarget(watched.id);
  assert.deepEqual(deliveries, [{ kind: 'wave', action: 'sell' }]);
  // 退出连续命中（现价回到 10.25 > sEnter 10.20）再重新回落到 10.10 进入第 2 次连续命中：此时允许独立做 T 提醒（不扣首轮波段配额）
  now = at('10:03');
  quotePrice = 10.25;
  await scanner.scanSingleTarget(watched.id);
  now = at('10:04');
  quotePrice = 10.10;
  await scanner.scanSingleTarget(watched.id);
  assert.deepEqual(deliveries, [{ kind: 'wave', action: 'sell' }, { kind: 'intraday', action: 't_sell' }]);
});

test('OCR 回归：卖光可卖底仓仅剩锁仓份额时，已卖后盯买回可用但仍受跌破防线拦截', () => {
  const x = sample(true, { quote: { price: 9.75, high: 10.1, low: 9.55 } });
  const legs = new IntradayLegs();
  const scanner = { effectiveHolidays: () => [] };
  legs.save(x.watchItem, { ...inputFor(x.watchItem), legAction: 't_sell', refPrice: 10, shares: 100 }, scanner, x.settings, x.now);
  x.signal.levels.sellableShares = 0;
  x.signal.levels.effectiveDefense = { type: 'fixed_stop', price: 9.35, status: 'locked', requiresCloseConfirm: false };
  // 正常算法扫描（无 backAction）在锁仓时仍被拦截
  assert.equal(evaluate(x).available, false);
  // 已卖后盯买回（backAction = t_buy）在现价高于防线时放行并命中目标区（9.75 <= 9.80）
  const active = legs.status(x, day);
  assert.equal(active.status, 'active');
  assert.equal(active.inTargetZone, true);
  // 锁仓但现价已跌破真实硬止损防线（9.30 <= 9.35）仍须拦截
  x.signal.price = 9.30;
  x.signal.levels.intradayEvidence.quote.low = 9.25;
  const breachedStop = legs.status(x, day);
  assert.equal(breachedStop.status, 'paused');
  assert.equal(breachedStop.inTargetZone, null);
  assert.match(breachedStop.reason, /主防线/);
  // 锁仓且现价跌破吊灯保护线（9.75 <= 9.80）同样拦截
  x.signal.price = 9.75;
  x.signal.levels.effectiveDefense = { type: 'chandelier', price: 9.80, status: 'locked', requiresCloseConfirm: true };
  const breachedChandelier = legs.status(x, day);
  assert.equal(breachedChandelier.status, 'paused');
  assert.equal(breachedChandelier.inTargetZone, null);
  assert.match(breachedChandelier.reason, /保护线/);
});

test('OCR 回归：午休/盘后补记展示静态保本与目标价但保持到区和净差为空，关闭模式不输出试算', () => {
  const x = sample(true, { time: '12:05', quote: { price: 9.75, high: 10.1, low: 9.55 } });
  x.signal.levels.quoteObservedAt = at('11:29');
  const legs = new IntradayLegs();
  const scanner = { effectiveHolidays: () => [] };
  legs.save(x.watchItem, { ...inputFor(x.watchItem), legAction: 't_sell', refPrice: 10, shares: 100 }, scanner, x.settings, at('12:05'));
  const lunch = legs.status(x, day);
  assert.equal(lunch.status, 'paused');
  assert.equal(lunch.breakevenBackPrice, 9.88);
  assert.equal(lunch.targetBackPrice, 9.80);
  assert.equal(lunch.breakevenReachable, true);
  assert.equal(lunch.targetReachable, true);
  assert.equal(lunch.netSpreadPct, null);
  assert.equal(lunch.grossSpreadPct, null);
  assert.equal(lunch.inTargetZone, null);
  // 关闭做 T 模式不展示静态试算
  x.settings.intradayT0DefaultPolicy = 'off';
  const off = legs.status(x, day);
  assert.equal(off.breakevenBackPrice, null);
  assert.equal(off.targetBackPrice, null);
  // 行情日期过期时不输出静态试算
  x.settings.intradayT0DefaultPolicy = 'core_t0';
  x.signal.levels.quoteDate = '2026-12-17';
  const stale = legs.status(x, day);
  assert.equal(stale.breakevenBackPrice, null);
  assert.equal(stale.targetBackPrice, null);
});

test('OCR 回归：store.saveSettings 局部更新 intradayT0AlertBudget 保留同级字段并拒绝非法类型', async t => {
  const { store } = await setup(t);
  store.saveSettings({ intradayT0AlertBudget: { sameDirectionCooldownMinutes: 120, maxSellAlertsPerDay: 4, maxBuyAlertsPerDay: 2 } });
  const updated = store.saveSettings({ intradayT0AlertBudget: { maxSellAlertsPerDay: 3 } });
  assert.deepEqual(updated.intradayT0AlertBudget, {
    sameDirectionCooldownMinutes: 120,
    maxSellAlertsPerDay: 3,
    maxBuyAlertsPerDay: 2
  });
  assert.throws(() => store.saveSettings({ intradayT0AlertBudget: null }), /无效/);
  assert.throws(() => store.saveSettings({ intradayT0AlertBudget: [] }), /无效/);
});
