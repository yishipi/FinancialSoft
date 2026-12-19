import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { FinancialStore } from '../src/store.js';
import { MarketHistory } from '../src/market/history.js';
import { minuteContext } from '../src/intradayStore.js';
import { createHash } from 'node:crypto';
import { IntradayArchive } from '../src/intradayArchive.js';
import { SLOTS } from '../src/intradayResample.js';
import { replayMinutes, summarizeReplay } from '../src/intradayReplay.js';
import { frozenReplaySummary, intradayReplayQuery, pairedReplaySample, preparePairedSample } from '../src/intradayReplayService.js';
import { summarizeAdmission, explorationReport, researchCoverage } from '../scripts/accept-intraday-vwap.mjs';
import { researchDaily, researchDates, researchWriter, saveResearchQuote } from '../scripts/intraday-research-archive.mjs';
import { plan, warmupEvidence } from '../scripts/intraday-research-plan.mjs';
import { detectMarketRegimeHMM } from '../src/shortTermMath.js';
import { parseTencentQuotePayload, SandboxMarketCollector } from '../src/marketData.js';
import { analyzeTarget } from '../src/analyzer.js';
import { latestCompletedTradingDate, parseHolidays } from '../src/tradingClock.js';
import { amplitudeWindow, computeRollingAmplitude, computeVerifiedQuoteVwap, intradayEvidence } from '../src/intradayT0.js';
import { computeT0HistoricalStats, evaluateT0Suitability, T0SuitabilityHistoryCache } from '../src/intradaySuitability.js';
import { finalizedTestHistory } from './fixtures/published-daily.mjs';

const date = '2026-12-18';
const at = time => Date.parse(date + 'T' + time + ':00+08:00');
const now = at('10:30');
const stock = normalizeSymbol('sh600789');
const item = { ...stock, id: 'a', name: '样本', enabled: true, decisionRevision: 3, positionStatus: 'holding', holdingShares: 1000 };
const history = [];
let cursor = date;
for (let i = 0; i < 32; i++) {
  cursor = latestCompletedTradingDate(Date.parse(cursor + 'T09:00:00+08:00'));
  history.unshift({ date: cursor, open: 10, high: 10.2, low: 9.8, close: 10, volume: 240000 });
}
const snapshot = (raw = history, adjusted = raw) => finalizedTestHistory({ raw, adjusted, kind: 'stock', valid: true,
  sources: ['sina','sina'], priceRevision: 1, revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] });
const stats = computeT0HistoricalStats({ symbol: stock, history: snapshot(), holidays: [] });
const grade = (extra = {}) => evaluateT0Suitability({ symbol: stock, watchItem: item, historicalStats: stats, now, holidays: [], ...extra });
const near = (a,b) => assert.ok(Math.abs(a-b) < 1e-8, a + ' != ' + b);

function tencent(symbol, detail, lots = 5000) {
  const fields = [];
  Object.assign(fields, { 1:'测试股份',2:symbol.code,3:10,4:10,5:10,6:lots,30:'20261218103000',33:10.2,34:9.8,35:detail,37:500 });
  return parseTencentQuotePayload(fields.join('~'), '', symbol.code, symbol.kind);
}

test('T1.1 独立腾讯金额与股/手单位，资金流临界评分不变', async t => {
  for (const code of ['sh688981','sh601319','sz300627','sh512880','bj920001']) {
    const sym = normalizeSymbol(code);
    const volume = code === 'sh688981' ? 500000 : 5000;
    const quote = tencent(sym, '10/' + volume + '/5004800', volume);
    assert.equal(quote.amount, 5000000);
    const sina = { source:'sina-sandbox', volume:5000, amount:5004800, low:9.8, high:10.2 };
    assert.deepEqual(computeVerifiedQuoteVwap(quote,sym),computeVerifiedQuoteVwap(sina,sym));
    assert.equal(computeVerifiedQuoteVwap(quote,sym).vwap,10.0096);
  }
  for (const invalid of ['10/4999/5004800','10/5000/6000000','10/5000/NaN'])
    assert.equal(computeVerifiedQuoteVwap(tencent(stock,invalid),stock).reason,'amount_conflict');
  const gateway = { source:'gateway-tencent', amount:4990000, volume:5000, low:9.8, high:10.2 };
  assert.equal(computeVerifiedQuoteVwap(gateway,stock).reason,'wan_precision_insufficient');
  assert.equal(computeVerifiedQuoteVwap(gateway,{kind:'index'}).reason,'index_excluded');
  assert.equal(computeVerifiedQuoteVwap({...gateway,source:'unknown'},stock).reason,'unknown_volume_unit');
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const collector = new SandboxMarketCollector(null, store, { marketMode:'direct', now:()=>now });
  collector.fetchMainFlow = async () => ({ mainNetInflow:399800, quoteDate:date, quoteObservedAt:now });
  collector.fetchAnnouncementsCached = async () => [];
  collector.history.read = async (_ctx,_sym,_limit,opts) => opts.useSnapshot ? opts.useSnapshot(snapshot()) : snapshot();
  async function run(detail) {
    collector.fetchQuoteWithFallback = async () => tencent(stock,detail);
    const bundle = await collector.collectTargetBundle({...stock, name:item.name,positionStatus:'flat'});
    assert.equal(bundle.quote.mainNetRatio,8);
    return analyzeTarget(bundle,null,store.settings());
  }
  const old = await run(''), precise = await run('10/5000/5004800');
  for (const k of ['score','action','dimensions','shortTerm','reasons','risks']) assert.deepEqual(precise[k],old[k]);
});

