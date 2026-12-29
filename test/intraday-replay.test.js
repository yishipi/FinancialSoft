import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { FinancialStore } from '../src/store.js';
import { normalizeSymbol } from '../src/input.js';
import { SLOTS } from '../src/intradayResample.js';
import { IntradayArchive } from '../src/intradayArchive.js';
import { replayMinutes, summarizeReplay } from '../src/intradayReplay.js';
import { intradayReplayQuery, frozenReplaySummary } from '../src/intradayReplayService.js';
import { latestCompletedTradingDate } from '../src/tradingClock.js';
import { IntradayStore } from '../src/intradayStore.js';
import { intradayChart } from '../src/intradayChart.js';
import { IntradaySources } from '../src/market/intradaySources.js';

const date = '2026-12-17';
const at = time => Date.parse(date + 'T' + time + ':00+08:00');
const now = at('15:15');
const stock = normalizeSymbol('600789');
const code = stock.tencentCode;
const benchmark = normalizeSymbol('sh000001');
const history = [];
let cursor = date;
for (let i = 0; i < 32; i++) {
  cursor = latestCompletedTradingDate(Date.parse(cursor + 'T09:00+08:00'));
  history.unshift({ date: cursor, open: 10, high: 10.2, low: 9.8, close: 10, volume: 240000 });
}
const inputs = { tradeDate: date, symbol: stock, history, benchmark: history, shares: 100, policy: 'core_t0',
  feeSnapshot: { commissionRate: 0.00025, minCommission: 5, stampDutyRate: 0.0005, slippageRate: 0.001 },
  limits: { limitDown: 9, limitUp: 11 }, targetSpreadPct: 0.8 };
const candle = value => ({ open: value, high: value, low: value, close: value });
function series(changes = {}) {
  return SLOTS.map(minute => ({ tradeDate: date, minute, source:'eastmoney', ...candle(10),
    volumeLots: 1000, amount: null, ...changes[minute] }));
}
const high = { high:10.45, low:9.9, close:10.1 };
const sell = { 571:high, 572:candle(10.1) };
const buy = { 571:{ high:10.1, low:9.55, close:9.9 }, 572:candle(9.9) };
const win = { ...sell, 573:candle(9.8), 574:candle(9.8) };
const query = { code, date, shares:'100' };

test('OCR 已有事件库升级后延续首次命中，旧记录按上海分钟恢复', async t => {
  const root = await mkdtemp(join(tmpdir(),'finsoft-episode-'));
  const path = join(root,'intraday.sqlite');
  let db = new IntradayStore(path);
  t.after(async () => { db.close(); await rm(root,{recursive:true,force:true}); });
  const item = { ...stock,id:'test',positionOpenedAt:date,decisionRevision:1 };
  const status = {status:'eligible',action:'t_sell',effectivePolicy:'core_t0'};
  const signal = {price:10,levels:{quoteDate:date,quoteObservedAt:at('10:00') + 32000}};
  const event = db.observeEvent(item,signal,status,'sandbox',at('10:01'));
  db.markDelivery(event.id,false);
  db.db.exec('ALTER TABLE intraday_t0_events DROP COLUMN quoteObservedAt');
  db.close();
  db = new IntradayStore(path);
  const restored = db.observeEvent(item,signal,status,'sandbox',at('10:05'));
  assert.equal(restored.id,event.id);
  assert.equal(restored.quoteObservedAt,at('10:00'));
  assert.equal(restored.pushed,1);
});

test('因果回放 · 全日 240 个前缀的委托、成交、阻断与结算一致，未来分钟不改写此前决策', () => {
  const rows = series({ ...win, 645:high, 646:candle(10.1), 647:candle(10.4), 648:candle(11), 649:candle(10.3) });
  const config = { ...inputs, baseShares:200 };
  const all = replayMinutes(config, rows);
  assert.deepEqual(all.pairs.map(t => t.exitType),['target','reverse_stop']);
  assert.deepEqual(all.markers.map(m => m.minute),[572,574,646,649]);
  for (let i = 0; i < rows.length; i++) {
    const partial = replayMinutes(config, rows.slice(0, i + 1));
    for (const [key,stamp] of [['orders','signalMinute'],['markers','minute'],['blocked','minute'],['pairs','exitMinute']])
      assert.deepEqual(partial[key], all[key].filter(row => row[stamp] <= rows[i].minute), key + i);
  }
  const altered = rows.map(b => b.minute > 574 ? { ...b,...candle(11) } : b);
  assert.deepEqual(replayMinutes(config, altered, 574),replayMinutes(config,rows.slice(0,4)));
});

