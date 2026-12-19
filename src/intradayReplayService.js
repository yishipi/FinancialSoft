import { createHash } from 'node:crypto';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { recentDates } from './sectorTrend.js';
import { AppError, decimal, integer, isBarDate, isTradableSymbol, normalizeTradableSymbol, requireTradableSymbol } from './input.js';
import { getShanghaiTime, latestCompletedTradingDate, tradingDateEvidence, tradingDateState } from './tradingClock.js';
import { resolveTradingCosts, stampDutyRateFor } from './tradingCosts.js';
import { getExchangeLimitPrices, orderQuantityRules } from './market/exchangeRules.js';
import { prepareDailyReplay } from './market/replay.js';
import { verifiedDailyLots } from './market/intradaySources.js';
import { SLOTS } from './intradayResample.js';
import { inspectMinuteDay, minuteStockName } from './intradayStore.js';
import { replayMinutes, summarizeReplay } from './intradayReplay.js';
import { amplitudeWindow } from './intradayT0.js';
import { matchesFinalClose } from './priceBasis.js';

const previousDay = (date, holidays) => latestCompletedTradingDate(Date.parse(date + 'T09:00:00+08:00'), holidays);
const disclosure = '分钟模拟不含盘中五维波段、新闻评分和实际持仓防线。默认按当前持股或约两万元模拟一份底仓，未复原历史持仓成本。低吸需要双方模型样本，锁板计失败，未决不计胜率。';

function parameters(params, symbol, item, settings) {
  const { policy = 'core_t0', shares, baseShares } = params;
  if (!['core_t0','conservative'].includes(policy)) throw new AppError('回放策略无效');
  const { minimum, step } = orderQuantityRules(symbol);
  const quantity = (value, label) => {
    if (value == null) return null;
    const n = integer(Number(value), label, minimum, 1e9);
    if (n % step) throw new AppError(`${label}须为 ${step} 股的整数倍`);
    return n;
  };
  const specified = quantity(shares, '每笔数量');
  const base = quantity(baseShares, '昨仓数量');
  const holding = item?.positionStatus === 'holding' && item.holdingShares > 0 ? item.holdingShares : null;
  const targetSpreadPct = decimal(params.targetSpreadPct ?? 0.8, '目标净差', { min: 0, max: 100 });
  const feeSnapshot = { ...resolveTradingCosts({}, settings), stampDutyRate: stampDutyRateFor(symbol.kind) };
  return prev => {
    const count = specified ?? (holding ? Math.floor(holding / step) * step : Math.max(minimum, Math.round(20000 / prev / step) * step));
    if (count < minimum) return null;
    return { symbol, policy, shares: count, baseShares: base ?? count, targetSpreadPct, feeSnapshot };
  };
}

/** 只读取一次日线快照。T 日只提供已核验的除权映射，所有模型窗口止于 T-1。 */
function dailyWindows(store, sym, ctx, holidays, vwapReversion = false) {
  const target = store.readMarketHistory(sym.tencentCode);
  const market = store.currentHistoryProof('sh000001', ctx.now, holidays) && store.readMarketHistory('sh000001');
  const marketBars = market?.raw ?? [];
  const index = prepareDailyReplay({ rawBars: marketBars, kind: 'index', holidays });
  const raw = (target?.raw ?? []).map(b => ({ ...b, volume: verifiedDailyLots(sym, b, target.sources?.[0]) }));
  const targetReplay = prepareDailyReplay({ rawBars: raw, adjustedBars: target?.adjusted, kind: sym.kind, holidays,
    allowCorporateActions: sym.kind === 'stock', unverifiedBoundaryDates: target?.unverifiedBoundaryDates });
  return date => {
    const prev = previousDay(date, holidays);
    const i = raw.findIndex(b => b.date === date);
    const day = targetReplay.days.get(date);
    if (i < 1 || raw[i - 1].date !== prev || day.dateGap) return { skippedReason: '缺少连续的前一交易日日线' };
    if (day.unexplained) return { skippedReason: '当日除权或价格断点未核验' };
    const history = targetReplay.windowAt(i, 121).slice(0, -1);
    const benchmark = index.windowAt(marketBars.findIndex(b => b.date === prev));
    const amp = vwapReversion ? amplitudeWindow(target, sym.kind, holidays, date, targetReplay) : null;
    return { history, benchmark, corporateAction: day.corporateAction, amp };
  };
}

