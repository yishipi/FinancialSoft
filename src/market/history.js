import { AppError, hasValidDailyVolume, hasValidOhlc, MARKET_VERIFICATION_REQUIRED } from '../input.js';
import { comparePriceBasis, matchesFinalClose, matchesFinalQuote, priceTick } from '../priceBasis.js';
import { filterCompletedDailyBars, getShanghaiTime, hasUnobservedWeekday, isMarketQuoteCurrent, isQuoteTradePending, latestCompletedTradingDate, parseHolidays, tradingDateEvidence, tradingDateState } from '../tradingClock.js';
import { dailySources } from './sources.js';
import { quotePricesConsistent, withFinalBarPrices } from './quote.js';

const PRICE_FIELDS = ['open', 'close', 'high', 'low'];
const MAX_DAILY_BARS = 660;
const unavailable = () => new AppError('日 K 缺失或与已核验行情不符，已暂停依赖该标的行情的功能', { code: 'data_unavailable', status: 502 });
const differsFromReference = (price, reference, kind) => Math.abs(price - reference) > priceTick(kind) / 2 + 1e-8;

/** 从经解析的行情中识别原始价格口径断点。只传递断点，不推算现金或股数。 */
export function marketBasisBreaks(raw = [], adjusted = [], kind, { compareAdjusted = true } = {}) {
  if (kind === 'index' || kind === 'market') return new Set();
  const byDate = new Map(adjusted.map(bar => [bar.date, bar]));
  const pairs = raw.map(bar => ({ raw: bar, qfq: byDate.get(bar.date) }));
  const tick = priceTick(kind);
  const breaks = new Set();
  for (let i = 1; i < pairs.length; i++) {
    const { raw: before, qfq: adjustedBefore } = pairs[i - 1];
    const { raw: current, qfq: adjustedCurrent } = pairs[i];
    const datedReference = current.referencePrevClose;
    if ((datedReference > 0 && differsFromReference(before.close, datedReference, kind)) ||
        Math.abs(current.open - before.close) > 0.30 * before.close + tick ||
        (compareAdjusted && (!adjustedBefore || !adjustedCurrent ||
          comparePriceBasis(before, adjustedBefore, current, adjustedCurrent, { tick, history: pairs.slice(Math.max(0, i - 5), i - 1) }) !== 'same'))) {
      breaks.add(current.date);
    }
  }
  return breaks;
}

/** 判断两根已知柱之间是否缺了无法解释的交易日。 */
export function hasHistoryGap(before, next, market) {
  return hasUnobservedWeekday(before, next, market) ||
    market.dates.some(date => date > before && date < next);
}

/** 持仓或卖出基准日期到当前报价必须完整覆盖且保持原始价格口径。 */
export function isPositionHistoryUsable({ raw, adjusted, lastStockRebaseDate }, since, quote, kind, benchmark = [], holidays = []) {
  const date = quote.quoteDate;
  if (!since || !date || date < since) return false;
  if (lastStockRebaseDate > since && lastStockRebaseDate <= date) return false;
  if (date === since) return true;
  const start = raw.findLastIndex(bar => bar.date <= since);
  if (start < 0) return false;
  const series = raw.slice(start).filter(bar => bar.date <= date);
  const last = series.at(-1);
  const previous = last.date === date ? series.at(-2) : last;
  if (!(quote.prevClose > 0 && previous) || differsFromReference(previous.close, quote.prevClose, kind)) return false;
  const calendar = tradingDateEvidence(benchmark, holidays);
  if (hasHistoryGap(last.date, date, calendar) ||
      series.some((bar, i) => i > 0 && hasHistoryGap(series[i - 1].date, bar.date, calendar))) return false;
  return ![...marketBasisBreaks(series, adjusted, kind)].some(point => point > since);
}

function equalPrices(a, b, tolerance = 0) {
  return PRICE_FIELDS.every(key => Math.abs(a[key] - b[key]) <= tolerance + 1e-8);
}

function priorQuoteBar(bars, date) {
  return date ? bars.findLast(bar => bar.date < date) : null;
}

function quoteMatchesClose(bars, quote, tick) {
  const latest = bars.at(-1);
  const prior = priorQuoteBar(bars, quote.quoteDate);
  return (latest?.date !== quote.quoteDate || !(quote.price > 0) || matchesFinalQuote(quote, latest, tick)) &&
    (!(quote.prevClose > 0) || !prior || Math.abs(prior.close - quote.prevClose) <= tick / 2 + 1e-8);
}

/** 日线逐日按可信参考或上一根收盘价验价，价格口径异常本身不能解除限价。 */
function finalizedPricesConsistent({ raw }, quote, symbol) {
  return raw.every((bar, index) => finalizedBarPricesConsistent(bar, raw[index - 1], quote, symbol));
}

