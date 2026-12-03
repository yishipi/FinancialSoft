import { buyAndHoldSeries, computePerformanceStats, decisionCoverage, downsampleCurve } from './backtestMetrics.js';
import { prepareDailyReplay } from './market/replay.js';
import { canSellOnPurchaseDay, openingFillPrice } from './market/exchangeRules.js';
import { calcBollinger, emaSeries, macdSeries, rsiSeries } from './indicators.js';
import { AppError } from './input.js';
import { aggregateIntradayByDay, buildDailyCalendar, findDailyMismatchDates, intradayCloseTimes, isIntradayBarGap, isIntradayDateGap } from './intradayKlines.js';
import { calcRSRS, detectMarketRegimeHMM } from './shortTermMath.js';
import { REENTRY_WINDOW_DAYS, STOP_LOSS_COOLDOWN_DAYS, upgradeExitOrder } from './positionRisk.js';

import { affordableBuyShares, halfSaleShares, saleFee, settleSale, stampDutyRateFor, tradeFee } from './tradingCosts.js';

export { findDailyMismatchDates, isIntradayBarGap };

/**
 * 多周期分钟级回测引擎（60m / 30m / 15m + 日线大周期过滤）：
 * - 严格零未来函数：每根分钟K对应的日线 HMM/RSRS 上下文仅使用「严格早于当日 (date < bar.date)」的已完成日K；
 *   第 i 根分钟K收盘判定信号，第 i+1 根分钟K开盘价成交。
 * - 按交易所的证券回转规则确定当日买入份额能否卖出。
 * - 真实还原盘中路径：逐根更新盘中 peakPrice，还原盘中移动止盈、硬止损、尾盘 14:30 买入与卖后盘中回接。
 */

export const INTRADAY_STRATEGIES = [
  {
    id: 'mtf_asymmetric_reentry',
    name: '多周期宽卖严买 + 盘中回接 V3',
    description: '日线 HMM/RSRS 过滤 + 分钟级分批高抛/移动止盈 + 卖后折价低吸/强势突破双路径回接'
  },
  {
    id: 'mtf_tail_momentum',
    name: '日线趋势 + 尾盘/盘中动量共振',
    description: '日线非下跌态 + 分钟级 EMA5/15 多头与 MACD 红柱放大（优先尾盘确认），跌破移动止盈/死叉次日离场'
  },
  {
    id: 'mtf_vwap_t0',
    name: '日内均价 VWAP 偏离低吸高抛',
    description: '实时计算当日累积 VWAP 均价线，日线非下跌态下盘中超卖偏离低吸、冲高偏离止盈'
  },
  {
    id: 'mtf_breakout',
    name: '日线 RSRS + 盘中 Dual Thrust 突破',
    description: '以前一日真实波幅构造盘中上下轨，叠加日线 RSRS 方向过滤捕捉盘中价格突破'
  }
];

const WARMUP_BARS = 30;
const MIN_SAMPLE_BARS = 45;

const TIMEFRAME_LABELS = {
  m60: '60分钟K + 日线共振',
  m30: '30分钟K + 日线共振',
  m15: '15分钟K + 日线共振'
};

