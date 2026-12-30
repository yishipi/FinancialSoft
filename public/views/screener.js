import { esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass } from '../format.js';
import { renderRadarTable } from './backtest.js';
import { formatIntelError, infoTip, renderAiObservations } from './shared.js';

const tabs = { sectors: '板块与代表股', uptrend: '趋势与主升浪', radar: 'ETF 轮动雷达' };
const stage = { near_ma20: '接近 MA20 · 低乖离', recent_high: '近5日触及60日收盘新高', trend_hold: '多头趋势' };
const weeklyBadge = {
  bull: { text: '周线多头', cls: 'buy' },
  neutral: { text: '周线震荡', cls: 'warn' },
  bear: { text: '周线走弱', cls: 'sell' },
  unknown: { text: '周线样本不足', cls: '' }
};
const valuationSourceNames = { eastmoney: '东财', tencent: '腾讯' };
const channelNames = {
  hithink: '同花顺',
  eastmoney: '东方财富',
  tencent: '腾讯分类',
  tencent_rank: '腾讯排行',
  tencent_quotes: '腾讯逐股报价',
  sina: '新浪样本',
  union: '合并入池'
};
const sortNames = { strength: '综合强度', pctChange: '涨幅', mainNetInflow: '主力净流入', upRatio: '上涨占比' };
const score = x => Number.isFinite(x) ? x.toFixed(1) : '—';
const percent = x => Number.isFinite(x) ? x.toFixed(1) + '%' : '—';
const strategyKey = 'finsoft.screener.strategy';
const options = (obj, selected) => Object.entries(obj).map(([id, title]) =>
  `<option value="${esc(id)}" ${selected === id ? 'selected' : ''}>${esc(title)}</option>`).join('');

function formatChannels(list = []) {
  return [...new Set((list || []).filter(Boolean))].map(id => channelNames[id] || id).join('、');
}

export function formatQuoteDiagnostics(diag) {
  if (!diag || typeof diag !== 'object') return '';
  const parts = [];
  if (Number.isFinite(diag.requested)) parts.push(`请求 ${diag.requested} 只`);
  if (Number.isFinite(diag.attempted)) parts.push(`尝试 ${diag.attempted} 只`);
  if (Number.isFinite(diag.valid)) parts.push(`通过 ${diag.valid} 只`);
  if (diag.invalid > 0) parts.push(`失效/过滤 ${diag.invalid} 只`);
  if (diag.skipped > 0) parts.push(`跳过 ${diag.skipped} 只`);
  if (diag.batches > 0) parts.push(`共 ${diag.batches} 批`);
  if (diag.verification > 0) parts.push(`触发验证 ${diag.verification} 批`);
  if (diag.timeout > 0) parts.push(`超时 ${diag.timeout} 批`);
  if (diag.network > 0) parts.push(`网络失败 ${diag.network} 批`);
  return parts.join(' · ');
}

function formatChannelStatsRows(channelStats) {
  if (!channelStats || typeof channelStats !== 'object') return '';
  const keys = ['hithink', 'eastmoney', 'tencent_rank', 'sina', 'union'].filter(k => channelStats[k]);
  if (!keys.length) return '';
  return `<div class="table-scroll mt-6"><table class="mini-stats-table">
    <thead><tr><th>候选通道</th><th>输入</th><th>去重</th><th>选入</th><th>截断</th></tr></thead>
    <tbody>${keys.map(k => {
      const c = channelStats[k];
      return `<tr><td>${esc(channelNames[k] || k)}</td><td class="num">${c.received ?? 0}</td><td class="num">${c.unique ?? 0}</td><td class="num">${c.selected ?? 0}</td><td class="num">${c.truncated ?? 0}</td></tr>`;
    }).join('')}</tbody></table></div>`;
}

function renderValuationCell(s) {
  const peHtml = !Number.isFinite(s.peDynamic) ? '—'
    : s.peDynamic < 0 ? `<span class="badge warn">亏损</span> ${s.peDynamic.toFixed(2)}`
    : s.peDynamic === 0 ? '<span class="badge">PE 0</span>'
    : s.peDynamic.toFixed(2);
  const pbHtml = !Number.isFinite(s.pb) ? '—'
    : s.pb <= 0 ? `<span class="badge warn">PB≤0</span> ${s.pb.toFixed(2)}`
    : s.pb.toFixed(2);
  const src = valuationSourceNames[s.valuationSource] || '';
  return `<div>PE ${peHtml}</div><div class="hint">PB ${pbHtml}${src ? ` · ${esc(src)}` : ''}</div>`;
}

