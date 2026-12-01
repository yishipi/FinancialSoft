import { hasUnobservedWeekday, tradingDateEvidence } from './tradingClock.js';

/**
 * A股短线数学算法库（涵盖第一梯队经典量化 + 第二梯队进阶数学模型）：
 * 一、经典短线：
 *   1. RSRS 阻力支撑相对强度（OLS 斜率 + 修正标准分 + 右偏标准分，支持整序列预计算）
 *   2. R-Breaker 日内六价位（突破 + 冲高回落反转）
 *   3. Dual Thrust 非对称通道突破
 *   4. VWAP 分时偏离度 Z-Score（日内均值回归）
 *   5. 隔夜收益 vs 日内收益拆分（A股 T+1 短线反转/延续因子）
 * 二、进阶数学：
 *   6. 3状态高斯 HMM 隐马尔可夫市场状态识别（趋势拉升 / 震荡横盘 / 恐慌下跌）
 *   7. 二维常速度卡尔曼滤波（Kalman Filter 实时降噪与速度估计）
 *   8. DTW 动态时间规整历史相似形态统计（未来 1/3/5 日胜率与盈亏比）
 *   9. 协整配对价差与 AR(1) 回归半衰期（Pairs Cointegration Spread Z-Score）
 */

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr, avg = mean(arr)) {
  if (arr.length < 2) return 0;
  const v = arr.reduce((acc, x) => acc + (x - avg) ** 2, 0) / arr.length;
  return Math.sqrt(v);
}

export { barsBeforeQuoteDate as splitCompletedBars } from './tradingClock.js';

/** 简单一元线性回归 y = alpha + beta * x，返回 { alpha, beta, r2 }。 */
export function olsRegression(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const x0 = xs[0], y0 = ys[0];
  let sumX = 0, sumY = 0;
  // 先减去样本基点，避免恒定小数序列的均值舍入制造虚假方差。
  for (let i = 0; i < n; i++) {
    sumX += xs[i] - x0;
    sumY += ys[i] - y0;
  }
  const mx = sumX / n, my = sumY / n;
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] - x0) - mx;
    const dy = (ys[i] - y0) - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (!(sxx > n * (Number.EPSILON * Math.max(1, Math.abs(x0))) ** 2)) return null;
  if (syy <= n * (Number.EPSILON * Math.max(1, Math.abs(y0))) ** 2) return { alpha: y0 + my, beta: 0, r2: 0 };
  const beta = sxy / sxx;
  const alpha = y0 + my - beta * (x0 + mx);
  const r2 = Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy)));
  return { alpha, beta, r2 };
}

const MIN_RSRS_REGRESSIONS = 5;

/**
 * 一次性 O(N) 预计算整条 K 线序列的每日 RSRS 结果，供回测引擎 O(1) 查表提速。
 */
export function precomputeRSRSSeries(bars, windowN = 18, lookbackM = 60) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const out = new Array(n).fill(null);
  const firstMatureIndex = windowN + MIN_RSRS_REGRESSIONS - 1;
  if (n <= firstMatureIndex) return out;

  const regs = new Array(n).fill(null);
  for (let i = windowN - 1; i < n; i++) {
    regs[i] = regressRSRSWindow(bars, i + 1, windowN);
  }

  for (let i = firstMatureIndex; i < n; i++) {
    const latestReg = regs[i];
    if (!latestReg) continue;
    const betas = [];
    const start = Math.max(windowN - 1, i - lookbackM + 1);
    for (let j = start; j <= i; j++) {
      if (regs[j]) betas.push(regs[j].beta);
    }
    if (betas.length < MIN_RSRS_REGRESSIONS) continue;
    out[i] = formatRSRS(latestReg, betas);
  }
  return out;
}

/**
 * 1. RSRS（阻力支撑相对强度，光大证券经典择时算法）
 * 对过去 N 日 High 对 Low 做 OLS 回归求斜率 beta，再对最近 M 个斜率做 Z-Score 标准化并乘 R² 与右偏修正。
 */
