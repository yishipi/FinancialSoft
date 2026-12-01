import { buyAndHoldSeries, computePerformanceStats, decisionCoverage, downsampleCurve } from './backtestMetrics.js';
import { pointInTimeAdjustedWindow, prepareDailyReplay, selectReplaySegment } from './market/replay.js';
import { openingFillPrice } from './market/exchangeRules.js';
import { calcBollinger, calcRSI, sma } from './indicators.js';
import { AppError } from './input.js';
import { atrStopThreshold, evaluatePostSaleReentry, STOP_LOSS_COOLDOWN_DAYS, trailingDrawdownThreshold, upgradeExitOrder } from './positionRisk.js';
import {
  calcDTWAnalogues,
  calcDualThrust,
  calcKalmanTrend,
  detectMarketRegimeHMM
} from './shortTermMath.js';

import { calcVolumePriceFactors, prepareDailyStrategyFactors } from './strategyFactors.js';
import { affordableBuyShares, halfSaleShares, saleFee, settleSale, stampDutyRateFor, tradeFee } from './tradingCosts.js';

export const BACKTEST_WARMUP = 60;
export const MIN_BACKTEST_BARS = 75;

export const BACKTEST_STRATEGIES = [
  { id: 'market_vp_trend', name: '大盘量价闸门 + 个股量价共振', description: '大盘量价三态总闸过滤系统性下跌风险（空头关闸、震荡降仓至60%），叠加个股相对强弱 RS、20日量价成本线 VWAP、OBV 与缩量回踩/放量突破共振' },
  { id: 'vp_mean_reversion', name: '量价确认均值回归', description: '在大盘非放量破位前提下，仅于布林/RSI 超卖叠加地量缩量企稳、放量探底长下影或 OBV 底背离时低吸，并配 7 日时间止损防下跌中继接飞刀' },
  { id: 'asymmetric_reentry', name: '宽卖严买 + 卖后回接 V3', description: '针对 A 股高波动设计：震荡冲高果断落袋、趋势态先减半防卖飞，卖后自动盯「折价企稳低吸」与「右侧突破纠错」双路径接回' },
  { id: 'adaptive_short', name: 'HMM 自适应短线组合 V2', description: 'MA60趋势锚 + HMM状态机（趋势态RSRS+卡尔曼共振，震荡态仅顺大势低吸，下跌态严格空仓）+ 移动追踪止盈与止损冷却' },
  { id: 'rsrs', name: 'RSRS 右偏修正斜率', description: '光大金工经典择时：高低价回归斜率右偏标准分 >0.7 买入，<-0.65 或移动止盈离场' },
  { id: 'dual_thrust', name: 'Dual Thrust T+1 改良版', description: '前 5 日波幅通道 + MA20 趋势过滤 + 防单日暴涨追高 + 移动追踪止盈，专为 A 股 T+1 降换手优化' },
  { id: 'kalman_dtw', name: '卡尔曼滤波 + DTW 形态', description: '卡尔曼趋势速度向上且历史 DTW 相似形态 3 日胜率占优时介入，趋势转负或移动止盈离场' },
  { id: 'mean_reversion', name: '布林/RSI 短线均值回归', description: '捕捉短期情绪超卖（布林下轨 + RSI6 超卖）反弹，回到中上轨或止损线离场' }
];
export const BACKTEST_BOUND_IDS = new Set(BACKTEST_STRATEGIES.map(strategy => strategy.id));

export { clampToExchangeLimits, getExchangeLimitPrices, isLimitUpPrice, isLimitDownPrice } from './market/exchangeRules.js';
export { affordableBuyShares };

