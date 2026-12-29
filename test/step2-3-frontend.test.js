import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { SLOTS } from '../src/intradayResample.js';
import { parseMinuteDays } from '../src/market/intradaySources.js';
import { createApi, createLocalHttpTransport, createRemoteHttpTransport } from '../public/api.js';
import { formatQuoteDiagnostics } from '../public/views/screener.js';
import { publishTestHistory } from './fixtures/published-daily.mjs';

const BROWSER_TESTS = process.env.FINSOFT_BROWSER_TESTS === '1';

test('Step 2–3 前端纯函数与传输契约：retention-preview 路径、quoteDiagnostics 透传与静态资源白名单', async () => {
  const calls = [];
  const adapter = {
    async request(req) {
      calls.push(req);
      return { ok: true };
    }
  };
  const api = createApi(adapter);
  await api.getIntradayRetentionPreview(180);
  assert.deepEqual(calls, [{ method: 'GET', path: '/api/intraday/retention-preview?days=180', body: undefined, signal: undefined }]);

  const diag = { requested: 100, attempted: 80, valid: 0, invalid: 40, skipped: 20, batches: 2, verification: 1, timeout: 1, network: 0 };
  for (const factory of [
    opts => createLocalHttpTransport({ storage: { getItem: () => 'tok', removeItem() {} }, ...opts }),
    opts => createRemoteHttpTransport({ baseUrl: 'https://pulse.example.ts.net', storage: { getItem: () => 'tok', removeItem() {} }, ...opts })
  ]) {
    const transport = factory({
      fetchImpl: async () => Response.json({ code: 'data_unavailable', error: '腾讯批量报价超时', quoteDiagnostics: diag }, { status: 502 })
    });
    await assert.rejects(transport.request({ method: 'POST', path: '/api/screener/uptrend', body: {} }), err =>
      err.status === 502 && err.code === 'data_unavailable' && err.quoteDiagnostics?.timeout === 1 && err.quoteDiagnostics?.requested === 100
    );
  }

  const text = formatQuoteDiagnostics(diag);
  assert.match(text, /请求 100 只/);
  assert.match(text, /触发验证 1 批/);
  assert.match(text, /超时 1 批/);
  assert.equal(formatQuoteDiagnostics(null), '');

  const appJs = await readFile(join(process.cwd(), 'public', 'app.js'), 'utf8');
  const assetsRs = await readFile(join(process.cwd(), 'apps', 'server', 'src', 'assets.rs'), 'utf8');
  for (const [, rel] of appJs.matchAll(/^import\s+[\s\S]*?\s+from\s+['"]\.\/([^'"]+)['"];/gm)) {
    assert.ok(assetsRs.includes(`"/${rel}"`), `未注册静态路径 /${rel}`);
  }
});

