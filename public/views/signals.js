import { channelLabel, esc, fmtPct, fmtPrice, fmtTime, pctClass } from '../format.js';
import { infoTip } from './shared.js';

/** 同日首条信号的去重统计，每个期限仅纳入该期限已核验的记录。 */
function attributionPanel(sc, strategyLabel) {
  const { dedupedBuyStats: { d3: buy }, dedupedSellStats: { d3: sell }, feeAssumption: fees } = sc;
  const rate = n => Number.isFinite(n) ? n + '%' : '--';
  return `
    <p>最近归档（上限 1500 条）可交易标的同日去重事件 ${sc.dedupedEventTotal} 次。每个标的、方向和策略取当日最早触发，已排除大盘/指数 ${sc.excludedNonTradableCount} 条、待核验日期 ${sc.unattributedCount} 条。下方原始 500 条汇总与标的榜维持原口径。</p>
    <dl class="stats">
      <div class="stat"><dt>买入信号后 T+3 估算净胜率</dt><dd>${rate(buy.netWinRate)}</dd><small>毛胜率 ${rate(buy.winRate)} · n=${buy.count}</small></div>
      <div class="stat"><dt>买入信号后 T+3 估算净涨跌幅</dt><dd>${fmtPct(buy.netAvgReturn)}</dd><small>毛涨跌幅 ${fmtPct(buy.avgReturn)} · n=${buy.count}</small></div>
      <div class="stat"><dt>卖出后 T+3 避跌命中率</dt><dd>${rate(sell.winRate)}</dd><small>下跌计命中 · n=${sell.count}</small></div>
      <div class="stat"><dt>卖出后 T+3 涨跌幅</dt><dd>${fmtPct(sell.avgReturn)}</dd><small>未扣费 · n=${sell.count}</small></div>
    </dl>
    <p class="hint">买入往返参考费率 · 股票 ${rate(fees.stockRoundTripPct)} / ETF ${rate(fees.etfRoundTripPct)}。${esc(fees.note)}</p>
    <h3>按触发时启用策略分组的信号表现（同日去重 · 仅个股/ETF）</h3>
    <p class="hint">基于信号价至 T+3 收盘价估算，不含次日实际成交价、路径最大回撤与手设止损干预。</p>
    <div class="table-scroll"><table>
      <thead><tr><th>策略</th><th>事件数</th><th>买入有效 n</th><th>T+3 估算净胜率</th><th>T+3 估算净涨跌</th><th>卖出有效 n</th><th>T+3 避跌命中率</th><th>卖出后 T+3 涨跌</th></tr></thead>
      <tbody>${sc.byStrategy.map(r => `<tr>
        <td>${r.strategyId === 'unknown' ? '未记录策略' : '触发时 · ' + esc(strategyLabel(r.strategyId))}</td>
        <td>${r.eventCount}</td><td>${r.buyD3Count}</td>
        <td>${rate(r.buyD3NetWinRate)}<div class="hint">毛 ${rate(r.buyD3WinRate)}</div></td>
        <td>${fmtPct(r.buyD3NetAvgReturn)}<div class="hint">毛 ${fmtPct(r.buyD3AvgReturn)}</div></td>
        <td>${r.sellD3Count}</td><td>${rate(r.sellD3WinRate)}</td><td>${fmtPct(r.sellD3AvgReturn)}</td>
      </tr>`).join('') || '<tr><td colspan="8">暂无可归属事件</td></tr>'}</tbody>
    </table></div>
    <h3>原始记录汇总</h3>`;
}

