import { esc, fmtPct, fmtPrice, fmtSignedYuan, kindLabel, pctClass } from '../format.js';
import {
  hasOosBreakdown, bindStrategyMigrationActions, currentWatchSignal, hasWatchIssue, decisionReason, referenceQuoteForDisplay,
  renderHoldingDefense, renderPositionBadge, renderStrategyMigrationNotice, resolvePauseQuickAction, runPauseQuickAction,
  summarizePortfolio, watchSignalPauseReason
} from './shared.js';

/** 体检仅用于选票参考，不复用波段的买卖动作色。 */
export function suitabilityBadge(s) {
  if (!s || s.grade === 'unavailable') return '';
  const label = { suitable: '高适配', cautious: '谨慎观察', unsuitable: '不建议做 T' }[s.grade];
  const cost = s.zeroCost ? '零成本' : s.ampToCostRatio.toFixed(1) + ' 倍成本';
  const amount = s.avgAmount10dYuan == null ? '成交额不足样本' : '日均约 ' + (s.avgAmount10dYuan / 1e8).toFixed(2) + ' 亿';
  const title = '做 T 适配度 · 近 ' + s.sampleDays + ' 日均振幅 ' + s.avgAmp10dPct.toFixed(2) + '% · ' + amount + ' · ' + cost;
  return `<span class="badge t0-suit ${s.grade === 'suitable' ? 'ok' : s.grade === 'cautious' ? 'warn' : ''}" title="${esc(title)}">T · ${esc(label)} ${s.score}</span>`;
}

/** 渲染自选列表、账户持仓汇总及持仓操作。 */
export function renderWatchlist(context) { renderLedger(context, false); }
export function renderPositions(context) { renderLedger(context, true); }

