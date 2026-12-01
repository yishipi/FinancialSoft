/** 纯数学技术指标库：均线、EMA、MACD、RSI、KDJ、布林带、ATR、支撑与压力位。 */

export function sma(values, period) {
  if (values.length < period || period <= 0) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return +(sum / period).toFixed(4);
}

export function emaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function macdSeries(closes, shortPeriod = 12, longPeriod = 26, signalPeriod = 9) {
  const emaShort = emaSeries(closes, shortPeriod);
  const emaLong = emaSeries(closes, longPeriod);
  const dif = closes.map((_, i) => emaShort[i] - emaLong[i]);
  const dea = emaSeries(dif, signalPeriod);
  const hist = dif.map((v, i) => (v - dea[i]) * 2);
  return { dif, dea, hist };
}

export function calcMACD(closes, shortPeriod = 12, longPeriod = 26, signalPeriod = 9) {
  if (closes.length < longPeriod + signalPeriod) return null;
  const { dif, dea, hist } = macdSeries(closes, shortPeriod, longPeriod, signalPeriod);
  const last = closes.length - 1;
  const prev = last - 1;
  const goldenCross = dif[prev] <= dea[prev] && dif[last] > dea[last];
  const deathCross = dif[prev] >= dea[prev] && dif[last] < dea[last];
  return {
    dif: +dif[last].toFixed(4),
    dea: +dea[last].toFixed(4),
    hist: +hist[last].toFixed(4),
    prevHist: +hist[prev].toFixed(4),
    histExpanding: Math.abs(hist[last]) > Math.abs(hist[prev]),
    histTurningUp: hist[last] > hist[prev],
    goldenCross,
    deathCross,
    aboveZero: dif[last] > 0 && dea[last] > 0
  };
}

export function rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = rsiFromAverages(avgGain, avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    out[i] = rsiFromAverages(avgGain, avgLoss);
  }
  return out;
}

function rsiFromAverages(gain, loss) {
  if (!gain && !loss) return 50;
  return loss === 0 ? 100 : +(100 - 100 / (1 + gain / loss)).toFixed(2);
}

export function calcRSI(closes, period = 14) {
  return rsiSeries(closes, period).at(-1) ?? null;
}

export function calcKDJ(bars, period = 9) {
  if (bars.length < period) return null;
  let k = 50;
  let d = 50;
  let prevK = 50;
  let prevD = 50;
  for (let i = period - 1; i < bars.length; i++) {
    let lowN = Infinity;
    let highN = -Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (bars[j].low < lowN) lowN = bars[j].low;
      if (bars[j].high > highN) highN = bars[j].high;
    }
    const rsv = highN === lowN ? 50 : ((bars[i].close - lowN) / (highN - lowN)) * 100;
    prevK = k;
    prevD = d;
    k = (2 / 3) * k + (1 / 3) * rsv;
    d = (2 / 3) * d + (1 / 3) * k;
  }
  const j = 3 * k - 2 * d;
  return {
    k: +k.toFixed(2),
    d: +d.toFixed(2),
    j: +j.toFixed(2),
    goldenCross: prevK <= prevD && k > d,
    deathCross: prevK >= prevD && k < d
  };
}

/** 交易判断可直接读取原始精度，展示默认使用既有的小数位。 */
export function calcBollinger(closes, period = 20, multiplier = 2, { round = true } = {}) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const base = slice[0];
  const meanOffset = slice.reduce((sum, value) => sum + (value - base), 0) / period;
  const mid = base + meanOffset;
  const variance = slice.reduce((acc, value) => acc + ((value - base) - meanOffset) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  const deviation = multiplier * std;
  const upper = mid + deviation;
  const lower = mid - deviation;
  const price = closes[closes.length - 1];
  const percentB = deviation <= Number.EPSILON * Math.abs(mid) ? 0.5 : 0.5 + ((price - base) - meanOffset) / (2 * deviation);
  const bandwidth = mid ? (upper - lower) / mid * 100 : 0;
  if (!round) return { upper, mid, lower, bandwidth, percentB };
  return {
    upper: +upper.toFixed(4),
    mid: +mid.toFixed(4),
    lower: +lower.toFixed(4),
    bandwidth: +bandwidth.toFixed(2),
    percentB: +percentB.toFixed(3)
  };
}

export function calcATR(bars, period = 14) {
  if (bars.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    const pc = bars[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return +atr.toFixed(4);
}

export function computeTechnicalSnapshot(bars) {
  if (!Array.isArray(bars) || bars.length === 0) {
    return null;
  }
  const closes = bars.map(b => b.close);
  const last = bars[bars.length - 1];
  const ma5 = sma(closes, 5);
  const ma10 = sma(closes, 10);
  const ma20 = sma(closes, 20);
  const ma60 = sma(closes, 60);
  const macd = calcMACD(closes);
  const rsi6 = calcRSI(closes, 6);
  const rsi14 = calcRSI(closes, 14);
  const kdj = calcKDJ(bars, 9);
  const boll = calcBollinger(closes, 20, 2);
  const atr14 = calcATR(bars, 14);

  const recent20 = bars.slice(-20);
  const recent60 = bars.slice(-60);
  const support20 = Math.min(...recent20.map(b => b.low));
  const resistance20 = Math.max(...recent20.map(b => b.high));
  const support60 = Math.min(...recent60.map(b => b.low));
  const resistance60 = Math.max(...recent60.map(b => b.high));

  const volRatio5 = volumeRatio(bars, 5);
  const volRatio20 = volumeRatio(bars, 20);

  return {
    barsCount: bars.length,
    lastClose: last.close,
    ma5,
    ma10,
    ma20,
    ma60,
    macd,
    rsi6,
    rsi14,
    kdj,
    boll,
    atr14,
    volRatio5,
    volRatio20,
    support20: +support20.toFixed(4),
    resistance20: +resistance20.toFixed(4),
    support60: +support60.toFixed(4),
    resistance60: +resistance60.toFixed(4)
  };
}

/** 量比需要当日和参照窗口内的真实成交量，零成交是有效观测。 */
function volumeRatio(bars, period) {
  const last = bars.at(-1).volume;
  const window = bars.slice(-(period + 1), -1).map(bar => bar.volume);
  if (!Number.isFinite(last) || window.length < period || !window.every(Number.isFinite)) return null;
  const average = sma(window, period);
  return average > 0 ? +(last / average).toFixed(2) : null;
}
