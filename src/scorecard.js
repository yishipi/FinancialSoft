import { AppError, isBarDate, MARKET_VERIFICATION_REQUIRED, normalizeSymbol } from './input.js';
import { pairDailyBars } from './priceBasis.js';
import { resolveTradingCosts, stampDutyRateFor } from './tradingCosts.js';
import { marketBasisBreaks, marketHistoryVersion, MAX_DAILY_BARS } from './market/history.js';
import { expectedTradingDates, filterCompletedDailyBars, getShanghaiTime, hasUnobservedWeekday, latestCompletedTradingDate, parseHolidays, tradingDateEvidence, tradingDateState } from './tradingClock.js';

const EVALUATION_HORIZONS = [[1, 'evalRet1d'], [3, 'evalRet3d'], [5, 'evalRet5d']];
const SCORECARD_HISTORY_BARS = 260;

/**
 * 历史信号胜率复盘引擎（Signal Scorecard）：
 * - 严格剔除当日盘中尚未收盘的未完成 K 线，杜绝把盘中价永久锁成到期收盘价；
 * - 优先使用不复权日K，与信号发出当时的未复权现价保持同口径（避免跨除权口径混用）；
 * - 非交易日/盘前信号（如周六手动扫盘）以 <= 信号日的最近已完成交易日（周五）作为 T 日，避免多算 1 个交易日。
 */
export async function evaluateSignalScorecard(store, collector, { nowMs = Date.now(), forceRecalc = false } = {}) {
  // 自动复盘只取有机会达到 T+1 的记录。逐标的期限仍须按完整交易日历验证。
  const sh = getShanghaiTime(nowMs);
  const dueBefore = new Date(Date.parse(sh.dateStr) - (sh.minutesOfDay < 905 ? 2 : 1) * 86_400_000).toISOString().slice(0, 10);
  const pending = store.listSignalsForEvaluation(500, { forceRecalc, dueBefore });
  const byTarget = new Map();
  for (const sig of pending) {
    const key = `${sig.targetKey}:${sig.targetKind}`;
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(sig);
  }
  const configuredHolidays = store.settings?.().holidays;
  const holidays = parseHolidays(configuredHolidays);
  const latestCompleted = latestCompletedTradingDate(nowMs, holidays);
  const storedBenchmark = store.readMarketHistory?.('sh000001');
  const benchmarkLimit = scorecardHistoryLimit(storedBenchmark, pending, latestCompleted, holidays);
  const benchmark = byTarget.size ? await collectCompletedTradingDates(collector, nowMs, holidays, benchmarkLimit) : { calendar: tradingDateEvidence() };
  const { calendar } = benchmark;
  const benchmarkVersion = benchmark.history?.historyVersion ?? marketHistoryVersion(storedBenchmark, latestCompleted);
  const calendarCurrent = () => store.settings?.().holidays === configuredHolidays &&
    marketHistoryVersion(store.readMarketHistory?.('sh000001'), latestCompleted) === benchmarkVersion;

  let updatedCount = 0;
  let checkedTargets = 0;
  const errors = [];
  for (const sigs of byTarget.values()) {
    const { targetKey, targetKind, targetName } = sigs[0];
    let rawBars = [];
    let qfqBars = [];
    let adjustedUnavailable = false;
    let adjustedError;
    let historyVersion;
    let sym;
    try {
      sym = scorecardSymbol(store, targetKey, sigs);
      const benchmarkHistory = sym.tencentCode === 'sh000001' ? benchmark.history : null;
      if (benchmarkHistory || collector.collectDailyHistory) {
        const history = benchmarkHistory ?? await collector.collectDailyHistory(sym,
          scorecardHistoryLimit(store.readMarketHistory?.(sym.tencentCode), sigs, latestCompleted, holidays));
        rawBars = history.raw;
        qfqBars = history.adjusted;
        historyVersion = history.historyVersion;
      } else if (collector.collectDailyKline) {
        [rawBars, qfqBars] = await Promise.all([
          collector.collectDailyKline(sym, SCORECARD_HISTORY_BARS, { adjust: 'raw' }),
          sym.kind === 'index' ? [] : collector.collectDailyKline(sym, SCORECARD_HISTORY_BARS, { adjust: 'qfq' }).catch(error => {
            adjustedUnavailable = true;
            adjustedError = error;
            return [];
          })
        ]);
      }
    } catch (error) {
      errors.push(scorecardIssue(targetName, error));
      continue;
    }
    if (!calendarCurrent()) {
      errors.push({ target: '交易日历', error: '复盘期间交易日历或基准日 K 已变更，请重试', code: 'scorecard_history_changed' });
      break;
    }
    if (historyVersion !== undefined &&
        (!historyVersion || marketHistoryVersion(store.readMarketHistory?.(sym.tencentCode), latestCompleted) !== historyVersion)) {
      errors.push({ target: targetName, error: '复盘期间标的日 K 已变更，请重试', code: 'scorecard_history_changed' });
      continue;
    }
    const pairs = pairDailyBars(rawBars, qfqBars);
    const observed = filterCompletedDailyBars([...pairs.values()].sort((a, b) => a.date.localeCompare(b.date)), nowMs);
    const firstRawDate = observed.find(bar => bar.raw)?.date;
    const lastRawDate = observed.findLast(bar => bar.raw)?.date;
    if (!firstRawDate || !lastRawDate) {
      errors.push(scorecardIssue(targetName, new Error('缺少可核验的收盘日 K')));
      continue;
    }
    if (adjustedUnavailable) errors.push(scorecardIssue(targetName, adjustedError));
    checkedTargets++;
    // 基准指数确认的交易日即使在两路个股日K中同时缺失，也必须占据一个评估日。
    const dates = new Set(observed.map(bar => bar.date));
    for (const date of calendar.dates) {
      if (date >= firstRawDate && date <= lastRawDate) dates.add(date);
    }
    const bars = [...dates].sort().map(date => pairs.get(date) ?? { date });
    const byDate = new Map(bars.map(bar => [bar.date, bar]));
    const basisBreaks = marketBasisBreaks(rawBars, qfqBars, targetKind, { compareAdjusted: !adjustedUnavailable });

    for (const queued of sigs) {
      const sig = store.getSignalForEvaluation?.(queued.id) ?? queued;
      if (!sig.price || sig.price <= 0) continue;
      const evaluation = evaluateSignalHorizons(sig, bars, byDate, calendar, firstRawDate, lastRawDate, forceRecalc, basisBreaks, adjustedUnavailable);
      if (EVALUATION_HORIZONS.some(([, key]) => evaluation[key] !== sig[key]) ||
          JSON.stringify(evaluation.evaluationEvidence) !== JSON.stringify(sig.evaluationEvidence ?? null)) {
        store.updateSignalEvaluation(sig.id, evaluation);
        updatedCount++;
      }
    }
  }

  return { updatedCount, pendingCount: pending.length, checkedTargets, errors, ...summarizeScorecard(store) };
}

