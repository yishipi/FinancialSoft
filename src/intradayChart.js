import { AppError, isBarDate, isSupportedTradingCode, normalizeSymbol } from './input.js';
import { getShanghaiTime, latestCompletedTradingDate, tradingDateEvidence, tradingDateState } from './tradingClock.js';
import { minuteCoverage } from './intradayStore.js';
import { adjustMultiDayMinuteBars, buildTimelineSeries, resampleMinuteBars } from './intradayResample.js';
import { prepareDailyReplay } from './market/replay.js';
import { rawDailyLots } from './market/intradaySources.js';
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
