import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeTarget } from '../src/analyzer.js';
import { evaluateStrategySignal, runBacktest } from '../src/backtester.js';
import { normalizeSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { marketHistoryVersion } from '../src/market/history.js';
import { calcBollTopBottomV2 } from '../src/strategyFactors.js';
import { expectedTradingDates } from '../src/tradingClock.js';
import { finalizedTestHistory } from './fixtures/published-daily.mjs';

const symbol = normalizeSymbol('600000');
const dates = expectedTradingDates('2025-09-01', '2026-12-31');

function makeBars(closes, volumes = []) {
  return closes.map((close, idx) => ({
    date: dates[idx],
    open: close,
    high: +(close * 1.01).toFixed(4),
    low: +(close * 0.99).toFixed(4),
    close,
    volume: volumes[idx] ?? 10_000
  }));
}

/** 用样本标准差（N-1）按独立参考公式验算，确保与通达信 STD(CLOSE,20) 一致。 */
function refSampleBollB(closes, endIdx) {
  const slice = closes.slice(endIdx - 19, endIdx + 1);
  const mid = slice.reduce((a, b) => a + b, 0) / 20;
  const std = Math.sqrt(slice.reduce((acc, v) => acc + (v - mid) ** 2, 0) / 19);
  const bottom = mid - 2 * std;
  const top = mid + 2 * std;
  return (closes[endIdx] - bottom) / (top - bottom);
}

test('布林顶底 2.0 按通达信样本标准差 N-1 计算 BOLLB 并防范平盘除零', () => {
  // 平盘序列：TMP === 0，必须返回 ready: false 且不产生 NaN 或误信号
  const flat = makeBars(Array.from({ length: 65 }, () => 10));
  const flatRes = calcBollTopBottomV2(flat);
  assert.equal(flatRes.ready, false);
  assert.equal(flatRes.obvReady, true);
  assert.equal(evaluateStrategySignal('boll_top_bottom_v2', flat, flat.map(b => b.close), false, null, 0).action, 'hold');

  // 波动序列：核对样本标准差口径
  const closes = Array.from({ length: 70 }, (_, i) => +(10 + Math.sin(i / 4) * 0.8 + i * 0.02).toFixed(4));
  const bars = makeBars(closes);
  const res = calcBollTopBottomV2(bars);
  assert.equal(res.ready, true);
  assert.equal(res.bollB, +refSampleBollB(closes, closes.length - 1).toFixed(3));
  assert.equal(res.prevBollB, +refSampleBollB(closes, closes.length - 2).toFixed(3));
});

function makeBuy2Series() {
  // 前 35 天横盘于 14，随后 14 天快速回调至 10，再 12 天温和企稳回升（使 DIF 先于股价站上中轨之前金叉 DEA 且红柱放大），最后一天放量上穿 MA20
  const closes = [];
  for (let i = 0; i < 35; i++) closes.push(14);
  for (let i = 0; i < 14; i++) closes.push(+(14 - (i + 1) * 0.28).toFixed(4));
  for (let i = 0; i < 12; i++) closes.push(+(10.08 + (i + 1) * 0.08).toFixed(4));
  const midBefore = closes.slice(-19).reduce((a, b) => a + b, 0) / 19;
  const prevClose = +(midBefore - 0.05).toFixed(4);
  const currClose = +(midBefore + 0.55).toFixed(4);
  closes.push(prevClose, currClose);
  const vols = closes.map((_, i) => i >= closes.length - 12 ? 90_000 : 10_000);
  return { closes, vols, midBefore, prevClose, currClose };
}

test('布林顶底 2.0 精确触发 BUY1 / BUY2 / SELL1 / SELL2 及 OBV/MACD 门禁', () => {
  // 1) BUY2：从布林中轨下方突破至上方，MACD 柱扩大且 DIF > DEA，OBV > MA(OBV, 30)
  const { closes: buy2Closes, vols: highVols, midBefore } = makeBuy2Series();
  const base = buy2Closes.slice(0, -2);
  const buy2Bars = makeBars(buy2Closes, highVols);
  const fBuy2 = calcBollTopBottomV2(buy2Bars);
  assert.equal(fBuy2.ready, true);
  assert.ok(fBuy2.prevBollB <= 0.5 && fBuy2.bollB > 0.5, `expect cross 0.5, got ${fBuy2.prevBollB} -> ${fBuy2.bollB}`);
  assert.equal(fBuy2.macdUp, true);
  assert.equal(fBuy2.obvUp, true);
  assert.equal(fBuy2.buy2, true);
  const sigBuy2 = evaluateStrategySignal('boll_top_bottom_v2', buy2Bars, buy2Closes, false, null, 0);
  assert.equal(sigBuy2.action, 'buy');
  assert.match(sigBuy2.reason, /BUY2/);

  // 缩量使 OBV 跌破 30 日均线时，BUY2 必须被拦截
  const weakObvVols = buy2Closes.map((_, i) => {
    if (i === buy2Closes.length - 2) return 5_000_000; // 前一天阴线放巨量把 OBV 砸到 30 日均线下方
    if (i === buy2Closes.length - 1) return 1_000;
    return 10_000;
  });
  const weakBars = makeBars(buy2Closes, weakObvVols);
  const fWeak = calcBollTopBottomV2(weakBars);
  assert.equal(fWeak.obvUp, false);
  assert.equal(fWeak.buy2, false);
  assert.equal(evaluateStrategySignal('boll_top_bottom_v2', weakBars, buy2Closes, false, null, 0).action, 'hold');

  // 2) SELL1（从上轨上方回落）与 SELL2（跌破中轨）
  const sell1Closes = [...base, +(midBefore + 2.5).toFixed(4), +(midBefore + 0.3).toFixed(4)];
  const sell1Bars = makeBars(sell1Closes);
  const fSell1 = calcBollTopBottomV2(sell1Bars);
  assert.ok(fSell1.prevBollB >= 1 && fSell1.bollB < 1, `expect cross below 1, got ${fSell1.prevBollB} -> ${fSell1.bollB}`);
  assert.equal(fSell1.sell1, true);
  const sigSell1 = evaluateStrategySignal('boll_top_bottom_v2', sell1Bars, sell1Closes, true, null, 3);
  assert.equal(sigSell1.action, 'sell');
  assert.match(sigSell1.reason, /SELL1/);

  const sell2Closes = [...base, +(midBefore + 0.25).toFixed(4), +(midBefore - 0.35).toFixed(4)];
  const sell2Bars = makeBars(sell2Closes);
  const fSell2 = calcBollTopBottomV2(sell2Bars);
  assert.ok(fSell2.prevBollB >= 0.5 && fSell2.bollB < 0.5, `expect cross below 0.5, got ${fSell2.prevBollB} -> ${fSell2.bollB}`);
  assert.equal(fSell2.sell2, true);
  const sigSell2 = evaluateStrategySignal('boll_top_bottom_v2', sell2Bars, sell2Closes, true, null, 3);
  assert.equal(sigSell2.action, 'sell');
  assert.match(sigSell2.reason, /SELL2/);

  // 3) BUY1（下穿下轨后在 MACD 走强下重新站回下轨上方）
  const buy1Sig = evaluateStrategySignal('boll_top_bottom_v2', buy2Bars, buy2Closes, false, null, 0, {
    preparedFactors: { bollV2: { ready: true, obvReady: true, prevBollB: -0.08, bollB: 0.04, macd: 0.05, macdUp: true, obvUp: false, buy1: true, buy2: false, sell1: false, sell2: false } }
  });
  assert.equal(buy1Sig.action, 'buy');
  assert.match(buy1Sig.reason, /BUY1/);
});

test('布林顶底 2.0 回测仅执行 -6.5% 兜底硬止损与 SELL1/SELL2，不触发通用移动止盈', () => {
  // 构造场景 A：BUY1 下轨抄底后一路阴跌，从未站上 0.5 或 1，必须由 -6.5% 兜底硬止损保护离场
  const seriesA = [10, 10, 10, 9.8, 9.2, 9.1, 9.0].map((close, idx) => ({
    date: dates[idx], open: close, high: close, low: close, close, volume: 100_000
  }));
  const factorsA = seriesA.map((_, idx) => ({
    subBars: seriesA.slice(0, idx + 1),
    subCloses: seriesA.slice(0, idx + 1).map(b => b.close),
    bollV2: {
      ready: true, obvReady: true, prevBollB: -0.05, bollB: idx === 1 ? 0.05 : -0.1,
      macd: 0.02, macdUp: true, obvUp: false,
      buy1: idx === 1, buy2: false, sell1: false, sell2: false
    }
  }));
  const resA = runBacktest({
    symbol, strategyId: 'boll_top_bottom_v2', initialCapital: 100_000, slippageRate: 0, minCommission: 0, commissionRate: 0,
    preparedMarket: { series: seriesA, factors: factorsA, benchmark: seriesA.slice(1).map(() => 1), warmup: 1 },
    includeTrace: true
  });
  assert.equal(resA.trades.length, 1);
  assert.match(resA.trades[0].reason, /-6\.5% 兜底硬止损/);

  // 构造场景 B：盈利 +15% 后高点回撤 -8%（超过通用 +8%/-7.5% 移动止盈线），但 BOLLB 仍在 0.8 未触发 SELL1/SELL2，不应被通用移动止盈提前洗出
  const pricesB = [10, 10, 10, 11.5, 10.55, 10.6, 10.7];
  const seriesB = pricesB.map((close, idx) => ({
    date: dates[idx], open: close, high: close, low: close, close, volume: 100_000
  }));
  const factorsB = seriesB.map((_, idx) => ({
    subBars: seriesB.slice(0, idx + 1),
    subCloses: seriesB.slice(0, idx + 1).map(b => b.close),
    bollV2: {
      ready: true, obvReady: true, prevBollB: 0.85, bollB: 0.8,
      macd: 0.1, macdUp: true, obvUp: true,
      buy1: idx === 1, buy2: false, sell1: false, sell2: false
    }
  }));
  const resB = runBacktest({
    symbol, strategyId: 'boll_top_bottom_v2', initialCapital: 100_000, slippageRate: 0, minCommission: 0, commissionRate: 0,
    preparedMarket: { series: seriesB, factors: factorsB, benchmark: seriesB.slice(1).map(() => 1), warmup: 1 }
  });
  assert.equal(resB.trades.length, 0);
  assert.ok(resB.openPosition && resB.openPosition.shares > 0);
});

test('布林顶底 2.0 实盘支持盘中实时触发买点，持仓浮亏 -6.5% 触发兜底硬止损且不挂通用移动止盈', () => {
  const { closes, vols, prevClose, currClose: livePrice } = makeBuy2Series();
  const liveBars = makeBars(closes, vols);
  const today = liveBars.at(-1).date;
  const yesterday = liveBars.at(-2).date;

  // 1) 空仓盘中实时触发 BUY2（marketHistoryLastDate 仍是昨日，今日为盘中实时柱）
  const flatWatch = { ...symbol, id: 'w1', name: '浦发银行', preferredStrategy: 'boll_top_bottom_v2', positionStatus: 'flat', decisionRevision: 1 };
  const liveBundle = {
    capturedAt: `${today}T10:30:00+08:00`,
    watchItem: flatWatch,
    quote: {
      name: '浦发银行', code: symbol.code, price: livePrice, open: prevClose, high: livePrice, low: prevClose,
      prevClose, pctChange: +((livePrice / prevClose - 1) * 100).toFixed(2), volume: 80_000,
      quoteDate: today, quoteObservedAt: Date.parse(`${today}T10:30:00+08:00`)
    },
    dailyKline: liveBars,
    strategyDailyKline: liveBars,
    dailyKlineAligned: true,
    marketHistoryLastDate: yesterday,
    announcements: []
  };
  const buySignal = analyzeTarget(liveBundle, { score: 65, action: 'hold', shKline: liveBars }, { buyThreshold: 70, sellThreshold: 32 });
  assert.ok(['buy', 'strong_buy'].includes(buySignal.action), `expected intraday buy, got ${buySignal.action}`);
  assert.ok(buySignal.reasons.some(r => r.includes('BUY2')));
  assert.ok(buySignal.risks.some(r => r.includes('盘中实时价')));

  // 2) 持仓浮亏 -7% 触发 -6.5% 兜底硬止损，且 levels.trailingStopPrice 为 null
  const holdWatch = {
    ...flatWatch, positionStatus: 'holding', holdingShares: 1000, costPrice: +(livePrice / 0.93).toFixed(3),
    peakPrice: +(livePrice * 1.15).toFixed(3), positionOpenedAt: `${dates[50]}T10:00:00+08:00`
  };
  const stopSignal = analyzeTarget({ ...liveBundle, watchItem: holdWatch }, { score: 65, action: 'hold', shKline: liveBars }, { buyThreshold: 70, sellThreshold: 32 });
  assert.ok(['sell', 'strong_sell'].includes(stopSignal.action));
  assert.ok(stopSignal.reasons.some(r => r.includes('兜底硬止损')));
  assert.equal(stopSignal.levels.trailingStopPrice, null);
});

test('HTTP 回测与策略绑定接口完整支持 boll_top_bottom_v2', async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-boll-v2-api-'));
  let app;
  t.after(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  const totalDays = 160;
  const barDates = dates.slice(0, totalDays);
  const latest = barDates.at(-1);
  const now = () => Date.parse(`${latest}T15:30:00+08:00`);
  const bars = barDates.map((date, idx) => {
    const close = +(10 + Math.sin(idx / 6) * 1.2 + idx * 0.025).toFixed(3);
    return { date, open: close, high: +(close * 1.01).toFixed(3), low: +(close * 0.99).toFixed(3), close, volume: 120_000 };
  });
  app = await startApp({
    root, port: 0, autoSchedule: false, autoDailyReview: false, dataEngine: 'simple',
    collectorFactory: (_sb, store) => ({
      now,
      lookupSymbol: async () => ({ name: '浦发银行', price: bars.at(-1).close, quoteDate: latest, quoteObservedAt: now() }),
      collectBacktestHistory: async sym => {
        const snapshot = finalizedTestHistory({ kind: sym.kind, raw: bars, adjusted: bars, priceRevision: 1,
          revisionDates: [], calendarRevisionDates: [], finalizedDate: latest, finalizedVendors: ['tencent', 'sina'] });
        store.publishMarketHistory(sym, snapshot, { sourceDomain: 'simple' });
        const sh = normalizeSymbol('SH000001', 'index');
        store.publishMarketHistory(sh, { ...snapshot, kind: 'index' }, { sourceDomain: 'simple' });
        const hs300 = normalizeSymbol('SH000300', 'index');
        store.publishMarketHistory(hs300, { ...snapshot, kind: 'index' }, { sourceDomain: 'simple' });
        const ver = marketHistoryVersion(store.readMarketHistory(sym.tencentCode));
        const bmVer = marketHistoryVersion(store.readMarketHistory(sh.tencentCode));
        const styleVer = marketHistoryVersion(store.readMarketHistory(hs300.tencentCode));
        return {
          symbol: sym, name: '浦发银行', bars, rawBars: bars, historyVersion: ver, benchmarkVersion: bmVer,
          historyEvidence: { marketDailyBars: bars, styleMarketDailyBars: bars },
          styleBenchmark: { benchmarkConfig: 'auto', requestedCode: 'sh000300', effectiveCode: 'sh000300', name: '沪深300', version: styleVer, available: true, fallbackUsed: false, archiveLimited: false }
        };
      }
    })
  });
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.slice('#session='.length) });
  headers.Authorization = 'Bearer ' + (await auth.json()).session;

  const state = await (await fetch(app.origin + '/api/state', { headers })).json();
  assert.ok(state.strategies.target.includes('boll_top_bottom_v2'));
  assert.equal(state.strategies.labels.boll_top_bottom_v2, '布林顶底 2.0');

  const btRes = await post('/api/backtest/run', { code: symbol.code, timeframe: 'day', days: 90 });
  const bt = await btRes.json();
  assert.equal(btRes.status, 200, bt.error);
  const bollResult = bt.results.find(r => r.strategyId === 'boll_top_bottom_v2');
  assert.ok(bollResult);
  assert.ok(bollResult.bindingToken);

  app.store.saveWatchItem({ ...symbol, name: '浦发银行', enabled: true });
  const bindRes = await post('/api/watchlist/strategy', {
    code: symbol.code, strategy: 'boll_top_bottom_v2',
    bindingToken: bollResult.bindingToken, historyVersion: bt.historyVersion, bindingRunId: bt.bindingRunId
  });
  assert.equal(bindRes.status, 200);
  assert.equal(app.store.findWatchBySecid(symbol.secid).preferredStrategy, 'boll_top_bottom_v2');
});
