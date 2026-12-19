import { setImmediate as yieldLoop } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { hasValidOhlc, isBarDate, isTradableSymbol } from './input.js';
import { priceTick } from './priceBasis.js';
import { SLOTS } from './intradayResample.js';
import { getExchangeLimitPrices } from './market/exchangeRules.js';
import { hasFinalizedProof, historyCalendarKey } from './market/history.js';
import { detectVerifiedExRightEvent } from './market/exRight.js';
import { verifiedDailyLots } from './market/intradaySources.js';
import { getShanghaiTime, isMarketQuoteCurrent, latestCompletedTradingDate, tradingDateEvidence, tradingDateState } from './tradingClock.js';

const retentionTables = ['minute_bars', 'minute_day_meta', 'intraday_replay_cache', 'intraday_observed_names', 'intraday_open_reference'];

/** 上海自然日含今天。无效期限不得退化为删除全部。 */
export function retentionCutoff(days, today) {
  if (!isBarDate(today) || !Number.isInteger(days) || days < 30 || days > 1095) throw new Error('无效的分钟保留范围');
  return new Date(Date.parse(today) - (days - 1) * 86400000).toISOString().slice(0, 10);
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 证券代码和空白占位符不提供名称证据。 */
export function minuteStockName(value) {
  if (typeof value !== 'string') return '';
  const text = value.normalize('NFKC').replace(/\s/g, '');
  return /^(?:(?:sh|sz|bj|[01]\.)?\d+(?:\.(?:sh|sz|bj))?|[-—]+)$/i.test(text) ? '' : text;
}
/** 归档、实时读取与离线验收共用相同的分钟内容指纹。 */
export const minuteVersion = bars => digest(bars.map(b =>
  [b.minute, b.open, b.high, b.low, b.close, b.volumeLots, b.amount]));

/** 按上海已收分钟槽计算当前应有末槽，午休维持 11:30（690），盘后维持 15:00（900）。 */
export function expectedLastSlot(date, now) {
  const clock = getShanghaiTime(now);
  const end = date === clock.dateStr ? clock.minutesOfDay : 900;
  return SLOTS.findLast(m => m <= end) ?? 0;
}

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
    ? (levels.intradayEvidence?.quote ?? (levels.quotePrevClose > 0 ? { prevClose: levels.quotePrevClose } : null)) : null;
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
    const volume = verifiedDailyLots(sym, bar, source);
    const reference = event?.exRightPrevClose ?? bar?.referencePrevClose ?? prev?.close;
    // v2 重新核验旧版可能忽略冲突的日线证明，同时隔离依赖旧证明的回放缓存。
    const fingerprint = eligible ? digest([2, domain, calendar, date, bar.open, bar.close, bar.high, bar.low, volume,
      reference, bar.limitUp, bar.limitDown, event, adjusted.get(date)?.exRightPreviousDate]) : null;
    return { bar, eligible, vendors, volume, fingerprint, reference,
      quote: levels?.quoteDate === date ? live : null };
  } };
}

/** 只复用上游原始前收。报价给出的前收和限价随本次读取的核验结果变化。 */
function minuteReference(sym, date, sourcePrevClose, { bar, reference, quote }, high, low) {
  const prevClose = bar ? reference ?? sourcePrevClose : quote?.prevClose ?? sourcePrevClose ?? reference;
  const inferred = getExchangeLimitPrices(prevClose, sym.code, sym.kind, date);
  const limited = sym.kind !== 'index' && Number.isFinite(inferred.limitUp);
  const limitUp = limited ? bar?.limitUp ?? quote?.limitUp ?? inferred.limitUp : null;
  const limitDown = limited ? bar?.limitDown ?? quote?.limitDown ?? inferred.limitDown : null;
  const tolerance = priceTick(sym.kind) / 2 + 1e-8;
  const outside = limited && (high > limitUp + tolerance || low < limitDown - tolerance);
  return { sourcePrevClose: sourcePrevClose ?? null, prevClose: prevClose ?? null,
    referenceObserved: quote?.prevClose > 0 || sourcePrevClose > 0, limitUp, limitDown, limitsEstimated: outside || !limited };
}

