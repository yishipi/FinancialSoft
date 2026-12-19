import { computePerformanceStats, downsampleCurve } from './backtestMetrics.js';
import { sma } from './indicators.js';
import { AppError, normalizeSymbol } from './input.js';
import { canSellOnPurchaseDay, openingFillPrice } from './market/exchangeRules.js';
import { distributeWholeShares, prepareDailyReplay } from './market/replay.js';
import { RADAR_ETF_POOL } from './sectorRadar.js';
import { calcMarketVolumePriceRegime } from './strategyFactors.js';
import { expectedTradingDates } from './tradingClock.js';
import {
  affordableBuyShares,
  DEFAULT_COMMISSION_RATE,
  DEFAULT_MIN_COMMISSION,
  DEFAULT_SLIPPAGE_RATE,
  saleFee,
  settleSale,
  tradeFee
} from './tradingCosts.js';

export const ROTATION_WARMUP = 60;
export const ROTATION_REBALANCE_DAYS = 5;
export const ROTATION_STOP_LOSS_PCT = 0.07;

/** 20 日对数收盘价 OLS 回归斜率 × R²（年化平滑动量分）。 */
export function calcSmoothMomentumScore(win = []) {
  if (!Array.isArray(win) || win.length < 20) return null;
  const tail = win.slice(-20);
  const ys = [];
  for (const bar of tail) {
    if (!(bar?.close > 0)) return null;
    ys.push(Math.log(bar.close));
  }
  const n = ys.length;
  const meanX = (n - 1) / 2;
  const meanY = ys.reduce((acc, y) => acc + y, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let k = 0; k < n; k++) {
    const dx = k - meanX;
    const dy = ys[k] - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  if (!(varX > 0)) return null;
  const slope = cov / varX;
  const r2 = varY > 1e-12 ? Math.max(0, Math.min(1, (cov * cov) / (varX * varY))) : 0;
  const annualized = Math.exp(242 * slope) - 1;
  return {
    score: +(annualized * r2).toFixed(6),
    annualized: +annualized.toFixed(6),
    r2: +r2.toFixed(4)
  };
}

/** 构造单只 ETF 供轮动引擎按日零前视查询的状态对象（严禁按全局末日 selectReplaySegment）。 */
function buildEtfReplayState(meta, entry, marketDailyBars, holidays) {
  const sym = normalizeSymbol(meta.code, 'etf');
  const listedDate = entry?.listedDate ?? meta.listedDate ?? null;
  const unverifiedBoundaryDates = new Set(Array.isArray(entry?.unverifiedBoundaryDates) ? entry.unverifiedBoundaryDates : []);
  const verifiedSuspendedDates = new Set((entry?.verifiedSuspendedDates ?? []).filter(date => !unverifiedBoundaryDates.has(date)));
  if (!entry || entry.ok === false) {
    return {
      meta, sym, ok: false, listedDate,
      unverifiedBoundaryDates, verifiedSuspendedDates,
      rawBars: [], adjustedBars: [], barByDate: new Map(), idxByDate: new Map(), replay: null
    };
  }
  const segments = Array.isArray(entry.verifiedSegments) && entry.verifiedSegments.length
    ? entry.verifiedSegments
    : (Array.isArray(entry.rawBars) && entry.rawBars.length
      ? [{ raw: entry.rawBars, adjusted: entry.adjustedBars ?? entry.rawBars }]
      : []);
  const rawBars = [];
  const adjustedBars = [];
  for (const seg of segments) {
    const segRaw = seg.raw || [];
    const segAdj = seg.adjusted || segRaw;
    for (let i = 0; i < segRaw.length; i++) {
      const bar = segRaw[i];
      if (unverifiedBoundaryDates.has(bar.date)) continue;
      if (bar.volume === 0) {
        verifiedSuspendedDates.add(bar.date);
        continue;
      }
      rawBars.push(bar);
      adjustedBars.push(segAdj[i] ?? bar);
    }
  }
  // 按日期去重升序排列
  const dedup = new Map();
  for (let i = 0; i < rawBars.length; i++) {
    dedup.set(rawBars[i].date, { raw: rawBars[i], adj: adjustedBars[i] });
  }
  const orderedDates = [...dedup.keys()].sort();
  const orderedRaw = orderedDates.map(d => dedup.get(d).raw);
  const orderedAdj = orderedDates.map(d => dedup.get(d).adj);

  const replay = orderedRaw.length
    ? prepareDailyReplay({
      rawBars: orderedRaw,
      adjustedBars: orderedAdj,
      marketDailyBars,
      holidays,
      kind: 'etf',
      allowCorporateActions: true,
      verifiedSuspendedDates,
      unverifiedBoundaryDates
    })
    : null;
  const barByDate = new Map(orderedRaw.map(bar => [bar.date, bar]));
  const idxByDate = new Map(orderedRaw.map((bar, i) => [bar.date, i]));
  return {
    meta, sym, ok: orderedRaw.length > 0, listedDate,
    unverifiedBoundaryDates, verifiedSuspendedDates,
    rawBars: orderedRaw, adjustedBars: orderedAdj, barByDate, idxByDate, replay
  };
}

/** 严格按当日 t 截断，逐日核验 [listedDate, t] 是否存在完整的上市预热证据（绝不偷看 > t 的未来缺柱）。 */
function hasVerifiedNewListingWarmup(state, date, calendar) {
  if (!state.listedDate || date < state.listedDate || state.listedDate < calendar[0]) return false;
  let tradedDays = 0;
  for (const d of calendar) {
    if (d < state.listedDate) continue;
    if (d > date) break;
    if (isUnverifiedBreakOnDate(state, d)) return false;
    if (state.barByDate.get(d)?.volume > 0) {
      if (++tradedDays >= ROTATION_WARMUP) return false;
    } else if (!state.verifiedSuspendedDates.has(d)) return false;
  }
  return tradedDays > 0;
}

/**
 * 调仓日候选池「先判覆盖、再判走势」两步评估（严格只使用 <= date 的信息）：
 * - 步骤 4a：覆盖校验（合法排除须有采集层硬证据；只要 dataUnavailableCount > 0 或 evaluatedCount === 0 立刻短路返回 pool_data_unavailable）
 * - 步骤 4b：仅覆盖完整时执行绝对走势过滤与 Top 1 排序
 */
export function evaluateRotationCandidates({ date, etfStates, calendar }) {
  const excludedNormalCodes = [];
  const dataUnavailableCodes = [];
  const evaluated = [];

  for (const state of etfStates) {
    const code = state.meta.code;
    // 1) 未核验断层日优先归入 data_unavailable
    if (state.unverifiedBoundaryDates.has(date)) {
      dataUnavailableCodes.push(code);
      continue;
    }
    if (state.verifiedSuspendedDates.has(date) && !state.barByDate.has(date)) {
      excludedNormalCodes.push(code);
      continue;
    }
    // 2) 采集完全失败 -> data_unavailable（除非已证实当日尚未上市）
    if (!state.ok) {
      if (state.listedDate && date < state.listedDate) {
        excludedNormalCodes.push(code);
      } else {
        dataUnavailableCodes.push(code);
      }
      continue;
    }
    // 3) 已证实尚未上市 -> excluded_normal
    if (state.listedDate && date < state.listedDate) {
      excludedNormalCodes.push(code);
      continue;
    }
    const bar = state.barByDate.get(date);
    const dayMeta = state.replay?.days.get(date);
    if (dayMeta?.unexplained) {
      dataUnavailableCodes.push(code);
      continue;
    }
    // 4) 当日已核验停牌或零成交量 -> excluded_normal
    if (bar?.volume === 0) {
      excludedNormalCodes.push(code);
      continue;
    }
    // 5) 非已核验停牌但缺少当日柱 -> data_unavailable
    if (!Number.isFinite(bar?.volume) || !(bar.volume > 0)) {
      dataUnavailableCodes.push(code);
      continue;
    }
    const idx = state.idxByDate.get(date);
    const win = state.replay.windowAt(idx);
    // 6) 时点连续窗口不足 60 日：只有经 [listedDate, date] 逐日核验的新上市 ETF 可合法排除，否则一律 data_unavailable
    if (win.length < ROTATION_WARMUP) {
      if (hasVerifiedNewListingWarmup(state, date, calendar)) {
        excludedNormalCodes.push(code);
      } else {
        dataUnavailableCodes.push(code);
      }
      continue;
    }

    // 通过准入检查 -> 计算趋势平滑动量分与绝对走势过滤指标
    const mom = calcSmoothMomentumScore(win);
    const closes = win.map(b => b.close);
    const ma20 = sma(closes, 20);
    let maxDrop5d = 0;
    for (let k = Math.max(1, win.length - 5); k < win.length; k++) {
      const r = win[k - 1].close > 0 ? win[k].close / win[k - 1].close - 1 : 0;
      if (r < maxDrop5d) maxDrop5d = r;
    }
    const lastClose = win[win.length - 1].close;
    evaluated.push({
      code,
      label: state.meta.label,
      sector: state.meta.sector,
      close: lastClose,
      ma20,
      maxDrop5d: +maxDrop5d.toFixed(4),
      score: mom?.score ?? null,
      r2: mom?.r2 ?? null,
      passed: Boolean(mom && mom.score > 0 && ma20 != null && lastClose > ma20 && maxDrop5d > -0.05)
    });
  }

  // 步骤 4a 硬覆盖守卫：先于走势过滤执行！
  if (dataUnavailableCodes.length > 0 || evaluated.length === 0) {
    return {
      status: 'pool_data_unavailable',
      evaluatedCount: evaluated.length,
      excludedNormalCount: excludedNormalCodes.length,
      dataUnavailableCount: dataUnavailableCodes.length,
      excludedNormalCodes,
      dataUnavailableCodes,
      qualified: [],
      top: null
    };
  }

  // 步骤 4b：覆盖完整后执行走势过滤与 Top 1 排位
  const qualified = evaluated
    .filter(item => item.passed)
    .sort((a, b) => (b.score - a.score) || a.code.localeCompare(b.code));

  if (!qualified.length) {
    return {
      status: 'all_filtered_out',
      evaluatedCount: evaluated.length,
      excludedNormalCount: excludedNormalCodes.length,
      dataUnavailableCount: 0,
      excludedNormalCodes,
      dataUnavailableCodes: [],
      qualified: [],
      top: null
    };
  }

  return {
    status: 'candidates_ready',
    evaluatedCount: evaluated.length,
    excludedNormalCount: excludedNormalCodes.length,
    dataUnavailableCount: 0,
    excludedNormalCodes,
    dataUnavailableCodes: [],
    qualified,
    top: qualified[0]
  };
}

/** 独立评估上证 sh000001 截至 date 日的大盘总闸门状态（不依赖单只个股 RS）。 */
function evaluateShanghaiGate(marketByDate, calendar, dayIndex) {
  const sub = [];
  for (let i = dayIndex; i >= Math.max(0, dayIndex - 119); i--) {
    const bar = marketByDate.get(calendar[i]);
    if (!bar) break;
    sub.push(bar);
  }
  sub.reverse();
  // 指数行情只决定闸门；缺失的日期仍由交易日历驱动持仓风控。
  const regime = calcMarketVolumePriceRegime(sub, sub, { strict: true });
  return { available: regime.available, state: regime.state };
}

/** 检查标的在 t 日是否发生未核验价格断层（严格先查 unverifiedBoundaryDates，再查 replay.days.get(t)?.unexplained）。 */
function isUnverifiedBreakOnDate(state, date) {
  if (!state) return false;
  if (state.unverifiedBoundaryDates.has(date)) return true;
  if (state.replay?.days.get(date)?.unexplained === true) return true;
  return false;
}

/**
 * 18 只行业 ETF 极简轮动历史回测引擎（Top 1 · 5 日调仓 · 弱市转现金 · 严格零前视）。
 */
export function runRotationBacktest({
  pool = RADAR_ETF_POOL,
  etfHistoryMap = {},
  marketDailyBars = [],
  holidays = [],
  days = 300,
  initialCapital = 100_000,
  commissionRate = DEFAULT_COMMISSION_RATE,
  minCommission = DEFAULT_MIN_COMMISSION,
  slippageRate = DEFAULT_SLIPPAGE_RATE,
  rebalancePeriod = ROTATION_REBALANCE_DAYS,
  startDateOverride = null,
  includeTrace = false
}) {
  if (!Array.isArray(marketDailyBars) || marketDailyBars.length < ROTATION_WARMUP + 5) {
    throw new AppError('上证指数连续日 K 不足，无法构建 ETF 轮动回测日历', { code: 'insufficient_history', status: 400 });
  }
  // 1. 在上证历史首尾之间展开交易日历，缺柱只影响指数闸门。
  const shOrdered = marketDailyBars.slice().sort((a, b) => a.date.localeCompare(b.date));
  const shByDate = new Map(shOrdered.map(bar => [bar.date, bar]));
  const fullCalendar = expectedTradingDates(shOrdered[0].date, shOrdered.at(-1).date, holidays);

  // 2. 为池内每只 ETF 构建分段已核验回放状态
  const calendarBars = fullCalendar.map(date => ({ date }));
  const etfStates = pool.map(meta => buildEtfReplayState(meta, etfHistoryMap[meta.code], calendarBars, holidays));
  const stateByCode = new Map(etfStates.map(s => [s.meta.code, s]));

  // 3. 确定共同比较起点 startDate（完成 60 日预热且至少存在可交易候选 ETF 的首个交易日，截取最近 days 个交易日）
  const requestedSliceStart = Math.max(ROTATION_WARMUP, fullCalendar.length - days);
  let startIdx = -1;
  if (startDateOverride) {
    const forced = fullCalendar.indexOf(startDateOverride);
    if (forced >= ROTATION_WARMUP) startIdx = forced;
  }
  if (startIdx < 0) {
    for (let idx = requestedSliceStart; idx < fullCalendar.length; idx++) {
      const d = fullCalendar[idx];
      const anyReady = etfStates.some(s => {
        if (!s.ok || s.unverifiedBoundaryDates.has(d)) return false;
        const barIdx = s.idxByDate.get(d);
        return barIdx != null && s.rawBars[barIdx].volume > 0 && s.replay.windowAt(barIdx).length >= ROTATION_WARMUP;
      });
      if (anyReady) {
        startIdx = idx;
        break;
      }
    }
  }
  if (startIdx < 0 || fullCalendar.length - startIdx < 2) {
    throw new AppError('可核验 ETF 历史不足，无法确定轮动共同起算日', { code: 'insufficient_history', status: 400 });
  }
  const simDates = fullCalendar.slice(startIdx);
  const startDate = simDates[0];

  // 4. 初始化沪深 300 ETF (510300) 与零前视等权基准（严格仅按 startDate 当日可知资格固定成分！）
  const hsState = stateByCode.get('510300') ?? null;
  let hs300Available = Boolean(
    hsState?.ok &&
    !isUnverifiedBreakOnDate(hsState, startDate) &&
    hsState.barByDate.has(startDate) &&
    hsState.barByDate.get(startDate).close > 0
  );
  let hs300BrokenFrom = hs300Available ? null : startDate;
  let hs300Shares = hs300Available ? initialCapital / hsState.barByDate.get(startDate).close : 0;
  let hs300Cash = 0;
  let hs300LastClose = hs300Available ? hsState.barByDate.get(startDate).close : null;

  // 等权基准：仅依据 startDate 当日可知资格（有效柱且 windowAt >= 60）锁定成分与初始份额
  const eqConstituents = [];
  for (const state of etfStates) {
    if (!state.ok || isUnverifiedBreakOnDate(state, startDate)) continue;
    const idx = state.idxByDate.get(startDate);
    if (idx == null) continue;
    const bar = state.rawBars[idx];
    if (!(bar.close > 0) || !(bar.volume > 0)) continue;
    if (state.replay.windowAt(idx).length < ROTATION_WARMUP) continue;
    eqConstituents.push({ code: state.meta.code, state, lastClose: bar.close, shares: 0, cash: 0 });
  }
  let equalWeightAvailable = eqConstituents.length > 0;
  let equalWeightBrokenFrom = equalWeightAvailable ? null : startDate;
  let equalWeightBrokenCode = null;
  if (equalWeightAvailable) {
    const alloc = initialCapital / eqConstituents.length;
    for (const c of eqConstituents) c.shares = alloc / c.lastClose;
  }

  // 5. 轮动持仓与挂单状态机
  let cash = initialCapital;
  let holding = null; // { code, sym, shares, entryPrice, entryPriceAdj, entryCost, entryDate, lastKnownClose }
  let pendingSell = null; // 风控清仓单持续有效，调仓换出单随下一次选优更新
  let pendingBuy = null; // { code, reason, score } (不跨期顺延，遇关闸/风控/新调仓日立即撤销)
  let totalFees = 0;
  let switchCount = 0;
  let cashDays = 0;
  let pendingSellCarryDays = 0;
  let staleValuationDays = 0;
  let equalWeightStaleDays = 0;
  let selectionPausedDays = 0;
  let marketGateUnavailableDays = 0;
  let terminatedReason = null;
  let terminatedAt = null;
  let brokenCode = null;
  let lastEvalSuggestion = null;

  const trades = [];
  const rebalanceLogs = [];
  const curve = [];
  const trace = includeTrace ? { days: [], executions: [] } : null;

  for (let dayOffset = 0; dayOffset < simDates.length; dayOffset++) {
    const t = simDates[dayOffset];
    const shGate = evaluateShanghaiGate(shByDate, fullCalendar, startIdx + dayOffset);

    // A. 先检查当前持仓是否发生未核验价格断层（每日强制，先查 unverifiedBoundaryDates，再查 replay.days.get(t)）
    if (holding) {
      const holdState = stateByCode.get(holding.code);
      if (isUnverifiedBreakOnDate(holdState, t)) {
        terminatedReason = 'holding_basis_break';
        terminatedAt = t;
        brokenCode = holding.code;
        break;
      }
      // 复原当前持仓的已核验除权分红/拆股
      const corp = holdState?.replay?.corporateActions?.get(t) ?? null;
      if (corp) {
        if (corp.dividend > 0) {
          const payout = holding.shares * corp.dividend;
          cash += payout;
          holding.entryCost = Math.max(1e-6, holding.entryCost - payout);
          holding.entryPriceAdj = Math.max(0.001, holding.entryPriceAdj - corp.dividend);
        }
        if (corp.splitRatio > 1) {
          const entitled = distributeWholeShares(holding.shares, corp.extraShareUnits);
          if (entitled.leftover > 0) {
            cash += entitled.leftover * corp.exRightPrevClose;
            const keepRatio = entitled.shares / (entitled.shares + entitled.leftover);
            holding.entryCost = Math.max(1e-6, holding.entryCost * keepRatio);
          }
          holding.shares = entitled.shares;
          holding.entryPriceAdj = Math.max(0.001, holding.entryPriceAdj / corp.splitRatio);
        }
      }
    }

    // B. 开盘撮合：先卖后买；旧仓跌停/停牌卖不出时绝不透支现金买入新仓
    if (pendingSell && holding && pendingSell.code === holding.code) {
      const holdState = stateByCode.get(holding.code);
      const bar = holdState?.barByDate.get(t);
      const canSellToday = t > holding.entryDate || canSellOnPurchaseDay(holding.sym, t);
      const prevIdx = holdState?.idxByDate.get(t) - 1;
      const prevRef = bar?.referencePrevClose ?? holdState?.replay?.corporateActions?.get(t)?.exRightPrevClose ??
        (prevIdx >= 0 ? holdState.rawBars[prevIdx].close : holding.lastKnownClose);
      const fill = bar && canSellToday ? openingFillPrice(bar, prevRef, false, slippageRate, holding.sym) : null;
      if (fill == null) {
        pendingSellCarryDays++;
      } else {
        const gross = holding.shares * fill;
        const fee = saleFee(cash, gross, commissionRate, 0, minCommission); // ETF 免印花税
        const sale = settleSale(gross, fee, holding.entryCost, 1);
        cash = cash + gross - fee;
        totalFees += fee;
        trace?.executions.push({ date: t, code: holding.code, side: 'sell', price: fill, shares: holding.shares,
          fee, reason: pendingSell.reason });
        trades.push({
          code: holding.code,
          entryDate: holding.entryDate,
          entryPrice: +holding.entryPrice.toFixed(3),
          exitDate: t,
          exitPrice: +fill.toFixed(3),
          shares: holding.shares,
          returnPct: +sale.returnPct.toFixed(2),
          netPnl: +sale.netPnl.toFixed(2),
          reason: pendingSell.reason
        });
        holding = null;
        pendingSell = null;
      }
    }

    // 仅当旧仓已成交清仓（holding === null）且资金已到账时才执行待买单
    if (pendingBuy && !holding) {
      const targetState = stateByCode.get(pendingBuy.code);
      const bar = targetState?.barByDate.get(t);
      if (bar && !isUnverifiedBreakOnDate(targetState, t)) {
        const prevIdx = targetState.idxByDate.get(t) - 1;
        const prevRef = bar.referencePrevClose ?? targetState.replay.corporateActions.get(t)?.exRightPrevClose ??
          (prevIdx >= 0 ? targetState.rawBars[prevIdx].close : bar.open);
        const fill = openingFillPrice(bar, prevRef, true, slippageRate, targetState.sym);
        if (fill != null) {
          const qty = affordableBuyShares(cash, fill, commissionRate, false, targetState.sym, minCommission);
          if (qty > 0) {
            const gross = qty * fill;
            const fee = tradeFee(gross, commissionRate, 0, minCommission);
            cash = Math.max(0, cash - gross - fee);
            totalFees += fee;
            trace?.executions.push({ date: t, code: pendingBuy.code, side: 'buy', price: fill, shares: qty,
              fee, reason: pendingBuy.reason });
            holding = {
              code: pendingBuy.code,
              sym: targetState.sym,
              shares: qty,
              entryPrice: fill,
              entryPriceAdj: fill,
              entryCost: gross + fee,
              entryDate: t,
              lastKnownClose: bar.close
            };
            switchCount++;
          }
        }
      }
      pendingBuy = null;
    }

    // C. 收盘组合估值（非断层停牌/缺柱沿用最近已知有效收盘价并标 valuationEstimated）
    let valuationEstimated = false;
    let positionValue = 0;
    if (holding) {
      const holdState = stateByCode.get(holding.code);
      const bar = holdState?.barByDate.get(t);
      if (bar && bar.close > 0) {
        holding.lastKnownClose = bar.close;
        positionValue = holding.shares * bar.close;
      } else {
        valuationEstimated = true;
        staleValuationDays++;
        positionValue = holding.shares * holding.lastKnownClose;
      }
    } else {
      cashDays++;
    }

    // D. 同步推进沪深 300 基准与零前视等权基准（任一基准断层仅中断该基准曲线并置 null，保留策略净值）
    let hs300Equity = null;
    if (hs300Available) {
      if (isUnverifiedBreakOnDate(hsState, t)) {
        hs300Available = false;
        hs300BrokenFrom = t;
      } else {
        if (dayOffset > 0) {
          const corp = hsState.replay?.corporateActions?.get(t);
          if (corp) {
            hs300Cash += hs300Shares * corp.dividend;
            hs300Shares *= corp.splitRatio;
          }
        }
        const bar = hsState.barByDate.get(t);
        if (bar && bar.close > 0) hs300LastClose = bar.close;
        hs300Equity = hs300Shares * hs300LastClose + hs300Cash;
      }
    }

    let equalWeightEquity = null;
    let equalWeightEstimated = false;
    if (equalWeightAvailable) {
      for (const c of eqConstituents) {
        if (isUnverifiedBreakOnDate(c.state, t)) {
          equalWeightAvailable = false;
          equalWeightBrokenFrom = t;
          equalWeightBrokenCode = c.code;
          break;
        }
      }
      if (equalWeightAvailable) {
        let sum = 0;
        for (const c of eqConstituents) {
          if (dayOffset > 0) {
            const corp = c.state.replay?.corporateActions?.get(t);
            if (corp) {
              c.cash += c.shares * corp.dividend;
              c.shares *= corp.splitRatio;
            }
          }
          const bar = c.state.barByDate.get(t);
          if (bar && bar.close > 0) {
            c.lastClose = bar.close;
          } else {
            equalWeightEstimated = true;
          }
          sum += c.shares * c.lastClose + c.cash;
        }
        if (equalWeightEstimated) equalWeightStaleDays++;
        equalWeightEquity = sum;
      }
    }

    curve.push({
      date: t,
      equity: cash + positionValue,
      benchmark: hs300Equity,
      equalWeight: equalWeightEquity,
      holdingCode: holding?.code ?? null,
      valuationEstimated,
      equalWeightEstimated
    });
    if (trace) trace.days.push({ ...curve.at(-1), cash, shares: holding?.shares ?? 0, chandelierStop: null, stage: null });

    // 收盘决策与下一交易日撮合分开。末日照常生成决定与建议。
    const isLast = dayOffset === simDates.length - 1;
    const isRebalanceDay = dayOffset % rebalancePeriod === 0;
    const suggestion = (status, reason, details = {}) => {
      if (isLast) lastEvalSuggestion = {
        date: t, shGateState: shGate.state, status, reason, holdingCode: holding?.code ?? null,
        top: null, ...details
      };
    };
    if (!shGate.available) {
      marketGateUnavailableDays++;
      pendingBuy = null;
      if (pendingSell?.kind === 'switch') pendingSell = null;
    }

    const heldBar = holding && stateByCode.get(holding.code)?.barByDate.get(t);
    const loss = heldBar?.close > 0 ? heldBar.close / holding.entryPriceAdj - 1 : null;
    const costStop = loss != null && loss <= -ROTATION_STOP_LOSS_PCT + 1e-12;
    const bear = shGate.available && shGate.state === 'bear_weak';
    if (holding && (costStop || bear) && pendingSell?.kind !== 'risk') {
      pendingBuy = null;
      const reason = costStop
        ? '触发 -7% 成本止损（相对建仓价 ' + (loss * 100).toFixed(2) + '%）'
        : '上证大盘总闸门转空（bear_weak），清仓转现金';
      pendingSell = { code: holding.code, kind: 'risk', reason };
      rebalanceLogs.push({ date: t, action: costStop ? 'risk_stop' : 'market_bear_exit', from: holding.code, to: null, reason });
    }
    if (pendingSell?.kind === 'risk') {
      pendingBuy = null;
      suggestion('risk_exit', pendingSell.reason);
      continue;
    }
    if (bear) {
      pendingBuy = null;
      suggestion('market_bear_weak', '上证大盘转空，空仓防守');
      if (isRebalanceDay) rebalanceLogs.push({ date: t, action: 'cash_bear', from: null, to: null, reason: '上证大盘转空，空仓防守' });
      continue;
    }
    if (!isRebalanceDay) {
      const status = !shGate.available ? 'market_gate_unavailable' : pendingBuy ? 'pending_buy' : 'waiting_rebalance';
      const reason = !shGate.available ? '上证大盘闸门未核验' : pendingBuy?.reason ?? '维持现状，等待下一次调仓';
      suggestion(status, reason);
      continue;
    }

    pendingBuy = null;
    if (pendingSell?.kind === 'switch') pendingSell = null;
    if (!shGate.available) {
      selectionPausedDays++;
      suggestion('market_gate_unavailable', '上证大盘闸门未核验');
      rebalanceLogs.push({ date: t, action: 'paused_gate', from: holding?.code ?? null, to: holding?.code ?? null, reason: '上证大盘闸门数据不可用，暂停选优并撤销待买单' });
      continue;
    }
    const evalRes = evaluateRotationCandidates({ date: t, etfStates, calendar: fullCalendar });
    suggestion(evalRes.status,
      evalRes.top ? '调仓目标 ' + evalRes.top.label + '(' + evalRes.top.code + ')' :
        evalRes.status === 'pool_data_unavailable' ? '候选池覆盖不足，暂停选优' : '全池走势不达标，转现金', evalRes);
    if (evalRes.status === 'pool_data_unavailable') {
      selectionPausedDays++;
      rebalanceLogs.push({
        date: t,
        action: 'paused_coverage',
        from: holding?.code ?? null,
        to: holding?.code ?? null,
        dataUnavailableCodes: evalRes.dataUnavailableCodes,
        reason: `候选池覆盖不足（${evalRes.dataUnavailableCodes.length} 只不可核验），暂停选优且不误清仓已有持仓`
      });
      continue;
    }

    if (evalRes.status === 'all_filtered_out') {
      if (holding && !pendingSell) {
        pendingSell = { code: holding.code, kind: 'risk', reason: '全池已核验标的均未通过趋势过滤，清仓转现金' };
      }
      rebalanceLogs.push({ date: t, action: 'cash_weak_pool', from: holding?.code ?? null, to: null, reason: '全池趋势不达标，转现金防守' });
      continue;
    }

    // candidates_ready
    const target = evalRes.top;
    if (holding?.code === target.code) {
      rebalanceLogs.push({ date: t, action: 'hold_top', from: holding.code, to: target.code, score: target.score, reason: `继续持有 Top 1 ${target.label}(${target.code})` });
      continue;
    }
    if (holding && !pendingSell) {
      pendingSell = { code: holding.code, kind: 'switch', reason: `5日调仓换入新 Top 1 ${target.label}(${target.code})` };
    }
    pendingBuy = { code: target.code, score: target.score, reason: `5日调仓买入 Top 1 ${target.label}(${target.code})` };
    rebalanceLogs.push({
      date: t,
      action: holding ? 'switch' : 'buy',
      from: holding?.code ?? null,
      to: target.code,
      score: target.score,
      reason: pendingBuy.reason
    });
  }

  if (!curve.length) {
    throw new AppError('回测起点当日即触发持仓断层，暂无可核验净值序列', { code: 'insufficient_history', status: 400 });
  }

  // 轮动组合没有单标持仓字段，沿用既有跨引擎指标契约。
  const baseMetrics = computePerformanceStats(curve, trades, initialCapital, { includeOosBreakdown: false });
  const endPoint = curve.at(-1);
  const equalWeightReturnPct = equalWeightAvailable && endPoint.equalWeight > 0
    ? +(((endPoint.equalWeight - initialCapital) / initialCapital) * 100).toFixed(2)
    : null;
  const equalWeightExcessReturnPct = equalWeightReturnPct == null
    ? null
    : +(baseMetrics.totalReturnPct - equalWeightReturnPct).toFixed(2);
  const usableEtfCount = etfStates.filter(s => s.ok).length;
  const excludedEtfs = etfStates.filter(s => !s.ok).map(s => s.meta.code);

  return {
    poolSize: pool.length,
    rebalancePeriod,
    terminatedReason,
    terminatedAt,
    brokenCode,
    lastVerifiedDate: endPoint.date,
    period: {
      startDate: curve[0].date,
      endDate: endPoint.date,
      tradingDays: curve.length,
      inSampleEnd: baseMetrics.inSampleEnd
    },
    costs: { initialCapital, commissionRate, minCommission, slippageRate, stampDutyRate: 0 },
    coverage: {
      usableEtfCount,
      poolSize: pool.length,
      excludedEtfs,
      staleValuationDays,
      equalWeightStaleDays,
      selectionPausedDays,
      marketGateUnavailableDays
    },
    metrics: {
      ...baseMetrics,
      totalFees: +totalFees.toFixed(2),
      cashDaysPct: +((cashDays / curve.length) * 100).toFixed(1),
      switchCount,
      pendingSellCarryDays
    },
    benchmarks: {
      hs300Available,
      hs300BrokenFrom,
      hs300ReturnPct: baseMetrics.benchmarkReturnPct,
      hs300ExcessReturnPct: baseMetrics.excessReturnPct,
      equalWeightAvailable,
      equalWeightBrokenFrom,
      equalWeightBrokenCode,
      equalWeightIncludedCodes: eqConstituents.map(c => c.code),
      equalWeightIncludedCount: eqConstituents.length,
      equalWeightReturnPct,
      equalWeightExcessReturnPct
    },
    currentSuggestion: lastEvalSuggestion,
    equityCurve: downsampleCurve(curve, 180, baseMetrics.inSampleEnd),
    rebalanceLogs: rebalanceLogs.slice(-80).reverse(),
    trades: trades.slice(-60).reverse(),
    ...(trace ? { trace, rebalanceTrace: rebalanceLogs } : {})
  };
}