test('两侧现金流只扣两次滑点，双模型不足暂停低吸，费用不可达与同柱双触不下单', () => {
  const first = replayMinutes(inputs, series(win)).pairs[0];
  assert.equal(first.entryPrice, 10.1 * 0.999);
  assert.equal(first.exitPrice, 9.8 * 1.001);
  assert.ok(Math.abs(first.netYuan - (10.1 * 0.999 * 100 * 0.9995 - 10 - 9.8 * 1.001 * 100)) < 1e-8);
  assert.equal(first.win, true);
  const rows = series({ ...buy, 573:candle(10.2), 574:candle(10.2) });
  assert.equal(replayMinutes(inputs,rows).pairs[0].action, 't_buy');
  for (const key of ['benchmark','history'])
    assert.equal(replayMinutes({ ...inputs, [key]:history.slice(-24) },rows).orders.length,0);
  const lowHistory = history.map(b => ({ ...b, high:1.02, low:0.98, close:1, open:1 }));
  const expensive = replayMinutes({ ...inputs, history:lowHistory, limits:{limitUp:1.1,limitDown:0.9} },
    [{ ...rows[0], open:1, high:1.05, low:0.99, close:1.01 }]);
  assert.equal(expensive.skippedUnreachableCost,1);
  assert.equal(expensive.orders.length,0);
  assert.equal(replayMinutes(inputs,series({571:{ ...high, low:9.5 }})).orders.length,0);
  const gap = replayMinutes(inputs,series({ ...sell,572:candle(9.01),573:candle(9.01) }));
  assert.equal(gap.pairs[0].targetPrice,null);
  assert.equal(gap.pairs[0].exitType,'reverse_stop');
});

test('隔夜缩量信号只使用当前累计成交量和前五日均量，缺量不填默认值', () => {
  const first = { ...candle(10.3),low:10.1, close:10.2, amount:1020000 };
  const bars = series({571:first}).slice(0,1);
  const [order] = replayMinutes(inputs,bars).orders;
  assert.equal(order.triggerSource,'overnight');
  assert.equal(order.volumeRatio,1);
  assert.equal(order.vwap,10.2);
  assert.equal(order.vwapEstimated,false);
  assert.equal(replayMinutes({ ...inputs,history:history.slice(-4) },bars).orders.length,0);
  assert.equal(replayMinutes(inputs,[{ ...bars[0],volumeLots:1250 }]).orders.length,0);
});

test('配对库存 · 成交才扣昨仓，60 分钟冷却，T+0 ETF 复用，午休不得跨段撮合', () => {
  const rows = series({ ...win, 600:high, 634:high, 635:candle(10.1), 636:candle(9.8), 637:candle(9.8) });
  assert.equal(replayMinutes(inputs,rows).pairs.length,1);
  for (const config of [{ ...inputs,baseShares:200 },{ ...inputs,symbol:normalizeSymbol('518880') }])
    assert.deepEqual(replayMinutes(config,rows).pairs.map(t => t.signalMinute),[571,634]);
  const etf = { ...inputs,symbol:normalizeSymbol('518880'),shares:200,baseShares:100 };
  assert.equal(replayMinutes(etf,rows).orders.length,0);
  assert.equal(replayMinutes(etf,series({ ...buy,573:candle(10.2),574:candle(10.2) })).pairs.length,1);
  const locked = replayMinutes(inputs,series({ 571:high,572:candle(9) }));
  assert.equal(locked.remainingYesterdayShares,100);
  assert.equal(locked.entryBlocked,1);
  assert.equal(replayMinutes(inputs,series({690:high})).orders.length,0);
  assert.equal(replayMinutes(inputs,series({571:high,572:{ volumeLots:0.3 }})).markers.length,0);
});

test('OCR R2 午前封板不丢平仓意图，下午首槽重挂，旧错单缓存只读时不重算', t => {
  const rows = series({...sell,689:candle(11),690:candle(11)});
  const corrected = replayMinutes(inputs,rows);
  assert.deepEqual(corrected.blocked,[{minute:690,action:'t_buy',reason:'limit',leg:'exit'}]);
  assert.equal(replayMinutes(inputs,rows,781).markers.length,1);
  const [pair] = corrected.pairs;
  assert.deepEqual([pair.exitType,pair.exitSignalMinute,pair.exitMinute],['reverse_stop',781,782]);
  const delayed = replayMinutes(inputs,series({...sell,573:candle(10.1),689:candle(11)}),900,{delaySlots:2});
  assert.equal(delayed.pairs[0].exitMinute,783);
  const continued = replayMinutes(inputs,series({...sell,688:candle(11),689:candle(11),
    690:{...candle(11),volumeLots:0},782:candle(11)}));
  assert.equal(continued.pairs[0].exitMinute,783);
  const store = new IntradayStore();
  t.after(()=>store.close());
  const cached = (fn,readOnly=false)=>store.cachedReplay(code,date,'legacy',fn,{readOnly});
  cached(()=>({blocked:corrected.blocked}));
  assert.ok(cached(()=>assert.fail(),true).skippedReason);
  cached(()=>corrected);
  assert.equal(cached(()=>assert.fail(),true).pairs[0].exitMinute,782);
});

