import { orderQuantityRules } from './market/exchangeRules.js';

const MIN_COMMISSION = 5;

export function stampDutyRateFor(kind) {
  return kind === 'etf' || kind === 'index' ? 0 : 0.0005;
}

/** 按成交额计佣金与适用税费。买入不传印花税率。 */
export function tradeFee(gross, commissionRate, stampDutyRate = 0) {
  return Math.max(MIN_COMMISSION, gross * commissionRate) + gross * stampDutyRate;
}

/** 无杠杆回放中，卖出最多扣光账户现金和本笔卖出所得。 */
export function saleFee(cash, gross, commissionRate, stampDutyRate) {
  return Math.min(cash + gross, tradeFee(gross, commissionRate, stampDutyRate));
}

/** 按比例佣金和最低佣金分别约束下单金额，取现金能覆盖的最大数量。 */
export function affordableBuyShares(cash, price, commissionRate, fractional, symbol) {
  const shares = Math.max(0, Math.min((cash - MIN_COMMISSION) / price, cash / (price * (1 + commissionRate))));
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
