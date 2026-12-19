import { AppError, normalizeTradableSymbol } from './input.js';
import { activeHithinkConfig, toThscode } from './market/hithink.js';
import { screenerSources } from './market/screenerSources.js';
import { industryHistory, researchNews } from './market/research.js';
import { expectedTradingDates, getShanghaiTime, latestCompletedTradingDate } from './tradingClock.js';
import { MarketIntelStore, hashFacts } from './marketIntelStore.js';
import { recentDates, sectorTrend, volumeRatio } from './sectorTrend.js';

export function intelWindow(value = 5) {
  if (![1,3,5].includes(value)) throw new AppError('研判窗口仅支持 1、3、5 日');
  return value;
}

export function intelUnavailable() {
  return new AppError('市场研判库暂不可用', { status:503, code:'intel_unavailable' });
}

/** 按末日目录逐行业核验收盘覆盖，历史旧代码、其他行业及日内快照不能补缺。 */
function hasIndustryWindow({ rows, run }, dates) {
  if (!(run?.expectedCount > 0) || run.validCount !== run.expectedCount) return false;
  const coverage = new Map();
  for (const row of rows) {
    if (!(row.close > 0) || row.revisionBasis !== 'ths_1d' ||
        !['vendor_close','dual_verified'].includes(row.evidenceTier)) continue;
    if (!coverage.has(row.code)) coverage.set(row.code, new Set());
    coverage.get(row.code).add(row.tradeDate);
  }
  return [...coverage.values()].filter(days => dates.every(d => days.has(d))).length === run.expectedCount;
}

/** 研究任务使用独立连接，页面读取与主扫盘均不等待外部行情。 */
export class MarketIntelService {
  #abort = new AbortController();
  #pending = new Map();
  #last = new Map();
  #failures = new Map();
  #day;
  #timer;
  #capture;
  #completed;
  #partial;

  constructor(path, { client, now, settings, domain, holidays, busy, fetchImpl }) {
    Object.assign(this, { client, now, settings, domain, holidays, busy, fetchImpl });
    this.store = new MarketIntelStore(path);
  }

