import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { FinancialStore } from '../src/store.js';
import { normalizeSymbol, isTradableSymbol } from '../src/input.js';
import { archiveDates, IntradayArchive } from '../src/intradayArchive.js';
import { minuteStockName } from '../src/intradayStore.js';
import { preparePairedSample } from '../src/intradayReplayService.js';
import { MarketHistory } from '../src/market/history.js';
import { dailySources, nativeGet, fetchSinaQuote } from '../src/market/sources.js';
import { checkEtfBackup } from './intraday-research-etf.mjs';
import { SandboxMarketCollector } from '../src/marketData.js';
import { quotePricesConsistent } from '../src/market/quote.js';
import { priceTick, matchesFinalQuote } from '../src/priceBasis.js';
import { plan, researchGroup, researchSymbols as symbols, warmupEvidence } from './intraday-research-plan.mjs';
import { recheckQueue, researchReader, researchWriter, restrictedReason, withResearchLock } from './intraday-research-store.mjs';
export { recheckQueue, researchReader, researchWriter, withResearchLock };
import { getShanghaiTime, isMarketQuoteCurrent, parseHolidays, tradingDateState, tradingDateEvidence } from '../src/tradingClock.js';

const root = new URL('../artifacts/acceptance/research-v2/', import.meta.url);
export const researchPath = fileURLToPath(new URL('minutes.sqlite', root));
export const explorationEnd = plan.explorationEnd;

/** 每个取证窗口单独留存质量摘要，重试不覆盖首轮诊断。 */
export function saveResearchStatus(mode, status) {
  mkdirSync(new URL('quality/',root),{recursive:true});
  const now=Date.now();
  const content=JSON.stringify({checkedAt:new Date(now).toISOString(),mode,...status},null,2)+'\n';
  writeFileSync(new URL(mode.endsWith('open')?'last-open.json':'last-close.json',root),content);
  writeFileSync(new URL(`quality/${getShanghaiTime(now).dateStr}-${mode.slice(2)}.json`,root),content);
}

/** 归档可持续滚动，探索、正式验收和期后数据各自在本期内补缺。 */
export function researchDates(started, holidays, persist) {
  const recent=archiveDates(started,holidays);
  if (!persist) return recent.filter(d=>d<=explorationEnd);
  const today=getShanghaiTime(started).dateStr;
  if (today>plan.end) return recent.filter(d=>d>plan.end);
  if (today>=plan.start) return recent.filter(d=>d>=plan.start && d<=plan.end);
  return recent.filter(d=>d<=explorationEnd);
}

/** 双源长窗若仅在远端失败，允许已有历史管道重新独立核验近窗，不跨越未确认的断点。 */
export async function researchDaily(history, symbol, context) {
  const snapshot = await history.read(context, symbol, 140, { requireCurrent:true, fallbackLimit:100 });
  if (snapshot.archiveLimited && (snapshot.raw.length < 100 ||
      (snapshot.archiveUnavailableThrough && snapshot.archiveUnavailableThrough >= snapshot.raw[0].date))) {
    throw Object.assign(new Error('近窗未与争议日隔离'), { code:'research_boundary', status:502 });
  }
  return snapshot;
}

/** 只接受有对应交易日期的当前报价。普通名称须与收盘四价一致，受限名称保留反证。 */
export function saveResearchQuote(archive, sym, quote, phase) {
  const now = archive.now();
  if (quote?.code !== sym.code || !isMarketQuoteCurrent(quote,now,archive.holidays(now)) ||
      quote.quoteObservedAt > now || !quotePricesConsistent(quote,sym)) return false;
  const ctx = archive.context(sym);
  const name = minuteStockName(quote.name);
  if (sym.kind === 'stock' && !name) return false;
  if (!isTradableSymbol({ ...sym,name })) {
    archive.minutes.observeName(sym,ctx.domain,quote);
    return false;
  }
  if (sym.kind==='stock' && restrictedName(archive,sym,quote.quoteDate)) return false;
  if (phase === 'open') {
    const clock = getShanghaiTime(now);
    if (clock.dateStr !== quote.quoteDate || clock.minutesOfDay < 555 || clock.minutesOfDay > 570 ||
        !(quote.prevClose > 0)) return false;
    archive.minutes.observeOpen(sym.tencentCode,ctx.domain,quote,now);
  } else {
    const day = ctx.forDate(quote.quoteDate);
    if (phase !== 'close' || ctx.last !== quote.quoteDate || !day.eligible ||
        ![quote.open,quote.high,quote.low].every(p=>p>0) ||
        !matchesFinalQuote(quote,day.bar,priceTick(sym.kind))) return false;
  }
  if (sym.kind === 'stock') archive.minutes.observeName(sym,ctx.domain,quote);
  return true;
}


