import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { normalizeSymbol } from '../src/input.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { renderHoldingDefense, renderPriceSafetyRuler } from '../public/views/shared.js';
import { publishTestHistory } from './fixtures/published-daily.mjs';

const day = '2026-12-18';
const at = (time, date = day) => Date.parse(`${date}T${time}:00+08:00`);

test('renderPriceSafetyRuler 与 renderHoldingDefense 纯渲染及零内联样式 CSP 契约', () => {
  const baseItem = {
    positionStatus: 'holding',
    valuationBasisPending: false,
    costPrice: 10,
    targetSellPrice: 13
  };
  const baseSig = {
    price: 11,
    levels: {
      effectiveDefense: {
        type: 'manual_stop',
        label: '手设止损',
        price: 9.5,
        status: 'active',
        active: true,
        distancePct: 13.64
      }
    }
  };
  const safeHtml = renderPriceSafetyRuler(baseItem, baseSig);
  assert.match(safeHtml, /class="price-ruler-svg"/);
  assert.match(safeHtml, /安全垫 \+13\.64%/);
  assert.match(safeHtml, /ruler-cushion-safe/);
  assert.doesNotMatch(safeHtml, /\bstyle\s*=/i);

  const exactHtml = renderPriceSafetyRuler(baseItem, {
    price: 9.5,
    levels: { effectiveDefense: { ...baseSig.levels.effectiveDefense, distancePct: 0 } }
  });
  assert.match(exactHtml, /已触及防线/);
  assert.match(exactHtml, /ruler-cushion-breach/);

  const breachHtml = renderPriceSafetyRuler(baseItem, {
    price: 9.2,
    levels: { effectiveDefense: { ...baseSig.levels.effectiveDefense, status: 'triggered', distancePct: -3.26 } }
  });
  assert.match(breachHtml, /低于防线 3\.26%/);

  // 暂停/待初始化防线不参与安全垫徽章计算，也不得回退到未核验的 chandelierStop
  const pausedStopHtml = renderPriceSafetyRuler(baseItem, {
    price: 11,
    levels: {
      effectiveDefense: { ...baseSig.levels.effectiveDefense, status: 'paused', active: false },
      chandelierStop: { status: 'paused_review', stopEffectivePrice: 9.8 }
    }
  });
  assert.match(pausedStopHtml, /class="price-ruler-svg"/);
  assert.doesNotMatch(pausedStopHtml, /安全垫|防线/);

  // 主防线暂停但次要即时防线 effectiveDefense.immediate 有效时，应采用该即时防线
  const immediateFallbackHtml = renderPriceSafetyRuler(baseItem, {
    price: 11,
    levels: {
      effectiveDefense: {
        type: 'chandelier',
        status: 'paused',
        active: false,
        price: null,
        immediate: { type: 'manual_stop', label: '手设止损', price: 9.9, status: 'active', active: true }
      }
    }
  });
  assert.match(immediateFallbackHtml, /安全垫 \+10\.00%/);

  // 仅当无 effectiveDefense 且 chandelierProtection.status === 'active' 时才回退 chandelierStop
  const legacyChandelierHtml = renderPriceSafetyRuler(
    { ...baseItem, chandelierProtection: { status: 'active' } },
    { price: 11, levels: { chandelierStop: { status: 'active', stopEffectivePrice: 9.9 } } }
  );
  assert.match(legacyChandelierHtml, /安全垫 \+10\.00%/);

  // 空仓、估值待确认或锚点不足 2 个时不渲染
  assert.equal(renderPriceSafetyRuler({ ...baseItem, positionStatus: 'flat' }, baseSig), '');
  assert.equal(renderPriceSafetyRuler({ ...baseItem, valuationBasisPending: true }, baseSig), '');
  assert.equal(renderPriceSafetyRuler({ positionStatus: 'holding' }, { price: 11, levels: {} }), '');

  // 防线高亮类
  const hitDef = renderHoldingDefense(baseItem, {
    price: 9.2,
    levels: { effectiveDefense: { ...baseSig.levels.effectiveDefense, status: 'triggered', distancePct: -3.26 } }
  }, {});
  assert.match(hitDef, /defense-hit/);
  assert.doesNotMatch(hitDef, /\bstyle\s*=/i);

  const nearDef = renderHoldingDefense(baseItem, {
    price: 9.7,
    levels: { effectiveDefense: { ...baseSig.levels.effectiveDefense, status: 'active', active: true, distancePct: 2.06 } }
  }, {});
  assert.match(nearDef, /defense-near/);

  const pausedDef = renderHoldingDefense(baseItem, {
    price: 11,
    levels: { effectiveDefense: { ...baseSig.levels.effectiveDefense, status: 'paused', active: false, pauseReason: '等待核验' } }
  }, {});
  assert.match(pausedDef, /defense-paused/);
});