test('T1.2 先配前收，原价派现、零量和未知量分开，盘中证据截至 T-1', () => {
  const raw = history.slice(-11);
  const final = {date,open:9,low:8.82,high:9.18,close:9,referencePrevClose:9,volume:100};
  const adjusted = raw.map(b => ({...b, open:9,high:9.2,low:8.8,close:9}));
  const h = snapshot([...raw,final],[...adjusted,{...final,exRightPreviousDate:raw.at(-1).date,exRightDistribution:'10派10元'}]);
  const amp = amplitudeWindow(h,'stock',[],date);
  near(amp.avgAmpPct,4);
  near(amplitudeWindow(h,'stock',[]).prevAmpPct,4);
  const ev = intradayEvidence(item,{ rawAmplitude:amp,quote:tencent(stock,'10/5000/5004800'),dailyKline:adjusted },{});
  assert.equal(ev.avgAmpAsOfDate,raw.at(-1).date);
  assert.equal(ev.avgAmp10dPct,stats.amp.avgAmpPct);
  assert.equal(ev.quote.vwap,10.0096);
  const short = computeRollingAmplitude([...raw.slice(0,4),{...raw[4],volume:0},{...raw[5],volume:null}]);
  assert.deepEqual([short.sampleDays,short.suspendedCount,short.missingVolumeCount,short.avgAmpPct],[4,1,1,null]);
});

test('T1.3 交易费、零费用 ETF、锁仓和固定窗口流动性', () => {
  const cheap = grade({ watchItem:{...item,holdingShares:100}, historicalStats:{...stats,lastRawClose:1} });
  near(cheap.effectiveRoundTripCostPct,10.24995);
  assert.equal(cheap.grade,'unsuitable');
  assert.ok(cheap.minCommissionImpact);
  const etf = normalizeSymbol('sh512880');
  const free = grade({symbol:etf,watchItem:{...item,...etf},settings:{tradingCosts:{commissionRate:0,minCommission:0,slippageRate:0}}});
  assert.deepEqual([free.zeroCost,free.ampToCostRatio,free.factors.cost,free.grade,free.missingFactors],[true,null,100,'suitable',[]]);
  const star = normalizeSymbol('sh688981');
  assert.equal(grade({symbol:star,watchItem:{...item,...star,holdingShares:300}}).sampleShares,300);
  assert.equal(grade({watchItem:{...item,sellableShares:0}}).sampleShares,500);
  const h = snapshot(history.map((b,i)=>({...b,volume:i>=26 ? null : 24000000})));
  const limited = computeT0HistoricalStats({symbol:star,history:{...h,sources:['tencent']},holidays:[]});
  assert.equal(limited.liquidityValidDays,4);
  assert.equal(limited.avgAmount10dYuan,null);
  assert.equal(grade({historicalStats:limited}).grade,'cautious');
  const prior = history.slice(-10).map(b=>({...b,volume:24000000}));
  const post = {date,open:5,high:5.1,low:4.9,close:5,referencePrevClose:5,volume:48000000};
  const adjusted = prior.map(b=>({...b,open:5,high:5.1,low:4.9,close:5}));
  const split = snapshot([...prior,post],[...adjusted,{...post,exRightPreviousDate:prior.at(-1).date,exRightDistribution:'10送10股'}]);
  split.sources=['tencent'];
  const starStats=computeT0HistoricalStats({symbol:star,history:split,holidays:[]});
  near(starStats.avgAmount10dYuan,240000000);
  near(starStats.amp.avgAmpPct,4);
});

test('T1.4 仅有效实时报价参与换手率和费用，过期及暂停回退定稿', () => {
  const signal = { quoteCurrent:true, price:11,levels:{watchId:item.id,decisionRevision:3,quoteObservedAt:now,
    quoteDate:date,reviewEvidence:{turnoverRate:1.5}} };
  assert.equal(grade({signal}).turnoverRatePct,6);
  assert.equal(grade({signal:{...signal,levels:{...signal.levels,quoteObservedAt:at('09:35')}},now:at('09:35')}).turnoverRatePct,null);
  for (const change of [{now:at('10:36')},{now:at('15:05')},{marketPaused:true},{targetPaused:true},
    {signal:{...signal,quoteCurrent:false,referenceQuoteCurrent:true}},{signal:{...signal,levels:{...signal.levels,decisionRevision:4}}}]) {
    const s = grade({signal,...change});
    assert.deepEqual([s.refPrice,s.priceBasis,s.turnoverRatePct],[10,'historical_close',null]);
  }
});

test('T1.5 分段及不可评估门禁', () => {
  for (const patch of [{enabled:false},{name:'*ST测试'},{valuationBasisPending:true},{pendingValuationRebaseDate:date}])
    assert.equal(grade({watchItem:{...item,...patch}}).grade,'unavailable');
  assert.equal(grade({historicalStats:null}).score,null);
  for (const [avg,points] of [[4.5,100],[6,100],[7,90],[8,80]]) {
    assert.equal(grade({historicalStats:{...stats,amp:{...stats.amp,avgAmpPct:avg}}}).factors.amp,points);
  }
  const etf = normalizeSymbol('sh512880');
  for (const [avg,points] of [[3,100],[4,100],[4.5,90],[5,80]]) {
    assert.equal(grade({symbol:etf,watchItem:{...item,...etf},historicalStats:{...stats,amp:{...stats.amp,avgAmpPct:avg}}}).factors.amp,points);
  }
  for (const [turnoverRate,points] of [[5,65],[5.625,50],[6.25,35]]) {
    const signal={price:10,quoteCurrent:true,levels:{watchId:item.id,decisionRevision:3,quoteObservedAt:now,quoteDate:date,reviewEvidence:{turnoverRate}}};
    assert.equal(grade({signal}).factors.tr,points);
  }
});

