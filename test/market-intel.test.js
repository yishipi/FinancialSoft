import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { normalizeSymbol } from '../src/input.js';
import { recentDates,volumeRatio } from '../src/sectorTrend.js';
import { fixture,pulse,end,time } from './intel-fixture.js';

const dates = recentDates(end,6);
const row = (tradeDate,code,pctChange) => ({ tradeDate,code,name:'同名',pctChange,
  mainNetInflow:10,upRatio:56,dataObservedAt:time(tradeDate,'15:00'),evidenceTier:'vendor_close' });
const config = { hithink:{ enabled:true,baseUrl:'https://fixture.invalid',apiKey:'test' } };

test('OCR R4 同花顺部分更正按最新两日收盘重算，断日不回用旧百分比',async t=>{
  const {intel} = await fixture(t);
  const capture = rows=>intel.store.capture({source:'hithink',rows,expectedCount:2,capturedAt:time(end)});
  const daily = (date,close,code='A')=>({...row(date,code,5),close,revisionBasis:'ths_1d'});
  capture([daily(dates.at(-2),100),daily(end,105),daily(end,105,'B')]);
  assert.deepEqual(intel.read(1).sectorTrends.strong.map(r=>r.code),['A']);
  capture([daily(dates.at(-2),110)]);
  const result = intel.read(1).sectorTrends;
  assert.equal(result.strong.length,0);
  assert.equal(result.weak[0].returnPct,-4.54545455);
});

test('OCR R5 末日完整但单行业少一天仍会补采，持续缺失不反复请求',async t=>{
  const {intel,store,client} = await fixture(t);
  store.saveSettings(config);
  const codes = ['881101.TI','881102.TI'], window = recentDates(end,11);
  const days = code => window.filter((_,i)=>code===codes[0] || i!==8);
  const rows = codes.flatMap(code=>days(code).map(d=>({...row(d,code,null),close:100,revisionBasis:'ths_1d'})));
  intel.store.capture({source:'hithink',rows,expectedCount:2,capturedAt:time(end)});
  let calls = 0;
  client.getData = async (_,path)=>{
    if (path.includes('catalog')) return {item:codes.map(thscode=>({thscode,name:thscode}))};
    if (path.includes('flash')) return {items:[]};
    calls++;
    return {item:codes.map(thscode=>({thscode,item:days(thscode).map(d=>({
      date_ms:time(d,'00:00'),open_price:100,high_price:101,low_price:99,close_price:100
    }))}))};
  };
  for(let i=0;i<4;i++) await intel.tick();
  assert.equal(calls,2);
  assert.equal(intel.status().lastError,null);
});

test('T4.1 连续交易日累计、资金、超额与量能从同一截止日出发',async t => {
  const { intel,get } = await fixture(t);
  const rows = [];
  for (const [i,date] of dates.entries()) {
    intel.store.putPulse(pulse(date,{ totalAmountYi:i===5?200:100 }));
    rows.push(row(date,'A',i===4?0:2),row(date,'B',-1),row(date,'C',0));
    if (i!==3) rows.push(row(date,'D',8));
    rows.push({ ...row(date,'E',1),mainNetInflow:i===1?null:0 });
    rows.push({ ...row(date,'F',null),close:100+i });
  }
  const capture = { source:'hithink',rows,expectedCount:6,capturedAt:time(end) };
  intel.store.capture(capture);
  intel.store.capture({ ...capture,source:'eastmoney',rows:[row(dates[3],'D',9)] });
  intel.store.capture({ ...capture,rows:[{ ...row(end,'A',2),mainNetInflow:null,upRatio:null },
    { ...row(end,'B',99),evidenceTier:'intraday_obs' },row(end,'X',4)].map(r => r.code==='X'?{...r,tradeDate:''}:r) });
  const { pulseSeries,sectorTrends:r,volumeRatio5 } = await (await get('/api/market/intel?window=5')).json();
  assert.equal(volumeRatio5,2);
  assert.equal(volumeRatio(pulseSeries.slice(1),end),null);
  assert.equal(volumeRatio([...pulseSeries.slice(0,5),pulse(end,{finalized:false})],end),null);
  assert.deepEqual(r.strong.map(v=>v.code),['A','E','F']);
  assert.deepEqual(r.weak.map(v=>v.code),['B']);
  assert.equal(r.strong[0].streak,1);
  assert.equal(r.weak[0].streak,-5);
  assert.equal(r.strong[0].mainNetInflow5,50);
  assert.equal(r.strong[0].upRatio,56);
  assert.equal(r.strong[1].mainNetInflow5,null);
  assert.equal(r.strong[2].returnPct,5);
  assert.equal(r.strong[1].excessPctPoints,0);
  assert.equal(intel.read(1).sectorTrends.strong[0].code,'D');
  assert.equal(intel.read(3).sectorTrends.strong[0].code,'A');
  assert.equal((await get('/api/market/intel?window=2')).status,400);
  assert.equal(intel.store.putPulse(pulse(end,{finalized:false})),false);
  assert.equal(intel.store.putPulse(pulse(end,{observedAt:time(end,'14:59')})),false);
  assert.equal(intel.store.putPulse(pulse(end,{historyRevision:0})),false);
  intel.store.putPulse(pulse(end,{domain:'gateway',shClose:10}));
  assert.equal(intel.read().pulseSeries.at(-1).shClose,3000);
});

