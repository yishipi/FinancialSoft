import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { hasValidOhlc, isTradableSymbol } from '../src/input.js';
import { minuteStockName, minuteVersion } from '../src/intradayStore.js';
import { SLOTS } from '../src/intradayResample.js';
import { dailySources } from '../src/market/sources.js';
import { expectedTradingDates, getShanghaiTime } from '../src/tradingClock.js';
import { plan, researchPhase, researchSymbols, warmupEvidence } from './intraday-research-plan.mjs';

const symbols=new Map(researchSymbols.map(s=>[s.tencentCode,s]));
const vendors=new Set(dailySources.map(s=>s.id));
const hasProof=ids=>Array.isArray(ids) && ids.every(id=>vendors.has(id)) && new Set(ids).size>=2;
export const restrictedReason='当日为 ST 或受限标的';

/** 四个 Windows 任务共用独立锁库，退出时由操作系统释放。等待期间不占用行情库写锁。 */
export async function withResearchLock(path,work,waitMs=12*60_000) {
  const db=new DatabaseSync(path);
  const deadline=performance.now()+waitMs;
  try {
    while (true) {
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch(error) {
        if (error.errcode!==5) throw error;
        const remaining=deadline-performance.now();
        if (remaining<=0) throw Object.assign(new Error('其他研究任务仍在运行，等待超时'),{code:'research_busy'});
        await pause(Math.min(500,Math.ceil(remaining)));
      }
    }
    return await work();
  } finally { db.close(); }
}

/** 即使 JSON 已标记定稿，读回时仍核对原始输入、独立来源和每个分钟槽。 */
function frozenIssue(row,sym) {
  const {off,bars,date,code,source}=row;
  if (!sym || row.kind!==sym.kind || row.domain!=='direct' || row.finalized!==true || row.archived!==true ||
      off?.tradeDate!==date || off.symbol?.tencentCode!==code || off.symbol.kind!==sym.kind ||
      off.symbol.code!==sym.code || off.symbol.market!==sym.market) return '归档身份或状态不符';
  if (!hasProof(row.vendors) || !hasProof(row.benchmarkVendors)) return '缺少独立日线来源';
  if (sym.kind==='stock' && !minuteStockName(row.observedName)) return '缺少已核验证券名称';
  if (!['eastmoney','sina'].includes(source) || !Array.isArray(bars) || bars.length!==SLOTS.length ||
      bars.some((b,i)=>b?.minute!==SLOTS[i] || b.forming || b.tradeDate!==date || b.symbol!==code ||
        b.source!==source || !hasValidOhlc(b) || !Number.isFinite(b.volumeLots) || b.volumeLots<0 ||
        !Number.isFinite(b.amount) || b.amount<0) ||
      minuteVersion(bars)!==row.minuteVersion) return '分钟内容、完整性或指纹异常';
  try {
    if (JSON.stringify(warmupEvidence(off))!==JSON.stringify(row.warmup)) return '预热证据不一致';
  } catch { return '预热证据不一致'; }
  return '';
}

/** 补采、质量统计和验收共用证据判定。同日同域受限名的优先级高于任务时间戳。 */
export function researchReader(db) {
  const hasNames=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intraday_observed_names'").get();
  const read=db.prepare(hasNames ? `SELECT d.*,n.name AS observed FROM research_days d
    LEFT JOIN intraday_observed_names n ON n.symbol=d.symbol AND n.tradeDate=d.tradeDate AND n.domain='direct'
    WHERE d.symbol=? AND d.tradeDate=?` : 'SELECT * FROM research_days WHERE symbol=? AND tradeDate=?');
  return (code,date)=>{
    const data=read.get(code,date);
    if (!data) return null;
    const row=JSON.parse(data.record);
    const sym=symbols.get(code);
    if (sym?.kind==='stock' && [data.observed,row.observedName].some(name=>name && !isTradableSymbol({...sym,name}))) {
      row.skippedReason=restrictedReason;
      row.pendingReview=false;
    } else if (data.pendingReason || row.pendingReview) {
      row.pendingReview=true;
      row.skippedReason='等待重新核验：'+(data.pendingReason || row.skippedReason);
      row.finalized=false;
    } else if (!row.skippedReason) {
      const reason=frozenIssue(row,sym);
      if (reason) {
        row.skippedReason=reason;
        row.invalidEvidence=true;
        row.finalized=false;
      }
    }
    return {row,checkedAt:data.writtenAt ?? data.attemptAt ?? data.checkedAt};
  };
}