function finalizedBarPricesConsistent(bar, previous, quote, symbol) {
  if (!hasValidOhlc(bar) || !hasValidDailyVolume(bar)) return false;
  const observed = quote?.quoteDate === bar.date ? quote : { quoteDate: bar.date, name: quote?.name };
  const finalized = withFinalBarPrices(observed, bar);
  if (!(finalized.prevClose > 0) && previous && symbol.kind !== 'index') finalized.prevClose = previous.close;
  return quotePricesConsistent(finalized, symbol);
}

/** 双源同口径可确认前收。早期除权若已被后续复权改写，只能确认断点。 */
function historicalExRightEvidence(bar, previous, rawCandidates, adjustedCandidates, tick) {
  if (!previous) return null;
  const tolerance = tick / 2;
  const evidence = new Map();
  const rebased = [];
  for (const { id, bars } of adjustedCandidates) {
    const index = bars.findIndex(item => item.date === bar.date);
    const adjusted = bars[index], prior = bars[index - 1];
    if (!adjusted || prior?.date !== previous.date) continue;
    const marked = adjusted.exRightPreviousDate === previous.date;
    if (!equalPrices(bar, adjusted, tolerance)) {
      rebased.push({ id, marked, adjusted, prior });
      continue;
    }
    const reference = +(Math.round(prior.close / tick) * tick).toFixed(3);
    if (!(reference > 0)) continue;
    const proof = evidence.get(reference) ?? { vendors: new Set(), marked: false };
    proof.vendors.add(id);
    proof.marked ||= marked;
    evidence.set(reference, proof);
  }
  const confirmed = [...evidence].filter(([, proof]) => proof.marked && proof.vendors.size >= 2);
  if (confirmed.length) return confirmed.length === 1 ? { reference: confirmed[0][0] } : null;
  const matchedRebase = rebased.some(a => a.marked && rebased.some(b => b.id !== a.id &&
    equalPrices(a.adjusted, b.adjusted, tolerance) && equalPrices(a.prior, b.prior, tolerance)));
  if (!matchedRebase) return null;
  const rawVendors = new Set(rawCandidates.filter(({ bars }) => {
    const index = bars.findIndex(item => item.date === bar.date);
    const prior = bars[index - 1];
    return prior?.date === previous.date && equalPrices(bars[index], bar, tolerance) && equalPrices(prior, previous, tolerance);
  }).map(({ id }) => id));
  return rawVendors.size >= 2 ? { boundary: true } : null;
}

/** 找到供应商重写前复权价的最后一柱，识别迟到的换口径及其影响日期。 */
function stockHistoryRebaseDate(previous, next, quoteDate) {
  if (previous?.kind !== 'stock' || next.kind !== 'stock') return null;
  const oldRaw = new Map(previous.raw.map(bar => [bar.date, bar]));
  const oldAdjusted = new Map(previous.adjusted.map(bar => [bar.date, bar]));
  const index = next.raw.findLastIndex((bar, i) => oldRaw.get(bar.date)?.close === bar.close && oldAdjusted.has(bar.date) &&
    differsFromReference(oldAdjusted.get(bar.date).close, next.adjusted[i].close, 'stock'));
  if (index < 0) return null;
  const changedDate = next.raw[index].date;
  return next.raw[index + 1]?.date ?? (quoteDate > changedDate ? quoteDate : changedDate);
}

function preservesDates(previous, next, limit) {
  const dates = new Set(next.map(bar => bar.date));
  // 新交易日可以将最早的一部分老柱推出请求窗口，窗口内部的日期必须仍然存在。
  const added = next.filter(bar => bar.date > previous.at(-1)?.date).length;
  const agedOut = Math.max(0, previous.length + added - limit);
  return previous.slice(agedOut).every(bar => dates.has(bar.date));
}

function calculateRevisions(previous, next) {
  const price = new Set();
  const volume = new Set();
  const high = [];
  if (!previous) return { price, volume, high };
  for (const mode of ['raw', 'adjusted']) {
    const baseline = new Map(previous[mode].map(bar => [bar.date, bar]));
    for (const bar of next[mode]) {
      const old = baseline.get(bar.date);
      if (old && (!equalPrices(old, bar) || old.referencePrevClose !== bar.referencePrevClose ||
          old.limitUp !== bar.limitUp || old.limitDown !== bar.limitDown)) price.add(bar.date);
      const fillsGap = !old && bar.date >= previous[mode][0]?.date && bar.date <= previous[mode].at(-1)?.date;
      if (fillsGap) price.add(bar.date);
      if (old && (old.volume ?? null) !== (bar.volume ?? null)) volume.add(bar.date);
      if (mode === 'raw' && (fillsGap || (old && old.high !== bar.high))) high.push(bar.date);
    }
  }
  return { price, volume, high };
}

