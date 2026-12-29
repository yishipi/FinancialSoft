import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeTarget } from '../src/analyzer.js';
import { compareAllStrategies, ORIGINAL_BACKTEST_IDS, runBacktest } from '../src/backtester.js';
import { marketHistoryVersion } from '../src/market/history.js';
import { autoStyleBenchmarkCode, resolveStyleBenchmarkSpec, styleHistoryVersionKey } from '../src/market/styleBenchmark.js';
import { evaluateChandelierExit, evaluateLiveChandelierState } from '../src/positionRisk.js';
import { FinancialStore } from '../src/store.js';
import { calcRealizedVol20, calcStyleMarketGate } from '../src/strategyFactors.js';
import { builtInExchangeHolidays } from '../src/tradingClock.js';
import { breakevenExitPrice, resolveTradingCosts, stampDutyRateFor, tradeFee } from '../src/tradingCosts.js';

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

function makeBars(dates, fn) {
  let prev = 10;
  return dates.map((date, i) => {
    const spec = fn(i, prev, date);
    const close = +spec.close.toFixed(3);
    const open = +(spec.open ?? prev).toFixed(3);
    const high = +(spec.high ?? Math.max(open, close) * 1.015).toFixed(3);
    const low = +(spec.low ?? Math.min(open, close) * 0.985).toFixed(3);
    const bar = { date, open, close, high, low, volume: spec.volume ?? 1_000_000, referencePrevClose: prev };
    prev = close;
    return bar;
  });
}

test('M1-1: 费用三级优先级（含显式 0 免五）与 10.11 / 10.02 精准保本算例', () => {
  const settings = { tradingCosts: { commissionRate: 0.00015, minCommission: 1, slippageRate: 0.002 } };
  // 1) 三级优先级：显式 0 覆盖 config.json；未传继承 config.json；空 settings 回退出厂值
  const explicitZero = resolveTradingCosts({ commissionRate: 0, minCommission: 0, slippageRate: 0 }, settings);
  assert.deepEqual(explicitZero, { commissionRate: 0, minCommission: 0, slippageRate: 0 });
  const inherited = resolveTradingCosts({}, settings);
  assert.deepEqual(inherited, { commissionRate: 0.00015, minCommission: 1, slippageRate: 0.002 });
  const factory = resolveTradingCosts({}, {});
  assert.deepEqual(factory, { commissionRate: 0.00025, minCommission: 5, slippageRate: 0.001 });

  // 2) 精准保本算例：10 元买 100 股，佣金万 2.5，股票印花税万 5
  const buyGross = 10 * 100;
  const stamp = stampDutyRateFor('stock');
  const eMin5 = buyGross + tradeFee(buyGross, 0.00025, 0, 5); // 1005
  const pBe5 = breakevenExitPrice({ entryTotalCost: eMin5, shares: 100, commissionRate: 0.00025, stampDutyRate: stamp, minCommission: 5 });
  assert.equal(pBe5, 10.11);
  // 验证按 10.11 卖出净盈亏 >= 0，按 10.10 卖出净盈亏 < 0
  assert.ok(100 * 10.11 - tradeFee(100 * 10.11, 0.00025, stamp, 5) - eMin5 >= 0);
  assert.ok(100 * 10.10 - tradeFee(100 * 10.10, 0.00025, stamp, 5) - eMin5 < 0);

  // 免五（最低佣金 0 元）-> 10.02 元（10.01 仍差 0.00075 元）
  const eMin0 = buyGross + tradeFee(buyGross, 0.00025, 0, 0); // 1000.25
  const pBe0 = breakevenExitPrice({ entryTotalCost: eMin0, shares: 100, commissionRate: 0.00025, stampDutyRate: stamp, minCommission: 0 });
  assert.equal(pBe0, 10.02);
  assert.ok(100 * 10.02 - tradeFee(100 * 10.02, 0.00025, stamp, 0) - eMin0 >= 0);
  assert.ok(100 * 10.01 - tradeFee(100 * 10.01, 0.00025, stamp, 0) - eMin0 < 0);
});

test('M1-2: 另两套策略同费用口径逐位一致 & 风格基准不影响另两套策略、仅作用于第 9 套', () => {
  const dates = tradingDays(160);
  const stockBars = makeBars(dates, i => ({
    close: 12 + Math.sin(i / 8) * 1.6 + i * 0.035,
    volume: 1_200_000 + (i % 7 === 0 ? 900_000 : 0)
  }));
  const shBars = makeBars(dates, i => ({ close: 3200 + i * 2.5 + Math.sin(i / 10) * 20, volume: 30_000_000 }));
  const cybBars = makeBars(dates, i => ({ close: 2100 + i * 4.2 + Math.cos(i / 6) * 35, volume: 18_000_000 }));
  const sym = { code: '300750', market: 'SZ', secid: '0.300750', tencentCode: 'sz300750', kind: 'stock' };

  const withoutStyle = compareAllStrategies({
    bars: stockBars,
    rawBars: stockBars,
    historyEvidence: { marketDailyBars: shBars },
    symbol: sym,
    name: '宁德测试'
  });
  const withStyle = compareAllStrategies({
    bars: stockBars,
    rawBars: stockBars,
    historyEvidence: { marketDailyBars: shBars, styleMarketDailyBars: cybBars },
    symbol: sym,
    name: '宁德测试'
  });

  // 另两套策略在有无风格基准下逐位一致，内部相对顺序完全一致
  const origA = withoutStyle.results.filter(r => ORIGINAL_BACKTEST_IDS.has(r.strategyId));
  const origB = withStyle.results.filter(r => ORIGINAL_BACKTEST_IDS.has(r.strategyId));
  assert.equal(origA.length, ORIGINAL_BACKTEST_IDS.size);
  assert.deepEqual(origA.map(r => r.strategyId), origB.map(r => r.strategyId));
  for (let i = 0; i < origA.length; i++) {
    assert.equal(origA[i].totalReturnPct, origB[i].totalReturnPct);
    assert.equal(origA[i].sharpe, origB[i].sharpe);
    assert.equal(origA[i].tradeCount, origB[i].tradeCount);
    assert.equal(origA[i].totalFees, origB[i].totalFees);
  }

  // 无风格基准时仅第 9 套不可比较，有风格基准时第 9 套正常参评
  const atrNoStyle = withoutStyle.results.find(r => r.strategyId === 'atr_vol_trend');
  const atrWithStyle = withStyle.results.find(r => r.strategyId === 'atr_vol_trend');
  assert.ok(atrNoStyle.comparisonUnavailableReason.includes('风格基准'));
  assert.equal(atrWithStyle.comparisonUnavailableReason, '');

  // 修改最低佣金（免五）后小资金交易成本合理变化
  const min5 = runBacktest({ bars: stockBars, rawBars: stockBars, historyEvidence: { marketDailyBars: shBars, styleMarketDailyBars: cybBars }, symbol: sym, strategyId: 'asymmetric_reentry', initialCapital: 15_000, minCommission: 5 });
  const min0 = runBacktest({ bars: stockBars, rawBars: stockBars, historyEvidence: { marketDailyBars: shBars, styleMarketDailyBars: cybBars }, symbol: sym, strategyId: 'asymmetric_reentry', initialCapital: 15_000, minCommission: 0 });
  assert.ok(min5.tradeCount > 0, '免五回归须实际发生平仓');
  assert.ok(min0.totalFees < min5.totalFees, '免五应降低小资金累计费用');
});

