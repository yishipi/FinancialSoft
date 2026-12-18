import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isTradableSymbol } from './input.js';
import { getShanghaiTime, latestCompletedTradingDate } from './tradingClock.js';
import { IntradaySources } from './market/intradaySources.js';
import { expectedLastSlot, inspectMinuteDay, IntradayStore, minuteContext, minuteCoverage, retentionCutoff } from './intradayStore.js';

const proofWindow = (ctx, dates) => JSON.stringify(dates.map(date => ctx.forDate(date).fingerprint));

/** 15:05 至 15:11 暂不请求当日分钟，盘前及休市日可补上一次收盘。 */
export function archiveDates(now, holidays) {
  const { minutesOfDay } = getShanghaiTime(now);
  let cursor = minutesOfDay >= 905 && minutesOfDay < 912 ? now - 7 * 60000 : now;
  const dates = [];
  for (let i = 0; i < 5; i++) {
    const date = latestCompletedTradingDate(cursor, holidays);
    dates.unshift(date);
    cursor = Date.parse(date + 'T09:00:00+08:00');
  }
  return dates;
}

const tracked = item => (item.enabled || item.positionStatus === 'holding') && isTradableSymbol(item);

/** 派生归档与主扫描相互隔离。只读主库，不触发主行情采集、策略或推送。 */
export class IntradayArchive {
  #timer;
  #run;
  #controller;
  #closed = false;
  #window = '';
  #attempts = new Map();
  #recentCharts = new Map();