/** 对比同一段连续且通过日 K 核验的分钟样本。 */
export function compareIntradayStrategies({
  intradayBars,
  dailyBars = [],
  rawDailyBars = [],
  marketDailyBars = [],
  holidays = [],
  historyEvidence = null,
  requireDailyBasis = rawDailyBars.length > 0,
  reconcileReport = null,
  symbol,
  name = '',
  timeframe = 'm60',
  archiveStats = null,
  initialCapital = 100_000,
  commissionRate = 0.00025,
  minCommission = 5,
  slippageRate = 0.001
}) {
  const prepared = prepareIntradayBacktest({ intradayBars, dailyBars, rawDailyBars, marketDailyBars, holidays, historyEvidence,
    requireDailyBasis, timeframe, kind: symbol.kind });
  const { intradayBars: workingBars, mismatchDates, unverifiedDates, gapTrimmed } = prepared;
  const coverage = decisionCoverage(workingBars.slice(WARMUP_BARS), (_, i) => prepared.signalReady[i + WARMUP_BARS]);
  const reconcileNotice = [
    reconcileReport?.rejectedDates?.length ? `（上游分钟 K 与不复权日 K 不符，已保留这些日期的本地归档：${reconcileReport.rejectedDates.join('、')}）` : '',
    reconcileReport?.driftDetected ? (reconcileReport.written
      ? '（已同步通过核验的分钟 K，保留更早的归档）'
      : '（上游分钟 K 疑似口径漂移，已保留原归档）') : '',
    reconcileReport?.deletedGhosts ? `（已清理 ${reconcileReport.deletedGhosts} 根本地幽灵分钟 K）` : '',
    reconcileReport?.upstreamUnavailable ? `（分钟行情在线刷新失败，使用本地至 ${workingBars.at(-1).ts} 的归档）` : ''
  ].join('');
  const mismatchNotice = mismatchDates.size
    ? `（已排除与不复权日K核对不一致的归档日：${[...mismatchDates].join('、')}，建议点击「校验并重建本地K线」）`
    : '';
  const gapNotice = (gapTrimmed
    ? `（已严禁跨缺口拼接，仅在可核验的连续区段 ${workingBars[0].date}~${workingBars[workingBars.length - 1].date} 内回测）`
    : '') + (unverifiedDates.size ? `（价格口径断点：${[...unverifiedDates].join('、')}）` : '') + mismatchNotice + reconcileNotice;

  const results = INTRADAY_STRATEGIES.map(s => simulateIntraday(prepared, {
    symbol, timeframe, strategyId: s.id, initialCapital, commissionRate, minCommission, slippageRate
  }));

  // 严格仅依据前 70% 样本内表现排名选优，后 30% 保留为独立样本外验证
  const rankScore = result => Math.round(compositeInSampleScore(result) * 1000);
  if (coverage.canRank) results.sort((a, b) => rankScore(b) - rankScore(a));
  const best = results[0];
  const uniqueBest = coverage.canRank && rankScore(best) > rankScore(results[1]);
  const uniqueDays = [...new Set(workingBars.slice(WARMUP_BARS).map(b => b.date))];
  const firstBar = workingBars[WARMUP_BARS];
  const lastBar = workingBars[workingBars.length - 1];
  const stampDutyRate = stampDutyRateFor(symbol.kind);

  const sizingNote = symbol.kind === 'index' ? '（注：指数标的按净值比例模拟，免征印花税）' : '';
  const tfLabel = TIMEFRAME_LABELS[timeframe] || timeframe;
  const archiveHint = archiveStats?.count
    ? `本地已沉淀 ${archiveStats.count} 根 ${timeframe} K线（覆盖 ${archiveStats.tradingDays} 个交易日），随着日常扫盘将自动持续扩充历史深度。`
    : '';

  const diagnosis = !coverage.canRank
    ? `样本内缺少可运行的决策点。${rawDailyBars.length ? '检查日线覆盖和分钟指标预热。' : '不复权日K缺失，日线过滤无法运行。'}${archiveHint}${gapNotice}`
    : !uniqueBest
    ? `近 ${uniqueDays.length} 个交易日（${tfLabel}）的样本内表现并列，未选出唯一领先策略。${archiveHint}${gapNotice}`
    : `${tfLabel} 精测（按前70%样本内选优）下「${best.strategyName}」领先：全期收益 ${fmtPct(best.totalReturnPct)}（基准 ${fmtPct(best.benchmarkReturnPct)}），独立后30%样本外 ${fmtPct(best.oosReturnPct)}（基准 ${fmtPct(best.oosBenchmarkPct)}），最大回撤 ${best.maxDrawdownPct}%，夏普 ${best.sharpe}，胜率 ${best.winRatePct}%（${best.tradeCount} 笔，按证券回转规则与限价撮合）。${archiveHint}${sizingNote}${gapNotice}`;

  return {
    symbol,
    name: name || symbol.code,
    timeframe,
    timeframeLabel: tfLabel,
    period: {
      startDate: firstBar.ts,
      endDate: lastBar.ts,
      tradingDays: uniqueDays.length,
      barCount: workingBars.length - WARMUP_BARS
    },
    archiveStats,
    costs: { initialCapital, commissionRate, minCommission, stampDutyRate, slippageRate },
    sizingNote,
    mismatchDates: [...mismatchDates],
    reconcileReport,
    results,
    bestStrategyId: uniqueBest ? best.strategyId : null,
    historyCoverage: { selectedBars: workingBars.length, availableBars: intradayBars.length, ...coverage,
      canCompare: coverage.canRank, canRank: uniqueBest },
    diagnosis
  };
}

