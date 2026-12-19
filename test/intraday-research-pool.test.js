import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, controlCodes, extensionCodes, researchSymbols, researchGroup,
  holdoutDates, warmupEvidence } from '../scripts/intraday-research-plan.mjs';
import { researchDates, researchReader, researchWriter, retryDates, collectOpening, collectEvidence,
  evidenceQuality } from '../scripts/intraday-research-archive.mjs';
import { checkEtfBackup } from '../scripts/intraday-research-etf.mjs';
import { IntradayArchive } from '../src/intradayArchive.js';
import { SLOTS } from '../src/intradayResample.js';
import { archivedReport, researchCoverage, unmetCriteria } from '../scripts/accept-intraday-vwap.mjs';
import { expectedTradingDates } from '../src/tradingClock.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { FinancialStore } from '../src/store.js';
import { normalizeSymbol } from '../src/input.js';
import { preparePairedSample } from '../src/intradayReplayService.js';
import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import * as research from '../scripts/intraday-research-archive.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const at = (day,time='15:20')=>Date.parse(day+'T'+time+':00+08:00');

/** 用真实日线发布、分钟定稿和冻结入口生成一份可复算的证券日。 */
async function frozenFixture(t) {
  const root=await mkdtemp(join(tmpdir(),'finsoft-2b-'));
  const path=join(root,'minutes.sqlite');
  const store=new FinancialStore(':memory:');
  store.syncMarketMode('direct');
  const date=plan.explorationEnd;
  const sym=researchSymbols.find(s=>s.tencentCode==='sh600036');
  const archive=new IntradayArchive(path,store,{now:()=>at(date),holidays:()=>[],busy:()=>false});
  t.after(async()=>{await archive.close();store.close();await rm(root,{recursive:true,force:true});});
  const raw=expectedTradingDates('2026-10-10',date).map(day=>({
    date:day,open:10,high:10.2,low:9.8,close:10,volume:24000,referencePrevClose:10
  }));
  for (const instrument of [sym,normalizeSymbol('sh000001')]) {
    store.publishMarketHistory(instrument,finalizedTestHistory({raw,adjusted:raw,kind:instrument.kind,
      valid:true,sources:['sina','sina'],priceRevision:1,revisionDates:[],highRevisionDates:[],calendarRevisionDates:[]}),
      {sourceDomain:'direct'});
  }
  const ctx=archive.context(sym);
  const bars=SLOTS.map(minute=>({minute,tradeDate:date,volumeLots:100,amount:100000,source:'sina',
    open:10,high:10.2,low:9.8,close:10}));
  assert.ok(archive.minutes.saveDayBars(sym,date,{source:'sina',name:'测试',bars,capturedAt:at(date)},ctx));
  const sample=preparePairedSample(archive,sym.tencentCode,date);
  assert.ok(sample.off,sample.skippedReason);
  const row={...sample,code:sym.tencentCode,date,kind:sym.kind,group:researchGroup(sym.tencentCode),
    planId:plan.id,archived:true,finalized:true,domain:ctx.domain,calendar:ctx.calendar,observedName:'测试',
    dailyFingerprint:ctx.forDate(date).fingerprint,benchmarkVendors:['sina','tencent'],warmup:warmupEvidence(sample.off)};
  const db=archive.minutes.db;
  const write=researchWriter(db,'2026-01-01',()=>at(date,'16:00'));
  assert.ok(write(row,at(date,'15:40')));
  return {archive,sym,date,row,path,write,read:researchReader(db)};
}

test('2B 较早启动的任务迟到上报 ST，跨连接读取、重试和报告均否决，别域和别日不影响',async t=>{
  const {sym,date,row,path,read,write}=await frozenFixture(t);
  const other=new DatabaseSync(path);
  try {
    const record=other.prepare('INSERT OR REPLACE INTO intraday_observed_names VALUES(?,?,?,?)');
    record.run(row.code,date,'gateway','*ST测试');
    record.run(row.code,'2026-12-17','direct','*ST测试');
    assert.equal(archivedReport('exploration',path).coverage.ready,1);
    record.run(row.code,date,'direct','*ST测试');
    write({...row,skippedReason:'当日为 ST 或受限标的'},at(date,'15:20'));
  } finally {other.close();}
  assert.match(read(row.code,date).row.skippedReason,/受限/);
  assert.deepEqual(retryDates(sym,[date],read),[]);
  const report=archivedReport('exploration',path);
  assert.equal(report.coverage.ready,0);
  assert.equal(report.coverage.skipReasons['当日为 ST 或受限标的'],1);
});

