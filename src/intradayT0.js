import { AppError, hasValidOhlc, normalizeTradableSymbol } from './input.js';
import { priceTick } from './priceBasis.js';
import { prepareDailyReplay } from './market/replay.js';
import { barsBeforeQuoteDate, getMarketSession, getShanghaiTime, isMarketQuoteCurrent } from './tradingClock.js';
import { canSellOnPurchaseDay, getExchangeLimitPrices } from './market/exchangeRules.js';
import { isChandelierExitSignal } from './signalActions.js';
import { resolveTradingCosts, stampDutyRateFor } from './tradingCosts.js';

const EPS = 1e-9;
const positive = n => Number.isFinite(n) && n > 0;
const half = m => m >= 570 && m < 690 ? 1 : m >= 780 && m < 897 ? 2 : 0;

/** 连续原价窗口先配前收再筛样本。零量日不计振幅，缺量仍保留价格证据。 */
export function computeRollingAmplitude(rawBars, { window = 10, minBars = 5, corporateActions } = {}) {
  const samples = [];
  let suspendedCount = 0, missingVolumeCount = 0;
  for (let i = rawBars.length - 1; i >= 1 && samples.length < window; i--) {
    const bar = rawBars[i];
    const ref = corporateActions?.get(bar.date)?.exRightPrevClose ?? rawBars[i - 1].close;
    if (!positive(ref) || !hasValidOhlc(bar)) continue;
    if (bar.volume === 0) { suspendedCount++; continue; }
    if (bar.volume == null) missingVolumeCount++;
    samples.push({ date: bar.date, pct: (bar.high - bar.low) / ref * 100 });
  }
  const sampleDays = samples.length;
  const sorted = samples.map(s => s.pct).sort((a,b) => a - b);
  const mid = Math.floor(sampleDays / 2);
  const ready = sampleDays >= minBars && sampleDays > 0;
  return { basisVersion: 1, asOfTradeDate: rawBars.at(-1)?.date ?? null, sampleDays,
    windowDates: samples.map(s => s.date).reverse(), suspendedCount, missingVolumeCount,
    avgAmpPct: ready ? sorted.reduce((sum,x) => sum + x, 0) / sampleDays : null,
    medianAmpPct: ready ? (sorted[mid] + sorted[Math.floor((sampleDays - 1) / 2)]) / 2 : null,
    prevAmpPct: samples[0]?.pct ?? null };
}

/** 体检、扫描和回放共享原价分段，截止日不包含当前信号日。 */
export function amplitudeWindow(history, kind, holidays, beforeDate, replay) {
  const raw = history.raw;
  const end = beforeDate ? raw.findLastIndex(b => b.date < beforeDate) : raw.length - 1;
  if (end < 0) return computeRollingAmplitude([]);
  const basis = replay ?? prepareDailyReplay({ rawBars: raw, adjustedBars: history.adjusted, kind, holidays,
    allowCorporateActions: kind === 'stock', unverifiedBoundaryDates: history.unverifiedBoundaryDates });
  const start = basis.days.get(raw[end].date).start;
  return computeRollingAmplitude(raw.slice(start, end + 1), { corporateActions: basis.corporateActions });
}

/** 仅用于均价回归的历史振幅初筛。 */
export function enoughRollingAmplitude(avg, kind, cost) {
  return Number.isFinite(avg) && avg + EPS >= (kind === 'etf' ? Math.max(1.1, cost * 4) : Math.max(2, cost * 5));
}

/** 报价均价只作诊断。精确额矛盾时不得拿舍入金额替代。 */
export function computeVerifiedQuoteVwap(quote, symbol) {
  if (symbol.kind === 'index') return { vwap: null, precision: null, reason: 'index_excluded' };
  if (quote.amountConflict) return { vwap: null, precision: 'conflict', reason: 'amount_conflict' };
  const tencent = ['gateway-tencent','tencent-sandbox'].includes(quote.source);
  const exact = positive(quote.exactAmount);
  const amount = exact ? quote.exactAmount : quote.amount;
  const precision = exact ? 'exact' : (quote.amountPrecision ?? (tencent ? 'wan' : 'exact'));
  const reject = reason => ({ vwap: null, precision, reason });
  if (![amount, quote.volume, quote.low, quote.high].every(positive) || quote.high < quote.low) return reject('missing_fields');
  if (precision === 'wan' && amount < 5e6) return reject('wan_precision_insufficient');
  let unit = quote.volumeUnit;
  if (!unit && tencent) unit = symbol.kind === 'stock' && symbol.code.startsWith('688') ? 'share' : 'lot';
  if (!unit && ['sina-sandbox','eastmoney-sandbox','gateway-eastmoney','hithink'].includes(quote.source)) unit = 'lot';
  if (unit !== 'lot' && unit !== 'share') return reject('unknown_volume_unit');
  const price = amount / (quote.volume * (unit === 'lot' ? 100 : 1));
  const tol = priceTick(symbol.kind) / 2 + 1e-8;
  return price >= quote.low - tol && price <= quote.high + tol
    ? { vwap: +price.toFixed(4), precision, reason: null } : reject('out_of_range');
}

