import { channelLabel, esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass, scoreColor } from '../format.js';
import { currentWatchSignal, OFFLINE_QUOTE_REASON, renderDimBars, renderPositionBadge } from './shared.js';

/** 渲染市场总览和最新自选摘要。 */
export function renderDashboard({ workspace, state, navigate, runAction, strategyLabel, promptMarketVerification }) {
  const { scanner, marketSnapshot, watchlist, latestSignals, settings } = state.data;
  const marketPause = state.offline ? OFFLINE_QUOTE_REASON : scanner.marketDataError || scanner.marketDecisionError;
  const payload = marketPause ? null : marketSnapshot?.payload;
  const mSig = marketPause ? null : state.data.currentMarketSignal;
  const radar = state.offline ? null : state.data.radar;
  const indices = (payload?.indices || []).filter(index => !index.quoteUnverified);
  const breadth = payload?.breadth || null;
  const bothMarkets = breadth?.coverage?.sh && breadth.coverage.sz;
  const breadthStatus = breadth?.coverage?.sh ? '仅收到沪市家数' : breadth?.coverage?.sz ? '仅收到深市家数' : '等待沪深两市数据';
  const amountYi = payload?.totalAmount ? (payload.totalAmount / 1e8).toFixed(0) : '--';
  const targetSignals = watchlist.map(item => {
    const paused = marketPause || scanner.targetDataErrors?.[item.secid] || (!item.enabled ? '标的已停用' : '');
    const sig = paused ? null : currentWatchSignal(item, latestSignals[item.secid]);
    return { item, sig, paused };
  });
  const buyCount = targetSignals.filter(x => x.sig && (x.sig.action === 'buy' || x.sig.action === 'strong_buy')).length;
  const sellCount = targetSignals.filter(x => x.sig && (x.sig.action === 'sell' || x.sig.action === 'strong_sell')).length;
  const activeChannels = state.data.enabledChannels;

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
        <dt>大盘多维评分</dt>
        <dd class="${mSig ? scoreColor(mSig.score) : ''}">${mSig ? `${mSig.score} 分` : '--'}</dd>
        <small>${mSig ? `<span class="badge ${mSig.action}">${esc(mSig.actionLabel)}</span>` : '点击「立即全量扫盘」获取'}</small>
      </div>
      <div class="stat">
        <dt>全市场涨跌广度</dt>
        <dd>${bothMarkets && breadth.upRatio != null ? `${breadth.upRatio}%` : '--'}</dd>
        <small>${bothMarkets ? `<span class="up">涨 ${breadth.upCount}</span> / <span class="down">跌 ${breadth.downCount}</span> / 平 ${breadth.flatCount}` : breadthStatus}</small>
      </div>
      <div class="stat">
        <dt>两市成交额</dt>
        <dd>${amountYi === '--' ? '--' : `${amountYi} 亿`}</dd>
        <small>${activeChannels.length ? `已开启推送：${activeChannels.map(channelLabel).join(' / ')}` : '推送通道未启用（可在设置中开启 Bark/微信/邮件）'}</small>
      </div>
      <div class="stat">
        <dt>自选股实时信号</dt>
        <dd><span class="up">${buyCount} 买</span> / <span class="down">${sellCount} 卖</span></dd>
        <small>监控 ${watchlist.filter(w => w.enabled).length} 个 · 持仓 ${watchlist.filter(w => w.positionStatus === 'holding').length} · 待接回 ${watchlist.filter(w => w.positionStatus === 'sold_watch').length}</small>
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

    ${mSig ? `
      <div class="two-col">
        <section class="section">
          <div class="section-header">
            <h2>大盘四维拆解与建议</h2>
            <span class="badge ${mSig.action}">${esc(mSig.actionLabel)} · 置信度 ${mSig.confidence}%</span>
          </div>
          <div class="section-body">
            ${mSig.shortTerm?.regime ? `<div class="regime-box ${esc(mSig.shortTerm.regime.state)} mt-4"><strong>HMM 市场状态：${esc(mSig.shortTerm.regime.label)}（置信 ${mSig.shortTerm.regime.confidence}%）</strong><div class="hint mt-4">${esc(mSig.shortTerm.advice || mSig.shortTerm.regime.strategyAdvice)}</div></div>` : ''}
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
          <h2>主流行业 ETF 轮动雷达 Top 3</h2>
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
          <p>支持单标的专属策略绑定、持仓移动追踪止盈与卖后双路径回接雷达</p>
        </div>
        <button class="secondary" id="btn-go-watch">管理自选与持仓</button>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>标的 / 策略 / 仓位</th><th>现价 / 涨跌幅</th><th>综合评分</th><th>操作建议</th><th>核心理由 / 回接与风控</th><th>止损 / 止盈参考</th></tr></thead>
          <tbody>
            ${targetSignals.length ? targetSignals.map(({ item, sig, paused }) => `
              <tr>
                <td>
                  <strong>${esc(item.name)}</strong> <span class="muted">${esc(item.code)}</span>
                  <div class="chip-row">
                    ${item.preferredStrategy && item.preferredStrategy !== 'auto' ? `<span class="badge busy">${esc(strategyLabel(item.preferredStrategy))}</span>` : ''}
                    ${renderPositionBadge(item)}
                  </div>
                </td>
                <td class="num ${sig ? pctClass(sig.pctChange) : ''}">${sig ? `${fmtPrice(sig.price)}<br><small>${fmtPct(sig.pctChange)}</small>` : '--'}</td>
                <td class="num"><strong>${sig ? `${sig.score}` : '--'}</strong>${sig ? `<br><small class="muted">置信 ${sig.confidence}%</small>` : ''}</td>
                <td>${sig
                  ? `<span class="badge ${sig.action}">${esc(sig.actionLabel)}</span>
                    ${sig.shortTerm?.t0Hint && sig.shortTerm.t0Hint.action !== 'wait' ? `<div class="mt-4"><span class="badge ${sig.shortTerm.t0Hint.action === 't_buy' ? 'buy' : 'sell'}">${esc(sig.shortTerm.t0Hint.label)}</span></div>` : ''}`
                  : `<span class="badge">${paused ? '已暂停' : '待扫描'}</span>`}</td>
                <td>
                  ${sig ? `${esc(sig.reasons[0] || '')}${sig.levels?.reentryHint && sig.levels.reentryHint.type !== 'waiting' ? `<br><small class="up">回接雷达：${esc(sig.levels.reentryHint.label)}</small>` : ''}${sig.risks?.[0] ? `<br><small class="up">风控：${esc(sig.risks[0])}</small>` : ''}` : `<span class="muted">${esc(paused || '尚未采集')}</span>`}
                </td>
                <td class="num">
                  ${!item.peakNeedsReview && sig?.levels?.trailingStopPrice ? `<strong class="down">移动止盈 ${fmtPrice(sig.levels.trailingStopPrice)}</strong><br>` : ''}
                  ${sig?.levels ? `止损 ${fmtPrice(sig.levels.suggestedStopLoss)}<br>目标 ${fmtPrice(sig.levels.suggestedTakeProfit)}` : '--'}
                </td>
              </tr>`).join('') : '<tr><td colspan="6" class="empty">暂无自选标的</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>
  `;

  document.getElementById('btn-scan-now').onclick = () => runAction('/api/scan/now', {}, '全量扫盘完成');
  document.getElementById('btn-toggle-scan').onclick = () => runAction('/api/scan/toggle', { enabled: !scanner.enabled }, scanner.enabled ? '已暂停自动扫描' : '已恢复自动扫描');
  document.getElementById('btn-dash-verification')?.addEventListener('click', promptMarketVerification);
  document.getElementById('btn-send-summary').onclick = () => runAction('/api/mail/summary', {}, '即时汇总简报已推送');
  document.getElementById('btn-dash-radar').onclick = () => runAction('/api/radar/scan', {}, '18 只主线 ETF 轮动雷达扫描完成');
  document.getElementById('btn-go-radar').onclick = () => navigate('backtest');
  document.getElementById('btn-go-watch').onclick = () => navigate('watchlist');
}