test('尾盘 · 没有 14:56 时仅用真实收盘竞价，连续封板失败、缺收盘未决', () => {
  const replay = extra => replayMinutes(inputs,series({ ...sell,...extra }).filter(b => b.minute !== 896));
  const flat = replay({900:candle(10.04)}).pairs[0];
  assert.equal(flat.exitType,'eod_auction_close');
  assert.equal(flat.exitPrice,10.04 * 1.001);
  const locked = replay({900:candle(11)});
  const missing = replay({900:{volumeLots:0}});
  assert.equal(locked.markers.length,1);
  assert.equal(locked.pairs[0].exitType,'limit_locked_fail');
  assert.equal(locked.pairs[0].exitPrice,null);
  assert.ok(locked.pairs[0].markedYuan < 0);
  assert.equal(missing.pairs[0].netYuan,null);
  const sealed = Object.fromEntries(SLOTS.filter(m => m >= 894).map(m =>
    [m,{ ...candle(11), volumeLots:m === 894 ? 100 : 0 }]));
  const stopped = replayMinutes(inputs,series({ ...sell,...sealed })).pairs[0];
  assert.equal(stopped.exitType,'limit_locked_fail');
  assert.equal(stopped.exitPrice,null);
  assert.equal(stopped.netYuan,null);
  assert.equal(replayMinutes(inputs,series({ ...sell,...sealed,900:{volumeLots:0} })).pairs[0].exitType,'unresolved');
  assert.equal(replay({900:{...candle(11),volumeLots:0}}).pairs[0].exitType,'unresolved');
  const summary = summarizeReplay([...locked.pairs,...missing.pairs,...replayMinutes(inputs,series(win)).pairs]);
  assert.deepEqual([summary.pairCount,summary.unresolvedCount,summary.limitLockedCount,summary.winRatePct],[1,1,1,50]);
});

function publish(archive, sym, raw, adjusted = raw, other = {}) {
  archive.store.publishMarketHistory(sym, { kind:sym.kind, raw, adjusted, revisionDates:[], priceRevision:1,
    proofCalendar:archive.context(sym).calendar, finalizedDate:raw.at(-1).date, finalizedVendors:['tencent','sina'],
    sources:['sina','sina'], ...other });
}
const today = { date, open:10, high:10.45, low:9.8, close:10, referencePrevClose:10, volume:240000 };
function seed(archive, raw = [...history,today], adjusted = raw, changes = win) {
  publish(archive,stock,raw,adjusted);
  publish(archive,benchmark,[...history,today]);
  assert.ok(archive.minutes.saveDayBars(stock,date,{ source:'eastmoney',name:'测试股份',bars:series(changes),capturedAt:now },
    archive.context(stock)));
}
function memory(t) {
  const store = new FinancialStore(':memory:');
  store.syncMarketMode('sandbox');
  const archive = new IntradayArchive(':memory:',store,{ now:()=>now,holidays:()=>[],busy:()=>false });
  t.after(async () => { await archive.close();store.close(); });
  return archive;
}

test('回放按日核验真实名称，空名、纯代码、异域、过期及受限名称不能命中旧缓存', t => {
  const a = memory(t);
  seed(a);
  const run = () => intradayReplayQuery(a,query);
  assert.equal(run().pairs.length,1);
  // 模拟旧版只存 evidence.name 的归档，独立证据表中尚无该证券。
  a.minutes.db.exec('DELETE FROM intraday_observed_names');
  const rename = name => a.minutes.db.prepare("UPDATE minute_day_meta SET evidence=json_set(evidence,'$.name',?)").run(name);
  rename('');
  assert.match(run().skippedReason,/缺少已核验/);
  a.store.saveWatchItem({...stock,name:'当前正常'});
  rename(stock.code);
  const observed = { name:'盘中名称',quoteDate:date,quoteObservedAt:at('10:00') };
  a.minutes.observeName(stock,'other',observed);
  a.minutes.observeName(stock,'sandbox',{...observed,quoteDate:cursor,quoteObservedAt:Date.parse(cursor+'T10:00+08:00')});
  a.minutes.observeName(stock,'sandbox',{...observed,name:'sh600789'});
  assert.match(run().skippedReason,/缺少已核验/);
  a.minutes.observeName(stock,'sandbox',observed);
  assert.equal(run().pairs.length,1);
  rename('*ST测试');
  const stats = intradayReplayQuery(a,{ ...query,days:60 },true);
  assert.equal(stats.skipReasons['当日为 ST 或受限标的'],1);
  assert.equal(stats.skippedDays,60);
  assert.equal(stats.replayedDays,0);
  rename('正常简称');
  a.minutes.observeName(stock,'sandbox',{...observed,name:'退市测试'});
  a.minutes.observeName(stock,'sandbox',observed);
  assert.match(run().skippedReason,/受限/);
  a.minutes.db.exec("UPDATE minute_day_meta SET evidence=json_set(evidence,'$.fingerprint','old-proof')");
  assert.match(run().skippedReason,/双源证明/);
});

