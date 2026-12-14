import { esc, fmtPct, fmtPrice, fmtTime, pctClass, scoreColor } from '../format.js';
import { destroyActiveCharts, mountBacktestKlineChart, mountEquityCompareChart } from '../components/klineChart.js';
import { currentWatchSignal, infoTip, OFFLINE_QUOTE_REASON, renderPositionBadge, STRATEGY_SHORT_NAMES, strategyTip } from './shared.js';

let chartBackfillSequence = 0;

/** 三种回测入口互斥，避免重建或回测同时更新行情版本。 */
export function backtestBusy(state) {
  return state.backtestRunning || state.rotationRunning || state.batchBacktest?.running;
}

/** 风格基准失效仅撤回第 9 套凭据。 */
export function invalidateAtrBacktest(data) {
  if (!data) return;
  data.styleHistoryVersion = null;
  data.atrStale = true;
  const atr = data.results?.find(result => result.strategyId === 'atr_vol_trend');
  if (atr) {
    atr.styleHistoryVersion = null;
    atr.bindingToken = null;
    atr.comparisonUnavailableReason = '风格基准配置或日 K 已更新，请重新回测以绑定第 9 套策略';
    atr.inSampleUnavailableReason = atr.comparisonUnavailableReason;
    if (data.bestStrategyId === atr.strategyId || !data.bestStrategyId) {
      const [first, second] = data.results.filter(row => !row.inSampleUnavailableReason && Number.isFinite(row.inSampleRankScore))
        .sort((a, b) => b.inSampleRankScore - a.inSampleRankScore);
      data.bestStrategyId = first && first.inSampleRankScore !== second?.inSampleRankScore ? first.strategyId : null;
      data.diagnosis = '第 9 套风格基准已变更，旧统计仅供查看。';
    }
  }
}

/** 9 套日K回测策略的规范展示顺序（与后端 BACKTEST_STRATEGIES 保持一致）。 */
export const DAILY_STRATEGY_IDS = [
  'market_vp_trend',
  'vp_mean_reversion',
  'asymmetric_reentry',
  'adaptive_short',
  'rsrs',
  'dual_thrust',
  'kalman_dtw',
  'mean_reversion',
  'atr_vol_trend'
];

/** 保存回测草稿，空白证券代码和成本字段在重绘时保持原值。 */
export function readBacktestParams(form) {
  const fields = form.elements;
  return {
    code: fields.code?.value ?? '',
    timeframe: fields.timeframe?.value ?? 'day',
    days: Number(fields.days.value),
    initialCapital: fields.initialCapital.value,
    commissionWan: fields.commissionWan.value,
    minCommission: fields.minCommission?.value ?? '',
    slippagePct: fields.slippagePct.value
  };
}

/** 无效费用可能位于折叠区，先展开它，再交给浏览器提示具体字段。 */
function reportBacktestValidity(form) {
  const invalid = Array.from(form.elements).find(control => control.willValidate && !control.validity.valid);
  for (let fold = invalid?.closest('details'); fold; fold = fold.parentElement?.closest('details')) fold.open = true;
  return form.reportValidity();
}

/** 空白成本字段交给服务端默认值（config.json -> 出厂值），显式填写 0 时按零费率/免五回测。 */
function backtestRequest(params) {
  return {
    code: params.code.trim(),
    timeframe: params.timeframe,
    days: params.days,
    initialCapital: params.initialCapital === '' ? undefined : Number(params.initialCapital),
    commissionRate: params.commissionWan === '' ? undefined : Number(params.commissionWan) / 10000,
    minCommission: params.minCommission === '' || params.minCommission === undefined ? undefined : Number(params.minCommission),
    slippageRate: params.slippagePct === '' ? undefined : Number(params.slippagePct) / 100
  };
}

/** 矩阵单批固定冻结本批完整费用参数（三级优先级与后端一致），批次进行中不受外部设置改动影响。 */
function matrixParameters(params, settings = null) {
  const tc = settings?.tradingCosts || {};
  const request = backtestRequest(params);
  return {
    days: request.days || 300,
    initialCapital: request.initialCapital ?? 100_000,
    commissionRate: request.commissionRate ?? tc.commissionRate ?? 0.00025,
    minCommission: request.minCommission ?? tc.minCommission ?? 5,
    slippageRate: request.slippageRate ?? tc.slippageRate ?? 0.001
  };
}

/** 行归属使用服务端实际采用的费用，避免回测在途时默认设置变化。 */
function sameMatrixParameters(batchParams, requestedDays, costs) {
  return Boolean(batchParams && costs && batchParams.days === requestedDays &&
    ['initialCapital', 'commissionRate', 'minCommission', 'slippageRate'].every(key => batchParams[key] === costs[key]));
}

const matrixRankingMetric = mode => mode === 'minDrawdown' ? 'maxDrawdownPct' : mode;

/** 样本内排名只看样本内资格，其余模式需要区间指标通过核验。 */
function canRankMatrixResult(result, metric) {
  if (metric === 'best') return !result.inSampleUnavailableReason;
  return !result.comparisonUnavailableReason && Number.isFinite(result[metric]);
}

/** 按指定标准找出某只标的在 8 套算法中的最优策略 ID。 */
export function pickMatrixWinner(btData, mode = 'best') {
  if (!btData?.results?.length) return '';
  const canCompare = (btData.historyCoverage?.canCompare ?? btData.historyCoverage?.canRank) !== false;
  if (!canCompare) return '';
  const metric = matrixRankingMetric(mode);
  const candidates = btData.results.filter(result => canRankMatrixResult(result, metric));
  if (mode === 'best') return candidates.find(result => result.strategyId === btData.bestStrategyId)?.strategyId || '';
  const [first, second] = sortBacktestResults(candidates, { key: metric, dir: mode === 'minDrawdown' ? 'asc' : 'desc' });
  return first && first[metric] !== second?.[metric] ? first.strategyId : '';
}

/** 对单标的策略对比表结果排序。 */
export function sortBacktestResults(results = [], sort = { key: 'default', dir: 'desc' }) {
  if (!sort?.key || sort.key === 'default') return results;
  const dir = sort.dir === 'asc' ? 1 : -1;
  return results.slice().sort((a, b) => {
    const av = a[sort.key];
    const bv = b[sort.key];
    if (!Number.isFinite(av)) return Number.isFinite(bv) ? 1 : 0;
    if (!Number.isFinite(bv)) return -1;
    return (av - bv) * dir;
  });
}

function renderSortHeader(label, key, sort, tipKey = '') {
  const active = sort?.key === key;
  const arrow = active ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
  return `<button type="button" class="sort-btn ${active ? 'active' : ''}" data-bt-sort="${esc(key)}">${esc(label)}${arrow}</button>${tipKey ? infoTip(tipKey, label) : ''}`;
}

