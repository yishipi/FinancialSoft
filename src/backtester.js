import { classifyOosStatus, buyAndHoldSeries, computePerformanceStats, decisionCoverage, downsampleCurve } from './backtestMetrics.js';
import { buildDisplayScale, distributeWholeShares, pointInTimeAdjustedWindow, prepareDailyReplay, selectReplaySegment } from './market/replay.js';
import { openingFillPrice } from './market/exchangeRules.js';
import { calcBollinger, calcRSI, sma } from './indicators.js';
import { AppError } from './input.js';
import { priceTick } from './priceBasis.js';
import { atrStopThreshold, calcChandelierAtr, evaluateChandelierExit, evaluatePostSaleReentry, STOP_LOSS_COOLDOWN_DAYS, trailingDrawdownThreshold, upgradeExitOrder } from './positionRisk.js';
import {
  calcKalmanTrend,
  detectMarketRegimeHMM
} from './shortTermMath.js';

import { ATR_STYLE_STRATEGIES, calcBollTopBottomV2, calcVolumePriceFactors, FIXED_HARD_STOP_STRATEGIES, prepareDailyStrategyFactors, VOLUME_PRICE_STRATEGIES } from './strategyFactors.js';
import { affordableBuyShares, DEFAULT_COMMISSION_RATE, DEFAULT_MIN_COMMISSION, DEFAULT_SLIPPAGE_RATE, halfSaleShares, saleFee, settleSale, stampDutyRateFor, tradeFee } from './tradingCosts.js';

export const BACKTEST_WARMUP = 60;
export const MIN_BACKTEST_BARS = 75;

export const BACKTEST_STRATEGIES = [
  { id: 'atr_vol_trend', name: 'ATR 波动率定仓 + 吊灯止盈', description: '按风格基准大盘闸门（叠加沪指系统性暴跌兜底）与 20 日实现波动率动态定仓，入场后以精准含费成本保护线与单调吊灯追踪止盈护航' },
  { id: 'vp_mean_reversion', name: '量价确认均值回归', description: '在大盘非放量破位前提下，仅于布林/RSI 超卖叠加地量缩量企稳、放量探底长下影或 OBV 底背离时低吸，并配 7 日时间止损防下跌中继接飞刀' },
  { id: 'asymmetric_reentry', name: '宽卖严买 + 卖后回接 V3', description: '针对 A 股高波动设计：震荡冲高果断落袋、趋势态先减半防卖飞，卖后自动盯「折价企稳低吸」与「右侧突破纠错」双路径接回' },
  { id: 'boll_top_bottom_v2', name: '布林顶底 2.0', description: '通达信布林顶底 2.0：下轨回升配 MACD 走强（BUY1）或突破中轨配 OBV/MACD 共振（BUY2）买入，上轨回落（SELL1）或跌破中轨（SELL2）卖出，叠加 -6.5% 兜底硬止损' }
];
export const BACKTEST_BOUND_IDS = new Set(BACKTEST_STRATEGIES.map(strategy => strategy.id));
export const ORIGINAL_BACKTEST_IDS = new Set(BACKTEST_STRATEGIES.filter(s => !ATR_STYLE_STRATEGIES.has(s.id)).map(s => s.id));

export { clampToExchangeLimits, getExchangeLimitPrices, isLimitUpPrice, isLimitDownPrice } from './market/exchangeRules.js';
export { affordableBuyShares };