/** 旧快照与待评日期仅用于决定重抓范围，计算收益仍使用重新核验的行情。 */
function scorecardHistoryLimit(history, signals, latestCompleted, holidays) {
  const saved = history?.raw ?? [];
  const recentStart = saved.at(-SCORECARD_HISTORY_BARS)?.date;
  const calendar = tradingDateEvidence([], holidays);
  const byDate = new Map();
  let limit = SCORECARD_HISTORY_BARS;
  for (const signal of signals) {
    const baseDate = scorecardFetchBaseDate(signal, saved, calendar, holidays);
    if (baseDate >= saved[0]?.date && baseDate < recentStart) limit = Math.max(limit, saved.length);
    const unresolved = Object.values(signal.evaluationEvidence ?? {}).filter(row => row.pending).map(row => row.baseDate);
    for (const date of [baseDate, ...unresolved]) {
      if (!isBarDate(date) || date > latestCompleted) continue;
      if (!byDate.has(date)) byDate.set(date, expectedTradingDates(date, latestCompleted, holidays).length);
      const days = byDate.get(date);
      if (days <= MAX_DAILY_BARS) limit = Math.max(limit, days);
    }
  }
  return limit;
}

/** 截短后仍按信号的时间定位取数起点，实际到期日始终以重新核验的日 K 为准。 */
function scorecardFetchBaseDate(signal, saved, calendar, holidays) {
  const quoteDate = signal.levels?.quoteDate;
  if (isBarDate(quoteDate)) return quoteDate;
  const savedDate = saved[findCompletedBaseTradingDayIndex(saved, signal.capturedAt)]?.date;
  if (savedDate) return savedDate;
  const ts = Date.parse(signal.capturedAt);
  if (!Number.isFinite(ts)) return null;
  const { dateStr, minutesOfDay } = getShanghaiTime(ts);
  return minutesOfDay >= 570 && tradingDateState(dateStr, calendar) !== 'closed'
    ? dateStr : latestCompletedTradingDate(ts, holidays);
}

