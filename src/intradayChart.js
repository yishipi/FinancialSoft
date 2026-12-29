import { AppError, isBarDate, isSupportedTradingCode, normalizeSymbol } from './input.js';
import { getShanghaiTime, latestCompletedTradingDate, tradingDateEvidence, tradingDateState } from './tradingClock.js';
import { expectedLastSlot, inspectMinuteDay, minuteContext, minuteCoverage } from './intradayStore.js';
import { adjustMultiDayMinuteBars, buildTimelineSeries, resampleMinuteBars } from './intradayResample.js';
import { prepareDailyReplay } from './market/replay.js';
import { IntradaySources, rawDailyLots } from './market/intradaySources.js';
import { calcRBreaker } from './shortTermMath.js';
import { matchesFinalClose, priceTick } from './priceBasis.js';

const unavailable = () => new AppError('所选日期暂无可用图表，请稍后刷新或选择已有归档的日期', {
  status: 502, code: 'chart_unavailable'
});

/** 图表只消费主库现有证明，临时查询不产生自选、主库日线、信号或策略凭证。 */
export async function intradayChart(archive, params, signal) {
  const { code, timeframe = 'timeline', date, refresh = '0' } = params;
  const sym = normalizeSymbol(code);
  if (sym.kind !== 'index' && !isSupportedTradingCode(sym)) throw new AppError('仅支持股票、ETF 及指数看图');
  if (!['timeline', '1m', '5m', '15m', '30m', '60m', '1d'].includes(timeframe) ||
      !['0','1'].includes(refresh)) throw new AppError('图表周期或刷新参数无效');
  const { store, minutes, sources } = archive;
  const start = archive.context(sym);
  const holidays = archive.holidays(start.now);
  const clock = getShanghaiTime(start.now);
  const calendar = tradingDateEvidence([], holidays);
  const liveDay = clock.minutesOfDay >= 570 && tradingDateState(clock.dateStr, calendar) !== 'closed';
  const through = date ?? (liveDay ? clock.dateStr : start.last);
  if (!isBarDate(through) || through > clock.dateStr || tradingDateState(through, calendar) === 'closed') {
    throw new AppError('请选择有效的上海交易日');
  }
  const current = () => {
    signal.throwIfAborted();
    const ctx = archive.context(sym);
    const delivered = getShanghaiTime(ctx.now);
    const opened = delivered.minutesOfDay >= 570 && tradingDateState(delivered.dateStr, calendar) !== 'closed';
    if (ctx.domain !== start.domain || ctx.calendar !== start.calendar || ctx.last !== start.last ||
        delivered.dateStr !== clock.dateStr || (!date && liveDay !== opened)) {
      throw new AppError('行情口径或交易日已变化，请刷新', { status: 409, code: 'chart_changed' });
    }
    return ctx;
  };
  const key = sym.tencentCode;
  const summary = (ctx, data) => ({
    archiveCoverage: minutes.coverage(key),
    symbol: key, code: sym.code, secid: sym.secid, kind: sym.kind, name: store.findWatchBySecid(sym.secid)?.name || key,
    date: through, timeframe, archivedMinuteDates: minutes.dates(key), capturedAt: ctx.now,
    historicalUpstreamOnly: false, exRightTruncatedAt: null, finalized: false, sampledOhlc: false, hasAmount: false,
    prevClose: null, limitDown: null, limitUp: null, bars: [], timeline: [], vwapEstimated: false,
    ...data
  });
  const getWindow = () => sources.chartWindow(sym, { timeframe, holidays, signal, through, domain: start.domain });
  const history = store.readMarketHistory(key);
  if (timeframe === '1d') {
    const completed = through < start.last ? through : start.last;
    if (store.findWatchBySecid(sym.secid) && start.forDate(completed).eligible) {
      const bars = history.adjusted.filter(b => b.date <= through).slice(-260)
        .map(b => ({ date: b.date, open: b.open, high: b.high, low: b.low, close: b.close,
          volumeLots: rawDailyLots(sym, history.sources?.[1], b.volume) }));
      if (bars.length) return summary(start, { bars, source: 'local', finalized: true,
        date: bars.at(-1).date, basis: sym.kind === 'index' ? 'raw' : 'qfq' });
    }
    const result = await getWindow();
    if (!result) throw unavailable();
    return summary(current(), { ...result, date: result.bars.at(-1).date, historicalUpstreamOnly: true,
      basis: sym.kind === 'index' ? 'raw' : 'qfq' });
  }

  if (through < minutes.cutoff) {
    const observed = minutes.events(key, through).length > 0;
    throw new AppError(observed ? '该日分钟线已超期清理，仅保留观察记录' : '该日已超出分钟归档保留期',
      { code: 'intraday_expired', status: 410 });
  }
  const longer = ['15m','30m','60m'].includes(timeframe);
  if (longer && !date && minutes.dates(key).length < 30) {
    const result = await getWindow();
    if (result) return summary(current(), { ...result, historicalUpstreamOnly: true, basis: 'raw',
      date: result.bars.at(-1).tradeDate });
  }

  let record = minutes.readDay(sym, through, start);
  let context = start;
  let cached = false;
  if (!record?.bars.length || (!record.meta.finalized && (refresh === '1' || through === clock.dateStr))) {
    ({ record, context, cached } = await archive.refreshChartDay(sym, through, start, record, signal, current));
  }
  if (!record?.bars.length) throw unavailable();
  const { bars, meta } = record;
  const coverage = minuteCoverage(through, bars, context.now);
  const referenceReady = (meta.finalized || (through > context.last && meta.referenceObserved)) &&
    (sym.kind === 'index' || !meta.limitsEstimated);
  const prevClose = referenceReady ? meta.prevClose : null;
  const result = summary(context, {
    source: meta.source, name: meta.name || store.findWatchBySecid(sym.secid)?.name || key,
    finalized: meta.finalized, sampledOhlc: meta.sampledOhlc, hasAmount: meta.hasAmount, reason: meta.reason,
    prevClose, limitDown: referenceReady ? meta.limitDown : null, limitUp: referenceReady ? meta.limitUp : null,
    limitsEstimated: meta.limitsEstimated, behind: coverage.behind, referenceReady,
    capturedAt: meta.capturedAt, minuteVersion: meta.minuteVersion, cached: cached || !coverage.complete,
    missingMinutes: meta.missingMinutes.length, basis: 'raw'
  });
  const snapshot = store.readMarketHistory(key);
  if (timeframe === 'timeline') {
    Object.assign(result, buildTimelineSeries(bars, { ...meta, prevClose }, {
      isToday: through === clock.dateStr, nowMinute: getShanghaiTime(context.now).minutesOfDay }));
    result.bars = bars;
    // 只在参考前收与同口径日柱相符时提供前日线，未核验的除权边界不外推。
    if (referenceReady && snapshot?.valid && context.forDate(context.last).eligible && !result.cached) {
      const rawBars = snapshot.raw.filter(b => b.date <= through);
      const replay = prepareDailyReplay({ rawBars, adjustedBars: snapshot.adjusted, kind: sym.kind, holidays,
        allowCorporateActions: sym.kind === 'stock', unverifiedBoundaryDates: snapshot.unverifiedBoundaryDates });
      const prior = replay.windowAt(rawBars.length - 1, 2).findLast(b => b.date < through);
      const expected = latestCompletedTradingDate(Date.parse(through + 'T09:00:00+08:00'), holidays);
      if (prior?.date === expected && matchesFinalClose(prior.close, prevClose, priceTick(sym.kind))) result.rBreaker = calcRBreaker(prior);
    }
  } else if (date || timeframe === '1m') {
    result.bars = resampleMinuteBars(bars, timeframe);
  } else {
    const map = new Map();
    for (const d of result.archivedMinuteDates.filter(d => d <= through).slice(-60)) {
      const entry = d === through ? record : minutes.readDay(sym, d, context);
      if (entry?.meta.finalized || d === through) map.set(d, entry.bars);
    }
    // 盘中主库只到昨收。只有当日上游前收或核验报价与昨收同口径，才接上已复原的历史。
    const previous = snapshot?.raw.at(-1);
    const liveTail = through > context.last && previous?.date === context.last &&
      map.has(context.last) && prevClose === previous.close && meta.referenceObserved;
    if (liveTail) map.delete(through);
    const adjusted = adjustMultiDayMinuteBars(map, snapshot && { ...snapshot, holidays }, sym.kind);
    if (liveTail) adjusted.bars = adjusted.bars.concat(bars);
    result.bars = resampleMinuteBars(adjusted.bars, timeframe);
    result.exRightTruncatedAt = adjusted.exRightTruncatedAt;
    if (result.bars[0]?.tradeDate !== through) result.basis = 'qfq';
  }
  return result;
}

