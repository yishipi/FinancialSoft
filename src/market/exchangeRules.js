import { priceTick } from '../priceBasis.js';
import { SH_20_PCT_ETFS, SZ_20_PCT_ETFS } from './fundLimitRates.js';
import { SH_SAME_DAY_FUNDS, SZ_SAME_DAY_FUNDS } from './fundSettlement.js';

export const EXCHANGE_PRICE_LIMITS = Object.freeze({
  defaultRate: 10,
  starRate: 20,
  beijingRate: 30,
  reformDate: '2020-08-24',
  growthRate: 20,
  fundSpecialRate: 20,
  fundSpecialSince: Object.freeze({ ...SZ_20_PCT_ETFS, ...SH_20_PCT_ETFS })
});

/** 竞价买入的基金份额只有在交易所可核验的当日回转范围内才允许同日卖出。 */
export function canSellOnPurchaseDay({ code, kind, market }, date) {
  if (kind !== 'etf') return false;
  const sameDayFunds = market === 'SH' ? SH_SAME_DAY_FUNDS : market === 'SZ' ? SZ_SAME_DAY_FUNDS : null;
  const since = sameDayFunds?.[code];
  return Boolean(since && date && date >= since);
}

/** 回放按成交日和证券类别选择交易所基础涨跌幅。指数用于净值模拟。 */
export function exchangeLimitRate(code, kind, date) {
  const rules = EXCHANGE_PRICE_LIMITS;
  if (kind === 'index') return null;
  if (kind === 'etf') {
    // 上交所科创板相关基金规则及科创50 ETF 上市公告。
    // https://etf.sse.com.cn/ruleguide/business/c/5287913.shtml
    const since = rules.fundSpecialSince[code];
    return since && (!date || date >= since) ? rules.fundSpecialRate : rules.defaultRate;
  }
  if (/^(688|689)/.test(code)) return rules.starRate;
  if (/^(300|301)/.test(code)) return !date || date >= rules.reformDate ? rules.growthRate : rules.defaultRate;
  return /^(4|8|92)/.test(code) ? rules.beijingRate : rules.defaultRate;
}

/** 竞价申报数量按证券板块确定，科创板和北交所允许逐股递增。 */
export function orderQuantityRules({ code = '', kind = 'stock', market } = {}) {
  if (kind === 'stock' && /^(688|689)/.test(code)) return { minimum: 200, step: 1 };
  if (kind === 'stock' && (market === 'BJ' || /^(4|8|92)/.test(code))) return { minimum: 100, step: 1 };
  return { minimum: 100, step: 100 };
}

/**
 * 精确计算交易所涨跌停价格（纯整数半入法，杜绝 IEEE-754 浮点 1.15*1.10=1.2649999 舍成 1.26 的半分误差）。
 * 股票最小变动 0.01 元，ETF 最小变动 0.001 元。
 */
export function getExchangeLimitPrices(prevClose, code = '', kind = 'stock', date = '') {
  const tick = priceTick(kind);
  const ratePct = exchangeLimitRate(String(code || ''), kind, date);
  if (ratePct == null || !Number.isFinite(prevClose) || prevClose <= 0) return { limitUp: Infinity, limitDown: 0, tick };
  const inv = Math.round(1 / tick);
  const prevTicks = Math.round(prevClose * inv);
  // 整数精确四舍五入（half-up）：(prevTicks * (100 ± ratePct) + 50) / 100
  const limitUp = Math.floor((prevTicks * (100 + ratePct) + 50) / 100) / inv;
  const limitDown = Math.floor((prevTicks * (100 - ratePct) + 50) / 100) / inv;
  return { limitUp, limitDown, tick };
}

/** 判断日高和日低是否可能来自同一个涨跌停区间，即使尚未核验前收。 */
export function hasPossibleDailyPriceRange({ date, high, low }, { code, kind }) {
  const rate = exchangeLimitRate(code, kind, date);
  if (rate == null) return true;
  const tick = priceTick(kind);
  const maxLimitDownTicks = Math.floor((low + 1e-8) / tick);
  // 反解交易所的整数舍入公式，得到仍能容纳日低的最高可能前收。
  const maxPrevCloseTicks = Math.ceil((maxLimitDownTicks * 100 + 50) / (100 - rate)) - 1;
  const { limitUp } = getExchangeLimitPrices(maxPrevCloseTicks * tick, code, kind, date);
  return maxPrevCloseTicks > 0 && high <= limitUp + 1e-8;
}

export function isLimitUpPrice(price, prevClose, code = '', kind = 'stock', date = '') {
  if (!Number.isFinite(price) || !Number.isFinite(prevClose) || prevClose <= 0) return false;
  const { limitUp, tick } = getExchangeLimitPrices(prevClose, code, kind, date);
  return price >= limitUp - tick * 0.5;
}

export function isLimitDownPrice(price, prevClose, code = '', kind = 'stock', date = '') {
  if (!Number.isFinite(price) || !Number.isFinite(prevClose) || prevClose <= 0) return false;
  const { limitDown, tick } = getExchangeLimitPrices(prevClose, code, kind, date);
  return price <= limitDown + tick * 0.5;
}

/** 计入滑点后的最终成交价严格钳制在当日交易所涨跌停价格笼子内。 */
export function clampToExchangeLimits(price, prevClose, code = '', kind = 'stock', date = '') {
  if (!Number.isFinite(price) || !Number.isFinite(prevClose) || prevClose <= 0) return price;
  const { limitUp, limitDown } = getExchangeLimitPrices(prevClose, code, kind, date);
  return Math.max(limitDown, Math.min(limitUp, price));
}

/** 日线和分钟委托共用开盘可成交条件与含滑点的价格。 */
export function openingFillPrice(bar, reference, buying, slippageRate, { code, kind }) {
  if (!Number.isFinite(bar.volume) || bar.volume <= 0) return null;
  const { open, date } = bar;
  const limits = getExchangeLimitPrices(reference, code, kind, date);
  const limitUp = bar.limitUp ?? limits.limitUp;
  const limitDown = bar.limitDown ?? limits.limitDown;
  const blocked = buying ? open >= limitUp - limits.tick / 2 : open <= limitDown + limits.tick / 2;
  if (blocked) return null;
  const price = open * (buying ? 1 + slippageRate : 1 - slippageRate);
  return Math.max(limitDown, Math.min(limitUp, price));
}
