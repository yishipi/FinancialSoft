import { DatabaseSync } from 'node:sqlite';
import { collectResearch, explorationEnd, researchPath, researchReader, saveResearchStatus } from './intraday-research-archive.mjs';
import { simulatePairedSample } from '../src/intradayReplayService.js';
import { summarizeReplay } from '../src/intradayReplay.js';
import { archiveDates } from '../src/intradayArchive.js';
import { getShanghaiTime } from '../src/tradingClock.js';
import { plan, controlCodes, extensionCodes, researchSymbols, researchGroup, holdoutDates } from './intraday-research-plan.mjs';
const isVwap = pair => pair.triggerSource === 'vwap_reversion';
const pct = (n,d) => d ? 100 * n / d : null;
const delta = (on,off) => on == null || off == null ? null : on - off;

/** 配对的最小单位是同一证券日，同一笔原策略入场只比较一次。 */
function displacement({ off, on }) {
  const id = p => [p.triggerSource,p.action,p.signalMinute].join('/');
  const kept = new Set(on.pairs.filter(p=>!isVwap(p)).map(id));
  return off.pairs.filter(p=>!kept.has(id(p))).length;
}

function concentration(keys) {
  const counts = new Map();
  for (const key of keys) counts.set(key,(counts.get(key) ?? 0)+1);
  return { count: counts.size, largestPct:pct(Math.max(0,...counts.values()),keys.length) };
}

function monday(day) {
  const date = new Date(day+'T00:00:00Z');
  date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
  return date.toISOString().slice(0,10);
}

/** 统计完整策略的净额差。锁板计胜率分母，未决不伪装成交，集中度按证券日去重。 */
export function summarizeAdmission(rows, scenario) {
  if (!['regular','delayed'].includes(scenario)) throw new Error('延迟场景无效');
  if (new Set(rows.map(r=>r.code+'/'+r.date)).size !== rows.length) throw new Error('重复证券日');
  const samples = rows.filter(r=>!r.skippedReason);
  const pairs = samples.map(r=>r[scenario]);
  const entrants = samples.filter(r=>r[scenario].on.pairs.some(p=>isVwap(p) && p.exitType!=='unresolved'));
  const full = side => {
    const trades = pairs.flatMap(p=>p[side].pairs);
    const { netYuan,pairCount,limitLockedCount,unresolvedCount,eodForcedCount,winRatePct } = summarizeReplay(trades);
    return { netYuan: samples.length ? netYuan : null, pairCount,limitLockedCount,unresolvedCount,
      eodForcedCount, eodForcedPct:pct(eodForcedCount,pairCount), winRatePct };
  };
  const off=full('off'), on=full('on');
  const vwap = summarizeReplay(pairs.flatMap(p=>p.on.pairs.filter(isVwap))).byTriggerSource.vwap_reversion;
  const n = vwap ? vwap.pairCount + vwap.limitLockedCount : 0;
  const p = vwap?.winRatePct / 100;
  const sum = key => pairs.reduce((total,r)=>total+r.on[key],0);
  const skipped = rows.filter(r=>r.skippedReason);
  return {
    requestedDays:rows.length, archivedDays:rows.filter(r=>r.archived).length, replayedDays:samples.length,
    invalidEvidenceDays:rows.filter(r=>r.invalidEvidence).length,
    skipReasons:Object.fromEntries(Object.entries(Object.groupBy(skipped,r=>r.skippedReason)).map(([k,v])=>[k,v.length])),
    validVwapDays:pairs.filter(r=>!r.on.vwapInvalid && r.on.vwapValidMinutes>0).length,
    invalidVwapDays:pairs.filter(r=>r.on.vwapInvalid).length,validVwapMinutes:sum('vwapValidMinutes'),
    vwapSignals:sum('vwapSignals'),vwapTargetPass:sum('vwapTargetPass'),vwapClosedPairs:vwap?.pairCount ?? 0,
    independentSymbolDays:entrants.length, symbols:concentration(entrants.map(r=>r.code)),weeks:concentration(entrants.map(r=>monday(r.date))),
    off,on,deltaNetYuan:delta(on.netYuan,off.netYuan),
    displacedLegacyTrades:pairs.reduce((s,r)=>s+displacement(r),0),
    deltaLimitLocked:on.limitLockedCount-off.limitLockedCount,deltaUnresolved:on.unresolvedCount-off.unresolvedCount,
    deltaEodPctPoints:delta(on.eodForcedPct,off.eodForcedPct),vwap:vwap ?? null,
    binomialStdErrorPct:n ? 100*Math.sqrt(p*(1-p)/n) : null
  };
}