test('量价均值回归使用历史共有日期，ATR 吊灯仍拒绝风格窗口缺柱', () => {
  const dates = tradingDays(135);
  const bars = (base, rate, isTarget) => dates.map((date, i) => {
    const close = +(base * Math.pow(1 + rate, i)).toFixed(3);
    return { date, close, open: close * 0.995, high: close * 1.002, low: close * 0.988,
      volume: isTarget && i % 6 === 0 ? 1_800_000 : 1_000_000 };
  });
  const target = bars(10, 0.006, true);
  for (let i = 77; i <= 84; i++) {
    const close = +(target[76].close - (i - 76) * 0.15).toFixed(3);
    target[i] = { ...target[i], open: close - 0.01, close, high: close + 0.02, low: close - 0.04, volume: 650_000 };
  }
  const market = bars(3200, 0.002, false).filter((_, i) => i !== 59);
  const symbol = { code: '600000', market: 'SH', secid: '1.600000', kind: 'stock' };
  const report = compareAllStrategies({ bars: target, rawBars: target, symbol,
    historyEvidence: { marketDailyBars: market, styleMarketDailyBars: market } });
  const trend = report.results.find(result => result.strategyId === 'vp_mean_reversion');
  assert.ok(trend.tradeCount > 0, '量价策略须在有历史基准缺行的窗口内完成真实成交');
  assert.equal(trend.comparisonUnavailableReason, '');
  assert.match(report.results.find(result => result.strategyId === 'atr_vol_trend').comparisonUnavailableReason, /风格基准/);
});

test('第 9 套日线回测只根据有成交的收盘价生成吊灯卖单', () => {
  const dates = tradingDays(140);
  const stock = makeBars(dates, i => {
    const close = 10 * 1.01 ** i;
    return { close, open: close * 0.992, high: close * 1.001, low: close * 0.991,
      volume: i % 6 === 0 ? 2_300_000 : 1_000_000 };
  });
  const market = makeBars(dates, i => {
    const close = 3000 * 1.003 ** i;
    return { close, open: close * 0.997, high: close * 1.001, low: close * 0.996,
      volume: i % 6 === 0 ? 1_500_000 : 1_000_000 };
  });
  const run = bars => runBacktest({ bars, rawBars: bars, strategyId: 'atr_vol_trend', includeChart: true,
    symbol: { kind: 'stock', market: 'SH', code: '600000' },
    historyEvidence: { marketDailyBars: market, styleMarketDailyBars: market } });
  const baseline = run(stock);
  const entry = baseline.markers.find(marker => marker.type === 'buy');
  assert.ok(entry, '必须先建立实际持仓');
  const dropAt = dates.indexOf(entry.time) + 2;
  const price = +(stock[dropAt - 1].close * 0.925).toFixed(2);
  assert.ok(price < baseline.stopTrack.find(point => point.time === dates[dropAt - 1]).rawValue);
  const withDrop = volume => stock.map((bar, i) => {
    if (i === dropAt) return { ...bar, open: price, high: price, low: price, close: price, volume };
    if (i === dropAt + 1) return { ...bar, referencePrevClose: price };
    return bar;
  });
  const quiet = run(withDrop(0));
  assert.equal(quiet.markers[0].time, entry.time);
  assert.equal(quiet.tradeCount, 0);
  assert.ok(!quiet.stopTrack.some(point => point.time === dates[dropAt]));
  const traded = run(withDrop(1_000_000));
  assert.equal(traded.markers.find(marker => marker.type === 'stop')?.time, dates[dropAt + 1]);
});

test('第 9 套除息只换算已锚定的初始保护线，ATR 证据不足时不建仓', () => {
  const dates = tradingDays(35);
  const anchor = makeBars(dates.slice(0, 21), () => ({ open: 10, close: 10, low: 9.7, high: 10.3 }));
  const prices = [10, 10, 10, 8.05, 7.95, 8.05, 8.05];
  const series = makeBars(dates.slice(21, 28), (i, prev) => ({ open: i === 3 ? 9 : i > 3 ? 8.05 : 10,
    close: prices[i], high: i === 3 ? 9 : Math.max(i > 3 ? 8.05 : 10, prices[i]), low: Math.min(i > 3 ? 8.05 : 10, prices[i]) }));
  series[3].referencePrevClose = 9;
  const run = subBars => runBacktest({ symbol: { kind: 'stock', market: 'SH', code: '600000' },
    strategyId: 'atr_vol_trend', slippageRate: 0, includeChart: true, preparedMarket: {
      series, warmup: 1, benchmark: prices.map(() => 1),
      factors: series.map(() => ({ subBars, subCloses: subBars.map(bar => bar.close), ma20: 9.9, ma20Prev: 9.9,
        styleGate: { available: true, state: 'range_shrink', rs20: 0, rsRising: true, positionScale: 0.6 },
        styleVp: { volReady: true, vwap20: 9.9, volRatio20: 0.8, clv: 0.8 } })),
      corporateActions: new Map([[series[3].date, { dividend: 1, splitRatio: 1, exRightPrevClose: 9 }]])
    } });
  const replay = run(anchor);
  assert.equal(replay.markers[0].time, series[2].date);
  assert.equal(replay.stopTrack.find(point => point.time === series[2].date)?.rawValue, 9);
  assert.equal(replay.stopTrack.find(point => point.time === series[3].date)?.rawValue, 8);
  assert.equal(replay.markers.find(marker => marker.type === 'stop')?.time, series[5].date);
  const insufficient = anchor.map((bar, i) => i < 7 ? { ...bar, high: 10, low: 10, volume: 0 } : bar);
  assert.equal(run(insufficient).markers.length, 0);
});

