import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { generateInsight } from '../src/llm.js';
import { ScreenerService } from '../src/screener.js';
import { RADAR_ETF_POOL, scanSectorRotationRadar } from '../src/sectorRadar.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { FinancialStore } from '../src/store.js';
import { marketHistoryVersion } from '../src/market/history.js';
import { normalizeSymbol } from '../src/input.js';
import { startApp } from '../src/main.js';
import { formatEvidenceText } from '../public/views/shared.js';
import { latestCompletedTradingDate, tradingDateEvidence, tradingDateState } from '../src/tradingClock.js';
import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import { fixture as intelFixture, pulse as intelPulse } from './intel-fixture.js';

function makeTradingDates(count, endDate = '2026-12-25') {
  const calendar = tradingDateEvidence([], []);
  const dates = [];
  const cursor = new Date(`${endDate}T00:00:00Z`);
  while (dates.length < count) {
    const dateStr = cursor.toISOString().slice(0, 10);
    if (tradingDateState(dateStr, calendar) !== 'closed') dates.push(dateStr);
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return dates.reverse();
}

function makeBars(count, endDate = '2026-12-25', base = 2.0) {
  const dates = makeTradingDates(count, endDate);
  return dates.map((date, i) => {
    const close = +(base + i * 0.002).toFixed(3);
    return { date, open: +(close * 0.995).toFixed(3), high: +(close * 1.008).toFixed(3), low: +(close * 0.992).toFixed(3), close, volume: 10000 };
  });
}

function publishEtfHist(store, code, bars, { priceRevision = 1, archiveLimited = false } = {}) {
  const sym = normalizeSymbol(code, 'etf');
  const hist = finalizedTestHistory({
    kind: 'etf', raw: bars, adjusted: bars, priceRevision,
    archiveLimited,
    revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
  });
  store.publishMarketHistory(sym, hist, { sourceDomain: 'simple' });
  return store.readMarketHistory(sym.tencentCode);
}

const llmCfg = { baseUrl: 'https://ai.fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model' };
const replyJson = (...observations) => Response.json({ choices: [{ message: { content: JSON.stringify({ observations }) } }] });

async function connectSession(app) {
  const token = app.launchUrl.split('#session=')[1];
  const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
  const sRes = await fetch(`${app.origin}/api/session`, { method: 'POST', headers, body: JSON.stringify({ token }) });
  const { session } = await sRes.json();
  const authHeaders = { ...headers, Authorization: `Bearer ${session}` };
  return {
    get: path => fetch(`${app.origin}${path}`, { headers: authHeaders }),
    post: (path, body = {}) => fetch(`${app.origin}${path}`, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) })
  };
}

test('阶段 C 模块 1: market 精细门禁放行比较式/换行、拦 HTML/协议/零宽，formatEvidenceText 支持 R 芯片', async () => {
  const facts = {
    asOf: '2026-12-25',
    window: 5,
    evidence: [
      { id: 'M1', date: '2026-12-25', finalized: true, shClose: 3350, totalAmountYi: 15800 },
      { id: 'R1', date: '2026-12-25', finalized: false, code: '510300', name: '沪深300ETF', midLongLabel: '三周期共振 · 位置合理', pricePercentile: 48.2, percentileWindow: '2y', bias20Pct: 1.35 }
    ]
  };
  const ok = await generateInsight({
    purpose: 'market', facts, config: llmCfg, timeoutSeconds: 5,
    fetchImpl: async () => replyJson({
      kind: 'watch',
      condition: '两市成交额 > 1.5万亿且上涨占比 < 40%，\n关注 R1 位置 48.2% 回踩节奏',
      evidenceIds: ['M1', 'R1']
    })
  });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].condition, '两市成交额 > 1.5万亿且上涨占比 < 40%， 关注 R1 位置 48.2% 回踩节奏');
  assert.equal(ok[0].citations.length, 2);

  for (const bad of ['<script>x</script>', '<img/src=x>', 'javascript:alert(1)', '含零宽\u200b字符', 'https://evil.test']) {
    await assert.rejects(
      generateInsight({
        purpose: 'market', facts, config: llmCfg, timeoutSeconds: 5,
        fetchImpl: async () => replyJson({ kind: 'risk', condition: bad, evidenceIds: ['M1'] })
      }),
      { code: 'ai_invalid_output' },
      `market 必须拦截 ${bad}`
    );
  }

  const chipIntraday = formatEvidenceText(facts.evidence[1]);
  assert.match(chipIntraday, /R1 沪深300ETF\(510300\) 2026-12-25\(盘中\)/);
  assert.match(chipIntraday, /位置 48\.2%\(近2年\)/);
  assert.match(chipIntraday, /MA20 \+1\.35%/);
  const chipMissing = formatEvidenceText({ id: 'R2', code: '512480', name: '半导体ETF', date: '2026-12-25', finalized: true });
  assert.doesNotMatch(chipMissing, /位置|MA20|\(盘中\)/);
});