/** 使用原始分钟价和仅截至上一交易日的日线指标撮合。 */
export function runIntradayBacktest({
  intradayBars,
  dailyBars = [],
  rawDailyBars = [],
  marketDailyBars = [],
  symbol,
  historyEvidence = null, holidays = [], requireDailyBasis = rawDailyBars.length > 0,
  timeframe = 'm60',
  strategyId = 'mtf_asymmetric_reentry',
  initialCapital = 100_000,
  commissionRate = 0.00025,
  minCommission = 5,
  slippageRate = 0.001
}) {
  const prepared = prepareIntradayBacktest({ intradayBars, dailyBars, rawDailyBars, marketDailyBars, holidays, historyEvidence, requireDailyBasis, timeframe, kind: symbol.kind });
  return simulateIntraday(prepared, { symbol, timeframe, strategyId, initialCapital, commissionRate, minCommission, slippageRate });
}

/** 核验连续段并准备各策略共用的只读行情与指标。 */
function prepareIntradayBacktest({ intradayBars, dailyBars, rawDailyBars, marketDailyBars, holidays, historyEvidence,
  requireDailyBasis, timeframe, kind }) {
  if (!Array.isArray(intradayBars) || intradayBars.length < MIN_SAMPLE_BARS) {
    throw new AppError('分钟级历史 K 线不足（至少需要 45 根）');
  }
  const endDate = intradayBars.at(-1).date;
  const adjusted = dailyBars.filter(bar => bar.date <= endDate);
  const raw = (rawDailyBars.length || requireDailyBasis || historyEvidence ? rawDailyBars : dailyBars)
    .filter(bar => bar.date <= endDate);
  const market = historyEvidence?.marketDailyBars ?? marketDailyBars;
  const calendar = buildDailyCalendar(adjusted, raw, market, holidays);
  const replay = prepareDailyReplay({ rawBars: raw, adjustedBars: adjusted, marketDailyBars: market, holidays, kind });
  const mismatchDates = rawDailyBars.length ? findDailyMismatchDates(intradayBars, raw, timeframe) : new Set();
  const unverifiedDates = new Set([...replay.days].filter(([, day]) => day.unexplained).map(([date]) => date));
  const rawByDate = new Map(raw.map(bar => [bar.date, bar]));
  const groups = aggregateIntradayByDay(intradayBars, timeframe);
  if (requireDailyBasis && raw.length) {
    for (const date of groups.keys()) {
      if (!rawByDate.has(date)) mismatchDates.add(date);
    }
  }
  const gapCount = intradayBars.filter((bar, i) => isIntradayBarGap(intradayBars[i - 1], bar, timeframe, calendar)).length;
  const segment = selectBestContiguousSegment(intradayBars, calendar, MIN_SAMPLE_BARS, timeframe, unverifiedDates, mismatchDates);
  intradayBars = segment.bars;
  if (intradayBars.length < MIN_SAMPLE_BARS) {
    throw new AppError('分钟行情有缺行或价格口径冲突，连续区间不足 45 根 K 线');
  }
  if (intradayBars[WARMUP_BARS].date === intradayBars.at(-1).date) {
    throw new AppError('预热后的分钟回测至少需要两个交易日，分别用于样本内与样本外评估', { code: 'insufficient_history' });
  }
  const dayRangeMap = aggregateIntradayByDay(intradayBars, timeframe);
  const orderedDays = [...dayRangeMap.keys()];
  const dailyContextByDate = buildReplayDailyContext(orderedDays, raw, replay, calendar, unverifiedDates);
  const dayInputs = new Map(orderedDays.map((date, i) => {
    const prevDay = dayRangeMap.get(orderedDays[i - 1]);
    const bar = rawByDate.get(date);
    return [date, { prevDay, dailyBar: bar, previousClose: bar?.referencePrevClose ?? rawByDate.get(prevDay?.date)?.close ?? prevDay?.close }];
  }));
  const closes = intradayBars.map(bar => bar.close);
  const signalReady = intradayBars.map((bar, i) => i >= WARMUP_BARS && i < intradayBars.length - 1 &&
    dailyContextByDate.has(bar.date));
  const bollBByBar = closes.map((_, i) => i < 19 ? null : calcBollinger(closes.slice(i - 19, i + 1), 20, 2, { round: false }).percentB);
  return {
    intradayBars, dailyContextByDate, dayInputs, mismatchDates, unverifiedDates, gapCount, gapTrimmed: segment.gapTrimmed,
    signalReady, vwapArr: sessionVwap(intradayBars, timeframe), dayRangeMap, orderedDays,
    benchmark: buyAndHoldSeries(intradayBars.slice(WARMUP_BARS)),
    ema5: emaSeries(closes, 5), ema15: emaSeries(closes, 15), rsi6: rsiSeries(closes, 6), macd: macdSeries(closes), bollBByBar
  };
}

