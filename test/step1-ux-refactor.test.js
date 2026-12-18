import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { matchExistingWatchItem, renderShortTermFactors } from '../public/views/shared.js';
import { publishTestHistory, testSignalLevels } from './fixtures/published-daily.mjs';

const BROWSER_TESTS = process.env.FINSOFT_BROWSER_TESTS === '1';

function sampleShortTerm(label = '趋势拉升') {
  return {
    score: 76,
    action: 'buy',
    actionLabel: '建议关注',
    regime: {
      state: 'trend_up',
      label,
      confidence: 82,
      probabilities: { trend_up: 0.82, range: 0.13, downtrend: 0.05 },
      strategyAdvice: '趋势延续，回踩均线关注'
    },
    algorithms: {
      rsrs: { signal: 'bullish', rightSkewScore: 0.86, beta: 1.08, r2: 0.91, label: '买方托底强' },
      rBreaker: { state: 'near_buy_setup', bBreak: 1580, sSetup: 1560, sEnter: 1545, bEnter: 1510, bSetup: 1495, sBreak: 1470, label: '接近观察买区' },
      dualThrust: { state: 'inside', lower: 1480, upper: 1575, label: '通道内运行' },
      overnight: { signal: 'weak_to_strong', ret5d: 3.4, rOvernight: -0.4, rIntraday: 1.9, label: '日内承接强' },
      kalman: { direction: 'up', velocityPct: 0.72, filteredPrice: 1522.4, label: '去噪趋势上行' },
      dtw: { signal: 'bullish', next1d: { avgReturn: 0.6 }, next3d: { winRate: 68, avgReturn: 2.1 }, next5d: { avgReturn: 3.2 }, label: '历史相似形态偏多' },
      pairs: { signal: 'neutral', zScore: 0.35, beta: 0.94, halfLife: 6.5, label: '相对大盘均衡' }
    }
  };
}

test('Step 1 纯函数：完整证券身份匹配、8 因子安全渲染与 Rust 静态资源白名单对齐', async () => {
  const list = [
    { id: 'w1', market: 'sh', code: '600519', secid: '1.600519', tencentCode: 'sh600519', name: '贵州茅台' },
    { id: 'w2', market: 'sz', code: '300750', secid: '0.300750', tencentCode: 'sz300750', name: '宁德时代' },
    { id: 'w3', market: 'sh', code: '000001', secid: '1.000001', tencentCode: 'sh000001', name: '上证样本' },
    { id: 'w4', market: 'sz', code: '000001', secid: '0.000001', tencentCode: 'sz000001', name: '平安银行' }
  ];

  assert.equal(matchExistingWatchItem(list, 'sh600519')?.id, 'w1');
  assert.equal(matchExistingWatchItem(list, 'SH.600519')?.id, 'w1');
  assert.equal(matchExistingWatchItem(list, '600519.SH')?.id, 'w1');
  assert.equal(matchExistingWatchItem(list, '1.600519')?.id, 'w1');
  assert.equal(matchExistingWatchItem(list, '600519')?.id, 'w1');
  assert.equal(matchExistingWatchItem(list, 'sz600519'), null, '异市场前缀不得误匹配');
  assert.equal(matchExistingWatchItem(list, '000001'), null, '多市场歧义裸代码不得误匹配');
  assert.equal(matchExistingWatchItem(list, 'sz000001')?.id, 'w4');
  assert.equal(matchExistingWatchItem(list, '1.000001')?.id, 'w3');

  const okHtml = renderShortTermFactors({ shortTerm: sampleShortTerm('<b>趋势</b>') });
  assert.equal((okHtml.match(/class="algo-card"/g) || []).length, 8);
  assert.equal(/style=/i.test(okHtml), false, '零内联 style 满足 CSP');
  assert.equal(okHtml.includes('<b>趋势</b>'), false, '必须转义防 XSS');
  assert.ok(okHtml.includes('&lt;b&gt;趋势&lt;/b&gt;'));

  for (const [opts, pattern] of [
    [{ offline: true }, /离线/],
    [{ disabled: true }, /已停用/],
    [{ pauseReason: '报价已过期' }, /报价已过期/],
    [{}, /尚未采集/]
  ]) {
    const html = renderShortTermFactors(null, opts);
    assert.equal((html.match(/class="algo-card"/g) || []).length, 0, '非有效态禁止伪造 8 张卡片');
    assert.match(html, pattern);
  }

  // 共享前端静态导入守卫：app.js 所有顶层静态导入都必须在 Rust assets.rs 白名单内
  const appJs = await readFile(join(process.cwd(), 'public', 'app.js'), 'utf8');
  const assetsRs = await readFile(join(process.cwd(), 'apps', 'server', 'src', 'assets.rs'), 'utf8');
  const staticImports = [...appJs.matchAll(/^import\s+[\s\S]*?\s+from\s+['"]\.\/([^'"]+)['"];/gm)].map(m => '/' + m[1]);
  assert.ok(staticImports.length >= 6);
  for (const route of staticImports) {
    assert.ok(assetsRs.includes(`"${route}"`), `app.js 静态导入 ${route} 必须已在 apps/server/src/assets.rs 注册`);
  }
});