/** 用截至信号日的指标生成决策，按真实次日开盘价与 T+1 规则撮合。 */
export function runBacktest({
  bars, rawBars = null, historyEvidence = {}, symbol, strategyId, initialCapital = 100_000,
  commissionRate = 0.00025, slippageRate = 0.001, stopLossPct = 0.065,
  trailingActivatePct = 0.08, trailingDrawdownPct = 0.075, preparedMarket
}) {
  const market = preparedMarket ?? prepareDailyMarket(bars, rawBars, historyEvidence, symbol.kind);
  const { series, factors, benchmark, warmup, corporateActions, corporateActionCount = 0 } = market;
  const stampDutyRate = stampDutyRateFor(symbol.kind);
  const fractional = symbol.kind === 'index';
  const baseSizingNote = fractional ? '指数标的按净值比例模拟（免征印花税）' : '按各笔成交价和含费现金计算可买数量，资金不足时跳过该笔委托';
  const sizingNote = corporateActionCount > 0
    ? `${baseSizingNote}；已按核验除权记录复原 ${corporateActionCount} 次分红/送转现金流`
    : baseSizingNote;
  const meta = BACKTEST_STRATEGIES.find(strategy => strategy.id === strategyId);

  let cash = initialCapital;
  let shares = 0;
  let entryPrice = 0;
  let entryIdx = -1;
  let entryCost = 0;
  let peakValue = 0;
  let trimmedOnce = false;
  let cooldownUntil = -1;
  let lastSellPrice = 0;
  let lastSellIdx = -1;
  let pending = null;
  let totalFees = 0;
  const trades = [];
  const curve = [];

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
          entryPrice = Math.max(0.001, entryPrice - corpEvent.dividend);
        }
        if (corpEvent.splitRatio > 1) {
          const rawShares = shares * corpEvent.splitRatio;
          const nextShares = fractional ? rawShares : Math.floor(rawShares);
          const leftover = rawShares - nextShares;
          if (leftover > 1e-8) {
            const cashOut = leftover * corpEvent.exRightPrevClose;
            cash += cashOut;
            const keepRatio = nextShares / rawShares;
            entryCost = Math.max(1e-6, entryCost * keepRatio);
            peakValue *= keepRatio;
          }
          shares = nextShares;
          entryPrice = entryPrice / corpEvent.splitRatio;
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
        pending = null;
        if (fill != null) {
          const budget = positionScale > 0 && positionScale < 1 ? cash * positionScale : cash;
          const qty = affordableBuyShares(budget, fill, commissionRate, fractional, symbol);
          if (qty > 0) {
            const gross = qty * fill;
            const fee = tradeFee(gross, commissionRate);
            entryCost = gross + fee;
            cash = Math.max(0, cash - entryCost);
            shares = qty;
            entryPrice = fill;
            peakValue = entryCost;
            entryIdx = i;
            totalFees += fee;
            trimmedOnce = false;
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
        const fee = saleFee(cash, gross, commissionRate, stampDutyRate);
        const sale = settleSale(gross, fee, entryCost, fraction);
        cash = cash + gross - fee;
        totalFees += fee;
        trades.push({
          entryDate: series[entryIdx].date, entryPrice: +entryPrice.toFixed(3),
          exitDate: bar.date, exitPrice: +fill.toFixed(3), shares: fractional ? +qty.toFixed(2) : qty,
          holdDays: i - entryIdx, returnPct: +sale.returnPct.toFixed(2), netPnl: +sale.netPnl.toFixed(2), reason
        });
        lastSellPrice = fill;
        lastSellIdx = i;
        shares = remainingShares;
        entryCost = sale.remainingCost;
        peakValue *= 1 - fraction;
        trimmedOnce = shares > 0;
        if (!shares && pending.isStopLoss) cooldownUntil = i + STOP_LOSS_COOLDOWN_DAYS;
        pending = null;
      }
    }

    const holding = shares > 0;
    const value = shares * bar.close;
    if (holding && bar.volume > 0) peakValue = Math.max(peakValue, shares * bar.high);
    curve.push({ date: bar.date, equity: cash + value, benchmark: initialCapital * benchmark[i - warmup], holding });
    if (i === series.length - 1) continue;

    const preparedFactors = factors[i];
    const unrealized = holding ? value / entryCost - 1 : 0;
    if (holding) {
      const maxGain = peakValue / entryCost - 1;
      const drawdown = (peakValue - value) / peakValue;
      const trail = trailingDrawdownThreshold(maxGain, trailingActivatePct, trailingDrawdownPct);
      if (unrealized <= -atrStopThreshold(preparedFactors?.atr, entryCost / shares, stopLossPct)) {
        pending = upgradeExitOrder(pending, { side: 'sell', reason: `触发动态止损(${(unrealized * 100).toFixed(1)}%)`, isStopLoss: true });
      } else if (trail != null && drawdown >= trail) {
        pending = upgradeExitOrder(pending, { side: 'sell', reason: `移动追踪止盈（最高+${(maxGain * 100).toFixed(1)}%，回撤${(drawdown * 100).toFixed(1)}%）` });
      }
    }
    if (pending?.side === 'sell' || !preparedFactors || (!holding && i < cooldownUntil)) continue;
    const signal = evaluateStrategySignal(strategyId, preparedFactors.subBars, preparedFactors.subCloses,
      holding, preparedFactors.rsrs, holding ? i - entryIdx : 0, {
        preparedFactors, unrealized, trimmedOnce, lastSellPrice, barsSinceSell: lastSellIdx >= 0 ? i - lastSellIdx : 999
      });
    if (holding ? ['sell', 'sell_half'].includes(signal.action) : signal.action === 'buy') {
      pending = upgradeExitOrder(pending, {
        side: signal.action,
        reason: signal.executionReason ?? signal.reason,
        positionScale: signal.positionScale
      });
    }
  }

  const metrics = computePerformanceStats(curve, trades, initialCapital);
  const last = series.at(-1);
  return {
    strategyId, strategyName: meta?.name ?? strategyId, description: meta?.description ?? '',
    startDate: series[warmup].date, endDate: last.date, tradingDays: series.length - warmup,
    sizingNote, sizingMode: fractional ? 'fractional' : 'whole_lot', fractionalSizing: fractional,
    accountingWarning: market.warning,
    ...metrics, totalFees: +totalFees.toFixed(2),
    openPosition: shares > 0 ? {
      shares: fractional ? +shares.toFixed(2) : shares, entryDate: series[entryIdx].date, entryPrice: +entryPrice.toFixed(3), lastPrice: last.close
    } : null,
    equityCurve: downsampleCurve(curve), trades: trades.slice(-40).reverse()
  };
}

