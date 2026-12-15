import { esc, fmtPct, fmtPrice, fmtSignedYuan, kindLabel, pctClass } from '../format.js';
import {
  bindStrategyMigrationActions, canOpenInitialPosition, currentWatchSignal, hasWatchIssue, infoTip, referenceQuoteForDisplay,
  renderChandelierRisk, renderDimBars, renderPositionBadge, renderStrategyMigrationNotice, resolvePauseQuickAction, runPauseQuickAction,
  summarizePortfolio, watchSignalPauseReason
} from './shared.js';

/** 渲染自选列表、账户持仓汇总及持仓操作。 */
export function renderWatchlist({ workspace, state, render, openWatchDialog, openPositionDialog, openBacktest, runAction, strategyLabel, promptMarketVerification }) {
  const { watchlist, latestSignals, settings, enabledChannels, scanner, strategies } = state.data;
  const options = { scanner, offline: state.offline };
  const hasPush = enabledChannels.length > 0;
  const pauseReason = item => watchSignalPauseReason(item, latestSignals[item.secid], { scanner, offline: state.offline });
  const liveSignal = item => pauseReason(item) ? null : currentWatchSignal(item, latestSignals[item.secid]);
  // Q5 安全底线：买入/卖出弹窗的自动预填价只使用已核验实时信号，暂停态一律为 null
  const positionQuote = item => scanner.marketDataError ? null : liveSignal(item);
  const displayQuote = item => referenceQuoteForDisplay(item, latestSignals[item.secid], { scanner, offline: state.offline });

  const portfolio = summarizePortfolio(watchlist, displayQuote);
  const filter = state.watchFilter || 'all';
  const sort = state.watchSort || 'default';

  const enriched = watchlist.map(item => {
    const paused = pauseReason(item);
    const sig = liveSignal(item);
    const quote = displayQuote(item);
    const weightInfo = portfolio.weightsById.get(item.id) || null;
    const profitPct = item.valuationBasisPending ? null : item.positionStatus === 'holding' && item.costPrice > 0 && quote?.price > 0
      ? +(((quote.price - item.costPrice) / item.costPrice) * 100).toFixed(2)
      : (sig?.levels?.profitPct ?? null);
    const quickAction = resolvePauseQuickAction(item, paused, options);
    const hasIssue = hasWatchIssue(item, latestSignals[item.secid], options);
    return { item, paused, sig, quote, weightInfo, profitPct, quickAction, hasIssue };
  });

  const filtered = enriched.filter(row => {
    if (filter === 'holding') return row.item.positionStatus === 'holding';
    if (filter === 'sold_watch') return row.item.positionStatus === 'sold_watch';
    if (filter === 'issue') return row.hasIssue;
    return true;
  });

  const visible = sort === 'default' ? filtered : filtered.slice().sort((a, b) => {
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

  const issueCount = enriched.filter(r => r.hasIssue).length;
  const holdingCount = enriched.filter(r => r.item.positionStatus === 'holding').length;
  const soldCount = enriched.filter(r => r.item.positionStatus === 'sold_watch').length;

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>自选标的与持仓账本</h1>
        <p>支持直接在列表切换专属实盘策略；标记「已买入」自动开启追踪止盈 ${infoTip('trailingStop', '移动追踪止盈')}，标记「已卖出」自动激活双路径接回雷达 ${infoTip('reentry', '卖后回接雷达')}</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-add-watch">+ 添加标的</button>
        <button class="secondary" id="btn-scan-all">立即全部扫描</button>
      </div>
    </div>

    ${portfolio.holdingCount > 0 ? `
      <dl class="stats">
        <div class="stat">
          <dt>${portfolio.valuedCount < portfolio.holdingCount ? '已估值市值' : '持仓总市值'}</dt>
          <dd>${portfolio.valuedCount ? `¥${portfolio.totalMarketValue.toLocaleString()}` : '--'}</dd>
          <small>已估值 ${portfolio.valuedCount}/${portfolio.holdingCount} 只${portfolio.pendingBasisCount ? ` · ${portfolio.pendingBasisCount} 只持仓估值待核验` : ''}${portfolio.hasUnverifiedPrice ? ' · 含待定稿参考价' : ''}</small>
        </div>
        <div class="stat">
          <dt>今日预估盈亏</dt>
          <dd class="${pctClass(portfolio.todayPnlYuan)}">${fmtSignedYuan(portfolio.todayPnlYuan)}</dd>
          <small>${portfolio.todayPnlYuan == null ? '等待全部持仓的价格与前收' : portfolio.hasUnverifiedPrice ? '含待定稿参考价' : '按已核验行情计算'}</small>
        </div>
        <div class="stat">
          <dt>累计持仓浮盈亏</dt>
          <dd class="${pctClass(portfolio.totalPnlYuan)}">${fmtSignedYuan(portfolio.totalPnlYuan)}</dd>
          <small>${portfolio.totalPnlPct != null ? `累计 ${fmtPct(portfolio.totalPnlPct)}` : (portfolio.hasMissingCost ? '部分持仓未填成本或股数' : '等待最新报价')}</small>
        </div>
        <div class="stat">
          <dt>最大单票占比</dt>
          <dd class="${portfolio.maxWeightPct >= 40 ? 'weight-warn' : ''}">${portfolio.maxWeightPct > 0 ? `${portfolio.maxWeightPct}%` : '--'}</dd>
          <small>${portfolio.maxWeightName ? `${esc(portfolio.maxWeightName)}${portfolio.maxWeightPct >= 40 ? ' · 集中度偏高' : ''}` : '暂无法计算占比'}</small>
        </div>
      </dl>` : ''}

    <div class="filter-bar">
      <div class="seg-group" role="group" aria-label="自选筛选">
        ${[
          ['all', `全部 (${watchlist.length})`],
          ['holding', `持仓中 (${holdingCount})`],
          ['sold_watch', `待接回 (${soldCount})`],
          ['issue', `异常/待处理 (${issueCount})`]
        ].map(([k, label]) => `<button type="button" class="seg-btn ${filter === k ? 'active' : ''}" data-watch-filter="${k}">${label}</button>`).join('')}
      </div>
      <div class="actions">
        <label class="hint">排序：
          <select id="watch-sort-select" class="inline-select" aria-label="自选排序">
            <option value="default" ${sort === 'default' ? 'selected' : ''}>默认顺序</option>
            <option value="pctChange" ${sort === 'pctChange' ? 'selected' : ''}>按今日涨跌幅</option>
            <option value="profitPct" ${sort === 'profitPct' ? 'selected' : ''}>按持仓浮盈率</option>
            <option value="marketValue" ${sort === 'marketValue' ? 'selected' : ''}>按持仓市值</option>
          </select>
        </label>
      </div>
    </div>

    <section class="section">
      <div class="table-scroll">
        <table>
          <thead><tr><th>标的 / 专属策略</th><th>仓位账本与最高价 ${infoTip('trailingStop', '移动追踪止盈')}</th><th>实时价格</th><th>评分与建议</th><th>自定义价位</th><th>多维详情 ${infoTip('fiveDim', '五维综合评分')}</th><th>操作</th></tr></thead>
          <tbody>
            ${visible.length ? visible.map(({ item, paused, sig, quote, weightInfo, profitPct, quickAction }) => {
              const currentPosition = sig?.levels;
              const peak = item.peakNeedsReview ? null : currentPosition?.peakPrice ?? item.peakPrice;
              const trailingStop = item.peakNeedsReview ? null : currentPosition?.trailingStopPrice;
              const buyLabel = item.positionStatus === 'holding' ? '更新持仓'
                : canOpenInitialPosition(item) ? '建仓' : '标记买入';
              const curStrat = item.preferredStrategy || 'auto';
              return `
                <tr>
                  <td>
                    <strong>${esc(item.name)}</strong>
                    <span class="muted">${esc(item.market)}.${esc(item.code)} · ${esc(kindLabel(item.kind))}</span>
                    <div class="chip-row">
                      <span class="badge ${item.enabled ? 'ok' : ''}">${item.enabled ? '监控中' : '已停用'}</span>
                      <select class="inline-select" data-quick-strategy="${esc(item.id)}" aria-label="${esc(item.name)}专属实盘策略" title="切换该标的专属实盘策略">
                        ${strategies.target.map(id => `<option value="${esc(id)}" ${curStrat === id ? 'selected' : ''}>策略：${esc(strategyLabel(id))}</option>`).join('')}
                      </select>
                    </div>
                    ${renderStrategyMigrationNotice(item, strategyLabel, state.offline)}
                    ${item.note ? `<div class="hint mt-4">${esc(item.note)}</div>` : ''}
                  </td>
                  <td class="num">
                    ${renderPositionBadge(item)}
                    ${item.positionStatus === 'holding' ? `
                      <div class="hint mt-4">${item.valuationBasisPending ? '原账本成本（待确认）' : '成本'}：${fmtPrice(item.costPrice)}${item.holdingShares ? ` · ${item.holdingShares}股` : ''}</div>
                      ${weightInfo ? `<div class="hint ${weightInfo.weightPct >= 40 ? 'weight-warn' : ''}">市值 ¥${weightInfo.marketValue.toLocaleString()}${weightInfo.weightPct != null ? ` · 占 ${weightInfo.weightPct}%` : ''}</div>` : ''}
                      <div class="hint">最高价：${fmtPrice(peak)}</div>
                      ${item.preferredStrategy === 'atr_vol_trend' ? renderChandelierRisk(item, sig, options) : trailingStop ? `<div class="hint down"><strong>移动止盈线：${fmtPrice(trailingStop)}</strong></div>`
                        : item.peakNeedsReview ? '<div class="hint">历史峰值待复核</div>' : '<div class="hint">浮盈满+8%自动启动追踪止盈</div>'}` : ''}
                    ${item.positionStatus === 'sold_watch' ? `
                      <div class="hint mt-4">上次卖价：${fmtPrice(item.lastSellPrice)}</div>
                      ${currentPosition?.reentryHint ? `<div class="pos-banner ${currentPosition.reentryHint.type === 'waiting' ? '' : 'buy'}"><strong>${esc(currentPosition.reentryHint.label)}</strong><br>${esc(currentPosition.reentryHint.reason)}</div>` : ''}` : ''}
                  </td>
                  <td class="num ${quote ? (quote.unverified ? 'price-ref' : pctClass(quote.pctChange)) : ''}">
                    ${quote ? `<strong>${fmtPrice(quote.price)}</strong><br>${fmtPct(quote.pctChange)}${quote.unverified ? '<br><span class="price-ref-tag">参考价·待定稿</span>' : ''}` : '--'}
                    ${profitPct != null ? `<br><small class="${quote?.unverified ? 'price-ref' : pctClass(profitPct)}">浮盈 ${fmtPct(profitPct)}</small>` : ''}
                  </td>
                  <td>
                    ${sig ? `<span class="badge ${sig.action}">${esc(sig.actionLabel)}</span>${sig.dimensions.length ? `<div class="hint mt-4">评分 ${sig.score}/100 · 置信 ${sig.confidence}%</div>` : ''}`
                      : paused ? `<span class="badge warn">行情判断已暂停</span><div class="hint mt-4">${esc(paused)}</div>` : '<span class="muted">待扫描</span>'}
                    ${quickAction ? `<div class="quick-fix-row"><button type="button" class="mini-btn" data-quick-fix="${esc(quickAction.type)}" data-fix-watch="${esc(item.id)}">${esc(quickAction.label)}</button></div>` : ''}
                    ${currentPosition?.positionAdvice ? `<div class="pos-banner sell">${esc(currentPosition.positionAdvice)}</div>` : ''}
                  </td>
                  <td class="num">
                    <div class="hint">买目标：${fmtPrice(item.targetBuyPrice)}</div>
                    <div class="hint">卖目标：${fmtPrice(item.targetSellPrice)}</div>
                    <div class="hint">止损线：${fmtPrice(item.stopLossPrice)}</div>
                  </td>
                  <td class="dim-cell">
                    ${sig?.dimensions.length ? `
                      <details data-detail-id="watch-${esc(item.id)}">
                        <summary>展开五维得分与理由</summary>
                        <div class="dim-list mt-8">${renderDimBars(sig.dimensions)}</div>
                        <ul class="reason-list">${sig.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
                        ${sig.risks?.length ? `<ul class="risk-list">${sig.risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
                        ${sig.llmReview ? `<div class="llm-card"><strong>AI复核（${esc(sig.llmReview.verdict)}）：</strong>${esc(sig.llmReview.summary)}<div class="hint">${esc(sig.llmReview.caution)}</div></div>` : ''}
                    </details>` : sig ? '<span class="muted">个股保护线触发</span>' : '<span class="muted">暂无快照</span>'}
                  </td>
                  <td>
                    <div class="actions">
                      <button class="small" data-scan-one="${esc(item.id)}" ${item.enabled ? '' : 'disabled'}>扫盘</button>
                      <button class="small" data-bt-one="${esc(item.id)}">回测</button>
                      <button class="small" data-mark-buy="${esc(item.id)}">${buyLabel}</button>
                      <button class="small" data-mark-sell="${esc(item.id)}">标记卖出</button>
                      <details class="action-menu" data-detail-id="more-${esc(item.id)}">
                        <summary class="small">更多 ▾</summary>
                        <div class="action-menu-pop">
                          <button class="small" data-edit-watch="${esc(item.id)}">编辑</button>
                          ${item.positionStatus !== 'flat' ? `<button class="small" data-mark-flat="${esc(item.id)}">清空仓位</button>` : ''}
                          ${sig && settings.llm.enabled ? `<button class="small" data-review="${esc(sig.id)}">AI复核</button>` : ''}
                          ${sig && hasPush ? `<button class="small" data-email="${esc(sig.id)}">立即推送</button>` : ''}
                          <button class="small danger" data-del-watch="${esc(item.id)}">删除</button>
                        </div>
                      </details>
                    </div>
                  </td>
                </tr>`;
            }).join('') : `<tr><td colspan="7" class="empty">${watchlist.length ? '当前筛选条件下暂无标的。' : '还没有自选标的，点击右上角「+ 添加标的」。'}</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>
  `;

  bindStrategyMigrationActions(workspace, watchlist, { openBacktest, runAction });
  document.getElementById('btn-add-watch').onclick = () => openWatchDialog();
  const scanAllBtn = document.getElementById('btn-scan-all');
  scanAllBtn.onclick = () => runAction('scanNow', {}, '全量扫盘完成', { button: scanAllBtn, busyText: '扫盘中…' });

  workspace.querySelectorAll('[data-watch-filter]').forEach(btn => {
    btn.onclick = () => { state.watchFilter = btn.dataset.watchFilter; render(); };
  });
  const sortSel = document.getElementById('watch-sort-select');
  if (sortSel) {
    sortSel.onchange = () => { state.watchSort = sortSel.value; render(); };
  }

  workspace.querySelectorAll('[data-quick-fix]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.fixWatch);
      if (!item) return;
      runPauseQuickAction(btn.dataset.quickFix, item, btn, { openPositionDialog, openBacktest, promptMarketVerification, runAction });
    };
  });

  workspace.querySelectorAll('[data-quick-strategy]').forEach(sel => {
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

  workspace.querySelectorAll('[data-scan-one]').forEach(btn => {
    btn.onclick = () => runAction('scanTarget', { id: btn.dataset.scanOne }, '单标扫盘完成', { button: btn, busyText: '扫盘中…' });
  });
  workspace.querySelectorAll('[data-bt-one]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.btOne);
      if (item) openBacktest(item);
    };
  });
  workspace.querySelectorAll('[data-mark-buy]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.markBuy);
      if (item) openPositionDialog(item, 'holding', positionQuote(item));
    };
  });
  workspace.querySelectorAll('[data-mark-sell]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.markSell);
      if (item) openPositionDialog(item, 'sold_watch', positionQuote(item));
    };
  });
  workspace.querySelectorAll('[data-mark-flat]').forEach(btn => {
    const item = watchlist.find(w => w.id === btn.dataset.markFlat);
    btn.onclick = () => {
      if (confirm(`确认将 ${item.name} 重置为空仓观察状态？此操作会清空当前持仓股数、成本与保护线状态。`)) {
        runAction('updatePosition', {
          id: item.id, decisionRevision: item.decisionRevision, positionStatus: 'flat'
        }, '已重置为空仓观察状态', { button: btn });
      }
    };
  });
  workspace.querySelectorAll('[data-review]').forEach(btn => {
    btn.onclick = () => runAction('reviewSignal', { id: btn.dataset.review }, 'AI 二次复核完成', { button: btn, busyText: '复核中…' });
  });
  workspace.querySelectorAll('[data-email]').forEach(btn => {
    btn.onclick = () => runAction('pushSignal', { id: btn.dataset.email }, '信号已推送至已启用通道', { button: btn, busyText: '推送中…' });
  });
  workspace.querySelectorAll('[data-edit-watch]').forEach(btn => {
    btn.onclick = () => openWatchDialog(watchlist.find(w => w.id === btn.dataset.editWatch));
  });
  workspace.querySelectorAll('[data-del-watch]').forEach(btn => {
    const item = watchlist.find(w => w.id === btn.dataset.delWatch);
    btn.onclick = () => {
      if (confirm('确认移除该自选标的？')) {
        runAction('deleteWatchItem', { id: item.id, decisionRevision: item.decisionRevision }, '已删除自选标的', { button: btn, busyText: '删除中…' });
      }
    };
  });
}
