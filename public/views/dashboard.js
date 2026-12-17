import { channelLabel, esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass, scoreColor } from '../format.js';
import {
  bindStrategyMigrationActions, buildDashboardTodos, decisionReason, infoTip, OFFLINE_QUOTE_REASON,
  renderIntradayObservation, renderHoldingDefense, renderDimBars, renderPositionBadge, renderSafeMarkdown, renderStrategyMigrationNotice,
  runPauseQuickAction, showReviewFirst, summarizePortfolio
} from './shared.js';

/** 待办保留处理入口，完整快照复用同一行并展开查看依据。 */
function dashboardRow({ item, sig, paused, quote, priority, label, secondaryNotices, quickAction }, { strategyLabel, offline, positionTrades }, todo) {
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
      <button type="button" class="small" data-dash-bt="${esc(item.id)}">回测</button>
    </div>
  </div>`;
}

/** 渲染市场总览、本地 AI 盘后复盘卡片和最新自选摘要。 */
export function renderDashboard({ workspace, openDetail, state, api, notify, refresh, navigate, openBacktest, openPositionDialog, runAction, strategyLabel, promptMarketVerification }) {
  const { scanner, marketSnapshot, watchlist, latestSignals, settings } = state.data;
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
  const rowOptions = { strategyLabel, offline: state.offline, positionTrades: Boolean(state.data.capabilities?.positionTrades) };
  const { rows: targetSignals, todos, intradayT0, counts, total, status } = buildDashboardTodos(watchlist, latestSignals,
    { scanner, offline: state.offline, marketPause });
  const quotesById = new Map(targetSignals.map(({ item, quote }) => [item.id, quote]));
  const portfolio = summarizePortfolio(watchlist, item => quotesById.get(item.id));
  const activeChannels = state.data.enabledChannels;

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

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>今日驾驶舱</h1>
        <p><strong>${marketPause ? '大盘判断已暂停' : mSig ? `大盘 ${esc(mSig.actionLabel)} · ${mSig.score} 分` : '等待大盘扫描'}</strong> · ${esc(scanner.session.label)}（${esc(scanner.session.time.label)}） · 最近扫描：${scanner.lastScanAt ? fmtTime(scanner.lastScanAt) : '尚未扫描'}</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-scan-now" ${scanner.scanning ? 'disabled aria-busy="true"' : ''}>${scanner.scanning ? '扫盘中…' : '立即全量扫盘'}</button>
        <button class="secondary" id="btn-toggle-scan">${scanner.enabled ? '暂停自动扫描' : '恢复自动扫描'}</button>
        <button class="secondary" id="btn-send-summary">推送即时简报</button>
        ${scanner.verificationRequired ? '<button class="secondary" id="btn-dash-verification">打开行情验证</button>' : ''}
      </div>
    </div>

    ${marketPause || scanner.lastError ? `<div class="section alert-banner"><div class="section-body"><strong class="up">行情与扫描状态</strong> ${esc(marketPause || scanner.lastError)}</div></div>` : ''}

    <section class="section" id="dashboard-todos">
      <div class="section-header">
        <div>
          <h2>今日待办 · ${total}</h2>
          ${total ? `<p>持仓卖点 ${counts.P1} · 持仓异常 ${counts.P2} · 观察买点 ${counts.P3} · 观察异常 ${counts.P4}</p>` : ''}
        </div>
        <div class="actions">
          <button class="small" id="btn-go-positions">持仓管理</button>
          <button class="small" id="btn-go-watch">自选观察</button>
        </div>
      </div>
      ${status ? `<div class="section-body muted">${esc(status)}</div>` : ''}
      ${todos.map(row => dashboardRow(row, rowOptions, true)).join('')}
    </section>

    ${intradayT0.length || (!state.offline && state.data.intradayT0Events?.length) ? `<details class="section section-body" data-detail-id="intraday">
      <summary>日内做 T 参考 · 当前 ${intradayT0.length} 只 · 本次运行内记录</summary>
      ${intradayT0.map(({item,sig}) => `<p><button class="stock-name" data-detail-watch="${esc(item.id)}">${esc(item.name)}</button></p>${renderIntradayObservation(sig.intradayT0)}`).join('')}
      ${(state.data.intradayT0Events || []).map(event => `<p class="hint">${esc(watchlist.find(w => w.id === event.watchId)?.name)} · ${event.action === 't_sell' ? '高抛' : '低吸'}观察 ${fmtTime(event.quoteObservedAt)} ${fmtPrice(event.triggerPrice)} · 触发 ${event.count} 次 · ${event.changePct == null ? '待核验' : '截至 ' + fmtTime(event.comparedAt) + ' 价差 ' + fmtPct(event.changePct)}</p>`).join('')}
    </details>` : ''}
    ${reviewFirst ? reviewCard : ''}

    <dl class="stats">
      <div class="stat">
        <dt>大盘多维评分 ${infoTip('marketScore', '大盘多维评分')}</dt>
        <dd class="${mSig ? scoreColor(mSig.score) : ''}">${mSig ? `${mSig.score} 分` : '--'}</dd>
        <small>${mSig ? `<span class="badge ${mSig.action}">${esc(mSig.actionLabel)}</span>` : '点击「立即全量扫盘」获取'}</small>
      </div>
      <div class="stat">
        <dt>全市场涨跌广度 ${infoTip('breadth', '全市场涨跌广度')}</dt>
        <dd>${bothMarkets && breadth.upRatio != null ? `${breadth.upRatio}%` : estimatedBreadth ? `${breadth.upRatio}%` : '--'}</dd>
        <small>${bothMarkets
          ? `<span class="up">涨 ${breadth.upCount}</span> / <span class="down">跌 ${breadth.downCount}</span> / 平 ${breadth.flatCount}`
          : estimatedBreadth
            ? `<span class="up">涨 ${breadth.upCount}</span> / <span class="down">跌 ${breadth.downCount}</span> · 板块估算（不参与评分）`
            : breadthStatus}</small>
      </div>
      <div class="stat">
        <dt>两市成交额</dt>
        <dd>${amountYi === '--' ? '--' : `${amountYi} 亿`}</dd>
        <small>${activeChannels.length ? `已开启推送：${activeChannels.map(channelLabel).join(' / ')}` : '推送通道未启用（可在设置中开启 Bark/微信/邮件）'}</small>
      </div>
      <div class="stat">
        <dt>自选信号与持仓总览</dt>
        <dd><span class="up">${counts.P3} 买</span> / <span class="down">${counts.P1} 卖</span></dd>
        <small>${portfolio.holdingCount && portfolio.valuedCount
          ? `${portfolio.valuedCount === portfolio.holdingCount ? '市值' : `已估值 ${portfolio.valuedCount}/${portfolio.holdingCount} 只`} ¥${portfolio.totalMarketValue.toLocaleString()}${portfolio.totalPnlPct != null ? ` · 浮盈 ${fmtPct(portfolio.totalPnlPct)}` : ''}${portfolio.hasUnverifiedPrice ? '（含待定稿参考价）' : ''}`
          : `监控 ${watchlist.filter(w => w.enabled).length} 个 · 持仓 ${portfolio.holdingCount} · 待接回 ${watchlist.filter(w => w.positionStatus === 'sold_watch').length}`}${portfolio.pendingBasisCount ? ` · ${portfolio.pendingBasisCount} 只持仓估值待核验` : ''}</small>
      </div>
    </dl>

    <div class="index-grid index-ticker">
      ${indices.length ? indices.map(idx => `
        <div class="index-card">
          <div class="name">${esc(idx.name)} <span class="muted">${esc(idx.code)}</span></div>
          <div class="ticker-nums">
            <span class="price ${pctClass(idx.pctChange)}">${fmtPrice(idx.price)}</span>
            <span class="chg ${pctClass(idx.pctChange)}">${fmtPct(idx.pctChange)}</span>
          </div>
        </div>`).join('') : `<div class="section col-span-all"><div class="empty">${marketPause
          ? '大盘行情已暂停' : '尚未抓取有效大盘指数，请点击右上角「立即全量扫盘」。'}</div></div>`}
    </div>

    ${mSig ? `
      <details class="section section-body" data-detail-id="market-analysis">
      <summary>大盘评分与板块详情</summary>
      <div class="hint mt-4">${settings.scanIntervalSeconds} 秒轮询 · ${esc(strategyLabel(settings.strategyMode))}</div>
      <div class="two-col mt-8">
        <section class="section">
          <div class="section-header">
            <h2>大盘四维拆解与建议</h2>
            <span class="badge ${mSig.action}">${esc(mSig.actionLabel)} · 置信度 ${mSig.confidence}%</span>
          </div>
          <div class="section-body">
            ${mSig.shortTerm?.regime ? `<div class="regime-box ${esc(mSig.shortTerm.regime.state)} mt-4"><strong>HMM 市场状态 ${infoTip('hmm', 'HMM 市场状态')}：${esc(mSig.shortTerm.regime.label)}（置信 ${mSig.shortTerm.regime.confidence}%）</strong><div class="hint mt-4">${esc(mSig.shortTerm.advice || mSig.shortTerm.regime.strategyAdvice)}</div></div>` : ''}
            <div class="dim-list mt-12">${renderDimBars(mSig.dimensions)}</div>
            <ul class="reason-list">${mSig.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
            ${mSig.risks?.length ? `<ul class="risk-list">${mSig.risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
          </div>
        </section>

        <section class="section">
          <div class="section-header">
            <h2>行业板块强弱与主力资金</h2>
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
        <div><strong>ETF 主线前三</strong> · ${radar?.error ? esc(radar.error) : radar?.leaders?.length
          ? radar.leaders.slice(0, 3).map(t => `${esc(t.name)} ${fmtPct(t.pctChange)}`).join(' / ')
          : '暂无有效排名'}</div>
        <div class="actions">
          <button class="small primary" id="btn-dash-radar">扫描主线轮动</button>
          <button class="small" id="btn-go-radar">查看 18 只完整榜</button>
        </div>
      </div>
      ${!radar?.error && radar?.turnaround?.length ? `<details class="section-body" data-detail-id="turnaround">
        <summary>由弱转强异动</summary>${radar.turnaround.map(t => `${esc(t.name)}(${esc(t.code)}, 今日${fmtPct(t.pctChange)}, RSRS ${esc(t.rsrs)})`).join(' · ')}
      </details>` : ''}
    </section>

    <details class="section" data-detail-id="all-snapshots">
      <summary class="section-body">查看全部持仓与自选快照（${targetSignals.length}）</summary>
      ${targetSignals.map(row => dashboardRow(row, rowOptions, false)).join('')}
    </details>

    ${reviewFirst ? '' : reviewCard}
  `;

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
  summaryBtn.onclick = () => runAction('sendSummary', {}, res => {
    const issues = [
      ...(res?.failed || []),
      ...(res?.fallbackFailed || []),
      ...(res?.fallbackDeferred || []).map(item => `待补发 ${item}`)
    ];
    if (issues.length) return { text: `即时简报部分送达：${issues.join('；')}`, isError: true };
    return '即时汇总简报已推送';
  }, { button: summaryBtn, busyText: '推送中…' });
  const radarBtn = document.getElementById('btn-dash-radar');
  radarBtn.onclick = () => runAction('scanRadar', {}, '18 只主线 ETF 轮动雷达扫描完成', { button: radarBtn, busyText: '扫描中…' });
  document.getElementById('btn-go-radar').onclick = () => {
    if (state.data.marketGateway?.mode === 'native') {
      state.backtestTab = 'rotation';
      navigate('backtest');
    } else {
      state.screenerTab = 'radar';
      navigate('screener');
    }
  };
  document.getElementById('btn-go-positions').onclick = () => navigate('positions');
  document.getElementById('btn-go-watch').onclick = () => navigate('watchlist');
  workspace.querySelectorAll('[data-dash-trade]').forEach(btn => {
    btn.onclick = () => {
      const row = targetSignals.find(r => r.item.id === btn.dataset.dashTrade);
      if (!row) return;
      const quote = marketPause ? null : row.sig;
      if (btn.dataset.dashPriority === 'P1') {
        if (state.data.capabilities?.positionTrades) {
          const defaultOperation = row.sig?.levels?.decisionBasis === 'chandelier_exit' || row.sig?.action === 'strong_sell' ? 'close' : 'reduce';
          openPositionDialog(row.item, 'holding', quote, { defaultOperation });
        } else {
          openPositionDialog(row.item, 'sold_watch', quote);
        }
        return;
      }
      openPositionDialog(row.item, 'holding', quote);
    };
  });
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
      runPauseQuickAction(btn.dataset.dashFix, item, btn, { openPositionDialog, openBacktest, promptMarketVerification, runAction });
    };
  });
}