/** 用截至信号日的指标生成决策，按真实次日开盘价与 T+1 规则撮合。 */
export function runBacktest({
  bars, rawBars = null, historyEvidence = {}, symbol, strategyId, initialCapital = 100_000,
  commissionRate = DEFAULT_COMMISSION_RATE, minCommission = DEFAULT_MIN_COMMISSION, slippageRate = DEFAULT_SLIPPAGE_RATE,
  stopLossPct = 0.065, trailingActivatePct = 0.08, trailingDrawdownPct = 0.075, preparedMarket, includeChart = false, includeTrace = false
}) {
  if (!BACKTEST_BOUND_IDS.has(strategyId)) throw new AppError('单标回测策略无效或已下线');
  const market = preparedMarket ?? prepareDailyMarket(bars, rawBars, historyEvidence, symbol.kind);
  const { series, factors, benchmark, warmup, corporateActions, corporateActionCount = 0, displayScale } = market;
  const toDisplay = (idx, price) => {
    if (!(price > 0) || !Number.isFinite(price)) return null;
    const t = displayScale?.[idx];
    if (!t) return +price.toFixed(3);
    return +Math.max(0.001, t.a * price + t.b).toFixed(3);
  };
  const stampDutyRate = stampDutyRateFor(symbol.kind);
  const fractional = symbol.kind === 'index';
  const isAtrStyle = ATR_STYLE_STRATEGIES.has(strategyId);
  const isFixedHardStop = FIXED_HARD_STOP_STRATEGIES.has(strategyId);
  const tickSize = priceTick(symbol.kind);
  const baseSizingNote = fractional ? '指数标的按净值比例模拟（免征印花税）' : '按各笔成交价和含费现金计算可买数量，资金不足时跳过该笔委托';
  const sizingNote = corporateActionCount > 0
    ? `${baseSizingNote}；已按权益明细复原 ${corporateActionCount} 次分红/送转，派息留存现金，不足一股按除权参考价折现`
    : baseSizingNote;
  const meta = BACKTEST_STRATEGIES.find(strategy => strategy.id === strategyId);

  let cash = initialCapital;
  let shares = 0;
  let entryFillPrice = 0;
  let entryIdx = -1;
  let entryCost = 0;
  let peakValue = 0;
  let entryAtr = 0;
  let chandelierEntryPrice = 0;
  let chandelierPeakHigh = 0;
  let chandelierInitStop = null;
  let chandelierStop = null;
  let chandelierStage = null;
  let trimmedOnce = false;
  let cooldownUntil = -1;
  let lastSellPrice = 0;
  let lastSellIdx = -1;
  let pending = null;
  let totalFees = 0;
  const trades = [];
  const curve = [];
  const markers = includeChart ? [] : null;
  const stopTrack = includeChart ? [] : null;
  // 黄金夹具直接读取撮合价格和费用，采用未抽样、未格式化的数值。
  const trace = includeTrace ? { days: [], executions: [] } : null;

  for (let i = warmup; i < series.length; i++) {
    const bar = series[i];
    const corpEvent = corporateActions?.get(bar.date) ?? null;
    if (corpEvent) {
      if (shares > 0) {
        if (corpEvent.dividend > 0) {
          const payout = shares * corpEvent.dividend;
          cash += payout;
          entryCost = Math.max(1e-6, entryCost - payout);
          peakValue = Math.max(0, peakValue - payout);
          if (isAtrStyle) {
            chandelierEntryPrice = Math.max(tickSize, chandelierEntryPrice - corpEvent.dividend);
            chandelierPeakHigh = Math.max(tickSize, chandelierPeakHigh - corpEvent.dividend);
            if (chandelierInitStop != null) chandelierInitStop = Math.max(0.001, chandelierInitStop - corpEvent.dividend);
            if (chandelierStop != null) chandelierStop = Math.max(0.001, chandelierStop - corpEvent.dividend);
          }
        }
        if (corpEvent.splitRatio > 1) {
          const entitled = fractional ? { shares: shares * corpEvent.splitRatio, leftover: 0 }
            : distributeWholeShares(shares, corpEvent.extraShareUnits);
          const { shares: nextShares, leftover } = entitled;
          if (leftover > 0) {
            const cashOut = leftover * corpEvent.exRightPrevClose;
            cash += cashOut;
            const keepRatio = nextShares / (nextShares + leftover);
            entryCost = Math.max(1e-6, entryCost * keepRatio);
            peakValue *= keepRatio;
          }
          shares = nextShares;
          if (isAtrStyle) {
            entryAtr /= corpEvent.splitRatio;
            chandelierEntryPrice /= corpEvent.splitRatio;
            chandelierPeakHigh /= corpEvent.splitRatio;
            if (chandelierInitStop != null) chandelierInitStop /= corpEvent.splitRatio;
            if (chandelierStop != null) chandelierStop /= corpEvent.splitRatio;
          }
        }
      }
      if (lastSellPrice > 0) {
        lastSellPrice = Math.max(0.001, (lastSellPrice - corpEvent.dividend) / corpEvent.splitRatio);
      }
    }
    if (pending) {
      const buying = pending.side === 'buy';
      const fill = openingFillPrice(bar, bar.referencePrevClose ?? corpEvent?.exRightPrevClose ?? series[i - 1].close, buying, slippageRate, symbol);
      if (buying) {
        const positionScale = pending.positionScale;
        const buyReason = pending.reason;
        pending = null;
        if (fill != null) {
          const budget = positionScale > 0 && positionScale < 1 ? cash * positionScale : cash;
          const qty = affordableBuyShares(budget, fill, commissionRate, fractional, symbol, minCommission);
          if (qty > 0) {
            const gross = qty * fill;
            const fee = tradeFee(gross, commissionRate, 0, minCommission);
            entryCost = gross + fee;
            cash = Math.max(0, cash - entryCost);
            shares = qty;
            entryFillPrice = fill;
            peakValue = entryCost;
            entryIdx = i;
            totalFees += fee;
            trace?.executions.push({ date: bar.date, side: 'buy', price: fill, shares: qty, fee, reason: buyReason });
            trimmedOnce = false;
            if (markers) {
              markers.push({
                time: bar.date,
                type: 'buy',
                price: toDisplay(i, fill),
                rawPrice: +fill.toFixed(3),
                shares: fractional ? +qty.toFixed(2) : qty,
                reason: buyReason || '买入建仓'
              });
            }
            if (isAtrStyle) {
              entryAtr = (calcChandelierAtr(factors[i - 1]?.subBars ?? []) ?? 0) / (corpEvent?.splitRatio ?? 1);
              chandelierEntryPrice = fill;
              chandelierPeakHigh = fill;
              const initCh = evaluateChandelierExit({
                entryCostPerShare: chandelierEntryPrice,
                entryTotalCost: entryCost,
                shares,
                atrAtEntry: entryAtr,
                currentAtr: entryAtr,
                peakHighSinceEntry: fill,
                commissionRate,
                stampDutyRate,
                minCommission,
                tickSize
              });
              chandelierInitStop = initCh?.initStopPrice ?? null;
              chandelierStop = initCh?.effectiveStopPrice ?? null;
              chandelierStage = initCh?.stage ?? 'init';
            }
          }
        }
      } else if (fill == null) {
        const reason = bar.volume === 0 ? '零成交顺延' : bar.volume > 0 ? '跌停顺延' : '成交量未核验，顺延';
        if (!pending.reason.includes(reason)) pending.reason += `（${reason}）`;
      } else {
        const halfQty = halfSaleShares(shares, fractional, symbol);
        const qty = pending.side === 'sell_half' && halfQty > 0 ? halfQty : shares;
        const remainingShares = shares - qty;
        const reason = pending.side === 'sell_half'
          ? `${pending.reason}，${remainingShares > 0 ? '部分卖出，保留底仓' : '持仓无法拆分，按整笔清仓'}`
          : pending.reason;
        const fraction = qty / shares;
        const gross = qty * fill;
        const fee = saleFee(cash, gross, commissionRate, stampDutyRate, minCommission);
        const sale = settleSale(gross, fee, entryCost, fraction);
        cash = cash + gross - fee;
        totalFees += fee;
        trace?.executions.push({ date: bar.date, side: 'sell', price: fill, shares: qty, fee, reason });
        trades.push({
          entryDate: series[entryIdx].date, entryPrice: +entryFillPrice.toFixed(3),
          exitDate: bar.date, exitPrice: +fill.toFixed(3), shares: fractional ? +qty.toFixed(2) : qty,
          holdDays: i - entryIdx, returnPct: +sale.returnPct.toFixed(2), netPnl: +sale.netPnl.toFixed(2), reason
        });
        if (markers) {
          markers.push({
            time: bar.date,
            type: pending.isStopLoss ? 'stop' : (remainingShares > 0 ? 'sell_half' : 'sell'),
            price: toDisplay(i, fill),
            rawPrice: +fill.toFixed(3),
            shares: fractional ? +qty.toFixed(2) : qty,
            returnPct: +sale.returnPct.toFixed(2),
            reason
          });
        }
        lastSellPrice = fill;
        lastSellIdx = i;
        shares = remainingShares;
        entryCost = sale.remainingCost;
        peakValue *= 1 - fraction;
        trimmedOnce = shares > 0;
        if (!shares) {
          entryAtr = 0;
          chandelierEntryPrice = 0;
          chandelierPeakHigh = 0;
          chandelierInitStop = null;
          chandelierStop = null;
          chandelierStage = null;
          if (pending.isStopLoss) cooldownUntil = i + STOP_LOSS_COOLDOWN_DAYS;
        }
        pending = null;
      }
    }

    const holding = shares > 0;
    const value = shares * bar.close;
    if (holding && bar.volume > 0) peakValue = Math.max(peakValue, shares * bar.high);
    curve.push({ date: bar.date, equity: cash + value, benchmark: initialCapital * benchmark[i - warmup], holding });
    const dayTrace = trace && { ...curve.at(-1), cash, shares, action: 'hold', pendingSide: pending?.side ?? null,
      chandelierStop, stage: chandelierStage, corporateAction: corpEvent };
    if (dayTrace) trace.days.push(dayTrace);
    if (i === series.length - 1 && !stopTrack && !trace) continue;
    // 零成交日保留估值和已有挂单，吊灯策略只用有成交的定稿日生成新动作。
    if (isAtrStyle && !(bar.volume > 0)) continue;

    const preparedFactors = factors[i];
    const unrealized = holding ? value / entryCost - 1 : 0;
    if (holding) {
      if (isAtrStyle) {
        if (i > entryIdx) {
          chandelierPeakHigh = Math.max(chandelierPeakHigh, bar.high);
        } else {
          chandelierPeakHigh = Math.max(chandelierPeakHigh, bar.close);
        }
        const ch = evaluateChandelierExit({
          entryCostPerShare: chandelierEntryPrice,
          anchoredInitStopPrice: chandelierInitStop,
          entryTotalCost: entryCost,
          shares,
          atrAtEntry: entryAtr,
          currentAtr: calcChandelierAtr(preparedFactors?.subBars ?? []),
          peakHighSinceEntry: chandelierPeakHigh,
          prevStopPrice: chandelierStop,
          prevStage: chandelierStage,
          commissionRate,
          stampDutyRate,
          minCommission,
          tickSize,
          close: bar.close
        });
        if (ch) {
          chandelierStop = ch.effectiveStopPrice;
          chandelierStage = ch.stage;
          if (stopTrack) {
            stopTrack.push({ time: bar.date, value: toDisplay(i, chandelierStop), rawValue: +chandelierStop.toFixed(3), stage: chandelierStage });
          }
          if (ch.triggered) {
            const label = ch.stage === 'init'
              ? `触发 ATR 初始硬止损(${ch.effectiveStopPrice.toFixed(2)})`
              : ch.stage === 'breakeven'
                ? `触发成本保护线(${ch.effectiveStopPrice.toFixed(2)})`
                : `触发吊灯移动止盈(${ch.effectiveStopPrice.toFixed(2)}，峰值${chandelierPeakHigh.toFixed(2)})`;
            pending = upgradeExitOrder(pending, { side: 'sell', reason: label, isStopLoss: ch.isStopLoss });
          }
          if (dayTrace) {
            dayTrace.chandelierStop = chandelierStop;
            dayTrace.stage = chandelierStage;
          }
        }
      } else if (isFixedHardStop) {
        const avgCost = entryCost / shares;
        if (stopTrack) {
          const hardStop = avgCost * (1 - stopLossPct);
          stopTrack.push({ time: bar.date, value: toDisplay(i, hardStop), rawValue: +hardStop.toFixed(3), stage: 'stop' });
        }
        if (unrealized <= -stopLossPct) {
          pending = upgradeExitOrder(pending, {
            side: 'sell',
            reason: `触发 -${(stopLossPct * 100).toFixed(1)}% 兜底硬止损(${(unrealized * 100).toFixed(1)}%)`,
            isStopLoss: true
          });
        }
      } else {
        const maxGain = peakValue / entryCost - 1;
        const drawdown = (peakValue - value) / peakValue;
        const trail = trailingDrawdownThreshold(maxGain, trailingActivatePct, trailingDrawdownPct);
        const avgCost = entryCost / shares;
        const dynStopPct = atrStopThreshold(preparedFactors?.atr, avgCost, stopLossPct);
        if (stopTrack) {
          const dynStop = avgCost * (1 - dynStopPct);
          const trailStop = trail != null ? (peakValue / shares) * (1 - trail) : null;
          const rawStop = trailStop != null ? Math.max(dynStop, trailStop) : dynStop;
          stopTrack.push({ time: bar.date, value: toDisplay(i, rawStop), rawValue: +rawStop.toFixed(3), stage: trailStop != null && trailStop >= dynStop ? 'trailing' : 'stop' });
        }
        if (unrealized <= -dynStopPct) {
          pending = upgradeExitOrder(pending, { side: 'sell', reason: `触发动态止损(${(unrealized * 100).toFixed(1)}%)`, isStopLoss: true });
        } else if (trail != null && drawdown >= trail) {
          pending = upgradeExitOrder(pending, { side: 'sell', reason: `移动追踪止盈（最高+${(maxGain * 100).toFixed(1)}%，回撤${(drawdown * 100).toFixed(1)}%）` });
        }
      }
    }
    if (dayTrace) dayTrace.pendingSide = pending?.side ?? null;
    if (pending?.side === 'sell' || !preparedFactors || (!holding && i < cooldownUntil)) continue;
    if (i === series.length - 1) continue;
    const signal = evaluateStrategySignal(strategyId, preparedFactors.subBars, preparedFactors.subCloses,
      holding, preparedFactors.rsrs, holding ? i - entryIdx : 0, {
        preparedFactors, unrealized, trimmedOnce, lastSellPrice, barsSinceSell: lastSellIdx >= 0 ? i - lastSellIdx : 999
      });
    if (dayTrace) dayTrace.action = signal.action;
    if (holding ? ['sell', 'sell_half'].includes(signal.action) : signal.action === 'buy') {
      pending = upgradeExitOrder(pending, {
        side: signal.action,
        reason: signal.executionReason ?? signal.reason,
        positionScale: signal.positionScale
      });
    }
    if (dayTrace) dayTrace.pendingSide = pending?.side ?? null;
  }

  const metrics = computePerformanceStats(curve, trades, initialCapital);
  const last = series.at(-1);
  const firstUnverifiedDay = ATR_STYLE_STRATEGIES.has(strategyId)
    ? factors.slice(warmup, -1).findIndex(factor => !factor?.styleGate?.available || !factor?.styleVp?.volReady)
    : VOLUME_PRICE_STRATEGIES.has(strategyId)
      ? factors.slice(warmup, -1).findIndex(factor => !factor?.marketGate?.available || !factor?.vp?.volReady)
      : isFixedHardStop
        ? factors.slice(warmup, -1).findIndex(factor => !factor?.bollV2?.obvReady)
        : -1;
  // 样本内最后一个收盘信号最早在样本外成交，因此不影响样本内参评资格。
  const unverifiedSubject = isAtrStyle ? '风格基准或量价' : '量价';
  const inSampleUnavailableReason = firstUnverifiedDay >= 0 && series[warmup + firstUnverifiedDay].date < metrics.inSampleEnd
    ? `样本内有决策日缺少已核验${unverifiedSubject}，无法参加样本内排名` : '';
  const comparisonUnavailableReason = firstUnverifiedDay >= 0
    ? `全区间有决策日缺少已核验${unverifiedSubject}，区间数据仅供查看，暂不可绑定` : '';
  return {
    strategyId, strategyName: meta?.name ?? strategyId, description: meta?.description ?? '',
    startDate: series[warmup].date, endDate: last.date, tradingDays: series.length - warmup,
    sizingNote, sizingMode: fractional ? 'fractional' : 'whole_lot', fractionalSizing: fractional,
    accountingWarning: market.warning, inSampleUnavailableReason, comparisonUnavailableReason,
    ...metrics, totalFees: +totalFees.toFixed(2),
    openPosition: shares > 0 ? {
      shares: fractional ? +shares.toFixed(2) : shares, entryDate: series[entryIdx].date, entryPrice: +entryFillPrice.toFixed(3), lastPrice: last.close
    } : null,
    equityCurve: downsampleCurve(curve), trades: trades.slice(-40).reverse(),
    ...(includeChart ? { markers, stopTrack } : {}),
    ...(trace ? { trace } : {})
  };
}