test('M1-3: 风格基准映射、版本防碰撞与沪指系统性放量暴跌兜底熔断', () => {
  assert.equal(autoStyleBenchmarkCode({ code: '600519', kind: 'stock' }), 'sh000300');
  assert.equal(autoStyleBenchmarkCode({ code: '300750', kind: 'stock' }), 'sz399006');
  assert.equal(autoStyleBenchmarkCode({ code: '688981', kind: 'stock' }), 'sh000688');
  assert.equal(autoStyleBenchmarkCode({ code: '002415', kind: 'stock' }), 'sh000852');
  assert.equal(autoStyleBenchmarkCode({ code: '510300', kind: 'etf' }), 'sh000300');
  assert.equal(autoStyleBenchmarkCode({ code: '512480', kind: 'etf' }), 'sh000688');
  assert.equal(autoStyleBenchmarkCode({ code: '689009', kind: 'stock' }), 'sh000688');
  assert.equal(autoStyleBenchmarkCode({ code: '830799', kind: 'stock' }), 'sh000852');
  assert.equal(autoStyleBenchmarkCode({ code: '518880', kind: 'etf' }), 'sh000001');
  assert.equal(resolveStyleBenchmarkSpec({ code: '688981', kind: 'stock' }, 'auto').fallbackSpec.tencentCode, 'sh000852');

  // sh000688 与 sh000852 同修订号、同首末日期下版本串绝不碰撞
  const sameSnap = finalizedTestHistory({ valid: true, kind: 'index', priceRevision: 1, raw: [{ date: '2026-01-05' }, { date: '2026-06-30' }] });
  const rawVer = marketHistoryVersion(sameSnap);
  const v688 = styleHistoryVersionKey('base-v1', { benchmarkConfig: 'auto', effectiveStyleBenchmarkCode: 'sh000688', styleBenchmarkVersion: rawVer });
  const v852 = styleHistoryVersionKey('base-v1', { benchmarkConfig: 'auto', effectiveStyleBenchmarkCode: 'sh000852', styleBenchmarkVersion: rawVer });
  assert.notEqual(v688, v852);

  // 风格基准强势上涨，但上证 sh000001 当日放量暴跌 -2.6% + 量比 >= 1.3 + CLV <= 0.35 -> 强制熔断为 bear_weak
  const dates = tradingDays(65);
  const target = makeBars(dates, i => ({ close: 10 + i * 0.08, volume: 1_000_000 }));
  const styleStrong = makeBars(dates, i => ({ close: 2000 + i * 5, volume: 20_000_000 }));
  const shCrash = makeBars(dates, (i, prev) => {
    if (i === dates.length - 1) {
      return { open: prev, high: prev * 1.002, low: prev * 0.972, close: prev * 0.974, volume: 50_000_000 };
    }
    return { close: 3200 + i * 2, volume: 25_000_000 };
  });
  assert.equal(calcStyleMarketGate(styleStrong, [], target).available, false);
  assert.equal(calcStyleMarketGate(styleStrong, shCrash.slice(0, -1), target).positionScale, 0);
  const gate = calcStyleMarketGate(styleStrong, shCrash, target);
  assert.equal(gate.available, true);
  assert.equal(gate.state, 'bear_weak');
  assert.equal(gate.positionScale, 0);
  assert.equal(gate.shSystemicCrash, true);

  // 20 日年化波动率计算校验
  assert.ok(calcRealizedVol20(target) > 0);
});