export function calcRSRS(bars, windowN = 18, lookbackM = 60) {
  if (!Array.isArray(bars) || bars.length < windowN + MIN_RSRS_REGRESSIONS) return null;
  const betas = [];
  let latestReg = null;
  // 与 precomputeRSRSSeries 严格一致：成熟窗口恰好取最近 lookbackM 个斜率，且最新窗口回归失败时必须返回 null（绝不沿用前一日旧斜率）
  const startIdx = Math.max(windowN, bars.length - lookbackM + 1);
  for (let end = startIdx; end <= bars.length; end++) {
    const reg = regressRSRSWindow(bars, end, windowN);
    if (reg) {
      betas.push(reg.beta);
    }
    if (end === bars.length) {
      latestReg = reg;
    }
  }
  if (!latestReg || betas.length < MIN_RSRS_REGRESSIONS) return null;
  return formatRSRS(latestReg, betas);
}

function regressRSRSWindow(bars, end, windowN) {
  const lows = [];
  const highs = [];
  for (let i = end - windowN; i < end; i++) {
    lows.push(bars[i].low);
    highs.push(bars[i].high);
  }
  return olsRegression(lows, highs);
}

function formatRSRS(latestReg, betas) {
  const mu = mean(betas);
  const sigma = stdDev(betas, mu);
  const zScore = sigma > 1e-8 ? (latestReg.beta - mu) / sigma : 0;
  const modifiedScore = zScore * latestReg.r2;
  const rightSkewScore = latestReg.beta > 0 ? modifiedScore * latestReg.beta : Math.min(0, modifiedScore);

  let signal = 'neutral';
  let label = '阻力支撑均衡';
  if (rightSkewScore >= 0.7) { signal = 'bullish'; label = 'RSRS 强势看多（支撑强推）'; }
  else if (rightSkewScore <= -0.7) { signal = 'bearish'; label = 'RSRS 破位看空（阻力压制）'; }

  return {
    beta: +latestReg.beta.toFixed(4),
    r2: +latestReg.r2.toFixed(4),
    zScore: +zScore.toFixed(3),
    modifiedScore: +modifiedScore.toFixed(3),
    rightSkewScore: +rightSkewScore.toFixed(3),
    signal,
    label
  };
}

/**
 * 2. R-Breaker 日内六价位模型（prevBar 须为最近一个完整交易日 K 线）
 */
export function calcRBreaker(prevBar, currentPrice, intradayHigh, intradayLow) {
  if (!prevBar || !Number.isFinite(prevBar.high) || !Number.isFinite(prevBar.low) || !Number.isFinite(prevBar.close)) {
    return null;
  }
  const H = prevBar.high;
  const L = prevBar.low;
  if (H <= L) return null;
  const C = prevBar.close;
  const pivot = (H + L + C) / 3;
  // 保留最小报价档位以下的阈值差异，避免窄幅 ETF 的相邻判定线重合。
  const bBreak = +(H + 2 * (pivot - L)).toFixed(6); // 突破买点
  const sSetup = +(pivot + (H - L)).toFixed(6);     // 观察卖点
  const sEnter = +(2 * pivot - L).toFixed(6);       // 反转卖点
  const bEnter = +(2 * pivot - H).toFixed(6);       // 反转买点
  const bSetup = +(pivot - (H - L)).toFixed(6);     // 观察买点
  const sBreak = +(L - 2 * (H - pivot)).toFixed(6); // 突破卖点

  let state = 'range';
  let label = '处于日内观察区间';
  if (currentPrice != null) {
    const hi = intradayHigh ?? currentPrice;
    const lo = intradayLow ?? currentPrice;
    if (currentPrice > bBreak) {
      state = 'breakout_buy';
      label = '上破 R-Breaker 突破买点（趋势强势）';
    } else if (currentPrice < sBreak) {
      state = 'breakout_sell';
      label = '下破 R-Breaker 突破卖点（破位防守）';
    } else if (hi >= sSetup && currentPrice <= sEnter) {
      state = 'reversal_sell';
      label = '触及观察卖点后回落跌破反转卖点（冲高回落做T卖点）';
    } else if (lo <= bSetup && currentPrice >= bEnter) {
      state = 'reversal_buy';
      label = '探及观察买点后反抽站上反转买点（日内企稳低吸）';
    } else if (currentPrice >= sSetup) {
      state = 'near_sell_setup';
      label = '进入观察卖区，盯防冲高回落';
    } else if (currentPrice <= bSetup) {
      state = 'near_buy_setup';
      label = '进入观察买区，等待反抽确认';
    }
  }

  return { pivot: +pivot.toFixed(6), bBreak, sSetup, sEnter, bEnter, bSetup, sBreak, state, label };
}