test('OCR R6 科创板跨源补量逐柱换算，分钟对账与流动性均使用手数',async t=>{
  const sym = normalizeSymbol('sh688981');
  for (const [vendor,volume,source,fill] of [['sina',240000,'tencent',24000000],['tencent',24000000,'eastmoney',240000]]) {
    const store = new FinancialStore(':memory:');
    t.after(()=>store.close());
    store.syncMarketMode('sandbox');
    const raw = [11,14,15,16,17,18].map(d=>({date:'2026-12-'+d,open:10,high:10.2,low:9.8,close:10,volume:d===18?null:volume}));
    const holidays = parseHolidays(store.settings().holidays);
    store.publishMarketHistory(sym,finalizedTestHistory({kind:'stock',raw,adjusted:raw,sources:[vendor,'tencent'],
      checkedDate:date,checkedAfterClose:true,priceRevision:1,revisionDates:[],calendarRevisionDates:[],highRevisionDates:[]},holidays));
    const market = new MarketHistory(store,()=>at('15:10'),[]);
    const quote = {quoteDate:date,quoteObservedAt:at('15:00'),source:source+'-sandbox',
      price:10,open:10,prevClose:10,low:9.8,high:10.2,volume:fill};
    const cold = new MarketHistory(store,()=>at('15:10'),[vendor,source].map(id=>({
      id,supports:()=>true,bars:async()=>raw
    })));
    const staged = await cold.stage({},sym,6,{quote,requireCurrent:true});
    assert.equal(staged.raw.at(-1).volumeVendor,source);
    assert.equal(computeT0HistoricalStats({symbol:sym,history:staged,holidays}).avgAmount10dYuan,240000000);
    const updated = await market.read(null,sym,6,{quote});
    assert.equal(updated.raw.at(-1).volumeVendor,source);
    assert.equal(minuteContext(store,sym,at('15:10'),holidays).forDate(date).volume,240000);
    assert.equal(computeT0HistoricalStats({symbol:sym,history:updated,holidays}).avgAmount10dYuan,240000000);
  }
});

test('OCR R7 同价同量但新增仲裁，暖态适配度必须与冷读一致',t=>{
  const sym = normalizeSymbol('sh688981');
  const store = new FinancialStore(':memory:');
  t.after(()=>store.close());
  store.syncMarketMode('sandbox');
  const cache = new T0SuitabilityHistoryCache();
  const raw = history.slice(-6);
  store.publishMarketHistory(sym,snapshot(raw));
  assert.equal(cache.get(store,sym,now,[]).liquidityValidDays,5);
  const revised = raw.with(-1,{...raw.at(-1),volumeResolution:{vendors:['sina','eastmoney'],dissentingRawVendors:['tencent']}});
  store.publishMarketHistory(sym,snapshot(revised));
  const warm = cache.get(store,sym,now,[]);
  assert.equal(warm.liquidityValidDays,4);
  assert.equal(warm.avgAmount10dYuan,null);
  assert.deepEqual(warm,new T0SuitabilityHistoryCache().get(store,sym,now,[]));
});

test('T1.6 原价起点前移即重算，暖态零额外读库，失去证明停止显示', t => {
  const store = new FinancialStore(':memory:');
  t.after(()=>store.close());
  store.syncMarketMode('sandbox');
  const cache = new T0SuitabilityHistoryCache();
  const run = () => cache.get(store,stock,now,[]);
  const reads = t.mock.method(store,'readMarketHistory');
  for (const n of [5,6,11]) {
    store.publishMarketHistory(stock,snapshot(history.slice(-n)));
    reads.mock.resetCalls();
    assert.equal(run().ready,n>=6);
    if (n>=6) assert.equal(run().amp.sampleDays,n-1);
    run();
    assert.equal(reads.mock.callCount(),1);
  }
  assert.equal(cache.get(store,stock,at('15:05'),[]),null);
  store.publishMarketHistory(stock,{...snapshot(),finalizedVendors:['sina']});
  assert.equal(run(),null);
});

async function fixture(t, clock = now) {
  const root = await mkdtemp(join(tmpdir(),'finsoft-suit-'));
  const app = await startApp({ root, port:0,autoSchedule:false,autoDailyReview:false,collectorFactory:()=>({now:()=>clock}),
    intradayFetch: async()=>new Response('',{status:502}) });
  t.after(async()=>{await app.close(); await rm(root,{recursive:true,force:true});});
  const headers = {Origin:app.origin,'Content-Type':'application/json'};
  const session = await fetch(app.origin+'/api/session',{method:'POST',headers,body:JSON.stringify({token:new URL(app.launchUrl).hash.split('=')[1]})});
  assert.equal(session.status,200);
  headers.Authorization = 'Bearer '+(await session.json()).session;
  const get = async path => {
    const res = await fetch(app.origin+path,{headers});
    assert.equal(res.status,200);
    return res.json();
  };
  const add = sym => {
    const row = app.store.saveWatchItem({...sym,name:'体检样本'});
    app.store.publishMarketHistory(sym,finalizedTestHistory(snapshot(),parseHolidays(app.store.settings().holidays)));
    return row;
  };
  return {...app,get,add};
}

