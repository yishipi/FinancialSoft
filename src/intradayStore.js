import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { hasValidOhlc, isBarDate } from './input.js';
import { priceTick } from './priceBasis.js';
import { SLOTS } from './intradayResample.js';
import { getExchangeLimitPrices } from './market/exchangeRules.js';
import { hasFinalizedProof, historyCalendarKey } from './market/history.js';
import { detectVerifiedExRightEvent } from './market/exRight.js';
import { rawDailyLots } from './market/intradaySources.js';
import { getShanghaiTime, isMarketQuoteCurrent, latestCompletedTradingDate, tradingDateEvidence, tradingDateState } from './tradingClock.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const minuteVersion = bars => digest(bars.map(b =>
  [b.minute, b.open, b.high, b.low, b.close, b.volumeLots, b.amount]));

/** 按上海已收分钟槽衡量覆盖。午休不增加应有根数，形成中的柱不抵扣缺口。 */
export function minuteCoverage(date, bars, now) {
  const clock = getShanghaiTime(now);
  const end = date === clock.dateStr ? clock.minutesOfDay : 900;
  const expected = SLOTS.filter(m => m <= end);
  const closed = bars.filter(b => !b.forming && b.minute <= end);
  const last = closed.at(-1)?.minute ?? 0;
  return { last, count: closed.length, complete: closed.length === expected.length,
    behind: last < (expected.at(-1) ?? 0) };
}

/** 固定一次读写的主库视图。逐日证明绑定同一原价日柱、前收、日历和数据域。 */
export function minuteContext(store, sym, now, holidays) {
  const key = sym.tencentCode;
  const history = store.readMarketHistory(key);
  const calendar = historyCalendarKey(holidays);
  const last = latestCompletedTradingDate(now, holidays);
  const domain = store.activeSourceDomain;
  const current = history?.valid && history.sourceDomain === domain && history.proofCalendar === calendar &&
    hasFinalizedProof(history, last) && store.currentHistoryProof(key, now, holidays);
  const quote = store.getLatestSnapshot(sym.secid);
  const levels = quote?.levels;
  const live = !levels?.dataPausedReason && isMarketQuoteCurrent({ ...levels, price: quote?.price }, now, holidays)
    ? levels.intradayEvidence?.quote : null;
  const disputed = new Set(store.marketPriceConflicts(key, domain).map(row => row.date));
  const raw = history?.valid ? history.raw : [];
  const adjusted = new Map(history?.adjusted?.map(b => [b.date, b]));
  const days = tradingDateEvidence([], holidays);
  return { domain, calendar, last, now, forDate(date) {
    const i = raw.findIndex(b => b.date === date);
    const bar = raw[i];
    const prev = i < 0 ? raw.findLast(b => b.date < date) : raw[i - 1];
    const event = bar && detectVerifiedExRightEvent(prev, adjusted.get(prev?.date), bar, adjusted.get(date), sym.kind);
    const eligible = Boolean(current && bar && date <= last && !disputed.has(date) && tradingDateState(date, days) !== 'closed');
    const vendors = eligible && date === last ? history.finalizedVendors : [];
    const source = history?.sources?.[0];
    const unknownScale = sym.kind === 'stock' && sym.code.startsWith('688') && (!source || bar?.volumeResolution);
    const volume = bar && !bar.volumeConflict && !unknownScale ? rawDailyLots(sym, source, bar.volume) : null;
    const reference = event?.exRightPrevClose ?? bar?.referencePrevClose ?? prev?.close;
    const fingerprint = eligible ? digest([domain, calendar, date, bar.open, bar.close, bar.high, bar.low, volume,
      reference, bar.limitUp, bar.limitDown, event, adjusted.get(date)?.exRightPreviousDate]) : null;
    return { bar, eligible, vendors, volume, fingerprint, reference,
      quote: levels?.quoteDate === date ? live : null };
  } };
}