function scorecardIssue(target, error) {
  const verificationRequired = error?.code === MARKET_VERIFICATION_REQUIRED;
  return { target, error: error?.message || '日 K 读取失败', code: verificationRequired ? MARKET_VERIFICATION_REQUIRED : 'data_unavailable',
    verificationRequired };
}

/** 先核对期末日期和覆盖范围，再决定收益及本期使用的证据。 */
function evaluateSignalHorizons(signal, bars, byDate, calendar, firstRawDate, lastRawDate, forceRecalc, basisBreaks, adjustedUnavailable) {
  const quoteDate = signal.levels?.quoteDate;
  const baseIdx = findCompletedBaseTradingDayIndex(bars, signal.capturedAt, quoteDate);
  const baseDate = isBarDate(quoteDate) ? quoteDate : bars[baseIdx]?.date;
  const marketBaseIdx = calendar.dates.indexOf(baseDate);
  const marketCoversBase = baseDate >= calendar.first && baseDate <= calendar.last;
  const result = {};
  const evidence = {};
  for (const [offset, key] of EVALUATION_HORIZONS) {
    const prior = signal.evaluationEvidence?.[key];
    const marketDates = marketBaseIdx >= 0 ? calendar.dates.slice(marketBaseIdx, marketBaseIdx + offset + 1) : [];
    const exactEnd = marketDates.length === offset + 1 ? marketDates.at(-1) : null;
    const window = exactEnd
      ? marketDates.map(date => byDate.get(date) ?? { date })
      : baseIdx >= 0 ? bars.slice(baseIdx, baseIdx + offset + 1) : [];
    const endDate = window.length === offset + 1 ? window.at(-1).date : null;
    const inCoverage = baseDate >= firstRawDate && baseDate <= lastRawDate;
    const inHorizon = inCoverage && endDate && endDate <= lastRawDate;
    const unexpectedTradingDate = exactEnd && baseIdx >= 0 && bars.slice(baseIdx, baseIdx + offset + 1)
      .some(bar => bar.date <= exactEnd && !marketDates.includes(bar.date));
    const unknownDate = window.some((bar, i) => i > 0 && hasUnobservedWeekday(window[i - 1].date, bar.date, calendar));
    const crossesBasisBreak = endDate && [...basisBreaks].some(date => date > baseDate && date <= endDate);
    if (adjustedUnavailable && !unexpectedTradingDate && !unknownDate && !crossesBasisBreak) {
      result[key] = signal[key];
      if (prior) evidence[key] = prior;
      continue;
    }
    const datesReady = inHorizon && !unknownDate && !crossesBasisBreak && !unexpectedTradingDate &&
      (exactEnd || !marketCoversBase || marketBaseIdx >= 0);
    let value;
    if (unexpectedTradingDate || unknownDate || crossesBasisBreak) value = null;
    if (datesReady) value = evaluatePeriodReturn(window, signal.price, signal.targetKind);
    if (value != null) {
      result[key] = value;
      evidence[key] = { baseDate, endDate };
    } else if (value === undefined && prior?.endDate && !prior.pending && (!baseDate || prior.baseDate === baseDate) &&
        (!(exactEnd || datesReady) || prior.endDate === endDate)) {
      result[key] = signal[key];
      evidence[key] = prior;
    } else if (!forceRecalc && !inCoverage && !prior?.pending) {
      result[key] = signal[key];
    } else {
      result[key] = null;
      if (signal[key] != null || prior?.pending || inHorizon) {
        evidence[key] = { ...prior, pending: true, ...(endDate ? { baseDate, endDate } : {}) };
      }
    }
  }
  return { ...result, evaluationEvidence: Object.keys(evidence).length ? evidence : null };
}

/** 新信号保存市场身份，旧信号可从自选或已知旧 secid 规则恢复。 */
function scorecardSymbol(store, targetKey, signals) {
  if (targetKey === 'MARKET') return normalizeSymbol('SH000001', 'index');
  const saved = signals.find(signal => signal.levels?.symbol);
  const item = saved?.levels.symbol ?? store.findWatchBySecid?.(targetKey);
  const kind = saved?.targetKind ?? signals[0].targetKind;
  if (item?.market && item.code) return normalizeSymbol(item.market + item.code, kind);
  return normalizeSymbol(targetKey, kind);
}

