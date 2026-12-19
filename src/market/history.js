import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, dailyTradeState, hasValidDailyVolume, hasValidOhlc, MARKET_VERIFICATION_REQUIRED } from '../input.js';
import { comparePriceBasis, matchesFinalClose, matchesFinalQuote, priceTick } from '../priceBasis.js';
import { filterCompletedDailyBars, getShanghaiTime, hasUnobservedWeekday, isMarketQuoteCurrent, isQuoteTradePending, latestCompletedTradingDate, parseHolidays, tradingDateEvidence, tradingDateState } from '../tradingClock.js';
import { detectVerifiedExRightEvent } from './exRight.js';
import { hasPossibleDailyPriceRange } from './exchangeRules.js';
import { dailySources } from './sources.js';
import { quotePricesConsistent, withFinalBarPrices } from './quote.js';
import { HITHINK_CONFIG_CHANGED, hithinkConfigChanged } from './hithink.js';

const PRICE_FIELDS = ['open', 'close', 'high', 'low'];
export const MAX_DAILY_BARS = 660;
const HISTORY_RETRY_MS = 5 * 60_000;
const ROTATION_TRADE_PROOF_VERSION = 3;
const NO_SOURCE_ROWS = Symbol('noSourceRows');
const ONLY_CACHED_ROWS = Symbol('onlyCachedRows');
const OUTSIDE_RECENT_WINDOW = Symbol('outsideRecentWindow');
const ARCHIVE_VERIFICATION = Symbol('archiveVerification');
const HISTORY_CONFIG_EPOCH = Symbol('historyConfigEpoch');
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
    if (adjustedCurrent?.exRightPreviousDate ||
        (datedReference > 0 && differsFromReference(before.close, datedReference, kind)) ||
        Math.abs(current.open - before.close) > 0.30 * before.close + tick ||
        (compareAdjusted && (!adjustedBefore || !adjustedCurrent ||
          comparePriceBasis(before, adjustedBefore, current, adjustedCurrent, { tick, history: pairs.slice(Math.max(0, i - 5), i - 1) }) !== 'same'))) {
      breaks.add(current.date);
    }
  }
  return breaks;
}

/** 统计股票日线窗口中无法凭权益明细还原的价格口径断点数量（同花顺/东财无分红明细时引导补拉腾讯前复权）。 */
function unexplainedExRightBreakCount(raw, adjusted, kind) {
  if (kind !== 'stock' || !raw?.length || !adjusted?.length) return 0;
  const breaks = marketBasisBreaks(raw, adjusted, kind);
  if (!breaks.size) return 0;
  const adjByDate = new Map(adjusted.map(bar => [bar.date, bar]));
  let unexplained = 0;
  for (let i = 1; i < raw.length; i++) {
    const cur = raw[i];
    if (!breaks.has(cur.date)) continue;
    const prev = raw[i - 1];
    if (!detectVerifiedExRightEvent(prev, adjByDate.get(prev.date), cur, adjByDate.get(cur.date), kind)) {
      unexplained++;
    }
  }
  return unexplained;
}

/** 断点证据只取相关价格柱，成交量变化和无关日期的追加不会改变确认凭证。 */
function priceBasisBreakEvidence(date, raw, adjusted) {
  const before = raw.findLast(bar => bar.date < date);
  const after = raw.find(bar => bar.date === date);
  const priceData = bar => bar && [bar.date, bar.open, bar.high, bar.low, bar.close,
    bar.referencePrevClose, bar.exRightPreviousDate, bar.exRightDistribution];
  const inputs = before && after
    ? [before, after, adjusted.find(bar => bar.date === before.date), adjusted.find(bar => bar.date === date)].map(priceData)
    : [];
  const fingerprint = createHash('sha256').update(JSON.stringify(inputs)).digest('base64url');
  return { date, key: `${date}:${fingerprint}` };
}

