import { normalizeTradableSymbol } from '../src/input.js';
import { getShanghaiTime, expectedTradingDates } from '../src/tradingClock.js';

// 事前固定研究名单，不跟随实盘自选或轮动雷达后续增删。
export const controlCodes = Object.freeze([
  'sh510300', 'sz159915', 'sh588000', 'sh512100', 'sh515050', 'sh512480',
  'sh512720', 'sz159869', 'sh515030', 'sh515790', 'sh512660', 'sh512010',
  'sz159928', 'sh512880', 'sh512800', 'sh510880', 'sh518880', 'sh515220',
  'sh600000', 'sh600519', 'sh688981', 'sz000001', 'sz000333', 'sz300750'
]);
export const extensionCodes = Object.freeze([
  'sh512400', 'sh512200', 'sh515210', 'sz159870', 'sz159865', 'sh516970',
  'sh600036', 'sh601318', 'sh600030', 'sh601088', 'sh601899', 'sh600900',
  'sh601857', 'sh600276', 'sh600309', 'sh600887', 'sh601668', 'sh601006',
  'sz000858', 'sz002594', 'sz002415', 'sz002475', 'sh688111', 'sz300760'
]);
export const researchSymbols = Object.freeze([...controlCodes,...extensionCodes]
  .map(code=>Object.freeze(normalizeTradableSymbol(code))));

export const plan = Object.freeze({
  id:'vwap-48-20261221', explorationEnd:'2026-12-18',
  start:'2026-12-21', end:'2027-02-28', primary:'all',
  minDays:100, minSymbols:12, minWeeks:8, maxSymbolPct:15, maxWeekPct:25,
  minWinRatePct:55, minProfitLossRatio:1.2, maxLossPct:3
});

/** 上海日期隔离。正式期结束后只允许在期后区域继续归档。 */
export function researchPhase(date) {
  if (date < plan.start) return 'exploration';
  return date <= plan.end ? 'holdout' : 'after';
}

export function researchGroup(code) {
  if (controlCodes.includes(code)) return 'control';
  if (extensionCodes.includes(code)) return 'extension';
  throw new Error('研究池外的证券代码');
}

/** 按上海自然日封存，截止日全天禁止打开正式验收结果。 */
export function holdoutDates(now = Date.now()) {
  if (getShanghaiTime(now).dateStr <= plan.end) throw new Error('独立留出期尚未结束，禁止计算验收收益');
  return expectedTradingDates(plan.start,plan.end);
}

/** 只允许 T 前已知的、按日期递增的日线进入预热，保留实际覆盖区间供复核。 */
export function warmupEvidence(off) {
  const describe = bars => {
    if (bars.length < 25 || bars.some((b,i)=>!b.date || b.date>=off.tradeDate || (i && b.date<=bars[i-1].date)))
      throw new Error('预热日线不足、乱序或使用了当日及未来数据');
    return { from:bars[0].date, through:bars.at(-1).date, count:bars.length };
  };
  const target=describe(off.history), benchmark=describe(off.benchmark);
  if (target.through!==benchmark.through) throw new Error('标的与基准预热日期不一致');
  return {target,benchmark};
}