test('东财盘中名称随换源保留，新浪整日不能清除受限证据或丢失普通名称',async t => {
  for (const [name,legacy] of [['*ST样本',false],['正常股份',false],['*ST旧档',true],['旧档股份',true]]) {
    const a = memory(t);
    let clock = at('10:30');
    a.now = () => clock;
    const stamp = m => date+' '+[Math.floor(m/60),m%60].map(v=>String(v).padStart(2,'0')).join(':');
    a.sources = new IntradaySources({now:a.now,fetchImpl:async url => {
      if (url.includes('trends2') && clock < now) return Response.json({rc:0,data:{
        market:1,code:stock.code,name,preClose:10,trends:SLOTS.slice(0,60).map(m=>stamp(m)+',10,10,10,10,1000,1000000')
      }});
      if (!url.includes('sina')) return new Response('',{status:502});
      const rows = series(win).map(b=>({...b,day:stamp(b.minute)+':00',volume:100000,amount:b.close*100000}));
      return new Response('var _x=('+JSON.stringify(rows)+');');
    }});
    publish(a,stock,history);
    const signal = new AbortController().signal;
    assert.equal((await intradayChart(a,{code},signal)).name,name);
    if (legacy) a.minutes.db.exec('DELETE FROM intraday_observed_names');
    if (name.startsWith('*')) a.minutes.observeName(stock,'sandbox',{name:'普通简称',quoteDate:date,quoteObservedAt:clock});
    clock = now;
    publish(a,stock,[...history,today]);
    assert.equal(await a.archiveSymbol(stock,[date],signal),true);
    assert.equal(a.minutes.readDay(stock,date,a.context(stock)).meta.source,'sina');
    assert.equal(a.minutes.observedName(code,date,'sandbox'),name);
    assert.equal(a.minutes.observedName(code,date,'gateway'),undefined);
    const result = intradayReplayQuery(a,query);
    assert.equal(result.skippedReason,name.startsWith('*') ? '当日为 ST 或受限标的' : '');
  }
});

test('分钟名称证据重启后仍分域保存，受限名称不被跨日补档冲掉',async t => {
  const root = await mkdtemp(join(tmpdir(),'finsoft-minute-name-'));
  const path = join(root,'minutes.sqlite');
  const a = memory(t);
  const ctx = a.context(stock);
  let db = new IntradayStore(path);
  t.after(async () => { db.close(); await rm(root,{recursive:true,force:true}); });
  const day = {source:'eastmoney',bars:series(win),name:'*ST样本',capturedAt:now};
  assert.ok(db.saveDayBars(stock,date,day,ctx));
  db.close();
  db = new IntradayStore(path);
  assert.ok(db.saveDayBars(stock,date,{...day,name:'当前名称',capturedAt:now+86400000},ctx));
  assert.equal(db.observedName(code,date,ctx.domain),'*ST样本');
  assert.equal(db.observedName(code,date,'gateway'),undefined);
  assert.equal(db.observedName(code,'2026-12-18',ctx.domain),undefined);
});

