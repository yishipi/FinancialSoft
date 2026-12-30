import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { HithinkClient } from '../src/market/hithink.js';
import { normalizeSymbol } from '../src/input.js';
import { recentDates } from '../src/sectorTrend.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { createApi } from '../public/api.js';
import {
  formatAiNoMaterialReason, formatFinancialStatus, formatIntelError, formatNewsMissingReason,
  renderAiObservations, renderBreadthBarSvg, renderPulseTrendSvg, renderSectorTrendsTable
} from '../public/views/shared.js';
import { pulse, end, time } from './intel-fixture.js';
import { publishTestHistory } from './fixtures/published-daily.mjs';

const BROWSER_TESTS = process.env.FINSOFT_BROWSER_TESTS === '1';

test('Step 4–5 前端纯函数与 API 契约：SVG 零内联样式、证据转义防 XSS、无资料口径与白名单对齐', async () => {
  const calls = [];
  const api = createApi({
    async request(req) {
      calls.push(req);
      return { ok: true };
    }
  });
  await api.getMarketIntel(3);
  await api.refreshMarketNews({});
  await api.refreshMarketNews({ code: '600519' });
  await api.runAiMarketBrief({ window: 5, force: false });
  await api.runAiNoticeAudit({ code: '600519', force: true });
  await api.runAiScreenerComment({ resultId: 'res-1', codes: ['600519'] });
  assert.deepEqual(calls.map(c => [c.method, c.path, c.body]), [
    ['GET', '/api/market/intel?window=3', undefined],
    ['POST', '/api/market/news/refresh', {}],
    ['POST', '/api/market/news/refresh', { code: '600519' }],
    ['POST', '/api/ai/market-brief', { window: 5, force: false }],
    ['POST', '/api/ai/notice-audit', { code: '600519', force: true }],
    ['POST', '/api/ai/screener-comment', { resultId: 'res-1', codes: ['600519'] }]
  ]);

  // SVG 渲染器与行业强弱榜：零内联 style=、不补满 8 个、缺失值显示 —
  const breadthHtml = renderBreadthBarSvg({ upCount: 3200, flatCount: 150, downCount: 1650 });
  assert.match(breadthHtml, /class="breadth-svg"/);
  assert.doesNotMatch(breadthHtml, /\bstyle\s*=/i);

  const dates = recentDates(end, 6);
  const pulseSvg = renderPulseTrendSvg(
    dates.map((d, i) => pulse(d, { totalAmountYi: 10000 + i * 500, marketScore: 55 + i * 3 })),
    pulse(end, { finalized: false, totalAmountYi: 6200, marketScore: 70 })
  );
  assert.match(pulseSvg, /class="pulse-svg"/);
  assert.match(pulseSvg, /pulse-bar-live/);
  assert.doesNotMatch(pulseSvg, /\bstyle\s*=/i);

  const sectorHtml = renderSectorTrendsTable({
    tradeDate: end, window: 5, source: 'hithink', boardType: 'industry',
    coverageDays: 2, expectedCount: 320, validCount: 318, comparableCount: 0,
    missingReason: 'insufficient_history', benchmarkPct: 1.2,
    strong: [{ source: 'hithink', boardType: 'industry', code: '881121.TI', name: '半导体', evidenceTier: 'vendor_close', upRatio: null, returnPct: 6.4, streak: 2, coverageDays: 2, excessPctPoints: 5.2, mainNetInflow5: null }],
    weak: []
  });
  assert.match(sectorHtml, /单源研究收盘/);
  assert.match(sectorHtml, /满 5 日后呈现完整多日趋势/);
  assert.match(sectorHtml, /data-intel-sector-code="881121\.TI"/);
  assert.doesNotMatch(sectorHtml, /\bstyle\s*=/i);

  // AI 观察防 XSS 与全五类证据回填
  const aiHtml = renderAiObservations({
    status: 'ok', purpose: 'market', domain: 'simple', asOf: end, window: 5, generatedAt: time(end), cached: false,
    observations: [{
      kind: 'risk',
      condition: '若<script>alert(1)</script>放量滞涨，警惕分化。',
      citations: [
        { id: 'M1', date: end, finalized: true, shClose: 3400, shPctChange: 0.8, totalAmountYi: 15000, marketScore: 68, upRatio: 65 },
        { id: 'S1', date: end, source: 'hithink', boardType: 'industry', code: '881121.TI', name: '半导体', evidenceTier: 'vendor_close', returnPct: 5.5, excessPctPoints: 4.1, streak: 3, mainNetInflow5: null },
        { id: 'N1', date: end, category: 'flash', source: 'hithink', title: '<b>快讯</b>', summary: '', publishedAt: time(end) },
        { id: 'F1', date: end, code: '600519.SH', report: '2025-12-31', values: { roe: 32.1 } },
        { id: 'Q1', date: end, secid: '1.688981', code: '688981', name: '中芯国际', price: 118.5, pctChange: 4.2, stageTag: 'recent_high', bias20Pct: 3.1, rs20Pct: 12, volRatio20: 1.5, uptrendScore: 86.2 }
      ]
    }]
  });
  assert.doesNotMatch(aiHtml, /<script>/i);
  assert.match(aiHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(aiHtml, /M1 .*上证 3400\.00/);
  assert.match(aiHtml, /S1 半导体/);
  assert.match(aiHtml, /F1 报告期 2025-12-31/);
  assert.match(aiHtml, /Q1 中芯国际/);
  assert.doesNotMatch(aiHtml, /\bstyle\s*=/i);

  // 无材料绝不输出“中性”或“无风险”结论
  for (const reason of ['no_public_facts', 'no_notices', 'no_verified_stocks']) {
    const html = renderAiObservations({ status: 'no_material', purpose: 'notice', asOf: end, reason });
    assert.match(html, /不代表|暂不|无可点评/);
    assert.doesNotMatch(html, /评估为中性|确认无风险/);
  }
  assert.match(formatAiNoMaterialReason('no_notices'), /未访问财务接口或大模型/);
  assert.match(formatFinancialStatus('unauthorized'), /不等于无基本面风险/);
  assert.match(formatNewsMissingReason('page_cap'), /8 页 160 条/);
  assert.match(formatIntelError({ code: 'screener_result_expired' }), /重新筛选/);

  // Rust 静态资源白名单零越界
  const appJs = await readFile(join(process.cwd(), 'public', 'app.js'), 'utf8');
  const assetsRs = await readFile(join(process.cwd(), 'apps', 'server', 'src', 'assets.rs'), 'utf8');
  for (const [, rel] of appJs.matchAll(/^import\s+[\s\S]*?\s+from\s+['"]\.\/([^'"]+)['"];/gm)) {
    assert.ok(assetsRs.includes(`"/${rel}"`), `未注册静态路径 /${rel}`);
  }
});

test('Step 4–5 Chrome E2E：市场研判首页、8秒轮询保态、行业精准下钻、5A/5B/5C AI 研判、三视口深浅主题与能力降级', {
  skip: !BROWSER_TESTS && '设置 FINSOFT_BROWSER_TESTS=1 后运行浏览器验收',
  timeout: 70000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-step45-ui-'));
  const now = time(end);
  const client = new HithinkClient({ now: () => now, fetchImpl: async () => { throw new Error('offline'); } });
  const app = await startApp({
    root,
    port: 0,
    autoSchedule: false,
    autoDailyReview: false,
    marketMode: 'sandbox',
    dataEngine: 'legacy',
    compatLegacy: true,
    collectorFactory: () => ({ now: () => now, hithinkClient: client, marketMode: 'sandbox', resetHithinkClient: () => client.reset() }),
    screenerFetch: async () => { throw new Error('offline'); },
    intradayFetch: async url => {
      if (url.includes('trends2')) {
        return Response.json({
          rc: 0,
          data: { name: '上证指数', market: 1, code: '000001', preClose: 3350, trends: [`${end} 09:31,3355,3360,3362,3350,1000,1500000`] }
        });
      }
      return new Response('', { status: 502 });
    }
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const { store, intel } = app;
  for (const seed of store.listWatchlist()) store.deleteWatchItem(seed.id, seed.decisionRevision);
  store.saveSettings({
    llm: { baseUrl: 'https://ai.fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model', enabled: true },
    hithink: { enabled: true, baseUrl: 'https://ht.fixture.invalid', apiKey: 'ht-fixture-key' }
  });

  const holding = store.saveWatchItem({
    ...normalizeSymbol('SH600519'), name: '贵州茅台', enabled: true,
    preferredStrategy: 'boll_top_bottom_v2', positionStatus: 'holding',
    costPrice: 1500, holdingShares: 100, positionOpenedAt: '2026-12-10T10:00:00+08:00'
  });
  const etf = store.saveWatchItem({
    ...normalizeSymbol('SH512880'), name: '证券ETF', enabled: true,
    preferredStrategy: 'auto', positionStatus: 'flat'
  });

  // 写入主库有效大盘观测
  const settingsKey = decisionSettingsKey(store.settings());
  const mktRev = publishTestHistory(store, 'sh000001', end);
  store.recordMarketObservation({
    capturedAt: new Date(now).toISOString(), sessionPhase: 'closed', score: 72, action: 'buy', summary: '量价回暖',
    payload: {
      marketDate: end,
      signal: {
        targetKey: 'MARKET', targetKind: 'market', targetName: 'A股大盘',
        price: 3380, pctChange: 1.15, action: 'buy', actionLabel: '偏多顺势', score: 72, confidence: 82,
        capturedAt: new Date(now).toISOString(), dimensions: [], reasons: ['两市温和放量'], risks: [],
        levels: { quoteDate: end, quoteObservedAt: time(end, '15:00'), decisionSettingsKey: settingsKey, marketHistoryRevision: mktRev, marketHistoryLastDate: end }
      },
      indices: [
        { code: '000001', name: '上证指数', price: 3380, pctChange: 1.15, amount: 6.2e11, quoteDate: end, quoteObservedAt: time(end, '15:00'),
          breadthQuote: { price: 3380, quoteDate: end, quoteObservedAt: time(end, '15:00'), upCount: 1500, downCount: 600, flatCount: 40 } },
        { code: '399001', name: '深证成指', price: 10850, pctChange: 1.48, amount: 7.8e11, quoteDate: end, quoteObservedAt: time(end, '15:00'),
          breadthQuote: { price: 10850, quoteDate: end, quoteObservedAt: time(end, '15:00'), upCount: 2100, downCount: 700, flatCount: 60 } }
      ],
      breadth: { upCount: 3600, downCount: 1300, flatCount: 100, upRatio: 72, coverage: { sh: true, sz: true } },
      totalAmount: 1.4e12,
      sectors: []
    }
  }, { now });

  // 向独立派生库 finsoft-intel.sqlite 写入 6 日完整大盘脉搏、5 日行业强弱与本地快讯
  const dates = recentDates(end, 6);
  const sectorRows = [];
  for (const [i, date] of dates.entries()) {
    intel.store.putPulse(pulse(date, {
      domain: 'sandbox',
      totalAmountYi: i === 5 ? 14000 : 10000,
      marketScore: 55 + i * 3,
      shClose: 3300 + i * 16,
      shPctChange: 0.5
    }));
    sectorRows.push(
      { tradeDate: date, code: '881121.TI', name: '半导体', pctChange: 2.2, mainNetInflow: null, upRatio: null, dataObservedAt: time(date, '15:00'), evidenceTier: 'vendor_close' },
      { tradeDate: date, code: '881155.TI', name: '煤炭开采', pctChange: -1.3, mainNetInflow: null, upRatio: null, dataObservedAt: time(date, '15:00'), evidenceTier: 'vendor_close' }
    );
  }
  intel.store.capture({ source: 'hithink', rows: sectorRows, expectedCount: 320, capturedAt: now });
  intel.store.sync('flash', 'all', [
    { vendorId: 'FL-1', source: 'hithink', publishedAt: now - 60_000, effectiveTradeDate: end,
      title: '贵州茅台发布渠道优化进展', summary: '高端酒批价平稳', symbols: ['600519.SH'] },
    { vendorId: 'FL-2', source: 'hithink', publishedAt: now - 120_000, effectiveTradeDate: end,
      title: '半导体设备景气度延续', summary: '国产替代订单增长', symbols: [] }
  ], now);

  const mainDbChangesBefore = store.db.prepare('PRAGMA data_version').get().data_version;

  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    window.__cspViolations = [];
    window.addEventListener('securitypolicyviolation', e => {
      window.__cspViolations.push(`${e.violatedDirective}:${e.blockedURI || e.sample || ''}`);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  let screenerCtx = '';
  let aiBriefRequests = 0;
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', async res => {
    if (res.url().includes('/api/state') && res.ok()) {
      try {
        const json = await res.json();
        if (json.screenerContextVersion) screenerCtx = json.screenerContextVersion;
      } catch {}
    }
  });

  await page.goto(app.launchUrl);
  await page.locator('#btn-scan-now').waitFor();
  assert.equal(await page.locator('#quick-chart').count(), 0, '侧栏代码快查已移除');
  assert.equal(await page.locator('#dashboard-todos').count(), 0, '首页待处理预警已移除');
  assert.equal(await page.locator('nav [data-view="dashboard"] .nav-label').innerText(), '市场与复盘');
  assert.equal(await page.locator('#workspace h1').innerText(), '市场研判');

  // Step 4：验证真实 /api/market/intel 返回渲染的 6 日量能比、SVG 走势、5 日行业强弱双榜与快讯流
  await page.locator('#dashboard-sector-trends [data-intel-sector-code="881121.TI"]').waitFor();
  assert.match(await page.locator('[data-intel-vol-ratio]').innerText(), /较前 5 日均量 ×1\.40/);
  assert.ok(await page.locator('#dashboard-pulse-trend .pulse-svg .pulse-bar').count() >= 6);
  const sectorText = await page.locator('#dashboard-sector-trends').innerText();
  assert.match(sectorText, /半导体[\s\S]*连涨5日/);
  assert.match(sectorText, /煤炭开采[\s\S]*连跌5日/);
  assert.match(sectorText, /单源研究收盘/);
  assert.match(await page.locator('#daily-review-section').innerText(), /近 60 个交易日历史模拟做 T 缓存摘要/);
  assert.equal(store.db.prepare('PRAGMA data_version').get().data_version, mainDbChangesBefore, '市场研判只读接口不得写入主库');

  // 切换行业窗口：近 5 日 -> 近 3 日，确认向后端发 window=3
  const win3Res = page.waitForResponse(r => r.url().includes('/api/market/intel?window=3'));
  await page.locator('[data-intel-window="3"]').click();
  assert.equal((await win3Res).status(), 200);
  await page.waitForFunction(() => document.querySelector('[data-intel-window="3"]')?.classList.contains('active'));

  // 快讯过滤 + 模拟 8 秒轮询重绘保态（绝不丢失搜索词、焦点、勾选态与窗口，绝不触发 AI）
  const newsSearch = page.locator('#intel-news-search');
  await newsSearch.focus();
  await newsSearch.fill('茅台');
  assert.equal(await page.locator('#dashboard-news .news-item').count(), 1);
  await page.locator('#intel-news-mine').check();
  await newsSearch.focus();
  const pollStateRes = page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  assert.equal((await pollStateRes).status(), 200);
  await page.waitForFunction(() => document.getElementById('intel-news-search')?.value === '茅台');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'intel-news-search', '轮询重绘后快讯搜索框应保留焦点');
  assert.equal(await page.locator('#intel-news-mine').isChecked(), true, '轮询重绘后仅看自选勾选态应保留');
  assert.equal(await page.locator('[data-intel-window="3"]').evaluate(el => el.classList.contains('active')), true, '轮询重绘后近3日窗口应保留');
  assert.equal(aiBriefRequests, 0, '8 秒状态轮询严禁自动触发 AI 研判');
  await newsSearch.fill('');
  assert.equal(await page.locator('#dashboard-news .news-item').count(), 1);
  assert.match(await page.locator('#dashboard-news .news-item').innerText(), /贵州茅台/);
  await page.locator('#intel-news-mine').uncheck();
  assert.equal(await page.locator('#dashboard-news .news-item').count(), 2);

  // 点击核心宽基指数卡 -> 打开右侧分时图抽屉
  await page.locator('.index-card[data-index-chart="sh000001"]').click();
  await page.locator('#editor.stock-drawer').waitFor({ state: 'visible' });
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });

  // 5A AI 市场研判摘要（受控模拟后端响应，检验条件观察与证据回填、防 XSS）
  await page.route('**/api/ai/market-brief', async route => {
    aiBriefRequests++;
    const body = route.request().postDataJSON();
    assert.equal(body.window, 3);
    assert.equal(body.force, false);
    await route.fulfill({
      json: {
        status: 'ok', purpose: 'market', domain: 'sandbox', asOf: end, window: 3, generatedAt: now, cached: false,
        observations: [{
          kind: 'opportunity',
          condition: '若量能维持高位，关注<script>bad()</script>半导体持续性。',
          citations: [
            { id: 'M1', date: end, finalized: true, shClose: 3380, shPctChange: 1.15, totalAmountYi: 14000, marketScore: 72, upRatio: 72 },
            { id: 'S1', date: end, source: 'hithink', boardType: 'industry', code: '881121.TI', name: '半导体', evidenceTier: 'vendor_close', returnPct: 6.75, excessPctPoints: 5.2, streak: 3, mainNetInflow5: null }
          ]
        }]
      }
    });
  });
  await page.locator('#btn-ai-brief-run').click();
  await page.locator('#dashboard-ai-brief .ai-obs-item').waitFor();
  assert.equal(aiBriefRequests, 1);
  const briefText = await page.locator('#dashboard-ai-brief').innerText();
  assert.match(briefText, /仅基于公开市场事实，不含个人持仓与成本/);
  assert.match(briefText, /M1 .*上证 3380\.00/);
  assert.match(briefText, /S1 半导体/);
  assert.equal(await page.locator('#dashboard-ai-brief script').count(), 0);
  await page.unroute('**/api/ai/market-brief');

  // 快讯刷新 429 冷却：弹出友好提示且不清空本地缓存
  await page.route('**/api/market/news/refresh', route =>
    route.fulfill({ status: 429, json: { code: 'news_cooldown', error: '冷却中' } }), { times: 1 });
  await page.locator('#btn-intel-news-refresh').click();
  await page.locator('#dashboard-news .badge.warn').getByText(/30 秒冷却/).waitFor();
  assert.equal(await page.locator('#dashboard-news .news-item').count(), 2, '刷新限频后应保留本地快讯缓存');

  // 跨页行业精准下钻：同源命中自动打开成分股，原源不可用时不跨源替换同名行业
  let sectorStubMode = 'hithink';
  await page.route('**/api/screener/sectors*', async route => {
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    if (sectorStubMode === 'eastmoney_fallback') {
      await route.fulfill({
        json: {
          source: 'eastmoney', actualSource: 'eastmoney', rankingMode: 'weighted',
          requestedSort: 'pctChange', effectiveSort: 'pctChange', missingChannels: ['hithink'],
          capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
          items: [{ code: 'BK1036', source: 'eastmoney', name: '半导体', drilldownSupported: true, strengthScore: 81, pctChange: 2.1 }]
        }
      });
      return;
    }
    await route.fulfill({
      json: {
        source: 'hithink', actualSource: 'hithink', rankingMode: 'pct_only',
        requestedSort: 'pctChange', effectiveSort: 'pctChange', missingChannels: [], catalogCount: 320,
        capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
        items: [{ code: '881121.TI', source: 'hithink', name: '半导体', drilldownSupported: true, strengthScore: null, pctChange: 2.2, batchObservedAt: now }]
      }
    });
  });
  await page.route('**/api/screener/sector-stocks*', async route => {
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    const u = new URL(route.request().url());
    assert.equal(u.searchParams.get('source'), 'hithink');
    assert.equal(u.searchParams.get('code'), '881121.TI');
    await route.fulfill({
      json: {
        source: 'hithink', actualSource: 'hithink', capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
        coverage: { constituentTotal: 2, shszCount: 2, tradableCount: 2, validQuoteCount: 2 },
        constituents: [{ code: '688981', name: '中芯国际' }], estimatedUpRatio: 100,
        pioneerLeader: { name: '中芯国际', pctChange: 4.2 }, coreLeader: { name: '中芯国际', pctChange: 4.2 },
        items: [{ code: '688981', name: '中芯国际', industry: '半导体', price: 118.5, pctChange: 4.2, amount: 8.6e9, ret60d: null, mainNetInflow: null }]
      }
    });
  });
  await page.locator('[data-intel-sector-code="881121.TI"]').click();
  await page.locator('#screen-detail').getByText('中芯国际').first().waitFor();

  // 返回市场研判，测试原源不可用时不跨源替换为东财同名行业
  sectorStubMode = 'eastmoney_fallback';
  await page.locator('nav [data-view="dashboard"]').click();
  await page.locator('[data-intel-sector-code="881121.TI"]').waitFor();
  await page.locator('[data-intel-sector-code="881121.TI"]').click();
  await page.locator('#screen-detail').getByText(/未跨源替换原行业/).waitFor();
  await page.unroute('**/api/screener/sectors*');
  await page.unroute('**/api/screener/sector-stocks*');

  // 5C 选股中心已双源核验前 10 AI 点评（仅发 resultId + 已核验 codes，参考区严禁点评，409 过期自动锁死）
  await page.route('**/api/screener/uptrend', async route => {
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    await route.fulfill({
      json: {
        resultId: 'res-step5c',
        actualSource: 'hithink+tencent_rank', candidateScope: 'hithink_hot_sectors_tencent',
        missingChannels: [], verifiedCount: 1, referenceOnlyCount: 1, conflictCount: 0,
        capturedAt: new Date(now).toISOString(), requiredDate: end, validUntil, screenerContextVersion: screenerCtx,
        stats: { received: 50, unique: 50, shortlisted: 10, qualified: 2, verified: 1, conflictCount: 0, missingCount: 1, timeoutCount: 0, hardChecked: 50, hardRejected: 40, missingHardFields: 0 },
        verifiedItems: [{
          code: '688981', name: '中芯国际', industry: '半导体', price: 118.5, pctChange: 4.2, amount: 8.6e9,
          uptrendScore: 86.2, stageTag: 'recent_high', r2: 0.9, volRatio20: 1.5, rs20Pct: 12, bias20Pct: 3.1, verified: true, bollV2Signal: 'BUY2'
        }],
        referenceItems: [{
          code: '300308', name: '中际旭创', industry: '通信', price: 160, pctChange: 2.1, amount: 4.2e9,
          uptrendScore: 79, stageTag: 'trend_hold', r2: 0.85, volRatio20: 1.2, rs20Pct: 8, bias20Pct: 4.2, verified: false
        }]
      }
    });
  });
  let commentCall = 0;
  await page.route('**/api/ai/screener-comment', async route => {
    commentCall++;
    const body = route.request().postDataJSON();
    assert.deepEqual(body, { resultId: 'res-step5c', codes: ['688981'] }, '5C 仅允许提交 resultId 与已核验区 codes，禁止参考票或 contextSummary');
    if (commentCall === 2) {
      await route.fulfill({ status: 409, json: { code: 'screener_result_expired', error: '选股结果已过期' } });
      return;
    }
    await route.fulfill({
      json: {
        status: 'ok', purpose: 'screener', domain: 'sandbox', asOf: end, window: 1, generatedAt: now, cached: false, resultId: 'res-step5c',
        observations: [{
          kind: 'watch', code: '688981', condition: '量能放大且乖离合理，留意放量后的回踩承接。',
          citations: [{ id: 'Q1', date: end, code: '688981', name: '中芯国际', price: 118.5, pctChange: 4.2, stageTag: 'recent_high', bias20Pct: 3.1, rs20Pct: 12, volRatio20: 1.5, uptrendScore: 86.2 }]
        }]
      }
    });
  });
  await page.locator('[data-screen-tab="uptrend"]').click();
  await page.locator('#screen-form button.primary').click();
  await page.locator('#btn-ai-screener-comment').waitFor();
  await page.locator('#btn-ai-screener-comment').click();
  await page.locator('.ai-comment-note[data-ai-comment-code="688981"]').waitFor();
  assert.equal(await page.locator('.ai-comment-note[data-ai-comment-code="300308"]').count(), 0, '参考区不得出现 AI 点评');
  // 再次点击模拟 409 screener_result_expired -> 自动标过期并禁用按钮
  await page.locator('#btn-ai-screener-comment').click();
  await page.locator('#screen-results').getByText(/结果已过期，只读展示/).waitFor();
  assert.equal(await page.locator('#btn-ai-screener-comment').isDisabled(), true);
  await page.unroute('**/api/screener/uptrend');
  await page.unroute('**/api/ai/screener-comment');

  // 5B 个股详情抽屉：先同步公告 -> 再 AI 排雷（含财务指标覆盖说明）；ETF 不展示公告排雷
  await page.route('**/api/market/news/refresh', async route => {
    const body = route.request().postDataJSON();
    assert.equal(body.code, 'sh600519');
    await route.fulfill({
      json: {
        lastSuccessAt: now, status: 'ok', missingReason: null,
        items: [{ id: 'NT-1', source: 'hithink', category: 'notice', publishedAt: now - 3600_000, effectiveTradeDate: end,
          title: '2026年中期分红实施公告', summary: '现金分红方案落地', symbols: ['600519.SH'], contentHash: 'nh1', fetchedAt: now }]
      }
    });
  });
  await page.route('**/api/ai/notice-audit', async route => {
    const body = route.request().postDataJSON();
    assert.equal(body.code, 'sh600519');
    await route.fulfill({
      json: {
        status: 'ok', purpose: 'notice', domain: 'sandbox', asOf: end, window: 30, generatedAt: now, cached: false,
        code: '600519.SH', noticeCount: 1, financialStatus: 'ok',
        observations: [{
          kind: 'watch', condition: '分红公告落地，关注除权后资金承接。',
          citations: [
            { id: 'N1', date: end, category: 'notice', source: 'hithink', title: '2026年中期分红实施公告', summary: '', publishedAt: now - 3600_000 },
            { id: 'F1', date: end, code: '600519.SH', report: '2025-12-31', values: { roe: 32.1 } }
          ]
        }]
      }
    });
  });
  await page.locator('nav [data-view="positions"]').click();
  await page.locator('[data-subview="watchlist"]').click();
  await page.locator(`#watch-row-${holding.id} button.stock-name`).click();
  await page.locator('#editor.stock-drawer [data-notice-panel]').waitFor();
  await page.locator('[data-notice-sync]').click();
  await page.locator('[data-notice-status]').getByText(/2026年中期分红实施公告/).waitFor();
  await page.locator('[data-notice-run]').click();
  await page.locator('[data-notice-result] .ai-obs-item').waitFor();
  const auditText = await page.locator('[data-notice-result]').innerText();
  assert.match(auditText, /已附授权财务指标/);
  assert.match(auditText, /N1 .*2026年中期分红实施公告/);
  assert.match(auditText, /F1 报告期 2025-12-31/);
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  await page.unroute('**/api/market/news/refresh');
  await page.unroute('**/api/ai/notice-audit');

  // ETF 不应展示个股公告排雷卡
  await page.locator(`#watch-row-${etf.id} button.stock-name`).click();
  await page.locator('#editor.stock-drawer').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#editor [data-notice-panel]').count(), 0);
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });

  // 三视口（1440 / 1024 / 390）与浅/深色主题零横向溢出验收
  await page.locator('nav [data-view="dashboard"]').click();
  await page.locator('#dashboard-sector-trends').waitFor();
  for (const theme of ['dark', 'light']) {
    await page.locator(`[data-theme-mode="${theme}"]`).click();
    for (const vp of [{ width: 1440, height: 900 }, { width: 1024, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${theme} ${vp.width}px 不应横向溢出: ${overflow}`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 旧/Rust 后端能力缺失兼容：隐藏 Step 4–5 新增卡片且零 /api/market/intel 请求
  let intelCallsAfterDisable = 0;
  await page.route('**/api/market/intel*', route => {
    intelCallsAfterDisable++;
    return route.continue();
  });
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({
      response,
      json: {
        ...json,
        capabilities: {
          ...json.capabilities,
          marketIntel: false, marketNewsRefresh: false,
          aiMarketBrief: false, aiNoticeAudit: false, aiScreenerComment: false, reviewResearchSummary: false
        }
      }
    });
  });
  await page.reload();
  await page.locator('#btn-scan-now').waitFor();
  assert.equal(await page.locator('#dashboard-sector-trends').count(), 0);
  assert.equal(await page.locator('#dashboard-ai-brief').count(), 0);
  assert.equal(await page.locator('#dashboard-news').count(), 0);
  assert.equal(await page.locator('#dashboard-pulse-trend').count(), 0);
  assert.equal(intelCallsAfterDisable, 0);
  await page.unrouteAll({ behavior: 'wait' });

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
});