function dailyContext() {
  const signal = AbortSignal.timeout(22000);
  return { request:{get:(url,opts)=>nativeGet(url,{...opts,signal,timeout:5000,redirect:'manual'})} };
}

function restrictedName(archive,sym,date) {
  const name=archive.minutes.observedName(sym.tencentCode,date,archive.store.activeSourceDomain);
  return Boolean(name && !isTradableSymbol({...sym,name}));
}

/** 腾讯缺报或校验失败时只补该证券。备用简称也必须出自对应市场、当日有效报价。 */
export async function collectEvidence(archive,collector,sym,date,phase,primary,context=dailyContext()) {
  const candidates=[
    ['tencent',()=>primary],
    ['sina',()=>fetchSinaQuote(context,sym.tencentCode,'')],
    ['eastmoney',()=>collector.fetchEastmoneyQuote(context,sym.secid,'')]
  ];
  const failures=[];
  for (const [source,load] of candidates) {
    if (restrictedName(archive,sym,date)) break;
    const clock=getShanghaiTime(archive.now());
    if (phase==='open' && (clock.dateStr!==date || clock.minutesOfDay>570)) break;
    let quote;
    try { quote=await load(); }
    catch(error) { failures.push({source,reason:error.cause?.code || error.code || error.name}); continue; }
    if (quote?.quoteDate===date && saveResearchQuote(archive,sym,quote,phase)) return {source,failures};
    failures.push({source,reason:!quote?'missing':quote.quoteDate!==date?'wrong_date':'rejected'});
  }
  return {source:null,failures};
}

/** 盘前和收盘分别核算实际已经持久化的取证覆盖。 */
export function evidenceQuality(archive,date) {
  const {minutes,store:{activeSourceDomain:domain}}=archive;
  const missingOpen=[],missingNames=[],restricted=[];
  for (const sym of symbols) {
    const code=sym.tencentCode;
    if (!minutes.openingReference(code,date,domain)) missingOpen.push(code);
    if (sym.kind!=='stock') continue;
    if (!minuteStockName(minutes.observedName(code,date,domain))) missingNames.push(code);
    else if (restrictedName(archive,sym,date)) restricted.push(code);
  }
  return {date,openingReferences:symbols.length-missingOpen.length,
    stockNames:symbols.filter(s=>s.kind==='stock').length-missingNames.length,
    missingOpen,missingNames,restricted};
}

/** 只重试仍有机会从本期补齐的缺项。历史身份及开盘凭证不能由今日报价倒推。 */
export function retryDates(sym,dates,read) {
  return dates.filter(date=>{
    const row=read(sym.tencentCode,date)?.row;
    if (!row || row.pendingReview || row.invalidEvidence) return true;
    if (!row.skippedReason || row.skippedReason===restrictedReason) return false;
    if (row.skippedReason==='缺少已核验证券名称') return date===dates.at(-1);
    return !['除权日缺少开盘前已核验的参考价','模型样本不足','有效振幅样本不足'].includes(row.skippedReason);
  });
}

