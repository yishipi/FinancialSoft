import { api as request, bootstrapSession } from './api.js';
import { createDialogs } from './dialogs.js';
import { esc } from './format.js';
import { renderDashboard } from './views/dashboard.js';
import { renderWatchlist } from './views/watchlist.js';
import { readBacktestParams, renderBacktest } from './views/backtest.js';
import { renderSignals } from './views/signals.js';
import { renderSandboxes } from './views/sandboxes.js';
import { renderSettings } from './views/settings.js';

const workspace = document.getElementById('workspace');
const connection = document.querySelector('.connection');
const connectionText = document.getElementById('connection-text');
const notice = document.getElementById('notice');
const editor = document.getElementById('editor');
const editorForm = document.getElementById('editor-form');
const editorTitle = document.getElementById('editor-title');
const editorFields = document.getElementById('editor-fields');
const editorError = document.getElementById('editor-error');

const state = {
  view: 'dashboard',
  signalFilter: 'all',
  data: null,
  offline: false,
  sessionExpired: false,
  renderedOffline: false,
  refreshingView: false,
  dialogSubmit: null,
  shortTermTargetKey: '',
  backtestResult: null,
  selectedBacktestStrategy: '',
  backtestRunning: false,
  backtestParams: {
    code: null,
    timeframe: 'day',
    days: 300,
    initialCapital: 100000,
    commissionWan: 2.5,
    slippagePct: 0.1
  }
};

let noticeTimer;
let refreshSequence = 0;
let dialogHealthSequence = 0;
let renderedView;
let lastRenderedBacktestHealth = null;
const expandedDetails = new Set();

function updateConnectionText(data) {
  const sc = data.scanner;
  const gwMode = data.marketGateway?.mode;
  const modeTag = gwMode === 'gateway' ? ' · 纯网关' : gwMode === 'hybrid' ? ' · 混合网关' : '';
  connectionText.textContent = sc.scanning
    ? `正在扫描行情…${modeTag}`
    : `${sc.enabled ? '自动扫描已开启' : '自动扫描已暂停'} · ${sc.session.label}${modeTag}`;
}

function backtestHealthKey(data) {
  return JSON.stringify([data?.scanner.marketDataError, data?.scanner.marketDecisionError, data?.scanner.targetDataErrors,
    data?.scanner.radarError, data?.currentMarketSignal?.capturedAt, data?.radar?.capturedAt, data?.radar?.rankedCount,
    data?.latestSignals?.[state.shortTermTargetKey]?.capturedAt,
    data?.watchlist?.map(item => [item.secid, item.id, item.name, item.enabled, item.decisionRevision, item.preferredStrategy])]);
}

/** 所有视图和弹窗共享授权失效处理。 */
async function api(...args) {
  try {
    return await request(...args);
  } catch (error) {
    if (error.status === 401) {
      noteConnectionFailure(error);
      if (editor.open) editor.close();
      render();
    }
    throw error;
  }
}

function notify(message, isError = false) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.className = `notice${isError ? ' error' : ''}`;
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4200);
}

const views = {
  dashboard: renderDashboard,
  watchlist: renderWatchlist,
  backtest: renderBacktest,
  signals: renderSignals,
  sandboxes: renderSandboxes,
  settings: renderSettings
};
const dialogs = createDialogs({ editor, editorForm, editorTitle, editorFields, editorError, state, api, notify, strategyLabel });
const viewContext = { workspace, state, api, notify, strategyLabel, runAction, render, refresh, navigate, promptMarketVerification, ...dialogs };

/** 已缓存的账本可以继续查看，断线会撤下实时行情并保留回测表单。 */
async function refresh(silent = false, healthOnly = false, savedSettingsForm = null) {
  if (state.sessionExpired) return;
  const sequence = ++refreshSequence;
  try {
    const data = await api('/api/state', undefined, { signal: AbortSignal.timeout(6000) });
    if (sequence !== refreshSequence || state.sessionExpired) return;
    const wasOffline = state.offline;
    state.data = data;
    state.offline = false;
    connection.classList.add('online');
    updateConnectionText(state.data);
    if (editor.open) {
      dialogs.checkPositionPrefill(state.data);
      return;
    }
    const invalidated = await refreshBacktestVersion(false);
    if (sequence !== refreshSequence || state.sessionExpired || editor.open) return;
    const wasRefreshingView = state.refreshingView;
    state.refreshingView = false;
    if (healthOnly && state.view === 'backtest' && !invalidated) {
      if (renderedView === 'backtest' && !wasRefreshingView && !state.renderedOffline && !wasOffline &&
          lastRenderedBacktestHealth === backtestHealthKey(state.data)) return;
    }
    const form = document.getElementById('bt-form');
    if (form) state.backtestParams = readBacktestParams(form);
    render({ refreshSettings: savedSettingsForm?.isConnected === true });
  } catch (error) {
    if (sequence !== refreshSequence || state.sessionExpired) return;
    noteConnectionFailure(error);
    if (editor.open) {
      dialogs.checkPositionPrefill(null);
      return;
    }
    const needsRender = state.refreshingView || !state.renderedOffline || state.sessionExpired;
    state.refreshingView = false;
    if (state.data || state.sessionExpired) {
      if (!needsRender) return;
      const form = document.getElementById('bt-form');
      if (form) state.backtestParams = readBacktestParams(form);
      render();
    } else if (!silent) {
      workspace.setAttribute('aria-busy', 'false');
      workspace.innerHTML = `<div class="section"><div class="section-body"><h2>连接未就绪</h2><p class="muted mt-8">${esc(error.message)}</p></div></div>`;
    }
  }
}