/** 共用账本、校验与操作：自选股展示全池（含持仓与待接回），持仓管理专注仓位账本。 */
function renderLedger({ workspace, navigate, state, render, openDetail, openWatchDialog, openPositionDialog, openBacktest, runAction, strategyLabel, promptMarketVerification }, positions) {
  const { watchlist: allItems, latestSignals, settings, enabledChannels, scanner, strategies } = state.data;
  const watchlist = positions ? allItems.filter(item => item.positionStatus !== 'flat') : allItems;
  const filterKey = positions ? 'positionsFilter' : 'watchFilter';
  const sortKey = positions ? 'positionsSort' : 'watchSort';
  const searchKey = positions ? 'positionsSearch' : 'watchSearch';
  const options = { scanner, offline: state.offline, midLong: Boolean(state.data.capabilities?.midLongMode) };
  const hasPush = enabledChannels.length > 0;
  const pauseReason = item => watchSignalPauseReason(item, latestSignals[item.secid], { scanner, offline: state.offline });
  const liveSignal = item => pauseReason(item) ? null : currentWatchSignal(item, latestSignals[item.secid]);
  // Q5 安全底线：买入/卖出弹窗的自动预填价只使用已核验实时信号，暂停态一律为 null
  const positionQuote = item => scanner.marketDataError ? null : liveSignal(item);
  const displayQuote = item => referenceQuoteForDisplay(item, latestSignals[item.secid], { scanner, offline: state.offline });

  const portfolio = summarizePortfolio(watchlist, displayQuote);
  const verified = summarizePortfolio(watchlist, liveSignal);
  const filter = state[filterKey] || 'all';
  const sort = state[sortKey] || 'default';
  const searchRaw = String(state[searchKey] ?? '');

  const enriched = watchlist.map(item => {
    const paused = pauseReason(item);
    const sig = liveSignal(item);
    const quote = displayQuote(item);
    const weightInfo = verified.weightsById.get(item.id) || null;
    const profitPct = item.valuationBasisPending ? null : item.positionStatus === 'holding' && item.costPrice > 0 && quote?.price > 0
      ? +(((quote.price - item.costPrice) / item.costPrice) * 100).toFixed(2)
      : (sig?.levels?.profitPct ?? null);
    const quickAction = resolvePauseQuickAction(item, paused, options);
    const hasIssue = hasWatchIssue(item, latestSignals[item.secid], options);
    return { item, paused, sig, quote, weightInfo, profitPct, quickAction, hasIssue };
  });

  const buildVisible = raw => {
    const needle = String(raw || '').trim().toLowerCase();
    const filtered = enriched.filter(row => {
      if (needle && !`${row.item.name} ${row.item.code} ${row.item.market}${row.item.code}`.toLowerCase().includes(needle)) {
        return false;
      }
      if (filter === 'buy') return ['buy', 'strong_buy'].includes(row.sig?.action);
      if (filter === 'flat') return row.item.positionStatus === 'flat';
      if (filter === 'holding') return row.item.positionStatus === 'holding';
      if (filter === 'sold_watch') return row.item.positionStatus === 'sold_watch';
      if (filter === 'issue') return row.hasIssue;
      return true;
    });
    return sort === 'default' ? filtered : filtered.slice().sort((a, b) => {
      const val = row => {
        if (sort === 'pctChange') return row.quote?.pctChange;
        if (sort === 'profitPct') return row.profitPct;
        if (sort === 'marketValue') return row.weightInfo?.marketValue;
        return 0;
      };
      const av = val(a), bv = val(b);
      if (!Number.isFinite(av)) return Number.isFinite(bv) ? 1 : 0;
      return Number.isFinite(bv) ? bv - av : -1;
    });
  };

  const issueCount = enriched.filter(r => r.hasIssue).length;
  const flatCount = enriched.filter(r => r.item.positionStatus === 'flat').length;
  const holdingCount = enriched.filter(r => r.item.positionStatus === 'holding').length;
  const soldCount = enriched.filter(r => r.item.positionStatus === 'sold_watch').length;

  const table = rows => `
    <section class="section">
      <div class="table-scroll">
        <table class="compact-ledger">
          <thead><tr><th>标的与策略</th><th>${positions ? '仓位与风险' : '实时价格'}</th><th>建议与依据</th><th>操作</th></tr></thead>
          <tbody>
            ${rows.length ? rows.map(({ item, paused, sig, quote, weightInfo, profitPct, quickAction, hasIssue }) => {
              const currentPosition = sig?.levels;
              const peak = item.peakNeedsReview ? null : currentPosition?.peakPrice ?? item.peakPrice;
              const buyLabel = item.positionStatus === 'holding' ? (state.data.capabilities?.positionTrades ? '更新持仓 / 记一笔' : '更新持仓')
                : positions ? '标记买入' : '我买了';
              const study = !state.offline && state.data.autoBacktests?.[item.secid];
              const active = study?.strategies?.find(s => s.strategyId === study.activeStrategy);
              const leading = !active && study?.bestStrategyId && study.strategies?.find(s => s.strategyId === study.bestStrategyId);
              const oos = active && hasOosBreakdown(state, [active]) && Number.isFinite(active.oosReturnPct)
                ? ' · 样本外 ' + (active.oosStatus === 'inactive' ? '空仓' : fmtPct(active.oosReturnPct) + (active.oosStatus === 'weak' ? '（转弱）' : '')) : '';
              const curStrat = item.preferredStrategy || 'auto';
              const defStatus = currentPosition?.effectiveDefense?.status;
              const rowTone = item.positionStatus === 'holding' && (defStatus === 'triggered' || currentPosition?.effectiveDefense?.close?.status === 'triggered')
                ? 'row-risk-hit'
                : item.positionStatus === 'holding' && ['sell', 'strong_sell'].includes(sig?.action) ? 'row-risk-sell'
                : hasIssue ? 'row-risk-warn'
                : item.positionStatus !== 'holding' && ['buy', 'strong_buy'].includes(sig?.action) ? 'row-risk-buy' : '';
              return `
                <tr id="watch-row-${esc(item.id)}" class="ledger-row ${rowTone}${state.flashWatchId === item.id ? ' row-flash' : ''}" data-row-detail="${esc(item.id)}">
                  <td>
                    <div class="ledger-title-line">
                      <button class="stock-name" data-detail-watch="${esc(item.id)}">${esc(item.name)}</button>
                      ${!positions ? renderPositionBadge(item) : ''}
                      ${!state.offline && state.data.capabilities?.intradayT0Suitability ? suitabilityBadge(item.t0Suitability) : ''}
                      ${state.data.capabilities?.coreIntradayT0 && item.intradayT0?.effectivePolicy === 'core_t0' ? '<span class="badge core-t0-badge">底仓T</span>' : ''}
                    </div>
                    ${state.data.capabilities?.coreIntradayT0 && !state.offline && !paused && item.intradayT0Leg?.inTargetZone === true
                      ? `<div class="hint t0-target-hint">回接参考 · 估算净差 ${fmtPct(item.intradayT0Leg.netSpreadPct)}</div>` : ''}
                    <span class="muted">${esc(item.market)}.${esc(item.code)} · ${esc(kindLabel(item.kind))}</span>
                    <div class="chip-row">
                      <span class="badge ${item.enabled ? 'ok' : ''}">${item.enabled ? '监控中' : '已停用'}</span>
                      <span class="hint">${esc(strategyLabel(curStrat === 'auto' ? settings.strategyMode : curStrat))}</span>
                    </div>
                    ${study ? `<button class="hint study-summary" data-detail-watch="${esc(item.id)}">${esc(study.reason ||
                      (!active ? '跟随全局组合（无单一对应回测）' + (leading ? ' · 样本内领先参考 ' + leading.strategyName : '') : active.comparisonUnavailableReason ||
                       `近 ${study.period.tradingDays} 日 ${fmtPct(active.totalReturnPct)} · ${active.tradeCount ? '胜率 ' + fmtPct(active.winRatePct) : '未成交 / —'}${oos}`))}</button>
                      ${study.period ? `<small class="muted">截至 ${esc(study.period.endDate)}</small>` : ''}` : ''}
                    ${!state.data.capabilities?.midLongMode ? renderStrategyMigrationNotice(item, strategyLabel, state.offline) : ''}
                    ${item.note ? `<div class="hint mt-4">${esc(item.note)}</div>` : ''}
                  </td>
                  <td class="num">
                    <div class="ledger-price-hero ${quote ? (quote.unverified ? 'price-ref' : pctClass(quote.pctChange)) : ''}">
                      ${quote ? `<strong class="hero-price">${fmtPrice(quote.price)}</strong><span class="hero-pct">${fmtPct(quote.pctChange)}</span>${quote.unverified ? '<span class="price-ref-tag">参考价</span>' : ''}` : '--'}
                    </div>
                    ${profitPct != null ? `<div class="ledger-pnl ${quote?.unverified ? 'price-ref' : pctClass(profitPct)}">浮盈 ${fmtPct(profitPct)}${weightInfo && item.costPrice > 0 ? ' · ' + fmtSignedYuan((quote.price - item.costPrice) * item.holdingShares) : ''}</div>` : ''}
                    ${positions ? `
                      <div class="chip-row mt-4">${renderPositionBadge(item)}</div>
                      ${item.positionStatus === 'holding' ? `
                        <div class="ledger-kv mt-4">
                          <span class="hint">${item.valuationBasisPending ? '原成本(待确认)' : '成本'} ${fmtPrice(item.costPrice)}${item.holdingShares ? ` · ${item.holdingShares}股` : ''}</span>
                          ${weightInfo ? `<span class="hint ${weightInfo.weightPct >= 40 ? 'weight-warn' : ''}">市值 ¥${weightInfo.marketValue.toLocaleString()}${weightInfo.weightPct != null ? ` · ${verified.valuedCount < verified.holdingCount ? '占已核验持仓市值' : '占持仓市值'} ${weightInfo.weightPct}%` : ''}</span>` : ''}
                          <span class="hint">最高 ${fmtPrice(peak)}</span>
                        </div>
                        ${renderHoldingDefense(item, sig, options)}` : ''}
                      ${item.positionStatus === 'sold_watch' ? `
                        <div class="hint mt-4">上次卖价：${fmtPrice(item.lastSellPrice)}</div>` : ''}
                    ` : ''}
                  </td>
                  <td>
                    ${sig ? `<span class="badge ${sig.action}">${esc(sig.actionLabel)}</span><div class="hint mt-4">${esc(decisionReason(sig))}</div>`
                      : paused ? `<span class="badge warn">行情更新中</span><div class="hint mt-4">${esc(paused)}</div>` : '<span class="muted">待扫描</span>'}
                    ${quickAction ? `<div class="quick-fix-row"><button type="button" class="mini-btn" data-quick-fix="${esc(quickAction.type)}" data-fix-watch="${esc(item.id)}">${esc(quickAction.label)}</button></div>` : ''}
                  </td>
                  <td>
                    <div class="actions">
                      <button class="small" data-detail-watch="${esc(item.id)}">详情</button>
                      ${state.data.capabilities?.intradayCharts ? `<button class="small" data-chart-watch="${esc(item.id)}">看图</button>` : ''}
                      <button class="small ${item.positionStatus === 'holding' ? '' : 'primary'}" data-mark-buy="${esc(item.id)}">${buyLabel}</button>
                      <details class="action-menu" data-detail-id="more-${esc(item.id)}">
                        <summary class="small">更多 ▾</summary>
                        <div class="action-menu-pop">
                          <button class="small" data-scan-one="${esc(item.id)}" ${item.enabled ? '' : 'disabled'}>扫盘</button>
                          ${!state.data.capabilities?.midLongMode ? `<button class="small" data-bt-one="${esc(item.id)}">回测</button>` : ''}
                          <select class="inline-select" data-quick-strategy="${esc(item.id)}" aria-label="专属实盘策略">
                            ${strategies.target.map(id => `<option value="${esc(id)}" ${curStrat === id ? 'selected' : ''}>策略：${esc(strategyLabel(id))}</option>`).join('')}
                          </select>
                          ${item.positionStatus !== 'flat' ? `<button class="small" data-mark-sell="${esc(item.id)}">${item.positionStatus === 'holding' ? '修正账本为已卖出' : '确认卖出基准'}</button>` : ''}
                          ${item.positionStatus === 'holding' ? `<button class="small" data-correct-watch="${esc(item.id)}">修正账本</button>` : ''}
                          <button class="small" data-edit-watch="${esc(item.id)}">编辑</button>
                          ${item.positionStatus !== 'flat' ? `<button class="small" data-mark-flat="${esc(item.id)}">${item.positionStatus === 'sold_watch' ? '移回观察' : '清空仓位'}</button>` : ''}
                          ${!state.data.capabilities?.midLongMode && sig && settings.llm.enabled ? `<button class="small" data-review="${esc(sig.id)}">AI复核</button>` : ''}
                          ${!state.data.capabilities?.midLongMode && sig && hasPush ? `<button class="small" data-email="${esc(sig.id)}">立即推送</button>` : ''}
                          <button class="small danger" data-del-watch="${esc(item.id)}">删除</button>
                        </div>
                      </details>
                    </div>
                  </td>
                </tr>`;
            }).join('') : `<tr><td colspan="4" class="empty">${positions ? '暂无符合条件的持仓。' : watchlist.length ? '当前筛选条件下暂无标的。' : '还没有自选标的，点击右上角「+ 添加标的」。'}</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>`;

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>${positions ? '持仓管理' : '自选股'}</h1>
        <p>${positions ? '持仓按专属策略跟踪风险，已清仓标的在下方观察接回机会。' : '全部自选标的（自动包含持仓与待接回），输入已有代码将自动定位，点击行即可看图与体检。'}</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-add-watch">${positions ? '登记持仓' : '+ 添加标的'}</button>
        <button class="secondary" id="btn-scan-all">立即全部扫描</button>
      </div>
    </div>

    ${positions && portfolio.holdingCount > 0 ? `
      <dl class="stats">
        <div class="stat">
          <dt>${portfolio.valuedCount < portfolio.holdingCount ? '已估值市值' : '持仓总市值'}</dt>
          <dd>${portfolio.valuedCount ? `¥${portfolio.totalMarketValue.toLocaleString()}` : '--'}</dd>
          <small>已估值 ${portfolio.valuedCount}/${portfolio.holdingCount} 只 · 占比未计 ${verified.holdingCount - verified.valuedCount} 只${portfolio.pendingBasisCount ? ` · ${portfolio.pendingBasisCount} 只待确认基准` : ''}${portfolio.hasUnverifiedPrice ? ' · 含参考价' : ''}</small>
        </div>
        <div class="stat">
          <dt>今日预估盈亏</dt>
          <dd class="${pctClass(portfolio.todayPnlYuan)}">${fmtSignedYuan(portfolio.todayPnlYuan)}</dd>
          <small>${portfolio.todayPnlYuan == null ? '等待全部持仓的价格与前收' : portfolio.hasUnverifiedPrice ? '含参考价' : '按最新行情计算'}</small>
        </div>
        <div class="stat">
          <dt>累计持仓浮盈亏</dt>
          <dd class="${pctClass(portfolio.totalPnlYuan)}">${fmtSignedYuan(portfolio.totalPnlYuan)}</dd>
          <small>${portfolio.totalPnlPct != null ? `累计 ${fmtPct(portfolio.totalPnlPct)}` : (portfolio.hasMissingCost ? '部分持仓未填成本或股数' : '等待最新报价')}</small>
        </div>
        <div class="stat">
          <dt>最大单票占比</dt>
          <dd class="${verified.maxWeightPct >= 40 ? 'weight-warn' : ''}">${verified.maxWeightPct > 0 ? `${verified.maxWeightPct}%` : '--'}</dd>
          <small>${verified.maxWeightName ? `${esc(verified.maxWeightName)}${verified.maxWeightPct >= 40 ? ' · 集中度偏高' : ''}` : '暂无法计算占比'}</small>
        </div>
      </dl>` : ''}

    <div class="filter-bar">
      <div class="seg-group" role="group" aria-label="自选筛选">
        ${[
          ['all', `全部 (${watchlist.length})`],
          ...(positions ? [
            ['holding', `持仓中 (${holdingCount})`],
            ['sold_watch', `待接回 (${soldCount})`]]
            : [
            ['flat', `仅观察 (${flatCount})`],
            ['holding', `持仓中 (${holdingCount})`],
            ['sold_watch', `待接回 (${soldCount})`],
            ['buy', '触发买点']]),
          ['issue', `异常/待处理 (${issueCount})`]
        ].map(([k, label]) => `<button type="button" class="seg-btn ${filter === k ? 'active' : ''}" data-watch-filter="${k}">${label}</button>`).join('')}
      </div>
      <div class="actions">
        <input type="search" id="watch-search-input" class="search-input" placeholder="搜名称 / 代码…" aria-label="按名称或代码筛选" value="${esc(searchRaw)}">
        <label class="hint">排序：
          <select id="watch-sort-select" class="inline-select" aria-label="自选排序">
            <option value="default" ${sort === 'default' ? 'selected' : ''}>默认顺序</option>
            <option value="pctChange" ${sort === 'pctChange' ? 'selected' : ''}>按今日涨跌幅</option>
            ${positions ? `<option value="profitPct" ${sort === 'profitPct' ? 'selected' : ''}>按持仓浮盈率</option>
            <option value="marketValue" ${sort === 'marketValue' ? 'selected' : ''}>按持仓市值</option>` : ''}
          </select>
        </label>
      </div>
    </div>

    <div id="ledger-tables-root"></div>
  `;

  const renderTablesMarkup = raw => {
    const rows = buildVisible(raw);
    if (!positions) return table(rows);
    const sold = rows.filter(r => r.item.positionStatus === 'sold_watch');
    return `${filter === 'sold_watch' ? (sold.length ? '' : '<p class="empty">暂无待接回标的。</p>') : table(rows.filter(r => r.item.positionStatus !== 'sold_watch'))}
      ${sold.length ? `<details class="section section-body" ${filter === 'sold_watch' ? 'open' : 'data-detail-id="sold-positions"'}>
        <summary>已清仓 · 待接回 (${sold.length})</summary>${table(sold)}
      </details>` : ''}`;
  };

  const tablesRoot = document.getElementById('ledger-tables-root');
  const bindTableEvents = root => {
    root.querySelectorAll('[data-chart-watch]').forEach(btn => {
      btn.onclick = () => openDetail(watchlist.find(w => w.id === btn.dataset.chartWatch), null, true);
    });
    root.querySelectorAll('[data-detail-watch]').forEach(btn => {
      btn.onclick = () => openDetail(watchlist.find(w => w.id === btn.dataset.detailWatch));
    });
    root.querySelectorAll('tr[data-row-detail]').forEach(row => {
      row.onclick = event => {
        if (event.target.closest('button, a, input, select, summary, details, label, option')) return;
        if (window.getSelection?.()?.toString()) return;
        openDetail(watchlist.find(w => w.id === row.dataset.rowDetail));
      };
    });
    bindStrategyMigrationActions(root, watchlist, { openBacktest, runAction });
    root.querySelectorAll('[data-quick-fix]').forEach(btn => {
      btn.onclick = () => {
        const item = watchlist.find(w => w.id === btn.dataset.fixWatch);
        if (!item) return;
        runPauseQuickAction(btn.dataset.quickFix, item, btn, { openPositionDialog, openBacktest, openDetail, promptMarketVerification, runAction });
      };
    });
    root.querySelectorAll('[data-quick-strategy]').forEach(sel => {
      sel.onchange = async () => {
        const item = watchlist.find(w => w.id === sel.dataset.quickStrategy);
        if (!item) return;
        const nextStrat = sel.value;
        const saved = await runAction('bindWatchStrategy', {
          id: item.id,
          decisionRevision: item.decisionRevision,
          strategy: nextStrat
        }, `已将 ${item.name} 实盘策略切换为「${strategyLabel(nextStrat)}」`, { button: sel, busyText: null });
        if (!saved && sel.isConnected) sel.value = item.preferredStrategy || 'auto';
      };
    });
    root.querySelectorAll('[data-scan-one]').forEach(btn => {
      btn.onclick = () => runAction('scanTarget', { id: btn.dataset.scanOne }, '单标扫盘完成', { button: btn, busyText: '扫盘中…' });
    });
    root.querySelectorAll('[data-bt-one]').forEach(btn => {
      btn.onclick = () => {
        const item = watchlist.find(w => w.id === btn.dataset.btOne);
        if (item) openBacktest(item);
      };
    });
    root.querySelectorAll('[data-mark-buy]').forEach(btn => {
      btn.onclick = () => {
        const item = watchlist.find(w => w.id === btn.dataset.markBuy);
        if (item) openPositionDialog(item, 'holding', positionQuote(item));
      };
    });
    root.querySelectorAll('[data-correct-watch]').forEach(btn => {
      btn.onclick = () => openPositionDialog(watchlist.find(w => w.id === btn.dataset.correctWatch), 'holding', null, { correct: true });
    });
    root.querySelectorAll('[data-mark-sell]').forEach(btn => {
      btn.onclick = () => {
        const item = watchlist.find(w => w.id === btn.dataset.markSell);
        if (item) openPositionDialog(item, 'sold_watch', positionQuote(item));
      };
    });
    root.querySelectorAll('[data-mark-flat]').forEach(btn => {
      const item = watchlist.find(w => w.id === btn.dataset.markFlat);
      btn.onclick = async () => {
        if (confirm(`确认将 ${item.name} 重置为空仓观察状态？此操作会清空当前持仓股数、成本与保护线状态。`)) {
          const saved = await runAction('updatePosition', {
            id: item.id, decisionRevision: item.decisionRevision, positionStatus: 'flat'
          }, '已重置为空仓观察状态', { button: btn });
          if (saved && state.view === 'positions') {
            state.watchFilter = 'all';
            navigate('watchlist');
          }
        }
      };
    });
    root.querySelectorAll('[data-review]').forEach(btn => {
      btn.onclick = () => runAction('reviewSignal', { id: btn.dataset.review }, 'AI 二次复核完成', { button: btn, busyText: '复核中…' });
    });
    root.querySelectorAll('[data-email]').forEach(btn => {
      btn.onclick = () => runAction('pushSignal', { id: btn.dataset.email }, '信号已推送至已启用通道', { button: btn, busyText: '推送中…' });
    });
    root.querySelectorAll('[data-edit-watch]').forEach(btn => {
      btn.onclick = () => openWatchDialog(watchlist.find(w => w.id === btn.dataset.editWatch));
    });
    root.querySelectorAll('[data-del-watch]').forEach(btn => {
      const item = watchlist.find(w => w.id === btn.dataset.delWatch);
      btn.onclick = () => {
        if (confirm('确认移除该自选标的？')) {
          runAction('deleteWatchItem', { id: item.id, decisionRevision: item.decisionRevision }, '已删除自选标的', { button: btn, busyText: '删除中…' });
        }
      };
    });
  };
  const updateTables = (preserveOpen = true) => {
    const openIds = preserveOpen
      ? new Set([...tablesRoot.querySelectorAll('details[data-detail-id][open]')].map(el => el.dataset.detailId))
      : null;
    tablesRoot.innerHTML = renderTablesMarkup(state[searchKey]);
    if (openIds?.size) {
      tablesRoot.querySelectorAll('details[data-detail-id]').forEach(el => {
        if (openIds.has(el.dataset.detailId)) el.open = true;
      });
    }
    bindTableEvents(tablesRoot);
  };
  updateTables(false);

  const searchInput = document.getElementById('watch-search-input');
  if (searchInput) {
    let composing = false;
    searchInput.addEventListener('compositionstart', () => {
      composing = true;
      state.imeComposing = true;
    });
    searchInput.addEventListener('compositionend', () => {
      composing = false;
      state.imeComposing = false;
      state[searchKey] = searchInput.value;
      if (state.deferredRender) {
        state.deferredRender = false;
        render();
      } else {
        updateTables();
      }
    });
    searchInput.addEventListener('blur', () => {
      if (composing || state.imeComposing) {
        composing = false;
        state.imeComposing = false;
        if (state.deferredRender) {
          state.deferredRender = false;
          render();
        }
      }
    });
    searchInput.oninput = event => {
      state[searchKey] = searchInput.value;
      if (composing || event.isComposing) return;
      updateTables();
    };
  }
  document.getElementById('btn-add-watch').onclick = () => openWatchDialog(null, positions);
  const scanAllBtn = document.getElementById('btn-scan-all');
  scanAllBtn.onclick = () => runAction('scanNow', {}, '全量扫盘完成', { button: scanAllBtn, busyText: '扫盘中…' });

  workspace.querySelectorAll('[data-watch-filter]').forEach(btn => {
    btn.onclick = () => { state[filterKey] = btn.dataset.watchFilter; render(); };
  });
  const sortSel = document.getElementById('watch-sort-select');
  if (sortSel) {
    sortSel.onchange = () => { state[sortKey] = sortSel.value; render(); };
  }
}
