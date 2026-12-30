import { analyzeWeeklyTrend } from './midLongTrend.js';
import { calcBollTopBottomV2 } from './strategyFactors.js';
import { elapsedTradingMinutes, getShanghaiTime } from './tradingClock.js';

const linear = (x, lo, hi) => Number.isFinite(x) ? Math.min(1, Math.max(0, (x - lo) / (hi - lo))) * 100 : null;
const descending = (a, b) => a === b ? 0 : (a ?? -Infinity) > (b ?? -Infinity) ? -1 : 1;
export const rankBy = key => (a, b) => descending(a[key], b[key]) || descending(a.amount, b.amount) || a.code.localeCompare(b.code);

/** 缺测因子退出分母。分位的并列项取平均名次。 */
function weighted(...pairs) {
  let sum = 0, weight = 0;
  for (const [w, value] of pairs) if (Number.isFinite(value)) {
    sum += w * value;
    weight += w;
  }
  return weight ? sum / weight : null;
}

export function pctRank(values, x) {
  const sample = values.filter(Number.isFinite);
  if (!sample.length || !Number.isFinite(x)) return null;
  if (sample.length === 1 || sample.every(v => v === sample[0])) return 50;
  const less = sample.filter(v => v < x).length;
  const equal = sample.filter(v => v === x).length;
  return 100 * (less + (equal - 1) / 2) / (sample.length - 1);
}

export function scoreSectors(items, sort = 'strength') {
  const flows = items.map(i => i.mainNetInflow);
  const key = sort === 'strength' ? 'strengthScore' : sort;
  return items.map(item => {
    const breadth = linear(item.upRatio, 20, 90);
    const strengthScore = weighted([35, linear(item.pctChange, -3, 6)],
      [30, breadth == null ? null : Math.max(0, breadth - (item.upRatio < 50 ? 10 : 0))],
      [25, pctRank(flows, item.mainNetInflow)], [10, linear(item.leaderPctChange, 0, 12)]);
    return { ...item, strengthScore };
  }).sort((a, b) => descending(a[key], b[key]) || descending(a.mainNetInflow, b.mainNetInflow) ||
    descending(a.pctChange, b.pctChange) || a.code.localeCompare(b.code));
}

/** 先在榜单并集识别代表股，展示条数不影响候选池。 */
export function identifySectorLeaders(stocks) {
  const sorted = stocks.filter(s => s.tradable && s.price > 0 && s.amount > 0).sort(rankBy('amount'));
  const liquid = sorted.filter(s => s.amount >= 1e8);
  const pool = liquid.length ? liquid : sorted.slice(0, Math.ceil(sorted.length / 2));
  const turnover = x => x == null ? null : x > 20 ? linear(35 - x, 0, 15) : linear(x, 0, 3);
  const pioneerLeader = pool.filter(s => s.pctChange > 0).map(s => ({
    ...s, leaderRole: 'pioneer', pioneerScore: weighted([50, linear(s.pctChange, 0, 12)],
      [25, linear(s.ret60d, -10, 60)], [15, linear(s.volumeRatio, 0.8, 3.5)], [10, turnover(s.turnoverRate)])
  })).sort(rankBy('pioneerScore'))[0] ?? null;
  const top = pool.slice(0, 5).filter(s => s.pctChange > 0);
  const [first, second] = top.map(s => ({
    ...s, leaderRole: 'core', coreScore: weighted([40, pctRank(top.map(i => i.amount), s.amount)],
      [35, pctRank(top.map(i => i.mainNetInflow), s.mainNetInflow)], [25, linear(s.pctChange, 0, 8)])
  })).sort(rankBy('coreScore'));
  if (first && first.secid === pioneerLeader?.secid) {
    if (!second || second.pctChange < 0.5 || first.coreScore - second.coreScore >= 15) {
      const dual = { ...pioneerLeader, coreScore: first.coreScore, leaderRole: 'dual' };
      return { pioneerLeader: dual, coreLeader: dual };
    }
    return { pioneerLeader, coreLeader: second };
  }
  return { pioneerLeader, coreLeader: first ?? null };
}

/** 已知条件足以淘汰时，缺失的其他字段不影响结论。可选估值条件独立计数，未启用时不拦截缺估值股票。 */
export function shortlist(stocks, { minMarketCapYi, minAmountYi, excludeLossMaking = false, maxPe = null, maxPb = null }, stats = {}) {
  const hardPassed = [];
  let missing = 0, rejected = 0;
  for (const s of stocks) {
    const hasCap = Number.isFinite(s.marketCap) && s.marketCap > 0;
    const hasTurnover = Number.isFinite(s.turnoverRate) && s.turnoverRate >= 0;
    if (!s.tradable || !(s.price > 0 && s.price < s.limitUp * 0.995 && s.pctChange > -3 && s.amount >= minAmountYi * 1e8) ||
        (hasCap && s.marketCap < minMarketCapYi * 1e8) || (hasTurnover && (s.turnoverRate < 1 || s.turnoverRate > 25))) rejected++;
    else if (!hasCap || !hasTurnover) missing++;
    else hardPassed.push(s);
  }
  const needPe = Boolean(excludeLossMaking) || maxPe != null;
  const needPb = maxPb != null;
  let valuationRejected = 0, missingValuationFields = 0;
  const pool = [];
  if (needPe || needPb) {
    for (const s of hardPassed) {
      const hasPe = Number.isFinite(s.peDynamic);
      const hasPb = Number.isFinite(s.pb);
      const peFail = needPe && hasPe && (s.peDynamic <= 0 || (maxPe != null && s.peDynamic > maxPe));
      const pbFail = needPb && hasPb && (s.pb <= 0 || s.pb > maxPb);
      if (peFail || pbFail) valuationRejected++;
      else if ((needPe && !hasPe) || (needPb && !hasPb)) missingValuationFields++;
      else pool.push(s);
    }
  } else {
    pool.push(...hardPassed);
  }
  Object.assign(stats, {
    hardChecked: rejected + hardPassed.length,
    hardRejected: rejected,
    missingHardFields: missing,
    valuationRejected,
    missingValuationFields
  });
  const returns = pool.map(s => s.ret60d), amounts = pool.map(s => s.amount);
  return pool.map(s => ({ ...s, coarseScore: weighted([60, pctRank(returns, s.ret60d)], [40, pctRank(amounts, s.amount)]) }))
    .sort(rankBy('coarseScore')).slice(0, 45);
}

