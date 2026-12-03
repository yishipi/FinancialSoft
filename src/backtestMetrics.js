import { AppError } from './input.js';

const TRADING_DAYS_PER_YEAR = 242;
const RISK_FREE_RETURN = 0.02;

const inSampleDayCount = total => Math.max(1, Math.floor(total * 0.7));

/** 统计真实可下决策的点位。选优仅使用样本内已经就绪的点位。 */
export function decisionCoverage(timeline, canEvaluate) {
  const dates = [...new Set(timeline.map(point => point.date))];
  const inSampleEnd = dates[inSampleDayCount(dates.length) - 1];
  const usable = timeline.filter(canEvaluate);
  const inSampleSignalBars = usable.filter(point => point.date <= inSampleEnd).length;
  return { usableSignalDays: new Set(usable.map(point => point.date)).size, usableSignalBars: usable.length,
    inSampleSignalBars, canRank: inSampleSignalBars > 0 };
}

/** 按交易日收盘切分样本与计算日收益，回撤使用原始净值频率。 */
export function computePerformanceStats(curve, trades, initialCapital) {
  if (!curve.length || !Number.isFinite(initialCapital) || initialCapital <= 0) {
    throw new AppError('绩效统计需要有效的初始资金和净值记录');
  }
  const byDay = new Map();
  for (const point of curve) byDay.set(point.day ?? point.date, point);
  const daily = [...byDay.values()];
  const inSampleDays = inSampleDayCount(daily.length);
  const split = daily[inSampleDays - 1];
  const inSampleEnd = split.day ?? split.date;
  const end = daily.at(-1);
  const totalReturnPct = returnPct(end.equity, initialCapital);
  const validBench = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const benchmarkReturnPct = validBench(end.benchmark) ? returnPct(end.benchmark, initialCapital) : null;
  const isReturnPct = returnPct(split.equity, initialCapital);
  const isBenchmarkPct = validBench(split.benchmark) ? returnPct(split.benchmark, initialCapital) : null;

  let peak = initialCapital;
  let maxDrawdown = 0;
  let isMaxDrawdown = 0;
  for (const point of curve) {
    peak = Math.max(peak, point.equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - point.equity) / peak);
    if ((point.day ?? point.date) <= inSampleEnd) isMaxDrawdown = maxDrawdown;
  }

  let previous = initialCapital;
  const dailyReturns = daily.map(({ equity }) => {
    const value = previous > 0 ? equity / previous - 1 : 0;
    previous = equity;
    return value;
  });
  const wins = trades.filter(trade => trade.netPnl > 0);
  const losses = trades.filter(trade => trade.netPnl < 0);
  const avgWin = wins.length ? mean(wins.map(trade => trade.returnPct)) : 0;
  const avgLoss = losses.length ? Math.abs(mean(losses.map(trade => trade.returnPct))) : 0;
  return {
    inSampleEnd,
    finalEquity: +end.equity.toFixed(2),
    totalReturnPct: +totalReturnPct.toFixed(2),
    annualReturnPct: annualizedReturn(end.equity, initialCapital, daily.length),
    benchmarkReturnPct: benchmarkReturnPct == null ? null : +benchmarkReturnPct.toFixed(2),
    excessReturnPct: benchmarkReturnPct == null ? null : +(totalReturnPct - benchmarkReturnPct).toFixed(2),
    isReturnPct: +isReturnPct.toFixed(2),
    isBenchmarkPct: isBenchmarkPct == null ? null : +isBenchmarkPct.toFixed(2),
    isExcessReturnPct: isBenchmarkPct == null ? null : +(isReturnPct - isBenchmarkPct).toFixed(2),
    isMaxDrawdownPct: +(isMaxDrawdown * 100).toFixed(2),
    isSharpe: annualSharpe(dailyReturns.slice(0, inSampleDays)),
    oosReturnPct: +returnPct(end.equity, split.equity).toFixed(2),
    oosBenchmarkPct: validBench(end.benchmark) && validBench(split.benchmark)
      ? +returnPct(end.benchmark, split.benchmark).toFixed(2) : null,
    maxDrawdownPct: +(maxDrawdown * 100).toFixed(2),
    sharpe: annualSharpe(dailyReturns),
    tradeCount: trades.length,
    winRatePct: trades.length ? +(100 * wins.length / trades.length).toFixed(1) : 0,
    profitLossRatio: avgLoss > 0 ? +(avgWin / avgLoss).toFixed(2) : null
  };
}

function annualizedReturn(equity, initialCapital, tradingDays) {
  if (!Number.isFinite(equity) || equity < 0 || tradingDays <= 0) return null;
  const percent = (Math.pow(equity / initialCapital, TRADING_DAYS_PER_YEAR / tradingDays) - 1) * 100;
  return Number.isFinite(percent) ? +percent.toFixed(2) : null;
}

function returnPct(end, start) {
  return start > 0 ? ((end - start) / start) * 100 : 0;
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function annualSharpe(returns) {
  if (returns.length < 2) return 0;
  const average = mean(returns);
  const variance = returns.reduce((sum, value) => sum + (value - average) ** 2, 0) / (returns.length - 1);
  const deviation = Math.sqrt(variance);
  return deviation > 1e-8
    ? +((average - RISK_FREE_RETURN / TRADING_DAYS_PER_YEAR) / deviation * Math.sqrt(TRADING_DAYS_PER_YEAR)).toFixed(2)
    : 0;
}

/** 保留曲线首尾，输出时统一将货币值保留两位小数。 */
export function downsampleCurve(curve, maxPoints = 120, keepDate = '') {
  const points = curve.length <= maxPoints ? curve : Array.from({ length: maxPoints }, (_, i) =>
    curve[Math.round(i * (curve.length - 1) / (maxPoints - 1))]
  );
  const boundary = keepDate && !points.some(point => point.date === keepDate)
    ? curve.find(point => point.date === keepDate) : null;
  if (boundary && points.length > 2) {
    const next = points.findIndex(point => point.date > boundary.date);
    points[next === points.length - 1 ? next - 1 : next] = boundary;
  }
  return points.map(point => ({
    ...point,
    equity: +point.equity.toFixed(2),
    benchmark: point.benchmark == null ? null : +point.benchmark.toFixed(2),
    ...(Object.hasOwn(point, 'equalWeight') ? { equalWeight: point.equalWeight == null ? null : +point.equalWeight.toFixed(2) } : {})
  }));
}
/** 买入后持有份额及收到的现金，按收盘价计值，分红留作现金。 */
export function buyAndHoldSeries(bars, corporateActions = null) {
  if (!corporateActions?.size) return bars.map(bar => bar.close / bars[0].close);
  let shares = 1;
  let cash = 0;
  return bars.map((bar, index) => {
    const event = index > 0 ? corporateActions.get(bar.date) : null;
    if (event) {
      cash += shares * event.dividend;
      shares *= event.splitRatio;
    }
    return (bar.close * shares + cash) / bars[0].close;
  });
}
