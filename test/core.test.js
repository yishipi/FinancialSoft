import test from 'node:test';
import assert from 'node:assert/strict';
import { publishTestHistory, testHistoryLevels, testSignalLevels } from '../test-support/publishedHistory.js';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeMarket, analyzeTarget, getIntradayProgress } from '../src/analyzer.js';
import { BACKTEST_STRATEGIES, clampToExchangeLimits, compareAllStrategies, evaluateStrategySignal, getExchangeLimitPrices, isLimitDownPrice, isLimitUpPrice, runBacktest } from '../src/backtester.js';
import { nextCronTime, previewCron } from '../src/cron.js';
import { computeTechnicalSnapshot } from '../src/indicators.js';
import { AppError, normalizeSymbol } from '../src/input.js';
import { compareIntradayStrategies, isIntradayBarGap, runIntradayBacktest } from '../src/intradayBacktester.js';
import { MailService, shouldSendSignalAlert } from '../src/mailer.js';
import { filterCompletedDailyBars, startApp } from '../src/main.js';
import { parseIntradayBarRow, parseTencentQuoteDate, parseTencentQuotePayload, SandboxMarketCollector, syncLatestBar } from '../src/marketData.js';
import { NotificationService } from '../src/notifier.js';
import { BrowserSandboxRuntime, validateSafeHttpUrl } from '../src/sandbox.js';
import { computeHoldingPeakCandidate, MarketScanner } from '../src/scanner.js';
import { evaluateSignalScorecard, findCompletedBaseTradingDayIndex, summarizeScorecard } from '../src/scorecard.js';
import { scanSectorRotationRadar } from '../src/sectorRadar.js';
import { analyzeMarketShortTerm, analyzeTargetShortTerm } from '../src/shortTermEngine.js';
import {
  calcDTWAnalogues,
  calcDualThrust,
  calcKalmanTrend,
  calcOvernightIntraday,
  calcPairsSpread,
  calcRBreaker,
  calcRSRS,
  calcVwapZScore,
  detectMarketRegimeHMM,
  precomputeRSRSSeries,
  splitCompletedBars
} from '../src/shortTermMath.js';
import { DEFAULT_SETTINGS, FinancialStore } from '../src/store.js';
import { getMarketSession } from '../src/tradingClock.js';

function makeTrendBars(count = 70, startPrice = 10, step = 0.25, volume = 10000) {
  const bars = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = +(price + step).toFixed(3);
    const high = +(Math.max(open, close) + 0.15).toFixed(3);
    const low = +(Math.min(open, close) - 0.12).toFixed(3);
    bars.push({
      date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
      open,
      close,
      high,
      low,
      volume: i === count - 1 ? volume * 2 : volume,
      amount: close * volume * 100
    });
    price = close;
  }
  return bars;
}

test('normalizeSymbol handles A-share stocks, ETFs, and indices accurately', () => {
  assert.deepEqual(normalizeSymbol('600519'), { code: '600519', market: 'SH', secid: '1.600519', tencentCode: 'sh600519', kind: 'stock' });
  assert.deepEqual(normalizeSymbol('300750'), { code: '300750', market: 'SZ', secid: '0.300750', tencentCode: 'sz300750', kind: 'stock' });
  assert.deepEqual(normalizeSymbol('510300'), { code: '510300', market: 'SH', secid: '1.510300', tencentCode: 'sh510300', kind: 'etf' });
  assert.deepEqual(normalizeSymbol('SH000001'), { code: '000001', market: 'SH', secid: '1.000001', tencentCode: 'sh000001', kind: 'index' });
  assert.deepEqual(normalizeSymbol('000001.SZ'), { code: '000001', market: 'SZ', secid: '0.000001', tencentCode: 'sz000001', kind: 'stock' });
  assert.deepEqual(normalizeSymbol('0.920489'), normalizeSymbol('BJ920489'));
  assert.deepEqual(normalizeSymbol('0.430047'), normalizeSymbol('BJ430047'));
  assert.throws(() => normalizeSymbol('INVALID'));
});

test('tradingClock identifies morning, midday, afternoon, weekend and holiday sessions', () => {
  assert.equal(getMarketSession(Date.parse('2026-11-27T09:20:00+08:00')).phase, 'pre_open');
  assert.equal(getMarketSession(Date.parse('2026-11-27T10:15:00+08:00')).phase, 'morning');
  assert.equal(getMarketSession(Date.parse('2026-11-27T12:10:00+08:00')).phase, 'midday_break');
  assert.equal(getMarketSession(Date.parse('2026-11-27T14:30:00+08:00')).phase, 'afternoon');
  assert.equal(getMarketSession(Date.parse('2026-11-27T15:30:00+08:00')).phase, 'closed');
  assert.equal(getMarketSession(Date.parse('2026-11-28T10:30:00+08:00')).phase, 'weekend');
  assert.equal(getMarketSession(Date.parse('2026-11-27T10:30:00+08:00'), ['2026-11-27']).phase, 'holiday');
});

test('cron parser previews upcoming weekday trigger timestamps', () => {
  const preview = previewCron('10 15 * * 1-5', 3, Date.parse('2026-11-27T10:00:00+08:00'));
  assert.equal(preview.times.length, 3);
  assert.ok(nextCronTime('35 11 * * 1-5', Date.parse('2026-11-27T10:00:00+08:00')) > Date.parse('2026-11-27T10:00:00+08:00'));
  const from = new Date(2026, 10, 27, 16).getTime();
  assert.deepEqual(previewCron('10 15 */1 * mon', 3, from).times, previewCron('10 15 * * mon', 3, from).times);
});

test('syncLatestBar uses quoteDate and never fabricates duplicate bars on holidays/weekends', () => {
  assert.equal(parseTencentQuoteDate('20261127113000'), '2026-11-27');
  assert.equal(parseTencentQuoteDate('bad'), '');

  const bars = [
    { date: '2026-11-26', open: 10, close: 10.5, high: 10.6, low: 9.9, volume: 1000 },
    { date: '2026-11-27', open: 10.5, close: 10.8, high: 10.9, low: 10.4, volume: 1200 }
  ];
  // Same quoteDate updates in place without appending
  const updated = syncLatestBar(bars, { quoteDate: '2026-11-27', price: 11.1, high: 11.2, low: 10.4, volume: 1800 });
  assert.equal(updated.length, 2);
  assert.equal(updated[1].close, 11.1);

  // Missing quoteDate leaves bars untouched (no fabricated weekend bar)
  const untouched = syncLatestBar(bars, { quoteDate: '', price: 11.1 });
  assert.equal(untouched.length, 2);
  assert.equal(untouched[1].close, 10.8);

  // Newer trading day appends cleanly
  const appended = syncLatestBar(bars, { quoteDate: '2026-11-30', prevClose: 10.8, open: 11.1, price: 11.3, high: 11.4, low: 11.0, volume: 900 });
  assert.equal(appended.length, 3);
  assert.equal(appended[2].date, '2026-11-30');
});

test('getIntradayProgress pro-rates morning turnover and keeps full-day basis after close', () => {
  // 10:30 AM = 60/240 = 0.25 of trading day
  const morningProgress = getIntradayProgress('2026-11-27T10:30:00+08:00', '2026-11-27');
  assert.equal(morningProgress, 0.25);
  // After close = 1.0
  assert.equal(getIntradayProgress('2026-11-27T15:05:00+08:00', '2026-11-27'), 1);
  // Stale previous day quote on weekend/holiday = 1.0
  assert.equal(getIntradayProgress('2026-11-28T10:30:00+08:00', '2026-11-27'), 1);
});

test('validateSafeHttpUrl rejects flag injection and non-HTTP URLs', () => {
  assert.equal(validateSafeHttpUrl('https://quote.eastmoney.com/center/'), 'https://quote.eastmoney.com/center/');
  assert.equal(validateSafeHttpUrl('about:blank'), 'about:blank');
  assert.throws(() => validateSafeHttpUrl('--gpu-launcher=calc.exe'));
  assert.throws(() => validateSafeHttpUrl('file:///C:/Windows/System32/calc.exe'));
  assert.throws(() => validateSafeHttpUrl('javascript:alert(1)'));
});