function stocks(items, trend = false, referenceOnly = false, aiData = null, { midLong = false } = {}) {
  return `<div class="table-scroll"><table><thead><tr><th>股票 / 行业</th><th>现价</th><th>涨跌幅</th><th>成交额</th>
    ${trend
      ? (midLong
        ? `<th>PE(动) / PB ${infoTip('singleSourceVal', '现期单源估值参考')}</th><th>周线与白盒命中条件</th><th>RS20 / 乖离率</th><th>数据状态</th>`
        : '<th>趋势分 / 阶段</th><th>RS20 / 乖离率</th><th>核验 / 布林 2.0</th>')
      : '<th>60日涨幅</th><th>主力净流入</th>'}<th>操作</th>
    </tr></thead><tbody>${items.map(s => {
      const hotHit = s.inHotIndustry === true || s.factorBreakdown?.sector === 100 || (Array.isArray(s.hotIndustryCodes) && s.hotIndustryCodes.length > 0);
      const srcLabel = Array.isArray(s.candidateSources) && s.candidateSources.length ? formatChannels(s.candidateSources) : '';
      const aiNote = trend && !referenceOnly && aiData?.status === 'ok' &&
        (aiData.observations || []).some(o => o.code === s.code)
        ? `<div class="ai-comment-note mt-6" data-ai-comment-code="${esc(s.code)}">${renderAiObservations(aiData, { filterCode: s.code, compact: true })}</div>`
        : '';
      const stageBadge = s.stageTag === 'near_ma20'
        ? `<span class="badge ok">${stage.near_ma20}</span>`
        : (stage[s.stageTag] || '待确认');
      const wk = weeklyBadge[s.weeklyTrend] || null;
      const conds = Array.isArray(s.matchedConditions) ? s.matchedConditions : [];
      return `<tr>
      <td><strong>${esc(s.name)}</strong>${hotHit ? ' <span class="badge buy">强势行业</span>' : ''}
        <div class="hint">${esc(s.code)} · ${esc(s.industry || '未知')}${srcLabel ? ` · ${esc(srcLabel)}` : ''}</div>${aiNote}</td>
      <td class="num">${fmtPrice(s.price)}</td><td class="num ${pctClass(s.pctChange)}">${fmtPct(s.pctChange)}</td><td class="num">${fmtMoney(s.amount)}</td>
      ${trend ? (midLong
        ? `<td class="num">${renderValuationCell(s)}</td>
          <td><div>${wk ? `<span class="badge ${wk.cls}">${esc(wk.text)}</span> ` : ''}${stageBadge}</div>
            ${conds.length ? `<div class="cond-chips">${conds.map(c => `<span class="badge cond-chip">${esc(c)}</span>`).join('')}</div>` : ''}
            <div class="hint">趋势拟合 ${score(s.r2 * 100)}% · 量比 ${score(s.volRatio20)}${Number.isFinite(s.weeklyBarsCount) ? ` · ${s.weeklyBarsCount}周` : ''}</div></td>
          <td class="num">${s.rs20Pct == null ? '<span class="muted">基准待核验</span>' : fmtPct(s.rs20Pct)} / ${percent(s.bias20Pct)}</td>
          <td>${!referenceOnly && s.verified ? '<span class="badge ok">已确认</span>'
            : s.status === 'budget_skipped' ? '<span class="badge warn">超时 · 仅供参考</span>' : '<span class="badge">数据待补充 · 仅供参考</span>'}</td>`
        : `<td><strong>${score(s.uptrendScore)}</strong> · ${stageBadge}
          <progress class="score-progress" value="${Math.max(0, Math.min(100, Math.round(s.uptrendScore || 0)))}" max="100" aria-hidden="true"></progress>
          <div class="hint">均线多头 · 趋势拟合 ${score(s.r2 * 100)}% · 量比 ${score(s.volRatio20)}</div></td>
          <td class="num">${s.rs20Pct == null ? '—' : fmtPct(s.rs20Pct)} / ${percent(s.bias20Pct)}</td>
          <td>${!referenceOnly && s.verified
            ? (s.bollV2Signal ? `<span class="badge buy">双源核验 · ${esc(s.bollV2Signal)}</span>` : '双源核验 · 未共振')
            : s.status === 'budget_skipped' ? '<span class="badge warn">超时 · 仅供参考</span>' : '<span class="badge">缺独立来源 · 仅供参考</span>'}</td>`)
        : `<td class="num">${s.ret60d == null ? '—' : fmtPct(s.ret60d)}</td><td class="num">${s.mainNetInflow == null ? '—' : fmtMoney(s.mainNetInflow)}</td>`}
      <td><div class="actions"><button class="small" data-pick-watch="${esc(s.code)}">加自选</button>
        <button class="small" data-preview="${esc(s.code)}">详情</button>
        ${!midLong ? `<button class="small" data-pick-bt="${esc(s.code)}">回测</button>` : ''}</div></td>
    </tr>`;
    }).join('')}</tbody></table></div>`;
}

const pageNames = { ret60d_page1: '60 日涨幅第 1 页', ret60d_page2: '60 日涨幅第 2 页',
  amount_page1: '成交额榜', pct_page1: '涨幅榜', flow_page1: '主力净流入榜' };
function coverage(data) {
  const missing = data.missingRankLists?.map(id => pageNames[id]).filter(Boolean) ?? [];
  return missing.length ? ' · 东财缺少' + missing.join('、') : '';
}

