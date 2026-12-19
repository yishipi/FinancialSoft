import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isBarDate } from './input.js';
import { getShanghaiTime } from './tradingClock.js';
import { shiftDay } from './sectorTrend.js';

export const hashFacts = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const schema = `
CREATE TABLE IF NOT EXISTS market_daily_pulse (
 tradeDate TEXT, domain TEXT, totalAmountYi REAL, upCount INTEGER, downCount INTEGER, flatCount INTEGER,
 upRatio REAL, breadthEstimated INTEGER, coverageScope TEXT, marketScore REAL, scoreConfigVersion TEXT,
 hmmState TEXT, shClose REAL, shPctChange REAL, finalized INTEGER, sourceVerified INTEGER,
 capturedAt INTEGER, observedAt INTEGER, historyRevision INTEGER, PRIMARY KEY(tradeDate,domain));
CREATE TABLE IF NOT EXISTS sector_daily_snapshot (
 tradeDate TEXT, source TEXT, boardType TEXT, code TEXT, name TEXT, pctChange REAL, close REAL,
 mainNetInflow REAL, upRatio REAL, leaderName TEXT, evidenceTier TEXT,
 dataObservedAt INTEGER, capturedAt INTEGER, revisionBasis TEXT, PRIMARY KEY(tradeDate,source,boardType,code));
CREATE TABLE IF NOT EXISTS sector_capture_runs (
 tradeDate TEXT, source TEXT, boardType TEXT, expectedCount INTEGER, validCount INTEGER,
 missingReason TEXT, capturedAt INTEGER, PRIMARY KEY(tradeDate,source,boardType));
CREATE TABLE IF NOT EXISTS market_news_items (
 id TEXT PRIMARY KEY, source TEXT, category TEXT, publishedAt INTEGER, effectiveTradeDate TEXT,
 title TEXT, summary TEXT, symbolsJson TEXT, contentHash TEXT, fetchedAt INTEGER);
CREATE INDEX IF NOT EXISTS market_news_time ON market_news_items(category,publishedAt DESC);
CREATE TABLE IF NOT EXISTS news_sync_state (
 category TEXT, scope TEXT, lastSuccessAt INTEGER, status TEXT, missingReason TEXT,
 PRIMARY KEY(category,scope));
CREATE TABLE IF NOT EXISTS ai_insights_cache (
 fingerprint TEXT PRIMARY KEY, generatedAt INTEGER, payload TEXT NOT NULL);`;

/** 研究数据独占文件和连接。任何锁冲突立即交给调用方降级，不等待主库或分钟库。 */
export class MarketIntelStore {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    try { this.db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL;' + schema); }
    catch (error) { this.close(); throw error; }
  }