/** 滚动任务只披露覆盖情况，不运行模拟和盈亏计算。 */
function coverage(rows) {
  const reasons = Object.groupBy(rows.filter(r=>r.skippedReason),r=>r.skippedReason);
  return {requested:rows.length,archived:rows.filter(r=>r.archived).length,
    finalized:rows.filter(r=>r.finalized).length,ready:rows.filter(r=>!r.skippedReason).length,
    invalidEvidenceDays:rows.filter(r=>r.invalidEvidence).length,
    skipReasons:Object.fromEntries(Object.entries(reasons).map(([k,v])=>[k,v.length]))};
}

function groups(rows, summarize) {
  return {
    control:summarize(rows.filter(r=>controlCodes.includes(r.code))),
    extension:summarize(rows.filter(r=>extensionCodes.includes(r.code))),
    stock:summarize(rows.filter(r=>r.kind==='stock')),
    etf:summarize(rows.filter(r=>r.kind==='etf'))
  };
}

export function researchCoverage({asOf,dates,rows,quality}) {
  const daily=Object.fromEntries((dates ?? []).map(date=>{
    const subset=rows.filter(r=>r.date===date);
    return [date,{...coverage(subset),pendingReview:subset.filter(r=>r.pendingReview).length,
      missing:subset.filter(r=>r.skippedReason).map(r=>({code:r.code,reason:r.skippedReason}))}];
  }));
  return {asOf,dates,plan,...coverage(rows),...groups(rows,coverage),daily,quality};
}

/** 固定证券日网格逐条读取，缺档计入覆盖分母；不把整期的分钟输入全部载入内存。 */
export function archivedReport(phase, path=researchPath) {
  if (!['exploration','holdout'].includes(phase)) throw new Error('未知样本阶段');
  const dates=phase==='holdout' ? holdoutDates() : archiveDates(Date.parse(explorationEnd+'T16:00:00+08:00'),[]);
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    db.exec('BEGIN');
    const read=researchReader(db);
    const rows=[];
    let latest=0;
    for (const {tencentCode:code,kind} of researchSymbols) {
      for (const date of dates) {
        const data=read(code,date);
        if (!data) {
          rows.push({code,kind,date,archived:false,finalized:false,skippedReason:'未归档证券日'});
          continue;
        }
        const r=data.row;
        if (r.code!==code || r.kind!==kind || r.date!==date || r.planId!==plan.id || r.group!==researchGroup(code) ||
            (phase==='holdout' && getShanghaiTime(data.checkedAt).dateStr>plan.end))
          throw new Error('归档身份、分组、日期或版本不一致');
        latest=Math.max(latest,data.checkedAt);
        rows.push(simulateRow(r));
      }
    }
    if (!latest) throw new Error('所选阶段尚无归档');
    return report({asOf:new Date(latest).toISOString(),dates,rows},phase);
  } finally { db.close(); }
}