/** 构建单标复盘共享的日 K + 均线展示数据（展示口径与时点原始值双份保留）。 */
function buildChartPayload(preparedMarket, inSampleEnd, tick) {
  const { series, factors, warmup, corporateActionCount, displayScale } = preparedMarket;
  const toDisplay = (idx, price) => {
    if (!(price > 0) || !Number.isFinite(price)) return null;
    const t = displayScale[idx];
    return +Math.max(0.001, t.a * price + t.b).toFixed(3);
  };
  const bars = [];
  for (let i = warmup; i < series.length; i++) {
    const bar = series[i];
    const f = factors[i] ?? prepareDailyStrategyFactors(pointInTimeAdjustedWindow(series, i, preparedMarket.corporateActions, 120));
    const bollinger = calcBollinger(f.subCloses);
    bars.push({
      time: bar.date,
      open: toDisplay(i, bar.open),
      high: toDisplay(i, bar.high),
      low: toDisplay(i, bar.low),
      close: toDisplay(i, bar.close),
      volume: Number.isFinite(bar.volume) ? bar.volume / displayScale[i].a : null,
      rawOpen: +bar.open.toFixed(3),
      rawHigh: +bar.high.toFixed(3),
      rawLow: +bar.low.toFixed(3),
      rawClose: +bar.close.toFixed(3),
      ma20: f?.ma20 != null ? toDisplay(i, f.ma20) : null,
      rawMa20: f?.ma20 != null ? +f.ma20.toFixed(3) : null,
      ma60: f?.ma60 != null ? toDisplay(i, f.ma60) : null,
      rawMa60: f?.ma60 != null ? +f.ma60.toFixed(3) : null,
      vwap20: f?.vp?.vwap20 != null ? toDisplay(i, f.vp.vwap20) : null,
      rawVwap20: f?.vp?.vwap20 != null ? +f.vp.vwap20.toFixed(3) : null,
      bollUpper: bollinger ? toDisplay(i, bollinger.upper) : null,
      bollLower: bollinger ? toDisplay(i, bollinger.lower) : null
    });
  }
  return {
    timeframe: 'day',
    priceTick: tick,
    hasCorporateActions: corporateActionCount > 0,
    inSampleEnd: inSampleEnd ?? '',
    bars
  };
}

