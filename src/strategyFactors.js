import { calcATR, calcBollinger, calcRSI, sma } from './indicators.js';
import { calcKalmanTrend, calcRSRS, detectMarketRegimeHMM } from './shortTermMath.js';

const hasPositiveVolume = bar => Number.isFinite(bar?.volume) && bar.volume > 0;

function mean(values) {
  return values.length ? values.reduce((acc, v) => acc + v, 0) / values.length : null;
}

function closeLocationValue(bar) {
  if (!bar) return 0.5;
  const range = bar.high - bar.low;
  return range > 1e-8 ? Math.max(0, Math.min(1, (bar.close - bar.low) / range)) : 0.5;
}

function rollingVwap(bars) {
  let pv = 0;
  let vol = 0;
  for (const bar of bars) {
    if (!hasPositiveVolume(bar)) continue;
    const typical = (bar.high + bar.low + bar.close) / 3;
    pv += typical * bar.volume;
    vol += bar.volume;
  }
  return vol > 0 ? pv / vol : null;
}

/** 计算个股/ETF 量价微结构因子（量比、收盘位 CLV、OBV 趋势与底背离、20 日滚动量价成本线 VWAP）。 */
export function calcVolumePriceFactors(subBars = []) {
  const n = subBars.length;
  if (n < 2) return { volReady: false, clv: 0.5 };
  const last = subBars[n - 1];
  const prev20 = subBars.slice(Math.max(0, n - 21), n - 1);
  const prev20Vols = prev20.filter(hasPositiveVolume).map(b => b.volume);
  const last5Vols = subBars.slice(Math.max(0, n - 5)).filter(hasPositiveVolume).map(b => b.volume);
  const volMa20 = prev20Vols.length >= 10 ? mean(prev20Vols) : null;
  const volMa5 = last5Vols.length >= 3 ? mean(last5Vols) : null;
  const volReady = Boolean(hasPositiveVolume(last) && volMa20 > 0);
  const volRatio20 = volReady ? +(last.volume / volMa20).toFixed(3) : null;
  const volRatio5 = volMa5 > 0 && volMa20 > 0 ? +(volMa5 / volMa20).toFixed(3) : null;
  const clv = +closeLocationValue(last).toFixed(3);
  const high20 = prev20.length ? Math.max(...prev20.map(b => b.high)) : last.high;
  const low20 = prev20.length ? Math.min(...prev20.map(b => b.low)) : last.low;

  // 能量潮 OBV 及其 10 日均线、20 日高点与 10 日价量底背离
  const obvSeries = [0];
  let obvValidCount = 0;
  for (let i = 1; i < n; i++) {
    const cur = subBars[i];
    const prev = subBars[i - 1];
    let delta = 0;
    if (hasPositiveVolume(cur)) {
      obvValidCount++;
      if (cur.close > prev.close) delta = cur.volume;
      else if (cur.close < prev.close) delta = -cur.volume;
    }
    obvSeries.push(obvSeries[i - 1] + delta);
  }
  const obvReady = obvValidCount >= 10 && hasPositiveVolume(last);
  const obvNow = obvSeries[n - 1];
  const obvMa10 = obvReady ? mean(obvSeries.slice(Math.max(0, n - 10))) : null;
  const prev20Obv = obvSeries.slice(Math.max(0, n - 21), n - 1);
  const obvHigh20 = obvReady && prev20Obv.length ? Math.max(...prev20Obv) : null;
  const obvRising = Boolean(obvReady && obvMa10 != null && obvNow > obvMa10);
  const obvBreakout = Boolean(obvReady && obvHigh20 != null && obvNow >= obvHigh20);

  let obvBullDiv = false;
  if (obvReady && n >= 15) {
    const recentStart = Math.max(0, n - 15);
    let priorLowIdx = -1;
    let priorLowClose = Infinity;
    for (let i = recentStart; i < n - 3; i++) {
      if (subBars[i].close < priorLowClose) {
        priorLowClose = subBars[i].close;
        priorLowIdx = i;
      }
    }
    if (priorLowIdx >= 0 && last.close <= priorLowClose * 1.015 && obvNow > obvSeries[priorLowIdx]) {
      obvBullDiv = true;
    }
  }

  const vwap20 = rollingVwap(subBars.slice(Math.max(0, n - 20)));
  const vwap20Prev = n >= 25 ? rollingVwap(subBars.slice(Math.max(0, n - 25), n - 5)) : null;

  return {
    volReady,
    volRatio20,
    volRatio5,
    clv,
    high20,
    low20,
    obvReady,
    obvRising,
    obvBreakout,
    obvBullDiv,
    vwap20,
    vwap20Rising: Boolean(vwap20 != null && vwap20Prev != null && vwap20 > vwap20Prev)
  };
}