/**
 * 3. Dual Thrust 非对称通道突破模型
 * completedBars 须为不含当日的前序完整历史交易日 K 线。
 */
export function calcDualThrust(completedBars, currentOpen, currentPrice, lookbackN = 4, k1 = 0.5, k2 = 0.55) {
  if (!Array.isArray(completedBars) || completedBars.length < lookbackN || !currentOpen) return null;
  const window = completedBars.slice(-lookbackN);
  const hh = Math.max(...window.map(b => b.high));
  const ll = Math.min(...window.map(b => b.low));
  const hc = Math.max(...window.map(b => b.close));
  const lc = Math.min(...window.map(b => b.close));
  const range = Math.max(hh - lc, hc - ll);
  if (range <= 0) return null;

  const upper = +(currentOpen + k1 * range).toFixed(3);
  const lower = +(currentOpen - k2 * range).toFixed(3);
  let state = 'inside';
  let label = '运行于 Dual Thrust 通道内部';
  if (currentPrice != null) {
    if (currentPrice > upper) { state = 'break_up'; label = `放量上破 Dual Thrust 上轨(${upper})`; }
    else if (currentPrice < lower) { state = 'break_down'; label = `跌破 Dual Thrust 下轨(${lower})`; }
  }
  return { upper, lower, range: +range.toFixed(3), state, label };
}

/**
 * 4. VWAP 日内偏离度 Z-Score（均值回归 / 日内做T核心信号）
 */
export function calcVwapZScore(trends, currentPrice) {
  if (!trends || !trends.avgPrice) return null;
  const price = currentPrice ?? trends.lastPrice;
  const vwap = trends.avgPrice;
  const diffPct = +(((price - vwap) / vwap) * 100).toFixed(2);
  const points = Array.isArray(trends.points) ? trends.points : [];

  let zScore = 0;
  let sigmaPct = 0;
  if (points.length >= 10) {
    const spreads = points.map(p => ((p.price - p.vwap) / p.vwap) * 100).filter(Number.isFinite);
    const mu = mean(spreads);
    const sd = stdDev(spreads, mu);
    sigmaPct = +sd.toFixed(3);
    zScore = sd > 0.05 ? +((diffPct - mu) / sd).toFixed(2) : 0;
  } else {
    zScore = +(diffPct / 0.8).toFixed(2);
  }

  let signal = 'neutral';
  let label = `分时紧贴均价线(${vwap})附近`;
  if (zScore >= 2.0 && diffPct >= 1.2) {
    signal = 'overbought_t_sell';
    label = `大幅偏离 VWAP 上方（Z=${zScore}，+${diffPct}%），警惕日内回踩/适合高抛做T`;
  } else if (zScore <= -2.0 && diffPct <= -1.2) {
    signal = 'oversold_t_buy';
    label = `深度偏离 VWAP 下方（Z=${zScore}，${diffPct}%），关注分时企稳低吸做T`;
  } else if (diffPct >= 0.4) {
    signal = 'above_vwap';
    label = `站稳分时均价线上方（+${diffPct}%）`;
  } else if (diffPct <= -0.4) {
    signal = 'below_vwap';
    label = `承压于分时均价线下方（${diffPct}%）`;
  }
  return { vwap, diffPct, sigmaPct, zScore, signal, label };
}

/**
 * 5. A股 T+1 隔夜收益 vs 日内收益拆分因子（completedBars 为不含当日的完整交易日）
 */