/** 对账只接受已收齐的原始分钟。抽样或缺槽数据仍可留作有来源标识的看盘数据。 */
export function inspectMinuteDay(sym, date, day, context, proof = []) {
  const { source, bars, capturedAt } = day;
  const { bar, eligible, vendors, volume, reference, quote, fingerprint } = context.forDate(date);
  const tolerance = priceTick(sym.kind) / 2 + 1e-8;
  const sampled = source === 'tencent';
  const prevClose = bar ? reference ?? day.prevClose : quote?.prevClose ?? day.prevClose ?? reference;
  const inferred = getExchangeLimitPrices(prevClose, sym.code, sym.kind, date);
  const limited = sym.kind !== 'index' && Number.isFinite(inferred.limitUp);
  const limitUp = limited ? bar?.limitUp ?? quote?.limitUp ?? inferred.limitUp : null;
  const limitDown = limited ? bar?.limitDown ?? quote?.limitDown ?? inferred.limitDown : null;
  const high = Math.max(...bars.map(b => b.high)), low = Math.min(...bars.map(b => b.low));
  const sum = bars.reduce((total, b) => total + b.volumeLots, 0);
  const outside = limited && (high > limitUp + tolerance || low < limitDown - tolerance);
  const complete = bars.length === SLOTS.length && !bars.at(-1).forming;
  const matches = eligible && volume != null && Math.abs(bars[0].open - bar.open) <= tolerance &&
    Math.abs(bars.at(-1).close - bar.close) <= tolerance &&
    Math.abs(high - bar.high) <= (sampled ? bar.high * 0.0015 : tolerance) &&
    Math.abs(low - bar.low) <= (sampled ? bar.low * 0.0015 : tolerance) &&
    (volume === 0 ? sum === 0 : sum > 0 && Math.abs(sum - volume) <= Math.max(5, volume * 0.015));
  const ids = [...new Set((vendors.length ? vendors : [...proof]).filter(id => typeof id === 'string' && id))].sort();
  const reason = !complete ? 'incomplete' : sampled ? 'sampled_ohlc' : !eligible ? 'daily_pending' :
    !matches ? 'daily_mismatch' : ids.length < 2 ? 'proof_pending' : '';
  const present = new Set(bars.map(b => b.minute));
  return {
    source, kind: sym.kind, capturedAt, barCount: bars.length, firstMinute: bars[0].minute, lastMinute: bars.at(-1).minute,
    missingMinutes: SLOTS.filter(m => !present.has(m)), forming: !!bars.at(-1).forming,
    hasAmount: bars.every(b => b.amount != null), sampledOhlc: sampled, reason,
    finalized: !reason, verifiedDailyOpen: bar?.open, verifiedDailyClose: bar?.close,
    verifiedDailyHigh: bar?.high, verifiedDailyLow: bar?.low, verifiedDailyVolumeLots: volume,
    verifiedSourceDomain: context.domain, fingerprint, vendors: ids, prevClose: prevClose ?? null,
    referenceObserved: Boolean(quote?.prevClose > 0 || (day.referenceObserved ?? (day.prevClose > 0))),
    limitUp, limitDown, limitsEstimated: outside || !limited, minuteVersion: minuteVersion(bars)
  };
}