/** 读取持仓估值断点，并为升级前仅保存日期的快照补出确认凭证。 */
export function latestPriceBasisBreak(history, kind) {
  if (!history) return null;
  if (history.lastPriceBasisBreak !== undefined) return history.lastPriceBasisBreak;
  const { raw = [], adjusted = [] } = history;
  const date = history.lastPriceBasisBreakDate !== undefined ? history.lastPriceBasisBreakDate
    : [...marketBasisBreaks(raw, adjusted, kind, { compareAdjusted: adjusted.length > 0 }),
      ...(history.unverifiedBoundaryDates ?? [history.historicalExcludedThrough])].filter(Boolean).sort().at(-1);
  return date ? priceBasisBreakEvidence(date, raw, adjusted) : null;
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

const priceConflictKey = (mode, date) => `${mode}:${date}`;

function dailyWindowSize(limit, previous, recent) {
  return Math.min(MAX_DAILY_BARS, recent ? limit : Math.max(limit, previous?.requestedCount ?? 0));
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
  if (!hasValidOhlc(bar) || !hasValidDailyVolume(bar) || !hasPossibleDailyPriceRange(bar, symbol)) return false;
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
  const markedRebase = rebased.find(a => a.marked && rebased.some(b => b.id !== a.id &&
    equalPrices(a.adjusted, b.adjusted, tolerance) && equalPrices(a.prior, b.prior, tolerance)));
  if (!markedRebase) return null;
  const rawVendors = new Set(rawCandidates.filter(({ bars }) => {
    const index = bars.findIndex(item => item.date === bar.date);
    const prior = bars[index - 1];
    return prior?.date === previous.date && equalPrices(bars[index], bar, tolerance) && equalPrices(prior, previous, tolerance);
  }).map(({ id }) => id));
  if (rawVendors.size < 2) return null;
  const adjustedVendors = [...new Set(rebased.filter(row => equalPrices(row.adjusted, markedRebase.adjusted, tolerance) &&
    equalPrices(row.prior, markedRebase.prior, tolerance)).map(({ id }) => id))];
  return { boundary: true, rawVendors: [...rawVendors], adjustedVendors, rebase: markedRebase };
}

/** 只复用同一断点的原价和复权证据。已经返回的相反证据必须重新仲裁。 */
function reuseExRightBoundary(proof, bar, prior, adjusted, priorAdjusted, rawCandidates, adjustedCandidates, tick) {
  if (!proof || !prior || !priorAdjusted || !adjusted || proof.priorDate !== prior.date ||
      new Set(proof.rawVendors).size < 2 || new Set(proof.adjustedVendors).size < 2 ||
      proof.key !== priceBasisBreakEvidence(bar.date, [prior, bar], [priorAdjusted, adjusted]).key) return false;
  const disagrees = (candidates, previous, current) => candidates.some(({ bars }) =>
    bars.some(row => (row.date === previous.date && !equalPrices(row, previous, tick / 2)) ||
      (row.date === current.date && !equalPrices(row, current, tick / 2))));
  return !disagrees(rawCandidates, prior, bar) && !disagrees(adjustedCandidates, priorAdjusted, adjusted);
}

function sameRetainedTail(bars, boundaryIndex, previousRaw, tick) {
  const overlap = bars.slice(boundaryIndex + 1).filter(bar => previousRaw.has(bar.date));
  return overlap.length > 0 && overlap.every(bar => equalPrices(bar, previousRaw.get(bar.date), tick / 2));
}

/** 找到供应商重写前复权价的最后一柱，识别迟到的换口径及其影响日期。 */
function stockHistoryRebaseDate(previous, next, quoteDate) {
  if (previous?.kind !== 'stock' || next.kind !== 'stock') return null;
  const oldRaw = new Map(previous.raw.map(bar => [bar.date, bar]));
  const oldAdjusted = new Map(previous.adjusted.map(bar => [bar.date, bar]));
  const tick = priceTick('stock');
  // 同花顺 5 位小数与腾讯/东财 2 位小数前复权之间切换时，原价未变且差值在 0.05% 尾差内的不算除权换口径。
  const crossHithink = previous.sources?.[1] !== next.sources?.[1] &&
    (previous.sources?.[1] === 'hithink' || next.sources?.[1] === 'hithink');
  const index = next.raw.findLastIndex((bar, i) => {
    if (oldRaw.get(bar.date)?.close !== bar.close || !oldAdjusted.has(bar.date)) return false;
    const oldClose = oldAdjusted.get(bar.date).close;
    const nextClose = next.adjusted[i].close;
    const tol = crossHithink
      ? Math.max(tick / 2, Math.max(oldClose, nextClose) * 0.0005)
      : tick / 2;
    return Math.abs(oldClose - nextClose) > tol + 1e-8;
  });
  if (index < 0) return null;
  const changedDate = next.raw[index].date;
  return next.raw[index + 1]?.date ?? (quoteDate > changedDate ? quoteDate : changedDate);
}

/** 已核验盘口或权益披露可以证明换口径，首次建缓存也能识别。 */
function verifiedStockRebaseDate(raw, adjusted, confirmedReference, calendar) {
  const referenceMatches = (i, date, price) => price > 0 && i >= 0 &&
    !hasHistoryGap(raw[i].date, date, calendar) &&
    !differsFromReference(adjusted[i].close, price, 'stock') &&
    differsFromReference(raw[i].close, price, 'stock');
  if (confirmedReference) {
    const { date, referencePrevClose } = confirmedReference;
    const i = raw.findLastIndex(bar => bar.date < date);
    if (referenceMatches(i, date, referencePrevClose)) return date;
  }
  return raw.findLast((bar, i) => i > 0 && (
    (referenceMatches(i - 1, bar.date, bar.referencePrevClose) && equalPrices(bar, adjusted[i], priceTick('stock') / 2)) ||
    detectVerifiedExRightEvent(raw[i - 1], adjusted[i - 1], bar, adjusted[i], 'stock')
  ))?.date;
}

/** 分段与单标尾窗共享一份已核验历史，刷新时原子比较所有仍在请求范围内的交易日。 */
function snapshotBars(snapshot, mode = 'raw') {
  return snapshot?.verifiedSegments?.length
    ? snapshot.verifiedSegments.flatMap(segment => segment[mode]) : snapshot?.[mode] ?? [];
}

function preservesDates(previous, next, limit) {
  const dates = new Set(next.map(bar => bar.date));
  // 新交易日可以将最早的一部分老柱推出请求窗口，窗口内部的日期必须仍然存在。
  const added = next.filter(bar => bar.date > previous.at(-1)?.date).length;
  const agedOut = Math.max(0, previous.length + added - limit);
  return previous.slice(agedOut).every(bar => dates.has(bar.date));
}

/** 行情版本覆盖同一日期的成交、参考价及回放权益证据。 */
function calculateRevisions(previous, next) {
  const price = new Set();
  const volume = new Set();
  const restoredDates = new Set();
  const high = [];
  if (!previous) return { price, volume, restoredDates, high };
  for (const mode of ['raw', 'adjusted']) {
    const oldBars = snapshotBars(previous, mode);
    const baseline = new Map(oldBars.map(bar => [bar.date, bar]));
    for (const bar of snapshotBars(next, mode)) {
      const old = baseline.get(bar.date);
      if (old && (!equalPrices(old, bar) || (old.referencePrevClose ?? null) !== (bar.referencePrevClose ?? null) ||
          (old.limitUp ?? null) !== (bar.limitUp ?? null) || (old.limitDown ?? null) !== (bar.limitDown ?? null) ||
          old.exRightPreviousDate !== bar.exRightPreviousDate || old.exRightDistribution !== bar.exRightDistribution)) {
        price.add(bar.date);
      }
      const fillsGap = !old && bar.date >= oldBars[0]?.date && bar.date <= oldBars.at(-1)?.date;
      // 前段曾被裁掉，补回时没有旧值可供比较，依赖该区间的结果需要重新核验。
      const restoredPrefix = !old && previous.coverageRevision > 0 && bar.date < oldBars[0]?.date;
      if (fillsGap) price.add(bar.date);
      if (restoredPrefix) restoredDates.add(bar.date);
      if (old && (old.volume ?? null) !== (bar.volume ?? null)) volume.add(bar.date);
      // 正成交、确认零成交和待核验之间的变更会改变保护线的可推进范围。
      if (mode === 'raw' && old && ((old.volume > 0) !== (bar.volume > 0) ||
          (old.volume === 0) !== (bar.volume === 0) || Boolean(old.volumeConflict) !== Boolean(bar.volumeConflict))) price.add(bar.date);
      if (mode === 'raw' && (fillsGap || (old && old.high !== bar.high))) high.push(bar.date);
    }
  }
  const previousBoundaries = new Set(previous.unverifiedBoundaryDates ?? []);
  const nextBoundaries = new Set(next.unverifiedBoundaryDates ?? []);
  for (const date of nextBoundaries) if (!previousBoundaries.has(date)) price.add(date);
  const nextDates = new Set(snapshotBars(next).map(bar => bar.date));
  for (const date of previousBoundaries) if (nextDates.has(date)) price.add(date);
  return { price, volume, restoredDates, high };
}

/** 管理持久化日 K 窗口，每个上海日期首次访问整段对账，成功后各调用方共享一个版本。 */
export class MarketHistory {
  constructor(store, now, sources = dailySources, { onArchiveVerification, sourceDomain = 'sandbox', configEpoch } = {}) {
    this.configEpoch = configEpoch;
    this.store = store;
    this.now = now;
    this.sources = sources;
    this.onArchiveVerification = onArchiveVerification;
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

  /** 拒绝配置变更期间得到的行情证据，包含备用源仍在途的窗口。 */
  #assertConfigEpoch(expected) {
    if (expected !== this.configEpoch?.()) throw hithinkConfigChanged();
  }

  /** 长窗、近窗补查与收盘跨界重试共用一次争议判定。配置切换时只解除临时暂停。 */
  #checkPrices(symbol, select) {
    const configEpoch = this.configEpoch?.();
    return this.store.withMarketPriceCheck(symbol, this.sourceDomain, () => this.#assertConfigEpoch(configEpoch),
      check => select({ check, configEpoch }));
  }

  async read(context, symbol, limit, { useSnapshot, ...options } = {}) {
    return await this.withSymbolWrite(symbol, async () => {
      const { snapshot, publish } = await this.#checkPrices(symbol, scope =>
        this.#read(context, symbol, limit, { ...options, ...scope }));
      if (publish) this.publish(symbol, snapshot);
      return useSnapshot ? await useSnapshot(snapshot) : snapshot;
    });
  }

  /** 轮动独立保留逐日核验的历史，最新一日缺报时仍可回放较早的有效数据。 */
  async readRotation(context, symbol, limit) {
    return await this.withSymbolWrite(symbol, async () => {
      const settingsKey = () => JSON.stringify([...new Set(parseHolidays(this.store.settings().holidays))].sort());
      const calendarKey = settingsKey();
      const domain = this.sourceDomain;
      const cached = this.store.readRotationHistory(symbol.tencentCode, domain);
      const previous = cached?.calendarKey === calendarKey && cached.tradeProofVersion === ROTATION_TRADE_PROOF_VERSION
        ? cached : null;
      const now = this.now();
      const required = latestCompletedTradingDate(now, parseHolidays(this.store.settings().holidays));
      if (previous?.requestedCount >= limit && previous.raw.at(-1)?.date === required &&
          now < previous.retryCoverageAt) return previous;

      const configEpoch = this.configEpoch?.();
      const next = await this.#checkPrices(symbol, scope =>
        this.#stageWindow(context, symbol, limit, { previous, rotationReplay: true, ...scope }));
      this.#assertConfigEpoch(configEpoch);
      if (domain !== this.sourceDomain || calendarKey !== settingsKey()) {
        throw new AppError('轮动采集期间行情通道或交易日历已变更，请重试', { code: 'backtest_history_changed', status: 409 });
      }
      if (next === previous) return previous;
      const rotationVersion = createHash('sha256').update(JSON.stringify([
        domain, calendarKey, ROTATION_TRADE_PROOF_VERSION, snapshotBars(next), snapshotBars(next, 'adjusted'),
        next.unverifiedBoundaryDates, next.rotationProof
      ])).digest('hex');
      const snapshot = { ...next, rotationVersion, calendarKey, tradeProofVersion: ROTATION_TRADE_PROOF_VERSION };
      this.store.saveRotationHistory(symbol.tencentCode, domain, snapshot);
      return snapshot;
    });
  }

  /** 长窗失败时，只能通过独立验过的近窗继续发布，当前收盘或报价冲突仍走原门禁。 */
  async #read(context, symbol, limit, { quote: observedQuote, force = false, volumeFrom, recent = false, fallbackLimit = 0,
      deferArchiveRetry = false, configEpoch, check }) {
    const now = this.now();
    const time = getShanghaiTime(now);
    const day = time.dateStr;
    const holidays = parseHolidays(this.store.settings().holidays);
    const calendar = tradingDateEvidence([], holidays);
    const verifiedQuote = verifiedHistoryQuote(observedQuote, symbol, now, holidays);
    const quote = eligibleReferenceQuote(verifiedQuote);
    const latestCompleted = latestCompletedTradingDate(now, holidays);
    const requiredThrough = latestCompleted;
    const proofCalendar = historyCalendarKey(holidays);
    const volumeStart = symbol.kind === 'index' ? '' : volumeFrom || latestCompleted;
    const afterClose = time.weekday >= 1 && time.weekday <= 5 && time.minutesOfDay >= 905;
    const marketKey = symbol.tencentCode;
    let previous = this.#previousWindow(symbol).previous;
    const invalidPrevious = previous?.valid && (snapshotBars(previous).some(bar => tradingDateState(bar.date, calendar) === 'closed') ||
      !finalizedPricesConsistent(previous, null, symbol));
    const latest = previous?.adjusted.at(-1)?.date;
    if (previous?.valid && (invalidPrevious || latest < requiredThrough || previous.proofCalendar !== proofCalendar)) this.store.invalidateMarketHistory(marketKey);
    const ref = this.#quoteReference(symbol, quote, previous);
    const quoteRequiresRefresh = quote?.quoteDate >= latest && (
      !quoteMatchesClose(previous.adjusted, quote, priceTick(symbol.kind)) ||
      (quote.quoteDate === latest && (!matchesFinalQuote(quote, previous.raw.at(-1), priceTick(symbol.kind)) ||
        !quotePricesConsistent(withFinalBarPrices(quote, previous.raw.at(-1)), symbol))) ||
      (quote.quoteDate > latest && filterCompletedDailyBars([{ date: quote.quoteDate }], now).length > 0));
    const expectsClose = afterClose && symbol.kind === 'index' && tradingDateState(day, calendar) !== 'closed';
    const closeChecked = !afterClose || (previous?.checkedAfterClose &&
      (!expectsClose || latest === day || now < previous.retryCoverageAt));
    const bar = previous?.raw.at(-1);
    const observedVolume = volumeStart && previous?.valid && !invalidPrevious && bar &&
      closingVolumeEvidence(bar, verifiedQuote, priceTick(symbol.kind));
    const newVolumeConflict = observedVolume && !sameVolumeEvidence(bar.volumeQuote, observedVolume) &&
      (bar.volumeConflict || volumesDisagree(bar.volume, observedVolume.volume));
    if (newVolumeConflict && latest >= requiredThrough) {
      // 先撤销有争议的成交资格。备用源返回前，其他读者也不能再使用旧止损检查点。
      previous = this.#replaceVerifiedTail(previous, { ...bar, volume: null, volumeConflict: true,
        volumeQuote: observedVolume, volumeResolution: null });
      this.publish(symbol, previous);
    }
    const requestedCount = dailyWindowSize(limit, previous, recent);
    const retryRecent = !force && fallbackLimit > 0 && fallbackLimit < requestedCount;
    const incompleteArchive = previous?.archiveLimited || (retryRecent && previous?.archiveRequestedCount >= requestedCount);
    const reuseRecent = deferArchiveRetry && incompleteArchive && previous.archiveRequestedCount >= requestedCount &&
      previous.raw.length >= fallbackLimit && now < previous.retryCoverageAt;
    const needsExRightUpgrade = symbol.kind === 'stock' && previous?.valid && previous.sources?.[1] !== 'tencent' &&
      this.sources.some(source => source.id === 'tencent') &&
      unexplainedExRightBreakCount(previous.raw, previous.adjusted, symbol.kind) > 0 &&
      (!previous.exRightCheckedAt || now >= (previous.retryCoverageAt ?? 0));
    let volumeRetry = false;
    if (!force && !needsExRightUpgrade && !ref?.conflict && !quoteRequiresRefresh && !invalidPrevious && previous?.valid && latest >= requiredThrough &&
        previous.kind === symbol.kind && previous.checkedDate === day &&
        (previous.raw.length >= limit || reuseRecent ||
          (!incompleteArchive && previous.requestedCount >= limit && now < previous.retryCoverageAt)) &&
        closeChecked && previous.proofCalendar === proofCalendar && hasFinalizedProof(previous, requiredThrough)) {
      const latestBar = previous.raw.at(-1);
      const volume = latestBar.volume == null && !latestBar.volumeConflict && observedVolume?.volume > 0 ? observedVolume.volume : null;
      const gaps = missingDailyVolumeCount(previous.raw, volumeStart);
      const filledByQuote = volume != null && latestBar.date >= volumeStart ? 1 : 0;
      if (!newVolumeConflict && (gaps <= filledByQuote || now < previous.retryCoverageAt)) {
        return { snapshot: this.#reuseVerifiedHistory(symbol, previous, quote, ref, volume, calendar) };
      }
      volumeRetry = true;
    }
    const stageOptions = { quote: verifiedQuote, force, volumeFrom, recent, fallbackLimit, configEpoch, check };
    const next = await this.#stage(context, symbol, limit, stageOptions).then(result => {
      this.#assertConfigEpoch(configEpoch);
      const { [ARCHIVE_VERIFICATION]: verification, ...snapshot } = result;
      if (!verification) return snapshot;
      if (retryRecent && snapshot.raw.length < fallbackLimit) {
        const error = unavailable();
        error[OUTSIDE_RECENT_WINDOW] = { ...verification, candidate: snapshot };
        throw error;
      }
      this.onArchiveVerification?.(verification.verificationError);
      return snapshot;
    }).catch(async error => {
      this.#assertConfigEpoch(configEpoch);
      if (error.code === HITHINK_CONFIG_CHANGED) throw error;
      const noNewLongRows = error[NO_SOURCE_ROWS] || error[ONLY_CACHED_ROWS];
      const fallback = error[OUTSIDE_RECENT_WINDOW];
      if (retryRecent && (noNewLongRows || fallback)) {
        try {
          return await this.#stageRecent(context, symbol, stageOptions, fallback, requestedCount, previous);
        } catch (recentError) {
          error = recentError;
        }
      }
      const previousStart = snapshotBars(previous)[0]?.date;
      const remoteOnly = fallback?.cachedRowsAgree && fallback.date < previousStart;
      const noNewRecentRows = error[NO_SOURCE_ROWS] || error[ONLY_CACHED_ROWS];
      const cachedRecent = retryRecent && (noNewLongRows || remoteOnly) && noNewRecentRows &&
        !ref?.conflict && !quoteRequiresRefresh && !newVolumeConflict && !invalidPrevious && closeChecked &&
        previous?.kind === symbol.kind && previous.checkedDate === day && previous.raw.length >= fallbackLimit &&
        latest >= requiredThrough && previous.proofCalendar === proofCalendar && hasFinalizedProof(previous, requiredThrough);
      if (cachedRecent || (volumeRetry && error[NO_SOURCE_ROWS] && (noNewLongRows || remoteOnly))) {
        const finishedAt = this.now();
        const calendarNow = parseHolidays(this.store.settings().holidays);
        const sameClosingDate = latestCompletedTradingDate(finishedAt, calendarNow) === latestCompleted;
        const evidence = tradingDateEvidence([], calendarNow);
        const validDates = snapshotBars(previous).every(bar => tradingDateState(bar.date, evidence) !== 'closed');
        if (sameClosingDate && validDates && this.store.readMarketHistory(marketKey, { sourceDomain: this.sourceDomain })?.valid) {
          const nearVerification = error.code === MARKET_VERIFICATION_REQUIRED ? error : null;
          if (cachedRecent && nearVerification && !fallback?.verificationError) this.onArchiveVerification?.(nearVerification);
          return { ...previous, revisionDates: [], highRevisionDates: [], calendarRevisionDates: [],
            archiveLimited: previous.archiveLimited || (cachedRecent && previous.raw.length < limit),
            archiveRequestedCount: cachedRecent ? requestedCount : previous.archiveRequestedCount,
            archiveUnavailableThrough: (cachedRecent && fallback?.date) || previous.archiveUnavailableThrough,
            archiveVerificationRequired: previous.archiveVerificationRequired ||
              Boolean(cachedRecent && (fallback?.verificationError || nearVerification)),
            retryCoverageAt: finishedAt + HISTORY_RETRY_MS };
        }
      }
      this.#assertConfigEpoch(configEpoch);
      if (previous) check.invalidate = true;
      throw noNewRecentRows && fallback?.verificationError ? fallback.verificationError : error;
    });
    this.#assertConfigEpoch(configEpoch);
    return { snapshot: { ...next, [HISTORY_CONFIG_EPOCH]: configEpoch }, publish: true };
  }

  /** 复用已核验日 K，并补记已核验而尚未发布的换口径事实。 */
  #reuseVerifiedHistory(symbol, previous, quote, ref, volume, calendar) {
    const bar = previous.raw.at(-1);
    const confirmedReference = ref && ref.date >= bar.date && priorQuoteBar(previous.adjusted, ref.date) ? ref : null;
    const stockRebaseDate = symbol.kind === 'stock'
      ? verifiedStockRebaseDate(previous.raw, previous.adjusted, confirmedReference, calendar) : null;
    const newRebase = stockRebaseDate > (previous.lastStockRebaseDate ?? '');
    const referenceChanged = confirmedReference && ref.date === bar.date && hasNewQuoteEvidence(bar, quote);
    if (!referenceChanged && volume == null && !newRebase) {
      if (confirmedReference) this.store.saveMarketReference(symbol.tencentCode, ref.date, ref, true, this.sourceDomain);
      return previous;
    }

    const lastBar = referenceChanged || volume != null
      ? { ...bar, ...(referenceChanged ? quoteEvidence(quote, bar) : {}),
          ...(volume != null ? { volume, volumeVendor: quoteVendor(quote) ?? '' } : {}) } : null;
    const next = lastBar ? this.#replaceVerifiedTail(previous, lastBar)
      : { ...previous, priceRevision: (previous.priceRevision ?? 0) + 1, revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] };
    if (newRebase) {
      next.stockRebaseDate = stockRebaseDate;
      next.lastStockRebaseDate = stockRebaseDate;
      next.revisionDates = [...new Set([...next.revisionDates, stockRebaseDate])].sort();
    }
    next.confirmedReference = confirmedReference;
    this.publish(symbol, next);
    return next;
  }

  /** 同步更新定稿尾柱及其分段证据。 */
  #replaceVerifiedTail(previous, lastBar) {
    const lastSegment = previous.verifiedSegments?.at(-1);
    const verifiedSegments = lastSegment
      ? previous.verifiedSegments.with(-1, { ...lastSegment, raw: lastSegment.raw.with(-1, lastBar) })
      : undefined;
    return { ...previous, raw: previous.raw.with(-1, lastBar), verifiedSegments,
      priceRevision: (previous.priceRevision ?? 0) + 1,
      revisionDates: [lastBar.date], highRevisionDates: [], calendarRevisionDates: [] };
  }

  /** 两种重建入口使用同一基线，异域数据只提供全局递增版本号。 */
  #previousWindow(symbol, supplied) {
    const history = supplied === undefined
      ? this.store.readMarketHistory(symbol.tencentCode, { sourceDomain: this.sourceDomain })
      : supplied;
    const knownStockRebaseDate = history?.kind === 'stock' && symbol.kind === 'stock' ? history.lastStockRebaseDate : undefined;
    const knownPriceBasisBreak = history?.kind === symbol.kind ? latestPriceBasisBreak(history, symbol.kind) : null;
    if (history?.sourceDomain && history.sourceDomain !== this.sourceDomain) {
      return { previous: null, initialRevision: (history.priceRevision ?? 0) + 1, knownStockRebaseDate, knownPriceBasisBreak };
    }
    return { previous: history, initialRevision: history?.priceRevision ?? 0, knownStockRebaseDate, knownPriceBasisBreak };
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
    return this.#checkPrices(symbol, scope => this.#stage(context, symbol, limit, { ...options, ...scope }));
  }

  async #stage(context, symbol, limit, options) {
    if (!options.force) return this.#stageCurrent(context, symbol, limit, options);
    const { previous } = this.#previousWindow(symbol, options.previous);
    const requestedCount = dailyWindowSize(Math.max(limit, previous?.archiveRequestedCount ?? 0), previous, options.recent);
    try {
      return await this.#stageCurrent(context, symbol, requestedCount, options);
    } catch (error) {
      if (error.code === HITHINK_CONFIG_CHANGED) throw error;
      const fallback = error[OUTSIDE_RECENT_WINDOW];
      try {
        if (!fallback?.date) throw error;
        return await this.#stageRecent(context, symbol, options, fallback, requestedCount, previous);
      } catch (recentError) {
        if (recentError.code === HITHINK_CONFIG_CHANGED) throw recentError;
        if (previous?.valid && !this.#isStageCurrent(previous, options)) {
          options.check.invalidate = true;
        }
        throw recentError;
      }
    }
  }

  async #stageCurrent(context, symbol, limit, options) {
    let next = await this.#stageWindow(context, symbol, limit, options);
    this.#assertConfigEpoch(options.configEpoch);
    if (!this.#isStageCurrent(next, options)) {
      next = await this.#stageWindow(context, symbol, limit, options);
      this.#assertConfigEpoch(options.configEpoch);
      if (!this.#isStageCurrent(next, options)) throw unavailable();
    }
    if (!next.archiveLimited) {
      const { previous } = this.#previousWindow(symbol, options.previous);
      if (previous?.archiveLimited && snapshotBars(next).length < previous.archiveRequestedCount) {
        return { ...next, archiveLimited: true, archiveRequestedCount: previous.archiveRequestedCount,
          archiveUnavailableThrough: previous.archiveUnavailableThrough,
          archiveVerificationRequired: previous.archiveVerificationRequired };
      }
    }
    return next;
  }

  /** 远端问题允许重新核验近窗。手动重建的定稿证明来自近窗请求本身。 */
  async #stageRecent(context, symbol, options, fallback, requestedCount, previous) {
    const { force, fallbackLimit } = options;
    if (fallback?.verificationError) this.onArchiveVerification?.(fallback.verificationError);
    let staged;
    try {
      staged = await this.#stageCurrent(context, symbol, fallbackLimit, {
        ...options, recent: true, fallbackLimit: 0, requireSettledRecentVolume: force, priorObservations: fallback?.observations
      });
    } catch (error) {
      if (!force && error[NO_SOURCE_ROWS] && fallback?.candidate && this.#isStageCurrent(fallback.candidate, options)) {
        return fallback.candidate;
      }
      if (force && error[NO_SOURCE_ROWS] && fallback?.verificationError) throw fallback.verificationError;
      throw error;
    }
    const raw = snapshotBars(staged);
    const excludedDate = fallback?.date;
    if (force && (raw.length < fallbackLimit || !(excludedDate < raw[0]?.date))) throw unavailable();
    if (!force && this.#keepsBroaderWindow(symbol, fallback?.candidate, staged, options)) return fallback.candidate;
    const { [ARCHIVE_VERIFICATION]: verification, ...snapshot } = staged;
    if (verification && !fallback?.verificationError) this.onArchiveVerification?.(verification.verificationError);
    const limited = { ...snapshot, archiveLimited: true, archiveRequestedCount: requestedCount, archiveUnavailableThrough: excludedDate,
      archiveVerificationRequired: Boolean(fallback?.verificationError || verification) };
    // 仅在撤下已发布的历史时额外换版。近窗自身的变更已由 stage 核算。
    if (!excludedDate || !snapshotBars(previous).some(bar => bar.date <= excludedDate)) return limited;
    return { ...limited, revisionDates: [...new Set([...staged.revisionDates, excludedDate])].sort(),
      priceRevision: Math.max(staged.priceRevision, (previous?.priceRevision ?? 0) + 1) };
  }

  #isStageCurrent(snapshot) {
    const now = this.now();
    const holidays = parseHolidays(this.store.settings().holidays);
    const requiredDate = latestCompletedTradingDate(now, holidays);
    const calendar = tradingDateEvidence([], holidays);
    return snapshot.proofCalendar === historyCalendarKey(holidays) &&
      snapshotBars(snapshot).every(bar => tradingDateState(bar.date, calendar) !== 'closed') &&
      hasFinalizedProof(snapshot, requiredDate);
  }

  /** 较短的补查结果只在覆盖一致且无未决争议时沿用更完整的候选。 */
  #keepsBroaderWindow(symbol, candidate, recent, options) {
    if (!candidate || candidate.raw.length <= recent.raw.length || !this.#isStageCurrent(candidate, options)) return false;
    if (recent.stockRebaseDate && recent.stockRebaseDate !== candidate.stockRebaseDate) return false;
    if (recent.unverifiedBoundaryDates?.some(date => !candidate.unverifiedBoundaryDates?.includes(date))) return false;
    const raw = snapshotBars(candidate);
    const conflicts = this.store.marketPriceConflicts(symbol.tencentCode, this.sourceDomain);
    if (conflicts.some(({ date }) => date >= raw[0].date && date <= raw.at(-1).date)) return false;
    return ['raw', 'adjusted'].every(mode => {
      const fresh = snapshotBars(recent, mode);
      return isDeepStrictEqual(snapshotBars(candidate, mode).slice(-fresh.length), fresh);
    });
  }

  /** 试同源原始/前复权配对，再用已验证过身份和日期的独立原始来源对照。 */
  async #stageWindow(context, symbol, limit, { quote, previous: suppliedPrevious,
      force = false, rotationReplay = false, volumeFrom, configEpoch, check,
      recent = false, fallbackLimit = 0, requireSettledRecentVolume = false, priorObservations = [] } = {}) {
    const { previous, initialRevision, knownStockRebaseDate, knownPriceBasisBreak } = this.#previousWindow(symbol, suppliedPrevious);
    const observedAt = this.now();
    const time = getShanghaiTime(observedAt);
    const checkedDate = time.dateStr;
    const holidays = parseHolidays(this.store.settings().holidays);
    const verifiedQuote = verifiedHistoryQuote(quote, symbol, observedAt, holidays);
    quote = eligibleReferenceQuote(verifiedQuote);
    const calendar = tradingDateEvidence([], holidays);
    const latestCompleted = latestCompletedTradingDate(observedAt, holidays);
    const volumeStart = rotationReplay || symbol.kind === 'index' ? '' : volumeFrom || latestCompleted;
    const requiresFinalProof = !rotationReplay;
    const requiredThrough = requiresFinalProof ? latestCompleted : '';
    const proofCalendar = historyCalendarKey(holidays);
    const openDate = bar => tradingDateState(bar.date, calendar) !== 'closed';
    const expectsClose = time.minutesOfDay >= 905 && symbol.kind === 'index' && tradingDateState(checkedDate, calendar) !== 'closed';
    const requestedCount = dailyWindowSize(limit, previous, recent);
    const observedReference = this.#quoteReference(symbol, quote, previous);
    if (observedReference && !observedReference.conflict) {
      check.reference = observedReference;
    }
    const references = this.store.marketReferences(symbol.tencentCode, '', { sourceDomain: this.sourceDomain });
    const confirmedByDate = new Map(references.filter(ref => ref.confirmed &&
      tradingDateState(ref.date, calendar) !== 'closed').map(ref => [ref.date, ref]));
    // 只有核验过的盘口才能在没有新报价时限制日线选源。
    const stored = [...confirmedByDate.values()].at(-1);
    const prior = previous && priorQuoteBar(previous.adjusted, quote?.quoteDate);
    if (!rotationReplay && previous?.valid && (previous.raw.at(-1)?.date < requiredThrough || observedReference?.conflict ||
        (symbol.kind === 'stock' && quote?.quoteDate >= previous.adjusted.at(-1)?.date &&
        quote.prevClose > 0 && prior && differsFromReference(prior.close, quote.prevClose, symbol.kind)))) {
      check.invalidate = true;
    }
    const adjustedDates = knownAdjustedDates(previous, symbol.kind);
    // 多取一根已收盘柱，为实际窗口的首日提供同口径前收证据。
    const validationCount = requestedCount + 1;
    const fetchCount = validationCount + Number(checkedDate > latestCompleted);
    let verificationError;
    const historicalVerification = new Map();
    let sawSourceRows = false;
    let missingArchiveCoverage = false;
    let sawAlignedPair = false;
    const hasRecentFallback = fallbackLimit > 0 && fallbackLimit < requestedCount;
    const allowsRecentRetry = hasRecentFallback;
    const tolerance = priceTick(symbol.kind) / 2;
    const cachedRaw = !force && !rotationReplay && previous?.valid ? snapshotBars(previous) : [];
    const cachedStart = cachedRaw[0]?.date;
    const cachedRows = cachedStart && {
      raw: new Map(cachedRaw.map(bar => [bar.date, bar])),
      qfq: new Map(snapshotBars(previous, 'adjusted').map(bar => [bar.date, bar]))
    };
    let cachedRowsAgree = Boolean(cachedRows);
    let sawOlderRows = false;
    const marketKey = symbol.tencentCode;
    const pending = new Map(this.store.marketPriceConflicts(marketKey, this.sourceDomain)
      .map(conflict => [priceConflictKey(conflict.mode, conflict.date), conflict]));
    const observations = [];
    const prices = new Map();
    const observedDates = new Set();
    const finalizedReports = new Map();
    const previousPrices = force && previous?.valid ? {
      raw: new Map(snapshotBars(previous).map(bar => [bar.date, bar])),
      qfq: new Map(snapshotBars(previous, 'adjusted').map(bar => [bar.date, bar]))
    } : null;
    let contradictsPrevious = false;
    const needsFinalAnchor = !rotationReplay && !quote && symbol.kind !== 'index';
    const finalRawKey = priceConflictKey('raw', latestCompleted);
    let deferredAdjustedReports = [];
    // 原价始终按严格半跳动价差（tick/2）核验；仅当两侧之一确为同花顺时，前复权允许 0.05% 浮点累计尾差，避免非同花顺源之间放宽容差。
    const conflictTolerance = (mode, leftVendor, rightVendor, leftBar, rightBar = leftBar) =>
      mode === 'qfq' && (leftVendor === 'hithink' || rightVendor === 'hithink')
        ? Math.max(tolerance, Math.max(leftBar?.close || 0, rightBar?.close || 0) * 0.0005)
        : tolerance;
    const matchingSources = (key, bar, cutoff, sourceId = '') => {
      const entries = prices.get(key);
      const mode = key.startsWith('qfq:') ? 'qfq' : 'raw';
      return [...(entries?.entries() ?? [])]
        .filter(([vendor, observed]) => observed.fresh && observed.cutoff === cutoff &&
          equalPrices(observed.bar, bar, conflictTolerance(mode, vendor, sourceId, observed.bar, bar))).length;
    };
    // 长窗保留冲突线索。恢复发布只认本次窗口重新取得的独立报价。
    const observe = ({ id, mode, bars, finalRaw, cutoff }, fresh) => {
      if (finalRaw?.date === latestCompleted) {
        finalizedReports.set(id, { bar: finalRaw, accepted: bars.at(-1) === finalRaw, fresh });
      }
      const prevVendor = mode === 'qfq' ? previous?.sources?.[1] : previous?.sources?.[0];
      const conflicts = [];
      for (const bar of bars) {
        if (!hasValidOhlc(bar)) continue;
        const old = previousPrices?.[mode].get(bar.date);
        if (old && (!equalPrices(bar, old, conflictTolerance(mode, id, prevVendor, bar, old)) ||
            (mode === 'raw' && volumesDisagree(bar.volume, old.volume)))) {
          contradictsPrevious = true;
        }
        if (fresh) observedDates.add(bar.date);
        const key = priceConflictKey(mode, bar.date);
        const vendors = prices.get(key) ?? new Map();
        if (!pending.has(key) && [...vendors].some(([vendor, other]) =>
          vendor !== id && other.cutoff === cutoff &&
          !equalPrices(other.bar, bar, conflictTolerance(mode, vendor, id, other.bar, bar)))) {
          const conflict = { date: bar.date, mode };
          pending.set(key, conflict);
          conflicts.push(conflict);
        }
        vendors.set(id, { bar, fresh, cutoff });
        prices.set(key, vendors);
      }
      check.conflicts.push(...conflicts);
    };
    const recordObservation = observation => {
      if (allowsRecentRetry) observations.push(observation);
      observe(observation, true);
    };
    for (const observation of priorObservations) observe(observation, false);
    // 长窗已核验的原价成交可以提出反证，解除冲突仍需要本轮近窗的独立来源。
    const priorVolumeSources = priorObservations.filter(({ mode }) => mode === 'raw').map(({ id, bars }) => ({
      id, byDate: new Map(bars.map(bar => [bar.date, bar]))
    }));
    const rawVolumeSources = [];
    const sourceFailed = (error, through) => {
      if (error?.code === HITHINK_CONFIG_CHANGED) throw error;
      if (error?.code === MARKET_VERIFICATION_REQUIRED) {
        if (through) historicalVerification.set(through, error);
        else verificationError ??= error;
      }
      return [];
    };
    const read = async (source, mode, received) => {
      const bars = await source.bars(context, symbol, { mode, limit: fetchCount, day: checkedDate, adjustedDates, force }).catch(sourceFailed);
      this.#assertConfigEpoch(configEpoch);
      if (!bars.length) return [];
      if (bars.at(-1).date > checkedDate || !bars.every(openDate)) {
        sawSourceRows = true;
        cachedRowsAgree = false;
        return [];
      }
      const finalized = filterCompletedDailyBars(bars, observedAt);
      if (finalized.length) sawSourceRows = true;
      // 只比较定稿柱。盘中新前复权若改写了旧柱，仍会在这里阻止复用。
      if (cachedRowsAgree) {
        const prevVendor = mode === 'qfq' ? previous?.sources?.[1] : previous?.sources?.[0];
        sawOlderRows ||= finalized.some(bar => bar.date < cachedStart);
        cachedRowsAgree = finalized.every(bar => {
          if (bar.date < cachedStart) return true;
          const cached = cachedRows[mode].get(bar.date);
          return confirmsCachedBar(bar, cached, conflictTolerance(mode, source.id, prevVendor, bar, cached));
        });
      }
      const completed = finalized.slice(-validationCount);
      received[mode] = completed;
      // 当日柱尚未定稿时也可能已改变历史前复权的口径。
      if (mode === 'qfq') received.adjustmentCutoff = bars.at(-1).date;
      const saved = snapshotBars(previous, mode === 'raw' ? 'raw' : 'adjusted').filter(openDate);
      const retained = recent ? saved.slice(-requestedCount) : saved;
      // 只有来源维持原窗口长度时，新增交易日和盘中占位才可解释首日滚出。
      const hiddenBoundaries = new Set(previous?.unverifiedBoundaryDates ?? []);
      const boundarySlots = completed.filter(bar => hiddenBoundaries.has(bar.date)).length;
      const capacity = bars.length >= retained.length ? completed.length - boundarySlots : requestedCount;
      if (!completed.length || completed.at(-1).date < requiredThrough) return [];
      if (!rotationReplay && !preservesDates(retained, completed, capacity)) {
        missingArchiveCoverage ||= allowsRecentRetry && completed.length >= fallbackLimit;
        return [];
      }
      return completed;
    };
    // 原价跨窗口统一登记，补查前复权只用于核验该除权日的参考前收或断点。
    const observeSource = (id, { raw = [], qfq = [], adjustmentCutoff }, through) => {
      const adjustedByDate = new Map(qfq.map(bar => [bar.date, bar]));
      const rejected = new Set();
      const lastAdjusted = qfq.at(-1);
      const quoteAnchorsTail = lastAdjusted && (lastAdjusted.date === quote?.quoteDate ||
        (lastAdjusted.date === latestCompleted && quote?.quoteDate > latestCompleted));
      // 盘中用盘口前收核验前复权尾柱，收盘后不接收停在旧截止日的前复权证据。
      let adjustedWindowTrustworthy = (through || !requiredThrough || !lastAdjusted || lastAdjusted.date >= requiredThrough) &&
        (!quoteAnchorsTail || quoteMatchesClose(qfq, quote, tolerance * 2));
      const acceptedRaw = raw.filter((bar, index) => {
        const finalQuote = quote?.quoteDate === bar.date ? quote : null;
        const reference = confirmedByDate.get(bar.date);
        const adjusted = adjustedByDate.get(bar.date);
        // 补查截止日已知可能除权，不能仅凭原价上一柱否决该日。
        const sameBasis = bar.date !== through && adjusted && equalPrices(adjusted, bar, tolerance) && !adjusted.exRightPreviousDate;
        const verifiedRange = (finalQuote || reference || sameBasis) && finalizedBarPricesConsistent(
          reference ? { ...bar, ...reference } : bar, raw[index - 1], quote, symbol);
        if (!hasPossibleDailyPriceRange(bar, symbol) || (finalQuote && !matchesFinalQuote(finalQuote, bar, tolerance * 2)) ||
            ((finalQuote || reference) && !verifiedRange)) {
          rejected.add(bar.date);
          if (adjusted) adjustedWindowTrustworthy = false;
          return false;
        }
        if (sameBasis && !verifiedRange) {
          rejected.add(bar.date);
          return false;
        }
        return true;
      });
      const acceptedAdjusted = adjustedWindowTrustworthy ? qfq.filter(bar => !rejected.has(bar.date)) : [];
      let deferredAdjusted;
      for (const [mode, bars] of [['raw', acceptedRaw], ['qfq', acceptedAdjusted]]) {
        const finalRaw = mode === 'raw' && !through ? raw.at(-1) : undefined;
        if (!bars.length && !finalRaw) continue;
        // 原价不随观察截止日改变；前复权只和同一截止日的窗口比较。
        const observation = { id, mode, bars, finalRaw, cutoff: mode === 'qfq' ? adjustmentCutoff : undefined };
        if (mode === 'qfq') {
          if (through) continue;
          if (needsFinalAnchor && lastAdjusted.date === latestCompleted) {
            deferredAdjusted = { observation, lastBar: lastAdjusted };
            continue;
          }
        }
        recordObservation(observation);
      }
      return { raw: acceptedRaw, qfq: acceptedAdjusted, rejected, adjustedWindowTrustworthy, deferredAdjusted };
    };
    const rawCandidates = [];
    const adjustedCandidates = [];
    // 无独立盘口时，先用可采信原价确定定稿口径，再登记前复权的价格证据。
    const finalAdjustedAnchor = () => {
      const rawVotes = [...(prices.get(finalRawKey)?.values() ?? [])].filter(({ fresh }) => fresh);
      const confirmed = rawVotes.filter(({ bar }) => matchingSources(finalRawKey, bar) >= 2);
      if (confirmed.length) {
        const anchor = confirmed[0].bar;
        return confirmed.every(({ bar }) => equalPrices(bar, anchor, tolerance)) ? anchor : null;
      }
      if (force || pending.has(finalRawKey)) return null;
      const cached = previous?.valid && previous.proofCalendar === proofCalendar && hasFinalizedProof(previous, latestCompleted) ? previous.raw.at(-1) : null;
      if (cached && rawVotes.every(({ bar }) => equalPrices(bar, cached, tolerance))) return cached;
      return null;
    };
    const releaseAdjustedReports = (anchor, exhausted = false) => {
      if (!anchor && !exhausted) return;
      const remaining = [];
      for (const report of deferredAdjustedReports) {
        if (anchor && !equalPrices(report.lastBar, anchor, tolerance)) {
          if (!exhausted) remaining.push(report);
          continue;
        }
        recordObservation(report.observation);
        if (report.candidate) adjustedCandidates.push(report.candidate);
      }
      deferredAdjustedReports = remaining;
    };
    const historicalRaw = [];
    const historicalAdjusted = [];
    const retryPrefix = (r, a, date) => pair({ ...r, bars: r.bars.filter(bar => bar.date < date) },
      { ...a, bars: a.bars.filter(bar => bar.date < date) }, { beforeBoundary: rotationBoundaries.has(date) });
    let needsHistoricalEvidence = false;
    let unverifiedBarDate;
    let allowRotationPrefix = false;
    const rotationBoundaries = new Set(previous?.unverifiedBoundaryDates ?? []);
    const previousRaw = new Map(snapshotBars(previous).map(bar => [bar.date, bar]));
    const previousProofs = previous?.kind === symbol.kind ? previous.exRightBoundaryProofs ?? {} : {};
    const recheckSettledVolume = force && [...previousRaw.values()].some(bar => bar.volumeResolution);
    const tick = priceTick(symbol.kind);
    const pair = (r, a, { beforeBoundary = false } = {}) => {
      if (!r.bars.length || !a.bars.length) return null;
      // 轮动可以使用相同起点的较早窗口。单标仍要求核验至同一最新收盘日。
      if (rotationReplay && r.bars.at(-1).date !== a.bars.at(-1).date) {
        const through = [r.bars.at(-1).date, a.bars.at(-1).date].sort()[0];
        const laterExRight = a.bars.some(bar => bar.date > through && bar.exRightPreviousDate === through);
        return pair({ ...r, bars: r.bars.filter(bar => bar.date <= through) },
          { ...a, bars: a.bars.filter(bar => bar.date <= through) }, { beforeBoundary: beforeBoundary || laterExRight });
      }
      // 两条序列只允许相差窗口最旧的一根，公共区间的日期必须逐根对应。
      if (Math.abs(r.bars.length - a.bars.length) > 1) return null;
      const length = Math.min(r.bars.length, a.bars.length);
      const raw = r.bars.slice(-length);
      const adjusted = a.bars.slice(-length);
      const retainedRaw = raw.slice(-requestedCount);
      const lastRaw = raw.at(-1), lastAdjusted = adjusted.at(-1);
      if (raw.some((bar, i) => bar.date !== adjusted[i].date)) return null;
      sawAlignedPair = true;
      const correctedReferences = [];
      for (const bar of retainedRaw) {
        const reference = confirmedByDate.get(bar.date);
        if (!(reference?.closePrice > 0) || matchesFinalClose(reference.closePrice, bar.close, tick)) continue;
        if (!force && checkedDate <= bar.date) return null;
        correctedReferences.push({ ...reference, closePrice: bar.close });
      }
      const correctedAnchor = correctedReferences.find(ref => ref.date === stored?.date);
      const anchor = quote ?? (stored && (!rotationReplay || stored.date <= lastRaw.date) && { quoteDate: stored.date, prevClose: stored.referencePrevClose,
        price: correctedAnchor?.closePrice ?? stored.closePrice });
      const quoteDate = anchor?.quoteDate;
      const quoteIsCompleted = quoteDate && filterCompletedDailyBars([{ date: quoteDate }], observedAt).length > 0;
      if (quote && quoteIsCompleted && lastRaw.date !== quoteDate) return null;
      if (quoteIsCompleted && lastRaw.date < quoteDate) return null;
      if (quoteDate >= lastRaw.date) {
        // 裁掉后续除权日时，前缀前复权价仍包含该次除权。旧参考收盘价只与同日原价比对。
        const anchorMatches = beforeBoundary
          ? !(anchor.price > 0) || matchesFinalQuote(anchor, lastRaw, tick)
          : quoteMatchesClose(adjusted, anchor, tick);
        if (!anchorMatches) return null;
      }
      const anchorIndex = quoteDate < lastRaw.date ? raw.findIndex(bar => bar.date === quoteDate) : -1;
      if (anchorIndex >= 0 && ((anchor.price > 0 && !matchesFinalQuote(anchor, raw[anchorIndex], tick)) ||
          (equalPrices(raw[anchorIndex], adjusted[anchorIndex], tick / 2) &&
           !quoteMatchesClose(adjusted.slice(0, anchorIndex + 1), anchor, tick)))) return null;
      const anchoredBeforeClose = !quoteIsCompleted && quoteDate > lastRaw.date && anchor.prevClose > 0;
      if (!beforeBoundary && !anchoredBeforeClose && !equalPrices(lastRaw, lastAdjusted, tick / 2)) return null;
      const retainsAdjustment = raw.some((bar, i) => !equalPrices(bar, adjusted[i]));
      if (!retainsAdjustment && raw.some(bar => adjustedDates.has(bar.date))) return null;
      // 迟到的收盘柱可以确认当天参考价，其他日期只继承已经核验过的证据。
      const anchorRef = observedReference ?? (!quote && anchor ? stored : null);
      const anchorAligned = quoteDate >= lastRaw.date || (anchorIndex >= 0 && equalPrices(raw[anchorIndex], adjusted[anchorIndex], tick / 2));
      const confirmedReference = anchorAligned && anchorRef && priorQuoteBar(adjusted, quoteDate)
        ? { ...anchorRef, closePrice: raw.find(bar => bar.date === quoteDate)?.close ?? null }
        : null;
      const recordedReferences = new Map(snapshotBars(previous).filter(bar => bar.referencePrevClose > 0)
        .map(({ date, referencePrevClose, limitUp, limitDown }) => [date, { referencePrevClose, limitUp, limitDown }]));
      const verifiedReferences = [...confirmedByDate.values()];
      if (confirmedReference) verifiedReferences.push(confirmedReference);
      for (const { date, referencePrevClose, limitUp, limitDown } of verifiedReferences) {
        recordedReferences.set(date, { referencePrevClose, limitUp, limitDown });
      }
      const historicalReferences = [];
      const freshBoundaryDates = new Set();
      const boundaryProofs = Object.fromEntries(Object.entries(previousProofs).filter(([date, proof]) =>
        openDate({ date }) && openDate({ date: proof.priorDate }) && date <= raw[0].date));
      let excludedThrough = '';
      const boundaryDates = [];
      for (const [i, bar] of raw.entries()) {
        const ref = recordedReferences.get(bar.date);
        if (ref) raw[i] = { ...bar, ...ref };
        const priorVolumeBar = previousRaw.get(bar.date);
        const volumeSources = volumeStart && (bar.date >= volumeStart || priorVolumeSources.length || priorVolumeBar?.volumeConflict ||
          priorVolumeBar?.volumeQuote || priorVolumeBar?.volumeResolution || volumesDisagree(bar.volume, priorVolumeBar?.volume))
          ? rawVolumeSources : null;
        const volumeEvidence = reconcileDailyVolume(bar, verifiedQuote, priorVolumeBar, volumeSources, tick,
          priorVolumeSources, previous?.sources?.[0], r.id);
        if (volumeEvidence) raw[i] = { ...raw[i], ...volumeEvidence };
        const priorBar = raw[i - 1];
        if (finalizedBarPricesConsistent(raw[i], priorBar, quote, symbol)) continue;
        const canCheckBoundary = !ref && symbol.kind !== 'index' && quote?.quoteDate !== bar.date;
        const rawEvidence = rawCandidates.concat(historicalRaw);
        const adjustedEvidence = adjustedCandidates.concat(historicalAdjusted);
        const savedProof = previousProofs[bar.date];
        const disputedBoundary = [bar, priorBar].some(row => row &&
          (pending.has(priceConflictKey('raw', row.date)) || pending.has(priceConflictKey('qfq', row.date))));
        const reuse = canCheckBoundary && !force && !rotationReplay && !disputedBoundary && hasValidOhlc(bar) && hasValidDailyVolume(bar) &&
          reuseExRightBoundary(savedProof, bar, priorBar, adjusted[i], adjusted[i - 1], rawEvidence,
            adjustedCandidates.filter(candidate => candidate.cutoff === a.cutoff), tick) &&
          sameRetainedTail(raw, i, previousRaw, tick);
        const evidence = canCheckBoundary && !reuse &&
          historicalExRightEvidence(bar, priorBar, rawEvidence, adjustedEvidence, tick);
        const recovered = evidence?.reference;
        if ((reuse || evidence?.boundary) && i < raw.length - 1) {
          // 两路均证实除权断点，单标接口仍保留后段，同时在快照中保留断点前已核验分段供轮动回放零前视使用。
          excludedThrough = bar.date;
          boundaryDates.push(bar.date);
          if (reuse) boundaryProofs[bar.date] = savedProof;
          else if (equalPrices(adjusted[i], evidence.rebase.adjusted, tick / 2) &&
              equalPrices(adjusted[i - 1], evidence.rebase.prior, tick / 2)) {
            freshBoundaryDates.add(bar.date);
            boundaryProofs[bar.date] = { ...priceBasisBreakEvidence(bar.date, [priorBar, bar], [adjusted[i - 1], adjusted[i]]),
              priorDate: priorBar.date, rawVendors: evidence.rawVendors, adjustedVendors: evidence.adjustedVendors };
          }
          continue;
        }
        if (!recovered || !finalizedBarPricesConsistent({ ...raw[i], referencePrevClose: recovered }, priorBar, quote, symbol)) {
          unverifiedBarDate ??= bar.date;
          if (rotationReplay && priorBar && marketBasisBreaks([priorBar, bar], [adjusted[i - 1], adjusted[i]], symbol.kind).has(bar.date)) {
            rotationBoundaries.add(bar.date);
          }
          needsHistoricalEvidence ||= !ref && symbol.kind !== 'index' && quote?.quoteDate !== bar.date;
          return allowRotationPrefix && i > 0 ? retryPrefix(r, a, bar.date) : null;
        }
        raw[i] = { ...raw[i], referencePrevClose: recovered };
        if (bar.date >= retainedRaw[0].date) {
          historicalReferences.push({ date: bar.date, referencePrevClose: recovered, closePrice: bar.close });
        }
      }
      const observedRebase = symbol.kind === 'stock'
        ? [verifiedStockRebaseDate(raw, adjusted, confirmedReference, calendar), boundaryDates.at(-1)].filter(Boolean).sort().at(-1)
        : null;
      // 保留断点前已核验分段与断层日期，供轮动回放零前视按日回溯，不破坏默认单标 raw/adjusted 语义
      const datesInWindow = new Set(raw.map(bar => bar.date));
      const priorBoundaries = previous?.unverifiedBoundaryDates ?? (previous?.historicalExcludedThrough ? [previous.historicalExcludedThrough] : []);
      for (const date of priorBoundaries) {
        if (date >= raw[0].date && date < raw.at(-1).date && !datesInWindow.has(date) &&
            tradingDateState(date, calendar) !== 'closed') boundaryDates.push(date);
      }
      boundaryDates.sort();
      excludedThrough = boundaryDates.at(-1) ?? excludedThrough;
      // 当前窗口可重验其中的断点，滚出窗口的证据继续保留给跨期持仓。
      const knownPriceBasisBreakDate = knownPriceBasisBreak?.date;
      const priorOutsideWindow = knownPriceBasisBreakDate && openDate({ date: knownPriceBasisBreakDate }) &&
        (knownPriceBasisBreakDate <= raw[0].date || knownPriceBasisBreakDate > raw.at(-1).date);
      const breakDate = [...marketBasisBreaks(raw, adjusted, symbol.kind), excludedThrough,
        priorOutsideWindow ? knownPriceBasisBreakDate : null].filter(Boolean).sort().at(-1);
      let lastPriceBasisBreak = null;
      if (breakDate) {
        const evidence = priceBasisBreakEvidence(breakDate, raw, adjusted);
        lastPriceBasisBreak = (priorOutsideWindow && breakDate === knownPriceBasisBreakDate) || evidence.key === knownPriceBasisBreak?.key
          ? knownPriceBasisBreak : evidence;
      }
      const boundarySet = new Set(boundaryDates);
      const segmentedStart = Math.max(0, raw.length - requestedCount);
      const verifiedSegments = [];
      let segRaw = [];
      let segAdj = [];
      for (let i = segmentedStart; i < raw.length; i++) {
        if (boundarySet.has(raw[i].date)) {
          if (segRaw.length) verifiedSegments.push({ raw: segRaw, adjusted: segAdj });
          segRaw = [];
          segAdj = [];
          continue;
        }
        if (i > segmentedStart && boundaryDates.some(date => date > raw[i - 1].date && date < raw[i].date)) {
          if (segRaw.length) verifiedSegments.push({ raw: segRaw, adjusted: segAdj });
          segRaw = [];
          segAdj = [];
        }
        segRaw.push(raw[i]);
        segAdj.push(adjusted[i]);
      }
      if (segRaw.length) verifiedSegments.push({ raw: segRaw, adjusted: segAdj });
      const firstRetained = Math.max(raw.length - requestedCount, raw.findLastIndex(bar => bar.date <= excludedThrough) + 1);
      raw.splice(0, firstRetained);
      adjusted.splice(0, firstRetained);
      // 近窗覆盖起点后移时更新回测版本，避免补回旧日期后重用已失效的绑定凭证。
      const previousStart = previous?.raw[0]?.date;
      const coverageRevision = (previous?.coverageRevision ?? 0) + Number(Boolean(previousStart && raw[0].date > previousStart));
      const next = { raw, adjusted, kind: symbol.kind, checkedDate, checkedAfterClose: time.minutesOfDay >= 905,
        requestedCount, sources: [r.id, a.id], valid: true, retryCoverageAt: observedAt + HISTORY_RETRY_MS,
        ...(symbol.kind === 'stock' && this.sources.some(source => source.id === 'tencent') ? { exRightCheckedAt: observedAt } : {}),
        coverageRevision,
        lastPriceBasisBreak,
        exRightBoundaryProofs: Object.keys(boundaryProofs).length ? boundaryProofs : undefined,
        verifiedSegments: boundaryDates.length ? verifiedSegments : undefined,
        unverifiedBoundaryDates: boundaryDates.length ? [...new Set(boundaryDates)].sort() : undefined,
        historicalExcludedThrough: excludedThrough || (previous?.historicalExcludedThrough && raw[0].date > previous.historicalExcludedThrough
          ? previous.historicalExcludedThrough : undefined) };
      // 除权断点的成交柱被裁掉，但本轮双源确认的断点仍可解除同日价格争议。
      const resolvedPriceConflicts = [];
      const first = verifiedSegments[0]?.raw[0]?.date ?? raw[0].date;
      for (const [key, conflict] of pending) {
        if (conflict.date < first || conflict.date > lastRaw.date) continue;
        if (openDate(conflict) && !freshBoundaryDates.has(conflict.date)) {
          const mode = conflict.mode === 'raw' ? 'raw' : 'adjusted';
          const bar = snapshotBars(next, mode).find(row => row.date === conflict.date);
          const sourceId = mode === 'adjusted' ? a.id : r.id;
          if (!bar || matchingSources(key, bar, mode === 'adjusted' ? a.cutoff : undefined, sourceId) < 2) return null;
        }
        resolvedPriceConflicts.push(conflict);
      }
      const { price, volume, restoredDates, high } = calculateRevisions(previous, next);
      const removedClosedDates = snapshotBars(previous).filter(bar => !openDate(bar)).map(bar => bar.date);
      for (const date of removedClosedDates) price.add(date);
      const removedUnverified = (previous?.raw ?? []).filter(bar => bar.date <= excludedThrough);
      for (const bar of removedUnverified) price.add(bar.date);
      const oldDates = new Set(previous?.raw.map(bar => bar.date));
      const calendarRevisionDates = [...removedClosedDates, ...raw.filter(bar => bar.date >= previous?.raw[0]?.date &&
        bar.date <= previous.raw.at(-1).date && !oldDates.has(bar.date)).map(bar => bar.date)].sort();
      const detectedRebase = [observedRebase, stockHistoryRebaseDate(previous, next, quoteDate),
        symbol.kind === 'stock' && removedUnverified.length ? excludedThrough : null].filter(Boolean).sort().at(-1);
      const stockRebaseDate = detectedRebase > (knownStockRebaseDate ?? '') ? detectedRebase : null;
      const lastStockRebaseDate = stockRebaseDate ?? knownStockRebaseDate;
      if (stockRebaseDate) price.add(stockRebaseDate);
      return { ...next, stockRebaseDate, lastStockRebaseDate,
        resolvedPriceConflicts,
        confirmedReference, correctedReferences: correctedReferences.filter(ref => ref.date >= raw[0].date),
        historicalReferences: historicalReferences.filter(ref => ref.date >= raw[0].date),
        revisionDates: [...price].sort(), restoredHistoryDates: [...restoredDates], highRevisionDates: high, calendarRevisionDates,
        priceRevision: initialRevision + Number(Boolean(price.size || volume.size || (previous && previous.kind !== symbol.kind))) };
    };
    let best = null;
    let bestVolumeGaps = Infinity;
    let bestUnexplainedBreaks = Infinity;
    let bestComplete = false;
    let tencentAttempted = false;
    let sawCorrection = false;
    const corrections = new Map();
    const consider = candidate => {
      if (!candidate) return false;
      const [rawSource, adjustedSource] = candidate.sources;
      const revised = candidate.correctedReferences.length > 0;
      sawCorrection ||= revised;
      if (revised || observedReference?.conflict) {
        const changes = JSON.stringify(candidate.correctedReferences.map(ref => [ref.date, ref.closePrice]));
        const proof = corrections.get(changes) ?? { raw: new Set(), paired: new Set(),
          dates: candidate.correctedReferences.map(ref => ref.date) };
        proof.raw.add(rawSource);
        if (rawSource === adjustedSource) proof.paired.add(rawSource);
        corrections.set(changes, proof);
        if ((revised && proof.raw.size < 2) || (observedReference?.conflict && proof.paired.size < 2)) return false;
      }
      if (requiresFinalProof) {
        // 定稿价格证明独立于成交证明。相同 OHLC 的零成交矛盾由日 K 柱保留为待核验。
        const final = candidate.raw.at(-1);
        if (final.date !== latestCompleted) return false;
        // 手动补采时，独立的短原始窗口也可确认末日收盘，整窗覆盖仍由配对候选承担。
        const supportsFinal = id => {
          const report = finalizedReports.get(id);
          if (!report?.accepted || !equalPrices(report.bar, final, tolerance)) return false;
          if (!force) return true;
          const tail = {
            ...report.bar,
            referencePrevClose: report.bar.referencePrevClose ?? final.referencePrevClose,
            limitUp: report.bar.limitUp ?? final.limitUp,
            limitDown: report.bar.limitDown ?? final.limitDown
          };
          return report.fresh && finalizedBarPricesConsistent(tail, candidate.raw.at(-2), quote, symbol);
        };
        const vendors = new Set([...finalizedReports.keys()].filter(supportsFinal));
        const closingVendor = quoteVendor(quote);
        if (closingVendor && quote.quoteDate === final.date &&
            getShanghaiTime(quote.quoteObservedAt).minutesOfDay >= 900 &&
            [quote.open, quote.high, quote.low, quote.price].every(price => price > 0) &&
            matchesFinalQuote(quote, final, tick) && !volumesDisagree(quote.volume, final.volume) &&
            !finalizedReports.has(closingVendor)) {
          vendors.add(closingVendor);
        }
        // 已核验的同一收盘柱跨日仍保有独立证据，改价时重新取得双源确认。
        if (!force && previous?.valid && previous.proofCalendar === proofCalendar &&
            hasFinalizedProof(previous, final.date) && !pending.has(finalRawKey) &&
            !previous.raw.at(-1).volumeConflict && !final.volumeConflict &&
            !volumesDisagree(previous.raw.at(-1).volume, final.volume) &&
            equalPrices(previous.raw.at(-1), final, tick / 2)) {
          for (const vendor of previous.finalizedVendors) {
            if (!finalizedReports.has(vendor) || supportsFinal(vendor)) vendors.add(vendor);
          }
        }
        if (vendors.size < 2) return false;
        candidate.finalizedDate = final.date;
        candidate.finalizedVendors = [...vendors];
        candidate.proofCalendar = proofCalendar;
      }
      if (rotationReplay) {
        const bars = snapshotBars(candidate);
        const proof = {};
        let allProofFresh = true;
        for (const bar of bars) {
          const matchingSources = new Set();
          let conflicting = false;
          for (const source of rawCandidates) {
            const observed = source.byDate.get(bar.date);
            if (!observed) continue;
            const agreement = rotationBarAgreement(observed, bar, tick);
            if (agreement === true) matchingSources.add(source.id);
            if (agreement === false) conflicting = true;
          }
          if (matchingSources.size < 2 && !conflicting && previous?.rotationProof?.[bar.date] &&
              rotationBarAgreement(previousRaw.get(bar.date), bar, tick) === true) {
            allProofFresh = false;
            for (const vendor of previous.rotationProof[bar.date]) {
              if (!rawCandidates.some(source => source.id === vendor && source.rejected.has(bar.date))) matchingSources.add(vendor);
            }
          }
          if (matchingSources.size >= 2) proof[bar.date] = [...matchingSources].sort();
        }
        candidate.rotationProof = proof;
        const count = Object.keys(proof).length;
        if (!count) return false;
        const bestDates = Object.keys(best?.rotationProof ?? {});
        if (count > bestDates.length || (count === bestDates.length && Object.keys(proof).at(-1) > bestDates.at(-1))) {
          best = candidate;
        }
        return allProofFresh && count === bars.length && candidate.raw.length >= requestedCount &&
          candidate.raw.at(-1).date === latestCompleted;
      }
      const latest = candidate.raw.at(-1).date;
      const bestLatest = best?.raw.at(-1).date;
      const bestRevised = best?.correctedReferences.length > 0;
      const volumeGaps = missingDailyVolumeCount(candidate.raw, volumeStart);
      const unexplainedBreaks = unexplainedExRightBreakCount(candidate.raw, candidate.adjusted, symbol.kind);
      const samePriceCoverage = Boolean(best && candidate.raw.length === best.raw.length &&
        candidate.raw.every((bar, index) => bar.date === best.raw[index].date && equalPrices(bar, best.raw[index], tick / 2)));
      const improvesExRight = Boolean(best) && unexplainedBreaks < bestUnexplainedBreaks &&
        (samePriceCoverage || (candidate.raw.length >= requestedCount && best.raw.length >= requestedCount));
      const preservesExRight = !best || unexplainedBreaks <= bestUnexplainedBreaks;
      const improvesVolume = preservesExRight && volumeGaps < bestVolumeGaps && samePriceCoverage;
      const longerCoverage = candidate.raw.length > (best?.raw.length ?? 0) &&
        (preservesExRight || (best?.raw.length ?? 0) < requestedCount);
      if (!best || latest > bestLatest || (latest === bestLatest &&
          (revised !== bestRevised ? revised : improvesExRight || longerCoverage || improvesVolume))) {
        best = candidate;
        bestVolumeGaps = volumeGaps;
        bestUnexplainedBreaks = unexplainedBreaks;
      }
      bestComplete = bestVolumeGaps === 0 &&
        (!requireSettledRecentVolume || !snapshotBars(best).some(bar => bar.volumeConflict)) &&
        (!sawCorrection || best.correctedReferences.length) && best.raw.length >= requestedCount &&
        (!expectsClose || best.raw.at(-1).date === checkedDate);
      return bestComplete && bestUnexplainedBreaks === 0;
    };
    // 新证据可能确认或撤销旧组合的结论，每次按当前观测重新选窗。
    const evaluatePairs = () => {
      best = null;
      bestVolumeGaps = Infinity;
      bestUnexplainedBreaks = Infinity;
      bestComplete = false;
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
    // 保留拒收窗口暴露的价格断层。缺报和已发现但尚未核验的除权有不同估值语义。
    const withRotationBoundaries = snapshot => {
      if (!rotationReplay || !snapshot) return snapshot;
      const first = snapshotBars(snapshot)[0]?.date;
      const existing = snapshot.unverifiedBoundaryDates ?? [];
      const declaredDates = adjustedCandidates.flatMap(({ bars }) => bars.filter(bar => bar.exRightPreviousDate).map(bar => bar.date));
      const extra = [...rotationBoundaries, ...declaredDates].filter(date => date >= first && !snapshot.rotationProof?.[date]);
      const boundaries = [...new Set([...existing, ...extra])].sort();
      return boundaries.length === existing.length ? snapshot : { ...snapshot, unverifiedBoundaryDates: boundaries };
    };
    const waitForAllSources = needsFinalAnchor && force;
    const coveredModes = new Map();
    for (const source of this.sources) {
      const covered = coveredModes.get(source.id) ?? new Set();
      coveredModes.set(source.id, covered);
      if (covered.has('raw') && (symbol.kind === 'index' || covered.has('qfq'))) continue;
      const received = {};
      const rawRequest = covered.has('raw') ? Promise.resolve([]) : read(source, 'raw', received);
      const qfqRequest = symbol.kind === 'index'
        ? rawRequest
        : covered.has('qfq') ? Promise.resolve([]) : read(source, 'qfq', received);
      const [raw, adjusted] = await Promise.all([rawRequest, qfqRequest]);
      this.#assertConfigEpoch(configEpoch);
      if (source.id === 'tencent') tencentAttempted = true;
      const accepted = observeSource(source.id, received);
      if (raw.length >= requestedCount && accepted.raw.length === raw.length && !accepted.rejected.size) {
        covered.add('raw');
      }
      if (adjusted.length >= requestedCount && accepted.qfq.length === adjusted.length &&
          accepted.adjustedWindowTrustworthy && !accepted.rejected.size) {
        covered.add('qfq');
      }
      const byDate = new Map(accepted.raw.map(bar => [bar.date, bar]));
      // 即使整窗不足，通过校验的单柱仍可核验成交。配对继续要求窗口覆盖。
      if (byDate.size) rawVolumeSources.push({ id: source.id, byDate });
      if (raw.length) rawCandidates.push({ id: source.id, bars: raw, rejected: accepted.rejected, byDate });
      const candidate = adjusted.length && accepted.adjustedWindowTrustworthy
        ? { id: source.id, bars: adjusted, cutoff: received.adjustmentCutoff } : null;
      if (accepted.deferredAdjusted) deferredAdjustedReports.push({ ...accepted.deferredAdjusted, candidate });
      else if (candidate) adjustedCandidates.push(candidate);
      if (!waitForAllSources && deferredAdjustedReports.length) releaseAdjustedReports(finalAdjustedAnchor());
      const exRightExhausted = tencentAttempted || !this.sources.some(item => item.id === 'tencent');
      if (!waitForAllSources && (raw.length || adjusted.length || byDate.size || pending.size) &&
          (evaluatePairs() || (bestComplete && exRightExhausted)) && !recheckSettledVolume) {
        return withRotationBoundaries({ ...best, [HISTORY_CONFIG_EPOCH]: configEpoch });
      }
    }
    if (waitForAllSources || deferredAdjustedReports.length) {
      releaseAdjustedReports(finalAdjustedAnchor(), true);
      if (evaluatePairs() && !recheckSettledVolume) return withRotationBoundaries({ ...best, [HISTORY_CONFIG_EPOCH]: configEpoch });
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
          const adjacent = async mode => {
            if (recovered.has(mode)) return [];
            const bars = await source.bars(context, symbol, { mode, day: checkedDate, through, limit: 2, adjustedDates, force })
              .catch(error => sourceFailed(error, through));
            this.#assertConfigEpoch(configEpoch);
            return bars.at(-1)?.date === through && bars.every(openDate) ? bars : [];
          };
          const [raw, qfq] = await Promise.all([adjacent('raw'), adjacent('qfq')]);
          const accepted = observeSource(source.id, { raw, qfq }, through);
          for (const [mode, candidates] of [['raw', historicalRaw], ['qfq', historicalAdjusted]]) {
            const bars = accepted[mode];
            if (bars.at(-1)?.date === through && bars.length === 2) {
              candidates.push({ id: source.id, bars });
              recovered.add(mode);
            }
          }
        }
      }
      evaluatePairs();
    }
    if (rotationReplay) {
      allowRotationPrefix = true;
      evaluatePairs();
      if (!best && previous) {
        const tick = priceTick(symbol.kind);
        const conflictsWithPrevious = rawCandidates.some(source =>
          [...source.rejected].some(date => previous.rotationProof?.[date]?.includes(source.id)) ||
          [...source.byDate.values()].some(bar => {
            const prior = previousRaw.get(bar.date);
            return prior && rotationBarAgreement(bar, prior, tick) === false;
          }));
        if (conflictsWithPrevious) check.invalidateRotation = true;
        else if (!verificationError && !sawCorrection && this.store.readRotationHistory(marketKey, this.sourceDomain)) {
          return withRotationBoundaries(previous);
        }
      }
    }
    const blockedArchiveDate = [...historicalVerification.keys()].sort().at(-1);
    const archiveVerificationError = verificationError ?? historicalVerification.get(blockedArchiveDate);
    const markRecentRetry = (error, date) => {
      error[OUTSIDE_RECENT_WINDOW] = { date, observations, cachedRowsAgree, verificationError: archiveVerificationError };
      return error;
    };
    const isolateArchive = (error, affectedDate, nearStart) => {
      const date = blockedArchiveDate > affectedDate ? blockedArchiveDate : affectedDate;
      if (!allowsRecentRetry || !(date < nearStart)) return false;
      markRecentRetry(error, date);
      return true;
    };
    const isolateRawWindowArchive = (error, date) => rawCandidates.some(({ bars }) =>
      isolateArchive(error, date, bars.at(-fallbackLimit - 1)?.date));
    const dates = [...observedDates].sort();
    const savedBars = snapshotBars(previous);
    const start = dates[0] ?? savedBars[recent ? Math.max(0, savedBars.length - requestedCount) : 0]?.date;
    const unresolvedPriceDate = [...pending].filter(([key, { date }]) =>
      date >= start && date <= latestCompleted && openDate({ date }) &&
      ![...(prices.get(key)?.entries() ?? [])].some(([vendor, { bar, fresh, cutoff }]) => fresh && matchingSources(key, bar, cutoff, vendor) >= 2))
      .map(([, conflict]) => conflict.date).sort().at(-1);
    const pendingCorrection = [...corrections.values()].filter(proof => proof.raw.size < 2)
      .flatMap(proof => proof.dates).sort().at(-1);
    const incomplete = best && best.raw.length < requestedCount;
    const nearVolumeConflict = requireSettledRecentVolume && snapshotBars(best).some(bar => bar.volumeConflict);
    if (force && ((contradictsPrevious && (!best || incomplete)) || nearVolumeConflict)) {
      check.invalidate = true;
    }
    if (nearVolumeConflict) {
      throw new AppError('近窗日 K 存在未核验的成交状态，已暂停依赖该标的行情的功能', { code: 'data_unavailable', status: 502 });
    }
    if (force && hasRecentFallback && (incomplete || !best) && !observedReference?.conflict) {
      const savedGap = previous?.archiveUnavailableThrough;
      const candidateStart = snapshotBars(best)[0]?.date;
      const archiveDate = [unresolvedPriceDate, pendingCorrection, unverifiedBarDate, blockedArchiveDate,
        savedGap < (candidateStart ?? start) ? savedGap : null].filter(Boolean).sort().at(-1);
      if (archiveDate) {
        const error = archiveVerificationError ?? new AppError(`${archiveDate} 日 K 仍待核验，无法完成长窗重建`,
          { code: 'data_unavailable', status: 502 });
        if (isolateArchive(error, archiveDate, dates.at(-fallbackLimit))) throw error;
        if (incomplete) throw error;
      }
    }
    if (!best && unresolvedPriceDate) {
      const date = unresolvedPriceDate;
      const affectedDate = unverifiedBarDate > date ? `，${unverifiedBarDate} 日 K 仍待核验` : '';
      const error = new AppError(`${date} 日 K 行情源价格冲突，等待两家独立行情源确认${affectedDate}`, { code: 'data_unavailable', status: 502 });
      if (!sawSourceRows) error[NO_SOURCE_ROWS] = true;
      const excludedDate = unverifiedBarDate > date ? unverifiedBarDate : date;
      if (isolateArchive(error, excludedDate, dates.at(-fallbackLimit))) throw error;
      throw archiveVerificationError ?? error;
    }
    if (!best && observedReference?.conflict) {
      throw archiveVerificationError ?? new AppError('当日参考前收与已核验记录冲突，等待两家独立行情源确认', { code: 'data_unavailable', status: 502 });
    }
    if (!best && pendingCorrection) {
      const date = unverifiedBarDate > pendingCorrection ? unverifiedBarDate : pendingCorrection;
      const error = new AppError(`${pendingCorrection} 历史收盘价更正尚未获得两家独立行情源确认`, { code: 'data_unavailable', status: 502 });
      if (isolateRawWindowArchive(error, date)) throw error;
      throw archiveVerificationError ?? error;
    }
    if (!best && requiresFinalProof && sawAlignedPair && !unverifiedBarDate) {
      const error = new AppError(`${latestCompleted} 定稿日 K 尚未获得两家独立行情源确认`, { code: 'data_unavailable', status: 502 });
      if (!force && allowsRecentRetry && verificationError) throw markRecentRetry(error);
      throw archiveVerificationError ?? error;
    }
    if (!best) {
      const error = unverifiedBarDate
        ? new AppError(`${unverifiedBarDate} 日 K 无法核验成交量或参考前收，已暂停依赖该标的行情的功能`, { code: 'data_unavailable', status: 502 })
        : unavailable();
      if (!sawSourceRows) error[NO_SOURCE_ROWS] = true;
      if (sawSourceRows && cachedRowsAgree && !sawOlderRows && !unverifiedBarDate) error[ONLY_CACHED_ROWS] = true;
      if (allowsRecentRetry) {
        if (unverifiedBarDate && isolateRawWindowArchive(error, unverifiedBarDate)) {
          throw error;
        } else if (!force && !unverifiedBarDate && (verificationError || missingArchiveCoverage || !sawAlignedPair)) {
          throw markRecentRetry(error);
        }
      }
      if ((error[NO_SOURCE_ROWS] || error[ONLY_CACHED_ROWS]) && archiveVerificationError) {
        throw Object.assign(new AppError(archiveVerificationError.message, { code: MARKET_VERIFICATION_REQUIRED, status: archiveVerificationError.status }),
          { verificationUrl: archiveVerificationError.verificationUrl,
            [NO_SOURCE_ROWS]: error[NO_SOURCE_ROWS], [ONLY_CACHED_ROWS]: error[ONLY_CACHED_ROWS] });
      }
      throw archiveVerificationError ?? error;
    }
    best[HISTORY_CONFIG_EPOCH] = configEpoch;
    if (!rotationReplay && best.raw.length < requestedCount) {
      if (!force && archiveVerificationError) {
        return { ...best, archiveLimited: true, archiveRequestedCount: requestedCount, archiveVerificationRequired: true,
          [ARCHIVE_VERIFICATION]: { observations, verificationError: archiveVerificationError } };
      }
      // 有近窗可用的长窗请求和手动重建都记下实际覆盖，供后续复核判断。
      if (hasRecentFallback) return { ...best, archiveRequestedCount: requestedCount };
    }
    return withRotationBoundaries(best);
  }

  /** 提交日线并将落库的行情版本同步到快照。 */
  publish(symbol, snapshot) {
    if (HISTORY_CONFIG_EPOCH in snapshot) this.#assertConfigEpoch(snapshot[HISTORY_CONFIG_EPOCH]);
    const result = this.store.publishMarketHistory(symbol, snapshot, { sourceDomain: this.sourceDomain });
    snapshot.priceRevision = result.priceRevision;
    return result;
  }
}