/** 管理持久化日 K 窗口，每个上海日期首次访问整段对账，成功后各调用方共享一个版本。 */
export class MarketHistory {
  constructor(store, now, sources = dailySources, { evictIntradayCache, sourceDomain = 'sandbox' } = {}) {
    this.store = store;
    this.now = now;
    this.sources = sources;
    this.evictIntradayCache = evictIntradayCache;
    this.sourceDomain = sourceDomain;
    this.pending = new Map();
  }

  /** 热切换行情通道时原子更新候选源与来源域。 */
  configure({ sources, sourceDomain } = {}) {
    if (sources) this.sources = sources;
    if (sourceDomain) this.sourceDomain = sourceDomain;
  }

  /** 日线更新和归档重建按标的共享写入队列，后一个任务读取前一个已发布的版本。 */
  async withSymbolWrite(symbol, operation) {
    const key = symbol.tencentCode;
    const previous = this.pending.get(key);
    const request = (previous ? previous.catch(() => null) : Promise.resolve()).then(operation);
    this.pending.set(key, request);
    try {
      return await request;
    } finally {
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }

  async read(context, symbol, limit, { useSnapshot, ...options } = {}) {
    return await this.withSymbolWrite(symbol, async () => {
      const snapshot = await this.#read(context, symbol, limit, options);
      return useSnapshot ? await useSnapshot(snapshot) : snapshot;
    });
  }

  async #read(context, symbol, limit, { quote: observedQuote, force = false, requireCurrent = false }) {
    const now = this.now();
    const time = getShanghaiTime(now);
    const day = time.dateStr;
    const holidays = parseHolidays(this.store.settings().holidays);
    const calendar = tradingDateEvidence([], holidays);
    const quote = eligibleReferenceQuote(observedQuote, symbol, now, holidays);
    const requiresFinalProof = this.sourceDomain === 'gateway';
    const requiredThrough = requireCurrent || requiresFinalProof ? latestCompletedTradingDate(now, holidays) : '';
    const afterClose = time.weekday >= 1 && time.weekday <= 5 && time.minutesOfDay >= 905;
    const marketKey = symbol.tencentCode;
    const previous = this.#previousWindow(symbol).previous;
    const invalidPrevious = previous?.valid && (previous.raw.some(bar => tradingDateState(bar.date, calendar) === 'closed') ||
      !finalizedPricesConsistent(previous, null, symbol));
    const latest = previous?.adjusted.at(-1)?.date;
    if (previous?.valid && (invalidPrevious || latest < requiredThrough)) this.store.invalidateMarketHistory(marketKey);
    const ref = this.#quoteReference(symbol, quote, previous);
    const quoteRequiresRefresh = quote?.quoteDate >= latest && (
      !quoteMatchesClose(previous.adjusted, quote, priceTick(symbol.kind)) ||
      (quote.quoteDate === latest && !quotePricesConsistent(withFinalBarPrices(quote, previous.raw.at(-1)), symbol)) ||
      (quote.quoteDate > latest && filterCompletedDailyBars([{ date: quote.quoteDate }], now).length > 0));
    const expectsClose = afterClose && symbol.kind === 'index' && tradingDateState(day, calendar) !== 'closed';
    const closeChecked = !afterClose || (previous?.checkedAfterClose &&
      (!expectsClose || latest === day || now < previous.retryCoverageAt));
    if (!force && !ref?.conflict && !quoteRequiresRefresh && !invalidPrevious && previous?.valid && latest >= requiredThrough &&
        previous.kind === symbol.kind && previous.checkedDate === day &&
        (previous.raw.length >= limit || (previous.requestedCount >= limit && now < previous.retryCoverageAt)) &&
        closeChecked && (!requiresFinalProof || hasFinalizedProof(previous, requiredThrough))) {
      if (!ref || ref.date < latest || !priorQuoteBar(previous.adjusted, ref.date)) return previous;
      this.store.saveMarketReference(marketKey, ref.date, ref, true, this.sourceDomain);
      if (ref.date !== latest || !hasNewQuoteEvidence(previous.raw.at(-1), quote)) return previous;
      const next = { ...previous, raw: previous.raw.with(-1, { ...previous.raw.at(-1), ...quoteEvidence(quote, previous.raw.at(-1)) }),
        priceRevision: (previous.priceRevision ?? 0) + 1,
        revisionDates: [latest], highRevisionDates: [], calendarRevisionDates: [] };
      this.publish(symbol, next);
      return next;
    }
    const next = await this.stage(context, symbol, limit, { quote, requireCurrent, force }).catch(error => {
      if (previous) this.store.invalidateMarketHistory(marketKey);
      throw error;
    });
    this.publish(symbol, next);
    return next;
  }