test('旧证明重验冲突只更新诊断，保留分钟并清掉旧票及缓存，独立双源恢复后重新开放',async t => {
  const a = memory(t);
  seed(a);
  const prior = history.at(-1);
  const day = {source:'eastmoney',name:'历史名称',capturedAt:Date.parse(prior.date+'T15:15+08:00'),
    bars:series().map(b=>({...b,tradeDate:prior.date,high:prior.high,low:prior.low}))};
  a.minutes.saveDayBars(stock,prior.date,day,a.context(stock),['tencent','sina']);
  const run = () => intradayReplayQuery(a,{...query,date:prior.date});
  const cacheCount = () => a.minutes.db.prepare('SELECT count(*) AS n FROM intraday_replay_cache WHERE tradeDate=?').get(prior.date).n;
  assert.equal(run().skippedReason,'');
  assert.equal(cacheCount(),1);
  a.minutes.db.prepare("UPDATE minute_day_meta SET evidence=json_set(evidence,'$.fingerprint','v1') WHERE tradeDate=?").run(prior.date);
  let conflict = true;
  a.sources = new IntradaySources({now:a.now,fetchImpl:async url => {
    if (url.includes('fqkline')) return Response.json({code:0,data:{[code]:{day:[[prior.date,10,10,10.2,9.8,240000]]}}});
    if (url.includes('sina')) return Response.json([{...prior,day:prior.date,high:conflict ? 10.5 : 10.2}]);
    return new Response('',{status:502});
  }});
  const refresh = () => a.archiveSymbol(stock,[prior.date],new AbortController().signal);
  const read = () => a.minutes.readDay(stock,prior.date,a.context(stock));
  const original = read().bars;
  assert.equal(await refresh(),false);
  assert.equal(read().meta.reason,'proof_conflict');
  assert.equal(read().meta.finalized,false);
  assert.deepEqual(read().meta.vendors,[]);
  assert.deepEqual(read().bars,original);
  assert.equal(cacheCount(),0);
  assert.equal(run().skippedReason,'历史日线来源价格冲突');
  conflict = false;
  assert.equal(await refresh(),true);
  assert.equal(run().skippedReason,'');
  assert.deepEqual(read().meta.vendors,['sina','tencent']);
});

test('T5.3 复盘仅消费核验缓存，披露模拟覆盖率，参数改变后不计算、不回写',async t => {
  const a = memory(t);
  a.store.saveWatchItem({...stock,name:'测试持仓',positionStatus:'holding',holdingShares:100,costPrice:10,enabled:true});
  seed(a);
  const changes = () => a.minutes.db.prepare('SELECT total_changes() n').get().n;
  const before = changes();
  assert.equal((await frozenReplaySummary(a,date)).winRatePct,null);
  assert.equal(changes(),before);
  assert.equal(intradayReplayQuery(a,query).pairs.length,1);
  const after = changes();
  const summary = await frozenReplaySummary(a,date);
  assert.equal(summary.label,'近 60 个交易日历史模拟（非实际成交胜率）');
  assert.equal(summary.replayedDays,1);
  assert.equal(summary.coveragePct,100/60);
  assert.equal(summary.skipReasons['无模拟缓存'],59);
  assert.equal(summary.winRatePct,100);
  assert.equal(summary.smallSample,true);
  a.store.saveSettings({tradingCosts:{minCommission:10}});
  const stale = await frozenReplaySummary(a,date);
  assert.equal(stale.winRatePct,null);
  assert.equal(stale.replayedDays,0);
  assert.equal(changes(),after);
});

test('跨域孤立历史清理后保留日的真实成交回放、分钟指纹和缓存键均不变', async t => {
  const a = memory(t);
  seed(a);
  const before = intradayReplayQuery(a, query);
  assert.equal(before.pairs.length, 1);
  const version = () => a.minutes.readDay(stock, date, a.context(stock)).meta.minuteVersion;
  const cache = () => a.minutes.db.prepare('SELECT * FROM intraday_replay_cache').all();
  const [original, key] = [version(), cache()];
  assert.equal(key.length, 1);
  a.minutes.db.prepare("INSERT INTO intraday_observed_names VALUES (?, '2022-01-06', 'old', '旧名称')").run(stock.tencentCode);
  await a.minutes.pruneExpired(365, date);
  assert.equal(a.minutes.observedName(stock.tencentCode, '2022-01-06', 'old'), undefined);
  assert.equal(version(), original);
  assert.deepEqual(intradayReplayQuery(a, query), before);
  assert.deepEqual(cache(), key);
});

test('回放缓存 · 参数、主库指纹、分钟修订、行情域变化均不能复用旧交易', t => {
  const a = memory(t);
  seed(a);
  const daily = () => intradayReplayQuery(a,query);
  const first = daily();
  assert.equal(first.skippedReason,'');
  assert.equal(first.pairs.length,1);
  assert.deepEqual(daily(),first);
  const stats = intradayReplayQuery(a,{ ...query,days:'3' },true);
  assert.deepEqual([stats.archivedDays,stats.replayedDays,stats.skippedDays,stats.pairCount],[1,1,2,1]);
  assert.equal(intradayReplayQuery(a,{ ...query,targetSpreadPct:'20' }).pairs.length,0);
  assert.equal(daily().pairs.length,1);
  a.minutes.db.exec('UPDATE minute_bars SET volumeLots=999 WHERE minute=600');
  const invalid = a.minutes.readDay(stock,date,a.context(stock));
  assert.equal(invalid.meta.finalized,false);
  assert.deepEqual(invalid.bars,[]);
  assert.match(daily().skippedReason,/版本/);
  a.minutes.db.exec('UPDATE minute_bars SET volumeLots=1000 WHERE minute=600');
  const changed = [...history,{ ...today,close:10.01 }];
  publish(a,stock,changed);
  assert.ok(daily().skippedReason);
  publish(a,stock,[...history,today]);
  assert.deepEqual(daily().pairs,first.pairs);
  a.store.syncMarketMode('gateway');
  assert.ok(daily().skippedReason);
});