const mean = values => values.reduce((a, b) => a + b, 0) / values.length;

/** 个股和上证必须使用同一组已收盘日期，实时柱只参与趋势和量价。 */
function relativeStrength(bars, benchmarkBars, requiredDate) {
  const base = benchmarkBars.slice(-21);
  const stock = bars.filter(b => b.date <= requiredDate).slice(-21);
  if (base.length !== 21 || base.at(-1).date !== requiredDate ||
      base.some((b, i) => b.date !== stock[i]?.date || !(b.close > 0))) return null;
  return 100 * (stock.at(-1).close / stock[0].close - base.at(-1).close / base[0].close);
}

export function evaluateUptrendCandidate(stock, bars, { requiredDate, benchmarkBars = [], maxBias20Pct, hotSectorDegraded = false }) {
  if (bars.length < 65) return null;
  const sub = bars.slice(-120);
  const last = sub.at(-1);
  const closes = sub.map(b => b.close);
  const ma = (n, offset = 0) => mean(closes.slice(-n - offset, closes.length - offset));
  const ma10 = ma(10), ma20 = ma(20), ma60 = ma(60);
  if (!(last.close > ma10 && ma10 > ma20 && ma20 > ma60 && ma20 > ma(20, 5) && ma60 > ma(60, 5))) return null;
  const bias20Pct = (last.close / ma20 - 1) * 100;
  if (bias20Pct < 0 || bias20Pct > maxBias20Pct) return null;
  const logs = closes.slice(-20).map(Math.log);
  const center = mean(logs);
  const xy = logs.reduce((sum, y, i) => sum + (i - 9.5) * (y - center), 0);
  const yy = logs.reduce((sum, y) => sum + (y - center) ** 2, 0);
  const slope20 = xy / 665; // 0..19 相对均值的离差平方和
  const r2 = yy > 0 ? Math.min(1, xy * slope20 / yy) : 0;
  if (slope20 <= 0 || r2 < 0.45) return null;
  const rs20Pct = relativeStrength(sub, benchmarkBars, requiredDate);
  if (rs20Pct != null && rs20Pct <= 0) return null;
  const intraday = stock.quoteDate > requiredDate;
  const progress = intraday ? Math.max(15, elapsedTradingMinutes(getShanghaiTime(stock.quoteObservedAt).minutesOfDay)) / 240 : 1;
  const avgVolume = mean(sub.slice(-21, -1).map(b => b.volume));
  const volRatio20 = avgVolume > 0 ? last.volume / progress / avgVolume : null;
  const range = last.high - last.low;
  const clv = range > Number.EPSILON * last.close ? (last.close - last.low) / range : null;
  if (volRatio20 >= 2.5 && clv != null && clv <= 0.3 && stock.pctChange < 0) return null;
  const recentHigh = closes.slice(-5).some((c, i) => c > Math.max(...closes.slice(i - 65, i - 5)));
  const stageTag = bias20Pct <= 4.5 ? 'near_ma20' : recentHigh && bias20Pct <= 9 ? 'recent_high' : 'trend_hold';
  const weekly = analyzeWeeklyTrend(sub);
  const inHotIndustry = stock.hotIndustryCodes?.length > 0 ? true : hotSectorDegraded ? null : false;
  const matchedConditions = ['日均线多头', '趋势拟合≥45%'];
  if (weekly.weeklyTrend === 'bull') matchedConditions.push('周线多头');
  if (stageTag === 'near_ma20') matchedConditions.push('接近MA20');
  else if (stageTag === 'recent_high') matchedConditions.push('近5日触及60日收盘新高');
  if (rs20Pct != null && rs20Pct > 0) matchedConditions.push('跑赢大盘');
  if (inHotIndustry === true) matchedConditions.push('强势行业');
  const factorBreakdown = {
    trend: linear(slope20 * 242 * r2, 0.2, 2.5), relative: linear(rs20Pct, 0, 25),
    bias: Math.max(0, 100 - Math.abs(bias20Pct - 5) / Math.max(5, maxBias20Pct - 5) * 60),
    volumePrice: weighted([1, linear(volRatio20, 0.8, 2.2)], [1, clv == null ? null : clv * 100]),
    sector: stock.hotIndustryCodes?.length ? 100 : null
  };
  const f = factorBreakdown;
  const uptrendScore = weighted([35, f.trend], [25, f.relative], [20, f.bias], [15, f.volumePrice], [5, f.sector]);
  const boll = calcBollTopBottomV2(sub);
  return {
    ...stock, intraday, stageTag, bias20Pct, slope20, r2, rs20Pct, volRatio20, clv, factorBreakdown,
    uptrendScore, rawBollV2: boll.buy1 ? 'BUY1' : boll.buy2 ? 'BUY2' : null,
    weeklyTrend: weekly.weeklyTrend, weeklyLabel: weekly.weeklyLabel, weeklyBarsCount: weekly.weeklyBarsCount,
    inHotIndustry, matchedConditions
  };
}