test('frontend modules have zero inline style attributes for strict CSP compliance', async () => {
  const publicRoot = join(process.cwd(), 'public');
  const modules = (await readdir(publicRoot, { recursive: true })).filter(file => file.endsWith('.js'));
  for (const file of modules) {
    const source = await readFile(join(publicRoot, file), 'utf8');
    assert.equal(/\bstyle\s*=\s*["']/.test(source), false, `${file} must not contain inline style attributes`);
  }
});

test('indicators and multi-dimensional analyzer produce bullish buy, pro-rated morning volume, and stop-loss signals', () => {
  const upBars = makeTrendBars(75, 20, 0.3, 15000);
  const tech = computeTechnicalSnapshot(upBars);
  assert.ok(tech.ma5 > tech.ma10 && tech.ma10 > tech.ma20);
  assert.ok(tech.macd && tech.rsi14 != null && tech.kdj && tech.boll && tech.atr14 > 0);

  // At 10:30 AM (25% of day), 4200亿 cumulative turnover projects to 16800亿 full-day!
  const bullOverview = {
    capturedAt: '2026-11-27T10:30:00+08:00',
    marketDate: '2026-11-27',
    indices: [
      { code: '000001', name: '上证指数', price: 3450, pctChange: 1.85, amount: 1900e8, upCount: 1900, downCount: 300, flatCount: 60 },
      { code: '399001', name: '深证成指', price: 11200, pctChange: 2.3, amount: 2300e8, upCount: 2300, downCount: 450, flatCount: 80 }
    ],
    breadth: { upCount: 4200, downCount: 750, flatCount: 140, totalCount: 5090, upRatio: 84.8 },
    totalAmount: 4200e8,
    sectorQuoteVerified: true,
    topSectors: [
      { name: '半导体', pctChange: 4.5, mainNetInflow: 65e8 },
      { name: '软件开发', pctChange: 3.8, mainNetInflow: 42e8 },
      { name: '通信设备', pctChange: 3.2, mainNetInflow: 31e8 },
      { name: '证券', pctChange: 2.8, mainNetInflow: 52e8 }
    ],
    bottomSectors: [{ name: '煤炭', pctChange: -0.5, mainNetInflow: -3e8 }],
    shKline: upBars
  };

  const marketSig = analyzeMarket(bullOverview, DEFAULT_SETTINGS);
  assert.ok(marketSig.score >= 70, `expected bullish market score >= 70, got ${marketSig.score}`);
  assert.ok(marketSig.reasons.some(r => r.includes('折合全天约')), 'morning turnover should be pro-rated');

  const buyTarget = analyzeTarget({
    capturedAt: bullOverview.capturedAt,
    watchItem: { secid: '1.600519', code: '600519', name: '贵州茅台', kind: 'stock', targetBuyPrice: 45 },
    quote: {
      name: '贵州茅台', price: 42.5, pctChange: 3.4, volumeRatio: 2.1, turnoverRate: 1.8,
      mainNetInflow: 8.5e8, mainNetRatio: 11.2, peDynamic: 21.5, pb: 6.2
    },
    dailyKline: upBars,
    min30Kline: upBars.slice(-40),
    trends: { lastPrice: 42.5, avgPrice: 41.8, aboveAvgRatio: 85 },
    announcements: [{ title: '关于实施股份回购方案的公告', date: '2026-11-26' }]
  }, marketSig, DEFAULT_SETTINGS);

  assert.ok(buyTarget.score >= 70);
  assert.ok(['buy', 'strong_buy'].includes(buyTarget.action));

  const stopTarget = analyzeTarget({
    capturedAt: bullOverview.capturedAt,
    watchItem: { secid: '0.300750', code: '300750', name: '宁德时代', kind: 'stock', positionStatus: 'holding', holdingShares: 100, stopLossPrice: 200 },
    quote: { name: '宁德时代', price: 195, pctChange: -4.2, volumeRatio: 1.8, mainNetInflow: -5e8, mainNetRatio: -9.5, peDynamic: 24 },
    dailyKline: makeTrendBars(75, 250, -0.7, 15000),
    min30Kline: [],
    trends: { lastPrice: 195, avgPrice: 201, aboveAvgRatio: 15 },
    announcements: [{ title: '股东计划减持公司股份预披露公告', date: '2026-11-26' }]
  }, marketSig, DEFAULT_SETTINGS);

  assert.equal(stopTarget.action, 'strong_sell');
  assert.ok(stopTarget.risks.some(r => r.includes('止损线')));
});

test('shouldSendSignalAlert handles hold->buy re-entry, escalation, direction reversal, and retryAfter backoff', () => {
  const settings = { ...DEFAULT_SETTINGS, smtp: { ...DEFAULT_SETTINGS.smtp, enabled: true }, alertCooldownMinutes: 30 };
  const baseSignal = { targetKey: '1.600519', targetKind: 'stock', action: 'buy', score: 74 };

  assert.equal(shouldSendSignalAlert(baseSignal, null, settings, 1000).send, true);

  // Within cooldown, continuous buy suppressed
  const prevBuy = { lastAction: 'buy', lastScore: 74, lastAlertedAt: 1000, lastAlertAction: 'buy', retryAfter: 0 };
  assert.equal(shouldSendSignalAlert({ ...baseSignal, score: 76 }, prevBuy, settings, 1000 + 5 * 60_000).send, false);

  // Re-entry after returning to hold: sends once cooldown passes even with identical score!
  const prevHold = { lastAction: 'hold', lastScore: 74, lastAlertedAt: 1000, lastAlertAction: 'buy', retryAfter: 0 };
  assert.equal(shouldSendSignalAlert({ ...baseSignal, score: 74 }, prevHold, settings, 1000 + 35 * 60_000).send, true);

  // Escalation buy -> strong_buy bypasses cooldown
  assert.equal(shouldSendSignalAlert({ ...baseSignal, action: 'strong_buy', score: 85 }, prevBuy, settings, 1000 + 5 * 60_000).send, true);

  // Direction reversal buy -> sell bypasses cooldown
  assert.equal(shouldSendSignalAlert({ ...baseSignal, action: 'sell', score: 28 }, prevBuy, settings, 1000 + 5 * 60_000).send, true);

  // Failure backoff blocks sending until retryAfter expires
  const prevFailed = { lastAction: 'buy', lastScore: 74, lastAlertedAt: 0, lastAlertAction: '', retryAfter: 1000 + 5 * 60_000 };
  assert.equal(shouldSendSignalAlert(baseSignal, prevFailed, settings, 1000 + 60_000).send, false);
  assert.equal(shouldSendSignalAlert(baseSignal, prevFailed, settings, 1000 + 6 * 60_000).send, true);
});

test('HTTP /api/state, plaintext config.json, scan workflow, mail failure backoff, and resilient tick()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-test-'));
  const sentMails = [];
  let failSmtp = false;
  let failCollector = false;
  let llmCalls = 0;
  const upBars = makeTrendBars(75, 20, 0.3, 12000);
  const quoteDate = '2026-11-27';
  const quoteObservedAt = Date.parse(`${quoteDate}T14:00:00+08:00`);

  const mockCollector = () => ({
    now: () => quoteObservedAt,
    async collectMarketOverview() {
      if (failCollector) throw new Error('upstream 502');
      return {
        capturedAt: new Date(quoteObservedAt).toISOString(),
        marketDate: quoteDate,
        marketHistoryRevision: 0,
        marketHistoryLastDate: '2026-11-26',
        source: 'mock-sandbox',
        indices: [
          { code: '000001', name: '上证指数', price: 3420, pctChange: 1.6, amount: 7000e8, quoteDate, quoteObservedAt,
            breadthQuote: { price: 3420, quoteDate, quoteObservedAt, upCount: 1850, downCount: 350, flatCount: 50 } },
          { code: '399001', name: '深证成指', price: 11100, pctChange: 2.1, amount: 8800e8, quoteDate, quoteObservedAt,
            breadthQuote: { price: 11100, quoteDate, quoteObservedAt, upCount: 2200, downCount: 400, flatCount: 60 } }
        ],
        breadth: { coverage: { sh: true, sz: true }, upCount: 4050, downCount: 750, flatCount: 110, totalCount: 4910, upRatio: 84.4 },
        totalAmount: 15800e8,
        sectorQuoteVerified: true,
        topSectors: [
          { name: '半导体', pctChange: 4.1, mainNetInflow: 50e8 },
          { name: '消费电子', pctChange: 3.1, mainNetInflow: 30e8 },
          { name: '计算机', pctChange: 2.6, mainNetInflow: 22e8 },
          { name: '券商', pctChange: 2.2, mainNetInflow: 40e8 }
        ],
        bottomSectors: [{ name: '银行', pctChange: -0.2, mainNetInflow: -1e8 }],
        shKline: upBars
      };
    },
    async collectTargetBundle(watchItem) {
      return {
        capturedAt: new Date(quoteObservedAt).toISOString(),
        source: 'mock-sandbox',
        watchItem,
        ...testHistoryLevels(app.store, watchItem.tencentCode, quoteObservedAt),
        quote: {
          name: watchItem.name, price: 42.2, pctChange: 3.1, volumeRatio: 1.9, turnoverRate: 2.0,
          mainNetInflow: 4e8, mainNetRatio: 9.5, peDynamic: 19.5, pb: 3.5, quoteDate, quoteObservedAt
        },
        dailyKline: upBars,
        min30Kline: upBars.slice(-40),
        trends: { lastPrice: 42.2, avgPrice: 41.5, aboveAvgRatio: 82 },
        announcements: []
      };
    },
    async lookupSymbol(secid) {
      return { name: `测试标的${secid}`, price: 12.34, pctChange: 1.23, quoteDate, quoteObservedAt };
    },
    async probeSandbox(id) {
      return { id, ok: true, elapsedMs: 12, detail: 'mock ok' };
    }
  });

  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    collectorFactory: mockCollector,
    mailOptions: {
      createTransport: () => ({
        async sendMail(msg) {
          if (failSmtp) throw new Error('SMTP auth failed');
          sentMails.push(msg);
          return { messageId: 'mock-id' };
        }
      })
    },
    llmReviewer: async (signal) => {
      llmCalls++;
      return {
        model: 'mock-llm',
        reviewedAt: new Date().toISOString(),
        verdict: '赞同买入',
        summary: `${signal.targetName} 量价与大盘共振良好`,
        keyPoints: ['趋势多头', '主力净流入'],
        caution: '跌破 20 日线需严格止损'
      };
    }
  });

  try {
    publishTestHistory(app.store, 'sh000001', '2026-11-26');
    // 1. Plaintext config.json must exist in data directory
    const configPath = join(dir, 'config.json');
    assert.equal(existsSync(configPath), true);

    // 2. Unauthenticated /api/state must fail with 401
    const unauth = await fetch(`${app.origin}/api/state`);
    assert.equal(unauth.status, 401);

    // 3. Exchange one-time launch token for Bearer session
    const launchToken = new URL(app.launchUrl).hash.split('=')[1];
    const authRes = await fetch(`${app.origin}/api/session`, {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launchToken })
    });
    assert.equal(authRes.status, 200);
    const { session } = await authRes.json();

    // 4. Authenticated GET /api/state MUST return 200 with eastmoney first (Critical #1 regression)
    const stateRes = await fetch(`${app.origin}/api/state`, {
      headers: { Authorization: `Bearer ${session}` }
    });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.sandboxes[0].id, 'eastmoney');
    assert.equal(stateJson.settings.configFile, await realpath(configPath));

    const post = async (path, body = {}) => {
      const r = await fetch(`${app.origin}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: r.status, data: await r.json() };
    };

    // 5. Save SMTP + LLM to plaintext config.json and verify plaintext persisted on disk
    const savedCfg = await post('/api/settings/save', {
      scanOutsideTradingHours: true,
      buyThreshold: 60,
      smtp: { enabled: true, host: 'smtp.mock.local', port: 465, secure: true, user: 'bot@mock.local', pass: 'secret-plain', to: 'me@mock.local' },
      llm: { enabled: true, baseUrl: 'https://mock.llm/v1', apiKey: 'sk-plain', model: 'mock-llm', triggerOnAlert: true, timeoutSeconds: 15 }
    });
    assert.equal(savedCfg.status, 200);
    const diskConfig = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(diskConfig.smtp.pass, 'secret-plain');
    assert.equal(diskConfig.llm.apiKey, 'sk-plain');

    // 6. SMTP failure triggers exponential backoff and stops repeated LLM calls on next scan (High #3 regression)
    failSmtp = true;
    await post('/api/scan/now', {});
    const llmAfterFirstFail = llmCalls;
    assert.ok(llmAfterFirstFail >= 1);
    await post('/api/scan/now', {});
    assert.equal(llmCalls, llmAfterFirstFail, 'second scan during SMTP failure backoff must NOT invoke LLM again');

    // Re-saving SMTP clears failure backoff
    failSmtp = false;
    await post('/api/settings/save', {
      smtp: { enabled: true, host: 'smtp.mock.local', port: 465, secure: true, user: 'bot@mock.local', pass: '********', to: 'me@mock.local' }
    });

    // 7. Full scan sends alert emails WITH non-empty market summary background (Medium #1 regression)
    const scanOk = await post('/api/scan/now', {});
    assert.equal(scanOk.status, 200);
    assert.ok(scanOk.data.alertsSent >= 2);
    const stockMail = sentMails.find(m => m.subject.includes('贵州茅台') || m.subject.includes('沪深300ETF'));
    assert.ok(stockMail, 'expected at least one target email');
    assert.ok(stockMail.html.includes('大盘背景：') && !stockMail.html.includes('undefined'), 'target email must include market summary');
    assert.ok(stockMail.html.includes('AI 二次复核'));

    // 8. Scheduled scan failure inside tick() must NOT throw unhandled rejection (Critical #2 regression)
    failCollector = true;
    app.scanner.nextScanAt = 0;
    await app.scanner.tick();
    assert.match(app.scanner.lastError, /定时扫盘失败/);
    assert.ok(app.scanner.nextScanAt > Date.now());
    failCollector = false;

    // 9. Repeated scheduled scans with unchanged action do not flood signals history table (Medium #7 regression)
    const histBefore = app.store.recentSignals({ limit: 200 }).length;
    await app.scanner.scanNow({ trigger: 'scheduled' });
    await app.scanner.scanNow({ trigger: 'scheduled' });
    const histAfter = app.store.recentSignals({ limit: 200 }).length;
    assert.equal(histAfter, histBefore, 'unchanged scheduled scans within 30m should update latest snapshot without flooding signals history');

    // 10. Directory lock prevents second instance on same data directory
    await assert.rejects(() => startApp({ root: dir, port: 0, autoSchedule: false }), /正在由另一个/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Tier-1 and Tier-2 short-term mathematical algorithms and adaptive engine work accurately', () => {
  // Construct 140 realistic wavy bars with rising trend
  const bars = [];
  const bench = [];
  let p = 10;
  let bp = 3000;
  for (let i = 0; i < 140; i++) {
    const wave = Math.sin(i / 5) * 0.45 + 0.04;
    const open = +p.toFixed(3);
    const close = +(Math.max(2, p + wave)).toFixed(3);
    const high = +(Math.max(open, close) + 0.28 + (i % 4) * 0.05).toFixed(3);
    const low = +(Math.min(open, close) - 0.22).toFixed(3);
    const d = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    bars.push({ date: d, open, close, high, low, volume: 12000 + (i % 7) * 1000 });
    p = close;

    const bClose = +(bp + Math.sin(i / 5) * 35 + 4).toFixed(2);
    bench.push({ date: d, open: bp, close: bClose, high: Math.max(bp, bClose) + 20, low: Math.min(bp, bClose) - 20, volume: 5e7 });
    bp = bClose;
  }

  const rsrs = calcRSRS(bars, 18, 60);
  assert.ok(rsrs && Number.isFinite(rsrs.rightSkewScore) && rsrs.r2 >= 0 && rsrs.r2 <= 1);

  const rb = calcRBreaker(bars[bars.length - 2], bars[bars.length - 1].close, bars[bars.length - 1].high, bars[bars.length - 1].low);
  assert.ok(rb && rb.bBreak > rb.sSetup && rb.sSetup > rb.sEnter && rb.bEnter > rb.bSetup && rb.bSetup > rb.sBreak);

  const dt = calcDualThrust(bars, bars[bars.length - 1].open, bars[bars.length - 1].close);
  assert.ok(dt && dt.upper > dt.lower);

  const vwapZ = calcVwapZScore({
    avgPrice: 10.0,
    lastPrice: 10.3,
    points: Array.from({ length: 20 }, (_, i) => ({ time: `10${String(i).padStart(2, '0')}`, price: 10 + (i - 10) * 0.01, vwap: 10 }))
  }, 10.3);
  assert.ok(vwapZ && vwapZ.zScore > 2 && vwapZ.signal === 'overbought_t_sell');

  const ov = calcOvernightIntraday(bars, { prevClose: 10, open: 9.8, price: 10.05, high: 10.1, low: 9.75, volumeRatio: 1.6 });
  assert.equal(ov.signal, 'weak_to_strong');

  const hmm = detectMarketRegimeHMM(bars);
  assert.ok(['trend_up', 'range', 'downtrend'].includes(hmm.state));
  assert.ok(Math.abs(hmm.probabilities.trend_up + hmm.probabilities.range + hmm.probabilities.downtrend - 1) < 0.02);

  const kf = calcKalmanTrend(bars.map(b => b.close));
  assert.ok(kf && kf.filteredPrice > 0 && Number.isFinite(kf.velocityPct));

  const dtw = calcDTWAnalogues(bars, 12, 10);
  assert.ok(dtw && dtw.sampleCount >= 5 && dtw.next3d.winRate >= 0 && dtw.next3d.winRate <= 100);

  const pairs = calcPairsSpread(bars, bench, 45);
  assert.ok(pairs && Number.isFinite(pairs.zScore) && Number.isFinite(pairs.beta));

  const mSt = analyzeMarketShortTerm({ indices: [{ code: '000001', price: bp, open: bp, high: bp + 10, low: bp - 10 }], shKline: bench });
  assert.ok(mSt.regime && mSt.advice.includes('HMM'));

  const tSt = analyzeTargetShortTerm({
    dailyKline: bars,
    quote: { prevClose: bars[bars.length - 2].close, open: bars[bars.length - 1].open, price: bars[bars.length - 1].close, high: bars[bars.length - 1].high, low: bars[bars.length - 1].low },
    trends: { avgPrice: bars[bars.length - 1].close * 0.99, lastPrice: bars[bars.length - 1].close, points: [] }
  }, { shKline: bench }, DEFAULT_SETTINGS);
  assert.ok(tSt.score >= 0 && tSt.score <= 100 && tSt.t0Hint && tSt.algorithms.rsrs && tSt.algorithms.kalman);
});

test('local historical backtester enforces T+1, fees, and compares all 6 strategies including V3 asymmetric_reentry', () => {
  const bars = [];
  let price = 20;
  for (let i = 0; i < 220; i++) {
    // Alternating multi-week trends and pullbacks so strategies generate real round-trip trades
    const cycle = Math.sin(i / 14) * 0.65 + 0.03;
    const open = +price.toFixed(3);
    const close = +(Math.max(5, price + cycle)).toFixed(3);
    const high = +(Math.max(open, close) + 0.35).toFixed(3);
    const low = +(Math.min(open, close) - 0.3).toFixed(3);
    bars.push({
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      open,
      close,
      high,
      low,
      volume: 20000
    });
    price = close;
  }

  const single = runBacktest({ bars, symbol: { code: '600519', kind: 'stock' }, strategyId: 'asymmetric_reentry', initialCapital: 100_000 });
  assert.ok(single.equityCurve.length > 20);
  for (const t of single.trades) {
    assert.ok(t.holdDays >= 1, 'T+1 constraint: holdDays must be >= 1');
  }

  const comp = compareAllStrategies({ bars, symbol: { code: '600519', kind: 'stock' }, name: '测试标的' });
  assert.equal(comp.results.length, 9);
  assert.ok(comp.results.some(r => r.strategyId === 'market_vp_trend'));
  assert.ok(comp.results.some(r => r.strategyId === 'vp_mean_reversion'));
  assert.ok(comp.results.some(r => r.strategyId === 'asymmetric_reentry'));
  assert.ok(comp.results.some(r => r.strategyId === 'atr_vol_trend'));
  assert.ok(comp.bestStrategyId && comp.diagnosis.length > 10);
});

test('regression: HMM separation, splitCompletedBars, pairs NaN guard, high-price stock sizing, limit-down carry-over, and RSRS precompute', () => {
  // 1. splitCompletedBars avoids off-by-one before open / on holidays
  const sampleBars = [
    { date: '2026-11-25', open: 10, close: 10.2, high: 10.3, low: 9.9 },
    { date: '2026-11-26', open: 10.2, close: 10.5, high: 10.6, low: 10.1 }
  ];
  assert.equal(splitCompletedBars(sampleBars, '2026-11-27').length, 2);
  assert.equal(splitCompletedBars(sampleBars, '2026-11-26').length, 1);

  // 2. HMM separates uptrend, flat range, and sharp downtrend with calibrated confidence (>60%)
  const mkSeries = (fn) => Array.from({ length: 80 }, (_, i) => {
    const close = fn(i);
    return { date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`, open: close * 0.998, close, high: close * 1.01, low: close * 0.99, volume: 10000 };
  });
  const upHmm = detectMarketRegimeHMM(mkSeries(i => 10 * Math.pow(1.012, i) * (1 + (i % 2 ? 0.004 : -0.004))));
  const downHmm = detectMarketRegimeHMM(mkSeries(i => 50 * Math.pow(0.985, i) * (1 + (i % 2 ? 0.015 : -0.015))));
  const flatHmm = detectMarketRegimeHMM(mkSeries(i => 20 + Math.sin(i * 1.5) * 0.08));
  assert.equal(upHmm.state, 'trend_up');
  assert.ok(upHmm.confidence >= 60, `expected upHmm confidence >= 60, got ${upHmm.confidence}`);
  assert.equal(downHmm.state, 'downtrend');
  assert.ok(downHmm.confidence >= 60, `expected downHmm confidence >= 60, got ${downHmm.confidence}`);
  assert.equal(flatHmm.state, 'range');
  assert.ok(flatHmm.confidence >= 60, `expected flatHmm confidence >= 60, got ${flatHmm.confidence}`);

  // 3. Pairs spread halfLife never returns NaN even when residuals alternate sign (ar.beta <= -1)
  const oscTarget = Array.from({ length: 50 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), close: i % 2 === 0 ? 11 : 9 }));
  const flatBench = oscTarget.map(({ date }) => ({ date, close: 100 }));
  const pairsOsc = calcPairsSpread(oscTarget, flatBench, 45);
  assert.equal(pairsOsc, null, 'a constant benchmark cannot measure a spread');
  const mixedBench = flatBench.map((bar, i) => ({ ...bar, close: 100 + Math.sin(i / 3) }));
  const mixedPairs = calcPairsSpread(oscTarget, mixedBench, 45);
  assert.ok(mixedPairs && !Number.isNaN(mixedPairs.halfLife), 'halfLife must never be NaN');

  // 4. precomputeRSRSSeries matches calcRSRS at the end of series
  const wavy = mkSeries(i => 10 + Math.sin(i / 4) * 1.5 + i * 0.05);
  const pre = precomputeRSRSSeries(wavy, 18, 60);
  const direct = calcRSRS(wavy, 18, 60);
  assert.deepEqual(pre[wavy.length - 1], direct);

  // 5. High-priced stock orders stay in legal lots when available cash is too low.
  const highPriceBars = [];
  let hp = 1500;
  for (let i = 0; i < 180; i++) {
    const step = Math.sin(i / 10) * 45 + 2;
    const open = +hp.toFixed(2);
    const close = +(Math.max(800, hp + step)).toFixed(2);
    highPriceBars.push({
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      open,
      close,
      high: Math.max(open, close) + 18,
      low: Math.min(open, close) - 18,
      volume: 10000
    });
    hp = close;
  }
  const compHp = compareAllStrategies({ bars: highPriceBars, symbol: { code: '600519', kind: 'stock' }, name: '贵州茅台', initialCapital: 10_000 });
  assert.ok(compHp.sizingNote.includes('资金不足'));
  assert.ok(compHp.results.every(r => r.sizingMode === 'whole_lot' && r.tradeCount === 0 && !r.openPosition));

  // 6. Insufficient bars throws AppError(400), not generic 500 Error
  assert.throws(() => runBacktest({ bars: sampleBars, symbol: { code: '600519', kind: 'stock' } }), err => err instanceof AppError && err.status === 400);

  // 7. One-word limit-down carries sell order forward instead of silently dropping it
  const limitBars = [];
  for (let i = 0; i < 82; i++) {
    let open = 10, close = 10, high = 10.2, low = 9.8;
    if (i === 61) { open = 10.1; close = 10.5; high = 10.6; low = 10.0; }       // triggers dual_thrust break_up -> buys on i=62 open (10.5)
    else if (i >= 62 && i <= 65) { open = 10.5; close = 10.4; high = 10.6; low = 10.3; }
    else if (i === 66) { open = 10.3; close = 9.4; high = 10.3; low = 9.3; }   // -10.5% unrealized -> triggers stop-loss sell!
    else if (i === 67) { open = 8.46; close = 8.46; high = 8.46; low = 8.46; } // one-word limit-down (-10%, high==low) -> sell blocked, must carry over!
    else if (i === 68) { open = 8.4; close = 8.8; high = 8.9; low = 8.35; }    // opens tradable -> carried-over sell MUST execute!
    else if (i > 68) { open = 8.8; close = 8.8; high = 8.9; low = 8.7; }
    limitBars.push({
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      open, close, high, low, volume: 10000
    });
  }
  const limRes = runBacktest({ bars: limitBars, symbol: { code: '600000', kind: 'stock' }, strategyId: 'dual_thrust', initialCapital: 100_000 });
  assert.ok(limRes.trades.some(t => t.reason.includes('跌停顺延') && t.exitDate === limitBars[68].date), 'sell blocked by limit-down must carry over to next tradable day');
});

