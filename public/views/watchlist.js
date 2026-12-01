import { esc, fmtPct, fmtPrice, kindLabel, pctClass } from '../format.js';
import { canOpenInitialPosition, currentWatchSignal, OFFLINE_QUOTE_REASON, renderDimBars, renderPositionBadge } from './shared.js';

/** 渲染自选列表及持仓操作。 */
export function renderWatchlist({ workspace, state, openWatchDialog, openPositionDialog, runAction, strategyLabel }) {
  const { watchlist, latestSignals, settings, enabledChannels, scanner } = state.data;
  const hasPush = enabledChannels.length > 0;
  const pauseReason = item => !item.enabled ? '标的已停用'
    : state.offline ? OFFLINE_QUOTE_REASON : scanner.marketDataError || scanner.targetDataErrors?.[item.secid];
  const liveSignal = item => pauseReason(item) ? null : currentWatchSignal(item, latestSignals[item.secid]);
  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>自选标的与持仓账本</h1>
        <p>支持为每个标的单独绑定最优实盘策略；标记「已买入」自动开启真实最高价移动追踪止盈，标记「已卖出」自动激活双路径接回雷达</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-add-watch">+ 添加标的</button>
        <button class="secondary" id="btn-scan-all">立即全部扫描</button>
      </div>
    </div>

    <section class="section">
      <div class="table-scroll">
        <table>
          <thead><tr><th>标的 / 专属策略</th><th>仓位账本与最高价</th><th>实时价格</th><th>评分与建议</th><th>自定义价位</th><th>多维详情</th><th>操作</th></tr></thead>
          <tbody>
            ${watchlist.length ? watchlist.map(item => {
              const paused = pauseReason(item);
              const sig = liveSignal(item);
              const currentPosition = sig?.levels;
              const peak = item.peakNeedsReview ? null : currentPosition?.peakPrice ?? item.peakPrice;
              const trailingStop = item.peakNeedsReview ? null : currentPosition?.trailingStopPrice;
              const buyLabel = item.positionStatus === 'holding' ? '更新持仓'
                : canOpenInitialPosition(item) ? '建仓' : '标记买入';
              return `
                <tr>
                  <td>
                    <strong>${esc(item.name)}</strong>
                    <span class="muted">${esc(item.market)}.${esc(item.code)} · ${esc(kindLabel(item.kind))}</span>
                    <div class="chip-row">
                      <span class="badge ${item.enabled ? 'ok' : ''}">${item.enabled ? '监控中' : '已停用'}</span>
                      <span class="badge busy">策略：${esc(strategyLabel(item.preferredStrategy || 'auto'))}</span>
                    </div>
                    ${item.note ? `<div class="hint mt-4">${esc(item.note)}</div>` : ''}
                  </td>
                  <td class="num">
                    ${renderPositionBadge(item)}
                    ${item.positionStatus === 'holding' ? `
                      <div class="hint mt-4">成本：${fmtPrice(item.costPrice)}${item.holdingShares ? ` · ${item.holdingShares}股` : ''}</div>
                      <div class="hint">最高价：${fmtPrice(peak)}</div>
                      ${trailingStop ? `<div class="hint down"><strong>移动止盈线：${fmtPrice(trailingStop)}</strong></div>`
                        : item.peakNeedsReview ? '<div class="hint">历史峰值待复核</div>' : '<div class="hint">浮盈满+8%自动启动追踪止盈</div>'}` : ''}
                    ${item.positionStatus === 'sold_watch' ? `
                      <div class="hint mt-4">上次卖价：${fmtPrice(item.lastSellPrice)}</div>
                      ${currentPosition?.reentryHint ? `<div class="pos-banner ${currentPosition.reentryHint.type === 'waiting' ? '' : 'buy'}"><strong>${esc(currentPosition.reentryHint.label)}</strong><br>${esc(currentPosition.reentryHint.reason)}</div>` : ''}` : ''}
                  </td>
                  <td class="num ${sig ? pctClass(sig.pctChange) : ''}">
                    ${sig ? `<strong>${fmtPrice(sig.price)}</strong><br>${fmtPct(sig.pctChange)}` : '--'}
                    ${currentPosition?.profitPct != null ? `<br><small class="${pctClass(currentPosition.profitPct)}">浮盈 ${fmtPct(currentPosition.profitPct)}</small>` : ''}
                  </td>
                  <td>
                    ${sig ? `<span class="badge ${sig.action}">${esc(sig.actionLabel)}</span><div class="hint mt-4">评分 ${sig.score}/100 · 置信 ${sig.confidence}%</div>`
                      : paused ? `<span class="badge warn">行情判断已暂停</span><div class="hint mt-4">${esc(paused)}</div>` : '<span class="muted">待扫描</span>'}
                    ${currentPosition?.positionAdvice ? `<div class="pos-banner sell">${esc(currentPosition.positionAdvice)}</div>` : ''}
                  </td>
                  <td class="num">
                    <div class="hint">买目标：${fmtPrice(item.targetBuyPrice)}</div>
                    <div class="hint">卖目标：${fmtPrice(item.targetSellPrice)}</div>
                    <div class="hint">止损线：${fmtPrice(item.stopLossPrice)}</div>
                    <div class="hint">成本价：${fmtPrice(item.costPrice)}</div>
                  </td>
                  <td class="dim-cell">
                    ${sig ? `
                      <details data-detail-id="watch-${esc(item.id)}">
                        <summary>展开五维得分与理由</summary>
                        <div class="dim-list mt-8">${renderDimBars(sig.dimensions)}</div>
                        <ul class="reason-list">${sig.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
                        ${sig.risks?.length ? `<ul class="risk-list">${sig.risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
                        ${sig.llmReview ? `<div class="llm-card"><strong>AI复核（${esc(sig.llmReview.verdict)}）：</strong>${esc(sig.llmReview.summary)}<div class="hint">${esc(sig.llmReview.caution)}</div></div>` : ''}
                      </details>` : '<span class="muted">暂无快照</span>'}
                  </td>
                  <td>
                    <div class="actions">
                      <button class="small" data-scan-one="${esc(item.id)}" ${item.enabled ? '' : 'disabled'}>扫盘</button>
                      <button class="small" data-mark-buy="${esc(item.id)}">${buyLabel}</button>
                      <button class="small" data-mark-sell="${esc(item.id)}">标记卖出</button>
                      ${item.positionStatus !== 'flat' ? `<button class="small" data-mark-flat="${esc(item.id)}">清空仓位</button>` : ''}
                      ${sig && settings.llm.enabled ? `<button class="small" data-review="${esc(sig.id)}">AI复核</button>` : ''}
                      ${sig && hasPush ? `<button class="small" data-email="${esc(sig.id)}">立即推送</button>` : ''}
                      <button class="small" data-edit-watch="${esc(item.id)}">编辑</button>
                      <button class="small danger" data-del-watch="${esc(item.id)}">删除</button>
                    </div>
                  </td>
                </tr>`;
            }).join('') : '<tr><td colspan="7" class="empty">还没有自选标的，点击右上角「+ 添加标的」。</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>
  `;

  document.getElementById('btn-add-watch').onclick = () => openWatchDialog();
  document.getElementById('btn-scan-all').onclick = () => runAction('/api/scan/now', {}, '全量扫盘完成');
  workspace.querySelectorAll('[data-scan-one]').forEach(btn => {
    btn.onclick = () => runAction('/api/scan/target', { id: btn.dataset.scanOne }, '单标扫盘完成');
  });
  workspace.querySelectorAll('[data-mark-buy]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.markBuy);
      if (item) openPositionDialog(item, 'holding', liveSignal(item));
    };
  });
  workspace.querySelectorAll('[data-mark-sell]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.markSell);
      if (item) openPositionDialog(item, 'sold_watch', liveSignal(item));
    };
  });
  workspace.querySelectorAll('[data-mark-flat]').forEach(btn => {
    const item = watchlist.find(w => w.id === btn.dataset.markFlat);
    btn.onclick = () => runAction('/api/watchlist/position', {
      id: item.id, decisionRevision: item.decisionRevision, positionStatus: 'flat'
    }, '已重置为空仓观察状态');
  });
  workspace.querySelectorAll('[data-review]').forEach(btn => {
    btn.onclick = () => runAction('/api/signals/review', { id: btn.dataset.review }, 'AI 二次复核完成');
  });
  workspace.querySelectorAll('[data-email]').forEach(btn => {
    btn.onclick = () => runAction('/api/signals/email', { id: btn.dataset.email }, '信号已推送至已启用通道');
  });
  workspace.querySelectorAll('[data-edit-watch]').forEach(btn => {
    btn.onclick = () => openWatchDialog(watchlist.find(w => w.id === btn.dataset.editWatch));
  });
  workspace.querySelectorAll('[data-del-watch]').forEach(btn => {
    const item = watchlist.find(w => w.id === btn.dataset.delWatch);
    btn.onclick = () => {
      if (confirm('确认移除该自选标的？')) {
        runAction('/api/watchlist/delete', { id: item.id, decisionRevision: item.decisionRevision }, '已删除自选标的');
      }
    };
  });
}