/** 结合大盘日 K 量价状态与个股相对大盘强弱（RS），严格只使用截至当前信号日的大盘数据。 */
export function calcMarketVolumePriceRegime(marketBars = [], targetBars = []) {
  const neutral = { available: false, state: 'neutral', positionScale: 1, rs20: null, rs5: null, rsRising: false, mktVolRatio5: null };
  if (!Array.isArray(marketBars) || !marketBars.length || !Array.isArray(targetBars) || !targetBars.length) {
    return neutral;
  }
  const signalDate = targetBars[targetBars.length - 1].date;
  let end = marketBars.length - 1;
  while (end >= 0 && marketBars[end].date > signalDate) end--;
  if (end < 24) return neutral;
  const mktSub = marketBars.slice(Math.max(0, end - 119), end + 1);
  const mktCloses = mktSub.map(b => b.close);
  const mktLast = mktSub[mktSub.length - 1];
  const mktPrev = mktSub[mktSub.length - 2];
  const mktMa20 = sma(mktCloses, 20);
  const mktMa20Prev = sma(mktCloses.slice(0, -5), 20);
  const mktMa60 = sma(mktCloses, 60);
  const mktRsrs = mktSub.length >= 30 ? calcRSRS(mktSub, 18, 60) : null;
  const mktVp = calcVolumePriceFactors(mktSub);
  const mktDayRet = mktPrev?.close > 0 ? mktLast.close / mktPrev.close - 1 : 0;

  const heavyDistribution = mktDayRet <= -0.015 && mktVp.volRatio20 != null && mktVp.volRatio20 >= 1.25 && mktVp.clv <= 0.35;
  const trendDown = (mktMa20 != null && mktMa20Prev != null && mktLast.close < mktMa20 && mktMa20 < mktMa20Prev &&
    (mktRsrs == null || mktRsrs.rightSkewScore < 0.15)) ||
    (mktMa60 != null && mktLast.close < mktMa60 * 0.99 && mktMa20 != null && mktLast.close < mktMa20);

  let state = 'range_shrink';
  let positionScale = 0.6;
  if (heavyDistribution || trendDown || (mktRsrs != null && mktRsrs.rightSkewScore <= -0.55)) {
    state = 'bear_weak';
    positionScale = 0;
  } else if (mktMa20 != null && mktLast.close >= mktMa20 &&
      (mktMa20Prev == null || mktMa20 >= mktMa20Prev * 0.998) &&
      (mktVp.volRatio5 == null || mktVp.volRatio5 >= 1.0) &&
      (mktRsrs == null || mktRsrs.rightSkewScore >= -0.15)) {
    state = 'bull_expand';
    positionScale = 1;
  }

  // 计算个股相对上证的 5 日 / 20 日超额收益（按共同交易日对齐）
  const mktByDate = new Map(mktSub.map(b => [b.date, b.close]));
  const aligned = [];
  for (let i = Math.max(0, targetBars.length - 35); i < targetBars.length; i++) {
    const bar = targetBars[i];
    const mc = mktByDate.get(bar.date);
    if (mc > 0 && bar.close > 0) aligned.push([bar.close, mc]);
  }
  let rs20 = null;
  let rs5 = null;
  if (aligned.length >= 21) {
    const [tc, mc] = aligned[aligned.length - 1];
    const [tc20, mc20] = aligned[aligned.length - 21];
    rs20 = +((tc / tc20 - 1) - (mc / mc20 - 1)).toFixed(4);
  }
  if (aligned.length >= 6) {
    const [tc, mc] = aligned[aligned.length - 1];
    const [tc5, mc5] = aligned[aligned.length - 6];
    rs5 = +((tc / tc5 - 1) - (mc / mc5 - 1)).toFixed(4);
  }

  return {
    available: true,
    state,
    positionScale,
    mktDayRet: +mktDayRet.toFixed(4),
    mktVolRatio20: mktVp.volRatio20,
    mktVolRatio5: mktVp.volRatio5,
    mktRsrs: mktRsrs?.rightSkewScore ?? null,
    rs20,
    rs5,
    rsRising: Boolean((rs5 != null && rs5 > 0) && (rs20 == null || rs20 > -0.02))
  };
}

/** 实盘绑定和历史回放共享同一窗口及指标输入。 */
export function prepareDailyStrategyFactors(history, marketDailyBars = []) {
  const subBars = history.slice(-120);
  const subCloses = subBars.map(bar => bar.close);
  return {
    subBars, subCloses, ma10: sma(subCloses, 10), ma20: sma(subCloses, 20),
    ma20Prev: sma(subCloses.slice(0, -5), 20), ma60: sma(subCloses, 60),
    hmm: detectMarketRegimeHMM(subBars), kf: calcKalmanTrend(subCloses),
    boll: calcBollinger(subCloses, 20, 2), rsi6: calcRSI(subCloses, 6), atr: calcATR(subBars, 14),
    rsrs: calcRSRS(subBars, 18, 60),
    vp: calcVolumePriceFactors(subBars),
    marketGate: calcMarketVolumePriceRegime(marketDailyBars, subBars)
  };
}