/** 基准采集故障暂停复盘，未提供基准的调用方只可用相邻日期核定顺序。 */
async function collectCompletedTradingDates(collector, nowMs, holidays, limit) {
  try {
    const history = await collector.collectBenchmarkHistory?.(limit, { requireCurrent: true });
    if (history?.historyVersion === null) throw new Error('缺少双源核验的收盘日 K');
    const bars = history?.raw ?? await collector.collectBenchmarkKline?.(limit) ?? [];
    const calendar = tradingDateEvidence(filterCompletedDailyBars(bars, nowMs), holidays);
    if (collector.collectBenchmarkHistory && !calendar.dates.length) throw new Error('缺少可核验的收盘日 K');
    return { calendar, history };
  } catch (error) {
    const issue = scorecardIssue('大盘', error);
    throw new AppError(`大盘日 K 读取失败，已暂停复盘：${issue.error}`, { status: 502, code: issue.code });
  }
}

/** 同一原始价格口径内，以信号发生时的报价为本金评估。 */
function evaluatePeriodReturn(bars, signalPrice, kind) {
  if (bars.some(bar => !bar.raw || (!bar.qfq && kind !== 'market' && kind !== 'index'))) return undefined;
  return +((bars.at(-1).raw.close / signalPrice - 1) * 100).toFixed(2);
}

/** 优先使用已验准期限的交易日。盘前与周末不允许退回采集自然日。 */
export function resolveSignalBaseDate(row) {
  const dates = new Set(Object.values(row.evaluationEvidence ?? {})
    .filter(e => e && !e.pending && isBarDate(e.baseDate)).map(e => e.baseDate));
  if (dates.size > 1) return null;
  return dates.size ? [...dates][0] : isBarDate(row.levels?.quoteDate) ? row.levels.quoteDate : null;
}

const units = value => Math.round(value * 10000);
const pctMean = (value, count) => count ? +(value / count).toFixed(2) : null;

/** 每个期限只统计该事件首条记录中已经到期的结果。 */
function eventStats(rows, buying) {
  const stats = { total: rows.length };
  for (const [days, key] of EVALUATION_HORIZONS) {
    let count = 0, grossSum = 0, wins = 0, netSum = 0, netWins = 0;
    for (const { signal, fee } of rows) {
      if (!Number.isFinite(signal[key]) || signal.evaluationEvidence?.[key]?.pending) continue;
      const gross = units(signal[key]);
      count++;
      grossSum += gross;
      if (buying ? gross > 0 : gross < 0) wins++;
      if (buying) {
        netSum += gross - fee;
        if (gross > fee) netWins++;
      }
    }
    stats['d' + days] = { count, winRate: pctMean(wins * 100, count), avgReturn: pctMean(grossSum / 10000, count),
      ...(buying && { netWinRate: pctMean(netWins * 100, count), netAvgReturn: pctMean(netSum / 10000, count) }) };
  }
  return stats;
}

/** 估算信号报价到各期收盘的表现，按触发时启用的策略分组。 */
function summarizeAttribution(store) {
  const costs = resolveTradingCosts({}, store.settings?.() ?? {});
  const fee = kind => +((2 * (costs.commissionRate + costs.slippageRate) + stampDutyRateFor(kind)) * 100).toFixed(4);
  const fees = { stock: fee('stock'), etf: fee('etf') };
  const events = new Map();
  let excludedNonTradableCount = 0, unattributedCount = 0;
  for (const signal of store.listSignalHistoryForAttribution()) {
    if (!['stock', 'etf'].includes(signal.targetKind)) { excludedNonTradableCount++; continue; }
    const day = resolveSignalBaseDate(signal);
    const time = Date.parse(signal.capturedAt);
    if (!day || !Number.isFinite(time)) { unattributedCount++; continue; }
    const strategyId = signal.levels.activeStrategy || 'unknown';
    const buying = ['buy', 'strong_buy'].includes(signal.action);
    const key = JSON.stringify([signal.targetKey, day, buying, strategyId]);
    // 不同时区格式可描述同一时刻，按实际时间及 ID 判定首条。
    const prior = events.get(key);
    if (!prior || time < prior.time || (time === prior.time && signal.id < prior.signal.id)) {
      events.set(key, { signal, time, buying, strategyId, fee: units(fees[signal.targetKind]) });
    }
  }
  const rows = [...events.values()];
  const sides = list => [eventStats(list.filter(r => r.buying), true), eventStats(list.filter(r => !r.buying), false)];
  const [dedupedBuyStats, dedupedSellStats] = sides(rows);
  const byStrategy = [...Map.groupBy(rows, r => r.strategyId)].map(([strategyId, list]) => {
    const [buy, sell] = sides(list);
    return { strategyId, eventCount: list.length, buyCount: buy.total, buyD1Count: buy.d1.count,
      buyD3Count: buy.d3.count, buyD3WinRate: buy.d3.winRate, buyD3NetWinRate: buy.d3.netWinRate,
      buyD3AvgReturn: buy.d3.avgReturn, buyD3NetAvgReturn: buy.d3.netAvgReturn, buyD5Count: buy.d5.count,
      sellCount: sell.total, sellD3Count: sell.d3.count, sellD3WinRate: sell.d3.winRate, sellD3AvgReturn: sell.d3.avgReturn };
  }).sort((a, b) => b.eventCount - a.eventCount || a.strategyId.localeCompare(b.strategyId));
  return { dedupedEventTotal: rows.length, excludedNonTradableCount, unattributedCount, byStrategy,
    dedupedBuyStats, dedupedSellStats, feeAssumption: { stockRoundTripPct: fees.stock, etfRoundTripPct: fees.etf,
      note: '按当前设置双边佣金、滑点和印花税估算，不含最低佣金小单冲击。修改费率会同步重算历史估算值。' } };
}

