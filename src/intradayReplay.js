import { calcRBreaker, calcOvernightIntraday, detectMarketRegimeHMM } from './shortTermMath.js';
import { canSellOnPurchaseDay, openingFillPrice } from './market/exchangeRules.js';
import { elapsedTradingMinutes } from './tradingClock.js';
import { SLOTS } from './intradayResample.js';
import { enoughAmplitude, enoughRollingAmplitude, intradayPriceFailure, overnightAllowed, regimeFailure } from './intradayT0.js';
import { estimateLeg } from './intradayLegs.js';
import { tradeFee } from './tradingCosts.js';
import { priceTick } from './priceBasis.js';

/** 买入取两侧均有足量证据的模型。缺失交易日、缺量不以默认状态或单位量比替代。 */
function openConditions({ symbol, history, benchmark, feeSnapshot, referencePrice, vwapReversion, avgAmp10dPct }) {
  const prev = history.at(-1);
  const rb = calcRBreaker(prev);
  const { commissionRate, stampDutyRate, slippageRate } = feeSnapshot;
  const costPct = (2 * (commissionRate + slippageRate) + stampDutyRate) * 100;
  const volumes = history.slice(-5).map(bar => bar.volume);
  const meanVolume = volumes.length === 5 && volumes.every(v => v > 0) ? volumes.reduce((a,b) => a+b) / 5 : null;
  const allowsBuy = (bars, key) => !regimeFailure(key, detectMarketRegimeHMM(bars).state, bars.length >= 25);
  // 送转折算的理论收盘价可能有四位小数。盘口涨跌幅使用交易所按最小价位舍入的前收。
  return { rb, prevClose: referencePrice ?? prev.close, meanVolume, costPct,
    amplitude: rb ? enoughAmplitude(prev, symbol.kind, costPct) : false,
    rollingAmplitude: vwapReversion === true && enoughRollingAmplitude(avgAmp10dPct, symbol.kind, costPct),
    buyAllowed: allowsBuy(history, 'target') && allowsBuy(benchmark, 'market') };
}

/** 同一根内首次双触无法判先后。跨分钟的先后次序仅供历史路径模拟。 */
function legacyCandidate(state, bar, inputs, conditions) {
  const { rb, meanVolume, prevClose, buyAllowed } = conditions;
  const { high, low, firstTouch, open } = state;
  const { minute, close: price } = bar;
  const volumeRatio = meanVolume ? state.volume / elapsedTradingMinutes(minute) / (meanVolume / 240) : null;
  let action, triggerSource;
  if (firstTouch === 'both') return null;
  if (firstTouch === 'upper' && price <= rb.sEnter && price > rb.pivot) action = 't_sell';
  if (firstTouch === 'lower' && price >= rb.bEnter && price < rb.pivot) action = 't_buy';
  if (action) triggerSource = 'r_breaker';
  else if (minute < 810 && open > 0) {
    const overnight = calcOvernightIntraday(inputs.history, { high, low, price, prevClose, open, volumeRatio });
    const buy = overnight?.signal === 'weak_to_strong';
    if (!overnightAllowed(buy, overnight?.signal, minute, price, open, prevClose)) return null;
    action = buy ? 't_buy' : 't_sell';
    triggerSource = 'overnight';
  }
  if (!action || (action === 't_buy' && !buyAllowed)) return null;
  if (intradayPriceFailure(action, inputs.policy, price, { high, low, prevClose, limitDown: inputs.limits.limitDown })) return null;
  return { action, triggerSource, volumeRatio, vwap: state.turnover / state.volume, vwapEstimated: state.estimated };
}

const EPS = 1e-9;

