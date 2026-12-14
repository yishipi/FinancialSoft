import { calcATR } from './indicators.js';
import { dailyTradeState, isBarDate } from './input.js';
import { canSellOnPurchaseDay } from './market/exchangeRules.js';
import { latestPriceBasisBreak } from './market/history.js';
import { getShanghaiTime, hasUnobservedWeekday, latestCompletedTradingDate, tradingDateEvidence } from './tradingClock.js';
import { priceTick } from './priceBasis.js';
import { breakevenExitPrice, DEFAULT_COMMISSION_RATE, DEFAULT_MIN_COMMISSION, stampDutyRateFor, tradeFee } from './tradingCosts.js';

export const REENTRY_WINDOW_DAYS = 25;
export const REENTRY_DIP_DISCOUNT = 0.032;
export const STOP_LOSS_COOLDOWN_DAYS = 5;
export const CHANDELIER_ATR_LOOKBACK = 60;

const STAGE_RANK = { pending_init: 0, init: 1, breakeven: 2, chandelier: 3 };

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

/** 已发现的除权独立于行情源保留，原有历史用于判断尚未记录待确认状态的持仓。 */
export function pendingHoldingRebaseDate(item, history, date) {
  if (item?.positionStatus !== 'holding') return null;
  if (item.pendingValuationRebaseDate) return item.pendingValuationRebaseDate;
  const rebase = history?.lastStockRebaseDate;
  const basis = toShanghaiDateStr(positionBasisTimestamp(item));
  return rebase && rebase <= date && (!basis || basis < rebase) ? rebase : null;
}