/** 成交量未知时当日 VWAP 无法核定，实际零成交不改变累积值。 */
export function sessionVwap(bars, timeframe = 'm60') {
  const firstClose = intradayCloseTimes(timeframe)[0];
  let date = '';
  let amount = 0;
  let volume = 0;
  let complete = true;
  return bars.map(bar => {
    if (bar.date !== date) {
      date = bar.date;
      amount = 0;
      volume = 0;
      complete = bar.time === firstClose;
    }
    if (bar.volume == null) complete = false;
    if (!complete) return null;
    amount += (bar.high + bar.low + bar.close) / 3 * bar.volume;
    volume += bar.volume;
    return volume > 0 ? amount / volume : null;
  });
}

/** 在同一套行情特征上独立模拟一套策略的委托与资金。 */
function simulateIntraday(prepared, { symbol, timeframe, strategyId, initialCapital, commissionRate, minCommission = 5, slippageRate }) {
  const { intradayBars, dailyContextByDate, dayInputs, benchmark, mismatchDates, unverifiedDates, gapCount,
    ema5, ema15, rsi6, macd, bollBByBar, signalReady, vwapArr, dayRangeMap, orderedDays } = prepared;
  const meta = INTRADAY_STRATEGIES.find(s => s.id === strategyId) || INTRADAY_STRATEGIES[0];
  const stampDutyRate = stampDutyRateFor(symbol.kind);
  const warmup = WARMUP_BARS;
  const stopCooldownBars = STOP_LOSS_COOLDOWN_DAYS * intradayCloseTimes(timeframe).length;
  const fractionalSizing = symbol.kind === 'index';

  // 4. 逐根分钟K撮合引擎（严格 T+1 锁仓 + 涨跌停封板保护 + 精确买入成本摊销）
  let cash = initialCapital;
  let shares = 0;
  let entryPrice = 0;
  let entryCost = 0;
  let entryTs = '';
  let entryDate = '';
  let buyDate = '';
  let peakTotalValue = 0;
  let trimmedHalf = false;
  let lastSellPrice = null;
  let lastSellIndex = -999;
  let cooldownUntil = -1;
  let pendingOrder = null; // { side: 'buy' | 'sell' | 'sell_half', reason }
  let totalFees = 0;

  const trades = [];
  const rawCurve = [];
  for (let i = warmup; i < intradayBars.length; i++) {
    const bar = intradayBars[i];
    const prevBar = intradayBars[i - 1];
    const { prevDay, previousClose, dailyBar } = dayInputs.get(bar.date);
    const prevCloseRef = previousClose ?? prevBar.close;

    // A. 执行上一根分钟K收盘生成的委托（以当前分钟K开盘价撮合，严守精确涨跌停价、滑点后限价钳制与 T+1）
    if (pendingOrder) {
      const opening = { ...bar, limitUp: dailyBar?.limitUp, limitDown: dailyBar?.limitDown };
      if (pendingOrder.side === 'buy' && shares === 0) {
        const execPrice = openingFillPrice(opening, prevCloseRef, true, slippageRate, symbol);
        if (execPrice != null) {
          const maxQty = affordableBuyShares(cash, execPrice, commissionRate, fractionalSizing, symbol, minCommission);
          if (maxQty > 0) {
            const amount = maxQty * execPrice;
            const fee = tradeFee(amount, commissionRate, 0, minCommission);
            if (amount + fee <= cash + 1e-6) {
              cash = Math.max(0, cash - amount - fee);
              shares = maxQty;
              entryPrice = execPrice;
              entryCost = amount + fee;
              entryTs = bar.ts;
              entryDate = bar.date;
              buyDate = bar.date;
              peakTotalValue = maxQty * Math.max(execPrice, bar.high);
              trimmedHalf = false;
              totalFees += fee;
            }
          }
        }
        pendingOrder = null;
      } else if ((pendingOrder.side === 'sell' || pendingOrder.side === 'sell_half') && shares > 0) {
        // 严格 A 股 T+1 锁仓校验 + 精确跌停封板顺延保护
        const canSell = bar.date > buyDate || canSellOnPurchaseDay(symbol, bar.date);
        const execPrice = canSell ? openingFillPrice(opening, prevCloseRef, false, slippageRate, symbol) : null;
        if (canSell && execPrice == null) {
          const reason = bar.volume === 0 ? '零成交顺延' : bar.volume > 0 ? '跌停顺延' : '成交量未核验，顺延';
          if (!pendingOrder.reason.includes(reason)) {
            pendingOrder = { ...pendingOrder, reason: `${pendingOrder.reason}（${reason}）` };
          }
        } else if (execPrice != null) {
          let sellQty = shares;
          if (pendingOrder.side === 'sell_half' && !trimmedHalf) {
            const halfQty = halfSaleShares(shares, fractionalSizing, symbol);
            if (halfQty > 0 && halfQty < shares) sellQty = halfQty;
          }
          const sellFraction = shares > 0 ? sellQty / shares : 1;
          const isPartial = sellFraction < 0.999;
          const amount = sellQty * execPrice;
          const fee = saleFee(cash, amount, commissionRate, stampDutyRate, minCommission);
          cash = cash + amount - fee;
          totalFees += fee;

          // 按实际剩余总买入成本 entryCost 精确按比例摊销
          const sale = settleSale(amount, fee, entryCost, sellFraction);
          trades.push({
            entryDate: entryTs,
            exitDate: bar.ts,
            entryDay: entryDate,
            exitDay: bar.date,
            entryPrice: +entryPrice.toFixed(3),
            exitPrice: +execPrice.toFixed(3),
            shares: fractionalSizing ? +sellQty.toFixed(2) : Math.round(sellQty),
            holdDays: countTradingDaysBetween(orderedDays, entryDate, bar.date),
            returnPct: +sale.returnPct.toFixed(2),
            netPnl: +sale.netPnl.toFixed(2),
            reason: isPartial ? `${pendingOrder.reason}（减半落袋）` : pendingOrder.reason
          });

          if (isPartial) {
            shares = Math.max(0, shares - sellQty);
            entryCost = sale.remainingCost;
            peakTotalValue = Math.max(0, peakTotalValue * (1 - sellFraction));
            trimmedHalf = true;
            lastSellPrice = execPrice;
            lastSellIndex = i;
          } else {
            shares = 0;
            entryPrice = 0;
            entryCost = 0;
            entryTs = '';
            entryDate = '';
            buyDate = '';
            peakTotalValue = 0;
            trimmedHalf = false;
            lastSellPrice = execPrice;
            lastSellIndex = i;
            if (pendingOrder.isStopLoss) cooldownUntil = i + stopCooldownBars;
          }
          pendingOrder = null;
        }
        // 若当日仍受 T+1 锁定或跌停封板，保留 pendingOrder 顺延至下一个可交易 K 线开盘
      } else {
        pendingOrder = null;
      }
    }

    // B. 更新盘中真实最高总价值与当前净值
    if (shares > 0 && bar.volume > 0) {
      const barHighVal = shares * Math.max(bar.high, bar.close);
      peakTotalValue = Math.max(peakTotalValue, barHighVal);
    }
    const equity = cash + shares * bar.close;
    rawCurve.push({ date: bar.ts, day: bar.date, equity, benchmark: initialCapital * benchmark[i - warmup] });

    if (i >= intradayBars.length - 1) break;

    // C. 盘中特征与日线 T-1 宏观状态
    const dCtx = dailyContextByDate.get(bar.date) || { regime: 'range', rsrs: 0 };
    const e5 = ema5[i];
    const e15 = ema15[i];
    const prevE5 = ema5[i - 1];
    const prevE15 = ema15[i - 1];
    const r6 = rsi6[i];
    const hist = macd.hist[i];
    const prevHist = macd.hist[i - 1];
    const vwap = vwapArr[i];
    const vwapDiffPct = vwap ? ((bar.close - vwap) / vwap) * 100 : null;

    const bollB = bollBByBar[i];

    const nextDate = intradayBars[i + 1].date;
    const canSellNext = nextDate > buyDate || canSellOnPurchaseDay(symbol, nextDate);
    const curTotalVal = shares * bar.close;
    const unrealizedPct = entryCost > 0 ? ((curTotalVal - entryCost) / entryCost) * 100 : 0;
    const maxGainPct = entryCost > 0 ? ((peakTotalValue - entryCost) / entryCost) * 100 : 0;
    const drawdownFromPeak = peakTotalValue > 0 ? ((peakTotalValue - curTotalVal) / peakTotalValue) * 100 : 0;

    // 统一盘中风控：硬止损（-6%）+ 盘中移动追踪止盈
    if (shares > 0 && canSellNext) {
      if (unrealizedPct <= -6.0) {
        pendingOrder = upgradeExitOrder(pendingOrder, { side: 'sell', reason: `盘中触发硬止损(${unrealizedPct.toFixed(1)}%)`, isStopLoss: true });
        continue;
      }
      const trailPct = maxGainPct >= 12 ? 3.5 : maxGainPct >= 6 ? 4.5 : null;
      if (trailPct && drawdownFromPeak >= trailPct) {
        pendingOrder = upgradeExitOrder(pendingOrder, { side: 'sell', reason: `盘中移动止盈（最高+${maxGainPct.toFixed(1)}%，回撤${drawdownFromPeak.toFixed(1)}%）` });
        continue;
      }
    }

    if (pendingOrder?.side === 'sell' || !signalReady[i] || (!shares && i < cooldownUntil)) continue;
    pendingOrder = upgradeExitOrder(pendingOrder, evaluateIntradaySignal(strategyId, {
      bar, dCtx, shares, barsSinceSell: i - lastSellIndex,
      daysSinceSell: lastSellIndex >= 0 ? countTradingDaysBetween(orderedDays, intradayBars[lastSellIndex].date, bar.date) : Infinity,
      lastSellPrice, r6, bollB, hist, prevHist,
      e5, e15, prevE5, prevE15, vwapDiffPct, canSellNext, unrealizedPct, trimmedHalf,
      prevDay, curDayInfo: dayRangeMap.get(bar.date), prevCloseRef
    }));
  }

  const metrics = computePerformanceStats(rawCurve, trades, initialCapital);

  return {
    strategyId: meta.id,
    strategyName: meta.name,
    description: meta.description,
    timeframe,
    fractionalSizing,
    ...metrics,
    totalFees: +totalFees.toFixed(2),
    mismatchDates: [...mismatchDates],
    gapCount,
    gapNotice: [
      gapCount ? `已按 ${gapCount} 处分钟 K 数据断层切分回测` : '',
      unverifiedDates.size ? `已按价格口径断点切分回测（${[...unverifiedDates].join('、')}）` : '',
      mismatchDates.size ? `已排除与不复权日K不一致的分钟归档日（${[...mismatchDates].join('、')}）` : ''
    ].filter(Boolean).join('。'),
    openPosition: shares > 0 ? { entryDate: entryTs, entryPrice: +entryPrice.toFixed(3), shares } : null,
    trades: trades.slice(-40).reverse(),
    equityCurve: downsampleCurve(rawCurve)
  };
}