/** 独立累积已核验的金额与手数。异常只冻结此后的均价入场，午休只清拐头窗口。 */
function observeVwap(state, bar, minute, tick) {
  if (minute === 781) state.window = [];
  if (state.vwapInvalid || !bar || bar.forming) return;
  const { volumeLots, amount, high, low } = bar;
  if (volumeLots === 0) {
    if (amount == null || amount === 0) return;
    state.vwapInvalidReason = 'zero_volume_nonzero_amount';
  } else if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(volumeLots) || volumeLots < 0) {
    state.vwapInvalidReason = 'invalid_amount';
  } else {
    const shares = 100 * volumeLots;
    const price = amount / shares;
    const tolerance = tick / 2 + Math.min(tick, 0.5 / shares) + 1e-8;
    if (price < low - tolerance || price > high + tolerance) {
      state.vwapInvalidReason = 'bar_amount_out_of_range';
    } else {
      state.vwapVolume += volumeLots;
      state.vwapTurnover += amount / 100;
      state.vwapValidMinutes++;
      state.window.push(bar);
      while (minute - state.window[0].minute > 4) state.window.shift();
      return;
    }
  }
  state.vwapInvalid = true;
}

/** 严格使用当前已收柱和本半场前四个交易槽，确认先触极值再回撤。 */
function vwapCandidate(state, bar, inputs, conditions) {
  const { minute, close, open } = bar;
  const bars = state.window;
  if (state.vwapInvalid || minute < 600 || minute > 870 || (minute >= 781 && minute < 785) ||
      bars.length < 3 || minute - bars.at(-2).minute > 2 || !(state.vwapTurnover > 0 && state.vwapVolume > 0)) return;
  const vwap = state.vwapTurnover / state.vwapVolume;
  const tol = priceTick(inputs.symbol.kind) / 2 + 1e-8;
  if (vwap < state.low - tol || vwap > state.high + tol) return;
  const { costPct, prevClose } = conditions;
  const base = inputs.symbol.kind === 'etf' ? 0.6 : 1;
  const remain = Math.max(0.5 * base, costPct + Math.min(inputs.targetSpreadPct, 1) * 0.75);
  const threshold = Math.max(base, 0.35 * inputs.avgAmp10dPct, 3.5 * costPct, remain / 0.75);
  const sell = close > vwap;
  const action = sell ? 't_sell' : 't_buy';
  if (!sell && !conditions.buyAllowed) return;
  if (intradayPriceFailure(action, inputs.policy, close, { high:state.high, low:state.low, prevClose, limitDown:inputs.limits.limitDown })) return;
  const prior = bars.at(-2).close;
  if (sell ? close >= prior || close > open : close <= prior || close < open) return;
  // 严格更新极值，等高或等低时保留首次到达的时刻。
  const extreme = bars.reduce((a,b) => (sell ? b.high > a.high : b.low < a.low) ? b : a);
  if (extreme.minute >= minute) return;
  const distance = sell ? extreme.high - vwap : vwap - extreme.low;
  const residual = Math.abs(close - vwap);
  if (distance / vwap * 100 + EPS < threshold || residual / vwap * 100 + EPS < remain ||
      residual > 0.75 * distance + EPS) return;
  return { action, triggerSource: 'vwap_reversion', vwap, vwapEstimated:false,
    ...(sell ? {localHigh:extreme.high} : {localLow:extreme.low}) };
}

/** 用信号当时的实际试算数量及保守回接档判断净差，不看下一槽开盘。 */
function coversVwapTarget(order, target, tick) {
  if (target == null) return false;
  const scale = Math.round(1 / tick);
  return order.action === 't_sell'
    ? Math.ceil(order.vwap * scale - 1e-8) / scale <= target + 1e-8
    : Math.floor(order.vwap * scale + 1e-8) / scale >= target - 1e-8;
}