/** 授权失效需要重新打开控制台，服务断线仍然可以自动重连。 */
function noteConnectionFailure(error) {
  state.offline = true;
  if (error.status === 401) state.sessionExpired = true;
  connection.classList.remove('online');
  connectionText.textContent = state.sessionExpired ? '控制台授权已失效'
    : error.code === 'invalid_config_file' ? error.message : '未连接本机服务';
}

/** 弹窗只更新连接和预填价状态，轮询期间保留所有表单输入。 */
async function refreshDialogHealth() {
  const sequence = ++dialogHealthSequence;
  const form = editorFields.firstElementChild;
  const stillActive = () => editor.open && editorFields.firstElementChild === form && sequence === dialogHealthSequence;
  try {
    const health = await api('/api/state?health=1', undefined, { signal: AbortSignal.timeout(5000) });
    if (!stillActive()) return false;
    state.offline = false;
    connection.classList.add('online');
    updateConnectionText(health);
    return dialogs.checkPositionPrefill(health);
  } catch (error) {
    if (!stillActive()) return false;
    noteConnectionFailure(error);
    return dialogs.checkPositionPrefill(null);
  }
}

/** 清除已变化或失效的日线、分钟回测，并保留正编辑的输入。 */
async function refreshBacktestVersion(rerender = true) {
  const result = state.backtestResult;
  if (state.offline || !result?.historyVersion || state.backtestRunning) return;
  const query = new URLSearchParams({ code: `${result.symbol.market}${result.symbol.code}`, timeframe: result.timeframe || 'day' });
  const version = await api(`/api/backtest/version?${query}`, undefined, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!version || state.backtestRunning || state.backtestResult !== result || version.historyVersion === result.historyVersion) return;
  const form = document.getElementById('bt-form');
  if (form) state.backtestParams = readBacktestParams(form);
  state.backtestResult = null;
  state.selectedBacktestStrategy = '';
  notify('行情已更新或失效，请重新运行回测');
  if (rerender) render();
  return true;
}

function applyDynamicStyles() {
  workspace.querySelectorAll('.bar-fill[data-width]').forEach(el => {
    const pct = Math.max(0, Math.min(100, Number(el.dataset.width) || 0));
    el.style.width = `${pct}%`;
  });
}