/** 估值只接受建仓后已明确确认的断点，确认时间不能代替断点凭证。 */
export function holdingValuationStatus(item, history, date) {
  const valuationRebaseDate = pendingHoldingRebaseDate(item, history, date);
  let valuationPauseReason = valuationRebaseDate ? '除权后待确认实际持仓股数与成本' : '';
  let valuationBreakKey = null;
  if (item?.positionStatus === 'holding') {
    const openedDate = toShanghaiDateStr(item.positionOpenedAt);
    const basisBreak = latestPriceBasisBreak(history, item.kind);
    if (basisBreak && openedDate < basisBreak.date && basisBreak.date <= date &&
        basisBreak.key !== item.positionBasisBreakKey) {
      valuationBreakKey = basisBreak.key;
      valuationPauseReason ||= '持仓后价格口径不连续，估值暂不可核验';
    }
  }
  return { valuationRebaseDate, valuationBreakKey, valuationBasisPending: Boolean(valuationPauseReason), valuationPauseReason };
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

/**
 * 吊灯止损与精准成本保护线单步状态推进（回测与实盘共享核心公式）。
 * 单调上移规则仅在同一份已核验历史内生效。
 */
export function evaluateChandelierExit({
  entryCostPerShare,
  anchoredInitStopPrice = null,
  entryTotalCost = null,
  shares = null,
  atrAtEntry,
  currentAtr = null,
  peakHighSinceEntry,
  prevStopPrice = null,
  prevStage = null,
  commissionRate = DEFAULT_COMMISSION_RATE,
  stampDutyRate = 0,
  minCommission = DEFAULT_MIN_COMMISSION,
  close = null,
  tickSize = 0.01
}) {
  if (!(entryCostPerShare > 0) || !(atrAtEntry > 0)) return null;
  const stopDistance = Math.min(entryCostPerShare * 0.10, Math.max(entryCostPerShare * 0.04, 2 * atrAtEntry));
  const initStopPrice = anchoredInitStopPrice ?? +(entryCostPerShare - stopDistance).toFixed(4);
  const hasShares = shares > 0;
  let breakevenPrice = null;
  if (hasShares) {
    const totalCost = entryTotalCost > 0
      ? entryTotalCost
      : entryCostPerShare * shares + tradeFee(entryCostPerShare * shares, commissionRate, 0, minCommission);
    breakevenPrice = breakevenExitPrice({
      entryTotalCost: totalCost, shares, commissionRate, stampDutyRate, minCommission, tickSize
    });
  } else {
    const raw = entryCostPerShare * (1 + commissionRate) / Math.max(1e-6, 1 - commissionRate - stampDutyRate);
    breakevenPrice = +(Math.ceil((raw - 1e-12) / tickSize) * tickSize).toFixed(tickSize < 0.01 ? 3 : 2);
  }
  const peak = Math.max(entryCostPerShare, Number(peakHighSinceEntry) || 0);
  const gainAtr = (peak - entryCostPerShare) / atrAtEntry;
  const trailMultiplier = gainAtr + 1e-9 >= 4.5 ? 1.7 : 2.2;
  const chandelierPrice = currentAtr > 0 && gainAtr + 1e-9 >= 2.2
    ? +Math.max(tickSize, peak - trailMultiplier * currentAtr).toFixed(4)
    : null;

  let candidateStop = initStopPrice;
  let candidateStage = 'init';
  if (gainAtr + 1e-9 >= 1.5 && breakevenPrice != null && peak > breakevenPrice && breakevenPrice > candidateStop) {
    candidateStop = breakevenPrice;
    candidateStage = 'breakeven';
  }
  if (chandelierPrice != null && chandelierPrice > candidateStop) {
    candidateStop = chandelierPrice;
    candidateStage = 'chandelier';
  }

  let effectiveStopPrice = candidateStop;
  let stage = candidateStage;
  if (prevStopPrice != null && Number.isFinite(prevStopPrice)) {
    if (candidateStop > prevStopPrice + 1e-9) {
      effectiveStopPrice = candidateStop;
      stage = candidateStage;
    } else {
      effectiveStopPrice = prevStopPrice;
      stage = (prevStage && (STAGE_RANK[prevStage] ?? 0) >= (STAGE_RANK[candidateStage] ?? 0))
        ? prevStage
        : (Math.abs(candidateStop - prevStopPrice) <= 1e-9 ? candidateStage : (prevStage || candidateStage));
    }
  }

  const triggered = close > 0 && close <= effectiveStopPrice + 1e-9;
  const isStopLoss = Boolean(triggered && (stage === 'init' || close <= initStopPrice + 1e-9));

  return {
    initStopPrice,
    breakevenPrice,
    chandelierPrice,
    effectiveStopPrice: +effectiveStopPrice.toFixed(4),
    stage,
    triggered,
    isStopLoss,
    estimatedWithoutShares: !hasShares
  };
}

export function parseStopInputSnapshot(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function createStopInputSnapshot(item, tradingCosts, mutatedAt = null) {
  return {
    costPrice: item?.costPrice ?? null,
    holdingShares: item?.holdingShares ?? null,
    trimmedOnce: Boolean(item?.trimmedOnce),
    commissionRate: tradingCosts?.commissionRate ?? DEFAULT_COMMISSION_RATE,
    minCommission: tradingCosts?.minCommission ?? DEFAULT_MIN_COMMISSION,
    mutatedAt: mutatedAt ?? null
  };
}

function feesMismatch(snapshot, tradingCosts) {
  if (!snapshot) return false;
  const curComm = tradingCosts?.commissionRate ?? DEFAULT_COMMISSION_RATE;
  const curMin = tradingCosts?.minCommission ?? DEFAULT_MIN_COMMISSION;
  return (snapshot.commissionRate != null && Math.abs(snapshot.commissionRate - curComm) > 1e-12) ||
    (snapshot.minCommission != null && Math.abs(snapshot.minCommission - curMin) > 1e-12);
}

/** 吊灯续算只信任同一持仓基准和已提交日线版本的保护线检查点。 */
export function hasChandelierCheckpoint(item, basisAt, historyRevision) {
  return Boolean(basisAt && item.stopAnchorBasisAt === basisAt &&
    historyRevision != null && item.stopHistoryRevision === historyRevision &&
    item.stopInitPrice > 0 && item.stopEffectivePrice > 0 && isBarDate(item.stopLastFinalizedDate) &&
    ['init', 'breakeven', 'chandelier'].includes(item.stopStage));
}

/** 吊灯初始保护价依赖持仓成本基准之前的定稿成交。 */
export function chandelierHistoryStart(basisAt, holidays) {
  const basisTime = Date.parse(basisAt);
  if (!Number.isFinite(basisTime)) return undefined;
  let first = latestCompletedTradingDate(basisTime, holidays);
  for (let i = 0; i < CHANDELIER_ATR_LOOKBACK; i++) {
    first = latestCompletedTradingDate(Date.parse(`${first}T00:00:00+08:00`), holidays);
  }
  return first;
}

/** ATR 只沿连续核验的成交历史计算。停牌可跳过，未知成交截断预热窗口。 */
export function calcChandelierAtr(bars) {
  const lastUnknown = bars.findLastIndex(bar => dailyTradeState(bar) === 'unknown');
  return calcATR(bars.slice(lastUnknown + 1).filter(bar => dailyTradeState(bar) === 'traded'), 14);
}

function chandelierVolumeGapReason(bar) {
  return bar.volumeConflict ? '日 K 成交证据冲突，待核验' : '日 K 成交量未核验';
}

/**
 * 实盘第 9 套吊灯保护线状态恢复、连续交易日逐日补算与跨变更守卫。
 * - 逐日重建持仓峰值（绝不复用账本未来累计 peakPrice，并排除建仓当日买入前的日高）
 * - 只推进到最后一个连续已核验的定稿交易日（严禁跨缺柱日跳跃推进）
 * - 统一跨变更守卫：修订、漏扫补算或首次初始化跨越减仓/改成本/改费率时进入 needs_review
 */
export function evaluateLiveChandelierState({
  item,
  verifiedBars = [],
  calendarDates = [],
  holidays = [],
  tradingCosts = {},
  currentHistoryRevision = null,
  nowMs = Date.now()
}) {
  if (!item || item.positionStatus !== 'holding' || !(item.costPrice > 0)) return null;
  const basisTs = positionBasisTimestamp(item);
  const basisMs = Date.parse(basisTs);
  if (!Number.isFinite(basisMs)) {
    return { status: 'pending_init', stopStage: 'pending_init', reason: '缺少持仓基准时间，吊灯止损待初始化' };
  }
  const entryDate = toShanghaiDateStr(basisTs);
  const anchorCloseDate = latestCompletedTradingDate(basisMs, holidays);
  const commissionRate = tradingCosts.commissionRate ?? DEFAULT_COMMISSION_RATE;
  const minCommission = tradingCosts.minCommission ?? DEFAULT_MIN_COMMISSION;
  const stampDutyRate = stampDutyRateFor(item.kind);
  const hasShares = item.holdingShares > 0;
  const estimatedNote = hasShares
    ? '估算成本保护线（按当前默认费率）'
    : '估算成本保护线（未填股数，暂未计入最低佣金）';

  const checkpoint = hasChandelierCheckpoint(item, basisTs, currentHistoryRevision);
  if (item.peakNeedsReview && !checkpoint && item.stopStage !== 'needs_review') {
    return {
      status: 'paused_review',
      stopStage: item.stopStage || 'pending_init',
      reason: '持仓处于除权/峰值待确认状态，吊灯止损已暂停，确认当前价格口径后恢复',
      estimatedNote
    };
  }
  if (item.stopStage === 'needs_review') {
    return {
      status: 'needs_review',
      stopStage: 'needs_review',
      reason: '待补算或修订区间跨越了减仓、成本或费率变更，请确认当前持仓基准后恢复吊灯保护线',
      estimatedNote
    };
  }

  const barsByDate = new Map();
  const idxByDate = new Map();
  for (let i = 0; i < verifiedBars.length; i++) {
    barsByDate.set(verifiedBars[i].date, verifiedBars[i]);
    idxByDate.set(verifiedBars[i].date, i);
  }

  // 上证覆盖范围内以其交易日为准。更早的持仓重算用标的已核验日期，并继续拦截未知缺日。
  const marketDates = calendarDates.filter(isBarDate).sort();
  const priorDates = verifiedBars.map(bar => bar.date).filter(date =>
    isBarDate(date) && (!marketDates.length || date < marketDates[0]));
  const calendar = [...new Set([...priorDates, ...marketDates])].sort();
  const latestFinalized = latestCompletedTradingDate(nowMs, holidays);
  const snapshot = parseStopInputSnapshot(item.stopInputSnapshot);
  const offlineFeeChanged = feesMismatch(snapshot, { commissionRate, minCommission });
  const effectiveMutatedAt = offlineFeeChanged && !(Date.parse(snapshot?.mutatedAt) > nowMs)
    ? new Date(nowMs).toISOString() : snapshot?.mutatedAt ?? null;
  const lastPreMutationDate = effectiveMutatedAt && Number.isFinite(Date.parse(effectiveMutatedAt))
    ? latestCompletedTradingDate(Date.parse(effectiveMutatedAt), holidays)
    : null;

  const tickSize = priceTick(item.kind);
  const calendarEvidence = tradingDateEvidence(calendar.map(date => ({ date })), holidays);
  const anchorIdx = idxByDate.get(anchorCloseDate);
  let atrStart = anchorIdx == null ? null : Math.max(0, anchorIdx - CHANDELIER_ATR_LOOKBACK);
  for (let i = anchorIdx ?? 0; i > atrStart; i--) {
    const previous = verifiedBars[i - 1].date;
    const current = verifiedBars[i].date;
    if (hasUnobservedWeekday(previous, current, calendarEvidence) || calendar.some(date => date > previous && date < current)) {
      atrStart = i;
      break;
    }
  }
  const anchorBars = atrStart == null ? [] : verifiedBars.slice(atrStart, anchorIdx + 1);
  const anchorAtr = calcChandelierAtr(anchorBars);
  const anchorGap = anchorAtr == null ? anchorBars.findLast(bar => dailyTradeState(bar) === 'unknown') : null;
  // 旧检查点也不能跨过当前窗口已经证实的锚点缺量。锚点滚出窗口时仍可按版本续算。
  const hasPersisted = checkpoint && !anchorGap;
  const startAfterDate = hasPersisted ? item.stopLastFinalizedDate : anchorCloseDate;
  const atrAtEntry = hasPersisted && snapshot?.atrAtEntry > 0 ? snapshot.atrAtEntry : anchorAtr;
  const mutatedBeforeInit = !hasPersisted && effectiveMutatedAt && Date.parse(effectiveMutatedAt) > basisMs;
  if (!(atrAtEntry > 0) && !mutatedBeforeInit) {
    if (hasPersisted) {
      return {
        status: 'active', stopStage: item.stopStage, stopInitPrice: item.stopInitPrice,
        stopEffectivePrice: item.stopEffectivePrice, stopLastFinalizedDate: item.stopLastFinalizedDate,
        triggered: false, gapDetectedAt: anchorCloseDate, estimatedNote
      };
    }
    const gapReason = anchorGap ? chandelierVolumeGapReason(anchorGap) : null;
    return {
      status: 'pending_init',
      stopStage: 'pending_init',
      reason: anchorGap ? `建仓 ATR 无法核验（${anchorGap.date} ${gapReason}），吊灯止损待初始化`
        : `缺少建仓基准定稿日(${anchorCloseDate})的连续 14 日 ATR 证据，吊灯止损待初始化`,
      gapDetectedAt: anchorGap?.date ?? null,
      gapReason,
      estimatedNote,
      persist: {
        stopInitPrice: null, stopEffectivePrice: null, stopStage: 'pending_init',
        stopAnchorBasisAt: basisTs, stopLastFinalizedDate: null, stopHistoryRevision: currentHistoryRevision,
        stopInputSnapshot: JSON.stringify(createStopInputSnapshot(item, { commissionRate, minCommission }, effectiveMutatedAt))
      }
    };
  }

  // 缺柱或成交未知时停在此日。已确认的零成交日仍能证明日历连续。
  const candidateCalendar = calendar.filter(d => d > startAfterDate && d <= latestFinalized);
  const pendingDates = [];
  let gapDetectedAt = null;
  let gapReason = null;
  for (const date of candidateCalendar) {
    const bar = barsByDate.get(date);
    if (dailyTradeState(bar) === 'unknown') {
      gapDetectedAt = date;
      if (bar) gapReason = chandelierVolumeGapReason(bar);
      break;
    }
    const previous = pendingDates.at(-1) ?? startAfterDate;
    if (hasUnobservedWeekday(previous, date, calendarEvidence)) {
      gapDetectedAt = date;
      break;
    }
    pendingDates.push(date);
  }

  // 统一跨变更守卫：覆盖修订重算、普通漏扫补算、以及首次初始化前已减仓/改费率
  const crossesMutation = Boolean(lastPreMutationDate &&
    pendingDates.some(date => date <= lastPreMutationDate && barsByDate.get(date).volume > 0));
  if (mutatedBeforeInit || crossesMutation) {
    const nextSnapshot = createStopInputSnapshot(item, { commissionRate, minCommission }, effectiveMutatedAt);
    return {
      status: 'needs_review',
      stopStage: 'needs_review',
      reason: '待补算或修订区间跨越了减仓、成本或费率变更，请确认当前持仓基准后恢复吊灯保护线',
      estimatedNote,
      persist: {
        stopInitPrice: null,
        stopEffectivePrice: null,
        stopStage: 'needs_review',
        stopAnchorBasisAt: basisTs,
        stopLastFinalizedDate: item.stopLastFinalizedDate ?? null,
        stopHistoryRevision: currentHistoryRevision,
        stopInputSnapshot: JSON.stringify(nextSnapshot)
      }
    };
  }

  // 初始状态与逐日重建的持仓峰值（严禁复用账本未来累计 peakPrice，并排除建仓当日买入前日高）
  const initEval = evaluateChandelierExit({
    entryCostPerShare: item.costPrice,
    shares: item.holdingShares,
    atrAtEntry,
    currentAtr: atrAtEntry,
    peakHighSinceEntry: item.costPrice,
    commissionRate,
    stampDutyRate,
    minCommission,
    tickSize
  });

  const stopInitPrice = hasPersisted ? item.stopInitPrice : initEval.initStopPrice;
  let effectiveStopPrice = hasPersisted ? item.stopEffectivePrice : initEval.effectiveStopPrice;
  let stopStage = hasPersisted ? item.stopStage : initEval.stage;
  let lastFinalizedDate = hasPersisted ? item.stopLastFinalizedDate : anchorCloseDate;

  // 逐日重建截至 startAfterDate 的已核验峰值（排除建仓当日买入前的全天日高）
  let runningPeak = Math.max(hasPersisted ? snapshot?.peakHigh ?? 0 : item.costPrice, Number(item.entryDayPeak) || 0);
  for (const bar of verifiedBars) {
    if (bar.volume > 0 && bar.date > entryDate && bar.date <= startAfterDate) {
      runningPeak = Math.max(runningPeak, bar.high);
    }
  }

  const dailyTrace = [];
  let latestTrigger = false;
  let latestIsStopLoss = false;
  let latestEval = initEval;

  for (let i = 0; i < pendingDates.length; i++) {
    const date = pendingDates[i];
    const barIdx = idxByDate.get(date);
    const bar = verifiedBars[barIdx];
    // 停牌占位柱只确认日历连续性，保护线及峰值沿用上一个有成交日。
    if (bar.volume === 0) {
      lastFinalizedDate = date;
      continue;
    }
    // 建仓当天只使用成交后的定稿收盘价，次日起纳入日高。
    if (date >= entryDate) runningPeak = Math.max(runningPeak, date === entryDate ? bar.close : bar.high);
    const dayAtr = calcChandelierAtr(verifiedBars.slice(Math.max(0, barIdx - CHANDELIER_ATR_LOOKBACK), barIdx + 1));
    const step = evaluateChandelierExit({
      entryCostPerShare: item.costPrice,
      anchoredInitStopPrice: stopInitPrice,
      shares: item.holdingShares,
      atrAtEntry,
      currentAtr: dayAtr,
      peakHighSinceEntry: runningPeak,
      prevStopPrice: effectiveStopPrice,
      prevStage: stopStage,
      commissionRate,
      stampDutyRate,
      minCommission,
      tickSize,
      close: date >= entryDate && date > anchorCloseDate ? bar.close : null
    });
    if (!step) break;
    effectiveStopPrice = step.effectiveStopPrice;
    stopStage = step.stage;
    lastFinalizedDate = date;
    latestEval = step;
    dailyTrace.push({
      date,
      peakHigh: +runningPeak.toFixed(4),
      atr: dayAtr != null ? +dayAtr.toFixed(4) : null,
      effectiveStopPrice,
      stage: stopStage,
      triggered: step.triggered,
      isStopLoss: step.isStopLoss
    });
    // 历史补算只恢复状态不补发旧告警；仅最后一个连续定稿日作为当下信号依据
    if (i === pendingDates.length - 1) {
      latestTrigger = step.triggered;
      latestIsStopLoss = step.isStopLoss;
    }
  }

  // 若当日无新定稿日推进（已推进到最新定稿日），仍需检查最新定稿日收盘是否触及当前保护线
  if (pendingDates.length === 0 && lastFinalizedDate >= entryDate &&
      lastFinalizedDate > anchorCloseDate && lastFinalizedDate === latestFinalized) {
    const lastBar = barsByDate.get(lastFinalizedDate);
    if (lastBar?.volume > 0) {
      latestTrigger = lastBar.close <= effectiveStopPrice + 1e-9;
      latestIsStopLoss = Boolean(latestTrigger && (stopStage === 'init' || lastBar.close <= stopInitPrice + 1e-9));
    }
  }

  const nextSnapshot = {
    ...createStopInputSnapshot(item, { commissionRate, minCommission }, effectiveMutatedAt),
    atrAtEntry,
    peakHigh: runningPeak
  };

  return {
    status: 'active',
    stopInitPrice,
    stopEffectivePrice: effectiveStopPrice,
    stopStage,
    stopAnchorBasisAt: basisTs,
    stopLastFinalizedDate: lastFinalizedDate,
    stopHistoryRevision: currentHistoryRevision,
    breakevenPrice: latestEval?.breakevenPrice ?? initEval.breakevenPrice,
    chandelierPrice: latestEval?.chandelierPrice ?? null,
    triggered: latestTrigger && !gapDetectedAt && lastFinalizedDate === latestFinalized,
    isStopLoss: latestIsStopLoss && !gapDetectedAt && lastFinalizedDate === latestFinalized,
    gapDetectedAt,
    gapReason,
    estimatedNote,
    estimatedWithoutShares: !hasShares,
    dailyTrace,
    persist: {
      stopInitPrice,
      stopEffectivePrice: effectiveStopPrice,
      stopStage,
      stopAnchorBasisAt: basisTs,
      stopLastFinalizedDate: lastFinalizedDate,
      stopHistoryRevision: currentHistoryRevision,
      stopInputSnapshot: JSON.stringify(nextSnapshot)
    }
  };
}