export function summarizeScorecard(store) {
  const rows = store.listEvaluatedSignals(500);
  const buys = rows.filter(r => r.action === 'buy' || r.action === 'strong_buy');
  const sells = rows.filter(r => r.action === 'sell' || r.action === 'strong_sell');

  const calcStats = (list, isBuy) => {
    const pick = key => list.map(r => r[key]).filter(v => v != null);
    const statFor = vals => {
      if (!vals.length) return { count: 0, winRate: null, avgReturn: null };
      const wins = vals.filter(v => (isBuy ? v > 0 : v < 0));
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      return {
        count: vals.length,
        winRate: +((wins.length / vals.length) * 100).toFixed(1),
        avgReturn: +avg.toFixed(2)
      };
    };
    return {
      total: list.length,
      d1: statFor(pick('evalRet1d')),
      d3: statFor(pick('evalRet3d')),
      d5: statFor(pick('evalRet5d'))
    };
  };

  // 按标的汇总 3 日（不足时取 1 日）胜率榜
  const perTargetMap = new Map();
  for (const r of rows) {
    const val = r.evalRet3d ?? r.evalRet1d;
    if (val == null) continue;
    const isBuy = r.action === 'buy' || r.action === 'strong_buy';
    const win = isBuy ? val > 0 : val < 0;
    const cur = perTargetMap.get(r.targetKey) || { targetKey: r.targetKey, targetName: r.targetName, count: 0, wins: 0, sumEdge: 0 };
    cur.count++;
    if (win) cur.wins++;
    cur.sumEdge += isBuy ? val : -val; // 正向有效幅度（买入涨多少 / 卖出躲过跌多少）
    perTargetMap.set(r.targetKey, cur);
  }
  const perTarget = [...perTargetMap.values()]
    .map(x => ({
      targetKey: x.targetKey,
      targetName: x.targetName,
      count: x.count,
      winRate: +((x.wins / x.count) * 100).toFixed(1),
      avgEdgePct: +(x.sumEdge / x.count).toFixed(2)
    }))
    .sort((a, b) => b.winRate - a.winRate || b.count - a.count)
    .slice(0, 12);

  return {
    evaluatedTotal: rows.length,
    ...summarizeAttribution(store),
    buyStats: calcStats(buys, true),
    sellStats: calcStats(sells, false),
    perTarget
  };
}

/**
 * 定位信号对应的基准交易日 T：
 * - 若信号本身携带真实行情日期 quoteDate，优先按 quoteDate 精确对齐；
 * - 若为工作日盘前（09:30 之前，读到的仍是上一交易日收盘价），严格取 < sigDate 的上一交易日作为 T 日，避免跳过当天将 T+2 错记成 T+1；
 * - 若为盘中/收盘或周末/节假日，取 <= sigDate 的最后一个交易日作为 T 日。
 */
export function findCompletedBaseTradingDayIndex(bars, capturedAtOrDate, quoteDate = '') {
  if (isBarDate(quoteDate)) return bars.findIndex(bar => bar.date === quoteDate);
  const raw = String(capturedAtOrDate || '');
  let sigDate = raw.slice(0, 10);
  let strictBefore = false;
  if (raw.length > 10) {
    const ts = Date.parse(raw);
    if (Number.isFinite(ts)) {
      const sh = getShanghaiTime(ts);
      sigDate = sh.dateStr;
      // 工作日 09:30 开盘前读到的是上一交易日行情，基准日必须严格早于今日
      if (sh.weekday >= 1 && sh.weekday <= 5 && sh.minutesOfDay < 570) {
        strictBefore = true;
      }
    }
  }
  let idx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (strictBefore ? bars[i].date < sigDate : bars[i].date <= sigDate) idx = i;
    else break;
  }
  return idx;
}
