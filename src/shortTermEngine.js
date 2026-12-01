import { ACTION_LABELS, clampScore as clamp, mapScoreToAction } from './signalActions.js';
import { sma } from './indicators.js';
import { MINUTE_PRICES_ENABLED } from './market/features.js';
import { barsBeforeQuoteDate, parseHolidays } from './tradingClock.js';
import {
  calcDTWAnalogues,
  calcDualThrust,
  calcKalmanTrend,
  calcOvernightIntraday,
  calcPairsSpread,
  calcRBreaker,
  calcRSRS,
  calcVwapZScore,
  detectMarketRegimeHMM
} from './shortTermMath.js';

/**
 * 大盘短线数学全景诊断（HMM 市场状态 + RSRS + 卡尔曼趋势 + DTW 相似形态）。
 */
export function analyzeMarketShortTerm(overview) {
  const bars = overview?.shKline || [];
  const sh = overview?.indices?.find(i => i.code === '000001') || overview?.indices?.[0];
  const closes = bars.map(b => b.close);
  const completedBars = barsBeforeQuoteDate(bars, overview?.marketDate || sh?.quoteDate);

  const hmm = detectMarketRegimeHMM(bars);
  const rsrs = calcRSRS(bars, 18, 60);
  const kalman = calcKalmanTrend(closes);
  const dtw = calcDTWAnalogues(bars, 12, 15);
  const prevBar = completedBars.at(-1);
  const rBreaker = calcRBreaker(prevBar, sh?.price, sh?.high, sh?.low);
  const dualThrust = calcDualThrust(completedBars, sh?.open, sh?.price);

  return {
    regime: hmm,
    algorithms: { rsrs, kalman, dtw, rBreaker, dualThrust },
    advice: buildMarketPlaybook(hmm, rsrs, kalman, dtw)
  };
}

/**
 * 个股 / ETF 自适应短线算法包引擎：
 * 根据 HMM 识别的当前市场/个股微观状态，动态切换第一+第二梯队数学模型的融合权重，
 * 输出短线评分、操作建议、日内做T提示及已启用的数学指标。
 */
export function analyzeTargetShortTerm(bundle, marketOverview, settings = {}) {
  const bars = bundle.dailyKline || [];
  const closes = bars.map(b => b.close);
  const quote = bundle.quote || {};
  const completedBars = barsBeforeQuoteDate(bars, quote.quoteDate);
  const prevBar = completedBars.at(-1);
  const factors = bundle.strategyFactors;
  const ma20 = factors ? factors.ma20 : sma(closes, 20);
  const ma60 = factors ? factors.ma60 : sma(closes, 60);
  const aboveMA60 = !ma60 || (quote.price != null && quote.price >= ma60 * 0.985);

  const hmm = factors ? factors.hmm : detectMarketRegimeHMM(bars);
  const rsrs = factors ? factors.rsrs : calcRSRS(bars, 18, 60);
  const rBreaker = calcRBreaker(prevBar, quote.price, quote.high, quote.low);
  const dualThrust = calcDualThrust(completedBars, quote.open, quote.price, 5, 0.55, 0.55);
  const vwapZ = MINUTE_PRICES_ENABLED ? calcVwapZScore(bundle.trends, quote.price) : null;
  const overnight = calcOvernightIntraday(completedBars, quote);
  const kalman = factors ? factors.kf : calcKalmanTrend(closes);
  const dtw = calcDTWAnalogues(bars, 12, 15);
  const pairs = marketOverview?.shKline?.length ? calcPairsSpread(bars, marketOverview.shKline, 45, parseHolidays(settings.holidays)) : null;

  // 各子算法独立归一到 0..100 分（同步 V2 回测结论：提升 RSRS & 卡尔曼+DTW 地位，对突破加 MA20/防追高过滤）
  const scores = {
    rsrs: scoreRSRS(rsrs),
    breakout: scoreBreakout(rBreaker, dualThrust, quote, ma20),
    meanRev: scoreMeanReversion(vwapZ, rBreaker),
    overnight: scoreOvernight(overnight),
    kalman: scoreKalman(kalman),
    dtw: scoreDTW(dtw),
    pairs: scorePairs(pairs)
  };

  // 根据 HMM 状态 + MA60 中期趋势锚动态分配权重
  let weights;
  if (hmm.state === 'trend_up') {
    weights = { rsrs: 0.30, kalman: 0.22, dtw: 0.18, breakout: 0.14, overnight: 0.08, meanRev: 0.04, pairs: 0.04 };
  } else if (hmm.state === 'downtrend') {
    weights = { rsrs: 0.30, kalman: 0.28, overnight: 0.14, breakout: 0.12, dtw: 0.08, meanRev: 0.04, pairs: 0.04 };
  } else {
    weights = { meanRev: 0.24, rsrs: 0.20, pairs: 0.16, dtw: 0.16, overnight: 0.10, kalman: 0.08, breakout: 0.06 };
  }

  let composite = 0;
  for (const [k, w] of Object.entries(weights)) composite += scores[k] * w;
  if (!aboveMA60 && composite > 64) {
    composite = 64 + (composite - 64) * 0.25;
  }
  // 恐慌下跌态严格防守封顶（不发出买点诱多）
  if (hmm.state === 'downtrend' && composite > 48) {
    composite = 48;
  }
  const shortTermScore = clamp(composite);
  const shortTermAction = mapScoreToAction(shortTermScore, settings);

  // 日内做 T 专门提示（适合有底仓或 T+0 ETF）
  const t0Hint = computeT0Hint(vwapZ, rBreaker, overnight, hmm);

  const highlights = [];
  if (rsrs && rsrs.signal !== 'neutral') highlights.push(rsrs.label);
  if (kalman && kalman.direction !== 'flat') highlights.push(kalman.label);
  if (vwapZ && (vwapZ.signal === 'overbought_t_sell' || vwapZ.signal === 'oversold_t_buy')) highlights.push(vwapZ.label);
  if (rBreaker && ['breakout_buy', 'reversal_sell', 'reversal_buy', 'breakout_sell'].includes(rBreaker.state)) highlights.push(rBreaker.label);
  if (overnight && overnight.signal !== 'neutral') highlights.push(overnight.label);
  if (dtw && dtw.signal !== 'neutral') highlights.push(dtw.label);
  if (pairs && pairs.signal !== 'neutral') highlights.push(pairs.label);

  return {
    regime: hmm,
    score: shortTermScore,
    action: shortTermAction,
    actionLabel: ACTION_LABELS[shortTermAction],
    t0Hint,
    subScores: scores,
    highlights: highlights.length ? highlights : [`当前处于「${hmm.label}」，各项短线数学因子表现中性`],
    algorithms: {
      hmm,
      rsrs,
      rBreaker,
      dualThrust,
      vwapZ,
      overnight,
      kalman,
      dtw,
      pairs
    }
  };
}