/** 即使命中缓存，也先检查独立日线证明、分钟指纹、价格口径及当时能取得的除权参考。 */
function checkedReplayDay({ minutes, sym, ctx, options, windows }, date) {
  const key = sym.tencentCode;
  const day = minutes.readDay(sym, date, ctx);
  if (!day) return { skippedReason: '无分钟归档' };
  const { meta, bars } = day;
  if (meta.reason === 'minute_changed') return { skippedReason: '分钟版本与归档不符' };
  if (meta.sampledOhlc || bars.length !== SLOTS.length || bars.some((b,i) => b.minute !== SLOTS[i] || b.forming))
    return { skippedReason: '分钟缺柱、未收柱或仅有抽样价格' };
  if (meta.reason === 'proof_conflict') return { skippedReason: '历史日线来源价格冲突' };
  if (!meta.finalized) return { skippedReason: '日线双源证明或分钟对账未通过' };
  if (sym.kind === 'stock') {
    const names = [meta.name, minutes.observedName(key, date, ctx.domain)].map(minuteStockName).filter(Boolean);
    if (!names.length) return { skippedReason: '缺少已核验证券名称' };
    if (names.some(name => !isTradableSymbol({ ...sym, name }))) return { skippedReason: '当日为 ST 或受限标的' };
  }
  const verified = inspectMinuteDay(sym, date, { ...meta, bars }, ctx, meta.vendors);
  if (!verified.finalized || verified.minuteVersion !== meta.minuteVersion || verified.limitsEstimated)
    return { skippedReason: '分钟版本或涨跌停范围异常' };
  const window = windows(date);
  if (window.skippedReason) return window;
  const { history, benchmark, corporateAction } = window;
  const prev = history.at(-1).close;
  const ref = corporateAction?.exRightPrevClose ?? prev;
  const { limitUp, limitDown, tick } = getExchangeLimitPrices(ref, sym.code, sym.kind, date);
  if (corporateAction && minutes.openingReference(key, date, ctx.domain)?.prevClose !== ref)
    return { skippedReason: '除权日缺少开盘前已核验的参考价' };
  if (!matchesFinalClose(ref, prev, tick) || verified.prevClose !== ref ||
      verified.limitUp > limitUp || verified.limitDown < limitDown)
    return { skippedReason: '前收或限价与当日价格口径不一致' };
  const config = options(ref);
  if (!config) return { skippedReason: '底仓不足最小交易数量' };
  // 默认键严格沿用 v1 属性和顺序。即使未勾选 VWAP，请求股数、底仓或净差也可能是自定义值。
  const buildInputs = params => ({ ...params, tradeDate: date, history, benchmark, referencePrice: ref,
    limits: { limitUp: verified.limitUp, limitDown: verified.limitDown } });
  return { meta, bars, verified, window, ref, config, buildInputs };
}

/** 仅冻结离线验收输入。固定出厂参数，不读取个人持仓，不在留出期试算收益。 */
export function preparePairedSample(archive, code, date) {
  const sym = normalizeTradableSymbol(code);
  const ctx = archive.context(sym);
  const holidays = archive.holidays(ctx.now);
  const checked = checkedReplayDay({ minutes:archive.minutes, sym, ctx,
    options:parameters({}, sym, null, {}), windows:dailyWindows(archive.store, sym, ctx, holidays, true) }, date);
  if (checked.skippedReason) return checked;
  const { bars, config, buildInputs, window, meta, verified } = checked;
  if (window.history.length < 25 || window.benchmark.length < 25) return { skippedReason:'模型样本不足' };
  if (window.amp?.avgAmpPct == null) return { skippedReason:'有效振幅样本不足' };
  return { minuteVersion:meta.minuteVersion, vendors:verified.vendors, source:meta.source,
    bars, off:buildInputs(config), avgAmp10dPct:window.amp.avgAmpPct, ampBasisVersion:window.amp.basisVersion };
}

