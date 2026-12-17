/** A 股交易日历与盘中时段判断（统一按北京时间 Asia/Shanghai）。 */

const shanghaiParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

const weekdayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const DAY_MS = 86_400_000;

// 上交所年度休市公告，日期范围含首尾，不通过上游 K 线空白反推闭市。
// 2024: https://www.sse.com.cn/disclosure/announcement/general/c/c_20231226_5733939.shtml
// 2025: https://www.sse.com.cn/disclosure/announcement/general/c/c_20241223_10767108.shtml
// 2026: https://www.sse.com.cn/disclosure/dealinstruc/closed/c/c_20251222_10802510.shtml
// 2027 法定放假范围：https://www.gov.cn/zhengce/content/202611/content_7085101.htm
const exchangeHolidays = new Set([
  ['2024-01-01'], ['2024-02-09', '2024-02-17'], ['2024-04-04', '2024-04-06'],
  ['2024-05-01', '2024-05-05'], ['2024-06-10'], ['2024-09-15', '2024-09-17'], ['2024-10-01', '2024-10-07'],
  ['2025-01-01'], ['2025-01-28', '2025-02-04'], ['2025-04-04', '2025-04-06'],
  ['2025-05-01', '2025-05-05'], ['2025-05-31', '2025-06-02'], ['2025-10-01', '2025-10-08'],
  ['2026-01-01', '2026-01-03'], ['2026-02-15', '2026-02-23'], ['2026-04-04', '2026-04-06'],
  ['2026-05-01', '2026-05-05'], ['2026-06-19', '2026-06-21'], ['2026-09-25', '2026-09-27'], ['2026-10-01', '2026-10-07'],
  ['2027-01-01', '2027-01-03'], ['2027-02-05', '2027-02-13'], ['2027-04-03', '2027-04-05'],
  ['2027-05-01', '2027-05-05'], ['2027-06-09'], ['2027-09-15'], ['2027-10-01', '2027-10-07']
].flatMap(([start, end = start]) => {
  const dates = [];
  const last = Date.parse(end);
  for (let day = Date.parse(start); day <= last; day += DAY_MS) dates.push(new Date(day).toISOString().slice(0, 10));
  return dates;
}));

/** 行情网关随包携带同一份内置休市日期。 */
export function builtInExchangeHolidays() {
  return [...exchangeHolidays];
}

export function getShanghaiTime(nowMs = Date.now()) {
  const parts = Object.fromEntries(shanghaiParts.formatToParts(new Date(nowMs)).map(p => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const day = weekdayIndex[parts.weekday] ?? 0;
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    dateStr,
    weekday: day,
    hour,
    minute,
    second,
    minutesOfDay: hour * 60 + minute,
    label: `${dateStr} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`
  };
}

/**
 * 判断 A 股当前交易阶段：
 * - weekend: 周末休市
 * - holiday: 配置的法定节假日休市
 * - pre_open: 09:15-09:30 集合竞价
 * - morning: 09:30-11:30 早盘连续竞价
 * - midday_break: 11:30-13:00 午间休市
 * - afternoon: 13:00-15:00 午盘连续竞价
 * - closed: 盘前(<09:15)或盘后(>=15:00)
 */
export function getMarketSession(nowMs = Date.now(), holidays = []) {
  const t = getShanghaiTime(nowMs);
  if (t.weekday === 0 || t.weekday === 6) {
    return { phase: 'weekend', label: '周末休市', isTrading: false, isPreOpen: false, shouldKeepWarm: false, time: t };
  }
  if (exchangeHolidays.has(t.dateStr) || holidays.includes(t.dateStr)) {
    return { phase: 'holiday', label: '节假日休市', isTrading: false, isPreOpen: false, shouldKeepWarm: false, time: t };
  }
  const m = t.minutesOfDay;
  if (m >= 555 && m < 570) { // 09:15 - 09:30
    return { phase: 'pre_open', label: '集合竞价', isTrading: true, isPreOpen: true, shouldKeepWarm: true, time: t };
  }
  if (m >= 570 && m <= 690) { // 09:30 - 11:30
    return { phase: 'morning', label: '早盘交易中', isTrading: true, isPreOpen: false, shouldKeepWarm: true, time: t };
  }
  if (m > 690 && m < 780) { // 11:30 - 13:00
    return { phase: 'midday_break', label: '午间休市', isTrading: false, isPreOpen: false, shouldKeepWarm: m >= 775, time: t };
  }
  if (m >= 780 && m <= 900) { // 13:00 - 15:00
    return { phase: 'afternoon', label: '午盘交易中', isTrading: true, isPreOpen: false, shouldKeepWarm: true, time: t };
  }
  // 09:10 - 09:15 提前预热沙盒
  const warm = m >= 550 && m < 555;
  return {
    phase: 'closed',
    label: m < 555 ? '盘前未开市' : '已收盘',
    isTrading: false,
    isPreOpen: false,
    shouldKeepWarm: warm,
    time: t
  };
}

/** 剔除盘中尚未收盘（工作日 15:05 前）的当日未完成日K。 */
export function filterCompletedDailyBars(bars = [], nowMs = Date.now()) {
  if (!Array.isArray(bars) || !bars.length) return [];
  const t = getShanghaiTime(nowMs);
  if (t.weekday >= 1 && t.weekday <= 5 && t.minutesOfDay < 905) {
    return bars.filter(b => b.date < t.dateStr);
  }
  return bars.filter(b => b.date <= t.dateStr);
}

/** 将独立市场基准观测整理为可查询的交易日范围。 */
export function tradingDateEvidence(bars = [], holidays = []) {
  const dates = [...new Set(Array.isArray(bars) ? bars.map(bar => bar.date) : [])].sort();
  return { dates, first: dates[0], last: dates.at(-1), open: new Set(dates), closed: new Set(holidays) };
}

/** 观测到行情优先，配置休市和周末提供闭市证据，其余工作日仍为未知。 */
export function tradingDateState(date, evidence) {
  if (evidence?.open.has(date)) return 'open';
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  if (weekday === 0 || weekday === 6 || exchangeHolidays.has(date) || evidence?.closed.has(date)) return 'closed';
  return 'unknown';
}

/** 列出既定休市规则下应开市的日期，行情缺行不会改变日历。 */
export function expectedTradingDates(start, end, holidays = []) {
  const calendar = tradingDateEvidence([], holidays);
  const last = Date.parse(end);
  const dates = [];
  for (let day = Date.parse(start); day <= last; day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (tradingDateState(date, calendar) !== 'closed') dates.push(date);
  }
  return dates;
}

/** 最晚应有完整收盘行情的交易日。 */
export function latestCompletedTradingDate(nowMs, holidays = []) {
  const now = getShanghaiTime(nowMs);
  const calendar = tradingDateEvidence([], holidays);
  let date = now.dateStr;
  if (now.minutesOfDay >= 905 && tradingDateState(date, calendar) !== 'closed') return date;
  do {
    date = new Date(Date.parse(date) - DAY_MS).toISOString().slice(0, 10);
  } while (tradingDateState(date, calendar) === 'closed');
  return date;
}

/** 区间内所有日期可定性时，返回其中已确认的交易日。 */
export function coveredTradingDates(evidence, start, end) {
  if (!evidence?.dates.length || evidence.first > start || evidence.last < end || hasUnobservedWeekday(start, end, evidence)) return null;
  return evidence.dates.filter(date => date >= start && date <= end);
}

/** 缺少基准时，仅相邻可开市日可直接确定顺序。 */
export function hasUnobservedWeekday(start, end, evidence) {
  const left = Date.parse(start + 'T00:00:00Z');
  const right = Date.parse(end + 'T00:00:00Z');
  for (let day = left + DAY_MS; day < right; day += DAY_MS) {
    if (tradingDateState(new Date(day).toISOString().slice(0, 10), evidence) === 'unknown') return true;
  }
  return false;
}

export function parseHolidays(raw) {
  return typeof raw === 'string' ? raw.split(/[\s,;，；]+/).map(date => date.trim()).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)) : [];
}