test('T1.6 20/100/300 只的状态接口冷暖读库与全量/健康态一致', async t => {
  for (const n of [20,100,300]) {
    const {store,get,add} = await fixture(t);
    const rows=[];
    const reads=t.mock.method(store,'readMarketHistory');
    while(rows.length<n) rows.push(add(normalizeSymbol('sh'+(601000+rows.length))));
    const measure = async path => {
      reads.mock.resetCalls();
      const begin=performance.now();
      const state=await get(path);
      const ms=Math.round(performance.now()-begin);
      const count=reads.mock.callCount();
      const extra=reads.mock.calls.filter(call=>call.stack.stack.includes('T0SuitabilityHistoryCache.get')).length;
      return {state,count,extra,ms};
    };
    const cold=await measure('/api/state');
    const warm=await measure('/api/state');
    const health=await measure('/api/state?health=1');
    t.diagnostic(JSON.stringify({n,cold:cold.ms,warm:warm.ms,health:health.ms,reads:[cold.count,warm.count,health.count],
      suitabilityReads:[cold.extra,warm.extra,health.extra]}));
    assert.equal(cold.extra,n);
    assert.equal(warm.extra,0);
    assert.equal(health.extra,0);
    assert.ok(health.state.capabilities.intradayT0Suitability);
    const ratings = data => data.watchlist.map(w=>w.t0Suitability);
    assert.deepEqual(ratings(warm.state),ratings(health.state));
    assert.equal(ratings(health.state).filter(r=>r.grade==='suitable').length,n);
  }
});