/** 两档延迟严格共享同一份已核验的分钟、日线、昨仓、交易费用和振幅。 */
export function simulatePairedSample(sample) {
  if (sample.skippedReason) return sample;
  const { bars, off, minuteVersion, vendors, source, avgAmp10dPct, ampBasisVersion } = sample;
  const on = { ...off, vwapReversion:true, avgAmp10dPct, ampBasisVersion };
  const run = delaySlots => ({
    off:replayMinutes(off, bars, 900, { delaySlots }),
    on:replayMinutes(on, bars, 900, { delaySlots })
  });
  return { minuteVersion, vendors, source, shares:off.shares, regular:run(1), delayed:run(2) };
}

export function pairedReplaySample(archive, code, date) {
  return simulatePairedSample(preparePairedSample(archive, code, date));
}

/** 线上回放和冻结摘要沿用原参数、版本指纹与缓存淘汰规则。 */
function replayDay(request, date) {
  const checked = checkedReplayDay(request, date);
  if (checked.skippedReason) return checked;
  const { minutes, sym, defaultOptions, readOnly = false } = request;
  const key = sym.tencentCode;
  const { meta, bars, verified, window, ref, config, buildInputs } = checked;
  const { history, benchmark } = window;
  const fingerprint = (version, data) => createHash('sha256')
    .update(JSON.stringify([version, data, meta.minuteVersion, meta.fingerprint, verified.vendors])).digest('hex');
  const inputs = buildInputs(config);
  if (window.amp) Object.assign(inputs, { vwapReversion: true, avgAmp10dPct: window.amp.avgAmpPct,
    ampBasisVersion: window.amp.basisVersion });
  const cacheKey = fingerprint(window.amp ? 2 : 1, inputs);
  const canonical = defaultOptions?.(ref);
  const protectedKey = canonical ? fingerprint(1, buildInputs(canonical)) : null;
  return minutes.cachedReplay(key, date, cacheKey, () => ({
    ...replayMinutes(inputs, bars), shares: config.shares, baseShares: config.baseShares,
    minuteVersion: meta.minuteVersion, skippedReason: '', lowBuySampleMissing: history.length < 25 || benchmark.length < 25
  }), { readOnly, protectedKey });
}

/** 只检查已有缓存对应的证券日。沿用逐日全部核验与参数指纹，缺失时绝不执行模拟。 */
export async function frozenReplaySummary(archive, reviewDate, signal) {
  const { store, minutes } = archive;
  const settings = store.settings();
  const holidays = archive.holidays(archive.now());
  const dates = recentDates(reviewDate,60,holidays);
  const holdings = store.listWatchlist().filter(item => item.positionStatus === 'holding');
  const requestedDays = holdings.length * dates.length;
  const skipReasons = {};
  const skip = (reason,n = 1) => { if (n) skipReasons[reason] = (skipReasons[reason] ?? 0) + n; };
  const pairs = [];
  let replayedDays = 0, checked = 0;
  for (const item of holdings) {
    if (!isTradableSymbol(item)) { skip('受限标的',dates.length); continue; }
    const sym = normalizeTradableSymbol(item.tencentCode);
    const hits = minutes.db.prepare(`SELECT DISTINCT tradeDate FROM intraday_replay_cache
      WHERE symbol=? AND tradeDate BETWEEN ? AND ?`).all(sym.tencentCode,dates[0],reviewDate)
      .filter(row => dates.includes(row.tradeDate));
    skip('无模拟缓存',dates.length-hits.length);
    if (!hits.length) continue;
    const ctx = archive.context(sym);
    if (ctx.last !== reviewDate) return null;
    const options = parameters({},sym,item,settings);
    const windows = dailyWindows(store,sym,ctx,holidays);
    for (const {tradeDate} of hits) {
      if (++checked % 4 === 0) await yieldLoop();
      signal?.throwIfAborted();
      const replay = replayDay({ minutes,sym,ctx,options,windows,readOnly:true },tradeDate);
      if (replay.skippedReason) { skip(replay.skippedReason); continue; }
      replayedDays++;
      pairs.push(...replay.pairs);
    }
  }
  const { pairCount,winCount,winRatePct,limitLockedCount,unresolvedCount } = summarizeReplay(pairs);
  const sampleSize = pairCount + limitLockedCount;
  return { label:'近 60 个交易日历史模拟（非实际成交胜率）', through:reviewDate,policy:'core_t0',
    targetSpreadPct:0.8,fees:{ ...resolveTradingCosts({},settings),stockStampDutyRate:stampDutyRateFor('stock'),
      etfStampDutyRate:stampDutyRateFor('etf') },requestedDays,replayedDays,skipReasons,
    coveragePct:requestedDays ? 100*replayedDays/requestedDays : null,
    pairCount,winCount,limitLockedCount,unresolvedCount,sampleSize,winRatePct,smallSample:sampleSize<20 };
}