test('2B 验收逐日拒绝缺槽、重复、改价、异码、空来源、伪双源和错误指纹，可定向重取',async t=>{
  const {sym,date,row,path,read,write}=await frozenFixture(t);
  const bars=row.bars;
  let when=at(date,'15:41');
  for (const patch of [
    {bars:[]},{bars:bars.slice(1)},{bars:bars.with(1,bars[0])},{bars:bars.with(1,{...bars[1],close:10.1})},
    {bars:bars.with(1,{...bars[1],symbol:'sz000001'})},{bars:bars.with(1,{...bars[1],forming:true})},
    {minuteVersion:'bad'},{vendors:['sina','']},{vendors:['sina','sina']},{vendors:['sina','unknown']},
    {benchmarkVendors:['sina',null]},{benchmarkVendors:'tx'},{observedName:'退市测试'}
  ]) {
    write({...row,...patch},when++);
    const report=archivedReport('exploration',path);
    assert.equal(report.coverage.ready,0,Object.keys(patch).join());
    assert.equal(report.all.delayed.replayedDays,0);
    if (!patch.observedName) {
      assert.deepEqual(retryDates(sym,[date],read),[date]);
      assert.ok(report.unmet.regular.includes('invalidEvidence'));
    }
  }
  write(row,when);
  assert.equal(archivedReport('exploration',path).coverage.ready,1);
});

test('2B 只有缺档日超时，已被当前日线复核的邻日保留，基准故障仍需复核',async t=>{
  const {archive,sym,date}=await frozenFixture(t);
  const snapshot=archive.store.readMarketHistory(sym.tencentCode);
  const context={snapshot,benchmarkHistory:archive.store.readMarketHistory('sh000001'),failure:'TimeoutError'};
  await assert.rejects(archive.archiveSymbol(sym,[date,'2026-12-17'],AbortSignal.abort(new DOMException('timeout','TimeoutError'))),{name:'TimeoutError'});
  assert.ok(research.freezeResearchDay(archive,sym,date,context).off);
  assert.ok(research.freezeResearchDay(archive,sym,'2026-12-17',context).pendingReview);
  const retry={...context,failure:null,wasPending:true};
  assert.ok(research.freezeResearchDay(archive,sym,'2026-12-17',retry).pendingReview);
  assert.ok(research.freezeResearchDay(archive,sym,date,retry).off);
  assert.ok(research.freezeResearchDay(archive,sym,date,{...context,benchmarkFailure:'benchmark_unavailable'}).pendingReview);
});

test('2B 跨午夜拒绝新增或覆盖成功、跳过和待复核记录，保留原行',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const day='2027-02-26';
  const row={date:day,code:controlCodes[0],skippedReason:'原记录'};
  let wall=at(day);
  const write=researchWriter(db,'2026-01-01',()=>wall);
  assert.ok(write(row,wall));
  const first=db.prepare('SELECT * FROM research_days').get();
  assert.equal(first.writtenAt,wall);
  wall=at('2027-03-01','00:00')+1000;
  for(const change of [{skippedReason:'',off:{}},{skippedReason:'缺柱'},{pendingReview:true,skippedReason:'TimeoutError'}]){
    assert.equal(write({...row,...change},wall-2000),false);
    assert.equal(write({...row,...change,code:controlCodes[1]},wall-2000),false);
    assert.deepEqual(db.prepare('SELECT * FROM research_days').get(),first);
    assert.equal(db.prepare('SELECT count(*) AS n FROM research_days').get().n,1);
  }
});

function isolatedArchive(t,time) {
  const store=new FinancialStore(':memory:');
  store.syncMarketMode('direct');
  const a=new IntradayArchive(':memory:',store,{now:()=>at(plan.start,time),holidays:()=>[],busy:()=>false});
  t.after(async()=>{await a.close();store.close();});
  return a;
}

test('2B 超出五日的待复核日独立重试，超出可取证范围或跨期仅披露',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let wall;
  const write=researchWriter(db,'2026-01-01',()=>wall);
  const sym=researchSymbols[0];
  for (const date of [plan.explorationEnd,plan.start,'2026-12-31','2027-01-06']) {
    wall=at(date);
    assert.ok(write({code:sym.tencentCode,date,planId:plan.id,skippedReason:'TimeoutError',pendingReview:true},wall));
  }
  const dates=researchDates(at('2027-01-08'),[],true);
  const result=research.recheckQueue(db,dates,[]);
  assert.deepEqual(result.extra.get(sym.tencentCode),['2026-12-31']);
  assert.deepEqual(result.expired,[{code:sym.tencentCode,date:plan.start}]);
});

