import { calcATR, calcBollinger, calcRSI, sma } from './indicators.js';
import { calcKalmanTrend, calcRSRS, detectMarketRegimeHMM } from './shortTermMath.js';

const hasPositiveVolume = bar => Number.isFinite(bar?.volume) && bar.volume > 0;
const hasKnownVolume = bar => Number.isFinite(bar?.volume) && bar.volume >= 0;
export const VOLUME_PRICE_STRATEGIES = new Set(['market_vp_trend', 'vp_mean_reversion']);
export const ATR_STYLE_STRATEGIES = new Set(['atr_vol_trend']);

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

/** 计算 20 日年化对数收益率波动率（样本标准差 × sqrt(242)），严格仅使用截至当前信号日窗口。 */
export function calcRealizedVol20(subBars = []) {
  if (!Array.isArray(subBars) || subBars.length < 21) return null;
  const tail = subBars.slice(-21);
  const rets = [];
  for (let i = 1; i < tail.length; i++) {
    if (!(tail[i].close > 0 && tail[i - 1].close > 0)) return null;
    rets.push(Math.log(tail[i].close / tail[i - 1].close));
  }
  const avg = mean(rets);
  if (avg == null || rets.length < 2) return null;
  const variance = rets.reduce((acc, r) => acc + (r - avg) ** 2, 0) / (rets.length - 1);
  return +Math.sqrt(Math.max(0, variance) * 242).toFixed(6);
}

/** 计算个股/ETF 量价微结构因子（量比、收盘位 CLV、OBV 趋势与底背离、20 日滚动量价成本线 VWAP）。 */
export function calcVolumePriceFactors(subBars = [], { strict = false } = {}) {
  const n = subBars.length;
  if (n < 2) return { volReady: false, clv: 0.5 };
  const last = subBars[n - 1];
  const prev20 = subBars.slice(Math.max(0, n - 21), n - 1);
  const last5 = subBars.slice(-5);
  const volumeAverage = (bars, required, legacyMinimum) => {
    if (strict) return bars.length === required && bars.every(hasKnownVolume) ? mean(bars.map(bar => bar.volume)) : null;
    const volumes = bars.filter(hasPositiveVolume).map(bar => bar.volume);
    return volumes.length >= legacyMinimum ? mean(volumes) : null;
  };
  const volMa20 = volumeAverage(prev20, 20, 10);
  const volMa5 = volumeAverage(last5, 5, 3);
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
  const obvReady = obvValidCount >= 10 && (strict ? volReady : hasPositiveVolume(last));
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

/** 只读取截至信号日的大盘。原量价策略按共同日期算 RS，风格策略与轮动要求完整输入。 */
export function calcMarketVolumePriceRegime(marketBars = [], targetBars = [], { strict = false } = {}) {
  const neutral = { available: false, state: 'unavailable', positionScale: 0, rs20: null, rs5: null, rsRising: false, mktVolRatio5: null };
  if (!Array.isArray(marketBars) || !marketBars.length || !Array.isArray(targetBars) || !targetBars.length) {
    return neutral;
  }
  const signalDate = targetBars[targetBars.length - 1].date;
  let end = marketBars.length - 1;
  while (end >= 0 && marketBars[end].date > signalDate) end--;
  if (end < 24 || marketBars[end].date !== signalDate) return neutral;
  const mktSub = marketBars.slice(Math.max(0, end - 119), end + 1);
  const mktCloses = mktSub.map(b => b.close);
  const mktLast = mktSub[mktSub.length - 1];
  const mktPrev = mktSub[mktSub.length - 2];
  const mktMa20 = sma(mktCloses, 20);
  const mktMa20Prev = sma(mktCloses.slice(0, -5), 20);
  const mktMa60 = sma(mktCloses, 60);
  const mktRsrs = mktSub.length >= 30 ? calcRSRS(mktSub, 18, 60) : null;
  const mktVp = calcVolumePriceFactors(mktSub, { strict });
  if (!mktVp.volReady || mktVp.volRatio5 == null) return neutral;
  const mktByDate = new Map(mktSub.map(bar => [bar.date, bar.close]));
  const aligned = targetBars.slice(strict ? -25 : -35).flatMap(bar => {
    const benchmark = mktByDate.get(bar.date);
    return bar.close > 0 && benchmark > 0 ? [[bar.close, benchmark]] : [];
  });
  if (strict && aligned.length < 25) return neutral;
  const [targetClose, marketClose] = aligned.at(-1) ?? [];
  const relativeReturn = days => {
    const prior = aligned.at(-days - 1);
    return prior ? +((targetClose / prior[0] - 1) - (marketClose / prior[1] - 1)).toFixed(4) : null;
  };
  const rs20 = relativeReturn(20);
  const rs5 = relativeReturn(5);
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
      mktVp.volRatio5 >= 1.0 &&
      (mktRsrs == null || mktRsrs.rightSkewScore >= -0.15)) {
    state = 'bull_expand';
    positionScale = 1;
  }

  return {
    available: true,
    state,
    positionScale,
    heavyDistribution,
    mktDayRet: +mktDayRet.toFixed(4),
    mktVolRatio20: mktVp.volRatio20,
    mktVolRatio5: mktVp.volRatio5,
    mktRsrs: mktRsrs?.rightSkewScore ?? null,
    rs20,
    rs5,
    rsRising: rs5 > 0 && (rs20 == null || rs20 > -0.02)
  };
}