/** 保存本轮短线实际使用的前柱和盘口，不把可变偏好写进波段决策。 */
export function intradayEvidence(item, { dailyKline = [], quote, rawAmplitude }, signal) {
  const prev = barsBeforeQuoteDate(dailyKline, quote.quoteDate).at(-1);
  const { open, high, low, prevClose } = quote;
  const limits = getExchangeLimitPrices(prevClose, item.code, item.kind, quote.quoteDate);
  const { vwap, precision, reason } = computeVerifiedQuoteVwap(quote, item);
  return {
    version: 1,
    prevBar: prev ? { date: prev.date, high: prev.high, low: prev.low, close: prev.close } : null,
    avgAmp10dPct: rawAmplitude?.avgAmpPct ?? null, avgAmpAsOfDate: rawAmplitude?.asOfTradeDate ?? null,
    quote: { open, high, low, prevClose, vwap, vwapPrecision: precision, vwapReason: reason,
      limitDown: quote.limitDown > 0 ? quote.limitDown : limits.limitDown,
      limitUp: quote.limitUp > 0 ? quote.limitUp : limits.limitUp },
    targetHmmState: signal.shortTerm?.regime?.state ?? null,
    targetHmmSufficient: dailyKline.length >= 25
  };
}

export function intradayPolicy(item, settings) {
  const override = settings.intradayT0Targets?.[item?.secid];
  return { effectivePolicy: override ?? settings.intradayT0DefaultPolicy ?? 'conservative',
    policySource: override ? 'target' : 'default' };
}

export function regimeFailure(source, state, sufficient) {
  const name = source === 'market' ? '大盘' : '个股';
  if (!state || typeof sufficient !== 'boolean') return [source + '_missing', name + '模型证据缺失，请重新扫盘'];
  if (!sufficient) return [source + '_insufficient', name + '模型样本不足 25 根'];
  if (state === 'downtrend') return [source + '_downtrend', name + '处于下跌态，暂停低吸'];
  if (!['range','trend_up'].includes(state)) return [source + '_unknown', name + '模型状态未知'];
}

/** 两种策略和手工回接共用方向风险检查，模型短样本不能用默认震荡态放行。 */
function directionFailure({ marketSignal, signal }, action, policy, defenses) {
  const { price, levels } = signal;
  const ev = levels.intradayEvidence;
  const { high, low, prevClose, limitDown } = ev.quote;
  const buy = action === 't_buy';
  if (buy) {
    const bars = marketSignal?.levels?.marketRegimeBars;
    const failure = regimeFailure('market', marketSignal?.shortTerm?.regime?.state,
      Number.isInteger(bars) ? bars >= 25 : null) || regimeFailure('target', ev.targetHmmState, ev.targetHmmSufficient);
    if (failure) return failure;
    if (defenses.some(d => d.status === 'intraday_breached' ||
        (d.status === 'locked' && d.requiresCloseConfirm && positive(d.price) && price <= d.price)) ||
        price <= levels.chandelierStop?.stopEffectivePrice)
      return ['chandelier_breached', '盘中已触及收盘保护线'];
  }
  return intradayPriceFailure(action, policy, price, { high, low, prevClose, limitDown });
}

/** 实盘和分钟回放共用价格护栏，独立于持仓、波段和通知语义。 */
export function intradayPriceFailure(action, policy, price, { high, low, prevClose, limitDown }) {
  if (policy !== 'core_t0') return;
  const buy = action === 't_buy';
  if (price * 100 <= prevClose * (buy ? 94.5 : 95) + EPS || price * 100 <= 102 * limitDown + EPS)
    return ['deep_drop', '跌幅过大或距跌停不超过 2%'];
  if (!buy && high > low && (price - low) * 5 < high - low - EPS)
    return ['near_low', '现价处于日内最低 20% 区间'];
}

export function enoughAmplitude(prev, kind, cost) {
  const min = kind === 'etf' ? Math.max(1, cost * 4) : Math.max(1.8, cost * 5);
  return (prev.high - prev.low) / prev.close * 100 + EPS >= min;
}

export function overnightAllowed(buy, signal, minute, price, open, prevClose) {
  return minute < 810 && positive(open) && (buy
    ? signal === 'weak_to_strong' && price * 100 <= 103 * prevClose + EPS && price * 100 <= 104.5 * open + EPS
    : signal === 'gap_fade_risk' && price * 100 >= 98.5 * prevClose - EPS && price * 100 >= 96.5 * open - EPS);
}

