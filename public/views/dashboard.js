import { channelLabel, esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass, scoreColor } from '../format.js';
import {
  bindStrategyMigrationActions, buildDashboardTodos, compareMidLongRadarItems, decisionReason, formatIntelError, formatNewsMissingReason,
  infoTip, midLongStageBadgeClass, OFFLINE_QUOTE_REASON, renderAiObservations, renderBreadthBarSvg, renderDimBars, renderHoldingDefense,
  renderIntradayObservation, renderPositionBadge, renderPulseTrendSvg, renderSafeMarkdown, renderSectorTrendsTable,
  renderStrategyMigrationNotice, runPauseQuickAction, showReviewFirst, summarizePortfolio
} from './shared.js';

let activeBriefController = null;
let activeBriefSeq = 0;
let activeNewsController = null;
let activeNewsSeq = 0;

/** 待办保留处理入口，完整快照复用同一行并展开查看依据。 */
function dashboardRow({ item, sig, paused, quote, priority, label, secondaryNotices, quickAction }, { strategyLabel, offline, positionTrades, midLong = false }, todo) {
  const profit = item.positionStatus === 'holding' && !item.valuationBasisPending && item.costPrice > 0 && quote?.price > 0
    ? (quote.price / item.costPrice - 1) * 100 : null;
  const notices = secondaryNotices.filter(text => text !== paused);
  return `<div class="decision-row">
    <div><button class="stock-name" data-detail-watch="${esc(item.id)}">${esc(item.name)}</button> <small class="muted">${esc(item.code)}</small>
      <div class="mt-4">${todo ? `<span class="badge ${priority === 'P1' ? 'sell' : priority === 'P3' ? 'buy' : 'warn'}">${label}</span>` : renderPositionBadge(item)}</div>
    </div>
    <div class="num">
      ${quote ? `<strong class="${quote.unverified ? 'price-ref' : pctClass(quote.pctChange)}">${fmtPrice(quote.price)} · ${fmtPct(quote.pctChange)}</strong>
        ${quote.unverified ? '<div class="price-ref-tag">参考价·待定稿</div>' : ''}` : '--'}
      ${profit != null ? `<div class="hint">浮盈 ${fmtPct(profit)}</div>` : ''}
    </div>
    <div>
      ${sig ? `<span class="badge ${esc(sig.action)}">${esc(sig.actionLabel)}</span> ${esc(decisionReason(sig))}` : esc(paused || '待扫描')}
      ${renderHoldingDefense(item, sig, { offline })}
      ${notices.length ? `<div class="hint">${esc(notices.join(' · '))}</div>` : ''}
      ${todo ? renderStrategyMigrationNotice(item, strategyLabel, offline) : ''}
      ${!todo && sig ? `<div class="hint">${item.preferredStrategy && item.preferredStrategy !== 'auto' ? esc(strategyLabel(item.preferredStrategy)) : '跟随全局策略'} · 止损参考 ${fmtPrice(sig.levels.suggestedStopLoss)} · 目标 ${fmtPrice(sig.levels.suggestedTakeProfit)}</div>
        ${sig.dimensions?.length ? `<div class="dim-list mt-8">${renderDimBars(sig.dimensions)}</div>` : ''}
        <div class="hint">${esc([...(sig.reasons ?? []), ...(sig.risks ?? [])].filter(Boolean).join(' · '))}</div>` : ''}
    </div>
    <div class="actions">
      ${quickAction ? `<button type="button" class="mini-btn" data-dash-fix="${esc(quickAction.type)}" data-dash-watch="${esc(item.id)}">${esc(quickAction.label)}</button>` : ''}
      ${todo && (priority === 'P1' || priority === 'P3') ? `<button type="button" class="small primary" data-dash-trade="${esc(item.id)}" data-dash-priority="${esc(priority)}" ${offline ? 'disabled' : ''}>${priority === 'P1' ? (positionTrades ? '记一笔' : '标记卖出') : '我买了'}</button>` : ''}
      ${!midLong ? `<button type="button" class="small" data-dash-bt="${esc(item.id)}">回测</button>` : ''}
    </div>
  </div>`;
}

function indexLookupCode(idx) {
  if (idx.tencentCode) return idx.tencentCode;
  const code = String(idx.code || '').trim();
  if (/^(sh|sz|bj)\d{6}$/i.test(code)) return code.toLowerCase();
  if (/^399\d{3}$/.test(code)) return `sz${code}`;
  if (/^\d{6}$/.test(code)) return `sh${code}`;
  return code;
}

function normalizeSymbolMatches(symbol, watchSets) {
  const raw = String(symbol || '').trim().toUpperCase();
  if (!raw) return false;
  if (watchSets.full.has(raw)) return true;
  const bare = raw.replace(/\.(SH|SZ|BJ)$/, '').replace(/^(SH|SZ|BJ)/, '');
  return watchSets.bare.has(bare);
}

function toChartCode(symbol) {
  const raw = String(symbol || '').trim().toUpperCase();
  const m = /^(\d{6})\.(SH|SZ|BJ)$/.exec(raw);
  if (m) return `${m[2].toLowerCase()}${m[1]}`;
  return raw.toLowerCase();
}

function volumeRatioLabel(intel, hasIntradaySession) {
  if (!intel) return '';
  if (intel.intradayPulse) return '盘中累计成交（不与全日 5 日均量直比）';
  if (Number.isFinite(intel.volumeRatio5)) return `较前 5 日均量 ×${intel.volumeRatio5.toFixed(2)}`;
  if (hasIntradaySession) return '盘中不与全日均量直比';
  const count = intel.pulseSeries?.length ?? 0;
  return count >= 6 ? '前 5 日量能口径不全，暂不对比' : `已沉淀 ${count}/6 个完整收盘日（满 6 日对比均量）`;
}

function renderPulseChartBody(state) {
  const intel = state.intelData;
  const status = state.data?.marketIntel;
  if (state.intelLoading && !intel) {
    return '<div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line"></div></div>';
  }
  if (!status?.ready || (state.intelError && !intel)) {
    return `<p class="hint">${esc(state.intelError || formatIntelError({ code: status?.lastError || 'intel_unavailable' }))}</p>`;
  }
  const series = intel?.pulseSeries || [];
  const live = intel?.intradayPulse || null;
  const noteParts = [];
  if (series.length) noteParts.push(`近 ${series.length} 日已收盘（截至 ${intel.asOf}）`);
  if (live) noteParts.push(`含盘中实时点*（${fmtTime(live.observedAt)}）`);
  return `${renderPulseTrendSvg(series, live)}
    <p class="hint mt-6">${esc(noteParts.join(' · ') || '等待盘后扫盘沉淀历史序列')}${status?.capturing ? ' · 行业收盘补采中…' : ''}</p>`;
}

