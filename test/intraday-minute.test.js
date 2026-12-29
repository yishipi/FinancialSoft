import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FinancialStore } from '../src/store.js';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { SLOTS, adjustMultiDayMinuteBars, buildTimelineSeries, resampleMinuteBars } from '../src/intradayResample.js';
import { IntradayArchive, archiveDates } from '../src/intradayArchive.js';
import { inspectMinuteDay } from '../src/intradayStore.js';
import { IntradaySources, parseMinuteDays } from '../src/market/intradaySources.js';

const stock = normalizeSymbol('sh688981');
const today = '2026-12-17';
const at = time => Date.parse(today + 'T' + time + ':00+08:00');
const now = at('15:15');
const dates = archiveDates(now, []);
const clock = m => [Math.floor(m / 60), m % 60].map(n => String(n).padStart(2, '0')).join(':');
const east = (trends, overrides = {}) => JSON.stringify({ rc: 0, data: { market: 1, code: stock.code, preClose: 10, trends, ...overrides } });
const rows = date => [570, ...SLOTS].map(m => date + ' ' + clock(m) + ',10,10,10,10,1,1000,10');
const day = date => parseMinuteDays('eastmoney', stock, east(rows(date)), now).get(date);

test('新浪多日 1m 盘中预留当日容量，休市日补档只接收目标五日，不填盘中缺口',async()=>{
  for(const time of [at('14:59'),Date.parse('2026-12-19T10:00:00+08:00')]){
    const wanted=archiveDates(time,[]);
    const lengths=[];
    const source=new IntradaySources({now:()=>time,fetchImpl:async url=>{
      if(!url.includes('sina'))return new Response('',{status:502});
      const n=Number(new URL(url).searchParams.get('datalen'));
      lengths.push(n);
      const all=time===at('14:59')?[...wanted,today]:wanted;
      const bars=all.flatMap(date=>SLOTS.filter(m=>!(date===wanted[1]&&m===600)).map(m=>({
        day:date+' '+clock(m)+':00',open:10,close:10,high:10,low:10,volume:100,amount:1000
      })));
      return new Response('var _x=('+JSON.stringify(bars.slice(-n))+');');
    }});
    const result=await source.collect(stock,{dates:wanted});
    assert.deepEqual(lengths,[1440]);
    assert.deepEqual([...result.keys()],wanted);
    assert.deepEqual([...result.values()].map(day=>day.bars.length),[240,239,240,240,240]);
  }
});

test('新浪长窗明确超限只退一次，429 不重试，单日与图表周期仍用原窗口',async()=>{
  for(const status of [200,400,413,422,429]){
    const requests=[];
    const source=new IntradaySources({now:()=>now,fetchImpl:async url=>{
      if(!url.includes('sina'))return new Response('',{status:502});
      const q=new URL(url).searchParams;
      requests.push([q.get('scale'),q.get('datalen')]);
      if(q.get('datalen')==='1440')return new Response('var _x=(null);',{status});
      return new Response('var _x=([{"day":"2026-12-17 09:31:00","open":10,"high":10,"low":10,"close":10,"volume":100,"amount":1000}]);');
    }});
    const result=await source.collect(stock,{dates});
    assert.equal(result.has(today),status!==429);
    await source.collect(stock,{dates:[today]});
    await source.chartWindow(stock,{timeframe:'15m',through:today,holidays:[]});
    assert.deepEqual(requests,[['1','1440'],...(status===429?[]:[['1','1024']]),['1','250'],['15','1024']]);
  }
});

test('OCR 北交所分钟能力不影响日线双源取证',async () => {
  const bj = normalizeSymbol('bj920002');
  const source = new IntradaySources({now:()=>now,fetchImpl:async url => {
    if (url.includes('fqkline')) return Response.json({code:0,data:{bj920002:{day:[[today,10,10,10,10,100]]}}});
    if (url.includes('kline/get')) return Response.json({data:{code:bj.code,market:0,klines:[today+',10,10,10,10,100']}});
    return new Response('',{status:502});
  }});
  const proof = await source.proveHistory(bj,[daily(today)],new AbortController().signal);
  assert.deepEqual(proof.get(today),new Set(['eastmoney','tencent']));
});

