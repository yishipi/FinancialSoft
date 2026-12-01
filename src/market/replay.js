import { hasHistoryGap, marketBasisBreaks } from './history.js';
import { tradingDateEvidence } from '../tradingClock.js';

/** 每个位置记录当前连续交易日窗口的起点。 */
export function dailyContinuity(bars, market) {
  let start = 0;
  return bars.map((bar, i) => {
    if (i > 0 && hasHistoryGap(bars[i - 1].date, bar.date, market)) start = i;
    return start;
  });
}

/** 回放使用当时的原始行情，最新前复权只作为隔离价格口径的证据。 */
export function prepareDailyReplay({ rawBars, adjustedBars, marketDailyBars = [], holidays = [], kind }) {
  const market = tradingDateEvidence(marketDailyBars, holidays);
  const dateStarts = dailyContinuity(rawBars, market);
  const basisBreaks = marketBasisBreaks(rawBars, adjustedBars, kind);
  const days = new Map();
  let start = 0;
  for (const [i, bar] of rawBars.entries()) {
    const dateGap = i > 0 && dateStarts[i] === i;
    const unexplained = basisBreaks.has(bar.date);
    if (dateGap || unexplained) start = i;
    days.set(bar.date, { dateGap, unexplained, start });
  }

  function windowAt(index) {
    if (index < 0) return [];
    return rawBars.slice(Math.max(days.get(rawBars[index].date).start, index - 119), index + 1);
  }

  return { days, windowAt, basisBreaks };
}

/** 优先选取最新达标段。全部不足时保留最长段，供调用方报告实际覆盖。 */
export function selectReplaySegment(bars, replay, accepts) {
  const segments = [];
  let start = 0;
  for (let i = 1; i < bars.length; i++) {
    const { dateGap, unexplained } = replay.days.get(bars[i].date);
    if (!dateGap && !unexplained) continue;
    segments.push(bars.slice(start, i));
    start = i;
  }
  segments.push(bars.slice(start));
  return segments.findLast(accepts) ?? segments.reduce((longest, part) => part.length >= longest.length ? part : longest);
}