/**
 * 纯内存只读图表服务（阶段 A 正常模式）：
 * 不创建、不读写 finsoft-intraday.sqlite；日 K 直接读主库已核验前复权日线，
 * 分时图仅按需拉取当日简单分时并做短时内存缓存，绝不提升交易证据。
 */
export class ReadOnlyChartService {
  #recentCharts = new Map();

  constructor(store, { holidays, now = Date.now, fetchImpl, sources = new IntradaySources({ now, fetchImpl }) }) {
    this.store = store;
    this.holidays = holidays;
    this.now = now;
    this.sources = sources;
  }

  context(sym) {
    const now = this.now();
    return minuteContext(this.store, sym, now, this.holidays(now));
  }

  /** 按标的/上海日/源域/日历/分钟槽做 3s/10s 短时内存缓存，不落盘。 */
  async fetchToday(sym, date, start, signal, current, forceRefresh) {
    const fingerprint = start.forDate(date).fingerprint;
    const key = [sym.tencentCode, date, start.domain, start.calendar, start.last, fingerprint].join('|');
    for (const [id, entry] of this.#recentCharts) {
      if (entry.until <= start.now || entry.date !== date) this.#recentCharts.delete(id);
    }
    const slotMinute = expectedLastSlot(date, start.now);
    const recent = this.#recentCharts.get(key);
    if (!forceRefresh && recent && slotMinute <= recent.slotMinute) {
      return { day: recent.day, context: start, cached: false };
    }
    const selected = await this.sources.collect(sym, {
      dates: [date],
      holidays: this.holidays(start.now),
      signal,
      mode: 'chart',
      domain: start.domain,
      accept(day, d) {
        const meta = inspectMinuteDay(sym, d, day, start);
        const { complete, last, count } = minuteCoverage(d, day.bars, start.now);
        if (complete && !meta.sampledOhlc && (!meta.limitsEstimated || sym.kind === 'index')) return true;
        return last * 1000 + count * 2 + (meta.sampledOhlc ? 1 : 2);
      }
    });
    const context = current();
    const day = selected.get(date);
    if (day?.bars?.length) {
      const behind = minuteCoverage(date, day.bars, context.now).behind;
      this.#recentCharts.set(key, {
        date,
        day,
        until: this.now() + (behind ? 3000 : 10000),
        slotMinute: expectedLastSlot(date, day.capturedAt ?? context.now)
      });
    }
    return { day: day ?? null, context, cached: false };
  }
}