/** 上证 sh000001 系统性放量暴跌兜底检测（单日跌幅 <= -2.0% && 量比 >= 1.3 && CLV <= 0.35）。 */
export function detectShanghaiSystemicCrash(shBars = [], signalDate = '') {
  if (!Array.isArray(shBars) || !shBars.length || !signalDate) return { available: false, crash: false };
  let end = shBars.length - 1;
  while (end >= 0 && shBars[end].date > signalDate) end--;
  if (end < 20 || shBars[end].date !== signalDate) return { available: false, crash: false };
  const sub = shBars.slice(Math.max(0, end - 30), end + 1);
  const last = sub[sub.length - 1];
  const prev = sub[sub.length - 2];
  const vp = calcVolumePriceFactors(sub, { strict: true });
  if (!vp.volReady || !(prev?.close > 0)) return { available: false, crash: false };
  const dayRet = last.close / prev.close - 1;
  const crash = dayRet <= -0.02 && vp.volRatio20 >= 1.3 && vp.clv <= 0.35;
  return { available: true, crash, dayRet: +dayRet.toFixed(4), volRatio20: vp.volRatio20, clv: vp.clv };
}

/**
 * 专供第 9 套 atr_vol_trend 使用的风格基准闸门：
 * 1) 主判据与 RS 使用对应风格基准日 K；
 * 2) 叠加 sh000001 系统性放量暴跌熔断兜底。
 */
export function calcStyleMarketGate(styleBars = [], shBars = [], targetBars = []) {
  const gate = calcMarketVolumePriceRegime(styleBars, targetBars, { strict: true });
  const shGate = calcMarketVolumePriceRegime(shBars, targetBars, { strict: true });
  if (!gate.available || !shGate.available) {
    return { ...gate, available: false, state: 'unavailable', positionScale: 0, shSystemicCrash: false };
  }
  const shCheck = detectShanghaiSystemicCrash(shBars, targetBars.at(-1).date);
  if (shCheck.crash) return { ...gate, state: 'bear_weak', positionScale: 0, shSystemicCrash: true };
  if ((shGate.heavyDistribution || (shGate.mktRsrs != null && shGate.mktRsrs <= -0.75)) && gate.state !== 'bear_weak') {
    if (gate.state === 'bull_expand') return { ...gate, state: 'range_shrink', positionScale: 0.6, shSystemicCrash: false };
    if (gate.mktDayRet < -0.01) return { ...gate, state: 'bear_weak', positionScale: 0, shSystemicCrash: false };
  }
  return { ...gate, shSystemicCrash: false };
}

/** 实盘绑定和历史回放共享同一窗口及指标输入。 */
export function prepareDailyStrategyFactors(history, marketDailyBars = [], styleMarketBars = null) {
  const subBars = history.slice(-120);
  const subCloses = subBars.map(bar => bar.close);
  return {
    subBars, subCloses, ma10: sma(subCloses, 10), ma20: sma(subCloses, 20),
    ma20Prev: sma(subCloses.slice(0, -5), 20), ma60: sma(subCloses, 60),
    hmm: detectMarketRegimeHMM(subBars), kf: calcKalmanTrend(subCloses),
    boll: calcBollinger(subCloses, 20, 2), rsi6: calcRSI(subCloses, 6), atr: calcATR(subBars, 14),
    rsrs: calcRSRS(subBars, 18, 60),
    vp: calcVolumePriceFactors(subBars),
    styleVp: Array.isArray(styleMarketBars) ? calcVolumePriceFactors(subBars, { strict: true }) : null,
    marketGate: calcMarketVolumePriceRegime(marketDailyBars, subBars),
    realizedVol20: calcRealizedVol20(subBars),
    styleGate: Array.isArray(styleMarketBars) ? calcStyleMarketGate(styleMarketBars, marketDailyBars, subBars) : null
  };
}