test('OCR R1 逐分钟校验金额，异常只截断后续均价，不改成交价或合法前缀', () => {
  for (const bad of [{ amount:0 },{ amount:900 },{ volumeLots:0,amount:10 },{ amount:null }]) {
    const bars = [571,572,573].map(minute=>({ minute,low:10,high:10,close:10,volumeLots:1,amount:1000 }));
    Object.assign(bars[1],bad);
    const result = buildTimelineSeries(bars,{kind:'stock',hasAmount:bad.amount!=null},{nowMinute:573,isToday:true});
    assert.deepEqual(result.timeline.map(b=>b.vwap),[10,null,null]);
    assert.equal(result.vwapEstimated,false);
    assert.equal(result.timeline[2].close,10);
  }
});

test('无成交额时仅股票和 ETF 估算均价，指数不画估算线', () => {
  const bars = [{ minute:571,close:3600,volumeLots:100 }];
  const index = buildTimelineSeries(bars,{kind:'index',hasAmount:false});
  assert.equal(index.vwapEstimated,false);
  assert.equal(index.timeline[0].vwap,null);
  for (const kind of ['stock','etf']) {
    const security = buildTimelineSeries(bars,{kind,hasAmount:false});
    assert.equal(security.vwapEstimated,true);
    assert.equal(security.timeline[0].vwap,3600);
  }
});

test('OCR 午休保留上午收柱，未收齐末桶标形成中，缺尾不伪装完整', () => {
  const body = 'var _x=(' + JSON.stringify(['10:30','11:30','14:00'].map(time => ({
    day:today+' '+time+':00',open:10, high:10, low:10, close:10, volume:100, amount:1000
  }))) + ');';
  const get = time => parseMinuteDays('sina',stock,body,at(time),[],60).get(today).bars;
  assert.deepEqual(get('12:30').map(b=>b.minute),[630,690]);
  assert.equal(get('13:01').at(-1).forming,true);
  const bars = day(today).bars.slice(0,2);
  assert.equal(resampleMinuteBars(bars,'5m')[0].forming,true);
  const {timeline} = buildTimelineSeries(bars,{}, {isToday:true,nowMinute:925});
  assert.equal(timeline.length,240);
  assert.equal(timeline.at(-1).missing,true);
});

test('OCR 延迟发布双源证明和更正较早日线可重新唤醒已耗尽的补档',async t => {
  let time = now, proofs = 0, requests = 0;
  const raw = dates.map(daily);
  const sources = {
    async collect(sym,{ dates:pending }) {
      requests++;
      return new Map(pending.map(d => {
        const data = day(d);
        data.bars[0].high = raw.find(b => b.date === d).high;
        data.capturedAt = time;
        return [d,data];
      }));
    },
    async proveHistory(sym,bars) {
      proofs++;
      return new Map(bars.map(b => [b.date,['sina','tencent']]));
    },
    async close() {}
  };
  const {store,archive,read} = setup(t,{sources,now:()=>time});
  store.db.exec('UPDATE watchlist SET enabled=0');
  store.saveWatchItem({ ...stock,name:'中芯国际' });
  const tick = async () => { time += 16 * 60000; await archive.tick(); };
  await tick(); await tick(); await tick();
  assert.equal(requests,2);
  publish(store);
  await Promise.resolve();
  assert.ok(read().meta.finalized);
  await tick();
  assert.equal(requests,2);
  assert.equal(proofs,1);
  assert.ok(dates.every(d => read(d).meta.finalized));
  raw[1].high = 10.3;
  publish(store,{raw,adjusted:raw,priceRevision:2});
  await Promise.resolve();
  assert.equal(read(dates[1]).meta.finalized,false);
  await tick();
  assert.equal(proofs,2);
  assert.equal(read(dates[1]).meta.finalized,true);
  publish(store,{raw,adjusted:raw,priceRevision:2});
  await Promise.resolve();
  await tick();
  assert.equal(proofs,2);
  assert.equal(requests,3);
});
const daily = date => ({ date, open: 10, high: 10, low: 10, close: 10, volume: 24100, referencePrevClose: 10 });
function publish(store, override = {}) {
  const raw = dates.map(daily);
  store.publishMarketHistory(stock, { kind: stock.kind, raw, adjusted: raw, revisionDates: [], priceRevision: 1,
    proofCalendar: '[]', finalizedDate: today, finalizedVendors: ['tencent', 'sina'], sources: ['tencent', 'tencent'], ...override });
}
function setup(t, options = {}) {
  const store = new FinancialStore(':memory:');
  store.syncMarketMode('sandbox');
  const archive = new IntradayArchive(':memory:', store, { holidays: () => [], busy: () => false, now: () => now, ...options });
  t.after(async () => { await archive.close(); store.close(); });
  const read = (date = today) => archive.minutes.readDay(stock, date, archive.context(stock));
  return { store, archive, read };
}