/** 模拟从空仓开始，指标只使用截至信号日的时点口径日 K，并按核验除权事件复原分红送转。 */
export function prepareDailyMarket(bars, rawBars, evidence, kind) {
  const original = rawBars ?? bars;
  const replay = prepareDailyReplay({ ...evidence, rawBars: original, adjustedBars: rawBars ? bars : original, kind, allowCorporateActions: true });
  const series = selectReplaySegment(original, replay, segment => segment.length >= MIN_BACKTEST_BARS);
  requireDailyHistory(series);
  const warmup = BACKTEST_WARMUP;
  const marketDailyBars = Array.isArray(evidence?.marketDailyBars) ? evidence.marketDailyBars : [];
  const styleMarketDailyBars = Array.isArray(evidence?.styleMarketDailyBars) ? evidence.styleMarketDailyBars : null;
  const corporateActions = replay.corporateActions ?? new Map();
  const segmentDates = new Set(series.slice(warmup).map(bar => bar.date));
  const corporateActionCount = [...corporateActions.keys()].filter(date => segmentDates.has(date)).length;
  const factors = series.map((_, i) => i < warmup
    ? null : prepareDailyStrategyFactors(pointInTimeAdjustedWindow(series, i, corporateActions, 120), marketDailyBars, styleMarketDailyBars));
  const firstUnverified = [...replay.days].find(([, value]) => value.unexplained)?.[0];
  const warning = [
    series.length < original.length ? '日 K 存在缺行或价格口径断点，仅模拟可核验区间 ' +
      series[0].date + ' 至 ' + series.at(-1).date + (firstUnverified ? '（' + firstUnverified + ' 缺少可核验除权权益或价格证据）' : '') : '',
    evidence?.historicalExcludedThrough ? `历史除权参考前收待核验，已排除 ${evidence.historicalExcludedThrough} 及更早日 K` : '',
    evidence?.archiveLimited
      ? `${evidence.archiveUnavailableThrough ? evidence.archiveUnavailableThrough + ' 的远端日 K 未能核验' : '日 K 覆盖不足'}，本次只回测已核验的近窗`
      : '',
    evidence?.benchmarkArchiveLimited ? '上证基准日 K 未覆盖本次回测区间，结果暂不可绑定' : ''
  ].filter(Boolean).join('。');
  return {
    series, factors, warmup, warning, availableDays: original.length, corporateActions, corporateActionCount,
    displayScale: buildDisplayScale(series, corporateActions),
    benchmark: buyAndHoldSeries(series.slice(warmup), corporateActions)
  };
}

