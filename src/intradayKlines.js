import { coveredTradingDates, elapsedTradingMinutes, hasUnobservedWeekday, tradingDateEvidence } from './tradingClock.js';

/** 分钟 K 交易时段与不复权日 K 锚点核验，供采集和回测共用。 */

export function buildDailyCalendar(dailyBars, rawDailyBars = [], marketDailyBars = [], holidays = []) {
  const observed = tradingDateEvidence([...dailyBars, ...rawDailyBars]);
  const market = tradingDateEvidence(marketDailyBars, holidays);
  return observed.dates.length || market.dates.length || holidays.length
    ? { set: new Set(observed.dates), market }
    : null;
}

export function isIntradayDateGap(d1, d2, dailyCalendar = null) {
  if (!d1 || !d2 || d2 <= d1) return false;
  // 标的自己的日 K 可以证明存在缺口，只有独立市场交易日证据可以解释缺失日期。
  if (dailyCalendar) {
    for (const td of dailyCalendar.set) {
      if (td > d1 && td < d2) return true;
    }
    const knownOpenDays = coveredTradingDates(dailyCalendar.market, d1, d2);
    if (knownOpenDays) return knownOpenDays.some(date => date > d1 && date < d2);
  }
  // 独立日历缺失时，不跨越无法解释的工作日。
  return hasUnobservedWeekday(d1, d2, dailyCalendar?.market) ||
    Boolean(dailyCalendar?.market.dates.some(date => date > d1 && date < d2));
}

function timeframeStepMinutes(timeframe = 'm60') {
  if (timeframe === 'm15') return 15;
  if (timeframe === 'm30') return 30;
  return 60;
}

function buildCloseTimes(timeframe) {
  const step = timeframeStepMinutes(timeframe);
  return [570, 780].flatMap(start => Array.from({ length: 120 / step }, (_, i) => {
    const minutes = start + (i + 1) * step;
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  }));
}

const CLOSE_TIMES = new Map(['m15', 'm30', 'm60'].map(period => [period, buildCloseTimes(period)]));

/** 腾讯分钟柱使用各交易分段的结束时间。 */
export function intradayCloseTimes(timeframe) {
  return CLOSE_TIMES.get(timeframe) ?? [];
}

export function isIntradayCloseTime(time, timeframe) {
  return timeframe
    ? intradayCloseTimes(timeframe).includes(time)
    : (time > '09:30' && time <= '11:30') || (time > '13:00' && time <= '15:00');
}

/** 只有覆盖完整分钟栅格的交易日可替换旧归档。 */
export function isCompleteIntradayDay(day, timeframe) {
  const times = intradayCloseTimes(timeframe);
  return day.count === times.length && !day.hasGap &&
    day.firstBar.time === times[0] && day.lastBar.time === times.at(-1);
}

/** 将 A 股交易时刻 HH:mm 映射为当日已开市分钟数（09:30=0, 10:30=60, 11:30=120, 13:00=120, 14:00=180, 15:00=240）。 */
function tradingMinutesOfDay(timeStr) {
  const m = String(timeStr || '').match(/^(\d{2}):(\d{2})/);
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  if (mins < 570 || mins > 905) return null;
  return elapsedTradingMinutes(mins);
}

/**
 * 严格检测相邻两根分钟 K 线之间是否存在数据断层：
 * 1) 同交易日内：按 A 股交易分钟推进量校验（例如 60m 下 10:30→14:00 缺失 11:30 时推进 120 分钟 > 60，即判定断层）；
 * 2) 跨交易日：不仅检查交易日历/工作日整日缺口，也检查前一日尾根缺失或次日首根缺失。
 */
export function isIntradayBarGap(prevBar, bar, timeframe = 'm60', dailyCalendar = null) {
  if (!prevBar || !bar) return false;
  const step = timeframeStepMinutes(timeframe);
  const tPrev = tradingMinutesOfDay(prevBar.time);
  const tCur = tradingMinutesOfDay(bar.time);

  if (prevBar.date === bar.date) {
    if (tPrev != null && tCur != null) {
      const delta = tCur - tPrev;
      return delta > step + 5 || delta <= 0;
    }
    return false;
  }

  if (isIntradayDateGap(prevBar.date, bar.date, dailyCalendar)) return true;
  if (tPrev != null && (240 - tPrev) >= step) return true;
  if (tCur != null && tCur > step + 5) return true;
  return false;
}

/**
 * 跨周期锚点核验：将本地分钟归档按交易日聚合（首根开盘、末根收盘、日内高低），
 * 与权威不复权日 K 逐日比对，识别被脏数据、半成品价格或口径偏移污染的归档交易日。
 */
export function findDailyMismatchDates(intradayBars, rawDailyBars = [], timeframe = 'm60', byDay = null) {
  const mismatched = new Set();
  if (!Array.isArray(intradayBars) || !intradayBars.length || !Array.isArray(rawDailyBars) || !rawDailyBars.length) {
    return mismatched;
  }
  const rawByDate = new Map(rawDailyBars.map(b => [b.date, b]));
  const step = timeframeStepMinutes(timeframe);
  for (const [date, agg] of byDay ?? aggregateIntradayByDay(intradayBars, timeframe)) {
    const rawDay = rawByDate.get(date);
    if (!rawDay || !(rawDay.close > 0) || !(rawDay.open > 0)) continue;
    const tFirst = tradingMinutesOfDay(agg.firstBar.time);
    const tLast = tradingMinutesOfDay(agg.lastBar.time);
    // 缺根时只检查实际出现的开收盘和价格越界，完整日才要求复现日内高低。
    const hasOpen = tFirst != null && tFirst <= step + 5;
    const hasClose = tLast != null && tLast >= 240;
    const closeDiff = hasClose ? Math.abs(agg.close - rawDay.close) / rawDay.close : 0;
    const openDiff = hasOpen ? Math.abs(agg.open - rawDay.open) / rawDay.open : 0;
    const highExceed = agg.high > rawDay.high * 1.006 + 0.02;
    const lowExceed = agg.low < rawDay.low * 0.994 - 0.02;
    const fullRangeMiss = hasOpen && hasClose && !agg.hasGap && agg.count >= 240 / step && (
      agg.high < rawDay.high * 0.99 - 0.03 ||
      agg.low > rawDay.low * 1.01 + 0.03
    );
    if (closeDiff > 0.006 || openDiff > 0.006 || highExceed || lowExceed || fullRangeMiss) {
      mismatched.add(date);
    }
  }
  return mismatched;
}

/** 聚合交易日 OHLCV 与首尾分钟柱，可同时记录日内缺口。 */
export function aggregateIntradayByDay(intradayBars, timeframe = null) {
  const byDay = new Map();
  for (const b of intradayBars) {
    let entry = byDay.get(b.date);
    if (!entry) {
      entry = {
        date: b.date,
        firstBar: b,
        lastBar: b,
        count: 1,
        hasGap: false,
        open: b.open,
        close: b.close,
        high: b.high,
        low: b.low,
        volume: b.volume ?? null
      };
      byDay.set(b.date, entry);
    } else {
      if (timeframe) entry.hasGap ||= isIntradayBarGap(entry.lastBar, b, timeframe);
      entry.lastBar = b;
      entry.count++;
      entry.volume = entry.volume == null || b.volume == null ? null : entry.volume + b.volume;
      entry.close = b.close;
      if (b.high > entry.high) entry.high = b.high;
      if (b.low < entry.low) entry.low = b.low;
    }
  }
  return byDay;
}