/** 纯只读图表入口：仅支持当日简单分时（timeline）与日 K（1d），零落盘。 */
export async function readOnlyChart(service, params, signal) {
  const { code, timeframe = 'timeline', date, refresh = '0' } = params;
  const sym = normalizeSymbol(code);
  if (sym.kind !== 'index' && !isSupportedTradingCode(sym)) throw new AppError('仅支持股票、ETF 及指数看图');
  if (!['timeline', '1d'].includes(timeframe) || !['0', '1'].includes(refresh)) {
    throw new AppError('当前模式仅支持当日简单分时与日 K');
  }
  const { store, sources } = service;
  const start = service.context(sym);
  const holidays = service.holidays(start.now);
  const clock = getShanghaiTime(start.now);
  const calendar = tradingDateEvidence([], holidays);
  const isTradingDay = tradingDateState(clock.dateStr, calendar) !== 'closed';
  const liveDay = isTradingDay && clock.minutesOfDay >= 570;
  const key = sym.tencentCode;
  const summary = (ctx, targetDate, data) => ({
    readOnly: true,
    emptyState: false,
    emptyReason: '',
    archiveCoverage: null,
    symbol: key,
    code: sym.code,
    secid: sym.secid,
    kind: sym.kind,
    name: store.findWatchBySecid(sym.secid)?.name || key,
    date: targetDate,
    timeframe,
    archivedMinuteDates: [],
    capturedAt: ctx.now,
    historicalUpstreamOnly: false,
    exRightTruncatedAt: null,
    finalized: false,
    sampledOhlc: false,
    hasAmount: false,
    prevClose: null,
    limitDown: null,
    limitUp: null,
    bars: [],
    timeline: [],
    vwapEstimated: false,
    rBreaker: null,
    ...data
  });

  const current = () => {
    signal.throwIfAborted();
    const ctx = service.context(sym);
    const delivered = getShanghaiTime(ctx.now);
    const opened = tradingDateState(delivered.dateStr, calendar) !== 'closed' && delivered.minutesOfDay >= 570;
    if (ctx.domain !== start.domain || ctx.calendar !== start.calendar || ctx.last !== start.last ||
        delivered.dateStr !== clock.dateStr || (!date && liveDay !== opened)) {
      throw new AppError('行情口径或交易日已变化，请刷新', { status: 409, code: 'chart_changed' });
    }
    return ctx;
  };

  if (timeframe === '1d') {
    const through = date ?? (liveDay ? clock.dateStr : start.last);
    if (!isBarDate(through) || through > clock.dateStr || tradingDateState(through, calendar) === 'closed') {
      throw new AppError('请选择有效的上海交易日');
    }
    const history = store.readMarketHistory(key);
    const completed = through < start.last ? through : start.last;
    if ((sym.kind === 'index' || store.findWatchBySecid(sym.secid)) && history?.valid && start.forDate(completed).eligible) {
      const series = sym.kind === 'index' ? history.raw : history.adjusted;
      const bars = series.filter(b => b.date <= through).slice(-260)
        .map(b => ({
          date: b.date,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volumeLots: rawDailyLots(sym, history.sources?.[1], b.volume)
        }));
      if (bars.length) {
        return summary(start, bars.at(-1).date, {
          bars,
          source: 'local',
          finalized: true,
          basis: sym.kind === 'index' ? 'raw' : 'qfq'
        });
      }
    }
    const result = await sources.chartWindow(sym, { timeframe: '1d', holidays, signal, through, domain: start.domain });
    if (!result) throw unavailable();
    return summary(current(), result.bars.at(-1).date, {
      ...result,
      historicalUpstreamOnly: true,
      basis: sym.kind === 'index' ? 'raw' : 'qfq'
    });
  }

  // 纯只读当日简单分时：盘前/非交易日返回清晰空态，绝不把上日分时标作当日。
  if (date && date !== clock.dateStr) {
    throw new AppError('只读分时模式仅展示当日分时');
  }
  if (!liveDay) {
    return summary(start, clock.dateStr, {
      emptyState: true,
      emptyReason: !isTradingDay ? '当前为非交易日，开市后显示当日简单分时' : '盘前尚未开市，09:30 后显示当日简单分时',
      basis: 'raw'
    });
  }

  const { day, context } = await service.fetchToday(sym, clock.dateStr, start, signal, current, refresh === '1');
  if (!day?.bars?.length) throw unavailable();
  const meta = inspectMinuteDay(sym, clock.dateStr, day, context);
  const coverage = minuteCoverage(clock.dateStr, day.bars, context.now);
  const dayInput = context.forDate(clock.dateStr);
  // 只读分时将“昨收参考可用”与“整日分钟可归档定稿”解耦：15:05 日线定稿后，只要当日有有效昨收来源或已核验主库前收，且未越界限价，即保留昨收基线。
  const hasObservedReference = Boolean(meta.prevClose > 0 && (meta.finalized || dayInput.eligible || meta.referenceObserved));
  const referenceReady = hasObservedReference && (sym.kind === 'index' || !meta.limitsEstimated);
  const prevClose = referenceReady ? meta.prevClose : null;
  const result = summary(context, clock.dateStr, {
    source: meta.source,
    name: meta.name || store.findWatchBySecid(sym.secid)?.name || key,
    finalized: false,
    sampledOhlc: meta.sampledOhlc,
    hasAmount: meta.hasAmount,
    reason: meta.reason,
    prevClose,
    limitDown: referenceReady ? meta.limitDown : null,
    limitUp: referenceReady ? meta.limitUp : null,
    limitsEstimated: meta.limitsEstimated,
    behind: coverage.behind,
    referenceReady,
    capturedAt: meta.capturedAt ?? context.now,
    cached: !coverage.complete,
    missingMinutes: meta.missingMinutes.length,
    basis: 'raw'
  });
  Object.assign(result, buildTimelineSeries(day.bars, { ...meta, prevClose }, {
    isToday: true,
    nowMinute: getShanghaiTime(context.now).minutesOfDay
  }));
  result.bars = day.bars;
  return result;
}