export function calcOvernightIntraday(completedBars, quote) {
  if (!quote?.prevClose || !quote?.open || !quote?.price) return null;
  const rOvernight = +(((quote.open / quote.prevClose) - 1) * 100).toFixed(2);
  const rIntraday = +(((quote.price / quote.open) - 1) * 100).toFixed(2);

  let ret5d = null;
  if (Array.isArray(completedBars) && completedBars.length >= 5) {
    const base = completedBars[completedBars.length - 5].close;
    if (base > 0) ret5d = +(((quote.price / base) - 1) * 100).toFixed(2);
  }

  const hi = quote.high ?? quote.price;
  const lo = quote.low ?? quote.price;
  const upperShadowRatio = hi > lo ? +((hi - Math.max(quote.open, quote.price)) / (hi - lo)).toFixed(2) : 0;

  let signal = 'neutral';
  let label = `隔夜 ${fmtSign(rOvernight)}%，日内 ${fmtSign(rIntraday)}%`;
  const volRatio = quote.volumeRatio;

  if (rOvernight >= 2.5 && Number.isFinite(volRatio) && volRatio >= 0 && volRatio < 1.25 && rIntraday < 0) {
    signal = 'gap_fade_risk';
    label = `缩量高开回落（隔夜+${rOvernight}%，日内${rIntraday}%），短期反转抛压重`;
  } else if (rOvernight <= -1.2 && rIntraday >= 1.5) {
    signal = 'weak_to_strong';
    label = `低开高走弱转强（隔夜${rOvernight}%，日内+${rIntraday}%），短线资金承接强`;
  } else if (ret5d != null && ret5d >= 16 && upperShadowRatio >= 0.45) {
    signal = 'short_reversal_sell';
    label = `5日急涨+${ret5d}%且出现长上影(${Math.round(upperShadowRatio * 100)}%)，防短期获利回吐`;
  } else if (ret5d != null && ret5d <= -10 && rIntraday >= 0.8) {
    signal = 'oversold_rebound';
    label = `5日超跌(${ret5d}%)后日内企稳翻红(+${rIntraday}%)，关注超跌反抽`;
  }

  return { rOvernight, rIntraday, ret5d, upperShadowRatio, signal, label };
}

/**
 * 6. 三状态高斯隐马尔可夫模型（HMM）市场微观状态识别
 * 观测特征：[5日均对数收益率（按 baseVol/√5 精确缩放）, 5日滚动波动率]
 * 隐状态：0=trend_up(趋势拉升), 1=range(震荡横盘), 2=downtrend(恐慌下跌)
 */
export function detectMarketRegimeHMM(bars) {
  if (!Array.isArray(bars) || bars.length < 25) {
    return {
      state: 'range',
      label: '震荡横盘态',
      probabilities: { trend_up: 0.25, range: 0.5, downtrend: 0.25 },
      confidence: 50,
      strategyAdvice: '数据周期较短，默认按震荡市处理（优先参考 VWAP 均值回归与支撑阻力）'
    };
  }

  const closes = bars.map(b => b.close);
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    rets.push(Math.log(Math.max(1e-6, closes[i]) / Math.max(1e-6, closes[i - 1])));
  }

  // 5 日均值的标准差按 1/√5 缩放；同时令趋势涨/跌态共享对称的 sdRet，彻底消除极端单边大涨时因尾部方差不对称导致的“大涨反判下跌”高斯特异现象
  const recentRets = rets.slice(-60);
  const rmsVol = Math.sqrt(mean(recentRets.map(r => r * r)));
  const baseVol = Math.max(0.005, stdDev(recentRets), rmsVol * 0.75);
  const meanScale = baseVol / Math.sqrt(5);
  const states = [
    { key: 'trend_up', muRet: 0.85 * meanScale, sdRet: 0.85 * meanScale, muVol: 1.0 * baseVol, sdVol: 0.50 * baseVol },
    { key: 'range', muRet: 0.0, sdRet: 0.52 * meanScale, muVol: 0.68 * baseVol, sdVol: 0.34 * baseVol },
    { key: 'downtrend', muRet: -0.95 * meanScale, sdRet: 0.85 * meanScale, muVol: 1.35 * baseVol, sdVol: 0.50 * baseVol }
  ];

  const trans = [
    [0.86, 0.11, 0.03],
    [0.08, 0.84, 0.08],
    [0.03, 0.12, 0.85]
  ];

  let logPi = [Math.log(0.33), Math.log(0.34), Math.log(0.33)];
  const logTrans = trans.map(row => row.map(v => Math.log(Math.max(1e-12, v))));
  const window = Math.min(rets.length, 60);
  const start = rets.length - window;

  // 在对数空间执行前向递推（log-sum-exp），彻底消除极端连续涨跌下的发射似然下溢失真
  for (let t = Math.max(5, start); t < rets.length; t++) {
    const ret5Avg = mean(rets.slice(t - 4, t + 1));
    const vol5 = stdDev(rets.slice(t - 4, t + 1));

    const nextLogPi = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      const terms = [logPi[0] + logTrans[0][j], logPi[1] + logTrans[1][j], logPi[2] + logTrans[2][j]];
      const logPrior = logSumExp(terms);
      const st = states[j];
      const logEmit = logGaussianPdf(ret5Avg, st.muRet, st.sdRet) + logGaussianPdf(vol5, st.muVol, st.sdVol);
      nextLogPi[j] = logPrior + logEmit;
    }
    const logNorm = logSumExp(nextLogPi);
    logPi = nextLogPi.map(v => v - logNorm);
  }
  const pi = logPi.map(v => Math.exp(v));

  const probs = {
    trend_up: +pi[0].toFixed(3),
    range: +pi[1].toFixed(3),
    downtrend: +pi[2].toFixed(3)
  };
  let bestIdx = 0;
  if (pi[1] > pi[bestIdx]) bestIdx = 1;
  if (pi[2] > pi[bestIdx]) bestIdx = 2;

  const meta = {
    trend_up: {
      label: '趋势拉升态',
      strategyAdvice: '宜顺势做多：提高 RSRS、卡尔曼速度与通道突破权重，回踩均线低吸而非逆势猜顶'
    },
    range: {
      label: '震荡横盘态',
      strategyAdvice: '宜高抛低吸：提高 VWAP 偏离度 Z-Score、R-Breaker 反转与协整均值回归权重，切忌追高突破'
    },
    downtrend: {
      label: '恐慌下跌态',
      strategyAdvice: '宜防守控仓：暂停追涨与左侧接飞刀，严格执行止损线，仅关注极端超卖后的快进快出反抽'
    }
  }[states[bestIdx].key];

  return {
    state: states[bestIdx].key,
    label: meta.label,
    probabilities: probs,
    confidence: Math.round(pi[bestIdx] * 100),
    strategyAdvice: meta.strategyAdvice
  };
}

