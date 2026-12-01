import { isBarDate } from './input.js';
import { canSellOnPurchaseDay } from './market/exchangeRules.js';
import { getShanghaiTime } from './tradingClock.js';

export const REENTRY_WINDOW_DAYS = 25;
export const REENTRY_DIP_DISCOUNT = 0.032;
export const STOP_LOSS_COOLDOWN_DAYS = 5;

/** 已顺延的退出委托只升级。止损退出优先，并触发回测冷却。 */
export function upgradeExitOrder(pending, next) {
  if (!pending) return next;
  if (next?.isStopLoss && !pending.isStopLoss) return next;
  return pending.side === 'sell_half' && next?.side === 'sell' ? next : pending;
}

export function toShanghaiDateStr(iso) {
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) ? getShanghaiTime(timestamp).dateStr : '';
}

/** 重新确认价格口径只重启风控窗口，实际建仓时间仍用于 T+1。 */
export function positionBasisTimestamp(item) {
  if (item?.positionStatus === 'holding') return item.positionBasisAt ?? item.positionOpenedAt;
  return item?.positionStatus === 'sold_watch' ? item.lastSellAt : null;
}

/** 以行情交易日计算可卖份额。已有底仓与当日买入的份额单独处理。 */
export function holdingSaleAvailability(item, date) {
  if (item.positionStatus !== 'holding') return { blocked: false, limited: false, shares: null };
  const total = item.holdingShares ?? null;
  if (total === 0) return { blocked: true, limited: false, shares: 0 };
  if (!isBarDate(date) || canSellOnPurchaseDay(item, date)) return { blocked: false, limited: false, shares: total };
  if (toShanghaiDateStr(item.positionOpenedAt) === date) return { blocked: true, limited: false, shares: 0 };
  if (item.lockedSharesDate !== date || item.lockedShares === 0) return { blocked: false, limited: false, shares: total };
  const shares = total == null || item.lockedShares == null ? 0 : Math.max(0, total - item.lockedShares);
  return { blocked: shares === 0, limited: shares > 0, shares };
}

/** 从下一交易日起才把全天最高价纳入持仓峰值。 */
export function computeHoldingPeakCandidate(item, quote) {
  const price = Number(quote?.price) || 0;
  const openedDate = toShanghaiDateStr(item.positionBasisAt ?? item.positionOpenedAt);
  const quoteDate = quote?.quoteDate;
  return openedDate && isBarDate(quoteDate) && openedDate < quoteDate
    ? Math.max(price, Number(quote.high) || 0)
    : price;
}

export function atrStopThreshold(atr, cost, baseStop = 0.065) {
  return atr > 0 && cost > 0 ? Math.max(baseStop, Math.min(0.11, atr * 2.2 / cost)) : baseStop;
}

export function trailingDrawdownThreshold(maxGain, activation = 0.08, drawdown = 0.075) {
  if (maxGain == null || maxGain < activation) return null;
  return maxGain >= 0.20 ? Math.min(drawdown, 0.06) : drawdown;
}

/** 统一日线与实盘的卖后回接判定，调用方提供已确认的当日指标。 */
export function evaluatePostSaleReentry({
  price, lastSellPrice, barsSinceSell, regime, ma60, bollB, rsi6, rsrsScore,
  kalmanVelocity, dayReturn, additionalDipSignal = false
}) {
  if (!(price > 0 && lastSellPrice > 0 && barsSinceSell >= 1 && barsSinceSell <= REENTRY_WINDOW_DAYS) ||
      regime === 'downtrend') return null;
  const vsSell = price / lastSellPrice - 1;
  const stabilized = (bollB != null && bollB <= 0.30) || (rsi6 != null && rsi6 <= 38) ||
    (rsrsScore != null && rsrsScore > -0.2) || additionalDipSignal;
  if (vsSell <= -REENTRY_DIP_DISCOUNT + 1e-12 && (!ma60 || price >= ma60 * 0.985) && stabilized) return 'dip_reentry';
  if (vsSell >= 0.03 - 1e-12 && regime === 'trend_up' && rsrsScore >= 0.8 &&
      kalmanVelocity >= 0.2 && dayReturn < 0.06) return 'breakout_reentry';
  return null;
}

/** 按用户实际登记的成本和当前已验证的原始价格评估持仓。 */
export function evaluateHoldingRisk(item, quote) {
  const price = quote?.price;
  if (!(price > 0)) return null;
  const peakAtEntryBasis = computeHoldingPeakCandidate(item, quote);
  const cost = item.costPrice;
  if (item.peakNeedsReview) {
    return { atrCost: cost, unrealized: cost > 0 ? (price - cost) / cost : null };
  }
  const peakPrice = Math.max(item.peakPrice || 0, cost || 0, peakAtEntryBasis);
  const maxGain = cost > 0 ? (peakPrice - cost) / cost : null;
  const trail = trailingDrawdownThreshold(maxGain);
  return {
    peakAtEntryBasis, peakPrice, maxGain, atrCost: cost,
    unrealized: cost > 0 ? (price - cost) / cost : null,
    drawdown: (peakPrice - price) / peakPrice,
    trailingStopPrice: trail == null ? null : +(peakPrice * (1 - trail)).toFixed(3)
  };
}
