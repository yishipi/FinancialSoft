import { AppError } from './input.js';
import { orderQuantityRules } from './market/exchangeRules.js';

export const DEFAULT_COMMISSION_RATE = 0.00025;
export const DEFAULT_MIN_COMMISSION = 5;
export const DEFAULT_SLIPPAGE_RATE = 0.001;

function boundedNumber(value, label, { min, max }) {
  const num = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new AppError(`${label}超出允许范围（${min} ~ ${max}）`, { status: 400, code: 'invalid_request' });
  }
  return num;
}

/**
 * 统一三级费用优先级：显式请求值（保留显式 0）→ config.json 系统设置 → 出厂默认值。
 */
export function resolveTradingCosts(request = {}, settings = {}) {
  const configured = settings?.tradingCosts && typeof settings.tradingCosts === 'object' ? settings.tradingCosts : {};
  const missing = value => value == null || (typeof value === 'string' && !value.trim());
  const pick = (key, fallback) => {
    const supplied = request?.[key];
    if (!missing(supplied)) return supplied;
    return missing(configured[key]) ? fallback : configured[key];
  };
  return {
    commissionRate: boundedNumber(pick('commissionRate', DEFAULT_COMMISSION_RATE), '佣金费率', { min: 0, max: 0.01 }),
    minCommission: boundedNumber(pick('minCommission', DEFAULT_MIN_COMMISSION), '最低佣金(元)', { min: 0, max: 50 }),
    slippageRate: boundedNumber(pick('slippageRate', DEFAULT_SLIPPAGE_RATE), '滑点比例', { min: 0, max: 0.03 })
  };
}

export function stampDutyRateFor(kind) {
  return kind === 'etf' || kind === 'index' ? 0 : 0.0005;
}

/** 按成交额计佣金与适用税费。买入不传印花税率。 */
export function tradeFee(gross, commissionRate, stampDutyRate = 0, minCommission = DEFAULT_MIN_COMMISSION) {
  if (!(gross > 0)) return 0;
  return Math.max(minCommission, gross * commissionRate) + gross * stampDutyRate;
}

/** 无杠杆回放中，卖出最多扣光账户现金和本笔卖出所得。 */
export function saleFee(cash, gross, commissionRate, stampDutyRate, minCommission = DEFAULT_MIN_COMMISSION) {
  return Math.min(cash + gross, tradeFee(gross, commissionRate, stampDutyRate, minCommission));
}

/** 按比例佣金和最低佣金分别约束下单金额，取现金能覆盖的最大数量。 */
export function affordableBuyShares(cash, price, commissionRate, fractional, symbol, minCommission = DEFAULT_MIN_COMMISSION) {
  const shares = Math.max(0, Math.min((cash - minCommission) / price, cash / (price * (1 + commissionRate))));
  if (fractional) return shares;
  const { minimum, step } = orderQuantityRules(symbol);
  const quantity = Math.floor(shares / step + 1e-10) * step;
  return quantity >= minimum ? quantity : 0;
}

/** 减半后两部分均须达到申报门槛，无法拆分时由撮合层按整笔卖出处理。 */
export function halfSaleShares(shares, fractional, symbol) {
  if (fractional) return shares / 2;
  const { minimum, step } = orderQuantityRules(symbol);
  const quantity = Math.floor(shares / 2 / step) * step;
  return quantity >= minimum ? quantity : 0;
}

/** 按实际成交份额摊销持仓成本。 */
export function settleSale(gross, fee, entryCost, fraction) {
  const cost = entryCost * fraction;
  const netPnl = gross - fee - cost;
  return { netPnl, returnPct: cost > 0 ? netPnl / cost * 100 : 0, remainingCost: Math.max(0, entryCost - cost) };
}

/**
 * 按实际持仓股数、含买费总成本及双边费用（比例佣金/最低佣金/印花税）反推精准保本卖出价，
 * 向上取整到最小报价单位（默认 0.01 元），保证按该价格卖出后净盈亏 >= 0。
 */
export function breakevenExitPrice({
  entryTotalCost,
  shares,
  commissionRate = DEFAULT_COMMISSION_RATE,
  stampDutyRate = 0,
  minCommission = DEFAULT_MIN_COMMISSION,
  tickSize = 0.01
}) {
  if (!(entryTotalCost > 0) || !(shares > 0)) return null;
  const denomProp = shares * (1 - commissionRate - stampDutyRate);
  const denomMin = shares * (1 - stampDutyRate);
  if (!(denomProp > 0) || !(denomMin > 0)) return null;
  const pProp = entryTotalCost / denomProp;
  const pMin = (entryTotalCost + minCommission) / denomMin;
  const raw = Math.max(pProp, pMin);
  const decimals = tickSize < 0.01 ? 3 : 2;
  const rounded = Math.ceil((raw - 1e-12) / tickSize) * tickSize;
  return +rounded.toFixed(decimals);
}