/** 对账只接受已收齐的原始分钟。抽样或缺槽数据仍可留作有来源标识的看盘数据。 */
export function inspectMinuteDay(sym, date, day, context, proof = []) {
  const { source, bars, capturedAt } = day;
  const input = context.forDate(date);
  const { bar, eligible, vendors, volume, fingerprint } = input;
  const tolerance = priceTick(sym.kind) / 2 + 1e-8;
  const sampled = source === 'tencent';
  let sourcePrevClose = day.prevClose;
  if (day.verifiedSourceDomain) sourcePrevClose = day.verifiedSourceDomain === context.domain ? day.sourcePrevClose : null;
  const high = Math.max(...bars.map(b => b.high)), low = Math.min(...bars.map(b => b.low));
  const sum = bars.reduce((total, b) => total + b.volumeLots, 0);
  const complete = bars.length === SLOTS.length && !bars.at(-1).forming;
  const matches = eligible && volume != null && Math.abs(bars[0].open - bar.open) <= tolerance &&
    Math.abs(bars.at(-1).close - bar.close) <= tolerance &&
    Math.abs(high - bar.high) <= (sampled ? bar.high * 0.0015 : tolerance) &&
    Math.abs(low - bar.low) <= (sampled ? bar.low * 0.0015 : tolerance) &&
    (volume === 0 ? sum === 0 : sum > 0 && Math.abs(sum - volume) <= Math.max(5, volume * 0.015));
  const ids = [...new Set((vendors.length ? vendors : [...(proof ?? [])]).filter(id => typeof id === 'string' && id))].sort();
  const reason = !complete ? 'incomplete' : sampled ? 'sampled_ohlc' : !eligible ? 'daily_pending' :
    !matches ? 'daily_mismatch' : proof === null ? 'proof_conflict' : ids.length < 2 ? 'proof_pending' : '';
  const present = new Set(bars.map(b => b.minute));
  return {
    source, kind: sym.kind, capturedAt, barCount: bars.length, firstMinute: bars[0].minute, lastMinute: bars.at(-1).minute,
    missingMinutes: SLOTS.filter(m => !present.has(m)), forming: !!bars.at(-1).forming,
    hasAmount: bars.every(b => b.amount != null), sampledOhlc: sampled, reason,
    finalized: !reason, verifiedDailyOpen: bar?.open, verifiedDailyClose: bar?.close,
    verifiedDailyHigh: bar?.high, verifiedDailyLow: bar?.low, verifiedDailyVolumeLots: volume,
    verifiedSourceDomain: context.domain, fingerprint, vendors: ids, minuteVersion: minuteVersion(bars),
    ...minuteReference(sym, date, sourcePrevClose, input, high, low)
  };
}

/** 派生库独占分钟数据和回放缓存，所有写操作都在自己的 SQLite 事务内完成。 */
export class IntradayStore {
  cutoff = '';

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0;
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
        CREATE TABLE IF NOT EXISTS intraday_observed_names (
          symbol TEXT NOT NULL, tradeDate TEXT NOT NULL, domain TEXT NOT NULL, name TEXT NOT NULL,
          PRIMARY KEY(symbol,tradeDate,domain)
        );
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

  /** 扫盘和已接受的分钟响应共用同一份按交易日、行情域隔离的名称证据。 */
  observeName(sym, domain, quote) {
    this.#rememberName(sym, domain, quote.quoteDate, quote.quoteObservedAt, quote.name);
  }