/** 本地只读回放。统计按交易日历取样，未归档日期也进入跳过原因，实盘事件始终独立读取。 */
export function intradayReplayQuery(archive, params, stats = false) {
  const sym = normalizeTradableSymbol(params.code);
  const { store, minutes } = archive;
  const item = store.findWatchBySecid(sym.secid);
  if (item) requireTradableSymbol(item);
  if (![undefined,'0','1',false,true].includes(params.vwapReversion)) throw new AppError('VWAP 回归参数无效');
  const vwapReversion = params.vwapReversion === true || params.vwapReversion === '1';
  const settings = store.settings({ strict: true });
  const options = parameters(params, sym, item, settings);
  const defaultOptions = parameters({}, sym, item, settings);
  const ctx = archive.context(sym);
  const holidays = archive.holidays(ctx.now);
  const dates = new Set(minutes.dates(sym.tencentCode));
  let windows;
  const run = date => dates.has(date) ? replayDay({ minutes, sym, ctx, options, defaultOptions,
    windows: windows ??= dailyWindows(store, sym, ctx, holidays, vwapReversion) }, date) : { skippedReason: '无分钟归档' };
  const common = { symbol: sym.tencentCode, policy: params.policy ?? 'core_t0', policyDisclosure: disclosure };
  if (!stats) {
    const { date } = params;
    if (!isBarDate(date) || date > getShanghaiTime(ctx.now).dateStr || tradingDateState(date, tradingDateEvidence([], holidays)) === 'closed')
      throw new AppError('请选择有效的上海交易日');
    const events = minutes.events(sym.tencentCode, date);
    const result = date < minutes.cutoff
      ? { skippedReason: events.length ? '该日分钟线已超期清理，仅保留观察记录' : '该日已超出分钟归档保留期' }
      : run(date);
    return { ...common, tradeDate: date, pairs: [], markers: [], rBreaker: null, ...result,
      summary: summarizeReplay(result.pairs ?? []), intraday_t0_events: events };
  }
  const days = integer(Number(params.days ?? 60), '回放天数', 1, 120);
  const trades = [], skipReasons = {};
  const diagnostics = { vwapValidDays: 0, vwapInvalidDays: 0, vwapInvalidReasons: {}, vwapValidMinutes: 0,
    vwapSignals: 0, vwapTargetPass: 0, skippedVwapTargetUnreachable: 0 };
  let archivedDays = 0, replayedDays = 0, lowBuySampleMissingDays = 0, skippedUnreachableCost = 0;
  let date = ctx.last;
  for (let i = 0; i < days; i++, date = previousDay(date, holidays)) {
    if (dates.has(date)) archivedDays++;
    const result = run(date);
    if (result.skippedReason) {
      skipReasons[result.skippedReason] = (skipReasons[result.skippedReason] ?? 0) + 1;
      continue;
    }
    replayedDays++;
    if (vwapReversion) {
      if (result.vwapInvalid) {
        diagnostics.vwapInvalidDays++;
        const reasons = diagnostics.vwapInvalidReasons;
        reasons[result.vwapInvalidReason] = (reasons[result.vwapInvalidReason] ?? 0) + 1;
      } else if (result.vwapValidMinutes > 0) diagnostics.vwapValidDays++;
      for (const key of ['vwapValidMinutes','vwapSignals','vwapTargetPass','skippedVwapTargetUnreachable'])
        diagnostics[key] += result[key];
    }
    if (result.lowBuySampleMissing) lowBuySampleMissingDays++;
    skippedUnreachableCost += result.skippedUnreachableCost;
    trades.push(...result.pairs);
  }
  return { ...common, days, through: ctx.last, archivedDays, replayedDays, skippedDays: days - replayedDays, skipReasons,
    lowBuySampleMissingDays, skippedUnreachableCost, trades, ...(vwapReversion ? diagnostics : {}), ...summarizeReplay(trades) };
}