test('2B 跨进程争锁等待后重读缺口，超时快退，进程意外退出释放锁',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'finsoft-research-lock-'));
  const path=join(dir,'task.sqlite');
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');
    setTimeout(()=>process.exit(4),15000).unref();
    process.stdout.write('ready');
    process.stdin.once('data',()=>process.exit(3));
  `,path],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const exit=once(child,'exit');
  t.after(async()=>{
    if(child.exitCode===null)child.kill();
    await exit;
    await rm(dir,{recursive:true,force:true});
  });
  await once(child.stdout,'data');
  let calls=0;
  await assert.rejects(research.withResearchLock(path,async()=>calls++,30),{code:'research_busy'});
  assert.equal(calls,0);
  const wait=research.withResearchLock(path,async()=>{calls++;return 'recheck';},3000);
  child.stdin.write('release');
  assert.equal((await exit)[0],3);
  assert.equal(await wait,'recheck');
  assert.equal(calls,1);
  await assert.rejects(research.withResearchLock(path,async()=>{throw new Error('interrupted');}),/interrupted/);
  assert.equal(await research.withResearchLock(path,async()=>true),true);
});

function quote(sym,time='09:25') {
  return {code:sym.code,name:'测试',quoteDate:plan.start,quoteObservedAt:at(plan.start,time),
    open:10,price:10,prevClose:10,low:10,high:10};
}

function sinaQuoteContext(code,time='09:25:00',day=plan.start) {
  const data=['verified',10,10,10,10,10,0,0,100,1000,...Array(20).fill(''),day,time];
  return {request:{async get(url){
    assert.ok(url.startsWith('https://hq.sinajs.cn/list='));
    return {ok:()=>true,body:async()=>Buffer.from('var hq_str_'+code+'="'+data.join(',')+'";')};
  }}};
}

test('2B 09:26 留住成功的 40 份，09:29 只补其余 8 份，新浪证据按市场和时间核验',async t=>{
  const a=isolatedArchive(t,'09:26');
  const batches=[];
  const collector={
    async collectBatchQuotes(targets) {
      batches.push(targets.map(s=>s.tencentCode));
      return new Map(targets.length===40 ? targets.map(s=>[s.tencentCode,quote(s)]) : []);
    },
    async fetchEastmoneyQuote(){return null;}
  };
  const fail={request:{get:async()=>{throw new DOMException('timeout','TimeoutError');}}};
  const first=await collectOpening(a,collector,plan.start,false,fail);
  assert.deepEqual([first.openingReferences,first.stockNames,first.missingNames.length],[40,16,8]);
  assert.deepEqual(first.missingOpen,batches[1]);
  a.now=()=>at(plan.start,'09:29');
  const success={request:{get:url=>sinaQuoteContext(url.split('=')[1]).request.get(url)}};
  const second=await collectOpening(a,collector,plan.start,true,success);
  assert.deepEqual(batches.map(b=>b.length),[40,8,8]);
  assert.deepEqual(batches[2],first.missingOpen);
  assert.deepEqual([second.openingReferences,second.stockNames,second.control,second.extension],[48,24,24,24]);
  assert.ok(Object.values(second.evidence).every(e=>e.source==='sina'));
  assert.equal((await collectOpening(a,collector,plan.start,true)).attempted,0);
  assert.equal(evidenceQuality(a,'2026-12-22').stockNames,0);
});

test('2B 错市、跨日、停牌无价及迟到拒收，收盘备源须匹配四价，受限名不被覆盖',async t=>{
  const a=isolatedArchive(t,'09:29');
  const s=researchSymbols.find(s=>s.tencentCode==='sh600036');
  const c={fetchEastmoneyQuote:async()=>null};
  const attempt=(phase,context,primary)=>collectEvidence(a,c,s,plan.start,phase,primary,context);
  for (const ctx of [sinaQuoteContext('sz600036'),sinaQuoteContext(s.tencentCode,'09:25:00','2026-12-18')])
    assert.equal((await attempt('open',ctx,{...quote(s),price:null})).source,null);
  a.now=()=>at(plan.start,'09:31');
  assert.equal((await attempt('open',sinaQuoteContext(s.tencentCode))).source,null);
  a.now=()=>at(plan.start,'15:40');
  a.context=()=>({domain:'direct',last:plan.start,forDate:()=>({eligible:true,bar:{open:10,high:10,low:10,close:10}})});
  const bad={...quote(s,'15:00'),high:10.1};
  const wrong=sinaQuoteContext('sz600036','15:00:00');
  c.fetchEastmoneyQuote=async()=>bad;
  assert.equal((await attempt('close',wrong,bad)).source,null);
  c.fetchEastmoneyQuote=async()=>quote(s,'15:00');
  assert.equal((await attempt('close',wrong,bad)).source,'eastmoney');
  assert.equal(evidenceQuality(a,plan.start).stockNames,1);
  assert.equal(evidenceQuality(a,plan.start).openingReferences,0);
  assert.equal((await attempt('close',wrong,{...bad,name:'*ST受限'})).source,null);
  assert.deepEqual(evidenceQuality(a,plan.start).restricted,[s.tencentCode]);
  assert.equal((await attempt('close',wrong,quote(s,'15:00'))).source,null);
});

test('2B 收盘重试按证券日定向，无需重抓成功、受限或不能追补的历史名',()=>{
  const days=['2026-12-21','2026-12-22','2026-12-23','2026-12-24','2026-12-25'];
  const read=(_,day)=>({row:{skippedReason:['','缺少已核验证券名称','分钟缺柱、未收柱或仅有抽样价格',
    '当日为 ST 或受限标的','缺少已核验证券名称'][days.indexOf(day)]}});
  assert.deepEqual(retryDates(researchSymbols[0],days,read),[days[2],days[4]]);
  assert.deepEqual(retryDates(researchSymbols[0],days,()=>null),days);
});

test('2B 旧研究表无损升级，超时封存不计成绩，旧任务不能清除待复核，恢复与反证分开处理',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE research_days(symbol TEXT,tradeDate TEXT,checkedAt INTEGER,record TEXT,PRIMARY KEY(symbol,tradeDate))');
  const {row,sym:s}=await frozenFixture(t);
  db.prepare('INSERT INTO research_days VALUES(?,?,?,?)').run(row.code,row.date,1,JSON.stringify(row));
  const write=researchWriter(db,'2026-01-01',()=>at(row.date));
  const read=researchReader(db);
  const current=()=>read(row.code,row.date).row;
  const failure={code:row.code,date:row.date,domain:row.domain,calendar:row.calendar,planId:plan.id,skippedReason:'TimeoutError'};
  write(failure,3);
  write(row,2);
  assert.equal(current().pendingReview,true);
  assert.equal(current().minuteVersion,row.minuteVersion);
  assert.equal(db.prepare('SELECT record FROM research_days').get().record,JSON.stringify(row));
  const stats=researchCoverage({dates:[row.date],rows:[current()]});
  assert.deepEqual([stats.ready,stats.daily[row.date].pendingReview,stats.daily[row.date].finalized],[0,1,0]);
  assert.equal(stats.daily[row.date].missing[0].code,row.code);
  assert.doesNotMatch(JSON.stringify(stats),/minuteVersion|tradeDate|netYuan/);
  assert.deepEqual(retryDates(s,[row.date],read),[row.date]);
  write({...row,dailyFingerprint:'new'},4);
  assert.equal(current().dailyFingerprint,'new');
  assert.ok(!current().skippedReason);
  write({...failure,skippedReason:'历史日线来源价格冲突'},5);
  assert.equal(current().off,undefined);
  write(row,6);
  write({...failure,domain:'gateway'},7);
  assert.equal(current().off,undefined);
  write(row,8);
  write({...failure,calendar:'changed'},9);
  assert.equal(current().off,undefined);
  write(row,10);
  write({...failure,dailyFingerprint:'corrected'},11);
  assert.equal(current().off,undefined);
});

test('2B 缺柱 ETF 整日备源严格验身份、量额、收盘、双源及冲突，不拼接旧分钟',async t=>{
  const a=isolatedArchive(t,'15:40');
  const s=researchSymbols.find(x=>x.tencentCode==='sh516970');
  const date='2026-12-18';
  const ctx={last:plan.start,domain:'direct',calendar:'[]',now:a.now(),forDate:()=>({
    eligible:true,bar:{date,open:10,close:10,high:10,low:10},reference:10,volume:240,
    vendors:[],fingerprint:'fp'})};
  a.context=()=>ctx;
  const klines=SLOTS.map(m=>date+' '+String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0')+',10,10,10,10,1,1000');
  const data={market:1,code:s.code,klines};
  const load=(patch={})=>checkEtfBackup(a,s,[date],{request:{get:async url=>{
    assert.match(url,/klt=1&fqt=0/);
    return {ok:()=>true,json:async()=>({rc:0,data:{...data,...patch}}),dispose:async()=>{}};
  }}});
  const invalid=[...klines]; invalid[100]=invalid[100].replace(/1000$/,'900');
  assert.equal((await load({market:0})).error,'invalid_response');
  assert.equal((await load({klines:klines.slice(1)})).rejected[date],'incomplete');
  assert.equal((await load({klines:invalid})).rejected[date],'invalid_amount');
  const wrong=[...klines];wrong[239]=wrong[239].split(',')[0]+',10,10.1,10.1,10,1,1010';
  assert.equal((await load({klines:wrong})).rejected[date],'daily_mismatch');
  a.sources.proveHistory=async()=>new Map([[date,new Set(['sina'])]]);
  assert.equal((await load()).rejected[date],'proof_pending');
  a.sources.proveHistory=async()=>new Map([[date,null]]);
  assert.equal((await load()).rejected[date],'proof_conflict');
  assert.equal(a.minutes.readDay(s,date,ctx),null);
  a.sources.proveHistory=async()=>new Map([[date,new Set(['sina','tencent'])]]);
  assert.deepEqual((await load()).accepted,[date]);
  const day=a.minutes.readDay(s,date,ctx);
  assert.equal(day.meta.finalized,true);
  assert.equal(day.bars.length,240);
  assert.ok(day.bars.every(b=>b.source==='eastmoney'));
  assert.equal(await load(),undefined);
});

test('2B 固定原 24 只与新增 24 只互斥，股票和 ETF 各 24 只，覆盖统计不泄漏收益',()=>{
  assert.equal(controlCodes.join(' '),'sh510300 sz159915 sh588000 sh512100 sh515050 sh512480 sh512720 sz159869 sh515030 sh515790 sh512660 sh512010 sz159928 sh512880 sh512800 sh510880 sh518880 sh515220 sh600000 sh600519 sh688981 sz000001 sz000333 sz300750');
  assert.equal(extensionCodes.length,24);
  assert.equal(new Set(researchSymbols.map(s=>s.tencentCode)).size,48);
  assert.equal(researchSymbols.filter(s=>s.kind==='etf').length,24);
  assert.equal(researchSymbols.filter(s=>s.kind==='stock').length,24);
  assert.throws(()=>researchGroup('sh000001'),/池外/);
  const rows=researchSymbols.map(s=>({code:s.tencentCode,kind:s.kind,archived:true,
    skippedReason:researchGroup(s.tencentCode)==='extension'?'缺证':'',netYuan:1234}));
  const c=researchCoverage({rows});
  assert.deepEqual([c.requested,c.control.ready,c.extension.ready,c.stock.ready,c.etf.ready],[48,24,0,6,18]);
  assert.ok(!JSON.stringify(c).includes('netYuan'));
});

test('2B 48 只开盘报价跨腾讯单批 40 上限，无漏码和重复',async t=>{
  const store = new FinancialStore(':memory:');
  t.after(()=>store.close());
  const batches=[];
  const context={request:{async get(url){
    const codes=url.split('q=')[1].split(',');
    batches.push(codes);
    const body=codes.map(code=>{
      const fields=[];
      Object.assign(fields,{1:'name',2:code.slice(2),3:10,4:10,30:'20261221092600'});
      return 'v_'+code+'="'+fields.join('~')+'";';
    }).join('\n');
    return {status:()=>200,ok:()=>true,body:async()=>Buffer.from(body),dispose:async()=>{}};
  }}};
  const runtime={withResident:(_box,fn)=>fn({context})};
  const collector=new SandboxMarketCollector(runtime,store,{now:()=>at(plan.start,'09:26')});
  const quotes=await collector.collectBatchQuotes(researchSymbols);
  assert.deepEqual(batches.map(b=>b.length),[40,8]);
  assert.deepEqual([...quotes.keys()],researchSymbols.map(s=>s.tencentCode));
});

test('2B 上海日期边界，2 月 28 日仍封存，期后补档禁止改写正式记录',()=>{
  assert.equal(plan.start,'2026-12-21');
  assert.equal(plan.end,'2027-02-28');
  assert.throws(()=>holdoutDates(at(plan.end,'23:59')),/尚未结束/);
  const official=holdoutDates(at('2027-03-01','00:00'));
  assert.equal(official[0],plan.start);
  assert.equal(official.at(-1),'2027-02-26');
  assert.deepEqual(researchDates(at(plan.end),[],true),official.slice(-5));
  assert.deepEqual(researchDates(at('2027-03-01'),[],true),['2027-03-01']);
  assert.deepEqual(researchDates(at('2027-03-01'),[],false),[]);
});

test('2B 验收首日可提前预热，拒绝同日、乱序、短窗及标的和基准错日',()=>{
  const past=expectedTradingDates('2026-05-01',plan.explorationEnd).slice(-120).map(date=>({date}));
  const sample={history:past,benchmark:past,tradeDate:plan.start};
  const warmup=warmupEvidence(sample);
  assert.equal(warmup.target.count,120);
  assert.equal(warmup.target.through,'2026-12-18');
  for(const history of [[...past,{date:plan.start}],past.toReversed(),past.slice(-24),past.slice(0,-1)])
    assert.throws(()=>warmupEvidence({...sample,history}),/预热/);
});

test('2B 正式报告到期才开库，缺档保留在分母，错标分组与截止后回写被拒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:at(plan.end,'23:59')});
  const root=await mkdtemp(join(tmpdir(),'finsoft-vwap-plan-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'research.sqlite');
  assert.throws(()=>archivedReport('holdout',path),/尚未结束/);
  const db=new DatabaseSync(path);
  try {
    const write=researchWriter(db,'2026-01-01',()=>at(plan.end,'23:59'));
    const row={date:plan.start,kind:'etf',code:controlCodes[0],group:'control',planId:plan.id,skippedReason:'缺柱'};
    write(row,at(row.date));
    t.mock.timers.tick(60_000);
    const report=archivedReport('holdout',path);
    assert.equal(report.phase,'holdout');
    assert.equal(report.liveApproved,false);
    assert.equal(report.coverage.requested,48*report.dates.length);
    assert.equal(report.control.regular.requestedDays,24*report.dates.length);
    assert.equal(report.extension.regular.requestedDays,24*report.dates.length);
    assert.equal(report.coverage.skipReasons['未归档证券日'],report.coverage.requested-1);
    assert.equal(report.sensitivity.length,48);
    assert.ok(report.unmet.regular.includes('sampleDays'));
    const saved={...row,skippedReason:'',domain:'direct',calendar:'[]',archived:true,finalized:true,off:{tradeDate:plan.start}};
    write(saved,at(plan.start,'15:21'));
    write({...row,domain:'direct',calendar:'[]',skippedReason:'TimeoutError'},at(plan.start,'15:40'));
    const pending=archivedReport('holdout',path);
    assert.equal(pending.coverage.daily[plan.start].pendingReview,1);
    assert.equal(pending.all.regular.replayedDays,0);
    assert.equal(pending.all.delayed.independentSymbolDays,0);
    write({...row,group:'extension'},at('2026-12-22'));
    assert.throws(()=>archivedReport('holdout',path),/不一致/);
    assert.equal(write(row,at('2027-03-01')),false);
    db.prepare('UPDATE research_days SET record=?,writtenAt=?').run(JSON.stringify(row),at('2027-03-01'));
    assert.throws(()=>archivedReport('holdout',path),/不一致/);
  }finally{db.close();}
});

test('2B 既有准入阈值不因扩池放宽，分母缺失不能通过',()=>{
  const passing={independentSymbolDays:100,symbols:{count:12,largestPct:15},weeks:{count:8,largestPct:25},
    vwap:{winRatePct:55,profitLossRatio:1.2,maxSingleLossPct:-3},deltaNetYuan:1,deltaLimitLocked:0,on:{unresolvedCount:0}};
  assert.deepEqual(unmetCriteria(passing),[]);
  const failed={...passing,independentSymbolDays:99,symbols:{count:11,largestPct:16},weeks:{count:7,largestPct:26},
    vwap:{winRatePct:54,profitLossRatio:null,maxSingleLossPct:null},deltaNetYuan:0,deltaLimitLocked:1,on:{unresolvedCount:1}};
  assert.equal(unmetCriteria(failed).length,11);
});
