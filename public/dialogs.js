import { mountBacktestKlineChart, mountIntradayTimelineChart } from './components/klineChart.js';
import { suitabilityBadge } from './views/watchlist.js';
import { esc, pctClass, fmtPrice, fmtTime, weightedTradeCost, fmtPct, fmtSignedYuan } from './format.js';
import { bollRiskHint, hasOosBreakdown, oosBadge, oosDetails, activeStopPrice, canOpenInitialPosition, currentWatchSignal, formatFinancialStatus, formatIntelError, formatNewsMissingReason, matchExistingWatchItem, renderAiObservations, renderIntradayObservation, renderChandelierRisk, renderHoldingDefense, renderPriceSafetyRuler, renderShortTermFactors, watchSignalPauseReason } from './views/shared.js';

/** 显示当次健康快照的试算依据，不读旧信号或覆盖用户表单。 */
function suitabilityCard(item) {
  const s = item.t0Suitability;
  if (!s) return '';
  if (s.grade === 'unavailable') return `<p class="hint">做 T 适配度 · ${esc(s.unavailableReason)}</p>`;
  const basis = { half_holding: '半仓', full_holding: '整份可试算持仓', min_lot_fallback: '不足一手，按最小数量',
    default_notional: '按约两万元' }[s.sampleBasis];
  const amount = s.avgAmount10dYuan == null ? '样本不足' : (s.avgAmount10dYuan / 1e8).toFixed(2) + ' 亿元';
  const cost = s.zeroCost ? '零成本' : s.effectiveRoundTripCostPct.toFixed(3) + '% · 振幅覆盖 ' +
    s.ampToCostRatio.toFixed(2) + ' 倍' + (s.minCommissionImpact ? ' · 受最低佣金影响' : '');
  const tr = item.kind === 'etf' ? 'ETF 不计换手' : s.turnoverRatePct == null ? '暂无有效换手' : s.turnoverRatePct.toFixed(2) + '%';
  return `<section class="drawer-card mt-8 t0-check">
    <strong>做 T 适配度体检</strong> ${suitabilityBadge(s)}
    <div class="t0-check-grid">
      <span>近 ${s.sampleDays} 日均振幅 <b>${s.avgAmp10dPct.toFixed(2)}%</b> · 截至 ${esc(s.asOfTradeDate)}</span>
      <span>估算日均额 <b>${amount}</b> · ${s.liquidityValidDays} 日有效</span>
      <span>往返成本 <b>${cost}</b></span><span>折算全日换手 <b>${tr}</b></span>
    </div>
    <p>${s.liveQuoteValid ? '实时价' : '历史收盘参考'} ${fmtPrice(s.refPrice)} · ${basis}试算 ${s.sampleShares} 股 · 本金约 ${s.sampleNotionalYuan.toLocaleString('zh-CN')} 元</p>
    <p class="hint">历史回放默认按整份底仓试算。适配度仅衡量波动、流动性与摩擦成本，不代表盈利概率，不替代盘中风控与主防线。</p>
  </section>`;
}