test('NotificationService dispatches Bark, WxPusher, PushPlus, ServerChan in parallel with partial-failure resilience', async () => {
  const store = new FinancialStore(':memory:');
  const calls = [];
  let failPushplus = false;

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    calls.push({ url, body });
    if (url.includes('pushplus') && failPushplus) {
      return { ok: false, status: 500, json: async () => ({ code: 500, msg: 'pushplus error' }) };
    }
    if (url.includes('wxpusher')) return { ok: true, status: 200, json: async () => ({ code: 1000, success: true }) };
    if (url.includes('sctapi.ftqq.com')) return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    return { ok: true, status: 200, json: async () => ({ code: 200, message: 'success' }) };
  };

  store.saveSettings({
    push: {
      bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKey: 'BARK_KEY_123', sound: 'bell', level: 'timeSensitive' },
      wxpusher: { enabled: true, appToken: 'AT_TEST', uids: 'UID_1,UID_2' },
      pushplus: { enabled: true, token: 'PP_TEST' },
      serverchan: { enabled: true, sendKey: 'SCT_TEST' }
    }
  });

  const mail = new MailService(store);
  const notifier = new NotificationService(store, mail, { fetchImpl: mockFetch });
  assert.deepEqual(notifier.enabledChannels(), ['bark', 'wxpusher', 'pushplus', 'serverchan']);

  // Trigger shouldSendSignalAlert when only Bark/WeChat is enabled (SMTP disabled)
  const alertDecision = shouldSendSignalAlert(
    { targetKey: '1.510300', targetKind: 'etf', action: 'buy', score: 76 },
    null,
    store.settings(),
    Date.now()
  );
  assert.equal(alertDecision.send, true);

  // Partial failure: pushplus fails, other 3 succeed -> overall sent: true
  failPushplus = true;
  const sig = {
    targetKey: '1.510300', targetName: '沪深300ETF (510300)', price: 4.12, pctChange: 1.8,
    score: 78, action: 'buy', actionLabel: '建议买入', reasons: ['RSRS 右偏突破'], risks: [], levels: {}
  };
  const res = await notifier.sendSignal(sig, null, '测试信号');
  assert.equal(res.sent, true);
  assert.deepEqual(res.channels.sort(), ['bark', 'serverchan', 'wxpusher']);
  assert.equal(res.failed.length, 1);

  const logs = store.recentEmailLogs(10);
  assert.equal(logs.length, 4);
  assert.ok(logs.some(l => l.channel === 'bark' && l.status === 'sent'));
  assert.ok(logs.some(l => l.channel === 'pushplus' && l.status === 'failed'));

  // Test single-channel test endpoint helper
  const barkTest = await notifier.testChannel('bark', { deviceKey: 'BARK_KEY_123' });
  assert.equal(barkTest.ok, true);
  assert.ok(calls.some(c => c.url === 'https://api.day.app/push' && c.body.device_key === 'BARK_KEY_123'));

  store.close();
});