test('60 日统计保留正常日，受限、冲突与未取到名称按天分开统计',t => {
  const a = memory(t);
  seed(a);
  const ctx = a.context(stock);
  const older = history.slice(-3);
  for (const [index,bar] of older.entries()) {
    const bars = SLOTS.map(minute=>({...candle(10),source:'sina',tradeDate:bar.date,minute,
      volumeLots:1000,amount:100000,high:10.2,low:9.8}));
    a.minutes.saveDayBars(stock,bar.date,{bars,source:'sina',capturedAt:Date.parse(bar.date+'T16:00+08:00')},
      ctx,index === 0 ? null : ['tencent','sina']);
  }
  const restricted = older[1].date;
  a.minutes.observeName(stock,'sandbox',{name:'*ST样本',quoteDate:restricted,quoteObservedAt:Date.parse(restricted+'T10:00+08:00')});
  const stats = intradayReplayQuery(a,{...query,days:60},true);
  assert.equal(stats.replayedDays,1);
  assert.equal(stats.skippedDays,59);
  assert.equal(stats.skipReasons['历史日线来源价格冲突'],1);
  assert.equal(stats.skipReasons['当日为 ST 或受限标的'],1);
  assert.equal(stats.skipReasons['缺少已核验证券名称'],1);
});

test('T 日收盘仅作对账，改写最后一柱与日线收盘不影响已经完成的交易',t => {
  const a = memory(t), b = memory(t);
  seed(a);
  seed(b,[...history,{ ...today,close:10.2 }],undefined,{ ...win,900:candle(10.2) });
  const first = intradayReplayQuery(a,query), changed = intradayReplayQuery(b,query);
  assert.equal(first.pairs.length,1);
  for (const key of ['orders','markers','pairs','rBreaker']) assert.deepEqual(first[key],changed[key]);
});

test('送转后理论前收与实际前收相差不到半档，分时与回放的中轴相同',async t => {
  const a = memory(t);
  const prior = history.at(-1);
  const bar = {...today,...candle(7.69),referencePrevClose:7.69};
  publish(a,stock,[prior,bar],[{...prior,...candle(7.69),high:7.85,low:7.54},
    {...bar,exRightPreviousDate:prior.date,exRightDistribution:'10送3股'}]);
  a.minutes.saveDayBars(stock,date,{ source:'eastmoney',name:'测试股份',capturedAt:now,
    bars:series().map(b=>({...b,...candle(7.69)})) },a.context(stock));
  a.minutes.observeOpen(code,'sandbox',{quoteDate:date,quoteObservedAt:at('09:25'),price:7.69,prevClose:7.69},at('09:25'));
  const chart = await intradayChart(a,{code,date},new AbortController().signal);
  const replay = intradayReplayQuery(a,query);
  assert.equal(replay.skippedReason,'');
  assert.ok(chart.rBreaker.pivot > 7.69);
  assert.equal(chart.rBreaker.pivot,replay.rBreaker.pivot);
});

