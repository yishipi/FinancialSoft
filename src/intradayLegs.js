import { randomUUID } from 'node:crypto';
import { AppError, busyError, decimal, integer, text } from './input.js';
import { priceTick } from './priceBasis.js';
import { resolveTradingCosts, stampDutyRateFor, tradeFee } from './tradingCosts.js';
import { getMarketSession } from './tradingClock.js';
import { evaluateIntradayT0Status } from './intradayT0.js';
import { holdingSaleAvailability } from './positionRisk.js';

const empty = { grossSpreadPct: null, netSpreadPct: null, breakevenBackPrice: null, targetBackPrice: null,
  breakevenReachable: null, targetReachable: null, inTargetZone: null };
const changed = () => busyError('跟踪记录已被其他窗口修改，请核对最新记录', 'intraday_leg_changed');

/** 按现金流在合法报价档位内反求两个独立边界。成交端按实价，模拟端才计滑点。 */
export function estimateLeg(leg, kind, price, { limitDown, limitUp }, targetSpreadPct = 0.8) {
  const { shares: q, refPrice: ref, feeSnapshot } = leg;
  const { commissionRate: c, slippageRate: s, minCommission: m, stampDutyRate: tax } = feeSnapshot;
  const sold = leg.legAction === 't_sell';
  const result = { ...empty, grossSpreadPct: (sold ? ref - price : price - ref) / ref * 100,
    roundTripCostPct: (2 * c + tax + (leg.mode === 'simulation' ? 2 : 1) * s) * 100 };
  if (q == null) return result;
  const buy = p => q * p + tradeFee(q * p, c, 0, m);
  const sell = p => q * p - tradeFee(q * p, c, tax, m);
  const first = leg.mode === 'executed' ? ref : ref * (sold ? 1 - s : 1 + s);
  const net = sold ? p => sell(first) - buy(p * (1 + s)) : p => sell(p * (1 - s)) - buy(first);
  const scale = Math.round(1 / priceTick(kind));
  const firstTick = Math.ceil(limitDown * scale - 1e-8);
  const lastTick = Math.floor(limitUp * scale + 1e-8);
  function boundary(goal) {
    const meets = i => net(i / scale) + 1e-9 >= goal;
    let lo = firstTick, hi = lastTick;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (meets(mid) === sold) lo = mid + 1;
      else hi = mid - 1;
    }
    const index = sold ? hi : lo;
    const next = index + (sold ? 1 : -1);
    if (index < firstTick || index > lastTick || !meets(index) ||
        (next >= firstTick && next <= lastTick && meets(next))) return null;
    return index / scale;
  }
  const breakevenBackPrice = boundary(0);
  const targetBackPrice = boundary(q * ref * targetSpreadPct / 100);
  return { ...result, netSpreadPct: net(price) / (q * ref) * 100, breakevenBackPrice, targetBackPrice,
    breakevenReachable: breakevenBackPrice !== null, targetReachable: targetBackPrice !== null,
    inTargetZone: targetBackPrice === null ? null : sold ? price <= targetBackPrice : price >= targetBackPrice };
}

/** 仅跟踪当日的一笔参考，不写成交账本，也不生成回接通知。 */
export class IntradayLegs {
  #records = new Map();