test('Position ledger trailing-stop, post-sell dual-path reentry radar, per-target strategy binding, ETF radar & scorecard', async () => {
  const upBars = makeTrendBars(80, 10, 0.22, 15000);
  const marketSig = { score: 65, action: 'hold', pctChange: 0.5 };

  // 1. Holding with peakPrice -> trailing stop triggers sell when price retraces >= 7.5% from peak (after >= +8% maxGain)
  const trailingSig = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: {
      secid: '1.512480', code: '512480', name: '半导体ETF', kind: 'etf',
      preferredStrategy: 'asymmetric_reentry', positionStatus: 'holding',
      costPrice: 1.0, peakPrice: 1.15
    },
    quote: { name: '半导体ETF', price: 1.05, high: 1.06, pctChange: -1.5, volumeRatio: 1.1 },
    dailyKline: upBars,
    min30Kline: [],
    trends: null,
    announcements: []
  }, marketSig, DEFAULT_SETTINGS);
  assert.equal(trailingSig.levels.activeStrategy, 'asymmetric_reentry');
  assert.ok(trailingSig.levels.trailingStopPrice > 1.05);
  assert.equal(trailingSig.action, 'sell');
  assert.ok(trailingSig.reasons.some(r => r.includes('移动追踪止盈')));

  // 2. Sold-watch dip reentry: price <= -3% below lastSellPrice in non-downtrend & oversold
  const flatBars = Array.from({ length: 80 }, (_, i) => {
    const close = +(19.38 + Math.sin(i * 1.5) * 0.08).toFixed(3);
    return { date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, open: close, close, high: close + 0.12, low: close - 0.12, volume: 10000 };
  });
  flatBars[flatBars.length - 1] = { ...flatBars[flatBars.length - 1], open: 19.32, close: 19.28, high: 19.35, low: 19.25 };
  const dipReentry = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: {
      secid: '1.510300', code: '510300', name: '沪深300ETF', kind: 'etf',
      preferredStrategy: 'auto', positionStatus: 'sold_watch', lastSellPrice: 20.0
    },
    quote: { name: '沪深300ETF', price: 19.28, high: 19.35, low: 19.25, pctChange: -0.2, volumeRatio: 0.9 },
    dailyKline: flatBars,
    min30Kline: [],
    trends: null,
    announcements: []
  }, marketSig, DEFAULT_SETTINGS);
  assert.equal(dipReentry.levels.reentryHint?.type, 'dip_reentry');
  assert.ok(dipReentry.score >= DEFAULT_SETTINGS.buyThreshold);

  // 2b. Sold-watch knife-catching guard: during downtrend, do NOT trigger dip_reentry
  const crashBars = makeTrendBars(80, 30, -0.18, 12000);
  const crashReentry = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: {
      secid: '1.510300', code: '510300', name: '沪深300ETF', kind: 'etf',
      preferredStrategy: 'auto', positionStatus: 'sold_watch', lastSellPrice: 20.0
    },
    quote: { name: '沪深300ETF', price: 15.8, high: 16.0, low: 15.7, pctChange: -2.1, volumeRatio: 1.4 },
    dailyKline: crashBars,
    min30Kline: [],
    trends: null,
    announcements: []
  }, marketSig, DEFAULT_SETTINGS);
  assert.equal(crashReentry.levels.reentryHint?.type, 'waiting');
  assert.match(crashReentry.levels.reentryHint?.label || '', /不接飞刀/);

  // 3. Sector Rotation Radar & Signal Scorecard
  const store = new FinancialStore(':memory:');
  const mkBars = (base, step) => Array.from({ length: 90 }, (_, i) => {
    const c = +(base + i * step + Math.sin(i / 3) * 0.05).toFixed(3);
    const d = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    return { date: d, open: c * 0.995, close: c, high: c * 1.012, low: c * 0.988, volume: 20000 };
  });
  const mockCollector = {
    now: () => Date.parse('2026-03-31T15:00:00+08:00'),
    async lookupSymbol(secid) {
      assert.equal(secid, '1.515050');
      return { name: '通信ETF', price: 2.8, quoteDate: '2026-03-31', quoteObservedAt: this.now() };
    },
    async collectBatchQuotes(syms) {
      const m = new Map();
      for (const s of syms) {
        m.set(s.tencentCode, {
          name: s.code,
          price: s.code === '515050' ? 2.8 : 1.5,
          pctChange: s.code === '515050' ? 3.2 : 0.2,
          quoteDate: '2026-03-31'
        });
      }
      return m;
    },
    async collectDailyView(sym) {
      const bars = sym.code === '515050' ? mkBars(1.0, 0.02) : mkBars(1.5, 0.001);
      return { bars, aligned: true, marketHistoryRevision: publishTestHistory(store, sym.tencentCode, '2026-03-30'),
        marketHistoryLastDate: '2026-03-30',
        quote: { price: bars.at(-1).close, quoteDate: '2026-03-31', quoteObservedAt: this.now() } };
    }
  };
  const radar = await scanSectorRotationRadar(mockCollector, store);
  assert.equal(radar.scannedCount, 18);
  assert.equal(radar.leaders[0].code, '515050');
  assert.equal(store.latestRadarSnapshot().leaders[0].code, '515050');

  // Scorecard: insert 1 historical buy (price rises) and 1 historical sell (price drops)
  const scBars = mkBars(10, 0.2); // steady uptrend
  const downBars = mkBars(20, -0.2); // steady downtrend
  store.saveSignalHistory({
    targetKey: '1.515050', targetName: '通信ETF', targetKind: 'etf',
    capturedAt: `${scBars[20].date}T10:30:00+08:00`, price: scBars[20].close, pctChange: 1.5,
    score: 76, action: 'buy', actionLabel: '建议买入', confidence: 82,
    dimensions: [], reasons: ['测试买点'], risks: []
  });
  store.saveSignalHistory({
    targetKey: '1.512800', targetName: '银行ETF', targetKind: 'etf',
    capturedAt: `${downBars[20].date}T10:30:00+08:00`, price: downBars[20].close, pctChange: -1.2,
    score: 26, action: 'sell', actionLabel: '建议卖出', confidence: 80,
    dimensions: [], reasons: ['测试卖点'], risks: []
  });
  const scCollector = {
    async collectDailyKline(sym) {
      return sym.code === '515050' ? scBars : downBars;
    }
  };
  const scRes = await evaluateSignalScorecard(store, scCollector);
  assert.equal(scRes.updatedCount, 2);
  assert.equal(scRes.buyStats.d3.winRate, 100);
  assert.equal(scRes.sellStats.d3.winRate, 100);
  assert.equal(summarizeScorecard(store).perTarget.length, 2);

  // 4. API endpoints for /api/watchlist/strategy, /api/watchlist/position, /api/push/test
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-v3-api-'));
  const pushed = [];
  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    collectorFactory: () => mockCollector,
    notifyOptions: {
      fetchImpl: async (url, init) => {
        pushed.push({ url, body: JSON.parse(init.body || '{}') });
        return { ok: true, status: 200, json: async () => ({ code: 200, message: 'ok' }) };
      }
    }
  });
  try {
    const launchToken = new URL(app.launchUrl).hash.split('=')[1];
    const { session } = await (await fetch(`${app.origin}/api/session`, {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launchToken })
    })).json();
    const post = async (path, body = {}) => {
      const r = await fetch(`${app.origin}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: r.status, data: await r.json() };
    };

    const bindRes = await post('/api/watchlist/strategy', { code: '515050', kind: 'etf', name: '通信ETF', strategy: 'asymmetric_reentry' });
    assert.equal(bindRes.status, 200);
    assert.equal(bindRes.data.preferredStrategy, 'asymmetric_reentry');

    const posRes = await post('/api/watchlist/position', { id: bindRes.data.id, decisionRevision: bindRes.data.decisionRevision,
      positionStatus: 'holding', costPrice: 1.5, holdingShares: 1000 });
    assert.equal(posRes.status, 200);
    assert.equal(posRes.data.positionStatus, 'holding');
    assert.equal(posRes.data.peakPrice, 1.5);

    await post('/api/settings/save', {
      strategyMode: 'asymmetric_reentry',
      push: { bark: { enabled: true, deviceKey: 'SECRET_BARK' } }
    });
    // Testing with masked ******** must resolve real SECRET_BARK
    const testPush = await post('/api/push/test', { channel: 'bark', config: { deviceKey: '********' } });
    assert.equal(testPush.status, 200);
    assert.ok(pushed.some(p => p.body.device_key === 'SECRET_BARK'));
    const state = await fetch(`${app.origin}/api/state`, { headers: { Authorization: `Bearer ${session}` } }).then(r => r.json());
    assert.deepEqual(state.enabledChannels, ['bark']);
    const sentBeforeSummary = pushed.length;
    const emptySummary = await post('/api/mail/summary');
    assert.equal(emptySummary.status, 409);
    assert.equal(pushed.length, sentBeforeSummary);
    assert.ok(state.strategies.target.includes('rsrs'));
    assert.ok(!state.strategies.global.includes('rsrs'));

    const id = bindRes.data.id;
    const peak = await post('/api/watchlist/position', { id, decisionRevision: posRes.data.decisionRevision, positionStatus: 'holding', peakPrice: 1.8 });
    const edited = await post('/api/watchlist/save', {
      id, decisionRevision: peak.data.decisionRevision, code: '515050', kind: 'etf', name: '通信ETF', positionStatus: 'holding', trimmedOnce: true
    });
    assert.equal(edited.data.costPrice, 1.5);
    assert.equal(edited.data.holdingShares, 1000);
    assert.equal(edited.data.peakPrice, 1.8);
    assert.equal(edited.data.positionOpenedAt, posRes.data.positionOpenedAt);
    const sold = await post('/api/watchlist/position', { id, decisionRevision: edited.data.decisionRevision,
      positionStatus: 'sold_watch', lastSellPrice: 1.7 });
    assert.equal(sold.data.holdingShares, null);
    assert.equal(sold.data.peakPrice, null);
    assert.equal(Boolean(sold.data.trimmedOnce), false);
    assert.ok(sold.data.lastSellAt);
    const stale = await post('/api/watchlist/save', {
      id, decisionRevision: edited.data.decisionRevision, code: '515050', kind: 'etf', name: '通信ETF', positionStatus: 'holding', note: '旧表单'
    });
    assert.equal(stale.status, 409);
    assert.equal(app.store.watchItem(id).lastSellPrice, 1.7);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    store.close();
  }
});

test('同一标的并发推送只发送一次，发送完成后才判断后续冷却', async () => {
  const store = new FinancialStore(':memory:');
  let sends = 0;
  const gate = Promise.withResolvers();
  try {
    const date = '2026-11-27';
    const now = Date.parse(date + 'T10:00:00+08:00');
    const scanner = new MarketScanner(store, {}, { now: () => now }, {
      async sendSignal() {
        sends++;
        await gate.promise;
        return { sent: true };
      }
    });
    store.saveSettings({ smtp: { enabled: true }, alertOnWatchlistSignal: true });
    const item = store.saveWatchItem({ ...normalizeSymbol('sh600000'), name: '并发测试' });
    const base = {
      targetKey: item.secid, targetKind: 'stock', targetName: '并发测试', capturedAt: new Date(now).toISOString(),
      price: 10, levels: testSignalLevels(store, item, now, date),
      score: 77, action: 'buy', actionLabel: '买入', confidence: 80, dimensions: [], reasons: [], risks: []
    };
    const first = store.recordSignal(base, { forceHistory: true });
    const pushing = scanner.maybeAlert(first, null);
    const second = store.recordSignal({ ...base, score: 78 }, { forceHistory: true });
    const inFlight = [pushing, scanner.maybeAlert(second, null)];
    await Promise.resolve();
    assert.equal(sends, 1);
    gate.resolve();
    assert.deepEqual(await Promise.all(inFlight), [true, false]);
    assert.equal(sends, 1);
  } finally {
    gate.resolve();
    store.close();
  }
});

test('Multi-timeframe intraday backtester enforces T+1 lock and SQLite minute-bar archive deduplicates cleanly', () => {
  // 1. parseIntradayBarRow + SQLite archive deduplication
  const parsed = parseIntradayBarRow(['202611271430', '4.10', '4.15', '4.18', '4.08', '50000']);
  assert.deepEqual(parsed, { ts: '2026-11-27 14:30', date: '2026-11-27', time: '14:30', open: 4.1, close: 4.15, high: 4.18, low: 4.08, volume: 50000 });

  const store = new FinancialStore(':memory:');
  const intradayBars = [];
  const dailyBars = [];
  let price = 10;
  const times = ['10:30', '11:30', '14:00', '15:00'];
  for (let d = 0; d < 75; d++) {
    const date = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
    const dayOpen = price;
    let dayHigh = -Infinity;
    let dayLow = Infinity;
    for (let k = 0; k < times.length; k++) {
      const idx = d * 4 + k;
      const delta = Math.sin(idx / 7) * 0.18 + 0.012;
      const open = +price.toFixed(3);
      const close = +(Math.max(4, price + delta)).toFixed(3);
      const high = +(Math.max(open, close) + 0.08).toFixed(3);
      const low = +(Math.min(open, close) - 0.07).toFixed(3);
      dayHigh = Math.max(dayHigh, high);
      dayLow = Math.min(dayLow, low);
      intradayBars.push({ ts: `${date} ${times[k]}`, date, time: times[k], open, close, high, low, volume: 15000 });
      price = close;
    }
    dailyBars.push({ date, open: dayOpen, close: price, high: dayHigh, low: dayLow, volume: 60000 });
  }

  store.upsertIntradayBars('1.510300', 'm60', intradayBars.slice(0, 150));
  store.upsertIntradayBars('1.510300', 'm60', intradayBars.slice(100)); // overlapping upsert must dedupe cleanly
  const restored = store.listIntradayBars('1.510300', 'm60', 1000);
  assert.equal(restored.length, intradayBars.length);
  const stats = store.intradayArchiveStats('1.510300', 'm60');
  assert.equal(stats.count, intradayBars.length);
  assert.equal(stats.tradingDays, 75);

  const comp = compareIntradayStrategies({
    intradayBars: restored,
    dailyBars,
    symbol: { code: '510300', kind: 'etf' },
    name: '沪深300ETF',
    timeframe: 'm60',
    archiveStats: stats
  });
  assert.equal(comp.results.length, 4);
  assert.ok(comp.bestStrategyId && comp.diagnosis.includes('60分钟K'));
  for (const r of comp.results) {
    for (const t of r.trades) {
      assert.ok(t.exitDay > t.entryDay, `T+1 violation: bought ${t.entryDay}, sold ${t.exitDay}`);
      assert.ok(t.holdDays >= 1);
    }
  }
  store.close();
});

test('P1 review regressions: zero open-execution/sizing lookahead, intraday limits, strict OOS holdout, reentry/peak/scorecard/snapshot/sleep guards', async () => {
  // P1 #1: Changing only bar.low on a limit-up open day must NOT flip a blocked buy into an open fill
  const mkLimitUpDay = (lowVal) => {
    const arr = [];
    for (let i = 0; i < 80; i++) {
      let open = 10, close = 10, high = 10.2, low = 9.8;
      if (i === 61) { open = 10.1; close = 10.5; high = 10.6; low = 10.0; }
      else if (i === 62) { open = 11.55; close = 11.55; high = 11.55; low = lowVal; } // +10% limit-up open
      else if (i > 62) { open = 11.55; close = 11.55; high = 11.6; low = 11.5; }
      arr.push({ date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), open, close, high, low, volume: 10000 });
    }
    return arr;
  };
  const luLocked = runBacktest({ bars: mkLimitUpDay(11.55), symbol: { code: '600000', kind: 'stock' }, strategyId: 'dual_thrust' });
  const luOpened = runBacktest({ bars: mkLimitUpDay(10.8), symbol: { code: '600000', kind: 'stock' }, strategyId: 'dual_thrust' });
  assert.equal(luLocked.openPosition, null);
  assert.equal(luOpened.openPosition, null, 'open fill decision must not depend on post-close intraday low');

  // P1 #2: Changing only final bar price must NOT alter earlier trade share sizing (no future max-price lookahead)
  const mkSizingSeries = (lastPrice) => {
    const arr = [];
    let p = 10;
    for (let i = 0; i < 160; i++) {
      const cyc = Math.sin(i / 10) * 0.5 + 0.05;
      const open = +p.toFixed(3);
      const close = +(Math.max(4, p + cyc)).toFixed(3);
      arr.push({ date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), open, close, high: Math.max(open, close) + 0.2, low: Math.min(open, close) - 0.2, volume: 15000 });
      p = close;
    }
    arr[arr.length - 1] = { ...arr[arr.length - 1], open: lastPrice, close: lastPrice, high: lastPrice, low: lastPrice };
    return arr;
  };
  const s1 = runBacktest({ bars: mkSizingSeries(12), symbol: { code: '600000', kind: 'stock' }, strategyId: 'rsrs', initialCapital: 100_000 });
  const s2 = runBacktest({ bars: mkSizingSeries(5000), symbol: { code: '600000', kind: 'stock' }, strategyId: 'rsrs', initialCapital: 100_000 });
  assert.equal(s1.trades[0]?.netPnl, s2.trades[0]?.netPnl, 'final day price must never alter earlier trade sizing');

  // P1 #4: Intraday backtester blocks buy on limit-up open and carries over sell on limit-down open
  const intraBars = [];
  const times = ['10:30', '11:30', '14:00', '15:00'];
  for (let d = 0; d < 25; d++) {
    const date = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
    for (let k = 0; k < 4; k++) {
      let o = 10, c = 10, h = 10.1, l = 9.9;
      if (d === 10 && k === 3) { o = 10.1; c = 10.5; h = 10.55; l = 10.05; }
      else if (d === 11) { o = 11.55; c = 11.55; h = 11.55; l = 11.55; } // limit-up (+10%)
      intraBars.push({ ts: `${date} ${times[k]}`, date, time: times[k], open: o, close: c, high: h, low: l, volume: 10000 });
    }
  }
  const intraLu = runIntradayBacktest({ intradayBars: intraBars, symbol: { code: '600000', kind: 'stock' }, strategyId: 'mtf_breakout' });
  assert.equal(intraLu.trades.some(t => t.entryDate.startsWith('2026-01-12')), false, 'intraday must not buy at limit-up open');

  // P1 #5: Strict hold-out OOS — modifying trailing OOS bars must NOT change bestStrategyId ranking
  const oosBars = mkSizingSeries(15);
  const compBase = compareAllStrategies({ bars: oosBars, symbol: { code: '600000', kind: 'stock' }, name: 'Test' });
  const oosAltered = oosBars.map((b, idx) => idx > 140 ? { ...b, open: b.open * 1.4, close: b.close * 1.4, high: b.high * 1.4, low: b.low * 1.4 } : b);
  const compAltered = compareAllStrategies({ bars: oosAltered, symbol: { code: '600000', kind: 'stock' }, name: 'Test' });
  assert.equal(compBase.bestStrategyId, compAltered.bestStrategyId, 'OOS tail must not influence in-sample bestStrategyId');

  // P1 #7: Missing dailyKline must NEVER trigger dip_reentry buy
  const noDailyReentry = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: { secid: '1.600000', code: '600000', name: '无日K测试', kind: 'stock', positionStatus: 'sold_watch', lastSellPrice: 10 },
    quote: { name: '无日K测试', price: 9.6, pctChange: -4.0 },
    dailyKline: [],
    min30Kline: [],
    trends: null,
    announcements: []
  }, { score: 50, action: 'hold', pctChange: 0 }, DEFAULT_SETTINGS);
  assert.equal(noDailyReentry.levels.reentryHint?.type, 'waiting');
  assert.ok(noDailyReentry.score < DEFAULT_SETTINGS.buyThreshold);

  // P1 #8: Same-day entry & stale next-day pre-open quote must NOT absorb pre-entry intraday high into peakPrice
  const sameDayPeak = computeHoldingPeakCandidate(
    { positionStatus: 'holding', positionOpenedAt: '2026-11-27T14:00:00+08:00' },
    { price: 10.0, high: 11.0, quoteDate: '2026-11-27' }
  );
  assert.equal(sameDayPeak, 10.0);
  const staleNextMorningPeak = computeHoldingPeakCandidate(
    { positionStatus: 'holding', positionOpenedAt: '2026-11-26T14:00:00+08:00' },
    { price: 10.0, high: 11.0, quoteDate: '2026-11-26' }
  );
  assert.equal(staleNextMorningPeak, 10.0, 'next morning stale quote from yesterday must not include yesterday high');
  const nextDayPeak = computeHoldingPeakCandidate(
    { positionStatus: 'holding', positionOpenedAt: '2026-11-26T14:00:00+08:00' },
    { price: 10.0, high: 11.0, quoteDate: '2026-11-27' }
  );
  assert.equal(nextDayPeak, 11.0);
  const sameDaySig = analyzeTarget({
    capturedAt: '2026-11-27T14:15:00+08:00',
    watchItem: { secid: '1.600000', code: '600000', name: '当日建仓', kind: 'stock', positionStatus: 'holding', costPrice: 10.0, peakPrice: 10.0, positionOpenedAt: '2026-11-27T14:00:00+08:00' },
    quote: { name: '当日建仓', price: 10.0, high: 11.0, pctChange: 0 },
    dailyKline: makeTrendBars(75, 10, 0.01, 10000),
    min30Kline: [],
    trends: null,
    announcements: []
  }, { score: 55, action: 'hold', pctChange: 0 }, DEFAULT_SETTINGS);
  assert.equal(sameDaySig.levels.peakPrice, 10.0);
  assert.equal(sameDaySig.levels.trailingStopPrice, null);

  // P1 #9 & P2 #24: Scorecard ignores today's unfinished intraday bar and aligns Saturday scan to Friday base day
  const store = new FinancialStore(':memory:');
  store.saveSignalHistory({
    targetKey: '1.510300', targetName: '沪深300ETF', targetKind: 'etf',
    capturedAt: '2026-11-21T11:00:00+08:00', // Saturday!
    price: 10.0, pctChange: 0, score: 75, action: 'buy', actionLabel: '建议买入', confidence: 80,
    dimensions: [], reasons: ['周末扫描'], risks: []
  });
  const scBars = [
    { date: '2026-11-20', open: 10, close: 10.0, high: 10.1, low: 9.9, volume: 1000 }, // Friday (base T)
    { date: '2026-11-23', open: 10, close: 11.0, high: 11.1, low: 10.0, volume: 1000 }, // Monday (T+1 = +10%)
    { date: '2026-11-24', open: 11, close: 12.0, high: 12.1, low: 11.0, volume: 1000 }  // Tuesday (T+2 = +20%)
  ];
  assert.equal(findCompletedBaseTradingDayIndex(scBars, '2026-11-21'), 0);
  // Evaluating at Monday 11:00 (before close) must NOT permanently freeze Monday's intraday bar!
  const beforeClose = await evaluateSignalScorecard(store, { async collectDailyKline() { return scBars.slice(0, 2); } }, { nowMs: Date.parse('2026-11-23T11:00:00+08:00') });
  assert.equal(beforeClose.updatedCount, 0);
  // Evaluating at Monday 15:10 (after close) records true Monday T+1 (+10%), not Tuesday (+20%)!
  const afterClose = await evaluateSignalScorecard(store, { async collectDailyKline() { return scBars; } }, { nowMs: Date.parse('2026-11-23T15:10:00+08:00') });
  assert.equal(afterClose.updatedCount, 1);
  assert.equal(afterClose.buyStats.d1.avgReturn, 10);

  // P1 #10 + Round-2 P1 #1: Live snapshot and immutable history archive stay independent (75 min -> 3 archives, history price/Scorecard never overwritten)
  const sig1 = store.recordSignal({
    targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
    capturedAt: '2026-11-27T10:00:00+08:00', price: 10, pctChange: 1, score: 74,
    action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['旧理由'], risks: []
  }, { forceHistory: true });
  store.updateSignalEvaluation(sig1.id, { evalRet1d: 5, evalRet3d: null, evalRet5d: null });
  const sig2 = store.recordSignal({
    targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
    capturedAt: '2026-11-27T10:05:00+08:00', price: 11, pctChange: 5, score: 78,
    action: 'buy', actionLabel: '建议买入', confidence: 85, dimensions: [], reasons: ['新理由'], risks: []
  }, { forceHistory: false });
  assert.notEqual(sig2.id, sig1.id);
  assert.equal(store.getSignal(sig2.id).price, 11);
  assert.equal(store.getSignal(sig2.id).reasons[0], '新理由');
  // Historical row sig1 must remain completely untouched (price 10 & evalRet1d 5)
  assert.equal(store.getSignal(sig1.id).price, 10);
  assert.equal(store.getSignal(sig1.id).evalRet1d, 5);
  // Continuing same-action scans across 75 minutes must produce new historical archives at >=30m and >=60m
  store.recordSignal({
    targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
    capturedAt: '2026-11-27T10:35:00+08:00', price: 12, pctChange: 6, score: 79,
    action: 'buy', actionLabel: '建议买入', confidence: 85, dimensions: [], reasons: ['35分归档'], risks: []
  }, { forceHistory: false });
  store.recordSignal({
    targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
    capturedAt: '2026-11-27T11:10:00+08:00', price: 13, pctChange: 7, score: 80,
    action: 'buy', actionLabel: '建议买入', confidence: 85, dimensions: [], reasons: ['70分归档'], risks: []
  }, { forceHistory: false });
  assert.equal(store.recentSignals({ targetKey: '1.600519', limit: 20 }).length, 3);

  // P1 #12: sleepResident must NOT close an active busy sandbox
  const rt = new BrowserSandboxRuntime(join(tmpdir(), 'finsoft-rt-test'));
  let closed = false;
  rt.residents.set('eastmoney', { id: 'eastmoney', context: { async close() { closed = true; } }, page: { isClosed: () => false }, closing: false });
  rt.busy.set('eastmoney', { kind: 'collecting', done: Promise.resolve() });
  assert.equal(await rt.sleepResident('eastmoney'), false);
  assert.equal(closed, false);
  rt.busy.delete('eastmoney');
  assert.equal(await rt.sleepResident('eastmoney'), true);
  assert.equal(closed, true);

  store.close();
});

test('P2 review regressions: RSRS 60-window, HMM log-space, DTW non-overlap, kalman_dtw, ADF pairs, quote/threshold/weak-market/notify/cooldown/probe', async () => {
  // P2 #13: Non-constant-slope series -> calcRSRS must match precomputeRSRSSeries exactly (both 60 slopes)
  const variedBars = Array.from({ length: 120 }, (_, i) => {
    const low = 10 + Math.sin(i / 3) * 1.4 + i * 0.03;
    const spread = 0.3 + ((i * 7) % 13) * 0.08 + Math.cos(i / 5) * 0.15;
    const high = low + Math.max(0.1, spread);
    return { date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), open: low + 0.1, close: high - 0.05, high, low, volume: 10000 };
  });
  assert.deepEqual(calcRSRS(variedBars, 18, 60), precomputeRSRSSeries(variedBars, 18, 60).at(-1));

  // P2 #14: Extreme consecutive +2%/day rally must still be classified trend_up (log-space prevents 1e-18 underflow)
  const rocketBars = Array.from({ length: 80 }, (_, i) => {
    const c = +(10 * Math.pow(1.02, i)).toFixed(4);
    return { date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), open: c * 0.995, close: c, high: c * 1.005, low: c * 0.99, volume: 10000 };
  });
  assert.equal(detectMarketRegimeHMM(rocketBars).state, 'trend_up');

  // P2 #15: DTW requires length >= 2*window + 15 so candidate & T+5 never overlap query window
  assert.equal(calcDTWAnalogues(variedBars.slice(0, 35), 12, 10), null);

  // P2 #16: kalman_dtw must NOT buy when DTW is null
  const shortUp = rocketBars.slice(0, 30);
  const kdSig = evaluateStrategySignal('kalman_dtw', shortUp, shortUp.map(b => b.close), false, null, 0, {});
  assert.equal(kdSig.action, 'hold');

  // P2 #17: Pairs spread includes Engle-Granger ADF t-stat and rejects diverging random-walk spread
  const rwTarget = Array.from({ length: 50 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), close: 10 + i * 0.5 }));
  const rwBench = rwTarget.map(({ date }, i) => ({ date, close: 100 + Math.sin(i) }));
  const pairsRw = calcPairsSpread(rwTarget, rwBench, 45);
  assert.ok(pairsRw && pairsRw.adfTStat != null);
  assert.equal(pairsRw.meanReverting, false);

  // P2 #20: filterCompletedDailyBars strips unfinished today bar before 15:05 and keeps after close
  const barsToday = [{ date: '2026-11-26', close: 10 }, { date: '2026-11-27', close: 11 }];
  assert.equal(filterCompletedDailyBars(barsToday, Date.parse('2026-11-27T11:00:00+08:00')).length, 1);
  assert.equal(filterCompletedDailyBars(barsToday, Date.parse('2026-11-27T15:10:00+08:00')).length, 2);

  // P2 #21: Index intraday backtest uses stampDutyRate = 0 and fractionalSizing = true
  const idxIntra = Array.from({ length: 60 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 4))).toISOString().slice(0, 10);
    const t = ['10:30', '11:30', '14:00', '15:00'][i % 4];
    const p = 3200 + Math.sin(i / 5) * 40;
    return { ts: `${d} ${t}`, date: d, time: t, open: p, close: p + 2, high: p + 5, low: p - 5, volume: 1e6 };
  });
  const idxComp = compareIntradayStrategies({ intradayBars: idxIntra, symbol: { code: '000001', kind: 'index' }, name: '上证指数' });
  assert.equal(idxComp.costs.stampDutyRate, 0);
  assert.equal(idxComp.results[0].fractionalSizing, true);

  // P2 #23: Invalid empty Tencent quote payload returns null (triggers Eastmoney fallback)
  assert.equal(parseTencentQuotePayload('~~~~~', ''), null);
  assert.equal(parseTencentQuotePayload('51~坏数据~600000~0~0~0', ''), null);

  // P2 #26: Weak market (<30) with unreached targetBuyPrice=1 must NOT bypass strongBuy cap
  const upBars = makeTrendBars(75, 15, 0.15, 15000);
  const weakMarketRes = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: { secid: '1.600000', code: '600000', name: '弱市测试', kind: 'stock', targetBuyPrice: 1.0 },
    quote: { name: '弱市测试', price: 26.2, pctChange: 3.5, volumeRatio: 2.0, mainNetInflow: 8e8, mainNetRatio: 12, peDynamic: 15 },
    dailyKline: upBars,
    min30Kline: upBars.slice(-40),
    trends: { lastPrice: 26.2, avgPrice: 25.6, aboveAvgRatio: 90 },
    announcements: [{ title: '股份回购公告' }]
  }, { score: 25, action: 'strong_sell', pctChange: -2.0 }, DEFAULT_SETTINGS);
  assert.ok(weakMarketRes.score < DEFAULT_SETTINGS.strongBuyThreshold, 'unreached targetBuyPrice must not bypass weak-market cap');

  // P2 #27 & #29: Broken SMTP config must NOT reject NotificationService when Bark succeeds; Bark HTML 200 fails strictly
  const store = new FinancialStore(':memory:');
  store.saveSettings({
    smtp: { enabled: true, host: '', user: '', pass: '', to: '' },
    push: { bark: { enabled: true, deviceKey: 'KEY_OK' } }
  });
  const mail = new MailService(store);
  const notifierOk = new NotificationService(store, mail, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 200, message: 'success' }) })
  });
  const sigObj = { targetKey: '1.510300', targetName: '沪深300ETF', price: 4.1, pctChange: 1, score: 76, action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['测试'], risks: [], capturedAt: new Date().toISOString() };
  const mixedRes = await notifierOk.sendSignal(sigObj, null, '测试');
  assert.equal(mixedRes.sent, true);
  assert.deepEqual(mixedRes.channels, ['bark']);
  assert.equal(mixedRes.failed.length, 1);

  // Bark returning HTTP 200 HTML error page must fail!
  const notifierHtml = new NotificationService(store, mail, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } })
  });
  const htmlRes = await notifierHtml.sendSignal(sigObj, null, '测试');
  assert.equal(htmlRes.sent, false);

  // P2 #28: buy -> hold (2m) -> buy (5m, suppressed) -> buy (31m) must send via seenHoldSinceAlert!
  const sCfg = { ...DEFAULT_SETTINGS, smtp: { ...DEFAULT_SETTINGS.smtp, enabled: true }, alertCooldownMinutes: 30 };
  store.saveAlertState({ targetKey: '1.510300', lastAction: 'buy', lastScore: 74, lastAlertedAt: 1000, lastAlertAction: 'buy', seenHoldSinceAlert: 0 });
  store.recordObservedAction('1.510300', 'hold', 55); // minute 2
  store.recordObservedAction('1.510300', 'buy', 74);  // minute 5 (suppressed during cooldown)
  const stAfter = store.getAlertState('1.510300');
  assert.equal(stAfter.seenHoldSinceAlert, 1);
  assert.equal(shouldSendSignalAlert({ targetKey: '1.510300', targetKind: 'etf', action: 'buy', score: 74 }, stAfter, sCfg, 1000 + 31 * 60_000).send, true);

  // P2 #25: Out-of-order thresholds rejected by /api/settings/save with HTTP 400
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-p2-'));
  const app = await startApp({ root: dir, port: 0, autoSchedule: false });
  try {
    const launchToken = new URL(app.launchUrl).hash.split('=')[1];
    const { session } = await (await fetch(`${app.origin}/api/session`, {
      method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: launchToken })
    })).json();
    const badTh = await fetch(`${app.origin}/api/settings/save`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ buyThreshold: 80, strongBuyThreshold: 65 })
    });
    assert.equal(badTh.status, 400);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }

  // P2 #30: Non-eastmoney sandbox probe fails when navigation fails or returns HTTP 500
  const fakeRuntime = {
    async withResident(sb, fn) {
      return await fn({
        context: {},
        page: {
          async goto() { return { status: () => 502 }; },
          url: () => 'https://q.10jqka.com.cn/',
          title: async () => ''
        }
      });
    }
  };
  const probeCollector = new SandboxMarketCollector(fakeRuntime, store);
  await assert.rejects(() => probeCollector.probeSandbox('ths'), /未能正常加载/);

  store.close();
});

test('Round-2 regressions: exchange limits, price, scorecard and API', async () => {
  // 1. Exact exchange limit prices: prevClose 9.80 -> limitUp 10.78; 10.73 & 10.74 are fillable, 10.78 is limit-up!
  assert.equal(isLimitUpPrice(10.73, 9.80, '600000', 'stock'), false);
  assert.equal(isLimitUpPrice(10.74, 9.80, '600000', 'stock'), false);
  assert.equal(isLimitUpPrice(10.78, 9.80, '600000', 'stock'), true);
  assert.equal(isLimitDownPrice(8.83, 9.80, '600000', 'stock'), false);
  assert.equal(isLimitDownPrice(8.82, 9.80, '600000', 'stock'), true);

  // 3. Real unadjusted lot sizing & display price: actual 1 lot (100 shares @ raw 21, qfq 10.5 -> 2x scale) must NOT half-sell 50 shares and must display raw 21
  const lotQfq = [];
  const lotRaw = [];
  let lp = 10.5;
  for (let i = 0; i < 120; i++) {
    const step = i < 65 ? 0.02 : (i < 78 ? 0.14 : -0.05);
    const o = +lp.toFixed(3);
    const c = +(lp + step).toFixed(3);
    const d = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    lotQfq.push({ date: d, open: o, close: c, high: Math.max(o, c) + 0.1, low: Math.min(o, c) - 0.08, volume: 15000 });
    lotRaw.push({ date: d, open: +(o * 2).toFixed(2), close: +(c * 2).toFixed(2), high: +((Math.max(o, c) + 0.1) * 2).toFixed(2), low: +((Math.min(o, c) - 0.08) * 2).toFixed(2), volume: 15000 });
    lp = c;
  }
  // Capital ¥2,500 allows exactly 1 real lot (100 shares @ ~¥21 = ¥2,100); cannot half-sell 50 shares!
  const lotRes = runBacktest({ bars: lotQfq, rawBars: lotRaw, symbol: { code: '600000', kind: 'stock' }, strategyId: 'asymmetric_reentry', initialCapital: 2500 });
  for (const t of lotRes.trades) {
    assert.equal(t.shares % 100, 0, `must trade whole 100-share real lots, got ${t.shares}`);
    assert.ok(t.entryPrice > 18, `trade entryPrice must display real unadjusted price (~21), got ${t.entryPrice}`);
  }

  // 4. Bound daily strategy (rsrs) returning hold must NOT be overridden to buy by generic sold_watch dip_reentry
  const flatBars = Array.from({ length: 80 }, (_, i) => {
    const close = +(19.38 + Math.sin(i * 1.5) * 0.08).toFixed(3);
    const high = +(close + 0.15 + (i < 60 ? (i % 4) * 0.03 : 0.02)).toFixed(3);
    const low = +(close - 0.12 - (i >= 60 ? (i % 4) * 0.03 : 0.02)).toFixed(3);
    return { date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, open: close, close, high, low, volume: 10000 };
  });
  flatBars[flatBars.length - 1] = { ...flatBars[flatBars.length - 1], open: 19.32, close: 19.28, high: 19.36, low: 19.10 };
  const rsrsVal = calcRSRS(flatBars, 18, 60);
  assert.equal(evaluateStrategySignal('rsrs', flatBars, flatBars.map(b => b.close), false, rsrsVal, 0, {}).action, 'hold');
  const boundRsrsHold = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: { secid: '1.510300', code: '510300', name: '沪深300ETF', kind: 'etf', preferredStrategy: 'rsrs', positionStatus: 'sold_watch', lastSellPrice: 20.0 },
    quote: { name: '沪深300ETF', price: 19.28, high: 19.36, low: 19.10, pctChange: -0.2, quoteDate: '2026-11-27' },
    dailyKline: flatBars,
    min30Kline: [],
    trends: null,
    announcements: []
  }, { score: 55, action: 'hold', pctChange: 0 }, DEFAULT_SETTINGS);
  assert.equal(boundRsrsHold.action, 'hold', 'bound rsrs strategy returning hold must not be overridden by generic dip_reentry');

  // 5. Weekday pre-open (09:10) Scorecard maps base day to previous Friday so Monday (+10%) is T+1, and forceRecalc overwrites stale error
  const scStore = new FinancialStore(':memory:');
  const preOpenSig = scStore.saveSignalHistory({
    targetKey: '1.510300', targetName: '沪深300ETF', targetKind: 'etf',
    capturedAt: '2026-11-23T09:10:00+08:00', // Monday pre-open!
    price: 10.0, pctChange: 0, score: 75, action: 'buy', actionLabel: '建议买入', confidence: 80,
    dimensions: [], reasons: ['盘前扫描'], risks: []
  });
  // Simulate previously locked bad evaluation (+5%)
  scStore.updateSignalEvaluation(preOpenSig.id, { evalRet1d: 5, evalRet3d: null, evalRet5d: null });
  const preBars = [
    { date: '2026-11-20', open: 10, close: 10.0, high: 10.1, low: 9.9, volume: 1000 },
    { date: '2026-11-23', open: 10, close: 11.0, high: 11.1, low: 10.0, volume: 1000 }, // T+1 = +10%
    { date: '2026-11-24', open: 11, close: 12.0, high: 12.1, low: 11.0, volume: 1000 }  // T+2 = +20%
  ];
  assert.equal(findCompletedBaseTradingDayIndex(preBars, '2026-11-23T09:10:00+08:00'), 0);
  const fixedSc = await evaluateSignalScorecard(scStore, { async collectDailyKline() { return preBars; } }, { nowMs: Date.parse('2026-11-24T15:10:00+08:00'), forceRecalc: true });
  assert.equal(fixedSc.buyStats.d1.avgReturn, 10, 'forceRecalc must repair stale +5% to true Monday T+1 +10%');

  // 6. Intraday archive with 50 old bars + 20 new bars separated by 15-day gap must NOT cross gap
  const gapBars = [];
  const tSlots = ['10:30', '11:30', '14:00', '15:00'];
  for (let i = 0; i < 50; i++) {
    const d = new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 4))).toISOString().slice(0, 10);
    gapBars.push({ ts: `${d} ${tSlots[i % 4]}`, date: d, time: tSlots[i % 4], open: 10, close: 10.05, high: 10.1, low: 9.95, volume: 1000 });
  }
  for (let i = 0; i < 20; i++) {
    const d = new Date(Date.UTC(2026, 1, 10 + Math.floor(i / 4))).toISOString().slice(0, 10); // >25 calendar days later
    gapBars.push({ ts: `${d} ${tSlots[i % 4]}`, date: d, time: tSlots[i % 4], open: 12, close: 12.05, high: 12.1, low: 11.95, volume: 1000 });
  }
  const gapComp = compareIntradayStrategies({ intradayBars: gapBars, symbol: { code: '510300', kind: 'etf' }, name: '断层测试' });
  assert.equal(gapComp.period.barCount, 50 - 30, 'must select single contiguous 50-bar segment and never cross gap into 20-bar segment');
  assert.ok(gapComp.diagnosis.includes('严禁跨缺口拼接'));

  // 7. RSRS with constant lows in final 18 bars returns null in BOTH calcRSRS and precomputeRSRSSeries
  const constLowBars = Array.from({ length: 90 }, (_, i) => {
    const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    const isTail = i >= 72;
    const low = isTail ? 10.0 : (9 + Math.sin(i / 3) * 0.8);
    const high = low + 0.5 + (i % 5) * 0.1;
    return { date, open: low + 0.1, close: high - 0.1, high, low, volume: 10000 };
  });
  assert.equal(precomputeRSRSSeries(constLowBars, 18, 60).at(-1), null);
  assert.equal(calcRSRS(constLowBars, 18, 60), null, 'live calcRSRS must return null when latest 18-bar regression fails');

  // 8. MacKinnon (2010) 2-variable Engle-Granger 5% critical value at n=45 (~ -3.48)
  const egT = Array.from({ length: 45 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), close: 10 + Math.sin(i / 2) }));
  const egB = egT.map(({ date }, i) => ({ date, close: 100 + Math.cos(i / 3) }));
  const egRes = calcPairsSpread(egT, egB, 45);
  assert.ok(egRes.egCrit5 <= -3.45 && egRes.egCrit5 >= -3.50, `expected MacKinnon 5% crit around -3.48, got ${egRes.egCrit5}`);

  // 9. Partial invalid Tencent quote (missing price, missing quoteDate, or mismatched code) returns null
  assert.equal(parseTencentQuotePayload('51~异常~999999~~11.00~', '', '600519'), null);
  assert.equal(parseTencentQuotePayload('51~缺日期~600519~11.00~10.90~10.95', '', '600519'), null);
  const validParts = new Array(50).fill('0');
  validParts[1] = '贵州茅台'; validParts[2] = '999999'; validParts[3] = '1500'; validParts[4] = '1490'; validParts[30] = '20261127150000';
  assert.equal(parseTencentQuotePayload(validParts.join('~'), '', '600519'), null, 'mismatched code must return null');
  validParts[2] = '600519';
  assert.ok(parseTencentQuotePayload(validParts.join('~'), '', '600519')?.price === 1500);

  // 10. Requesting 180 trading days returns EXACTLY 180 trading days (never 182)
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-exact-days-'));
  const manyBars = makeTrendBars(250, 10, 0.05, 10000).map((b, i) => ({
    ...b,
    date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10)
  }));
  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    collectorFactory: () => ({
      now: () => Date.parse(`${manyBars.at(-1).date}T16:00:00+08:00`),
      async collectBacktestHistory(sym, limit) {
        return { symbol: sym, name: '精确天数测试', bars: manyBars.slice(-limit), rawBars: manyBars.slice(-limit) };
      }
    })
  });
  try {
    const launchToken = new URL(app.launchUrl).hash.split('=')[1];
    const { session } = await (await fetch(`${app.origin}/api/session`, {
      method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: launchToken })
    })).json();
    const res = await fetch(`${app.origin}/api/backtest/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '510300', timeframe: 'day', days: 180, initialCapital: 100000 })
    });
    const bt = await res.json();
    assert.equal(res.status, 200);
    assert.equal(bt.period.tradingDays, 180, `requested 180 days must yield exact 180, got ${bt.period.tradingDays}`);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    scStore.close();
  }
});