/** 模拟从空仓开始，指标只使用截至信号日的时点口径日 K，并按核验除权事件复原分红送转。 */
function prepareDailyMarket(bars, rawBars, evidence, kind) {
  const original = rawBars ?? bars;
  const replay = prepareDailyReplay({ ...evidence, rawBars: original, adjustedBars: rawBars ? bars : original, kind, allowCorporateActions: true });
  const series = selectReplaySegment(original, replay, segment => segment.length >= MIN_BACKTEST_BARS);
  requireDailyHistory(series);
  const warmup = BACKTEST_WARMUP;
  const marketDailyBars = Array.isArray(evidence?.marketDailyBars) ? evidence.marketDailyBars : [];
  const corporateActions = replay.corporateActions ?? new Map();
  const segmentDates = new Set(series.slice(warmup).map(bar => bar.date));
  const corporateActionCount = [...corporateActions.keys()].filter(date => segmentDates.has(date)).length;
  const factors = series.map((_, i) => i < warmup || i === series.length - 1
    ? null : prepareDailyStrategyFactors(pointInTimeAdjustedWindow(series, i, corporateActions, 120), marketDailyBars));
  const warning = [
    series.length < original.length ? '日 K 存在缺行或价格口径断点，仅模拟可核验的连续区间' : '',
    evidence?.historicalExcludedThrough ? `历史除权参考前收待核验，已排除 ${evidence.historicalExcludedThrough} 及更早日 K` : ''
  ].filter(Boolean).join('。');
  return {
    series, factors, warmup, warning, availableDays: original.length, corporateActions, corporateActionCount,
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

/** 对比日线策略，共享截至各信号日的指标，按样本内结果排序。 */
export function compareAllStrategies({ bars, rawBars = null, historyEvidence = {}, symbol,
  name, initialCapital = 100_000, commissionRate = 0.00025, slippageRate = 0.001 }) {
  const preparedMarket = prepareDailyMarket(bars, rawBars, historyEvidence, symbol.kind);
  const { series, factors, warmup, availableDays } = preparedMarket;
  const coverage = decisionCoverage(series.slice(warmup), (_, i) => Boolean(factors[i + warmup]));
  const results = BACKTEST_STRATEGIES.map(strategy => runBacktest({
    bars, rawBars, symbol, strategyId: strategy.id, initialCapital, commissionRate, slippageRate, preparedMarket
  }));

  // 严格只用前 70% 样本内指标（isSharpe / isExcessReturnPct / isMaxDrawdownPct）评出最优，绝不泄露后 30% 样本外
  const rankScore = r => Math.round((r.isSharpe * 25 + r.isExcessReturnPct * 0.6 - r.isMaxDrawdownPct * 0.4) * 1000);
  const ranked = coverage.canRank ? results.slice().sort((a, b) => rankScore(b) - rankScore(a)) : results;

  const best = ranked[0];
  const tied = ranked.filter(r => rankScore(r) === rankScore(best));
  const uniqueBest = coverage.canRank && tied.length === 1;
  let diagnosis = '';
  if (!coverage.canRank) {
    diagnosis = '样本内缺少已完成指标预热且可核验的决策日，策略暂无法比较。';
  } else if (tied.length > 1) {
    diagnosis = tied.length === ranked.length ? '所有策略的样本内评分无差异，无法选出最优策略。'
      : `${tied.length} 套策略样本内评分并列第一，无法选出唯一最优策略。`;
    if (ranked.every(r => r.excessReturnPct === 0)) diagnosis += '所有策略的区间收益均与买入持有持平。';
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
    costs: { initialCapital, commissionRate, slippageRate, stampDutyRate: stampDutyRateFor(symbol.kind) },
    sizingNote: best.sizingNote,
    accountingWarning: best.accountingWarning,
    historyCoverage: { selectedBars: series.length, availableBars: availableDays, ...coverage, canCompare: coverage.canRank, canRank: uniqueBest },
    bestStrategyId: uniqueBest ? best.strategyId : null,
    diagnosis,
    results: ranked
  };
}

export function evaluateStrategySignal(strategyId, subBars, subCloses, holding, rsrs, holdDays, ctx = {}) {
  const last = subBars[subBars.length - 1];
  const prev = subBars[subBars.length - 2];
  const prevCompleted = subBars.slice(0, -1);
  const factors = ctx.preparedFactors;
  const ma10 = factors ? factors.ma10 : sma(subCloses, 10);
  const ma20 = factors ? factors.ma20 : sma(subCloses, 20);
  const ma20Prev = factors ? factors.ma20Prev : sma(subCloses.slice(0, -5), 20);
  const ma60 = factors ? factors.ma60 : sma(subCloses, 60);
  const dayRet = prev?.close > 0 ? (last.close - prev.close) / prev.close : 0;

  if (strategyId === 'market_vp_trend') {
    const vp = factors?.vp ?? calcVolumePriceFactors(subBars);
    const gate = factors?.marketGate ?? { available: false, state: 'neutral', positionScale: 1, rs20: null, rs5: null };
    const kf = factors ? factors.kf : calcKalmanTrend(subCloses);
    if (!vp?.volReady || ma20 == null || vp.vwap20 == null) return { action: 'hold' };

    if (holding) {
      if (gate.state === 'bear_weak' && (last.close < vp.vwap20 || last.close < ma20 || (rsrs && rsrs.rightSkewScore <= -0.45))) {
        return { action: 'sell', reason: '大盘量价转空且个股失守量价成本线/MA20，防守离场' };
      }
      if (holdDays >= 2 && (ctx.unrealized ?? 0) >= 0.03 && vp.volRatio20 >= 1.75 && vp.clv <= 0.35) {
        if (!ctx.trimmedOnce && gate.state === 'bull_expand') {
          return { action: 'sell_half', reason: `高位放量滞涨(量比${vp.volRatio20}，收盘位${vp.clv})先减半锁盈`, executionReason: '高位放量滞涨减半锁盈' };
        }
        return { action: 'sell', reason: `高位放量滞涨/上影出货(量比${vp.volRatio20}，收盘位${vp.clv})离场` };
      }
      if (holdDays >= 2 && last.close < vp.vwap20 * 0.99 && last.close < ma20 && vp.volRatio20 >= 1.15) {
        return { action: 'sell', reason: `放量跌破20日量价成本线(${vp.vwap20.toFixed(2)})与MA20` };
      }
      if (holdDays >= 3 && ((rsrs && rsrs.rightSkewScore <= -0.65) || (kf && kf.velocityPct <= -0.32 && last.close < ma20))) {
        return { action: 'sell', reason: '个股趋势动能明显转弱离场' };
      }
      return { action: 'hold' };
    }

    if (gate.state === 'bear_weak' || dayRet >= 0.065) return { action: 'hold' };
    const rsSupported = gate.rs20 == null || gate.rs20 > -0.04 || (gate.rs5 != null && gate.rs5 > 0.01);
    if (!rsSupported) return { action: 'hold' };

    const trendUp = last.close > ma20 && last.close >= vp.vwap20 && (ma20Prev == null || ma20 >= ma20Prev * 0.998);
    const momentumReady = last.close >= vp.high20 * 0.992 || (rsrs && rsrs.rightSkewScore >= 0.55) || (kf && kf.velocityPct >= 0.2);
    if (gate.state !== 'range_shrink' && trendUp && vp.volRatio20 >= 1.3 && vp.clv >= 0.62 && (vp.obvBreakout || vp.obvRising) && momentumReady) {
      return {
        action: 'buy',
        positionScale: gate.positionScale,
        reason: `大盘放量多头 + 个股放量有效突破(量比${vp.volRatio20}，CLV=${vp.clv}，站上VWAP20)`
      };
    }

    const mediumTrendOk = (!ma60 || (last.close >= ma60 * 0.985 && ma20 >= ma60 * 0.985));
    const nearSupport = last.close <= ma20 * 1.035 && last.close >= ma20 * 0.965;
    if (mediumTrendOk && nearSupport && vp.volRatio20 <= 0.78 && vp.clv >= 0.55 && dayRet >= -0.015 &&
        (!rsrs || rsrs.rightSkewScore > -0.35)) {
      return {
        action: 'buy',
        positionScale: gate.positionScale,
        reason: `大盘非空头 + 多头缩量回踩企稳(量比${vp.volRatio20}，CLV=${vp.clv}，仓位系数${Math.round(gate.positionScale * 100)}%)`
      };
    }
    return { action: 'hold' };
  }

  if (strategyId === 'vp_mean_reversion') {
    const vp = factors?.vp ?? calcVolumePriceFactors(subBars);
    const gate = factors?.marketGate ?? { available: false, state: 'neutral', positionScale: 1 };
    const boll = factors ? factors.boll : calcBollinger(subCloses, 20, 2);
    const rsi6 = factors ? factors.rsi6 : calcRSI(subCloses, 6);
    if (!boll || rsi6 == null || !vp?.volReady) return { action: 'hold' };

    if (holding) {
      if (boll.percentB >= 0.75 || rsi6 >= 72) {
        return { action: 'sell', reason: `量价均值回归兑现(%B=${boll.percentB}, RSI6=${rsi6})` };
      }
      if ((ctx.unrealized ?? 0) >= 0.035 && vp.volRatio20 >= 1.6 && vp.clv <= 0.38) {
        return { action: 'sell', reason: `反弹遇放量上影抛压(量比${vp.volRatio20}，CLV=${vp.clv})落袋` };
      }
      if (gate.state === 'bear_weak' && ((ctx.unrealized ?? 0) > 0.01 || dayRet <= -0.02)) {
        return { action: 'sell', reason: '大盘量价转空，均值回归防守平仓' };
      }
      if (holdDays >= 7 && (ctx.unrealized ?? 0) < 0.015) {
        return { action: 'sell', reason: `时间止损：持有满 ${holdDays} 日未脱离成本区` };
      }
      return { action: 'hold' };
    }

    if (gate.state === 'bear_weak') return { action: 'hold' };
    if (boll.percentB <= 0.16 && rsi6 <= 30) {
      const shrinkStabilize = vp.volRatio20 <= 0.75 && vp.clv >= 0.45;
      const panicWashout = vp.volRatio20 >= 1.35 && vp.clv >= 0.65;
      const obvDiv = vp.obvBullDiv && vp.clv >= 0.5;
      if (shrinkStabilize || panicWashout || obvDiv) {
        const tag = shrinkStabilize ? `地量企稳(量比${vp.volRatio20})` : panicWashout ? `放量探底出清(量比${vp.volRatio20}, CLV=${vp.clv})` : 'OBV量价底背离';
        return {
          action: 'buy',
          positionScale: gate.state === 'bull_expand' ? 1 : 0.6,
          reason: `超卖(%B=${boll.percentB}, RSI6=${rsi6}) + ${tag}`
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

  if (strategyId === 'rsrs') {
    if (!rsrs) return { action: 'hold' };
    if (!holding && rsrs.rightSkewScore >= 0.7 && (!ma20 || last.close >= ma20 * 0.98)) {
      return { action: 'buy', reason: `RSRS右偏分 ${rsrs.rightSkewScore} 突破买阈` };
    }
    if (holding && rsrs.rightSkewScore <= -0.65) {
      return { action: 'sell', reason: `RSRS右偏分 ${rsrs.rightSkewScore} 跌破卖阈` };
    }
    return { action: 'hold' };
  }

  // Dual Thrust T+1 改良版：引入 MA20 趋势过滤 + 屏蔽单日暴涨 >6% 衰竭追高 + 均线破位确认离场
  if (strategyId === 'dual_thrust') {
    const dt = calcDualThrust(prevCompleted, last.open, last.close, 5, 0.55, 0.55);
    if (!dt) return { action: 'hold' };
    const trendOk = (!ma20 || last.close > ma20) && (!ma20Prev || ma20 >= ma20Prev * 0.995);
    if (!holding && dt.state === 'break_up' && trendOk && dayRet < 0.06) {
      return { action: 'buy', reason: `顺势突破 Dual Thrust 上轨(${dt.upper})` };
    }
    if (holding && holdDays >= 2 && dt.state === 'break_down' && (!ma10 || last.close < ma10)) {
      return { action: 'sell', reason: `跌破 Dual Thrust 下轨(${dt.lower})与 MA10` };
    }
    return { action: 'hold' };
  }

  if (strategyId === 'kalman_dtw') {
    const kf = factors ? factors.kf : calcKalmanTrend(subCloses);
    if (!kf) return { action: 'hold' };
    if (!holding && kf.velocityPct >= 0.28) {
      const dtw = calcDTWAnalogues(subBars, 10, 12);
      // 双因子策略要求 DTW 形态样本真实存在且胜率达标，不可在无 DTW 时退化为单卡尔曼
      if (dtw && dtw.next3d.winRate >= 52) {
        return { action: 'buy', reason: `卡尔曼加速(+${kf.velocityPct}%/日) + DTW胜率${dtw.next3d.winRate}%` };
      }
    }
    if (holding && kf.velocityPct <= -0.22) {
      return { action: 'sell', reason: `卡尔曼趋势转负(${kf.velocityPct}%/日)` };
    }
    return { action: 'hold' };
  }

  if (strategyId === 'mean_reversion') {
    const boll = factors ? factors.boll : calcBollinger(subCloses, 20, 2);
    const rsi6 = factors ? factors.rsi6 : calcRSI(subCloses, 6);
    if (!boll || rsi6 == null) return { action: 'hold' };
    if (!holding && boll.percentB <= 0.12 && rsi6 <= 28) {
      return { action: 'buy', reason: `布林下轨(%B=${boll.percentB}) + RSI6=${rsi6} 超卖回归` };
    }
    if (holding && (boll.percentB >= 0.78 || rsi6 >= 74)) {
      return { action: 'sell', reason: `均值回归兑现(%B=${boll.percentB}, RSI6=${rsi6})` };
    }
    return { action: 'hold' };
  }

  // adaptive_short V2: 低换手 + MA60 中期趋势锚 + 趋势态持仓迟滞（不因单日 HMM 抖动频繁洗盘）+ 下跌态严格空仓
  const hmm = factors ? factors.hmm : detectMarketRegimeHMM(subBars);
  const kf = factors ? factors.kf : calcKalmanTrend(subCloses);
  const boll = factors ? factors.boll : calcBollinger(subCloses, 20, 2);
  const rsi6 = factors ? factors.rsi6 : calcRSI(subCloses, 6);
  const aboveMA60 = !ma60 || last.close >= ma60 * 0.985;

  if (hmm.state === 'downtrend') {
    // 恐慌下跌态：严禁新开多仓；持仓若 RSRS 破位或卡尔曼明显转弱则果断防守离场
    if (holding && ((rsrs && rsrs.rightSkewScore <= -0.5) || (kf && kf.velocityPct <= -0.28))) {
      return { action: 'sell', reason: 'HMM 恐慌下跌态 + 动能破位，防守离场' };
    }
    return { action: 'hold' };
  }

  if (hmm.state === 'trend_up') {
    if (!holding && aboveMA60 && rsrs && rsrs.rightSkewScore >= 0.6 && kf && kf.velocityPct >= 0.18 && dayRet < 0.065) {
      return { action: 'buy', reason: `HMM趋势态：RSRS(${rsrs.rightSkewScore}) + 卡尔曼(+${kf.velocityPct}%)共振` };
    }
    // 趋势持仓要求明确破位才离场，避免小幅回踩被洗出
    if (holding && holdDays >= 3 && ((rsrs && rsrs.rightSkewScore <= -0.65) || (kf && kf.velocityPct <= -0.35))) {
      return { action: 'sell', reason: 'HMM趋势态 RSRS/卡尔曼明确转弱离场' };
    }
    return { action: 'hold' };
  }

  // range 震荡态：仅在未有效跌破中期均线且 RSRS 未深度走坏时做高胜率超卖低吸
  if (!holding && aboveMA60 && (!rsrs || rsrs.rightSkewScore > -0.45) && boll && rsi6 != null && boll.percentB <= 0.12 && rsi6 <= 28) {
    return { action: 'buy', reason: `HMM震荡态顺大势低吸：布林%B=${boll.percentB}, RSI6=${rsi6}` };
  }
  if (holding && holdDays >= 2) {
    if (rsrs && rsrs.rightSkewScore <= -0.65) {
      return { action: 'sell', reason: '震荡转破位（RSRS跌破卖阈）离场' };
    }
    if (boll && (boll.percentB >= 0.85 || (rsi6 != null && rsi6 >= 78)) && (!kf || kf.velocityPct < 0.35)) {
      return { action: 'sell', reason: `HMM震荡态高抛兑现（布林%B=${boll.percentB}）` };
    }
  }
  return { action: 'hold' };
}

function fmtSign(v) {
  return `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}`;
}