test('阶段 C 模块 1: startApp 真实接线支持冷启动/R-only/盘中暂态/8席确定性配额/跳过 archiveLimited 与缩窗缓存失效', async t => {
  const capturedPayloads = [];
  const app = await intelFixture(t, {
    marketMode: 'simple',
    dataEngine: 'simple',
    dailyReviewOptions: {
      aiFetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        capturedPayloads.push(body);
        const userFacts = JSON.parse(body.messages[1].content);
        const firstId = userFacts.evidence[0].id;
        return replyJson({ kind: 'watch', condition: `已引用 ${firstId} 且成交 > 1万亿`, evidenceIds: [firstId] });
      }
    }
  });
  const nowMs = Date.parse('2026-12-25T10:30:00+08:00'); // 交易日盘中
  app.setTime(nowMs);
  const { get, post } = app;
  app.store.saveSettings({ llm: llmCfg });

    // 1) 冷启动无雷达也绝不 503
    const coldIntelRes = await get('/api/market/intel?window=5');
    assert.equal(coldIntelRes.status, 200);
    const coldIntel = await coldIntelRes.json();
    assert.equal(coldIntel.latestBrief, null);
    assert.equal((await (await post('/api/ai/market-brief', { window: 5 })).json()).status, 'no_material');

    // 2) 构造 10 只雷达 ETF（含 7 共振 + 1 overextended + 1 downtrend + 1 archiveLimited 应被跳过 + 1 未知阶段应被过滤），验证 R-only 独立生成与盘中 finalized=false
    const histBarsPrev = makeBars(450, '2026-12-24', 2.0);
    const stages = [
      'resonance_reasonable', 'resonance_reasonable', 'resonance_reasonable', 'pullback_watch',
      'pullback_watch', 'pullback_watch', 'resonance_reasonable', 'overextended', 'downtrend',
      'resonance_reasonable', 'unknown_injected_stage'
    ];
    const radarAll = [];
    for (let i = 0; i < stages.length; i++) {
      const meta = RADAR_ETF_POOL[i];
      const sym = normalizeSymbol(meta.code, 'etf');
      const saved = publishEtfHist(app.store, meta.code, histBarsPrev, { priceRevision: 1, archiveLimited: i === 9 });
      radarAll.push({
        code: meta.code, secid: sym.secid, tencentCode: sym.tencentCode,
        name: meta.label, sector: meta.sector,
        price: 2.5 + i * 0.05, pctChange: 0.6,
        quoteDate: '2026-12-25', quoteObservedAt: Date.parse('2026-12-25T10:29:00+08:00'),
        dailyKlineAligned: true, marketHistoryRevision: saved.priceRevision,
        marketHistoryLastDate: '2026-12-24', marketHistoryVersion: marketHistoryVersion(saved),
        historyEndDate: '2026-12-25',
        dailyTrend: 'bull', weeklyTrend: stages[i] === 'downtrend' ? 'bear' : 'bull',
        monthlyTrend: stages[i] === 'downtrend' ? 'bear' : 'bull',
        bias20Pct: stages[i] === 'overextended' ? 12.5 : 1.5,
        pricePercentile: 40 + i, percentileWindow: '2y',
        midLongStage: stages[i], midLongLabel: '恶意覆盖标签', midLongRank: i + 1
      });
    }
    app.store.saveRadarSnapshot({ capturedAt: new Date(nowMs).toISOString(), poolSize: 18, all: radarAll });

    // 验证 R-only 可独立生成研判，且只选 8 席（含 1 overextended + 1 downtrend + 6 共振/回踩），跳过 archiveLimited 与未知阶段
    const rOnlyRes = await post('/api/ai/market-brief', { window: 5 });
    assert.equal(rOnlyRes.status, 200);
    const rOnly = await rOnlyRes.json();
    assert.equal(rOnly.status, 'ok');
    assert.equal(rOnly.asOf, '2026-12-25', 'R-only 报告 asOf 应取所选 R 的最大观察日而非昨日定稿日');
    assert.equal(capturedPayloads.length, 1);

    const sentFacts = JSON.parse(capturedPayloads[0].messages[1].content);
    const rList = sentFacts.evidence.filter(e => e.id.startsWith('R'));
    assert.equal(rList.length, 8, '最多选 8 只代表 ETF');
    assert.equal(rList.some(r => r.midLongStage === 'overextended'), true, '必须预留高位过热代表');
    assert.equal(rList.some(r => r.midLongStage === 'downtrend'), true, '必须预留走弱赛道代表');
    assert.equal(rList.filter(r => ['resonance_reasonable', 'pullback_watch'].includes(r.midLongStage)).length, 6);
    assert.equal(rList.some(r => r.code === RADAR_ETF_POOL[9].code), false, 'archiveLimited 降级项必须被跳过');
    assert.equal(rList.some(r => r.code === RADAR_ETF_POOL[10].code), false, '非法阶段枚举必须被过滤');
    assert.equal(rList.every(r => r.date === '2026-12-25' && r.historyLastDate === '2026-12-24' && r.finalized === false), true, '盘中 R 必须标 finalized=false 且保留真实观察日与昨日定稿日');
    assert.equal(rList.some(r => r.midLongLabel === '恶意覆盖标签'), false, 'midLongLabel 必须由服务端封闭映射派生');

    // GET /api/market/intel 命中缓存且零额外调用
    const intelAfter = await (await get('/api/market/intel?window=5')).json();
    assert.equal(intelAfter.latestBrief?.status, 'ok');
    assert.ok(intelAfter.briefRevision);
    assert.equal(capturedPayloads.length, 1);

    // 底层 ETF 覆盖缩窗 -> 标 midLongStale -> briefRevision 改变且 latestBrief 自动失效为 null（零模型调用）
    publishEtfHist(app.store, RADAR_ETF_POOL[0].code, histBarsPrev.slice(-45), { priceRevision: 1 });
    const intelStale = await (await get('/api/market/intel?window=5')).json();
    assert.equal(intelStale.latestBrief, null, '雷达缩窗失真后旧研判缓存必须自动失效');
    assert.notEqual(intelStale.briefRevision, intelAfter.briefRevision);
    assert.equal(capturedPayloads.length, 1);

    // M1 回归：昨日定稿 M（2026-12-24）+ 今日盘中 R（2026-12-25）混合时，报告 asOf 必须取最新观察日 2026-12-25
    app.intel.store.putPulse(intelPulse('2026-12-24', { domain: 'simple' }));
    const mixedRes = await post('/api/ai/market-brief', { window: 5 });
    assert.equal(mixedRes.status, 200);
    const mixed = await mixedRes.json();
    assert.equal(mixed.asOf, '2026-12-25', 'M1: 昨日 M + 今日盘中 R 混合时，报告 asOf 不得回退为昨日');
});