test('上海时间窗口与开盘合并，交易日缺槽不会被午休或未来柱补齐', () => {
  assert.deepEqual(dates, ['2026-12-11','2026-12-14','2026-12-15','2026-12-16',today]);
  assert.equal(archiveDates(at('15:11'), []).at(-1), dates[3]);
  assert.equal(archiveDates(at('15:12'), []).at(-1), today);
  assert.equal(archiveDates(now, [today]).at(-1), dates[3]);
  assert.deepEqual(archiveDates(Date.parse('2026-12-18T08:00+08:00'), []), dates);
  const input = rows(today);
  input[0] = today + ' 09:30,9,9,9,9,2,1800';
  input.unshift(today + ' 09:25,6,6,6,6,500,300000');
  const bars = parseMinuteDays('eastmoney', stock, east(input), now).get(today).bars;
  assert.equal(bars.length, 240);
  assert.deepEqual([bars[0].open, bars[0].low, bars[0].close, bars[0].volumeLots, bars[0].amount], [9,9,10,3,2800]);
  assert.equal(bars.at(-4).minute, 897);
  const tentative = parseMinuteDays('eastmoney', stock, east(input.slice(0, 2)), at('09:30')).get(today);
  assert.equal(tentative.bars[0].forming, true);
  assert.equal(buildTimelineSeries(tentative.bars, {}, { isToday: true, nowMinute: 570 }).timeline.length, 0);
  assert.deepEqual(resampleMinuteBars(bars, '60m').map(b => b.minute), [630, 690, 840, 900]);
  for (const width of [5,15,30]) {
    const result = resampleMinuteBars(bars, width + 'm');
    assert.equal(result.length, 240 / width);
    assert.equal(result[result.length / 2].minute, 780 + width);
    assert.equal(result[0].volumeLots, width + 2);
    assert.equal(result[0].amount, width * 1000 + 1800);
  }
  assert.equal(resampleMinuteBars(bars.slice(1), '5m')[0].missingMinutes, 1);
  const flat = { ...bars[1], volumeLots: 0, amount: 0 };
  const { timeline } = buildTimelineSeries([bars[0], flat, bars[3]], { hasAmount: true });
  assert.equal(timeline.length, 240);
  assert.equal(timeline[1].close, 10);
  assert.equal(timeline[1].vwap, 2800 / 300);
  assert.equal(timeline[2].close, null);
  assert.equal(timeline[3].vwap, null);
  assert.equal(buildTimelineSeries(bars, {}, { nowMinute: 690, isToday: true }).timeline.length, 120);
});

test('东财跨市场、重复时间、坏 OHLC 和历史开盘全零按日拒收', () => {
  assert.equal(parseMinuteDays('eastmoney', stock, east(rows(today), { market: 0 }), now).size, 0);
  for (const bad of [rows(dates[1])[1], dates[1] + ' 13:00,1,1,1,1,1,1', dates[1] + ' 09:31,10,10,9,11,1,1']) {
    const multi = parseMinuteDays('eastmoney', stock, east([...rows(today), ...rows(dates[1]), bad]), now);
    assert.deepEqual([...multi.keys()], [today]);
  }
  const zero = rows(dates[0]).map(s => s.replace(',10,', ',0,'));
  assert.deepEqual([...parseMinuteDays('eastmoney', stock, east([...zero,...rows(today)]), now).keys()], [today]);
  assert.equal(parseMinuteDays('eastmoney', stock, east(rows(today)), now, [today]).size, 0);
});