test('Chrome 7 项前端易用性与深色终端体验验收（抽屉标尺/搜索/快捷记账/光标/主题/移动端）', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async t => {
  const now = at('10:30');
  const root = await mkdtemp(join(tmpdir(), 'finsoft-ui-polish-'));
  const app = await startApp({
    root,
    port: 0,
    autoSchedule: false,
    autoDailyReview: false,
    collectorFactory: () => ({ now: () => now })
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const { store, sandbox } = app;
  for (const seed of store.listWatchlist()) store.deleteWatchItem(seed.id, seed.decisionRevision);
  const settingsKey = decisionSettingsKey(store.settings());

  // 写入大盘快照与市场信号，确保驾驶舱指数条正常渲染且无市场暂停
  const mktRev = publishTestHistory(store, 'sh000001', '2026-12-17');
  const marketSignal = {
    capturedAt: new Date(now).toISOString(),
    targetKey: 'MARKET',
    targetKind: 'market',
    targetName: 'A股大盘',
    price: 3350.12,
    pctChange: 0.85,
    action: 'hold',
    actionLabel: '中性偏多',
    score: 68,
    confidence: 80,
    dimensions: [],
    reasons: ['市场广度健康'],
    risks: [],
    levels: {
      quoteDate: day,
      quoteObservedAt: now,
      decisionSettingsKey: settingsKey,
      marketHistoryRevision: mktRev,
      marketHistoryLastDate: '2026-12-17'
    }
  };
  store.recordMarketObservation({
    capturedAt: new Date(now).toISOString(),
    sessionPhase: 'morning',
    score: 68,
    action: 'hold',
    summary: '市场广度健康',
    payload: {
      signal: marketSignal,
      indices: [
        {
          code: '000001', name: '上证指数', price: 3350.12, pctChange: 0.85, amount: 4.5e11,
          quoteDate: day, quoteObservedAt: now,
          breadthQuote: { price: 3350.12, quoteDate: day, quoteObservedAt: now, upCount: 1400, downCount: 700, flatCount: 40 }
        },
        {
          code: '399001', name: '深证成指', price: 10680.5, pctChange: 1.12, amount: 5.8e11,
          quoteDate: day, quoteObservedAt: now,
          breadthQuote: { price: 10680.5, quoteDate: day, quoteObservedAt: now, upCount: 1800, downCount: 900, flatCount: 60 }
        }
      ],
      breadth: { upCount: 3200, downCount: 1600, flatCount: 100, upRatio: 66.67, coverage: { sh: true, sz: true } },
      totalAmount: 1.03e12,
      sectors: []
    }
  }, { now });

  // 持仓 A（触发卖点 P1 + 已跌破防线 -> 检验红条、P1 快捷记一笔）
  const holdSell = store.saveWatchItem({
    ...normalizeSymbol('SH600519'),
    name: '贵州茅台',
    positionStatus: 'holding',
    costPrice: 1600,
    holdingShares: 100,
    stopLossPrice: 1550,
    positionOpenedAt: '2026-12-14T10:00:00+08:00'
  });
  const revA = publishTestHistory(store, holdSell.tencentCode, '2026-12-17');
  store.recordSignal({
    capturedAt: new Date(now).toISOString(),
    targetKey: holdSell.secid,
    targetKind: holdSell.kind,
    targetName: holdSell.name,
    price: 1520,
    pctChange: -2.15,
    action: 'sell',
    actionLabel: '建议卖出',
    score: 32,
    confidence: 82,
    dimensions: [],
    reasons: ['跌破手设止损线'],
    risks: ['触及硬止损'],
    levels: {
      watchId: holdSell.id,
      decisionRevision: holdSell.decisionRevision,
      quoteDate: day,
      quoteObservedAt: now,
      sellableShares: 100,
      decisionSettingsKey: settingsKey,
      marketHistoryRevision: revA,
      marketHistoryLastDate: '2026-12-17',
      effectiveDefense: {
        type: 'manual_stop',
        label: '手设止损',
        price: 1550,
        status: 'triggered',
        active: true,
        distancePct: -1.97
      }
    }
  });

  // 持仓 B（正常持有 + 安全垫 -> 检验搜索过滤、整行点击、右侧抽屉与 SVG 价位标尺）
  const holdOk = store.saveWatchItem({
    ...normalizeSymbol('SZ300750'),
    name: '宁德时代',
    positionStatus: 'holding',
    costPrice: 200,
    holdingShares: 200,
    stopLossPrice: 192,
    targetSellPrice: 250,
    positionOpenedAt: '2026-12-14T10:00:00+08:00'
  });
  const revB = publishTestHistory(store, holdOk.tencentCode, '2026-12-17');
  store.recordSignal({
    capturedAt: new Date(now).toISOString(),
    targetKey: holdOk.secid,
    targetKind: holdOk.kind,
    targetName: holdOk.name,
    price: 220,
    pctChange: 1.85,
    action: 'hold',
    actionLabel: '继续持有',
    score: 64,
    confidence: 78,
    dimensions: [],
    reasons: ['均线多头排列'],
    risks: [],
    levels: {
      watchId: holdOk.id,
      decisionRevision: holdOk.decisionRevision,
      quoteDate: day,
      quoteObservedAt: now,
      sellableShares: 200,
      decisionSettingsKey: settingsKey,
      marketHistoryRevision: revB,
      marketHistoryLastDate: '2026-12-17',
      effectiveDefense: {
        type: 'manual_stop',
        label: '手设止损',
        price: 192,
        status: 'active',
        active: true,
        distancePct: 12.73
      }
    }
  });

  // 观察 C（空仓买点 P3 -> 检验 P3 快捷「我买了」）
  const watchBuy = store.saveWatchItem({
    ...normalizeSymbol('SH600036'),
    name: '招商银行',
    positionStatus: 'flat'
  });
  const revC = publishTestHistory(store, watchBuy.tencentCode, '2026-12-17');
  store.recordSignal({
    capturedAt: new Date(now).toISOString(),
    targetKey: watchBuy.secid,
    targetKind: watchBuy.kind,
    targetName: watchBuy.name,
    price: 38.5,
    pctChange: 2.1,
    action: 'buy',
    actionLabel: '关注买点',
    score: 76,
    confidence: 80,
    dimensions: [],
    reasons: ['布林中轨放量突破'],
    risks: [],
    levels: {
      watchId: watchBuy.id,
      decisionRevision: watchBuy.decisionRevision,
      quoteDate: day,
      quoteObservedAt: now,
      decisionSettingsKey: settingsKey,
      marketHistoryRevision: revC,
      marketHistoryLastDate: '2026-12-17'
    }
  });

  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: sandbox.findChrome(), headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(12000);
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
  await page.addInitScript(() => {
    window.__cspViolations = [];
    window.addEventListener('securitypolicyviolation', e => {
      window.__cspViolations.push(`${e.effectiveDirective}:${e.blockedURI || 'inline'}`);
    });
  });

  await page.goto(app.launchUrl);
  await page.locator('#dashboard-todos').waitFor();

  // 1. 驾驶舱精简、侧栏脉冲与 P1/P3 快捷按钮
  assert.equal(await page.locator('#btn-go-screener').count(), 0, '冗余选股中心按钮已移除');
  await page.locator('#scan-pulse').waitFor({ state: 'visible' });
  assert.match(await page.locator('#scan-pulse').innerText(), /就绪|扫盘/);
  assert.ok(await page.locator('.index-grid.index-ticker .index-card').count() >= 2);
  const p1Trade = page.locator(`[data-dash-trade="${holdSell.id}"]`);
  const p3Trade = page.locator(`[data-dash-trade="${watchBuy.id}"]`);
  assert.equal(await p1Trade.innerText(), '记一笔');
  assert.equal(await p3Trade.innerText(), '我买了');

  // 点击 P1 快捷记一笔 -> 打开普通表单模态框（非抽屉），默认预选「部分减仓」而非加仓买入
  await p1Trade.click();
  await page.locator('#editor').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#editor.stock-drawer').count(), 0);
  assert.match(await page.locator('#editor-title').innerText(), /记一笔 · 贵州茅台/);
  assert.equal(await page.locator('#editor select[name="operation"]').inputValue(), 'reduce');
  await page.locator('#editor [data-reduce]').waitFor({ state: 'visible' });
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });

  const cursors = await page.evaluate(() => {
    const a = document.createElement('button');
    a.disabled = true;
    const b = document.createElement('button');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    document.body.append(a, b);
    const res = { plain: getComputedStyle(a).cursor, busy: getComputedStyle(b).cursor };
    a.remove();
    b.remove();
    return res;
  });
  assert.equal(cursors.plain, 'not-allowed');
  assert.equal(cursors.busy, 'wait');

  // 2. 持仓页四列账本、左侧风险色条、即时搜索框与整行点击开抽屉
  await page.locator('nav [data-view=positions]').click();
  await page.locator(`tr[data-row-detail="${holdSell.id}"].row-risk-hit`).waitFor();
  assert.equal(await page.locator('tr[data-row-detail]').count(), 2);

  const searchBox = page.locator('#watch-search-input');
  // 模拟中文拼音 IME 组词：compositionstart/input(isComposing) 期间不销毁输入框也不打断组词，compositionend 保留末尾空格并过滤
  await searchBox.focus();
  await page.evaluate(() => {
    const el = document.getElementById('watch-search-input');
    window.__searchNode = el;
    el.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
    el.value = 'n';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'n' }));
  });
  assert.equal(await page.locator('tr[data-row-detail]').count(), 2, 'IME 组词中不应提前过滤');
  assert.equal(await page.evaluate(() => document.getElementById('watch-search-input') === window.__searchNode), true);
  await page.evaluate(() => {
    const el = document.getElementById('watch-search-input');
    el.value = '宁德 ';
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '宁德 ' }));
  });
  assert.equal(await page.locator('tr[data-row-detail]').count(), 1);
  assert.match(await page.locator('tr[data-row-detail]').innerText(), /宁德时代/);
  assert.equal(await searchBox.inputValue(), '宁德 ', '不应吞掉输入中的空格');
  assert.equal(await page.evaluate(() => document.getElementById('watch-search-input') === window.__searchNode), true);
  await searchBox.fill('300750');
  assert.equal(await page.locator('tr[data-row-detail]').count(), 1);
  await searchBox.fill('');
  assert.equal(await page.locator('tr[data-row-detail]').count(), 2);

  // 点击宁德时代行的非按钮单元格 -> 右侧抽屉滑出 + SVG 价位安全垫标尺
  await page.locator(`tr[data-row-detail="${holdOk.id}"] td.num`).click();
  await page.locator('#editor.stock-drawer').waitFor({ state: 'visible' });
  await page.locator('#editor .price-ruler-svg').waitFor({ state: 'visible' });
  const drawerBox = await page.locator('#editor.stock-drawer').boundingBox();
  assert.ok(drawerBox && Math.abs(drawerBox.x + drawerBox.width - 1280) <= 3, `右侧抽屉应贴右边缘: ${JSON.stringify(drawerBox)}`);
  assert.ok(drawerBox.height >= 840, `右侧抽屉应占满视口高度: ${drawerBox.height}`);
  assert.equal(await page.locator('#editor .cancel').innerText(), '关闭');
  assert.match(await page.locator('#editor .price-ruler').innerText(), /安全垫 \+12\.73%/);
  assert.ok(await page.locator('#editor .price-ruler-svg .ruler-dot').count() >= 3);
  await page.locator('#editor .cancel').click();
  await page.locator('#editor').waitFor({ state: 'hidden' });
  await page.locator('#editor.stock-drawer').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#editor .cancel').innerText(), '取消');

  // 3. 深色金融终端主题切换、事件派发、刷新持久化与回切浅色
  await page.evaluate(() => {
    window.__themeEvents = [];
    window.addEventListener('finsoft:themechange', e => window.__themeEvents.push(e.detail?.theme));
  });
  await page.locator('[data-theme-mode="dark"]').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.deepEqual(await page.evaluate(() => window.__themeEvents), ['dark']);
  assert.equal(await page.evaluate(() => localStorage.getItem('finsoft.theme')), 'dark');
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(11, 17, 32)');
  await page.reload();
  await page.locator('#dashboard-todos').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  // 验证深色模式下语义徽章、HMM 状态框和子页签 hover 变量未被高权重规则覆盖成平灰/白底白字
  const darkPalette = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.innerHTML = `<span class="badge buy">买</span><span class="badge sell">卖</span>
      <span class="badge warn">警</span><span class="badge strong_buy">强买</span><span class="badge strong_sell">强卖</span>
      <div class="regime-box trend_up">涨</div>`;
    document.body.append(probe);
    const bg = sel => getComputedStyle(probe.querySelector(sel)).backgroundColor;
    const result = {
      buy: bg('.badge.buy'),
      sell: bg('.badge.sell'),
      warn: bg('.badge.warn'),
      strongBuy: bg('.badge.strong_buy'),
      strongSell: bg('.badge.strong_sell'),
      regimeUp: bg('.regime-box.trend_up'),
      subtabHover: getComputedStyle(document.documentElement).getPropertyValue('--subtab-hover').trim()
    };
    probe.remove();
    return result;
  });
  assert.equal(darkPalette.buy, 'rgb(54, 23, 29)', '深色买点徽章应保留红底语义');
  assert.equal(darkPalette.sell, 'rgb(16, 49, 40)', '深色卖点徽章应保留绿底语义');
  assert.equal(darkPalette.warn, 'rgb(56, 39, 13)', '深色预警徽章应保留琥珀语义');
  assert.equal(darkPalette.strongBuy, 'rgb(185, 28, 28)', '深色强买徽章应高对比深红底');
  assert.equal(darkPalette.strongSell, 'rgb(4, 120, 87)', '深色强卖徽章应高对比深绿底');
  assert.equal(darkPalette.regimeUp, 'rgb(54, 23, 29)', '深色 HMM 上涨框不应被压成中性灰');
  assert.equal(darkPalette.subtabHover, '#24324b', '深色子页签悬停背景应为深蓝灰');

  // 4. 选股中心宽屏左右分栏、强制刷新清除旧选中高亮与主升浪高频勾选外提
  await page.route('**/api/screener/sectors*', async route => {
    await route.fulfill({
      json: {
        source: 'eastmoney',
        rankingMode: 'composite_4factor',
        capturedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 60000).toISOString(),
        screenerContextVersion: screenerCtx,
        items: [
          { code: 'BK1001', source: 'eastmoney', name: '半导体', drilldownSupported: true, strengthScore: 82.5, pctChange: 3.12, upRatio: 78, mainNetInflow: 1.2e9, leaderName: '北方华创' }
        ]
      }
    });
  });
  await page.route('**/api/screener/sector-stocks*', async route => {
    await route.fulfill({
      json: {
        source: 'eastmoney',
        capturedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 60000).toISOString(),
        screenerContextVersion: screenerCtx,
        pioneerLeader: { name: '北方华创', pctChange: 5.2 },
        coreLeader: { name: '中芯国际', pctChange: 3.4 },
        items: [
          { code: '002371', name: '北方华创', industry: '半导体', price: 320.5, pctChange: 5.2, amount: 2.8e9, ret60d: 25.1, mainNetInflow: 3.1e8 }
        ]
      }
    });
  });
  await page.locator('nav [data-view=screener]').click();
  await page.locator('.screen-layout.screen-split').waitFor();
  const splitCols = await page.evaluate(() => getComputedStyle(document.querySelector('.screen-layout.screen-split')).gridTemplateColumns.split(' ').length);
  assert.equal(splitCols, 2);
  await page.locator('[data-board="BK1001"]').waitFor();
  assert.equal(await page.locator('#screen-detail').textContent(), '');
  await page.locator('[data-board="BK1001"]').click();
  await page.locator('#screen-detail').getByText('北方华创').first().waitFor();
  assert.equal(await page.locator('#screen-results tr.row-selected').count(), 1);
  // 点击「刷新板块」强制刷新后，右侧详情清空，左侧不应残留旧的选中高亮
  await page.locator('#screen-form button').click();
  await page.locator('[data-board="BK1001"]').waitFor();
  assert.equal(await page.locator('#screen-detail').textContent(), '');
  assert.equal(await page.locator('#screen-results tr.row-selected').count(), 0);
  await page.unroute('**/api/screener/sectors*');
  await page.unroute('**/api/screener/sector-stocks*');

  await page.locator('[data-screen-tab=uptrend]').click();
  await page.locator('#screen-form input[name="onlyBollV2"]').waitFor({ state: 'visible' });
  await page.locator('#screen-form summary').click();
  await page.locator('#screen-form input[name="limit"]').fill('12');
  assert.match(await page.locator('[data-uptrend-summary]').innerText(), /12条/);

  // 5. 移动端视口（390x820）在深色模式下全屏抽屉且零横向溢出
  await page.setViewportSize({ width: 390, height: 820 });
  await page.locator('nav [data-view=positions]').click();
  await page.locator(`tr[data-row-detail="${holdOk.id}"] button.stock-name`).click();
  await page.locator('#editor.stock-drawer .price-ruler-svg').waitFor({ state: 'visible' });
  const mobileMetrics = await page.evaluate(() => {
    const dialog = document.getElementById('editor');
    const rect = dialog.getBoundingClientRect();
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
      dialogWidth: rect.width
    };
  });
  assert.ok(mobileMetrics.dialogWidth >= 385, `移动端抽屉应全宽显示: ${JSON.stringify(mobileMetrics)}`);
  assert.ok(mobileMetrics.docOverflow <= 1, `移动端页面不应横向溢出: ${JSON.stringify(mobileMetrics)}`);
  assert.ok(mobileMetrics.dialogOverflow <= 1, `移动端抽屉不应横向溢出: ${JSON.stringify(mobileMetrics)}`);
  await page.locator('#editor .cancel').click();

  await page.locator('[data-theme-mode="light"]').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
});
