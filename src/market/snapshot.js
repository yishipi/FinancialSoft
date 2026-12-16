import { isMarketQuoteCurrent } from '../tradingClock.js';

/** 只保留复验实际行情输入所需的价格和时间凭证。 */
export function quoteDependency(quote) {
  return quote ? {
    price: quote.price, quoteDate: quote.quoteDate, quoteObservedAt: quote.quoteObservedAt, quoteUnverified: Boolean(quote.quoteUnverified)
  } : null;
}

/** 保存实际参与共振、成交额及广度计算的各自报价时间。 */
export function marketDecisionDependencies({ indices = [], breadth, totalAmount }) {
  const resonance = indices.filter(index => !index.quoteUnverified && index.pctChange != null);
  const quotes = new Set(resonance.length > 1 ? resonance : []);
  const sh = indices.find(index => index.code === '000001');
  const sz = indices.find(index => index.code === '399001');
  if (sh?.price > 0 && !sh.quoteUnverified && Number.isFinite(sh.quoteObservedAt)) quotes.add(sh);
  if (totalAmount > 0) {
    quotes.add(sh);
    quotes.add(sz);
  }
  if (breadth?.coverage?.sh && breadth.coverage.sz && breadth.upRatio != null) {
    quotes.add(sh?.breadthQuote);
    quotes.add(sz?.breadthQuote);
  }
  return [...quotes].map(quoteDependency);
}

/** 旧大盘快照仍保留原始行情，可补全它的基准报价凭证。 */
export function marketSnapshotDependencies(payload) {
  return payload.signal.levels?.quoteDependencies ?? marketDecisionDependencies(payload);
}

/** 所有参与本次决策的行情输入必须在消费时仍有效。 */
export function quoteDependenciesCurrent(dependencies, now, holidays) {
  return dependencies.every(quote => !quote?.quoteUnverified && isMarketQuoteCurrent(quote, now, holidays));
}

/** 单市场广度必须包含完整、非空的涨跌平家数。 */
export function hasBreadthCounts(quote) {
  return Boolean(quote && [quote.upCount, quote.downCount, quote.flatCount].every(n => Number.isInteger(n) && n >= 0) &&
    quote.upCount + quote.downCount + quote.flatCount > 0);
}

/** 指数成交额与广度分别按各自报价的观测时间核验。 */
export function marketCoverage(indices, now, holidays) {
  const sh = indices.find(index => index.code === '000001');
  const sz = indices.find(index => index.code === '399001');
  const current = quote => !quote?.quoteUnverified && isMarketQuoteCurrent(quote, now, holidays);
  const availableBreadth = index => {
    const quote = index?.breadthQuote;
    return current(quote) && hasBreadthCounts(quote) ? quote : null;
  };
  const shBreadth = availableBreadth(sh), szBreadth = availableBreadth(sz);
  const breadth = { coverage: { sh: Boolean(shBreadth), sz: Boolean(szBreadth) },
    upCount: null, downCount: null, flatCount: null, totalCount: null, upRatio: null };
  if (shBreadth && szBreadth) {
    breadth.upCount = shBreadth.upCount + szBreadth.upCount;
    breadth.downCount = shBreadth.downCount + szBreadth.downCount;
    breadth.flatCount = shBreadth.flatCount + szBreadth.flatCount;
    const changed = breadth.upCount + breadth.downCount;
    breadth.totalCount = changed + breadth.flatCount;
    breadth.upRatio = changed ? +(100 * breadth.upCount / changed).toFixed(2) : null;
  }
  const totalAmount = current(sh) && current(sz) && sh.amount > 0 && sz.amount > 0 ? sh.amount + sz.amount : 0;
  return { breadth, totalAmount };
}

/** 看板每次读取均按当前时间撤下已过期的指数及汇总数据。 */
export function currentMarketSnapshot(snapshot, now, holidays) {
  if (!snapshot) return null;
  const stored = snapshot.payload;
  const observed = stored.indices ?? [];
  const indices = observed.filter(index => !index.quoteUnverified && isMarketQuoteCurrent(index, now, holidays));
  const coverage = marketCoverage(observed, now, holidays);
  if (!(coverage.breadth.coverage.sh && coverage.breadth.coverage.sz) && stored.breadth?.estimated === true && indices.length) {
    coverage.breadth = { ...coverage.breadth, ...stored.breadth, coverage: { sh: false, sz: false } };
  }
  return { ...snapshot, payload: { ...stored, ...coverage, indices } };
}