  close() { this.db.close(); }

  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE');
    try { write(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  prune(today) {
    this.transaction(() => {
      for (const table of ['market_daily_pulse','sector_daily_snapshot','sector_capture_runs'])
        this.db.prepare('DELETE FROM ' + table + ' WHERE tradeDate < ?').run(shiftDay(today,-364));
      const floor = Date.parse(shiftDay(today,-29) + 'T00:00:00+08:00');
      this.db.prepare('DELETE FROM market_news_items WHERE publishedAt < ?').run(floor);
      this.db.prepare('DELETE FROM news_sync_state WHERE lastSuccessAt < ?').run(floor);
      this.db.prepare('DELETE FROM ai_insights_cache WHERE generatedAt < ?').run(floor);
    });
  }

  /** 同域收盘只能被更新的有效收盘替换，非当日观测不回填。 */
  putPulse(p) {
    if (!p.sourceVerified || p.tradeDate !== getShanghaiTime(p.capturedAt).dateStr ||
        p.tradeDate !== getShanghaiTime(p.observedAt).dateStr) return false;
    const old = this.db.prepare('SELECT * FROM market_daily_pulse WHERE tradeDate=? AND domain=?').get(p.tradeDate,p.domain);
    if (old && (old.observedAt > p.observedAt || old.historyRevision > p.historyRevision ||
        old.finalized && (!p.finalized || old.observedAt === p.observedAt && old.historyRevision === p.historyRevision))) return false;
    this.db.prepare('INSERT OR REPLACE INTO market_daily_pulse VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(p.tradeDate,p.domain,p.totalAmountYi,p.upCount,p.downCount,p.flatCount,p.upRatio,+p.breadthEstimated,
        p.coverageScope,p.marketScore,p.scoreConfigVersion,p.hmmState,p.shClose,p.shPctChange,+p.finalized,1,
        p.capturedAt,p.observedAt,p.historyRevision);
    return true;
  }

  pulses(domain, end) {
    return this.db.prepare('SELECT * FROM market_daily_pulse WHERE domain=? AND tradeDate<=? ORDER BY tradeDate DESC LIMIT 11')
      .all(domain,end).reverse().map(p => ({ ...p, finalized: !!p.finalized, sourceVerified: !!p.sourceVerified,
        breadthEstimated: !!p.breadthEstimated }));
  }

  /** 只按完整事实指纹读取，不能按时间最近取旧配置的摘要。 */
  insight(fingerprint) {
    const hit = this.db.prepare('SELECT payload FROM ai_insights_cache WHERE fingerprint=?').get(fingerprint);
    return hit ? JSON.parse(hit.payload) : null;
  }

  saveInsight(fingerprint, result) {
    this.db.prepare('INSERT OR REPLACE INTO ai_insights_cache VALUES (?,?,?)')
      .run(fingerprint,result.generatedAt,JSON.stringify(result));
  }

  /** 收盘、日内与覆盖计数一起提交。部分回补仅更新实际提供的字段。 */
  capture({ source, boardType = 'industry', rows, expectedCount, capturedAt, dates = [], missingReason = null }) {
    const put = this.db.prepare(`INSERT INTO sector_daily_snapshot VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT DO UPDATE SET name=excluded.name,
      pctChange=CASE WHEN excluded.revisionBasis='ths_1d' THEN NULL ELSE coalesce(excluded.pctChange,pctChange) END,
      close=coalesce(excluded.close,close), mainNetInflow=coalesce(excluded.mainNetInflow,mainNetInflow),
      upRatio=coalesce(excluded.upRatio,upRatio), leaderName=coalesce(excluded.leaderName,leaderName),
      evidenceTier=excluded.evidenceTier, dataObservedAt=excluded.dataObservedAt,
      capturedAt=excluded.capturedAt, revisionBasis=excluded.revisionBasis
      WHERE (evidenceTier='intraday_obs' OR excluded.evidenceTier!='intraday_obs')
      AND (evidenceTier!='dual_verified' OR excluded.evidenceTier IN ('dual_verified','conflict'))
      AND (dataObservedAt<=excluded.dataObservedAt OR evidenceTier='intraday_obs' AND excluded.evidenceTier!='intraday_obs')`);
    const affected = new Set(dates.filter(isBarDate));
    this.transaction(() => {
      for (const r of rows) {
        if (!isBarDate(r.tradeDate) || !r.code || !r.name || !Number.isSafeInteger(r.dataObservedAt) ||
            getShanghaiTime(r.dataObservedAt).dateStr !== r.tradeDate || r.dataObservedAt > capturedAt ||
            !(Number.isFinite(r.pctChange) || r.close > 0)) continue;
        put.run(r.tradeDate,source,boardType,r.code,r.name,r.pctChange ?? null,r.close ?? null,
          r.mainNetInflow ?? null,r.upRatio ?? null,r.leaderName || null,r.evidenceTier,
          r.dataObservedAt,capturedAt,r.revisionBasis ?? null);
        affected.add(r.tradeDate);
      }
      for (const date of affected) {
        const valid = this.db.prepare(`SELECT count(*) AS n FROM sector_daily_snapshot
          WHERE tradeDate=? AND source=? AND boardType=? AND evidenceTier IN ('vendor_close','dual_verified')`)
          .get(date,source,boardType).n;
        this.db.prepare('INSERT OR REPLACE INTO sector_capture_runs VALUES (?,?,?,?,?,?,?)')
          .run(date,source,boardType,expectedCount,valid,missingReason || (valid < expectedCount ? 'partial' : null),capturedAt);
      }
    });
  }

  sectors(end, start, source) {
    const runs = this.db.prepare(`SELECT * FROM sector_capture_runs WHERE tradeDate=? AND boardType='industry'
      ORDER BY (validCount>0) DESC, (source='hithink') DESC, validCount DESC`).all(end);
    const run = source ? runs.find(r => r.source === source) : runs[0];
    const rows = run ? this.db.prepare(`SELECT * FROM sector_daily_snapshot WHERE tradeDate BETWEEN ? AND ?
      AND boardType='industry' AND source=? ORDER BY tradeDate,code`).all(start,end,run.source) : [];
    return { run, rows };
  }

  /** 空页也记录同步成功。更正按供应商原始身份覆盖，摘要变化会改变内容指纹。 */
  sync(category, scope, items, now, reason = null) {
    const put = this.db.prepare('INSERT OR REPLACE INTO market_news_items VALUES (?,?,?,?,?,?,?,?,?,?)');
    const prior = this.db.prepare('SELECT symbolsJson FROM market_news_items WHERE id=?');
    this.transaction(() => {
      for (const row of items) {
        const { source, publishedAt, effectiveTradeDate, title, summary, symbols } = row;
        const id = row.vendorId ? [source,category,row.vendorId].join(':')
          : hashFacts([source,category,scope,publishedAt,title]);
        const linked = [...new Set([...symbols,...JSON.parse(prior.get(id)?.symbolsJson ?? '[]')])].sort();
        put.run(id,source,category,publishedAt,effectiveTradeDate,title,summary,JSON.stringify(linked),
          hashFacts([title,summary,publishedAt,linked]),now);
      }
      this.db.prepare('INSERT OR REPLACE INTO news_sync_state VALUES (?,?,?,?,?)')
        .run(category,scope,now,reason ? 'partial' : 'ok',reason);
    });
  }

  news(category, scope, now) {
    const state = this.db.prepare('SELECT lastSuccessAt,status,missingReason FROM news_sync_state WHERE category=? AND scope=?')
      .get(category,scope) ?? { lastSuccessAt:null, status:'unavailable', missingReason:'not_synced' };
    const floor = category === 'flash' ? now - 48 * 3600000 :
      Date.parse(shiftDay(getShanghaiTime(now).dateStr,-29) + 'T00:00:00+08:00');
    const items = this.db.prepare(`SELECT * FROM market_news_items WHERE category=? AND publishedAt BETWEEN ? AND ?
      AND (?='all' OR EXISTS (SELECT 1 FROM json_each(symbolsJson) WHERE value=?))
      ORDER BY publishedAt DESC,id LIMIT 160`).all(category,floor,now,scope,scope)
      .map(({symbolsJson,...item}) => ({ ...item, symbols:JSON.parse(symbolsJson) }));
    return { ...state, items };
  }
}