function boardList(data, activeBoard = null, capabilities = {}) {
  const actual = data.actualSource || data.source;
  const pctOnly = data.rankingMode === 'pct_only';
  const skipped = data.missingChannels?.length ? ` · 已跳过 ${formatChannels(data.missingChannels)}` : '';
  const sortFallback = data.requestedSort && data.effectiveSort && data.requestedSort !== data.effectiveSort
    ? ` · 请求「${sortNames[data.requestedSort] || data.requestedSort}」已改按「${sortNames[data.effectiveSort] || data.effectiveSort}」` : '';
  const allowTencentDrill = Boolean(capabilities?.screenerTencentMembers);
  const canDrill = b => Boolean(b.drilldownSupported) && (b.source !== 'tencent' || allowTencentDrill);
  const tencentHasDrill = actual === 'tencent' && data.items.some(canDrill);

  let summary = `东财 · 涨幅榜与主力净流入榜并集 · 有效板块 ${data.items.length}${coverage(data)}`;
  if (pctOnly) summary = `同花顺板块 · 按涨幅排序（缺广度与主力净流入） · 有效快照 ${data.items.length}/${data.catalogCount}`;
  else if (actual === 'tencent') {
    summary = tencentHasDrill
      ? `腾讯分类 · 合规 PT 板块可查看涨幅样本代表股（缺完整行业广度与主力净流入） · 有效板块 ${data.items.length}`
      : '腾讯分类 · 不支持查看成分股';
  }
  return `<p class="hint">${esc(summary)}${esc(sortFallback)}${esc(skipped)} · 开始采集 ${fmtTime(data.capturedAt)}</p>
    <div class="table-scroll"><table><thead><tr><th>板块</th>${pctOnly ? '<th>涨跌幅</th><th>批次时间</th>'
      : '<th>强度</th><th>涨跌幅</th><th>上涨占比</th><th>主力净流入</th><th>领涨股</th>'}</tr></thead>
    <tbody>${data.items.map(b => {
      const selected = activeBoard && activeBoard.code === b.code && activeBoard.source === b.source;
      const drillable = canDrill(b);
      return `<tr class="${selected ? 'row-selected' : ''}"><td>${drillable ?
        `<button class="small ${selected ? 'primary' : ''}" data-board="${esc(b.code)}" data-board-source="${esc(b.source)}">${esc(b.name)}</button>` : esc(b.name)}</td>
      ${pctOnly ? '' : `<td class="num">${b.strengthScore == null ? '—' : score(b.strengthScore)}</td>`}<td class="num ${pctClass(b.pctChange)}">${fmtPct(b.pctChange)}</td>
      ${pctOnly ? `<td class="num">${fmtTime(b.batchObservedAt)}</td>` :
        `<td class="num">${b.upRatio == null ? '—' : percent(b.upRatio)}</td><td class="num">${b.mainNetInflow == null ? '—' : fmtMoney(b.mainNetInflow)}</td><td>${esc(b.leaderName || '—')}</td>`}</tr>`;
    }).join('')}</tbody></table></div>`;
}

/** 成分目录仅供查看。只有通过实时报价核验的股票才显示排名与操作。 */
function representatives(data, name, { midLong = false } = {}) {
  const { pioneerLeader: p, coreLeader: c } = data;
  const actual = data.actualSource || data.source;
  const leaders = p?.leaderRole === 'dual' ? [['双料代表', p]] : [['涨幅先锋', p], ['成交核心', c]];
  const title = `<h2>${esc(name)} · 代表股</h2>`;
  const diagText = formatQuoteDiagnostics(data.quoteDiagnostics);
  let description = `按当日快照及 60 日涨幅识别，样本取涨幅前 60、成交额和净流入各前 20 的并集。${coverage(data)}`;
  let directory = '';
  if (actual === 'tencent') {
    const sampleLabel = data.sampleLabel || '涨幅榜样本中的代表股';
    description = `${sampleLabel} · 仅取腾讯涨幅榜前 60 样本中通过逐股实时验价的沪深 A 股（不代表全行业上涨比例，缺主力净流入）`;
    if (diagText) description += ` · 验价统计：${diagText}`;
    if (!data.items?.length) {
      return title + `<p class="hint">${esc(description)}</p><p class="badge warn">实时报价暂不可用或当前样本无合格成分股，暂不可排名</p>`;
    }
    return title + `<p class="hint">${esc(description)}</p>
      <div class="filter-bar">${leaders.map(([label, s]) => `<span>${label}　<strong>${s ? esc(s.name) + ' ' + fmtPct(s.pctChange) : '暂无'}</strong></span>`).join('')}</div>
      ${stocks(data.items, false, false, null, { midLong })}`;
  }
  if (actual === 'hithink') {
    const { constituentTotal, shszCount, tradableCount, validQuoteCount } = data.coverage;
    directory = `<details ${validQuoteCount ? '' : 'open'}><summary>查看同花顺成分目录（${constituentTotal} 只）</summary>
      <div class="table-scroll"><table><thead><tr><th>代码</th><th>目录简称</th></tr></thead>
      <tbody>${data.constituents.map(row => `<tr><td>${esc(row.code)}</td><td>${esc(row.name)}</td></tr>`).join('')}</tbody></table></div></details>`;
    description = `同花顺成分 ${constituentTotal} 只 · 沪深 ${shszCount} 只 · 腾讯有效报价 ${validQuoteCount}/${tradableCount} 只候选`;
    if (data.pausedForScan) description += ' · 实盘扫盘中，已暂停后续批次';
    if (data.partialBudgetExceeded) description += ' · 报价查询超时，覆盖可能不全';
    if (!validQuoteCount) {
      return title + `<p class="hint">${esc(description)}${diagText ? ' · 验价统计：' + esc(diagText) : ''}</p><p class="badge warn">实时报价暂不可用，暂不可排名</p>` + directory;
    }
    description += ` · 基于已核验样本中的代表股 · 估算上涨占比 ${percent(data.estimatedUpRatio)}（不含平盘） · 缺主力净流入和 60 日涨幅`;
    if (diagText && (data.quoteDiagnostics?.verification || data.quoteDiagnostics?.timeout || data.quoteDiagnostics?.network || data.quoteDiagnostics?.skipped)) {
      description += ` · 验价统计：${diagText}`;
    }
  }
  return title + `<p class="hint">${esc(description)}</p>
    <div class="filter-bar">${leaders.map(([label, s]) => `<span>${label}　<strong>${s ? esc(s.name) + ' ' + fmtPct(s.pctChange) : '暂无'}</strong></span>`).join('')}</div>
    ${stocks(data.items, false, false, null, { midLong })}${directory}`;
}