/**
 * 7. 二维常速度卡尔曼滤波器（Kalman Filter）
 */
export function calcKalmanTrend(closes, processNoise = 1e-4, measureNoise = 8e-3) {
  if (!Array.isArray(closes) || closes.length < 10) return null;
  const logPrices = closes.map(c => Math.log(Math.max(1e-6, c)));
  let x0 = logPrices[0];
  let x1 = 0;
  let p00 = 1, p01 = 0, p10 = 0, p11 = 1;
  const q00 = processNoise;
  const q11 = processNoise * 0.25;
  const r = measureNoise;

  for (let i = 1; i < logPrices.length; i++) {
    const px0 = x0 + x1;
    const px1 = x1;
    const np00 = p00 + p01 + p10 + p11 + q00;
    const np01 = p01 + p11;
    const np10 = p10 + p11;
    const np11 = p11 + q11;

    const y = logPrices[i] - px0;
    const s = np00 + r;
    const k0 = np00 / s;
    const k1 = np10 / s;

    x0 = px0 + k0 * y;
    x1 = px1 + k1 * y;
    p00 = (1 - k0) * np00;
    p01 = (1 - k0) * np01;
    p10 = np10 - k1 * np00;
    p11 = np11 - k1 * np01;
  }

  const filteredPrice = +Math.exp(x0).toFixed(3);
  const rawPrice = closes[closes.length - 1];
  const velocityPct = +(x1 * 100).toFixed(3);
  const residualPct = +(((rawPrice - filteredPrice) / filteredPrice) * 100).toFixed(2);

  let direction = 'flat';
  let label = `卡尔曼趋势走平（速度 ${fmtSign(velocityPct)}%/日）`;
  if (velocityPct >= 0.25) {
    direction = 'up';
    label = `卡尔曼滤波向上加速（+${velocityPct}%/日，偏离 ${fmtSign(residualPct)}%）`;
  } else if (velocityPct <= -0.25) {
    direction = 'down';
    label = `卡尔曼滤波向下走弱（${velocityPct}%/日，偏离 ${fmtSign(residualPct)}%）`;
  }

  return { filteredPrice, velocityPct, residualPct, direction, label };
}

/**
 * 8. DTW（动态时间规整）历史相似形态统计
 * 逐日滑窗搜索历史最相似片段，限制精选比例（仅保留前 ~30% 且 DTW 距离 <= 1.25 的真正相似形态）。
 */
