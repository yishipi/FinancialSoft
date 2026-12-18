import { buildDisplayScale, prepareDailyReplay } from './market/replay.js';

/** 上海收柱分钟，上午下午各 120 槽，午休不占桶。 */
export const SLOTS = Object.freeze(Array.from({ length: 240 }, (_, i) => i < 120 ? i + 571 : i + 661));

/** 指数成交额与量不能换算为点位。证券均价仅累计连续可证的收柱槽。 */
export function buildTimelineSeries(bars, meta, { nowMinute = 900, isToday = false } = {}) {
  const byMinute = new Map(bars.map(bar => [bar.minute, bar]));
  const end = isToday ? nowMinute : 900;
  const timeline = [];
  const withAverage = meta.kind !== 'index';
  let close = meta.prevClose ?? null;
  let sum = 0, volume = 0, complete = true;
  for (const minute of SLOTS) {
    if (minute > end) break;
    const bar = byMinute.get(minute);
    if (!bar || bar.forming) {
      complete = false;
      timeline.push({ minute, missing: true, close: null, volumeLots: null, vwap: null });
      continue;
    }
    if (bar.volumeLots > 0) {
      close = bar.close;
      if (withAverage) {
        volume += bar.volumeLots;
        sum += meta.hasAmount ? bar.amount / 100 : close * bar.volumeLots;
      }
    }
    timeline.push({ minute, close, volumeLots: bar.volumeLots, vwap: complete && volume ? sum / volume : null });
  }
  return { timeline, vwapEstimated: withAverage && !meta.hasAmount };
}

/** 分半场合成，不跨日，也不为全空的桶造柱。 */
export function resampleMinuteBars(bars, timeframe) {
  if (!['1m', '5m', '15m', '30m', '60m'].includes(timeframe)) throw new RangeError('不支持的分钟周期');
  if (timeframe === '1m') return bars;
  const width = parseInt(timeframe, 10);
  const result = [];
  let group;
  for (const bar of bars) {
    const start = bar.minute <= 690 ? 570 : 780;
    const minute = start + Math.ceil((bar.minute - start) / width) * width;
    if (!group || group.minute !== minute || group.tradeDate !== bar.tradeDate) {
      group = { ...bar, minute, missingMinutes: width - 1 };
      result.push(group);
      continue;
    }
    group.high = Math.max(group.high, bar.high);
    group.low = Math.min(group.low, bar.low);
    group.close = bar.close;
    group.volumeLots += bar.volumeLots;
    group.amount = group.amount == null || bar.amount == null ? null : group.amount + bar.amount;
    group.missingMinutes--;
    if (bar.forming) group.forming = true;
  }
  // 当前五分钟等桶在最后一分钟收柱前只表示形成中的行情。
  if (group && group.minute > bars.at(-1).minute) group.forming = true;
  return result;
}

/** 多日图按所选末日复原。只有经日线验证的股票公司行为可以跨越，单日始终使用原价。 */
export function adjustMultiDayMinuteBars(barsByDate, snapshot, kind) {
  const dates = [...barsByDate.keys()].sort();
  const last = dates.at(-1);
  const latest = () => ({ bars: barsByDate.get(last) ?? [], exRightTruncatedAt: dates.length > 1 ? last : null });
  if (dates.length < 2 || !snapshot?.valid) return latest();
  const inRange = bar => bar.date >= dates[0] && bar.date <= last;
  const rawBars = snapshot.raw.filter(inRange);
  const adjustedBars = snapshot.adjusted.filter(inRange);
  if (rawBars.at(-1)?.date !== last || rawBars.some((b, i) => b.date !== adjustedBars[i]?.date)) return latest();
  const replay = prepareDailyReplay({ rawBars, adjustedBars, kind, allowCorporateActions: kind === 'stock',
    holidays: snapshot.holidays, marketDailyBars: snapshot.marketDailyBars,
    verifiedSuspendedDates: snapshot.verifiedSuspendedDates, unverifiedBoundaryDates: snapshot.unverifiedBoundaryDates });
  const scales = buildDisplayScale(rawBars, replay.corporateActions);
  let start = replay.days.get(last).start;
  const absent = dates.findLast(date => !replay.days.has(date));
  if (absent) start = Math.max(start, rawBars.findIndex(bar => bar.date > absent));
  const bars = [];
  for (let i = start; i < rawBars.length; i++) {
    const { a, b } = scales[i];
    for (const bar of barsByDate.get(rawBars[i].date) ?? []) {
      bars.push({ ...bar, open: a * bar.open + b, high: a * bar.high + b, low: a * bar.low + b,
        close: a * bar.close + b, volumeLots: bar.volumeLots / a });
    }
  }
  return { bars, exRightTruncatedAt: rawBars[start].date > dates[0] ? rawBars[start].date : null };
}