function simulateRow({code,kind,date,archived,finalized,dailyCount,archiveLimited,unavailableThrough,warmup,...sample}) {
  const base={code,kind,date,archived,finalized,dailyCount,archiveLimited,unavailableThrough,warmup};
  if (sample.skippedReason) return {...base,skippedReason:sample.skippedReason,
    ...(sample.invalidEvidence ? {invalidEvidence:true} : {}),
    ...(sample.pendingReview ? {pendingReview:true} : {})};
  if (sample.off.tradeDate!==date || sample.off.symbol.tencentCode!==code ||
      sample.bars.some(b=>b.tradeDate!==date)) throw new Error('回放证券或日期不符');
  return {...base,...simulatePairedSample(sample)};
}

export function explorationReport({asOf,dates,rows:inputs}) {
  if (inputs.some(r=>!dates.includes(r.date) || r.date>explorationEnd))
    throw new Error('拒绝读取留出期或身份不一致的样本');
  return report({asOf,dates,rows:inputs.map(simulateRow)},'exploration');
}

/** 仅列机械门槛的未满足项，两个档位单独核算，不自动批准实盘。 */
export function unmetCriteria(result) {
  const {vwap,symbols,weeks}=result;
  const checks={
    invalidEvidence:!result.invalidEvidenceDays,
    sampleDays:result.independentSymbolDays>=plan.minDays,
    symbolCount:symbols.count>=plan.minSymbols, weekCount:weeks.count>=plan.minWeeks,
    symbolShare:symbols.largestPct!=null && symbols.largestPct<=plan.maxSymbolPct,
    weekShare:weeks.largestPct!=null && weeks.largestPct<=plan.maxWeekPct,
    winRate:vwap?.winRatePct>=plan.minWinRatePct,
    profitLoss:vwap?.profitLossRatio>=plan.minProfitLossRatio,
    singleLoss:vwap?.maxSingleLossPct!=null && vwap.maxSingleLossPct>=-plan.maxLossPct,
    netGain:result.deltaNetYuan>0, locks:result.deltaLimitLocked<=0, resolved:result.on.unresolvedCount===0
  };
  return Object.keys(checks).filter(k=>!checks[k]);
}

function report({asOf,dates,rows},phase) {
  const results = subset => ({regular:summarizeAdmission(subset,'regular'),delayed:summarizeAdmission(subset,'delayed')});
  const strict = rows.map(r=>r.archiveLimited ? {...r,skippedReason:'长窗不可用'} : r);
  const all=results(rows);
  const sensitivity=researchSymbols.map(({tencentCode:code})=>{
    const {regular,delayed}=results(rows.filter(r=>r.code!==code));
    return {excluded:code,regular:regular.deltaNetYuan,delayed:delayed.deltaNetYuan};
  });
  return {asOf,dates,phase,plan,liveApproved:false,coverage:researchCoverage({asOf,dates,rows}),
    all,originalWindow:results(strict),...groups(rows,results),sensitivity,
    unmet:{regular:unmetCriteria(all.regular),delayed:unmetCriteria(all.delayed)},rows};
}

if (import.meta.main) {
  const mode=process.argv[2];
  const jobs=['--open','--retry-open','--archive','--retry-archive'];
  if (process.argv.length!==3 || !['--public','--report','--holdout',...jobs].includes(mode))
    throw new Error('请指定 --public、--archive、--retry-archive、--open、--retry-open、--report 或 --holdout');
  if (jobs.includes(mode)) {
    const result=await collectResearch({persist:true,phase:mode.endsWith('open')?'open':'close',retry:mode.startsWith('--retry-')}).catch(error=>{
      saveResearchStatus(mode,{error:error.code || 'collection_failed'});
      throw error;
    });
    const status=result.rows ? researchCoverage(result) : result;
    saveResearchStatus(mode,status);
    console.log(JSON.stringify(status));
    if (status.ready===0 || status.openingReferences===0 || status.quality?.benchmarkFailure ||
        status.daily?.[status.quality?.date]?.ready===0) process.exitCode=1;
  } else {
    const result=mode==='--public' ? explorationReport(await collectResearch())
      : archivedReport(mode==='--holdout' ? 'holdout' : 'exploration');
    console.log(JSON.stringify(result,null,2));
  }
}