export const DEFAULT_REVIEW_TIME = '15:30';

/** 自动复盘只在交易日完成收盘定稿后运行。 */
export function reviewScheduleMinutes(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) || value < '15:05') return null;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

/** 折算北京时间的累计交易分钟，午休期间保持早盘累计值。 */
export function elapsedTradingMinutes(minutesOfDay) {
  const morning = Math.max(0, Math.min(120, minutesOfDay - 570));
  const afternoon = Math.max(0, Math.min(120, minutesOfDay - 780));
  return morning + afternoon;
}

/** 盘中用交易分钟计报价年龄，收盘后要求对应交易日的收盘报价。 */
export function isMarketQuoteCurrent(quote, nowMs, holidays = []) {
  return !quote?.quoteUnverified && Number.isFinite(quote?.price) && quote.price > 0 &&
    isMarketObservationCurrent(quote, nowMs, holidays);
}

/** 板块榜和盘口共用时效规则，板块不需要个股成交价。 */
export function isMarketObservationCurrent(quote, nowMs, holidays = []) {
  const observedAt = quote?.quoteObservedAt;
  if (!Number.isFinite(observedAt) || observedAt > nowMs + 60_000) return false;
  const now = getShanghaiTime(nowMs);
  const observed = getShanghaiTime(observedAt);
  if (observed.dateStr !== quote.quoteDate) return false;
  const calendar = tradingDateEvidence([], holidays);
  if (now.minutesOfDay >= 555 && tradingDateState(now.dateStr, calendar) !== 'closed') {
    if (now.minutesOfDay < 570) {
      return observed.dateStr === now.dateStr && (now.minutesOfDay >= 565
        ? observed.minutesOfDay >= 565
        : observed.minutesOfDay >= 555 && now.minutesOfDay - observed.minutesOfDay <= 5);
    }
    if (observed.dateStr !== now.dateStr || observed.minutesOfDay < 565) return false;
    if (now.minutesOfDay >= 900) return observed.minutesOfDay >= 900;
    return elapsedTradingMinutes(now.minutesOfDay) - elapsedTradingMinutes(observed.minutesOfDay) <= 5;
  }
  let date = now.dateStr;
  do {
    date = new Date(Date.parse(date) - DAY_MS).toISOString().slice(0, 10);
  } while (tradingDateState(date, calendar) === 'closed');
  return observed.dateStr === date && observed.minutesOfDay >= 900;
}

/** 竞价参考价只有在撮合后才能用于决策，边界与会话标签分开。 */
export function isCallAuctionMinute(minutesOfDay) {
  return (minutesOfDay >= 555 && minutesOfDay < 565) || (minutesOfDay >= 897 && minutesOfDay < 900);
}

export function quoteTradePendingReason(quote) {
  if (Number.isFinite(quote?.quoteObservedAt) && isCallAuctionMinute(getShanghaiTime(quote.quoteObservedAt).minutesOfDay)) {
    return 'call_auction';
  }
  return quote?.volume === 0 ? 'zero_volume' : '';
}

export function isQuoteTradePending(quote) {
  return Boolean(quoteTradePendingReason(quote));
}

/** 返回该次报价所属交易日之前的 K 线，供日内策略读取昨日数据。 */
export function barsBeforeQuoteDate(bars = [], quoteDate) {
  return Array.isArray(bars) ? (quoteDate ? bars.filter(bar => bar.date < quoteDate) : bars) : [];
}