test('Round-3 regressions: limits, bound stop-loss, holiday recovery, AI, scorecard and gaps', async () => {
  // 1. Exact half-cent integer rounding: 1.15 * 1.10 = 1.265 -> 1.27; 1.15 * 0.90 = 1.035 -> 1.04; slippage clamped to 10.78!
  assert.deepEqual(getExchangeLimitPrices(1.15, '600000', 'stock'), { limitUp: 1.27, limitDown: 1.04, tick: 0.01 });
  assert.equal(clampToExchangeLimits(10.77 * 1.001, 9.80, '600000', 'stock'), 10.78);

  // 2. Normal day rawPrev=10.00 -> limitUp=11.00 must allow 10.95 open buy even if qfq has slight additive drift; intraday ex-div open must not falsely delay sell!
  const normQfq = [];
  const normRaw = [];
  for (let i = 0; i < 82; i++) {
    let o = 10, c = 10, h = 10.2, l = 9.8;
    if (i === 61) { o = 10.1; c = 10.5; h = 10.6; l = 10.0; }
    else if (i === 62) { o = 10.95; c = 10.95; h = 11.0; l = 10.9; } // +9.5% open (< 11.00 limitUp), rawPrev was 10.00? Wait prev is day 61=10.5 -> use day 61=10.0
    const d = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    normQfq.push({ date: d, open: o, close: c, high: h, low: l, volume: 10000 });
    normRaw.push({ date: d, open: o, close: c, high: h, low: l, volume: 10000 });
  }
  // Intraday ex-dividend day: day 15 prev raw close 11.75 -> day 16 opens at 9.40 while qfq daily open gap is 0%
  // 4. Bound mean_reversion holding without manual stopLossPrice triggers automatic ATR/6.5% stop-loss (10 -> 9.30 = -7%)
  const mrBars = Array.from({ length: 75 }, (_, i) => {
    const c = +(10 + (i % 3) * 0.02).toFixed(3);
    return { date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), open: c, close: c, high: +(c + 0.08).toFixed(3), low: +(c - 0.08).toFixed(3), volume: 10000 };
  });
  mrBars[mrBars.length - 1] = { ...mrBars[mrBars.length - 1], open: 9.4, close: 9.3, high: 9.45, low: 9.25 };
  const mrStop = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: { secid: '1.600000', code: '600000', name: '止损同步测试', kind: 'stock', preferredStrategy: 'mean_reversion', positionStatus: 'holding', costPrice: 10.0, peakPrice: 10.0, positionOpenedAt: '2026-11-25T10:00:00+08:00' },
    quote: { name: '止损同步测试', price: 9.3, high: 9.45, low: 9.25, pctChange: -3.0, quoteDate: '2026-11-27' },
    dailyKline: mrBars,
    min30Kline: [],
    trends: null,
    announcements: []
  }, { score: 50, action: 'hold', pctChange: 0 }, DEFAULT_SETTINGS);
  assert.equal(mrStop.action, 'sell', 'bound strategy must trigger automatic ATR/6.5% stop-loss at -7%');
  assert.ok(mrStop.reasons.some(r => r.includes('绑定策略动态止损')));

  // 5. Holiday auto-recovery after 3 stale live quotes: probe backoff expires and 4th fresh quote recovers!
  const recStore = new FinancialStore(':memory:');
  recStore.saveSettings({ autoSleepSandbox: false });
  let callIdx = 0;
  const fakeSb = { isManualOpen: () => false, isBusy: () => false, async sleepResident() { return true; } };
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const yestStr = '2020-01-01';
  const recCollector = {
    async collectMarketOverview() {
      callIdx++;
      const isFresh = callIdx >= 4;
      return {
        capturedAt: new Date().toISOString(),
        marketDate: isFresh ? todayStr : yestStr,
        marketDateSource: 'live_quote',
        indices: [{ code: '000001', name: '上证指数', price: 3400, pctChange: 0.5, amount: 5000e8 }],
        breadth: { upCount: 2500, downCount: 2000, flatCount: 100, totalCount: 4600, upRatio: 55 },
        totalAmount: 10000e8,
        topSectors: [],
        bottomSectors: [],
        shKline: makeTrendBars(75, 3300, 1, 1e6)
      };
    },
    async collectBatchQuotes() { return new Map(); },
    async collectTargetBundle(w) { return { capturedAt: new Date().toISOString(), watchItem: w, quote: { name: w.name, price: 10, pctChange: 0.5, quoteDate: todayStr }, dailyKline: makeTrendBars(75, 10, 0.05, 10000), min30Kline: [], trends: null, announcements: [] }; }
  };
  const recScanner = new MarketScanner(recStore, fakeSb, recCollector, { enabledChannels: () => [], async sendSignal() { return { sent: false }; } });
  // Simulate 3 stale quotes -> enters 15m probe backoff (not permanent lock)
  recScanner.detectedHolidayDate = todayStr;
  recScanner.holidayProbeUntil = Date.now() + 60_000;
  assert.ok(recScanner.effectiveHolidays(recStore.settings(), Date.now()).includes(todayStr));
  // After probe backoff expires, effectiveHolidays no longer blocks trading, allowing 4th scan to recover!
  assert.equal(recScanner.effectiveHolidays(recStore.settings(), recScanner.holidayProbeUntil + 1000).includes(todayStr), false);

  // 6. In-flight AI review survives concurrent background snapshot refresh!
  const revSig = recStore.recordSignal({
    targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
    capturedAt: '2026-11-27T10:00:00+08:00', price: 100, pctChange: 1, score: 75,
    action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['初始'], risks: []
  }, { forceHistory: true });
  // Non-history refresh allocates stable snapshot slot ID
  const snap1 = recStore.recordSignal({
    targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
    capturedAt: '2026-11-27T10:02:00+08:00', price: 101, pctChange: 2, score: 76,
    action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['刷新1'], risks: []
  }, { forceHistory: false });
  recStore.saveSettings({ llm: { enabled: true, apiKey: 'fixture' } });
  const slowScanner = new MarketScanner(recStore, fakeSb, recCollector, { enabledChannels: () => [] }, {
    llmReviewer: async (sig) => {
      // Simulate concurrent background scan refreshing same target while LLM is running!
      recStore.recordSignal({
        targetKey: '1.600519', targetName: '贵州茅台', targetKind: 'stock',
        capturedAt: '2026-11-27T10:04:00+08:00', price: 102, pctChange: 3, score: 77,
        action: 'buy', actionLabel: '建议买入', confidence: 82, dimensions: [], reasons: ['刷新2'], risks: []
      }, { forceHistory: false });
      return { model: 'mock', reviewedAt: new Date().toISOString(), verdict: '赞同', summary: `复核 ${sig.targetName}`, caution: '设止损' };
    }
  });
  const revResult = await slowScanner.reviewSignalNow(snap1.id);
  assert.ok(revResult && revResult.llmReview?.verdict === '赞同', 'in-flight AI review must survive concurrent background scan refresh');
  assert.equal(recStore.getSignal(revSig.id).price, 100, 'original archived signal must remain untouched');

  // 7. Scorecard recalculation preserves existing T+3/T+5 when upstream only returns up to T+1, and covers up to 500 signals
  const scSig = recStore.saveSignalHistory({
    targetKey: '1.510300', targetName: '沪深300ETF', targetKind: 'etf',
    capturedAt: '2026-11-20T14:00:00+08:00', price: 10.0, pctChange: 0, score: 76,
    action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['测试'], risks: []
  });
  recStore.updateSignalEvaluation(scSig.id, {
    evalRet1d: 2, evalRet3d: 6, evalRet5d: 9,
    evaluationEvidence: {
      evalRet3d: { baseDate: '2026-11-20', endDate: '2026-11-25' },
      evalRet5d: { baseDate: '2026-11-20', endDate: '2026-11-27' }
    }
  });
  const shortBars = [
    { date: '2026-11-20', open: 10, close: 10, high: 10.1, low: 9.9, volume: 1000 },
    { date: '2026-11-23', open: 10, close: 10.5, high: 10.6, low: 10, volume: 1000 } // only T+1 returned
  ];
  await evaluateSignalScorecard(recStore, { async collectDailyKline() { return shortBars; } }, { nowMs: Date.parse('2026-11-24T15:10:00+08:00'), forceRecalc: true });
  const afterShort = recStore.getSignal(scSig.id);
  assert.equal(afterShort.evalRet1d, 5, 'T+1 updated cleanly');
  assert.equal(afterShort.evalRet3d, 6, 'existing T+3 must NOT be wiped to null when upstream stops at T+1');
  assert.equal(afterShort.evalRet5d, 9, 'existing T+5 must NOT be wiped to null when upstream stops at T+1');

  // 8. Intraday 5-weekday outage gap (e.g. missing Mon-Fri = 5 weekdays) MUST split and report gap notice
  const wkGapBars = [];
  const slots = ['10:30', '11:30', '14:00', '15:00'];
  // 13 weekdays (52 bars) in Jan 2026: Jan 5..9, 12..16, 19..21
  const seg1Dates = ['2026-01-05','2026-01-06','2026-01-07','2026-01-08','2026-01-09','2026-01-12','2026-01-13','2026-01-14','2026-01-15','2026-01-16','2026-01-19','2026-01-20','2026-01-21'];
  // Skip 5 weekdays (Jan 22, 23, 26, 27, 28) -> resume Jan 29..30, Feb 2..6 (28 bars)
  const seg2Dates = ['2026-01-29','2026-01-30','2026-02-02','2026-02-03','2026-02-04','2026-02-05','2026-02-06'];
  for (const d of [...seg1Dates, ...seg2Dates]) {
    for (const tm of slots) wkGapBars.push({ ts: `${d} ${tm}`, date: d, time: tm, open: 10, close: 10.02, high: 10.05, low: 9.98, volume: 1000 });
  }
  const wkRes = compareIntradayStrategies({ intradayBars: wkGapBars, symbol: { code: '510300', kind: 'etf' }, name: '5工作日缺口测试' });
  assert.equal(wkRes.period.barCount, seg1Dates.length * 4 - 30, '5-weekday outage must split segments and never stitch across gap');
  assert.ok(wkRes.diagnosis.includes('严禁跨缺口拼接'));

  // 9. No-intercept second-stage Engle-Granger ADF matches statsmodels coint (maxlag=0, regression='n')
  // Construct 45-point stationary cointegrated pair with monotonic AR(1) mean-reversion (phi = 0.45 -> gamma ≈ -0.55)
  const cointBench = [];
  const cointTarget = [];
  let e = 0;
  let seed = 42;
  for (let i = 0; i < 45; i++) {
    const d = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
    const bVal = 100 * Math.exp(i * 0.004 + Math.sin(i / 6) * 0.03);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 0xffffffff) - 0.5) * 0.04;
    e = 0.25 * e + noise;
    cointBench.push({ date: d, close: bVal });
    cointTarget.push({ date: d, close: Math.exp(0.5 + 1.0 * Math.log(bVal) + e) });
  }
  const cointRes = calcPairsSpread(cointTarget, cointBench, 45);
  assert.ok(cointRes && cointRes.adfTStat <= cointRes.egCrit5 && cointRes.meanReverting === true, JSON.stringify(cointRes));

  // 10. Calendar date validation rejects invalid dates like 20269999100000 and 20260230100000
  assert.equal(parseTencentQuoteDate('20269999100000'), '');
  assert.equal(parseTencentQuoteDate('20260230100000'), '');
  assert.equal(parseTencentQuoteDate('20261127150000'), '2026-11-27');

  recStore.close();
});

