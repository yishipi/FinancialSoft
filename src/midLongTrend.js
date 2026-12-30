import { hasValidOhlc, isBarDate } from './input.js';

export const TREND_STATES = Object.freeze(['bull', 'neutral', 'bear', 'unknown']);
export const PERCENTILE_WINDOWS = Object.freeze(['2y', '1y', 'insufficient']);

export const MID_LONG_STAGE_META = Object.freeze({
  resonance_reasonable: Object.freeze({ label: '三周期共振 · 位置合理', rank: 1 }),
  pullback_watch: Object.freeze({ label: '周月多头 · 日线回踩', rank: 2 }),
  resonance_extended: Object.freeze({ label: '三周期共振 · 略偏高', rank: 3 }),
  mid_consolidation: Object.freeze({ label: '月线多头 · 周线蓄势', rank: 4 }),
  overextended: Object.freeze({ label: '高位偏离 · 慎追', rank: 5 }),
  pullback_deep: Object.freeze({ label: '周月多头 · 日线破位观察', rank: 6 }),
  neutral_watch: Object.freeze({ label: '震荡观察', rank: 6 }),
  downtrend: Object.freeze({ label: '周月走弱 · 回避', rank: 7 }),
  insufficient_history: Object.freeze({ label: '历史不足', rank: 8 })
});

export const WEEKLY_TREND_LABELS = Object.freeze({
  bull: '周线多头',
  neutral: '周线震荡',
  bear: '周线走弱',
  unknown: '周线样本不足'
});

function finitePositive(value) {
  return Number.isFinite(value) && value > 0;
}

function meanTail(values, n) {
  if (values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) {
    const v = values[i];
    if (!finitePositive(v)) return null;
    sum += v;
  }
  return sum / n;
}

function roundTo(value, digits) {
  return Number.isFinite(value) ? +value.toFixed(digits) : null;
}

function pctDiff(current, base) {
  return finitePositive(current) && finitePositive(base) ? (current / base - 1) * 100 : null;
}

function validOrderedBars(dailyBars) {
  if (!Array.isArray(dailyBars) || !dailyBars.length) return [];
  let prevDate = '';
  const valid = [];
  for (const bar of dailyBars) {
    if (!bar || !isBarDate(bar.date) || bar.date <= prevDate || !hasValidOhlc(bar)) return [];
    prevDate = bar.date;
    valid.push(bar);
  }
  return valid;
}

