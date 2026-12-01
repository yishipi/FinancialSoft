import { esc, fmtPct, fmtPrice, fmtTime, pctClass, scoreColor } from '../format.js';
import { currentWatchSignal, OFFLINE_QUOTE_REASON } from './shared.js';

/** 保存回测草稿，空白证券代码和成本字段在重绘时保持原值。 */
export function readBacktestParams(form) {
  const fields = form.elements;
  return { code: fields.code.value, timeframe: fields.timeframe.value, days: Number(fields.days.value),
    initialCapital: fields.initialCapital.value, commissionWan: fields.commissionWan.value,
    slippagePct: fields.slippagePct.value };
}

/** 空白成本字段交给服务端默认值，显式填写 0 时按零费率回测。 */
function backtestRequest(params) {
  return {
    code: params.code.trim(),
    timeframe: params.timeframe,
    days: params.days,
    initialCapital: params.initialCapital === '' ? undefined : Number(params.initialCapital),
    commissionRate: params.commissionWan === '' ? undefined : Number(params.commissionWan) / 10000,
    slippageRate: params.slippagePct === '' ? undefined : Number(params.slippagePct) / 100
  };
}

/** 渲染策略诊断、回测表单和行情重建入口。 */
export function renderBacktest({ workspace, state, api, notify, render, refresh, runAction, strategyLabel, promptMarketVerification }) {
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

  const bt = state.backtestResult;
  const canCompare = (bt?.historyCoverage?.canCompare ?? bt?.historyCoverage?.canRank) !== false;
  const chosenStrat = canCompare ? bt?.results?.find(r => r.strategyId === (state.selectedBacktestStrategy || bt.bestStrategyId)) : null;
  const btWatchItem = bt ? watchlist.find(w => w.secid === bt.symbol.secid) : null;

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>短线数学算法与本地历史回测</h1>
        <p>根据日线和实时报价计算短线指标，可使用历史回测检验策略表现。</p>
      </div>
      <div class="actions">
        <button class="primary" id="btn-st-scan">立即刷新实时因子</button>
      </div>
    </div>

    ${mSt ? `
      <section class="section">
        <div class="section-header">
          <h2>当前大盘 HMM 状态与短线策略指引</h2>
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
          <p>按 HMM 状态自动调整权重，输出实时短线评分与日内做T提示</p>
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
              <header><h3>RSRS 阻力支撑强度</h3><span class="badge ${alg.rsrs?.signal === 'bullish' ? 'buy' : alg.rsrs?.signal === 'bearish' ? 'sell' : 'hold'}">${alg.rsrs ? `右偏 ${alg.rsrs.rightSkewScore}` : '--'}</span></header>
              <div class="algo-metric">${alg.rsrs ? `β = ${alg.rsrs.beta} · R² = ${alg.rsrs.r2}` : '数据不足'}</div>
              <div class="algo-desc">${esc(alg.rsrs?.label || '需至少 23 根日K')}</div>
            </div>

            <div class="algo-card">
              <header><h3>R-Breaker 日内六价位</h3><span class="badge ${alg.rBreaker?.state?.includes('buy') ? 'buy' : alg.rBreaker?.state?.includes('sell') ? 'sell' : 'hold'}">${esc(rBreakerStateLabel(alg.rBreaker?.state))}</span></header>
              ${alg.rBreaker ? `
                <div class="rb-levels">
                  <span>突破买: <strong>${alg.rBreaker.bBreak}</strong></span><span>观察卖: <strong>${alg.rBreaker.sSetup}</strong></span>
                  <span>反转卖: <strong>${alg.rBreaker.sEnter}</strong></span><span>反转买: <strong>${alg.rBreaker.bEnter}</strong></span>
                  <span>观察买: <strong>${alg.rBreaker.bSetup}</strong></span><span>突破卖: <strong>${alg.rBreaker.sBreak}</strong></span>
                </div>` : '<div class="algo-metric">--</div>'}
              <div class="algo-desc">${esc(alg.rBreaker?.label || '等待行情数据')}</div>
            </div>

            <div class="algo-card">
              <header><h3>Dual Thrust 通道</h3><span class="badge ${alg.dualThrust?.state === 'break_up' ? 'buy' : alg.dualThrust?.state === 'break_down' ? 'sell' : 'hold'}">${esc(dualThrustStateLabel(alg.dualThrust?.state))}</span></header>
              <div class="algo-metric">${alg.dualThrust ? `${alg.dualThrust.lower} ~ ${alg.dualThrust.upper}` : '--'}</div>
              <div class="algo-desc">${esc(alg.dualThrust?.label || '前5个已收盘交易日的动态上下轨')}</div>
            </div>

            ${minutePricesEnabled ? `<div class="algo-card">
              <header><h3>VWAP 分时偏离 Z-Score</h3><span class="badge ${alg.vwapZ?.signal === 'oversold_t_buy' ? 'buy' : alg.vwapZ?.signal === 'overbought_t_sell' ? 'sell' : 'hold'}">${alg.vwapZ ? `Z = ${alg.vwapZ.zScore}` : '--'}</span></header>
              <div class="algo-metric">${alg.vwapZ ? `均价 ${fmtPrice(alg.vwapZ.vwap)} (${fmtPct(alg.vwapZ.diffPct)})` : '--'}</div>
              <div class="algo-desc">${esc(alg.vwapZ?.label || '日内分时均价线均值回归')}</div>
            </div>` : ''}

            <div class="algo-card">
              <header><h3>隔夜 vs 日内拆分 (T+1)</h3><span class="badge ${alg.overnight?.signal === 'weak_to_strong' || alg.overnight?.signal === 'oversold_rebound' ? 'buy' : alg.overnight?.signal === 'gap_fade_risk' || alg.overnight?.signal === 'short_reversal_sell' ? 'sell' : 'hold'}">${alg.overnight ? `5日 ${fmtPct(alg.overnight.ret5d)}` : '--'}</span></header>
              <div class="algo-metric">${alg.overnight ? `隔夜 ${fmtPct(alg.overnight.rOvernight)} / 日内 ${fmtPct(alg.overnight.rIntraday)}` : '--'}</div>
              <div class="algo-desc">${esc(alg.overnight?.label || '分析跳空缺口与日内承接')}</div>
            </div>

            <div class="algo-card">
              <header><h3>卡尔曼滤波趋势 (Kalman)</h3><span class="badge ${alg.kalman?.direction === 'up' ? 'buy' : alg.kalman?.direction === 'down' ? 'sell' : 'hold'}">${alg.kalman ? `${alg.kalman.velocityPct >= 0 ? '+' : ''}${alg.kalman.velocityPct}%/日` : '--'}</span></header>
              <div class="algo-metric">${alg.kalman ? `滤波价 ${fmtPrice(alg.kalman.filteredPrice)}` : '--'}</div>
              <div class="algo-desc">${esc(alg.kalman?.label || '对数空间常速度去噪斜率')}</div>
            </div>

            <div class="algo-card">
              <header><h3>DTW 历史相似形态</h3><span class="badge ${alg.dtw?.signal === 'bullish' ? 'buy' : alg.dtw?.signal === 'bearish' ? 'sell' : 'hold'}">${alg.dtw ? `3日胜率 ${alg.dtw.next3d.winRate}%` : '--'}</span></header>
              <div class="algo-metric">${alg.dtw ? `1日 ${fmtPct(alg.dtw.next1d.avgReturn)} · 3日 ${fmtPct(alg.dtw.next3d.avgReturn)} · 5日 ${fmtPct(alg.dtw.next5d.avgReturn)}` : '样本不足'}</div>
              <div class="algo-desc">${esc(alg.dtw?.label || '搜索历史最相似 K 线走势统计胜率')}</div>
            </div>

            <div class="algo-card">
              <header><h3>协整配对价差 (vs上证)</h3><span class="badge ${alg.pairs?.signal === 'undervalued_rebound' ? 'buy' : alg.pairs?.signal === 'overextended_fade' ? 'sell' : 'hold'}">${alg.pairs ? `Z = ${alg.pairs.zScore}` : '--'}</span></header>
              <div class="algo-metric">${alg.pairs ? `β = ${alg.pairs.beta}${alg.pairs.halfLife ? ` · 半衰期 ${alg.pairs.halfLife}日` : ''}` : '--'}</div>
              <div class="algo-desc">${esc(alg.pairs?.label || '对数价差 OLS 回归与 AR(1) 回归速度')}</div>
            </div>

            <div class="algo-card">
              <header><h3>HMM 状态转移概率</h3><span class="badge busy">置信 ${st.regime.confidence}%</span></header>
              <div class="algo-metric">${esc(st.regime.label)}</div>
              <div class="algo-desc">拉升 ${(st.regime.probabilities.trend_up * 100).toFixed(1)}% · 震荡 ${(st.regime.probabilities.range * 100).toFixed(1)}% · 下跌 ${(st.regime.probabilities.downtrend * 100).toFixed(1)}%</div>
            </div>
          </div>` : '<div class="empty">尚未采集该标的的实时短线因子，请先点击右上角「立即刷新实时因子」。</div>'}
      </div>
    </section>

    <section class="section">
      <div class="section-header">
        <div>
          <h2>本地历史回测验证工作台（严格 T+1 · 真实佣金/印花税/滑点）</h2>
          <p>用经核验的连续原始价格回测，日线信号次日开盘撮合，按交易日划分前 70% 样本内和后 30% 样本外</p>
        </div>
      </div>
      <div class="section-body">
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
        <form id="bt-form" class="bt-bar">
          <label>标的代码（任意 A 股/ETF）
            <input name="code" required value="${esc(bp.code)}" placeholder="如 600519、510300、300750">
          </label>
          <label>K 线周期（多周期精测自动沉淀本地库）
            <select name="timeframe" id="bt-timeframe-select">
              <option value="day" ${bp.timeframe === 'day' ? 'selected' : ''}>日K · 1~2年宏观6策略</option>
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
          <label>单边佣金（万分之）
            <input name="commissionWan" type="number" min="0" max="100" step="any" value="${esc(bp.commissionWan)}" placeholder="默认 2.5">
          </label>
          <label>单边滑点（%）
            <input name="slippagePct" type="number" min="0" max="3" step="any" value="${esc(bp.slippagePct)}" placeholder="默认 0.1">
          </label>
          <button type="submit" class="primary" ${state.backtestRunning ? 'disabled' : ''}>${state.backtestRunning ? '回测计算中…' : (bp.timeframe === 'day' ? '对比 6 套日K策略' : '对比 4 套多周期策略')}</button>
          <button type="button" id="btn-bt-rebuild" ${state.backtestRunning ? 'disabled' : ''}>校验并重建本地K线（当前周期）</button>
        </form>

        ${bt ? `
          <div class="bt-diagnosis mt-12">
            <strong>回测适配诊断 · ${esc(bt.name)} (${esc(bt.symbol.code)})</strong> <span class="badge busy">${esc(bt.timeframeLabel || '日K')}</span>（${esc(bt.period.startDate)} ~ ${esc(bt.period.endDate)}，共 ${bt.period.tradingDays} 个交易日${bt.period.barCount ? ` / ${bt.period.barCount} 根K线` : ''}，卖出印花税 ${bt.costs.stampDutyRate === 0 ? '免征(ETF)' : '0.05%'}）
            <div class="mt-4">${esc(bt.diagnosis)}</div>
          </div>

          ${canCompare ? `<div class="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>策略（点击查看净值与明细）</th><th>总收益</th><th>买入持有基准</th><th>超额 Alpha</th><th>近30%样本外</th>
                  <th>最大回撤</th><th>夏普</th><th>胜率</th><th>盈亏比</th><th>交易次数</th><th>累计费用</th><th>实盘绑定</th>
                </tr>
              </thead>
              <tbody>
                ${bt.results.map(r => {
                  const isDailyMode = (bt.timeframe || 'day') === 'day';
                  const isBound = isDailyMode && btWatchItem && btWatchItem.preferredStrategy === r.strategyId;
                  return `
                  <tr class="row-clickable ${chosenStrat?.strategyId === r.strategyId ? 'row-selected' : ''}" data-bt-strat="${esc(r.strategyId)}">
                    <td><strong>${esc(r.strategyName)}</strong>${r.strategyId === bt.bestStrategyId ? ' <span class="badge ok">样本内最优</span>' : ''}<div class="hint">${esc(r.description)}</div></td>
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
                          : bt.canBind && bt.historyVersion
                            ? `<button type="button" class="small" data-bind-strat="${esc(r.strategyId)}" ${state.backtestRunning || state.offline ? 'disabled' : ''}>设为实盘策略</button>`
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
            <div class="chart-wrap mt-12">
              <div class="chart-legend">
                <strong>${esc(chosenStrat.strategyName)} · 净值曲线</strong>
                <span><i class="legend-dot strat"></i>策略净值（期末 ¥${chosenStrat.finalEquity.toLocaleString()}）</span>
                <span><i class="legend-dot bench"></i>买入持有基准（${fmtPct(chosenStrat.benchmarkReturnPct)}）</span>
                ${chosenStrat.openPosition ? `<span class="badge warn">当前持仓中：${chosenStrat.openPosition.entryDate} @ ${chosenStrat.openPosition.entryPrice}</span>` : ''}
              </div>
              ${renderEquitySvg(chosenStrat.equityCurve)}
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
                        <td class="num">${esc(t.exitDate)}</td>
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
        ` : '<div class="empty mt-8">输入任意 A 股/ETF 代码并点击「一键对比 6 套策略」，即可对比原有 5 套策略与新增「宽卖严买 + 卖后回接 V3」，并一键绑定最优策略到实盘。</div>'}
      </div>
    </section>

    <section class="section">
      <div class="section-header">
        <div>
          <h2>主流 18 只行业 ETF 轮动雷达</h2>
          <p>${radar?.error ? esc(radar.error) : radar ? `已核验 ${radar.rankedCount}/${radar.poolSize ?? 18} 只 ETF · 更新时间 ${fmtTime(radar.capturedAt)}` : '一键扫描宽基 + 热门赛道 18 只高流动性 ETF，发现当下最强主线与由弱转强板块'}</p>
        </div>
        <button class="primary" id="btn-scan-radar">立即扫描 18 只主线 ETF</button>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>排名</th><th>ETF / 赛道</th><th>现价</th><th>当日</th><th>5日动量</th><th>HMM 状态</th><th>RSRS</th><th>卡尔曼速度</th><th>轮动分</th><th>快捷操作</th></tr></thead>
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
  `;

  document.getElementById('btn-st-scan').onclick = () => runAction('/api/scan/now', {}, '实时短线因子已刷新');
  document.getElementById('btn-scan-radar').onclick = () => runAction('/api/radar/scan', {}, '18 只主流 ETF 轮动雷达已更新');
  const btForm = document.getElementById('bt-form');
  const runPreset = code => {
    if (state.backtestRunning) return;
    btForm.elements.code.value = code;
    btForm.requestSubmit();
  };
  const sel = document.getElementById('st-target-select');
  if (sel) {
    sel.onchange = () => {
      state.shortTermTargetKey = sel.value;
      const picked = watchlist.find(w => w.secid === sel.value);
      state.backtestParams = readBacktestParams(btForm);
      if (picked) state.backtestParams.code = `${picked.market}${picked.code}`;
      render();
    };
  }
  workspace.querySelectorAll('[data-bt-strat]').forEach(row => {
    row.onclick = () => {
      state.backtestParams = readBacktestParams(btForm);
      state.selectedBacktestStrategy = row.dataset.btStrat;
      render();
    };
  });
  workspace.querySelectorAll('[data-bind-strat]').forEach(btn => {
    btn.onclick = async e => {
      e.stopPropagation();
      if (!bt?.canBind || !bt.historyVersion || state.backtestRunning || state.offline || bt !== state.backtestResult) return;
      state.backtestParams = readBacktestParams(btForm);
      const strategy = btn.dataset.bindStrat;
      await runAction('/api/watchlist/strategy', {
        code: `${bt.symbol.market}${bt.symbol.code}`,
        kind: bt.symbol.kind,
        name: bt.name,
        historyVersion: bt.historyVersion,
        strategy
      }, `已将 ${bt.name} 实盘策略绑定为「${strategyLabel(strategy)}」`);
    };
  });
  workspace.querySelectorAll('[data-bt-preset]').forEach(btn => {
    btn.onclick = () => runPreset(btn.dataset.btPreset);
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
    }, `已将 ${btn.dataset.radarName} 加入自选监控`);
  });

  const tfSel = document.getElementById('bt-timeframe-select');
  if (tfSel) {
    tfSel.onchange = () => {
      state.backtestParams = readBacktestParams(btForm);
      render();
    };
  }
  const rebuildBtn = document.getElementById('btn-bt-rebuild');
  if (rebuildBtn) {
    rebuildBtn.onclick = async () => {
      if (state.backtestRunning) return;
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
        const mSum = Object.entries(res.intradayRanges || {}).map(([period, range]) =>
          `${period} ${range.first} 至 ${range.last} 共 ${range.count} 根`).join(' / ');
        notify(`已重建 ${res.symbol.code} 本地K线（日K ${res.dailyQfqCount} 根${mSum ? '，' + mSum : ''}）`);
      } catch (err) {
        if (err.status === 401) return;
        notify(err.message, true);
        if (err.code === 'market_verification_required') await promptMarketVerification();
      } finally {
        state.backtestRunning = false;
        if (state.view === 'backtest') {
          await refresh(true);
          render();
        }
      }
    };
  }
  btForm.onsubmit = async e => {
    e.preventDefault();
    if (state.backtestRunning) return;
    const params = readBacktestParams(btForm);
    state.backtestParams = params;
    state.backtestRunning = true;
    render();
    try {
      const res = await api('/api/backtest/run', backtestRequest(params));
      state.backtestResult = res;
      state.selectedBacktestStrategy = res.bestStrategyId;
      notify((res.historyCoverage?.canCompare ?? res.historyCoverage?.canRank) === false ? res.diagnosis
        : `回测完成：${res.name}（${res.timeframeLabel || '日K'} · ${res.period.tradingDays} 个交易日）`);
    } catch (err) {
      if (err.status === 401) return;
      notify(err.message, true);
      if (err.code === 'market_verification_required') await promptMarketVerification();
    } finally {
      state.backtestRunning = false;
      render();
    }
  };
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

function renderEquitySvg(curve = []) {
  if (curve.length < 2) return '<div class="empty">净值数据点不足</div>';
  const w = 860, h = 230, padL = 74, padR = 16, padT = 16, padB = 28;
  const values = curve.flatMap(p => [p.equity, p.benchmark]);
  const minV = Math.min(...values);
  const maxV = Math.max(...values);
  const span = Math.max(1, maxV - minV);
  const xAt = i => +(padL + (i / (curve.length - 1)) * (w - padL - padR)).toFixed(1);
  const yAt = v => +(padT + (1 - (v - minV) / span) * (h - padT - padB)).toFixed(1);

  const stratPts = curve.map((p, i) => `${xAt(i)},${yAt(p.equity)}`).join(' ');
  const benchPts = curve.map((p, i) => `${xAt(i)},${yAt(p.benchmark)}`).join(' ');
  const midV = (minV + maxV) / 2;

  return `
    <svg class="equity-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="策略与基准净值曲线">
      <line class="svg-grid" x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" />
      <line class="svg-grid" x1="${padL}" y1="${yAt(midV)}" x2="${w - padR}" y2="${yAt(midV)}" />
      <line class="svg-grid" x1="${padL}" y1="${h - padB}" x2="${w - padR}" y2="${h - padB}" />
      <text class="svg-label" x="4" y="${padT + 4}">${esc(fmtAxisMoney(maxV))}</text>
      <text class="svg-label" x="4" y="${yAt(midV) + 4}">${esc(fmtAxisMoney(midV))}</text>
      <text class="svg-label" x="4" y="${h - padB + 4}">${esc(fmtAxisMoney(minV))}</text>
      <text class="svg-label" x="${padL}" y="${h - 6}">${esc(curve[0].date)}</text>
      <text class="svg-label" x="${w - padR - 68}" y="${h - 6}">${esc(curve[curve.length - 1].date)}</text>
      <polyline class="svg-bench" points="${benchPts}" />
      <polyline class="svg-strat" points="${stratPts}" />
    </svg>`;
}