  status() {
    return { ready:true, hithinkConfigured:!!this.client && !!activeHithinkConfig(this.settings()),
      capturing:!!this.#capture, lastError:this.lastError ?? null };
  }

  /** 仅在主库提交成功后调用。失效版本、早盘前日报价及周末重扫不写回。 */
  observe(overview, signal) {
    try {
      const { levels:l } = signal;
      const now = this.now(), tradeDate = l.quoteDate, b = overview.breadth ?? {};
      const holidays = this.holidays(now);
      if (l.dataPausedReason || l.quoteUnverified || l.quoteTradePending || !l.decisionSettingsKey ||
          !(signal.price > 0) || !Number.isSafeInteger(l.quoteObservedAt) || !Number.isInteger(l.marketHistoryRevision) ||
          tradeDate !== overview.marketDate || getShanghaiTime(now).dateStr !== tradeDate ||
          !expectedTradingDates(tradeDate,tradeDate,holidays).length) return;
      const finalized = latestCompletedTradingDate(now, holidays) === tradeDate &&
        l.marketHistoryLastDate === tradeDate && getShanghaiTime(l.quoteObservedAt).minutesOfDay >= 900;
      const written = this.store.putPulse({ tradeDate,domain:this.domain(), observedAt:l.quoteObservedAt,
        capturedAt:Date.parse(overview.capturedAt), historyRevision:l.marketHistoryRevision,
        totalAmountYi:overview.totalAmount > 0 ? overview.totalAmount / 1e8 : null,
        upCount:b.upCount ?? null, downCount:b.downCount ?? null, flatCount:b.flatCount ?? null,
        upRatio:b.upRatio ?? null, breadthEstimated:!!b.estimated,
        coverageScope:b.coverage?.sh ? (b.coverage.sz ? 'sh_sz' : 'sh_only') : 'partial',
        marketScore:signal.score, scoreConfigVersion:hashFacts(l.decisionSettingsKey),
        hmmState:signal.shortTerm?.regime?.state ?? null, shClose:signal.price,
        shPctChange:signal.pctChange ?? null, finalized,sourceVerified:true });
      if (written && this.lastError === 'pulse_write_failed') this.lastError = null;
    } catch { this.lastError = 'pulse_write_failed'; }
  }

  /** 只读。历史趋势在最后应收盘日截断，禁止用已过期的榜单冒充今日。 */
  read(window = 5) {
    const now = this.now(), holidays = this.holidays(now), domain = this.domain();
    const today = getShanghaiTime(now).dateStr;
    const end = latestCompletedTradingDate(now,holidays);
    const pulses = this.store.pulses(domain,today);
    const pulseSeries = pulses.filter(p => p.finalized && p.tradeDate <= end).slice(-10);
    const intradayPulse = pulses.find(p => !p.finalized && p.tradeDate === today && today > end) ?? null;
    const sectors = this.store.sectors(end,recentDates(end,6,holidays)[0]);
    const sectorTrends = sectorTrend({ ...sectors,pulses:pulseSeries,end,window,holidays });
    return { domain, asOf:end, window, intradayPulse, pulseSeries,
      volumeRatio5:intradayPulse ? null : volumeRatio(pulseSeries,end,holidays),
      sectorTrends, news:this.news('flash','all'), latestBrief:null };
  }

  news(category, scope) {
    const state = this.store.news(category,scope,this.now());
    const failure = this.#failures.get(scope);
    if (failure) return { ...state,status:'unavailable',missingReason:failure };
    if (!state.lastSuccessAt && !this.status().hithinkConfigured) state.missingReason = 'not_configured';
    return state;
  }

  #context(ms) {
    const now = this.now(), cfg = activeHithinkConfig(this.settings()), client = this.client;
    if (!cfg || !client) return null;
    const epoch = client.bindConfig(cfg);
    return { cfg, client, epoch, now, holidays:this.holidays(now),
      signal:AbortSignal.any([this.#abort.signal,client.epochSignal,AbortSignal.timeout(ms)]) };
  }

  /** 共享在途请求，空页成功也计入冷却。失败保留旧数据和原同步时间。 */
  refresh(input = {}) {
    if (Object.keys(input).some(key => key !== 'code')) throw new AppError('快讯参数无效');
    const scope = Object.hasOwn(input,'code') ? toThscode(normalizeTradableSymbol(input.code,'stock')) : 'all';
    const category = scope === 'all' ? 'flash' : 'notice';
    const ctx = this.#context(15000);
    if (!ctx) return { ...this.news(category,scope), status:'unavailable', missingReason:'not_configured' };
    const key = ctx.epoch + '/' + scope;
    if (this.#pending.has(key)) return this.#pending.get(key);
    if (this.#pending.size >= 2 || this.now() - this.#last.get(key) < 30000)
      throw new AppError('刷新过于频繁，请稍后再试', { status:429,code:'news_cooldown' });
    for (const [k,at] of this.#last) if (ctx.now - at >= 30000) this.#last.delete(k);
    this.#last.set(key,ctx.now);
    const request = researchNews(ctx,category,scope).then(({items,reason}) => {
      ctx.signal.throwIfAborted();
      ctx.client.assertEpoch(ctx.epoch);
      this.store.sync(category,scope,items,this.now(),reason);
      this.#failures.delete(scope);
    }).catch(error => {
      ctx.client.assertEpoch(ctx.epoch);
      this.#failures.set(scope,ctx.signal.aborted || error.code === 'hithink_timeout' ? 'timeout' :
        error.code === 'hithink_rate_limited' ? 'rate_limited' : 'sync_failed');
    }).then(() => this.news(category,scope)).finally(() => this.#pending.delete(key));
    this.#pending.set(key,request);
    return request;
  }

  start() {
    this.#timer = setInterval(() => this.tick(), 5 * 60000);
    this.#timer.unref();
    this.tick();
  }

  /** 以应收盘日补缺。启动和定时任务独立于主扫描，不在轮询请求内启动采集。 */
  tick() {
    if (this.#capture || this.#abort.signal.aborted || this.busy()) return this.#capture;
    this.#capture = this.#collect().then(() => { this.lastError = null; })
      .catch(() => { this.lastError = 'capture_failed'; }).finally(() => { this.#capture = null; });
    return this.#capture;
  }

  async #collect() {
    const now = this.now(), today = getShanghaiTime(now).dateStr, holidays = this.holidays(now);
    if (this.#day !== today) { this.store.prune(today); this.#day = today; }
    const end = latestCompletedTradingDate(now,holidays);
    const ctx = this.#context(90000);
    const key = [end,ctx?.epoch,this.domain(),holidays].join('/');
    if (ctx && now - (this.news('flash','all').lastSuccessAt ?? 0) >= 900000)
      await this.refresh();
    if (this.#completed === key || this.busy() || this.#abort.signal.aborted) return;
    const dates = recentDates(end,11,holidays);
    const source = ctx ? 'hithink' : 'eastmoney';
    const previous = this.store.sectors(end, dates[0],source);
    if (previous.run?.validCount && !previous.run.missingReason && (!ctx || hasIndustryWindow(previous, dates))) {
      this.#completed = key;
      return;
    }
    if (ctx) {
      // 新行业可能没有足够历史。部分成功只再补采一次，下一上海日允许重新核验。
      const attempt = today + '/' + key;
      if (this.#partial === attempt + '/retried') return;
      try {
        const batch = await industryHistory(ctx,dates,this.busy);
        ctx.signal.throwIfAborted();
        ctx.client.assertEpoch(ctx.epoch);
        if (this.busy()) return;
        this.store.capture({ ...batch,capturedAt:this.now() });
        if (hasIndustryWindow(this.store.sectors(end, dates[0], source), dates)) this.#completed = key;
        else if (batch.rows.some(r => r.tradeDate === end))
          this.#partial = this.#partial === attempt ? attempt + '/retried' : attempt;
        if (batch.rows.some(r => r.tradeDate === end)) return;
      } catch (error) {
        ctx.client.assertEpoch(ctx.epoch);
        if (this.busy() || ctx.signal.aborted) throw error;
      }
    }
    // 东财只有观测时间在该交易日收盘后的榜单才能用作研究收盘，腾讯分类榜无日期。
    const signal = AbortSignal.any([this.#abort.signal,AbortSignal.timeout(5500)]);
    const result = await screenerSources(this.fetchImpl,signal,{ now,holidays }).eastmoneyBoards('industry');
    if (this.busy() || signal.aborted) return;
    const rows = result.items.filter(b => getShanghaiTime(b.quoteObservedAt).dateStr === end &&
      getShanghaiTime(b.quoteObservedAt).minutesOfDay >= 900).map(b => ({ ...b,tradeDate:end,
        dataObservedAt:b.quoteObservedAt,evidenceTier:'vendor_close',revisionBasis:'em_f124' }));
    if (!rows.length) throw new Error('未取得当日收盘行业榜');
    this.store.capture({ source:'eastmoney',rows,expectedCount:null,capturedAt:this.now(),
      missingReason:result.degraded ? 'partial' : 'rank_sample' });
    if (!ctx) this.#completed = key;
  }

  async close() {
    clearInterval(this.#timer);
    this.#abort.abort();
    await Promise.allSettled([this.#capture,...this.#pending.values()]);
    this.store.close();
  }
}