test('Round-4 regressions: AI pinning, bound stop-loss, gaps, Scorecard and costs', async () => {
  // 1. P1 #1: In-flight AI BUY review MUST attach to the original 11元 BUY signal and NEVER overwrite a later 9元 SELL signal or its push status
  const r4Store = new FinancialStore(':memory:');
  r4Store.saveSettings({ llm: { enabled: true, apiKey: 'fixture' } });
  const fakeSb = { isManualOpen: () => false, isBusy: () => false, async sleepResident() { return true; } };
  const dummyCollector = { async collectMarketOverview() { return null; }, async collectBatchQuotes() { return new Map(); }, async collectTargetBundle() { return null; } };
  const buySnap = r4Store.recordSignal({
    targetKey: '1.600000', targetName: '版本绑定测试', targetKind: 'stock',
    capturedAt: '2026-11-27T10:00:00+08:00', price: 11.0, pctChange: 2.0, score: 78,
    action: 'buy', actionLabel: '建议买入', confidence: 82, dimensions: [], reasons: ['11元买点'], risks: []
  }, { forceHistory: false });
  let sellSnap = null;
  const r4Scanner = new MarketScanner(r4Store, fakeSb, dummyCollector, { enabledChannels: () => [] }, {
    llmReviewer: async (sig) => {
      // While LLM is reviewing the 11元 BUY, a 9元 SELL arrives and succeeds push delivery!
      sellSnap = r4Store.recordSignal({
        targetKey: '1.600000', targetName: '版本绑定测试', targetKind: 'stock',
        capturedAt: '2026-11-27T10:05:00+08:00', price: 9.0, pctChange: -5.0, score: 25,
        action: 'sell', actionLabel: '建议卖出', confidence: 86, dimensions: [], reasons: ['9元卖点'], risks: [],
        emailed: true, emailStatus: '已推送(bark)'
      }, { forceHistory: true });
      return { model: 'mock', reviewedAt: new Date().toISOString(), verdict: '赞同', summary: `赞同买入 ${sig.price}`, caution: '设止损' };
    }
  });
  const rev = await r4Scanner.reviewSignalNow(buySnap.id);
  assert.equal(rev.id, buySnap.id);
  assert.equal(rev.action, 'buy');
  assert.equal(rev.price, 11.0);
  assert.equal(rev.llmReview?.verdict, '赞同', 'BUY review must be persisted on original BUY record');
  const pinnedBuy = r4Store.getSignal(buySnap.id);
  assert.equal(pinnedBuy.llmReview?.verdict, '赞同');
  const latestSell = r4Store.getLatestSnapshot('1.600000');
  assert.equal(latestSell.id, sellSnap.id);
  assert.equal(latestSell.action, 'sell');
  assert.equal(latestSell.price, 9.0);
  assert.equal(latestSell.llmReview, null, 'BUY AI review must NEVER pollute later SELL snapshot');
  assert.equal(latestSell.emailed, true, 'SELL snapshot emailed flag must NOT be overwritten');
  assert.equal(latestSell.emailStatus, '已推送(bark)', 'SELL snapshot push status must NOT be overwritten');

  // 4. P1 #4: Bound strategy automatic 6.5% default stop-loss MUST still trigger when dailyKline fetch fails ([])
  const emptyKStop = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: { secid: '1.600000', code: '600000', name: '空日K止损测试', kind: 'stock', preferredStrategy: 'mean_reversion', positionStatus: 'holding', costPrice: 10.0, peakPrice: 10.0, positionOpenedAt: '2026-11-25T10:00:00+08:00' },
    quote: { name: '空日K止损测试', price: 9.3, high: 9.45, low: 9.25, pctChange: -3.0, quoteDate: '2026-11-27' },
    dailyKline: [],
    min30Kline: [],
    trends: null,
    announcements: []
  }, { score: 50, action: 'hold', pctChange: 0 }, DEFAULT_SETTINGS);
  assert.equal(emptyKStop.action, 'sell', 'bound strategy default 6.5% stop-loss must trigger at -7% even when dailyKline is []');
  assert.ok(emptyKStop.reasons.some(r => r.includes('绑定策略动态止损')));

  // 5. P2 #5: Intraday archive 5-weekday gap in Jan MUST still be split even when dailyBars starts in March
  const slots = ['10:30', '11:30', '14:00', '15:00'];
  const janSeg1 = ['2026-01-05','2026-01-06','2026-01-07','2026-01-08','2026-01-09','2026-01-12','2026-01-13','2026-01-14','2026-01-15','2026-01-16','2026-01-19','2026-01-20','2026-01-21'];
  const janSeg2 = ['2026-01-29','2026-01-30','2026-02-02','2026-02-03','2026-02-04','2026-02-05','2026-02-06'];
  const janIntra = [];
  for (const d of [...janSeg1, ...janSeg2]) {
    for (const tm of slots) janIntra.push({ ts: `${d} ${tm}`, date: d, time: tm, open: 10, close: 10.02, high: 10.05, low: 9.98, volume: 1000 });
  }
  const marchDaily = Array.from({ length: 22 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 2, 2 + i)).toISOString().slice(0, 10);
    return { date: d, open: 10, close: 10.05, high: 10.1, low: 9.95, volume: 10000 };
  });
  const janGapRes = compareIntradayStrategies({ intradayBars: janIntra, dailyBars: marchDaily, symbol: { code: '510300', kind: 'etf' }, name: '早于日K覆盖缺口测试' });
  assert.equal(janGapRes.period.barCount, janSeg1.length * 4 - 30, 'gap earlier than dailyBars range must still be split');
  assert.ok(janGapRes.diagnosis.includes('严禁跨缺口拼接'));

  // 6. P2 #6: Scorecard forceRecalc=true includes old evaluated signals even when 505 newer unevaluated signals exist
  const oldEval = r4Store.saveSignalHistory({
    targetKey: '1.510300', targetName: '旧已评估信号', targetKind: 'etf',
    capturedAt: '2026-01-05T14:00:00+08:00', price: 4.0, pctChange: 0, score: 76,
    action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['旧信号'], risks: []
  });
  r4Store.updateSignalEvaluation(oldEval.id, { evalRet1d: 9.99, evalRet3d: null, evalRet5d: null });
  for (let i = 0; i < 505; i++) {
    r4Store.saveSignalHistory({
      targetKey: '1.510300', targetName: '新未评估信号', targetKind: 'etf',
      capturedAt: new Date(Date.parse('2026-06-01T10:00:00+08:00') + i * 60_000).toISOString(),
      price: 4.1, pctChange: 0, score: 75,
      action: 'buy', actionLabel: '建议买入', confidence: 78, dimensions: [], reasons: ['新信号'], risks: []
    });
  }
  const recalcList = r4Store.listSignalsForEvaluation(500, { forceRecalc: true });
  assert.ok(recalcList.some(s => s.id === oldEval.id), 'forceRecalc=true must include every signal in the 500-row evaluated stats window');

  // 7. P2 #7: Updating an existing holding in UI prefills existing costPrice instead of latestPrice
  const dialogs = await readFile(join(process.cwd(), 'public', 'dialogs.js'), 'utf8');
  assert.ok(dialogs.includes("const alreadyHolding = isBuy && item.positionStatus === 'holding'"));
  assert.ok(dialogs.includes('const defaultPrice = alreadyHolding'));

  r4Store.close();
});