/** 只过滤既有算法候选，不反猜分时路径或改变评分。 */
function qualityFailure(signal, action, cost, kind, minute) {
  const { price, shortTerm, levels } = signal;
  const { prevBar: prev, quote } = levels.intradayEvidence;
  const { rBreaker: rb, overnight } = shortTerm.algorithms ?? {};
  const { triggerSource } = shortTerm.t0Hint;
  if (!prev || ![prev.high,prev.low,prev.close].every(positive) || !(prev.date < levels.quoteDate))
    return ['prev_missing', '缺少已核验前日高低收'];
  if (!enoughAmplitude(prev, kind, cost))
    return ['min_amplitude_guard', '前日振幅过窄，未通过费用空间初筛'];
  if (![rb?.sSetup,rb?.bSetup,rb?.pivot].every(Number.isFinite))
    return ['levels_missing', '观察位缺失，请重新扫盘'];
  if (quote.high >= rb.sSetup && quote.low <= rb.bSetup)
    return ['whipsaw_dual_touch_guard', '日内同时触及上下观察位，快照无法判断先后路径'];
  const buy = action === 't_buy';
  if (triggerSource === 'r_breaker') {
    if (buy ? price >= rb.pivot : price <= rb.pivot) return ['rbreaker_pivot_guard', '现价已越过或触及中轴'];
  } else if (triggerSource === 'overnight') {
    const { open, prevClose } = quote;
    if (!overnightAllowed(buy, overnight?.signal, minute, price, open, prevClose))
      return ['overnight_guard', '隔夜信号已过时、超出幅度或缺少证据'];
  } else return ['source_missing', '触发来源未核验'];
}

/** 实时观察与手工跟踪使用相同的身份、行情和主防线门禁。跟踪无需再次触发算法。 */
export function evaluateIntradayT0Status(context, backAction = null) {
  const { watchItem: item, signal, now, holidays = [], marketPause, targetPause, settings = {} } = context;
  const levels = signal?.levels;
  const hint = signal?.shortTerm?.t0Hint;
  const policy = intradayPolicy(item, settings);
  const defense = levels?.effectiveDefense;
  const defenses = [defense, defense?.close, defense?.immediate].filter(Boolean);
  const base = { ...policy, rawAction: hint?.action ?? 'wait', available: false, action: 'wait',
    displayEligible: false, pushEligible: false, riskConflict: false, conflictLabel: '', alignedWithWave: false,
    sellableShares: levels?.sellableShares ?? null,
    sellLocked: levels?.sellableShares === 0 || defenses.some(d => d.status === 'locked'),
    canSellSameDay: item ? canSellOnPurchaseDay(item, levels?.quoteDate) : false,
    triggerSource: hint?.triggerSource ?? null, quoteObservedAt: levels?.quoteObservedAt };
  const stop = (reasonCode, reason, status = 'paused') => ({ ...base, status, reasonCode, reason,
    label: '日内观察', pauseReason: reason, filterReason: status === 'filtered' ? reason : '' });
  const filter = (code, reason) => stop(code, reason, 'filtered');
  if (policy.effectivePolicy === 'off') return stop('off', '已关闭做 T', 'off');
  const pause = levels?.dataPausedReason || targetPause || marketPause;
  if (pause || !item?.enabled || item.positionStatus !== 'holding' || item.valuationBasisPending || item.pendingValuationRebaseDate ||
      !levels || levels.watchId !== item.id || levels.decisionRevision !== item.decisionRevision ||
      levels.positionQuotePending || levels.quoteTradePending || signal.quoteCurrent === false ||
      !isMarketQuoteCurrent({ ...levels, price: signal.price }, now, holidays))
    return stop('data_paused', typeof pause === 'string' && pause || '持仓或实时行情待核验');
  const session = getMarketSession(now, holidays);
  const stamp = getShanghaiTime(levels.quoteObservedAt);
  if (!session.isTrading || !half(session.time.minutesOfDay) || session.time.dateStr !== stamp.dateStr ||
      levels.quoteDate !== stamp.dateStr || half(session.time.minutesOfDay) !== half(stamp.minutesOfDay))
    return stop('session', '等待本半场连续交易报价');
  const buyBack = backAction === 't_buy';
  if (isChandelierExitSignal(signal) || defenses.some(d => d.status === 'triggered') ||
      (buyBack && defenses.some(d => d.status === 'locked' && d.type !== 'reference_only' && !d.requiresCloseConfirm &&
        positive(d.price) && signal.price <= d.price)))
    return stop('main_defense_triggered', '主防线已触发，优先处理风险');
  const paused = defenses.find(d => (buyBack ? ['paused','needs_review','paused_review']
    : ['paused','locked','needs_review','paused_review']).includes(d.status));
  if (item.chandelierProtection?.status === 'unavailable' || item.stopStage === 'needs_review')
    return stop('defense_paused', item.chandelierProtection?.reason || '吊灯保护线待复核');
  if (paused) return stop('defense_paused', paused.pauseReason || '锁仓或防线待复核');
  if (!buyBack && base.sellLocked && !base.canSellSameDay) return stop('no_inventory', '底仓锁定，暂无可卖份额');
  const ev = levels.intradayEvidence;
  if (ev?.version !== 1) return stop('evidence_missing', '缺少日内证据，请重新扫盘');
  if (!signal.shortTerm) return stop('model_missing', '短线依据缺失，请重新扫盘');
  const q = ev.quote;
  if (!q || ![q.prevClose,q.high,q.low,q.limitDown,q.limitUp].every(positive) ||
      q.high < signal.price || q.low > signal.price || q.limitDown > q.low || q.limitUp < q.high)
    return stop('quote_missing', '盘口或前收待核验');
  const action = backAction ?? base.rawAction;
  if (!['t_buy','t_sell'].includes(action)) return stop('wait', hint?.reason || '等待候选', 'wait');
  const buy = action === 't_buy';
  if (!(levels.sellableShares > 0) && (!buy || (!backAction && !base.canSellSameDay)))
    return filter('no_inventory', '暂无已核验可卖底仓');
  if (policy.effectivePolicy === 'conservative' && signal.action !== 'hold')
    return filter('wave_priority', '保守模式优先处理波段信号');
  const costs = resolveTradingCosts({}, settings);
  base.roundTripCostPct = (2 * (costs.commissionRate + costs.slippageRate) + stampDutyRateFor(item.kind)) * 100;
  const failure = (!backAction && qualityFailure(signal, action, base.roundTripCostPct, item.kind,
    Math.max(session.time.minutesOfDay, stamp.minutesOfDay))) || directionFailure(context, action, policy.effectivePolicy, defenses);
  if (failure) return filter(...failure);
  const sellWave = ['sell','strong_sell'].includes(signal.action);
  const buyWave = ['buy','strong_buy'].includes(signal.action);
  const riskConflict = buy ? sellWave : buyWave;
  const rb = signal.shortTerm?.algorithms?.rBreaker;
  return { ...base, available: true, status: 'eligible', displayEligible: true, pushEligible: !riskConflict,
    action, riskConflict, alignedWithWave: buy ? buyWave : sellWave, reasonCode: 'eligible', filterReason: '', pauseReason: '',
    conflictLabel: riskConflict ? '与主策略' + (sellWave ? '卖出' : '买入') + '冲突，仅供观察' : '',
    label: hint?.label, reason: hint?.reason,
    levels: rb ? { sellSetup: rb.sSetup, sellReversal: rb.sEnter, buyReversal: rb.bEnter, buySetup: rb.bSetup } : null };
}