test('三源科创板换算手数，腾讯抽样和缺口不可定稿，新浪、腾讯按市场跳过', async t => {
  const { store, archive } = setup(t);
  publish(store);
  const ctx = archive.context(stock);
  const sina = SLOTS.map(m => ({ day: today + ' ' + clock(m) + ':00', open: 10, close: 10, low: 10, high: 10,
    volume: m === 571 ? '200' : '100', amount: m === 571 ? 2000 : 1000 }));
  const qq = sina.map(b => [b.day.slice(0,16).replace(/\D/g,''),10,10,10,10,b.volume]);
  const q = parseMinuteDays('tencent', stock, JSON.stringify({ code: 0, data: { sh688981: { m1: qq } } }), now).get(today);
  const s = parseMinuteDays('sina', stock, '/*header*/\nvar _x=(' + JSON.stringify(sina) + ');', now).get(today);
  for (const item of [s,q,day(today)]) {
    const meta = inspectMinuteDay(stock, today, item, ctx);
    assert.equal(item.bars[0].volumeLots, 2);
    assert.equal(meta.verifiedDailyVolumeLots, 241);
    assert.equal(meta.finalized, item !== q);
  }
  assert.equal(buildTimelineSeries(q.bars, { hasAmount: false }).timeline[0].vwap, 10);
  assert.equal(inspectMinuteDay(stock, today, { ...s, bars: s.bars.slice(0,-1) }, ctx).reason, 'incomplete');
  const requests = [];
  const source = new IntradaySources({ now: () => now, fetchImpl: async (url, init) => {
    requests.push(url);
    assert.equal(init.redirect, 'manual');
    return new Response('', { status: 502 });
  } });
  await source.collect(normalizeSymbol('sz399001','index'), { dates });
  assert.equal(requests.some(url => url.includes('sina')), false);
  assert.equal(requests.length, 2);
  requests.length = 0;
  await source.collect(normalizeSymbol('bj920002'), { dates });
  assert.equal(requests.some(url => url.includes('finance.qq')), false);
  assert.equal(requests.length, 2);
});

test('跨日仿射只使用已核验事件，未解释断点及 ETF 截断，单日原价', () => {
  for (const [ex, price, factor] of [['10派10元',9,1],['10送10股',5,2]]) {
    const prior = daily(dates[3]);
    const current = { ...daily(today), open: price, high: price, low: price, close: price, referencePrevClose: price };
    const raw = [prior, current];
    const snapshot = { valid: true, raw, adjusted: [{ ...current, date: prior.date },
      { ...current, exRightPreviousDate: prior.date, exRightDistribution: ex }] };
    const map = new Map(raw.map(b => [b.date,[{ ...b, volumeLots: 30, tradeDate: b.date, amount: 30000 }]]));
    const { bars, exRightTruncatedAt } = adjustMultiDayMinuteBars(map, snapshot, 'stock');
    assert.equal(exRightTruncatedAt, null);
    assert.equal(bars[0].close, price);
    assert.equal(bars[0].volumeLots, 30 * factor);
    assert.equal(bars[0].amount, 30000);
    assert.equal(adjustMultiDayMinuteBars(map, snapshot, 'etf').bars.length, 1);
    delete snapshot.adjusted[1].exRightDistribution;
    assert.equal(adjustMultiDayMinuteBars(map, snapshot, 'stock').exRightTruncatedAt, today);
    assert.equal(adjustMultiDayMinuteBars(new Map([[prior.date,map.get(prior.date)]]), snapshot, 'stock').bars[0].close, 10);
  }
});

test('历史补证按日隔离，第三票不能覆盖冲突，也不能忽视同批较晚出现的反证', async () => {
  const window = dates.slice(0, 3);
  const sources = new IntradaySources({ now: () => now, fetchImpl: async url => {
    if (url.includes('fqkline')) return Response.json({ code:0, data:{ sh688981:{
      day:window.map(d => [d,10,10,10,10,24100]) } } });
    if (url.includes('sina')) return Response.json(window.slice(0,2).map((day,i) => ({
      ...daily(day), day, high:i === 0 ? 10.5 : 10 })));
    return Response.json({ data:{ market:1, code:stock.code,
      klines:window.map((d,i) => d + ',10,10,' + (i === 1 ? 10.5 : 10) + ',10,241') } });
  } });
  const result = await sources.proveHistory(stock, window.map(daily));
  assert.equal(result.get(window[0]), null);
  assert.equal(result.get(window[1]), null);
  assert.deepEqual(result.get(window[2]), new Set(['tencent','eastmoney']));
  const days = parseMinuteDays('eastmoney',stock,east(dates.flatMap(rows),{name:'今日名称'}),now);
  assert.equal(days.get(today).name,'今日名称');
  assert.equal(days.get(window[0]).name,'');
});