function requireDailyHistory(bars) {
  if (bars.length < MIN_BACKTEST_BARS) {
    throw new AppError(`可用历史K线不足（需至少 ${MIN_BACKTEST_BARS} 个连续交易日，当前最长连续段仅 ${bars.length} 个）`, {
      code: 'insufficient_history',
      status: 400
    });
  }
}

/** 只有样本内资格影响排名，样本外缺证仅撤销诊断与绑定。 */
export function selectInSampleWinner(strategies, canCompare) {
  const valid = strategies.filter(s => !s.inSampleUnavailableReason && Number.isFinite(s.inSampleRankScore))
    .sort((a, b) => b.inSampleRankScore - a.inSampleRankScore);
  const winner = canCompare && valid.length >= 2 && valid[0].inSampleRankScore > valid[1].inSampleRankScore;
  return { comparableCount: valid.length, bestStrategyId: winner ? valid[0].strategyId : null };
}

/** 每次交付或撤证后重新计算徽标，不改动体检缓存。 */
export function summarizeStrategies(rows, canCompare) {
  const result = selectInSampleWinner(rows, canCompare);
  const strategies = rows.map(s => ({ ...s,
    oosStatus: classifyOosStatus(s, { isBest: s.strategyId === result.bestStrategyId })
  }));
  return { ...result, strategies };
}

/** 统一样本内评分，离线对照与产品排名共用权重和取整规则。 */
export const rankScore = r => Math.round((r.isSharpe * 25 + r.isExcessReturnPct * 0.6 - r.isMaxDrawdownPct * 0.4) * 1000);