export const DEFAULT_T0_BUDGET = Object.freeze({ sameDirectionCooldownMinutes: 60, maxSellAlertsPerDay: 2, maxBuyAlertsPerDay: 1 });

export function checkPolicy(value) {
  if (!['off','conservative','core_t0'].includes(value)) throw new AppError('做 T 模式无效', { code: 'invalid_request' });
  return value;
}

/** 同时约束本机配置文件与设置补丁，不把缺省值当作覆盖。 */
export function intradaySettings(input, current = {}) {
  const invalid = () => new AppError('做 T 覆盖或通知额度无效', { code: 'invalid_request' });
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  const { intradayT0DefaultPolicy = current.intradayT0DefaultPolicy ?? 'conservative',
    intradayT0Targets = current.intradayT0Targets ?? {}, intradayT0AlertBudget = {} } = input;
  if (!object(intradayT0Targets) || !object(intradayT0AlertBudget) || Object.keys(intradayT0Targets).length > 200) throw invalid();
  for (const [key, value] of Object.entries(intradayT0Targets)) {
    if (!/^[01]\.\d{6}$/.test(key)) throw invalid();
    try { normalizeTradableSymbol(key); } catch { throw invalid(); }
    checkPolicy(value);
  }
  const limits = { sameDirectionCooldownMinutes: [60,240], maxSellAlertsPerDay: [0,5], maxBuyAlertsPerDay: [0,3] };
  for (const [key, n] of Object.entries(intradayT0AlertBudget)) {
    if (!Object.hasOwn(limits, key) || !Number.isInteger(n) || n < limits[key][0] || n > limits[key][1]) throw invalid();
  }
  return { intradayT0DefaultPolicy: checkPolicy(intradayT0DefaultPolicy), intradayT0Targets: { ...intradayT0Targets },
    intradayT0AlertBudget: { ...DEFAULT_T0_BUDGET, ...current.intradayT0AlertBudget, ...intradayT0AlertBudget } };
}