test('M1-4: 吊灯公式冷却判定 + 逐日峰值重建(连续vs补算) + 连续日不跳缺柱 + 修订重算 + 三类跨变更 needs_review', () => {
  // 1) 5日冷却判定：即使已到 chandelier 阶段，若当日收盘跌穿 initStopPrice 仍应 isStopLoss = true
  const chHighBreak = evaluateChandelierExit({
    entryCostPerShare: 10, entryTotalCost: 1005, shares: 100, atrAtEntry: 0.5, currentAtr: 0.5,
    peakHighSinceEntry: 12, prevStopPrice: 10.9, prevStage: 'chandelier',
    commissionRate: 0.00025, stampDutyRate: 0.0005, minCommission: 5, close: 10.8
  });
  assert.equal(chHighBreak.triggered, true);
  assert.equal(chHighBreak.isStopLoss, false, '在 initStopPrice(9.0) 上方触发吊灯不进冷却');

  const chGapCrash = evaluateChandelierExit({
    entryCostPerShare: 10, entryTotalCost: 1005, shares: 100, atrAtEntry: 0.5, currentAtr: 0.5,
    peakHighSinceEntry: 12, prevStopPrice: 10.9, prevStage: 'chandelier',
    commissionRate: 0.00025, stampDutyRate: 0.0005, minCommission: 5, close: 8.9
  });
  assert.equal(chGapCrash.triggered, true);
  assert.equal(chGapCrash.isStopLoss, true, '跌穿 initStopPrice(9.0) 即使处于 chandelier 阶段也进入冷却');

  // 构造 30 个交易日的已核验日 K
  const dates = tradingDays(30, '2026-03-02');
  const bars = makeBars(dates, i => {
    if (i < 20) return { open: 10, high: 10.3, low: 9.7, close: 10, volume: 1_000_000 };
    if (i === 20) return { open: 10, high: 14.0, low: 9.9, close: 11.1, volume: 1_000_000 }; // 建仓当日收盘参与峰值，早盘日高不参与
    if (i === 21) return { open: 10.2, high: 11.2, low: 10.1, close: 11.1, volume: 1_000_000 }; // 建仓次日
    if (i === 22) return { open: 11.2, high: 12.2, low: 11.1, close: 12.0, volume: 1_000_000 }; // 吊灯抬升
    if (i === 23) return { open: 12.0, high: 12.6, low: 11.8, close: 12.1, volume: 1_000_000 }; // 更高点
    return { open: 12.0, high: 12.3, low: 11.9, close: 12.0, volume: 1_000_000 };
  });
  const entryDay = dates[20];
  const anchorPrevDay = dates[19];
  const entryTs = `${entryDay}T10:00:00+08:00`; // 上午 10:00 建仓 -> 锚定前一日 dates[19] 的 ATR

  // 2) 连续每日运行 vs 停机多日补算（即使账本 peakPrice 已记录未来高点 12.6），逐日保护线 100% 一致且排除建仓当日买入前高点 14.0
  let stepItem = {
    positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 1000,
    positionOpenedAt: entryTs, positionBasisAt: null, entryDayPeak: 11.1,
    peakPrice: 11.1, peakNeedsReview: 0
  };
  const dailyStops = [];
  for (let idx = 20; idx <= 24; idx++) {
    const res = evaluateLiveChandelierState({
      item: stepItem,
      verifiedBars: bars.slice(0, idx + 1),
      calendarDates: dates.slice(0, idx + 1),
      holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
      currentHistoryRevision: 'sandbox:1',
      nowMs: Date.parse(`${dates[idx]}T15:10:00+08:00`)
    });
    assert.equal(res.status, 'active');
    dailyStops.push({ date: dates[idx], stop: res.stopEffectivePrice, stage: res.stopStage });
    stepItem = { ...stepItem, ...res.persist };
  }
  // 建仓当日高点 14.0 未被纳入峰值，否则建仓当日就已经激活吊灯线 > 12！
  assert.equal(dailyStops[0].stage, 'breakeven');

  // 停机直到第 24 日才一次性补算，且账本 peakPrice 已经包含了未来高点 12.6
  const catchupRes = evaluateLiveChandelierState({
    item: {
      positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 1000,
      positionOpenedAt: entryTs, positionBasisAt: null, entryDayPeak: null,
      peakPrice: 12.6, peakNeedsReview: 0
    },
    verifiedBars: bars.slice(0, 25),
    calendarDates: dates.slice(0, 25),
    holidays: [],
    tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
    currentHistoryRevision: 'sandbox:1',
    nowMs: Date.parse(`${dates[24]}T15:10:00+08:00`)
  });
  assert.equal(catchupRes.status, 'active');
  assert.equal(catchupRes.dailyTrace[0].peakHigh, 11.1);
  assert.deepEqual(
    catchupRes.dailyTrace.map(t => ({ date: t.date, stop: t.effectiveStopPrice, stage: t.stage })),
    dailyStops
  );
  // 锚点精确性：若缺少 dates[19] -> pending_init
  const missingAnchor = evaluateLiveChandelierState({
    item: { positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 1000, positionOpenedAt: entryTs, peakNeedsReview: 0 },
    verifiedBars: bars.slice(20, 25),
    calendarDates: dates.slice(20, 25),
    holidays: [],
    tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
    currentHistoryRevision: 'sandbox:1',
    nowMs: Date.parse(`${dates[24]}T15:10:00+08:00`)
  });
  assert.equal(missingAnchor.status, 'pending_init');
  assert.ok(missingAnchor.reason.includes(anchorPrevDay));

  // 3) 连续交易日不跨缺柱日跳跃推进：周一已处理(dates[21])，周二缺柱(dates[22])，周三有定稿(dates[23])
  const afterMon = evaluateLiveChandelierState({
    item: { positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 1000, positionOpenedAt: entryTs, entryDayPeak: 10.2, peakNeedsReview: 0 },
    verifiedBars: bars.slice(0, 22),
    calendarDates: dates.slice(0, 22),
    holidays: [],
    tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
    currentHistoryRevision: 'sandbox:1',
    nowMs: Date.parse(`${dates[21]}T15:10:00+08:00`)
  });
  const monPersisted = {
    positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 1000,
    positionOpenedAt: entryTs, entryDayPeak: 10.2, peakNeedsReview: 0, ...afterMon.persist
  };
  const missingTueBars = [...bars.slice(0, 22), bars[23]]; // 缺少 dates[22]
  const wedWithGap = evaluateLiveChandelierState({
    item: monPersisted,
    verifiedBars: missingTueBars,
    calendarDates: dates.slice(0, 24),
    holidays: [],
    tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
    currentHistoryRevision: 'sandbox:1',
    nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
  });
  assert.equal(wedWithGap.stopLastFinalizedDate, dates[21], '遇周二缺柱绝不把 stopLastFinalizedDate 推进到周三');
  assert.equal(wedWithGap.gapDetectedAt, dates[22]);

  // 周二补齐后按 周二 -> 周三 顺序重算，与每日连续运行完全一致
  const wedBackfilled = evaluateLiveChandelierState({
    item: { ...monPersisted, ...wedWithGap.persist },
    verifiedBars: bars.slice(0, 24),
    calendarDates: dates.slice(0, 24),
    holidays: [],
    tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
    currentHistoryRevision: 'sandbox:1',
    nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
  });
  assert.equal(wedBackfilled.stopLastFinalizedDate, dates[23]);
  assert.equal(wedBackfilled.stopEffectivePrice, dailyStops[3].stop);

  // 4) 三类跨不可还原变更均进入 needs_review（且在真实 SQLite store 中验证）
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-m1-'));
  try {
    const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    const saved = store.saveWatchItem({
      code: '600036', market: 'SH', secid: '1.600036', tencentCode: 'sh600036',
      name: '招商银行', kind: 'stock', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 1000, positionOpenedAt: entryTs
    });

    // (a) 首次扫描前已减仓 -> 立即记录 mutatedAt -> 首次扫描进入 needs_review
    const trimmedBeforeInit = store.updateWatchPosition(saved.id, {
      expectedRevision: saved.decisionRevision,
      positionStatus: 'holding', costPrice: 10, holdingShares: 100, trimmedOnce: true
    });
    const firstAfterTrim = evaluateLiveChandelierState({
      item: trimmedBeforeInit,
      verifiedBars: bars.slice(0, 24),
      calendarDates: dates.slice(0, 24),
      holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
      currentHistoryRevision: 'sandbox:1',
      nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
    });
    assert.equal(firstAfterTrim.status, 'needs_review');
    assert.equal(firstAfterTrim.stopStage, 'needs_review');

    // (b) 漏扫后先减仓再补扫（周一已推进 dates[21]，周二 dates[22] 漏扫，周三 dates[23] 早上 10:00 减仓，周三收盘补扫，日 K 无修订）
    const itemB = store.saveWatchItem({
      code: '000858', market: 'SZ', secid: '0.000858', tencentCode: 'sz000858',
      name: '五粮液', kind: 'stock', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 1000, positionOpenedAt: entryTs
    });
    store.updateWatchChandelierState(itemB.id, afterMon.persist);
    // 手工注入周三上午 10:00 减仓时间戳（模拟周三 10:00 减仓）
    const wedTrimTs = `${dates[23]}T10:00:00+08:00`;
    store.db.prepare('UPDATE watchlist SET holdingShares=100, trimmedOnce=1, stopInputSnapshot=? WHERE id=?')
      .run(JSON.stringify({ costPrice: 10, holdingShares: 100, trimmedOnce: true, commissionRate: 0.00025, minCommission: 5, mutatedAt: wedTrimTs }), itemB.id);
    const catchupAfterTrim = evaluateLiveChandelierState({
      item: store.watchItem(itemB.id),
      verifiedBars: bars.slice(0, 24),
      calendarDates: dates.slice(0, 24),
      holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
      currentHistoryRevision: 'sandbox:1',
      nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
    });
    assert.equal(catchupAfterTrim.status, 'needs_review', '漏扫周二后周三早上减仓再补扫，待补算包含周二 <= 周二，应进 needs_review');

    // (c) 正常向前减仓（周二已推进 dates[22]，周三上午 10:00 减仓，周三收盘推进）-> 不跨越变更，正常向前延续！
    const afterTue = evaluateLiveChandelierState({
      item: { positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 1000, positionOpenedAt: entryTs, entryDayPeak: 10.2, peakNeedsReview: 0 },
      verifiedBars: bars.slice(0, 23),
      calendarDates: dates.slice(0, 23),
      holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
      currentHistoryRevision: 'sandbox:1',
      nowMs: Date.parse(`${dates[22]}T15:10:00+08:00`)
    });
    store.updateWatchChandelierState(itemB.id, {
      ...afterTue.persist,
      stopInputSnapshot: JSON.stringify({ costPrice: 10, holdingShares: 100, trimmedOnce: true, commissionRate: 0.00025, minCommission: 5, mutatedAt: wedTrimTs })
    });
    const forwardWed = evaluateLiveChandelierState({
      item: store.watchItem(itemB.id),
      verifiedBars: bars.slice(0, 24),
      calendarDates: dates.slice(0, 24),
      holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
      currentHistoryRevision: 'sandbox:1',
      nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
    });
    assert.equal(forwardWed.status, 'active', '未漏扫时周三早上减仓后周三正常推进不跨变更');
    assert.ok(forwardWed.stopEffectivePrice >= afterTue.stopEffectivePrice);

    // (d) 先减仓，再更正减仓前日 K（publishMarketHistory 触发 revisionDates <= stopLastFinalizedDate）-> 旧止损失效，重算跨越减仓 -> needs_review!
    store.updateWatchChandelierState(itemB.id, forwardWed.persist);
    store.publishMarketHistory({ secid: '0.000858', tencentCode: 'sz000858' }, {
      kind: 'stock', priceRevision: 2, raw: bars.slice(0, 24), adjusted: bars.slice(0, 24),
      revisionDates: [dates[21]], highRevisionDates: [], calendarRevisionDates: []
    });
    const invalidatedRow = store.watchItem(itemB.id);
    assert.equal(invalidatedRow.stopEffectivePrice, null, '历史修订应清空旧吊灯保护线');
    assert.ok(invalidatedRow.stopInputSnapshot.includes(wedTrimTs), '历史修订必须保留 mutatedAt');
    const afterRevision = evaluateLiveChandelierState({
      item: invalidatedRow,
      verifiedBars: bars.slice(0, 24),
      calendarDates: dates.slice(0, 24),
      holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 },
      currentHistoryRevision: 'sandbox:2',
      nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
    });
    assert.equal(afterRevision.status, 'needs_review', '先减仓再更正减仓前日 K 必须进入 needs_review');

    // (e) 未减仓/未改费率时更正虚高历史日高 -> 失效后自动按更正后历史重算（保护线回落到真实值，不沿用虚高保护线）
    const itemC = store.saveWatchItem({
      code: '000001', market: 'SZ', secid: '0.000001', tencentCode: 'sz000001',
      name: '平安银行', kind: 'stock', preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', costPrice: 10, holdingShares: 1000, positionOpenedAt: entryTs
    });
    const inflatedBars = bars.slice(0, 24).map((b, i) => i === 22 ? { ...b, high: 15.0 } : b);
    const inflatedState = evaluateLiveChandelierState({
      item: itemC, verifiedBars: inflatedBars, calendarDates: dates.slice(0, 24), holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 }, currentHistoryRevision: 'sandbox:1',
      nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
    });
    store.updateWatchChandelierState(itemC.id, inflatedState.persist);
    // 行情源更正了 dates[22] 的虚高日高（从 15.0 回到真实 12.2）
    const correctedState = evaluateLiveChandelierState({
      item: store.watchItem(itemC.id), verifiedBars: bars.slice(0, 24), calendarDates: dates.slice(0, 24), holidays: [],
      tradingCosts: { commissionRate: 0.00025, minCommission: 5 }, currentHistoryRevision: 'sandbox:2',
      nowMs: Date.parse(`${dates[23]}T15:10:00+08:00`)
    });
    assert.equal(correctedState.status, 'active');
    assert.ok(correctedState.stopEffectivePrice < inflatedState.stopEffectivePrice, '修订更正虚高高点后不应沿用旧虚高保护线');
    assert.equal(correctedState.stopEffectivePrice, dailyStops[3].stop);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('吊灯状态保留建仓 ATR，滚窗后仍能推进，入场前收和低价小仓位不触发误卖', () => {
  const dates = tradingDays(150);
  const bars = makeBars(dates, i => ({ close: i < 21 ? 8 : 10, high: i < 21 ? 8.1 : 10.1, low: i < 21 ? 7.9 : 9.9, open: i < 21 ? 8 : 10 }));
  const basis = dates[21] + 'T10:00:00+08:00';
  const item = { positionStatus: 'holding', kind: 'stock', costPrice: 10, holdingShares: 100, positionOpenedAt: basis, manualPeakPrice: 30 };
  const run = (item, verifiedBars, date, time = '16:00', tradingCosts = {}) => evaluateLiveChandelierState({
    item, verifiedBars, calendarDates: dates, nowMs: Date.parse(date + 'T' + time + ':00+08:00'),
    currentHistoryRevision: 'sandbox:1', tradingCosts
  });
  const morning = run(item, bars.slice(0, 21), dates[21], '11:00');
  assert.equal(morning.triggered, false);
  assert.equal(morning.stopLastFinalizedDate, dates[20]);
  assert.equal(evaluateChandelierExit({ entryCostPerShare: 10, atrAtEntry: 1, peakHighSinceEntry: 10 }).initStopPrice, 9);
  assert.equal(evaluateChandelierExit({ entryCostPerShare: 2, shares: 100, atrAtEntry: .02, currentAtr: .02,
    peakHighSinceEntry: 2.04, close: 2.04 }).triggered, false);

  const previous = run(item, bars.slice(0, 141), dates[140]);
  assert.ok(JSON.parse(previous.persist.stopInputSnapshot).atrAtEntry > 0);
  assert.ok(previous.stopEffectivePrice < 10.1, '登记的非时点最高价不进入吊灯重放');
  const next = run({ ...item, ...previous.persist }, bars.slice(30, 142), dates[141]);
  assert.equal(next.status, 'active');
  assert.equal(next.stopLastFinalizedDate, dates[141]);
  assert.equal(next.stopEffectivePrice, previous.stopEffectivePrice);

  const oldSnapshot = JSON.parse(previous.persist.stopInputSnapshot);
  oldSnapshot.mutatedAt = dates[80] + 'T10:00:00+08:00';
  const refee = run({ ...item, ...previous.persist, stopInputSnapshot: JSON.stringify(oldSnapshot) },
    bars.slice(30, 143), dates[142], '16:00', { minCommission: 0 });
  assert.equal(refee.status, 'needs_review', '旧减仓时间不能遮住更晚检测到的离线费率变化');
});

test('第 9 套恢复时沿用建仓初始保护线，减仓后调整成本不会重设硬止损', () => {
  const initial = evaluateChandelierExit({ entryCostPerShare: 10, atrAtEntry: 1, peakHighSinceEntry: 10 });
  const resumed = evaluateChandelierExit({ entryCostPerShare: 11, atrAtEntry: 1, currentAtr: 1,
    peakHighSinceEntry: 11, anchoredInitStopPrice: initial.initStopPrice, close: 9.5 });
  assert.equal(resumed.initStopPrice, 9);
  assert.equal(resumed.triggered, false);
  assert.equal(resumed.isStopLoss, false);
});

test('费率输入只接受数字，空白继承默认值，显式零保留免五', () => {
  for (const minCommission of [false, true, [], {}, 'false']) {
    assert.throws(() => resolveTradingCosts({ minCommission }), /最低佣金/);
  }
  assert.equal(resolveTradingCosts({ minCommission: '  ' }, { tradingCosts: { minCommission: 4 } }).minCommission, 4);
  assert.equal(resolveTradingCosts({ minCommission: ' 0 ' }, { tradingCosts: { minCommission: 4 } }).minCommission, 0);
});

test('第 9 套实盘只按实际止损清仓开始冷却，区分第 4 与第 5 个已核验交易日', t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  const saved = store.saveWatchItem({
    code: '600036', market: 'SH', secid: '1.600036', tencentCode: 'sh600036',
    name: '招商银行', kind: 'stock', preferredStrategy: 'atr_vol_trend',
    positionStatus: 'holding', costPrice: 10, holdingShares: 1000, positionOpenedAt: '2026-01-05T10:00:00+08:00'
  });
  assert.throws(() => store.updateWatchPosition(saved.id, {
    positionStatus: 'holding', stopLossSale: true, expectedRevision: saved.decisionRevision
  }), /实际止损清仓/);
  const sold = store.updateWatchPosition(saved.id, {
    positionStatus: 'sold_watch', lastSellPrice: 9, stopLossSale: true, expectedRevision: saved.decisionRevision
  });
  assert.equal(sold.lastStopLossAt, sold.lastSellAt);
  assert.ok(sold.lastStopLossAt);

  const dates = tradingDays(120);
  const lossDay = dates[80];
  function analyze(offset, intraday = false) {
    const window = dates.slice(0, 81 + offset);
    const bars = makeBars(window, () => ({ close: 10 }));
    const quoteDate = intraday ? dates[81 + offset] : window.at(-1);
    const capturedAt = quoteDate + (intraday ? 'T10:10:00+08:00' : 'T15:10:00+08:00');
    return analyzeTarget({
      watchItem: { ...sold, lastSellAt: lossDay + 'T10:00:00+08:00', lastStopLossAt: lossDay + 'T10:00:00+08:00' },
      capturedAt, quote: { quoteDate, quoteObservedAt: Date.parse(capturedAt), price: 10, prevClose: 10 },
      dailyKline: bars, dailyKlineAligned: true, volumePriceDailyKline: intraday ? [] : bars,
      marketHistoryLastDate: window.at(-1), positionCalendar: { dates: window }
    }, null, {});
  }
  const cooling = signal => signal.risks.some(reason => reason.includes('5 个交易日冷却期'));
  for (const intraday of [false, true]) {
    const before = analyze(4, intraday);
    assert.equal(before.action, 'hold');
    assert.equal(cooling(before), true);
    assert.equal(cooling(analyze(5, intraday)), false);
    assert.equal(cooling(analyze(30, intraday)), false);
  }
});