test('Step 2–3 Chrome E2E：选股多源/PT下钻/分通道诊断、365天保留预览确认/409重试/延长直存与410超期观察回看', {
  skip: !BROWSER_TESTS && '设置 FINSOFT_BROWSER_TESTS=1 后运行浏览器验收',
  timeout: 60000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-step23-ui-'));
  const now = Date.parse('2027-12-16T15:30:00+08:00');
  const expiredDay = '2026-10-15';
  const freshDay = '2027-12-16';

  const sym = normalizeSymbol('SH600519');
  const buildTrends = (date, count = 240) => ({
    rc: 0,
    data: {
      name: '贵州茅台',
      market: 1,
      code: sym.code,
      preClose: 10,
      trends: SLOTS.slice(0, count).map(m => {
        const hh = String(Math.floor(m / 60)).padStart(2, '0');
        const mm = String(m % 60).padStart(2, '0');
        return `${date} ${hh}:${mm},10,10,10,10,1,1000`;
      })
    }
  });

  const app = await startApp({
    root,
    port: 0,
    autoSchedule: false,
    autoDailyReview: false,
    compatLegacy: true,
    collectorFactory: () => ({ now: () => now }),
    intradayFetch: async url => {
      if (url.includes('trends2')) return Response.json(buildTrends(freshDay, 240));
      return new Response('', { status: 502 });
    }
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const store = app.store;
  for (const seed of store.listWatchlist()) store.deleteWatchItem(seed.id, seed.decisionRevision);
  const holding = store.saveWatchItem({
    ...normalizeSymbol('SH600519'),
    name: '贵州茅台',
    enabled: true,
    preferredStrategy: 'boll_top_bottom_v2',
    positionStatus: 'holding',
    costPrice: 1500,
    holdingShares: 100,
    positionOpenedAt: '2026-10-10T10:00:00+08:00'
  });
  publishTestHistory(store, holding.tencentCode, freshDay);

  // 向真实分钟派生库写入超期日与保留期内归档 + 独立观察事件
  const intradayStore = app.intraday.minutes;
  const ctx = app.intraday.context(sym);
  for (const date of [expiredDay, freshDay]) {
    const parsed = parseMinuteDays('eastmoney', sym, JSON.stringify(buildTrends(date, 240)), now).get(date);
    intradayStore.saveDayBars(sym, date, parsed, ctx);
  }
  intradayStore.observeEvent(
    holding,
    { levels: { quoteDate: expiredDay, quoteObservedAt: Date.parse('2026-10-15T10:15:00+08:00') }, price: 1528.5 },
    { status: 'eligible', action: 't_sell', effectivePolicy: 'core_t0', reason: '超期日独立留存的高抛观察记录', triggerSource: 'r_breaker' },
    'sandbox',
    Date.parse('2026-10-15T10:15:00+08:00')
  );

  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    window.__cspViolations = [];
    window.addEventListener('securitypolicyviolation', e => {
      window.__cspViolations.push(`${e.violatedDirective}:${e.blockedURI || e.sample || ''}`);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  let screenerCtx = '';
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

  // 侧栏分钟归档状态提示（初始未确认开启）
  await page.locator('#archive-pulse').waitFor({ state: 'visible' });
  assert.match(await page.locator('#archive-pulse').innerText(), /已存 2 日 · 留 365 天\(待开启\)/);

  // ===== Step 2 选股中心多源/PT下钻/分通道统计与报价诊断 =====
  let sectorMode = 'tencent';
  await page.route('**/api/screener/sectors*', async route => {
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    if (sectorMode === 'hithink') {
      await route.fulfill({
        json: {
          source: 'hithink', actualSource: 'hithink', rankingMode: 'pct_only',
          requestedSort: 'strength', effectiveSort: 'pctChange', missingChannels: [],
          catalogCount: 320, capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
          items: [{ code: '881121.TI', source: 'hithink', name: '半导体', drilldownSupported: true, strengthScore: null, pctChange: 2.84, batchObservedAt: now }]
        }
      });
      return;
    }
    await route.fulfill({
      json: {
        source: 'tencent', actualSource: 'tencent', rankingMode: 'weighted',
        requestedSort: 'strength', effectiveSort: 'strength', missingChannels: ['hithink', 'eastmoney'],
        capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
        items: [
          { code: 'PT01801210', source: 'tencent', name: '半导体设备', drilldownSupported: true, strengthScore: 78.2, pctChange: 3.1, upRatio: null, mainNetInflow: null, leaderName: '' },
          { code: 'BAD999', source: 'tencent', name: '非合规分类', drilldownSupported: false, strengthScore: null, pctChange: 1.2, upRatio: null, mainNetInflow: null, leaderName: '' }
        ]
      }
    });
  });
  await page.route('**/api/screener/sector-stocks*', async route => {
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    await route.fulfill({
      json: {
        source: 'tencent', actualSource: 'tencent', degraded: true,
        upRatio: null, estimatedUpRatio: null, sampleLabel: '涨幅榜样本中的代表股',
        quoteDiagnostics: { requested: 60, attempted: 60, valid: 2, invalid: 0, skipped: 0, batches: 2, verification: 0, timeout: 0, network: 0 },
        capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
        pioneerLeader: { name: '海光信息', pctChange: 5.32 }, coreLeader: { name: '中芯国际', pctChange: 4.18 },
        items: [{ code: '688041', name: '海光信息', industry: '半导体设备', price: 146.8, pctChange: 5.32, amount: 5.24e9, ret60d: 38.1, mainNetInflow: null }]
      }
    });
  });

  await page.locator('nav [data-view="screener"]').click();
  await page.locator('[data-board="PT01801210"][data-board-source="tencent"]').waitFor();
  assert.equal(await page.locator('[data-board="BAD999"]').count(), 0, '非 PT 板块禁止渲染可下钻按钮');
  assert.match(await page.locator('#screen-results').innerText(), /已跳过 同花顺、东方财富/);
  await page.locator('[data-board="PT01801210"]').click();
  await page.locator('#screen-detail').getByText(/涨幅榜样本中的代表股/).waitFor();
  assert.doesNotMatch(await page.locator('#screen-detail').innerText(), /估算上涨占比/);

  // 切到同花顺 pct_only：不渲染“强度”列，提示排序改按涨幅
  sectorMode = 'hithink';
  await page.locator('#screen-form [name="source"]').selectOption('hithink');
  await page.locator('[data-board="881121.TI"]').waitFor();
  assert.equal(await page.locator('#screen-results th', { hasText: '强度' }).count(), 0);
  assert.match(await page.locator('#screen-results').innerText(), /请求「综合强度」已改按「涨幅」/);

  // 主升浪：已核验与仅供参考分区隔离 + 分通道统计 + 502 quoteDiagnostics 诊断
  let uptrendFail = false;
  await page.route('**/api/screener/uptrend', async route => {
    if (uptrendFail) {
      await route.fulfill({
        status: 502,
        json: {
          code: 'data_unavailable', error: '腾讯批量报价超时，请稍后重试',
          quoteDiagnostics: { requested: 120, attempted: 80, valid: 0, invalid: 0, skipped: 40, batches: 2, verification: 0, timeout: 2, network: 0 }
        }
      });
      return;
    }
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    await route.fulfill({
      json: {
        actualSource: 'hithink+tencent_rank',
        candidateScope: 'hithink_hot_sectors_tencent',
        missingChannels: ['eastmoney'],
        missingIndustryLists: ['881199.TI'],
        candidateBudgetExceeded: true,
        partialBudgetExceeded: false,
        verifiedCount: 1,
        referenceOnlyCount: 1,
        conflictCount: 2,
        capturedAt: new Date(now).toISOString(),
        requiredDate: freshDay,
        validUntil,
        screenerContextVersion: screenerCtx,
        channelStats: {
          hithink: { received: 240, unique: 210, selected: 180, truncated: 30 },
          tencent_rank: { received: 200, unique: 170, selected: 170, truncated: 0 },
          union: { received: 350, unique: 310, selected: 310, truncated: 0 }
        },
        quoteDiagnostics: { requested: 310, attempted: 310, valid: 295, invalid: 15, skipped: 0, batches: 8, verification: 0, timeout: 0, network: 0 },
        stats: { received: 310, unique: 295, shortlisted: 45, qualified: 4, verified: 1, conflictCount: 2, missingCount: 1, timeoutCount: 0, hardChecked: 295, hardRejected: 250, missingHardFields: 0 },
        verifiedItems: [{
          code: '688981', name: '中芯国际', industry: '半导体', price: 119.25, pctChange: 4.18, amount: 8.62e9,
          uptrendScore: 86.4, stageTag: 'recent_high', r2: 0.91, volRatio20: 1.65, rs20Pct: 12.4, bias20Pct: 3.1,
          verified: true, bollV2Signal: 'BUY2', candidateSources: ['hithink', 'tencent_rank'],
          hotIndustryCodes: ['881121.TI'], factorBreakdown: { sector: 100 }
        }],
        referenceItems: [{
          code: '300308', name: '中际旭创', industry: '', price: 162.4, pctChange: 2.6, amount: 4.5e9,
          uptrendScore: 79.1, stageTag: 'trend_hold', r2: 0.85, volRatio20: 1.2, rs20Pct: 8.1, bias20Pct: 4.5,
          verified: true, bollV2Signal: 'BUY1', candidateSources: ['tencent_rank'],
          hotIndustryCodes: [], factorBreakdown: { sector: null }
        }]
      }
    });
  });

  await page.locator('[data-screen-tab="uptrend"]').click();
  await page.locator('#screen-form button.primary').click();
  await page.getByText('已双源核验', { exact: true }).waitFor();
  await page.getByText('仅供参考 · 未完成双源核验（不计布林共振）', { exact: true }).waitFor();
  assert.match(await page.locator('#screen-results').innerText(), /前\s*8\s*强势行业/);
  assert.match(await page.locator('#screen-results').innerText(), /候选阶段超过 6\.5 秒预算/);
  const refRow = page.locator('#screen-results tr', { hasText: '中际旭创' });
  assert.equal(await refRow.getByText(/双源核验|BUY1/).count(), 0, '参考区严禁标注双源或布林共振');
  assert.match(await refRow.innerText(), /缺独立来源 · 仅供参考/);
  await page.locator('#screen-results details summary').click();
  assert.match(await page.locator('#screen-results .mini-stats-table').innerText(), /同花顺[\s\S]*240[\s\S]*180[\s\S]*30/);

  uptrendFail = true;
  await page.locator('#screen-form button.primary').click();
  await page.locator('#screen-results .screener-error').waitFor();
  assert.match(await page.locator('#screen-results .screener-error').innerText(), /腾讯批量报价超时[\s\S]*超时 2 批/);
  assert.equal(await page.locator('#screen-results').getByText(/本轮没有符合条件/).count(), 0);
  await page.unroute('**/api/screener/sectors*');
  await page.unroute('**/api/screener/sector-stocks*');
  await page.unroute('**/api/screener/uptrend');

  // ===== Step 3 设置页保留期：不干扰常规保存、预览确认、409 重试、延长直存、缩短再确认与 503 =====
  await page.locator('nav [data-view="settings"]').click();
  await page.locator('#retention-settings-section').waitFor();
  assert.match(await page.locator('#retention-status-badge').innerText(), /待首次确认开启/);
  assert.match(await page.locator('#retention-settings-section').innerText(), /2026-10-15 ~ 2027-12-16/);

  // 仅修改扫描间隔，未触碰保留期 -> 直接保存成功，绝不弹出 409
  await page.locator('#settings-form [name="scanIntervalSeconds"]').fill('45');
  await page.locator('#btn-save-settings').click();
  await page.getByText('系统设置已保存', { exact: true }).waitFor();
  assert.equal(store.settings().scanIntervalSeconds, 45);
  assert.equal(store.settings().intradayRetentionConfirmed, false);

  // 点击「预览并开启滚动清理」 -> 展示持仓影响与不可恢复警示，模拟首次 409 preview_changed 自动重拉预览再确认成功
  let fail409Once = true;
  await page.route('**/api/settings/save', async route => {
    if (fail409Once) {
      fail409Once = false;
      await route.fulfill({ status: 409, json: { code: 'retention_preview_changed', error: '清理范围已变化，请重新预览确认' } });
      return;
    }
    await route.continue();
  });
  await page.locator('#btn-preview-retention').click();
  await page.locator('#editor').waitFor({ state: 'visible' });
  const modalText = await page.locator('#editor').innerText();
  assert.match(modalText, /无法通过调大天数找回已删除的分钟归档/);
  assert.match(modalText, /2026-10-15/);
  assert.match(modalText, /1 只（持仓 1 只）/);
  await page.locator('#editor-submit').click();
  await page.locator('#editor').getByText(/清理范围已变化，请核对最新影响后重新确认/).waitFor();
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  await page.unroute('**/api/settings/save');

  await page.waitForFunction(() => document.getElementById('retention-status-badge')?.textContent?.includes('已开启滚动清理'));
  assert.equal(store.settings().intradayRetentionConfirmed, true);
  assert.equal(store.settings().intradayMinuteRetentionDays, 365);

  // 已开启后延长天数（365 -> 500）：直接保存，不弹确认框
  await page.locator('#settings-form [name="intradayMinuteRetentionDays"]').fill('500');
  await page.locator('#btn-save-settings').click();
  await page.getByText('系统设置已保存', { exact: true }).waitFor();
  assert.equal(await page.locator('#editor').isVisible(), false);
  assert.equal(store.settings().intradayMinuteRetentionDays, 500);

  // 缩短天数（500 -> 90）：自动走预览确认弹窗并成功落盘
  await page.locator('#settings-form [name="intradayMinuteRetentionDays"]').fill('90');
  await page.locator('#btn-save-settings').click();
  await page.locator('#editor').waitFor({ state: 'visible' });
  assert.match(await page.locator('#editor-title').innerText(), /确认缩短分钟归档保留期/);
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => Number(document.querySelector('#settings-form [name="intradayMinuteRetentionDays"]')?.value) === 90);
  assert.equal(store.settings().intradayMinuteRetentionDays, 90);

  // 模拟 503 retention_unavailable：弹出友好提示
  await page.route('**/api/intraday/retention-preview*', route =>
    route.fulfill({ status: 503, json: { code: 'retention_unavailable', error: '分钟归档预览不可用，请稍后重试' } }), { times: 1 });
  await page.locator('#btn-preview-retention').click();
  await page.locator('#notice.error').getByText(/分钟归档预览不可用/).waitFor();

  // ===== Step 3 图表抽屉：单标归档覆盖展示 + 410 超期分钟自动读取独立保留的观察记录 =====
  await page.locator('nav [data-view="positions"]').click();
  await page.locator(`#watch-row-${holding.id} [data-chart-watch]`).click();
  await page.locator('#editor.stock-drawer').waitFor({ state: 'visible' });
  await page.waitForFunction(() => /本标本地 1m 已归档/.test(document.querySelector('[data-market-coverage]')?.textContent || ''));
  assert.match(await page.locator('[data-market-coverage]').innerText(), /默认覆盖近 60 交易日/);

  // 模拟选择已超期历史日（触发真实后端 410 intraday_expired + GET /api/intraday/replay 读取独立观察事件）
  await page.evaluate(day => {
    const sel = document.querySelector('[data-market-dates]');
    sel.append(new Option(day, day));
    sel.value = day;
    sel.dispatchEvent(new Event('change'));
  }, expiredDay);
  await page.locator('[data-market-expired] .expired-box').waitFor();
  await page.locator('[data-expired-events]').getByText(/超期日独立留存的高抛观察记录/).waitFor();
  assert.match(await page.locator('[data-market-expired]').innerText(), /分钟归档已超期/);
  await page.locator('[data-expired-daily]').click();
  await page.waitForFunction(() =>
    document.querySelector('[data-period="1d"]')?.getAttribute('aria-pressed') === 'true' &&
    document.querySelector('[data-market-expired]')?.hidden === true
  );
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });

  // ===== 旧后端能力缺失兼容：隐藏保留设置、隐藏侧栏归档行、禁用腾讯下钻、保存设置不传新字段 =====
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({
      response,
      json: {
        ...json,
        intradayRetention: null,
        capabilities: { ...json.capabilities, intradayRetentionDays: false, screenerTencentMembers: false, screenerChannelStats: false }
      }
    });
  });
  await page.route('**/api/screener/sectors*', async route => {
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    await route.fulfill({
      json: {
        source: 'tencent', actualSource: 'tencent', rankingMode: 'weighted',
        requestedSort: 'strength', effectiveSort: 'strength', missingChannels: [],
        capturedAt: new Date(now).toISOString(), validUntil, screenerContextVersion: screenerCtx,
        items: [{ code: 'PT01801210', source: 'tencent', name: '半导体设备', drilldownSupported: true, strengthScore: 78.2, pctChange: 3.1 }]
      }
    });
  });
  await page.reload();
  await page.locator('#btn-scan-now').waitFor();
  assert.equal(await page.locator('#archive-pulse').isVisible(), false);
  await page.locator('nav [data-view="screener"]').click();
  await page.locator('#screen-results').getByText('半导体设备').waitFor();
  assert.equal(await page.locator('[data-board="PT01801210"]').count(), 0, '旧后端关闭 screenerTencentMembers 时禁止腾讯下钻');
  await page.locator('nav [data-view="settings"]').click();
  assert.equal(await page.locator('#retention-settings-section').count(), 0);
  const saveReq = page.waitForRequest('**/api/settings/save');
  await page.locator('#btn-save-settings').click();
  const sentBody = (await saveReq).postDataJSON();
  assert.equal('intradayMinuteRetentionDays' in sentBody, false);
  assert.equal('intradayRetentionPreviewToken' in sentBody, false);
  await page.unrouteAll({ behavior: 'wait' });

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
});