function orderFill(bar, buying, auction, inputs, prevClose) {
  const { symbol, tradeDate, shares, feeSnapshot, limits } = inputs;
  if (!bar || bar.forming) return { blocked: 'missing' };
  if (!(bar.volumeLots > 0)) return { blocked: 'no_trade' };
  const open = auction ? bar.close : bar.open;
  const tolerance = priceTick(symbol.kind) / 2;
  if (buying ? open >= limits.limitUp - tolerance : open <= limits.limitDown + tolerance) return { blocked: 'limit' };
  if (bar.volumeLots * 100 + 1e-8 < shares) return { blocked: 'insufficient_volume' };
  const price = openingFillPrice({ open, date: tradeDate, volume: bar.volumeLots, ...limits },
    prevClose, buying, feeSnapshot.slippageRate, symbol);
  return price > 0 ? { price } : { blocked: 'no_trade' };
}

function estimate(inputs, action, refPrice, mode) {
  const { symbol, feeSnapshot, limits, shares, targetSpreadPct } = inputs;
  return estimateLeg({ legAction: action, mode, refPrice, shares, feeSnapshot }, symbol.kind, refPrice, limits, targetSpreadPct);
}

function enter(order, minute, price, inputs, rb) {
  const { tradeDate, shares, limits } = inputs;
  const costs = estimate(inputs, order.action, price, 'executed');
  const sell = order.action === 't_sell';
  let stopReversePrice;
  if (order.triggerSource === 'vwap_reversion') {
    stopReversePrice = sell
      ? Math.min(price * 1.025, Math.max(price * 1.01, order.localHigh * 1.003))
      : Math.max(price * 0.975, limits.limitDown * 1.015, Math.min(price * 0.99, order.localLow * 0.997));
  } else {
    stopReversePrice = sell
      ? Math.max(price * 1.01, Math.min(rb.bBreak, price * 1.025))
      : Math.min(price * 0.99, Math.max(rb.sBreak, price * 0.975, limits.limitDown * 1.015));
  }
  return { tradeDate, shares, action: order.action, triggerSource: order.triggerSource, signalMinute: order.signalMinute,
    entryMinute: minute, entryPrice: price, stopReversePrice, breakevenPrice: costs.breakevenBackPrice,
    targetPrice: costs.targetBackPrice };
}

function exitReason(entry, price) {
  const sold = entry.action === 't_sell';
  if (entry.targetPrice != null && (sold ? price <= entry.targetPrice : price >= entry.targetPrice)) return 'target';
  if (sold ? price >= entry.stopReversePrice : price <= entry.stopReversePrice) return 'reverse_stop';
}

/** 两次成交价都已含各自滑点，结算只扣佣金及卖出税。 */
function settle(entry, order, exitMinute, exitPrice, costs) {
  const { shares, entryPrice, action } = entry;
  const { commissionRate, minCommission, stampDutyRate } = costs;
  const buy = shares * (action === 't_buy' ? entryPrice : exitPrice);
  const sell = shares * (action === 't_sell' ? entryPrice : exitPrice);
  const buyCost = buy + tradeFee(buy, commissionRate, 0, minCommission);
  const sellProceeds = sell - tradeFee(sell, commissionRate, stampDutyRate, minCommission);
  const netYuan = sellProceeds - buyCost;
  return { ...entry, exitSignalMinute: order.signalMinute, exitMinute, exitPrice,
    exitType: exitMinute === 900 ? 'eod_auction_close' : order.reason, buyCost, sellProceeds, netYuan,
    netSpreadPct: netYuan / (shares * entryPrice) * 100, win: netYuan > 1e-8 };
}

