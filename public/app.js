import { createApi, createTransport } from './api.js';
import { createDialogs } from './dialogs.js';
import { esc, fmtTime } from './format.js';
import { renderDashboard } from './views/dashboard.js';
import { currentWatchSignal, formatIntelError, hasWatchIssue, watchSignalPauseReason } from './views/shared.js';
import { renderPositions, renderWatchlist } from './views/watchlist.js';
import { backtestBusy, invalidateAtrBacktest, readBacktestParams, renderBacktest, renderBacktestMatrix, renderRotationBacktest } from './views/backtest.js';
import { destroyActiveCharts } from './components/klineChart.js';
import { renderSignals } from './views/signals.js';
import { renderSandboxes } from './views/sandboxes.js';
import { renderSettings } from './views/settings.js';

const workspace = document.getElementById('workspace');
const connection = document.querySelector('.connection');
const connectionText = document.getElementById('connection-text');
const notice = document.getElementById('notice');
const noticeClose = document.createElement('button');
noticeClose.type = 'button';
noticeClose.className = 'notice-close';
noticeClose.setAttribute('aria-label', '关闭提示');
const floatingTip = document.getElementById('floating-tip');
const editor = document.getElementById('editor');
const editorForm = document.getElementById('editor-form');
const editorTitle = document.getElementById('editor-title');
const editorFields = document.getElementById('editor-fields');
const editorError = document.getElementById('editor-error');
const offlineStatus = document.getElementById('offline-status');
const scanPulse = document.getElementById('scan-pulse');
const archivePulse = document.getElementById('archive-pulse');

const THEME_STORAGE_KEY = 'finsoft.theme';
function initTheme() {
  const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  let preference = 'system';
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (['light', 'dark', 'system'].includes(saved)) preference = saved;
  } catch { /* 禁用本地存储时跟随系统 */ }
  const buttons = document.querySelectorAll('[data-theme-mode]');
  const apply = (mode, persist = false) => {
    preference = ['light', 'dark', 'system'].includes(mode) ? mode : 'system';
    if (persist) {
      try { localStorage.setItem(THEME_STORAGE_KEY, preference); } catch {}
    }
    const resolved = preference === 'system' ? (media?.matches ? 'dark' : 'light') : preference;
    const changed = document.documentElement.dataset.theme !== resolved;
    document.documentElement.dataset.theme = resolved;
    buttons.forEach(btn => {
      const active = btn.dataset.themeMode === preference;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    if (changed) globalThis.dispatchEvent?.(new CustomEvent('finsoft:themechange', { detail: { theme: resolved } }));
  };
  buttons.forEach(btn => { btn.onclick = () => apply(btn.dataset.themeMode, true); });
  media?.addEventListener?.('change', () => { if (preference === 'system') apply('system'); });
  apply(preference);
}
initTheme();

const state = {
  view: 'dashboard',
  signalFilter: 'trades',
  watchFilter: 'all',
  watchSort: 'default',
  flashWatchId: '',
  settingsDirty: false,
  settingsEditRevision: 0,
  dailyReviewDate: '',
  dailyReviewDetail: null,
  intelWindow: 5,
  intelData: null,
  intelLoadedKey: '',
  intelLoading: false,
  intelError: '',
  newsFilterMine: false,
  newsSearch: '',
  newsRefreshing: false,
  newsNotice: '',
  newsError: '',
  aiBriefState: null,
  screenerPendingBoard: null,
  screenerAiComments: new Map(),
  patchDashboardIntel: null,
  data: null,
  lastSyncedAt: null,
  offline: false,
  sessionExpired: false,
  renderedOffline: false,
  refreshingView: false,
  dialogSubmit: null,
  shortTermTargetKey: '',
  backtestResult: null,
  selectedBacktestStrategy: '',
  backtestRunning: false,
  rotationResult: null,
  rotationRunning: false,
  rotationDays: 300,
  rotationParams: { days: 300, initialCapital: '', commissionWan: '', minCommission: '', slippagePct: '' },
  pendingAutoBacktest: false,
  backtestSort: { key: 'default', dir: 'desc' },
  batchBacktest: {
    batchId: 0,
    running: false,
    cancelled: false,
    total: 0,
    done: 0,
    currentName: '',
    params: null,
    highlightMode: 'best',
    updatedAt: null,
    rows: []
  },
  matrixParams: { days: 300, initialCapital: '', commissionWan: '', minCommission: '', slippagePct: '' },
  backtestVersionsUnavailable: false,
  backtestParams: {
    code: null,
    days: 300,
    initialCapital: 100000,
    commissionWan: '',
    minCommission: '',
    slippagePct: ''
  }
};

let noticeTimer;
let noticeDuration = 4200;
let refreshSequence = 0;
let dialogHealthSequence = 0;
let renderedView;
let lastRenderedBacktestHealth = null;
let activeTipTarget = null;
let pinnedTip = false;
let backtestVersionSequence = 0;
let intelSequence = 0;
let intelAbort = null;
const pendingActions = new Map();
const detailToggleState = new Map();
let flashTimer;

function hideFloatingTip() {
  activeTipTarget = null;
  pinnedTip = false;
  if (floatingTip) floatingTip.hidden = true;
}

function showFloatingTip(target) {
  if (!floatingTip || !target?.dataset?.tip) return;
  activeTipTarget = target;
  floatingTip.textContent = target.dataset.tip;
  floatingTip.hidden = false;
  const rect = target.getBoundingClientRect();
  const tipRect = floatingTip.getBoundingClientRect();
  const margin = 10;
  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  left = Math.max(margin, Math.min(window.innerWidth - tipRect.width - margin, left));
  let top = rect.top - tipRect.height - 8;
  if (top < margin) top = rect.bottom + 8;
  if (top + tipRect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - tipRect.height - margin);
  }
  floatingTip.style.left = `${Math.round(left)}px`;
  floatingTip.style.top = `${Math.round(top)}px`;
}