export async function collectOpening(archive,collector,date,retry,context) {
  const before=evidenceQuality(archive,date);
  const targets=symbols.filter(s=>!before.restricted.includes(s.tencentCode) &&
    (!retry || before.missingOpen.includes(s.tencentCode) || before.missingNames.includes(s.tencentCode)));
  // 每批单独请求。第二批连接中断不能丢弃第一批已收到的 40 份证据。
  const batches=[];
  for (let i=0;i<targets.length;i+=40) batches.push(collector.collectBatchQuotes(targets.slice(i,i+40)));
  const quotes=new Map((await Promise.all(batches)).flatMap(batch=>[...batch]));
  const evidence={};
  // 先保存同批有效报价，避免单票备用源超时耗尽开盘窗口。
  const missing=targets.filter(sym=>{
    const q=quotes.get(sym.tencentCode);
    if (q?.quoteDate!==date || !saveResearchQuote(archive,sym,q,'open')) return true;
    evidence[sym.tencentCode]={source:'tencent',failures:[]};
    return false;
  });
  for (let i=0;i<missing.length;i+=4) {
    await Promise.all(missing.slice(i,i+4).map(async sym=>{
      evidence[sym.tencentCode]=await collectEvidence(archive,collector,sym,date,'open',quotes.get(sym.tencentCode),context);
    }));
  }
  const result=evidenceQuality(archive,date);
  const observed=symbols.filter(s=>!result.missingOpen.includes(s.tencentCode));
  return {...result,requested:symbols.length,attempted:targets.length,evidence,
    control:observed.filter(s=>researchGroup(s.tencentCode)==='control').length,
    extension:observed.filter(s=>researchGroup(s.tencentCode)==='extension').length};
}

/** 日线和基准故障影响整段。分钟请求失败只影响缺少当前有效定稿的日期。 */
export function freezeResearchDay(archive,sym,date,{snapshot,benchmarkHistory,benchmarkFailure,failure,wasPending}) {
  const ctx=archive.context(sym);
  const code=sym.tencentCode;
  const meta=archive.minutes.readDay(sym,date,ctx)?.meta;
  let sample;
  if (restrictedName(archive,sym,date)) sample={skippedReason:restrictedReason};
  else if (meta?.reason==='proof_conflict') sample={skippedReason:'历史日线来源价格冲突'};
  else if (benchmarkFailure || !snapshot || (failure && !meta?.finalized)) {
    sample={skippedReason:benchmarkFailure || failure || 'daily_unavailable',pendingReview:true};
  } else {
    sample=preparePairedSample(archive,code,date);
    // 补采返回空集也是未恢复。保留原待复核队列，明确冲突与受限名称已在上面截断。
    if (wasPending && !meta?.finalized) sample.pendingReview=true;
  }
  return {code,kind:sym.kind,date,planId:plan.id,group:researchGroup(code),
    warmup:sample.off ? warmupEvidence(sample.off) : null,
    archived:!!meta,finalized:!!meta?.finalized,
    dailyCount:snapshot?.raw.length ?? 0,archiveLimited:!!(snapshot?.archiveLimited || benchmarkHistory?.archiveLimited),
    unavailableThrough:snapshot?.archiveUnavailableThrough ?? benchmarkHistory?.archiveUnavailableThrough ?? null,
    domain:ctx.domain,calendar:ctx.calendar,dailyFingerprint:meta?.fingerprint,
    observedName:archive.minutes.observedName(code,date,ctx.domain) ?? meta?.name ?? null,
    openingReference:archive.minutes.openingReference(code,date,ctx.domain) ?? null,
    benchmarkVendors:benchmarkHistory?.finalizedVendors,...sample};
}

/** 所有落盘任务排队，拿到锁后重新选择缺口。只读探索仍使用隔离内存库。 */
export async function collectResearch({phase='close',persist=false,retry=false,now=Date.now}={}) {
  if (!persist) return runResearch({phase,persist,retry,now});
  mkdirSync(root,{recursive:true});
  const requested=getShanghaiTime(now()).dateStr;
  return withResearchLock(researchPath+'.lock.sqlite',()=>{
    if (getShanghaiTime(now()).dateStr!==requested) return {skipped:'等待期间已跨日'};
    return runResearch({phase,persist,retry,now});
  },phase==='open'?90_000:12*60_000);
}