test('阶段 C OCR H2 回归: 相同公共行情下，空账本与 660 日吊灯持仓在 500 根外远端冲突时均保持 500 根公共窗口', async () => {
  const now = Date.parse('2026-12-25T15:10:00+08:00');
  const bars660 = makeBars(660, '2026-12-25', 1.5);
  const conflictDate = bars660[60].date; // 第 60 根（位于最近 500 根公共窗口之外）
  const alt660 = bars660.map(b => b.date === conflictDate ? { ...b, close: +(b.close * 1.2).toFixed(3), high: +(b.high * 1.2).toFixed(3) } : b);
  const last = bars660.at(-1);
  const prev = bars660.at(-2);
  const prefetchedQuote = {
    source: 'tencent-sandbox', code: '510300', name: '沪深300ETF',
    quoteDate: last.date, quoteObservedAt: Date.parse('2026-12-25T15:00:00+08:00'),
    price: last.close, prevClose: prev.close, open: last.open, high: last.high, low: last.low,
    volume: last.volume, amount: 1e8, pctChange: +((last.close / prev.close - 1) * 100).toFixed(2)
  };
  async function collectWithLedger(withLongHolding) {
    const dir = mkdtempSync(join(tmpdir(), 'finsoft-stage-c-h2-'));
    const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    try {
      store.syncDataEngine('simple', 'simple');
      const sym = normalizeSymbol('510300', 'etf');
      const ex = store.findWatchBySecid(sym.secid);
      if (ex) store.deleteWatchItem(ex.id, ex.decisionRevision);
      if (withLongHolding) {
        store.saveWatchItem({
          ...sym, name: '沪深300ETF', enabled: true, positionStatus: 'holding',
          preferredStrategy: 'atr_vol_trend', costPrice: 1.6, holdingShares: 1000,
          positionOpenedAt: `${bars660[5].date}T10:00:00+08:00`, positionBasisAt: `${bars660[5].date}T10:00:00+08:00`
        });
      }
      const collector = new SandboxMarketCollector(null, store, { now: () => now, marketMode: 'simple' });
      collector.history.configure({
        sourceDomain: 'simple',
        sources: [
          { id: 'tencent', async bars(_ctx, _sym, { limit }) { return bars660.slice(-limit); } },
          { id: 'sina', async bars(_ctx, _sym, { mode, limit }) { return mode === 'qfq' ? [] : alt660.slice(-limit); } }
        ]
      });
      const view = await collector.collectDailyView(sym, 500, prefetchedQuote, { fallbackLimit: 260, deferArchiveRetry: true });
      const saved = store.readMarketHistory(sym.tencentCode);
      return { skipReason: view.skipReason, barsLen: view.bars.length, savedLen: saved?.raw?.length, valid: saved?.valid };
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  const emptyRes = await collectWithLedger(false);
  const holdingRes = await collectWithLedger(true);
  assert.equal(emptyRes.skipReason, '');
  assert.equal(holdingRes.skipReason, '', 'H2: 500 根外远端冲突不得让持仓 ETF 雷达采集整只失败');
  assert.equal(emptyRes.barsLen, 500);
  assert.equal(holdingRes.barsLen, 500, 'H2: 空账本与长窗持仓均应取得相同的 500 根公共窗口');
  assert.equal(holdingRes.valid, true);
});

test('阶段 C 模块 2: uptrend 分时段 TTL（盘前/盘中5分与逐分钟截断/午休至13:00/盘后与休市至24:00）与 verifiedResult 一致', async () => {
  const mkBars120 = endDate => makeBars(120, endDate, 10).map((b, idx, arr) => {
    const close = +(10 + (idx / arr.length) * 3).toFixed(2);
    return { ...b, open: close, high: +(close * 1.01).toFixed(2), low: +(close * 0.99).toFixed(2), close, volume: 100000 };
  });

  async function runAt(isoNow, quoteIso, { holidays = [] } = {}) {
    let clock = Date.parse(isoNow);
    const quoteMs = Date.parse(quoteIso);
    const reqDate = latestCompletedTradingDate(clock, holidays);
    const bars = mkBars120(reqDate);
    const last = bars.at(-1);
    const prev = bars.at(-2);
    const livePrice = +(last.close * 1.015).toFixed(2);
    const liveHigh = +(livePrice * 1.01).toFixed(2);
    const liveLow = +(last.close * 0.995).toFixed(2);
    const liveOpen = +(last.close * 1.002).toFixed(2);
    const isIntradayQuote = quoteIso.slice(0, 10) > reqDate;
    const qClose = isIntradayQuote ? livePrice : last.close;
    const qPrev = isIntradayQuote ? last.close : prev.close;
    const qHigh = isIntradayQuote ? liveHigh : last.high;
    const qLow = isIntradayQuote ? liveLow : last.low;
    const qOpen = isIntradayQuote ? liveOpen : last.open;
    const qVol = 500000; // 50万手
    const qAmount = Math.round(qVol * 100 * qClose);
    const benchHist = finalizedTestHistory({
      kind: 'index', raw: bars, adjusted: bars, priceRevision: 1,
      revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
    });
    const fetchImpl = async url => {
      const s = String(url);
      if (s.includes('push2.eastmoney.com')) {
        const pct = +((qClose / qPrev - 1) * 100).toFixed(2);
        return Response.json({
          data: {
            diff: [{
              f12: '600519', f13: 1, f14: '贵州茅台', f2: qClose, f3: pct, f5: qVol, f6: qAmount, f8: 2.0,
              f9: 20, f10: 1.5, f15: qHigh, f16: qLow, f17: qOpen, f18: qPrev,
              f20: 100e8, f23: 5, f24: 25, f62: 1e7, f100: '酿酒行业', f124: Math.floor(quoteMs / 1000)
            }]
          }
        });
      }
      if (s.includes('proxy.finance.qq.com')) {
        const u = new URL(s);
        const [code, , , , limit, mode = ''] = (u.searchParams.get('param') || '').split(',');
        const rows = bars.slice(-Number(limit || 120)).map(b => [b.date, b.open, b.close, b.high, b.low, b.volume]);
        return Response.json({ code: 0, data: { [code]: { [mode + 'day']: rows } } });
      }
      if (s.includes('sina.com.cn') || s.includes('sina.cn')) {
        return Response.json(bars.slice(-5).map(b => ({ day: b.date, open: b.open, close: b.close, high: b.high, low: b.low, volume: b.volume * 100 })));
      }
      throw new Error('Unexpected URL: ' + s);
    };
    const svc = new ScreenerService({
      getSettings: () => ({ holidays }),
      getBenchmarkHistory: () => benchHist,
      getSourceDomain: () => 'simple',
      isLiveScanBusy: () => false,
      now: () => clock,
      fetchImpl
    });
    const result = await svc.run('uptrend', { minMarketCapYi: 10, minAmountYi: 1, maxBias20Pct: 30, limit: 10 });
    return { svc, result, setClock: ms => { clock = ms; } };
  }

  // 1) 盘中 10:05:00 + 报价 10:04:00 -> 完整 5 分钟至 10:10:00
  {
    const { svc, result, setClock } = await runAt('2026-12-25T10:05:00+08:00', '2026-12-25T10:04:00+08:00');
    assert.equal(result.validUntil, new Date('2026-12-25T10:10:00+08:00').toISOString());
    setClock(Date.parse(result.validUntil) - 1);
    assert.equal(svc.verifiedResult(result.resultId).resultId, result.resultId);
    setClock(Date.parse(result.validUntil));
    assert.throws(() => svc.verifiedResult(result.resultId), { code: 'screener_result_expired' });
  }

  // 2) 盘中 10:05:00 + 较旧报价 10:01:00 -> 逐分钟精确截断至 10:07:00（6 分钟时报价失效）
  {
    const { svc, result, setClock } = await runAt('2026-12-25T10:05:00+08:00', '2026-12-25T10:01:00+08:00');
    assert.equal(result.validUntil, new Date('2026-12-25T10:07:00+08:00').toISOString());
    setClock(Date.parse(result.validUntil) - 1);
    assert.equal(svc.verifiedResult(result.resultId).resultId, result.resultId);
    setClock(Date.parse(result.validUntil));
    assert.throws(() => svc.verifiedResult(result.resultId), { code: 'screener_result_expired' });
  }

  // 3) 交易日午休 11:40:00 + 11:29 报价 -> 有效至下午开盘 13:00:00
  {
    const { svc, result, setClock } = await runAt('2026-12-25T11:40:00+08:00', '2026-12-25T11:29:00+08:00');
    assert.equal(result.validUntil, new Date('2026-12-25T13:00:00+08:00').toISOString());
    setClock(Date.parse('2026-12-25T12:59:59+08:00'));
    assert.equal(svc.verifiedResult(result.resultId).resultId, result.resultId);
  }

  // 4) 盘后 15:10:00 + 15:00 收盘报价 -> 有效至当日午夜 24:00
  {
    const { svc, result, setClock } = await runAt('2026-12-25T15:10:00+08:00', '2026-12-25T15:00:00+08:00');
    assert.equal(result.validUntil, new Date('2026-12-26T00:00:00+08:00').toISOString());
    setClock(Date.parse('2026-12-25T23:59:59+08:00'));
    assert.equal(svc.verifiedResult(result.resultId).resultId, result.resultId);
  }

  // 5) 盘前 08:30:00 + 昨日收盘报价 -> 有效至 09:15:00
  {
    const { result } = await runAt('2026-12-25T08:30:00+08:00', '2026-12-24T15:00:00+08:00');
    assert.equal(result.validUntil, new Date('2026-12-25T09:15:00+08:00').toISOString());
  }

  // 6) 周末周六 12:00:00 + 周五收盘报价 -> 有效至午夜 24:00（跨越 14:57 绝不提前作废）
  {
    const { svc, result, setClock } = await runAt('2026-12-26T12:00:00+08:00', '2026-12-25T15:00:00+08:00');
    assert.equal(result.validUntil, new Date('2026-12-27T00:00:00+08:00').toISOString());
    setClock(Date.parse('2026-12-26T15:30:00+08:00'));
    assert.equal(svc.verifiedResult(result.resultId).resultId, result.resultId, '休市日 15:30 仍必须保持有效');
  }
});

test('阶段 C 浏览器 E2E: 选股过期后仅禁用 AI 点评、仍可看线与加自选，且已打开看图抽屉过 TTL 绝不清屏', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1',
  timeout: 45_000
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finsoft-stage-c-e2e-'));
  const chromePaths = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ];
  let browser;
  for (const executablePath of chromePaths) {
    if (!existsSync(executablePath)) continue;
    try { browser = await chromium.launch({ executablePath, headless: true }); break; } catch {}
  }
  assert.ok(browser, '未找到本机 Chrome/Edge');
  const app = await startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

    const bars = makeBars(60, '2026-12-25', 15);
    await page.route('**/api/intraday/chart*', async route => {
      const u = new URL(route.request().url());
      const tf = u.searchParams.get('timeframe') || 'timeline';
      const minuteBars = [
        { minute: 571, open: 15.05, high: 15.12, low: 15.04, close: 15.10, volume: 1000, amount: 1510000, avgPrice: 15.10 },
        { minute: 572, open: 15.10, high: 15.22, low: 15.09, close: 15.20, volume: 1200, amount: 1824000, avgPrice: 15.15 },
        { minute: 573, open: 15.20, high: 15.28, low: 15.18, close: 15.25, volume: 1100, amount: 1677500, avgPrice: 15.18 }
      ];
      await route.fulfill({
        status: 200,
        json: {
          readOnly: true, emptyState: false, archivedMinuteDates: [],
          symbol: 'sh600036', code: '600036', secid: '1.600036', name: '招商银行', kind: 'stock', timeframe: tf,
          date: '2026-12-25', prevClose: 15.0, source: 'tencent', basis: tf === '1d' ? 'qfq' : 'raw', finalized: true,
          referenceReady: true,
          bars: tf === '1d' ? bars.slice(-30) : minuteBars,
          timeline: tf === '1d' ? [] : minuteBars.map(b => ({ minute: b.minute, close: b.close, avgPrice: b.avgPrice, volume: b.volume, missing: false }))
        }
      });
    });

    const statePromise = page.waitForResponse(r => new URL(r.url()).pathname === '/api/state' && r.status() === 200);
    await page.goto(app.launchUrl);
    await page.waitForSelector('nav [data-view="screener"]');
    const stateRes = await (await statePromise).json();

    // 1) Mock 短寿命（1.2s）趋势选股结果，先在未过期时点开抽屉看图，跨过 TTL 验证画布不被清屏
    let uptrendCalls = 0;
    await page.route('**/api/screener/uptrend', async route => {
      uptrendCalls++;
      const now = Date.now();
      await route.fulfill({
        status: 200,
        json: {
          resultId: 'stage-c-res-' + uptrendCalls,
          source: 'eastmoney', actualSource: 'eastmoney', candidateScope: 'eastmoney_dual_rank',
          screenerContextVersion: stateRes.screenerContextVersion,
          requiredDate: '2026-12-25',
          capturedAt: new Date(now).toISOString(),
          validUntil: new Date(now + 1200).toISOString(),
          stats: { received: 20, unique: 20, shortlisted: 10, qualified: 2, verified: 1, conflictCount: 0, missingCount: 0, timeoutCount: 0 },
          verifiedItems: [{
            code: '600036', secid: '1.600036', tencentCode: 'sh600036', name: '招商银行', kind: 'stock',
            price: 15.25, pctChange: 1.67, stageTag: 'near_ma20', bias20Pct: 1.1, rs20Pct: 3.2, volRatio20: 1.3,
            uptrendScore: 84, verified: true, industry: '银行', amount: 12e8, r2: 0.86,
            peDynamic: 6.5, pb: 0.92, valuationSource: 'eastmoney', weeklyTrend: 'bull', weeklyBarsCount: 24, quoteDate: '2026-12-25'
          }],
          referenceItems: []
        }
      });
    });

    await page.click('nav [data-view="screener"]');
    await page.click('[data-screen-tab="uptrend"]');
    await page.click('#screen-form button.primary');
    await page.waitForSelector('[data-preview="600036"]');

    // 打开详情并切到看图页签，等待画布渲染
    await page.click('[data-preview="600036"]');
    await page.waitForSelector('#editor[open]');
    await page.click('#editor [data-detail-tab="chart"]');
    await page.waitForSelector('#editor .kline-canvas svg, #editor .kline-canvas canvas');

    // 等超过 1.2s 的 TTL，触发 view.timer -> 图表必须保留且不被清空，切回详情看到过期提示但“一键加自选”仍可点击
    await page.waitForTimeout(1600);
    const hasChartAfterExpiry = await page.locator('#editor .kline-canvas svg, #editor .kline-canvas canvas').count();
    assert.ok(hasChartAfterExpiry > 0, 'P1-4: 筛选抽屉过 TTL 时正在看的图表绝不能被清屏');

    await page.click('#editor [data-detail-tab="watch"]');
    await page.locator('#editor [data-live]').getByText(/筛选快照已过期/).waitFor();
    assert.equal(await page.locator('#editor [data-join]').isDisabled(), false, '抽屉快照过期后一键加自选仍必须可用');
    await page.click('#editor .close');
    await page.locator('#editor').waitFor({ state: 'hidden' });

    // 2) 回到已过期的趋势选股列表：AI 点评按钮禁用，但看线 [data-preview] 与加自选 [data-pick-watch] 保持可用
    await page.locator('#screen-results .screener-expired-banner').waitFor();
    assert.equal(await page.locator('#btn-ai-screener-comment').isDisabled(), true, '过期后 AI 点评必须禁用');
    assert.equal(await page.locator('[data-preview="600036"]').isDisabled(), false, '过期后点击看线必须保持可用');
    assert.equal(await page.locator('[data-pick-watch="600036"]').isDisabled(), false, '过期后加自选必须保持可用');

    // 从已过期列表再次点看线 -> 默认直接打开图表页签并渲染出线
    await page.click('[data-preview="600036"]');
    await page.waitForSelector('#editor[open]');
    assert.equal(await page.locator('#editor [data-detail-tab="chart"]').getAttribute('aria-pressed'), 'true', '过期行点看线应直接进入图表页签');
    await page.waitForSelector('#editor .kline-canvas svg, #editor .kline-canvas canvas');

    // 验证抽屉外侧遮罩关闭 + 防拖拽误触：从抽屉内拖到左侧遮罩松手不关，直接点击左侧遮罩自动关闭
    const drawerBox = await page.locator('#editor').boundingBox();
    assert.ok(drawerBox && drawerBox.x > 40, '桌面端详情抽屉左侧应留出可点击遮罩区');
    await page.mouse.move(drawerBox.x + 80, drawerBox.y + 160);
    await page.mouse.down();
    await page.mouse.move(15, drawerBox.y + 160);
    await page.mouse.up();
    assert.equal(await page.locator('#editor').evaluate(el => el.open), true, '从抽屉内拖出到遮罩松手不得误关抽屉');
    await page.mouse.click(15, drawerBox.y + 160);
    await page.locator('#editor').waitFor({ state: 'hidden' });

    // H1 回归：首页发起旧 R1 POST 途中，新 GET 返回 R2 且 latestBrief=null，迟到旧 POST 返回后绝不恢复旧 R1
    await page.click('nav [data-view="dashboard"]');
    await page.waitForSelector('#btn-ai-brief-run');
    let postResolve;
    const postStarted = new Promise(r => { postResolve = r; });
    let releasePost;
    const postGate = new Promise(r => { releasePost = r; });
    let intelRev = 'rev-r1';
    await page.route('**/api/market/intel*', async route => {
      await route.fulfill({
        status: 200,
        json: {
          window: 5, domain: 'simple', asOf: '2026-12-25', briefRevision: intelRev,
          latestBrief: null, pulseSeries: [], intradayPulse: null,
          sectorTrends: { strong: [], weak: [], tradeDate: '2026-12-25' },
          news: { items: [], lastSuccessAt: null }
        }
      });
    });
    await page.route('**/api/ai/market-brief', async route => {
      postResolve();
      await postGate;
      await route.fulfill({
        status: 200,
        json: {
          status: 'ok', purpose: 'market', domain: 'simple', asOf: '2026-12-25', window: 5,
          briefRevision: 'rev-r1', generatedAt: Date.now(), cached: false,
          observations: [{ kind: 'watch', condition: '迟到的旧R1研判绝不能恢复', citations: [{ id: 'R1', code: '510300', name: '沪深300ETF', date: '2026-12-25', finalized: true }] }]
        }
      });
    });
    // 启用 AI 按钮（填入测试配置）后刷新首页进入就绪态
    app.store.saveSettings({ llm: llmCfg });
    const initIntel = page.waitForResponse(r => new URL(r.url()).pathname === '/api/market/intel');
    await page.reload();
    await initIntel;
    await page.waitForSelector('#btn-ai-brief-run:not([disabled])');
    await page.click('#btn-ai-brief-run');
    await postStarted;
    // 在 POST 挂起期间，雷达发生变化并触发一次新 GET 返回 rev-r2 + latestBrief: null
    intelRev = 'rev-r2';
    app.store.saveRadarSnapshot({ capturedAt: new Date(Date.now() + 1000).toISOString(), poolSize: 18, all: [] });
    const rev2Get = page.waitForResponse(r => new URL(r.url()).pathname === '/api/market/intel');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await (await rev2Get).finished();
    // 释放迟到旧 POST（携带 rev-r1），前端必须丢弃而非展示旧 R1
    releasePost();
    await page.waitForTimeout(400);
    const briefText = await page.locator('[data-ai-brief-body]').innerText();
    assert.doesNotMatch(briefText, /迟到的旧R1研判绝不能恢复/, 'H1: 更新后的 GET 已撤销研判，迟到旧 POST 绝不能恢复旧内容');

    assert.deepEqual(errors, [], `不应有前端报错或 CSP 违规，实际：${errors.join('; ')}`);
  } finally {
    await app.close();
    await browser.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