/** 双源证明只随已经核验的最后一根收盘柱有效。 */
export function hasFinalizedProof(snapshot, date) {
  return Boolean(date) && snapshot?.raw?.at(-1)?.date === date && snapshot.finalizedDate === date &&
    Array.isArray(snapshot.finalizedVendors) &&
    new Set(snapshot.finalizedVendors.filter(vendor => typeof vendor === 'string' && vendor)).size >= 2;
}

export function historyCalendarKey(holidays) {
  return JSON.stringify([...new Set(holidays)].sort());
}

function quoteVendor(quote) {
  const vendor = quote?.upstreamVendor || quote?.source?.replace(/^gateway-|-(sandbox|batch)$/g, '');
  return ['tencent', 'sina', 'eastmoney'].includes(vendor) ? vendor : null;
}

/** 同一日期缺量不构成新证据；成交性质、除权或限价变化都要重新核验。 */
function confirmsCachedBar(bar, cached, tolerance) {
  if (!cached || !hasValidOhlc(bar) || !hasValidDailyVolume(bar) || !equalPrices(bar, cached, tolerance)) return false;
  if (bar.volume != null && dailyTradeState(bar) !== dailyTradeState(cached)) return false;
  return ['exRightPreviousDate', 'referencePrevClose', 'limitUp', 'limitDown']
    .every(key => bar[key] == null || bar[key] === cached[key]);
}

