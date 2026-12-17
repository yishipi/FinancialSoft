import { esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass } from '../format.js';
import { renderRadarTable } from './backtest.js';

const tabs = { sectors: '板块与代表股', uptrend: '强势股主升浪', radar: 'ETF 轮动雷达' };
const stage = { near_ma20: '接近 MA20', recent_high: '近期新高', trend_hold: '多头趋势' };
const score = x => Number.isFinite(x) ? x.toFixed(1) : '—';
const percent = x => Number.isFinite(x) ? x.toFixed(1) + '%' : '—';
const strategyKey = 'finsoft.screener.strategy';
const options = (obj, selected) => Object.entries(obj).map(([id, title]) =>
  `<option value="${esc(id)}" ${selected === id ? 'selected' : ''}>${esc(title)}</option>`).join('');

function stocks(items, trend = false) {
  return `<div class="table-scroll"><table><thead><tr><th>股票 / 行业</th><th>现价</th><th>涨跌幅</th><th>成交额</th>
    ${trend ? '<th>主升浪分 / 阶段</th><th>RS20 / 乖离率</th><th>核验 / 布林 2.0</th>' : '<th>60日涨幅</th><th>主力净流入</th>'}<th>操作</th>
    </tr></thead><tbody>${items.map(s => `<tr>
      <td><strong>${esc(s.name)}</strong><div class="hint">${esc(s.code)} · ${esc(s.industry || '—')}</div></td>
      <td>${fmtPrice(s.price)}</td><td class="${pctClass(s.pctChange)}">${fmtPct(s.pctChange)}</td><td>${fmtMoney(s.amount)}</td>
      ${trend ? `<td><strong>${score(s.uptrendScore)}</strong> · ${stage[s.stageTag] || '待确认'}
        <progress class="score-progress" value="${Math.max(0, Math.min(100, Math.round(s.uptrendScore || 0)))}" max="100" aria-hidden="true"></progress>
        <div class="hint">均线多头 · 趋势拟合 ${score(s.r2 * 100)}% · 量比 ${score(s.volRatio20)}</div></td>
        <td>${s.rs20Pct == null ? '未核验' : fmtPct(s.rs20Pct)} / ${percent(s.bias20Pct)}</td>
        <td>${s.verified ? (s.bollV2Signal ? `<span class="badge buy">双源核验 · ${esc(s.bollV2Signal)}</span>` : '双源核验 · 未共振')
          : s.status === 'budget_skipped' ? '<span class="badge warn">超时未核验</span>' : '<span class="badge">缺独立来源</span>'}</td>`
        : `<td>${fmtPct(s.ret60d)}</td><td>${fmtMoney(s.mainNetInflow)}</td>`}
      <td><div class="actions"><button class="small" data-pick-watch="${esc(s.code)}">加自选</button>
        <button class="small" data-preview="${esc(s.code)}">预览</button>
        <button class="small" data-pick-bt="${esc(s.code)}">回测</button></div></td>
    </tr>`).join('')}</tbody></table></div>`;
}

const pageNames = { ret60d_page1: '60 日涨幅第 1 页', ret60d_page2: '60 日涨幅第 2 页',
  amount_page1: '成交额榜', pct_page1: '涨幅榜', flow_page1: '主力净流入榜' };
function coverage(data) {
  const missing = data.missingRankLists?.map(id => pageNames[id]).filter(Boolean) ?? [];
  return missing.length ? ' · 东财缺少' + missing.join('、') : '';
}