/** 对比日线策略，共享截至各信号日的指标，按样本内结果排序。 */
export function compareAllStrategies({ bars, rawBars = null, historyEvidence = {}, symbol,
  name, initialCapital = 100_000, commissionRate = DEFAULT_COMMISSION_RATE, minCommission = DEFAULT_MIN_COMMISSION,
  slippageRate = DEFAULT_SLIPPAGE_RATE, includeChart = false, includeTrace = false }) {
  const preparedMarket = prepareDailyMarket(bars, rawBars, historyEvidence, symbol.kind);
  const { series, factors, warmup, availableDays } = preparedMarket;
  const coverage = decisionCoverage(series.slice(warmup), (_, i) => Boolean(factors[i + warmup]));
  const results = BACKTEST_STRATEGIES.map(strategy => runBacktest({
    bars, rawBars, symbol, strategyId: strategy.id, initialCapital, commissionRate, minCommission, slippageRate, preparedMarket, includeChart, includeTrace
  }));

  // 严格只用前 70% 样本内指标（isSharpe / isExcessReturnPct / isMaxDrawdownPct）评出最优，绝不泄露后 30% 样本外
  const comparable = results.filter(result => !result.inSampleUnavailableReason);
  const ranked = coverage.canRank ? comparable.sort((a, b) => rankScore(b) - rankScore(a)) : comparable;

  const best = ranked[0] ?? results[0];
  const tied = ranked.filter(r => rankScore(r) === rankScore(best));
  const ordered = ranked.concat(results.filter(r => r.inSampleUnavailableReason))
    .map(r => ({ ...r, inSampleRankScore: r.inSampleUnavailableReason ? null : rankScore(r) }));
  const summary = summarizeStrategies(ordered, coverage.canRank);
  const uniqueBest = summary.bestStrategyId !== null;
  let diagnosis = '';
  if (!coverage.canRank) {
    diagnosis = '样本内缺少已完成指标预热且可核验的决策日，策略暂无法比较。';
  } else if (ranked.length < 2) {
    diagnosis = '可参与样本内比较的策略不足两套，无法选出最优策略。';
  } else if (tied.length > 1) {
    diagnosis = tied.length === ranked.length ? '所有策略的样本内评分无差异，无法选出最优策略。'
      : `${tied.length} 套策略样本内评分并列第一，无法选出唯一最优策略。`;
    if (ranked.every(r => !r.comparisonUnavailableReason && r.excessReturnPct === 0)) diagnosis += '所有参评策略的区间收益均与买入持有持平。';
  } else if (best.comparisonUnavailableReason) {
    diagnosis = `「${best.strategyName}」样本内评分最高，样本内收益 ${fmtSign(best.isReturnPct)}%。全区间量价证据不完整，暂不可绑定。`;
  } else if (best.excessReturnPct === 0) {
    diagnosis = `「${best.strategyName}」样本内评分最高，区间收益 ${fmtSign(best.totalReturnPct)}%，与买入持有持平。`;
  } else if (best.excessReturnPct > 0 && best.sharpe >= 0.4) {
    diagnosis = `在近 ${best.tradingDays} 个交易日实测中，「${best.strategyName}」综合表现最优：收益 ${fmtSign(best.totalReturnPct)}%（跑赢买入持有 ${fmtSign(best.excessReturnPct)}%），最大回撤 ${best.maxDrawdownPct}%，夏普 ${best.sharpe}，近 30% 样本外收益 ${fmtSign(best.oosReturnPct)}%。`;
  } else if (best.excessReturnPct > 0) {
    diagnosis = `「${best.strategyName}」相对跑赢买入持有（收益 ${fmtSign(best.totalReturnPct)}% vs 基准 ${fmtSign(best.benchmarkReturnPct)}%，超额 ${fmtSign(best.excessReturnPct)}%，最大回撤 ${best.maxDrawdownPct}%），但夏普比率(${best.sharpe})偏一般，实盘建议结合大盘状态与止损纪律使用。`;
  } else if (best.maxDrawdownPct < 15 && best.totalReturnPct > 0) {
    diagnosis = `「${best.strategyName}」回撤控制较好（收益 ${fmtSign(best.totalReturnPct)}%，最大回撤仅 ${best.maxDrawdownPct}%），适合风控优先的节奏，但未跑赢单边持有基准(${fmtSign(best.benchmarkReturnPct)}%)。`;
  } else {
    diagnosis = `「${best.strategyName}」样本内评分最高，区间扣费后收益 ${fmtSign(best.totalReturnPct)}%，跑输买入持有（基准 ${fmtSign(best.benchmarkReturnPct)}%，超额 ${fmtSign(best.excessReturnPct)}%）。`;
  }
  if (best.sizingNote) {
    diagnosis = `${diagnosis}（注：${best.sizingNote}）`;
  }
  if (best.accountingWarning) {
    diagnosis = `${diagnosis}（数据核验提示：${best.accountingWarning}）`;
  }
  diagnosis += `（可核验区间覆盖 ${series.length}/${availableDays} 根日K，其中 ${coverage.usableSignalDays} 日指标预热完成）`;

  return {
    symbol,
    name: name || symbol.code,
    period: { startDate: best.startDate, endDate: best.endDate, tradingDays: best.tradingDays },
    costs: { initialCapital, commissionRate, minCommission, slippageRate, stampDutyRate: stampDutyRateFor(symbol.kind) },
    sizingNote: best.sizingNote,
    accountingWarning: best.accountingWarning,
    historyCoverage: { selectedBars: series.length, availableBars: availableDays, ...coverage, canCompare: coverage.canRank, canRank: uniqueBest },
    bestStrategyId: summary.bestStrategyId,
    diagnosis,
    results: summary.strategies,
    ...(includeChart ? { chart: buildChartPayload(preparedMarket, best?.inSampleEnd, priceTick(symbol.kind)) } : {})
  };
}