test('Round-5 regressions: errors, minute gaps, push version pinning and null cost', async () => {
  // 1. P1 #1: Bound RSRS with empty dailyKline & low buyThreshold=55 must NOT fall back to generic buy; scanner records dailyKline failure
  const emptyBuyRes = analyzeTarget({
    capturedAt: '2026-11-27T14:30:00+08:00',
    watchItem: { secid: '1.600000', code: '600000', name: '缺数RSRS测试', kind: 'stock', preferredStrategy: 'rsrs', positionStatus: 'flat' },
    quote: { name: '缺数RSRS测试', price: 10.5, high: 10.6, low: 10.0, pctChange: 4.5, volumeRatio: 2.5, mainNetInflow: 5e8, mainNetRatio: 15, peDynamic: 12, quoteDate: '2026-11-27' },
    dailyKline: [],
    dailyKlineError: '日K响应异常（主备接口均未返回有效数据）',
    min30Kline: [],
    trends: { lastPrice: 10.5, avgPrice: 10.2, aboveAvgRatio: 90 },
    announcements: []
  }, { score: 80, action: 'strong_buy', pctChange: 2.0 }, { ...DEFAULT_SETTINGS, buyThreshold: 55, strongBuyThreshold: 75 });
  assert.equal(emptyBuyRes.action, 'hold', 'bound RSRS must stay hold when dailyKline is empty even with buyThreshold=55');
  assert.ok(emptyBuyRes.score < 55, `score must be capped below buyThreshold 55, got ${emptyBuyRes.score}`);
  assert.ok(emptyBuyRes.risks.some(r => r.includes('日K采集失败')), 'must record dailyKlineError in risks');
  assert.ok(emptyBuyRes.risks.some(r => r.includes('暂停绑定策略')), 'must record bound strategy pause in risks');

  const r5Store = new FinancialStore(':memory:');
  r5Store.saveWatchItem({ code: '600000', market: 'SH', secid: '1.600000', tencentCode: 'sh600000', name: '浦发银行', kind: 'stock', preferredStrategy: 'rsrs', enabled: true });
  const fakeSb = { isManualOpen: () => false, isBusy: () => false, async sleepResident() { return true; } };
  const errCollector = {
    now: () => Date.parse('2026-11-27T14:00:00+08:00'),
    async collectMarketOverview() {
      return {
        capturedAt: new Date(this.now()).toISOString(), marketDate: '2026-11-27', marketDateSource: 'live_quote',
        marketHistoryRevision: publishTestHistory(r5Store, 'sh000001', '2026-11-26'),
        marketHistoryLastDate: '2026-11-26',
        indices: [{ code: '000001', name: '上证指数', price: 3400, pctChange: 0.5, amount: 5000e8,
          quoteDate: '2026-11-27', quoteObservedAt: this.now() }],
        breadth: { upCount: 2500, downCount: 2000, flatCount: 100, totalCount: 4600, upRatio: 55 },
        totalAmount: 0, topSectors: [], bottomSectors: [], shKline: makeTrendBars(75, 3300, 1, 1e6)
      };
    },
    async collectBatchQuotes() { return new Map(); },
    async collectTargetBundle(w) {
      return {
        capturedAt: new Date().toISOString(), watchItem: w,
        quote: { name: w.name, price: 10, pctChange: 2.0, quoteDate: '2026-11-27', quoteObservedAt: this.now() },
        dailyKline: [], dailyKlineError: '腾讯主备日K接口超时', min30Kline: [], trends: null, announcements: []
      };
    }
  };
  const errScanner = new MarketScanner(r5Store, fakeSb, errCollector, { enabledChannels: () => [], async sendSignal() { return { sent: false }; } });
  const scanOut = await errScanner.scanNow({ trigger: 'manual' });
  assert.ok(scanOut.errors.some(e => e.error.includes('日K采集失败')), 'scan results.errors must record dailyKline fetch failures');

  // 5. P2 #5: Missing single intraday bar (10:30 -> 14:00 missing 11:30 in m60) detected as gap & cancels pending order
  assert.equal(isIntradayBarGap({ date: '2026-01-10', time: '10:30' }, { date: '2026-01-10', time: '14:00' }, 'm60'), true);
  assert.equal(isIntradayBarGap({ date: '2026-01-10', time: '11:30' }, { date: '2026-01-10', time: '14:00' }, 'm60'), false);
  const m60Slots = ['10:30', '11:30', '14:00', '15:00'];
  const missingBarSeries = [];
  for (let d = 0; d < 20; d++) {
    const date = new Date(Date.UTC(2026, 0, 5 + d)).toISOString().slice(0, 10);
    const wd = new Date(Date.UTC(2026, 0, 5 + d)).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    for (const tm of m60Slots) {
      // Drop 11:30 on 2026-01-22 (inside active region after warmup)
      if (date === '2026-01-22' && tm === '11:30') continue;
      const p = +(10 + d * 0.05 + (tm === '10:30' && date === '2026-01-22' ? 0.6 : 0)).toFixed(2);
      missingBarSeries.push({ ts: `${date} ${tm}`, date, time: tm, open: p, close: +(p + 0.03).toFixed(2), high: +(p + 0.08).toFixed(2), low: +(p - 0.03).toFixed(2), volume: 2000 });
    }
  }
  const directMissingRes = runIntradayBacktest({ intradayBars: missingBarSeries, symbol: { code: '510300', kind: 'etf' }, timeframe: 'm60', strategyId: 'mtf_breakout' });
  assert.ok(directMissingRes.gapCount >= 1, 'direct intraday backtest must detect missing 11:30 bar');
  assert.ok(directMissingRes.gapNotice.includes('数据断层'));
  assert.ok(directMissingRes.trades.every(t => t.entryDate !== '2026-01-22 14:00'), 'order from 10:30 must NOT execute across missing 11:30 bar at 14:00');
  const compMissingRes = compareIntradayStrategies({ intradayBars: missingBarSeries, symbol: { code: '510300', kind: 'etf' }, timeframe: 'm60', name: '日内缺根测试' });
  assert.ok(compMissingRes.diagnosis.includes('严禁跨缺口拼接'), 'compareIntradayStrategies must split and warn on missing intraday bar');

  // 6. P2 #6: Push notification pins original 11元 BUY to history BEFORE async send so concurrent 9元 SELL overwrite never loses push status
  const pushItem = r5Store.saveWatchItem({ ...normalizeSymbol('sh603000'), name: '推送锁版测试' });
  const pushBuy = r5Store.recordSignal({
    targetKey: '1.603000', targetName: '推送锁版测试', targetKind: 'stock',
    capturedAt: '2026-11-27T10:00:00+08:00', price: 11.0, pctChange: 2, score: 78,
    levels: testSignalLevels(r5Store, pushItem, errCollector.now(), '2026-11-27'),
    action: 'buy', actionLabel: '建议买入', confidence: 82, dimensions: [], reasons: ['11元买'], risks: []
  }, { forceHistory: false });
  let overwriteSell = null;
  const pushScanner = new MarketScanner(r5Store, fakeSb, { now: errCollector.now }, {
    enabledChannels: () => ['bark'],
    async sendSignal() {
      overwriteSell = r5Store.recordSignal({
        targetKey: '1.603000', targetName: '推送锁版测试', targetKind: 'stock',
        capturedAt: '2026-11-27T14:01:00+08:00', price: 9.0, pctChange: -4, score: 24,
        levels: { ...pushBuy.levels, quoteObservedAt: errCollector.now() + 60_000 },
        action: 'sell', actionLabel: '建议卖出', confidence: 85, dimensions: [], reasons: ['9元卖'], risks: []
      }, { forceHistory: true });
      return { sent: true, summary: '已推送(bark)' };
    }
  });
  r5Store.saveSettings({ push: { bark: { enabled: true, deviceKey: 'MOCK' } } });
  const pushSent = await pushScanner.maybeAlert(pushBuy, null);
  assert.equal(pushSent, true);
  const pinnedPushBuy = r5Store.getSignal(pushBuy.id);
  assert.ok(pinnedPushBuy, '11元 BUY must be pinned in signals even after snapshot rotated to 9元 SELL');
  assert.equal(pinnedPushBuy.price, 11.0);
  assert.equal(pinnedPushBuy.emailed, true);
  assert.equal(pinnedPushBuy.emailStatus, '已推送(bark)');
  const latestAfterPush = r5Store.getLatestSnapshot('1.603000');
  assert.equal(latestAfterPush.id, overwriteSell.id);
  assert.equal(latestAfterPush.action, 'sell');
  assert.equal(latestAfterPush.emailed, false, '9元 SELL snapshot must NOT inherit 11元 BUY push status');

  // 7. P2 #7: Holding with null costPrice keeps costPrice=null when toggling trimmedOnce
  const nullCostItem = r5Store.saveWatchItem({
    code: '510500', market: 'SH', secid: '1.510500', tencentCode: 'sh510500',
    name: '空成本持仓测试', kind: 'etf', positionStatus: 'holding', costPrice: null
  });
  const updatedNullCost = r5Store.updateWatchPosition(nullCostItem.id, {
    positionStatus: 'holding', costPrice: null, holdingShares: null, peakPrice: null, trimmedOnce: true
  });
  assert.equal(updatedNullCost.costPrice, null, 'updating trimmedOnce on null-cost holding must preserve null costPrice');
  assert.equal(Boolean(updatedNullCost.trimmedOnce), true);
  const dialogs = await readFile(join(process.cwd(), 'public', 'dialogs.js'), 'utf8');
  assert.ok(dialogs.includes("? (item.costPrice ?? '')"), 'UI must not prefill latestPrice when alreadyHolding has empty costPrice');
  assert.ok(dialogs.includes("const costPrice = rawCost === '' ? null : Number(rawCost);"), 'UI submit must send null when costPrice is left empty');

  r5Store.close();
});