test('Step 1 浏览器 E2E：自选全池与重复定位、回测扁平 4 标签、抽屉 8 因子、四态灯与三视口浅深主题', {
  skip: !BROWSER_TESTS && '设置 FINSOFT_BROWSER_TESTS=1 后运行浏览器验收'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-step1-ui-'));
  const day = '2026-12-17';
  const now = Date.parse('2026-12-17T10:30:00+08:00');
  const quoteTs = Date.parse('2026-12-17T10:29:00+08:00');

  const app = await startApp({
    root,
    port: 0,
    autoSchedule: false,
    autoDailyReview: false,
    now: () => now,
    collectorFactory: () => ({
      now: () => now,
      lookupSymbol: async sym => ({
        name: sym.code === '601318' ? '中国平安' : sym.code === '600519' ? '贵州茅台' : sym.code === '512880' ? '证券ETF' : '测试标的',
        price: 55.2,
        prevClose: 54.5,
        open: 54.8,
        high: 55.6,
        low: 54.4,
        pctChange: 1.28,
        quoteDate: day,
        quoteObservedAt: quoteTs,
        source: 'tencent'
      })
    })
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
    ...normalizeSymbol('SH600519'), name: '贵州茅台',
    enabled: true, preferredStrategy: 'boll_top_bottom_v2', positionStatus: 'holding',
    costPrice: 1500, holdingShares: 100, note: '核心底仓', positionOpenedAt: '2026-12-14T10:00:00+08:00'
  });
  const sold = store.saveWatchItem({
    ...normalizeSymbol('SZ300750'), name: '宁德时代',
    enabled: true, preferredStrategy: 'auto', positionStatus: 'sold_watch', lastSellPrice: 200
  });
  const flat = store.saveWatchItem({
    ...normalizeSymbol('SH512880'), name: '证券ETF',
    enabled: true, preferredStrategy: 'auto', positionStatus: 'flat'
  });

  const settingsKey = decisionSettingsKey(store.settings());
  const marketRev = publishTestHistory(store, 'sh000001', '2026-12-16');
  const marketSignal = {
    targetKey: 'MARKET', targetKind: 'market', targetName: 'A股大盘',
    score: 68, action: 'buy', actionLabel: '偏多顺势', price: 3420, pctChange: 0.8, confidence: 80,
    capturedAt: new Date(now).toISOString(),
    dimensions: [], reasons: ['趋势延续'], risks: [],
    levels: {
      quoteDate: day, quoteObservedAt: quoteTs, decisionSettingsKey: settingsKey,
      marketHistoryRevision: marketRev, marketHistoryLastDate: '2026-12-16'
    }
  };
  store.recordMarketObservation({
    capturedAt: new Date(now).toISOString(), sessionPhase: 'morning', score: 68, action: 'buy', summary: '趋势延续',
    payload: {
      marketDate: day,
      signal: marketSignal,
      indices: [
        { name: '上证指数', code: '000001', price: 3420, pctChange: 0.8, change: 27, amount: 4.5e11, quoteDate: day, quoteObservedAt: quoteTs,
          breadthQuote: { price: 3420, quoteDate: day, quoteObservedAt: quoteTs, upCount: 1400, downCount: 700, flatCount: 40 } },
        { name: '深证成指', code: '399001', price: 10680, pctChange: 1.1, change: 112, amount: 5.8e11, quoteDate: day, quoteObservedAt: quoteTs,
          breadthQuote: { price: 10680, quoteDate: day, quoteObservedAt: quoteTs, upCount: 1800, downCount: 900, flatCount: 60 } }
      ],
      breadth: { upCount: 3200, downCount: 1600, flatCount: 100, upRatio: 66.67, coverage: { sh: true, sz: true } },
      totalAmount: 1.03e12,
      sectors: []
    }
  }, { now });
  store.recordSignal({
    targetKey: holding.secid, targetName: holding.name, targetKind: holding.kind,
    capturedAt: new Date(now).toISOString(), price: 1530, pctChange: 1.65,
    action: 'hold', actionLabel: '持有观察', score: 66, confidence: 78,
    levels: {
      ...testSignalLevels(store, holding, now, day),
      quoteObservedAt: quoteTs, quotePrevClose: 1505.16,
      effectiveDefense: { type: 'boll_fixed_stop', label: '布林固定止损', price: 1402.5, status: 'active', active: true, distancePct: 8.33 }
    },
    shortTerm: sampleShortTerm('趋势拉升'),
    dimensions: [], reasons: ['布林中轨上方稳步运行'], risks: []
  }, { now });

  const { chromium } = await import('playwright-core');
  const chrome = app.sandbox.findChrome();
  assert.ok(chrome, '本机需安装 Chrome/Edge 以执行浏览器 E2E');
  browser = await chromium.launch({ executablePath: chrome, headless: true });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    window.__cspViolations = [];
    window.addEventListener('securitypolicyviolation', e => {
      window.__cspViolations.push(`${e.violatedDirective}:${e.blockedURI || e.sample || ''}`);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await page.goto(app.launchUrl);
  await page.locator('#dashboard-todos').waitFor();

  // 状态灯：首次尚未扫盘时为 idle（灰灯，非绿灯）；模拟部分异常为 degraded（琥珀灯）
  assert.equal(await page.locator('.connection').getAttribute('data-health-state'), 'idle');
  assert.equal(await page.locator('.connection.idle').count(), 1);
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, scanner: { ...json.scanner, lastScanAt: new Date(now).toISOString(), targetDataErrors: { [flat.secid]: '测试降级' } } } });
  }, { times: 1 });
  await page.reload();
  await page.locator('.connection.degraded').waitFor();
  assert.equal(await page.locator('.connection').getAttribute('data-health-state'), 'degraded');
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, scanner: { ...json.scanner, lastScanAt: new Date(now).toISOString(), marketDataError: '', marketDecisionError: '', lastError: '', targetDataErrors: {} } } });
  }, { times: 1 });
  await page.reload();
  await page.locator('.connection[data-health-state="ok"]').waitFor();
  assert.equal(await page.locator('.connection.idle, .connection.degraded, .connection.offline').count(), 0);

  // T1.1 自选股全池（平铺展示持仓/待接回/观察）+ 同窗 & 跨窗 409 重复定位
  await page.locator('nav [data-view="watchlist"]').click();
  await page.getByRole('heading', { name: '自选股', exact: true }).waitFor();
  assert.equal(await page.locator('tr[data-row-detail]').count(), 3, '自选全池应包含持仓、待接回、观察全部 3 只');
  assert.equal(await page.locator('details[data-detail-id="sold-positions"]').count(), 0, '自选全池页不应折叠待接回');
  assert.match(await page.locator(`#watch-row-${holding.id}`).innerText(), /持仓中/);
  assert.match(await page.locator(`#watch-row-${sold.id}`).innerText(), /已卖待接回/);

  await page.locator('[data-watch-filter="flat"]').click();
  assert.equal(await page.locator('tr[data-row-detail]').count(), 1);
  assert.match(await page.locator('tr[data-row-detail]').innerText(), /证券ETF/);
  await page.locator('[data-watch-filter="holding"]').click();
  assert.equal(await page.locator('tr[data-row-detail]').count(), 1);
  assert.match(await page.locator('tr[data-row-detail]').innerText(), /贵州茅台/);
  await page.locator('[data-watch-filter="sold_watch"]').click();
  assert.equal(await page.locator('tr[data-row-detail]').count(), 1);
  assert.match(await page.locator('tr[data-row-detail]').innerText(), /宁德时代/);

  // 停留在仅观察过滤下，新建输入已有持仓 sh600519 -> 自动切全部并定位高亮，不报错
  await page.locator('[data-watch-filter="flat"]').click();
  await page.locator('#btn-add-watch').click();
  await page.locator('#editor input[name="code"]').fill('sh600519');
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  await page.locator(`#watch-row-${holding.id}.row-flash`).waitFor();
  assert.match(await page.locator('#notice').innerText(), /贵州茅台 \(600519\) 已在「自选股」中（当前持仓中），已为你定位/);
  assert.equal(await page.locator('tr[data-row-detail]').count(), 3);

  // 跨窗口并发 409：另一端先新增 sh601318，再由当前窗口提交同名新建 -> 刷新并友好定位
  const concurrent = store.saveWatchItem({
    ...normalizeSymbol('SH601318'), name: '中国平安',
    enabled: true, preferredStrategy: 'auto', positionStatus: 'holding', costPrice: 52, holdingShares: 200
  });
  await page.locator('#btn-add-watch').click();
  await page.locator('#editor input[name="code"]').fill('sh601318');
  const dupResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/watchlist/save');
  await page.locator('#editor-submit').click();
  assert.equal((await dupResponse).status(), 409);
  await page.locator('#editor').waitFor({ state: 'hidden' });
  await page.locator(`#watch-row-${concurrent.id}.row-flash`).waitFor();
  assert.match(await page.locator('#notice').innerText(), /中国平安 \(601318\) 已在「自选股」中（当前持仓中），已为你定位/);

  // 编辑已有标的仍正常保存，不被新建重复定位误拦截
  await page.locator(`#watch-row-${flat.id} details.action-menu summary`).click();
  await page.locator(`[data-edit-watch="${flat.id}"]`).click();
  await page.locator('#editor input[name="note"]').fill('正常编辑备注');
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  assert.equal(store.watchItem(flat.id).note, '正常编辑备注');

  // 持仓管理页保留折叠待接回与仓位汇总卡片
  await page.locator('nav [data-view="positions"]').click();
  await page.locator('details[data-detail-id="sold-positions"]').waitFor();
  assert.equal(await page.locator('.stats .stat').count(), 4);

  // T1.2 策略回测单层扁平 4 标签、去重复扫描、去套娃、排障默认折叠与异常自动展开
  await page.locator('nav [data-view="backtest"]').click();
  const subviews = await page.locator('.workspace-tabs [data-subview]').evaluateAll(els => els.map(el => el.dataset.subview));
  assert.deepEqual(subviews, ['backtest', 'matrix', 'rotation', 'signals']);
  assert.equal(await page.locator('.subtab-bar').count(), 0);
  assert.equal(await page.locator('#btn-st-scan').count(), 0);
  assert.equal(await page.locator('[data-detail-id="bt-troubleshoot"]').evaluate(el => el.open), false);

  await page.locator('#bt-form input[name="code"]').fill('SH600519');
  await page.locator('#bt-form input[name="initialCapital"]').fill('188000');
  await page.locator('[data-subview="matrix"]').click();
  await page.getByRole('heading', { name: '回测矩阵', exact: true }).waitFor();
  await page.locator('[data-subview="rotation"]').click();
  await page.locator('#btn-go-screener-radar').waitFor();
  assert.equal(await page.locator('#btn-scan-radar').count(), 0, 'Node 模式轮动回测页不重复展示实盘雷达表');
  await page.locator('[data-subview="signals"]').click();
  await page.locator('#btn-eval-scorecard').waitFor();
  await page.locator('[data-subview="backtest"]').click();
  assert.equal(await page.locator('#bt-form input[name="code"]').inputValue(), 'SH600519');
  assert.equal(await page.locator('#bt-form input[name="initialCapital"]').inputValue(), '188000');

  // 轮动页快捷入口直达选股中心 ETF 轮动雷达
  await page.locator('[data-subview="rotation"]').click();
  await page.locator('#btn-go-screener-radar').click();
  await page.locator('[data-screen-tab="radar"].active').waitFor();

  // 日线争议 / 估值待确认时，排障区默认展开提醒
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, scanner: { ...json.scanner, targetDataErrors: { [holding.secid]: '日 K 缺行，请校验重建' } } } });
  }, { times: 1 });
  await page.reload();
  await page.locator('nav [data-view="backtest"]').click();
  await page.locator('[data-detail-id="bt-troubleshoot"][open]').waitFor();
  assert.match(await page.locator('[data-detail-id="bt-troubleshoot"] summary').innerText(), /当前标的待核验/);
  await page.reload();

  // T1.3 统一详情抽屉短线 8 因子（正常/无信号/换标/离线）及轮询保态
  await page.locator('nav [data-view="watchlist"]').click();
  await page.locator(`#watch-row-${holding.id} button.stock-name`).click();
  await page.locator('#editor.stock-drawer').waitFor({ state: 'visible' });
  const factorsFold = page.locator('#editor [data-detail-factors]');
  assert.equal(await factorsFold.evaluate(el => el.open), false);
  await page.waitForFunction(() => /短线 76\/100/.test(document.querySelector('#editor [data-factors-badge]')?.textContent || ''));
  await factorsFold.locator('summary').click();
  assert.equal(await page.locator('#editor [data-factors-body] .algo-card').count(), 8);

  // 触发健康刷新：抽屉内短线因子折叠展开态保持不变，且 8 张卡片继续完整
  const pollHealth = page.waitForResponse(r => r.url().includes('/api/state') && r.url().includes('health=1'));
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await pollHealth;
  assert.equal(await factorsFold.evaluate(el => el.open), true);
  assert.equal(await page.locator('#editor [data-factors-body] .algo-card').count(), 8);

  // 模拟离线：立刻清空 8 张卡片并显示离线提示，保持折叠容器自身展开态
  await page.route('**/api/state*', route => route.abort('failed'));
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  assert.equal(await page.locator('#editor [data-factors-body] .algo-card').count(), 0);
  assert.match(await page.locator('#editor [data-factors-body]').innerText(), /离线/);
  assert.equal(await factorsFold.evaluate(el => el.open), true);
  assert.equal(await page.locator('.connection.offline').count(), 1);
  assert.equal(await page.locator('.connection.online').count(), 0);
  await page.unroute('**/api/state*');
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });

  // 换标打开无信号标的：旧 8 因子必须清空且不伪造卡片
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('.connection.online').waitFor({ timeout: 10_000 });
  await page.locator(`#watch-row-${flat.id} button.stock-name`).click();
  await page.locator('#editor.stock-drawer').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#editor [data-detail-factors]').evaluate(el => el.open), false);
  await page.locator('#editor [data-detail-factors] summary').click();
  assert.equal(await page.locator('#editor [data-factors-body] .algo-card').count(), 0);
  assert.match(await page.locator('#editor [data-factors-body]').innerText(), /尚未采集/);
  await page.locator('#editor .cancel').click();

  // T1.4 1440 / 1024 / 390 三视口 + 浅/深色主题零横向溢出与零 CSP 违规
  for (const theme of ['light', 'dark']) {
    await page.locator(`[data-theme-mode="${theme}"]`).click();
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewportSize({ width, height });
      for (const view of ['watchlist', 'backtest']) {
        await page.locator(`nav [data-view="${view}"]`).click();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `${theme} ${width}x${height} ${view} 不应横向溢出 (${overflow}px)`);
      }
    }
  }

  // 缺能力位 / 原生兼容夹具：隐藏选股中心，轮动页仍保留雷达降级表，无报错
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/api/state*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, capabilities: undefined, marketGateway: { mode: 'native' } } });
  });
  await page.reload();
  await page.locator('#dashboard-todos').waitFor();
  assert.equal(await page.locator('nav [data-view="screener"]').isVisible(), false);
  await page.locator('nav [data-view="backtest"]').click();
  await page.locator('[data-subview="rotation"]').click();
  await page.locator('#btn-scan-radar').waitFor();
  await page.unrouteAll({ behavior: 'wait' });

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
});
