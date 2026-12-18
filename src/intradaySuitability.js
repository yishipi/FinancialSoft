import { isTradableSymbol } from './input.js';
import { amplitudeWindow } from './intradayT0.js';
import { marketHistoryVersion } from './market/history.js';
import { rawDailyLots } from './market/intradaySources.js';
import { orderQuantityRules } from './market/exchangeRules.js';
import { elapsedTradingMinutes, getShanghaiTime, isMarketQuoteCurrent } from './tradingClock.js';
import { halfSaleShares, resolveTradingCosts, stampDutyRateFor, tradeFee } from './tradingCosts.js';

const ALGO_VERSION = 1;
const EPS = 1e-9;
const curves = {
  stock: [[0,0],[1.5,20],[2.5,60],[4.5,100],[6,100],[8,80],[12,65]],
  etf: [[0,0],[0.8,20],[1.5,65],[3,100],[4,100],[5,80],[8,65]],
  liq: [[0,0],[0.5,25],[2,65],[10,90],[30,100]],
  cost: [[0,0],[3.5,20],[5.5,55],[10,85],[15,100]],
  tr: [[0,15],[0.8,15],[2.5,65],[6,100],[12,100],[20,65],[25,35],[40,20]]
};

function interpolate(x, points) {
  for (let i = 1; i < points.length; i++) {
    const [right, high] = points[i];
    if (x > right) continue;
    const [left, low] = points[i - 1];
    return low + (high - low) * (x - left) / (right - left);
  }
  return points.at(-1)[1];
}

/** 只统计连续原价窗口。成交量来源不明确时保留振幅，禁止外推交易额。 */
export function computeT0HistoricalStats({ symbol, history, holidays }) {
  const amp = amplitudeWindow(history, symbol.kind, holidays);
  if (amp.avgAmpPct == null) return { ready: false, unavailableReason: '连续有效日 K 不足 5 日' };
  const dates = new Set(amp.windowDates);
  const vendor = history.sources?.[0];
  const star = symbol.kind === 'stock' && symbol.code.startsWith('688');
  let amount = 0, liquidityValidDays = 0;
  for (const bar of history.raw) {
    if (!dates.has(bar.date) || bar.volumeConflict) continue;
    if (star && (!vendor || bar.volumeResolution || (bar.volumeQuote && bar.volumeQuote.vendor !== vendor))) continue;
    const lots = rawDailyLots(symbol, vendor, bar.volume);
    if (!Number.isFinite(lots) || lots <= 0) continue;
    amount += lots * 100 * (bar.open + bar.high + bar.low + bar.close) / 4;
    liquidityValidDays++;
  }
  return { ready: true, asOfTradeDate: amp.asOfTradeDate, lastRawClose: history.raw.at(-1).close, amp,
    avgAmount10dYuan: liquidityValidDays >= 5 ? amount / liquidityValidDays : null, liquidityValidDays };
}

/** 按合法数量试算交易摩擦，不把当日锁仓状态计入长期适配度。 */
function sampleSize(item, symbol, price) {
  const { minimum, step } = orderQuantityRules(symbol);
  const shares = item.holdingShares;
  if (item.positionStatus !== 'holding' || !Number.isInteger(shares) || shares <= 0)
    return { sampleShares: Math.max(minimum, Math.round(20000 / price / step) * step), sampleBasis: 'default_notional' };
  const half = halfSaleShares(shares, false, symbol);
  if (half >= minimum) return { sampleShares: half, sampleBasis: 'half_holding' };
  if (shares >= minimum) return { sampleShares: Math.floor(shares / step) * step, sampleBasis: 'full_holding' };
  return { sampleShares: minimum, sampleBasis: 'min_lot_fallback' };
}

function roundTrip(gross, kind, settings) {
  const { commissionRate: c, minCommission: m, slippageRate: s } = resolveTradingCosts({}, settings);
  const tax = stampDutyRateFor(kind);
  const buy = gross * (1 + s), sell = gross * (1 - s);
  const cost = (buy + tradeFee(buy, c, 0, m) - (sell - tradeFee(sell, c, tax, m))) / gross * 100;
  return { effectiveRoundTripCostPct: cost, zeroCost: cost <= EPS,
    minCommissionImpact: cost > EPS && cost > (2 * (c + s) + tax) * 115 };
}

