import { channelLabel, esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass, scoreColor } from '../format.js';
import {
  bindStrategyMigrationActions, currentWatchSignal, infoTip, OFFLINE_QUOTE_REASON, referenceQuoteForDisplay,
  renderChandelierRisk, renderDimBars, renderPositionBadge, renderSafeMarkdown, renderStrategyMigrationNotice,
  resolvePauseQuickAction, runPauseQuickAction, summarizePortfolio, watchSignalPauseReason
} from './shared.js';

/** 渲染市场总览、本地 AI 盘后复盘卡片和最新自选摘要。 */
export function renderDashboard({ workspace, state, api, notify, refresh, navigate, openBacktest, openPositionDialog, runAction, strategyLabel, promptMarketVerification }) {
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
  const targetSignals = watchlist.map(item => {
    const paused = watchSignalPauseReason(item, latestSignals[item.secid], { scanner, offline: state.offline, marketPause });
    const sig = paused ? null : currentWatchSignal(item, latestSignals[item.secid]);
    const quote = referenceQuoteForDisplay(item, latestSignals[item.secid], { scanner, offline: state.offline });
    const quickAction = resolvePauseQuickAction(item, paused, { scanner, offline: state.offline });
    return { item, sig, paused, quote, quickAction };
  });
  const quotesById = new Map(targetSignals.map(({ item, quote }) => [item.id, quote]));
  const portfolio = summarizePortfolio(watchlist, item => quotesById.get(item.id));
  const buyCount = targetSignals.filter(x => x.sig && (x.sig.action === 'buy' || x.sig.action === 'strong_buy')).length;
  const sellCount = targetSignals.filter(x => x.sig && (x.sig.action === 'sell' || x.sig.action === 'strong_sell')).length;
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

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>大盘与实时看板</h1>
        <p>交易时段：<strong>${esc(scanner.session.label)}</strong>（${esc(scanner.session.time.label)}） · 轮询间隔 ${settings.scanIntervalSeconds} 秒 · 全局策略：<strong>${esc(strategyLabel(settings.strategyMode))}</strong> · 最近扫描：${scanner.lastScanAt ? fmtTime(scanner.lastScanAt) : '尚未扫描'}</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-scan-now" ${scanner.scanning ? 'disabled' : ''}>${scanner.scanning ? '扫盘中…' : '立即全量扫盘'}</button>
        <button class="secondary" id="btn-toggle-scan">${scanner.enabled ? '暂停自动扫描' : '恢复自动扫描'}</button>
        <button class="secondary" id="btn-send-summary">推送即时简报</button>
        ${scanner.verificationRequired ? '<button class="secondary" id="btn-dash-verification">打开行情验证</button>' : ''}
      </div>
    </div>

    ${marketPause || scanner.lastError ? `<div class="section alert-banner"><div class="section-body"><strong class="up">行情与扫描状态</strong> ${esc(marketPause || scanner.lastError)}</div></div>` : ''}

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
        <dd><span class="up">${buyCount} 买</span> / <span class="down">${sellCount} 卖</span></dd>
        <small>${portfolio.holdingCount && portfolio.valuedCount
          ? `${portfolio.valuedCount === portfolio.holdingCount ? '市值' : `已估值 ${portfolio.valuedCount}/${portfolio.holdingCount} 只`} ¥${portfolio.totalMarketValue.toLocaleString()}${portfolio.totalPnlPct != null ? ` · 浮盈 ${fmtPct(portfolio.totalPnlPct)}` : ''}${portfolio.hasUnverifiedPrice ? '（含待定稿参考价）' : ''}`
          : `监控 ${watchlist.filter(w => w.enabled).length} 个 · 持仓 ${portfolio.holdingCount} · 待接回 ${watchlist.filter(w => w.positionStatus === 'sold_watch').length}`}${portfolio.pendingBasisCount ? ` · ${portfolio.pendingBasisCount} 只持仓估值待核验` : ''}</small>
      </div>
    </dl>

    <div class="index-grid">
      ${indices.length ? indices.map(idx => `
        <div class="index-card">
          <div class="name">${esc(idx.name)} <span class="muted">${esc(idx.code)}</span></div>
          <div class="price ${pctClass(idx.pctChange)}">${fmtPrice(idx.price)}</div>
          <div class="chg ${pctClass(idx.pctChange)}">${fmtPct(idx.pctChange)} (${idx.change >= 0 ? '+' : ''}${fmtPrice(idx.change)})</div>
        </div>`).join('') : `<div class="section col-span-all"><div class="empty">${marketPause
          ? '大盘行情已暂停' : '尚未抓取有效大盘指数，请点击右上角「立即全量扫盘」。'}</div></div>`}
    </div>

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
    </section>

    ${mSig ? `
      <div class="two-col">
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
      </div>` : ''}

    <section class="section">
      <div class="section-header">
        <div>
          <h2>主流行业 ETF 轮动雷达 Top 3 ${infoTip('radar', '行业 ETF 轮动雷达')}</h2>
          <p>${radar?.error ? esc(radar.error) : radar ? `已核验 ${radar.rankedCount}/${radar.poolSize ?? 18} 只 ETF · 更新于 ${fmtTime(radar.capturedAt)}` : '扫描 18 只宽基与赛道 ETF 的 HMM / RSRS / 卡尔曼动量强弱，自动发现当前最强主线与由弱转强异动'}</p>
        </div>
        <div class="actions">
          <button class="small primary" id="btn-dash-radar">扫描主线轮动</button>
          <button class="small" id="btn-go-radar">查看 18 只完整榜</button>
        </div>
      </div>
      <div class="section-body">
        ${radar?.leaders?.length ? `
          <div class="radar-grid">
            ${radar.leaders.slice(0, 3).map((etf, idx) => `
              <div class="radar-card">
                <header>
                  <div><strong>#${idx + 1} ${esc(etf.name)}</strong> <span class="muted">${esc(etf.code)} · ${esc(etf.sector)}</span></div>
                  <span class="radar-score ${scoreColor(etf.radarScore)}">${etf.radarScore}</span>
                </header>
                <div class="chip-row">
                  <span class="badge ${etf.regime === 'trend_up' ? 'buy' : etf.regime === 'downtrend' ? 'sell' : 'warn'}">${esc(etf.regimeLabel)}</span>
                  <span class="badge ${etf.pctChange >= 0 ? 'buy' : 'sell'}">今日 ${fmtPct(etf.pctChange)}</span>
                  <span class="badge">5日 ${fmtPct(etf.ret5d)}</span>
                  ${etf.rsrs != null ? `<span class="badge">RSRS ${etf.rsrs}</span>` : ''}
                </div>
              </div>`).join('')}
          </div>
          ${radar.turnaround?.length ? `<div class="hint mt-8"><strong>刚由弱转强异动：</strong>${radar.turnaround.map(t => `${esc(t.name)}(${esc(t.code)}, 今日${fmtPct(t.pctChange)}, RSRS ${esc(t.rsrs)})`).join(' · ')}</div>` : ''}`
        : `<div class="empty">${radar?.capturedAt ? `上次成功扫描于 ${fmtTime(radar.capturedAt)}。当前暂无有效排名。` : '暂无有效排名，请扫描主线轮动。'}</div>`}
      </div>
    </section>

    <section class="section">
      <div class="section-header">
        <div>
          <h2>自选标的实时信号总览</h2>
          <p>支持单标的专属策略绑定、持仓移动追踪止盈 ${infoTip('trailingStop', '移动追踪止盈')} 与卖后双路径回接雷达 ${infoTip('reentry', '卖后回接雷达')}</p>
        </div>
        <div class="actions">
          <button class="secondary" id="btn-go-watch">管理自选与持仓</button>
        </div>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>标的 / 策略 / 仓位</th><th>现价 / 涨跌幅</th><th>综合评分</th><th>操作建议</th><th>核心理由 / 回接与风控</th><th>止损 / 止盈参考</th><th>快捷</th></tr></thead>
          <tbody>
            ${targetSignals.length ? targetSignals.map(({ item, sig, paused, quote, quickAction }) => `
              <tr>
                <td>
                  <strong>${esc(item.name)}</strong> <span class="muted">${esc(item.code)}</span>
                  <div class="chip-row">
                    ${item.preferredStrategy && item.preferredStrategy !== 'auto' ? `<span class="badge busy">${esc(strategyLabel(item.preferredStrategy))}</span>` : ''}
                    ${renderPositionBadge(item)}
                  </div>
                  ${renderStrategyMigrationNotice(item, strategyLabel, state.offline)}
                </td>
                <td class="num ${quote ? (quote.unverified ? 'price-ref' : pctClass(quote.pctChange)) : ''}">${quote ? `${fmtPrice(quote.price)}<br><small>${fmtPct(quote.pctChange)}</small>${quote.unverified ? '<br><span class="price-ref-tag">参考价·待定稿</span>' : ''}` : '--'}</td>
                <td class="num">${sig?.dimensions.length ? `<strong>${sig.score}</strong><br><small class="muted">置信 ${sig.confidence}%</small>` : '--'}</td>
                <td>${sig
                  ? `<span class="badge ${sig.action}">${esc(sig.actionLabel)}</span>
                    ${sig.shortTerm?.t0Hint && sig.shortTerm.t0Hint.action !== 'wait' ? `<div class="mt-4"><span class="badge ${sig.shortTerm.t0Hint.action === 't_buy' ? 'buy' : 'sell'}">${esc(sig.shortTerm.t0Hint.label)}</span></div>` : ''}`
                  : `<span class="badge">${paused ? '已暂停' : '待扫描'}</span>`}</td>
                <td>
                  ${sig ? `${esc(sig.reasons[0] || '')}${sig.levels?.reentryHint && sig.levels.reentryHint.type !== 'waiting' ? `<br><small class="up">回接雷达：${esc(sig.levels.reentryHint.label)}</small>` : ''}${sig.risks?.[0] ? `<br><small class="up">风控：${esc(sig.risks[0])}</small>` : ''}` : `<span class="muted">${esc(paused || '尚未采集')}</span>`}
                  ${quickAction ? `<div class="quick-fix-row"><button type="button" class="mini-btn" data-dash-fix="${esc(quickAction.type)}" data-dash-watch="${esc(item.id)}">${esc(quickAction.label)}</button></div>` : ''}
                </td>
                <td class="num">
                  ${item.preferredStrategy === 'atr_vol_trend' ? renderChandelierRisk(item, sig, { offline: state.offline }) : !item.peakNeedsReview && sig?.levels?.trailingStopPrice ? `<strong class="down">移动止盈 ${fmtPrice(sig.levels.trailingStopPrice)}</strong><br>` : ''}
                  ${sig?.levels ? `止损 ${fmtPrice(sig.levels.suggestedStopLoss)}<br>目标 ${fmtPrice(sig.levels.suggestedTakeProfit)}` : '--'}
                </td>
                <td>
                  <button type="button" class="small" data-dash-bt="${esc(item.id)}">回测</button>
                </td>
              </tr>`).join('') : '<tr><td colspan="7" class="empty">暂无自选标的</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>
  `;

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
  document.getElementById('btn-go-watch').onclick = () => navigate('watchlist');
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