test('除权回放 · 缺开盘参考与分配证据均跳过，T+30 再派现不影响 T 的价格口径', t => {
  const a = memory(t);
  const shift = (bar, n) => ({ ...bar, ...Object.fromEntries(['open','high','low','close'].map(k => [k,bar[k]+n])) });
  const raw = [...history.map(b => shift(b,1)),today];
  const adjusted = [...history,{ ...today,exRightPreviousDate:history.at(-1).date,exRightDistribution:'10派10元' }];
  seed(a,raw,adjusted);
  const run = () => intradayReplayQuery(a,query);
  assert.match(run().skippedReason,/开盘前/);
  const open = { quoteDate:date,quoteObservedAt:at('09:25'),price:10,prevClose:10 };
  a.minutes.observeOpen(code,a.store.activeSourceDomain,open,at('09:31'));
  assert.ok(run().skippedReason);
  a.minutes.observeOpen(code,a.store.activeSourceDomain,open,at('09:25'));
  const first = run();
  assert.equal(first.skippedReason,'');
  assert.equal(first.rBreaker.pivot,10);
  assert.equal(first.pairs.length,1);
  const future = [];
  for (let i = 1; future.length < 30; i++) {
    const day = latestCompletedTradingDate(now + i * 86400000);
    if (day !== date && day !== future.at(-1)?.date) future.push({ ...today,date:day });
  }
  const end = future.at(-1);
  Object.assign(end,shift(end,-1),{ referencePrevClose:9 });
  a.now = () => Date.parse(end.date + 'T15:15+08:00');
  const all = [...raw,...future];
  const newAdjusted = [...adjusted,...future.slice(0,-1)].map(b => shift(b,-1));
  newAdjusted.push({ ...end,exRightPreviousDate:future.at(-2).date,exRightDistribution:'10派10元' });
  publish(a,stock,all,newAdjusted);
  const again = run();
  assert.deepEqual(again.pairs,first.pairs);
  assert.deepEqual(again.rBreaker,first.rBreaker);
  const broken = memory(t);
  seed(broken, raw, [...history,{ ...today,exRightPreviousDate:history.at(-1).date }]);
  assert.match(intradayReplayQuery(broken,query).skippedReason,/断点/);
});

async function server(t, time = now) {
  const root = await mkdtemp(join(tmpdir(),'finsoft-replay-'));
  const launch = () => startApp({ root, port:0, autoSchedule:false, autoDailyReview:false, compatLegacy: true,
    collectorFactory: () => ({ now: () => time }), intradayFetch: async () => new Response('',{status:502}) });
  let app = await launch();
  t.after(async () => { await app.close(); await rm(root,{recursive:true,force:true}); });
  return { app, async restart() { await app.close(); app = await launch(); return app; } };
}

test('HTTP · 接口授权、日期、交易手数、参数边界、统计跳过原因与实时事件隔离',async t => {
  const { app } = await server(t);
  seed(app.intraday);
  const headers = { Origin:app.origin, 'Content-Type':'application/json' };
  const get = path => fetch(app.origin + '/api/intraday/' + path, { headers });
  assert.equal((await get('stats?code=600789')).status,401);
  const session = await fetch(app.origin + '/api/session',{ method:'POST',headers,
    body:JSON.stringify({ token:new URL(app.launchUrl).hash.split('=')[1] }) });
  headers.Authorization = 'Bearer ' + (await session.json()).session;
  for (const path of ['stats?code=600789&days=121','stats?code=600789&policy=bad','stats?code=600789&shares=199',
    'stats?code=688981&baseShares=100','stats?code=sh000001','replay?code=600789&date=2026-12-19',
    'replay?code=600789&date=2026-12-18','stats?code=600789&targetSpreadPct=-1'])
    assert.equal((await get(path)).status,400,path);
  const day = await (await get('replay?' + new URLSearchParams(query))).json();
  assert.equal(day.pairs.length,1);
  assert.deepEqual(day.intraday_t0_events,[]);
  const stats = await (await get('stats?code=600789&days=120')).json();
  assert.equal(stats.skippedDays,119);
  assert.equal(stats.trades.length,1);
  assert.equal(stats.sampleWarning,true);
});