function renderAiBriefBody(state) {
  const aiStatus = state.data?.aiInsights;
  const briefState = state.aiBriefState;
  const intel = state.intelData;
  const matchingIntelBrief = intel?.latestBrief && intel.window === state.intelWindow ? intel.latestBrief : null;
  const activeBrief = briefState && briefState.window === state.intelWindow ? briefState.data : matchingIntelBrief;

  if (!aiStatus?.configured) {
    return `<p class="hint">尚未配置 AI 接口地址、模型与 API Key，配置后可按需生成基于公开证据的市场研判摘要。</p>
      <div class="actions mt-8"><button type="button" class="small" data-go-ai-settings>去系统设置配置 AI</button></div>`;
  }
  if (!aiStatus?.ready) {
    return `<p class="hint">${esc(formatIntelError({ code: aiStatus.reason || 'intel_unavailable' }))}</p>`;
  }
  if (briefState?.loading && briefState.window === state.intelWindow) {
    return `<p class="hint">正在基于近 ${state.intelWindow} 日公开市场事实与清洗快讯生成研判…</p>
      <div class="skeleton-stack mt-6" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>`;
  }
  if (briefState?.error && briefState.window === state.intelWindow) {
    return `<div class="screener-error"><p class="badge warn">研判生成未完成</p><p class="mt-4">${esc(briefState.error)}</p></div>
      ${activeBrief ? `<div class="mt-8"><p class="hint">以下仍展示上次有效研判：</p>${renderAiObservations(activeBrief)}</div>` : ''}`;
  }
  if (!activeBrief) {
    return `<p class="hint">当前近 ${state.intelWindow} 日窗口尚无已缓存研判，点击右上角「生成研判」按需分析（前台轮询不会自动消耗 AI 额度）。</p>`;
  }
  const metaText = activeBrief.status === 'ok'
    ? `近 ${activeBrief.window} 日 · 截至 ${activeBrief.asOf} · ${activeBrief.cached ? '命中本地缓存' : '本次实时生成'} · ${fmtTime(activeBrief.generatedAt)}`
    : `截至 ${activeBrief.asOf}`;
  return `<p class="hint">${esc(metaText)} · 仅基于公开市场事实，不含个人持仓与成本</p>
    ${renderAiObservations(activeBrief)}`;
}

