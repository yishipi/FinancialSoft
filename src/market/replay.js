import { hasHistoryGap, marketBasisBreaks } from './history.js';
import { priceTick } from '../priceBasis.js';
import { tradingDateEvidence } from '../tradingClock.js';

const OHLC = ['open', 'high', 'low', 'close'];

function avg(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 仅对上游前复权明确标注了除权日且四价变换一致的断点，还原现金分红或送转比例。 */
export function detectVerifiedExRightEvent(prevRaw, prevQfq, curRaw, curQfq, kind) {
  if (!prevRaw || !prevQfq || !curRaw || !curQfq) return null;
  if (curQfq.exRightPreviousDate !== prevRaw.date) return null;
  if (!OHLC.every(k => prevRaw[k] > 0 && prevQfq[k] > 0 && curRaw[k] > 0 && curQfq[k] > 0)) return null;
  const tick = priceTick(kind);

  // 1) 纯现金分红（支持纯等差平移 S=1，也支持后续发生送转缩放 S>1 后的早期分红）
  const curRatios = OHLC.map(k => curRaw[k] / curQfq[k]);
  const curScaleCandidate = avg(curRatios);
  const curIsPureScale = curScaleCandidate > 0 && OHLC.every(k =>
    Math.abs(curRaw[k] - curQfq[k] * curScaleCandidate) <= tick * (1 + curScaleCandidate) + 1e-6);
  const scales = curIsPureScale && Math.abs(curScaleCandidate - 1) > 1e-4 ? [1, curScaleCandidate] : [1];
  for (const scale of scales) {
    const prevShifts = OHLC.map(k => prevRaw[k] - prevQfq[k] * scale);
    const curShifts = OHLC.map(k => curRaw[k] - curQfq[k] * scale);
    const tol = tick * (1 + scale) + 1e-6;
    if (Math.max(...prevShifts) - Math.min(...prevShifts) <= tol &&
        Math.max(...curShifts) - Math.min(...curShifts) <= tol) {
      const rawDividend = avg(prevShifts) - avg(curShifts);
      const dividend = +(Math.round(rawDividend / tick) * tick).toFixed(4);
      const exRightPrevClose = +(prevRaw.close - dividend).toFixed(4);
      if (dividend > tick / 2 && exRightPrevClose > 0 && dividend < prevRaw.close * 0.5 &&
          (!(curRaw.referencePrevClose > 0) || Math.abs(curRaw.referencePrevClose - exRightPrevClose) <= tick + 1e-8)) {
        return { date: curRaw.date, type: 'cash_dividend', dividend, splitRatio: 1, exRightPrevClose };
      }
    }
  }

  // 2) 送转/拆股（等比缩放口径：前一日与当日各自四价比值为常数）
  const prevRatios = OHLC.map(k => prevRaw[k] / prevQfq[k]);
  const prevRatio = avg(prevRatios);
  const curRatio = curScaleCandidate;
  const prevRatioValid = prevRatio > 0 && OHLC.every(k => Math.abs(prevRaw[k] - prevQfq[k] * prevRatio) <= tick * (1 + prevRatio) + 1e-6);
  const curRatioValid = curIsPureScale;
  if (prevRatioValid && curRatioValid) {
    const splitRatio = +(prevRatio / curRatio).toFixed(6);
    const exRightPrevClose = +(prevRaw.close / splitRatio).toFixed(4);
    if (splitRatio > 1.005 && splitRatio <= 20 && exRightPrevClose > 0 &&
        (!(curRaw.referencePrevClose > 0) || Math.abs(curRaw.referencePrevClose - exRightPrevClose) <= tick + 1e-8)) {
      return { date: curRaw.date, type: 'split', dividend: 0, splitRatio, exRightPrevClose };
    }
  }

  return null;
}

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
      out[j - start] = { ...bar, open, close, high, low };
    }
    const event = corporateActions.get(bar.date);
    if (event) {
      cumDiv = event.dividend + cumDiv * event.splitRatio;
      cumSplit = cumSplit * event.splitRatio;
    }
  }
  return out;
}

/** 每个位置记录当前连续交易日窗口的起点。 */
export function dailyContinuity(bars, market) {
  let start = 0;
  return bars.map((bar, i) => {
    if (i > 0 && hasHistoryGap(bars[i - 1].date, bar.date, market)) start = i;
    return start;
  });
}

/** 回放使用当时的原始行情，最新前复权只作为隔离价格口径或还原已核验除权事件的证据。 */
export function prepareDailyReplay({ rawBars, adjustedBars, marketDailyBars = [], holidays = [], kind, allowCorporateActions = false }) {
  const market = tradingDateEvidence(marketDailyBars, holidays);
  const dateStarts = dailyContinuity(rawBars, market);
  const basisBreaks = marketBasisBreaks(rawBars, adjustedBars, kind);
  const adjustedByDate = new Map((Array.isArray(adjustedBars) ? adjustedBars : []).map(bar => [bar.date, bar]));
  const corporateActions = new Map();
  const days = new Map();
  let start = 0;
  for (const [i, bar] of rawBars.entries()) {
    const dateGap = i > 0 && dateStarts[i] === i;
    let unexplained = basisBreaks.has(bar.date);
    let corporateAction = null;
    if (allowCorporateActions && unexplained && !dateGap && i > 0) {
      const prevRaw = rawBars[i - 1];
      const event = detectVerifiedExRightEvent(prevRaw, adjustedByDate.get(prevRaw.date), bar, adjustedByDate.get(bar.date), kind);
      if (event) {
        corporateActions.set(bar.date, event);
        corporateAction = event;
        unexplained = false;
      }
    }
    if (dateGap || unexplained) start = i;
    days.set(bar.date, { dateGap, unexplained, corporateAction, start });
  }

  function windowAt(index) {
    if (index < 0) return [];
    const segStart = days.get(rawBars[index].date).start;
    return pointInTimeAdjustedWindow(rawBars, index, corporateActions, Math.min(120, index - segStart + 1));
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