/** 管理共用编辑弹窗和各类表单提交。 */
export function createDialogs({ refreshDialogHealth, editor, editorForm, editorTitle, editorFields, editorError, state, api, notify, strategyLabel, openBacktest, runAction, locateWatchItem }) {
  let positionPrefill = null;
  let detail = null;
  const save = editorForm?.querySelector('[type="submit"]');
  const cancel = editorForm?.querySelector('.cancel');

  const currentStudyId = () => state.data?.capabilities?.autoBacktest && detail?.item.id;

  function closeDetail() {
    save.hidden = false;
    save.textContent = '保存';
    save.removeAttribute('aria-busy');
    if (cancel) cancel.textContent = '取消';
    if (!detail) return;
    detail.market?.destroy();
    detail.chart?.destroy();
    detail.abort?.abort();
    detail.noticeAbort?.abort();
    clearTimeout(detail.timer);
    detail = null;
    editor.classList.remove('stock-drawer', 'drawer-wide');
  }

  /** 每次打开独立持有请求、图表和原自选身份，轮询只替换实时区域。 */
  function openDetail(item, source = null, showChart = false) {
    if (!item) return;
    closeDetail();
    const mode = item.id ? 'watch' : source ? 'screener' : 'lookup';
    const charts = state.data.capabilities?.intradayCharts;
    const isStockItem = item.kind ? item.kind === 'stock'
      : /^(?:sh60|sh68|sz00|sz30|bj[489]|60|68|00|30)\d{4}$/i.test(String(item.tencentCode || item.code || ''));
    const showNoticeAudit = Boolean(state.data.capabilities?.aiNoticeAudit && (mode === 'watch' || mode === 'screener') && isStockItem);
    const view = detail = { item, source: source ? { ...source } : null, mode,
      identity: item.id ? { expectedWatchId: item.id, expectedDecisionRevision: item.decisionRevision } : {},
      code: item.tencentCode || item.code };
    positionPrefill = null;
    state.dialogSubmit = null;
    editorTitle.textContent = `${item.name} · ${item.code}`;
    editorError.hidden = true;
    editor.classList.add('stock-drawer');
    const chartReadOnly = Boolean(state.data?.capabilities?.intradayChartReadOnly || state.data?.capabilities?.midLongMode);
    editorFields.innerHTML = `${charts ? chartPanelMarkup(mode, chartReadOnly) : ''}
      <div data-detail-body>
      <section class="detail-band" data-live></section>
      ${state.data.capabilities?.coreIntradayT0 && item.positionStatus === 'holding' ? `<fieldset class="detail-band t0-panel" data-t0-panel disabled>
        <legend>日内做 T</legend>
        <label>单只模式 <select data-t0-policy><option value="">跟随默认</option><option value="off">关闭</option>
          <option value="conservative">保守</option><option value="core_t0">底仓做 T</option></select></label>
        <p class="hint" data-t0-effective></p>
        <p data-t0-result aria-live="polite"></p>
        <div class="actions"><button type="button" data-t0-clear hidden>清除跟踪</button>
          <button type="button" data-t0-renew hidden>按当前持仓和费率确认继续</button></div>
        <details><summary>半边跟踪与试算 · 仅跟踪，不记账，仅本次运行内</summary>
          <div class="t0-fields">
            <label>方向<select data-t0-direction><option value="t_sell">高抛后盯买回</option><option value="t_buy">低吸后盯卖出</option></select></label>
            <label>口径<select data-t0-mode><option value="simulation">试算（双边滑点）</option><option value="executed">已成交（单边滑点）</option></select></label>
            <label>参考价<input type="number" min="0.001" step="0.001" data-t0-price></label>
            <label>股数（选填）<input type="number" min="1" step="1" data-t0-shares></label>
          </div>
          <div class="actions"><button type="button" data-t0-entry>先去记一笔</button>
            <button type="button" data-t0-quote>使用当前报价</button><button type="button" data-t0-reset>重置输入</button>
            <button type="button" data-t0-save>开始跟踪</button></div>
        </details><p class="hint" data-t0-message role="status"></p>
      </fieldset>` : ''}
      ${showNoticeAudit ? `<section class="detail-band ai-card" data-notice-panel>
        <div class="drawer-ai-head">
          <h3>公告与基本面 AI 排雷 <span class="badge ai">仅供参考</span></h3>
          <div class="actions">
            ${state.data.capabilities?.marketNewsRefresh ? '<button type="button" class="small" data-notice-sync>同步近 30 日公告</button>' : ''}
            <button type="button" class="small ai" data-notice-run>一键 AI 排雷</button>
          </div>
        </div>
        <div class="mt-6" data-notice-status></div>
        <div class="mt-6" data-notice-result aria-live="polite"></div>
      </section>` : ''}
      ${mode === 'watch' && !state.data.capabilities?.midLongMode ? `<details class="detail-band drawer-fold" data-detail-factors>
        <summary><span>短线数学因子拆解（8 项）</span><span class="hint" data-factors-badge></span></summary>
        <div class="drawer-factors-body" data-factors-body></div>
      </details>` : ''}
      ${state.data.capabilities?.autoBacktest ? `<section class="detail-band">
        <div data-study></div>
        <button type="button" data-run-study>运行完整回测与 K 线（可能联网）</button>
        <div data-study-run></div><div data-study-chart hidden><div class="kline-readout"></div><div class="kline-canvas"></div></div>
      </section>` : ''}
      ${!state.data.capabilities?.midLongMode ? '<div class="actions mt-8"><button type="button" data-full-backtest>进入完整回测页</button></div>' : ''}</div>`;
    mountIntraday(view);
    if (showNoticeAudit) mountNoticeAudit(view);
    save.hidden = true;
    if (cancel) cancel.textContent = '关闭';
    const fullBtBtn = editorFields.querySelector('[data-full-backtest]');
    if (fullBtBtn) {
      fullBtBtn.onclick = () => {
        editor.close();
        openBacktest(item, { autoRun: false });
      };
    }
    showDialog();
    if (charts) view.market = mountMarketPanel(view, showChart || mode === 'lookup');
    if (currentStudyId() && !state.offline) {
      // 打开即用原 ID 重验，避免在两次全页轮询之间展示失效的本地成绩。
      editorFields.querySelector('[data-live]').innerHTML = `<p class="muted">正在加载最新持仓信息…</p>
        <div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line short"></div></div>`;
      const runStudyBtn = editorFields.querySelector('[data-run-study]');
      if (runStudyBtn) runStudyBtn.disabled = true;
      if (fullBtBtn) fullBtBtn.disabled = true;
      void refreshDialogHealth();
    } else updateDetail(state.offline ? null : state.data);
    const run = editorFields.querySelector('[data-run-study]');
    if (run) run.onclick = () => runStudy(view, run);
    const expiresAt = Date.parse(view.source?.validUntil);
    if (mode === 'screener' && !view.source?.snapshotExpired && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
      view.timer = setTimeout(() => {
        if (detail !== view || item.id) return;
        view.source.snapshotExpired = true;
        updateDetail(view.health ?? (state.offline ? null : state.data));
      }, Math.max(0, expiresAt - Date.now()));
    }
  }

  /** 图表跟随服务端上海交易阶段。健康轮询只在交易阶段或上下文改变时唤醒加载。 */
  function mountMarketPanel(view, initial) {
    const panel = editorFields.querySelector('[data-market-panel]');
    const body = editorFields.querySelector('[data-detail-body]');
    const tabs = editorFields.querySelectorAll('[data-detail-tab]');
    const find = name => panel.querySelector('[data-market-' + name + ']');
    const periods = panel.querySelectorAll('[data-period]');
    const message = find('status'), join = find('join'), dates = find('dates');
    const coverageBox = find('coverage'), expiredBox = find('expired');
    const CLOSE_RETRY_DELAYS = [15000, 30000];
    let selected = initial, timeframe = 'timeline', date = '', timer, controller, expiredController, chart, payload, mountedKey;
    let failed = false, laggingWindows = 0, closeRetries = 0, pendingPhaseRefresh = false, lastArchivedDates = [];
    const visible = () => detail === view && selected && editor.open && !document.hidden && !state.offline &&
      !view.blocked && (view.health ?? state.data)?.capabilities?.intradayCharts;

    const replay = mountReplayPanel(panel, api, (day) => select('timeline', day), visible);
    function clearExpired() {
      expiredController?.abort();
      expiredController = null;
      if (expiredBox) { expiredBox.hidden = true; expiredBox.replaceChildren(); }
    }
    function clearChart() {
      replay.clear();
      chart?.destroy();
      chart = payload = null;
      panel.querySelector('.kline-readout').textContent = '';
      panel.querySelector('.kline-canvas').replaceChildren();
      find('summary').textContent = '';
      if (coverageBox) coverageBox.textContent = '';
      find('layers').hidden = join.hidden = true;
    }
    function stop(keepStats = false) {
      failed = false;
      laggingWindows = 0;
      closeRetries = 0;
      pendingPhaseRefresh = false;
      replay.cancel(keepStats);
      clearTimeout(timer);
      timer = null;
      controller?.abort();
      controller = null;
      clearExpired();
      clearChart();
    }
    function layers() {
      if (!chart) return;
      const { current, health } = view;
      const raw = health?.latestSignals?.[current?.secid];
      const sig = current?.enabled && raw?.quoteCurrent && !watchSignalPauseReason(current, raw, { scanner: health.scanner })
        ? currentWatchSignal(current, raw) : null;
      const holding = current?.positionStatus === 'holding' && !current.valuationBasisPending &&
        !date && sig?.levels?.quoteDate === payload.date && payload.date === health?.serverDate &&
        payload.referenceReady && !payload.cached && !payload.historicalUpstreamOnly && !payload.bars.at(-1)?.forming &&
        payload.reason !== 'daily_changed' && timeframe !== '1d';
      const lines = [];
      find('holding').parentElement.hidden = !holding;
      if (holding && find('holding').checked) {
        if (current.costPrice > 0) lines.push(['成本', current.costPrice, '#8b5cf6']);
        const price = activeStopPrice(current, sig);
        if (price) lines.push(['防线', price, '#d93025']);
      }
      find('rb').parentElement.hidden = !payload.rBreaker;
      if (payload.rBreaker && find('rb').checked) {
        for (const [key, label] of [['bBreak','突破买'],['sSetup','观察卖'],['sEnter','反转卖'],
          ['pivot','中轴'],['bEnter','反转买'],['bSetup','观察买'],['sBreak','突破卖']]) {
          lines.push([label, payload.rBreaker[key], '#0d9488']);
        }
      }
      find('vwap').parentElement.hidden = timeframe !== 'timeline' || payload.kind === 'index';
      find('layers').hidden = timeframe !== 'timeline' && !holding;
      chart.layers({ vwap: find('vwap').checked, lines });
    }

    function render(data) {
      clearExpired();
      if (data.emptyState) {
        clearChart();
        payload = data;
        message.textContent = data.emptyReason || '当前暂无当日分时数据';
        find('summary').textContent = `${data.date} · 当日简单分时（只读）`;
        return;
      }
      const key = [timeframe, data.date, data.prevClose, data.source, data.basis].join('|');
      if (chart && mountedKey === key && timeframe !== '1d') chart.update(data);
      else {
        clearChart();
        chart = mountIntradayTimelineChart(panel, data, d => select('timeline', d));
        mountedKey = key;
      }
      payload = data;
      if (!needsCloseRetry(data)) closeRetries = 0;
      if (view.mode === 'lookup') {
        editorTitle.textContent = data.name === data.symbol ? data.symbol : data.name + ' · ' + data.symbol;
        join.hidden = data.kind === 'index' || view.health?.watchlist.some(w => w.tencentCode === data.symbol);
      }
      const source = { eastmoney: '东方财富', sina: '新浪', tencent: '腾讯', local: '本地日线' }[data.source] || data.source;
      const notes = [data.date, source, data.basis === 'qfq' ? '前复权' : '原价'];
      const waiting = waitingForToday(data);
      laggingWindows = waiting ? Math.min(laggingWindows + 1, 4) : 0;
      if (waiting && ['morning','afternoon'].includes(refreshPhase())) notes.push('尚无当日柱，等待更新');
      if (data.historicalUpstreamOnly) notes.push('上游只读 · 未定稿');
      else if (data.finalized) notes.push('已核验');
      else notes.push(data.reason === 'daily_changed' ? '日线已变更 · 待复核' : '未定稿 · 仅供看图');
      if (data.cached) notes.push('上次采集 ' + fmtTime(data.capturedAt));
      if (data.behind) notes.push('末段分钟缺失，行情滞后');
      if (data.referenceReady === false) notes.push('前收待核验');
      if (data.bars.at(-1)?.forming) notes.push('末柱形成中');
      if (data.sampledOhlc) notes.push('高低价为抽样值');
      if (data.kind !== 'index' && data.vwapEstimated) notes.push('均价为估算');
      if (data.exRightTruncatedAt) notes.push('口径断点，已从 ' + data.exRightTruncatedAt + ' 截取');
      if (timeframe === 'timeline' && data.timeline.some(b => b.missing)) notes.push('部分分钟缺失');
      find('summary').textContent = notes.join(' · ');
      if (coverageBox) {
        const cov = data.archiveCoverage;
        const ret = (view.health ?? state.data)?.intradayRetention;
        const covParts = [];
        if (cov) {
          covParts.push(cov.archivedDays > 0
            ? `本标本地 1m 已归档 ${cov.archivedDays} 日（${cov.earliestDate} ~ ${cov.latestDate}）`
            : '本标本地尚无 1m 归档');
        }
        if (ret) {
          covParts.push(ret.enabled ? `全局滚动保留 ${ret.days} 天（含今日，截止 ${ret.cutoff}）` : `全局保留 ${ret.days} 天（未确认开启清理）`);
        }
        if (data.kind !== 'index' && (view.health ?? state.data)?.capabilities?.intradayReplay) {
          covParts.push('历史做 T 模拟默认覆盖近 60 交易日（上限 120 日）');
        }
        coverageBox.textContent = covParts.join(' · ');
      }
      message.textContent = '';
      const days = data.archivedMinuteDates;
      lastArchivedDates = days || [];
      const idx = days.indexOf(data.date);
      dates.replaceChildren(new Option('最新', ''), ...days.slice().reverse().map(d => new Option(d, d)));
      dates.value = date;
      find('prev').disabled = idx <= 0;
      find('next').disabled = idx < 0 || idx >= days.length - 1;
      find('history').hidden = timeframe === '1d' || !days.length;
      layers();
      replay.update(chart, data, (view.health ?? state.data)?.capabilities, Boolean(date));
    }

    // 11:30 午休收口、15:00 收盘、日线定稿及补档启动各复查一次，休市与盘后不持续轮询。
    function refreshPhase() {
      const { phase, time } = (view.health ?? state.data)?.scanner?.session ?? {};
      const minute = time?.minutesOfDay;
      if (phase === 'morning' || (phase === 'afternoon' && minute < 900)) return phase;
      if (phase === 'midday_break') return 'midday_close';
      if ((phase === 'afternoon' || phase === 'closed') && minute >= 900 && minute <= 912) {
        if (minute < 905) return 'closing';
        return minute < 912 ? 'settling' : 'archive';
      }
      return '';
    }
    // “最新”是查询意图。首根长周期柱尚未返回时，末柱日期仍然是上一交易日。
    function waitingForToday(data) {
      return !date && ['15m','30m','60m'].includes(timeframe) && data.historicalUpstreamOnly &&
        data.date < (view.health ?? state.data)?.serverDate;
    }
    function needsCloseRetry(data = payload) {
      const today = (view.health ?? state.data)?.serverDate;
      return Boolean(data && data.date === today && !data.finalized && !data.historicalUpstreamOnly &&
        (data.behind || data.bars?.at(-1)?.forming));
    }
    function canRefresh() {
      const today = (view.health ?? state.data)?.serverDate;
      return visible() && timeframe !== '1d' && (!date || date === today) &&
        payload && !payload.emptyState && !payload.finalized && (payload.date === today || waitingForToday(payload));
    }
    function schedule() {
      const phase = refreshPhase();
      if (canRefresh() && (phase === 'morning' || phase === 'afternoon')) {
        if (!timer && !controller) {
          // 缺当日柱时按 20、40、80、120 秒退避；出现当日柱后恢复常规频率。
          const delay = Math.min(120000, 20000 * 2 ** Math.max(0, laggingWindows - 1));
          timer = setTimeout(() => { timer = null; void load(true); }, delay);
        }
        return;
      }
      if (canRefresh() && (phase === 'midday_close' || phase === 'closing') &&
          needsCloseRetry(payload) && closeRetries < CLOSE_RETRY_DELAYS.length) {
        if (!timer && !controller) {
          const delay = CLOSE_RETRY_DELAYS[closeRetries];
          timer = setTimeout(() => {
            timer = null;
            closeRetries++;
            void load(true);
          }, delay);
        }
        return;
      }
      clearTimeout(timer);
      timer = null;
    }
    async function load(refresh = false, allowReselect = true) {
      if (!visible()) return;
      failed = false;
      clearTimeout(timer);
      timer = null;
      controller?.abort();
      const request = controller = new AbortController();
      message.textContent = payload ? '正在刷新…' : '正在加载行情…';
      try {
        const data = await api.getIntradayChart({ code: view.code, timeframe, ...(date ? { date } : {}),
          refresh: refresh ? 1 : 0 }, { signal: request.signal });
        if (controller === request && visible()) render(data);
      } catch (error) {
        if (controller !== request || !visible()) return;
        clearChart();
        // 服务端已确认上下文跨界，最新图可按新的服务器时间重选一次。历史请求不改选日。
        if (allowReselect && !date && error.status === 409 && error.code === 'chart_changed') {
          return load(true, false);
        }
        failed = true;
        if (error.status === 410 && error.code === 'intraday_expired' && expiredBox) {
          message.textContent = '';
          if (lastArchivedDates.length && timeframe !== '1d') {
            dates.replaceChildren(new Option('最新', ''), ...lastArchivedDates.slice().reverse().map(d => new Option(d, d)));
            dates.value = lastArchivedDates.includes(date) ? date : '';
            find('history').hidden = false;
          }
          expiredBox.hidden = false;
          expiredBox.innerHTML = `<div class="expired-box">
            <div class="actions"><span class="badge warn">分钟归档已超期</span><strong>${esc(error.message)}</strong></div>
            <p class="hint mt-4">历史日 K 与实盘观察事件不受分钟保留期影响，可切回日 K 查看历史走势或返回最新分时。</p>
            <div class="actions mt-8">
              <button type="button" class="small" data-expired-daily>查看日 K 走势</button>
              <button type="button" class="small" data-expired-latest>返回最新分时</button>
            </div>
            <div class="mt-8" data-expired-events></div>
          </div>`;
          expiredBox.querySelector('[data-expired-daily]').onclick = () => select('1d', '');
          expiredBox.querySelector('[data-expired-latest]').onclick = () => select('timeline', '');
          if (date && (view.health ?? state.data)?.capabilities?.intradayReplay) {
            const evReq = expiredController = new AbortController();
            const evRoot = expiredBox.querySelector('[data-expired-events]');
            evRoot.textContent = '正在读取独立保留的当日实盘观察记录…';
            api.getIntradayReplay({ code: view.code, date }, { signal: evReq.signal }).then(res => {
              if (expiredController !== evReq || !visible()) return;
              const events = res.intraday_t0_events || [];
              evRoot.innerHTML = `<p class="hint">${esc(res.tradeDate || date)} · ${esc(res.skippedReason || '该日分钟线已超期清理')}</p>` +
                (events.length
                  ? `<div class="mt-4"><strong>独立保留的实盘做 T 观察记录（${events.length} 条）</strong>` +
                    events.map(e => `<p class="hint mt-4">${replayTime(e.minute)} ${replaySide(e)} ${fmtPrice(e.price)} · ${e.pushed ? '独立推送' : e.waveCovered ? '波段已覆盖' : '未推送'} · ${esc(e.reason)}</p>`).join('') + '</div>'
                  : '<p class="hint mt-4">该交易日无留存的实盘做 T 观察记录。</p>');
            }).catch(err => {
              if (expiredController === evReq && !evReq.signal.aborted && visible()) evRoot.textContent = err.message;
            });
          }
          return;
        }
        message.textContent = error.message;
      } finally {
        if (controller === request) {
          controller = null;
          const retryPhase = pendingPhaseRefresh;
          pendingPhaseRefresh = false;
          const phase = refreshPhase();
          if (retryPhase && visible() && payload && timeframe !== '1d' &&
              (canRefresh() || (!date && ['morning', 'afternoon', 'midday_close', 'closing'].includes(phase) &&
                (payload.date !== (view.health ?? state.data)?.serverDate || payload.emptyState)))) {
            void load(true);
          } else {
            schedule();
          }
        }
      }
    }
    function select(next, day = '') {
      stop(true);
      timeframe = next;
      date = day;
      find('history').hidden = true;
      for (const button of periods) button.setAttribute('aria-pressed', String(button.dataset.period === timeframe));
      void load();
    }
    // 切域、跨日或回放能力变更后，历史图也要重新读取。普通健康轮询只更新持仓线。
    let contextKey, lastPhase;
    function sync() {
      const health = view.health ?? state.data;
      const phase = refreshPhase();
      const phaseChanged = phase !== lastPhase;
      const entered = phase && phaseChanged;
      if (phaseChanged) closeRetries = 0;
      lastPhase = phase;
      const nextKey = JSON.stringify([health?.serverDate, health?.dataEngine, health?.marketGateway?.mode,
        health?.capabilities?.intradayReplay, health?.capabilities?.intradayReplayVwap, health?.intradayRetention?.cutoff]);
      if (contextKey && nextKey !== contextKey) {
        stop();
        lastArchivedDates = [];
        dates.replaceChildren();
        find('history').hidden = true;
      }
      contextKey = nextKey;
      const wantsPhaseRefresh = Boolean(payload && entered && timeframe !== '1d' &&
        (canRefresh() || (!date && ['morning', 'afternoon', 'midday_close', 'closing'].includes(phase) &&
          (payload.date !== health.serverDate || payload.emptyState))));
      if (!visible()) {
        stop();
        message.textContent = state.offline ? '服务离线，行情图表已暂停' : '行情已暂停，请重新核验';
      } else if (wantsPhaseRefresh) {
        if (controller) pendingPhaseRefresh = true;
        else {
          pendingPhaseRefresh = false;
          void load(true);
        }
      } else if (payload) {
        layers();
        schedule();
      } else if (!controller && !failed) void load();
    }
    function switchTab(active) {
      selected = active;
      body.hidden = active;
      panel.hidden = !active;
      editor.classList.toggle('drawer-wide', active && find('wide').getAttribute('aria-pressed') === 'true');
      for (const button of tabs) button.setAttribute('aria-pressed', String(active === (button.dataset.detailTab === 'chart')));
      sync();
    }
    for (const button of tabs) button.onclick = () => switchTab(button.dataset.detailTab === 'chart');
    for (const button of periods) button.onclick = () => select(button.dataset.period, button.dataset.period === '1d' ? '' : date);
    dates.onchange = () => select('timeline', dates.value);
    for (const [direction, offset] of [['prev', -1], ['next', 1]]) find(direction).onclick = () => {
      const days = payload?.archivedMinuteDates;
      const to = days?.[days.indexOf(payload.date) + offset];
      if (to) select('timeline', to);
    };
    find('wide').onclick = () => {
      const wide = editor.classList.toggle('drawer-wide');
      find('wide').setAttribute('aria-pressed', String(wide));
      find('wide').textContent = wide ? '恢复宽度' : '宽屏看图';
    };
    find('refresh').onclick = () => { closeRetries = 0; pendingPhaseRefresh = false; replay.cancel(false); void load(true); };
    find('layers').onchange = layers;
    join.onclick = async () => {
      if (!visible() || !payload || payload.kind === 'index') return;
      const code = payload.symbol;
      const ok = await runAction('saveWatchItem', { code, preferredStrategy: 'auto', createOnly: true }, '已加入自选观察', { button: join });
      const item = state.data?.watchlist.find(w => w.tencentCode === code);
      if (ok && item && detail === view) openDetail(item, null, true);
    };
    document.addEventListener('visibilitychange', sync);
    switchTab(initial);
    return { sync, destroy() {
      document.removeEventListener('visibilitychange', sync);
      stop();
    } };
  }

  /** 抽屉轮询只更新只读输出。首次编辑时锁定原登记和日期，避免跨窗口覆盖。 */
  function mountIntraday(view) {
    const panel = editorFields.querySelector('[data-t0-panel]');
    if (!panel) return;
    const find = name => panel.querySelector('[data-t0-' + name + ']');
    const policy = find('policy'), price = find('price'), shares = find('shares');
    const direction = find('direction'), mode = find('mode');
    const message = find('message');
    const resetDraft = () => {
      view.draft = view.prefill = null;
      price.value = shares.value = '';
      message.textContent = '';
    };
    const edit = () => {
      view.draft ??= { expectedLegId: view.leg?.legId ?? null, expectedTradeDate: view.health.serverDate };
    };
    for (const field of [price, shares, direction, mode]) field.oninput = () => {
      edit();
      if (field === price) view.prefill = null;
    };
    find('reset').onclick = resetDraft;
    find('quote').onclick = () => {
      if (!view.quote) return;
      edit();
      price.value = view.quote.price;
      view.prefill = { prefilledSignalId: view.quote.id, prefilledQuoteObservedAt: view.quote.levels.quoteObservedAt };
    };
    find('entry').onclick = () => editorFields.querySelector('[data-entry]')?.click();
    async function send(command, body) {
      if (view.sending || view.blocked) return;
      view.sending = true;
      panel.disabled = true;
      message.textContent = '';
      try {
        const result = await api[command]({ watchId: view.item.id, ...body });
        if (detail !== view) return;
        if (command !== 'setIntradayPolicy') resetDraft();
        notify(result.feesChanged ? '已重新登记，按最新费率试算' : result.quantityWarning || '已保存');
      } catch (error) {
        if (detail !== view) return;
        message.textContent = error.message;
        if (command === 'setIntradayPolicy') policy.value = view.expectedPolicy ?? '';
      } finally {
        if (detail === view) {
          view.sending = false;
          await refreshDialogHealth();
        }
      }
    }
    policy.onchange = () => send('setIntradayPolicy', { decisionRevision: view.item.decisionRevision,
      expectedPolicy: view.expectedPolicy, policy: policy.value || null });
    find('save').onclick = () => {
      if (!price.value || !price.reportValidity() || !shares.reportValidity()) {
        message.textContent = '请核对参考价和数量';
        return;
      }
      edit();
      void send('saveIntradayLeg', { ...view.draft, ...view.prefill, decisionRevision: view.item.decisionRevision,
        refPrice: price.value, shares: shares.value ? Number(shares.value) : null, mode: mode.value, legAction: direction.value });
    };
    find('clear').onclick = () => send('clearIntradayLeg', { legId: view.leg.legId });
    find('renew').onclick = () => {
      const leg = view.leg;
      void send('saveIntradayLeg', { expectedLegId: leg.legId, expectedTradeDate: leg.expectedTradeDate,
        decisionRevision: view.item.decisionRevision, refPrice: leg.refPrice, shares: leg.shares, mode: leg.mode, legAction: leg.legAction });
    };
    view.updateIntraday = () => {
      const { current, health } = view;
      panel.disabled = view.sending || view.blocked || !health?.capabilities?.coreIntradayT0;
      const raw = health?.latestSignals[view.item.secid];
      view.quote = !panel.disabled && raw?.quoteCurrent && !watchSignalPauseReason(current, raw, { scanner: health.scanner })
        ? currentWatchSignal(current, raw) : null;
      if (view.prefill && (view.quote?.id !== view.prefill.prefilledSignalId ||
          view.quote?.levels.quoteObservedAt !== view.prefill.prefilledQuoteObservedAt || view.quote.price !== Number(price.value))) {
        view.prefill = null;
        price.value = '';
        message.textContent = '参考报价已变化，请重新取价或填写实际成交价';
      }
      find('quote').disabled = !view.quote;
      if (panel.disabled) {
        find('result').textContent = view.sending ? '正在保存…' : '实时跟踪已暂停，请重新核验持仓和行情';
        return;
      }
      const status = current.intradayT0;
      const leg = view.leg = current.intradayT0Leg;
      if (view.draft && view.draft.expectedLegId !== (leg?.legId ?? null))
        message.textContent = '跟踪记录已变化，请先重置输入并核对最新记录';
      view.expectedPolicy = status?.policySource === 'target' ? status.effectivePolicy : null;
      policy.value = view.expectedPolicy ?? '';
      find('effective').textContent = '当前生效 · ' + ({ conservative: '保守', off: '关闭',
        core_t0: '底仓做 T · 高抛独立观察，低吸仍受大盘和防线限制' }[status?.effectivePolicy] ?? '待核验');
      find('clear').hidden = !leg;
      find('renew').hidden = leg?.status !== 'paused_revision';
      find('save').textContent = leg ? '替换跟踪' : '开始跟踪';
      find('result').textContent = leg ? legDescription(leg, current.kind) : '暂无跟踪';
    };
  }

  function legDescription(leg, kind) {
    const value = n => n == null ? '待核验' : n.toFixed(kind === 'etf' ? 3 : 2);
    const parts = [`${leg.mode === 'executed' ? '已成交' : '试算'} · ${leg.legAction === 't_sell' ? '高抛后买回' : '低吸后卖出'} ${leg.refPrice} 元 · ${leg.shares ?? '未知'} 股`];
    if (leg.quantityWarning) parts.push(leg.quantityWarning);
    if (leg.reason) parts.push(leg.reason);
    if (leg.status === 'active') {
      parts.push('毛差 ' + fmtPct(leg.grossSpreadPct));
      if (!leg.shares) parts.push('比例费率约 ' + leg.roundTripCostPct.toFixed(3) + '%，未计最低佣金');
      else {
        parts.push('估算净差 ' + fmtPct(leg.netSpreadPct));
        parts.push('保本 ' + (leg.breakevenReachable ? value(leg.breakevenBackPrice) : '今日不可达'));
        parts.push('+0.8% 目标 ' + (leg.targetReachable ? value(leg.targetBackPrice) : '今日不可达'));
        if (leg.inTargetZone) parts.push('已进入回接参考区');
      }
    } else if (leg.status === 'paused' && (leg.breakevenReachable !== null || (!leg.shares && leg.roundTripCostPct != null))) {
      if (!leg.shares) parts.push('比例费率约 ' + leg.roundTripCostPct.toFixed(3) + '%，未计最低佣金');
      else {
        parts.push('保本 ' + (leg.breakevenReachable ? value(leg.breakevenBackPrice) : '今日不可达'));
        parts.push('+0.8% 目标 ' + (leg.targetReachable ? value(leg.targetBackPrice) : '今日不可达'));
      }
    }
    return parts.join(' · ');
  }

  /** 个股详情 5B：先同步近 30 日公告，再按公告材料和授权财务指标按需 AI 排雷（绝不修改量化动作）。 */
  function mountNoticeAudit(view) {
    const panel = editorFields.querySelector('[data-notice-panel]');
    if (!panel) return;
    const syncBtn = panel.querySelector('[data-notice-sync]');
    const runBtn = panel.querySelector('[data-notice-run]');
    const statusBox = panel.querySelector('[data-notice-status]');
    const resultBox = panel.querySelector('[data-notice-result]');
    let busy = false;

    const isAlive = () => detail === view && editor.open && !view.blocked;

    function renderStatus(health) {
      const h = health ?? view.health ?? state.data;
      const mi = h?.marketIntel;
      const ai = h?.aiInsights;
      const sync = view.noticeSync;
      const emptyConfirmed = Boolean(sync && sync.status === 'ok' && (!sync.items || sync.items.length === 0));
      if (syncBtn) {
        syncBtn.disabled = Boolean(busy || view.blocked || state.offline || !mi?.ready || !mi?.hithinkConfigured);
        if (busy && view.noticePhase === 'sync') syncBtn.setAttribute('aria-busy', 'true');
        else syncBtn.removeAttribute('aria-busy');
        syncBtn.textContent = busy && view.noticePhase === 'sync' ? '同步中…' : '同步近 30 日公告';
      }
      if (runBtn) {
        const hasAudit = view.noticeAudit?.status === 'ok';
        runBtn.disabled = Boolean(busy || view.blocked || state.offline || !ai?.configured || !ai?.ready || emptyConfirmed);
        if (busy && view.noticePhase === 'audit') runBtn.setAttribute('aria-busy', 'true');
        else runBtn.removeAttribute('aria-busy');
        runBtn.textContent = busy && view.noticePhase === 'audit' ? '排雷中…' : hasAudit ? '重新排雷' : '一键 AI 排雷';
      }

      const parts = [];
      if (view.blocked) {
        parts.push('<p class="hint">实时连接或标的上下文已失效，公告排雷已暂停。</p>');
      } else {
        if (!ai?.configured) {
          parts.push('<p class="hint">尚未配置 AI 接口（请在「系统设置」填写地址、模型与 API Key 后启用排雷）。</p>');
        } else if (!ai?.ready) {
          parts.push(`<p class="hint">${esc(formatIntelError({ code: ai?.reason || 'intel_unavailable' }))}</p>`);
        }
        if (!mi?.hithinkConfigured) {
          parts.push('<p class="hint">未配置同花顺 API Key，仅可对本地已有公告缓存执行排雷。</p>');
        }
        if (sync) {
          const count = sync.items?.length ?? 0;
          const reason = sync.missingReason ? ` · ${formatNewsMissingReason(sync.missingReason)}` : '';
          parts.push(`<p class="hint">近 30 日本地公告 <strong>${count}</strong> 条${sync.lastSuccessAt ? `（同步于 ${fmtTime(sync.lastSuccessAt)}）` : ''}${esc(reason)}</p>`);
          if (count > 0) {
            parts.push(`<ul class="notice-mini-list mt-4">${sync.items.slice(0, 5).map(n =>
              `<li><span class="num muted">${esc(n.effectiveTradeDate || '')}</span> ${esc(n.title)}</li>`).join('')}</ul>`);
          } else if (sync.status === 'ok') {
            parts.push('<p class="hint mt-4">近 30 日暂无公告，不调用财务接口或大模型（亦不代表无基本面风险）。</p>');
          }
        } else if (ai?.configured && ai?.ready) {
          parts.push('<p class="hint">点击「同步近 30 日公告」查看原始公告，或直接点击「一键 AI 排雷」按需解读（不修改量化评分与动作）。</p>');
        }
        if (view.noticeSyncError) {
          parts.push(`<p class="badge warn mt-4">${esc(view.noticeSyncError)}</p>`);
        }
      }
      statusBox.innerHTML = parts.join('');
    }

    function renderResult() {
      if (busy && view.noticePhase === 'audit') {
        resultBox.innerHTML = '<div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line short"></div></div>';
        return;
      }
      if (view.noticeAuditError) {
        resultBox.innerHTML = `<div class="screener-error"><p class="badge warn">AI 排雷未完成</p><p class="mt-4">${esc(view.noticeAuditError)}</p></div>`;
        return;
      }
      const res = view.noticeAudit;
      if (!res) {
        resultBox.textContent = '';
        return;
      }
      if (res.status === 'no_material') {
        resultBox.innerHTML = renderAiObservations(res);
        return;
      }
      const finNote = formatFinancialStatus(res.financialStatus);
      const header = `${res.code || view.code} · 依据 ${res.noticeCount ?? 0} 条公告 · ${finNote} · ${res.cached ? '命中缓存' : '本次生成'} · ${fmtTime(res.generatedAt)}`;
      resultBox.innerHTML = `<p class="hint">${esc(header)}</p>${renderAiObservations(res)}<p class="hint mt-4">以上为基于公开公告与原始指标的 AI 条件观察，不影响量化策略评分与交易动作。</p>`;
    }

    async function syncNotices(signal) {
      view.noticeSyncError = '';
      const res = await api.refreshMarketNews({ code: view.code }, { signal });
      if (!isAlive() || signal.aborted) return null;
      view.noticeSync = res;
      return res;
    }

    if (syncBtn) {
      syncBtn.onclick = async () => {
        if (busy || !isAlive()) return;
        view.noticeAbort?.abort();
        const controller = view.noticeAbort = new AbortController();
        busy = true;
        view.noticePhase = 'sync';
        view.noticeSyncError = '';
        renderStatus();
        try {
          await syncNotices(controller.signal);
        } catch (error) {
          if (isAlive() && !controller.signal.aborted && error.status !== 401) {
            view.noticeSyncError = formatIntelError(error);
          }
        } finally {
          if (detail === view) {
            busy = false;
            view.noticePhase = '';
            renderStatus();
          }
        }
      };
    }

    if (runBtn) {
      runBtn.onclick = async () => {
        if (busy || !isAlive()) return;
        const h = view.health ?? state.data;
        const force = view.noticeAudit?.status === 'ok';
        view.noticeAbort?.abort();
        const controller = view.noticeAbort = new AbortController();
        busy = true;
        view.noticePhase = 'audit';
        view.noticeAuditError = '';
        view.noticeSyncError = '';
        renderStatus();
        renderResult();
        try {
          // 契约顺序：先同步该股近 30 日公告（若尚未同步且同花顺可用），再决定是否调用排雷。
          if (!view.noticeSync && h?.capabilities?.marketNewsRefresh && h?.marketIntel?.hithinkConfigured && h?.marketIntel?.ready) {
            view.noticePhase = 'sync';
            renderStatus();
            try {
              const synced = await syncNotices(controller.signal);
              if (!isAlive() || controller.signal.aborted) return;
              if (synced?.status === 'ok' && (!synced.items || synced.items.length === 0)) {
                view.noticeAudit = { status: 'no_material', purpose: 'notice', asOf: h?.serverDate || '', reason: 'no_notices' };
                return;
              }
            } catch (syncErr) {
              if (!isAlive() || controller.signal.aborted || syncErr.status === 401) return;
              // 冷却或瞬态失败不阻断对本地已有缓存公告的排雷
              view.noticeSyncError = formatIntelError(syncErr);
            }
          }
          view.noticePhase = 'audit';
          renderStatus();
          const res = await api.runAiNoticeAudit({ code: view.code, force }, { signal: controller.signal });
          if (!isAlive() || controller.signal.aborted) return;
          view.noticeAudit = res;
        } catch (error) {
          if (isAlive() && !controller.signal.aborted && error.status !== 401) {
            view.noticeAuditError = formatIntelError(error);
            if (['ai_context_changed', 'hithink_config_changed'].includes(error.code)) view.noticeAudit = null;
          }
        } finally {
          if (detail === view) {
            busy = false;
            view.noticePhase = '';
            renderStatus();
            renderResult();
          }
        }
      };
    }

    view.updateNoticeAudit = health => {
      renderStatus(health);
      if (view.blocked) {
        view.noticeAbort?.abort();
      }
    };
    renderStatus();
  }

  function updateDetail(health) {
    const view = detail;
    if (!view) return;
    const root = editorFields.querySelector('[data-live]');
    const { item, source } = view;
    const current = item.id && health?.watchlist.find(w => w.id === item.id);
    view.health = health;
    view.current = current;
    const changed = item.id && (!current || current.decisionRevision !== item.decisionRevision);
    const expiresAt = Date.parse(source?.validUntil);
    const expired = view.mode === 'screener' && (!source || Boolean(source.snapshotExpired) ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
      (health && source.screenerContextVersion !== health.screenerContextVersion));
    if (expired && source) source.snapshotExpired = true;
    view.snapshotExpired = Boolean(expired);
    view.blocked = !health || Boolean(changed);
    view.disabled = current && !current.enabled;
    view.market?.sync();
    if (view.mode === 'lookup') return;
    const fullBt = editorFields.querySelector('[data-full-backtest]');
    if (fullBt) fullBt.disabled = Boolean(view.blocked || view.snapshotExpired);
    view.updateIntraday?.();
    view.updateNoticeAudit?.(health);
    updateStudy(view, health);
    const updateFactors = (sigValue, opts = {}) => {
      const body = editorFields.querySelector('[data-factors-body]');
      const badge = editorFields.querySelector('[data-factors-badge]');
      if (!body) return;
      body.innerHTML = renderShortTermFactors(sigValue, opts);
      if (!badge) return;
      const st = !opts.offline && !opts.disabled && !opts.pauseReason ? sigValue?.shortTerm : null;
      badge.textContent = st ? `短线 ${st.score}/100 · ${st.regime.label}`
        : opts.offline ? '离线已暂停' : opts.disabled ? '已停用' : opts.pauseReason ? '已暂停' : '待扫描';
    };
    if (view.blocked) {
      const blockedMsg = !health ? '失去实时连接，请恢复网络后重试' : '标的或行情已变化，请关闭后重新查看';
      root.textContent = blockedMsg;
      updateFactors(null, { offline: state.offline, pauseReason: blockedMsg });
      return;
    }
    if (!current) {
      const joined = health.watchlist.some(w => w.code === item.code);
      const snapshotInfo = view.snapshotExpired
        ? `<p class="badge warn mt-4">筛选快照已过期（采集于 ${fmtTime(source?.capturedAt)}）· 旧快照价已隐藏，请查看「分时 / 日 K」最新行情</p>`
        : `<p>采集于 ${fmtTime(source.capturedAt)} · ${fmtPrice(item.price)} · ${fmtPct(item.pctChange)}</p>`;
      root.innerHTML = `<h3>选股候选 · ${esc(source?.source || source?.candidateScope || '选股中心')}</h3>
        ${snapshotInfo}
        <button type="button" data-join ${joined ? 'disabled' : ''}>${joined ? '已加入自选' : '一键加自选'}</button>`;
      const join = root.querySelector('[data-join]');
      join.onclick = async () => {
        if (view.blocked || join.disabled) return;
        const preferredStrategy = document.querySelector('#pick-strategy')?.value || 'auto';
        const ok = await runAction('saveWatchItem', { code: item.code, preferredStrategy, createOnly: true }, '已加入自选观察', { button: join });
        if (ok && detail === view) editor.close();
      };
      return;
    }
    const raw = health.latestSignals[item.secid];
    const pause = watchSignalPauseReason(current, raw, { scanner: health.scanner });
    const sig = pause ? null : currentWatchSignal(current, raw);
    updateFactors(sig, { pauseReason: pause, offline: state.offline, disabled: view.disabled });
    const held = current.positionStatus === 'holding';
    const pnlYuan = held && !current.valuationBasisPending && current.costPrice > 0 && current.holdingShares && sig
      ? (sig.price - current.costPrice) * current.holdingShares : null;
    const pnlPct = held && !current.valuationBasisPending && current.costPrice > 0 && sig
      ? ((sig.price - current.costPrice) / current.costPrice) * 100 : null;
    const pnlCls = pnlPct == null ? '' : pnlPct > 0 ? 'up' : pnlPct < 0 ? 'down' : '';
    const pctCls = sig?.pctChange > 0 ? 'up' : sig?.pctChange < 0 ? 'down' : '';
    root.innerHTML = `${view.disabled ? '<p class="badge warn mb-8">已停用监控 · 可核对账本和查看回测，自动体检与策略绑定已暂停</p>' : ''}
      <div class="drawer-hero">
        <div class="drawer-hero-price">
          <strong class="drawer-price ${pctCls}">${sig ? fmtPrice(sig.price) : esc(pause || '待扫描')}</strong>
          ${sig ? `<span class="drawer-pct ${pctCls}">${fmtPct(sig.pctChange)}</span>` : ''}
          ${sig ? `<span class="badge ${esc(sig.action)}">${esc(sig.actionLabel)}</span>` : ''}
        </div>
        <div class="drawer-hero-actions">
          <button type="button" class="primary small" data-entry>${held ? '更新持仓 / 记一笔' : '我买了'}</button>
        </div>
      </div>
      ${held ? `<div class="drawer-kv">
        <span>账本持有 <strong>${esc(current.holdingShares ?? '未登记')} 股</strong></span>
        <span>成本 <strong>${fmtPrice(current.costPrice)}</strong></span>
        ${pnlPct != null ? `<span class="${pnlCls}">浮盈 <strong>${fmtPct(pnlPct)}${pnlYuan != null ? ' · ' + fmtSignedYuan(pnlYuan) : ''}</strong></span>` : ''}
      </div>` : ''}
      ${held ? renderPriceSafetyRuler(current, sig) : ''}
      ${renderHoldingDefense(current, sig, {})}
      ${health.capabilities?.intradayT0Suitability ? suitabilityCard(current) : ''}
      ${held ? renderIntradayObservation(current.intradayT0 ?? sig?.intradayT0) : ''}
      <div class="drawer-card mt-8">
        <p class="hint">买目标 ${fmtPrice(current.targetBuyPrice)} · 卖目标 ${fmtPrice(current.targetSellPrice)} · 手设止损 ${fmtPrice(current.stopLossPrice)}</p>
        ${sig ? `<p class="mt-4"><strong>${esc(sig.actionLabel)}</strong> ${esc(sig.levels.positionAdvice || sig.levels.reentryHint?.reason || '')}</p>
          ${sig.reasons?.length || sig.risks?.length ? `<ul class="reason-list">${[...sig.reasons, ...sig.risks].map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
          ${sig.llmReview ? `<div class="llm-card"><strong>AI 复核</strong> · ${esc(sig.llmReview.summary)} <span class="hint">${esc(sig.llmReview.caution)}</span></div>` : ''}` : ''}
        <p class="hint mt-6">${esc(sig?.levels.announcementTitles?.join(' · ') || '暂无可核验公告')}</p>
      </div>`;
    root.querySelector('[data-entry]').onclick = () => {
      closeDetail();
      openPositionDialog(current, 'holding', sig, { serverDate: health.serverDate });
    };
  }
  /** 本地成绩与主动回测分区，摘要永不提供绑定操作。 */
  function studyTable(data, bind = false) {
    const rows = data.strategies || data.results;
    if (!rows) return `<p class="hint">${esc(data.reason || '等待已核验日线')}</p>`;
    const expanded = hasOosBreakdown(state, rows);
    const split = expanded && rows.find(s => s.inSampleEnd && s.oosStart);
    const best = expanded && rows.find(s => s.strategyId === data.bestStrategyId);
    const caution = ['weak', 'inactive'].includes(best?.oosStatus)
      ? `<p class="oos-caution">样本内领先策略「${esc(best.strategyName)}」样本外${best.oosStatus === 'weak' ? '转弱' : '全程空仓'}。不改变样本内排名，绑定前请重点核对买卖点与净值曲线。</p>` : '';
    return `<p class="hint">${esc(data.period.startDate)} 至 ${esc(data.period.endDate)} · ${data.period.tradingDays} 个交易日
      · 资金 ¥${data.costs.initialCapital} · 佣金万${+(data.costs.commissionRate * 10000).toFixed(4)}
      · 最低 ¥${data.costs.minCommission} · 滑点 ${fmtPct(data.costs.slippageRate * 100)}
      ${data.comparableCount != null ? ' · ' + data.comparableCount + ' 套参评' : ''}</p>
      ${split ? `<p class="hint">样本内截至 ${esc(split.inSampleEnd)}（前 70% 排名）· 样本外自 ${esc(split.oosStart)} 起（后 30% 校验）</p>` : ''}
      ${caution}
      <div class="table-scroll"><table class="study-comparison"><thead><tr><th>策略</th>
      ${expanded ? '<th>全区间 / 超额</th><th>前 70% 样本内</th><th>后 30% 样本外</th><th>成交 / 回撤</th>'
        : '<th>收益 / 相对买入持有</th><th>成交 / 胜率</th><th>最大回撤</th>'}${bind ? '<th>操作</th>' : ''}</tr></thead>
      <tbody>${rows.map(s => `<tr><td>${esc(s.strategyName)} ${data.activeStrategy === s.strategyId ? ' · 当前' : ''}
        ${data.bestStrategyId === s.strategyId ? '<span class="badge">样本内领先</span>' : ''}
        ${expanded ? oosBadge(s, data.bestStrategyId) : ''}</td>
        ${s.comparisonUnavailableReason ? `<td colspan="${expanded ? 4 : 3}">${esc(s.comparisonUnavailableReason)}</td>` :
          `<td>${fmtPct(s.totalReturnPct)} / ${fmtPct(s.excessReturnPct)}</td>
           ${expanded ? `<td>${fmtPct(s.isReturnPct)}<div class="hint">超额 ${fmtPct(s.isExcessReturnPct)}</div></td>
             <td class="${pctClass(s.oosReturnPct)}">${fmtPct(s.oosReturnPct)}<div class="hint">基准 ${fmtPct(s.oosBenchmarkPct)} · 超额 ${fmtPct(s.oosExcessReturnPct)}</div>${oosDetails(s)}</td>
             <td>${s.tradeCount ? s.tradeCount + ' 笔 · 胜率 ' + fmtPct(s.winRatePct) : '未成交'}<div class="hint">回撤 ${fmtPct(s.maxDrawdownPct)}</div></td>` :
             `<td>${s.tradeCount ? s.tradeCount + ' / ' + fmtPct(s.winRatePct) : '未成交 / —'}</td><td>${fmtPct(s.maxDrawdownPct)}</td>`}`}
        ${bind ? `<td><button type="button" class="small" data-study-plot="${esc(s.strategyId)}">买卖点</button>
        ${s.bindingToken && data.canBind && data.watchId ? `<button type="button" class="small" data-study-bind="${esc(s.strategyId)}">绑定</button>` : ''}</td>` : ''}</tr>`).join('')}</tbody></table></div>`;
  }

  function revokeStudy(view) {
    if (detail !== view) return;
    view.revoked = true;
    editorFields.querySelectorAll('[data-study-bind]').forEach(btn => btn.remove());
    const note = editorFields.querySelector('[data-study-note]');
    if (note) note.textContent = '依据变化或无法核验，仅供回看，请重新运行';
  }

  function updateStudy(view, health) {
    const summary = editorFields.querySelector('[data-study]');
    if (!summary) return;
    const run = editorFields.querySelector('[data-run-study]');
    run.disabled = Boolean(view.blocked || view.running);
    run.textContent = view.disabled ? '运行只读回测与 K 线（可能联网）' : '运行完整回测与 K 线（可能联网）';
    const study = health?.autoBacktests?.[view.item.secid];
    const generation = health?.autoBacktestGeneration?.[view.item.secid];
    if (view.blocked || view.disabled) {
      view.generation = null;
      summary.textContent = '';
      if (view.blocked || view.result?.canBind) revokeStudy(view);
      return;
    }
    if (view.item.id && view.generation !== generation) {
      view.generation = generation;
      summary.innerHTML = study && study.generation === generation ? `<h3>本地体检 · 只读</h3>
        ${study.strategies && !study.strategies.some(s => s.strategyId === study.activeStrategy) ? '<p>跟随全局组合（无单一对应回测）</p>' : ''}
        ${studyTable(study)}` : '体检依据已变化，请重新打开查看';
    }
    if (view.result?.canBind && !view.revoked) {
      const result = view.result;
      editorFields.querySelectorAll('[data-study-bind]').forEach(b => { b.disabled = true; });
      const request = view.versionRequest = {};
      api.getBacktestVersions([view.code]).then(versions => {
        if (view.versionRequest !== request) return;
        if (view !== detail || view.result !== result || view.revoked) return;
        if (versions.historyVersion !== result.historyVersion ||
            (result.styleHistoryVersion && result.styleHistoryVersion !== versions.styleHistoryVersion)) return revokeStudy(view);
        editorFields.querySelectorAll('[data-study-bind]').forEach(b => { b.disabled = Boolean(view.binding); });
      }).catch(() => { if (view.versionRequest === request && view.result === result) revokeStudy(view); });
    }
  }

  async function runStudy(view, button) {
    if (view.running || view.blocked || view.binding) return;
    const resultBox = editorFields.querySelector('[data-study-run]');
    button.disabled = view.running = true;
    button.setAttribute('aria-busy', 'true');
    view.chart?.destroy();
    editorFields.querySelector('[data-study-chart]').hidden = true;
    view.revoked = false;
    view.result = null;
    view.abort = new AbortController();
    resultBox.textContent = '正在采集并核验完整回测…';
    try {
      const result = await api.runBacktest({ code: view.code, kind: view.item.kind, includeChart: true, ...view.identity },
        { signal: view.abort.signal });
      if (view !== detail || !editor.open) return;
      view.result = result;
      result.watchId = view.identity.expectedWatchId;
      resultBox.innerHTML = `<h3>完整回测</h3><p class="hint" data-study-note>${result.watchId && result.canBind ? '请核对区间和费用后再绑定' : '只读结果'}</p>${studyTable(result, true)}`;
      const plot = strategyResult => {
        view.chart?.destroy();
        view.chart = mountBacktestKlineChart(editorFields.querySelector('[data-study-chart]'), { chartData: result.chart, strategyResult });
      };
      editorFields.querySelector('[data-study-chart]').hidden = false;
      plot(result.results[0]);
      resultBox.querySelectorAll('[data-study-plot]').forEach(b => {
        b.onclick = () => plot(result.results.find(r => r.strategyId === b.dataset.studyPlot));
      });
      resultBox.querySelectorAll('[data-study-bind]').forEach(b => {
        b.onclick = async () => {
          const strategy = b.dataset.studyBind;
          const r = result.results.find(row => row.strategyId === strategy);
          if (!r?.bindingToken || view.blocked || view.disabled || view.revoked || view.binding ||
              !confirm(`确认将 ${view.item.name} 的实盘策略切换为「${r.strategyName}」？`)) return;
          view.binding = true;
          const ok = await runAction('bindWatchStrategy', { ...view.identity, id: view.item.id, decisionRevision: view.item.decisionRevision,
            strategy, bindingRunId: result.bindingRunId, bindingToken: r.bindingToken, historyVersion: result.historyVersion,
            styleHistoryVersion: r.styleHistoryVersion || undefined }, '实盘策略已更新', { button: b });
          view.binding = false;
          revokeStudy(view);
          if (ok && detail === view) editor.close();
        };
      });
      if (view.revoked || view.blocked) revokeStudy(view);
    } catch (error) {
      if (view === detail) resultBox.textContent = error.message;
    } finally {
      view.running = false;
      button.removeAttribute('aria-busy');
      if (view === detail) button.disabled = view.blocked;
    }
  }

  const showDialog = () => {
    const submitBtn = editorForm.querySelector('[type="submit"]');
    submitBtn.disabled = false;
    submitBtn.removeAttribute('aria-busy');
    if (!editor.open) editor.showModal();
  };

  /** 刷新保护线和自动预填行情，保留用户手动填写的成交价。 */
  function checkPositionPrefill(health) {
    if (detail) updateDetail(health);
    const protection = editorFields.querySelector('[data-chandelier-watch-id]');
    if (protection) {
      const watchlist = health ? health.watchlist : state.data?.watchlist;
      const holding = watchlist?.find(item => item.id === protection.dataset.chandelierWatchId);
      const signal = health && holding ? currentWatchSignal(holding, health.latestSignals[holding.secid]) : null;
      protection.innerHTML = holding ? renderChandelierRisk(holding, signal, { offline: !health }) : '';
    }
    const prefill = positionPrefill;
    if (!prefill?.field.isConnected) return true;
    const { item, quote, field } = prefill;
    const currentItem = health?.watchlist.find(w => w.id === item.id);
    const current = currentWatchSignal(currentItem, health?.latestSignals[item.secid]);
    const available = !health?.scanner.marketDataError && !health?.scanner.targetDataErrors?.[item.secid] &&
      current?.id === quote.id && current?.levels.quoteObservedAt === quote.levels.quoteObservedAt && current.price === quote.price;
    if (available) return true;
    positionPrefill = null;
    if (prefill.referenceOnly) {
      field.hidden = true;
      return true;
    }
    if (!prefill.edited) { field.value = ''; field.oninput?.(); }
    editorError.textContent = prefill.edited ? '行情已失效，已保留手动填写的成交价。' : '参考行情已失效，请填写实际成交价。';
    editorError.hidden = false;
    return prefill.edited;
  }

  function hasAutomaticPositionPrice() {
    return Boolean(positionPrefill?.field.isConnected && !positionPrefill.edited && !positionPrefill.referenceOnly);
  }

  function automaticPositionQuote() {
    if (!hasAutomaticPositionPrice()) return {};
    return {
      prefilledSignalId: positionPrefill.quote.id,
      prefilledQuoteObservedAt: positionPrefill.quote.levels.quoteObservedAt
    };
  }
  function openWatchDialog(item = null, addHolding = false) {
    closeDetail();
    const native = state.data.marketGateway?.mode === 'native';
    const required = ['enabled', 'preferredStrategy', 'benchmarkCode', 'targetBuyPrice', 'targetSellPrice',
      'stopLossPrice', 'note', 'decisionRevision', 'positionStatus'];
    const incomplete = native && item && required.some(k => item[k] === undefined ||
      (item[k] === null && !k.endsWith('Price')));
    editorTitle.textContent = item ? `编辑标的 · ${item.name}` : '添加自选监控标的';
    editorError.hidden = true;
    const curStrat = item?.preferredStrategy || 'auto';
    const curBench = item?.benchmarkCode || 'auto';
    const benchCodes = state.data.styleBenchmarks?.codes || ['auto', 'sh000300', 'sz399006', 'sh000688', 'sh000852', 'sh000001'];
    const benchLabels = state.data.styleBenchmarks?.labels || { auto: '自动按板块匹配', sh000300: '沪深300', sz399006: '创业板指', sh000688: '科创50', sh000852: '中证1000', sh000001: '上证指数' };
    const curPos = item?.positionStatus || (addHolding ? 'holding' : 'flat');
    editorFields.innerHTML = `
      <label>A 股 / 场内 ETF 代码（自动识别）
        <div class="inline-input">
          <input name="code" value="${esc(item ? `${item.market}${item.code}` : '')}" placeholder="如 600519、300750、510300" ${item ? 'readonly' : 'required'}>
          ${item ? '' : '<button type="button" class="secondary" id="btn-lookup">查询名称</button>'}
        </div>
      </label>
      <div class="field-grid">
        <label>证券名称<input name="name" value="${esc(item?.name || '')}" placeholder="按代码从行情源识别" readonly></label>
        <label class="full">单标的专属实盘策略（可覆盖全局设置，随时切换）
          <select name="preferredStrategy">
            ${state.data.strategies.target.map(id => `<option value="${esc(id)}" ${curStrat === id ? 'selected' : ''}>${esc(strategyLabel(id))}</option>`).join('')}
          </select>
        </label>
        <div class="full oos-caution" data-watch-strategy-hint hidden>${esc(bollRiskHint)}</div>
        <label class="full" data-watch-field="benchmark">风格基准指数（用于 ATR 波动率定仓与吊灯止盈）
          <select name="benchmarkCode">
            ${benchCodes.map(code => `<option value="${esc(code)}" ${curBench === code ? 'selected' : ''}>${esc(benchLabels[code] || code)}</option>`).join('')}
          </select>
        </label>
        <label ${curPos === 'flat' ? 'hidden' : ''}>持仓状态
          <select name="positionStatus">
            <option value="flat" ${curPos === 'flat' ? 'selected' : ''}>空仓观察</option>
            <option value="holding" ${curPos === 'holding' ? 'selected' : ''}>持仓中</option>
            <option value="sold_watch" ${curPos === 'sold_watch' ? 'selected' : ''}>已卖待接回（回接雷达）</option>
          </select>
        </label>
        <label data-watch-field="holding">持仓股数（选填）<input name="holdingShares" type="number" min="0" step="1" value="${item?.holdingShares ?? ''}"></label>
        <label>目标买入价（选填）<input name="targetBuyPrice" type="number" step="0.001" value="${item?.targetBuyPrice ?? ''}"></label>
        <label data-watch-field="risk">目标卖出价（选填）<input name="targetSellPrice" type="number" step="0.001" value="${item?.targetSellPrice ?? ''}"></label>
        <label data-watch-field="risk">硬止损价（选填）<input name="stopLossPrice" type="number" step="0.001" value="${item?.stopLossPrice ?? ''}"></label>
        <label data-watch-field="holding">持仓成本价（选填）<input name="costPrice" type="number" step="0.001" value="${item?.costPrice ?? ''}"></label>
        <label class="full" data-watch-field="sold">上次卖出价（已卖待接回时作为回接参考锚）<input name="lastSellPrice" type="number" step="0.001" value="${item?.lastSellPrice ?? ''}"></label>
        <label class="check full" data-watch-field="holding"><input name="trimmedOnce" type="checkbox" ${item?.trimmedOnce ? 'checked' : ''}> 已执行过趋势态高抛减半（勾选后同仓位不再重复建议减半）</label>
      </div>
      <label>备注<input name="note" value="${esc(item?.note || '')}" placeholder="如：半导体主线观察 / 中线底仓"></label>
      <label class="check"><input name="enabled" type="checkbox" ${item ? (item.enabled ? 'checked' : '') : 'checked'}> 启用盘中实时扫描</label>
    `;

    const syncWatchFieldVisibility = () => {
      const pos = editorForm.elements.positionStatus.value;
      const strat = editorForm.elements.preferredStrategy.value;
      editorFields.querySelector('[data-watch-strategy-hint]').hidden = strat !== 'boll_top_bottom_v2';
      const visible = { risk: pos !== 'flat', holding: pos === 'holding', sold: pos === 'sold_watch', benchmark: strat === 'atr_vol_trend' };
      editorFields.querySelectorAll('[data-watch-field]').forEach(field => {
        field.hidden = !visible[field.dataset.watchField];
        for (const control of field.querySelectorAll('input, select')) control.disabled = field.hidden;
      });
    };
    editorForm.elements.positionStatus.onchange = syncWatchFieldVisibility;
    editorForm.elements.preferredStrategy.onchange = syncWatchFieldVisibility;
    syncWatchFieldVisibility();

    const lookupBtn = document.getElementById('btn-lookup');
    if (lookupBtn) {
      const codeField = editorForm.elements.code;
      const nameField = editorForm.elements.name;
      const lookupIsActive = code => editor.open && lookupBtn.isConnected && codeField.value.trim() === code;
      codeField.oninput = () => { nameField.value = ''; };
      lookupBtn.onclick = async () => {
        const code = codeField.value.trim();
        if (!code) return;
        try {
          lookupBtn.disabled = true;
          const info = await api.lookupSymbol({ code });
          if (!lookupIsActive(code)) return;
          nameField.value = info.name;
          notify(`已识别：${info.name}（现价 ${fmtPrice(info.price)}）`);
        } catch (err) {
          if (!lookupIsActive(code)) return;
          editorError.textContent = err.message;
          editorError.hidden = false;
        } finally {
          lookupBtn.disabled = false;
        }
      };
    }

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      const pos = f.positionStatus.value;
      const rawCode = f.code.value.trim();
      const optionalNumber = field => field.value === '' ? null : Number(field.value);
      if (incomplete) throw new Error('原始标的信息不完整，请刷新后再编辑');
      if (!item) {
        const existing = matchExistingWatchItem(state.data?.watchlist, rawCode);
        if (existing) {
          locateWatchItem?.(existing);
          return 'located';
        }
      }
      const patch = {
        id: item?.id,
        decisionRevision: item?.decisionRevision,
        ...(!item && !native ? { createOnly: true } : {}),
        code: rawCode,
        name: f.name.value.trim(),
        preferredStrategy: f.preferredStrategy.value,
        benchmarkCode: f.benchmarkCode.disabled ? undefined : f.benchmarkCode.value,
        positionStatus: pos,
        targetBuyPrice: f.targetBuyPrice.value === '' ? null : Number(f.targetBuyPrice.value),
        targetSellPrice: f.targetSellPrice.disabled ? undefined : f.targetSellPrice.value === '' ? null : Number(f.targetSellPrice.value),
        stopLossPrice: f.stopLossPrice.disabled ? undefined : f.stopLossPrice.value === '' ? null : Number(f.stopLossPrice.value),
        ...(pos === 'holding' ? { holdingShares: optionalNumber(f.holdingShares), costPrice: optionalNumber(f.costPrice),
          trimmedOnce: f.trimmedOnce.checked } : {}),
        ...(pos === 'sold_watch' ? { lastSellPrice: optionalNumber(f.lastSellPrice) } : {}),
        note: f.note.value.trim(),
        enabled: f.enabled.checked
      };
      if (item) {
        for (const key of required) {
          const original = key === 'enabled' ? Boolean(item.enabled) : item[key];
          if (native && patch[key] === undefined) patch[key] = original;
          if (!native && key !== 'decisionRevision' && patch[key] === original) delete patch[key];
        }
      }
      try {
        await api.saveWatchItem(patch);
      } catch (err) {
        if (!item && err.code === 'watch_already_exists') {
          let existing = null;
          try {
            const latest = await api.getState();
            if (latest?.watchlist) state.data = latest;
            existing = matchExistingWatchItem(state.data?.watchlist, rawCode);
          } catch { /* 若刷新失败，回退状态提示 */ }
          locateWatchItem?.(existing, err.existingStatus);
          return 'located';
        }
        throw err;
      }
      notify(item ? '标的已更新' : pos === 'holding' ? '已登记持仓' : '标的已加入自选');
      return pos === 'flat' ? 'watchlist' : 'positions';
    };
    showDialog();
    if (incomplete) {
      editorError.textContent = '原始标的信息不完整，请刷新后再编辑';
      editorError.hidden = false;
      editorForm.querySelector('[type="submit"]').disabled = true;
    }
  }

  /** 成交表单只在打开时固定交易日和持仓版本，后续健康轮询不得替用户跨日改账。 */
  function openTradeDialog(item, quote, expectedTradeDate, defaultOperation = 'add') {
    const shares = item.holdingShares;
    const f = editorForm.elements;
    editorTitle.textContent = `记一笔 · ${item.name}`;
    editorError.hidden = true;
    editorFields.innerHTML = `<p class="hint">${esc(expectedTradeDate)} 上海交易日 · 仅更新最新持仓，不保存逐笔流水。现持 ${shares ?? '—'} 股，已核验可卖 ${quote?.levels.sellableShares ?? '—'} 股。</p>
      <div data-chandelier-watch-id="${esc(item.id)}">${renderChandelierRisk(item, quote, { offline: state.offline })}</div>
      <label>本次操作<select name="operation"><option value="add">加仓买入</option><option value="reduce">部分减仓</option><option value="close">清仓卖出，转待接回</option></select></label>
      <label>本次成交价<input name="executionPrice" type="number" step="0.001" min="0.001" max="100000" required value="${quote?.price ?? ''}"></label>
      <label>成交股数<input name="executionShares" type="number" min="1" max="1000000000" step="1" required></label>
      <label data-reduce hidden><input name="trimmedOnce" type="checkbox" ${item.trimmedOnce ? 'checked' : ''}>已执行减半止盈</label>
      ${item.preferredStrategy === 'atr_vol_trend' ? '<label data-close hidden><input name="stopLossSale" type="checkbox">本次是 ATR 止损清仓，启动 5 个交易日冷却</label>' : ''}
      <p class="hint" data-preview-trade></p>
      <button type="button" data-correct>修正账本 / 确认当前基准</button>`;
    positionPrefill = quote?.price > 0 ? { item, quote, field: f.executionPrice, edited: false } : null;
    const preview = () => {
      const op = f.operation.value;
      const qty = Number(f.executionShares.value);
      const price = Number(f.executionPrice.value);
      const remain = shares - qty;
      let text = '请核对实际成交，未计费用';
      if (!shares || item.valuationBasisPending || (!(item.costPrice > 0) && op !== 'close')) text = '请先修正账本或确认当前持仓基准';
      else if (op === 'close') text = '清仓后进入卖后观察';
      else if (price > 0 && qty > 0) {
        if (op === 'add') text = `加仓后 ${shares + qty} 股 · 均价 ${fmtPrice(weightedTradeCost(item.costPrice, shares, f.executionPrice.value, qty))}（按已保存成本递推，未计费用）`;
        else {
          const simulated = (item.costPrice * shares - price * qty) / remain;
          text = remain <= 0 ? '部分减仓应保留底仓' : `剩余 ${remain} 股 · 风险成本仍为 ${fmtPrice(item.costPrice)}。回收现金后参考成本 ${simulated <= 0 ? '已收回本金' : fmtPrice(simulated)}（模拟未计费用，不用于风控）`;
        }
      }
      editorFields.querySelector('[data-preview-trade]').textContent = text;
    };
    f.executionPrice.oninput = () => { if (positionPrefill) positionPrefill.edited = true; preview(); };
    f.executionShares.oninput = preview;
    f.operation.onchange = () => {
      const close = f.operation.value === 'close';
      f.executionShares.readOnly = close;
      f.executionShares.value = close ? shares ?? '' : '';
      editorFields.querySelector('[data-reduce]').hidden = f.operation.value !== 'reduce';
      if (f.stopLossSale) editorFields.querySelector('[data-close]').hidden = !close;
      preview();
    };
    editorFields.querySelector('[data-correct]').onclick = () => openPositionDialog(item, 'holding', null, { correct: true });
    if (['reduce', 'close'].includes(defaultOperation)) {
      f.operation.value = defaultOperation;
      f.operation.onchange();
    } else {
      preview();
    }
    state.dialogSubmit = async () => {
      const operation = f.operation.value;
      await api.updatePosition({ id: item.id, decisionRevision: item.decisionRevision, expectedTradeDate, operation,
        executionShares: Number(f.executionShares.value), executionPrice: f.executionPrice.value,
        ...automaticPositionQuote(), ...(operation === 'reduce' ? { trimmedOnce: f.trimmedOnce.checked } : {}),
        ...(operation === 'close' && f.stopLossSale ? { stopLossSale: f.stopLossSale.checked } : {}) });
      notify('已登记成交，最新持仓已更新');
    };
    showDialog();
  }

  /** 首次建仓、当日成交和账本校正分别处理。 */
  function openPositionDialog(item, targetStatus, quote, { focusBasis = false, correct = false, serverDate = state.data.serverDate, defaultOperation = 'add' } = {}) {
    closeDetail();
    if (!focusBasis && !correct && item.positionStatus === 'holding' && targetStatus === 'holding' &&
        state.data.capabilities?.positionTrades && !item.valuationBasisPending) return openTradeDialog(item, quote, serverDate, defaultOperation);
    const latestPrice = quote?.price;
    const isBuy = targetStatus === 'holding';
    const firstPosition = isBuy && canOpenInitialPosition(item);
    const alreadyHolding = isBuy && item.positionStatus === 'holding';
    const alreadySold = !isBuy && item.positionStatus === 'sold_watch';
    const usesChandelier = item.preferredStrategy === 'atr_vol_trend';
    const canRecordStopLoss = usesChandelier && !isBuy && item.positionStatus === 'holding';
    editorTitle.textContent = firstPosition ? `建仓 · ${item.name}` : alreadyHolding
      ? `更新持仓账本 · ${item.name}`
      : (isBuy ? `标记买入 · ${item.name}` : `标记卖出并开启回接雷达 · ${item.name}`);
    editorError.hidden = true;
    // 编辑持仓显示账本成本，登记新成交仅使用当前有效参考价。
    const needsBasisConfirmation = alreadyHolding && item.valuationBasisPending;
    const defaultPrice = alreadyHolding ? (item.costPrice ?? '') : (latestPrice ?? '');
    editorFields.innerHTML = firstPosition ? `
      <p class="hint">登记已成交的首笔买入。${latestPrice > 0 ? ` <span data-position-reference>参考现价 ${fmtPrice(latestPrice)} 元。</span>` : ''}</p>
      <div class="field-grid">
        <label>建仓成交价（元）<input name="costPrice" type="number" min="0.001" max="100000" step="0.001" required></label>
        <label>建仓股数<input name="holdingShares" type="number" min="1" max="1000000000" step="1" required></label>
      </div>
    ` : isBuy ? `
      <p class="hint">${usesChandelier
        ? 'ATR 波动吊灯按定稿日 K 推进保护线。暂停时可确认当前持仓基准恢复。'
        : item.preferredStrategy === 'boll_top_bottom_v2' ? '布林顶底 2.0 使用成本下方 6.5% 的固定止损线。'
        : '登记实际建仓成本后，系统会在盘中追踪持仓最高价，浮盈达到 +8% 后启用移动止盈。'}</p>
      <div class="field-grid">
        ${needsBasisConfirmation ? '<p class="hint full">请填写实际持仓股数和成本，再勾选确认当前持仓基准。</p>' : ''}
        <label>买入成交价（元）<input name="costPrice" type="number" step="0.001" ${needsBasisConfirmation ? 'required' : alreadyHolding ? 'placeholder="留空保持未设置"' : 'required'} value="${needsBasisConfirmation ? '' : defaultPrice}"></label>
        ${alreadyHolding && usesChandelier ? `<div class="full" data-chandelier-watch-id="${esc(item.id)}">${renderChandelierRisk(item, quote, { offline: state.offline })}</div>` : ''}
        <label>持仓股数${needsBasisConfirmation ? '' : '（选填）'}<input name="holdingShares" type="number" min="${needsBasisConfirmation ? 1 : 0}" step="1" ${needsBasisConfirmation ? 'required' : ''} value="${alreadyHolding && !needsBasisConfirmation ? item.holdingShares ?? '' : ''}"></label>
        <label class="check full"><input name="trimmedOnce" type="checkbox" ${item.positionStatus === 'holding' && item.trimmedOnce ? 'checked' : ''}> 已执行过一次减半止盈（保留底仓）</label>
        ${alreadyHolding ? '<label class="check full"><input name="confirmCurrentBasis" type="checkbox"> 确认当前持仓基准，重新计算保护线，并清空原目标买入价、目标卖出价与止损价</label>' : ''}
      </div>
    ` : `
      <p class="hint">${usesChandelier ? '登记实际卖出成交后，按ATR 波动吊灯策略继续观察。'
        : '记录卖出价后，系统关注折价企稳和右侧突破两种回接机会。'}</p>
      <label>实际卖出价（元）<input name="lastSellPrice" type="number" step="0.001" required value="${defaultPrice}"></label>
      ${canRecordStopLoss ? '<label class="check full"><input name="stopLossSale" type="checkbox"> 本次实际成交是止损清仓，启动ATR 波动吊灯 5 个交易日冷却</label>' : ''}
      ${alreadySold ? '<label class="check full"><input name="confirmCurrentBasis" type="checkbox"> 以当前价格重新确认卖出基准，并清空原目标买入价、目标卖出价与止损价</label>' : ''}
    `;

    positionPrefill = null;
    if (firstPosition && latestPrice > 0) {
      positionPrefill = { item, quote, field: editorFields.querySelector('[data-position-reference]'), referenceOnly: true };
    } else if (!alreadyHolding && latestPrice > 0) {
      const field = editorForm.elements[isBuy ? 'costPrice' : 'lastSellPrice'];
      const prefill = { item, quote, field, edited: false };
      positionPrefill = prefill;
      field.addEventListener('input', () => { prefill.edited = true; }, { once: true });
    }

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      if (firstPosition) {
        const holdingShares = Number(f.holdingShares.value);
        await api.openPosition({
          id: item.id,
          decisionRevision: item.decisionRevision,
          costPrice: Number(f.costPrice.value),
          holdingShares
        });
        notify(`已建仓 ${item.name} · ${holdingShares} 股`);
        return 'positions';
      }
      if (isBuy) {
        const rawCost = f.costPrice.value.trim();
        const costPrice = rawCost === '' ? null : Number(rawCost);
        const holdingShares = f.holdingShares.value === '' ? null : Number(f.holdingShares.value);
        const trimmedOnce = Boolean(f.trimmedOnce.checked);
        const confirmCurrentBasis = Boolean(f.confirmCurrentBasis?.checked);
        if (needsBasisConfirmation && !confirmCurrentBasis) throw new Error('请勾选确认当前持仓基准');
        await api.updatePosition({
          id: item.id,
          decisionRevision: item.decisionRevision,
          positionStatus: 'holding',
          costPrice,
          holdingShares,
          confirmCurrentBasis,
          valuationRebaseDate: item.valuationRebaseDate ?? undefined,
          valuationBreakKey: item.valuationBreakKey ?? undefined,
          ...automaticPositionQuote(),
          trimmedOnce
        });
        notify(`已更新持仓 ${item.name}（${costPrice != null ? `成本 ${costPrice}` : '未设成本'}${trimmedOnce ? '，已减半留底仓' : ''}）`);
        if (!alreadyHolding) return 'positions';
      } else {
        const lastSellPrice = Number(f.lastSellPrice.value);
        await api.updatePosition({
          id: item.id,
          decisionRevision: item.decisionRevision,
          positionStatus: 'sold_watch',
          lastSellPrice,
          stopLossSale: Boolean(f.stopLossSale?.checked),
          ...automaticPositionQuote(),
          confirmCurrentBasis: Boolean(f.confirmCurrentBasis?.checked)
        });
        notify('已标记卖出 ' + item.name + '（卖价 ' + lastSellPrice + '）' +
          (f.stopLossSale?.checked ? '，ATR 波动吊灯止损冷却已开始' : ''));
      }
    };
    showDialog();
    if (focusBasis) {
      const confirm = editorForm.elements.confirmCurrentBasis;
      if (confirm) {
        confirm.closest('label').classList.add('basis-focus');
        confirm.focus();
      }
    }
  }

  function openPlanDialog(plan = null) {
    closeDetail();
    editorTitle.textContent = plan ? `编辑计划 · ${plan.label}` : '新增定时汇总邮件计划';
    editorError.hidden = true;
    editorFields.innerHTML = `
      <label>计划名称<input name="label" required value="${esc(plan?.label || '')}" placeholder="如：早盘前策略 / 收盘复盘"></label>
      <div>
        <label for="plan-cron-expression">Cron 表达式（分 时 日 月 周）</label>
        <div class="cron-presets">
          <button type="button" class="mini-btn" data-cron-preset="20 9 * * 1-5">盘前 09:20</button>
          <button type="button" class="mini-btn" data-cron-preset="35 11 * * 1-5">午盘 11:35</button>
          <button type="button" class="mini-btn" data-cron-preset="10 15 * * 1-5">收盘 15:10</button>
          <button type="button" class="mini-btn" data-cron-preset="35 15 * * 1-5">盘后 15:35</button>
        </div>
        <input id="plan-cron-expression" name="cronExpression" required value="${esc(plan?.cronExpression || '10 15 * * 1-5')}" placeholder="10 15 * * 1-5">
        <span class="hint">按北京时间执行。可直接点上方快捷时间，或手填 5 段 Cron 表达式</span>
      </div>
      <div id="cron-preview-box" class="hint"></div>
      <label class="check"><input name="enabled" type="checkbox" ${plan ? (plan.enabled ? 'checked' : '') : 'checked'}> 启用此定时计划</label>
    `;

    const cronInput = editorForm.elements.cronExpression;
    const frequency = document.createElement('strong');
    cronInput.before(frequency);
    const previewBox = document.getElementById('cron-preview-box');
    let previewSequence = 0;
    const updatePreview = async () => {
      const sequence = ++previewSequence;
      const expression = cronInput.value.trim();
      const common = /^([0-5]?\d) ([01]?\d|2[0-3]) \* \* (1-5|\*)$/.exec(expression);
      frequency.textContent = common ? `${common[3] === '*' ? '每天' : '每周一至周五'} ${common[2].padStart(2, '0')}:${common[1].padStart(2, '0')} · 实际执行按交易日历核对` : expression;
      const isCurrent = () => editor.open && previewBox.isConnected && sequence === previewSequence;
      try {
        const res = await api.previewCron({ expression, count: 3 });
        if (!isCurrent()) return;
        previewBox.textContent = `下次触发预览：${res.times.map(t => fmtTime(t)).join(' / ')}`;
      } catch (err) {
        if (err.status !== 401 && isCurrent()) previewBox.textContent = err.message;
      }
    };
    cronInput.oninput = updatePreview;
    editorFields.querySelectorAll('[data-cron-preset]').forEach(btn => {
      btn.onclick = () => {
        cronInput.value = btn.dataset.cronPreset;
        void updatePreview();
      };
    });

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      await api.savePlan({
        id: plan?.id,
        label: f.label.value.trim(),
        cronExpression: f.cronExpression.value.trim(),
        enabled: f.enabled.checked
      });
      notify('定时计划已保存');
    };
    showDialog();
    void updatePreview();
  }

  /** 首次开启或缩短分钟归档保留期前展示影响预览并要求二次确认。 */
  function openRetentionConfirmDialog(preview, onConfirm, { notice = '' } = {}) {
    closeDetail();
    positionPrefill = null;
    editorTitle.textContent = preview.enabled ? '确认缩短分钟归档保留期' : '确认开启分钟归档滚动清理';
    editorError.hidden = true;
    const hasImpact = preview.tradingDays > 0 || preview.estimatedRows > 0;
    editorFields.innerHTML = `
      ${notice ? `<p class="badge warn mb-8">${esc(notice)}</p>` : ''}
      <div class="retention-warn">
        <strong>注意：清理后无法通过调大天数找回已删除的分钟归档</strong>
        <p class="hint mt-4">清理涵盖分钟柱、日元数据、回放缓存、历史名称与开盘证据五张表（含当前持仓标的的超期归档）；实盘做 T 观察记录（<code>intraday_t0_events</code>）独立保留，历史日 K 不受影响。</p>
      </div>
      <dl class="retention-grid mt-8">
        <div><dt>拟保留天数（含今天）</dt><dd class="num">${preview.days} 天</dd></div>
        <div><dt>保留截止日（更早将清理）</dt><dd class="num">${esc(preview.cutoff)}</dd></div>
        <div><dt>受影响最早日期</dt><dd class="num">${esc(preview.earliestDate || '无超期数据')}</dd></div>
        <div><dt>受影响标的数（含持仓）</dt><dd class="num">${preview.symbolCount} 只（持仓 ${preview.holdingSymbolCount} 只）</dd></div>
        <div><dt>受影响交易日数</dt><dd class="num">${preview.tradingDays} 日</dd></div>
        <div><dt>预计清理记录行数</dt><dd class="num">${Number(preview.estimatedRows || 0).toLocaleString()} 行</dd></div>
      </dl>
      <p class="hint mt-8">${hasImpact
        ? `当前共检测到 ${preview.symbolCount} 只标的的 ${preview.tradingDays} 个超期交易日将被分批清理。确认后将保存设置并在后台低优先级执行。`
        : `截至 ${esc(preview.today)}，当前本地无早于 ${esc(preview.cutoff)} 的超期数据；确认后将开启每日自动滚动清理。`}</p>
    `;
    save.textContent = preview.confirmationRequired
      ? (preview.enabled ? '确认缩短并保存' : '确认开启滚动清理')
      : '保存保留天数';
    state.dialogSubmit = () => onConfirm(preview);
    showDialog();
  }

  return { currentStudyId, openDetail, closeDetail, openWatchDialog, openPositionDialog, openPlanDialog, openRetentionConfirmDialog, checkPositionPrefill, hasAutomaticPositionPrice };
}

function chartPanelMarkup(mode, readOnly = false) {
  const periodMap = readOnly
    ? { timeline: '当日分时', '1d': '日 K' }
    : { timeline:'分时', '1m':'1分', '5m':'5分', '15m':'15分', '30m':'30分', '60m':'60分', '1d':'日 K' };
  return `<div class="market-tabs" role="group" aria-label="详情内容" ${mode === 'lookup' ? 'hidden' : ''}>
    <button type="button" data-detail-tab="watch">${readOnly ? '持仓与公告排雷' : '持仓做 T 与体检'}</button>
    <button type="button" data-detail-tab="chart">${readOnly ? '日 K 与当日分时' : '行情图表与历史做 T'}</button>
  </div>
  <section data-market-panel hidden>
    <div class="market-tools">
      <div class="market-periods" role="group" aria-label="图表周期">
        ${Object.entries(periodMap)
          .map(([id, label]) => `<button type="button" data-period="${id}" aria-pressed="${id === 'timeline'}">${label}</button>`).join('')}
      </div>
      <button class="small" type="button" data-market-wide aria-pressed="false">宽屏看图</button>
      <button class="small" type="button" data-market-refresh>刷新</button>
      <button type="button" class="primary small" data-market-join hidden>一键加自选</button>
    </div>
    <div class="market-tools" data-market-history hidden>
      <button type="button" class="small" data-market-prev>上一归档日</button>
      <select data-market-dates aria-label="历史分时日期"></select>
      <button type="button" class="small" data-market-next>下一归档日</button>
    </div>
    <div class="market-caption muted" data-market-summary></div>
    <div class="market-caption muted" data-market-coverage></div>
    <div class="hint" data-market-status role="status"></div>
    <div data-market-expired hidden></div>
    <div class="kline-readout"></div>
    <div class="kline-canvas"></div>
    <div class="market-tools" data-market-layers hidden>
      <label class="chart-layer"><input type="checkbox" data-market-vwap checked>均价线</label>
      <label class="chart-layer"><input type="checkbox" data-market-holding checked>成本和防线</label>
      <label class="chart-layer"><input type="checkbox" data-market-rb>R-Breaker 做 T 线</label>
      <label class="chart-layer" hidden><input type="checkbox" data-replay-markers>历史做 T 标点</label>
    </div>
    <div class="kline-attribution">Chart powered by TradingView Lightweight Charts™</div>
    <section data-replay-panel hidden>
      <h3>底仓做 T · 历史回放</h3>
      <div class="market-tools replay-controls">
        <label>模式<select data-replay-input="policy"><option value="core_t0">底仓增强</option><option value="conservative">保守</option></select></label>
        <label>交易日<input type="number" min="1" max="120" value="60" data-replay-input="days"></label>
        <label>目标净差 %<input type="number" min="0" max="100" step="0.01" value="0.8" data-replay-input="targetSpreadPct"></label>
        <label>每笔股数<input type="number" min="1" placeholder="自动" data-replay-input="shares"></label>
        <label>昨仓股数<input type="number" min="1" placeholder="一份" data-replay-input="baseShares"></label>
        <label class="chart-layer" hidden><input type="checkbox" data-replay-input="vwapReversion" disabled>含均价线（VWAP）回归</label>
        <button type="button" class="primary small" data-replay-run>运行历史回放</button>
      </div>
      <div data-replay-single role="status"></div>
      <div data-replay-stats role="status"></div>
    </section>
  </section>`;
}

const replayTime = minute => minute == null ? '—' : [Math.floor(minute / 60), minute % 60].map(v => String(v).padStart(2,'0')).join(':');
const replayPct = value => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
const replaySide = row => row.action === 't_buy' ? '低吸' : '高抛';
const replaySources = { r_breaker:'R-Breaker', overnight:'隔夜反转', vwap_reversion:'均价回归' };
const vwapErrors = { zero_volume_nonzero_amount:'零成交量但有成交额', invalid_amount:'缺少有效成交额',
  bar_amount_out_of_range:'分钟均价超出该分钟价格范围' };

/** 分开披露原分支与均价回归，以及无法验证均价的交易日。 */
function replayBreakdown(summary, result) {
  const groups = Object.entries(summary.byTriggerSource ?? {}).map(([key,s]) =>
    `<p>${replaySources[key] ?? '其他'} · 配对 ${s.pairCount} 笔 · 胜率 ${replayPct(s.winRatePct)} · 已结算 ${fmtSignedYuan(s.netYuan)} · 锁板 ${s.limitLockedCount} · 未决 ${s.unresolvedCount}</p>`);
  if (result.vwapValidMinutes != null) {
    const issues = result.vwapInvalidReasons ? Object.entries(result.vwapInvalidReasons)
      .map(([key,n]) => (vwapErrors[key] ?? '均价异常') + ' ' + n + ' 日').join('，') : vwapErrors[result.vwapInvalidReason];
    const days = result.vwapValidDays == null ? '' : `全日有效 ${result.vwapValidDays} 日 · `;
    groups.push(`<p class="hint">均价回归 · ${days}有效成交 ${result.vwapValidMinutes} 分钟 · 候选 ${result.vwapSignals} 次 · 回均价净差不足 ${result.skippedVwapTargetUnreachable} 次 · 达标 ${result.vwapTargetPass} 次</p>`);
    if (issues) groups.push(`<p class="hint">${esc(issues)}，异常出现后当日暂停均价回归新入场。</p>`);
  }
  return groups.join('');
}
const replayExit = { target:'目标回接', reverse_stop:'反向止损', eod:'尾盘平仓', eod_auction_close:'收盘竞价',
  limit_locked_fail:'锁板未成交', unresolved:'成交未决' };

function replayRows(rows) {
  return rows.map(t => `<button type="button" class="small replay-row" data-replay-day="${esc(t.tradeDate)}">
    <span>${esc(t.tradeDate)} · ${replaySources[t.triggerSource] ?? '模拟'} · ${replaySide(t)} ${t.shares} 股</span>
    <span>${replayTime(t.entryMinute)} ${fmtPrice(t.entryPrice)} → ${replayTime(t.exitMinute)} ${fmtPrice(t.exitPrice)}</span>
    <span>${replayExit[t.exitType]} · ${replayPct(t.netSpreadPct)} · ${t.netYuan == null ? '未结算' : fmtSignedYuan(t.netYuan)}</span>
  </button>`).join('');
}

function replayStats(s) {
  const skipped = Object.entries(s.skipReasons).map(([reason, count]) => esc(reason) + ' ' + count + ' 日');
  return `<p>截至 ${esc(s.through)} · 近 ${s.days} 个交易日 · 有归档 ${s.archivedDays} 日 · 回放 ${s.replayedDays} 日 · 跳过 ${s.skippedDays} 日</p>
    ${skipped.length ? '<p class="muted">' + skipped.join('，') + '</p>' : ''}
    <strong>胜率 ${replayPct(s.winRatePct)} · 完整配对 ${s.pairCount} 笔 · 盈利 ${s.winCount} 笔</strong>
    ${s.sampleWarning ? '<span class="badge warn">样本偏少，完整配对不足 10 笔</span>' : ''}
    <p>已结算净额 ${fmtSignedYuan(s.netYuan)} · 平均净差 ${replayPct(s.avgNetSpreadPct)} · 盈亏比 ${s.profitLossRatio?.toFixed(2) ?? '—'} · 最大单笔亏损 ${replayPct(s.maxSingleLossPct)}</p>
    <p>尾盘平仓 ${s.eodForcedCount} · 锁板 ${s.limitLockedCount} · 未决 ${s.unresolvedCount} · 费用不可达 ${s.skippedUnreachableCost} · 低吸样本不足 ${s.lowBuySampleMissingDays} 日</p>
    ${replayBreakdown(s,s)}
    <p class="muted">${esc(s.policyDisclosure)}</p>
    ${s.trades.length ? '<h4>逐笔明细 · 点击查看当日分时</h4><div class="replay-list">' + replayRows(s.trades) + '</div>' : ''}`;
}

/** 单日标点绑定图表版本。多日统计按用户参数运行，翻看明细不重置参数和统计。 */
function mountReplayPanel(panel, api, select, visible) {
  const find = key => panel.querySelector('[data-replay-' + key + ']');
  const inputs = [...panel.querySelectorAll('[data-replay-input]')];
  const reversion = inputs.find(i => i.dataset.replayInput === 'vwapReversion');
  const box = find('panel'), toggle = find('markers'), run = find('run');
  const single = find('single'), stats = find('stats');
  let payload, chart, daily, batch, chosen = false;
  function params() {
    return Object.fromEntries(inputs.filter(i => !i.disabled && i.value !== '')
      .map(i => [i.dataset.replayInput, i.type === 'checkbox' ? i.checked : i.value]));
  }
  function clear() {
    daily?.abort();
    daily = null;
    single.replaceChildren();
    chart?.markers([]);
    payload = chart = null;
    box.hidden = toggle.parentElement.hidden = true;
  }
  function cancel(keepStats) {
    batch?.abort();
    if (batch || !keepStats) stats.replaceChildren();
    batch = null;
    run.disabled = false;
  }
  async function day() {
    daily?.abort();
    chart?.markers([]);
    single.replaceChildren();
    if (!toggle.checked || box.hidden || !visible() || inputs.some(input => !input.validity.valid)) return;
    const request = daily = new AbortController();
    const { days, ...options } = params();
    try {
      const d = await api.getIntradayReplay({ code: payload.symbol, date: payload.date, ...options }, request);
      if (request.signal.aborted || !visible()) return;
      if (!d.skippedReason && (!payload.finalized || payload.minuteVersion !== d.minuteVersion)) {
        single.textContent = '分钟归档已更新，请刷新图表';
        return;
      }
      const events = d.intraday_t0_events;
      chart.markers([...d.markers, ...events.map(e => ({ ...e, live:true }))]);
      single.innerHTML = `<p>${esc(d.tradeDate)} · ${esc(d.skippedReason || '模拟配对 ' + d.summary.pairCount + ' 笔')} · 实盘观察 ${events.length} 次</p>
        ${d.lowBuySampleMissing ? '<p>模型样本不足，已暂停低吸模拟</p>' : ''}
        ${replayBreakdown(d.summary,d)}
        ${replayRows(d.pairs)}
        ${events.map(e => `<p>${replayTime(e.minute)} 实观${replaySide(e)} ${fmtPrice(e.price)} · ${e.pushed ? '独立推送' : e.waveCovered ? '波段已覆盖' : '未推送'} · ${esc(e.reason)}</p>`).join('')}`;
    } catch (error) {
      if (!request.signal.aborted) single.textContent = error.message;
    }
  }
  toggle.onchange = () => { chosen = true; void day(); };
  function invalidateResults() {
    cancel(false);
    daily?.abort();
    single.replaceChildren();
    chart?.markers([]);
  }
  for (const input of inputs) input.oninput = invalidateResults;
  reversion.onchange = () => { invalidateResults(); void day(); };
  run.onclick = async () => {
    if (box.hidden || !visible() || run.disabled || !inputs.every(input => input.reportValidity())) return;
    chosen = toggle.checked = true;
    void day();
    const request = batch = new AbortController();
    stats.textContent = '正在统计已核验交易日…';
    run.disabled = true;
    try {
      const result = await api.getIntradayStats({ code: payload.symbol, ...params() }, request);
      if (!request.signal.aborted && visible()) stats.innerHTML = replayStats(result);
    } catch (error) {
      if (!request.signal.aborted) stats.textContent = error.message;
    } finally {
      if (batch === request) { batch = null; run.disabled = false; }
    }
  };
  box.onclick = event => {
    const date = event.target.closest('[data-replay-day]')?.dataset.replayDay;
    if (!date || !visible()) return;
    chosen = toggle.checked = true;
    select(date);
    panel.scrollIntoView({ block: 'start' });
  };
  return { clear, cancel, update(instance, data, capabilities, historical) {
    reversion.disabled = reversion.parentElement.hidden = !capabilities?.intradayReplayVwap;
    if (reversion.disabled) reversion.checked = false;
    if (!capabilities?.intradayReplay || data.timeframe !== 'timeline' || data.kind === 'index') return clear();
    payload = data;
    chart = instance;
    box.hidden = toggle.parentElement.hidden = false;
    if (!chosen) toggle.checked = historical;
    void day();
  } };
}
