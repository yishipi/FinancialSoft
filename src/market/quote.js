import { isTradableSymbol } from '../input.js';
import { getExchangeLimitPrices } from './exchangeRules.js';

/** 盘口限价可以更窄，适用交易所规则的证券不得突破法定区间。 */
export function quotePricesConsistent(quote, symbol) {
  if (!Number.isFinite(quote?.price) || quote.price <= 0) return false;
  const { price, open, high, low, prevClose, limitDown, limitUp, volume, volumeRatio } = quote;
  if ([open, high, low, prevClose, limitDown, limitUp, volume, volumeRatio]
    .some(value => value != null && (!Number.isFinite(value) || value < 0))) return false;
  const canInfer = symbol && Number.isFinite(prevClose) && prevClose > 0 &&
    isTradableSymbol({ ...symbol, name: quote.name ?? symbol.name });
  const inferred = canInfer ? getExchangeLimitPrices(prevClose, symbol.code, symbol.kind, quote.quoteDate) : null;
  if (inferred && ((limitDown > 0 && limitDown < inferred.limitDown - 1e-8) ||
      (limitUp > 0 && limitUp > inferred.limitUp + 1e-8))) return false;
  const lower = limitDown > 0 ? limitDown : inferred?.limitDown ?? 0;
  const upper = limitUp > 0 ? limitUp : inferred?.limitUp ?? Infinity;
  const withinLimits = value => !(value > 0) || (value >= lower - 1e-8 && value <= upper + 1e-8);
  if (![price, open, high, low, prevClose].every(withinLimits)) return false;
  return (!(high > 0) || high >= Math.max(price, open || price)) &&
    (!(low > 0) || low <= Math.min(price, open || price));
}

/** 用原始定稿柱补全盘口价格，保留同一交易日的已知前收和限价。 */
export function withFinalBarPrices(quote, bar) {
  return {
    ...quote, open: bar.open, high: bar.high, low: bar.low, price: bar.close,
    prevClose: quote.prevClose > 0 ? quote.prevClose : bar.referencePrevClose,
    limitDown: quote.limitDown > 0 ? quote.limitDown : bar.limitDown,
    limitUp: quote.limitUp > 0 ? quote.limitUp : bar.limitUp
  };
}