/** 派生库独占分钟数据和回放缓存，所有写操作都在自己的 SQLite 事务内完成。 */
export class IntradayStore {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS minute_bars (
          symbol TEXT NOT NULL, tradeDate TEXT NOT NULL, minute INTEGER NOT NULL,
          open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
          volumeLots REAL NOT NULL, amount REAL, source TEXT NOT NULL, PRIMARY KEY(symbol,tradeDate,minute)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS minute_day_meta (
          symbol TEXT NOT NULL, tradeDate TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
          barCount INTEGER NOT NULL, hasAmount INTEGER NOT NULL, sampledOhlc INTEGER NOT NULL, finalized INTEGER NOT NULL,
          verifiedDailyOpen REAL, verifiedDailyClose REAL, verifiedDailyHigh REAL, verifiedDailyLow REAL,
          verifiedDailyVolumeLots REAL, verifiedSourceDomain TEXT, prevClose REAL, limitUp REAL, limitDown REAL,
          limitsEstimated INTEGER NOT NULL, capturedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
          evidence TEXT NOT NULL, PRIMARY KEY(symbol,tradeDate)
        );
        CREATE INDEX IF NOT EXISTS idx_minute_meta_date ON minute_day_meta(tradeDate);
        CREATE TABLE IF NOT EXISTS intraday_t0_events (
          id TEXT PRIMARY KEY, symbol TEXT NOT NULL, watchId TEXT NOT NULL, tradeDate TEXT NOT NULL, minute INTEGER NOT NULL,
          hitSeq INTEGER NOT NULL, action TEXT NOT NULL, triggerSource TEXT, price REAL NOT NULL, policy TEXT NOT NULL,
          reason TEXT NOT NULL, riskConflict INTEGER NOT NULL, alignedWithWave INTEGER NOT NULL,
          positionOpenedAt TEXT NOT NULL, pushed INTEGER NOT NULL DEFAULT 0, waveCovered INTEGER NOT NULL DEFAULT 0,
          createdAt TEXT NOT NULL, endedAt TEXT, quoteObservedAt INTEGER, UNIQUE(symbol,watchId,positionOpenedAt,tradeDate,action,hitSeq)
        );
        CREATE INDEX IF NOT EXISTS idx_t0_events_sym_date ON intraday_t0_events(symbol,tradeDate);
        CREATE INDEX IF NOT EXISTS idx_t0_active ON intraday_t0_events(watchId) WHERE endedAt IS NULL;
        CREATE TABLE IF NOT EXISTS intraday_open_reference (
          symbol TEXT NOT NULL, tradeDate TEXT NOT NULL, domain TEXT NOT NULL, prevClose REAL NOT NULL,
          observedAt INTEGER NOT NULL, capturedAt INTEGER NOT NULL, PRIMARY KEY(symbol,tradeDate,domain)
        );
        CREATE TABLE IF NOT EXISTS intraday_replay_cache (
          symbol TEXT NOT NULL, tradeDate TEXT NOT NULL, cacheKey TEXT NOT NULL, resultJson TEXT NOT NULL,
          createdAt TEXT NOT NULL, PRIMARY KEY(symbol,tradeDate,cacheKey)
        );`);
      if (!this.db.prepare('PRAGMA table_info(intraday_t0_events)').all().some(c => c.name === 'quoteObservedAt')) {
        this.db.exec('ALTER TABLE intraday_t0_events ADD COLUMN quoteObservedAt INTEGER');
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  /** 仅记录首根分钟收柱前亲历的参考价。历史补档不能倒推当时已知的除权依据。 */
  observeOpen(symbol, domain, quote, now) {
    const time = getShanghaiTime(now);
    if (time.minutesOfDay < 555 || time.minutesOfDay > 570 || time.dateStr !== quote?.quoteDate ||
        !isMarketQuoteCurrent(quote, now) || !(quote.prevClose > 0) || quote.quoteObservedAt > now) return;
    this.db.prepare('INSERT OR REPLACE INTO intraday_open_reference VALUES (?,?,?,?,?,?)')
      .run(symbol, time.dateStr, domain, quote.prevClose, quote.quoteObservedAt, now);
  }

  openingReference(symbol, date, domain) {
    return this.db.prepare('SELECT * FROM intraday_open_reference WHERE symbol=? AND tradeDate=? AND domain=?')
      .get(symbol, date, domain);
  }

  /** 事件 ID 同时绑定持仓、行情域、决策版本和连续命中序号。重启可接续，日预算仍独立在内存中。 */
  observeEvent(item, signal, status, domain, now) {
    const { quoteDate, quoteObservedAt } = signal.levels;
    const action = status.status === 'eligible' ? status.action : '';
    const stamp = new Date(now).toISOString();
    const symbol = item.tencentCode;
    const at = item.positionOpenedAt;
    if (!at || !['t_sell','t_buy'].includes(action)) return this.endEvents(item.id, now);
    const key = [symbol, item.id, at, quoteDate, action];
    const latest = this.db.prepare(`SELECT id,hitSeq,pushed,waveCovered,endedAt,price,minute,createdAt,quoteObservedAt,reason FROM intraday_t0_events
      WHERE symbol=? AND watchId=? AND positionOpenedAt=? AND tradeDate=? AND action=? ORDER BY hitSeq DESC LIMIT 1`).get(...key);
    const identity = seq => digest([...key, domain, item.decisionRevision, status.effectivePolicy, seq]);
    if (latest && !latest.endedAt && latest.id === identity(latest.hitSeq)) {
      latest.quoteObservedAt ??= Date.parse(quoteDate + 'T00:00:00+08:00') + latest.minute * 60000;
      return latest;
    }
    const seq = (latest?.hitSeq ?? 0) + 1;
    const id = identity(seq);
    this.#write(() => {
      this.endEvents(item.id, now);
      this.db.prepare(`INSERT INTO intraday_t0_events
        (id,symbol,watchId,tradeDate,minute,hitSeq,action,triggerSource,price,policy,reason,riskConflict,alignedWithWave,positionOpenedAt,createdAt,quoteObservedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,symbol,item.id,quoteDate,getShanghaiTime(quoteObservedAt).minutesOfDay,
          seq,action,status.triggerSource ?? null,signal.price,status.effectivePolicy,status.reason ?? '',+!!status.riskConflict,
          +!!status.alignedWithWave,at,stamp,quoteObservedAt);
    });
    return { id, hitSeq: seq };
  }

  endEvents(watchId, now) {
    this.db.prepare('UPDATE intraday_t0_events SET endedAt=? WHERE endedAt IS NULL AND (? IS NULL OR watchId=?)')
      .run(new Date(now).toISOString(),watchId ?? null,watchId ?? null);
  }

  markDelivery(id, wave) {
    if (id) this.db.prepare(wave
      ? 'UPDATE intraday_t0_events SET waveCovered=1 WHERE id=?'
      : 'UPDATE intraday_t0_events SET pushed=1 WHERE id=?').run(id);
  }

  events(symbol, date) {
    return this.db.prepare('SELECT * FROM intraday_t0_events WHERE symbol=? AND tradeDate=? ORDER BY minute, rowid').all(symbol,date);
  }

  /** 仅存储已核验日的派生结果，每日保留最近使用的参数组合。 */
  cachedReplay(symbol, date, key, compute) {
    const hit = this.db.prepare('SELECT resultJson FROM intraday_replay_cache WHERE symbol=? AND tradeDate=? AND cacheKey=?')
      .get(symbol,date,key);
    if (hit) return JSON.parse(hit.resultJson);
    const result = compute();
    this.#write(() => {
      this.db.prepare('DELETE FROM intraday_replay_cache WHERE symbol=? AND tradeDate=?').run(symbol,date);
      this.db.prepare('INSERT INTO intraday_replay_cache VALUES (?,?,?,?,?)')
        .run(symbol,date,key,JSON.stringify(result),new Date().toISOString());
    });
    return result;
  }

  /** 日线钻取只返回真实归档日期，不从交易日历推测。 */
  dates(symbol) {
    return this.db.prepare('SELECT tradeDate FROM minute_day_meta WHERE symbol=? ORDER BY tradeDate')
      .all(symbol).map(row => row.tradeDate);
  }

  #write(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 不信任历史 finalized 位。主库变更后旧记录只能作为待核验数据。 */
  readDay(sym, date, context) {
    const key = sym.tencentCode;
    const row = this.db.prepare('SELECT * FROM minute_day_meta WHERE symbol=? AND tradeDate=?').get(key, date);
    if (!row) return null;
    const { evidence, ...columns } = row;
    const meta = { ...columns, ...JSON.parse(evidence) };
    for (const k of ['hasAmount', 'sampledOhlc', 'limitsEstimated', 'finalized']) meta[k] = Boolean(meta[k]);
    const bars = this.db.prepare('SELECT * FROM minute_bars WHERE symbol=? AND tradeDate=? ORDER BY minute').all(key, date);
    if (!bars.length) return null;
    if (meta.forming) bars.at(-1).forming = true;
    if (meta.minuteVersion !== minuteVersion(bars)) {
      return { meta: { ...meta, vendors: [], finalized: false, reason: 'minute_changed' }, bars: [] };
    }
    const input = context.forDate(date);
    if (!input.fingerprint || input.fingerprint !== meta.fingerprint || meta.verifiedSourceDomain !== context.domain ||
        (meta.finalized && new Set(meta.vendors).size < 2)) {
      meta.vendors = [];
      if (meta.finalized) meta.reason = 'daily_changed';
      meta.finalized = false;
    }
    return { meta, bars };
  }

  saveDayBars(sym, date, day, context, proof = []) {
    const { bars, source, capturedAt } = day;
    if (!isBarDate(date) || !bars.length || !Number.isFinite(capturedAt) ||
        bars.some((b, i) => b.tradeDate !== date || b.source !== source || !SLOTS.includes(b.minute) ||
          (i && b.minute <= bars[i - 1].minute) || !hasValidOhlc(b) || !Number.isFinite(b.volumeLots) || b.volumeLots < 0 ||
          (b.amount != null && (!Number.isFinite(b.amount) || b.amount < 0)))) throw new Error('无效的分钟日数据');
    const key = sym.tencentCode;
    const old = this.readDay(sym, date, context);
    const meta = inspectMinuteDay(sym, date, day, context, proof);
    if (old?.bars.length) {
      const { meta: prev } = old;
      if (prev.finalized || capturedAt < prev.capturedAt || (!meta.finalized && prev.reason === 'daily_changed')) return false;
      if (!meta.finalized && (prev.lastMinute > meta.lastMinute || prev.barCount > bars.length ||
          (!prev.sampledOhlc && meta.sampledOhlc && prev.barCount === bars.length))) return false;
    }
    this.#write(() => {
      this.db.prepare('DELETE FROM minute_bars WHERE symbol=? AND tradeDate=?').run(key, date);
      const insert = this.db.prepare('INSERT INTO minute_bars VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const b of bars) insert.run(key, date, b.minute, b.open, b.high, b.low, b.close, b.volumeLots, b.amount, source);
      const { firstMinute, lastMinute, missingMinutes, forming, reason, fingerprint, vendors, minuteVersion } = meta;
      this.db.prepare('INSERT OR REPLACE INTO minute_day_meta VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(key, date, source, sym.kind, bars.length, +meta.hasAmount, +meta.sampledOhlc, +meta.finalized,
          meta.verifiedDailyOpen ?? null, meta.verifiedDailyClose ?? null, meta.verifiedDailyHigh ?? null,
          meta.verifiedDailyLow ?? null, meta.verifiedDailyVolumeLots, context.domain, meta.prevClose,
          meta.limitUp, meta.limitDown, +meta.limitsEstimated, capturedAt, context.now,
          JSON.stringify({ firstMinute, lastMinute, missingMinutes, forming, reason, fingerprint, vendors, minuteVersion,
            referenceObserved: meta.referenceObserved, name: day.name }));
      this.db.prepare('DELETE FROM intraday_replay_cache WHERE symbol=? AND tradeDate=?').run(key, date);
    });
    return true;
  }

  /** 历史观察事件独立留存，仅清理不在自选或持仓中的临时图表和回放。 */
  pruneUnwatched(watched, retentionDays = 60, today) {
    const cutoff = new Date(Date.parse(today) - retentionDays * 86400000).toISOString().slice(0, 10);
    const expired = this.db.prepare('SELECT symbol,tradeDate FROM minute_day_meta WHERE tradeDate<?').all(cutoff)
      .filter(row => !watched.has(row.symbol));
    if (!expired.length) return;
    this.#write(() => {
      for (const table of ['minute_bars', 'minute_day_meta', 'intraday_replay_cache']) {
        const drop = this.db.prepare(`DELETE FROM ${table} WHERE symbol=? AND tradeDate=?`);
        for (const row of expired) drop.run(row.symbol, row.tradeDate);
      }
    });
  }
}
