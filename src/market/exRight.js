import { comparePriceBasis, matchesFinalClose, priceTick } from '../priceBasis.js';

const OHLC = ['open', 'high', 'low', 'close'];
const DISTRIBUTION_UNITS = 1_000_000;
const SHARES_PER_DISTRIBUTION = 10 * DISTRIBUTION_UNITS;
const distributionPattern = /^10(?:派(\d+(?:\.\d{1,6})?)元)?(?:送(\d+(?:\.\d{1,6})?)股)?(?:转(?:增)?(\d+(?:\.\d{1,6})?)股)?$/u;

/** 用供应商披露的每十股权益核验除权，前复权四价只用于验证口径。 */
export function detectVerifiedExRightEvent(prevRaw, prevQfq, curRaw, curQfq, kind) {
  if (!prevRaw || !prevQfq || !curRaw || !curQfq) return null;
  if (curQfq.exRightPreviousDate !== prevRaw.date) return null;
  const distribution = curQfq.exRightDistribution;
  if (typeof distribution !== 'string' || distribution.length > 120) return null;
  const declared = distribution.match(distributionPattern);
  if (!declared) return null;
  const [, cash = '0', bonus = '0', transfer = '0'] = declared;
  const dividend = Number(cash) / 10;
  const extraShareUnits = Math.round(Number(bonus) * DISTRIBUTION_UNITS) +
    Math.round(Number(transfer) * DISTRIBUTION_UNITS);
  const splitRatio = 1 + extraShareUnits / SHARES_PER_DISTRIBUTION;
  if ((!dividend && !extraShareUnits) || !Number.isFinite(dividend) || splitRatio > 20) return null;

  const rebased = Object.fromEntries(OHLC.map(key => [key, (prevRaw[key] - dividend) / splitRatio]));
  const tick = priceTick(kind);
  if (!OHLC.every(key => rebased[key] > 0 && prevQfq[key] > 0 && curRaw[key] > 0 && curQfq[key] > 0) ||
      (curRaw.referencePrevClose > 0 && !matchesFinalClose(curRaw.referencePrevClose, rebased.close, tick)) ||
      comparePriceBasis(rebased, prevQfq, curRaw, curQfq, { tick }) === 'changed') return null;

  const exRightPrevClose = curRaw.referencePrevClose > 0 ? curRaw.referencePrevClose
    : +(Math.round(rebased.close / tick) * tick).toFixed(3);
  if (!(exRightPrevClose > 0)) return null;
  const type = extraShareUnits ? (dividend ? 'distribution' : 'split') : 'cash_dividend';
  return { date: curRaw.date, type, dividend, splitRatio, extraShareUnits, exRightPrevClose };
}

/** 按披露份额整除入账，只有实际不足一股的权益参与折现。 */
export function distributeWholeShares(shares, extraShareUnits) {
  const added = BigInt(shares) * BigInt(extraShareUnits);
  const divisor = BigInt(SHARES_PER_DISTRIBUTION);
  return { shares: shares + Number(added / divisor), leftover: Number(added % divisor) / SHARES_PER_DISTRIBUTION };
}