document.addEventListener('mouseover', event => {
  const tip = event.target?.closest?.('[data-tip]');
  if (tip && !pinnedTip) showFloatingTip(tip);
});
document.addEventListener('mouseout', event => {
  if (!activeTipTarget || pinnedTip || activeTipTarget === document.activeElement) return;
  const related = event.relatedTarget?.closest?.('[data-tip]');
  if (related !== activeTipTarget) hideFloatingTip();
});
document.addEventListener('focusin', event => {
  const tip = event.target?.closest?.('[data-tip]');
  if (tip && !pinnedTip) showFloatingTip(tip);
});
document.addEventListener('focusout', event => {
  if (!pinnedTip && activeTipTarget && event.target?.closest?.('[data-tip]') === activeTipTarget) hideFloatingTip();
});
document.addEventListener('click', event => {
  const tip = event.target?.closest?.('.info-tip');
  if (!tip) {
    if (pinnedTip) hideFloatingTip();
    return;
  }
  event.stopPropagation();
  event.preventDefault();
  if (pinnedTip && activeTipTarget === tip) hideFloatingTip();
  else {
    showFloatingTip(tip);
    pinnedTip = true;
  }
}, true);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') hideFloatingTip();
  if ((event.key === 'Enter' || event.key === ' ') && event.target?.matches?.('.info-tip')) {
    event.preventDefault();
    event.target.click();
  }
});
window.addEventListener('scroll', hideFloatingTip, true);
window.addEventListener('resize', hideFloatingTip);

function updateConnectionText(data) {
  const sc = data.scanner || {};
  const gwMode = data.marketGateway?.mode;
  const modeTag = gwMode === 'simple' ? ' · 极简直连' : gwMode === 'gateway' ? ' · 纯网关' : gwMode === 'hybrid' ? ' · 混合网关' : '';
  const hasErrors = Boolean(
    sc.marketDataError || sc.marketDecisionError || sc.verificationRequired || sc.lastError ||
    Object.keys(sc.targetDataErrors || {}).length > 0 ||
    (data.dataEngine !== 'simple' && data.marketGateway?.circuitOpen)
  );
  const unscanned = !sc.scanning && !sc.lastScanAt;
  connection.classList.remove('offline', 'degraded', 'idle', 'scanning');
  connection.classList.add('online');
  if (sc.scanning) connection.classList.add('scanning');
  else if (hasErrors) connection.classList.add('degraded');
  else if (unscanned) connection.classList.add('idle');
  connection.dataset.healthState = sc.scanning ? 'scanning' : hasErrors ? 'degraded' : unscanned ? 'idle' : 'ok';
  connectionText.textContent = sc.scanning
    ? `正在扫描行情…${modeTag}`
    : `${sc.enabled ? '自动扫描已开启' : '自动扫描已暂停'} · ${hasErrors ? '部分行情异常' : unscanned ? '尚未扫描' : (sc.session?.label || '正常')}${modeTag}`;
  if (scanPulse) {
    scanPulse.hidden = false;
    scanPulse.textContent = sc.scanning
      ? '本轮行情采集中…'
      : sc.lastScanAt ? `上次扫盘 ${fmtTime(sc.lastScanAt)}` : '尚未完成首次扫盘';
  }
  if (archivePulse) {
    const ret = data.intradayRetention;
    const intelDays = !data.capabilities?.midLongMode && data.capabilities?.marketIntel && state.intelData?.sectorTrends?.coverageDays > 0
      ? state.intelData.sectorTrends.coverageDays : 0;
    if (ret && data.capabilities?.intradayRetentionDays) {
      archivePulse.hidden = false;
      const daysPart = ret.archivedDays > 0 ? `已存 ${ret.archivedDays} 日` : '暂无归档';
      const statusPart = ret.running ? '清理中…' : ret.error ? '清理待重试' : ret.enabled ? `留 ${ret.days} 天` : `留 ${ret.days} 天(待开启)`;
      archivePulse.textContent = `分钟归档：${daysPart} · ${statusPart}${intelDays ? ` · 行业 ${intelDays} 日` : ''}`;
    } else if (intelDays) {
      archivePulse.hidden = false;
      archivePulse.textContent = `行业归档：已存 ${intelDays} 日`;
    } else {
      archivePulse.hidden = true;
    }
  }
}

const isBacktestView = view => view === 'backtest' || view === 'matrix' || view === 'rotation';

/** 三个回测视图只在影响各自内容的状态变化时响应后台轮询。 */
function backtestHealthKey(data, view) {
  const watchlist = data?.watchlist?.map(item =>
    [item.secid, item.id, item.name, item.enabled, item.decisionRevision, item.preferredStrategy, item.benchmarkCode, item.positionStatus, item.stopStage]);
  if (view === 'matrix') return JSON.stringify([watchlist, state.backtestRunning, data?.settings?.tradingCosts]);
  if (view === 'rotation') {
    return JSON.stringify([data?.scanner?.marketDataError, data?.scanner?.radarError,
      data?.radar?.capturedAt, data?.radar?.rankedCount, state.rotationRunning, data?.settings?.tradingCosts]);
  }
  return JSON.stringify([data?.scanner?.marketDataError, data?.scanner?.marketDecisionError, data?.scanner?.targetDataErrors,
    watchlist, state.backtestRunning, data?.settings?.tradingCosts]);
}

const transport = createTransport();
const api = createApi(transport, {
  beforeCommand() {
    if (state.offline) throw new Error('本机服务离线，只能查看上次同步的数据。');
  },
  onError(error) {
    if (error.status === 401) {
      noteConnectionFailure(error);
      if (editor.open) editor.close();
      render();
    }
  }
});