function boardList(data, activeBoard = null) {
  const pctOnly = data.rankingMode === 'pct_only';
  let summary = `东财 · 涨幅榜与主力净流入榜并集 · 有效板块 ${data.items.length}${coverage(data)}`;
  if (pctOnly) summary = `同花顺板块 · 按涨幅排序（缺广度与主力净流入） · 有效快照 ${data.items.length}/${data.catalogCount}`;
  if (data.source === 'tencent') summary = '腾讯分类 · 不支持查看成分股';
  return `<p class="hint">${summary} · 开始采集 ${fmtTime(data.capturedAt)}</p>
    <div class="table-scroll"><table><thead><tr><th>板块</th>${pctOnly ? '<th>涨跌幅</th><th>批次时间</th>'
      : '<th>强度</th><th>涨跌幅</th><th>上涨占比</th><th>主力净流入</th><th>领涨股</th>'}</tr></thead>
    <tbody>${data.items.map(b => {
      const selected = activeBoard && activeBoard.code === b.code && activeBoard.source === b.source;
      return `<tr class="${selected ? 'row-selected' : ''}"><td>${b.drilldownSupported ?
        `<button class="small ${selected ? 'primary' : ''}" data-board="${esc(b.code)}" data-board-source="${esc(b.source)}">${esc(b.name)}</button>` : esc(b.name)}</td>
      ${pctOnly ? '' : `<td>${score(b.strengthScore)}</td>`}<td class="${pctClass(b.pctChange)}">${fmtPct(b.pctChange)}</td>
      ${pctOnly ? `<td>${fmtTime(b.batchObservedAt)}</td>` :
        `<td>${percent(b.upRatio)}</td><td>${fmtMoney(b.mainNetInflow)}</td><td>${esc(b.leaderName || '—')}</td>`}</tr>`;
    }).join('')}</tbody></table></div>`;
}

/** 成分目录仅供查看。只有通过实时报价核验的股票才显示排名与操作。 */
function representatives(data, name) {
  const { pioneerLeader: p, coreLeader: c } = data;
  const leaders = p?.leaderRole === 'dual' ? [['双料代表', p]] : [['涨幅先锋', p], ['成交核心', c]];
  const title = `<h2>${esc(name)} · 代表股</h2>`;
  let description = `按当日快照及 60 日涨幅识别，样本取涨幅前 60、成交额和净流入各前 20 的并集。${coverage(data)}`;
  let directory = '';
  if (data.source === 'hithink') {
    const { constituentTotal, shszCount, tradableCount, validQuoteCount } = data.coverage;
    directory = `<details ${validQuoteCount ? '' : 'open'}><summary>查看同花顺成分目录（${constituentTotal} 只）</summary>
      <div class="table-scroll"><table><thead><tr><th>代码</th><th>目录简称</th></tr></thead>
      <tbody>${data.constituents.map(row => `<tr><td>${esc(row.code)}</td><td>${esc(row.name)}</td></tr>`).join('')}</tbody></table></div></details>`;
    description = `同花顺成分 ${constituentTotal} 只 · 沪深 ${shszCount} 只 · 腾讯有效报价 ${validQuoteCount}/${tradableCount} 只候选`;
    if (data.pausedForScan) description += ' · 实盘扫盘中，已暂停后续批次';
    if (data.partialBudgetExceeded) description += ' · 报价查询超时，覆盖可能不全';
    if (!validQuoteCount) return title + `<p class="hint">${description}</p><p class="badge warn">实时报价暂不可用，暂不可排名</p>` + directory;
    description += ` · 基于已核验样本中的代表股 · 估算上涨占比 ${percent(data.estimatedUpRatio)}（不含平盘） · 缺主力净流入和 60 日涨幅`;
  }
  return title + `<p class="hint">${description}</p>
    <div class="filter-bar">${leaders.map(([title, s]) => `<span>${title}　<strong>${s ? esc(s.name) + ' ' + fmtPct(s.pctChange) : '暂无'}</strong></span>`).join('')}</div>
    ${stocks(data.items)}${directory}`;
}