  constructor(path, store, { holidays, busy, now = Date.now, fetchImpl, sources = new IntradaySources({ now, fetchImpl }) }) {
    this.minutes = new IntradayStore(path);
    this.store = store;
    this.holidays = holidays;
    this.busy = busy;
    this.now = now;
    this.sources = sources;
    store.onHistoryPublished = sym => queueMicrotask(() => {
      if (this.#closed) return;
      try { this.reverify(sym); } catch (error) { this.lastError = error.message; }
    });
  }

  #maintenanceTimer;
  #maintenance;
  #retentionKey = '';
  #completed = '';
  #retentionError = '';
  #previewKey = randomBytes(32);

  /** 独立于行情调度。停扫、周末和交易窗口不变时也会检查，失败留到下次重试。 */
  startMaintenance() {
    if (this.#closed || this.#maintenanceTimer) return;
    this.#maintenanceTimer = setInterval(() => this.maintainRetention(), 60_000);
    this.#maintenanceTimer.unref();
    void this.maintainRetention();
  }

  maintainRetention() {
    if (this.#closed) return;
    try {
      const settings = this.store.settings();
      if (!settings.intradayRetentionConfirmed) return;
      const days = settings.intradayMinuteRetentionDays;
      const today = getShanghaiTime(this.now()).dateStr;
      const key = today + '/' + days;
      if (key !== this.#retentionKey) {
        this.#retentionKey = key;
        this.#completed = '';
        this.minutes.cutoff = retentionCutoff(days, today);
      }
      if (this.#maintenance || this.#completed === key) return this.#maintenance;
      const current = () => !this.#closed && this.#retentionKey === key;
      this.#maintenance = this.minutes.pruneExpired(days, today, current).then(done => {
        if (done && current()) {
          this.#completed = key;
          this.#retentionError = '';
        }
      }).catch(() => {
        this.#retentionError = '分钟清理未完成，将自动重试';
      }).finally(() => {
        this.#maintenance = null;
        if (!current() && !this.#closed) void this.maintainRetention();
      });
      return this.#maintenance;
    } catch {
      this.#retentionError = '分钟清理配置不可用，将自动重试';
    }
  }

  /** 预览凭证绑定当前设置、上海日期与实际影响，配置保存前重新核对。 */
  async previewRetention(days) {
    const settings = this.store.settings();
    const today = getShanghaiTime(this.now()).dateStr;
    const holdings = new Set(this.store.listWatchlist().filter(item => item.positionStatus === 'holding').map(item => item.tencentCode));
    const impact = await this.minutes.previewPruneImpact(days, today, holdings);
    const currentDays = settings.intradayMinuteRetentionDays;
    const enabled = settings.intradayRetentionConfirmed;
    const previewToken = createHmac('sha256', this.#previewKey)
      .update(JSON.stringify([impact, currentDays, enabled])).digest('base64url');
    return { ...impact, currentDays, enabled, confirmationRequired: !enabled || days < currentDays, previewToken };
  }

  retentionStatus(settings) {
    try {
      return { days: settings.intradayMinuteRetentionDays, enabled: settings.intradayRetentionConfirmed,
        cutoff: this.minutes.cutoff || null, running: !!this.#maintenance, error: this.#retentionError,
        ...this.minutes.coverage() };
    } catch { return null; }
  }

  context(sym) {
    const now = this.now();
    return minuteContext(this.store, sym, now, this.holidays(now));
  }

  /** 看图仅复用本日期已成功写入的版本。跨过新收柱槽立刻穿透，滞后数据缩短冷却至 3 秒防请求风暴。 */
  async refreshChartDay(sym, date, start, record, signal, current) {
    const fingerprint = start.forDate(date).fingerprint;
    const key = [sym.tencentCode, date, start.domain, start.calendar, start.last, fingerprint].join('|');
    for (const [id, entry] of this.#recentCharts) if (entry.until <= start.now) this.#recentCharts.delete(id);
    const recent = this.#recentCharts.get(key);
    const slotMinute = expectedLastSlot(date, start.now);
    if (recent && record?.bars.length && recent.version === record.meta.minuteVersion &&
        recent.capturedAt === record.meta.capturedAt && slotMinute <= recent.slotMinute) {
      return { record, context: start, cached: false };
    }
    const selected = await this.collectDays(sym, [date], start, signal, 'chart');
    const context = current();
    const day = selected.get(date);
    const accepted = day && fingerprint === context.forDate(date).fingerprint &&
      this.minutes.saveDayBars(sym, date, day, context);
    const saved = this.minutes.readDay(sym, date, context);
    if (accepted) {
      const behind = minuteCoverage(date, saved.bars, context.now).behind;
      this.#recentCharts.set(key, {
        until: this.now() + (behind ? 3000 : 10000),
        version: saved.meta.minuteVersion,
        capturedAt: day.capturedAt,
        slotMinute: expectedLastSlot(date, day.capturedAt)
      });
    }
    return { record: saved, context, cached: !accepted };
  }

  /** 看盘和补档共用同一逐日质量判据，进行中的交易日允许返回盘中截面。 */
  collectDays(sym, dates, context, signal, mode = 'archive') {
    return this.sources.collect(sym, { dates, holidays: this.holidays(context.now), signal, mode, domain: context.domain,
      accept(day, date) {
        const meta = inspectMinuteDay(sym, date, day, context);
        if (date > context.last) {
          const { complete, last, count } = minuteCoverage(date, day.bars, context.now);
          if (complete && !meta.sampledOhlc && (!meta.limitsEstimated || sym.kind === 'index')) return true;
          // 尾部时效优先，其次是实际覆盖，最后优先采用非抽样源。
          return last * 1000 + count * 2 + (meta.sampledOhlc ? 1 : 2);
        }
        if (meta.finalized || ['proof_pending', 'daily_pending'].includes(meta.reason)) return true;
        if (meta.reason === 'daily_mismatch') return false;
        return meta.barCount + (meta.sampledOhlc ? 0 : 240);
      }
    });
  }

  /** 主库刚完成收盘核验，直接重用本地完整分钟，无额外网络访问。 */
  reverify(sym) {
    const item = this.store.findWatchBySecid(sym.secid);
    if (!item || !tracked(item)) return;
    const ctx = this.context(sym);
    const attempt = this.#attempts.get(sym.tencentCode);
    if (attempt && attempt.proof !== proofWindow(ctx, attempt.dates)) this.#attempts.delete(sym.tencentCode);
    const old = this.minutes.readDay(sym, ctx.last, ctx);
    if (!old?.bars.length || old.meta.finalized || !ctx.forDate(ctx.last).eligible) return;
    const day = { ...old.meta, bars: old.bars };
    if (inspectMinuteDay(sym, ctx.last, day, ctx).finalized) {
      this.minutes.saveDayBars(sym, ctx.last, day, ctx);
    }
  }

  /** 整批请求只产生按日独立的证明，不将最新收盘日的供应商名单复制到往日。 */
  async archiveSymbol(sym, dates, signal, before = this.context(sym)) {
    const previous = new Map(dates.map(date => [date, this.minutes.readDay(sym, date, before)]));
    const pending = dates.filter(date => !previous.get(date)?.meta.finalized);
    if (!pending.length) return true;
    signal.throwIfAborted();
    const candidates = new Map();
    for (const date of pending) {
      const old = previous.get(date);
      if (!old?.bars.length) continue;
      const day = { ...old.meta, bars: old.bars };
      const meta = inspectMinuteDay(sym, date, day, before);
      if (meta.finalized || meta.reason === 'proof_pending') candidates.set(date, day);
    }
    const missing = pending.filter(date => !candidates.has(date));
    if (missing.length) {
      const selected = await this.collectDays(sym, missing, before, signal);
      for (const [date, day] of selected) candidates.set(date, day);
    }
    signal.throwIfAborted();
    // 缺槽或抽样的分钟日不能定稿，无需为这些日期额外拉取历史日线。
    const needProof = [...candidates].filter(([date, day]) =>
      inspectMinuteDay(sym, date, day, before).reason === 'proof_pending').map(([date]) => before.forDate(date).bar);
    const proof = needProof.length ? await this.sources.proveHistory(sym, needProof, signal) : new Map();
    signal.throwIfAborted();
    const after = this.context(sym);
    if (before.domain !== after.domain || before.calendar !== after.calendar || before.last !== after.last) return false;
    let complete = true;
    for (const date of pending) {
      const day = candidates.get(date);
      if (!day || before.forDate(date).fingerprint !== after.forDate(date).fingerprint) {
        complete = false;
        continue;
      }
      this.minutes.saveDayBars(sym, date, day, after, proof.get(date));
      if (!this.minutes.readDay(sym, date, after)?.meta.finalized) complete = false;
    }
    return complete;
  }

  /** 每分钟唤醒一次，忙时顺延。网络失败留待重试，不让坏标的拖停整批。 */
  async #batch(signal) {
    const now = this.now();
    if (this.busy()) return;
    const clock = getShanghaiTime(now);
    if (clock.minutesOfDay >= 905 && clock.minutesOfDay < 912) return;
    const holidays = this.holidays(now);
    const dates = archiveDates(now, holidays);
    const watchlist = this.store.listWatchlist();
    const key = JSON.stringify([dates, holidays, this.store.activeSourceDomain]);
    if (key !== this.#window) {
      this.#window = key;
      this.#attempts.clear();
    }
    const due = watchlist.filter(item => tracked(item) && (this.#attempts.get(item.tencentCode)?.next ?? 0) <= now);
    if (!due.length) return;
    this.lastError = '';
    for (const [i, item] of due.entries()) {
      if (i) await sleep(200, undefined, { signal });
      if (this.busy() || signal.aborted) return;
      let complete = false, proof;
      try {
        const before = this.context(item);
        proof = proofWindow(before, dates);
        complete = await this.archiveSymbol(item, dates, signal, before);
        // 在途期间换了日线证据，本次失败不占用新证据的重试次数。
        if (!complete && proof !== proofWindow(this.context(item), dates)) {
          this.#attempts.delete(item.tencentCode);
          continue;
        }
      } catch (error) {
        signal.throwIfAborted();
        this.lastError = error.message;
      }
      signal.throwIfAborted();
      // 供应商历史缺字段时重复请求也无法补齐，每个交易日窗口最多再试一次。
      const done = complete || this.#attempts.has(item.tencentCode);
      this.#attempts.set(item.tencentCode, { dates, proof, next: done ? Infinity : this.now() + 15 * 60000 });
    }
  }

  tick() {
    if (this.#closed || this.#run) return this.#run;
    this.#controller = new AbortController();
    const { signal } = this.#controller;
    this.#run = this.#batch(signal).catch(error => {
      if (!signal.aborted) this.lastError = error.message;
    }).finally(() => { this.#run = null; });
    return this.#run;
  }

  start() {
    if (this.#closed || this.#timer) return;
    this.#timer = setInterval(() => this.tick(), 60000);
    this.#timer.unref();
  }

  invalidate() {
    this.#controller?.abort();
    this.#attempts.clear();
    this.#recentCharts.clear();
  }

  pause() {
    clearInterval(this.#timer);
    this.#timer = null;
    this.invalidate();
  }

  async close() {
    this.#closed = true;
    clearInterval(this.#maintenanceTimer);
    this.store.onHistoryPublished = null;
    this.pause();
    try { await Promise.allSettled([this.#run, this.#maintenance, this.sources.close()]); }
    finally { this.minutes.close(); }
  }
}