/** 单日前缀内核。每槽先撮合上一笔委托，再读本槽累计观测。尾盘只在真实收盘槽结算。 */
export function replayMinutes(inputs, bars, throughMinute = bars.at(-1)?.minute ?? 0, { delaySlots = 1 } = {}) {
  const { tradeDate, symbol, shares, baseShares = shares, feeSnapshot } = inputs;
  const sameDay = canSellOnPurchaseDay(symbol, tradeDate);
  const conditions = openConditions(inputs);
  const { rb, prevClose } = conditions;
  const state = { high: -Infinity, low: Infinity, volume: 0, turnover: 0, estimated: false, firstTouch: null };
  const enabled = inputs.vwapReversion === true;
  const tick = priceTick(symbol.kind);
  if (enabled) Object.assign(state, { window:[], vwapVolume:0, vwapTurnover:0, vwapInvalid:false,
    vwapInvalidReason:null, vwapValidMinutes:0 });
  let skippedVwapTargetUnreachable = 0, vwapSignals = 0, vwapTargetPass = 0;
  const pairs = [], markers = [], orders = [], blocked = [];
  const byTime = new Map(bars.map(bar => [bar.minute,bar]));
  let remaining = baseShares, cooldownUntil = 0, entry = null, pending = null;
  let skippedUnreachableCost = 0, entryBlocked = 0;
  function submit(minute, details) {
    // 延迟仅供离线压力测试。入场不跨午休，出场保留至下一可撮合槽。
    const due = SLOTS[SLOTS.indexOf(minute) + delaySlots] ?? 900;
    if (!entry && minute <= 690 && due > 690) return;
    pending = { ...details, signalMinute: minute, due };
    orders.push(pending);
  }
  for (const minute of SLOTS) {
    if (minute > throughMinute) break;
    const bar = byTime.get(minute);
    const traded = bar && !bar.forming && bar.volumeLots > 0;
    // 无成交收盘柱不能独立证明封板。须先有实际成交触板，后续槽持续封死且没有缺口。
    const sealed = bar && !bar.forming && (bar.low >= inputs.limits.limitUp ? 't_buy'
      : bar.high <= inputs.limits.limitDown ? 't_sell' : null);
    state.sealed = traded || state.sealed === sealed ? sealed : null;
    if (pending?.due === minute) {
      const order = pending;
      pending = null;
      const buying = order.action === 't_buy';
      const fill = orderFill(bar, buying, minute === 900, inputs, prevClose);
      if (fill.blocked) {
        blocked.push({ minute, action: order.action, reason: fill.blocked, leg: entry ? 'exit' : 'entry' });
        if (!entry) entryBlocked++;
        else if (minute === 900) {
          const locked = fill.blocked === 'limit' || (fill.blocked === 'no_trade' && state.sealed === order.action);
          const mark = bar?.close;
          pairs.push({ ...entry, exitSignalMinute: order.signalMinute, exitMinute: null, exitPrice: null,
            netSpreadPct: null, netYuan: null, win: locked ? false : null,
            exitType: locked ? 'limit_locked_fail' : 'unresolved', blockedReason: fill.blocked,
            markedYuan: mark > 0 ? (mark - entry.entryPrice) * shares * (buying ? -1 : 1) : null });
          entry = null;
        } else if (minute >= 896) {
          pending = { ...order, due: minute === 896 && fill.blocked === 'limit' ? 897 : 900, reason: 'eod' };
        } else if (minute !== 690 && (fill.blocked === 'limit' || order.retry)) {
          pending = { ...order, due: minute + 1, retry: true };
        }
      } else {
        if (!buying && !sameDay) remaining -= shares;
        markers.push({ minute, action: order.action, price: fill.price, leg: entry ? 'exit' : 'entry',
          signalMinute: order.signalMinute });
        if (!entry) entry = enter(order, minute, fill.price, inputs, rb);
        else {
          pairs.push(settle(entry, order, minute, fill.price, feeSnapshot));
          cooldownUntil = minute + 60;
          entry = null;
        }
      }
    }

    if (traded) {
      if (minute === 571) state.open = bar.open;
      state.volume += bar.volumeLots;
      state.turnover += bar.amount == null ? bar.close * bar.volumeLots : bar.amount / 100;
      state.estimated ||= bar.amount == null;
      state.high = Math.max(state.high, bar.high);
      state.low = Math.min(state.low, bar.low);
      if (rb && !state.firstTouch) {
        const upper = state.high >= rb.sSetup, lower = state.low <= rb.bSetup;
        state.firstTouch = upper && lower ? 'both' : upper ? 'upper' : lower ? 'lower' : null;
      }
    }
    if (enabled) observeVwap(state, bar, minute, tick);
    if (pending || minute === 690 || minute > 895) continue;
    if (entry) {
      if (minute <= entry.entryMinute) continue;
      const reason = (traded && exitReason(entry, bar.close)) || (minute === 895 && 'eod');
      if (reason) submit(minute, { action: entry.action === 't_sell' ? 't_buy' : 't_sell', reason });
    } else if (traded && (conditions.amplitude || conditions.rollingAmplitude) && minute <= 870 &&
               minute >= cooldownUntil && (sameDay || remaining >= shares)) {
      let suggestion = conditions.amplitude ? legacyCandidate(state, bar, inputs, conditions) : null;
      if (!suggestion && conditions.rollingAmplitude) suggestion = vwapCandidate(state, bar, inputs, conditions);
      if (!suggestion || (suggestion.action === 't_sell' && remaining < shares)) continue;
      const reversion = suggestion.triggerSource === 'vwap_reversion';
      if (reversion) vwapSignals++;
      const estimateAtSignal = estimate(inputs, suggestion.action, bar.close, 'simulation');
      if (!estimateAtSignal.breakevenReachable || !estimateAtSignal.targetReachable) skippedUnreachableCost++;
      else if (reversion && !coversVwapTarget(suggestion, estimateAtSignal.targetBackPrice, tick)) skippedVwapTargetUnreachable++;
      else if (reversion) { vwapTargetPass++; submit(minute, suggestion); }
      else submit(minute, suggestion);
    }
  }
  return { tradeDate, pairs, markers, orders, blocked, pending, openEntry: entry, entryBlocked,
    ...(enabled ? { vwapInvalid:state.vwapInvalid, vwapInvalidReason:state.vwapInvalidReason,
      vwapValidMinutes:state.vwapValidMinutes, skippedVwapTargetUnreachable, vwapSignals, vwapTargetPass } : {}),
    skippedUnreachableCost, remainingYesterdayShares: sameDay ? null : remaining, rBreaker: rb };
}