function trendResult(data) {
  const { stats: s, verifiedItems, referenceItems } = data;
  const scope = data.candidateScope === 'sina_amount_top100_degraded'
    ? `新浪成交额样本 · 名单日期未核实 · 腾讯有效报价 ${data.tencentValidCount}/${data.sinaCount} 只 · 缺少 60 日涨幅榜`
    : '东财候选榜' + coverage(data);
  const empty = s.missingHardFields ? '部分股票缺少市值或换手率，暂无通过核验的股票。'
    : s.missingCount ? '行情证据不足，暂无通过核验的股票。'
    : s.conflictCount ? '已剔除冲突行情，暂无通过核验的股票。' : '本轮没有符合条件的股票。';
  return `<p class="hint">${scope}${data.hotSectorDegraded ? ' · 未计入热门行业' : data.missingIndustryLists?.length ? ' · 热门行业仅覆盖部分榜单' : ''}</p>
    <div class="hint">双源核验 ${s.verified} · 冲突 ${s.conflictCount} · 缺证 ${s.missingCount} · 超时 ${s.timeoutCount}</div>
    <details><summary>采集与核验详情</summary><p class="hint">硬条件可核验 ${s.hardChecked} · 不达标 ${s.hardRejected} · 缺市值或换手率 ${s.missingHardFields}</p>
    <p class="hint">实收 ${s.received} · 去重有效 ${s.unique} · 精筛 ${s.shortlisted} · 符合 ${s.qualified} · 双源核验 ${s.verified} · 冲突 ${s.conflictCount} · 缺证 ${s.missingCount} · 超时 ${s.timeoutCount}</p>
    </details><p class="hint">${fmtTime(data.capturedAt)} · 相对强度截至 ${esc(data.requiredDate)}${data.benchmarkDegraded ? ' · 上证基准不足，未核验相对强度' : ''}</p>
    ${[...verifiedItems, ...referenceItems].some(s => s.intraday) ? '<p class="badge warn">盘中参考 · 基于实时价与累计量，尾盘可能变化</p>' : ''}
    ${data.partialBudgetExceeded ? '<p class="badge warn">预算内未完成核验，结果可能不全</p>' : ''}
    ${verifiedItems.length ? '<h2>已核验</h2>' + stocks(verifiedItems, true) : data.partialBudgetExceeded ? '' :
      `<p class="empty">${empty}</p>`}
    ${referenceItems.length ? '<h2>仅供参考 · 未完成核验</h2>' + stocks(referenceItems, true) : ''}`;
}

/** 重置展示资格时同时清理过期、计时和选股上下文，空容器不再参与轮询。 */
function resetValidity(root) {
  delete root.dataset.screenerExpires;
  delete root.dataset.context;
  delete root.dataset.expired;
}

function expire(root) {
  if (root.dataset.expired) return true;
  if (!(Number(root.dataset.screenerExpires) <= Date.now())) return false;
  resetValidity(root);
  root.dataset.expired = '1';
  root.querySelectorAll('button').forEach(button => { button.disabled = true; });
  root.insertAdjacentHTML('afterbegin', '<p class="badge warn">结果已过期，只读展示，请重新筛选或刷新榜单。</p>');
  return true;
}

// 后台标签页可能暂停计时器，回到页面时立即撤下过期结果。
function checkExpiry() {
  document.querySelectorAll('[data-screener-expires]').forEach(expire);
}
globalThis.addEventListener?.('pageshow', checkExpiry);
globalThis.document?.addEventListener('visibilitychange', checkExpiry);