function scoreRSRS(rsrs) {
  if (!rsrs) return 50;
  // rightSkewScore 典型范围 [-1.5, +1.5]
  return clamp(50 + rsrs.rightSkewScore * 28);
}

function scoreBreakout(rb, dt, quote = {}, ma20 = null) {
  let s = 50;
  const pct = quote.pctChange ?? 0;
  const trendOk = !ma20 || (quote.price != null && quote.price >= ma20);
  if (rb) {
    if (rb.state === 'breakout_buy' && pct < 6.5) s += 20;
    else if (rb.state === 'reversal_buy') s += 14;
    else if (rb.state === 'reversal_sell') s -= 24;
    else if (rb.state === 'breakout_sell') s -= 26;
    else if (rb.state === 'near_sell_setup') s -= 8;
    else if (rb.state === 'near_buy_setup') s += 6;
  }
  if (dt) {
    // T+1 改良：仅在 MA20 上方且未暴涨衰竭时给突破加分
    if (dt.state === 'break_up' && trendOk && pct < 6) s += 14;
    else if (dt.state === 'break_down') s -= 16;
  }
  return clamp(s);
}

function scoreMeanReversion(vwapZ, rb) {
  let s = 50;
  if (vwapZ) {
    if (vwapZ.signal === 'oversold_t_buy') s += 24;
    else if (vwapZ.signal === 'overbought_t_sell') s -= 26;
    else if (vwapZ.signal === 'above_vwap') s += 6;
    else if (vwapZ.signal === 'below_vwap') s -= 6;
  }
  if (rb?.state === 'reversal_buy') s += 14;
  if (rb?.state === 'reversal_sell') s -= 16;
  return clamp(s);
}

function scoreOvernight(ov) {
  if (!ov) return 50;
  if (ov.signal === 'weak_to_strong') return 78;
  if (ov.signal === 'oversold_rebound') return 72;
  if (ov.signal === 'gap_fade_risk') return 26;
  if (ov.signal === 'short_reversal_sell') return 24;
  return 50;
}

function scoreKalman(kf) {
  if (!kf) return 50;
  return clamp(50 + kf.velocityPct * 22);
}

function scoreDTW(dtw) {
  if (!dtw) return 50;
  const winBias = (dtw.next3d.winRate - 50) * 1.1;
  const retBias = dtw.next3d.avgReturn * 4.5;
  return clamp(50 + winBias + retBias);
}

function scorePairs(pairs) {
  if (!pairs || !pairs.meanReverting) return 50;
  // Z 越负越低估，越正越超涨
  return clamp(50 - pairs.zScore * 14);
}

function computeT0Hint(vwapZ, rb, ov, hmm) {
  if (rb?.state === 'reversal_sell' || vwapZ?.signal === 'overbought_t_sell' || ov?.signal === 'gap_fade_risk') {
    return {
      action: 't_sell',
      label: '日内高抛做T机会',
      reason: rb?.state === 'reversal_sell' ? rb.label : (vwapZ?.signal === 'overbought_t_sell' ? vwapZ.label : ov.label)
    };
  }
  if (hmm.state !== 'downtrend' && (rb?.state === 'reversal_buy' || vwapZ?.signal === 'oversold_t_buy' || ov?.signal === 'weak_to_strong')) {
    return {
      action: 't_buy',
      label: '日内低吸做T机会',
      reason: rb?.state === 'reversal_buy' ? rb.label : (vwapZ?.signal === 'oversold_t_buy' ? vwapZ.label : ov.label)
    };
  }
  return {
    action: 'wait',
    label: '暂不做T，等待偏离',
    reason: '当前分时未出现显著均值偏离或 R-Breaker 反转触发'
  };
}

function buildMarketPlaybook(hmm, rsrs, kalman, dtw) {
  const parts = [`HMM 判定大盘处于「${hmm.label}」（置信 ${hmm.confidence}%）：${hmm.strategyAdvice}`];
  if (rsrs) parts.push(`RSRS 右偏标准分 ${rsrs.rightSkewScore}（${rsrs.label}）`);
  if (kalman) parts.push(kalman.label);
  if (dtw) parts.push(dtw.label);
  return parts.join('；');
}