  /** 两种重建入口使用同一基线，异域数据只提供全局递增版本号。 */
  #previousWindow(symbol, supplied) {
    const history = supplied === undefined
      ? this.store.readMarketHistory(symbol.tencentCode, { sourceDomain: this.sourceDomain })
      : supplied;
    if (history?.sourceDomain && history.sourceDomain !== this.sourceDomain) {
      return { previous: null, initialRevision: (history.priceRevision ?? 0) + 1 };
    }
    return { previous: history, initialRevision: history?.priceRevision ?? 0 };
  }

  #quoteReference(symbol, quote, previous) {
    if (!(quote?.prevClose > 0)) return null;
    const saved = this.store.marketReferences(symbol.tencentCode, quote.quoteDate, { sourceDomain: this.sourceDomain })
      .find(row => row.date === quote.quoteDate);
    const oldBar = previous?.raw.find(bar => bar.date === quote.quoteDate);
    const closePrice = oldBar && matchesFinalQuote(quote, oldBar, priceTick(symbol.kind)) ? oldBar.close : null;
    const oldPrior = previous && priorQuoteBar(previous.adjusted, quote.quoteDate);
    const savedMatchesHistory = saved && previous?.checkedDate === quote.quoteDate && oldPrior &&
      !differsFromReference(oldPrior.close, saved.referencePrevClose, symbol.kind);
    const trusted = saved?.confirmed || savedMatchesHistory ? saved : oldBar;
    const conflict = trusted?.referencePrevClose > 0 && differsFromReference(trusted.referencePrevClose, quote.prevClose, symbol.kind);
    return { date: quote.quoteDate, ...quoteEvidence(quote, saved ?? oldBar), closePrice, conflict };
  }

  /** 回测、重建和实时采集共用定稿校验，跨越收盘定稿界线时重新读取窗口。 */
  async stage(context, symbol, limit, options = {}) {
    const current = snapshot => {
      const now = this.now();
      const holidays = parseHolidays(this.store.settings().holidays);
      const requiredDate = latestCompletedTradingDate(now, holidays);
      const requiresFinalProof = this.sourceDomain === 'gateway';
      const calendar = tradingDateEvidence([], holidays);
      return snapshot.raw.every(bar => tradingDateState(bar.date, calendar) !== 'closed') &&
        (!(options.requireCurrent || requiresFinalProof) || snapshot.raw.at(-1).date >= requiredDate) &&
        (!requiresFinalProof || hasFinalizedProof(snapshot, requiredDate));
    };
    let next = await this.#stageWindow(context, symbol, limit, options);
    if (!current(next)) {
      next = await this.#stageWindow(context, symbol, limit, options);
      if (!current(next)) throw unavailable();
    }
    return next;
  }

  /** 试同源原始/前复权配对，再用已验证过身份和日期的独立原始来源对照。 */
  async #stageWindow(context, symbol, limit, { quote, previous: suppliedPrevious,
    requireCurrent = false, force = false } = {}) {
    const { previous, initialRevision } = this.#previousWindow(symbol, suppliedPrevious);
    const observedAt = this.now();
    const time = getShanghaiTime(observedAt);
    const checkedDate = time.dateStr;
    const holidays = parseHolidays(this.store.settings().holidays);
    quote = eligibleReferenceQuote(quote, symbol, observedAt, holidays);
    const calendar = tradingDateEvidence([], holidays);
    const latestCompleted = latestCompletedTradingDate(observedAt, holidays);
    const requiresFinalProof = this.sourceDomain === 'gateway';
    const requiredThrough = requireCurrent || requiresFinalProof ? latestCompleted : '';
    const openDate = bar => tradingDateState(bar.date, calendar) !== 'closed';
    const expectsClose = time.minutesOfDay >= 905 && symbol.kind === 'index' && tradingDateState(checkedDate, calendar) !== 'closed';
    const requestedCount = Math.min(MAX_DAILY_BARS, Math.max(limit, previous?.requestedCount ?? 0));
    const observedReference = this.#quoteReference(symbol, quote, previous);
    if (observedReference && !observedReference.conflict) {
      this.store.saveMarketReference(symbol.tencentCode, observedReference.date, observedReference, false, this.sourceDomain);
    }
    const references = this.store.marketReferences(symbol.tencentCode, '', { sourceDomain: this.sourceDomain });
    const confirmedByDate = new Map(references.filter(ref => ref.confirmed &&
      tradingDateState(ref.date, calendar) !== 'closed').map(ref => [ref.date, ref]));
    // 只有核验过的盘口才能在没有新报价时限制日线选源。
    const stored = [...confirmedByDate.values()].at(-1);
    const prior = previous && priorQuoteBar(previous.adjusted, quote?.quoteDate);
    if (previous?.valid && (previous.raw.at(-1)?.date < requiredThrough || observedReference?.conflict ||
        (symbol.kind === 'stock' && quote?.quoteDate >= previous.adjusted.at(-1)?.date &&
        quote.prevClose > 0 && prior && differsFromReference(prior.close, quote.prevClose, symbol.kind)))) {
      this.store.invalidateMarketHistory(symbol.tencentCode);
    }
    const adjustedDates = knownAdjustedDates(previous, symbol.kind);
    // 多取一根已收盘柱，为实际窗口的首日提供同口径前收证据。
    const validationCount = requestedCount + 1;
    const fetchCount = validationCount + Number(checkedDate > latestCompleted);
    let verificationError;
    const read = async (source, mode) => {
      const bars = await source.bars(context, symbol, { mode, limit: fetchCount, day: checkedDate, adjustedDates }).catch(error => {
        if (error.code === MARKET_VERIFICATION_REQUIRED) verificationError ??= error;
        return [];
      });
      if (!bars.length || bars.at(-1).date > checkedDate || !bars.every(openDate)) return [];
      const completed = filterCompletedDailyBars(bars, observedAt).slice(-validationCount);
      const retained = previous?.[mode === 'raw' ? 'raw' : 'adjusted'].filter(openDate) ?? [];
      // 只有来源维持原窗口长度时，新增交易日和盘中占位才可解释首日滚出。
      const capacity = bars.length >= retained.length ? completed.length : requestedCount;
      if (!completed.length || completed.at(-1).date < requiredThrough ||
          !preservesDates(retained, completed, capacity)) return [];
      return completed;
    };
    const rawCandidates = [];
    const adjustedCandidates = [];
    const historicalRaw = [];
    const historicalAdjusted = [];
    let needsHistoricalEvidence = false;
    let unverifiedBarDate;
    const pair = (r, a) => {
      // 两条序列只允许相差窗口最旧的一根，公共区间的日期必须逐根对应。
      if (Math.abs(r.bars.length - a.bars.length) > 1) return null;
      const length = Math.min(r.bars.length, a.bars.length);
      const raw = r.bars.slice(-length);
      const adjusted = a.bars.slice(-length);
      const retainedRaw = raw.slice(-requestedCount);
      const lastRaw = raw.at(-1), lastAdjusted = adjusted.at(-1);
      if (raw.some((bar, i) => bar.date !== adjusted[i].date)) return null;
      const tick = priceTick(symbol.kind);
      const correctedReferences = [];
      for (const bar of retainedRaw) {
        const reference = confirmedByDate.get(bar.date);
        if (!(reference?.closePrice > 0) || matchesFinalClose(reference.closePrice, bar.close, tick)) continue;
        if (!force && checkedDate <= bar.date) return null;
        correctedReferences.push({ ...reference, closePrice: bar.close });
      }
      const correctedAnchor = correctedReferences.find(ref => ref.date === stored?.date);
      const anchor = quote ?? (stored && { quoteDate: stored.date, prevClose: stored.referencePrevClose,
        price: correctedAnchor?.closePrice ?? stored.closePrice });
      const quoteDate = anchor?.quoteDate;
      const quoteIsCompleted = quoteDate && filterCompletedDailyBars([{ date: quoteDate }], observedAt).length > 0;
      if (quote && quoteIsCompleted && lastRaw.date !== quoteDate) return null;
      if (quoteIsCompleted && lastRaw.date < quoteDate) return null;
      if (quoteDate >= lastRaw.date && !quoteMatchesClose(adjusted, anchor, tick)) return null;
      const anchorIndex = quoteDate < lastRaw.date ? raw.findIndex(bar => bar.date === quoteDate) : -1;
      if (anchorIndex >= 0 && ((anchor.price > 0 && !matchesFinalQuote(anchor, raw[anchorIndex], tick)) ||
          (equalPrices(raw[anchorIndex], adjusted[anchorIndex], tick / 2) &&
           !quoteMatchesClose(adjusted.slice(0, anchorIndex + 1), anchor, tick)))) return null;
      const anchoredBeforeClose = !quoteIsCompleted && quoteDate > lastRaw.date && anchor.prevClose > 0;
      if (!anchoredBeforeClose && !equalPrices(lastRaw, lastAdjusted, tick / 2)) return null;
      const retainsAdjustment = raw.some((bar, i) => !equalPrices(bar, adjusted[i]));
      if (!retainsAdjustment && raw.some(bar => adjustedDates.has(bar.date))) return null;
      // 迟到的收盘柱可以确认当天参考价，其他日期只继承已经核验过的证据。
      const anchorRef = observedReference ?? (!quote ? stored : null);
      const anchorAligned = quoteDate >= lastRaw.date || (anchorIndex >= 0 && equalPrices(raw[anchorIndex], adjusted[anchorIndex], tick / 2));
      const confirmedReference = anchorAligned && anchorRef && priorQuoteBar(adjusted, quoteDate)
        ? { ...anchorRef, closePrice: raw.find(bar => bar.date === quoteDate)?.close ?? null }
        : null;
      const recordedReferences = new Map(previous?.raw.filter(bar => bar.referencePrevClose > 0)
        .map(({ date, referencePrevClose, limitUp, limitDown }) => [date, { referencePrevClose, limitUp, limitDown }]));
      const verifiedReferences = [...confirmedByDate.values()];
      if (confirmedReference) verifiedReferences.push(confirmedReference);
      for (const { date, referencePrevClose, limitUp, limitDown } of verifiedReferences) {
        recordedReferences.set(date, { referencePrevClose, limitUp, limitDown });
      }
      const historicalReferences = [];
      let excludedThrough = '';
      for (const [i, bar] of raw.entries()) {
        const ref = recordedReferences.get(bar.date);
        if (ref) raw[i] = { ...bar, ...ref };
        const priorBar = raw[i - 1];
        if (finalizedBarPricesConsistent(raw[i], priorBar, quote, symbol)) continue;
        const evidence = !ref && symbol.kind !== 'index' && quote?.quoteDate !== bar.date &&
          historicalExRightEvidence(bar, priorBar, rawCandidates.concat(historicalRaw), adjustedCandidates.concat(historicalAdjusted), tick);
        const recovered = evidence?.reference;
        if (evidence?.boundary && i < raw.length - 1) {
          // 两路均证实除权断点，保留后续可独立验价的历史，不替旧柱假设参考前收。
          excludedThrough = bar.date;
          continue;
        }
        if (!recovered || !finalizedBarPricesConsistent({ ...bar, referencePrevClose: recovered }, priorBar, quote, symbol)) {
          unverifiedBarDate ??= bar.date;
          needsHistoricalEvidence ||= !ref && symbol.kind !== 'index' && quote?.quoteDate !== bar.date;
          return null;
        }
        raw[i] = { ...bar, referencePrevClose: recovered };
        if (bar.date >= retainedRaw[0].date) {
          historicalReferences.push({ date: bar.date, referencePrevClose: recovered, closePrice: bar.close });
        }
      }
      const firstRetained = Math.max(raw.length - requestedCount, raw.findLastIndex(bar => bar.date <= excludedThrough) + 1);
      raw.splice(0, firstRetained);
      adjusted.splice(0, firstRetained);
      const next = { raw, adjusted, kind: symbol.kind, checkedDate, checkedAfterClose: time.minutesOfDay >= 905,
        requestedCount, sources: [r.id, a.id], valid: true, retryCoverageAt: observedAt + 5 * 60_000,
        historicalExcludedThrough: excludedThrough || (previous?.historicalExcludedThrough && raw[0].date > previous.historicalExcludedThrough
          ? previous.historicalExcludedThrough : undefined) };
      const { price, volume, high } = calculateRevisions(previous, next);
      const removedClosedDates = (previous?.raw ?? []).filter(bar => !openDate(bar)).map(bar => bar.date);
      for (const date of removedClosedDates) price.add(date);
      const removedUnverified = (previous?.raw ?? []).filter(bar => bar.date <= excludedThrough);
      for (const bar of removedUnverified) price.add(bar.date);
      const revisionDates = [...price].sort();
      const oldDates = new Set(previous?.raw.map(bar => bar.date));
      const calendarRevisionDates = [...removedClosedDates, ...raw.filter(bar => bar.date >= previous?.raw[0]?.date &&
        bar.date <= previous.raw.at(-1).date && !oldDates.has(bar.date)).map(bar => bar.date)].sort();
      const stockRebaseDate = stockHistoryRebaseDate(previous, next, quoteDate) ??
        (symbol.kind === 'stock' && removedUnverified.length ? excludedThrough : null);
      const lastStockRebaseDate = stockRebaseDate > (previous?.lastStockRebaseDate ?? '') ? stockRebaseDate : previous?.lastStockRebaseDate;
      return { ...next, stockRebaseDate, lastStockRebaseDate,
        confirmedReference, correctedReferences: correctedReferences.filter(ref => ref.date >= raw[0].date),
        historicalReferences: historicalReferences.filter(ref => ref.date >= raw[0].date),
        revisionDates, highRevisionDates: high, calendarRevisionDates,
        priceRevision: initialRevision + Number(Boolean(price.size || volume.size || (previous && previous.kind !== symbol.kind))) };
    };
    let best = null;
    let sawCorrection = false;
    const corrections = new Map();
    const consider = candidate => {
      if (!candidate) return false;
      const [rawSource, adjustedSource] = candidate.sources;
      const revised = candidate.correctedReferences.length > 0;
      sawCorrection ||= revised;
      if (revised || observedReference?.conflict) {
        const changes = JSON.stringify(candidate.correctedReferences.map(ref => [ref.date, ref.closePrice]));
        const proof = corrections.get(changes) ?? { raw: new Set(), paired: new Set() };
        proof.raw.add(rawSource);
        if (rawSource === adjustedSource) proof.paired.add(rawSource);
        corrections.set(changes, proof);
        if ((revised && proof.raw.size < 2) || (observedReference?.conflict && proof.paired.size < 2)) return false;
      }
      if (requiresFinalProof) {
        const final = candidate.raw.at(-1);
        if (final.date !== latestCompleted) return false;
        const tick = priceTick(symbol.kind);
        const vendors = new Set(rawCandidates.filter(({ bars }) => {
          const bar = bars.at(-1);
          return bar.date === latestCompleted && equalPrices(bar, final, tick / 2);
        }).map(({ id }) => id));
        // 已核验的同一收盘柱跨日仍保有独立证据，改价时重新取得双源确认。
        if (previous?.valid && hasFinalizedProof(previous, final.date) && equalPrices(previous.raw.at(-1), final, tick / 2)) {
          for (const vendor of previous.finalizedVendors) vendors.add(vendor);
        }
        if (vendors.size < 2) return false;
        candidate.finalizedDate = final.date;
        candidate.finalizedVendors = [...vendors];
      }
      const latest = candidate.raw.at(-1).date;
      const bestLatest = best?.raw.at(-1).date;
      const bestRevised = best?.correctedReferences.length > 0;
      if (!best || latest > bestLatest || (latest === bestLatest &&
          (revised !== bestRevised ? revised : candidate.raw.length > best.raw.length))) best = candidate;
      return (!sawCorrection || best.correctedReferences.length) && best.raw.length >= requestedCount &&
        (!expectsClose || best.raw.at(-1).date === checkedDate);
    };
    // 新窗口可能补齐旧组合缺少的独立证据，同源配对也需要重验。
    const evaluatePairs = () => {
      for (const r of rawCandidates) {
        for (const a of adjustedCandidates) {
          if (r.id === a.id && consider(pair(r, a))) return true;
        }
      }
      for (const r of rawCandidates) {
        for (const a of adjustedCandidates) {
          if (r.id !== a.id && consider(pair(r, a))) return true;
        }
      }
      return false;
    };
    for (const source of this.sources) {
      const rawRequest = read(source, 'raw');
      const [raw, adjusted] = await Promise.all([rawRequest, symbol.kind === 'index' ? rawRequest : read(source, 'qfq')]);
      if (raw.length) rawCandidates.push({ id: source.id, bars: raw });
      if (adjusted.length) adjustedCandidates.push({ id: source.id, bars: adjusted });
      if ((raw.length || adjusted.length) && evaluatePairs()) return best;
    }
    if (!best && needsHistoricalEvidence) {
      // 长窗备用请求可能不可用，已标记的除权日可用只含相邻两日的数据另行核对。
      const marked = new Set(adjustedCandidates.flatMap(({ bars }) => bars
        .filter(bar => bar.exRightPreviousDate).map(bar => bar.date)));
      for (const through of marked) {
        if (through === quote?.quoteDate) continue;
        const inWindow = rawCandidates.some(({ bars }) => bars.some((bar, i) => bar.date === through && i > 0 &&
          !confirmedByDate.has(through) && !finalizedBarPricesConsistent(bar, bars[i - 1], quote, symbol)));
        if (!inWindow) continue;
        const recoveredModes = new Map();
        for (const source of this.sources.filter(candidate => candidate.supportsHistoricalThrough)) {
          const recovered = recoveredModes.get(source.id) ?? new Set();
          recoveredModes.set(source.id, recovered);
          const adjacent = mode => source.bars(context, symbol, { mode, day: checkedDate, through, limit: 2, adjustedDates }).catch(() => []);
          await Promise.all([['raw', historicalRaw], ['qfq', historicalAdjusted]].map(async ([mode, candidates]) => {
            if (recovered.has(mode)) return;
            const bars = await adjacent(mode);
            if (bars.length && bars.at(-1).date === through && bars.every(openDate)) {
              candidates.push({ id: source.id, bars });
              recovered.add(mode);
            }
          }));
        }
      }
      evaluatePairs();
    }
    if (!best && observedReference?.conflict) throw verificationError ?? new AppError('当日参考前收与已核验记录冲突，等待独立行情源确认', { code: 'data_unavailable', status: 502 });
    if (!best && sawCorrection) throw verificationError ?? new AppError('历史收盘价更正尚未获得两家独立行情源确认', { code: 'data_unavailable', status: 502 });
    if (!best && requiresFinalProof && rawCandidates.length && !unverifiedBarDate) {
      throw verificationError ?? new AppError(`${latestCompleted} 定稿日 K 尚未获得两家独立行情源确认`, { code: 'data_unavailable', status: 502 });
    }
    if (!best) throw verificationError ?? (unverifiedBarDate
      ? new AppError(`${unverifiedBarDate} 日 K 无法核验成交量或参考前收，已暂停依赖该标的行情的功能`, { code: 'data_unavailable', status: 502 })
      : unavailable());
    return best;
  }

  publish(symbol, snapshot, archives = []) {
    const { domainChanged, ...result } = this.store.publishMarketHistory(symbol, snapshot, archives, { sourceDomain: this.sourceDomain });
    return { ...result, cacheEvicted: snapshot.stockRebaseDate || domainChanged ? this.evictIntradayCache?.(symbol) ?? 0 : 0 };
  }
}