/** 数据只在本次视图内展示。交互产生的请求按序号交付，切页和断线后丢弃旧响应。 */
export function renderScreener({ workspace, state, api, runAction, refresh, openBacktest, strategyLabel, render, openDetail }, active) {
  const cache = state.screenerCache ??= new Map();
  const tab = state.screenerTab ??= 'sectors';
  const target = state.data.strategies.target;
  let strategy = target.includes('boll_top_bottom_v2') ? 'boll_top_bottom_v2' : 'auto';
  try {
    const value = localStorage.getItem(strategyKey);
    if (target.includes(value)) strategy = value;
  } catch { /* 禁用本地存储时仍可使用默认策略。 */ }
  const draft = state.screenerDraft ??= {};
  const fields = [['minMarketCapYi', '最低市值（亿）', 50, 0, 5000], ['minAmountYi', '最低成交额（亿）', 3, 0.5, 500],
    ['maxBias20Pct', '最大乖离率（%）', 15, 3, 35], ['limit', '显示条数', 20, 5, 40]];
  workspace.innerHTML = `<div class="page-heading"><div><h1>选股中心</h1><p>${tab === 'radar' ? '沿用主行情快照缓存' : '只读筛选 · 不产生实盘信号或推送'}</p></div>
    <label>一键加自选默认策略 <select id="pick-strategy" class="inline-select">
    ${options(Object.fromEntries(target.map(k => [k, strategyLabel(k)])), strategy)}</select></label></div>
    <div class="filter-bar"><div class="seg-group">${Object.entries(tabs).map(([key, text]) =>
      `<button class="seg-btn ${key === tab ? 'active' : ''}" data-screen-tab="${key}">${text}</button>`).join('')}</div></div>
    ${tab === 'radar' ? renderRadarTable(state.data.radar) : `<section class="section section-body screener">
      <form id="screen-form">${tab === 'sectors' ? `<div class="actions">
        <label>来源 <select name="source" class="inline-select">${options({ auto: '自动', eastmoney: '东方财富', hithink: '同花顺', tencent: '腾讯分类' }, draft.source)}</select></label>
        <label>板块 <select name="type" class="inline-select">${options({ industry: '行业', concept: '概念' }, draft.type)}</select></label>
        <label>排序 <select name="sort" class="inline-select">${options({ strength: '综合强度', pctChange: '涨幅', mainNetInflow: '主力净流入', upRatio: '上涨占比' }, draft.sort)}</select></label>
        <button class="primary">刷新板块</button></div>` :
        `<h2>强势股主升浪筛选（沪深 A 股榜单粗筛 + 日 K 精筛）</h2>
        <div class="actions mt-8">
          <button class="primary">开始筛选</button>
          <label class="check"><input type="checkbox" name="onlyBollV2" ${draft.onlyBollV2 ? 'checked' : ''}>仅看布林 2.0 共振</label>
        </div>
        <details class="mt-8"><summary>筛选条件 <span class="hint" data-uptrend-summary>（市值≥${esc(draft.minMarketCapYi ?? 50)}亿 · 成交额≥${esc(draft.minAmountYi ?? 3)}亿 · 乖离≤${esc(draft.maxBias20Pct ?? 15)}% · ${esc(draft.limit ?? 20)}条）</span></summary><div class="screen-fields">${fields.map(([key, title, value, min, max]) =>
          `<label>${title}<input type="number" name="${key}" min="${min}" max="${max}" step="${key === 'limit' ? 1 : 'any'}" value="${esc(draft[key] ?? value)}" required></label>`).join('')}
          </div></details>`}</form>
      <div class="screen-layout ${tab === 'sectors' ? 'screen-split' : ''}">
        <div id="screen-results" aria-live="polite"></div>
        <div id="screen-detail" aria-live="polite"></div>
      </div>
    </section>`}`;

  const select = workspace.querySelector('#pick-strategy');
  select.onchange = () => {
    try { localStorage.setItem(strategyKey, select.value); } catch { /* 本次有效 */ }
  };
  for (const btn of workspace.querySelectorAll('[data-screen-tab]')) btn.onclick = () => {
    if (tab !== btn.dataset.screenTab) { state.screenerTab = btn.dataset.screenTab; render(); }
  };
  function bindActions(root, data = {}) {
    for (const btn of root.querySelectorAll('[data-preview]')) btn.onclick = () => {
      if (!active() || expire(root)) return;
      const stock = [...(data.items || []), ...(data.verifiedItems || []), ...(data.referenceItems || [])].find(s => s.code === btn.dataset.preview);
      if (stock) openDetail(state.data.watchlist.find(item => item.code === stock.code) || stock, data);
    };
    for (const button of root.querySelectorAll('[data-pick-watch], [data-radar-watch]')) button.onclick = () => {
      if (!active() || expire(root)) return;
      const code = button.dataset.pickWatch || button.dataset.radarWatch;
      return runAction('saveWatchItem', { code, preferredStrategy: select.value, createOnly: true },
        '已加入自选观察', { button, busyText: '添加中…', refreshAfter: false }).then(ok => {
          if (ok && active()) void refresh(true, true);
          if (ok && button.isConnected) { button.disabled = true; button.textContent = '已添加'; }
        });
    };
    for (const button of root.querySelectorAll('[data-pick-bt], [data-radar-bt]')) button.onclick = () =>
      active() && !expire(root) && openBacktest({ code: button.dataset.pickBt || button.dataset.radarBt });
  }
  if (tab === 'radar') {
    bindActions(workspace);
    const button = workspace.querySelector('#btn-scan-radar');
    button.onclick = () => runAction('scanRadar', {}, '轮动雷达已更新', { button });
    return;
  }
  const form = workspace.querySelector('#screen-form');
  const results = workspace.querySelector('#screen-results');
  const detail = workspace.querySelector('#screen-detail');
  let sequence = 0;
  let debounce;
  state.checkScreenerContext = health => {
    if (!active()) return;
    for (const root of [results, detail]) {
      if (root.dataset.context && root.dataset.context !== health?.screenerContextVersion) root.dataset.screenerExpires = '0';
      expire(root);
    }
  };
  function updateSort(pctOnly) {
    const sort = form.elements.sort;
    sort.disabled = pctOnly;
    sort.value = pctOnly ? 'pctChange' : draft.sort || 'strength';
  }
  if (tab === 'sectors') {
    updateSort(form.elements.source.value === 'hithink');
    form.onchange = () => {
      sequence++;
      updateSort(form.elements.source.value === 'hithink');
      for (const root of [detail, results]) {
        resetValidity(root);
        root.textContent = '';
      }
      results.textContent = '请刷新板块查看所选榜单。';
      clearTimeout(debounce);
      debounce = setTimeout(() => { if (active()) void submit(false); }, 250);
    };
  }
  // 跨页签共用在途请求，仅补发最后一次查询。服务端相同请求仍可共享。
  async function load(root, route, params, template, force = false) {
    const serial = ++sequence;
    const intent = state.screenIntent = {};
    const current = () => active() && intent === state.screenIntent && serial === sequence;
    const key = JSON.stringify([route, params]);
    const cached = cache.get(key);
    const reusable = !force && cached && Date.parse(cached.data.validUntil) > Date.now() &&
      cached.data.screenerContextVersion && cached.data.screenerContextVersion === state.data.screenerContextVersion;
    resetValidity(root);
    if (route === 'uptrend' && !force && !reusable) {
      root.textContent = '可先调整筛选条件，点击「开始筛选」后再采集。';
      return;
    }
    root.innerHTML = `<div class="loading-panel"><p class="muted">正在采集并核验…</p>
      <div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line"></div><div class="skeleton-line short"></div></div></div>`;
    try {
      let entry = cached;
      if (!reusable) {
        const previous = state.screenPending;
        if (previous) {
          if (previous.route === 'uptrend') previous.controller.abort();
          await previous.task.catch(() => {});
        }
        if (!current()) return;
        const controller = new AbortController();
        const options = { signal: controller.signal };
        const send = () => route === 'sectors' ? api.getSectors({ ...params, force: Number(force) }, options)
          : route === 'detail' ? api.getSectorStocks(params, options) : api.runUptrendScreener({ ...params, force }, options);
        // 浏览器先结束 fetch，服务端稍后才收到断连。仅对此次未获受理的替换请求补试一次。
        const task = send().catch(async error => {
          if (!previous?.controller.signal.aborted || error.code !== 'screener_busy') throw error;
          await new Promise(resolve => setTimeout(resolve, 150));
          if (!current() || controller.signal.aborted) throw error;
          return send();
        });
        state.screenPending = { route, controller, task };
        let data;
        try { data = await task; }
        finally { if (state.screenPending?.task === task) state.screenPending = null; }
        if (!current()) return;
        entry = { data, left: 0, top: 0 };
        cache.set(key, entry);
        if (cache.size > 24) cache.delete(cache.keys().next().value);
      }
      if (!current()) return;
      const { data } = entry;
      const expires = Date.parse(data.validUntil);
      root.dataset.context = data.screenerContextVersion || '';
      root.dataset.screenerExpires = String(Number.isFinite(expires) ? expires : 0);
      if (root === results && tab === 'sectors') updateSort(data.rankingMode === 'pct_only');
      const criteria = route === 'uptrend' ? `市值 ≥ ${params.minMarketCapYi} 亿 · 成交额 ≥ ${params.minAmountYi} 亿 · 乖离 ≤ ${params.maxBias20Pct}% · ${params.limit} 条${params.onlyBollV2 ? ' · 仅共振' : ''}`
        : route === 'sectors' ? [...form.querySelectorAll('select')].map(s => s.selectedOptions[0]?.textContent).join(' · ') : params.code;
      root.innerHTML = `<p class="hint">当前结果所用条件 · ${esc(criteria)} · ${fmtTime(data.capturedAt)}</p>` + template(data, { reusable });
      const table = root.querySelector('.table-scroll');
      if (table) {
        table.scrollLeft = entry.left;
        table.scrollTop = entry.top;
        table.onscroll = () => { entry.left = table.scrollLeft; entry.top = table.scrollTop; };
      }
      if (state.data.capabilities?.screenerContextVersion && data.screenerContextVersion !== state.data.screenerContextVersion) root.dataset.screenerExpires = '0';
      if (expire(root)) return;
      setTimeout(() => { if (root.isConnected) expire(root); }, Math.max(0, expires - Date.now()));
      bindActions(root, data);
      for (const btn of root.querySelectorAll('[data-board]')) btn.onclick = () => {
        if (expire(root)) return;
        root.querySelectorAll('tr.row-selected').forEach(tr => tr.classList.remove('row-selected'));
        root.querySelectorAll('[data-board].primary').forEach(b => b.classList.remove('primary'));
        btn.closest('tr')?.classList.add('row-selected');
        btn.classList.add('primary');
        if (window.innerWidth < 1100) detail.scrollIntoView({ block: 'start' });
        const params = { code: btn.dataset.board, source: btn.dataset.boardSource };
        state.screenBoard = { parent: key, params, label: btn.textContent };
        void load(detail, 'detail', params, data => representatives(data, btn.textContent), true);
      };
      const board = state.screenBoard;
      if (route === 'sectors' && reusable && board?.parent === key) {
        void load(detail, 'detail', board.params, data => representatives(data, board.label));
      }
    } catch (error) {
      if (current()) root.textContent = error.message;
    }
  }
  form.oninput = () => {
    Object.assign(draft, Object.fromEntries(new FormData(form)));
    if (tab === 'uptrend') {
      draft.onlyBollV2 = form.elements.onlyBollV2.checked;
      const summaryEl = form.querySelector('[data-uptrend-summary]');
      if (summaryEl) {
        summaryEl.textContent = `（市值≥${draft.minMarketCapYi || 50}亿 · 成交额≥${draft.minAmountYi || 3}亿 · 乖离≤${draft.maxBias20Pct || 15}% · ${draft.limit || 20}条）`;
      }
    }
  };
  function submit(force) {
    clearTimeout(debounce);
    if (!form.checkValidity()) return;
    form.oninput();
    resetValidity(detail);
    detail.textContent = '';
    if (tab === 'sectors') {
      const sort = draft.source === 'hithink' ? 'pctChange' : draft.sort || 'strength';
      const params = { type: draft.type, source: draft.source, sort };
      const parentKey = JSON.stringify(['sectors', params]);
      if (force) state.screenBoard = null;
      return load(results, 'sectors', params, (data, { reusable } = {}) => {
        const activeBoard = reusable && state.screenBoard?.parent === parentKey ? state.screenBoard.params : null;
        return boardList(data, activeBoard);
      }, force);
    }
    const numbers = Object.fromEntries(fields.map(([key]) => [key, Number(draft[key])]));
    return load(results, 'uptrend', { ...numbers, onlyBollV2: draft.onlyBollV2 }, trendResult, force);
  }
  form.onsubmit = event => { event.preventDefault(); void submit(true); };
  void submit(false);
}