/** 盘前只记亲历证据，盘后按五日缺口补档。只用出厂参数，不打开用户目录。 */
async function runResearch({phase,persist,retry,now}) {
  const started = now();
  const clock = getShanghaiTime(started);
  if (phase === 'open' && (clock.minutesOfDay<555 || clock.minutesOfDay>570 ||
      tradingDateState(clock.dateStr,tradingDateEvidence([]))==='closed')) return { skipped:'非开盘取证窗口' };
  if (phase === 'close' && persist && clock.minutesOfDay >= 555 && clock.minutesOfDay < 912 &&
      tradingDateState(clock.dateStr,tradingDateEvidence([]))!=='closed') return { skipped:'等待收盘归档窗口' };
  const store = new FinancialStore(':memory:');
  store.syncMarketMode('direct');
  const holidays = parseHolidays(store.settings().holidays);
  const dates = researchDates(started,holidays,persist);
  const archive = new IntradayArchive(persist ? researchPath : ':memory:',store,{now,holidays:()=>holidays,busy:()=>false});
  const sources = ['tencent','sina','sohu','eastmoney'].map(id=>dailySources.find(s=>s.id===id));
  const history = new MarketHistory(store,now,sources,{sourceDomain:store.activeSourceDomain});
  const collector = new SandboxMarketCollector(null,store,{marketMode:'direct',now});
  const rows = [];
  try {
    if (persist) archive.minutes.db.exec('PRAGMA busy_timeout=500');
    if (!dates.length && phase==='close') {
      if (persist) return {skipped:'本期尚无收盘日'};
      throw new Error('近五日已无探索期样本，禁止查看留出期中间成绩');
    }
    if (phase==='open') return await collectOpening(archive,collector,clock.dateStr,retry);
    if (persist) await archive.minutes.pruneExpired(365,clock.dateStr);
    const write = persist ? researchWriter(archive.minutes.db,archive.minutes.cutoff,now) : null;
    const read = persist ? researchReader(archive.minutes.db) : null;
    const {extra,expired}=read ? recheckQueue(archive.minutes.db,dates,holidays) : {extra:new Map(),expired:[]};
    const jobs=symbols.map(sym=>{
      const older=extra.get(sym.tencentCode) ?? [];
      const recent=retry && read ? retryDates(sym,dates,read) : dates;
      return {sym,needed:[...older,...recent]};
    }).filter(job=>job.needed.length);
    const latest=dates.at(-1);
    const evidence={}, etfBackup={};
    const targets=jobs.filter(j=>j.sym.kind==='stock' && j.needed.includes(latest)).map(j=>j.sym);
    const quotes=targets.length ? await collector.collectBatchQuotes(targets) : new Map();
    const benchmark = normalizeSymbol('sh000001');
    let benchmarkHistory,benchmarkFailure;
    if (jobs.length) {
      try {
        benchmarkHistory=await researchDaily(history,benchmark,dailyContext());
        if (!store.currentHistoryProof(benchmark.tencentCode,now(),holidays)) benchmarkFailure='benchmark_unverified';
      } catch(error) {
        if (!error.status && !['AbortError','TimeoutError'].includes(error.name)) throw error;
        benchmarkFailure='benchmark_unavailable';
      }
    }
    for (const {sym,needed} of jobs) {
      const code = sym.tencentCode;
      let failure, snapshot;
      try {
        snapshot = await researchDaily(history,sym,dailyContext());
        if (sym.kind==='stock' && needed.includes(latest))
          evidence[code]=await collectEvidence(archive,collector,sym,latest,phase,quotes.get(code));
        await archive.archiveSymbol(sym,needed,AbortSignal.timeout(30000));
        const probe=await checkEtfBackup(archive,sym,needed,dailyContext());
        if (probe) etfBackup[code]=probe;
      } catch (error) {
        if (!error.status && error.name!=='TimeoutError' && error.name!=='AbortError') throw error;
        failure = typeof error.code==='string' ? error.code : error.name;
      }
      for (const date of needed) {
        const wasPending=read?.(code,date)?.row.pendingReview;
        const row=freezeResearchDay(archive,sym,date,{snapshot,benchmarkHistory,benchmarkFailure,failure,wasPending});
        if (write && !write(row,started)) throw new Error('研究记录已封存或被更新的任务替换');
        if (!read) rows.push(row);
      }
      await pause(200);
    }
    if (read) for (const sym of symbols) for (const date of dates) {
      rows.push(read(sym.tencentCode,date)?.row ?? {code:sym.tencentCode,kind:sym.kind,date,skippedReason:'未归档证券日'});
    }
    const rechecked=Array.from(extra,([code,days])=>days.map(date=>({
      code,date,reason:read(code,date)?.row.skippedReason || ''
    }))).flat();
    return {asOf:new Date(started).toISOString(),dates,rows,quality:{
      rechecked,expiredPending:expired,
      ...evidenceQuality(archive,latest),attemptedSymbols:jobs.length,
      attemptedDays:jobs.reduce((n,j)=>n+j.needed.length,0),benchmarkFailure,evidence,etfBackup}};
  } finally { await archive.close(); store.close(); }
}