/** 盘口通过时间和价格核验后，可以检查收盘成交事实。 */
function verifiedHistoryQuote(quote, symbol, now, holidays) {
  return (symbol.kind === 'index' || quote?.prevClose > 0) &&
    isMarketQuoteCurrent(quote, now, holidays) && quotePricesConsistent(quote, symbol) ? quote : null;
}

/** 只有非待成交的盘口才可作为价格口径的锚点。 */
function eligibleReferenceQuote(verifiedQuote) {
  return isQuoteTradePending(verifiedQuote) ? null : verifiedQuote;
}

function knownAdjustedDates(previous, kind) {
  if (!previous || (previous.kind && previous.kind !== kind)) return new Set();
  const rawByDate = new Map(snapshotBars(previous).map(bar => [bar.date, bar]));
  return new Set(snapshotBars(previous, 'adjusted').filter(bar => {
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

/** 同日、同价格口径的收盘盘口提供成交证据，零成交也保留供应商身份。 */
function closingVolumeEvidence(bar, quote, tick) {
  if (quote?.quoteDate !== bar.date ||
      !Number.isFinite(quote.volume) || getShanghaiTime(quote.quoteObservedAt).minutesOfDay < 900 ||
      !matchesFinalQuote(quote, bar, tick)) return null;
  const vendor = quoteVendor(quote) ?? '';
  return { volume: quote.volume, vendor };
}

function volumesDisagree(a, b) {
  return a != null && b != null && (a === 0) !== (b === 0);
}

function sameVolumeEvidence(a, b) {
  return a && b && !volumesDisagree(a.volume, b.volume) && a.vendor === b.vendor;
}

/** 价格口径不变时保留成交结论。长窗只补充反证，近窗来源负责确认。 */
function reconcileDailyVolume(bar, quote, prior, sources, tick, priorSources, previousVendor, rawVendor) {
  const observed = closingVolumeEvidence(bar, quote, tick);
  const retained = volumeAtSamePrice(bar, prior, tick);
  const samePriorBar = prior && equalPrices(bar, prior, tick / 2);
  const volumeQuote = observed ?? (samePriorBar ? prior.volumeQuote : null);
  const reports = rawVolumeReports(bar, sources ?? [], tick);
  const priorReports = sources ? rawVolumeReports(bar, priorSources, tick) : new Map();
  const settled = retained != null && !prior.volumeConflict ? prior.volumeResolution : null;
  const newQuoteOpposition = observed && volumesDisagree(retained, observed.volume) && !sameVolumeEvidence(prior?.volumeQuote, observed);
  const allReports = [...reports, ...priorReports];
  const newRawOpposition = settled && allReports.some(([vendor, volumes]) =>
    volumes.some(volume => volumesDisagree(volume, retained)) && !settled.dissentingRawVendors.includes(vendor));
  if (settled && !newQuoteOpposition && !newRawOpposition) {
    const amount = confirmedVolumeAmount(reports, observed, retained);
    return { volume: amount ?? retained, volumeQuote,
      volumeResolution: amount == null ? settled : refreshVolumeResolution(settled, reports, retained) };
  }

  const rawVolumes = allReports.flatMap(([, volumes]) => volumes);
  const reportedVolumes = volumeQuote ? rawVolumes.concat(volumeQuote.volume) : rawVolumes;
  const disagreement = (sources && reportedVolumes.some(volume => volume === 0) && reportedVolumes.some(volume => volume > 0)) ||
    (sources && rawVolumes.some(volume => volumesDisagree(retained, volume))) ||
    (sources && volumeQuote && volumesDisagree(retained, volumeQuote.volume)) || newRawOpposition || newQuoteOpposition;
  if (prior?.volumeConflict || disagreement) {
    const resolution = confirmVolume(reports, volumeQuote, allReports);
    return { volume: resolution?.volume ?? null, volumeConflict: !resolution, volumeQuote,
      volumeResolution: resolution?.evidence ?? null };
  }
  // 量值来源独立于价格窗口。尤其科创板的腾讯量为股，其他原价源为手。
  const retainedVendor = prior?.volumeVendor ??
    (prior?.volumeQuote && prior.volumeQuote.vendor !== previousVendor ? '' : previousVendor);
  if (samePriorBar && prior.volumeQuote) {
    return { volume: bar.volume ?? retained, volumeQuote, volumeVendor: bar.volume != null ? rawVendor : retainedVendor ?? '' };
  }
  if (bar.volume != null) return null;
  if (observed?.volume > 0) return { volume: observed.volume, volumeVendor: observed.vendor };
  if (retained != null) return { volume: retained, volumeVendor: retainedVendor ?? '' };
  const first = reports.entries().next().value;
  return first ? { volume: first[1][0], volumeVendor: first[0] } : null;
}

/** 按供应商归并同价原始日 K，同一供应商的不同通道只提供一个独立身份。 */
function rawVolumeReports(bar, sources, tick) {
  const reports = new Map();
  for (const source of sources) {
    const volume = volumeAtSamePrice(bar, source.byDate.get(bar.date), tick);
    if (volume == null) continue;
    const volumes = reports.get(source.id) ?? [];
    if (!volumes.includes(volume)) volumes.push(volume);
    reports.set(source.id, volumes);
  }
  return reports;
}

/** 仅在一侧有两家独立证据时定性，保存支持方及已知反向原始报告。 */
function confirmVolume(reports, quote, allReports) {
  const raw = [...reports].filter(([, volumes]) => volumes.every(volume => !volumesDisagree(volumes[0], volume)));
  const confirmed = [false, true].map(traded => {
    const matching = raw.filter(([, [volume]]) => (volume > 0) === traded);
    if (!matching.length) return null;
    const vendors = new Set(matching.map(([vendor]) => vendor));
    if (quote?.vendor && (quote.volume > 0) === traded) vendors.add(quote.vendor);
    return vendors.size >= 2 ? { volume: matching[0][1][0], vendors: [...vendors].sort() } : null;
  }).filter(Boolean);
  if (confirmed.length !== 1) return null;
  const { volume, vendors } = confirmed[0];
  const dissentingRawVendors = [...new Set(allReports.filter(([, values]) => values.some(value => volumesDisagree(value, volume)))
    .map(([vendor]) => vendor))].sort();
  return { volume, evidence: { vendors, dissentingRawVendors } };
}

/** 已核验的成交状态保持有效。两家当前同口径来源确认的精确数量可单独修订。 */
function confirmedVolumeAmount(reports, quote, retained) {
  const counts = new Map();
  for (const [vendor, [volume, ...otherAmounts]] of reports) {
    if (otherAmounts.length || volumesDisagree(volume, retained)) continue;
    const vendors = counts.get(volume) ?? new Set();
    vendors.add(vendor);
    counts.set(volume, vendors);
  }
  if (quote?.vendor) counts.get(quote.volume)?.add(quote.vendor);
  const amounts = [...counts].filter(([, vendors]) => vendors.size >= 2);
  return amounts.length === 1 ? amounts[0][0] : null;
}

/** 供应商已用一致报告修正旧反向状态后，后续反向报告会重新触发核验。 */
function refreshVolumeResolution(settled, reports, retained) {
  return { ...settled, dissentingRawVendors: settled.dissentingRawVendors.filter(vendor => {
    const volumes = reports.get(vendor);
    return !volumes || volumes.some(volume => volumesDisagree(volume, retained));
  }) };
}

function volumeAtSamePrice(bar, observed, tick) {
  return observed?.volume != null && equalPrices(bar, observed, tick / 2) &&
    hasValidDailyVolume({ ...bar, volume: observed.volume }) ? observed.volume : null;
}

function missingDailyVolumeCount(bars, from) {
  return from ? bars.filter(bar => bar.volumeConflict || (bar.date >= from && bar.volume == null)).length : 0;
}

/** 价格矛盾或已知成交状态相反可否决旧证据，缺量只表示该来源无法确认。 */
function rotationBarAgreement(observed, bar, tick) {
  if (!observed) return null;
  if (!equalPrices(observed, bar, tick / 2)) return false;
  const observedState = dailyTradeState(observed), candidateState = dailyTradeState(bar);
  return observedState === 'unknown' || candidateState === 'unknown' ? null : observedState === candidateState;
}

/** 从已核验日线快照提取供轮动回放使用的严格无未来依赖分段证据。 */
export function extractSegmentedHistory(snapshot, { listedDate = null, requireDailyProof = false } = {}) {
  if (!snapshot?.valid || !Array.isArray(snapshot.raw) || !snapshot.raw.length ||
      (requireDailyProof && snapshot.tradeProofVersion !== ROTATION_TRADE_PROOF_VERSION)) {
    return {
      ok: false,
      verifiedSegments: [],
      unverifiedBoundaryDates: [],
      listedDate: listedDate ?? null,
      verifiedSuspendedDates: []
    };
  }
  const storedSegments = Array.isArray(snapshot.verifiedSegments) && snapshot.verifiedSegments.length
    ? snapshot.verifiedSegments
    : [{ raw: snapshot.raw, adjusted: snapshot.adjusted ?? snapshot.raw }];
  const unverifiedBoundaryDates = Array.isArray(snapshot.unverifiedBoundaryDates)
    ? [...new Set(snapshot.unverifiedBoundaryDates)].sort()
    : (snapshot.historicalExcludedThrough ? [snapshot.historicalExcludedThrough] : []);
  const suspended = new Set();
  const boundaries = new Set(unverifiedBoundaryDates);
  const verifiedSegments = storedSegments.map(segment => {
    const raw = [];
    const adjusted = [];
    const adjustedByDate = new Map(segment.adjusted.map(bar => [bar.date, bar]));
    for (const bar of segment.raw) {
      if (boundaries.has(bar.date) ||
          (requireDailyProof && new Set(snapshot.rotationProof?.[bar.date]).size < 2)) continue;
      if (bar.volume === 0) suspended.add(bar.date);
      else {
        raw.push(bar);
        adjusted.push(adjustedByDate.get(bar.date) ?? bar);
      }
    }
    return { raw, adjusted };
  }).filter(segment => segment.raw.length);
  return {
    ok: verifiedSegments.length > 0 || suspended.size > 0,
    verifiedSegments,
    unverifiedBoundaryDates,
    listedDate: listedDate ?? null,
    verifiedSuspendedDates: [...suspended].sort(),
    historyVersion: requireDailyProof ? '' : marketHistoryVersion(snapshot),
    rotationVersion: snapshot.rotationVersion
  };
}

/** 回测绑定校验成交输入版本，也识别历史窗口追加和失效。 */
export function marketHistoryVersion(snapshot, requiredThrough = '') {
  if (!snapshot?.valid || !snapshot.raw?.length || (requiredThrough && snapshot.raw.at(-1).date !== requiredThrough)) return null;
  if (!hasFinalizedProof(snapshot, snapshot.raw.at(-1).date)) return null;
  return historyWindowVersion(snapshot.kind, snapshot.priceRevision, snapshot.raw[0].date, snapshot.raw.at(-1).date, snapshot.coverageRevision);
}

/** 共享给完整快照和 SQLite 轻量投影，补齐历史也会改变回测输入。 */
export function historyWindowVersion(kind, revision, start, end, coverageRevision = 0) {
  return JSON.stringify([kind, revision, start, end, coverageRevision ?? 0]);
}

/** 绑定校验覆盖本次回测实际使用的标的、基准与休市设置。 */
export function backtestInputVersion(symbolVersion, benchmarkVersion, holidays) {
  if (!symbolVersion) return null;
  return JSON.stringify([symbolVersion, benchmarkVersion, [...new Set(holidays)].sort()]);
}