test('历史逐日双源取证并排除其中一家不一致日，主库原样保留', async t => {
  const calls = [];
  const source = new IntradaySources({ now: () => now, fetchImpl: async url => {
    calls.push(url);
    if (url.includes('trends2')) return new Response(east(dates.flatMap(rows)));
    if (url.includes('fqkline')) return Response.json({ code: 0, data: { sh688981: { day: dates.map(date => [date,10,10,10,10,24100]) } } });
    if (url.includes('sina')) return Response.json(dates.map(date => ({ day: date, open: 10, close: 10,
      high: date === dates[0] ? 11 : 10, low: 10, volume: 24100 })));
    return new Response('', { status: 502 });
  } });
  const { store, archive, read } = setup(t, { sources: source });
  publish(store);
  const before = store.readMarketHistory(stock.tencentCode);
  await archive.archiveSymbol(stock, dates, new AbortController().signal);
  assert.equal(calls.filter(url => url.includes('trends2') && url.includes('ndays=5') && url.includes('iscr=0')).length, 1);
  assert.equal(read(dates[0]).meta.reason, 'proof_conflict');
  for (const date of dates.slice(1)) {
    assert.equal(read(date).meta.finalized, true);
    assert.deepEqual(read(date).meta.vendors, ['sina','tencent']);
  }
  assert.deepEqual(store.readMarketHistory(stock.tencentCode), before);
  assert.equal(archive.minutes.saveDayBars(stock, today, { ...day(today), bars: day(today).bars.slice(0,20) }, archive.context(stock)), false);
  assert.equal(read().bars.length, 240);
  const raw = dates.map(daily);
  raw[2].high = 10.5;
  publish(store, { raw, priceRevision: 2 });
  assert.equal(read(dates[2]).meta.finalized, false);
  assert.equal(read(dates[1]).meta.finalized, true);
  archive.holidays = () => ['2026-12-01'];
  assert.equal(read().meta.finalized, false);
  archive.holidays = () => [];
  store.recordMarketPriceConflicts(stock,'sandbox',[{ date: today, mode: 'raw' }]);
  assert.equal(read().meta.finalized, false);
});

test('日 K 延迟定稿只重验本地数据，切域即失效，单源不能解锁', async t => {
  const { archive, store, read } = setup(t);
  store.saveWatchItem({ ...stock, name: '中芯国际' });
  archive.minutes.saveDayBars(stock, today, day(today), archive.context(stock));
  assert.equal(read().meta.finalized, false);
  publish(store, { finalizedVendors: ['tencent','tencent'] });
  await Promise.resolve();
  assert.equal(read().meta.finalized, false);
  publish(store);
  await Promise.resolve();
  assert.equal(read().meta.finalized, true);
  assert.equal(archive.lastError, undefined);
  store.syncMarketMode('gateway');
  assert.equal(read().meta.finalized, false);
});

test('整日事务失败回滚，较早响应不覆盖，过期预览只读且清理包含自选', async t => {
  const { archive, read } = setup(t);
  const { minutes } = archive;
  const ctx = archive.context(stock);
  const base = { ...day(today),name:'当日简称' };
  minutes.saveDayBars(stock, today, base, ctx);
  assert.equal(minutes.saveDayBars(stock,today,{ ...base, capturedAt: now - 1 },ctx),false);
  minutes.db.exec("CREATE TRIGGER fail_midday BEFORE INSERT ON minute_bars WHEN NEW.minute=690 BEGIN SELECT RAISE(ABORT,'midday'); END");
  assert.throws(() => minutes.saveDayBars(stock,today,{ ...base,name:'*ST失败候选',capturedAt: now + 1 },ctx),/midday/);
  assert.equal(minutes.observedName(stock.tencentCode,today,ctx.domain),'当日简称');
  assert.equal(read().meta.capturedAt,now);
  assert.equal(read().bars.length,240);
  assert.equal((await minutes.previewPruneImpact(60,'2027-03-01')).estimatedRows, 242);
  assert.equal(read().bars.length,240);
  await minutes.pruneExpired(60,'2027-03-01');
  assert.equal(read(),null);
  assert.equal(minutes.observedName(stock.tencentCode,today,ctx.domain),undefined);
});