  clear() { this.#records.clear(); }
  discard(id) { this.#records.delete(id); }

  #current(item, date) {
    const leg = this.#records.get(item.id);
    if (!leg) return null;
    if (date !== leg.expectedTradeDate || item.positionStatus !== 'holding' ||
        item.positionOpenedAt !== leg.positionOpenedAt || item.secid !== leg.secid) {
      this.#records.delete(item.id);
      return null;
    }
    return leg;
  }

  remove(item, date, legId) {
    if (!legId || this.#current(item, date)?.legId !== legId) throw changed();
    this.#records.delete(item.id);
    return { cleared: true };
  }

  /** 校验原持仓和原跟踪版本后同步替换一条记录。 */
  save(item, input, scanner, settings, now) {
    const { phase, time } = getMarketSession(now, scanner.effectiveHolidays(settings, now));
    if (['weekend','holiday'].includes(phase) || time.dateStr !== input.expectedTradeDate || time.minutesOfDay < 570)
      throw busyError('请在当日交易日 09:30 后登记，跨日请重新核对', 'trade_date_changed');
    if (item.positionStatus !== 'holding' || !item.positionOpenedAt || item.decisionRevision !== input.decisionRevision ||
        item.valuationBasisPending || item.pendingValuationRebaseDate)
      throw busyError('持仓或估值基准已变化，请重新核对', 'watch_revision_changed');
    if (!Object.hasOwn(input, 'expectedLegId')) throw new AppError('缺少原跟踪版本', { code: 'invalid_request' });
    const old = this.#current(item, time.dateStr);
    if (input.expectedLegId !== (old?.legId ?? null)) throw changed();
    const { mode, legAction } = input;
    if (!['executed','simulation'].includes(mode) || !['t_sell','t_buy'].includes(legAction))
      throw new AppError('跟踪类型或方向无效');
    const refPrice = decimal(input.refPrice, '参考价', { min: 0.001, max: 100000 });
    if (!/^\d+(?:\.\d{1,3})?$/.test(String(input.refPrice))) throw new AppError('参考价最多三位小数');
    const ticks = refPrice / priceTick(item.kind);
    if (mode === 'simulation' && Math.abs(ticks - Math.round(ticks)) > 1e-8) throw new AppError('试算价不符合报价精度');
    const shares = input.shares == null ? null : integer(input.shares, '跟踪数量', 1, 1e9);
    if ('prefilledSignalId' in input || 'prefilledQuoteObservedAt' in input) {
      scanner.assertPositionPrefillAvailable(item, { signalId: text(input.prefilledSignalId, '参考信号 ID'),
        quoteObservedAt: integer(input.prefilledQuoteObservedAt, '报价时间', 1, Number.MAX_SAFE_INTEGER), price: refPrice }, now);
    }
    const feeSnapshot = { ...resolveTradingCosts({}, settings), stampDutyRate: stampDutyRateFor(item.kind) };
    const leg = { legId: randomUUID(), watchId: item.id, secid: item.secid, positionOpenedAt: item.positionOpenedAt,
      decisionRevision: item.decisionRevision, expectedTradeDate: time.dateStr, legAction, mode, refPrice, shares,
      recordedAt: now, feeSnapshot };
    this.#records.set(item.id, leg);
    return { ...leg, feesChanged: Boolean(old && JSON.stringify(old.feeSnapshot) !== JSON.stringify(feeSnapshot)),
      quantityWarning: quantityWarning(leg, holdingSaleAvailability(item, time.dateStr).shares) };
  }

  /** 按最新持仓与报价计算到区资格，不要求再次出现算法触发点。 */
  status(context, date) {
    const { watchItem: item, signal } = context;
    const leg = this.#current(item, date);
    if (!leg) return null;
    const base = { ...leg, ...empty, quantityWarning: quantityWarning(leg, holdingSaleAvailability(item, date).shares) };
    if (leg.decisionRevision !== item.decisionRevision)
      return { ...base, status: 'paused_revision', reason: '持仓已更新，请重新登记或清除' };
    const action = leg.legAction === 't_sell' ? 't_buy' : 't_sell';
    const check = evaluateIntradayT0Status(context, action);
    if (!check.pushEligible) {
      const staticCalc = check.status !== 'off' ? staticLegEstimate(leg, item.kind, signal, date) : null;
      return { ...base, ...staticCalc, status: 'paused', reason: check.conflictLabel || check.reason };
    }
    const result = estimateLeg(leg, item.kind, signal.price, signal.levels.intradayEvidence.quote);
    const warning = quantityWarning(leg, check.sellableShares) || base.quantityWarning;
    return { ...base, ...result, status: 'active', quantityWarning: warning,
      inTargetZone: warning ? null : result.inTargetZone };
  }
}

/** 非连续时段或暂停状态下，仅在存在当日已核验涨跌停边界时提供静态保本与目标试算，不输出实时价差或到区状态。 */
function staticLegEstimate(leg, kind, signal, date) {
  const levels = signal?.levels;
  const ev = levels?.intradayEvidence;
  const q = ev?.quote;
  if (ev?.version !== 1 || levels?.quoteDate !== date || levels?.quoteUnverified || levels?.dataPausedReason ||
      !(q?.limitDown > 0) || !(q?.limitUp > 0) || q.limitDown > q.limitUp) return null;
  const { roundTripCostPct, breakevenBackPrice, targetBackPrice, breakevenReachable, targetReachable } =
    estimateLeg(leg, kind, leg.refPrice, q);
  return { roundTripCostPct, breakevenBackPrice, targetBackPrice, breakevenReachable, targetReachable };
}

function quantityWarning(leg, available) {
  if (leg.legAction !== 't_buy' || leg.shares == null || available >= leg.shares) return '';
  return available == null ? '可卖数量未知' : `仅可卖 ${available}/${leg.shares} 股`;
}