/** 任务开始时间只用于先后排序。实际写入时间决定能否进入当前阶段。 */
export function researchWriter(db,cutoff,clock=Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS research_days (
    symbol TEXT NOT NULL, tradeDate TEXT NOT NULL, checkedAt INTEGER NOT NULL,
    record TEXT NOT NULL, PRIMARY KEY(symbol,tradeDate))`);
  const columns=db.prepare('PRAGMA table_info(research_days)').all();
  for (const [name,type] of [['attemptAt','INTEGER'],['pendingReason','TEXT'],['writtenAt','INTEGER']]) {
    if (!columns.some(c=>c.name===name)) db.exec(`ALTER TABLE research_days ADD COLUMN ${name} ${type}`);
  }
  db.prepare('DELETE FROM research_days WHERE tradeDate < ?').run(cutoff);
  const write=db.prepare(`INSERT INTO research_days(symbol,tradeDate,checkedAt,record,attemptAt,writtenAt) VALUES(?,?,?,?,?,?)
    ON CONFLICT(symbol,tradeDate) DO UPDATE SET checkedAt=excluded.checkedAt,record=excluded.record,
      attemptAt=excluded.attemptAt,pendingReason=NULL,writtenAt=excluded.writtenAt
    WHERE excluded.checkedAt >= coalesce(research_days.attemptAt,research_days.checkedAt)`);
  const pending=db.prepare(`UPDATE research_days SET attemptAt=?,pendingReason=?,writtenAt=?
    WHERE symbol=? AND tradeDate=? AND coalesce(attemptAt,checkedAt)<=?
      AND json_extract(record,'$.off') IS NOT NULL
      AND json_extract(record,'$.domain')=? AND json_extract(record,'$.calendar')=?
      AND json_extract(record,'$.planId')=?
      AND (? IS NULL OR json_extract(record,'$.dailyFingerprint')=?)`);
  function persist(row,started,body) {
    const writtenAt=clock();
    const phase=researchPhase(row.date);
    if (researchPhase(getShanghaiTime(started).dateStr)!==phase ||
        researchPhase(getShanghaiTime(writtenAt).dateStr)!==phase) return false;
    const transient=row.pendingReview || ['TimeoutError','AbortError'].includes(row.skippedReason);
    if (transient && pending.run(started,row.skippedReason,writtenAt,row.code,row.date,started,
        row.domain ?? null,row.calendar ?? null,row.planId ?? null,row.dailyFingerprint ?? null,row.dailyFingerprint ?? null).changes) return true;
    return write.run(row.code,row.date,started,body,started,writtenAt).changes===1;
  }
  return (row,started)=>{
    if (row.date<cutoff) return false;
    const body=JSON.stringify(row);
    // 等到取得写锁后才取上海时钟，防止 SQLite 等锁跨过封存边界。
    db.exec('BEGIN IMMEDIATE');
    try {
      const saved=persist(row,started,body);
      db.exec('COMMIT');
      return saved;
    } catch(error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
}

/** 五日以外的待复核单独补偿，最远与历史双源取证的 12 日上限一致，不扩大验收期。 */
export function recheckQueue(db,dates,holidays) {
  const last=dates.at(-1);
  const from=new Date(Date.parse(last)-30*86400000).toISOString().slice(0,10);
  const available=new Set(expectedTradingDates(from,last,holidays).slice(-12));
  const pending=db.prepare(`SELECT symbol,tradeDate FROM research_days WHERE tradeDate<?
    AND (pendingReason IS NOT NULL OR json_extract(record,'$.pendingReview')=1)
    ORDER BY tradeDate`).all(dates[0]);
  const extra=new Map(), expired=[];
  const read=researchReader(db);
  for (const {symbol:code,tradeDate:date} of pending) {
    if (!symbols.has(code) || researchPhase(date)!==researchPhase(last)) continue;
    if (!read(code,date)?.row.pendingReview) continue;
    if (!available.has(date)) { expired.push({code,date}); continue; }
    if (!extra.has(code)) extra.set(code,[]);
    extra.get(code).push(date);
  }
  return {extra,expired};
}