test('Scorecard uses original execution prices within a stable affine basis', async () => {
  // 4. P2 #4: Scorecard normal trading day under mixed affine qfq (raw = 2*qfq + 1): sig 10.99 -> T+1 close 10.95 must be -0.36%, NOT +0.60%
  const r7Store = new FinancialStore(':memory:');
  const mixSig = r7Store.saveSignalHistory({
    targetKey: '1.600000', targetName: '混合复权普通日测试', targetKind: 'stock',
    capturedAt: '2026-11-20T14:00:00+08:00', price: 10.99, pctChange: 0, score: 78,
    action: 'buy', actionLabel: '建议买入', confidence: 80, dimensions: [], reasons: ['测试'], risks: []
  });
  const mixCollector = {
    async collectDailyKline(_sym, _lim, { adjust } = {}) {
      if (adjust === 'qfq') {
        // raw = 2 * qfq + 1 -> qfq = (raw - 1) / 2
        return [
          { date: '2026-11-20', open: 4.4, close: 4.5, high: 4.6, low: 4.35, volume: 10000 },
          { date: '2026-11-23', open: 4.9, close: 4.975, high: 5.05, low: 4.85, volume: 10000 }
        ];
      }
      return [
        { date: '2026-11-20', open: 9.8, close: 10.0, high: 10.2, low: 9.7, volume: 10000 },
        { date: '2026-11-23', open: 10.8, close: 10.95, high: 11.1, low: 10.7, volume: 10000 }
      ];
    }
  };
  await evaluateSignalScorecard(r7Store, mixCollector, { nowMs: Date.parse('2026-11-24T15:10:00+08:00'), forceRecalc: true });
  assert.equal(r7Store.getSignal(mixSig.id).evalRet1d, -0.36, 'normal day under mixed affine qfq must NOT apply bogus adjustment (+0.60%)');

  r7Store.close();
});

test('real Chrome browser sandbox probes live Eastmoney+Tencent data and runs real backtest (opt-in via FINSOFT_BROWSER_TESTS=1)', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finsoft-browser-'));
  const app = await startApp({ root: dir, port: 0, autoSchedule: false });
  try {
    const launchToken = new URL(app.launchUrl).hash.split('=')[1];
    const authRes = await fetch(`${app.origin}/api/session`, {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launchToken })
    });
    const { session } = await authRes.json();

    const stateRes = await fetch(`${app.origin}/api/state`, {
      headers: { Authorization: `Bearer ${session}` }
    });
    assert.equal(stateRes.status, 200);

    const probeRes = await fetch(`${app.origin}/api/sandboxes/probe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'eastmoney' })
    });
    const probe = await probeRes.json();
    assert.equal(probeRes.status, 200, JSON.stringify(probe));
    assert.equal(probe.ok, true);
    assert.match(probe.detail, /上证指数/);

    const scanRes = await fetch(`${app.origin}/api/scan/now`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const scan = await scanRes.json();
    assert.equal(scanRes.status, 200, JSON.stringify(scan));
    assert.ok(scan.market && scan.market.summary && scan.market.shortTerm?.regime);
    assert.ok(scan.targets.length >= 1 && scan.targets[0].shortTerm?.algorithms?.rsrs);

    // 实际可回测区间由行情和除权证据决定，返回预热后的天数与覆盖诊断。
    const btRes = await fetch(`${app.origin}/api/backtest/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '510300', days: 300, initialCapital: 100000 })
    });
    const bt = await btRes.json();
    assert.equal(btRes.status, 200, JSON.stringify(bt));
    assert.deepEqual(bt.results.map(row => row.strategyId).sort(), BACKTEST_STRATEGIES.map(row => row.id).sort());
    assert.ok(bt.period.tradingDays >= 15 && bt.period.tradingDays <= 300);
    assert.equal(bt.historyCoverage.selectedBars, bt.period.tradingDays + 60);
    assert.ok(bt.historyCoverage.availableBars >= bt.historyCoverage.selectedBars);

    for (const timeframe of ['m60', 'm30', 'm15']) {
      const res = await fetch(`${app.origin}/api/backtest/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '510300', timeframe, initialCapital: 100000 })
      });
      const backtest = await res.json();
      assert.equal(res.status, 409, JSON.stringify(backtest));
      assert.equal(backtest.code, 'minute_prices_disabled');
    }

    // Live 18-ETF Sector Rotation Radar
    const radarRes = await fetch(`${app.origin}/api/radar/scan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const radar = await radarRes.json();
    assert.equal(radarRes.status, 200, JSON.stringify(radar));
    assert.ok(radar.scannedCount >= 15, `expected >= 15 ETFs scanned, got ${radar.scannedCount}`);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