/** 实时因子每次重新核验。输出只供查看，不参与波段、做 T 门禁或通知。 */
export function evaluateT0Suitability({ symbol, watchItem: item, historicalStats: stats, signal, settings,
  marketPaused, targetPaused, now, holidays }) {
  const unavailable = unavailableReason => ({ grade: 'unavailable', score: null, unavailableReason });
  if (!item?.enabled) return unavailable('标的已停用');
  if (!isTradableSymbol(item)) return unavailable('ST 或受限标的不评估做 T');
  if (item.positionStatus === 'holding' && (item.valuationBasisPending || item.pendingValuationRebaseDate))
    return unavailable('持仓除权口径待确认，请先核对持仓');
  if (!stats?.ready) return unavailable(stats?.unavailableReason ?? '日线双源定稿缺失或存在价格争议');

  const levels = signal?.levels;
  const liveQuoteValid = !marketPaused && !targetPaused && signal?.quoteCurrent === true && !levels?.dataPausedReason &&
    levels?.watchId === item.id && levels.decisionRevision === item.decisionRevision && Number.isFinite(levels.quoteObservedAt) &&
    isMarketQuoteCurrent({ ...levels, price: signal.price }, now, holidays);
  const refPrice = liveQuoteValid ? signal.price : stats.lastRawClose;
  const { sampleShares, sampleBasis } = sampleSize(item, symbol, refPrice);
  const gross = sampleShares * refPrice;
  const fees = roundTrip(gross, symbol.kind, settings);
  const { amp, avgAmount10dYuan, liquidityValidDays } = stats;
  const avg = amp.avgAmpPct;
  const ratio = fees.zeroCost ? null : avg / fees.effectiveRoundTripCostPct;
  const etf = symbol.kind === 'etf';
  const rawTr = levels?.reviewEvidence?.turnoverRate ?? signal?.metrics?.turnoverRate;
  let turnoverRatePct = null;
  if (!etf && liveQuoteValid && Number.isFinite(rawTr) && rawTr > 0) {
    const elapsed = elapsedTradingMinutes(getShanghaiTime(levels.quoteObservedAt).minutesOfDay);
    if (elapsed >= 30) turnoverRatePct = +(rawTr * 240 / elapsed).toFixed(2);
  }

  const weights = etf ? { amp: 45, liq: 35, cost: 20, tr: 0 } : { amp: 40, liq: 25, cost: 25, tr: 10 };
  const factors = {
    amp: interpolate(avg, etf ? curves.etf : curves.stock),
    liq: avgAmount10dYuan == null ? null : interpolate(avgAmount10dYuan / 1e8, curves.liq),
    cost: fees.zeroCost ? 100 : interpolate(ratio, curves.cost),
    tr: turnoverRatePct == null ? null : interpolate(turnoverRatePct, curves.tr)
  };
  const missingFactors = [];
  if (factors.liq == null) missingFactors.push('liquidity');
  if (!etf && factors.tr == null) missingFactors.push('turnoverRate');
  const available = Object.keys(weights).filter(k => factors[k] != null);
  const points = available.reduce((sum,k) => sum + weights[k] * factors[k], 0);
  let score = Math.round(points / available.reduce((sum,k) => sum + weights[k], 0) + EPS);
  if (avg + EPS < (etf ? 1 : 1.8) || (ratio != null && ratio + EPS < 4)) score = Math.min(score, 44);
  if (avgAmount10dYuan == null) score = Math.min(score, 69);
  else if (avgAmount10dYuan < 5e7) score = Math.min(score, 59);
  return { grade: score >= 70 ? 'suitable' : score >= 45 ? 'cautious' : 'unsuitable', score, factors,
    missingFactors, asOfTradeDate: amp.asOfTradeDate, sampleDays: amp.sampleDays, avgAmp10dPct: avg,
    avgAmount10dYuan, liquidityValidDays, turnoverRatePct, liveQuoteValid, refPrice,
    priceBasis: liveQuoteValid ? 'live_quote' : 'historical_close', sampleShares, sampleBasis,
    sampleNotionalYuan: +gross.toFixed(2), lotWarning: sampleBasis === 'min_lot_fallback',
    ...fees, ampToCostRatio: ratio };
}

/** 每个标的只保留一个已核验窗口的历史统计。版本包含起始日，补齐历史即重算。 */
export class T0SuitabilityHistoryCache {
  #entries = new Map();

  get(store, symbol, now, holidays) {
    const code = symbol.tencentCode;
    const proof = store.currentHistoryProof(code, now, holidays);
    if (!proof || proof.kind !== symbol.kind) {
      this.#entries.delete(code);
      return null;
    }
    const key = JSON.stringify([proof.sourceDomain, proof.version, proof.proofCalendar, ALGO_VERSION]);
    const cached = this.#entries.get(code);
    if (cached?.key === key) return cached.stats;
    const history = store.readMarketHistory(code);
    if (marketHistoryVersion(history, proof.requiredDate) !== proof.version) return null;
    const stats = computeT0HistoricalStats({ symbol, history, holidays });
    this.#entries.set(code, { key, stats });
    return stats;
  }
}
