import { EM_HEADERS, matchesEastmoneySecurity } from '../src/market/sources.js';
import { parseMinuteDays } from '../src/market/intradaySources.js';
import { inspectMinuteDay } from '../src/intradayStore.js';
import { minuteAmountError } from '../src/intradayResample.js';
import { priceTick } from '../src/priceBasis.js';

// trends2 已由常规归档尝试。这里只探测另一种原价分钟接口，仍计为同一家供应商。
const targets=new Set(['sh516970','sh515210']);

/** 仅对整日不足的研究标的补采，不能拼接两家分钟或覆盖日线冲突。 */
export async function checkEtfBackup(archive,sym,dates,context) {
  if (sym.kind!=='etf' || !targets.has(sym.tencentCode)) return;
  const ctx=archive.context(sym);
  const missing=dates.filter(date=>{
    const saved=archive.minutes.readDay(sym,date,ctx);
    return !saved || ['incomplete','sampled_ohlc'].includes(saved.meta.reason);
  });
  if (!missing.length) return;
  const url=new URL('https://push2his.eastmoney.com/api/qt/stock/kline/get');
  url.search=new URLSearchParams({secid:sym.secid,klt:'1',fqt:'0',lmt:'1440',
    beg:missing[0].replaceAll('-',''),end:missing.at(-1).replaceAll('-',''),
    fields1:'f1,f2,f3,f4,f5,f6',fields2:'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61'});
  const report={requested:missing,accepted:[],rejected:{}};
  let days;
  try {
    const response=await context.request.get(url.href,{headers:EM_HEADERS});
    try {
      if (!response.ok()) return {...report,error:'http_'+response.status()};
      const {rc,data}=await response.json();
      if (rc!==0 || !matchesEastmoneySecurity(data,sym.secid) || !Array.isArray(data.klines))
        return {...report,error:'invalid_response'};
      // kline 与 trends2 的前七列顺序相同。不得把响应的最新前收应用于更早日期。
      const body=JSON.stringify({rc,data:{code:data.code,market:data.market,trends:data.klines}});
      days=parseMinuteDays('eastmoney',sym,body,archive.now(),archive.holidays(ctx.now));
    } finally { await response.dispose(); }
  } catch(error) { return {...report,error:error.cause?.code || error.name}; }
  const pending=[];
  for (const date of missing) {
    const day=days.get(date);
    if (!day) { report.rejected[date]='missing'; continue; }
    const meta=inspectMinuteDay(sym,date,day,ctx);
    if (day.bars.some(b=>minuteAmountError(b,priceTick(sym.kind)))) report.rejected[date]='invalid_amount';
    else if (meta.limitsEstimated) report.rejected[date]='invalid_limits';
    else if (meta.finalized || meta.reason==='proof_pending') pending.push(date);
    else report.rejected[date]=meta.reason;
  }
  const historical=pending.filter(d=>d!==ctx.last).map(d=>ctx.forDate(d).bar);
  let proof=new Map();
  if (historical.length) {
    try { proof=await archive.sources.proveHistory(sym,historical,AbortSignal.timeout(20000)); }
    catch(error) { report.error=error.name; }
  }
  const after=archive.context(sym);
  for (const date of pending) {
    const day=days.get(date);
    const meta=inspectMinuteDay(sym,date,day,after,proof.get(date));
    if (ctx.domain!==after.domain || ctx.last!==after.last || ctx.calendar!==after.calendar ||
        ctx.forDate(date).fingerprint!==after.forDate(date).fingerprint) report.rejected[date]='history_changed';
    else if (!meta.finalized) report.rejected[date]=meta.reason;
    else if (archive.minutes.saveDayBars(sym,date,day,after,proof.get(date))) report.accepted.push(date);
    else report.rejected[date]='not_saved';
  }
  return report;
}