function trendScopeLabel(data) {
  const scopeMap = {
    hithink_eastmoney_union: `同花顺前 8 强势行业 + 东财两榜并集${coverage(data)}`,
    hithink_hot_sectors_tencent: '同花顺前 8 强势行业 + 腾讯全市场排行（成交额/涨幅）',
    hithink_hot_sectors: '同花顺前 8 强势行业成分',
    tencent_rank_fallback: '腾讯全市场排行降级（成交额 + 涨幅榜）',
    eastmoney_dual_rank: `东财候选榜${coverage(data)}`,
    eastmoney_partial: `东财部分榜单${coverage(data)}`
  };
  if (data.candidateScope === 'sina_amount_top100_degraded') {
    const withHt = String(data.actualSource || '').includes('hithink') ? '（含同花顺强势行业）' : '';
    return `新浪成交额样本${withHt} · 名单日期未核实 · 腾讯有效报价 ${data.tencentValidCount}/${data.sinaCount} 只 · 缺少 60 日涨幅榜`;
  }
  return scopeMap[data.candidateScope] || ('东财候选榜' + coverage(data));
}

function renderScreenerAiBanner(data, capabilities, aiStatus, aiEntry) {
  if (!capabilities?.aiScreenerComment) return '';
  if (aiEntry?.loading) {
    return '<div class="ai-card mt-6" data-screener-ai-status><p class="hint">正在基于服务端核验凭证生成前 10 只已核验标的点评…</p></div>';
  }
  if (aiEntry?.error) {
    return `<div class="screener-error mt-6" data-screener-ai-status><p class="badge warn">AI 点评未完成</p><p class="mt-4">${esc(aiEntry.error)}</p></div>`;
  }
  const res = aiEntry?.data;
  if (res?.status === 'no_material') {
    return `<div class="ai-card mt-6" data-screener-ai-status>${renderAiObservations(res)}</div>`;
  }
  if (res?.status === 'ok') {
    const matchedCodes = new Set((data.verifiedItems || []).map(item => item.code));
    const ungrouped = (res.observations || []).filter(o => !o.code || !matchedCodes.has(o.code));
    return `<div class="ai-card mt-6" data-screener-ai-status>
      <p class="hint">已基于服务端核验凭证生成点评 · ${res.cached ? '命中缓存' : '本次生成'} · ${fmtTime(res.generatedAt)} · <span class="badge ai">仅供参考，不构成交易指令</span></p>
      ${ungrouped.length ? renderAiObservations({ ...res, observations: ungrouped }, { compact: true }) : ''}
    </div>`;
  }
  if (!aiStatus?.configured) {
    return '<p class="hint mt-4" data-screener-ai-status>尚未配置 AI 接口（在「系统设置」配置后可点评已双源核验前 10 标的）。</p>';
  }
  if (!aiStatus?.ready) {
    return `<p class="hint mt-4" data-screener-ai-status>${esc(formatIntelError({ code: aiStatus.reason || 'intel_unavailable' }))}</p>`;
  }
  if (!data.resultId && data.verifiedItems?.length) {
    return '<p class="hint mt-4" data-screener-ai-status>当前结果无有效服务端凭证，请重新筛选后发起点评。</p>';
  }
  return '<div data-screener-ai-status></div>';
}