function notify(message, isError = false) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  if (isError) notice.append(noticeClose);
  notice.className = `notice${isError ? ' error' : ''}`;
  notice.hidden = false;
  noticeDuration = isError ? 10_000 : 4200;
  if (!notice.matches(':hover, :focus-within')) noticeTimer = setTimeout(() => { notice.hidden = true; }, noticeDuration);
}
notice.onclick = () => {
  clearTimeout(noticeTimer);
  notice.hidden = true;
};
const suspendNoticeTimer = () => clearTimeout(noticeTimer);
const resumeNoticeTimer = () => {
  if (!notice.hidden && !notice.matches(':hover, :focus-within')) {
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.hidden = true; }, Math.min(noticeDuration, 3500));
  }
};
notice.addEventListener('mouseenter', suspendNoticeTimer);
notice.addEventListener('focusin', suspendNoticeTimer);
notice.addEventListener('mouseleave', resumeNoticeTimer);
notice.addEventListener('focusout', () => queueMicrotask(resumeNoticeTimer));

/** 更新侧边栏状态角标（复用现有 /api/state，零额外请求）。 */
function updateNavBadges(data) {
  const setBadge = (key, text, cls = '') => {
    const el = document.querySelector(`[data-nav-badge="${key}"]`);
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = String(text);
    el.className = `nav-badge${cls ? ` ${cls}` : ''}`;
  };
  if (!data || state.offline) {
    setBadge('watchlist', '');
    setBadge('positions', '');
    setBadge('signals', '');
    setBadge('sandboxes', '');
    return;
  }
  const options = { scanner: data.scanner ?? {} };
  const items = data.watchlist ?? [];
  const hasWatchlistNav = Boolean(document.querySelector('[data-nav-badge="watchlist"]'));
  if (hasWatchlistNav) {
    for (const view of ['positions', 'watchlist']) {
      const issues = items.filter(item => (item.positionStatus === 'flat') === (view === 'watchlist') &&
        hasWatchIssue(item, data.latestSignals?.[item.secid], options)).length;
      setBadge(view, issues || '', 'warn');
    }
  } else {
    const totalIssues = items.filter(item => hasWatchIssue(item, data.latestSignals?.[item.secid], options)).length;
    setBadge('positions', totalIssues || '', 'warn');
  }

  const today = data.scanner?.session?.time?.dateStr ?? data.dailyReview?.today;
  const targets = items.map(item => {
    const signal = data.latestSignals?.[item.secid];
    return watchSignalPauseReason(item, signal, options) ? null : currentWatchSignal(item, signal);
  });
  const actionableToday = new Set([...targets, data.currentMarketSignal].filter(s => {
    const capturedAt = Date.parse(s?.capturedAt);
    return Number.isFinite(capturedAt) && s.levels?.quoteDate === today &&
      new Date(capturedAt + 8 * 3600_000).toISOString().slice(0, 10) === today &&
      ['buy', 'strong_buy', 'sell', 'strong_sell'].includes(s.action);
  }).map(s => s.targetKey)).size;
  setBadge('signals', actionableToday > 0 ? actionableToday : '', 'info');

  const sandboxWarn = data.dataEngine !== 'simple' && Boolean(data.scanner?.verificationRequired || data.marketGateway?.circuitOpen ||
    (data.marketGateway && data.marketGateway.mode !== 'sandbox' && !data.marketGateway.ready) ||
    data.sandboxStates?.some(s => s.lastError) || data.sandboxes?.some(s => s.lastStatus === 'error'));
  setBadge('sandboxes', sandboxWarn ? '!' : '', sandboxWarn ? '' : '');
}

/** 跨页面一键跳转到回测页并自动回测指定标的。 */
function openBacktest(item, { autoRun = true } = {}) {
  if (!item) return;
  const code = item.market && item.code ? `${item.market}${item.code}` : String(item.code || '').trim();
  if (!code) return;
  saveBacktestDraft();
  if (item.secid) state.shortTermTargetKey = item.secid;
  state.backtestParams = { ...state.backtestParams, code };
  const blocked = backtestBusy(state) || state.offline;
  state.pendingAutoBacktest = Boolean(autoRun && !blocked);
  if (autoRun && blocked) notify('已填入标的代码，行情恢复或当前任务完成后可手动回测');
  if (state.view === 'backtest') {
    render();
  } else {
    navigate('backtest');
  }
}