/** 渲染自选标的 × 全算法对比矩阵区块。 */
function renderMatrixSection({ watchlist, batch, strategyLabel, offline, running, versionsUnavailable }) {
  const enabledWatchlist = watchlist.filter(w => w.enabled);
  const targetPool = enabledWatchlist.length ? enabledWatchlist : watchlist;
  const watchById = new Map(watchlist.map(item => [item.id, item]));
  const rows = batch.rows.filter(row => watchById.get(row.watchId)?.secid === row.secid);
  const validRows = versionsUnavailable ? [] : rows.filter(row =>
    row.data?.historyVersion && !row.error && !row.stale &&
    (row.data.historyCoverage?.canCompare ?? row.data.historyCoverage?.canRank) !== false);

  // 动态确定列（若结果里有扩展策略也自动兼容，默认按 8 套日K标准顺序）
  const seenIds = new Set();
  const algoCols = [];
  for (const id of DAILY_STRATEGY_IDS) {
    seenIds.add(id);
    algoCols.push(id);
  }
  for (const row of validRows) {
    for (const r of row.data.results || []) {
      if (!seenIds.has(r.strategyId)) {
        seenIds.add(r.strategyId);
        algoCols.push(r.strategyId);
      }
    }
  }

  // 夺冠数沿用高亮的资格，区间均值只使用全区间通过核验的结果。
  const rowWinners = new Map();
  const rankMetric = matrixRankingMetric(batch.highlightMode);
  const colStats = new Map(algoCols.map(id => [id, { retSum: 0, alphaSum: 0, oosSum: 0, averageCount: 0, rankCount: 0, wins: 0 }]));
  for (const row of validRows) {
    const winnerId = pickMatrixWinner(row.data, batch.highlightMode);
    rowWinners.set(row.secid, winnerId);
    for (const r of row.data.results || []) {
      const st = colStats.get(r.strategyId);
      if (canRankMatrixResult(r, rankMetric)) {
        st.rankCount += 1;
        if (r.strategyId === winnerId) st.wins += 1;
      }
      if (r.comparisonUnavailableReason) continue;
      st.retSum += r.totalReturnPct;
      st.alphaSum += r.excessReturnPct;
      st.oosSum += r.oosReturnPct;
      st.averageCount += 1;
    }
  }
  const maxWins = Math.max(0, ...[...colStats.values()].map(s => s.wins));
  const pctDone = batch.total > 0 ? Math.round((batch.done / batch.total) * 100) : 0;

  return `
    <section class="section" id="bt-matrix-section">
      <div class="section-header">
        <div>
          <h2>自选标的 × 全算法回测对比矩阵 ${infoTip('inSampleBest', '最优算法评选规则')}</h2>
          <p>纵向为全部自选标的，横向为 ${algoCols.length} 套日K算法；每个格子展示收益、超额、样本外与回撤，最优算法自动高亮，点击任意格子可立即查看完整净值曲线与逐笔交易</p>
        </div>
        <div class="matrix-toolbar">
          <div class="seg-group" role="group" aria-label="最优高亮标准">
            ${[
              ['best', '★ 样本内最优'],
              ['totalReturnPct', '最高总收益'],
              ['oosReturnPct', '最高样本外'],
              ['minDrawdown', '最低回撤']
            ].map(([mode, label]) => `<button type="button" class="seg-btn ${batch.highlightMode === mode ? 'active' : ''}" data-matrix-mode="${mode}">${label}</button>`).join('')}
          </div>
          ${batch.running
            ? '<button type="button" class="small danger" id="btn-batch-cancel">停止批量回测</button>'
            : `<button type="button" class="primary" id="btn-batch-watchlist" ${running || offline || !targetPool.length ? 'disabled' : ''}>一键批量回测全部自选 (${targetPool.length})</button>`}
        </div>
      </div>
      <div class="section-body">
        ${batch.running ? `
          <div class="matrix-progress">
            <span>正在批量回测 <strong>${batch.done}/${batch.total}</strong>：${esc(batch.currentName || '准备中…')}</span>
            <div class="matrix-progress-track"><div class="matrix-progress-fill" data-width="${pctDone}"></div></div>
            <span class="num">${pctDone}%</span>
          </div>` : ''}
        ${rows.length ? `
          <div class="hint mb-8">
            本批日K · 近 ${batch.params.days} 日 · 资金 ¥${batch.params.initialCapital.toLocaleString()} · 佣金万${+(batch.params.commissionRate * 10000).toFixed(4)} · 滑点 ${+(batch.params.slippageRate * 100).toFixed(4)}%${batch.updatedAt ? ` · 更新于 ${fmtTime(batch.updatedAt)}` : ''}。
            ${offline ? '本机服务离线，历史结果仅供查看，已暂停排名与绑定。'
              : versionsUnavailable ? '行情版本待核验，已暂停排名与绑定。' : ''}
          </div>
          <div class="table-scroll">
            <table class="matrix-table">
              <thead>
                <tr>
                  <th class="matrix-sticky">自选标的 / 买入持有基准</th>
                  ${algoCols.map(id => `
                    <th class="matrix-algo-th">
                      <span>${esc(STRATEGY_SHORT_NAMES[id] || strategyLabel(id))}</span>${strategyTip(id, strategyLabel(id))}
                    </th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${rows.map(row => {
                  const watchItem = watchById.get(row.watchId);
                  const btData = row.data;
                  const canCompare = btData && (btData.historyCoverage?.canCompare ?? btData.historyCoverage?.canRank) !== false;
                  const benchPct = btData?.results?.[0]?.benchmarkReturnPct;
                  const winnerId = rowWinners.get(row.secid) || '';
                  const byId = new Map((btData?.results || []).map(r => [r.strategyId, r]));
                  return `
                    <tr class="${row.stale ? 'matrix-stale' : ''}">
                      <td class="matrix-sticky">
                        <strong>${esc(watchItem?.name || row.name)}</strong> <span class="muted">${esc(row.code)}</span>
                        <div class="chip-row">
                          ${watchItem ? renderPositionBadge(watchItem) : ''}
                          ${watchItem?.preferredStrategy && watchItem.preferredStrategy !== 'auto'
                            ? `<span class="badge busy">实盘：${esc(STRATEGY_SHORT_NAMES[watchItem.preferredStrategy] || strategyLabel(watchItem.preferredStrategy))}</span>`
                            : ''}
                          ${row.stale ? '<span class="badge warn">行情已更新</span>' : ''}
                          ${!row.stale && row.atrStale ? '<span class="badge warn">第 9 套基准已更新</span>' : ''}
                        </div>
                        ${btData ? `
                          <div class="hint mt-4">${esc(btData.period.startDate)}~${esc(btData.period.endDate)} (${btData.period.tradingDays}日)</div>
                          ${benchPct != null ? `<div class="hint">买入持有：<strong class="${pctClass(benchPct)}">${fmtPct(benchPct)}</strong></div>` : ''}` : ''}
                        ${row.stale || row.atrStale || row.error ? `<div class="mt-4"><button type="button" class="mini-btn" data-matrix-retry="${esc(row.watchId)}" ${offline || batch.running || running ? 'disabled' : ''}>按本批参数重测</button></div>` : ''}
                      </td>
                      ${row.error ? `
                        <td colspan="${algoCols.length}" class="empty">
                          <span class="up">回测未完成：</span>${esc(row.error)}
                        </td>` : !canCompare ? `
                        <td colspan="${algoCols.length}" class="empty">
                          ${esc(btData?.diagnosis || '当前区间可核验决策日不足，暂无法横向比较。')}
                        </td>` : algoCols.map(id => {
                          const r = byId.get(id);
                          if (!r) return '<td class="matrix-cell muted">--</td>';
                          const isBest = id === winnerId;
                          const isBound = watchItem && watchItem.preferredStrategy === id;
                          const canBindHere = watchItem.enabled && btData.canBind && btData.historyVersion && r.bindingToken &&
                            !row.stale && !versionsUnavailable && !offline && !running && !batch.running;
                          return `
                            <td class="matrix-cell ${isBest ? 'matrix-cell-best' : ''} ${isBound ? 'matrix-cell-bound' : ''}" data-matrix-inspect-secid="${esc(row.secid)}" data-matrix-inspect-strat="${esc(id)}" title="点击查看 ${esc(row.name)} × ${esc(r.strategyName)} 净值曲线与交易明细">
                              <div class="matrix-cell-top">
                                <span class="matrix-cell-ret ${pctClass(r.totalReturnPct)}">${fmtPct(r.totalReturnPct)}</span>
                                ${isBest ? '<span class="badge best">★ 最优</span>' : ''}
                              </div>
                              <div class="matrix-cell-meta">
                                ${r.inSampleUnavailableReason ? '<div class="hint">' + esc(r.inSampleUnavailableReason) + '</div>'
                                  : r.comparisonUnavailableReason ? '<div class="hint">' + esc(r.comparisonUnavailableReason) + ' · 区间指标仅供查看</div>' : ''}
                                <div>超额 <strong class="${pctClass(r.excessReturnPct)}">${fmtPct(r.excessReturnPct)}</strong> · 样外 <strong class="${pctClass(r.oosReturnPct)}">${fmtPct(r.oosReturnPct)}</strong></div>
                                <div>回撤 <span class="down">-${r.maxDrawdownPct}%</span> · 夏普 ${r.sharpe}</div>
                                <div>胜率 ${r.winRatePct}% · ${r.tradeCount}笔</div>
                              </div>
                              <div class="matrix-cell-actions">
                                ${isBound
                                  ? '<span class="badge ok">已设实盘</span>'
                                  : canBindHere
                                    ? `<button type="button" class="mini-btn" data-matrix-bind-secid="${esc(row.secid)}" data-matrix-bind-strat="${esc(id)}">设为实盘</button>`
                                    : '<span class="hint">点看曲线</span>'}
                              </div>
                            </td>`;
                        }).join('')}
                    </tr>`;
                }).join('')}
              </tbody>
              ${validRows.length > 1 ? `
                <tfoot>
                  <tr class="matrix-summary-row">
                    <td class="matrix-sticky">
                      <strong>全自选均值 / 夺冠数</strong>
                      <div class="hint">统计 ${validRows.length} 只有效标的</div>
                    </td>
                    ${algoCols.map(id => {
                      const st = colStats.get(id);
                      if (!st.averageCount && !st.rankCount) return '<td class="muted">--</td>';
                      const topWinner = maxWins > 0 && st.wins === maxWins;
                      return `
                        <td>
                          ${st.averageCount ? renderMatrixAverages(st) : '<div class="hint">区间均值 --</div>'}
                          ${st.rankCount ? `<div class="mt-4"><span class="${topWinner ? 'badge best' : 'hint'}">${topWinner ? '★ ' : ''}最优 ${st.wins}/${st.rankCount}</span></div>` : ''}
                        </td>`;
                    }).join('')}
                  </tr>
                </tfoot>` : ''}
            </table>
          </div>` : `
          <div class="empty">
            ${targetPool.length
              ? `当前监控 ${targetPool.length} 只自选标的。点击右上角「一键批量回测全部自选」，将自动逐一用全部 ${algoCols.length} 套日K算法回测，生成「纵向标的 × 横向算法」全景对比表，并突出显示每只标的的最优算法。`
              : '还没有自选标的，请先在「自选标的监控」中添加标的后再使用批量矩阵对比。'}
          </div>`}
      </div>
    </section>
  `;
}

/** 显示同一组已通过全区间核验的收益均值。 */
function renderMatrixAverages({ retSum, alphaSum, oosSum, averageCount }) {
  const avgRet = +(retSum / averageCount).toFixed(2);
  const avgAlpha = +(alphaSum / averageCount).toFixed(2);
  const avgOos = +(oosSum / averageCount).toFixed(2);
  return `<div>均收益 <strong class="${pctClass(avgRet)}">${fmtPct(avgRet)}</strong></div>
    <div class="hint">均超额 <span class="${pctClass(avgAlpha)}">${fmtPct(avgAlpha)}</span> · 样外 <span class="${pctClass(avgOos)}">${fmtPct(avgOos)}</span></div>`;
}

/** 渲染策略诊断、回测表单、自选×全算法对比矩阵和行情重建入口。 */
export function renderBacktest({ workspace, state, api, notify, render, refresh, runAction, strategyLabel, promptMarketVerification, navigate, saveBacktestDraft }) {
  const { watchlist, latestSignals, scanner, minutePricesEnabled } = state.data;
  const mSig = state.offline ? null : state.data.currentMarketSignal;
  const radar = state.offline ? null : state.data.radar;
  const mSt = mSig?.shortTerm || null;

  const activeItem = watchlist.find(w => w.secid === state.shortTermTargetKey) || watchlist[0] || null;
  state.shortTermTargetKey = activeItem?.secid ?? '';
  const pauseReason = activeItem && !activeItem.enabled ? '标的已停用'
    : state.offline ? OFFLINE_QUOTE_REASON : scanner.marketDataError || scanner.targetDataErrors?.[activeItem?.secid];
  const activeSig = !pauseReason && activeItem ? currentWatchSignal(activeItem, latestSignals[activeItem.secid]) : null;
  const st = activeSig?.shortTerm || null;
  const alg = st?.algorithms || {};

  if (state.backtestParams.code == null && activeItem) {
    state.backtestParams.code = `${activeItem.market}${activeItem.code}`;
  }
  const bp = state.backtestParams;
  const rp = state.rotationParams || { days: state.rotationDays || 300, initialCapital: '', commissionWan: '', minCommission: '', slippagePct: '' };
  const dailyCount = DAILY_STRATEGY_IDS.length;
  const activeTab = ['single', 'rotation', 'factors'].includes(state.backtestTab) ? state.backtestTab : 'single';
  const defaultWan = +((state.data.settings?.tradingCosts?.commissionRate ?? 0.00025) * 10000).toFixed(4);
  const defaultMin = state.data.settings?.tradingCosts?.minCommission ?? 5;
  const defaultSlip = +((state.data.settings?.tradingCosts?.slippageRate ?? 0.001) * 100).toFixed(4);

  const bt = state.backtestResult;
  const canCompare = (bt?.historyCoverage?.canCompare ?? bt?.historyCoverage?.canRank) !== false;
  const sortedResults = bt?.results ? sortBacktestResults(bt.results, state.backtestSort) : [];
  const chosenStrat = canCompare ? bt?.results?.find(r => r.strategyId === (state.selectedBacktestStrategy || bt.bestStrategyId)) : null;
  const btWatchItem = bt ? watchlist.find(w => w.secid === bt.symbol.secid) : null;
  const canBindResult = bt?.canBind && bt.historyVersion && !state.backtestVersionsUnavailable &&
    (!bt.watchId || btWatchItem?.id === bt.watchId && btWatchItem.enabled);
  const batch = state.batchBacktest;

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>短线数学算法与本地历史回测</h1>
        <p>按工作流拆分单标的回测、18 只 ETF 轮动与实时短线因子；鼠标移到 <strong>i</strong> 上可查看术语通俗解释。</p>
      </div>
      <div class="actions">
        <button class="secondary" id="btn-open-matrix">打开回测矩阵</button>
        <button class="primary" id="btn-st-scan">立即刷新实时因子</button>
      </div>
    </div>

    <div class="subtab-bar" role="tablist" aria-label="回测工作区子标签">
      <button type="button" class="subtab-btn ${activeTab === 'single' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'single'}" data-bt-tab="single">单标的深度回测</button>
      <button type="button" class="subtab-btn ${activeTab === 'rotation' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'rotation'}" data-bt-tab="rotation">18 ETF 轮动（雷达 + 回测）</button>
      <button type="button" class="subtab-btn ${activeTab === 'factors' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'factors'}" data-bt-tab="factors">实时短线因子</button>
    </div>

    ${activeTab === 'factors' ? `
    ${mSt ? `
      <section class="section">
        <div class="section-header">
          <h2>当前大盘 HMM 状态与短线策略指引 ${infoTip('hmm', 'HMM 市场状态')}</h2>
          <span class="badge ${mSt.regime.state === 'trend_up' ? 'buy' : mSt.regime.state === 'downtrend' ? 'sell' : 'warn'}">${esc(mSt.regime.label)} · 置信 ${mSt.regime.confidence}%</span>
        </div>
        <div class="section-body">
          <div class="regime-box ${esc(mSt.regime.state)}">${esc(mSt.advice)}</div>
        </div>
      </section>` : ''}

    <section class="section">
      <div class="section-header">
        <div>
          <h2>个股 / ETF 短线数学模型全景</h2>
          <p>按 HMM 状态 ${infoTip('hmm', 'HMM 市场状态')} 自动调整权重，输出实时短线评分与日内做T提示</p>
        </div>
        <div class="actions">
          <select id="st-target-select">
            ${watchlist.map(w => `<option value="${esc(w.secid)}" ${w.secid === activeItem?.secid ? 'selected' : ''}>${esc(w.name)} (${esc(w.code)})</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="section-body">
        ${pauseReason ? `<div class="hint">实时判断已暂停。${esc(pauseReason)}</div>` : ''}
        ${st ? `
          <div class="regime-box ${esc(st.regime.state)}">
            <strong>${esc(activeSig.targetName)}</strong> · 现价 <strong>${fmtPrice(activeSig.price)}</strong> (${fmtPct(activeSig.pctChange)}) ·
            短线自适应评分 <strong>${st.score}/100</strong> <span class="badge ${st.action}">${esc(st.actionLabel)}</span> ·
            HMM 状态：<strong>${esc(st.regime.label)}</strong>（涨 ${(st.regime.probabilities.trend_up * 100).toFixed(0)}% / 震 ${(st.regime.probabilities.range * 100).toFixed(0)}% / 跌 ${(st.regime.probabilities.downtrend * 100).toFixed(0)}%）
            <div class="mt-4"><strong>日内做T建议：</strong><span class="badge ${st.t0Hint.action === 't_buy' ? 'buy' : st.t0Hint.action === 't_sell' ? 'sell' : 'hold'}">${esc(st.t0Hint.label)}</span> — ${esc(st.t0Hint.reason)}</div>
            <div class="hint mt-4">${esc(st.regime.strategyAdvice)}</div>
          </div>

          <div class="algo-grid mt-12">
            <div class="algo-card">
              <header><h3>RSRS 阻力支撑强度 ${infoTip('rsrs', 'RSRS 阻力支撑强度')}</h3><span class="badge ${alg.rsrs?.signal === 'bullish' ? 'buy' : alg.rsrs?.signal === 'bearish' ? 'sell' : 'hold'}">${alg.rsrs ? `右偏 ${alg.rsrs.rightSkewScore}` : '--'}</span></header>
              <div class="algo-metric">${alg.rsrs ? `β = ${alg.rsrs.beta} · R² = ${alg.rsrs.r2}` : '数据不足'}</div>
              <div class="algo-desc">${esc(alg.rsrs?.label || '需至少 23 根日K')}</div>
            </div>

            <div class="algo-card">
              <header><h3>R-Breaker 日内六价位 ${infoTip('rBreaker', 'R-Breaker 日内六价位')}</h3><span class="badge ${alg.rBreaker?.state?.includes('buy') ? 'buy' : alg.rBreaker?.state?.includes('sell') ? 'sell' : 'hold'}">${esc(rBreakerStateLabel(alg.rBreaker?.state))}</span></header>
              ${alg.rBreaker ? `
                <div class="rb-levels">
                  <span>突破买: <strong>${alg.rBreaker.bBreak}</strong></span><span>观察卖: <strong>${alg.rBreaker.sSetup}</strong></span>
                  <span>反转卖: <strong>${alg.rBreaker.sEnter}</strong></span><span>反转买: <strong>${alg.rBreaker.bEnter}</strong></span>
                  <span>观察买: <strong>${alg.rBreaker.bSetup}</strong></span><span>突破卖: <strong>${alg.rBreaker.sBreak}</strong></span>
                </div>` : '<div class="algo-metric">--</div>'}
              <div class="algo-desc">${esc(alg.rBreaker?.label || '等待行情数据')}</div>
            </div>

            <div class="algo-card">
              <header><h3>Dual Thrust 通道 ${infoTip('dualThrust', 'Dual Thrust 通道')}</h3><span class="badge ${alg.dualThrust?.state === 'break_up' ? 'buy' : alg.dualThrust?.state === 'break_down' ? 'sell' : 'hold'}">${esc(dualThrustStateLabel(alg.dualThrust?.state))}</span></header>
              <div class="algo-metric">${alg.dualThrust ? `${alg.dualThrust.lower} ~ ${alg.dualThrust.upper}` : '--'}</div>
              <div class="algo-desc">${esc(alg.dualThrust?.label || '前5个已收盘交易日的动态上下轨')}</div>
            </div>

            ${minutePricesEnabled ? `<div class="algo-card">
              <header><h3>VWAP 分时偏离 Z-Score ${infoTip('vwapZ', 'VWAP 分时偏离 Z-Score')}</h3><span class="badge ${alg.vwapZ?.signal === 'oversold_t_buy' ? 'buy' : alg.vwapZ?.signal === 'overbought_t_sell' ? 'sell' : 'hold'}">${alg.vwapZ ? `Z = ${alg.vwapZ.zScore}` : '--'}</span></header>
              <div class="algo-metric">${alg.vwapZ ? `均价 ${fmtPrice(alg.vwapZ.vwap)} (${fmtPct(alg.vwapZ.diffPct)})` : '--'}</div>
              <div class="algo-desc">${esc(alg.vwapZ?.label || '日内分时均价线均值回归')}</div>
            </div>` : ''}

            <div class="algo-card">
              <header><h3>隔夜 vs 日内拆分 (T+1) ${infoTip('overnight', '隔夜 vs 日内拆分')}</h3><span class="badge ${alg.overnight?.signal === 'weak_to_strong' || alg.overnight?.signal === 'oversold_rebound' ? 'buy' : alg.overnight?.signal === 'gap_fade_risk' || alg.overnight?.signal === 'short_reversal_sell' ? 'sell' : 'hold'}">${alg.overnight ? `5日 ${fmtPct(alg.overnight.ret5d)}` : '--'}</span></header>
              <div class="algo-metric">${alg.overnight ? `隔夜 ${fmtPct(alg.overnight.rOvernight)} / 日内 ${fmtPct(alg.overnight.rIntraday)}` : '--'}</div>
              <div class="algo-desc">${esc(alg.overnight?.label || '分析跳空缺口与日内承接')}</div>
            </div>

            <div class="algo-card">
              <header><h3>卡尔曼滤波趋势 (Kalman) ${infoTip('kalman', '卡尔曼滤波趋势')}</h3><span class="badge ${alg.kalman?.direction === 'up' ? 'buy' : alg.kalman?.direction === 'down' ? 'sell' : 'hold'}">${alg.kalman ? `${alg.kalman.velocityPct >= 0 ? '+' : ''}${alg.kalman.velocityPct}%/日` : '--'}</span></header>
              <div class="algo-metric">${alg.kalman ? `滤波价 ${fmtPrice(alg.kalman.filteredPrice)}` : '--'}</div>
              <div class="algo-desc">${esc(alg.kalman?.label || '对数空间常速度去噪斜率')}</div>
            </div>

            <div class="algo-card">
              <header><h3>DTW 历史相似形态 ${infoTip('dtw', 'DTW 历史相似形态')}</h3><span class="badge ${alg.dtw?.signal === 'bullish' ? 'buy' : alg.dtw?.signal === 'bearish' ? 'sell' : 'hold'}">${alg.dtw ? `3日胜率 ${alg.dtw.next3d.winRate}%` : '--'}</span></header>
              <div class="algo-metric">${alg.dtw ? `1日 ${fmtPct(alg.dtw.next1d.avgReturn)} · 3日 ${fmtPct(alg.dtw.next3d.avgReturn)} · 5日 ${fmtPct(alg.dtw.next5d.avgReturn)}` : '样本不足'}</div>
              <div class="algo-desc">${esc(alg.dtw?.label || '搜索历史最相似 K 线走势统计胜率')}</div>
            </div>

            <div class="algo-card">
              <header><h3>协整配对价差 (vs上证) ${infoTip('pairs', '协整配对价差')}</h3><span class="badge ${alg.pairs?.signal === 'undervalued_rebound' ? 'buy' : alg.pairs?.signal === 'overextended_fade' ? 'sell' : 'hold'}">${alg.pairs ? `Z = ${alg.pairs.zScore}` : '--'}</span></header>
              <div class="algo-metric">${alg.pairs ? `β = ${alg.pairs.beta}${alg.pairs.halfLife ? ` · 半衰期 ${alg.pairs.halfLife}日` : ''}` : '--'}</div>
              <div class="algo-desc">${esc(alg.pairs?.label || '对数价差 OLS 回归与 AR(1) 回归速度')}</div>
            </div>

            <div class="algo-card">
              <header><h3>HMM 状态转移概率 ${infoTip('hmm', 'HMM 状态转移概率')}</h3><span class="badge busy">置信 ${st.regime.confidence}%</span></header>
              <div class="algo-metric">${esc(st.regime.label)}</div>
              <div class="algo-desc">拉升 ${(st.regime.probabilities.trend_up * 100).toFixed(1)}% · 震荡 ${(st.regime.probabilities.range * 100).toFixed(1)}% · 下跌 ${(st.regime.probabilities.downtrend * 100).toFixed(1)}%</div>
            </div>
          </div>` : '<div class="empty">尚未采集该标的的实时短线因子，请先点击右上角「立即刷新实时因子」。</div>'}
      </div>
    </section>` : ''}

    ${activeTab === 'single' ? `
    <section class="section" id="bt-detail-anchor">
      <div class="section-header">
        <div>
          <h2>单标的深度回测工作台（严格 T+1 · 真实佣金/印花税/滑点）${infoTip('tPlus1', '严格 T+1 与真实费用')}</h2>
          <p>用经核验的连续原始价格回测（支持核验除权分红复原），日线信号次日开盘撮合，按交易日划分前 70% 样本内和后 30% 样本外 ${infoTip('oos', '前 70% 样本内 / 后 30% 样本外')}</p>
        </div>
      </div>
      <div class="section-body">
        ${watchlist.length ? `
          <div class="watchlist-chips">
            <span class="hint">我的自选快捷回测：</span>
            ${watchlist.map(w => `
              <button type="button" class="small chip-btn" data-bt-preset="${esc(`${w.market}${w.code}`)}" data-bt-watch-secid="${esc(w.secid)}">
                ${w.positionStatus === 'holding' ? '<i class="chip-dot" title="持仓中"></i>' : w.positionStatus === 'sold_watch' ? '<i class="chip-dot sold" title="已卖待接回"></i>' : ''}
                ${esc(w.name)} (${esc(w.code)})
              </button>`).join('')}
          </div>` : ''}
        <div class="preset-row">
          <span class="hint">主流板块 ETF 一键回测：</span>
          ${[
            ['SH510300', '沪深300ETF'],
            ['SZ159915', '创业板ETF'],
            ['SH588000', '科创50ETF'],
            ['SH512480', '半导体ETF'],
            ['SH515050', '5G通信ETF'],
            ['SH512880', '证券ETF'],
            ['SH512800', '银行ETF'],
            ['SH510880', '红利ETF'],
            ['SH518880', '黄金ETF(T+0)']
          ].map(([c, n]) => `<button type="button" class="small" data-bt-preset="${c}">${n}</button>`).join('')}
        </div>
        <form id="bt-form" class="bt-bar" novalidate>
          <label>标的代码（任意 A 股/ETF）
            <input name="code" required value="${esc(bp.code)}" placeholder="如 600519、510300、300750">
          </label>
          <label>K 线周期（多周期精测自动沉淀本地库）
            <select name="timeframe" id="bt-timeframe-select">
              <option value="day" ${bp.timeframe === 'day' ? 'selected' : ''}>日K · 1~2年宏观 ${dailyCount} 策略</option>
              ${minutePricesEnabled ? `<option value="m60" ${bp.timeframe === 'm60' ? 'selected' : ''}>60分钟K + 日线共振（近4月+本地库）</option>
              <option value="m30" ${bp.timeframe === 'm30' ? 'selected' : ''}>30分钟K + 日线共振（近2月+本地库）</option>
              <option value="m15" ${bp.timeframe === 'm15' ? 'selected' : ''}>15分钟K + 日线共振（近1月+本地库）</option>` : ''}
            </select>
          </label>
          <label>${bp.timeframe === 'day' ? '历史交易日数' : '样本来源（自动合库）'}
            <select name="days" ${bp.timeframe !== 'day' ? 'disabled' : ''}>
              <option value="180" ${bp.days === 180 ? 'selected' : ''}>近 180 交易日 (~9个月)</option>
              <option value="300" ${bp.days === 300 ? 'selected' : ''}>近 300 交易日 (~1.2年)</option>
              <option value="500" ${bp.days === 500 ? 'selected' : ''}>近 500 交易日 (~2年)</option>
            </select>
          </label>
          <label>初始资金（元）
            <input name="initialCapital" type="number" min="10000" max="100000000" step="any" value="${esc(bp.initialCapital)}" placeholder="默认 100000">
          </label>
          <button type="submit" class="primary" ${backtestBusy(state) ? 'disabled' : ''}>${state.backtestRunning ? '回测计算中…' : (bp.timeframe === 'day' ? `对比 ${dailyCount} 套日K策略` : '对比 4 套多周期策略')}</button>
          <button type="button" id="btn-bt-rebuild" ${backtestBusy(state) ? 'disabled' : ''}>校验并重建本地K线（当前周期）</button>
          <details class="cost-fold" data-detail-id="bt-cost-fold">
            <summary>高级交易费用参数（默认继承设置：佣金万${defaultWan} · 最低 ¥${defaultMin}${defaultMin === 0 ? ' 免五' : ''} · 滑点 ${defaultSlip}%）</summary>
            <div class="cost-fold-grid">
              <label>单边佣金（万分之）
                <input name="commissionWan" type="number" min="0" max="100" step="any" value="${esc(bp.commissionWan)}" placeholder="默认 ${defaultWan}">
              </label>
              <label>最低佣金（元，0=免五）${infoTip('minCommission', '最低佣金')}
                <input name="minCommission" type="number" min="0" max="50" step="any" value="${esc(bp.minCommission ?? '')}" placeholder="默认 ${defaultMin}">
              </label>
              <label>单边滑点（%）
                <input name="slippagePct" type="number" min="0" max="3" step="any" value="${esc(bp.slippagePct)}" placeholder="默认 ${defaultSlip}">
              </label>
            </div>
          </details>
        </form>

        ${bt ? `
          <div class="bt-diagnosis mt-12">
            <strong>回测适配诊断 · ${esc(bt.name)} (${esc(bt.symbol.code)})</strong> <span class="badge busy">${esc(bt.timeframeLabel || '日K')}</span>（${esc(bt.period.startDate)} ~ ${esc(bt.period.endDate)}，共 ${bt.period.tradingDays} 个交易日${bt.period.barCount ? ` / ${bt.period.barCount} 根K线` : ''}，卖出印花税 ${bt.costs.stampDutyRate === 0 ? '免征(ETF)' : '0.05%'}）
            <div class="mt-4">${esc(bt.diagnosis)}</div>
            <div class="hint mt-4 bt-result-costs">初始资金 ¥${bt.costs.initialCapital.toLocaleString()} · 佣金万${+(bt.costs.commissionRate * 10000).toFixed(4)} · 最低佣金 ¥${bt.costs.minCommission ?? 5}${bt.costs.minCommission === 0 ? ' (免五)' : ''} · 滑点 ${+(bt.costs.slippageRate * 100).toFixed(4)}%${bt.styleBenchmark?.effectiveCode ? ` · 第9套风格基准：${esc(bt.styleBenchmark.name)} (${esc(bt.styleBenchmark.effectiveCode)}${bt.styleBenchmark.fallbackUsed ? '，已自动回退' : ''})` : ''}</div>
            ${bt.stale ? '<div class="hint mt-4">行情已更新，此结果仅供查看，请重新回测后绑定。</div>' : ''}
          </div>

          ${canCompare ? `<div class="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>${renderSortHeader('策略（点击查看净值）', 'default', state.backtestSort)}</th>
                  <th>${renderSortHeader('总收益', 'totalReturnPct', state.backtestSort)}</th>
                  <th>买入持有基准</th>
                  <th>${renderSortHeader('超额 Alpha', 'excessReturnPct', state.backtestSort, 'alpha')}</th>
                  <th>${renderSortHeader('近30%样本外', 'oosReturnPct', state.backtestSort, 'oos')}</th>
                  <th>${renderSortHeader('最大回撤', 'maxDrawdownPct', state.backtestSort, 'maxDrawdown')}</th>
                  <th>${renderSortHeader('夏普', 'sharpe', state.backtestSort, 'sharpe')}</th>
                  <th>${renderSortHeader('胜率', 'winRatePct', state.backtestSort, 'winRate')}</th>
                  <th>盈亏比 ${infoTip('plRatio', '盈亏比')}</th>
                  <th>${renderSortHeader('交易次数', 'tradeCount', state.backtestSort)}</th>
                  <th>累计费用</th>
                  <th>实盘绑定</th>
                </tr>
              </thead>
              <tbody>
                ${sortedResults.map(r => {
                  const isDailyMode = (bt.timeframe || 'day') === 'day';
                  const isBound = isDailyMode && btWatchItem && btWatchItem.preferredStrategy === r.strategyId;
                  return `
                  <tr class="row-clickable ${chosenStrat?.strategyId === r.strategyId ? 'row-selected' : ''}" data-bt-strat="${esc(r.strategyId)}">
                    <td><strong>${esc(r.strategyName)}</strong>${strategyTip(r.strategyId, r.strategyName, r.description)}${r.strategyId === bt.bestStrategyId ? ` <span class="badge ok">样本内最优</span>${infoTip('inSampleBest', '样本内最优')}` : ''}<div class="hint">${esc(r.description)}</div>
                    ${r.inSampleUnavailableReason ? `<div class="hint">${esc(r.inSampleUnavailableReason)}</div>` : ''}
                    ${r.comparisonUnavailableReason && r.comparisonUnavailableReason !== r.inSampleUnavailableReason
                      ? `<div class="hint">${esc(r.comparisonUnavailableReason)}</div>` : ''}</td>
                    <td class="num ${pctClass(r.totalReturnPct)}"><strong>${fmtPct(r.totalReturnPct)}</strong></td>
                    <td class="num ${pctClass(r.benchmarkReturnPct)}">${fmtPct(r.benchmarkReturnPct)}</td>
                    <td class="num ${pctClass(r.excessReturnPct)}">${fmtPct(r.excessReturnPct)}</td>
                    <td class="num ${pctClass(r.oosReturnPct)}">${fmtPct(r.oosReturnPct)}<div class="hint">基准 ${fmtPct(r.oosBenchmarkPct)}</div></td>
                    <td class="num down">-${r.maxDrawdownPct}%</td>
                    <td class="num">${r.sharpe}</td>
                    <td class="num">${r.winRatePct}%</td>
                    <td class="num">${r.profitLossRatio ?? '—'}</td>
                    <td class="num">${r.tradeCount} 笔</td>
                    <td class="num">¥${r.totalFees}</td>
                    <td>
                      ${isDailyMode
                        ? (isBound
                          ? '<span class="badge ok">已设实盘</span>'
                          : canBindResult && r.bindingToken
                            ? `<button type="button" class="small" data-bind-strat="${esc(r.strategyId)}" ${backtestBusy(state) || state.offline ? 'disabled' : ''}>设为实盘策略</button>`
                            : '<span class="hint">当前结果仅供研究</span>')
                        : '<span class="hint">分钟精测参考</span>'}
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>` : ''}

          ${chosenStrat ? `
            ${chosenStrat.accountingWarning ? `<div class="hint mt-12">${esc(chosenStrat.accountingWarning)}</div>` : ''}
            ${(bt.timeframe || 'day') === 'day' ? `
              <div class="kline-box mt-12" id="bt-kline-box">
                <div class="kline-head">
                  <strong>${esc(bt.name)} · ${esc(chosenStrat.strategyName)} · 日K买卖点叠加图${bt.chart?.hasCorporateActions ? '（复盘展示复权口径 · 悬停查看当时原价）' : ''}</strong>
                  <div class="chart-legend">
                    <label class="chart-layer"><input type="checkbox" data-chart-layer="ma20" checked>MA20</label>
                    <label class="chart-layer"><input type="checkbox" data-chart-layer="ma60" checked>MA60</label>
                    <label class="chart-layer"><input type="checkbox" data-chart-layer="vwap" checked>VWAP20</label>
                    <label class="chart-layer"><input type="checkbox" data-chart-layer="boll">布林带</label>
                    <label class="chart-layer"><input type="checkbox" data-chart-layer="stop" checked>止损/保护轨</label>
                    ${bt.chart?.inSampleEnd ? `<span><i class="legend-dot oos"></i>样本外起点 ${esc(bt.chart.inSampleEnd)}</span>` : ''}
                  </div>
                </div>
                ${bt.chartLoading
                  ? '<div class="muted">正在按本批冻结参数补拉日 K 线与全量买卖点…</div>'
                  : bt.chart?.bars?.length
                    ? '<div class="kline-readout"></div><div class="kline-canvas"></div><div class="kline-attribution">Chart powered by TradingView Lightweight Charts™</div>'
                    : `<div class="hint">${esc(bt.chartError || '当前结果未附带日 K 线图，重新运行单标日 K 回测即可加载交互式买卖点 K 线图。')}</div>`}
              </div>` : ''}
            <div class="chart-wrap mt-12">
              <div class="chart-legend">
                <strong>${esc(chosenStrat.strategyName)} · 净值曲线</strong>
                <span><i class="legend-dot strat"></i>策略净值（期末 ¥${chosenStrat.finalEquity.toLocaleString()}）</span>
                <span><i class="legend-dot bench"></i>买入持有基准（${fmtPct(chosenStrat.benchmarkReturnPct)}）</span>
                ${chosenStrat.inSampleEnd ? `<span><i class="legend-dot oos"></i>虚线右侧为近 30% 样本外（${esc(chosenStrat.inSampleEnd)} 起）</span>` : ''}
                ${chosenStrat.openPosition ? `<span class="badge warn">当前持仓中：${chosenStrat.openPosition.entryDate} @ ${chosenStrat.openPosition.entryPrice}</span>` : ''}
              </div>
              ${renderEquitySvg(chosenStrat.equityCurve, chosenStrat.inSampleEnd)}
            </div>

            <div class="section">
              <div class="section-header">
                <h3>${esc(chosenStrat.strategyName)} · 最近已平仓交易记录</h3>
                <span class="muted">最多展示最近 40 笔</span>
              </div>
              <div class="table-scroll">
                <table>
                  <thead><tr><th>买入日期</th><th>买入价(含滑点)</th><th>卖出日期</th><th>卖出价(含滑点)</th><th>持有天数</th><th>净收益率</th><th>净盈亏</th><th>卖出触发原因</th></tr></thead>
                  <tbody>
                    ${chosenStrat.trades.length ? chosenStrat.trades.map(t => `
                      <tr>
                        <td class="num">${esc(t.entryDate)}</td>
                        <td class="num">${fmtPrice(t.entryPrice)}</td>
                        <td class="num">${bt.chart?.bars?.length
                          ? '<button type="button" class="mini-btn" data-chart-trade="' + esc(t.exitDate) + '">' + esc(t.exitDate) + '</button>'
                          : esc(t.exitDate)}</td>
                        <td class="num">${fmtPrice(t.exitPrice)}</td>
                        <td class="num">${t.holdDays} 天</td>
                        <td class="num ${pctClass(t.returnPct)}"><strong>${fmtPct(t.returnPct)}</strong></td>
                        <td class="num ${pctClass(t.netPnl)}">${t.netPnl >= 0 ? '+' : ''}¥${t.netPnl}</td>
                        <td>${esc(t.reason)}</td>
                      </tr>`).join('') : '<tr><td colspan="8" class="empty">该策略在所选区间内未产生已平仓交易</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>` : ''}
        ` : `<div class="empty mt-8">点击上方任意自选标的/ETF，或输入任意 A 股/ETF 代码后点击「对比 ${dailyCount} 套日K策略」，即可横向对比全部 ${dailyCount} 套策略（含大盘量价共振、量价均值回归、宽卖严买 V3 等），并一键绑定最优策略到实盘。</div>`}
      </div>
    </section>` : ''}

    ${activeTab === 'rotation' ? `
    <section class="section">
      <div class="section-header">
        <div>
          <h2>主流 18 只行业 ETF 轮动雷达 ${infoTip('radar', '行业 ETF 轮动雷达')}</h2>
          <p>${radar?.error ? esc(radar.error) : radar ? `已核验 ${radar.rankedCount}/${radar.poolSize ?? 18} 只 ETF · 更新时间 ${fmtTime(radar.capturedAt)}` : '一键扫描宽基 + 热门赛道 18 只高流动性 ETF，发现当下最强主线与由弱转强板块'}</p>
        </div>
        <button class="primary" id="btn-scan-radar">立即扫描 18 只主线 ETF</button>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>排名</th><th>ETF / 赛道</th><th>现价</th><th>当日</th><th>5日动量</th><th>HMM 状态 ${infoTip('hmm', 'HMM 状态')}</th><th>RSRS ${infoTip('rsrs', 'RSRS')}</th><th>卡尔曼速度 ${infoTip('kalman', '卡尔曼滤波')}</th><th>轮动分</th><th>快捷操作</th></tr></thead>
          <tbody>
            ${radar?.all?.length ? radar.all.map((etf, idx) => `
              <tr>
                <td class="num"><strong>#${idx + 1}</strong></td>
                <td><strong>${esc(etf.name)}</strong> <span class="muted">${esc(etf.code)} · ${esc(etf.sector)}</span>${etf.turningStrong ? ' <span class="badge buy">由弱转强</span>' : ''}</td>
                <td class="num">${fmtPrice(etf.price)}${etf.dailyKlineAligned === false ? `<br><small>${esc(etf.quoteDate)} 收盘</small>` : ''}</td>
                <td class="num ${pctClass(etf.pctChange)}">${fmtPct(etf.pctChange)}</td>
                <td class="num ${pctClass(etf.ret5d)}">${fmtPct(etf.ret5d)}</td>
                <td><span class="badge ${etf.regime === 'trend_up' ? 'buy' : etf.regime === 'downtrend' ? 'sell' : 'warn'}">${esc(etf.regimeLabel)}</span></td>
                <td class="num">${etf.rsrs ?? '--'}</td>
                <td class="num">${etf.kalmanVel != null ? `${etf.kalmanVel >= 0 ? '+' : ''}${etf.kalmanVel}%` : '--'}</td>
                <td class="num"><strong class="${scoreColor(etf.radarScore)}">${etf.radarScore}</strong></td>
                <td>
                  <div class="actions">
                    <button type="button" class="small" data-radar-bt="${esc(etf.code)}">回测</button>
                    <button type="button" class="small" data-radar-watch="${esc(etf.code)}" data-radar-name="${esc(etf.name)}">加自选</button>
                  </div>
                </td>
              </tr>`).join('') : `<tr><td colspan="10" class="empty">${radar?.capturedAt ? `上次成功扫描于 ${fmtTime(radar.capturedAt)}。当前暂无有效排名。` : '暂无有效排名，请重新扫描。'}</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section" id="bt-rotation-section">
      <div class="section-header">
        <div>
          <h2>18 只 ETF 极简轮动历史回测（Top 1 · 5 日调仓）${infoTip('etfRotation', '18 只 ETF 极简轮动')}</h2>
          <p>独立参数区（不依赖单标的代码）：20日平滑动量（斜率×R²）选 Top 1，弱市清仓转现金，对比沪深300与零前视等权基准</p>
        </div>
      </div>
      <div class="section-body">
        <form id="rot-form" class="bt-bar mb-8" novalidate>
          <label>回测周期
            <select id="rot-days-select" name="days" aria-label="轮动回测周期">
              ${[180, 300, 500].map(d => `<option value="${d}" ${(rp.days || state.rotationDays || 300) === d ? 'selected' : ''}>近 ${d} 交易日</option>`).join('')}
            </select>
          </label>
          <label>初始资金（元）
            <input name="initialCapital" type="number" min="10000" max="100000000" step="any" value="${esc(rp.initialCapital)}" placeholder="默认 100000">
          </label>
          <button type="submit" class="primary" id="btn-run-rotation" ${backtestBusy(state) || state.offline ? 'disabled' : ''}>${state.rotationRunning ? '轮动回测中…' : '运行 18 只 ETF 轮动回测'}</button>
          <details class="cost-fold" data-detail-id="rot-cost-fold">
            <summary>轮动交易费用参数（默认继承设置：佣金万${defaultWan} · 最低 ¥${defaultMin}${defaultMin === 0 ? ' 免五' : ''} · 滑点 ${defaultSlip}%）</summary>
            <div class="cost-fold-grid">
              <label>单边佣金（万分之）
                <input name="commissionWan" type="number" min="0" max="100" step="any" value="${esc(rp.commissionWan)}" placeholder="默认 ${defaultWan}">
              </label>
              <label>最低佣金（元，0=免五）
                <input name="minCommission" type="number" min="0" max="50" step="any" value="${esc(rp.minCommission ?? '')}" placeholder="默认 ${defaultMin}">
              </label>
              <label>单边滑点（%）
                <input name="slippagePct" type="number" min="0" max="3" step="any" value="${esc(rp.slippagePct)}" placeholder="默认 ${defaultSlip}">
              </label>
            </div>
          </details>
        </form>
        ${state.rotationResult ? (() => {
          const rot = state.rotationResult;
          const m = rot.metrics;
          const b = rot.benchmarks;
          const cov = rot.coverage;
          return `
            <div class="bt-diagnosis">
              <strong>轮动回测区间：${esc(rot.period.startDate)} ~ ${esc(rot.period.endDate)}</strong>（共 ${rot.period.tradingDays} 交易日 · 样本外起点 ${esc(rot.period.inSampleEnd)} · 可用 ETF ${cov.usableEtfCount}/${cov.poolSize} · 佣金万${+(rot.costs.commissionRate * 10000).toFixed(4)} / 最低 ¥${rot.costs.minCommission}）
              ${rot.currentSuggestion?.reason ? '<div class="hint mt-4">末日决定 · ' + esc(rot.currentSuggestion.reason) + '</div>' : ''}
              ${rot.terminatedReason ? `<div class="hint mt-4">提示：持仓 ${esc(rot.brokenCode)} 于 ${esc(rot.terminatedAt)} 发生未核验价格断层，正式净值与绩效已严格截止到 ${esc(rot.lastVerifiedDate)}。</div>` : ''}
              <div class="hint mt-4">空仓天数占比 ${m.cashDaysPct}% · 调仓次数 ${m.switchCount} 次 · 停牌/缺柱估值 ${cov.staleValuationDays} 天 · 选优暂停 ${cov.selectionPausedDays} 天 · 等权基准纳入 ${b.equalWeightIncludedCount} 只</div>
            </div>
            <dl class="stats mt-12">
              <div class="stat"><dt>轮动总收益</dt><dd class=" ${pctClass(m.totalReturnPct)}">${fmtPct(m.totalReturnPct)}</dd><small>样本外 ${fmtPct(m.oosReturnPct)}</small></div>
              <div class="stat"><dt>沪深300基准</dt><dd class=" ${b.hs300ReturnPct == null ? '' : pctClass(b.hs300ReturnPct)}">${b.hs300ReturnPct == null ? '--' : fmtPct(b.hs300ReturnPct)}</dd><small>超额 ${b.hs300ExcessReturnPct == null ? '--' : fmtPct(b.hs300ExcessReturnPct)}</small></div>
              <div class="stat"><dt>18只等权基准</dt><dd class=" ${b.equalWeightReturnPct == null ? '' : pctClass(b.equalWeightReturnPct)}">${b.equalWeightReturnPct == null ? '--' : fmtPct(b.equalWeightReturnPct)}</dd><small>超额 ${b.equalWeightExcessReturnPct == null ? '--' : fmtPct(b.equalWeightExcessReturnPct)}</small></div>
              <div class="stat"><dt>最大回撤 / 夏普</dt><dd class=" down">-${m.maxDrawdownPct}%</dd><small>夏普 ${m.sharpe} · 费用 ¥${m.totalFees}</small></div>
            </dl>
            <div class="kline-box mt-12" id="rot-chart-box">
              <div class="kline-head">
                <strong>轮动净值三线对比</strong>
                <div class="chart-legend">
                  <span><i class="legend-dot ma20"></i>ETF 极简轮动</span>
                  <span><i class="legend-dot ma60"></i>沪深300(510300)</span>
                  <span><i class="legend-dot vwap"></i>等权基准(${b.equalWeightIncludedCount}只)</span>
                </div>
              </div>
              <div class="kline-canvas"></div>
              <div class="kline-attribution">Chart powered by TradingView Lightweight Charts™</div>
            </div>
            <div class="table-scroll mt-12">
              <table>
                <thead><tr><th>日期</th><th>动作</th><th>原持仓</th><th>目标</th><th>说明</th></tr></thead>
                <tbody>
                  ${rot.rebalanceLogs.slice(0, 25).map(log => `
                    <tr>
                      <td class="num">${esc(log.date)}</td>
                      <td>${esc(log.action)}</td>
                      <td class="num">${esc(log.from || '现金')}</td>
                      <td class="num">${esc(log.to || '现金')}</td>
                      <td>${esc(log.reason)}</td>
                    </tr>`).join('') || '<tr><td colspan="5" class="empty">暂无调仓记录</td></tr>'}
                </tbody>
              </table>
            </div>`;
        })() : '<div class="empty">点击右上角「运行 18 只 ETF 轮动回测」，对比 Top 1 极简轮动策略与沪深 300 / 18 只等权基准的历史表现。</div>'}
      </div>
    </section>` : ''}
  `;

  workspace.querySelectorAll('[data-bt-tab]').forEach(btn => {
    btn.onclick = () => {
      saveBacktestDraft();
      state.backtestTab = btn.dataset.btTab;
      render();
    };
  });

  const klineBox = document.getElementById('bt-kline-box');
  destroyActiveCharts();
  if (klineBox && bt?.chart?.bars?.length && chosenStrat) {
    const mounted = mountBacktestKlineChart(klineBox, { chartData: bt.chart, strategyResult: chosenStrat });
    workspace.querySelectorAll('[data-chart-trade]').forEach(button => {
      button.disabled = !mounted;
      button.onclick = () => mounted?.focusDate(button.dataset.chartTrade);
    });
  }
  const rotChartBox = document.getElementById('rot-chart-box');
  if (rotChartBox && state.rotationResult?.equityCurve?.length) {
    const eq = state.rotationResult.equityCurve;
    mountEquityCompareChart(rotChartBox, {
      inSampleEnd: state.rotationResult.period.inSampleEnd,
      seriesList: [
        { color: '#2563eb', lineWidth: 2, data: eq.map(p => ({ time: p.date, value: p.equity })) },
        { color: '#d97706', lineWidth: 1.5, dashed: true, data: eq.filter(p => p.benchmark != null).map(p => ({ time: p.date, value: p.benchmark })) },
        { color: '#7c3aed', lineWidth: 1.5, dashed: true, data: eq.filter(p => p.equalWeight != null).map(p => ({ time: p.date, value: p.equalWeight })) }
      ]
    });
  }
  const rotDaysSel = document.getElementById('rot-days-select');
  if (rotDaysSel) {
    rotDaysSel.onchange = () => {
      state.rotationDays = Number(rotDaysSel.value) || 300;
      const rotForm = workspace.querySelector('#rot-form');
      if (rotForm) state.rotationParams = readBacktestParams(rotForm);
    };
  }
  const rotForm = document.getElementById('rot-form');
  if (rotForm) {
    rotForm.onsubmit = async e => {
      e.preventDefault();
      if (backtestBusy(state) || state.offline) return;
      if (!reportBacktestValidity(rotForm)) return;
      const rotDraft = readBacktestParams(rotForm);
      state.rotationParams = rotDraft;
      const days = rotDraft.days || state.rotationDays || 300;
      const params = backtestRequest(rotDraft);
      state.rotationDays = days;
      state.rotationRunning = true;
      render();
      try {
        state.rotationResult = await api('/api/rotation/backtest', {
          days,
          initialCapital: params.initialCapital,
          commissionRate: params.commissionRate,
          minCommission: params.minCommission,
          slippageRate: params.slippageRate
        });
        notify(`18 只 ETF 轮动回测完成（总收益 ${fmtPct(state.rotationResult.metrics.totalReturnPct)}）`);
      } catch (err) {
        if (err.status === 401) return;
        if (err.code === 'market_verification_required') await promptMarketVerification();
        notify(err.message, true);
      } finally {
        state.rotationRunning = false;
        if (state.view === 'backtest' || state.view === 'matrix') {
          saveBacktestDraft();
          render();
        }
      }
    };
  }

  const stScanBtn = document.getElementById('btn-st-scan');
  if (stScanBtn) stScanBtn.onclick = () => runAction('/api/scan/now', {}, '实时短线因子已刷新', { button: stScanBtn, busyText: '刷新中…' });
  const radarScanBtn = document.getElementById('btn-scan-radar');
  if (radarScanBtn) radarScanBtn.onclick = () => runAction('/api/radar/scan', {}, '18 只主流 ETF 轮动雷达已更新', { button: radarScanBtn, busyText: '扫描中…' });

  const btForm = document.getElementById('bt-form');
  const runPreset = (code, watchSecid = '') => {
    if (backtestBusy(state)) return;
    saveBacktestDraft();
    if (watchSecid) state.shortTermTargetKey = watchSecid;
    if (btForm) {
      btForm.elements.code.value = code;
      btForm.requestSubmit();
    } else {
      state.backtestParams = { ...state.backtestParams, code, timeframe: 'day' };
      state.backtestTab = 'single';
      state.pendingAutoBacktest = true;
      render();
    }
  };

  const openMatrixBtn = document.getElementById('btn-open-matrix');
  if (openMatrixBtn) openMatrixBtn.onclick = () => navigate('matrix');

  const sel = document.getElementById('st-target-select');
  if (sel) {
    sel.onchange = () => {
      state.shortTermTargetKey = sel.value;
      const picked = watchlist.find(w => w.secid === sel.value);
      if (btForm) state.backtestParams = readBacktestParams(btForm);
      if (picked) state.backtestParams.code = `${picked.market}${picked.code}`;
      render();
    };
  }
  workspace.querySelectorAll('[data-bt-sort]').forEach(btn => {
    btn.onclick = () => {
      const key = btn.dataset.btSort;
      if (key === 'default') {
        state.backtestSort = { key: 'default', dir: 'desc' };
      } else if (state.backtestSort.key === key) {
        state.backtestSort = { key, dir: state.backtestSort.dir === 'desc' ? 'asc' : 'desc' };
      } else {
        state.backtestSort = { key, dir: key === 'maxDrawdownPct' ? 'asc' : 'desc' };
      }
      if (btForm) state.backtestParams = readBacktestParams(btForm);
      render();
    };
  });
  workspace.querySelectorAll('[data-bt-strat]').forEach(row => {
    row.onclick = () => {
      if (btForm) state.backtestParams = readBacktestParams(btForm);
      state.selectedBacktestStrategy = row.dataset.btStrat;
      render();
    };
  });
  workspace.querySelectorAll('[data-bind-strat]').forEach(btn => {
    btn.onclick = async e => {
      e.stopPropagation();
      if (!canBindResult || state.backtestVersionsUnavailable || backtestBusy(state) ||
          state.offline || bt !== state.backtestResult) return;
      if (btForm) state.backtestParams = readBacktestParams(btForm);
      const strategy = btn.dataset.bindStrat;
      const targetResult = bt.results.find(result => result.strategyId === strategy);
      const bindingToken = targetResult?.bindingToken;
      if (!bindingToken) return;
      await runAction('/api/watchlist/strategy', {
        id: bt.watchId || undefined,
        decisionRevision: bt.watchId ? btWatchItem.decisionRevision : undefined,
        code: `${bt.symbol.market}${bt.symbol.code}`,
        kind: bt.symbol.kind,
        name: bt.name,
        historyVersion: bt.historyVersion,
        styleHistoryVersion: targetResult.styleHistoryVersion ?? bt.styleHistoryVersion ?? undefined,
        bindingRunId: bt.bindingRunId,
        bindingToken,
        strategy
      }, `已将 ${bt.name} 实盘策略绑定为「${strategyLabel(strategy)}」`, { button: btn, busyText: '绑定中…' });
    };
  });
  workspace.querySelectorAll('[data-bt-preset]').forEach(btn => {
    btn.onclick = () => runPreset(btn.dataset.btPreset, btn.dataset.btWatchSecid || '');
  });
  workspace.querySelectorAll('[data-radar-bt]').forEach(btn => {
    btn.onclick = () => runPreset(btn.dataset.radarBt);
  });
  workspace.querySelectorAll('[data-radar-watch]').forEach(btn => {
    btn.onclick = () => runAction('/api/watchlist/save', {
      code: btn.dataset.radarWatch,
      kind: 'etf',
      name: btn.dataset.radarName,
      enabled: true
    }, `已将 ${btn.dataset.radarName} 加入自选监控`, { button: btn, busyText: '添加中…' });
  });

  const tfSel = document.getElementById('bt-timeframe-select');
  if (tfSel) {
    tfSel.onchange = () => {
      if (btForm) state.backtestParams = readBacktestParams(btForm);
      render();
    };
  }
  /** 收尾时按当前视图重新核验行情，保留用户在途编辑的表单草稿。 */
  const finishBacktestOperation = async ({ historyChanged = false } = {}) => {
    state.backtestRunning = false;
    if (state.view === 'matrix' || (state.view === 'backtest' && historyChanged)) {
      await refresh(true);
    } else if (state.view === 'backtest') {
      saveBacktestDraft();
      render();
    }
  };
  const rebuildBtn = document.getElementById('btn-bt-rebuild');
  if (rebuildBtn && btForm) {
    if (state.pendingBacktestFocus) {
      state.pendingBacktestFocus = false;
      rebuildBtn.focus();
    }
    rebuildBtn.onclick = async () => {
      if (backtestBusy(state)) return;
      const params = readBacktestParams(btForm);
      const code = params.code.trim();
      if (!code) {
        notify('请先输入标的代码', true);
        return;
      }
      state.backtestParams = params;
      state.backtestResult = null;
      state.selectedBacktestStrategy = '';
      state.backtestRunning = true;
      render();
      try {
        const res = await api('/api/kline/rebuild', { code, period: params.timeframe });
        const staleRow = batch.rows.find(row => row.secid === res.symbol.secid);
        if (staleRow) staleRow.stale = true;
        const mSum = Object.entries(res.intradayRanges || {}).map(([period, range]) =>
          `${period} ${range.first} 至 ${range.last} 共 ${range.count} 根`).join(' / ');
        const dispute = res.unresolvedHoldingDisputeDate;
        const message = `已重建 ${res.symbol.code} 本地K线（日K ${res.dailyQfqCount} 根${mSum ? '，' + mSum : ''}）`;
        notify(dispute ? `${message}。${dispute} 日 K 仍待核验，吊灯保护线继续暂停。` : message, Boolean(dispute));
      } catch (err) {
        if (err.status === 401) return;
        notify(err.message, true);
        if (err.code === 'market_verification_required') await promptMarketVerification();
      } finally {
        await finishBacktestOperation({ historyChanged: true });
      }
    };
  }
  // 后台回测仍可更新同参数的矩阵行，单标详情归当前选中的标的。
  if (btForm) {
    btForm.onsubmit = async e => {
      e.preventDefault();
      if (backtestBusy(state)) return;
      if (!reportBacktestValidity(btForm)) return;
      const params = readBacktestParams(btForm);
      const request = backtestRequest(params);
      const previousDetail = state.backtestResult;
      const originalWatchlist = watchlist;
      state.backtestParams = params;
      state.backtestRunning = true;
      render();
      try {
        const res = await api('/api/backtest/run', { ...request, includeChart: (request.timeframe || 'day') === 'day' });
        const item = originalWatchlist.find(w => w.secid === res.symbol.secid);
        const currentForm = workspace.querySelector('#bt-form');
        const current = currentForm ? readBacktestParams(currentForm) : state.backtestParams;
        if (state.backtestResult === previousDetail && current.code.trim().toUpperCase() === request.code.toUpperCase() &&
            current.timeframe === request.timeframe) {
          state.backtestResult = { ...res, watchId: item?.id ?? null };
          state.selectedBacktestStrategy = res.bestStrategyId;
          state.backtestSort = { key: 'default', dir: 'desc' };
        }
        // 同步刷新对比矩阵中对应自选标的（若已存在且为日K模式）
        if ((res.timeframe || 'day') === 'day' && item && sameMatrixParameters(batch.params, request.days, res.costs)) {
          const idx = batch.rows.findIndex(r => r.watchId === item.id && r.secid === res.symbol.secid);
          if (idx >= 0) {
            batch.rows[idx] = {
              ...batch.rows[idx], name: res.name || batch.rows[idx].name,
              data: { ...res, results: res.results.map(strategy => ({ ...strategy })) },
              error: null, stale: false, atrStale: false
            };
            batch.updatedAt = new Date().toISOString();
          }
        }
        notify((res.historyCoverage?.canCompare ?? res.historyCoverage?.canRank) === false ? res.diagnosis
          : `回测完成：${res.name}（${res.timeframeLabel || '日K'} · ${res.period.tradingDays} 个交易日）`);
        if (res.verificationRequired) await promptMarketVerification();
      } catch (err) {
        if (err.status === 401) return;
        notify(err.message, true);
        if (err.code === 'market_verification_required') await promptMarketVerification();
      } finally {
        await finishBacktestOperation();
      }
    };
  }

  // 从大盘或自选列表点击「回测」跳转过来时自动触发一次单标回测
  if (state.pendingAutoBacktest && btForm) {
    state.pendingAutoBacktest = false;
    if (backtestBusy(state) || state.offline) return;
    queueMicrotask(() => {
      const activeForm = document.getElementById('bt-form');
      if (activeForm === btForm && state.view === 'backtest' && activeForm.elements.code.value.trim()) {
        activeForm.requestSubmit();
      }
    });
  }
}

/** 绑定矩阵操作，自动补图只为仍在查看的详情发起行情验证。 */
function bindMatrixActions({ workspace, state, api, notify, render, refresh, runAction, strategyLabel, promptMarketVerification, navigate, saveBacktestDraft, saveDraft }) {
  const batch = state.batchBacktest;
  const renderProgress = () => {
    if (state.view !== 'matrix') return;
    saveDraft();
    render();
  };
  /** 批量回测全部（或单只）自选标的并写入对比矩阵。 */
  const runBatchWatchlist = async (onlyWatchId = null) => {
    if (backtestBusy(state) || state.offline) return;
    if (!onlyWatchId && !workspace.querySelector('#matrix-form').reportValidity()) return;
    const params = onlyWatchId ? batch.params : matrixParameters(saveDraft(), state.data.settings);
    const { watchlist } = state.data;
    const enabled = watchlist.filter(w => w.enabled);
    const basePool = enabled.length ? enabled : watchlist;
    const targets = onlyWatchId ? watchlist.filter(w => w.id === onlyWatchId) : basePool;
    if (!targets.length) {
      notify(onlyWatchId ? '该标的已移出自选' : '请先添加自选标的后再批量回测', true);
      return;
    }
    const rowsById = new Map(onlyWatchId ? batch.rows.map(row => [row.watchId, row]) : []);
    if (!onlyWatchId) batch.batchId = (batch.batchId || 0) + 1;
    batch.running = true;
    batch.cancelled = false;
    batch.total = targets.length;
    batch.done = 0;
    batch.params = params;
    if (!onlyWatchId) batch.rows = [];
    renderProgress();

    let okCount = 0;
    let errCount = 0;
    let verificationNeeded = false;
    for (const item of targets) {
      if (batch.cancelled || state.sessionExpired) break;
      batch.currentName = `${item.name} (${item.code})`;
      renderProgress();
      try {
        const res = await api('/api/backtest/run', {
          ...params,
          code: `${item.market}${item.code}`,
          timeframe: 'day',
          includeChart: false
        });
        rowsById.set(item.id, {
          watchId: item.id,
          secid: item.secid,
          code: item.code,
          market: item.market,
          name: res.name || item.name,
          data: res,
          error: null,
          stale: false
        });
        verificationNeeded ||= res.verificationRequired === true;
        okCount++;
      } catch (err) {
        if (err.status === 401) break;
        if (err.code === 'market_verification_required') verificationNeeded = true;
        rowsById.set(item.id, {
          watchId: item.id,
          secid: item.secid,
          code: item.code,
          market: item.market,
          name: item.name,
          data: null,
          error: err.message || '回测失败',
          stale: false
        });
        errCount++;
      }
      batch.done += 1;
      batch.rows = state.data.watchlist.map(w => rowsById.get(w.id)).filter(Boolean);
      batch.updatedAt = new Date().toISOString();
      renderProgress();
    }

    batch.running = false;
    batch.currentName = '';
    if (state.sessionExpired) return;
    if (batch.cancelled) {
      notify(`已停止批量回测（已完成 ${batch.done}/${batch.total} 只）`);
    } else if (onlyWatchId) {
      notify(errCount ? `重测未完成：${rowsById.get(onlyWatchId)?.error}` : '单标矩阵数据已更新', errCount > 0);
    } else {
      notify(`自选全算法矩阵生成完成：成功 ${okCount} 只${errCount ? `，失败 ${errCount} 只` : ''}`, errCount > 0 && okCount === 0);
    }
    if (verificationNeeded) await promptMarketVerification();
    if (state.view === 'matrix') {
      renderProgress();
      await refresh(true);
    } else if (state.view === 'backtest') {
      saveBacktestDraft();
      render();
    }
  };

  document.getElementById('btn-batch-watchlist')?.addEventListener('click', () => runBatchWatchlist(null));
  document.getElementById('btn-batch-cancel')?.addEventListener('click', () => {
    batch.cancelled = true;
    notify('正在等待当前标的完成后停止批量回测…');
  });
  workspace.querySelectorAll('[data-matrix-mode]').forEach(btn => {
    btn.onclick = () => {
      batch.highlightMode = btn.dataset.matrixMode;
      renderProgress();
    };
  });
  workspace.querySelectorAll('[data-matrix-retry]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      runBatchWatchlist(btn.dataset.matrixRetry);
    };
  });
  workspace.querySelectorAll('[data-matrix-inspect-secid]').forEach(cell => {
    cell.onclick = () => {
      const row = batch.rows.find(r => r.secid === cell.dataset.matrixInspectSecid);
      if (!row?.data) return;
      saveDraft();
      const targetBatchId = batch.batchId;
      const frozenParams = batch.params ? { ...batch.params } : matrixParameters(state.matrixParams, state.data.settings);
      const needsChart = !row.data.chart && !row.stale && !state.offline;
      state.backtestParams = { ...state.backtestParams, code: `${row.market}${row.code}`, timeframe: 'day' };
      state.shortTermTargetKey = row.secid;
      const detail = {
        ...row.data,
        results: row.data.results?.map(strategy => ({ ...strategy })),
        watchId: row.watchId,
        matrixBatchId: targetBatchId,
        stale: row.stale,
        chartLoading: needsChart,
        chartError: '',
        ...(row.stale ? { canBind: false, historyVersion: null } : {})
      };
      state.backtestResult = detail;
      state.selectedBacktestStrategy = cell.dataset.matrixInspectStrat;
      state.backtestTab = 'single';
      navigate('backtest');
      document.getElementById('bt-detail-anchor')?.scrollIntoView({ behavior: 'smooth', block: 'start' });

      if (needsChart) {
        const seq = ++chartBackfillSequence;
        const original = row.data;
        const sameRow = () => seq === chartBackfillSequence && batch.batchId === targetBatchId &&
          batch.rows.includes(row) && row.data === original;
        const activeDetail = () => state.view === 'backtest' && state.backtestResult === detail && !state.sessionExpired;
        const repaint = () => {
          if (!activeDetail()) return;
          saveBacktestDraft();
          render();
        };
        let verificationRequired = false;
        api('/api/backtest/run', {
          ...frozenParams,
          code: row.market + row.code,
          timeframe: 'day',
          includeChart: true
        }).then(res => {
          detail.chartLoading = false;
          verificationRequired = res.verificationRequired === true;
          if (!sameRow()) {
            detail.chartError = '矩阵批次已更新，请重新打开该行';
            repaint();
            return;
          }
          if (!res.snapshotVersion || res.snapshotVersion !== original.snapshotVersion) {
            detail.chartError = '行情、基准或费用已变化，请重新回测后查看图表';
            if (original.historyVersion && res.historyVersion === original.historyVersion) {
              if (original.styleHistoryVersion && original.styleHistoryVersion !== res.styleHistoryVersion) {
                row.atrStale = true;
                invalidateAtrBacktest(original);
                invalidateAtrBacktest(detail);
              }
            } else {
              row.stale = true;
              detail.stale = true;
              for (const result of [original, detail]) {
                result.canBind = false;
                result.historyVersion = null;
                result.styleHistoryVersion = null;
              }
            }
            repaint();
            return;
          }
          const byId = new Map((res.results || []).map(strategy => [strategy.strategyId, strategy]));
          for (const result of [original, detail]) {
            result.chart = res.chart;
            for (const strategy of result.results ?? []) {
              const fresh = byId.get(strategy.strategyId);
              if (fresh) {
                strategy.markers = fresh.markers;
                strategy.stopTrack = fresh.stopTrack;
              }
            }
          }
          repaint();
        }).catch(err => {
          detail.chartLoading = false;
          detail.chartError = err?.message || 'K 线图补拉失败';
          verificationRequired = err?.code === 'market_verification_required';
          repaint();
        }).finally(async () => {
          if (verificationRequired && sameRow() && activeDetail() && !state.offline) await promptMarketVerification();
        });
      }
    };
  });
  workspace.querySelectorAll('[data-matrix-bind-secid]').forEach(btn => {
    btn.onclick = async e => {
      e.stopPropagation();
      const row = batch.rows.find(r => r.secid === btn.dataset.matrixBindSecid);
      const watch = state.data.watchlist.find(item => item.id === row?.watchId && item.secid === row.secid && item.enabled);
      const btData = row?.data;
      const strategy = btn.dataset.matrixBindStrat;
      const targetResult = btData?.results.find(result => result.strategyId === strategy);
      const bindingToken = targetResult?.bindingToken;
      if (!watch || !btData?.canBind || !btData.historyVersion || row.stale || state.backtestVersionsUnavailable ||
          backtestBusy(state) || state.offline || !bindingToken) return;
      await runAction('/api/watchlist/strategy', {
        id: watch.id,
        decisionRevision: watch.decisionRevision,
        code: `${btData.symbol.market}${btData.symbol.code}`,
        kind: btData.symbol.kind,
        name: btData.name,
        historyVersion: btData.historyVersion,
        styleHistoryVersion: targetResult.styleHistoryVersion ?? btData.styleHistoryVersion ?? undefined,
        bindingRunId: btData.bindingRunId,
        bindingToken,
        strategy
      }, `已将 ${btData.name} 实盘策略绑定为「${strategyLabel(strategy)}」`, { button: btn, busyText: '绑定中…' });
    };
  });

}

/** 独立矩阵页，按本批参数回测并通过单标工作台查看交易明细。 */
export function renderBacktestMatrix(context) {
  const { workspace, state, strategyLabel } = context;
  const { watchlist } = state.data;
  const batch = state.batchBacktest;
  const draft = state.matrixParams;
  const offline = state.offline;
  const versionsUnavailable = offline || state.backtestVersionsUnavailable;
  const scrollLeft = workspace.querySelector('#bt-matrix-section .table-scroll')?.scrollLeft;
  workspace.innerHTML = `
    <div class="page-heading"><div><h1>回测矩阵</h1></div></div>
    <section class="section"><div class="section-body">
      <form id="matrix-form" class="bt-bar">
        <label>历史交易日数
          <select name="days">${[180, 300, 500].map(days => `<option value="${days}" ${draft.days === days ? 'selected' : ''}>近 ${days} 交易日</option>`).join('')}</select>
        </label>
        <label>初始资金（元）<input name="initialCapital" type="number" min="10000" max="100000000" step="any" value="${esc(draft.initialCapital)}" placeholder="默认 100000"></label>
        <label>单边佣金（万分之）<input name="commissionWan" type="number" min="0" max="100" step="any" value="${esc(draft.commissionWan)}" placeholder="默认 ${+((state.data.settings?.tradingCosts?.commissionRate ?? 0.00025) * 10000).toFixed(4)}"></label>
        <label>最低佣金（元，0=免五）<input name="minCommission" type="number" min="0" max="50" step="any" value="${esc(draft.minCommission ?? '')}" placeholder="默认 ${state.data.settings?.tradingCosts?.minCommission ?? 5}"></label>
        <label>滑点（%）<input name="slippagePct" type="number" min="0" max="3" step="any" value="${esc(draft.slippagePct)}" placeholder="默认 ${+((state.data.settings?.tradingCosts?.slippageRate ?? 0.001) * 100).toFixed(4)}"></label>
      </form>
    </div></section>
    ${renderMatrixSection({ watchlist, batch, strategyLabel, offline, running: backtestBusy(state), versionsUnavailable })}
  `;
  const form = workspace.querySelector('#matrix-form');
  const table = workspace.querySelector('#bt-matrix-section .table-scroll');
  if (table && scrollLeft) table.scrollLeft = scrollLeft;
  form.onsubmit = event => event.preventDefault();
  const saveDraft = () => {
    const activeForm = workspace.querySelector('#matrix-form');
    if (activeForm) state.matrixParams = readBacktestParams(activeForm);
    return state.matrixParams;
  };
  bindMatrixActions({ ...context, saveDraft });
}

function rBreakerStateLabel(code) {
  const map = {
    breakout_buy: '突破买点',
    breakout_sell: '破位卖点',
    reversal_sell: '冲高反转卖',
    reversal_buy: '探底反转买',
    near_sell_setup: '观察卖区',
    near_buy_setup: '观察买区',
    range: '区间观察'
  };
  return map[code] || '--';
}

function dualThrustStateLabel(code) {
  const map = { break_up: '上破通道', break_down: '下破通道', inside: '通道内' };
  return map[code] || '--';
}

function fmtAxisMoney(v) {
  const abs = Math.abs(v);
  if (abs >= 1e8) return `¥${(v / 1e8).toFixed(2)}亿`;
  if (abs >= 1e5) return `¥${(v / 1e4).toFixed(1)}万`;
  return `¥${Math.round(v).toLocaleString()}`;
}

function renderEquitySvg(curve = [], inSampleEnd = '') {
  if (curve.length < 2) return '<div class="empty">净值数据点不足</div>';
  const w = 860, h = 230, padL = 74, padR = 16, padT = 18, padB = 28;
  const values = curve.flatMap(p => [p.equity, p.benchmark]);
  const minV = Math.min(...values);
  const maxV = Math.max(...values);
  const span = Math.max(1, maxV - minV);
  const xAt = i => +(padL + (i / (curve.length - 1)) * (w - padL - padR)).toFixed(1);
  const yAt = v => +(padT + (1 - (v - minV) / span) * (h - padT - padB)).toFixed(1);

  const stratPts = curve.map((p, i) => `${xAt(i)},${yAt(p.equity)}`).join(' ');
  const benchPts = curve.map((p, i) => `${xAt(i)},${yAt(p.benchmark)}`).join(' ');
  const midV = (minV + maxV) / 2;

  let splitIdx = -1;
  if (inSampleEnd) {
    for (let i = 0; i < curve.length; i++) {
      const d = curve[i].day ?? curve[i].date;
      if (d && d <= inSampleEnd) splitIdx = i;
    }
  }
  const hasSplit = splitIdx > 0 && splitIdx < curve.length - 1;
  const splitX = hasSplit ? xAt(splitIdx) : null;
  const oosWidth = hasSplit ? +(w - padR - splitX).toFixed(1) : 0;

  return `
    <svg class="equity-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="策略与基准净值曲线">
      ${hasSplit ? `<rect class="svg-oos-band" x="${splitX}" y="${padT}" width="${oosWidth}" height="${h - padT - padB}" />` : ''}
      <line class="svg-grid" x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" />
      <line class="svg-grid" x1="${padL}" y1="${yAt(midV)}" x2="${w - padR}" y2="${yAt(midV)}" />
      <line class="svg-grid" x1="${padL}" y1="${h - padB}" x2="${w - padR}" y2="${h - padB}" />
      ${hasSplit ? `
        <line class="svg-split-line" x1="${splitX}" y1="${padT}" x2="${splitX}" y2="${h - padB}" />
        <text class="svg-split-label" x="${Math.min(splitX + 5, w - padR - 72)}" y="${padT + 12}">样本外 30%</text>` : ''}
      <text class="svg-label" x="4" y="${padT + 4}">${esc(fmtAxisMoney(maxV))}</text>
      <text class="svg-label" x="4" y="${yAt(midV) + 4}">${esc(fmtAxisMoney(midV))}</text>
      <text class="svg-label" x="4" y="${h - padB + 4}">${esc(fmtAxisMoney(minV))}</text>
      <text class="svg-label" x="${padL}" y="${h - 6}">${esc(curve[0].date)}</text>
      ${hasSplit ? `<text class="svg-label" x="${Math.max(padL + 60, Math.min(splitX - 30, w - padR - 140))}" y="${h - 6}">${esc(inSampleEnd)}</text>` : ''}
      <text class="svg-label" x="${w - padR - 68}" y="${h - 6}">${esc(curve[curve.length - 1].date)}</text>
      <polyline class="svg-bench" points="${benchPts}" />
      <polyline class="svg-strat" points="${stratPts}" />
    </svg>`;
}
