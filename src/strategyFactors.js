import { calcATR, calcBollinger, calcRSI, sma } from './indicators.js';
import { calcKalmanTrend, calcRSRS, detectMarketRegimeHMM } from './shortTermMath.js';

/** 实盘绑定和历史回放共享同一窗口及指标输入。 */
export function prepareDailyStrategyFactors(history) {
  const subBars = history.slice(-120);
  const subCloses = subBars.map(bar => bar.close);
  return { subBars, subCloses, ma10: sma(subCloses, 10), ma20: sma(subCloses, 20),
    ma20Prev: sma(subCloses.slice(0, -5), 20), ma60: sma(subCloses, 60),
    hmm: detectMarketRegimeHMM(subBars), kf: calcKalmanTrend(subCloses),
    boll: calcBollinger(subCloses, 20, 2), rsi6: calcRSI(subCloses, 6), atr: calcATR(subBars, 14),
    rsrs: calcRSRS(subBars, 18, 60) };
}