test('M1-5: 第 9 套实盘显式隔离经典 atrStopPct 与 trailingStopPrice 自动卖出，盘中跌破仅独立提示', () => {
  const dates = tradingDays(80, '2026-01-05');
  const bars = makeBars(dates, i => ({ close: 10 + i * 0.04, volume: 1_000_000 }));
  const lastBar = bars.at(-1);
  // 模拟一个已浮亏 -9%（会触发经典 atrStopPct 6.5% 自动卖出！）且最高价 13.0 回撤 -30%（也会触发经典 trailingStopPrice！）的持仓，
  // 但第 9 套吊灯状态尚未定稿触发（盘中价跌破吊灯线但 triggered = false）
  const watchItem = {
    id: 'w-atr-iso', code: '600519', market: 'SH', secid: '1.600519', tencentCode: 'sh600519',
    name: '贵州茅台', kind: 'stock', enabled: 1, preferredStrategy: 'atr_vol_trend',
    benchmarkCode: 'sh000300', positionStatus: 'holding', costPrice: 11.0, holdingShares: 1000,
    peakPrice: 13.0, positionOpenedAt: `${dates[60]}T10:00:00+08:00`, peakNeedsReview: 0
  };
  const quote = {
    code: '600519', name: '贵州茅台', quoteDate: lastBar.date,
    quoteObservedAt: Date.parse(`${lastBar.date}T10:30:00+08:00`),
    price: 9.8, open: 10.0, high: 10.1, low: 9.7, prevClose: 10.2, volume: 500_000
  };
  const baseBundle = {
    capturedAt: `${lastBar.date}T10:30:00+08:00`,
    watchItem,
    quote,
    dailyKline: bars,
    dailyKlineAligned: true,
    volumePriceDailyKline: [],
    styleBenchmark: { available: true, effectiveCode: 'sh000300', name: '沪深300', version: 'v1', bars }
  };

  // (a) 盘中跌破吊灯线但未定稿触发 -> 绝不触发经典 atrStopPct / trailingStopPrice 自动卖出，仅展示盘中风控提示
  const intradaySig = analyzeTarget({
    ...baseBundle,
    chandelierState: {
      status: 'active', stopInitPrice: 9.5, stopEffectivePrice: 10.0, stopStage: 'breakeven',
      triggered: false, isStopLoss: false, estimatedNote: '估算成本保护线（按当前默认费率）'
    }
  }, null, {});
  assert.notEqual(intradaySig.action, 'sell');
  assert.notEqual(intradaySig.action, 'strong_sell');
  assert.equal(intradaySig.levels.effectiveDefense.status, 'intraday_breached');
  const combined = analyzeTarget({ ...baseBundle, watchItem: { ...watchItem, stopLossPrice: 9.9 },
    chandelierState: { status: 'active', stopEffectivePrice: 10, triggered: false } }, null, {});
  assert.equal(combined.levels.effectiveDefense.type, 'manual_stop');
  assert.equal(combined.levels.effectiveDefense.close.status, 'intraday_breached');
  for (const preferredStrategy of ['vp_mean_reversion','asymmetric_reentry']) {
    const dynamic = analyzeTarget({ ...baseBundle, watchItem: { ...watchItem, peakPrice: 11, preferredStrategy } }, null, {});
    assert.equal(dynamic.levels.effectiveDefense.type, 'dynamic_atr_stop');
    assert.ok(dynamic.levels.effectiveDefense.price > 9.7);
  }
  assert.ok(intradaySig.risks.some(r => r.includes('盘中风控提示')));
  assert.ok(!intradaySig.reasons.some(r => r.includes('触发绑定策略动态止损') || r.includes('触发移动追踪止盈')));

  // (b) 定稿收盘触发吊灯止损 -> 正常触发卖出
  const finalizedSig = analyzeTarget({
    ...baseBundle,
    chandelierState: {
      status: 'active', stopInitPrice: 9.5, stopEffectivePrice: 10.0, stopStage: 'breakeven',
      triggered: true, isStopLoss: false, estimatedNote: '估算成本保护线（按当前默认费率）'
    }
  }, null, {});
  assert.equal(finalizedSig.action, 'sell');
  assert.ok(finalizedSig.reasons.some(r => r.includes('成本保护线')));

  const exit = analyzeTarget({ ...baseBundle, watchItem: { ...watchItem, stopLossPrice: 8.5 },
    chandelierState: { status: 'active', stopEffectivePrice: 10, triggered: true } }, null, {});
  assert.equal(exit.action, 'sell');
  assert.equal(exit.levels.effectiveDefense.type, 'chandelier');
  assert.equal(exit.levels.effectiveDefense.status, 'triggered');
  assert.equal(exit.levels.effectiveDefense.immediate.type, 'manual_stop');
  assert.equal(exit.levels.effectiveDefense.immediate.price, 8.5);
  for (const status of ['needs_review', 'paused_review', 'pending_init']) {
    const sig = analyzeTarget({ ...baseBundle, chandelierState: { status, reason: '确认持仓基准' } }, null, {});
    const rule = sig.levels.effectiveDefense;
    assert.equal(rule.status, status === 'pending_init' ? 'pending' : 'paused');
    if (status !== 'pending_init') assert.equal(rule.pauseReason, '确认持仓基准');
  }
  // 锁定期间保留保护线，同时不输出可执行的卖点。
  for (const [preferredStrategy, type, peakPrice] of [
    ['boll_top_bottom_v2', 'fixed_stop', 11],
    ['vp_mean_reversion', 'dynamic_atr_stop', 11],
    ['asymmetric_reentry', 'trailing_stop', 13]
  ]) {
    const locked = analyzeTarget({ ...baseBundle, watchItem: { ...watchItem, preferredStrategy, peakPrice,
      positionOpenedAt: lastBar.date + 'T09:35:00+08:00' } }, null, {});
    assert.ok(!['sell','strong_sell'].includes(locked.action));
    const rule = locked.levels.effectiveDefense;
    assert.equal(rule.type, type);
    assert.equal(rule.status, 'locked');
    assert.ok(rule.price > 0);
  }
});