function renderNewsListBody(state, watchlist) {
  const intel = state.intelData;
  const news = intel?.news;
  const marketIntel = state.data?.marketIntel;
  const canChart = Boolean(state.data?.capabilities?.intradayCharts && !state.offline);
  if (state.intelLoading && !news) {
    return '<p class="hint">正在读取本地快讯缓存…</p>';
  }
  if (!marketIntel?.ready && !news) {
    return `<p class="hint">${esc(state.intelError || formatIntelError({ code: marketIntel?.lastError || 'intel_unavailable' }))}</p>`;
  }
  const items = news?.items || [];
  const banners = [];
  if (state.newsError) {
    banners.push(`<p class="badge warn mb-6">${esc(state.newsError)}</p>`);
  }
  if (news?.status === 'unavailable' && news.missingReason) {
    const reasonText = formatNewsMissingReason(news.missingReason);
    const cacheHint = news.lastSuccessAt ? ` · 当前展示 ${fmtTime(news.lastSuccessAt)} 本地缓存` : '';
    banners.push(`<p class="hint mb-6">${esc(reasonText + cacheHint)}</p>`);
  } else if (news?.status === 'partial' && news.missingReason) {
    banners.push(`<p class="hint mb-6">${esc(formatNewsMissingReason(news.missingReason))}</p>`);
  }
  if (!items.length) {
    if (!marketIntel?.hithinkConfigured) {
      return `${banners.join('')}<p class="hint">尚未配置同花顺 API Key，配置后可同步同花顺财经快讯与个股公告。</p>
        <div class="actions mt-8"><button type="button" class="small" data-go-hithink-settings>去系统设置配置同花顺 API</button></div>`;
    }
    return `${banners.join('')}<div class="empty">${news?.lastSuccessAt ? `已于 ${fmtTime(news.lastSuccessAt)} 同步，当前窗口暂无快讯。` : '尚未同步本地快讯，点击右上角「刷新快讯」按需获取。'}</div>`;
  }

  const watchSets = {
    full: new Set(watchlist.map(w => `${w.code}.${w.market}`.toUpperCase())),
    bare: new Set(watchlist.map(w => String(w.code || '').toUpperCase()))
  };
  const q = String(state.newsSearch || '').trim().toLowerCase();
  const filtered = items.filter(item => {
    if (state.newsFilterMine) {
      const syms = Array.isArray(item.symbols) ? item.symbols : [];
      if (!syms.some(s => normalizeSymbolMatches(s, watchSets))) return false;
    }
    if (q) {
      const hay = `${item.title || ''} ${item.summary || ''} ${(item.symbols || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    const reason = state.newsFilterMine && !q
      ? '当前快讯暂无与自选/持仓明确关联的证券标签（系统不从标题猜测关联标的）。'
      : '没有匹配当前筛选条件的快讯。';
    return `${banners.join('')}<div class="empty">${esc(reason)}</div>`;
  }

  return `${banners.join('')}<ul class="news-list">${filtered.slice(0, 60).map(item => {
    const syms = Array.isArray(item.symbols) ? item.symbols : [];
    const summary = item.summary && item.summary !== item.title ? item.summary : '';
    return `<li class="news-item">
      <div class="news-meta">
        <span class="num">${fmtTime(item.publishedAt)}</span>
        ${item.effectiveTradeDate ? `<span class="hint">归属 ${esc(item.effectiveTradeDate)}</span>` : ''}
        ${syms.slice(0, 4).map(sym => canChart
          ? `<button type="button" class="news-sym-chip" data-news-chart="${esc(toChartCode(sym))}">${esc(sym)}</button>`
          : `<span class="news-sym-chip">${esc(sym)}</span>`).join('')}
      </div>
      <div class="news-title">${esc(item.title)}</div>
      ${summary ? `<div class="news-summary">${esc(summary)}</div>` : ''}
    </li>`;
  }).join('')}</ul>`;
}

/** 渲染「市场研判」首页：紧凑待办条、三栏情绪/指数/量能脉搏、行业连续强弱双榜、AI 摘要、快讯流与盘后复盘。 */
export function renderDashboard({
  workspace, openDetail, state, api, notify, refresh, navigate, openBacktest, openPositionDialog,
  openSectorInScreener, syncDashboardIntel, runAction, strategyLabel, promptMarketVerification
}) {
  const { scanner, marketSnapshot, watchlist, latestSignals, settings } = state.data;
  const caps = state.data.capabilities || {};
  const marketPause = state.offline ? OFFLINE_QUOTE_REASON : scanner.marketDataError || scanner.marketDecisionError;
  const payload = marketPause ? null : marketSnapshot?.payload;
  const mSig = marketPause ? null : state.data.currentMarketSignal;
  const radar = state.offline ? null : state.data.radar;
  const indices = (payload?.indices || []).filter(index => !index.quoteUnverified);
  const breadth = payload?.breadth || null;
  const bothMarkets = breadth?.coverage?.sh && breadth.coverage.sz && breadth.estimated !== true;
  const estimatedBreadth = !bothMarkets && breadth?.estimated === true && breadth.upRatio != null;
  const breadthStatus = breadth?.coverage?.sh ? '仅收到沪市家数' : breadth?.coverage?.sz ? '仅收到深市家数' : '等待沪深两市数据';
  const amountYi = payload?.totalAmount ? (payload.totalAmount / 1e8).toFixed(0) : '--';
  const midLong = Boolean(caps.midLongMode);
  const rowOptions = { strategyLabel, offline: state.offline, positionTrades: Boolean(caps.positionTrades), midLong };
  const { rows: targetSignals, intradayT0, counts } = buildDashboardTodos(watchlist, latestSignals,
    { scanner, offline: state.offline, marketPause, midLong });
  const quotesById = new Map(targetSignals.map(({ item, quote }) => [item.id, quote]));
  const portfolio = summarizePortfolio(watchlist, item => quotesById.get(item.id));
  const activeChannels = state.data.enabledChannels;
  const canIntel = Boolean(caps.marketIntel);
  const canAiBrief = Boolean(caps.aiMarketBrief);
  const canNewsRefresh = Boolean(caps.marketNewsRefresh);
  const canChart = Boolean(caps.intradayCharts && !state.offline);

  const drSummary = state.data.dailyReview || { running: false, dates: [], latest: null };
  const selectedReviewDate = drSummary.selected?.reviewDate || drSummary.dates?.[0] || '';
  const selectedReview = [drSummary.selected, drSummary.latest].find(report => report?.reviewDate === selectedReviewDate);
  const displayMeta = selectedReview?.meta;
  const displayAttempt = selectedReview?.lastAttempt;
  const loadedReview = state.dailyReviewDetail?.reviewDate === selectedReviewDate &&
    state.dailyReviewDetail.reportVersion === selectedReview?.reportVersion ? state.dailyReviewDetail : null;
  const todayDone = drSummary.latest?.reviewDate === drSummary.today && drSummary.latest?.meta?.status === 'done';
  const unreadableReviewDates = drSummary.unreadableDates ?? [];

  const reviewFirst = showReviewFirst(scanner.session, drSummary);
  const reviewCard = `
    <section class="section" id="daily-review-section">
      <div class="section-header">
        <div>
          <h2>AI 盘后复盘（本地归档）</h2>
          <p>${drSummary.aiConfigured === false ? '尚未配置 AI API，请先在系统设置填写接口地址、模型与 API Key。'
            : settings.dailyReview?.enabled ? `已启用交易日 ${esc(settings.dailyReview.scheduleTime || '15:30')} 自动复盘`
              : '交易日 15:05 后可手动生成复盘'}${drSummary.reviewsDir ? ` · 本地目录：<code>${esc(drSummary.reviewsDir)}</code>` : ''}</p>
          ${caps.reviewResearchSummary ? `<p class="hint mt-4">${caps.intradayReplay
            ? '已冻结近 5 日行业强弱榜与近 60 个交易日历史模拟做 T 缓存摘要（非实际成交胜率，历史归档冻结不追补）。'
            : '已汇总当日行情、持仓风控、行业 ETF 三周期位置、自选观察位与公开公告证据（历史归档冻结不追补）。'}</p>` : ''}
        </div>
        <div class="actions">
          ${drSummary.dates?.length ? `
            <select id="daily-review-date" class="inline-select" aria-label="选择历史复盘日期">
              ${drSummary.dates.map(d => `<option value="${esc(d)}" ${d === selectedReviewDate ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>` : ''}
          ${drSummary.aiConfigured === false ? '' : `<button type="button" class="small primary" id="btn-run-daily-review" ${drSummary.running || drSummary.archiveError || unreadableReviewDates.includes(drSummary.today) || state.offline ? 'disabled' : ''}>${drSummary.running ? `复盘中 (${esc(drSummary.runningDate || '')})…` : todayDone ? '重新生成今日复盘' : '立即生成今日复盘'}</button>`}
          ${displayMeta?.brief ? `<button type="button" class="small" id="btn-push-daily-review" ${state.offline || drSummary.runningDate === selectedReviewDate ? 'disabled' : ''}>推送简报</button>` : ''}
        </div>
      </div>
      <div class="section-body">
        ${drSummary.archiveError ? `<div class="hint down" role="status">${esc(drSummary.archiveError)}</div>` : ''}
        ${unreadableReviewDates.length ? `<div class="hint down" role="status">有 ${unreadableReviewDates.length} 个日期的复盘归档无法读取，最近异常日期为 ${esc(unreadableReviewDates[0])}。</div>` : ''}
        ${drSummary.running ? `<div class="hint">正在生成 ${esc(drSummary.runningDate || '今日')} 盘后复盘…</div>` : ''}
        ${selectedReview?.bodyError ? `<div class="hint down" role="status">${esc(selectedReview.bodyError)}。${selectedReviewDate === drSummary.today ? '可重新生成今日复盘。' : ''}</div>` : ''}
        ${displayAttempt?.status === 'failed' ? `<div class="hint down">最近一次生成失败：${esc(displayAttempt.error)}${displayMeta ? '（当前仍可查看已归档版本）' : ''}</div>` : ''}
        ${displayMeta ? `
          <div class="chip-row">
            <strong>${esc(displayMeta.title || `${selectedReviewDate} 盘后复盘`)}</strong>
            <span class="badge ${displayMeta.status === 'done' ? 'ok' : displayMeta.status === 'failed' ? 'error' : 'busy'}">${displayMeta.status === 'done' ? '已归档' : displayMeta.status === 'failed' ? '失败' : '执行中'}</span>
            ${displayMeta.pushError ? `<span class="badge warn">${displayMeta.pushed ? '送达有异常' : '推送未送达'}</span>` : displayMeta.pushed ? '<span class="badge ok">已推送</span>' : ''}
            ${displayMeta.pushChannels?.length ? `<span class="hint">已送达 ${esc(displayMeta.pushChannels.map(channelLabel).join(' / '))}</span>` : ''}
            ${displayMeta.finishedAt ? `<span class="hint">完成于 ${fmtTime(displayMeta.finishedAt)}</span>` : ''}
          </div>
          ${displayMeta.pushError ? `<div class="hint down mt-8">推送异常：${esc(displayMeta.pushError)}</div>` : ''}
          ${displayMeta.scanSummary?.warnings?.length ? `<div class="hint mt-8">行情覆盖提示：${esc(displayMeta.scanSummary.warnings.join('；'))}</div>` : ''}
          ${displayMeta.brief ? `<div class="review-brief-box mt-8">${esc(displayMeta.brief)}</div>` : ''}
          ${displayMeta.status === 'done' ? `
            <details class="mt-8" data-detail-id="daily-review-md-${esc(selectedReviewDate)}" id="daily-review-details" data-version="${esc(selectedReview.reportVersion)}">
              <summary>展开查看完整复盘正文（${esc(selectedReview.reviewPath || 'review.md')}）</summary>
              <div class="review-md" id="daily-review-md-body">${loadedReview?.bodyError ? esc(loadedReview.bodyError)
                : loadedReview?.markdown ? renderSafeMarkdown(loadedReview.markdown) : '<span class="muted">展开后自动读取本地 review.md…</span>'}</div>
            </details>` : ''}
        ` : (!drSummary.running && !displayAttempt && !drSummary.archiveError && !selectedReview?.bodyError ? '<div class="empty">可选择日期查看归档，或点击「立即生成今日复盘」。</div>' : '')}
      </div>
    </section>`;

  const hasIntradaySession = scanner.session?.phase === 'morning' || scanner.session?.phase === 'afternoon';
  const intel = state.intelData;
  const aiStatus = state.data.aiInsights;
  const aiBriefLoading = Boolean(state.aiBriefState?.loading && state.aiBriefState.window === state.intelWindow);
  const hasActiveBrief = Boolean((state.aiBriefState?.window === state.intelWindow ? state.aiBriefState.data : intel?.latestBrief)?.status === 'ok');
  const aiBriefDisabled = Boolean(state.offline || !aiStatus?.configured || !aiStatus?.ready || aiBriefLoading);
  const newsStatus = intel?.news;
  const newsRefreshDisabled = Boolean(state.offline || state.newsRefreshing || !state.data.marketIntel?.ready || !state.data.marketIntel?.hithinkConfigured);

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>${midLong ? '市场与复盘' : '市场研判'}</h1>
        <p>${midLong
          ? `${esc(scanner.session.label)}（${esc(scanner.session.time.label)}） · 最近扫描：${scanner.lastScanAt ? fmtTime(scanner.lastScanAt) : '尚未扫描'} · 自动推送：持仓风控 / 高危公告 / 盘后复盘`
          : `<strong>${marketPause ? '大盘判断已暂停' : mSig ? `大盘 ${esc(mSig.actionLabel)} · ${mSig.score} 分` : '等待大盘扫描'}</strong> · ${esc(scanner.session.label)}（${esc(scanner.session.time.label)}） · 最近扫描：${scanner.lastScanAt ? fmtTime(scanner.lastScanAt) : '尚未扫描'}`}</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-scan-now" ${scanner.scanning ? 'disabled aria-busy="true"' : ''}>${scanner.scanning ? '扫盘中…' : '立即全量扫盘'}</button>
        <button class="secondary" id="btn-toggle-scan">${scanner.enabled ? '暂停自动扫描' : '恢复自动扫描'}</button>
        ${!midLong ? '<button class="secondary" id="btn-send-summary">推送即时简报</button>' : ''}
        ${scanner.verificationRequired ? '<button class="secondary" id="btn-dash-verification">打开行情验证</button>' : ''}
      </div>
    </div>

    ${marketPause || scanner.lastError ? `<div class="section alert-banner"><div class="section-body"><strong class="up">行情与扫描状态</strong> ${esc(marketPause || scanner.lastError)}</div></div>` : ''}

    ${!midLong && (intradayT0.length || (!state.offline && state.data.intradayT0Events?.length)) ? `<details class="section section-body" data-detail-id="intraday">
      <summary>日内做 T 参考 · 当前 ${intradayT0.length} 只 · 本次运行内记录</summary>
      ${intradayT0.map(({ item, sig }) => `<p><button class="stock-name" data-detail-watch="${esc(item.id)}">${esc(item.name)}</button></p>${renderIntradayObservation(sig.intradayT0)}`).join('')}
      ${(state.data.intradayT0Events || []).map(event => `<p class="hint">${esc(watchlist.find(w => w.id === event.watchId)?.name)} · ${event.action === 't_sell' ? '高抛' : '低吸'}观察 ${fmtTime(event.quoteObservedAt)} ${fmtPrice(event.triggerPrice)} · 触发 ${event.count} 次 · ${event.changePct == null ? '待核验' : '截至 ' + fmtTime(event.comparedAt) + ' 价差 ' + fmtPct(event.changePct)}</p>`).join('')}
    </details>` : ''}

    ${reviewFirst ? reviewCard : ''}

    <div class="pulse-grid ${midLong ? '' : canIntel ? '' : 'pulse-grid-two'}">
      ${!midLong ? `<section class="section pulse-card">
        <div class="section-header">
          <div>
            <h2>大盘情绪与量能 ${infoTip('marketScore', '大盘多维评分')}</h2>
            <p>${settings.scanIntervalSeconds} 秒轮询 · ${esc(strategyLabel(settings.strategyMode))}</p>
          </div>
          ${mSig ? `<span class="badge ${esc(mSig.action)}">${esc(mSig.actionLabel)}</span>` : '<span class="badge">待扫描</span>'}
        </div>
        <div class="section-body">
          <div class="pulse-score-row">
            <strong class="pulse-score num ${mSig ? scoreColor(mSig.score) : ''}">${mSig ? `${mSig.score}` : '--'}<small>分</small></strong>
            <div class="pulse-turnover">
              <div class="hint">两市成交额</div>
              <strong class="num">${amountYi === '--' ? '--' : `${amountYi} 亿`}</strong>
              ${canIntel ? `<div class="hint" data-intel-vol-ratio>${esc(volumeRatioLabel(intel, hasIntradaySession))}</div>` : ''}
            </div>
          </div>
          ${mSig?.shortTerm?.regime ? `<div class="regime-box ${esc(mSig.shortTerm.regime.state)} mt-8"><strong>HMM ${infoTip('hmm', 'HMM 市场状态')}：${esc(mSig.shortTerm.regime.label)}（置信 ${mSig.shortTerm.regime.confidence}%）</strong><div class="hint mt-4">${esc(mSig.shortTerm.advice || mSig.shortTerm.regime.strategyAdvice)}</div></div>` : ''}
          <div class="mt-10">
            <div class="pulse-breadth-head">
              <span>全市场涨跌广度 ${infoTip('breadth', '全市场涨跌广度')}</span>
              <strong class="num">${bothMarkets && breadth.upRatio != null ? `${breadth.upRatio}%` : estimatedBreadth ? `${breadth.upRatio}%` : '--'}</strong>
            </div>
            ${bothMarkets || estimatedBreadth ? renderBreadthBarSvg(breadth) : ''}
            <div class="hint mt-4">${bothMarkets
              ? `<span class="up">涨 ${breadth.upCount}</span> / <span class="down">跌 ${breadth.downCount}</span> / 平 ${breadth.flatCount}`
              : estimatedBreadth
                ? `<span class="up">涨 ${breadth.upCount}</span> / <span class="down">跌 ${breadth.downCount}</span> · 板块估算（不参与评分）`
                : esc(breadthStatus)}</div>
          </div>
          ${mSig?.reasons?.length ? `<p class="hint mt-8">${esc(mSig.reasons[0])}</p>` : ''}
        </div>
      </section>` : ''}

      <section class="section pulse-card ${midLong ? 'col-span-all' : ''}">
        <div class="section-header">
          <div>
            <h2>核心宽基指数</h2>
            <p>${canChart ? '点击任意指数卡片查看日 K 与当日分时' : '最新有效宽基快照'}</p>
          </div>
          <span class="hint">${activeChannels.length ? `已开启推送：${esc(activeChannels.map(channelLabel).join(' / '))}` : '推送通道未启用'}</span>
        </div>
        <div class="section-body">
          <div class="index-grid index-ticker pulse-index-grid">
            ${indices.length ? indices.map(idx => {
              const tc = indexLookupCode(idx);
              return `<div class="index-card ${canChart ? 'index-card-clickable' : ''}" ${canChart ? `data-index-chart="${esc(tc)}" data-index-name="${esc(idx.name)}" role="button" tabindex="0"` : ''}>
                <div class="name">${esc(idx.name)} <span class="muted">${esc(idx.code)}</span></div>
                <div class="ticker-nums">
                  <span class="price ${pctClass(idx.pctChange)}">${fmtPrice(idx.price)}</span>
                  <span class="chg ${pctClass(idx.pctChange)}">${fmtPct(idx.pctChange)}</span>
                </div>
              </div>`;
            }).join('') : `<div class="empty col-span-all">${marketPause ? '大盘行情更新中' : '尚未抓取有效大盘指数，请点击右上角「立即全量扫盘」。'}</div>`}
          </div>
          <div class="pulse-portfolio-foot mt-10">
            <span>${midLong ? `监控 ${watchlist.filter(w => w.enabled).length} 只 · 持仓 ${portfolio.holdingCount} 只` : `<strong class="up">${counts.P3} 买</strong> / <strong class="down">${counts.P1} 卖</strong>`}</span>
            <span class="hint">${portfolio.holdingCount && portfolio.valuedCount
              ? `${portfolio.valuedCount === portfolio.holdingCount ? '持仓市值' : `已估值 ${portfolio.valuedCount}/${portfolio.holdingCount} 只`} ¥${portfolio.totalMarketValue.toLocaleString()}${portfolio.totalPnlPct != null ? ` · 浮盈 ${fmtPct(portfolio.totalPnlPct)}` : ''}${portfolio.hasUnverifiedPrice ? '（含参考价）' : ''}`
              : `监控 ${watchlist.filter(w => w.enabled).length} 只 · 持仓 ${portfolio.holdingCount} · 待接回 ${watchlist.filter(w => w.positionStatus === 'sold_watch').length}`}${portfolio.pendingBasisCount ? ` · ${portfolio.pendingBasisCount} 只待确认基准` : ''}</span>
          </div>
        </div>
      </section>

      ${!midLong && canIntel ? `<section class="section pulse-card" id="dashboard-pulse-trend">
        <div class="section-header">
          <div>
            <h2>近期量能与情绪走势</h2>
            <p>已收盘成交额（柱）+ 大盘情绪分（线）</p>
          </div>
          <span class="badge">${intel?.pulseSeries?.length ? `${intel.pulseSeries.length} 日` : '沉淀中'}</span>
        </div>
        <div class="section-body" data-intel-pulse-body>${renderPulseChartBody(state)}</div>
      </section>` : ''}
    </div>

    ${!midLong && canIntel ? `<section class="section" id="dashboard-sector-trends">
      <div class="section-header">
        <div>
          <h2>行业板块连续强弱榜</h2>
          <p>按单一有效来源的连续交易日收盘计算，点击行业直接下钻至选股中心</p>
        </div>
        <div class="seg-group" role="group" aria-label="行业强弱统计窗口">
          ${[1, 3, 5].map(w => `<button type="button" class="seg-btn ${state.intelWindow === w ? 'active' : ''}" data-intel-window="${w}" aria-pressed="${state.intelWindow === w}">${w === 1 ? '今日' : `近 ${w} 日`}</button>`).join('')}
        </div>
      </div>
      <div class="section-body" data-intel-sectors>
        ${state.intelLoading && !intel ? '<div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line"></div></div>'
          : (!state.data.marketIntel?.ready || (state.intelError && !intel))
            ? `<p class="hint">${esc(state.intelError || formatIntelError({ code: state.data.marketIntel?.lastError || 'intel_unavailable' }))}</p>`
            : renderSectorTrendsTable(intel?.sectorTrends, { clickable: !state.offline && state.data.marketGateway?.mode !== 'native' })}
      </div>
    </section>` : ''}

    ${canIntel || canAiBrief ? `<div class="two-col-wide">
      ${canAiBrief ? `<section class="section ai-card" id="dashboard-ai-brief">
        <div class="section-header">
          <div>
            <h2>AI 市场研判与近期总结 <span class="badge ai">仅供参考</span></h2>
            <p>服务端按编号回填公开事实证据，严禁作为直接交易指令</p>
          </div>
          <div class="actions">
            <button type="button" class="small ai" id="btn-ai-brief-run" ${aiBriefDisabled ? 'disabled' : ''} ${aiBriefLoading ? 'aria-busy="true"' : ''}>${aiBriefLoading ? '研判中…' : hasActiveBrief ? '重新生成' : '生成研判'}</button>
          </div>
        </div>
        <div class="section-body" data-ai-brief-body>${renderAiBriefBody(state)}</div>
      </section>` : ''}

      ${canIntel ? `<section class="section" id="dashboard-news">
        <div class="section-header">
          <div>
            <h2>财经快讯流（同花顺）</h2>
            <p data-intel-news-meta>${newsStatus?.lastSuccessAt ? `最近成功同步 ${fmtTime(newsStatus.lastSuccessAt)} · 共 ${newsStatus.items?.length ?? 0} 条` : '默认只读本地缓存，按需手动刷新（30 秒冷却）'}</p>
          </div>
          ${canNewsRefresh ? `<div class="actions">
            <button type="button" class="small" id="btn-intel-news-refresh" ${newsRefreshDisabled ? 'disabled' : ''} ${state.newsRefreshing ? 'aria-busy="true"' : ''}>${state.newsRefreshing ? '同步中…' : '刷新快讯'}</button>
          </div>` : ''}
        </div>
        <div class="section-body">
          <div class="news-toolbar">
            <input id="intel-news-search" type="search" placeholder="搜索快讯标题或摘要…" value="${esc(state.newsSearch || '')}" aria-label="搜索本地快讯">
            <label class="check"><input id="intel-news-mine" type="checkbox" ${state.newsFilterMine ? 'checked' : ''}> 仅看自选/持仓相关</label>
          </div>
          <div class="mt-8" data-intel-news-list>${renderNewsListBody(state, watchlist)}</div>
        </div>
      </section>` : ''}
    </div>` : ''}

    ${mSig ? `
      <details class="section section-body" data-detail-id="market-analysis">
      <summary>大盘四维拆解与传统行业快照</summary>
      <div class="two-col mt-8">
        <section class="section">
          <div class="section-header">
            <h2>大盘四维拆解与建议</h2>
            <span class="badge ${mSig.action}">${esc(mSig.actionLabel)} · 置信度 ${mSig.confidence}%</span>
          </div>
          <div class="section-body">
            <div class="dim-list">${renderDimBars(mSig.dimensions)}</div>
            <ul class="reason-list">${mSig.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
            ${mSig.risks?.length ? `<ul class="risk-list">${mSig.risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
          </div>
        </section>

        <section class="section">
          <div class="section-header">
            <h2>盘中行业快照参考</h2>
            <span class="muted">${payload?.sectorQuoteVerified ? '腾讯行业排行' : '腾讯行业排行 · 行情时间未核验，仅供查看'}</span>
          </div>
          <div class="table-scroll">
            <table>
              <thead><tr><th>领涨行业</th><th>涨幅</th><th>主力净流</th><th>领跌行业</th><th>涨幅</th></tr></thead>
              <tbody>
                ${Array.from({ length: Math.max(payload?.topSectors?.length || 0, payload?.bottomSectors?.length || 0, 1) }).slice(0, 6).map((_, i) => {
                  const top = payload?.topSectors?.[i];
                  const bot = payload?.bottomSectors?.[i];
                  return `<tr>
                    <td>${top ? esc(top.name) : '--'}</td>
                    <td class="num ${top ? pctClass(top.pctChange) : ''}">${top ? fmtPct(top.pctChange) : '--'}</td>
                    <td class="num ${top ? pctClass(top.mainNetInflow) : ''}">${top ? fmtMoney(top.mainNetInflow) : '--'}</td>
                    <td>${bot ? esc(bot.name) : '--'}</td>
                    <td class="num ${bot ? pctClass(bot.pctChange) : ''}">${bot ? fmtPct(bot.pctChange) : '--'}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        </section>
      </div>
      </details>` : ''}

    <section class="section">
      <div class="section-header">
        <div>${(() => {
          if (!midLong) {
            return `<strong>ETF 主线前三</strong> · ${radar?.error ? esc(radar.error) : radar?.leaders?.length
              ? radar.leaders.slice(0, 3).map(t => `${esc(t.name)} ${fmtPct(t.pctChange)}`).join(' / ')
              : '暂无有效排名'}`;
          }
          if (state.offline) return '<strong>行业 ETF 三周期观察</strong> · 本机服务离线，实时行情已暂停';
          if (radar?.error) return `<strong>行业 ETF 三周期观察</strong> · ${esc(radar.error)}`;
          if (!radar?.all?.length) {
            return radar?.capturedAt
              ? `<strong>行业 ETF 三周期观察</strong> · 上次扫描（${fmtTime(radar.capturedAt)}）结果已过期，请重新扫描更新`
              : '<strong>行业 ETF 三周期观察</strong> · 尚未扫描，点击右侧按钮更新 18 只 ETF 日/周/月位置';
          }
          const freshRows = radar.all.filter(item => item.midLongStage && !item.midLongStale);
          if (!freshRows.length) return '<strong>行业 ETF 三周期观察</strong> · 旧快照待重新扫描更新三周期位置';
          const evaluatedRows = freshRows.filter(item => item.midLongStage !== 'insufficient_history');
          if (!evaluatedRows.length) return `<strong>行业 ETF 三周期观察</strong> · 已核验 ${freshRows.length}/${radar.poolSize ?? 18} 只，历史覆盖不足暂无法评估三周期位置`;
          const watchList = Array.isArray(radar.resonanceWatch)
            ? radar.resonanceWatch
            : evaluatedRows.filter(item => ['resonance_reasonable', 'pullback_watch'].includes(item.midLongStage)).slice().sort(compareMidLongRadarItems);
          if (!watchList.length) return `<strong>行业 ETF 三周期观察</strong> · 已评估 ${evaluatedRows.length}/${radar.poolSize ?? 18} 只，当前暂无三周期共振或周月多头回踩标的，耐心等待`;
          return `<strong>行业 ETF 三周期观察</strong> · ${watchList.slice(0, 4).map(t =>
            `${esc(t.name)} <span class="badge ${midLongStageBadgeClass(t.midLongStage)}">${esc(t.midLongLabel || t.midLongStage)}</span>${Number.isFinite(t.pricePercentile) ? ` <span class="hint">位置 ${t.pricePercentile.toFixed(0)}%</span>` : ''}`).join(' · ')}`;
        })()}</div>
        <div class="actions">
          <button class="small primary" id="btn-dash-radar">${midLong ? '扫描三周期位置' : '扫描主线轮动'}</button>
          <button class="small" id="btn-go-radar">查看 18 只完整榜</button>
        </div>
      </div>
      ${!midLong && !radar?.error && radar?.turnaround?.length ? `<details class="section-body" data-detail-id="turnaround">
        <summary>由弱转强异动</summary>${radar.turnaround.map(t => `${esc(t.name)}(${esc(t.code)}, 今日${fmtPct(t.pctChange)}, RSRS ${esc(t.rsrs)})`).join(' · ')}
      </details>` : ''}
    </section>

    <details class="section" data-detail-id="all-snapshots">
      <summary class="section-body">查看全部持仓与自选快照（${targetSignals.length}）</summary>
      ${targetSignals.map(row => dashboardRow(row, rowOptions, false)).join('')}
    </details>

    ${reviewFirst ? '' : reviewCard}
  `;

  function bindDynamicIntelHandlers() {
    workspace.querySelectorAll('[data-intel-sector-code]').forEach(btn => {
      btn.onclick = () => openSectorInScreener?.({
        code: btn.dataset.intelSectorCode,
        source: btn.dataset.intelSectorSource,
        boardType: btn.dataset.intelSectorType || 'industry',
        name: btn.dataset.intelSectorName || btn.textContent
      });
    });
    workspace.querySelectorAll('[data-news-chart]').forEach(btn => {
      btn.onclick = () => {
        if (!canChart) return;
        const code = btn.dataset.newsChart;
        const existing = watchlist.find(w => w.tencentCode === code || w.code === code);
        openDetail(existing ?? { code, name: code }, null, true);
      };
    });
    workspace.querySelectorAll('[data-go-ai-settings], [data-go-hithink-settings]').forEach(btn => {
      btn.onclick = () => {
        state.settingsTab = 'sources';
        navigate('settings');
      };
    });
  }

  function patchDashboardIntel() {
    if (state.view !== 'dashboard') return;
    const curIntel = state.intelData;
    const volEl = workspace.querySelector('[data-intel-vol-ratio]');
    if (volEl) volEl.textContent = volumeRatioLabel(curIntel, hasIntradaySession);
    const pulseBody = workspace.querySelector('[data-intel-pulse-body]');
    if (pulseBody) {
      pulseBody.innerHTML = renderPulseChartBody(state);
      const badge = workspace.querySelector('#dashboard-pulse-trend .section-header .badge');
      if (badge) badge.textContent = curIntel?.pulseSeries?.length ? `${curIntel.pulseSeries.length} 日` : '沉淀中';
    }
    const sectorsEl = workspace.querySelector('[data-intel-sectors]');
    if (sectorsEl) {
      if (state.intelLoading && !curIntel) {
        sectorsEl.innerHTML = '<div class="skeleton-stack" aria-hidden="true"><div class="skeleton-line wide"></div><div class="skeleton-line"></div></div>';
      } else if (!state.data?.marketIntel?.ready || (state.intelError && !curIntel)) {
        sectorsEl.innerHTML = `<p class="hint">${esc(state.intelError || formatIntelError({ code: state.data?.marketIntel?.lastError || 'intel_unavailable' }))}</p>`;
      } else {
        sectorsEl.innerHTML = renderSectorTrendsTable(curIntel?.sectorTrends, { clickable: !state.offline && state.data.marketGateway?.mode !== 'native' });
      }
    }
    const briefBody = workspace.querySelector('[data-ai-brief-body]');
    const briefBtn = workspace.querySelector('#btn-ai-brief-run');
    if (briefBody) briefBody.innerHTML = renderAiBriefBody(state);
    if (briefBtn) {
      const st = state.data?.aiInsights;
      const loading = Boolean(state.aiBriefState?.loading && state.aiBriefState.window === state.intelWindow);
      const hasBrief = Boolean((state.aiBriefState?.window === state.intelWindow ? state.aiBriefState.data : curIntel?.latestBrief)?.status === 'ok');
      briefBtn.disabled = Boolean(state.offline || !st?.configured || !st?.ready || loading);
      if (loading) briefBtn.setAttribute('aria-busy', 'true');
      else briefBtn.removeAttribute('aria-busy');
      briefBtn.textContent = loading ? '研判中…' : hasBrief ? '重新生成' : '生成研判';
    }
    const newsList = workspace.querySelector('[data-intel-news-list]');
    const newsMeta = workspace.querySelector('[data-intel-news-meta]');
    const newsBtn = workspace.querySelector('#btn-intel-news-refresh');
    if (newsList) newsList.innerHTML = renderNewsListBody(state, watchlist);
    if (newsMeta) {
      const ns = curIntel?.news;
      newsMeta.textContent = ns?.lastSuccessAt
        ? `最近成功同步 ${fmtTime(ns.lastSuccessAt)} · 共 ${ns.items?.length ?? 0} 条`
        : '默认只读本地缓存，按需手动刷新（30 秒冷却）';
    }
    if (newsBtn) {
      newsBtn.disabled = Boolean(state.offline || state.newsRefreshing || !state.data?.marketIntel?.ready || !state.data?.marketIntel?.hithinkConfigured);
      if (state.newsRefreshing) newsBtn.setAttribute('aria-busy', 'true');
      else newsBtn.removeAttribute('aria-busy');
      newsBtn.textContent = state.newsRefreshing ? '同步中…' : '刷新快讯';
    }
    workspace.querySelectorAll('[data-intel-window]').forEach(btn => {
      const active = Number(btn.dataset.intelWindow) === state.intelWindow;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    bindDynamicIntelHandlers();
  }
  state.patchDashboardIntel = patchDashboardIntel;
  bindDynamicIntelHandlers();

  workspace.querySelectorAll('[data-index-chart]').forEach(card => {
    const open = () => openDetail({ code: card.dataset.indexChart, name: card.dataset.indexName || card.dataset.indexChart }, null, true);
    card.onclick = open;
    card.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    };
  });

  workspace.querySelectorAll('[data-intel-window]').forEach(btn => {
    btn.onclick = () => {
      const next = Number(btn.dataset.intelWindow);
      if (![1, 3, 5].includes(next) || next === state.intelWindow) return;
      state.intelWindow = next;
      activeBriefController?.abort();
      activeBriefController = null;
      if (state.aiBriefState?.loading) state.aiBriefState = null;
      patchDashboardIntel();
      void syncDashboardIntel?.({ force: true });
    };
  });

  const aiBriefBtn = document.getElementById('btn-ai-brief-run');
  if (aiBriefBtn) {
    aiBriefBtn.onclick = async () => {
      if (state.offline || state.aiBriefState?.loading) return;
      const targetWindow = state.intelWindow;
      const prev = (state.aiBriefState?.window === targetWindow ? state.aiBriefState.data : state.intelData?.latestBrief);
      const force = prev?.status === 'ok';
      const seq = ++activeBriefSeq;
      const getSeqAtStart = state.intelGetSeq || 0;
      state.aiBriefEpoch = (state.aiBriefEpoch || 0) + 1;
      activeBriefController?.abort();
      const controller = activeBriefController = new AbortController();
      state.aiBriefState = { window: targetWindow, domain: state.intelData?.domain || '', revision: state.intelData?.briefRevision || '', data: prev || null, error: '', loading: true };
      patchDashboardIntel();
      try {
        const res = await api.runAiMarketBrief({ window: targetWindow, force }, { signal: controller.signal });
        if (seq !== activeBriefSeq || controller.signal.aborted || state.view !== 'dashboard' || state.intelWindow !== targetWindow) return;
        const latestRev = state.intelBriefRevision || state.intelData?.briefRevision || '';
        const getAdvanced = (state.intelGetSeq || 0) !== getSeqAtStart;
        if (getAdvanced && latestRev && res.briefRevision && res.briefRevision !== latestRev) {
          // 期间已有更新的 GET 确认资料已变，丢弃迟到旧 POST，防止恢复已失效研判。
          state.aiBriefState = state.intelData?.latestBrief
            ? { window: targetWindow, domain: state.intelData.domain || '', revision: latestRev, data: state.intelData.latestBrief, error: '', loading: false }
            : null;
          patchDashboardIntel();
          void syncDashboardIntel?.({ force: true });
          return;
        }
        state.aiBriefEpoch = (state.aiBriefEpoch || 0) + 1;
        state.intelBriefRevision = res.briefRevision || latestRev;
        state.aiBriefState = { window: targetWindow, domain: res.domain || state.intelData?.domain || '', revision: res.briefRevision || latestRev, data: res, error: '', loading: false };
        if (state.intelData && state.intelData.window === targetWindow && res.status === 'ok') {
          state.intelData = { ...state.intelData, latestBrief: res, briefRevision: res.briefRevision || state.intelData.briefRevision };
        }
        patchDashboardIntel();
        if (getAdvanced) void syncDashboardIntel?.({ force: true });
      } catch (error) {
        if (seq !== activeBriefSeq || controller.signal.aborted || error.status === 401) return;
        const msg = formatIntelError(error);
        const revoke = ['ai_context_changed', 'hithink_config_changed'].includes(error.code);
        state.aiBriefState = {
          window: targetWindow,
          domain: state.intelData?.domain || '',
          data: revoke ? null : (prev || null),
          error: msg,
          loading: false
        };
        if (revoke && state.intelData?.window === targetWindow) {
          state.intelData = { ...state.intelData, latestBrief: null };
        }
        patchDashboardIntel();
        notify(msg, true);
      } finally {
        if (activeBriefController === controller) activeBriefController = null;
      }
    };
  }

  const newsRefreshBtn = document.getElementById('btn-intel-news-refresh');
  if (newsRefreshBtn) {
    newsRefreshBtn.onclick = async () => {
      if (state.offline || state.newsRefreshing) return;
      const seq = ++activeNewsSeq;
      activeNewsController?.abort();
      const controller = activeNewsController = new AbortController();
      state.newsRefreshing = true;
      state.newsError = '';
      patchDashboardIntel();
      try {
        const news = await api.refreshMarketNews({}, { signal: controller.signal });
        if (seq !== activeNewsSeq || controller.signal.aborted) return;
        state.newsRefreshing = false;
        state.newsError = '';
        if (state.intelData) {
          state.intelData = { ...state.intelData, news };
        }
        if (state.view === 'dashboard') {
          patchDashboardIntel();
          void syncDashboardIntel?.({ force: true });
        }
        notify(news.status === 'unavailable'
          ? `快讯刷新受限（${formatNewsMissingReason(news.missingReason) || '请稍后再试'}），已保留本地缓存`
          : `快讯已同步，共 ${news.items?.length ?? 0} 条`, news.status === 'unavailable');
      } catch (error) {
        if (seq !== activeNewsSeq || controller.signal.aborted || error.status === 401) return;
        state.newsRefreshing = false;
        state.newsError = formatIntelError(error);
        if (state.view === 'dashboard') patchDashboardIntel();
        notify(state.newsError, true);
      } finally {
        if (activeNewsController === controller) activeNewsController = null;
      }
    };
  }

  const newsSearchInput = document.getElementById('intel-news-search');
  if (newsSearchInput) {
    const applyNewsFilter = () => {
      const listEl = workspace.querySelector('[data-intel-news-list]');
      if (listEl) {
        listEl.innerHTML = renderNewsListBody(state, watchlist);
        bindDynamicIntelHandlers();
      }
    };
    newsSearchInput.addEventListener('compositionstart', () => { state.imeComposing = true; });
    newsSearchInput.addEventListener('compositionend', () => {
      state.imeComposing = false;
      state.newsSearch = newsSearchInput.value;
      applyNewsFilter();
    });
    newsSearchInput.addEventListener('input', event => {
      if (state.imeComposing || event.isComposing) return;
      state.newsSearch = newsSearchInput.value;
      applyNewsFilter();
    });
  }
  const newsMineCheck = document.getElementById('intel-news-mine');
  if (newsMineCheck) {
    newsMineCheck.onchange = () => {
      state.newsFilterMine = newsMineCheck.checked;
      const listEl = workspace.querySelector('[data-intel-news-list]');
      if (listEl) {
        listEl.innerHTML = renderNewsListBody(state, watchlist);
        bindDynamicIntelHandlers();
      }
    };
  }

  workspace.querySelectorAll('[data-detail-watch]').forEach(btn => {
    btn.onclick = () => openDetail(watchlist.find(item => item.id === btn.dataset.detailWatch));
  });
  bindStrategyMigrationActions(workspace, watchlist, { openBacktest, runAction });
  const loadReviewDate = async details => {
    if (!details.isConnected || !details.open || !selectedReviewDate || state.offline || loadedReview?.markdown) return;
    const key = `${selectedReviewDate}:${selectedReview.reportVersion}`;
    if (state.dailyReviewRequest?.key === key) return;
    const request = state.dailyReviewRequest = { key };
    try {
      const res = await api.getDailyReview(selectedReviewDate);
      const current = document.getElementById('daily-review-details');
      if (state.dailyReviewRequest !== request || current?.dataset.detailId !== details.dataset.detailId ||
          current.dataset.version !== res?.review?.reportVersion) return;
      state.dailyReviewDetail = res.review;
      const body = current.querySelector('#daily-review-md-body');
      if (res.review.bodyError) body.textContent = res.review.bodyError;
      else body.innerHTML = renderSafeMarkdown(res.review.markdown);
    } catch (err) {
      if (state.dailyReviewRequest === request && err.status !== 401) notify(err.message, true);
    } finally {
      if (state.dailyReviewRequest === request) state.dailyReviewRequest = null;
    }
  };

  const reviewSel = document.getElementById('daily-review-date');
  if (reviewSel) {
    reviewSel.onchange = async () => {
      state.dailyReviewDate = reviewSel.value;
      state.dailyReviewDetail = null;
      state.dailyReviewRequest = null;
      await refresh(true);
    };
  }
  const reviewDetails = document.getElementById('daily-review-details');
  reviewDetails?.addEventListener('toggle', () => { void loadReviewDate(reviewDetails); });
  const runReviewBtn = document.getElementById('btn-run-daily-review');
  if (runReviewBtn) {
    runReviewBtn.onclick = () => {
      if (todayDone && !confirm('是否重新生成今日盘后复盘？生成成功后会发布新版本。')) return;
      return runAction('runDailyReview', { force: todayDone }, res => res.message, { button: runReviewBtn, busyText: '启动中…' });
    };
  }
  const pushReviewBtn = document.getElementById('btn-push-daily-review');
  if (pushReviewBtn) {
    pushReviewBtn.onclick = () => runAction('pushDailyReview', { date: selectedReviewDate }, res => {
      if (res.alreadyDelivered) return '复盘简报已送达所有已启用通道';
      if (res.error) return { text: `复盘简报部分送达：${res.error}`, isError: true };
      return `复盘简报已推送 (${res.channels.map(channelLabel).join(' / ')})`;
    }, { button: pushReviewBtn, busyText: '推送中…' });
  }

  const scanBtn = document.getElementById('btn-scan-now');
  scanBtn.onclick = () => runAction('scanNow', {}, '全量扫盘完成', { button: scanBtn, busyText: '扫盘中…' });
  const toggleBtn = document.getElementById('btn-toggle-scan');
  toggleBtn.onclick = () => runAction('setScanEnabled', { enabled: !scanner.enabled }, scanner.enabled ? '已暂停自动扫描' : '已恢复自动扫描', { button: toggleBtn });
  document.getElementById('btn-dash-verification')?.addEventListener('click', promptMarketVerification);
  const summaryBtn = document.getElementById('btn-send-summary');
  if (summaryBtn) {
    summaryBtn.onclick = () => runAction('sendSummary', {}, res => {
      const issues = [
        ...(res?.failed || []),
        ...(res?.fallbackFailed || []),
        ...(res?.fallbackDeferred || []).map(item => `待补发 ${item}`)
      ];
      if (issues.length) return { text: `即时简报部分送达：${issues.join('；')}`, isError: true };
      return '即时汇总简报已推送';
    }, { button: summaryBtn, busyText: '推送中…' });
  }
  const radarBtn = document.getElementById('btn-dash-radar');
  if (radarBtn) radarBtn.onclick = () => runAction('scanRadar', {}, '18 只主线 ETF 轮动雷达扫描完成', { button: radarBtn, busyText: '扫描中…' });
  const goRadarBtn = document.getElementById('btn-go-radar');
  if (goRadarBtn) goRadarBtn.onclick = () => {
    if (state.data.marketGateway?.mode === 'native') {
      navigate('rotation');
    } else {
      state.screenerTab = 'radar';
      navigate('screener');
    }
  };
  workspace.querySelectorAll('[data-dash-bt]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.dashBt);
      if (item) openBacktest(item);
    };
  });
  workspace.querySelectorAll('[data-dash-fix]').forEach(btn => {
    btn.onclick = () => {
      const item = watchlist.find(w => w.id === btn.dataset.dashWatch);
      if (!item) return;
      runPauseQuickAction(btn.dataset.dashFix, item, btn, { openPositionDialog, openBacktest, openDetail, promptMarketVerification, runAction });
    };
  });
}