/** 用已核验的日线指标判断单标策略进出场，未知策略保持观望。 */
export function evaluateStrategySignal(strategyId, subBars, subCloses, holding, rsrs, holdDays, ctx = {}) {
  const last = subBars[subBars.length - 1];
  const prev = subBars[subBars.length - 2];
  const factors = ctx.preparedFactors;
  const ma20 = factors ? factors.ma20 : sma(subCloses, 20);
  const ma20Prev = factors ? factors.ma20Prev : sma(subCloses.slice(0, -5), 20);
  const ma60 = factors ? factors.ma60 : sma(subCloses, 60);
  const dayRet = prev?.close > 0 ? (last.close - prev.close) / prev.close : 0;

  if (strategyId === 'atr_vol_trend') {
    const vp = factors?.styleVp ?? calcVolumePriceFactors(subBars, { strict: true });
    const gate = factors?.styleGate;
    const kf = factors ? factors.kf : calcKalmanTrend(subCloses);

    if (holding) {
      if (gate?.state === 'bear_weak' && ma20 != null && last.close < ma20) {
        return { action: 'sell', reason: gate.shSystemicCrash ? '沪指系统性放量暴跌兜底熔断且个股失守MA20，防守离场' : '风格基准大盘转空且个股失守MA20，防守离场' };
      }
      if (vp.volReady && holdDays >= 2 && (ctx.unrealized ?? 0) >= 0.04 && vp.volRatio20 >= 1.8 && vp.clv <= 0.35 && !ctx.trimmedOnce) {
        return { action: 'sell_half', reason: `高位放量滞涨(量比${vp.volRatio20}，CLV=${vp.clv})先减半锁盈，剩余仓位由吊灯止盈跟踪`, executionReason: '高位放量滞涨减半锁盈' };
      }
      return { action: 'hold' };
    }

    if (!gate?.available || !vp.volReady || ma20 == null || vp.vwap20 == null ||
        gate.state === 'bear_weak' || dayRet >= 0.06 || !(calcChandelierAtr(subBars) > 0)) return { action: 'hold' };
    if (!(gate.rs20 > -0.02 || gate.rs5 > 0.01)) return { action: 'hold' };
    const trendUp = last.close > ma20 && last.close >= vp.vwap20 && (ma20Prev == null || ma20 >= ma20Prev * 0.998);
    if (!trendUp) return { action: 'hold' };

    const vol20 = factors?.realizedVol20;
    const wVol = vol20 == null ? 0.6 : Math.max(0.25, Math.min(1, 0.18 / vol20));
    const positionScale = +Math.min(wVol, gate.positionScale).toFixed(4);
    const volPct = vol20 > 0 ? `${(vol20 * 100).toFixed(1)}%` : '--';

    const momentumReady = (rsrs && rsrs.rightSkewScore >= 0.45) || (kf && kf.velocityPct >= 0.18);
    if (gate.state === 'bull_expand' && vp.volRatio20 >= 1.25 && vp.clv >= 0.60 && (vp.obvRising || vp.obvBreakout) && momentumReady) {
      return {
        action: 'buy',
        positionScale,
        reason: `风格大盘多头 + 放量突破(量比${vp.volRatio20}，CLV=${vp.clv}，20日波动${volPct}，定仓${Math.round(positionScale * 100)}%)`
      };
    }

    const nearPullback = last.close >= ma20 * 0.995 && last.close <= ma20 * 1.035;
    if ((gate.state === 'bull_expand' || gate.state === 'range_shrink') &&
        nearPullback && vp.volRatio20 <= 0.85 && vp.clv >= 0.55 && gate.rsRising) {
      return {
        action: 'buy',
        positionScale,
        reason: `风格大盘非空 + 缩量回踩企稳(量比${vp.volRatio20}，CLV=${vp.clv}，20日波动${volPct}，定仓${Math.round(positionScale * 100)}%)`
      };
    }
    return { action: 'hold' };
  }

  if (strategyId === 'vp_mean_reversion') {
    const vp = factors?.vp ?? calcVolumePriceFactors(subBars);
    const gate = factors?.marketGate;
    const boll = factors ? factors.boll : calcBollinger(subCloses, 20, 2);
    const rsi6 = factors ? factors.rsi6 : calcRSI(subCloses, 6);
    if (holding) {
      if ((boll && boll.percentB >= 0.75) || (rsi6 != null && rsi6 >= 72)) {
        return { action: 'sell', reason: `量价均值回归兑现(%B=${boll?.percentB ?? '--'}, RSI6=${rsi6 ?? '--'})` };
      }
      if (vp.volReady && (ctx.unrealized ?? 0) >= 0.035 && vp.volRatio20 >= 1.6 && vp.clv <= 0.38) {
        return { action: 'sell', reason: `反弹遇放量上影抛压(量比${vp.volRatio20}，CLV=${vp.clv})落袋` };
      }
      if (gate?.state === 'bear_weak' && ((ctx.unrealized ?? 0) > 0.01 || dayRet <= -0.02)) {
        return { action: 'sell', reason: '大盘量价转空，均值回归防守平仓' };
      }
      if (holdDays >= 7 && (ctx.unrealized ?? 0) < 0.015) {
        return { action: 'sell', reason: `时间止损：持有满 ${holdDays} 日未脱离成本区` };
      }
      return { action: 'hold' };
    }

    if (!gate?.available || gate.state === 'bear_weak' || !boll || rsi6 == null || !vp.volReady) return { action: 'hold' };
    if (boll.percentB <= 0.16 && rsi6 <= 30) {
      const shrinkStabilize = vp.volRatio20 <= 0.75 && vp.clv >= 0.45;
      const panicWashout = vp.volRatio20 >= 1.35 && vp.clv >= 0.65;
      const obvDiv = vp.obvBullDiv && vp.clv >= 0.5;
      if (shrinkStabilize || panicWashout || obvDiv) {
        const tag = shrinkStabilize ? `地量企稳(量比${vp.volRatio20})` : panicWashout ? `放量探底出清(量比${vp.volRatio20}, CLV=${vp.clv})` : 'OBV量价底背离';
        return {
          action: 'buy',
          positionScale: gate.state === 'bull_expand' ? 1 : 0.6,
          reason: `超卖(%B=${boll.percentB}, RSI6=${rsi6}) + ${tag}（新仓资金上限 ${gate.state === 'bull_expand' ? 100 : 60}%）`
        };
      }
    }
    return { action: 'hold' };
  }

  if (strategyId === 'asymmetric_reentry') {
    const hmm = factors ? factors.hmm : detectMarketRegimeHMM(subBars);
    const kf = factors ? factors.kf : calcKalmanTrend(subCloses);
    const boll = factors ? factors.boll : calcBollinger(subCloses, 20, 2);
    const rsi6 = factors ? factors.rsi6 : calcRSI(subCloses, 6);
    const aboveMA60 = !ma60 || last.close >= ma60 * 0.985;
    const hiLo = last.high - last.low;
    const upperShadow = hiLo > 0 ? (last.high - Math.max(last.open, last.close)) / hiLo : 0;

    if (holding) {
      // 恐慌下跌态 + 动能破位：立即防守清仓
      if (hmm.state === 'downtrend' && ((rsrs && rsrs.rightSkewScore <= -0.45) || (kf && kf.velocityPct <= -0.25))) {
        return { action: 'sell', reason: '宽卖防守：切入下跌态且动能破位' };
      }
      // 宽卖机制：浮盈状态下遇短期过热/冲高长上影，震荡态全清等回接，趋势态先减半防卖飞
      const overheated = (rsi6 != null && rsi6 >= 72) || (boll && boll.percentB >= 0.84) || (ctx.unrealized >= 0.04 && upperShadow >= 0.48 && dayRet > 0);
      if (holdDays >= 2 && ctx.unrealized >= 0.025 && overheated) {
        if (hmm.state === 'trend_up' && !ctx.trimmedOnce) {
          const profit = `（浮盈+${(ctx.unrealized * 100).toFixed(1)}%）`;
          return { action: 'sell_half', reason: `趋势态高抛减半${profit}，留底仓跟追踪止盈`,
            executionReason: `趋势态冲高止盈${profit}` };
        }
        if (hmm.state !== 'trend_up') {
          return { action: 'sell', reason: `震荡态宽卖止盈（浮盈+${(ctx.unrealized * 100).toFixed(1)}%），等待低吸接回` };
        }
      }
      if (holdDays >= 2 && rsrs && rsrs.rightSkewScore <= -0.6) {
        return { action: 'sell', reason: `RSRS转弱(${rsrs.rightSkewScore})果断离场` };
      }
      return { action: 'hold' };
    }

    // 空仓状态：下跌态严控不接飞刀
    if (hmm.state === 'downtrend') return { action: 'hold' };

    const reentryType = evaluatePostSaleReentry({
      price: last.close, lastSellPrice: ctx.lastSellPrice, barsSinceSell: ctx.barsSinceSell,
      regime: hmm.state, ma60, bollB: boll?.percentB, rsi6, rsrsScore: rsrs?.rightSkewScore,
      kalmanVelocity: kf?.velocityPct, dayReturn: dayRet
    });
    if (reentryType === 'dip_reentry') {
      const vsSellPct = ((last.close / ctx.lastSellPrice - 1) * 100).toFixed(1);
      return { action: 'buy', reentryType, reason: `低位折价接回（较卖价${vsSellPct}%企稳）` };
    }
    if (reentryType === 'breakout_reentry') {
      return { action: 'buy', reentryType, reason: `右侧趋势纠错接回（RSRS=${rsrs.rightSkewScore}）` };
    }

    // 常规严格入场（严买：趋势共振 或 顺大势深回踩）
    if (hmm.state === 'trend_up' && aboveMA60 && rsrs && rsrs.rightSkewScore >= 0.65 && kf && kf.velocityPct >= 0.18 && dayRet < 0.06) {
      return { action: 'buy', reason: `严买趋势共振：RSRS(${rsrs.rightSkewScore}) + 卡尔曼(+${kf.velocityPct}%)` };
    }
    if (hmm.state === 'range' && aboveMA60 && (!rsrs || rsrs.rightSkewScore > -0.4) && boll && rsi6 != null && boll.percentB <= 0.12 && rsi6 <= 28) {
      return { action: 'buy', reason: `严买震荡低吸：布林%B=${boll.percentB}, RSI6=${rsi6}` };
    }
    return { action: 'hold' };
  }

  if (strategyId === 'boll_top_bottom_v2') {
    const v2 = factors?.bollV2 ?? calcBollTopBottomV2(subBars);
    if (!v2?.ready) return { action: 'hold' };
    if (holding) {
      if (v2.sell1) {
        return { action: 'sell', reason: `布林顶底 2.0 SELL1：跌回布林上轨下方(%B ${v2.prevBollB}→${v2.bollB})，冲高落袋` };
      }
      if (v2.sell2) {
        return { action: 'sell', reason: `布林顶底 2.0 SELL2：跌破布林中轨(%B ${v2.prevBollB}→${v2.bollB})，防守离场` };
      }
      return { action: 'hold' };
    }
    if (v2.buy1) {
      return { action: 'buy', reason: `布林顶底 2.0 BUY1：上穿布林下轨(%B ${v2.prevBollB}→${v2.bollB})且 MACD 走强(${v2.macd})` };
    }
    if (v2.buy2) {
      return { action: 'buy', reason: `布林顶底 2.0 BUY2：突破布林中轨(%B ${v2.prevBollB}→${v2.bollB}) + OBV 站上 30日均线 + MACD 走强(${v2.macd})` };
    }
    return { action: 'hold' };
  }

  return { action: 'hold' };
}

function fmtSign(v) {
  return `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}`;
}
