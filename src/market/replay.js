import { hasHistoryGap, marketBasisBreaks } from './history.js';
import { detectVerifiedExRightEvent } from './exRight.js';
import { coveredTradingDates, tradingDateEvidence } from '../tradingClock.js';

export { detectVerifiedExRightEvent, distributeWholeShares } from './exRight.js';

/** 构造截至信号日 endIdx 的时点前复权窗口，严格只使用 <= endIdx 的已发生除权事件，杜绝前视偏差。 */
export function pointInTimeAdjustedWindow(series, endIdx, corporateActions, maxLen = 120) {
  const start = Math.max(0, endIdx - (maxLen - 1));
  if (!corporateActions?.size) return series.slice(start, endIdx + 1);
  let hasAction = false;
  for (let j = start + 1; j <= endIdx; j++) {
    if (corporateActions.has(series[j].date)) { hasAction = true; break; }
  }
  if (!hasAction) return series.slice(start, endIdx + 1);

  const out = new Array(endIdx - start + 1);
  let cumDiv = 0;
  let cumSplit = 1;
  for (let j = endIdx; j >= start; j--) {
    const bar = series[j];
    if (cumDiv === 0 && cumSplit === 1) {
      out[j - start] = bar;
    } else {
      const adj = price => Math.max(0.001, +((price - cumDiv) / cumSplit).toFixed(4));
      const open = adj(bar.open);
      const close = adj(bar.close);
      const high = Math.max(open, close, adj(bar.high));
      const low = Math.min(open, close, adj(bar.low));
      const volume = Number.isFinite(bar.volume) ? bar.volume * cumSplit : bar.volume;
      out[j - start] = { ...bar, open, close, high, low, volume };
    }
    const event = corporateActions.get(bar.date);
    if (event) {
      cumDiv = event.dividend + cumDiv * event.splitRatio;
      cumSplit = cumSplit * event.splitRatio;
    }
  }
  return out;
}

/** 判断 prevDate 与 curDate 之间的空档是否全部由已核验停牌日解释。 */
function isExplainedSuspensionGap(prevDate, curDate, market, verifiedSuspendedDates) {
  if (!verifiedSuspendedDates || !verifiedSuspendedDates.size) return false;
  const covered = coveredTradingDates(market, prevDate, curDate);
  if (!Array.isArray(covered)) return false;
  const between = covered.filter(date => date > prevDate && date < curDate);
  if (!between.length) return false;
  return between.every(date => verifiedSuspendedDates.has(date));
}

/** 每个位置记录当前连续交易日窗口的起点（已核验停牌视作已解释空档，不截断连续窗口）。 */
export function dailyContinuity(bars, market, verifiedSuspendedDates = null) {
  let start = 0;
  const suspended = verifiedSuspendedDates instanceof Set
    ? verifiedSuspendedDates
    : Array.isArray(verifiedSuspendedDates) ? new Set(verifiedSuspendedDates) : null;
  return bars.map((bar, i) => {
    if (i > 0 && hasHistoryGap(bars[i - 1].date, bar.date, market) &&
        !isExplainedSuspensionGap(bars[i - 1].date, bar.date, market, suspended)) {
      start = i;
    }
    return start;
  });
}

/** 回放使用当时的原始行情，最新前复权只作为隔离价格口径或还原已核验除权事件的证据。 */
export function prepareDailyReplay({
  rawBars, adjustedBars, marketDailyBars = [], holidays = [], kind,
  allowCorporateActions = false, verifiedSuspendedDates = null, unverifiedBoundaryDates = new Set()
}) {
  const market = tradingDateEvidence(marketDailyBars, holidays);
  const dateStarts = dailyContinuity(rawBars, market, verifiedSuspendedDates);
  const basisBreaks = marketBasisBreaks(rawBars, adjustedBars, kind);
  const adjustedByDate = new Map((Array.isArray(adjustedBars) ? adjustedBars : []).map(bar => [bar.date, bar]));
  const boundaries = [...unverifiedBoundaryDates];
  const corporateActions = new Map();
  const days = new Map();
  let start = 0;
  for (const [i, bar] of rawBars.entries()) {
    const previous = rawBars[i - 1];
    const followsBoundary = previous && boundaries.some(date => date > previous.date && date < bar.date);
    const dateGap = Boolean(i > 0 && (dateStarts[i] === i || followsBoundary));
    const adjusted = adjustedByDate.get(bar.date);
    let unexplained = i > 0 && !followsBoundary && basisBreaks.has(bar.date);
    let corporateAction = null;
    if (allowCorporateActions && unexplained && !dateGap && i > 0) {
      const prevRaw = rawBars[i - 1];
      const event = detectVerifiedExRightEvent(prevRaw, adjustedByDate.get(prevRaw.date), bar, adjusted, kind);
      if (event) {
        corporateActions.set(bar.date, event);
        corporateAction = event;
        unexplained = false;
      }
    }
    if (dateGap || unexplained) start = i;
    days.set(bar.date, { dateGap, unexplained, corporateAction, start });
  }

  function windowAt(index, maxLength = 120) {
    if (index < 0) return [];
    const segStart = days.get(rawBars[index].date).start;
    return pointInTimeAdjustedWindow(rawBars, index, corporateActions, Math.min(maxLength, index - segStart + 1));
  }

  return { days, windowAt, basisBreaks, corporateActions };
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

/** 基准需覆盖实际输入区间（含预热），不能以最后一日有值代替。 */
export function coversBacktestDates(bars, requiredDates) {
  const dates = new Set(bars.map(bar => bar.date));
  return requiredDates.every(date => dates.has(date));
}

/** 计算将每日时点原价折算到回测末日展示复权口径的仿射系数 F_i(p) = a_i * p + b_i。 */
export function buildDisplayScale(series, corporateActions) {
  const scales = new Array(series.length);
  let a = 1;
  let b = 0;
  for (let i = series.length - 1; i >= 0; i--) {
    scales[i] = { a, b };
    const event = corporateActions?.get(series[i].date);
    if (event) {
      const ratio = event.splitRatio > 0 ? event.splitRatio : 1;
      const div = event.dividend || 0;
      const nextA = a / ratio;
      const nextB = b - a * div / ratio;
      a = nextA;
      b = nextB;
    }
  }
  return scales;
}