/** 锁死计失败，缺成交证据记未决。收益、盈亏比只汇总完整配对。 */
function summarizePairs(trades) {
  const completed = trades.filter(t => t.exitPrice != null);
  const limitLockedCount = trades.filter(t => t.exitType === 'limit_locked_fail').length;
  const pairCount = completed.length;
  const winCount = completed.filter(t => t.win).length;
  const loss = completed.filter(t => t.netYuan < 0);
  const avg = (rows, key) => rows.reduce((s,t) => s + t[key], 0) / rows.length;
  const wins = completed.filter(t => t.win);
  return {
    pairCount, winCount, limitLockedCount, unresolvedCount: trades.length - pairCount - limitLockedCount,
    winRatePct: pairCount + limitLockedCount ? 100 * winCount / (pairCount + limitLockedCount) : null,
    closedWinRatePct: pairCount ? 100 * winCount / pairCount : null,
    avgNetSpreadPct: pairCount ? avg(completed, 'netSpreadPct') : null,
    netYuan: completed.reduce((sum,t) => sum + t.netYuan, 0), cumulativeCostReductionPct: null,
    profitLossRatio: wins.length && loss.length ? avg(wins, 'netYuan') / -avg(loss, 'netYuan') : null,
    maxSingleLossPct: pairCount ? Math.min(0,...loss.map(t => t.netSpreadPct)) : null,
    eodForcedCount: completed.filter(t => t.exitType.startsWith('eod')).length, sampleWarning: pairCount < 10
  };
}

/** 从原始成交读后分组，缓存命中及旧归档也使用同一统计口径。 */
export function summarizeReplay(trades) {
  const byTriggerSource = {};
  for (const key of ['r_breaker','overnight','vwap_reversion']) {
    const group = trades.filter(t => t.triggerSource === key);
    if (group.length) byTriggerSource[key] = summarizePairs(group);
  }
  return { ...summarizePairs(trades), byTriggerSource };
}