  #rememberName(sym, domain, date, observedAt, value) {
    if (date < this.cutoff) return;
    const name = minuteStockName(value);
    if (sym.kind !== 'stock' || !domain || !name || !Number.isFinite(observedAt) ||
        date !== getShanghaiTime(observedAt).dateStr) return;
    // 同日若出现受限名称，不让正常简称覆盖已知反证。
    const insert = isTradableSymbol({ ...sym, name }) ? 'INSERT OR IGNORE' : 'INSERT OR REPLACE';
    this.db.prepare(insert + ' INTO intraday_observed_names VALUES (?,?,?,?)')
      .run(sym.tencentCode, date, domain, name);
  }

  observedName(symbol, date, domain) {
    return this.db.prepare('SELECT name FROM intraday_observed_names WHERE symbol=? AND tradeDate=? AND domain=?')
      .get(symbol, date, domain)?.name;
  }

  /** 仅记录首根分钟收柱前亲历的参考价。历史补档不能倒推当时已知的除权依据。 */
  observeOpen(symbol, domain, quote, now) {
    if (quote?.quoteDate < this.cutoff) return;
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

  /** 保留复盘默认指纹和最多三个试算变体，证据失效仍由原有归档事务整日清除。 */
  cachedReplay(symbol, date, key, compute, { readOnly = false, protectedKey = null, maxVariants = 3 } = {}) {
    if (date < this.cutoff) return { skippedReason: '分钟归档已超过保留期限' };
    const hit = this.db.prepare('SELECT resultJson FROM intraday_replay_cache WHERE symbol=? AND tradeDate=? AND cacheKey=?')
      .get(symbol,date,key);
    if (hit) {
      const cached = JSON.parse(hit.resultJson);
      // 旧内核可能丢弃上午最后一槽受阻的平仓单，其他模拟仍可直接复用。
      if (cached.middayExitChecked || !cached.blocked?.some(b => b.minute === 690 && b.leg === 'exit')) return cached;
    }
    if (readOnly) return { skippedReason:'缓存已失效或模拟参数不同' };
    const result = compute();
    this.#write(() => {
      this.db.prepare('INSERT OR REPLACE INTO intraday_replay_cache VALUES (?,?,?,?,?)')
        .run(symbol,date,key,JSON.stringify(result),new Date().toISOString());
      this.db.prepare(`DELETE FROM intraday_replay_cache WHERE symbol=? AND tradeDate=?
        AND cacheKey IS NOT ? AND cacheKey NOT IN (
          SELECT cacheKey FROM intraday_replay_cache WHERE symbol=? AND tradeDate=? AND cacheKey IS NOT ?
          ORDER BY createdAt DESC, cacheKey DESC LIMIT ?)`)
        .run(symbol,date,protectedKey,symbol,date,protectedKey,maxVariants);
    });
    return result;
  }

  /** 日线钻取只返回真实归档日期，不从交易日历推测。 */
  dates(symbol) {
    return this.db.prepare('SELECT tradeDate FROM minute_day_meta WHERE symbol=? AND tradeDate>=? ORDER BY tradeDate')
      .all(symbol, this.cutoff).map(row => row.tradeDate);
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
    if (date < this.cutoff) return null;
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
      if (meta.finalized || meta.reason === 'proof_conflict') meta.reason = 'daily_changed';
      meta.finalized = false;
    }
    if (date > context.last) {
      const sourcePrevClose = meta.verifiedSourceDomain === context.domain ? meta.sourcePrevClose : null;
      Object.assign(meta, minuteReference(sym, date, sourcePrevClose, input,
        Math.max(...bars.map(b => b.high)), Math.min(...bars.map(b => b.low))));
    }
    return { meta, bars };
  }

  saveDayBars(sym, date, day, context, proof = []) {
    if (date < this.cutoff) return false;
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
      if (prev.finalized || capturedAt < prev.capturedAt) return false;
      if (!meta.finalized && prev.reason === 'daily_changed') {
        // 旧证明复验失败只记本次冲突，不替换旧分钟或沿用原有票数。
        if (meta.reason !== 'proof_conflict' || prev.minuteVersion !== meta.minuteVersion ||
            prev.verifiedSourceDomain !== context.domain) return false;
        this.#write(() => {
          this.db.prepare(`UPDATE minute_day_meta SET finalized=0, updatedAt=?,
            evidence=json_set(evidence,'$.reason','proof_conflict','$.fingerprint',?,'$.vendors',json('[]'))
            WHERE symbol=? AND tradeDate=?`).run(context.now, meta.fingerprint, key, date);
          this.db.prepare('DELETE FROM intraday_replay_cache WHERE symbol=? AND tradeDate=?').run(key, date);
        });
        return false;
      }
      if (prev.reason === 'proof_conflict' && !meta.finalized && prev.minuteVersion === meta.minuteVersion) return false;
      const sameSpan = prev.lastMinute === meta.lastMinute && prev.barCount === bars.length;
      const degrades = (!prev.sampledOhlc && meta.sampledOhlc) ||
        (!prev.forming && (
          meta.forming ||
          (prev.referenceObserved && !meta.referenceObserved) ||
          (!prev.limitsEstimated && meta.limitsEstimated)
        ));
      if (!meta.finalized && (prev.lastMinute > meta.lastMinute || prev.barCount > bars.length || (sameSpan && degrades))) return false;
    }
    this.#write(() => {
      // 换源覆盖整日前先迁入旧版只保存在 evidence 中的当日名称，严禁跨域搬用。
      const prev = old?.meta;
      if (prev) this.#rememberName(sym, prev.verifiedSourceDomain, date, prev.capturedAt, prev.name);
      const name = (!day.verifiedSourceDomain || day.verifiedSourceDomain === context.domain) &&
        getShanghaiTime(capturedAt).dateStr === date ? day.name : '';
      this.#rememberName(sym, context.domain, date, capturedAt, name);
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
            referenceObserved: meta.referenceObserved, sourcePrevClose: meta.sourcePrevClose, name }));
      this.db.prepare('DELETE FROM intraday_replay_cache WHERE symbol=? AND tradeDate=?').run(key, date);
    });
    return true;
  }

  /** 在五张表的复合主键上逐标的前进，分别寻找孤立记录。每次最多读取一个交易日的数据量。 */
  async *#expired(cutoff, current) {
    const symbols = retentionTables.map(table => this.db.prepare(
      `SELECT symbol FROM ${table} WHERE symbol>? ORDER BY symbol LIMIT 1`));
    const counts = retentionTables.map(table => this.db.prepare(
      `SELECT tradeDate,COUNT(*) AS n FROM ${table} WHERE symbol=? AND tradeDate>? AND tradeDate<? GROUP BY tradeDate ORDER BY tradeDate LIMIT 1`));
    let symbol = '', steps = 0;
    while (current()) {
      symbol = symbols.map(q => q.get(symbol)?.symbol).filter(Boolean).sort()[0];
      if (!symbol) return;
      let date = '';
      do {
        const rows = counts.map(q => q.get(symbol, date, cutoff)).filter(Boolean);
        date = rows.map(r => r.tradeDate).sort()[0];
        if (date) yield { symbol, date, rows: rows.reduce((n, r) => n + (r.tradeDate === date ? r.n : 0), 0) };
        if (++steps % 16 === 0) await yieldLoop();
      } while (date && current());
    }
  }

  /** 预览只读，按全库不同标的、不同日期与实际行数分别汇总（包含持仓、快查和多行情域）。 */
  async previewPruneImpact(days, today, holdings = new Set()) {
    const cutoff = retentionCutoff(days, today);
    const symbols = new Set(), dates = new Set();
    let estimatedRows = 0, earliestDate = null;
    for await (const row of this.#expired(cutoff, () => true)) {
      symbols.add(row.symbol);
      dates.add(row.date);
      estimatedRows += row.rows;
      if (!earliestDate || row.date < earliestDate) earliestDate = row.date;
    }
    return { days, today, cutoff, earliestDate, symbolCount: symbols.size, tradingDays: dates.size, estimatedRows,
      holdingSymbolCount: [...symbols].filter(symbol => holdings.has(symbol)).length };
  }

  /** 收紧写入边界后再分批删除。每个标的日的证据和缓存原子删除，不处理独立的观察事件。 */
  async pruneExpired(days, today, current = () => true) {
    const cutoff = retentionCutoff(days, today);
    if (!current()) return false;
    this.cutoff = cutoff;
    const drops = retentionTables.map(table => this.db.prepare(`DELETE FROM ${table} WHERE symbol=? AND tradeDate=?`));
    let batch = [], size = 0;
    const flush = () => this.#write(() => {
      for (const { symbol, date } of batch) for (const stmt of drops) stmt.run(symbol, date);
    });
    for await (const row of this.#expired(cutoff, current)) {
      if (!current()) return false;
      batch.push(row);
      size += row.rows;
      if (size >= 960 || batch.length >= 100) {
        flush();
        batch = [];
        size = 0;
        await yieldLoop();
      }
    }
    if (!current()) return false;
    if (batch.length) flush();
    return true;
  }

  /** 已归档天数按真实存在的分钟日去重，不等同于可回放日。 */
  coverage(symbol) {
    const where = symbol ? 'WHERE symbol=? AND tradeDate>=?' : 'WHERE tradeDate>=?';
    return { ...this.db.prepare(`SELECT MIN(tradeDate) AS earliestDate, MAX(tradeDate) AS latestDate,
      COUNT(DISTINCT tradeDate) AS archivedDays FROM minute_day_meta ${where}`).get(...(symbol ? [symbol] : []), this.cutoff) };
  }
}