/** 渲染信号记录、历史胜率和定时简报。 */
export function renderSignals({ workspace, state, render, openPlanDialog, runAction, strategyLabel }) {
  const { recentSignals, plans, emailLogs, scorecard, settings, enabledChannels } = state.data;
  const hasPush = enabledChannels.length > 0;
  const filtered = recentSignals.filter(s => {
    if (state.signalFilter === 'trades') return ['buy', 'strong_buy', 'sell', 'strong_sell'].includes(s.action);
    if (state.signalFilter === 'buy') return s.action === 'buy' || s.action === 'strong_buy';
    if (state.signalFilter === 'sell') return s.action === 'sell' || s.action === 'strong_sell';
    if (state.signalFilter === 'hold') return s.action === 'hold';
    return true;
  });

  const run = state.data.scorecardRun;
  const runStatus = { empty: '无待验样本', partial: '部分失败', success: '成功', failed: '失败' };
  const sc = scorecard || { evaluatedTotal: 0, buyStats: { total: 0, d1: {}, d3: {}, d5: {} }, sellStats: { total: 0, d1: {}, d3: {}, d5: {} }, perTarget: [] };
  const attribution = state.data.capabilities?.scorecardAttribution && sc.dedupedBuyStats &&
    sc.dedupedSellStats && sc.feeAssumption && Array.isArray(sc.byStrategy);
  const fmtSc = (st, label) => st?.count ? `${label} 胜率 ${st.winRate}% (均 ${fmtPct(st.avgReturn)}, n=${st.count})` : `${label} 暂无满期样本`;

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>买卖信号、胜率复盘与推送日志</h1>
        <p>自动对照历史真实日K回填 T+1/T+3/T+5 信号表现，管理定时汇总简报与全通道推送记录</p>
      </div>
      <div class="filters">
        <button class="small primary" id="btn-eval-scorecard">刷新胜率验准</button>
        ${[['trades', '仅买卖'], ['all', '全部'], ['buy', '买入建议'], ['sell', '卖出建议'], ['hold', '观望']].map(([k, label]) =>
          `<button class="small ${state.signalFilter === k ? 'primary' : ''}" data-filter="${k}">${label}</button>`
        ).join('')}
      </div>
    </div>

    <section class="section">
      <div class="section-header">
        <div>
          <h2>历史信号胜率复盘（Signal Scorecard）${infoTip('scorecard', 'Signal Scorecard 胜率复盘')}</h2>
          ${state.data.scorecardRun !== undefined ? `<p>本次运行内最近验准 · ${run ? (run.trigger === 'manual' ? '手动' : '计划') + ' · ' + runStatus[run.status] + (run.reason ? '（' + esc(run.reason) + '）' : '') + ' · ' + fmtTime(run.completedAt) : '未运行'}</p>` : ''}
          <p>买入信号看后市上涨为胜，卖出信号看后市下跌/避坑为胜；已验准历史可操作信号 ${sc.evaluatedTotal} 条</p>
        </div>
      </div>
      <div class="section-body">
        ${attribution ? attributionPanel(sc, strategyLabel) : ''}
        <dl class="stats">
          <div class="stat">
            <dt>买入信号 T+3 胜率</dt>
            <dd class="up">${sc.buyStats.d3?.winRate != null ? `${sc.buyStats.d3.winRate}%` : '--'}</dd>
            <small>${fmtSc(sc.buyStats.d1, 'T+1')} · ${fmtSc(sc.buyStats.d5, 'T+5')}</small>
          </div>
          <div class="stat">
            <dt>买入信号 T+3 均收益</dt>
            <dd class="${pctClass(sc.buyStats.d3?.avgReturn)}">${sc.buyStats.d3?.avgReturn != null ? fmtPct(sc.buyStats.d3.avgReturn) : '--'}</dd>
            <small>累计验准买入样本 ${sc.buyStats.total} 条</small>
          </div>
          <div class="stat">
            <dt>卖出信号 T+3 避坑胜率</dt>
            <dd class="down">${sc.sellStats.d3?.winRate != null ? `${sc.sellStats.d3.winRate}%` : '--'}</dd>
            <small>${fmtSc(sc.sellStats.d1, 'T+1')} · ${fmtSc(sc.sellStats.d5, 'T+5')}</small>
          </div>
          <div class="stat">
            <dt>卖出后 T+3 平均涨跌幅</dt>
            <dd class="${pctClass(sc.sellStats.d3?.avgReturn)}">${sc.sellStats.d3?.avgReturn != null ? fmtPct(sc.sellStats.d3.avgReturn) : '--'}</dd>
            <small>累计验准卖出样本 ${sc.sellStats.total} 条</small>
          </div>
        </dl>
        ${sc.perTarget?.length ? `
          ${attribution ? '<h3>原始标的榜 <small class="hint">按最近 500 条原始记录、优先 T+3 缺失取 T+1</small></h3>' : ''}
          <div class="table-scroll">
            <table>
              <thead><tr><th>标的</th><th>已验准信号数</th><th>胜率</th><th>平均正向有效幅度 ${infoTip('avgEdge', '平均正向有效幅度')}</th></tr></thead>
              <tbody>
                ${sc.perTarget.map(t => `
                  <tr>
                    <td><strong>${esc(t.targetName)}</strong></td>
                    <td class="num">${t.count} 条</td>
                    <td class="num"><strong>${t.winRate}%</strong></td>
                    <td class="num ${pctClass(t.avgEdgePct)}">${fmtPct(t.avgEdgePct)}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : '<div class="hint">随着盘中/收盘信号积累满 1~5 个交易日，点击「刷新胜率验准」即可看到各标的真实信号准确度排行。</div>'}
      </div>
    </section>

    <section class="section">
      <div class="section-header"><h2>${state.signalFilter === 'trades' ? '近期 80 条记录中的买卖信号' : '近期信号流水'}</h2><span class="muted">共 ${filtered.length} 条</span></div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>时间</th><th>标的</th><th>价格 / 涨跌</th><th>评分与建议</th><th>事后验准 (T+1/3/5)</th><th>推送状态</th><th>详情与操作</th></tr></thead>
          <tbody>
            ${filtered.length ? filtered.map(s => `
              <tr>
                <td class="num">${fmtTime(s.capturedAt)}</td>
                <td><strong>${esc(s.targetName)}</strong>${s.levels?.activeStrategy
                  ? `<div class="hint">${esc(strategyLabel(s.levels.activeStrategy))}</div>` : ''}</td>
                <td class="num ${pctClass(s.pctChange)}">${fmtPrice(s.price)} (${fmtPct(s.pctChange)})</td>
                <td><span class="badge ${s.action}">${esc(s.actionLabel)}</span> <strong class="num">${s.score}</strong></td>
                <td class="num">
                  ${s.evalRet1d != null || s.evalRet3d != null || s.evalRet5d != null
                    ? `<div class="chip-row">
                        ${s.evalRet1d != null ? `<span class="badge ${s.evalRet1d >= 0 ? 'buy' : 'sell'}">1日 ${fmtPct(s.evalRet1d)}</span>` : ''}
                        ${s.evalRet3d != null ? `<span class="badge ${s.evalRet3d >= 0 ? 'buy' : 'sell'}">3日 ${fmtPct(s.evalRet3d)}</span>` : ''}
                        ${s.evalRet5d != null ? `<span class="badge ${s.evalRet5d >= 0 ? 'buy' : 'sell'}">5日 ${fmtPct(s.evalRet5d)}</span>` : ''}
                      </div>`
                    : '<span class="muted">待满期</span>'}
                </td>
                <td>${s.emailed ? `<span class="badge ok">${esc(s.emailStatus || '已推送')}</span>` : `<span class="muted">${esc(s.emailStatus || '未触发')}</span>`}</td>
                <td>
                  <details data-detail-id="signal-${esc(s.id)}">
                    <summary>查看理由与维度</summary>
                    <ul class="reason-list">${s.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
                    ${s.risks?.length ? `<ul class="risk-list">${s.risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
                    ${s.llmReview ? `<div class="llm-card"><strong>AI复核（${esc(s.llmReview.verdict)}）：</strong>${esc(s.llmReview.summary)}</div>` : ''}
                  </details>
                  <div class="actions mt-6">
                    ${settings.llm.enabled && s.reviewAvailable ? `<button class="small" data-review="${esc(s.id)}">AI复核</button>` : ''}
                    ${hasPush ? `<button class="small" data-email="${esc(s.id)}">立即推送</button>` : ''}
                  </div>
                </td>
              </tr>`).join('') : '<tr><td colspan="7" class="empty">暂无符合筛选条件的信号记录</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>

    <div class="two-col">
      <section class="section">
        <div class="section-header">
          <h2>定时汇总简报计划（Cron）</h2>
          <button class="small primary" id="btn-add-plan">+ 新增计划</button>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>名称</th><th>Cron 表达式</th><th>下次触发</th><th>操作</th></tr></thead>
            <tbody>
              ${plans.map(p => `
                <tr>
                  <td><strong>${esc(p.label)}</strong><div class="hint">${esc(p.lastMessage || '未执行过')}</div></td>
                  <td class="num"><code>${esc(p.cronExpression)}</code> <span class="badge ${p.enabled ? 'ok' : ''}">${p.enabled ? '启用' : '暂停'}</span></td>
                  <td class="num">${p.nextAt ? fmtTime(p.nextAt) : '--'}</td>
                  <td>
                    <div class="actions">
                      <button class="small" data-run-plan="${esc(p.id)}">立即运行</button>
                      <button class="small" data-edit-plan="${esc(p.id)}">编辑</button>
                      <button class="small danger" data-del-plan="${esc(p.id)}">删除</button>
                    </div>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </section>

      <section class="section">
        <div class="section-header"><h2>全通道推送审计日志</h2><span class="muted">最近 50 条</span></div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>时间</th><th>通道</th><th>主题</th><th>状态</th></tr></thead>
            <tbody>
              ${emailLogs.length ? emailLogs.map(log => `
                <tr>
                  <td class="num">${fmtTime(log.sentAt)}</td>
                  <td><span class="badge busy">${esc(channelLabel(log.channel || 'smtp'))}</span></td>
                  <td><strong>${esc(log.subject)}</strong><div class="hint">${esc(log.recipient)}${log.error ? ` · ${esc(log.error)}` : ''}</div></td>
                  <td><span class="badge ${log.status === 'sent' ? 'ok' : 'error'}">${log.status === 'sent' ? '成功' : '失败'}</span></td>
                </tr>`).join('') : '<tr><td colspan="4" class="empty">尚未发送过推送或邮件</td></tr>'}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  const evalBtn = document.getElementById('btn-eval-scorecard');
  evalBtn.onclick = () => runAction('evaluateScorecard', {}, result => {
    if (!result.pendingCount) return '暂无可复盘的历史信号';
    const updated = `复盘已更新 ${result.updatedCount} 条信号`;
    if (!result.errors.length) return updated;
    const [first] = result.errors;
    return `${updated}，${result.errors.length} 项未完成：${first.target} ${first.error}`;
  }, { button: evalBtn, busyText: '验准中…' });
  workspace.querySelectorAll('[data-filter]').forEach(btn => {
    btn.onclick = () => { state.signalFilter = btn.dataset.filter; render(); };
  });
  workspace.querySelectorAll('[data-review]').forEach(btn => {
    btn.onclick = () => runAction('reviewSignal', { id: btn.dataset.review }, 'AI 二次复核完成', { button: btn, busyText: '复核中…' });
  });
  workspace.querySelectorAll('[data-email]').forEach(btn => {
    btn.onclick = () => runAction('pushSignal', { id: btn.dataset.email }, '信号已推送', { button: btn, busyText: '推送中…' });
  });
  document.getElementById('btn-add-plan').onclick = () => openPlanDialog();
  workspace.querySelectorAll('[data-run-plan]').forEach(btn => {
    btn.onclick = () => runAction('runPlan', { id: btn.dataset.runPlan }, plan => ({
      text: plan?.lastMessage || '定时计划已删除',
      isError: ['failed', 'partial'].includes(plan?.lastStatus)
    }), { button: btn, busyText: '执行中…' });
  });
  workspace.querySelectorAll('[data-edit-plan]').forEach(btn => {
    btn.onclick = () => openPlanDialog(plans.find(p => p.id === btn.dataset.editPlan));
  });
  workspace.querySelectorAll('[data-del-plan]').forEach(btn => {
    btn.onclick = () => {
      if (confirm('确认删除该定时简报计划？')) runAction('deletePlan', { id: btn.dataset.delPlan }, '已删除计划', { button: btn, busyText: '删除中…' });
    };
  });
}