/** 重复添加已有标的（含持仓/待接回/跨窗并发 409）时平滑定位并短暂高亮。 */
function locateWatchItem(item, fallbackStatus = '') {
  if (!item) {
    const loc = fallbackStatus === 'flat' ? '自选股' : '持仓管理';
    notify(`该标的已在「${loc}」中`, true);
    return;
  }
  const targetView = state.view === 'positions' && item.positionStatus !== 'flat' ? 'positions' : 'watchlist';
  if (targetView === 'positions') {
    state.positionsFilter = 'all';
    state.positionsSearch = '';
  } else {
    state.watchFilter = 'all';
    state.watchSearch = '';
  }
  clearTimeout(flashTimer);
  state.flashWatchId = item.id;
  flashTimer = setTimeout(() => {
    if (state.flashWatchId === item.id) {
      state.flashWatchId = '';
      document.getElementById(`watch-row-${item.id}`)?.classList.remove('row-flash');
    }
  }, 2600);
  if (state.view !== targetView) navigate(targetView);
  else render();
  requestAnimationFrame(() => {
    document.getElementById(`watch-row-${item.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  const statusText = item.positionStatus === 'holding' ? '持仓中'
    : item.positionStatus === 'sold_watch' ? '已卖待接回' : '空仓观察';
  const viewName = targetView === 'positions' ? '持仓管理' : '自选股';
  notify(`${item.name} (${item.code}) 已在「${viewName}」中（当前${statusText}），已为你定位`);
}

let screenGeneration = 0;
function renderScreenerPage(context) {
  const serial = screenGeneration;
  const active = () => serial === screenGeneration && state.view === 'screener' && !state.offline &&
    !state.sessionExpired && state.data.marketGateway?.mode !== 'native';
  workspace.innerHTML = '<p class="muted">正在加载选股中心…</p>';
  if (!active()) {
    workspace.textContent = '行情连接已暂停，选股暂不可用。';
    return;
  }
  import('./views/screener.js').then(module => {
    if (active()) module.renderScreener(context, active);
  }).catch(() => {
    if (active()) workspace.textContent = '选股中心加载失败，请刷新后重试。';
  });
}

const views = {
  positions: renderPositions,
  screener: renderScreenerPage,
  dashboard: renderDashboard,
  watchlist: renderWatchlist,
  backtest: renderBacktest,
  matrix: renderBacktestMatrix,
  rotation: renderRotationBacktest,
  signals: renderSignals,
  sandboxes: renderSandboxes,
  settings: renderSettings
};
const dialogs = createDialogs({ refreshDialogHealth, editor, editorForm, editorTitle, editorFields, editorError, state, api, notify, strategyLabel, openBacktest, runAction, locateWatchItem, refresh });
function openSectorInScreener({ source, boardType = 'industry', code, name } = {}) {
  if (!code || !source || state.data?.marketGateway?.mode === 'native') return;
  state.screenerTab = 'sectors';
  state.screenerDraft = {
    ...(state.screenerDraft || {}),
    source,
    type: boardType,
    sort: source === 'hithink' ? 'pctChange' : (state.screenerDraft?.sort || 'strength')
  };
  state.screenerPendingBoard = { source, boardType, code, name: name || code };
  if (state.view === 'screener') render();
  else navigate('screener');
}

function intelSyncKey(data) {
  if (!data) return '';
  const radarSig = data.radar?.error
    ? ['err', data.radar.error]
    : (data.radar?.all || [])
      .filter(e => !e.midLongStale && e.midLongStage && e.midLongStage !== 'insufficient_history')
      .map(e => [e.code, e.quoteDate || '', e.midLongStage, e.marketHistoryVersion || '']);
  return JSON.stringify([
    state.intelWindow,
    data.dataEngine,
    data.marketGateway?.mode,
    data.serverDate,
    data.scanner?.lastScanAt || '',
    data.radar?.capturedAt || '',
    radarSig,
    Boolean(data.marketIntel?.ready),
    Boolean(data.marketIntel?.capturing),
    Boolean(data.marketIntel?.hithinkConfigured),
    Boolean(data.aiInsights?.configured),
    Boolean(data.aiInsights?.ready)
  ]);
}

function abortDashboardIntel() {
  intelSequence++;
  intelAbort?.abort();
  intelAbort = null;
  state.intelLoading = false;
}

/** 市场研判本地派生库只读加载：独立于 render()，按上下文键去重，绝不在 8 秒轮询中触发外网或 AI。 */
async function syncDashboardIntel({ force = false } = {}) {
  const data = state.data;
  if (state.view !== 'dashboard' || state.offline || state.sessionExpired || !data?.capabilities?.marketIntel) return;
  if (!data.marketIntel?.ready) {
    abortDashboardIntel();
    state.intelData = null;
    state.intelLoadedKey = '';
    state.intelError = data.marketIntel?.lastError ? formatIntelError({ code: data.marketIntel.lastError }) : '本地研判派生库暂不可用';
    state.patchDashboardIntel?.();
    return;
  }
  const key = intelSyncKey(data);
  if (!force && state.intelLoadedKey === key && state.intelData?.window === state.intelWindow) return;
  const targetWindow = state.intelWindow;
  const seq = ++intelSequence;
  const briefEpochAtStart = state.aiBriefEpoch || 0;
  intelAbort?.abort();
  const controller = intelAbort = new AbortController();
  state.intelLoading = true;
  state.intelError = '';
  state.patchDashboardIntel?.();
  try {
    const res = await api.getMarketIntel(targetWindow, { signal: controller.signal });
    if (seq !== intelSequence || state.view !== 'dashboard' || state.offline || state.sessionExpired || state.intelWindow !== targetWindow) return;
    state.intelData = res;
    state.intelBriefRevision = res.briefRevision || '';
    state.intelGetSeq = (state.intelGetSeq || 0) + 1;
    state.intelError = '';
    state.intelLoading = false;
    const prevBrief = state.aiBriefState;
    const briefUpdatedDuringGet = (state.aiBriefEpoch || 0) !== briefEpochAtStart;
    if (!prevBrief?.loading) {
      state.intelLoadedKey = key;
      if (!briefUpdatedDuringGet) {
        if (res.latestBrief) {
          state.aiBriefState = { window: res.window, domain: res.domain, revision: res.briefRevision || res.latestBrief.briefRevision || '', data: res.latestBrief, error: '', loading: false };
        } else if (prevBrief && (prevBrief.window !== res.window || prevBrief.domain !== res.domain || prevBrief.revision !== (res.briefRevision || '') || prevBrief.data?.status === 'ok')) {
          // 资料、雷达、窗口或配置改变导致后端 latestBrief 为 null 时，及时撤下不再匹配的旧缓存展示。
          state.aiBriefState = null;
        }
      }
    }
    updateConnectionText(state.data);
    state.patchDashboardIntel?.();
  } catch (error) {
    if (seq !== intelSequence || controller.signal.aborted || error.status === 401) return;
    state.intelLoading = false;
    state.intelError = formatIntelError(error);
    state.patchDashboardIntel?.();
  } finally {
    if (intelAbort === controller) intelAbort = null;
  }
}

const viewContext = { workspace, state, api, notify, strategyLabel, runAction, render, refresh, navigate, openBacktest, openSectorInScreener, syncDashboardIntel, promptMarketVerification, saveBacktestDraft, ...dialogs };

function saveBacktestDraft() {
  const form = document.getElementById('bt-form');
  if (form) state.backtestParams = readBacktestParams(form);
  const rotForm = document.getElementById('rot-form');
  if (rotForm) state.rotationParams = readBacktestParams(rotForm);
  const matrixForm = document.getElementById('matrix-form');
  if (matrixForm) state.matrixParams = readBacktestParams(matrixForm);
}

/** 已缓存的账本可以继续查看，断线会撤下实时行情并保留回测表单。 */
async function refresh(silent = false, healthOnly = false, savedSettings = null, pollSignal) {
  if (state.sessionExpired) return;
  const sequence = ++refreshSequence;
  try {
    const data = await api.getState({ reviewDate: state.dailyReviewDate, signal: requestDeadline(6000, pollSignal) });
    if (sequence !== refreshSequence || state.sessionExpired || pollSignal?.aborted) return;
    const wasOffline = state.offline;
    state.data = data;
    state.checkScreenerContext?.(data);
    if (state.view === 'sandboxes' && data.dataEngine !== 'legacy') state.view = 'settings';
    document.querySelector('nav [data-view="screener"]').hidden = data.marketGateway?.mode === 'native';
    const backtestNav = document.querySelector('nav [data-view="backtest"]');
    if (backtestNav) backtestNav.hidden = Boolean(data.capabilities?.midLongMode);
    if (data.marketGateway?.mode === 'native' && state.view === 'screener') state.view = 'dashboard';
    state.lastSyncedAt = new Date().toISOString();
    state.offline = false;
    updateOfflineStatus();
    connection.classList.add('online');
    updateConnectionText(state.data);
    updateNavBadges(state.data);
    if (editor.open) {
      dialogs.checkPositionPrefill(state.data);
      return;
    }
    const invalidated = await refreshBacktestVersion(false, pollSignal);
    if (sequence !== refreshSequence || state.sessionExpired || editor.open || pollSignal?.aborted) return;
    const wasRefreshingView = state.refreshingView;
    state.refreshingView = false;
    if (healthOnly && state.view === 'screener' && renderedView === 'screener' &&
        state.screenerTab !== 'radar' && !wasRefreshingView && !wasOffline && !state.renderedOffline) return;
    if (healthOnly && isBacktestView(state.view) && !invalidated) {
      if (renderedView === state.view && !wasRefreshingView && !state.renderedOffline && !wasOffline &&
          lastRenderedBacktestHealth === backtestHealthKey(state.data, state.view)) return;
    }
    saveBacktestDraft();
    render({ refreshSettings: savedSettings?.form?.isConnected === true && savedSettings.revision === state.settingsEditRevision });
    if (state.view === 'dashboard') void syncDashboardIntel();
  } catch (error) {
    if (sequence !== refreshSequence || state.sessionExpired || pollSignal?.aborted) return;
    noteConnectionFailure(error);
    if (editor.open) {
      dialogs.checkPositionPrefill(null);
      return;
    }
    const needsRender = state.refreshingView || !state.renderedOffline || state.sessionExpired;
    state.refreshingView = false;
    if (state.data || state.sessionExpired) {
      if (!needsRender) return;
      saveBacktestDraft();
      render();
    } else if (!silent) {
      workspace.setAttribute('aria-busy', 'false');
      workspace.innerHTML = `<div class="section"><div class="section-body"><h2>连接未就绪</h2><p class="muted mt-8">${esc(error.message)}</p></div></div>`;
    }
  }
}

/** 授权失效需要重新打开控制台，服务断线仍然可以自动重连。 */
function noteConnectionFailure(error) {
  // 断线前已经发出的状态、弹窗报价和回测版本响应均无权恢复当前会话的实时状态。
  ++refreshSequence;
  ++dialogHealthSequence;
  ++backtestVersionSequence;
  abortDashboardIntel();
  state.offline = true;
  if (error.status === 401) state.sessionExpired = true;
  connection.classList.remove('online', 'scanning', 'degraded', 'idle');
  connection.classList.add('offline');
  connection.dataset.healthState = 'offline';
  if (scanPulse) scanPulse.hidden = true;
  if (archivePulse) archivePulse.hidden = true;
  connectionText.textContent = state.sessionExpired ? '控制台授权已失效'
    : error.code === 'invalid_config_file' ? error.message : '未连接本机服务';
  updateNavBadges(null);
  updateOfflineStatus();
}

function updateOfflineStatus() {
  offlineStatus.hidden = !state.offline || !state.data || state.sessionExpired;
  if (!offlineStatus.hidden) {
    offlineStatus.textContent = `服务离线 · 只读缓存 · 上次同步 ${fmtTime(state.lastSyncedAt)}`;
  }
}

function requestDeadline(ms, signal) {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

/** 弹窗只更新连接和预填价状态，轮询期间保留所有表单输入。 */
async function refreshDialogHealth(pollSignal) {
  const sequence = ++dialogHealthSequence;
  const form = editorFields.firstElementChild;
  const stillActive = () => editor.open && editorFields.firstElementChild === form &&
    sequence === dialogHealthSequence && !pollSignal?.aborted;
  try {
    const health = await api.getState({ health: true, studyId: dialogs.currentStudyId(), signal: requestDeadline(5000, pollSignal) });
    if (!stillActive()) return false;
    state.offline = false;
    updateOfflineStatus();
    connection.classList.add('online');
    updateConnectionText(health);
    state.checkScreenerContext?.(health);
    return dialogs.checkPositionPrefill(health);
  } catch (error) {
    if (!stillActive()) return false;
    noteConnectionFailure(error);
    return dialogs.checkPositionPrefill(null);
  }
}

/** 共用后端版本判据核验当前详情与所有可绑定的矩阵行。 */
async function refreshBacktestVersion(rerender = true, pollSignal) {
  const sequence = ++backtestVersionSequence;
  const watchIds = new Set(state.data?.watchlist.map(item => item.id));
  const batch = state.batchBacktest;
  const rows = batch.rows.filter(row => watchIds.has(row.watchId));
  let changed = rows.length !== batch.rows.length;
  if (changed) batch.rows = rows;
  const result = state.backtestResult;
  const checks = [];
  const add = (data, row = null) => {
    if (!data?.historyVersion) return;
    const code = data.symbol.market + data.symbol.code;
    checks.push({ data, row, code });
  };
  if (result?.watchId && !watchIds.has(result.watchId)) {
    clearBacktestResult();
    changed = true;
  } else if (!state.backtestRunning) add(result);
  for (const row of rows) if (!row.stale) add(row.data, row);
  if (!state.offline && checks.length) {
    const versions = new Map();
    const styleVersions = new Map();
    try {
      const requests = [];
      const codes = [...new Set(checks.map(item => item.code))];
      for (let start = 0; start < codes.length; start += 60) {
        const group = codes.slice(start, start + 60);
        requests.push(api.getBacktestVersions(group, { signal: requestDeadline(5000, pollSignal) }).then(data => {
          for (const code of group) {
            versions.set(code, group.length === 1 ? data.historyVersion : data.versions[code]);
            styleVersions.set(code, group.length === 1 ? data.styleHistoryVersion : data.styleVersions?.[code]);
          }
        }));
      }
      await Promise.all(requests);
    } catch {
      if (sequence !== backtestVersionSequence || pollSignal?.aborted) return changed;
      changed ||= !state.backtestVersionsUnavailable;
      state.backtestVersionsUnavailable = true;
      if (changed && rerender) { saveBacktestDraft(); render(); }
      return changed;
    }
    if (sequence !== backtestVersionSequence || pollSignal?.aborted) return changed;
    changed ||= state.backtestVersionsUnavailable;
    state.backtestVersionsUnavailable = false;
    for (const { data, row, code } of checks) {
      if (versions.get(code) !== data.historyVersion) {
        if (row && batch.rows.includes(row)) {
          row.stale = true;
          changed = true;
        } else if (!row && !state.backtestRunning && state.backtestResult === data) {
          clearBacktestResult();
          changed = true;
          notify('行情已更新或失效，请重新运行回测');
        }
        continue;
      }
      // 风格基准只影响 ATR 策略的绑定。
      if (data.styleHistoryVersion && styleVersions.get(code) !== data.styleHistoryVersion) {
        invalidateAtrBacktest(data);
        if (row) row.atrStale = true;
        changed = true;
      }
    }
  } else if (!checks.length && state.backtestVersionsUnavailable) {
    state.backtestVersionsUnavailable = false;
    changed = true;
  }
  if (changed && rerender) { saveBacktestDraft(); render(); }
  return changed;
}

function clearBacktestResult() {
  state.backtestResult = null;
  state.selectedBacktestStrategy = '';
}

function applyDynamicStyles() {
  workspace.querySelectorAll('.bar-fill[data-width], .matrix-progress-fill[data-width]').forEach(el => {
    const pct = Math.max(0, Math.min(100, Number(el.dataset.width) || 0));
    el.style.width = `${pct}%`;
  });
}

function render({ refreshSettings = false } = {}) {
  if (state.view === 'settings' && renderedView === 'settings' && !refreshSettings && !state.sessionExpired) return;
  const protectedInputs = ['watch-search-input', 'intel-news-search'];
  const activeInputId = document.activeElement?.id;
  if (state.imeComposing && renderedView === state.view && protectedInputs.includes(activeInputId) &&
      !state.sessionExpired && !state.refreshingView) {
    state.deferredRender = true;
    return;
  }
  state.deferredRender = false;
  screenGeneration++;
  state.screenPending?.controller.abort();
  state.patchDashboardIntel = null;
  const activeSearch = renderedView === state.view && protectedInputs.includes(activeInputId)
    ? { id: activeInputId, start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd } : null;
  const tableOffsets = renderedView === state.view
    ? [...workspace.querySelectorAll('.table-scroll')].map(table => table.scrollLeft) : [];
  const pinnedLabel = pinnedTip && renderedView === state.view ? activeTipTarget?.getAttribute('aria-label') : null;
  hideFloatingTip();
  destroyActiveCharts();
  workspace.setAttribute('aria-busy', 'false');
  document.querySelectorAll('nav button').forEach(btn => {
    if (btn.dataset.view === parentView(state.view)) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  if (state.sessionExpired) {
    workspace.innerHTML = '<div class="section"><div class="section-body"><h2>控制台授权已失效</h2><p>在运行 FinancialSoft 的终端窗口输入 open 回车，打开新链接（托盘版点击「打开控制台」）。无需重启程序。</p></div></div>';
    return;
  }
  if (state.refreshingView) {
    renderedView = null;
    workspace.setAttribute('aria-busy', 'true');
    workspace.innerHTML = `<div class="section section-body loading-panel"><p class="muted">正在加载最新行情…</p>
      <div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line"></div><div class="skeleton-line short"></div></div></div>`;
    return;
  }
  if (!state.data) return;
  renderedView = state.view;
  state.renderedOffline = state.offline;
  views[state.view]?.(viewContext);
  renderSubnavigation();
  workspace.querySelectorAll('.table-scroll').forEach((table, index) => { table.scrollLeft = tableOffsets[index] ?? 0; });
  lastRenderedBacktestHealth = isBacktestView(state.view) ? backtestHealthKey(state.data, state.view) : null;
  workspace.querySelectorAll('details[data-detail-id]').forEach(details => {
    const id = details.dataset.detailId;
    const key = details.dataset.defaultOpen === 'true' ? `${id}:alert` : id;
    if (detailToggleState.has(key)) details.open = detailToggleState.get(key);
    else if (details.dataset.defaultOpen === 'true') details.open = true;
  });
  applyDynamicStyles();
  for (const action of pendingActions.values()) applyPendingControl(action);
  if (pinnedLabel) {
    const target = [...workspace.querySelectorAll('.info-tip')].find(el => el.getAttribute('aria-label') === pinnedLabel);
    if (target) {
      showFloatingTip(target);
      pinnedTip = true;
    }
  }
  if (activeSearch) {
    const searchEl = document.getElementById(activeSearch.id);
    if (searchEl) {
      searchEl.focus({ preventScroll: true });
      if (activeSearch.start != null && activeSearch.end != null) {
        searchEl.setSelectionRange(activeSearch.start, activeSearch.end);
      }
    }
  }
}

function pendingControlSelector(control) {
  if (!control) return '';
  if (control.id) return '#' + CSS.escape(control.id);
  const attrs = [...control.attributes].filter(attr => attr.name.startsWith('data-'));
  return attrs.length ? control.tagName.toLowerCase() + attrs.map(({ name, value }) =>
    `[${CSS.escape(name)}="${CSS.escape(value)}"]`).join('') : '';
}

function applyPendingControl(action, initial = null) {
  const control = initial ?? (action.selector && workspace.querySelector(action.selector));
  if (!control || action.controls.has(control)) return;
  for (const previous of action.controls.keys()) if (!previous.isConnected) action.controls.delete(previous);
  const text = control.tagName === 'BUTTON' ? control.textContent : null;
  action.controls.set(control, { disabled: control.disabled, text, ariaBusy: control.getAttribute('aria-busy') });
  control.disabled = true;
  control.setAttribute('aria-busy', 'true');
  if (text !== null && action.busyText) control.textContent = action.busyText;
}

/** 操作成功通常同步页面，配置探测期间保留表单草稿，并提供按钮防连点与处理态。 */
async function runAction(operation, body, okMsg, { refreshAfter = true, button = null, busyText = '处理中…' } = {}) {
  const key = JSON.stringify([operation, body?.id || body?.code || body?.channel || '']);
  if (button?.disabled || pendingActions.has(key)) return false;
  const savedSettings = operation === 'saveSettings'
    ? { form: workspace.querySelector('#settings-form'), revision: state.settingsEditRevision } : null;
  const action = { selector: pendingControlSelector(button), controls: new Map(), busyText };
  pendingActions.set(key, action);
  applyPendingControl(action, button);
  try {
    const result = await api[operation](body);
    const paused = result?.levels?.dataPausedReason || result?.errors?.[0]?.error;
    const message = typeof okMsg === 'function' ? okMsg(result) : paused || okMsg;
    notify(message?.text ?? message, Boolean(paused || message?.isError));
    if (result?.levels?.verificationRequired || result?.errors?.some?.(item => item.verificationRequired)) {
      await promptMarketVerification();
    }
    if (refreshAfter) await refresh(true, false, savedSettings);
    return true;
  } catch (error) {
    if (error.status === 401) return false;
    const location = error.existingStatus === 'flat' ? '自选股' : '持仓管理';
    notify(error.code === 'watch_already_exists' ? '该标的已在「' + location + '」中' : error.message, true);
    if (error.code === 'watch_already_exists') await refresh(true, true);
    if (error.code === 'market_verification_required') await promptMarketVerification();
    if (refreshAfter && (['watch_revision_changed', 'data_unavailable', 'market_verification_required', 'scorecard_history_changed', 'not_found']
      .includes(error.code) || (operation === 'pushDailyReview' && error.code === 'notify_failed'))) await refresh(true);
    if (error.code === 'backtest_history_changed') await refreshBacktestVersion(true);
    return false;
  } finally {
    pendingActions.delete(key);
    for (const [control, prior] of action.controls) {
      if (!control.isConnected) continue;
      control.disabled = prior.disabled;
      if (prior.ariaBusy == null) control.removeAttribute('aria-busy');
      else control.setAttribute('aria-busy', prior.ariaBusy);
      if (prior.text !== null) control.textContent = prior.text;
    }
  }
}

/** 只有用户确认后才打开供应商的浏览器验证页。 */
async function promptMarketVerification() {
  if (state.data?.dataEngine === 'simple') return;
  if (!confirm('腾讯行情要求浏览器验证。是否打开东方财富主沙盒？完成验证后请关闭该 Chrome 窗口，再重试当前操作。')) return;
  try {
    await api.openMarketVerification();
    notify('请在 Chrome 窗口完成验证，关闭窗口后重试当前操作');
  } catch (error) {
    if (error.status === 401) return;
    notify(error.message, true);
  }
}

function strategyLabel(id) {
  return state.data.strategies.labels[id] || id;
}

// 二级入口仍经过 navigate，以保留草稿、离开确认和时效复验。
const viewGroups = {
  positions: { positions: '我的持仓', watchlist: '全部自选' },
  backtest: { backtest: '单标回测', matrix: '批量矩阵', rotation: 'ETF 轮动回测', signals: '信号与胜率' },
  settings: { settings: '系统与通知', sandboxes: '行情通道与沙盒' }
};

function parentView(view) {
  return Object.keys(viewGroups).find(group => Object.hasOwn(viewGroups[group], view)) ?? view;
}

function renderSubnavigation() {
  const group = parentView(state.view);
  if (!viewGroups[group] || (group === 'settings' && state.data.dataEngine !== 'legacy')) return;
  const tabs = document.createElement('div');
  tabs.className = 'seg-group workspace-tabs';
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', group === 'settings' ? '系统设置' : group === 'positions' ? '持仓与自选' : '策略回测');
  for (const [view, label] of Object.entries(viewGroups[group])) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.subview = view;
    button.className = 'seg-btn' + (view === state.view ? ' active' : '');
    button.setAttribute('aria-pressed', String(view === state.view));
    button.textContent = label;
    button.onclick = () => navigate(view);
    tabs.append(button);
  }
  workspace.prepend(tabs);
}

/** 从设置页离开后，所有实时视图共用同一次行情核验。 */
function navigate(view) {
  if (state.view === view) return;
  if (state.view === 'settings' && state.settingsDirty) {
    if (!confirm('系统设置尚未保存，确认离开并放弃未保存的修改？')) return;
    state.settingsDirty = false;
  }
  state.imeComposing = false;
  state.deferredRender = false;
  saveBacktestDraft();
  if (view !== 'backtest') {
    state.pendingAutoBacktest = false;
  }
  const fromSettings = state.view === 'settings';
  const alreadyRefreshing = state.refreshingView;
  state.view = view;
  if (isBacktestView(view) && (state.batchBacktest.rows.length || state.backtestResult)) {
    state.backtestVersionsUnavailable = true;
  }
  if (view === 'settings') ++refreshSequence;
  if (view !== 'dashboard') abortDashboardIntel();
  state.refreshingView = view !== 'settings' && !state.sessionExpired && (fromSettings || alreadyRefreshing);
  render();
  if (state.refreshingView) {
    if (!alreadyRefreshing) void refresh();
  } else if (isBacktestView(view)) {
    void refreshBacktestVersion();
  } else if (view === 'dashboard') {
    void syncDashboardIntel();
  }
}

document.querySelectorAll('nav button').forEach(btn => {
  btn.onclick = () => navigate(btn.dataset.view);
});

workspace.addEventListener('toggle', event => {
  const details = event.target;
  const id = details.dataset?.detailId;
  if (!id || !details.isConnected) return;
  const key = details.dataset.defaultOpen === 'true' ? `${id}:alert` : id;
  detailToggleState.set(key, details.open);
}, true);

let pendingDialogRefreshSettings = null;
let drawerBackdropPointerDown = false;
const isOutsideEditorRect = event => {
  const rect = editor.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right ||
    event.clientY < rect.top || event.clientY > rect.bottom;
};
editor.addEventListener('pointerdown', event => {
  drawerBackdropPointerDown = editor.open && editor.classList.contains('stock-drawer') &&
    event.target === editor && isOutsideEditorRect(event);
});
editor.addEventListener('click', event => {
  const shouldClose = drawerBackdropPointerDown && editor.open && editor.classList.contains('stock-drawer') &&
    event.target === editor && isOutsideEditorRect(event);
  drawerBackdropPointerDown = false;
  if (shouldClose) editor.close();
});
editor.querySelector('.close').onclick = () => editor.close();
editor.querySelector('.cancel').onclick = () => editor.close();
editor.addEventListener('close', () => {
  drawerBackdropPointerDown = false;
  if (editor.open) return;
  const savedSettings = pendingDialogRefreshSettings;
  pendingDialogRefreshSettings = null;
  dialogs.closeDetail();
  if (state.offline) render();
  void refresh(true, state.view === 'screener', savedSettings);
});
editorForm.onsubmit = async event => {
  event.preventDefault();
  const submitDialog = state.dialogSubmit;
  const stillActive = () => editor.open && state.dialogSubmit === submitDialog;
  editorError.hidden = true;
  const submit = document.getElementById('editor-submit');
  submit.disabled = true;
  submit.setAttribute('aria-busy', 'true');
  try {
    if (dialogs.hasAutomaticPositionPrice() && !await refreshDialogHealth()) return;
    if (!submitDialog || !stillActive() || !editorForm.reportValidity()) return;
    const nextView = await submitDialog?.();
    if (stillActive()) {
      if (nextView && typeof nextView === 'object' && nextView.refreshSettings) {
        pendingDialogRefreshSettings = nextView.refreshSettings;
      }
      editor.close();
      if (['positions', 'watchlist'].includes(nextView) && nextView !== state.view) {
        state[nextView === 'positions' ? 'positionsFilter' : 'watchFilter'] = 'all';
        navigate(nextView);
      }
    }
  } catch (err) {
    if (!stillActive()) return;
    if (err.code === 'position_prefill_expired') dialogs.checkPositionPrefill(null);
    editorError.textContent = err.message;
    editorError.hidden = false;
    if (err.code === 'watch_revision_changed') await refresh(true);
  } finally {
    if (stillActive() || !editor.open) {
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
    }
  }
};

/** 前台每 60 秒同步，切后台停止计时并取消轮询请求。 */
function startStatePolling() {
  const intervalMs = 60_000;
  const resumeThrottleMs = 1000;
  let timer;
  let resumeTimer;
  let activePoll;
  let lastStarted = -Infinity;

  async function poll() {
    if (state.sessionExpired || document.hidden || activePoll) return;
    if (editor.open && document.getElementById('editor-submit').disabled) return;
    const controller = new AbortController();
    activePoll = controller;
    lastStarted = performance.now();
    try {
      if (editor.open) await refreshDialogHealth(controller.signal);
      else await refresh(true, isBacktestView(state.view) || state.view === 'screener', null, controller.signal);
    } finally {
      if (activePoll === controller) activePoll = null;
    }
  }

  function reset(resumed = false) {
    clearInterval(timer);
    clearTimeout(resumeTimer);
    if (document.hidden || state.sessionExpired) {
      activePoll?.abort();
      activePoll = null;
      return;
    }
    timer = setInterval(() => void poll(), intervalMs);
    if (resumed) {
      const remaining = resumeThrottleMs - (performance.now() - lastStarted);
      if (remaining <= 0) void poll();
      else resumeTimer = setTimeout(() => void poll(), remaining);
    }
  }

  document.addEventListener('visibilitychange', () => reset(true));
  window.addEventListener('online', () => reset(true));
  window.addEventListener('offline', () => {
    activePoll?.abort();
    activePoll = null;
    noteConnectionFailure(new Error('服务离线'));
    state.refreshingView = false;
    if (editor.open) dialogs.checkPositionPrefill(null);
    else { saveBacktestDraft(); render(); }
  });
  reset(document.hidden);
}

(async () => {
  try {
    const launch = new URLSearchParams(location.hash.slice(1)).get('session');
    if (launch) history.replaceState(null, '', '/');
    await transport.bootstrapSession(launch);
    startStatePolling();
    if (!document.hidden) await refresh();
  } catch (error) {
    state.sessionExpired = true;
    state.offline = true;
    connection.classList.remove('online', 'scanning', 'degraded', 'idle');
  connection.classList.add('offline');
  connection.dataset.healthState = 'offline';
  if (scanPulse) scanPulse.hidden = true;
  if (archivePulse) archivePulse.hidden = true;
    connectionText.textContent = '控制台未授权';
    workspace.setAttribute('aria-busy', 'false');
    workspace.innerHTML = `<div class="section"><div class="section-body"><h2>控制台未授权</h2><p class="muted mt-8">${esc(error.message)}</p></div></div>`;
  }
})();