/** 在分钟柱收盘时评估策略，撮合与持仓风控由引擎负责。 */
export function evaluateIntradaySignal(strategyId, {
  bar, dCtx, shares, barsSinceSell, daysSinceSell = barsSinceSell, lastSellPrice, r6, bollB, hist, prevHist,
  e5, e15, prevE5, prevE15, vwapDiffPct, canSellNext, unrealizedPct, trimmedHalf,
  prevDay, curDayInfo, prevCloseRef
}) {
  if (strategyId === 'mtf_asymmetric_reentry') {
    if (shares === 0) {
      if (barsSinceSell === 0) return null;
      if (dCtx.regime !== 'downtrend') {
        const canReenter = barsSinceSell > 0 && daysSinceSell <= REENTRY_WINDOW_DAYS;
        const vsSellPct = canReenter && lastSellPrice > 0 ? ((bar.close - lastSellPrice) / lastSellPrice) * 100 : null;
        const stabilized = (r6 != null && r6 <= 38) || (bollB != null && bollB <= 0.25) ||
          (hist != null && prevHist != null && hist > prevHist);

        if (vsSellPct != null && vsSellPct <= -2.2 && barsSinceSell >= 2 && stabilized) {
          return { side: 'buy', reason: `盘中折价回接（较卖价${vsSellPct.toFixed(1)}%）` };
        } else if (vsSellPct != null && vsSellPct >= 2.0 && dCtx.regime === 'trend_up' && dCtx.rsrs >= 0.7 && e5 > e15) {
          return { side: 'buy', reason: `盘中右侧纠错接回（较卖价+${vsSellPct.toFixed(1)}%）` };
        } else if (dCtx.regime === 'trend_up' && e5 > e15 && hist > 0 && hist > prevHist && dCtx.rsrs >= 0.35) {
          return { side: 'buy', reason: '日线多头 + 分钟级动量共振买点' };
        } else if (dCtx.regime === 'range' && bollB != null && bollB <= 0.18 &&
            r6 != null && r6 <= 30 && vwapDiffPct != null && vwapDiffPct <= -0.6) {
          return { side: 'buy', reason: '震荡态盘中超卖缩回低吸' };
        }
      }
    } else if (canSellNext) {
      const overheated = (r6 != null && r6 >= 78) || (bollB != null && bollB >= 0.94) ||
        (vwapDiffPct != null && vwapDiffPct >= 1.6);
      if (dCtx.regime === 'downtrend' && e5 < e15) {
        return { side: 'sell', reason: '日线转弱 + 分钟级均线空头清仓' };
      } else if (dCtx.regime === 'trend_up' && !trimmedHalf && unrealizedPct >= 3.0 && overheated) {
        return { side: 'sell_half', reason: `趋势态盘中冲高过热(+${unrealizedPct.toFixed(1)}%)` };
      } else if (dCtx.regime === 'range' && unrealizedPct >= 2.2 && overheated) {
        return { side: 'sell', reason: `震荡态盘中宽卖止盈(+${unrealizedPct.toFixed(1)}%)` };
      } else if (e5 < e15 && hist < 0 && hist < prevHist && dCtx.rsrs < -0.25) {
        return { side: 'sell', reason: '多周期趋势转弱离场' };
      }
    }
  } else if (strategyId === 'mtf_tail_momentum') {
    const isTail = bar.time >= '14:00';
    if (shares === 0) {
      const golden = e5 > e15 && (prevE5 <= prevE15 || (hist > 0 && hist > prevHist));
      if (dCtx.regime !== 'downtrend' && dCtx.rsrs >= 0.25 && golden && (isTail || (vwapDiffPct != null && vwapDiffPct > 0.2))) {
        return { side: 'buy', reason: isTail ? '尾盘多周期动量确认买入' : '盘中多头动量共振买入' };
      }
    } else if (canSellNext) {
      if ((e5 < e15 && hist < 0) || dCtx.regime === 'downtrend') {
        return { side: 'sell', reason: '分钟级 EMA/MACD 死叉转弱离场' };
      }
    }
  } else if (strategyId === 'mtf_vwap_t0') {
    if (shares === 0) {
      if (dCtx.regime !== 'downtrend' && vwapDiffPct != null && vwapDiffPct <= -0.9 &&
          ((r6 != null && r6 <= 34) || (bollB != null && bollB <= 0.25))) {
        return { side: 'buy', reason: `跌破日内均价线(${vwapDiffPct.toFixed(2)}%)超卖低吸` };
      }
    } else if (canSellNext) {
      if (vwapDiffPct != null && vwapDiffPct >= 1.0 && unrealizedPct >= 1.2) {
        return { side: 'sell', reason: `冲高偏离均价线(${vwapDiffPct.toFixed(2)}%)获利高抛` };
      }
      if (r6 != null && r6 >= 76 && unrealizedPct > 0.5) return { side: 'sell', reason: `盘中 RSI6 超买(${r6})止盈` };
      if (dCtx.regime === 'downtrend') {
        return { side: 'sell', reason: '日线趋势转弱离场' };
      }
    }
  } else if (strategyId === 'mtf_breakout') {
    if (prevDay && curDayInfo) {
      const range = Math.max(prevDay.high - prevDay.low, prevCloseRef * 0.012);
      const upper = curDayInfo.open + 0.55 * range;
      const lower = curDayInfo.open - 0.55 * range;
      if (shares === 0) {
        if (bar.close > upper && dCtx.regime !== 'downtrend' && dCtx.rsrs >= 0.1) {
          return { side: 'buy', reason: '盘中价格上破 Dual Thrust 上轨' };
        }
      } else if (canSellNext) {
        if (bar.close < lower || (e5 < e15 && dCtx.rsrs < -0.35)) {
          return { side: 'sell', reason: '盘中跌破下轨/动能衰减离场' };
        }
      }
    }
  }
  return null;
}

