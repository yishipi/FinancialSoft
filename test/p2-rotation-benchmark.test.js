import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, MARKET_VERIFICATION_REQUIRED } from '../src/input.js';
import { startApp } from '../src/main.js';
import { computePerformanceStats } from '../src/backtestMetrics.js';
import { prepareDailyReplay } from '../src/market/replay.js';
import { evaluateRotationCandidates, runRotationBacktest } from '../src/rotationBacktester.js';
import { builtInExchangeHolidays } from '../src/tradingClock.js';

const BUILTIN_HOLIDAYS = new Set(builtInExchangeHolidays());

function tradingDays(count, startIso = '2026-01-05') {
  const days = [];
  const cursor = new Date(`${startIso}T00:00:00Z`);
  while (days.length < count) {
    const dow = cursor.getUTCDay();
    const iso = cursor.toISOString().slice(0, 10);
    if (dow !== 0 && dow !== 6 && !BUILTIN_HOLIDAYS.has(iso)) days.push(iso);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

function bullShBars(dates) {
  let prev = 3200;
  return dates.map((date, i) => {
    const open = +(prev * 1.001).toFixed(3);
    const close = +(prev * 1.003).toFixed(3);
    // 严格单调增强的支撑/阻力比，保证全周期 RSRS > 0 且均线多头（稳定 bull_expand）
    const high = +(close * (1.006 + 0.00025 * i)).toFixed(3);
    const low = +(open * 0.995).toFixed(3);
    const bar = { date, open, high, low, close, volume: 30_000_000 + i * 150_000, referencePrevClose: prev };
    prev = close;
    return bar;
  });
}

function trendBars(dates, { start = 2, step = 0.006, vol = 2_000_000, mutate = null } = {}) {
  let prev = start;
  return dates.map((date, i) => {
    const baseClose = prev * (1 + step);
    const custom = mutate ? mutate(i, prev, date, baseClose) : undefined;
    if (custom === null) return null;
    const close = +(custom?.close ?? baseClose).toFixed(3);
    const open = +(custom?.open ?? prev * (1 + step * 0.3)).toFixed(3);
    const high = +(custom?.high ?? Math.max(open, close) * 1.008).toFixed(3);
    const low = +(custom?.low ?? Math.min(open, close) * 0.992).toFixed(3);
    const bar = {
      date, open, high, low, close,
      volume: custom?.volume ?? vol,
      referencePrevClose: +(custom?.referencePrevClose ?? prev).toFixed(3)
    };
    prev = close;
    return bar;
  }).filter(Boolean);
}

const MINI_POOL = [
  { code: '510300', label: '沪深300ETF', sector: '蓝筹', listedDate: '2012-05-28' },
  { code: '159915', label: '创业板ETF', sector: '成长', listedDate: '2011-12-09' },
  { code: '512480', label: '半导体ETF', sector: '芯片', listedDate: '2019-06-12' },
  { code: '510880', label: '红利ETF', sector: '红利', listedDate: '2007-01-18' }
];

test('M3-1: 已核验停牌复牌不截断连续窗口，未知缺柱与价格断层仍被拦截', () => {
  const dates = tradingDays(80, '2026-01-05');
  const shBars = trendBars(dates, { start: 3200, step: 0.002 });
  const suspDay = dates[68];
  const rawBars = trendBars(dates, {
    start: 2, step: 0.004,
    mutate: (i) => (i === 68 ? null : undefined) // 第 68 日停牌无柱
  });

  // 传入 verifiedSuspendedDates -> 第 69 日复牌沿用停牌前连续窗口（>= 68 根，而非被切成 1 根）
  const replayVerifiedSusp = prepareDailyReplay({
    rawBars, adjustedBars: rawBars, marketDailyBars: shBars, kind: 'etf',
    allowCorporateActions: true, verifiedSuspendedDates: [suspDay]
  });
  const resumeIdx = rawBars.findIndex(b => b.date === dates[69]);
  assert.ok(replayVerifiedSusp.windowAt(resumeIdx).length >= 68, '已核验停牌复牌应沿用停牌前连续段');

  // 未传入 verifiedSuspendedDates（未知缺柱）-> 复牌日被截断成 1 根新窗口
  const replayUnknownGap = prepareDailyReplay({
    rawBars, adjustedBars: rawBars, marketDailyBars: shBars, kind: 'etf',
    allowCorporateActions: true
  });
  assert.equal(replayUnknownGap.windowAt(resumeIdx).length, 1, '未知缺柱仍必须截断连续窗口');
});

test('M3-2: 断点前后截断不改变轮动的真实换仓、逐笔交易和净值', () => {
  const dates = tradingDays(170, '2026-01-05');
  const breakIdx = 100; // 第 101 根
  const breakDate = dates[breakIdx];
  const shBars = bullShBars(dates);

  const buildMap = sliceLen => {
    const subDates = dates.slice(0, sliceLen);
    const makeEntry = (step, { hasBreak = false, accelerates = false } = {}) => {
      const all = trendBars(subDates, { start: 2, step,
        mutate: (i, prev) => accelerates && i >= 72 ? { close: prev * 1.013 } : undefined });
      if (!hasBreak || sliceLen <= breakIdx) {
        return { ok: true, listedDate: '2015-01-01', verifiedSegments: [{ raw: all, adjusted: all }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] };
      }
      // 模拟采集层保留断点前/后两段已核验历史，并剔除断点当日 K 线、记录 unverifiedBoundaryDates
      const pre = all.slice(0, breakIdx);
      const post = all.slice(breakIdx + 1);
      return {
        ok: true,
        listedDate: '2015-01-01',
        verifiedSegments: [{ raw: pre, adjusted: pre }, { raw: post, adjusted: post }],
        unverifiedBoundaryDates: [breakDate],
        verifiedSuspendedDates: []
      };
    };
    return {
      '510300': makeEntry(0.0025, { accelerates: true }),
      '159915': makeEntry(0.0035),
      '512480': makeEntry(0.0018, { hasBreak: true }),
      '510880': makeEntry(0.0012)
    };
  };

  const run = size => runRotationBacktest({
    pool: MINI_POOL,
    etfHistoryMap: buildMap(size),
    marketDailyBars: shBars.slice(0, size),
    days: 105,
    startDateOverride: dates[65]
  });
  const full = run(170);
  assert.ok(full.rebalanceLogs.some(log => log.action === 'switch' && log.date < breakDate));
  assert.ok(full.equityCurve.some(point => point.holdingCode === '159915'));
  assert.ok(full.equityCurve.some(point => point.holdingCode === '510300' && point.date < breakDate));

  for (const size of [100, 150]) {
    const trunc = run(size);
    const cutoff = dates[size - 1];
    assert.ok(trunc.trades.length > 0, '前缀必须包含已成交的换仓卖单');
    assert.deepEqual(trunc.benchmarks.equalWeightIncludedCodes, full.benchmarks.equalWeightIncludedCodes);
    assert.deepEqual(trunc.rebalanceLogs, full.rebalanceLogs.filter(log => log.date <= cutoff));
    assert.deepEqual(trunc.trades, full.trades.filter(trade => trade.exitDate <= cutoff));
    assert.deepEqual(trunc.equityCurve, full.equityCurve.filter(point => point.date <= cutoff));
  }
});

test('M3-3: 持仓断层当日无柱立即停算于 t-1 + benchmark=null 返回 null 而非 -100%', () => {
  // 1) computePerformanceStats 对 null 基准显式返回 null
  const stats = computePerformanceStats([
    { date: '2026-03-02', equity: 100_000, benchmark: null },
    { date: '2026-03-03', equity: 102_000, benchmark: null },
    { date: '2026-03-04', equity: 105_000, benchmark: null }
  ], [], 100_000);
  assert.equal(stats.totalReturnPct, 5);
  assert.equal(stats.benchmarkReturnPct, null);
  assert.equal(stats.excessReturnPct, null);
  assert.equal(stats.isBenchmarkPct, null);
  assert.equal(stats.oosBenchmarkPct, null);

  // 2) 持仓 ETF 在第 80 日命中 unverifiedBoundaryDates（且当日已被采集层剔除无柱）-> 净值截止于 dates[79]
  const dates = tradingDays(100, '2026-01-05');
  const shBars = bullShBars(dates);
  const breakIdx = 80;
  const breakDate = dates[breakIdx];
  const leaderAll = trendBars(dates, { start: 2, step: 0.006 }); // 最强，必然被 Top 1 持有
  const otherAll = trendBars(dates, { start: 2, step: 0.0015 });
  const etfHistoryMap = {
    '510300': { ok: true, listedDate: '2012-05-28', verifiedSegments: [{ raw: otherAll, adjusted: otherAll }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
    '159915': {
      ok: true, listedDate: '2011-12-09',
      verifiedSegments: [
        { raw: leaderAll.slice(0, breakIdx), adjusted: leaderAll.slice(0, breakIdx) },
        { raw: leaderAll.slice(breakIdx + 1), adjusted: leaderAll.slice(breakIdx + 1) }
      ],
      unverifiedBoundaryDates: [breakDate], // 当日无柱！
      verifiedSuspendedDates: []
    },
    '512480': { ok: true, listedDate: '2019-06-12', verifiedSegments: [{ raw: otherAll, adjusted: otherAll }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
    '510880': { ok: true, listedDate: '2007-01-18', verifiedSegments: [{ raw: otherAll, adjusted: otherAll }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] }
  };
  const res = runRotationBacktest({
    pool: MINI_POOL,
    etfHistoryMap,
    marketDailyBars: shBars,
    days: 40,
    startDateOverride: dates[65]
  });
  assert.equal(res.terminatedReason, 'holding_basis_break');
  assert.equal(res.terminatedAt, breakDate);
  assert.equal(res.brokenCode, '159915');
  assert.equal(res.lastVerifiedDate, dates[breakIdx - 1]);
  assert.equal(res.period.endDate, dates[breakIdx - 1]);
  assert.equal(res.equityCurve.at(-1).date, dates[breakIdx - 1]);
});

test('M3-4: 覆盖先于走势 + 按 t 日截断合法排除硬证据（上市40日 vs 成熟ETF只返40根 vs 第50日未来缺柱不倒灌第40日）', () => {
  const dates = tradingDays(120, '2026-01-05');
  const shBars = bullShBars(dates);
  const strongAll = trendBars(dates, { start: 2, step: 0.005 });
  const weakAll = trendBars(dates, { start: 2, step: -0.004 });

  // 1) 4 只中 3 只采集失败，剩余 1 只通过走势过滤 -> 短路 pool_data_unavailable（不买残缺 1 只）
  const partialPass = runRotationBacktest({
    pool: MINI_POOL,
    etfHistoryMap: {
      '510300': { ok: true, listedDate: '2012-05-28', verifiedSegments: [{ raw: strongAll, adjusted: strongAll }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
      '159915': { ok: false, listedDate: '2011-12-09' },
      '512480': { ok: false, listedDate: '2019-06-12' },
      '510880': { ok: false, listedDate: '2007-01-18' }
    },
    marketDailyBars: shBars,
    days: 30,
    startDateOverride: dates[70]
  });
  assert.equal(partialPass.metrics.switchCount, 0, '部分采集失败时绝不能拿残缺池买入 Top 1');
  assert.ok(partialPass.coverage.selectionPausedDays > 0);

  // 2) 实际上市 40 日的新 ETF（第 50 日再加一个未来缺柱）vs 成熟 ETF 只返 40 根
  // 设第 80 日为评估日 t，新 ETF 上市于 dates[41]（截至 dates[80] 刚好 40 个交易日，全部完整），但在 dates[90]（第 50 日）缺柱！
  const evalDate = dates[80];
  const newListDate = dates[41];
  const newEtfBarsFull = trendBars(dates.slice(41), {
    start: 1, step: 0.003,
    mutate: (i) => (i === 49 ? null : undefined) // 上市第 50 日（dates[90]）缺柱
  });
  const newEtfBarsTrunc = newEtfBarsFull.filter(b => b.date <= dates[85]); // 截断在第 45 日（不含未来缺柱）

  const runWithNewEtf = (newBars, listedDateOverride, sliceLen, { startDate = evalDate, suspended = [] } = {}) => {
    const subSh = shBars.slice(0, sliceLen);
    const subStrong = strongAll.slice(0, sliceLen);
    const customPool = [
      { code: '510300', label: '沪深300ETF', sector: '蓝筹', listedDate: '2012-05-28' },
      { code: '159915', label: '创业板ETF', sector: '成长', listedDate: '2011-12-09' },
      { code: '588999', label: '新上市ETF', sector: '新发', listedDate: listedDateOverride }
    ];
    const res = runRotationBacktest({
      pool: customPool,
      etfHistoryMap: {
        '510300': { ok: true, listedDate: '2012-05-28', verifiedSegments: [{ raw: subStrong, adjusted: subStrong }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
        '159915': { ok: true, listedDate: '2011-12-09', verifiedSegments: [{ raw: subStrong, adjusted: subStrong }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
        '588999': { ok: true, listedDate: listedDateOverride, verifiedSegments: [{ raw: newBars, adjusted: newBars }], unverifiedBoundaryDates: [], verifiedSuspendedDates: suspended }
      },
      marketDailyBars: subSh,
      days: 30,
      startDateOverride: startDate
    });
    return res;
  };

  // (a) 实际上市 40 日：完整窗口 vs 截断窗口在第 40 日（evalDate）均合法排除新 ETF 并正常买入 Top 1！
  const resNewFull = runWithNewEtf(newEtfBarsFull, newListDate, 120);
  const resNewTrunc = runWithNewEtf(newEtfBarsTrunc, newListDate, 86);
  const day40LogFull = resNewFull.rebalanceLogs.find(l => l.date === evalDate);
  const day40LogTrunc = resNewTrunc.rebalanceLogs.find(l => l.date === evalDate);
  assert.equal(day40LogFull.action, 'buy', '实际上市 40 日应合法排除，其余标的正常选优买入');
  assert.deepEqual(day40LogFull, day40LogTrunc, '第 50 日未来缺柱绝不倒灌改变第 40 日的预热分类与委托');

  // (b) 成熟 ETF（上市于 2015-01-01）但只返回同样 40 根日 K -> data_unavailable -> 暂停选优！
  const resMatureTruncated = runWithNewEtf(newEtfBarsTrunc, '2015-01-01', 86);
  const day40LogMature = resMatureTruncated.rebalanceLogs.find(l => l.date === evalDate);
  assert.equal(day40LogMature.action, 'paused_coverage', '成熟 ETF 仅返 40 根必须判为 data_unavailable 并暂停选优');
  assert.ok(day40LogMature.dataUnavailableCodes.includes('588999'));

  const lateEval = dates[101];
  const newBarsWithSuspension = trendBars(dates.slice(41, 120), { start: 1, step: 0.002,
    mutate: (_, __, date) => date === dates[90] || date === dates[91] ? null : undefined });
  const validSuspension = runWithNewEtf(newBarsWithSuspension, newListDate, 120, { startDate: lateEval, suspended: [dates[90], dates[91]] });
  const unknownGap = runWithNewEtf(newBarsWithSuspension, newListDate, 120, { startDate: lateEval, suspended: [dates[90]] });
  assert.equal(validSuspension.rebalanceLogs.find(log => log.date === lateEval).action, 'buy');
  assert.equal(unknownGap.rebalanceLogs.find(log => log.date === lateEval).action, 'paused_coverage');

  // 3) 覆盖完整但全部走势不合格 -> all_filtered_out -> 清仓转现金
  const resWeakAll = runRotationBacktest({
    pool: MINI_POOL,
    etfHistoryMap: Object.fromEntries(MINI_POOL.map(m => [m.code, {
      ok: true, listedDate: m.listedDate, verifiedSegments: [{ raw: weakAll, adjusted: weakAll }], unverifiedBoundaryDates: [], verifiedSuspendedDates: []
    }])),
    marketDailyBars: shBars,
    days: 20,
    startDateOverride: dates[80]
  });
  assert.ok(resWeakAll.rebalanceLogs.some(l => l.action === 'cash_weak_pool'));
});

test('轮动缺量暂停，大盘转空时持仓停牌也保留清仓意图', () => {
  const dates = tradingDays(90);
  const shBars = bullShBars(dates);
  const dip = 68;
  const prior = shBars[dip - 1].close;
  Object.assign(shBars[dip], { open: prior, high: prior * 1.002, low: prior * 0.974, close: prior * 0.975, volume: 95_000_000 });
  const pool = MINI_POOL.slice(0, 2);
  const slow = trendBars(dates, { step: 0.002 });
  const leader = trendBars(dates);
  const missingVolume = leader.with(65, { ...leader[65], volume: null });
  const replay = (bars, verifiedSuspendedDates = []) => runRotationBacktest({
    pool, marketDailyBars: shBars, startDateOverride: dates[65],
    etfHistoryMap: {
      '510300': { rawBars: slow },
      '159915': { rawBars: bars, verifiedSuspendedDates }
    }
  });
  const unavailable = replay(missingVolume);
  assert.equal(unavailable.rebalanceLogs.find(log => log.date === dates[65]).action, 'paused_coverage');
  const suspended = replay(trendBars(dates.filter(date => date !== dates[dip])), [dates[dip]]);
  assert.equal(suspended.rebalanceLogs.find(log => log.date === dates[dip]).action, 'market_bear_exit');
  assert.ok(suspended.trades.some(trade => trade.code === '159915' && trade.exitDate === dates[dip + 1]), JSON.stringify(suspended.rebalanceLogs));
  assert.equal(suspended.coverage.staleValuationDays, 1);
});

test('M3-5: 调仓日候选池缺数时，已核验持仓跌破建仓成本 -7% 仍优先生成次日清仓卖单', () => {
  const dates = tradingDays(100, '2026-01-05');
  const shBars = bullShBars(dates);
  const startIdx = 65; // dayOffset 0（调仓日）买入 159915（次日 dayOffset 1 开盘成交）
  // dayOffset 5（dates[70]，下一个调仓日）：
  // 1) 159915 行情已核验，但暴跌 -9% 击穿建仓成本 -7%；
  // 2) 同时 512480 在 dates[70] 缺柱导致候选池覆盖不足！
  const leaderBars = trendBars(dates, {
    start: 2, step: 0.006,
    mutate: (i, prev) => {
      if (i === startIdx + 5) return { open: prev * 0.96, high: prev * 0.965, low: prev * 0.89, close: prev * 0.90, volume: 3_000_000 };
      return undefined;
    }
  });
  const otherBars = trendBars(dates, { start: 2, step: 0.002 });
  const missingOnRebal = trendBars(dates, {
    start: 2, step: 0.001,
    mutate: i => (i === startIdx + 5 ? null : undefined) // 调仓日缺柱导致覆盖不足
  });

  const res = runRotationBacktest({
    pool: MINI_POOL,
    etfHistoryMap: {
      '510300': { ok: true, listedDate: '2012-05-28', verifiedSegments: [{ raw: otherBars, adjusted: otherBars }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
      '159915': { ok: true, listedDate: '2011-12-09', verifiedSegments: [{ raw: leaderBars, adjusted: leaderBars }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
      '512480': { ok: true, listedDate: '2019-06-12', verifiedSegments: [{ raw: missingOnRebal, adjusted: missingOnRebal }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] },
      '510880': { ok: true, listedDate: '2007-01-18', verifiedSegments: [{ raw: otherBars, adjusted: otherBars }], unverifiedBoundaryDates: [], verifiedSuspendedDates: [] }
    },
    marketDailyBars: shBars,
    days: 25,
    startDateOverride: dates[startIdx]
  });

  const riskLog = res.rebalanceLogs.find(l => l.date === dates[startIdx + 5]);
  assert.ok(riskLog, '调仓日 dates[startIdx+5] 必须触发持仓风控日志');
  assert.equal(riskLog.action, 'risk_stop', '调仓日即便候选池缺数，-7% 成本止损仍须优先执行');
  const lastDay = dates[startIdx + 5];
  const history = Object.fromEntries(MINI_POOL.map(meta => {
    const bars = meta.code === '159915' ? leaderBars : meta.code === '512480' ? missingOnRebal : otherBars;
    const prefix = bars.filter(bar => bar.date <= lastDay);
    return [meta.code, { rawBars: prefix, adjustedBars: prefix }];
  }));
  const stoppedAtRisk = runRotationBacktest({
    pool: MINI_POOL, etfHistoryMap: history, marketDailyBars: shBars.slice(0, startIdx + 6),
    days: 25, startDateOverride: dates[startIdx]
  });
  assert.equal(stoppedAtRisk.currentSuggestion.status, 'risk_exit');
  assert.match(stoppedAtRisk.currentSuggestion.reason, /-7%/);
  const exitTrade = res.trades.find(tr => tr.code === '159915' && tr.exitDate === dates[startIdx + 6]);
  assert.ok(exitTrade, '应在下一交易日 dates[startIdx+6] 开盘成交清仓');
});

test('上证中间缺柱不挤掉交易日，ETF 当天止损仍在下一交易日执行', () => {
  const dates = tradingDays(100);
  const startIdx = 65;
  const stopIdx = startIdx + 3;
  const market = bullShBars(dates);
  const holdingBars = trendBars(dates, { step: 0.006, mutate: (index, prior) =>
    index === stopIdx ? { close: prior * 0.91 } : undefined });
  const pool = [MINI_POOL[0]];
  const history = { '510300': { rawBars: holdingBars } };
  const run = marketDailyBars => runRotationBacktest({ pool, etfHistoryMap: history, marketDailyBars,
    days: 25, startDateOverride: dates[startIdx] });
  const complete = run(market);
  const missing = run(market.filter(bar => bar.date !== dates[stopIdx]));
  assert.equal(missing.period.tradingDays, complete.period.tradingDays);
  assert.ok(missing.coverage.marketGateUnavailableDays > 0);
  assert.ok(missing.equityCurve.some(point => point.date === dates[stopIdx]));
  for (const result of [complete, missing]) {
    assert.equal(result.rebalanceLogs.find(log => log.action === 'risk_stop' && log.date === dates[stopIdx])?.date, dates[stopIdx]);
    assert.ok(result.trades.some(trade => trade.exitDate === dates[stopIdx + 1] && trade.reason.includes('-7%')));
  }
});

test('轮动接口限制采集并发，透传验证要求并拦截跨过收盘定稿的结果', async () => {
  const dates = tradingDays(110);
  const root = await mkdtemp(join(tmpdir(), 'finsoft-rotation-api-'));
  const sh = bullShBars(dates);
  const etf = trendBars(dates);
  const close = Date.parse(dates.at(-1) + 'T15:05:00+08:00');
  let now = close - 1;
  let verification = true;
  let active = 0;
  let peak = 0;
  let pulls = 0;
  const app = await startApp({
    root, autoSchedule: false, port: 0,
    collectorFactory: () => ({
      now: () => now,
      collectBenchmarkHistory: async () => ({ raw: sh }),
      collectSegmentedBacktestHistory: async () => {
        active++;
        peak = Math.max(peak, active);
        pulls++;
        try {
          await new Promise(resolve => setImmediate(resolve));
          if (verification) throw new AppError('需要行情验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
          now = close + 1;
          return { ok: true, verifiedSegments: [{ raw: etf, adjusted: etf }] };
        } finally {
          active--;
        }
      }
    })
  });
  try {
    const url = new URL(app.launchUrl);
    const token = new URLSearchParams(url.hash.slice(1)).get('session');
    const session = await fetch(url.origin + '/api/session', {
      method: 'POST', headers: { Origin: url.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    }).then(response => response.json());
    const request = () => fetch(url.origin + '/api/rotation/backtest', {
      method: 'POST', headers: { Origin: url.origin, Authorization: 'Bearer ' + session.session, 'Content-Type': 'application/json' },
      body: JSON.stringify({ days: 90 })
    });
    const blocked = await request();
    assert.equal((await blocked.json()).code, MARKET_VERIFICATION_REQUIRED);
    assert.equal(pulls, 3);
    verification = false;
    pulls = 0;
    const stale = await request();
    assert.equal(stale.status, 502);
    assert.equal((await stale.json()).code, 'data_unavailable');
    assert.equal(pulls, 18);
    assert.equal(peak, 3);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