/** 按纯 UTC 日历推算交易日所在自然周的周一日期键（YYYY-MM-DD），零本地时区依赖。 */
export function isoWeekMondayKey(dateStr) {
  if (!isBarDate(dateStr)) return '';
  const y = Number(dateStr.slice(0, 4));
  const m = Number(dateStr.slice(5, 7));
  const d = Number(dateStr.slice(8, 10));
  const utc = Date.UTC(y, m - 1, d);
  const weekday = new Date(utc).getUTCDay(); // 0=Sun..6=Sat
  const offsetDays = (weekday + 6) % 7; // Mon=0..Sun=6
  return new Date(utc - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function aggregateByKey(dailyBars, keyFn) {
  const ordered = validOrderedBars(dailyBars);
  if (!ordered.length) return [];
  const buckets = [];
  for (const bar of ordered) {
    const key = keyFn(bar.date);
    if (!key) return [];
    const last = buckets.at(-1);
    const hasVol = Number.isFinite(bar.volume) && bar.volume >= 0;
    if (last && last.key === key) {
      last.date = bar.date;
      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
      last.volume = last.volume != null && hasVol ? last.volume + bar.volume : null;
      last.tradingDays += 1;
    } else {
      buckets.push({
        key,
        date: bar.date,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: hasVol ? bar.volume : null,
        tradingDays: 1
      });
    }
  }
  return buckets;
}

/** 将已排序前复权日 K 聚合为自然周 K 线（末柱含本周至今最新行情）。 */
export function aggregateWeeklyBars(dailyBars) {
  return aggregateByKey(dailyBars, isoWeekMondayKey);
}

/** 将已排序前复权日 K 聚合为自然月 K 线（末柱含本月至今最新行情）。 */
export function aggregateMonthlyBars(dailyBars) {
  return aggregateByKey(dailyBars, date => date.slice(0, 7));
}

function classifyMaTrend(close, shortMa, longMa) {
  if (!finitePositive(close) || !finitePositive(shortMa) || !finitePositive(longMa)) return 'unknown';
  if (close >= shortMa && shortMa >= longMa) return 'bull';
  if (close < longMa && shortMa < longMa) return 'bear';
  return 'neutral';
}

/** 仅计算周线趋势（供趋势选股与盘后复盘自选观察复用；不足 20 周返回 unknown）。 */
export function analyzeWeeklyTrend(dailyBars) {
  const weekly = aggregateWeeklyBars(dailyBars);
  const weeklyBarsCount = weekly.length;
  const currentWeekDays = weekly.at(-1)?.tradingDays ?? 0;
  if (weeklyBarsCount < 20) {
    return {
      weeklyTrend: 'unknown',
      weeklyLabel: WEEKLY_TREND_LABELS.unknown,
      weeklyBarsCount,
      currentWeekDays,
      weeklyMa10: null,
      weeklyMa20: null
    };
  }
  const closes = weekly.map(bar => bar.close);
  const rawMa10 = meanTail(closes, 10);
  const rawMa20 = meanTail(closes, 20);
  const weeklyTrend = classifyMaTrend(closes.at(-1), rawMa10, rawMa20);
  return {
    weeklyTrend,
    weeklyLabel: WEEKLY_TREND_LABELS[weeklyTrend] ?? WEEKLY_TREND_LABELS.unknown,
    weeklyBarsCount,
    currentWeekDays,
    weeklyMa10: roundTo(rawMa10, 3),
    weeklyMa20: roundTo(rawMa20, 3)
  };
}

/** 计算日/周/月白盒趋势、区间高低位置尺与 9 态互斥中长周期阶段（所有阈值均按未舍入值判定）。 */
export function analyzeMidLongTrend(dailyBars) {
  const ordered = validOrderedBars(dailyBars);
  const dailyBarsCount = ordered.length;
  if (!dailyBarsCount) {
    return {
      dailyBarsCount: 0,
      weeklyBarsCount: 0,
      monthlyBarsCount: 0,
      historyStartDate: null,
      historyEndDate: null,
      currentWeekDays: 0,
      currentMonthDays: 0,
      ma20: null,
      ma60: null,
      bias20Pct: null,
      ret20d: null,
      ret60d: null,
      dailyTrend: 'unknown',
      weeklyTrend: 'unknown',
      monthlyTrend: 'unknown',
      pricePercentile: null,
      percentileWindow: 'insufficient',
      midLongStage: 'insufficient_history',
      midLongLabel: MID_LONG_STAGE_META.insufficient_history.label,
      midLongRank: MID_LONG_STAGE_META.insufficient_history.rank
    };
  }

  const closes = ordered.map(bar => bar.close);
  const lastClose = closes.at(-1);
  const rawMa20 = meanTail(closes, 20);
  const rawMa60 = meanTail(closes, 60);
  const rawBias20Pct = pctDiff(lastClose, rawMa20);
  const rawRet20d = dailyBarsCount >= 21 ? pctDiff(lastClose, closes.at(-21)) : null;
  const rawRet60d = dailyBarsCount >= 61 ? pctDiff(lastClose, closes.at(-61)) : null;
  const dailyTrend = dailyBarsCount >= 60 ? classifyMaTrend(lastClose, rawMa20, rawMa60) : 'unknown';

  const weekly = analyzeWeeklyTrend(ordered);
  const monthly = aggregateMonthlyBars(ordered);
  const monthlyCloses = monthly.map(bar => bar.close);
  const monthlyTrend = monthly.length >= 10
    ? classifyMaTrend(monthlyCloses.at(-1), meanTail(monthlyCloses, 5), meanTail(monthlyCloses, 10))
    : 'unknown';

  const percentileWindow = dailyBarsCount >= 400 ? '2y' : dailyBarsCount >= 220 ? '1y' : 'insufficient';
  let rawPricePct = null;
  if (percentileWindow !== 'insufficient') {
    const windowBars = ordered.slice(-(percentileWindow === '2y' ? 500 : 250));
    let minLow = Infinity;
    let maxHigh = -Infinity;
    for (const bar of windowBars) {
      if (bar.low < minLow) minLow = bar.low;
      if (bar.high > maxHigh) maxHigh = bar.high;
    }
    if (finitePositive(minLow) && finitePositive(maxHigh)) {
      rawPricePct = maxHigh > minLow
        ? Math.max(0, Math.min(100, ((lastClose - minLow) / (maxHigh - minLow)) * 100))
        : 50;
    }
  }

  let midLongStage = 'insufficient_history';
  const hasCompleteBasis = dailyTrend !== 'unknown' && weekly.weeklyTrend !== 'unknown' && monthlyTrend !== 'unknown' &&
    Number.isFinite(rawBias20Pct) && Number.isFinite(rawPricePct);
  if (hasCompleteBasis) {
    if (weekly.weeklyTrend === 'bull' && monthlyTrend === 'bull') {
      if (rawBias20Pct > 8 || rawPricePct >= 85) midLongStage = 'overextended';
      else if (dailyTrend === 'bull' && rawBias20Pct <= 6) midLongStage = 'resonance_reasonable';
      else if (dailyTrend === 'bull') midLongStage = 'resonance_extended';
      else if (dailyTrend === 'neutral' && rawBias20Pct >= -5 && rawBias20Pct <= 2) midLongStage = 'pullback_watch';
      else midLongStage = 'pullback_deep';
    } else if (monthlyTrend === 'bull' && weekly.weeklyTrend === 'neutral' && dailyTrend !== 'bear') {
      midLongStage = 'mid_consolidation';
    } else if (weekly.weeklyTrend === 'bear' && monthlyTrend === 'bear') {
      midLongStage = 'downtrend';
    } else {
      midLongStage = 'neutral_watch';
    }
  }

  const stageMeta = MID_LONG_STAGE_META[midLongStage];
  return {
    dailyBarsCount,
    weeklyBarsCount: weekly.weeklyBarsCount,
    monthlyBarsCount: monthly.length,
    historyStartDate: ordered[0].date,
    historyEndDate: ordered.at(-1).date,
    currentWeekDays: weekly.currentWeekDays,
    currentMonthDays: monthly.at(-1)?.tradingDays ?? 0,
    ma20: roundTo(rawMa20, 3),
    ma60: roundTo(rawMa60, 3),
    bias20Pct: roundTo(rawBias20Pct, 2),
    ret20d: roundTo(rawRet20d, 2),
    ret60d: roundTo(rawRet60d, 2),
    dailyTrend,
    weeklyTrend: weekly.weeklyTrend,
    monthlyTrend,
    pricePercentile: roundTo(rawPricePct, 1),
    percentileWindow,
    midLongStage,
    midLongLabel: stageMeta.label,
    midLongRank: stageMeta.rank
  };
}

/** 雷达完整榜、首页三周期观察与盘后复盘共用同一稳定排序规则。 */
export function compareMidLongRadarItems(a, b) {
  const rankA = Number.isFinite(a?.midLongRank) ? a.midLongRank : MID_LONG_STAGE_META.insufficient_history.rank;
  const rankB = Number.isFinite(b?.midLongRank) ? b.midLongRank : MID_LONG_STAGE_META.insufficient_history.rank;
  if (rankA !== rankB) return rankA - rankB;
  const pctA = Number.isFinite(a?.pricePercentile) ? a.pricePercentile : 999;
  const pctB = Number.isFinite(b?.pricePercentile) ? b.pricePercentile : 999;
  if (pctA !== pctB) return pctA - pctB;
  const biasA = Number.isFinite(a?.bias20Pct) ? Math.abs(a.bias20Pct) : 999;
  const biasB = Number.isFinite(b?.bias20Pct) ? Math.abs(b.bias20Pct) : 999;
  if (biasA !== biasB) return biasA - biasB;
  return String(a?.code ?? '').localeCompare(String(b?.code ?? ''));
}