test('合并订阅，末位脱离才取消，取消后允许立即重试', async () => {
  const calls = [];
  const sources = new IntradaySources({ now: () => now, fetchImpl: (url,{ signal }) => {
    calls.push(signal);
    return new Promise((_,reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  const a = new AbortController(), b = new AbortController();
  const request = signal => sources.collect(stock, { dates, signal, mode:'chart' });
  const p1 = request(a.signal), p2 = request(b.signal);
  assert.equal(calls.length, 1);
  a.abort();
  await assert.rejects(p1, { name: 'AbortError' });
  assert.equal(calls[0].aborted, false);
  b.abort();
  await assert.rejects(p2, { name: 'AbortError' });
  assert.equal(calls[0].aborted, true);
  const retry = new AbortController();
  const next = request(retry.signal);
  assert.equal(calls.length,2);
  retry.abort();
  await assert.rejects(next, { name:'AbortError' });
  await sources.close();
});

test('调度忙时顺延，切域阻止在途归档落库', async t => {
  let busy = true, release;
  const sources = { collect: async () => {
    await new Promise(resolve => { release = resolve; });
    return new Map([[today, day(today)]]);
  }, close: async () => {} };
  const { archive, store, read } = setup(t, { busy: () => busy, sources });
  await archive.tick();
  assert.equal(release, undefined);
  busy = false;
  const task = archive.archiveSymbol(stock,[today],new AbortController().signal);
  store.syncMarketMode('gateway');
  release();
  assert.equal(await task,false);
  assert.equal(read(),null);
});

test('调度在 15:12 后按标的补档，缺槽不取历史证明，重复缺档只重试一次', async t => {
  let time = at('15:11'), busy = false, calls = 0;
  const sources = {
    async collect(sym, options) {
      calls++;
      assert.equal(sym.tencentCode, stock.tencentCode);
      const partial = day(dates[2]);
      partial.bars.pop();
      return new Map([[today,day(today)], [dates[2],partial]].filter(([date]) => options.dates.includes(date)));
    },
    proveHistory() { throw new Error('缺槽不应额外取证'); },
    async close() {}
  };
  const { archive, store, read } = setup(t,{ sources, now: () => time, busy: () => busy });
  store.db.exec('UPDATE watchlist SET enabled=0');
  store.saveWatchItem({ ...stock, name: '中芯国际' });
  publish(store);
  await archive.tick();
  assert.equal(calls, 0);
  time = at('15:12');
  busy = true;
  await archive.tick();
  assert.equal(calls, 0);
  busy = false;
  await archive.tick();
  assert.equal(archive.lastError, '');
  assert.equal(read().meta.finalized, true);
  assert.equal(read(dates[2]).meta.reason, 'incomplete');
  await archive.tick();
  assert.equal(calls, 1);
  time = at('15:28');
  await archive.tick();
  time = at('16:00');
  await archive.tick();
  assert.equal(calls, 2);
});

test('当日东财量价核对失败，选用新浪整日，不从残缺数据猜测 688 单位', async t => {
  const wrong = rows(today).map(s => s.replace(',1,1000,', ',0.01,10,'));
  const sina = SLOTS.map(m => ({ day: today + ' ' + clock(m) + ':00', open: 10, close: 10, high: 10, low: 10,
    volume: m === 571 ? 200 : 100, amount: m === 571 ? 2000 : 1000 }));
  const requests = [];
  const sources = new IntradaySources({ now: () => now, fetchImpl: async url => {
    requests.push(url);
    return new Response(url.includes('sina') ? 'var _x=(' + JSON.stringify(sina) + ');' : east(wrong));
  } });
  const { archive, store, read } = setup(t, { sources });
  publish(store);
  assert.equal(await archive.archiveSymbol(stock,[today],new AbortController().signal),true);
  assert.equal(requests.length,2);
  assert.ok(read().bars.every(b => b.source === 'sina'));
  assert.equal(read().meta.finalized,true);
  store.syncMarketMode('gateway');
  assert.equal(archive.minutes.saveDayBars(stock,today,day(today),archive.context(stock)),false);
  assert.equal(read().meta.source,'sina');
  assert.equal(read().meta.finalized,false);
});

test('停机取消归档中的上游请求，等待在途调度后关库', async () => {
  const store = new FinancialStore(':memory:');
  store.syncMarketMode('sandbox');
  let upstream;
  const sources = new IntradaySources({ now: () => now, fetchImpl: (url,{signal}) => {
    upstream = signal;
    return new Promise((_,reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  const archive = new IntradayArchive(':memory:',store,{ holidays: () => [], busy: () => false, now: () => now, sources });
  try {
    const pending = archive.tick();
    assert.equal(upstream.aborted,false);
    await archive.close();
    await pending;
    assert.equal(upstream.aborted,true);
    assert.equal(archive.minutes.db.isOpen,false);
    upstream = null;
    await archive.tick();
    assert.equal(upstream,null);
  } finally { store.close(); }
});

test('临时目录应用关闭回收派生库和 WAL，主库不新增分钟表',async () => {
  const root = await mkdtemp(join(tmpdir(),'finsoft-minute-'));
  try {
    const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true });
    try {
      assert.equal(app.scanner.enabled,false);
      assert.ok((await readdir(root)).includes('finsoft-intraday.sqlite'));
      assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='minute_bars'").get().n,0);
      assert.equal(app.intraday.minutes.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    } finally { await app.close(); }
    assert.equal((await readdir(root)).some(file => file.startsWith('finsoft-intraday.sqlite-')),false);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('新浪 1m 在 14:57 与 15:00 均返回后自动零量补齐 14:58/14:59 集合竞价空槽，盘中不提前伪造', async t => {
  const sinaJson = list => 'var _x=(' + JSON.stringify(list.map(m => {
    const hh = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    const c = m === 900 ? 10.05 : 10;
    return { day: `${today} ${hh}:${mm}:00`, open: 10, high: m === 900 ? 10.05 : 10, low: 10, close: c, volume: 10000, amount: c * 10000 };
  })) + ');';
  // 收盘后新浪省略 14:58(898)、14:59(899)，仅给 238 根 -> 自动补满 240 根并可通过日线对账定稿
  const fullMinus2 = SLOTS.filter(m => m !== 898 && m !== 899);
  const parsed = parseMinuteDays('sina', stock, sinaJson(fullMinus2), Date.parse(today + 'T15:10:00+08:00')).get(today);
  assert.equal(parsed.bars.length, 240);
  const b898 = parsed.bars.find(b => b.minute === 898);
  const b899 = parsed.bars.find(b => b.minute === 899);
  assert.equal(b898.close, 10);
  assert.equal(b898.volumeLots, 0);
  assert.equal(b898.amount, 0);
  assert.equal(b899.close, 10);
  assert.equal(b899.volumeLots, 0);
  assert.equal(b899.amount, 0);

  // 可与主库双源日线完整对账定稿（总成交量 238 * 100 = 23800 手，open=10, high=10.05, low=10, close=10.05）
  const { store, archive } = setup(t);
  const raw = [{ date: today, open: 10, high: 10.05, low: 10, close: 10.05, volume: 23800 }];
  store.publishMarketHistory(stock, { kind: 'stock', raw, adjusted: raw, sources: ['sina', 'sina'],
    priceRevision: 1, proofCalendar: '[]', finalizedVendors: ['tencent', 'sina'], finalizedDate: today, revisionDates: [] });
  const ctx = archive.context(stock);
  assert.equal(archive.minutes.saveDayBars(stock, today, parsed, ctx), true);
  assert.equal(archive.minutes.readDay(stock, today, ctx).meta.finalized, true);

  // 14:58 尚未到 15:00 时，严禁提前补出 14:58/14:59
  const intraday = SLOTS.filter(m => m <= 897);
  const live = parseMinuteDays('sina', stock, sinaJson(intraday), Date.parse(today + 'T14:58:00+08:00')).get(today);
  assert.equal(live.bars.length, 237);
  assert.equal(live.bars.some(b => b.minute === 898 || b.minute === 899), false);

  // 缺少 14:57 也不得凭空补槽
  const missing897 = SLOTS.filter(m => m !== 897 && m !== 898 && m !== 899);
  const partial = parseMinuteDays('sina', stock, sinaJson(missing897), Date.parse(today + 'T15:10:00+08:00')).get(today);
  assert.equal(partial.bars.length, 237);
});