export function calcDTWAnalogues(bars, window = 12, topK = 15) {
  // 严格保证候选窗口及其 T+5 后续收益全部落在当前查询窗口之前（零重叠、零自相关泄露）
  if (!Array.isArray(bars) || bars.length < window * 2 + 15) return null;
  const closes = bars.map(b => b.close);
  const queryStart = closes.length - window;
  const query = zNormalize(closes.slice(queryStart));
  if (!query) return null;

  const candidates = [];
  // 候选片段 endIdx = start + window - 1，其 T+5 索引为 endIdx + 5，必须严格 < queryStart
  const maxStart = queryStart - window - 5;
  if (maxStart < 0) return null;
  const band = 2;
  for (let start = 0; start <= maxStart; start++) {
    const seg = zNormalize(closes.slice(start, start + window));
    if (!seg) continue;
    const dist = dtwDistance(query, seg, band);
    if (dist > 1.25) continue;
    const endIdx = start + window - 1;
    const base = closes[endIdx];
    candidates.push({
      start,
      endDate: bars[endIdx].date,
      dist,
      ret1: ((closes[endIdx + 1] / base) - 1) * 100,
      ret3: ((closes[endIdx + 3] / base) - 1) * 100,
      ret5: ((closes[endIdx + 5] / base) - 1) * 100
    });
  }

  candidates.sort((a, b) => a.dist - b.dist);
  const minGap = Math.max(1, Math.floor(window / 2));
  const maxPool = Math.max(5, Math.floor((maxStart + 1) / minGap));
  // 精选前 ~30% 最相似片段，避免把绝大部分历史都混进来退化成区间均值
  const effectiveK = Math.min(topK, Math.max(5, Math.floor(maxPool * 0.3)));

  const picked = [];
  for (const c of candidates) {
    if (picked.every(p => Math.abs(p.start - c.start) >= minGap)) {
      picked.push(c);
      if (picked.length >= effectiveK) break;
    }
  }
  if (picked.length < 5) return null;

  const statsFor = key => {
    const vals = picked.map(p => p[key]);
    const wins = vals.filter(v => v > 0);
    const losses = vals.filter(v => v < 0);
    const avgWin = wins.length ? mean(wins) : 0;
    const avgLoss = losses.length ? Math.abs(mean(losses)) : 0;
    return {
      winRate: +((wins.length / vals.length) * 100).toFixed(1),
      avgReturn: +(mean(vals)).toFixed(2),
      profitLossRatio: avgLoss > 0 ? +(avgWin / avgLoss).toFixed(2) : null
    };
  };

  const d1 = statsFor('ret1');
  const d3 = statsFor('ret3');
  const d5 = statsFor('ret5');
  let signal = 'neutral';
  if (d3.winRate >= 62 && d3.avgReturn > 0.5) signal = 'bullish';
  else if (d3.winRate <= 38 && d3.avgReturn < -0.5) signal = 'bearish';

  return {
    sampleCount: picked.length,
    window,
    avgDistance: +(mean(picked.map(p => p.dist))).toFixed(3),
    next1d: d1,
    next3d: d3,
    next5d: d5,
    signal,
    label: `精选 ${picked.length} 次高相似 DTW 形态：3日胜率 ${d3.winRate}%，均收益 ${fmtSign(d3.avgReturn)}%，${d3.profitLossRatio == null ? '无亏损样本' : '盈亏比 ' + d3.profitLossRatio}`
  };
}

/**
 * 9. 协整配对价差与均值回归半衰期（目标标的 vs 大盘/同类基准）
 * 只在截至最新交易日的连续共同区间拟合，残差相邻项对应一个交易日。
 */