test('实盘归档 · 异步回执、重启接续去重、撤回再触发及删除标的保留历史', async t => {
  const clock = at('10:00');
  const fixture = await server(t,clock);
  let app = fixture.app;
  const item = app.store.saveWatchItem({ ...stock,name:'测试持仓',enabled:true,positionStatus:'holding',
    costPrice:10,holdingShares:300,positionOpenedAt:'2026-12-15T10:00:00+08:00' });
  app.store.saveSettings({ alertOnIntradayT0:true,alertOnWatchlistSignal:true,push:{bark:{enabled:true}} });
  const signal = { targetKey:item.secid,price:10.1,action:'hold',levels:{quoteDate:date,quoteObservedAt:clock} };
  const eligible = { status:'eligible', action:'t_sell',effectivePolicy:'core_t0',triggerSource:'r_breaker',pushEligible:true,reason:'观察' };
  const events = () => app.intraday.minutes.events(code,date);
  let sent = 0, release;
  app.scanner.currentIntraday = () => eligible;
  app.scanner.notifier.sendSignal = () => new Promise(resolve => { sent++;release = () => resolve({channels:['bark']}); });
  const sending = app.scanner.notifyIntraday(signal);
  assert.equal(await app.scanner.notifyIntraday(signal),false);
  assert.equal(events().length,1);
  assert.equal(events()[0].pushed,0);
  release();
  assert.ok(await sending);
  assert.equal(events()[0].pushed,1);
  app = await fixture.restart();
  signal.price = 10.3;
  Object.assign(signal.levels,{ quoteObservedAt:clock+600000, watchId:item.id, decisionRevision:item.decisionRevision });
  app.scanner.notifier.sendSignal = async () => { sent++; return {channels:['bark']}; };
  app.scanner.currentIntraday = () => eligible;
  assert.equal(await app.scanner.notifyIntraday(signal),false);
  assert.equal(sent,1);
  assert.equal(events().length,1);
  const [first] = app.scanner.intradayEvents([item],{ [item.secid]:signal },clock+600000,[],{targetDataErrors:{}});
  assert.equal(first.quoteObservedAt,clock);
  assert.equal(first.triggerPrice,10.1);
  assert.equal(first.changePct,1.98);
  app.scanner.currentIntraday = () => ({status:'wait'});
  await app.scanner.notifyIntraday(signal);
  app.scanner.currentIntraday = () => eligible;
  await app.scanner.notifyIntraday(signal);
  assert.deepEqual(events().map(e => e.hitSeq),[1,2]);
  const observedEvent = { action:'t_sell',archiveId:events()[1].id,sent:false };
  const wave = { delivered:['bark'] };
  await app.scanner.notifyIntraday({ ...signal,action:'buy' },{wave,observedEvent});
  assert.equal(observedEvent.sent,false);
  assert.equal(events()[1].waveCovered,0);
  await app.scanner.notifyIntraday({ ...signal,action:'strong_sell' },{wave,observedEvent});
  assert.equal(observedEvent.sent,true);
  assert.deepEqual(events().map(e => e.waveCovered),[0,1]);
  app.store.deleteWatchItem(item.id,item.decisionRevision);
  assert.equal(await app.scanner.notifyIntraday(signal),false);
  assert.equal(events().length,2);
});

test('Chrome · 历史标点、实盘对照、样本提示与逐笔跳转', { skip:process.env.FINSOFT_BROWSER_TESTS !== '1' }, async t => {
  const { app } = await server(t);
  seed(app.intraday);
  app.intel.store.sync('flash', 'all', [{
    vendorId: 'replay-seed', source: 'hithink', publishedAt: at('09:30'), effectiveTradeDate: date,
    title: '历史做T联调测试快讯', summary: '', symbols: ['600789.SH']
  }], at('09:30'));
  for (const time of ['09:30','10:05','13:00']) app.intraday.minutes.observeEvent(
    { ...stock,id:'test'+time,positionOpenedAt:date,decisionRevision:1 },
    { price:10,levels:{quoteDate:date,quoteObservedAt:at(time)} },
    { status:'eligible',action:'t_sell',effectivePolicy:'core_t0',reason:'高抛观察' },app.store.activeSourceDomain,now);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath:app.sandbox.findChrome(),headless:true });
  try {
    const page = await browser.newPage({ timezoneId:'UTC' });
    const errors = [];
    page.on('pageerror',e => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation',e => window.violations.push(e.violatedDirective));
    });
    await page.goto(app.launchUrl);
    await page.locator('[data-news-chart="sh600789"]').click();
    await page.click('[data-replay-run]');
    const stats = page.locator('[data-replay-stats]');
    const row = stats.locator('[data-replay-day]');
    await row.waitFor();
    assert.match(await stats.innerText(),/样本偏少/);
    await page.waitForSelector('.kline-canvas[data-marker-count="5"]');
    assert.match(await page.locator('[data-replay-single]').innerText(),/09:30 实观高抛[\s\S]*13:00 实观高抛/);
    assert.match(await page.locator('[data-replay-single]').innerText(),/10:05 实观高抛/);
    await page.uncheck('[data-replay-markers]');
    await page.waitForSelector('.kline-canvas[data-marker-count="0"]');
    await row.click();
    await page.waitForSelector('.kline-canvas[data-marker-count="5"]');
    assert.equal(await page.inputValue('[data-market-dates]'),date);
    await page.route('**/api/state?health=1*',async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.marketGateway.mode = 'gateway';
      await route.fulfill({ response,json });
    });
    app.store.syncMarketMode('gateway');
    await page.waitForFunction(() => !document.querySelector('[data-replay-stats]').textContent &&
      document.querySelector('[data-replay-single]').textContent.includes('未通过'), undefined, { timeout:16000 });
    assert.equal(await page.getAttribute('.kline-canvas','data-marker-count'),'3');
    assert.deepEqual(errors,[]);
    assert.deepEqual(await page.evaluate(() => window.violations),[]);
  } finally { await browser.close(); }
});