test('T4.2 补采 .TI 每批十只，拒绝未收盘日，快讯冷却、合并、空结果、失败保留与只读',async t => {
  const { intel,store,get,post,clock,setTime,client } = await fixture(t);
  assert.equal(intel.status().hithinkConfigured,false);
  const refresh = () => post('/api/market/news/refresh',{});
  assert.equal((await (await refresh()).json()).missingReason,'not_configured');
  store.saveSettings(config);
  const batches = [], catalog = Array.from({length:12},(_,i)=>({ thscode:(881101+i)+'.TI',name:'行业'+i }));
  let newsCalls = 0, mode = 'empty';
  client.getData = async (cfg,path,params,opts) => {
    assert.equal(opts.priority,'low');
    if (path.includes('catalog')) return { item:catalog };
    if (path.includes('flash')) {
      newsCalls++;
      await new Promise(resolve => setTimeout(resolve,30));
      if (mode==='fail') throw new Error('fixture');
      return { items:mode==='empty'?[]:[{ id:'F1',title:'测试快讯',create_time_ms:clock()-1000 }] };
    }
    const batch = params.thscodes.split(',');
    batches.push(batch.length);
    return { item:batch.map(thscode => ({ thscode,item:recentDates('2026-12-21',12).map((d,i) => ({
      date_ms:time(d,'00:00'),open_price:100,close_price:100+i,high_price:120,low_price:99 })) })) };
  };
  await intel.tick();
  assert.deepEqual(batches,[10,2]);
  assert.equal(intel.read().sectorTrends.validCount,12);
  assert.equal(intel.read().sectorTrends.strong[0].evidenceTier,'vendor_close');
  assert.equal(intel.read().sectorTrends.strong[0].mainNetInflow5,null);
  assert.equal(intel.store.sectors('2026-12-21',end).run,undefined);
  assert.equal(intel.read().news.lastSuccessAt,clock());
  assert.equal((await refresh()).status,429);
  mode='normal';
  setTime(clock()+31000);
  const sync = await Promise.all([refresh(),refresh()]);
  assert.deepEqual(sync.map(r=>r.status),[200,200]);
  assert.equal(newsCalls,2);
  const success = clock();
  mode='fail';
  setTime(clock()+31000);
  const cached = await (await refresh()).json();
  assert.equal(cached.lastSuccessAt,success);
  assert.equal(cached.status,'unavailable');
  assert.equal(cached.items[0].effectiveTradeDate,'2026-12-21');
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  await get('/api/market/intel');
  await get('/api/state?health=1');
  assert.equal(newsCalls,3);
  assert.equal(changes(),before);
  const item = { source:'hithink',publishedAt:clock(),effectiveTradeDate:end,title:'公告',summary:'' };
  for (const scope of ['600519.SH','000001.SZ']) {
    intel.store.sync('notice',scope,[{...item,symbols:[scope]},{...item,vendorId:'shared',symbols:[scope]}],clock());
  }
  const notices = intel.store.news('notice','all',clock()).items;
  assert.equal(notices.length,3);
  assert.equal(notices.find(n => n.id.endsWith(':shared')).symbols.length,2);
});

test('T4.2 派生库持锁不阻塞扫盘，接受的收盘观测才入库，休市重扫不改写',async t => {
  const { root,intel,store,scanner,intraday,clock,setTime,get } = await fixture(t);
  const index = normalizeSymbol('sh000001');
  const shKline = recentDates(end,85).map(date=>({ date,open:3000,high:3010,low:2990,close:3000,volume:10000 }));
  store.db.exec('UPDATE watchlist SET enabled=0');
  store.publishMarketHistory(index,{ kind:'index',raw:shKline,adjusted:shKline,priceRevision:1,revisionDates:[],
    proofCalendar:intraday.context(index).calendar,finalizedDate:end,finalizedVendors:['tencent','sina'],sources:['tencent','tencent'] });
  scanner.collector.collectMarketOverview = async () => ({
    capturedAt:new Date(clock()).toISOString(),marketDate:end,marketDateSource:'live_quote',totalAmount:0,
    shKline,marketHistoryRevision:1,marketHistoryLastDate:end,
    indices:[{ ...shKline.at(-1),secid:index.secid,code:index.code,price:3000,pctChange:0,
      quoteDate:end,quoteObservedAt:time(end,'15:00') }] });
  const lock = new DatabaseSync(join(root,'finsoft-intel.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    const start = performance.now();
    assert.deepEqual((await scanner.scanNow()).errors,[]);
    assert.equal((await get('/api/market/intel')).status,200);
    assert.ok(performance.now()-start < 1500);
    assert.equal(intel.read().pulseSeries.length,0);
  } finally { lock.close(); }
  await scanner.scanNow();
  const [p] = intel.read().pulseSeries;
  assert.equal(p.tradeDate,end);
  assert.equal(p.totalAmountYi,null);
  assert.equal(p.upCount,null);
  setTime(time('2026-12-19'));
  await scanner.scanNow();
  assert.deepEqual(intel.read().pulseSeries,[p]);
});