function trendResult(data, capabilities = {}, aiStatus = null, aiEntry = null) {
  const { stats: s, verifiedItems, referenceItems } = data;
  const verifiedCount = data.verifiedCount ?? verifiedItems.length;
  const referenceOnlyCount = data.referenceOnlyCount ?? referenceItems.length;
  const conflictCount = data.conflictCount ?? s.conflictCount ?? 0;
  const scope = trendScopeLabel(data);
  const actualLabel = data.actualSource ? ` · 实际来源 ${formatChannels(String(data.actualSource).split('+'))}` : '';
  const missingChan = data.missingChannels?.length ? ` · 缺失/跳过通道：${formatChannels(data.missingChannels)}` : '';
  const missingInd = data.missingIndustryLists?.length ? ` · 缺行业成分：${data.missingIndustryLists.join('、')}` : '';
  const diagText = formatQuoteDiagnostics(data.quoteDiagnostics);
  const empty = s.missingValuationFields && !s.shortlisted ? '已启用估值筛选，部分股票缺少单源 PE/PB 数据，暂无通过核验的股票。'
    : s.valuationRejected && !s.shortlisted ? '当前估值筛选条件过滤后暂无符合条件的股票，可放宽最高 PE/PB 后重试。'
    : s.missingHardFields ? '部分股票缺少市值或换手率，暂无通过核验的股票。'
    : s.missingCount ? '行情证据不足（缺独立原价来源），暂无通过双源核验的股票。'
    : conflictCount ? '已剔除价格冲突行情，暂无通过核验的股票。' : '本轮没有符合条件的股票。';
  const aiDisabled = Boolean(!data.resultId || !verifiedItems.length || !aiStatus?.configured || !aiStatus?.ready || aiEntry?.loading);
  const aiData = aiEntry?.data?.status === 'ok' && (!aiEntry.data.resultId || aiEntry.data.resultId === data.resultId) ? aiEntry.data : null;
  const valDiag = (s.valuationRejected > 0 || s.missingValuationFields > 0)
    ? `<p class="hint">单源估值筛选：淘汰 ${s.valuationRejected ?? 0} · 缺估值跳过 ${s.missingValuationFields ?? 0}</p>` : '';
  return `<p class="hint">${esc(scope)}${esc(actualLabel)}${data.hotSectorDegraded ? ' · 热门行业目录覆盖不全' : ''}${esc(missingChan)}${esc(missingInd)}</p>
    <div class="hint">双源核验 <strong>${verifiedCount}</strong> · 仅供参考 <strong>${referenceOnlyCount}</strong> · 冲突排除 ${conflictCount} · 缺证 ${s.missingCount} · 超时 ${s.timeoutCount}</div>
    <details class="mt-4"><summary>采集与核验详情${capabilities?.screenerChannelStats && data.channelStats ? '（含分通道采样与验价诊断）' : ''}</summary>
      <p class="hint mt-4">硬条件可核验 ${s.hardChecked} · 不达标 ${s.hardRejected} · 缺市值或换手率 ${s.missingHardFields}</p>
      ${valDiag}
      <p class="hint">实收 ${s.received} · 去重有效 ${s.unique} · 精筛 ${s.shortlisted} · 符合 ${s.qualified} · 双源核验 ${verifiedCount} · 仅供参考 ${referenceOnlyCount} · 冲突 ${conflictCount} · 缺证 ${s.missingCount} · 超时 ${s.timeoutCount}</p>
      ${diagText ? `<p class="hint">腾讯逐股验价：${esc(diagText)}</p>` : ''}
      ${capabilities?.screenerChannelStats ? formatChannelStatsRows(data.channelStats) : ''}
    </details>
    <p class="hint mt-4">${fmtTime(data.capturedAt)} · 相对强度截至 ${esc(data.requiredDate)}${data.benchmarkDegraded ? ' · 上证基准不足，未核验相对强度' : ''}</p>
    ${[...verifiedItems, ...referenceItems].some(item => item.intraday) ? '<p class="badge warn mt-4">盘中参考 · 基于实时价与累计量，尾盘可能变化</p>' : ''}
    ${data.candidateBudgetExceeded ? '<p class="badge warn mt-4">候选阶段超过 6.5 秒预算，部分通道已截断</p>' : ''}
    ${data.partialBudgetExceeded ? '<p class="badge warn mt-4">整轮超过 15 秒预算，结果可能不全</p>' : ''}
    ${verifiedItems.length ? `<div class="section-header compact-head mt-8"><h2>${capabilities?.midLongMode ? '已确认候选' : '已双源核验'}</h2>
      ${capabilities?.aiScreenerComment ? `<div class="actions"><button type="button" class="small ai" id="btn-ai-screener-comment" ${aiDisabled ? 'disabled' : ''} ${aiEntry?.loading ? 'aria-busy="true"' : ''}>${aiEntry?.loading ? 'AI 点评中…' : aiData ? '刷新 AI 点评' : `AI 点评前 ${Math.min(10, verifiedItems.length)} 只`}</button></div>` : ''}
      </div>${renderScreenerAiBanner(data, capabilities, aiStatus, aiEntry)}${stocks(verifiedItems, true, false, aiData, { midLong: Boolean(capabilities?.midLongMode) })}` : data.partialBudgetExceeded ? '' :
      `<p class="empty">${esc(empty)}</p>`}
    ${referenceItems.length ? `<h2 class="mt-8">${capabilities?.midLongMode ? '参考区 · 数据待补充' : '仅供参考 · 未完成双源核验（不计布林共振）'}</h2>` + stocks(referenceItems, true, true, null, { midLong: Boolean(capabilities?.midLongMode) }) : ''}`;
}

const expiryTimers = new WeakMap();

function clearExpiryTimer(root) {
  const timer = expiryTimers.get(root);
  if (timer) {
    clearTimeout(timer);
    expiryTimers.delete(root);
  }
}

/** 重置展示资格时同时清理过期、计时和选股上下文，空容器不再参与轮询。 */
function resetValidity(root) {
  clearExpiryTimer(root);
  delete root.dataset.screenerExpires;
  delete root.dataset.context;
  delete root.dataset.expired;
  delete root.dataset.resultId;
  delete root.dataset.route;
  delete root.dataset.instanceId;
}

/** 幂等应用过期展示状态：仅锁定依赖旧快照的 AI 点评、板块榜与兼容回测入口，保持个股看线与加自选可用。 */
function applyExpiredUi(root) {
  const route = root.dataset.route || '';
  const allowStockFollowup = route === 'uptrend' || route === 'detail';
  root.dataset.expired = '1';
  if (allowStockFollowup) {
    root.querySelectorAll('#btn-ai-screener-comment, [data-pick-bt]').forEach(button => { button.disabled = true; });
  } else {
    root.querySelectorAll('button').forEach(button => { button.disabled = true; });
  }
  if (!root.querySelector('.screener-expired-banner')) {
    const text = allowStockFollowup
      ? '结果已过期，只读展示（榜单指标仅供参考，点标的仍可查看最新日 K / 分时或加自选；AI 点评请重新筛选）。'
      : '结果已过期，只读展示，请重新筛选或刷新榜单。';
    root.insertAdjacentHTML('afterbegin', `<p class="badge warn screener-expired-banner">${text}</p>`);
  }
}

function expire(root) {
  if (root.dataset.expired) return true;
  if (!('screenerExpires' in root.dataset)) return false;
  if (!(Number(root.dataset.screenerExpires) <= Date.now())) return false;
  clearExpiryTimer(root);
  delete root.dataset.screenerExpires;
  delete root.dataset.context;
  delete root.dataset.resultId;
  applyExpiredUi(root);
  return true;
}

// 后台标签页可能暂停计时器，回到页面时立即撤下过期结果。
function checkExpiry() {
  document.querySelectorAll('[data-screener-expires]').forEach(expire);
}
globalThis.addEventListener?.('pageshow', checkExpiry);
globalThis.document?.addEventListener('visibilitychange', checkExpiry);