test('T1.7 自选与抽屉只读体检，旧能力位隐藏', {skip:process.env.FINSOFT_BROWSER_TESTS!=='1'},async t=>{
  const {sandbox,issueLaunchUrl,add}=await fixture(t);
  const row=add(stock);
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({executablePath:sandbox.findChrome(),headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(7000);
  let compatible=true;
  await page.route('**/api/state*',async route=>{
    const response=await route.fetch();
    const json=await response.json();
    if(!compatible) delete json.capabilities.intradayT0Suitability;
    await route.fulfill({response,json});
  });
  for(const enabled of [true,false]){
    compatible=enabled;
    await page.goto('about:blank');
    await page.goto(issueLaunchUrl());
    await page.locator('nav [data-view=watchlist]').click();
    const name=page.locator('button.stock-name[data-detail-watch="'+row.id+'"]');
    await name.waitFor();
    assert.equal(await page.locator('.t0-suit').count(),Number(enabled));
    await name.click();
    await page.locator('[data-live] .drawer-hero').waitFor();
    assert.equal(await page.locator('.t0-check').count(),Number(enabled));
    assert.equal(await page.locator('.t0-check [style]').count(),0);
  }
  await page.unrouteAll({behavior:'wait'});
  await page.close();
});

const narrow = [...history.slice(0,-1),{...history.at(-1), high:10.05,low:9.95}];
const fees = {commissionRate:0.00025,minCommission:5,slippageRate:0.001,stampDutyRate:0.0005};
const base = { symbol:stock,policy:'core_t0',shares:1000,baseShares:1000,targetSpreadPct:0.8,feeSnapshot:fees,
  tradeDate:date,history:narrow,benchmark:history,referencePrice:10,limits:{limitUp:11,limitDown:9} };
const enabled = {...base,vwapReversion:true,avgAmp10dPct:3.7,ampBasisVersion:1};
const flat = price => ({open:price,high:price,low:price,close:price,amount:price*100000});
function minutes(patches = {}) {
  return SLOTS.map(minute=>({tradeDate:date,minute,source:'eastmoney',volumeLots:1000,...flat(10),...patches[minute]}));
}
// 触发前累计均价恰为 10 元，极值在上一槽，委托只能在下一槽开盘成交。
function turning(m=600, close=10.13) {
  return close>10 ? {
    571:{high:10.12,low:9.88},
    [m-1]:{high:10.18,close:10.16},
    [m]:{open:10.15,high:10.16,close},
    [m+1]:flat(close)
  } : {
    571:{high:10.12,low:9.88},
    [m-1]:{low:9.82,close:9.84},
    [m]:{open:9.85,low:9.84,close},
    [m+1]:flat(close)
  };
}

test('T2.1 240 个物理前缀与未来扰动不改变已提交的委托、撮合与阻断',()=>{
  const bars=minutes({...turning(),603:{...flat(10),volumeLots:0,amount:0}});
  const full=replayMinutes(enabled,bars);
  assert.ok(full.orders.length>=2 && full.markers.length && full.blocked.length);
  for (const [i,m] of SLOTS.entries()) {
    const truncated=bars.slice(0,i+1);
    const changed=truncated.concat(bars.slice(i+1).map(b=>({...b,...flat(11),amount:100,volumeLots:1})));
    const actual=replayMinutes(enabled,truncated);
    const altered=replayMinutes(enabled,changed);
    for(const key of ['orders','markers','blocked']){
      const prefix = data => data[key].filter(row=>(row.minute ?? row.signalMinute)<=m);
      assert.deepEqual(actual[key],prefix(full));
      assert.deepEqual(actual[key],prefix(altered));
    }
  }
});

test('T2.2 0.9% 边界进入现金流判定，双向按股数、最低佣金和目标价决定',()=>{
  for(const shares of [100,1000]){
    const input={...enabled,shares};
    const edge=replayMinutes(input,minutes(turning(600,10.09)),600);
    assert.equal(edge.skippedVwapTargetUnreachable,1);
    assert.equal(edge.orders.length,0);
    const below=replayMinutes(input,minutes(turning(600,10.08)),600);
    assert.equal(below.vwapSignals,0);
    for (const close of [10.13,9.87]){
      const r=replayMinutes(input,minutes(turning(600,close)),600);
      assert.equal(r.vwapSignals,1);
      assert.equal(r.skippedVwapTargetUnreachable,Number(shares===100));
      assert.equal(r.orders.length,Number(shares===1000));
      if(shares===1000) assert.equal(r.orders[0].action,close>10?'t_sell':'t_buy');
    }
  }
});

test('T2.3 逐柱金额冲突不能被累计均价掩盖，午休不恢复资格，退出始终可用',()=>{
  for(const [bad,reason] of [
    [{volumeLots:100,amount:90000},'bar_amount_out_of_range'],
    [{volumeLots:0,amount:5},'zero_volume_nonzero_amount'],
    [{amount:null},'invalid_amount'],[{amount:0},'invalid_amount']
  ]){
    const r=replayMinutes(enabled,minutes({...turning(786),571:bad,572:{low:9,high:11,amount:100000,volumeLots:100}}));
    assert.equal(r.vwapInvalidReason,reason);
    assert.equal(r.vwapValidMinutes,0);
    assert.equal(r.orders.length,0);
  }
  const noTrade={volumeLots:0,amount:0};
  const zero=replayMinutes(enabled,minutes({898:noTrade,899:noTrade}));
  assert.equal(zero.vwapInvalid,false);
  assert.equal(zero.vwapValidMinutes,238);
  const after=replayMinutes(enabled,minutes({...turning(689),781:{amount:0}}));
  assert.equal(after.vwapInvalid,true);
  assert.equal(after.pairs[0].entryMinute,690);
  assert.equal(after.pairs[0].exitMinute,782);
});

function seedReplay(a, shares=1000) {
  const market=normalizeSymbol('sh000001');
  const row=a.store.saveWatchItem({...stock,name:item.name,positionStatus:'holding',holdingShares:shares,costPrice:10});
  const bars=minutes(turning());
  const today={date,open:10,high:10.18,low:9.88,close:10,volume:240000,referencePrevClose:10};
  for(const sym of [stock,market]){
    const raw=[...(sym===stock?narrow:history),today];
    a.store.publishMarketHistory(sym,{...snapshot(raw),kind:sym.kind,proofCalendar:a.context(sym).calendar});
  }
  assert.ok(a.minutes.saveDayBars(stock,date,{source:'eastmoney',name:item.name,bars,capturedAt:at('15:15')},a.context(stock)));
  return row;
}

function archive(t, shares) {
  const store=new FinancialStore(':memory:');
  store.syncMarketMode('sandbox');
  const a=new IntradayArchive(':memory:',store,{now:()=>at('15:15'),holidays:()=>[],busy:()=>false});
  t.after(async()=>{await a.close();store.close();});
  seedReplay(a,shares);
  return a;
}

const query={code:stock.tencentCode,date};
test('2B 正式首日用探索期之前的历史预热，目标和基准均不读取首日收盘，日内单独起算',async t=>{
  const store=new FinancialStore(':memory:');
  store.syncMarketMode('direct');
  const start=plan.start;
  const captured=Date.parse(start+'T15:20:00+08:00');
  const a=new IntradayArchive(':memory:',store,{now:()=>captured,holidays:()=>[],busy:()=>false});
  t.after(async()=>{await a.close();store.close();});
  const sym=normalizeSymbol('sh600000');
  const prev=[];
  let d=start;
  for(let i=0;i<140;i++){
    d=latestCompletedTradingDate(Date.parse(d+'T09:00:00+08:00'));
    prev.unshift({...history[0],date:d});
  }
  const last={date:start,open:10,high:10.18,low:9.88,close:10,volume:240000,referencePrevClose:10};
  for(const instrument of [sym,normalizeSymbol('sh000001')]){
    const raw=[...prev,last];
    store.publishMarketHistory(instrument,{...snapshot(raw),kind:instrument.kind,
      proofCalendar:a.context(instrument).calendar},{sourceDomain:store.activeSourceDomain});
  }
  const bars=minutes(turning()).map(bar=>({...bar,tradeDate:start}));
  assert.ok(a.minutes.saveDayBars(sym,start,{source:'eastmoney',name:item.name,bars,capturedAt:captured},a.context(sym)));
  const sample=preparePairedSample(a,sym.tencentCode,start);
  assert.equal(sample.skippedReason,undefined);
  const span={from:prev.at(-120).date,through:'2026-12-18',count:120};
  assert.deepEqual(warmupEvidence(sample.off),{target:span,benchmark:span});
  near(sample.avgAmp10dPct,4);
  assert.equal(sample.bars[0].minute,571);
  assert.ok(sample.bars.every(bar=>bar.tradeDate===start));
});
test('2B 首个留出周不覆盖探索期，实时探索入口不会滑入留出样本',()=>{
  const end = day=>Date.parse(day+'T15:20:00+08:00');
  assert.equal(researchDates(end('2026-12-19'),[],true).length,5);
  assert.deepEqual(researchDates(end('2026-12-21'),[],true),['2026-12-21']);
  assert.equal(researchDates(end('2026-12-21'),[],false).at(-1),date);
  assert.deepEqual(researchDates(end('2026-12-25'),[],false),[]);
  assert.equal(researchDates(end('2026-12-25'),[],true).length,5);
});
test('2B 名称只按同域对应收盘入档，旧日期、空名和冲突拒绝，受限名称不可擦除',t=>{
  const a=archive(t);
  const quote={code:stock.code,name:'已核验',quoteDate:date,quoteObservedAt:at('15:00'),open:10,high:10.18,low:9.88,price:10,prevClose:10};
  const lookup=(d=date,domain='sandbox')=>a.minutes.observedName(stock.tencentCode,d,domain);
  a.minutes.db.exec('DELETE FROM intraday_observed_names');
  const yesterday=history.at(-1).date;
  for(const patch of [{code:'000001'},{name:stock.code},{name:''},{open:null},{price:10.01},{high:10.19},
      {quoteUnverified:true},{quoteDate:yesterday,quoteObservedAt:Date.parse(yesterday+'T15:00:00+08:00')}])
    assert.equal(saveResearchQuote(a,stock,{...quote,...patch},'close'),false);
  assert.ok(!lookup());
  a.now=()=>Date.parse('2026-12-19T10:00:00+08:00');
  assert.equal(saveResearchQuote(a,stock,quote,'close'),true);
  assert.equal(lookup(),'已核验');
  assert.ok(!lookup(yesterday)&&!lookup(date,'gateway'));
  assert.equal(saveResearchQuote(a,stock,{...quote,name:'*ST受限'},'close'),false);
  saveResearchQuote(a,stock,quote,'close');
  assert.equal(lookup(),'*ST受限');
  assert.match(preparePairedSample(a,stock.tencentCode,date).skippedReason,/受限/);
});

test('2B 开盘参考只记录在场证据，迟到、未来或过期不得回填',t=>{
  const a=archive(t);
  const q={code:stock.code,name:'测试',quoteDate:date,quoteObservedAt:at('09:25'),price:10,prevClose:9.9};
  const ref=()=>a.minutes.openingReference(stock.tencentCode,date,'sandbox');
  assert.equal(saveResearchQuote(a,stock,q,'open'),false);
  a.now=()=>at('09:26');
  for(const stamp of ['09:24','09:27']) assert.equal(saveResearchQuote(a,stock,{...q,quoteObservedAt:at(stamp)},'open'),false);
  assert.ok(!ref());
  assert.equal(saveResearchQuote(a,stock,q,'open'),true);
  assert.equal(ref().prevClose,9.9);
  a.now=()=>at('09:31');
  assert.equal(saveResearchQuote(a,stock,{...q,quoteObservedAt:at('09:31'),prevClose:10},'open'),false);
  assert.equal(ref().prevClose,9.9);
});

test('2B ETF 历史拆分无双源复权证明时只准独立重验后段，近端断点或单源仍拒绝',async t=>{
  const etf=normalizeSymbol('sh512480');
  const days=[date];
  while(days.length<141)days.unshift(latestCompletedTradingDate(Date.parse(days[0]+'T09:00:00+08:00')));
  const run=async(index,single=false)=>{
    const store=new FinancialStore(':memory:');
    t.after(()=>store.close());
    store.syncMarketMode('sandbox');
    const sources=['tencent','sina'].slice(0,single?1:2).map(id=>({id,async bars(_context,_sym,{limit,mode}){
      if(mode==='qfq'&&id==='sina')return [];
      return days.map((date,i)=>{
        const close=mode==='raw'&&i<index?2.7:1.35;
        return {date,close,open:close,high:close,low:close,volume:10000};
      }).slice(-limit);
    }}));
    return researchDaily(new MarketHistory(store,()=>at('15:30'),sources),etf,null);
  };
  const result=await run(22);
  assert.equal(result.archiveLimited,true);
  assert.equal(result.archiveUnavailableThrough,days[22]);
  assert.equal(result.raw.length,100);
  assert.equal(result.raw[0].date,days.at(-100));
  assert.equal(new Set(result.finalizedVendors).size,2);
  await assert.rejects(run(70),{code:'data_unavailable'});
  await assert.rejects(run(22,true),{code:'data_unavailable'});
});

test('2B 归档只冻结输入，跨重启可复算；过期清理、旧任务拒写、留出期禁算',async t=>{
  const a=archive(t);
  const root=await mkdtemp(join(tmpdir(),'finsoft-vwap-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=join(root,'isolated.sqlite');
  const sample=preparePairedSample(a,stock.tencentCode,date);
  const row={...query,...sample,kind:'stock',archived:true,finalized:true,archiveLimited:true};
  assert.ok(sample.off && !('regular' in row) && !('pairs' in sample.off));
  const open=()=>new IntradayArchive(file,a.store,{now:a.now,holidays:()=>[],busy:()=>false});
  const first=open();
  try {
    const write=researchWriter(first.minutes.db,'2026-01-01',()=>now);
    write(row,now);
    write({...query,skippedReason:'旧任务'},now-1);
    write({...query,date:'2025-01-01'},now);
  } finally {await first.close();}
  const next=open();
  try {
    const records=()=>next.minutes.db.prepare('SELECT record FROM research_days').all().map(x=>JSON.parse(x.record));
    const input={dates:[date],rows:records()};
    assert.equal(input.rows.length,1);
    const coverage=researchCoverage(input);
    assert.equal(coverage.ready,1);
    assert.ok(!JSON.stringify(coverage).includes('netYuan'));
    const result=explorationReport(input);
    assert.equal(result.all.regular.replayedDays,1);
    assert.equal(result.originalWindow.regular.replayedDays,0);
    assert.deepEqual(result.rows[0].regular.on.pairs,pairedReplaySample(a,stock.tencentCode,date).regular.on.pairs);
    assert.throws(()=>explorationReport({dates:['2026-12-21'],rows:[{...row,date:'2026-12-21'}]}),/留出期/);
    researchWriter(next.minutes.db,'2026-12-19');
    assert.equal(records().length,0);
  } finally {await next.close();}
});
test('2B 证券日验收与标准回放同源同参，不读取持仓数量、不写回放缓存、撤证后拒绝配对',t=>{
  const a=archive(t,300);
  const sample=pairedReplaySample(a,stock.tencentCode,date);
  assert.equal(sample.skippedReason,undefined);
  assert.equal(sample.shares,2000);
  assert.equal(a.minutes.db.prepare('SELECT COUNT(*) n FROM intraday_replay_cache').get().n,0);
  for (const [side,vwapReversion] of [['off','0'],['on','1']]) {
    const reference=intradayReplayQuery(a,{...query,shares:sample.shares,baseShares:sample.shares,vwapReversion});
    assert.equal(reference.skippedReason,'');
    assert.deepEqual(sample.regular[side].pairs,reference.pairs);
    assert.deepEqual(sample.regular[side].orders,reference.orders);
  }
  assert.equal(sample.regular.on.pairs[0].triggerSource,'vwap_reversion');
  assert.equal(sample.delayed.on.pairs[0].entryMinute,sample.regular.on.pairs[0].entryMinute+1);
  a.store.invalidateMarketHistory(stock.tencentCode);
  assert.ok(pairedReplaySample(a,stock.tencentCode,date).skippedReason);
});

test('2B 汇总按证券日去重，扣除挤占收益，锁板与未决独立统计，空分母不报零收益',()=>{
  const trade={triggerSource:'r_breaker',action:'t_buy',signalMinute:600,exitType:'target',exitPrice:11,
    netYuan:15,win:true,netSpreadPct:1};
  const vwap={...trade,triggerSource:'vwap_reversion',netYuan:20,exitType:'eod'};
  const unfilled={...vwap,exitPrice:null,win:false,netYuan:null};
  const on={pairs:[vwap,{...unfilled,exitType:'limit_locked_fail'},{...unfilled,exitType:'unresolved'}],
    vwapValidMinutes:220,vwapSignals:4,vwapTargetPass:3};
  const row={...query,archived:true,regular:{off:{pairs:[trade]},on}};
  const skip={...query,date:'2026-12-14',archived:false,skippedReason:'缺柱'};
  const result=summarizeAdmission([row,skip],'regular');
  assert.deepEqual([result.requestedDays,result.archivedDays,result.replayedDays,result.validVwapDays,
    result.validVwapMinutes,result.vwapSignals,result.vwapTargetPass,result.vwapClosedPairs],[2,1,1,1,220,4,3,1]);
  assert.deepEqual([result.deltaNetYuan,result.displacedLegacyTrades,result.deltaLimitLocked,result.deltaUnresolved,
    result.deltaEodPctPoints,result.vwap.winRatePct,result.independentSymbolDays],[5,1,1,1,100,50,1]);
  assert.equal(result.skipReasons['缺柱'],1);
  assert.throws(()=>summarizeAdmission([row,row],'regular'),/重复证券日/);
  const empty=summarizeAdmission([skip],'delayed');
  assert.equal(empty.deltaNetYuan,null);
  assert.equal(empty.binomialStdErrorPct,null);
  assert.equal(empty.deltaEodPctPoints,null);
  const weeks=summarizeAdmission([row,{...row,date:'2026-12-15'},{...row,code:'sh510300',date:'2026-12-11'}],'regular');
  assert.equal(weeks.weeks.count,2);
  near(weeks.weeks.largestPct,200/3);
  assert.equal(weeks.symbols.count,2);
});

test('T2.4 旧版默认指纹与冻结摘要在 OFF、ON、混合变体淘汰后均保持不变',async t=>{
  const a=archive(t);
  const result=intradayReplayQuery(a,query);
  assert.equal(result.skippedReason,'');
  const cached=()=>a.minutes.db.prepare('SELECT cacheKey,resultJson FROM intraday_replay_cache').all();
  const meta=a.minutes.readDay(stock,date,a.context(stock)).meta;
  const v1=createHash('sha256').update(JSON.stringify([1,base,meta.minuteVersion,meta.fingerprint,meta.vendors])).digest('hex');
  assert.equal(cached()[0].cacheKey,v1);
  const original=cached()[0].resultJson;
  assert.ok(!original.includes('byTriggerSource'));
  const initial=await frozenReplaySummary(a,date);
  assert.equal(initial.replayedDays,1);
  for (const flag of ['0','1','mixed']){
    for(let i=1;i<=6;i++){
      a.minutes.db.exec("UPDATE intraday_replay_cache SET createdAt='2026-12-18T07:15:00.000Z'");
      intradayReplayQuery(a,{...query,shares:String(1000+100*i),targetSpreadPct:i/10,
        vwapReversion:flag==='mixed'?i%2===0:flag});
      assert.equal(cached().find(r=>r.cacheKey===v1)?.resultJson,original);
      assert.ok(cached().length<=4);
    }
    assert.deepEqual(await frozenReplaySummary(a,date),initial);
  }
  a.store.saveSettings({tradingCosts:{minCommission:10}});
  assert.equal((await frozenReplaySummary(a,date)).replayedDays,0);
  const odd=archive(t,50);
  assert.equal(intradayReplayQuery(odd,{...query,shares:100,vwapReversion:true}).skippedReason,'');
  assert.equal((await frozenReplaySummary(odd,date)).replayedDays,0);
});

test('T2.5 默认回放旧字段不变，按读取聚合，开关严格校验',t=>{
  const oldBars=minutes({571:{open:10,high:10.42,low:10,close:10.15,amount:0}});
  const off=replayMinutes({...base,history},oldBars);
  assert.equal(off.orders[0].vwap,0);
  assert.equal(off.orders[0].vwapEstimated,false);
  const both=replayMinutes({...enabled,history},oldBars);
  assert.deepEqual(both.orders,off.orders);
  assert.equal(both.vwapInvalid,true);
  const a=archive(t);
  const orig=intradayReplayQuery(a,query);
  assert.equal(orig.pairs.length,0);
  for(const flag of ['0',false]) assert.deepEqual(intradayReplayQuery(a,{...query,vwapReversion:flag}),orig);
  for(const flag of ['on','true','2',0,1,null]) assert.throws(()=>intradayReplayQuery(a,{...query,vwapReversion:flag}),{status:400});
  const on=intradayReplayQuery(a,{...query,vwapReversion:'1'});
  assert.equal(on.pairs.length,1);
  assert.equal(on.summary.byTriggerSource.vwap_reversion.pairCount,1);
  assert.deepEqual(intradayReplayQuery(a,{...query,vwapReversion:true}),on);
  const multi=intradayReplayQuery(a,{...query,vwapReversion:true,days:1},true);
  assert.equal(multi.vwapValidDays,1);
  assert.equal(multi.vwapValidMinutes,240);
  assert.equal(multi.vwapTargetPass,1);
  assert.deepEqual(multi.byTriggerSource,on.summary.byTriggerSource);
  const groups=summarizeReplay([...on.pairs,...off.pairs]).byTriggerSource;
  assert.equal(groups.r_breaker.pairCount,1);
  assert.equal(groups.vwap_reversion.pairCount,1);
});

test('T2.6 双触、昨日一字板与原策略优先，均价止损仅使用局部极值',()=>{
  const onePrice=[...history.slice(0,-1),{...history.at(-1),high:10,low:10}];
  for (const h of [narrow,onePrice]){
    const r=replayMinutes({...enabled,history:h},minutes(turning()));
    assert.equal(r.pairs[0].triggerSource,'vwap_reversion');
    near(r.pairs[0].stopReversePrice,Math.max(r.pairs[0].entryPrice*1.01,10.18*1.003));
  }
  const buy=replayMinutes(enabled,minutes(turning(600,9.87))).pairs[0];
  near(buy.stopReversePrice,Math.min(buy.entryPrice*.99,9.82*.997));
  const competing=minutes({...turning(),599:{high:10.42,close:10.25}});
  assert.equal(replayMinutes({...enabled,history},competing).orders[0].triggerSource,'r_breaker');
});

test('T2.7 午休不拼窗，反包阳线、单边行情、模型缺失或下跌均守门',()=>{
  const lunch=minutes({690:{high:10.6,close:10.5},781:{open:10.4,high:10.4,close:10.3},782:{open:10.3,high:10.3,close:10.2}});
  assert.equal(replayMinutes(enabled,lunch).orders.length,0);
  assert.equal(replayMinutes(enabled,minutes({610:{high:10.5,close:10.25},611:{open:10.25,low:10.25,high:10.48,close:10.37,amount:1037000}})).orders.length,0);
  for(const m of [599,784,871]) assert.equal(replayMinutes(enabled,minutes(turning(m))).orders.length,0);
  for(const sign of [-1,1]){
    const trend=minutes().map((b,i)=>({...b,...flat(10+sign*i/400)}));
    assert.equal(replayMinutes(enabled,trend).orders.length,0);
  }
  const down=history.map((b,i)=>({...b,close:14-i*.12}));
  assert.equal(detectMarketRegimeHMM(down).state,'downtrend');
  for(const bad of [down,history.slice(-24)]){
    for(const field of ['benchmark','history']){
      assert.equal(replayMinutes({...enabled,[field]:bad},minutes(turning(600,9.87))).orders.length,0);
    }
  }
});

test('T2.8 延迟按交易槽推进，入场不跨午休、尾盘退出和锁板归宿明确',()=>{
  const delayed=(m,more={})=>replayMinutes(enabled,minutes({...turning(m),...more}),900,{delaySlots:2});
  assert.equal(delayed(688).markers[0].minute,690);
  assert.equal(delayed(689).orders.length,0);
  assert.equal(delayed(870).markers[0].minute,872);
  const tail=Object.fromEntries(SLOTS.filter(m=>m>=872).map(m=>[m,flat(10.13)]));
  const eod=delayed(870,tail);
  assert.equal(eod.orders.at(-1).signalMinute,895);
  assert.equal(eod.pairs[0].exitMinute,897);
  const lock=delayed(870,{...tail,897:flat(11),900:flat(11)});
  assert.equal(lock.pairs[0].exitType,'limit_locked_fail');
  const missing=delayed(870,{...tail,897:flat(11),900:{volumeLots:0,amount:0}});
  assert.equal(missing.pairs[0].exitType,'unresolved');
});

test('T2.8 Chrome 默认关闭、切换清空统计、单日与多日参数一致、兼容旧能力位', {
  skip:process.env.FINSOFT_BROWSER_TESTS!=='1'
},async t=>{
  const app=await fixture(t,at('15:15'));
  const row=seedReplay(app.intraday);
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({executablePath:app.sandbox.findChrome(),headless:true});
  try {
    for(const modern of [true,false]){
      const page=await browser.newPage({viewport:modern?{width:1280,height:860}:{width:420,height:810}});
      page.setDefaultTimeout(9000);
      if(!modern) await page.route('**/api/state*',async route=>{
        const response=await route.fetch();
        const json=await response.json();
        delete json.capabilities.intradayReplayVwap;
        await route.fulfill({response,json});
      });
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto(app.issueLaunchUrl());
      await page.click('nav [data-view=watchlist]');
      await page.click('[data-chart-watch="'+row.id+'"]');
      const run=page.locator('[data-replay-run]');
      const check=page.locator('[data-replay-input=vwapReversion]');
      const stats=page.locator('[data-replay-stats]');
      await run.waitFor();
      assert.equal(await check.isVisible(),modern);
      assert.equal(await check.isChecked(),false);
      for(const flag of modern?['0','1','0']:[null]){
        if(flag!==null && (flag==='1')!==await check.isChecked()){
          await check.setChecked(flag==='1');
          assert.equal(await stats.innerText(),'');
        }
        const done=['replay','stats'].map(path=>page.waitForResponse(r=>r.url().includes('/api/intraday/'+path+'?') &&
          new URL(r.url()).searchParams.get('vwapReversion')===flag));
        await run.click();
        for(const response of await Promise.all(done)) assert.equal(response.status(),200);
        await stats.getByText(/已结算净额/).waitFor();
        assert.equal((await stats.innerText()).includes('均价回归'),flag==='1');
        if(flag==='1') assert.match(await stats.locator('[data-replay-day]').innerText(),/均价回归/);
      }
      assert.deepEqual(errors,[]);
      await page.unrouteAll({behavior:'wait'});
      await page.close();
    }
  } finally { await browser.close(); }
});