export function calcPairsSpread(targetBars, benchmarkBars, window = 45, holidays = []) {
  if (!Array.isArray(targetBars) || !Array.isArray(benchmarkBars)) return null;
  const calendar = tradingDateEvidence([], holidays);
  const aligned = [];
  const length = Math.min(window, targetBars.length, benchmarkBars.length);
  let nextDate;
  for (let i = 1; i <= length; i++) {
    const target = targetBars.at(-i);
    const benchmark = benchmarkBars.at(-i);
    const date = target.date;
    if (!date || date !== benchmark.date || !(target.close > 0 && benchmark.close > 0) ||
        (nextDate && (date >= nextDate || hasUnobservedWeekday(date, nextDate, calendar)))) break;
    aligned.push({ a: Math.log(target.close), b: Math.log(benchmark.close) });
    nextDate = date;
  }
  if (aligned.length < 25) return null;
  const slice = aligned.reverse();

  const xs = slice.map(p => p.b);
  const ys = slice.map(p => p.a);
  const reg = olsRegression(xs, ys);
  if (!reg) return null;

  const residuals = slice.map(p => p.a - (reg.alpha + reg.beta * p.b));
  const mu = mean(residuals);
  const sd = stdDev(residuals, mu);
  const zScore = sd > 1e-8 ? +((residuals[residuals.length - 1] - mu) / sd).toFixed(2) : 0;

  const prevEps = residuals.slice(0, -1);
  const deltaEps = residuals.slice(1).map((v, i) => v - residuals[i]);
  // Engle-Granger 第二阶段单位根检验严格对零均值残差做「无截距」回归：Δε_t = γ · ε_{t-1} + u_t，
  // 与 statsmodels.tsa.stattools.coint (maxlag=0, adfuller regression='n') 保持完全一致
  let adfTStat = null;
  let gamma = null;
  let halfLife = null;
  let meanReverting = false;
  const nObs = prevEps.length;
  if (nObs >= 15) {
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < nObs; i++) {
      sxx += prevEps[i] * prevEps[i];
      sxy += prevEps[i] * deltaEps[i];
    }
    if (sxx > 1e-12) {
      gamma = sxy / sxx;
      let rss = 0;
      for (let i = 0; i < nObs; i++) {
        const err = deltaEps[i] - gamma * prevEps[i];
        rss += err * err;
      }
      const df = nObs - 1;
      if (df > 0) {
        const seGamma = Math.sqrt((rss / df) / sxx);
        if (seGamma > 1e-12) adfTStat = +(gamma / seGamma).toFixed(3);
      }
    }
  }
  // MacKinnon (2010) 两序列带截距 Engle-Granger 协整检验 5% 有限样本临界值（N=2, trend='c'）
  // 45 点样本下约为 -3.479，与 statsmodels.tsa.stattools.coint 口径一致
  const egCrit5 = nObs >= 15 ? +(-3.3377 - 5.967 / nObs - 8.98 / (nObs * nObs)).toFixed(3) : -3.5;

  if (gamma != null && gamma < -0.02 && gamma > -0.99) {
    const hl = -Math.log(2) / Math.log(1 + gamma);
    if (Number.isFinite(hl) && hl > 0) {
      halfLife = +hl.toFixed(1);
      // 同时满足半衰期合理且通过 MacKinnon 两序列 Engle-Granger 5% 临界值才标记为有效协整均值回归
      meanReverting = halfLife <= 25 && adfTStat != null && adfTStat <= egCrit5;
    }
  }

  let signal = 'neutral';
  let label = `相对大盘价差 Z=${zScore}${halfLife ? `（半衰期 ${halfLife}日）` : ''}`;
  if (meanReverting && zScore <= -1.8) {
    signal = 'undervalued_rebound';
    label = `相对基准超跌偏离（Z=${zScore}，回归半衰期 ${halfLife}日），存在补涨回归机会`;
  } else if (meanReverting && zScore >= 1.8) {
    signal = 'overextended_fade';
    label = `相对基准短期超涨（Z=+${zScore}，回归半衰期 ${halfLife}日），谨防价差回吐`;
  }

  return {
    beta: +reg.beta.toFixed(3),
    r2: +reg.r2.toFixed(3),
    zScore,
    halfLife,
    adfTStat,
    egCrit5,
    meanReverting,
    signal,
    label
  };
}

function logGaussianPdf(x, mu, sd) {
  const s = Math.max(1e-6, sd);
  const z = (x - mu) / s;
  return -0.5 * Math.log(2 * Math.PI) - Math.log(s) - 0.5 * z * z;
}

function logSumExp(arr) {
  const m = Math.max(...arr);
  let sum = 0;
  for (const v of arr) sum += Math.exp(v - m);
  return m + Math.log(Math.max(sum, 1e-300));
}

function zNormalize(arr) {
  const mu = mean(arr);
  const sd = stdDev(arr, mu);
  if (sd < 1e-8) return null;
  return arr.map(v => (v - mu) / sd);
}

function dtwDistance(a, b, band) {
  const n = a.length;
  const m = b.length;
  const INF = 1e12;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(INF));
  dp[0][0] = 0;
  for (let i = 1; i <= n; i++) {
    const jStart = Math.max(1, i - band);
    const jEnd = Math.min(m, i + band);
    for (let j = jStart; j <= jEnd; j++) {
      const cost = Math.abs(a[i - 1] - b[j - 1]);
      dp[i][j] = cost + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[n][m] / n;
}

function fmtSign(v) {
  return `${v >= 0 ? '+' : ''}${v}`;
}