function parseOptionalNum(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function draftVal(value, fallback) {
  return value !== undefined && value !== null && String(value).trim() !== '' ? value : fallback;
}

function uptrendSummaryText(d) {
  const parts = [
    `市值≥${draftVal(d.minMarketCapYi, 50)}亿`,
    `成交额≥${draftVal(d.minAmountYi, 3)}亿`,
    `乖离≤${draftVal(d.maxBias20Pct, 15)}%`,
    `${draftVal(d.limit, 20)}条`
  ];
  if (d.excludeLossMaking) parts.push('排除亏损股(PE>0)');
  const pe = parseOptionalNum(d.maxPe);
  if (pe != null) parts.push(`0<PE≤${pe}`);
  const pb = parseOptionalNum(d.maxPb);
  if (pb != null) parts.push(`0<PB≤${pb}`);
  return `（${parts.join(' · ')}）`;
}

/** 数据只在本次视图内展示。交互产生的请求按序号交付，切页和断线后丢弃旧响应。 */
export function renderScreener({ workspace, state, api, runAction, refresh, navigate, openBacktest, strategyLabel, render, openDetail }, active) {
  const cache = state.screenerCache ??= new Map();
  const aiComments = state.screenerAiComments ??= new Map();
  let aiCommentAbort = null;
  const tab = state.screenerTab ??= 'sectors';
  const target = state.data.strategies.target;
  let strategy = 'auto';
  try {
    const value = localStorage.getItem(strategyKey);
    if (target.includes(value)) strategy = value;
  } catch { /* 禁用本地存储时仍可使用默认策略。 */ }
  const draft = state.screenerDraft ??= {};
  const fields = [['minMarketCapYi', '最低市值（亿）', 50, 0, 5000], ['minAmountYi', '最低成交额（亿）', 3, 0.5, 500],
    ['maxBias20Pct', '最大乖离率（%）', 15, 3, 35], ['limit', '显示条数', 20, 5, 40]];
  const midLong = Boolean(state.data.capabilities?.midLongMode);
  workspace.innerHTML = `<div class="page-heading"><div><h1>${midLong ? '行业与选股' : '选股中心'}</h1><p>${tab === 'radar' ? '沿用主行情快照缓存' : '只读筛选漏斗 · 加自选后纳入持仓/公告监控，不直接触发交易推送'}</p></div>
    <label>一键加自选默认策略 <select id="pick-strategy" class="inline-select">
    ${options(Object.fromEntries(target.map(k => [k, strategyLabel(k)])), strategy)}</select></label></div>
    <div class="filter-bar"><div class="seg-group">${Object.entries(tabs).map(([key, text]) =>
      `<button class="seg-btn ${key === tab ? 'active' : ''}" data-screen-tab="${key}">${text}</button>`).join('')}</div></div>
    ${tab === 'radar' ? `${renderRadarTable(state.data.radar, { midLong })}${!midLong ? '<div class="actions mt-8"><button type="button" class="small" id="btn-radar-go-backtest">去策略回测查看 18 ETF 轮动历史回测 →</button></div>' : ''}` : `<section class="section section-body screener">
      <form id="screen-form">${tab === 'sectors' ? `<div class="actions">
        <label>来源 <select name="source" class="inline-select">${options({ auto: '自动（优先同花顺）', hithink: '同花顺', eastmoney: '东方财富', tencent: '腾讯分类' }, draft.source)}</select></label>
        <label>板块 <select name="type" class="inline-select">${options({ industry: '行业', concept: '概念' }, draft.type)}</select></label>
        <label>排序 <select name="sort" class="inline-select">${options({ strength: '综合强度', pctChange: '涨幅', mainNetInflow: '主力净流入', upRatio: '上涨占比' }, draft.sort)}</select></label>
        <button class="primary">刷新板块</button></div>` :
        `<h2>趋势与主升浪筛选（沪深 A 股榜单粗筛 + 日 K 精筛）</h2>
        <div class="actions mt-8">
          <button class="primary">开始筛选</button>
          ${!midLong ? `<label class="check"><input type="checkbox" name="onlyBollV2" ${draft.onlyBollV2 ? 'checked' : ''}>仅看布林 2.0 共振</label>` : ''}
        </div>
        <details class="mt-8"><summary>筛选条件 <span class="hint" data-uptrend-summary>${esc(uptrendSummaryText(draft))}</span></summary><div class="screen-fields">${fields.map(([key, title, value, min, max]) =>
          `<label>${title}<input type="number" name="${key}" min="${min}" max="${max}" step="${key === 'limit' ? 1 : 'any'}" value="${esc(draft[key] ?? value)}" required></label>`).join('')}
          <label>最高 PE（0&lt;PE≤上限，留空不限）<input type="number" name="maxPe" min="5" max="500" step="any" value="${esc(draft.maxPe ?? '')}" placeholder="不限"></label>
          <label>最高 PB（0&lt;PB≤上限，留空不限）<input type="number" name="maxPb" min="0.5" max="50" step="any" value="${esc(draft.maxPb ?? '')}" placeholder="不限"></label>
          </div>
          <div class="screen-val-row">
            <label class="check"><input type="checkbox" name="excludeLossMaking" ${draft.excludeLossMaking ? 'checked' : ''}>排除亏损股（要求单源 PE &gt; 0）</label>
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
    if (tab !== btn.dataset.screenTab) {
      workspace.querySelectorAll('#screen-results, #screen-detail').forEach(clearExpiryTimer);
      state.screenerTab = btn.dataset.screenTab;
      render();
    }
  };
  function syncWatchButtons(root) {
    if (!root) return;
    const watchCodes = new Set((state.data.watchlist || []).map(item => item.code));
    for (const button of root.querySelectorAll('[data-pick-watch], [data-radar-watch]')) {
      if (button.dataset.busy === '1') continue;
      const code = button.dataset.pickWatch || button.dataset.radarWatch;
      if (code && watchCodes.has(code)) {
        button.disabled = true;
        button.textContent = '已添加';
      } else {
        button.disabled = false;
        button.textContent = '加自选';
      }
    }
  }
  function bindActions(root, data = {}) {
    for (const btn of root.querySelectorAll('[data-preview]')) btn.onclick = () => {
      if (!active()) return;
      const isExpired = expire(root);
      const stock = [...(data.items || []), ...(data.verifiedItems || []), ...(data.referenceItems || [])].find(s => s.code === btn.dataset.preview);
      if (!stock) return;
      const existing = state.data.watchlist.find(item => item.code === stock.code);
      if (existing) openDetail(existing, data, isExpired);
      else openDetail(stock, isExpired ? { ...data, snapshotExpired: true } : data, isExpired);
    };
    for (const button of root.querySelectorAll('[data-pick-watch], [data-radar-watch]')) {
      const code = button.dataset.pickWatch || button.dataset.radarWatch;
      button.onclick = () => {
        if (!active() || button.disabled || button.dataset.busy === '1') return;
        expire(root);
        button.dataset.busy = '1';
        return runAction('saveWatchItem', { code, preferredStrategy: select.value, createOnly: true },
          '已加入自选股', { button, busyText: '添加中…', refreshAfter: false }).then(ok => {
            if (ok && active()) void refresh(true, true);
            if (ok && button.isConnected) { button.disabled = true; button.textContent = '已添加'; }
          }).finally(() => {
            if (button.isConnected) delete button.dataset.busy;
          });
      };
    }
    syncWatchButtons(root);
    for (const button of root.querySelectorAll('[data-pick-bt], [data-radar-bt]')) button.onclick = () =>
      active() && !expire(root) && openBacktest({ code: button.dataset.pickBt || button.dataset.radarBt });
  }
  if (tab === 'radar') {
    bindActions(workspace);
    const button = workspace.querySelector('#btn-scan-radar');
    button.onclick = () => runAction('scanRadar', {}, '轮动雷达已更新', { button });
    const goBt = workspace.querySelector('#btn-radar-go-backtest');
    if (goBt) goBt.onclick = () => navigate?.('rotation');
    return;
  }
  const form = workspace.querySelector('#screen-form');
  const results = workspace.querySelector('#screen-results');
  const detail = workspace.querySelector('#screen-detail');
  let sequence = 0;
  let debounce;
  state.checkScreenerContext = health => {
    if (!active()) {
      clearExpiryTimer(results);
      clearExpiryTimer(detail);
      return;
    }
    for (const root of [results, detail]) {
      if (root.dataset.context && root.dataset.context !== health?.screenerContextVersion) root.dataset.screenerExpires = '0';
      if (expire(root) && root === results) aiCommentAbort?.abort();
      syncWatchButtons(root);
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
      const instanceId = String(serial);
      root.dataset.route = route;
      root.dataset.instanceId = instanceId;
      root.dataset.context = data.screenerContextVersion || '';
      root.dataset.screenerExpires = String(Number.isFinite(expires) ? expires : 0);
      if (route === 'uptrend') root.dataset.resultId = data.resultId || '';
      if (root === results && tab === 'sectors') updateSort(data.rankingMode === 'pct_only');
      const criteria = route === 'uptrend'
        ? [
          `市值 ≥ ${params.minMarketCapYi} 亿`,
          `成交额 ≥ ${params.minAmountYi} 亿`,
          `乖离 ≤ ${params.maxBias20Pct}%`,
          `${params.limit} 条`,
          params.onlyBollV2 ? '仅共振' : '',
          params.excludeLossMaking ? '排除亏损股(PE>0)' : '',
          params.maxPe != null ? `0<PE≤${params.maxPe}` : '',
          params.maxPb != null ? `0<PB≤${params.maxPb}` : ''
        ].filter(Boolean).join(' · ')
        : route === 'sectors' ? [...form.querySelectorAll('select')].map(s => s.selectedOptions[0]?.textContent).join(' · ') : params.code;
      const paint = () => {
        root.innerHTML = `<p class="hint">当前结果所用条件 · ${esc(criteria)} · ${fmtTime(data.capturedAt)}</p>` + template(data, { reusable });
        const table = root.querySelector('.table-scroll');
        if (table) {
          table.scrollLeft = entry.left;
          table.scrollTop = entry.top;
          table.onscroll = () => { entry.left = table.scrollLeft; entry.top = table.scrollTop; };
        }
        bindActions(root, data);
        if (route === 'uptrend') bindUptrendAi(root, data, paint);
        if (root.dataset.expired === '1') applyExpiredUi(root);
      };
      paint();
      if (state.data.capabilities?.screenerContextVersion && data.screenerContextVersion !== state.data.screenerContextVersion) root.dataset.screenerExpires = '0';
      if (expire(root)) {
        if (root === results) aiCommentAbort?.abort();
        return;
      }
      clearExpiryTimer(root);
      const timerId = setTimeout(() => {
        expiryTimers.delete(root);
        if (root.isConnected && root.dataset.instanceId === instanceId && expire(root) && root === results) aiCommentAbort?.abort();
      }, Math.max(0, expires - Date.now()));
      expiryTimers.set(root, timerId);
      for (const btn of root.querySelectorAll('[data-board]')) btn.onclick = () => {
        if (expire(root)) return;
        root.querySelectorAll('tr.row-selected').forEach(tr => tr.classList.remove('row-selected'));
        root.querySelectorAll('[data-board].primary').forEach(b => b.classList.remove('primary'));
        btn.closest('tr')?.classList.add('row-selected');
        btn.classList.add('primary');
        if (window.innerWidth < 1100) detail.scrollIntoView({ block: 'start' });
        const params = { code: btn.dataset.board, source: btn.dataset.boardSource };
        state.screenBoard = { parent: key, params, label: btn.textContent };
        void load(detail, 'detail', params, data => representatives(data, btn.textContent, { midLong }), true);
      };
      if (route === 'sectors' && state.screenerPendingBoard) {
        const pending = state.screenerPendingBoard;
        state.screenerPendingBoard = null;
        const actual = data.actualSource || data.source;
        if (actual !== pending.source) {
          detail.innerHTML = `<div class="screener-error"><p class="badge warn">未跨源替换原行业</p><p class="mt-4">原来源（${esc(channelNames[pending.source] || pending.source)}）的「${esc(pending.name)}（${esc(pending.code)}）」当前暂不可用，已保留原行业未自动替换为其他来源的同名板块。</p></div>`;
        } else {
          const matchBtn = [...root.querySelectorAll('[data-board]')].find(b =>
            b.dataset.board === pending.code && b.dataset.boardSource === pending.source);
          if (matchBtn) {
            matchBtn.click();
          } else {
            const p = { code: pending.code, source: pending.source };
            state.screenBoard = { parent: key, params: p, label: pending.name };
            void load(detail, 'detail', p, d => representatives(d, pending.name, { midLong }), true);
          }
        }
      } else {
        const board = state.screenBoard;
        if (route === 'sectors' && reusable && board?.parent === key) {
          void load(detail, 'detail', board.params, data => representatives(data, board.label, { midLong }));
        }
      }
    } catch (error) {
      if (current()) {
        const pending = route === 'sectors' ? state.screenerPendingBoard : null;
        if (pending) state.screenerPendingBoard = null;
        const diag = formatQuoteDiagnostics(error.quoteDiagnostics);
        root.innerHTML = `<div class="screener-error"><p class="badge warn">行情采集失败</p><p class="mt-4">${esc(error.message)}</p>${diag ? `<p class="hint mt-4">报价诊断：${esc(diag)}</p>` : ''}</div>`;
        if (pending) {
          detail.innerHTML = `<div class="screener-error"><p class="badge warn">原来源暂不可用</p><p class="mt-4">已保留目标行业「${esc(pending.name)}（${esc(pending.code)} · ${esc(channelNames[pending.source] || pending.source)}）」，未自动切换其他来源同名行业。</p></div>`;
        }
      }
    }
  }
  function bindUptrendAi(root, data, repaint) {
    const btn = root.querySelector('#btn-ai-screener-comment');
    if (!btn || !data.resultId) return;
    btn.onclick = async () => {
      if (!active() || expire(root)) return;
      const resultId = data.resultId;
      if (root.dataset.resultId !== resultId) return;
      const codes = (data.verifiedItems || []).slice(0, 10).map(item => item.code).filter(Boolean);
      if (!codes.length) return;
      aiCommentAbort?.abort();
      const controller = aiCommentAbort = new AbortController();
      aiComments.set(resultId, { loading: true, data: aiComments.get(resultId)?.data || null, error: '' });
      repaint();
      try {
        const res = await api.runAiScreenerComment({ resultId, codes }, { signal: controller.signal });
        if (!active() || controller.signal.aborted || expire(root) || root.dataset.resultId !== resultId) return;
        if (res.resultId && res.resultId !== resultId) return;
        aiComments.set(resultId, { loading: false, data: res, error: '' });
        if (aiComments.size > 12) aiComments.delete(aiComments.keys().next().value);
        repaint();
      } catch (error) {
        if (!active() || controller.signal.aborted || error.status === 401 || root.dataset.resultId !== resultId) return;
        aiComments.set(resultId, { loading: false, data: null, error: formatIntelError(error) });
        repaint();
        if (error.code === 'screener_result_expired') {
          delete root.dataset.expired;
          root.dataset.screenerExpires = '0';
          expire(root);
        }
      } finally {
        if (aiCommentAbort === controller) aiCommentAbort = null;
      }
    };
  }
  form.oninput = () => {
    const fd = Object.fromEntries(new FormData(form));
    Object.assign(draft, fd);
    if (tab === 'uptrend') {
      draft.onlyBollV2 = Boolean(form.elements.onlyBollV2?.checked);
      draft.excludeLossMaking = Boolean(form.elements.excludeLossMaking?.checked);
      draft.maxPe = form.elements.maxPe?.value ?? '';
      draft.maxPb = form.elements.maxPb?.value ?? '';
      const summaryEl = form.querySelector('[data-uptrend-summary]');
      if (summaryEl) {
        summaryEl.textContent = uptrendSummaryText(draft);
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
        return boardList(data, activeBoard, state.data.capabilities);
      }, force);
    }
    const numbers = Object.fromEntries(fields.map(([key]) => [key, Number(draft[key])]));
    const optionalVal = {
      excludeLossMaking: Boolean(draft.excludeLossMaking),
      maxPe: parseOptionalNum(draft.maxPe),
      maxPb: parseOptionalNum(draft.maxPb)
    };
    aiCommentAbort?.abort();
    return load(results, 'uptrend', { ...numbers, onlyBollV2: Boolean(draft.onlyBollV2), ...optionalVal },
      data => trendResult(data, state.data.capabilities, state.data.aiInsights, data.resultId ? aiComments.get(data.resultId) : null), force);
  }
  form.onsubmit = event => { event.preventDefault(); void submit(true); };
  void submit(Boolean(state.screenerPendingBoard));
}