function render({ refreshSettings = false } = {}) {
  workspace.setAttribute('aria-busy', 'false');
  document.querySelectorAll('nav button').forEach(btn => {
    if (btn.dataset.view === state.view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  if (state.sessionExpired) {
    workspace.innerHTML = '<div class="section"><div class="section-body"><h2>控制台授权已失效</h2><p>请从托盘或服务终端重新打开控制台。</p></div></div>';
    return;
  }
  if (state.refreshingView) {
    renderedView = null;
    workspace.setAttribute('aria-busy', 'true');
    workspace.innerHTML = '<p class="muted">正在核验最新行情…</p>';
    return;
  }
  if (!state.data) return;
  if (state.view === 'settings' && renderedView === 'settings' && !refreshSettings) return;
  renderedView = state.view;
  state.renderedOffline = state.offline;
  views[state.view]?.(viewContext);
  lastRenderedBacktestHealth = state.view === 'backtest' ? backtestHealthKey(state.data) : null;
  workspace.querySelectorAll('details[data-detail-id]').forEach(details => {
    details.open = expandedDetails.has(details.dataset.detailId);
  });
  applyDynamicStyles();
}

/** 操作成功通常同步页面，配置探测期间保留表单草稿。 */
async function runAction(path, body, okMsg, { refreshAfter = true } = {}) {
  const settingsForm = path === '/api/settings/save' ? workspace.querySelector('form') : null;
  try {
    const result = await api(path, body);
    const paused = result?.levels?.dataPausedReason || result?.errors?.[0]?.error;
    notify(typeof okMsg === 'function' ? okMsg(result) : paused || okMsg, Boolean(paused));
    if (result?.levels?.verificationRequired || result?.errors?.some?.(item => item.verificationRequired)) {
      await promptMarketVerification();
    }
    if (refreshAfter) await refresh(true, false, settingsForm);
  } catch (error) {
    if (error.status === 401) return;
    notify(error.message, true);
    if (error.code === 'market_verification_required') await promptMarketVerification();
    if (refreshAfter && ['watch_revision_changed', 'data_unavailable', 'market_verification_required', 'scorecard_history_changed']
      .includes(error.code)) await refresh(true);
    if (error.code === 'backtest_history_changed' && state.backtestResult?.historyVersion === body.historyVersion) {
      state.backtestResult = null;
      state.selectedBacktestStrategy = '';
      render();
    }
  }
}

/** 只有用户确认后才打开供应商的浏览器验证页。 */
async function promptMarketVerification() {
  if (!confirm('腾讯行情要求浏览器验证。是否打开东方财富主沙盒？完成验证后请关闭该 Chrome 窗口，再发起扫盘。')) return;
  try {
    await api('/api/sandboxes/verify', {});
    notify('请在 Chrome 窗口完成验证，关闭窗口后重新扫盘');
  } catch (error) {
    if (error.status === 401) return;
    notify(error.message, true);
  }
}

function strategyLabel(id) {
  return state.data.strategies.labels[id] || id;
}

/** 从设置页离开后，所有实时视图共用同一次行情核验。 */
function navigate(view) {
  if (state.view === view) return;
  const backtestForm = state.view === 'backtest' && document.getElementById('bt-form');
  if (backtestForm) state.backtestParams = readBacktestParams(backtestForm);
  const fromSettings = state.view === 'settings';
  const alreadyRefreshing = state.refreshingView;
  state.view = view;
  if (view === 'settings') ++refreshSequence;
  state.refreshingView = view !== 'settings' && !state.sessionExpired && (fromSettings || alreadyRefreshing);
  render();
  if (state.refreshingView) {
    if (!alreadyRefreshing) void refresh();
  } else if (view === 'backtest') {
    void refreshBacktestVersion();
  }
}

document.querySelectorAll('nav button').forEach(btn => {
  btn.onclick = () => navigate(btn.dataset.view);
});

workspace.addEventListener('toggle', event => {
  const details = event.target;
  const id = details.dataset?.detailId;
  if (!id || !details.isConnected) return;
  if (details.open) expandedDetails.add(id);
  else expandedDetails.delete(id);
}, true);

editor.querySelector('.close').onclick = () => editor.close();
editor.querySelector('.cancel').onclick = () => editor.close();
editor.addEventListener('close', () => {
  if (editor.open) return;
  if (state.offline) render();
  void refresh(true);
});
editorForm.onsubmit = async event => {
  event.preventDefault();
  const submitDialog = state.dialogSubmit;
  const stillActive = () => editor.open && state.dialogSubmit === submitDialog;
  editorError.hidden = true;
  const submit = document.getElementById('editor-submit');
  submit.disabled = true;
  try {
    if (dialogs.hasAutomaticPositionPrice() && !await refreshDialogHealth()) return;
    if (!stillActive() || !editorForm.reportValidity()) return;
    if (submitDialog) await submitDialog();
    if (stillActive()) editor.close();
  } catch (err) {
    if (!stillActive()) return;
    if (err.code === 'position_prefill_expired') dialogs.checkPositionPrefill(null);
    editorError.textContent = err.message;
    editorError.hidden = false;
    if (err.code === 'watch_revision_changed') await refresh(true);
  } finally {
    if (stillActive() || !editor.open) submit.disabled = false;
  }
};

// 启动并每 8 秒自动同步后台实时扫描结果
(async () => {
  try {
    await bootstrapSession();
    await refresh();
    setInterval(() => {
      if (state.sessionExpired) return;
      if (editor.open) {
        if (!document.getElementById('editor-submit').disabled) void refreshDialogHealth();
        return;
      }
      if (state.view === 'settings') return;
      if (state.view === 'backtest') void refresh(true, true);
      else void refresh(true);
    }, 8000);
  } catch (error) {
    state.sessionExpired = true;
    state.offline = true;
    connection.classList.remove('online');
    connectionText.textContent = '控制台未授权';
    workspace.setAttribute('aria-busy', 'false');
    workspace.innerHTML = `<div class="section"><div class="section-body"><h2>控制台未授权</h2><p class="muted mt-8">${esc(error.message)}</p></div></div>`;
  }
})();