test('M1-6: HTTP 端到端验证 config.json 免五费用持久化 + 仅变更风格基准时仅第 9 套旧凭据失效而另两套策略仍可绑定', async () => {
  const { startApp } = await import('../src/main.js');
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-m1-api-'));
  const dates = tradingDays(160, '2026-01-05');
  const stockBars = makeBars(dates, i => ({ close: 15 + Math.sin(i / 7) * 1.4 + i * 0.04, volume: 1_500_000 }));
  const shBars = makeBars(dates, i => ({ close: 3200 + i * 2, volume: 30_000_000 }));
  const hs300Bars = makeBars(dates, i => ({ close: 3800 + i * 2.4, volume: 22_000_000 }));
  const csi1000Bars = makeBars(dates, i => ({ close: 6200 + i * 3.1, volume: 18_000_000 }));
  const lastDate = dates.at(-1);
  const nowMs = Date.parse(`${lastDate}T16:00:00+08:00`);

  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    compatLegacy: true,
    collectorFactory: (_sandbox, store) => {
      const seedHist = (code, kind, raw, priceRevision = 1) => {
        store.publishMarketHistory({ secid: code === 'sh000001' ? '1.000001' : code === 'sh000300' ? '1.000300' : code === 'sh000852' ? '1.000852' : '1.600519', tencentCode: code }, finalizedTestHistory({
          kind, priceRevision, raw, adjusted: raw, revisionDates: [], highRevisionDates: [], calendarRevisionDates: [],
          finalizedDate: raw.at(-1).date, finalizedVendors: ['tencent', 'sina']
        }));
      };
      seedHist('sh600519', 'stock', stockBars, 1);
      seedHist('sh000001', 'index', shBars, 1);
      seedHist('sh000300', 'index', hs300Bars, 1);
      seedHist('sh000852', 'index', csi1000Bars, 1);
      return {
        now: () => nowMs,
        marketMode: 'sandbox',
        gatewayReady: false,
        hasPendingMarketVerification: false,
        collectTargetName: async sym => ({ code: sym.code, name: '贵州茅台', price: stockBars.at(-1).close, pctChange: 0.5, quoteDate: lastDate, quoteObservedAt: nowMs - 60_000 }),
        lookupSymbol: async sym => ({ code: sym.code, name: '贵州茅台', price: stockBars.at(-1).close, pctChange: 0.5, quoteDate: lastDate, quoteObservedAt: nowMs - 60_000 }),
        collectBacktestHistory: async (sym, _limit, { benchmarkConfig = 'auto' } = {}) => {
          const stockSnap = store.readMarketHistory(sym.tencentCode);
          const shSnap = store.readMarketHistory('sh000001');
          const { spec } = resolveStyleBenchmarkSpec(sym, benchmarkConfig);
          const styleSnap = store.readMarketHistory(spec.tencentCode);
          return {
            symbol: sym,
            name: '贵州茅台',
            bars: stockSnap.adjusted,
            rawBars: stockSnap.raw,
            historyEvidence: { marketDailyBars: shSnap.raw, styleMarketDailyBars: styleSnap?.raw ?? null },
            historyVersion: marketHistoryVersion(stockSnap),
            benchmarkVersion: marketHistoryVersion(shSnap),
            styleBenchmark: {
              benchmarkConfig,
              requestedCode: spec.tencentCode,
              effectiveCode: styleSnap ? spec.tencentCode : null,
              name: spec.name,
              version: marketHistoryVersion(styleSnap),
              available: Boolean(styleSnap),
              fallbackUsed: false
            }
          };
        }
      };
    }
  });

  try {
    const launchUrl = new URL(app.launchUrl);
    const origin = launchUrl.origin;
    const launchToken = new URLSearchParams(launchUrl.hash.replace(/^#/, '')).get('session');
    const sessionRes = await fetch(`${origin}/api/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launchToken })
    });
    const { session } = await sessionRes.json();
    const post = async (path, body) => {
      const res = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { Origin: origin, Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: res.status, data: await res.json() };
    };
    const get = async path => {
      const res = await fetch(`${origin}${path}`, { headers: { Authorization: `Bearer ${session}` } });
      return { status: res.status, data: await res.json() };
    };

    // 1) 保存 config.json 默认免五（minCommission = 0）
    const saveSet = await post('/api/settings/save', {
      tradingCosts: { commissionRate: 0.0002, minCommission: 0, slippageRate: 0.001 }
    });
    assert.equal(saveSet.status, 200);
    assert.equal(saveSet.data.tradingCosts.minCommission, 0);

    // 2) 回测继承 config.json 的免五；显式传 minCommission: 5 覆盖
    const btDefault = await post('/api/backtest/run', { code: 'SH600519', days: 100 });
    assert.equal(btDefault.status, 200);
    assert.equal(btDefault.data.costs.minCommission, 0);
    assert.equal(btDefault.data.costs.commissionRate, 0.0002);
    assert.ok(btDefault.data.historyVersion);
    assert.ok(btDefault.data.styleHistoryVersion);
    assert.ok(btDefault.data.snapshotVersion);

    const btOverride = await post('/api/backtest/run', { code: 'SH600519', days: 100, minCommission: 5 });
    assert.equal(btOverride.status, 200);
    assert.equal(btOverride.data.costs.minCommission, 5);
    assert.notEqual(btOverride.data.snapshotVersion, btDefault.data.snapshotVersion);
    assert.equal((await post('/api/watchlist/strategy', { code: '600519', strategy: 'atr_vol_trend', benchmarkCode: 'bogus' })).status, 400);

    const atrRow = btDefault.data.results.find(r => r.strategyId === 'atr_vol_trend');
    const origRow = btDefault.data.results.find(r => r.strategyId === 'asymmetric_reentry');
    assert.ok(atrRow?.bindingToken);
    assert.ok(origRow?.bindingToken);

    // 3) 仅更新风格基准 sh000300 的日 K 修订号（不改动个股和 sh000001）
    app.store.publishMarketHistory({ secid: '1.000300', tencentCode: 'sh000300' }, finalizedTestHistory({
      kind: 'index', priceRevision: 2, raw: hs300Bars, adjusted: hs300Bars,
      finalizedDate: lastDate, finalizedVendors: ['tencent', 'sina'],
      revisionDates: [dates[80]], highRevisionDates: [], calendarRevisionDates: []
    }));

    // 版本轮询：顶层 historyVersion 不变，仅 styleHistoryVersion 变化
    const ver = await get('/api/backtest/version?timeframe=day&code=SH600519');
    assert.equal(ver.status, 200);
    assert.equal(ver.data.historyVersion, btDefault.data.historyVersion);
    assert.notEqual(ver.data.styleHistoryVersion, btDefault.data.styleHistoryVersion);

    // 第 9 套旧凭据必须被拒（409），另两套策略旧凭据仍可成功绑定（200）！
    const watch = app.store.findWatchBySecid('1.600519');
    const bindAtrOld = await post('/api/watchlist/strategy', {
      id: watch.id, decisionRevision: watch.decisionRevision,
      code: 'SH600519', kind: 'stock', strategy: 'atr_vol_trend',
      historyVersion: btDefault.data.historyVersion,
      styleHistoryVersion: btDefault.data.styleHistoryVersion,
      bindingRunId: btDefault.data.bindingRunId,
      bindingToken: atrRow.bindingToken
    });
    assert.equal(bindAtrOld.status, 409);

    const bindOrigOld = await post('/api/watchlist/strategy', {
      id: watch.id, decisionRevision: watch.decisionRevision,
      code: 'SH600519', kind: 'stock', strategy: 'asymmetric_reentry',
      historyVersion: btDefault.data.historyVersion,
      bindingRunId: btDefault.data.bindingRunId,
      bindingToken: origRow.bindingToken
    });
    assert.equal(bindOrigOld.status, 200);
    assert.equal(bindOrigOld.data.preferredStrategy, 'asymmetric_reentry');
  } finally {
    await app.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('M2-1: 10送10除权+分红下展示复权口径与时点原值双校验 + 全量 markers 与 includeChart 轻量开关', () => {
  const dates = tradingDays(130, '2026-01-05');
  const splitDay = 95;
  // 构造 10 送 10（splitRatio = 2）的原始 K 线与对应前复权 K 线
  const rawBars = dates.map((date, i) => {
    const base = 20 + Math.sin(i / 4) * 2.5 + i * 0.05;
    const scale = i >= splitDay ? 0.5 : 1;
    const open = +(base * scale).toFixed(3);
    const close = +((base + (i % 2 === 0 ? 0.4 : -0.3)) * scale).toFixed(3);
    const high = +(Math.max(open, close) * 1.02).toFixed(3);
    const low = +(Math.min(open, close) * 0.98).toFixed(3);
    const prevRaw = i === 0 ? open : (i === splitDay ? +(((20 + Math.sin((i - 1) / 4) * 2.5 + (i - 1) * 0.05) + ((i - 1) % 2 === 0 ? 0.4 : -0.3)) * 0.5).toFixed(3) : null);
    return {
      date, open, high, low, close, volume: 1_500_000,
      ...(prevRaw ? { referencePrevClose: prevRaw } : {})
    };
  });
  const adjustedBars = rawBars.map((b, i) => {
    if (i > splitDay) return { ...b };
    if (i === splitDay) {
      return { ...b, exRightPreviousDate: dates[splitDay - 1], exRightDistribution: '10送10股' };
    }
    return {
      ...b,
      open: +(b.open / 2).toFixed(3),
      high: +(b.high / 2).toFixed(3),
      low: +(b.low / 2).toFixed(3),
      close: +(b.close / 2).toFixed(3)
    };
  });
  const shBars = makeBars(dates, i => ({ close: 3200 + i * 2, volume: 30_000_000 }));
  const sym = { code: '600519', market: 'SH', secid: '1.600519', tencentCode: 'sh600519', kind: 'stock' };

  const light = compareAllStrategies({
    bars: adjustedBars, rawBars, historyEvidence: { marketDailyBars: shBars }, symbol: sym, name: '送转测试', includeChart: false
  });
  assert.equal(light.chart, undefined, 'includeChart=false 不得返回图表大负载');
  assert.equal(light.results[0].markers, undefined);

  const full = compareAllStrategies({
    bars: adjustedBars, rawBars, historyEvidence: { marketDailyBars: shBars }, symbol: sym, name: '送转测试', includeChart: true
  });
  assert.ok(full.chart?.bars?.length >= 60);
  assert.equal(full.chart.timeframe, 'day');
  assert.equal(full.chart.hasCorporateActions, true);

  // 校验送转前一日：展示 MA20 与展示 close 处于同一复权尺度（~0.5x 原价），同时 rawMa20 与 rawClose 保留当时原价！
  const preSplitBar = full.chart.bars.find(b => b.time === dates[splitDay - 1]);
  assert.ok(preSplitBar);
  assert.ok(Math.abs(preSplitBar.close - preSplitBar.rawClose / 2) < 0.02, '展示 close 应折算到末日复权口径');
  assert.ok(Math.abs(preSplitBar.ma20 - preSplitBar.rawMa20 / 2) < 0.02, '展示 ma20 应与展示 close 保持同尺度无错位');
  assert.ok(preSplitBar.rawClose > 18 && preSplitBar.close < 15);

  // 送转当日及之后展示价 === 原价
  const postSplitBar = full.chart.bars.find(b => b.time === dates[splitDay]);
  assert.ok(Math.abs(postSplitBar.close - postSplitBar.rawClose) < 0.005);

  // 检查存在 markers 的策略：送转前标记 price === rawPrice / 2
  const anyWithMarkers = full.results.find(r => Array.isArray(r.markers) && r.markers.length > 0);
  assert.ok(anyWithMarkers, '至少有一套策略产出全量撮合买卖点标记');
  for (const m of anyWithMarkers.markers) {
    assert.ok(m.price > 0 && m.rawPrice > 0);
    if (m.time < dates[splitDay]) {
      assert.ok(Math.abs(m.price - m.rawPrice / 2) < 0.02);
    }
  }
});

test('M2-2: 离线 vendor 资产（lightweight-charts@5.2.1 + LICENSE + NOTICE）完整且 klineChart 零内联样式', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  assert.equal(existsSync(join(process.cwd(), 'public/vendor/lightweight-charts.standalone.production.mjs')), true);
  assert.equal(existsSync(join(process.cwd(), 'public/vendor/LICENSE')), true);
  assert.equal(existsSync(join(process.cwd(), 'public/vendor/NOTICE')), true);
  const klineSrc = readFileSync(join(process.cwd(), 'public/components/klineChart.js'), 'utf8');
  assert.match(klineSrc, /attributionLogo:\s*false/);
  assert.equal(/\bstyle\s*=\s*["']/.test(klineSrc), false);
});