/** 双源证明只随已经核验的最后一根收盘柱有效。 */
function hasFinalizedProof(snapshot, date) {
  return snapshot?.raw.at(-1)?.date === date && (snapshot.finalizedDate ?? date) === date &&
    new Set(snapshot.finalizedVendors).size >= 2;
}

/** 日线只采信已有实际成交且通过时间和价格核验的盘口。 */
function eligibleReferenceQuote(quote, symbol, now, holidays) {
  return (symbol.kind === 'index' || quote?.prevClose > 0) &&
    isMarketQuoteCurrent(quote, now, holidays) && !isQuoteTradePending(quote) &&
    quotePricesConsistent(quote, symbol) ? quote : null;
}

function knownAdjustedDates(previous, kind) {
  if (!previous || (previous.kind && previous.kind !== kind)) return new Set();
  const rawByDate = new Map(previous.raw.map(bar => [bar.date, bar]));
  return new Set(previous.adjusted.filter(bar => {
    const raw = rawByDate.get(bar.date);
    return raw && !equalPrices(raw, bar);
  }).map(bar => bar.date));
}

function validQuoteLimits(quote) {
  return quote.limitDown > 0 && quote.limitDown < quote.prevClose && quote.limitUp > quote.prevClose;
}

/** 盘口缺少精确限价时，只保留前收基准仍一致的已核验限价。 */
function quoteEvidence(quote, previous) {
  const retained = previous?.referencePrevClose === quote.prevClose ? previous : {};
  const limitUp = validQuoteLimits(quote) ? quote.limitUp : retained.limitUp;
  const limitDown = validQuoteLimits(quote) ? quote.limitDown : retained.limitDown;
  return { referencePrevClose: quote.prevClose, limitUp, limitDown };
}

function hasNewQuoteEvidence(bar, quote) {
  return quote.prevClose > 0 && (bar.referencePrevClose !== quote.prevClose ||
    (validQuoteLimits(quote) && (bar.limitUp !== quote.limitUp || bar.limitDown !== quote.limitDown)));
}

/** 回测绑定校验成交输入版本，也识别历史窗口追加和失效。 */
export function marketHistoryVersion(snapshot, requiredThrough = '') {
  if (!snapshot?.valid || !snapshot.raw.length || snapshot.raw.at(-1).date < requiredThrough) return null;
  return JSON.stringify([snapshot.kind, snapshot.priceRevision, snapshot.raw[0].date, snapshot.raw.at(-1).date]);
}

/** 绑定校验覆盖本次回测实际使用的标的、基准与休市设置。 */
export function backtestInputVersion(symbolVersion, benchmarkVersion, holidays, archiveRevision) {
  if (!symbolVersion) return null;
  const input = [symbolVersion, benchmarkVersion, [...new Set(holidays)].sort()];
  if (archiveRevision !== undefined) input.push(archiveRevision);
  return JSON.stringify(input);
}