/** 分钟策略仅用开盘前已取得的日线窗口。 */
function buildReplayDailyContext(dates, rawDailyBars, replay, calendar, unverifiedDates) {
  const contexts = new Map();
  let index = -1;
  for (const date of dates) {
    while (rawDailyBars[index + 1]?.date < date) index++;
    const window = replay.windowAt(index);
    if (window.length < 25 || unverifiedDates.has(date) || isIntradayDateGap(window.at(-1).date, date, calendar)) continue;
    contexts.set(date, { regime: detectMarketRegimeHMM(window).state, rsrs: calcRSRS(window, 18, 60)?.rightSkewScore ?? 0 });
  }
  return contexts;
}

function countTradingDaysBetween(orderedDays, startDay, endDay) {
  const s = orderedDays.indexOf(startDay);
  const e = orderedDays.indexOf(endDay);
  if (s >= 0 && e >= s) return e - s;
  return startDay === endDay ? 0 : 1;
}

function compositeInSampleScore(r) {
  return r.isExcessReturnPct * 0.6 + r.isSharpe * 14 - r.isMaxDrawdownPct * 0.45;
}

function selectBestContiguousSegment(bars, dailyCalendar, minBars = 45, timeframe = 'm60', unverifiedDates = new Set(), excludedDates = new Set()) {
  if (!bars.length) return { bars: [], gapTrimmed: false };
  const segments = [];
  let current = [];
  let hadExclusion = false;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (excludedDates.has(b.date)) {
      hadExclusion = true;
      if (current.length) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    if (current.length) {
      const prev = current[current.length - 1];
      if (isIntradayBarGap(prev, b, timeframe, dailyCalendar) ||
          (prev.date !== b.date && unverifiedDates.has(b.date))) {
        segments.push(current);
        current = [];
      }
    }
    current.push(b);
  }
  if (current.length) segments.push(current);
  if (!segments.length) return { bars: [], gapTrimmed: hadExclusion };
  if (segments.length === 1 && !hadExclusion) return { bars: segments[0], gapTrimmed: false };

  // 优先选存在样本外交易日的最新连续段；全部不足时保留最长段用于报错。
  const latest = segments[segments.length - 1];
  const usable = segments.findLast(segment =>
    segment.length >= minBars && segment[WARMUP_BARS].date !== segment.at(-1).date);
  if (usable) return { bars: usable, gapTrimmed: true };
  let longest = latest;
  for (const s of segments) {
    if (s.length >= longest.length) longest = s;
  }
  return { bars: longest, gapTrimmed: true };
}

function fmtPct(v) {
  return `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}%`;
}
