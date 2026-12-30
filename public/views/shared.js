import { esc, fmtMoney, fmtPct, fmtPrice, fmtTime, pctClass } from '../format.js';

export const bollRiskHint = '布林顶底 2.0 开仓不设大盘弱势过滤，保留布林离场及成本下方 6.5% 固定止损（成交价可能偏离止损线），弱势下跌趋势慎用。';

/** 旧后端已有样本外收益，只有新增字段或能力位能启用拆分展示。 */
export function hasOosBreakdown(state, rows) {
  return Boolean(state.data?.capabilities?.backtestOosBreakdown) ||
    rows.some(s => s.oosMaxDrawdownPct !== undefined || s.oosStatus !== undefined);
}

export function oosBadge(s, bestId) {
  if (s.comparisonUnavailableReason) return s.strategyId === bestId
    ? '<span class="badge warn oos-badge">样本外资料不足</span>' : '';
  const badge = { inactive: ['', '空仓'], weak: ['warn', '转弱'], open_only: ['', '持仓未平'], consistent: ['ok', '延续'] }[s.oosStatus];
  return Array.isArray(badge) ? `<span class="badge ${badge[0]} oos-badge">样本外${badge[1]}</span>` : '';
}

/** 样本外收益按切分日净值，卖出胜率含跨界仓位的整笔损益。 */
export function oosDetails(s) {
  if (s.comparisonUnavailableReason) return '';
  const parts = [];
  if (Number.isFinite(s.oosMaxDrawdownPct)) parts.push(`回撤 -${s.oosMaxDrawdownPct}%`);
  if (s.oosTradeCount > 0) {
    parts.push(`后段卖出 ${s.oosTradeCount} 笔` + (s.oosCrossBoundaryTradeCount ? `（含跨界 ${s.oosCrossBoundaryTradeCount}）` : ''));
    if (Number.isFinite(s.oosWinRatePct)) parts.push(`后段卖出整笔胜率 ${s.oosWinRatePct}%`);
  } else if (s.oosTradeCount === 0 && Number.isInteger(s.oosHoldingDays)) {
    parts.push(s.oosHoldingDays ? '持仓未平' : '空仓');
  }
  return parts.length ? `<div class="hint oos-detail">${esc(parts.join(' · '))}</div>` : '';
}

/** 自选、看板和持仓弹窗只显示服务端已核验的吊灯保护价。 */
export function renderChandelierRisk(item, signal, { offline = false } = {}) {
  if (item?.positionStatus !== 'holding' || item.preferredStrategy !== 'atr_vol_trend') return '';
  const protection = item.chandelierProtection;
  if (offline || !protection || protection.status === 'unavailable') {
    const reason = offline ? OFFLINE_QUOTE_REASON : protection?.reason || '等待行情核验';
    return '<div class="hint down"><strong>吊灯保护已暂停</strong> · ' + esc(reason) + '</div>';
  }
  if (protection.status === 'pending_init') return '<div class="hint">吊灯保护待初始化 · 等待已核验定稿日 K</div>';
  const stop = signal?.levels?.chandelierStop;
  const price = protection.stopEffectivePrice;
  const label = { init: '初始止损', breakeven: '成本保护', chandelier: '吊灯止盈' }[protection.stopStage] ?? '吊灯保护';
  const estimated = stop?.estimatedNote || (item.holdingShares > 0 ? '按默认费率估算' : '未填股数，暂未计入最低佣金');
  return '<div class="hint"><strong>' + label + ' ' + fmtPrice(price) + '</strong> · ' + esc(estimated) +
    (stop?.gapDetectedAt ? ' · ' + esc(stop.gapReason || '日 K 缺行') + '，暂不推进' : '') + '</div>';
}

export const OFFLINE_QUOTE_REASON = '本机服务离线，实时行情已暂停';

/** 持仓策略迁移由用户确认，或在回测后绑定新策略。 */
export function renderStrategyMigrationNotice(item, strategyLabel, offline) {
  if (item.positionStatus !== 'holding' || !item.legacyStrategyMigrated) return '';
  const label = strategyLabel(item.legacyStrategyMigrated);
  return `<div class="pos-banner sell mt-4">
    <strong>原策略 ${esc(label)} 已下线</strong>
    <div>当前跟随全局策略。可确认使用当前策略，或回测后改绑 ATR 吊灯等策略。</div>
    <div class="actions mt-4">
      <button type="button" class="small" data-ack-migration="${esc(item.id)}" ${offline ? 'disabled' : ''}>确认使用当前策略</button>
      <button type="button" class="small" data-review-migration="${esc(item.id)}">去回测改绑</button>
    </div>
  </div>`;
}

/** 看板和自选的迁移确认都提交当前账本版本。 */
export function bindStrategyMigrationActions(workspace, watchlist, { openBacktest, runAction }) {
  workspace.querySelectorAll('[data-ack-migration]').forEach(button => {
    button.onclick = () => {
      const item = watchlist.find(watch => watch.id === button.dataset.ackMigration);
      if (!item) return;
      return runAction('acknowledgeStrategyMigration', { id: item.id, decisionRevision: item.decisionRevision },
        '已确认使用当前策略', { button, busyText: '确认中…' });
    };
  });
  workspace.querySelectorAll('[data-review-migration]').forEach(button => {
    button.onclick = () => openBacktest(watchlist.find(watch => watch.id === button.dataset.reviewMigration), { autoRun: false });
  });
}

/** 吊灯退出独立于大盘评分，仍服从离线和该标的自己的暂停状态。 */
export function watchSignalPauseReason(item, signal, { scanner, offline, marketPause = scanner.marketDataError || scanner.marketDecisionError }) {
  if (!item.enabled) return '标的已停用';
  if (offline) return OFFLINE_QUOTE_REASON;
  if (item.valuationBasisPending) return item.valuationPauseReason || '除权后待确认实际持仓股数与成本';
  const independentExit = signal?.levels?.decisionBasis === 'chandelier_exit' &&
    (signal.action === 'sell' || signal.action === 'strong_sell');
  return scanner.targetDataErrors?.[item.secid] || signal?.levels?.dataPausedReason ||
    (independentExit ? '' : marketPause);
}

/** 导航角标、账本筛选和驾驶舱共用异常依据，离线和停用单独展示。 */
function watchNotices(item, paused, offline) {
  if (!item.enabled || offline) return [];
  const notices = paused ? [paused] : [];
  if (item.positionStatus === 'holding') {
    if (!item.valuationBasisPending && (item.stopStage === 'needs_review' || item.peakNeedsReview)) {
      notices.push('持仓保护线待复核');
    }
    if (item.legacyStrategyMigrated) notices.push('原策略已下线，请确认当前策略');
  }
  return notices;
}

export function hasWatchIssue(item, signal, { scanner = {}, offline, marketPause } = {}) {
  if (!item?.enabled || offline) return false;
  return watchNotices(item, watchSignalPauseReason(item, signal, { scanner, offline, marketPause }), offline).length > 0;
}

/** 只根据最终动作分派待办。回接提示可解释买点，不能在观望或冷却时自行创造买点。 */
function buyContext(item, sig) {
  if (item.positionStatus !== 'sold_watch') return '观察买点';
  const type = sig.levels.reentryHint?.type;
  if (type === 'dip_reentry') return '折价接回';
  if (type === 'breakout_reentry') return '右侧突破接回';
  return sig.reasons?.some(reason => reason.includes('【绑定策略买点')) ? '绑定策略买点' : '待接回买点';
}

/** 一只标的只分配一次优先级。待办与折叠快照共用同一份时效、估值和仓位判断。 */
export function buildDashboardTodos(watchlist, latestSignals, { scanner = {}, offline = false,
  marketPause = scanner.marketDataError || scanner.marketDecisionError, midLong = false } = {}) {
  const options = { scanner, offline, marketPause, midLong };
  const counts = { P1: 0, P2: 0, P3: 0, P4: 0 };
  const rows = [];
  const seen = new Set();
  for (const item of watchlist) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const raw = latestSignals[item.secid];
    const paused = watchSignalPauseReason(item, raw, options);
    const sig = paused ? null : currentWatchSignal(item, raw);
    const holding = item.positionStatus === 'holding';
    const notices = watchNotices(item, paused, offline);
    const issue = notices.length > 0;
    let priority = '', label = '';
    if (holding && ['sell', 'strong_sell'].includes(sig?.action)) {
      priority = 'P1';
      label = sig.levels.decisionBasis === 'chandelier_exit' ? '吊灯退出' : '持仓卖点';
    } else if (holding && issue) {
      priority = 'P2';
      label = '持仓待处理';
    } else if (['flat', 'sold_watch'].includes(item.positionStatus) && ['buy', 'strong_buy'].includes(sig?.action)) {
      priority = 'P3';
      label = buyContext(item, sig);
    } else if (!holding && issue) {
      priority = 'P4';
      label = '行情待处理';
    }
    if (priority) counts[priority]++;
    const quote = referenceQuoteForDisplay(item, raw, options);
    const quickAction = resolvePauseQuickAction(item, paused, options);
    rows.push({ item, sig, paused, quote, quickAction, priority, label, secondaryNotices: notices });
  }
  const todos = rows.filter(row => row.priority).sort((a, b) => a.priority.localeCompare(b.priority));
  const enabled = rows.filter(row => row.item.enabled);
  const status = offline ? '本机服务离线'
    : !enabled.length ? '尚未完成扫描或暂无启用标的'
    : marketPause || scanner.lastError || enabled.some(row => row.secondaryNotices.length) ? '部分行情暂停或异常'
    : enabled.some(row => !row.sig) ? '尚未完成扫描或暂无启用标的'
    : todos.length ? '' : '已核验，暂无待办';
  const intradayT0 = rows.filter(row => row.sig?.intradayT0?.available && ['t_buy','t_sell'].includes(row.sig.intradayT0.action));
  return { rows, todos, counts, total: todos.length, status, intradayT0 };
}

/** 15:00 调整布局；是否允许复盘和日线定稿仍由服务端分别核验。 */
export function showReviewFirst(session, dailyReview) {
  const tradingDay = !['weekend', 'holiday'].includes(session.phase);
  return (tradingDay && session.time.minutesOfDay >= 900) ||
    (!session.isTrading && dailyReview?.latest?.reviewDate === session.time.dateStr && dailyReview?.latest?.meta?.status === 'done');
}

/** 摘要只选一句可读依据，原始指标与策略解释保留在展开区。 */
export function decisionReason(sig) {
  if (!sig) return '';
  const reasons = [sig.levels?.positionAdvice, ...(sig.reasons ?? []), ...(sig.risks ?? [])];
  const plain = reasons.filter(Boolean).map(reason => reason.split(/[。；\n]/)[0])
    .find(r => r && !/HMM|RSRS|卡尔曼|DTW|协整/i.test(r));
  return plain?.replace(/【绑定策略(买点|卖点)\([^)]+\)】/, '绑定策略$1 · ') ||
    (sig.action === 'hold' ? '等待更明确的方向' : '查看策略详情了解触发依据');
}

/** 持仓的专属策略优先于通用移动止盈，未核验的保护价不参与展示。 */
export function renderHoldingDefense(item, sig, options) {
  if (item.positionStatus !== 'holding') return '';
  const primary = sig?.levels?.effectiveDefense;
  if (primary && !options?.offline && !item.valuationBasisPending) {
    const describe = rule => {
      const status = { triggered: '已触发退出', intraday_breached: '盘中已触及，待收盘确认', locked: '锁仓暂不可卖',
        active: rule.requiresCloseConfirm ? '收盘确认' : '', paused: '已暂停', pending: '等待初始化' }[rule.status];
      const distance = rule.distancePct;
      const gap = !rule.active || distance == null ? '' : distance < 0 ? `已低于 ${-distance}%` : distance === 0 ? '已到线' : `距离 ${distance}%`;
      const tone = rule.status === 'triggered' || rule.status === 'intraday_breached' || (rule.active && distance != null && distance <= 0)
        ? 'defense-hit'
        : rule.active && distance != null && distance <= 3 ? 'defense-near'
        : rule.status === 'paused' || rule.status === 'locked' ? 'defense-paused' : '';
      return `<div class="hint defense-line ${tone}">${esc(rule.label)} ${fmtPrice(rule.price)} · ${esc([status, gap, rule.pauseReason].filter(Boolean).join(' · '))}</div>`;
    };
    const secondary = primary.close ?? primary.immediate;
    return describe(primary) + (secondary ? describe(secondary) : '');
  }
  if (item.preferredStrategy === 'atr_vol_trend') return renderChandelierRisk(item, sig, options);
  if (item.valuationBasisPending) return '<span class="hint">成本待确认</span>';
  if (item.preferredStrategy === 'boll_top_bottom_v2') {
    return `<div class="hint">固定止损 6.5% · ${item.costPrice > 0 ? fmtPrice(item.costPrice * 0.935) : '成本待确认'}</div>`;
  }
  if (item.peakNeedsReview) return '<div class="hint">历史峰值待复核</div>';
  const stop = sig?.levels?.trailingStopPrice;
  return stop > 0 ? `<strong class="down">移动止盈线 ${fmtPrice(stop)}</strong>`
    : '<div class="hint">浮盈满 +8% 启动追踪止盈</div>';
}

/** 面向普通投资者的专业术语通俗说明词典（鼠标悬停或键盘聚焦 ⓘ 时显示）。 */
export const GLOSSARY = {
  marketScore: '大盘多维评分（0~100）：把主要指数趋势、全市场涨跌家数、两市成交额与行业主力流向合并打分。分数越高代表大环境越健康，低于 40 分通常建议控仓或防守。',
  breadth: '全市场涨跌广度：上涨股票数占全部可交易股票的比例。即使上证指数红盘，若广度偏低说明只是少数权重股护盘，多数个股赚钱效应弱。',
  hmm: 'HMM 市场状态（隐马尔可夫状态机）：用概率模型自动识别当前处于「单边上涨」「横盘震荡」还是「弱势下跌」三种环境，并据此切换合适的买卖策略权重。',
  rsrs: 'RSRS 阻力支撑强度：对比一段时间内最高价与最低价的斜率，用来衡量买方托底和卖方抛压哪边更强。右偏标准分 > 0.7 偏强（突破买），< -0.65 偏弱（离场）。',
  rBreaker: 'R-Breaker 日内六价位：按昨日高低收算出的 6 条日内关键价位线（突破/观察/反转），用于在盘中判断追涨突破点或冲高回落的做T卖点。',
  dualThrust: 'Dual Thrust 波动通道：根据前 5 个交易日振幅算出的上下轨区间。向上突破上轨代表动能走强，跌破下轨代表趋势转弱，本软件已加入均线过滤以减少假突破。',
  overnight: '隔夜 vs 日内拆分：把涨跌幅拆成「开盘跳空（隔夜）」和「盘中走势（日内）」。低开高走通常是承接强（弱转强），高开低走则警惕冲高回落风险。',
  kalman: '卡尔曼滤波趋势：给带噪音的股价曲线做「平滑去噪」，算出更干净的每日趋势速度（%/日）。速度为正且加速说明趋势向上，转负说明上行动能衰减。',
  dtw: 'DTW 历史相似形态：在历史 K 线里自动翻找与最近一段走势最像的几个片段，统计历史上相似走势出现后 1日/3日/5日 的上涨概率和平均收益。',
  pairs: '协整配对价差（vs 上证）：比较该标的与上证指数的相对强弱偏离度。Z 值过低说明相对大盘超跌有补涨可能，过高说明短期涨太急有回调压力。',
  radar: '行业 ETF 轮动雷达：同时扫描 18 只主流宽基与行业赛道 ETF，结合趋势状态、RSRS 与动量打分，帮你快速找到当前资金最强的领涨主线。',
  midLongRadar: '行业 ETF 日/周/月三周期共振与位置尺：基于已核验前复权日 K 聚合自然周与自然月均线（日 MA20/60、周 MA10/20、月 MA5/10），结合近 2 年（不足时降级近 1 年）高低区间位置与 MA20 乖离率做白盒分类；盘中末柱含当日行情，周/月末柱含当周/当月最新行情。',
  pricePercentile: '区间高低位置（%）：当前价在观察窗口（近 2 年或近 1 年）最低价到最高价之间的相对高度，0% 为区间低点、100% 为区间高点，不是统计学历史分位排名。',
  singleSourceVal: '现期单源估值参考：PE(动) 与 PB 直接来自当前快照源（东方财富或腾讯），不同来源盈利期间口径可能存在细微差异，非历史估值分位，也不参与双源价格核验。',
  trailingStop: '移动追踪止盈：持仓浮盈达到 +8% 后自动激活，系统会记住你建仓后的真实最高价；若从最高价回撤超过动态阈值（约 7.5%），就提示落袋保护利润。',
  reentry: '卖后双路径回接雷达：你点击「标记卖出」后，系统会盯着两条接回机会——① 跌回比卖价更低且企稳时「折价低吸」；② 卖飞后若放量再走强则「右侧纠错接回」。',
  fiveDim: '五维综合评分：从趋势均线、动量强弱、量价资金、短线数学因子、风控位置五个维度按权重加权打分（0~100）。',
  tPlus1: '严格 T+1 与真实费用：模拟 A 股当天买入次日才能卖出（当日信号次日开盘成交），并扣减真实佣金、滑点及股票卖出印花税（ETF 免印花税）。',
  alpha: '超额收益（Alpha）：策略总收益率减去买入持有基准的收益率。基准持有原始份额和送转份额，收到的派息留作现金。正值代表策略跑赢基准。',
  oos: '近 30% 样本外（防过拟合）：把历史交易日切成前 70%（样本内，用于挑选最优算法）和后 30%（样本外，完全不参与选优），用来检验算法在「未知新行情」里是不是真的有效。',
  maxDrawdown: '最大回撤：资金曲线从历史最高点跌到最低谷的最大跌幅百分比。数值越小说明拿在手里越稳、心理压力越小。',
  sharpe: '夏普比率：每承担 1 份波动风险换来的超额收益。一般 > 1 算不错、> 1.5 很优秀，为负说明收益跑输无风险利率或亏损。',
  winRate: '胜率：所有已平仓交易中赚钱的笔数占比。注意：趋势策略胜率常在 40%~55%，靠「赚大亏小（高盈亏比）」赚钱，不能只看胜率。',
  plRatio: '盈亏比：平均每笔赚钱交易的收益率 ÷ 平均每笔亏钱交易的亏损幅度。比如 2.0 表示平均赢一次顶两次小亏，配合 45% 胜率也能长期稳定盈利。',
  inSampleBest: '样本内最优：系统严格只用前 70% 历史数据（结合夏普、超额收益与回撤）选出的冠军算法，绝不偷看后 30% 行情，避免「事后诸葛亮」过拟合。',
  scorecard: 'Signal Scorecard 事后验准：把过去发出过的买卖信号自动对照之后真实走出的 1/3/5 个交易日收盘价，统计买入后是否真涨、卖出后是否真避开了下跌。',
  avgEdge: '平均正向有效幅度：买入信号取后续实际涨跌幅，卖出信号取反向幅度（跌越多代表避坑越成功），汇总衡量历史信号平均每条带来的正向价值。',
  // 日线回测策略通俗说明（用于对比矩阵表头与悬停提示）
  'strat:vp_mean_reversion': '量价确认均值回归：大盘未放量破位时，专等个股超跌后出现「缩量地量企稳」「放量长下影探底」或「资金 OBV 底背离」才低吸，并配 7 天时间止损防接飞刀。',
  'strat:asymmetric_reentry': '宽卖严买 + 卖后回接 V3：针对 A 股高波动设计——买点严格筛选，涨多了果断先卖一半落袋防坐过山车；卖出后自动盯着低位折价接回或突破纠错买回。',
  'strat:atr_vol_trend': 'ATR 波动率定仓 + 吊灯止盈：按标的板块自动匹配风格基准大盘闸门（叠加沪指暴跌兜底），用 20 日实现波动率动态控制仓位，入场后以精准含费成本保护线与单调吊灯追踪止盈护航。',
  'strat:boll_top_bottom_v2': '布林顶底 2.0（通达信口径）：20日样本标准差布林 %B 上穿下轨(0)配 MACD 走强（BUY1）或突破中轨(0.5)配 OBV 站上30日均线与 MACD 走强（BUY2）入场；回落跌破上轨（SELL1）或中轨（SELL2）离场，支持盘中实时触发。' + bollRiskHint,
  minCommission: '最低佣金（元）：券商单笔成交佣金下限，A股出厂默认 5 元；若您的账户开通了「免五」可设为 0 元。小资金交易时，最低佣金会显著抬高保本线。',
  volTargeting: '波动率目标定仓（Volatility Targeting）：近 20 日年化波动率越高、单笔建仓比例越低，反过来低波标的仓位更高，防止高波动品种单次大幅回撤。',
  breakevenStop: '成本保护线：按当前实际持仓股数、含买费总成本及双边佣金/最低佣金/印花税反推的保本卖出价（向上取整到分），浮盈脱离成本区后自动激活。',
  chandelierExit: '吊灯移动止盈（Chandelier Exit）：浮盈充分展开后，以建仓后真实最高价减去 2.2 倍当前 ATR 作为追踪保护线，且在同一核验历史内只上移不下移。',
  styleBenchmark: '风格分基准大盘闸门（专供ATR 波动吊灯）：沪深主板看沪深300、创业板看创业板指、科创板看科创50（不可用时自动回退中证1000）、中小盘看中证1000，并保留沪指放量暴跌熔断兜底。',
  etfRotation: '18 只 ETF 极简轮动（Top 1 · 5 日调仓）：每 5 个交易日从 18 只主线 ETF 中按 20 日平滑动量（斜率×R²）选出最强 1 只持有；上证大盘转空或全池走势不达标时清仓转现金，数据缺失时暂停选优不误平已有持仓。',
};

/** 中长周期 ETF 雷达与首页观察卡共用的稳定排序（过时或缺少多周期字段的行固定沉底）。 */
export function compareMidLongRadarItems(a, b) {
  const freshA = Boolean(a?.midLongStage) && !a?.midLongStale;
  const freshB = Boolean(b?.midLongStage) && !b?.midLongStale;
  const rankA = freshA && Number.isFinite(a.midLongRank) ? a.midLongRank : 8;
  const rankB = freshB && Number.isFinite(b.midLongRank) ? b.midLongRank : 8;
  if (rankA !== rankB) return rankA - rankB;
  const pctA = freshA && Number.isFinite(a.pricePercentile) ? a.pricePercentile : 999;
  const pctB = freshB && Number.isFinite(b.pricePercentile) ? b.pricePercentile : 999;
  if (pctA !== pctB) return pctA - pctB;
  const biasA = freshA && Number.isFinite(a.bias20Pct) ? Math.abs(a.bias20Pct) : 999;
  const biasB = freshB && Number.isFinite(b.bias20Pct) ? Math.abs(b.bias20Pct) : 999;
  if (biasA !== biasB) return biasA - biasB;
  return String(a?.code ?? '').localeCompare(String(b?.code ?? ''));
}

/** 渲染单周期白盒趋势徽标（多/震/弱/待补）。 */
export function renderTrendPill(prefix, trend) {
  const meta = {
    bull: { text: '多', cls: 'buy' },
    neutral: { text: '震', cls: 'warn' },
    bear: { text: '弱', cls: 'sell' },
    unknown: { text: '—', cls: '' }
  }[trend] || { text: '—', cls: '' };
  return `<span class="badge trend-pill ${meta.cls}">${esc(prefix)}:${meta.text}</span>`;
}

/** 渲染阶段标签的语义徽标类名。 */
export function midLongStageBadgeClass(stage) {
  return {
    resonance_reasonable: 'ok',
    pullback_watch: 'buy',
    resonance_extended: 'warn',
    mid_consolidation: 'busy',
    overextended: 'warn',
    pullback_deep: 'warn',
    downtrend: 'sell',
    neutral_watch: '',
    insufficient_history: ''
  }[stage] || '';
}

/** 日 K 策略在矩阵中的简称（按后端 BACKTEST_STRATEGIES 顺序）。 */
export const STRATEGY_SHORT_NAMES = {
  vp_mean_reversion: '量价均值回归',
  asymmetric_reentry: '宽卖严买 V3',
  atr_vol_trend: 'ATR 波动吊灯',
  boll_top_bottom_v2: '布林顶底 2.0'
};

/** 渲染可悬停/聚焦的 ⓘ 术语说明小图标（零内联 style，严格符合 CSP）。 */
export function infoTip(keyOrText, customLabel = '') {
  const tip = Object.hasOwn(GLOSSARY, keyOrText) ? GLOSSARY[keyOrText]
    : keyOrText?.startsWith('strat:') ? '' : keyOrText;
  if (!tip) return '';
  const label = customLabel ? `${customLabel}说明：${tip}` : tip;
  return `<span class="info-tip" tabindex="0" role="note" data-tip="${esc(tip)}" aria-label="${esc(label)}">i</span>`;
}

/** 未收录的新策略用自身描述提供说明。 */
export function strategyTip(id, name, description = '') {
  return infoTip(GLOSSARY[`strat:${id}`] || description, name);
}

/** 首次建仓入口只显示给从未建仓的空仓股票。 */
export function canOpenInitialPosition(item) {
  return item.kind === 'stock' && item.positionStatus === 'flat' && !item.hasOpenedPosition;
}

/** 实时视图只使用有核验时间且与当前账本版本一致的快照。 */
export function currentWatchSignal(item, signal) {
  const levels = signal?.levels;
  return item?.enabled && levels?.watchId === item.id && levels.decisionRevision === item.decisionRevision &&
    signal.quoteCurrent !== false && levels.quoteObservedAt > 0 && !levels.quoteUnverified && !levels.quoteTradePending &&
    !levels.positionQuotePending && !levels.dataPausedReason ? signal : null;
}

export function renderDimBars(dimensions = []) {
  return dimensions.map(d => `
    <div class="dim-row">
      <span>${esc(d.label)} <small class="muted">${d.weight}%</small></span>
      <div class="bar-track"><div class="bar-fill ${d.score >= 65 ? 'high' : d.score <= 35 ? 'low' : ''}" data-width="${d.score}"></div></div>
      <strong class="num">${d.score}</strong>
    </div>`).join('');
}

export function renderPositionBadge(item) {
  if (item.positionStatus === 'holding') {
    return `<span class="badge buy">持仓中</span>${item.trimmedOnce ? ' <span class="badge warn">已减半</span>' : ''}`;
  }
  if (item.positionStatus === 'sold_watch') return '<span class="badge warn">已卖待接回</span>';
  return '<span class="badge">空仓观察</span>';
}

/**
 * Q5 安全底线：决策暂停时仅展示当日已观测到的参考价，跨日/离线一律返回 null，且严禁用于交易弹窗预填。
 */
export function referenceQuoteForDisplay(item, signal, { scanner, offline, marketPause } = {}) {
  if (!item?.enabled || offline || !signal || !(signal.price > 0)) return null;
  const paused = watchSignalPauseReason(item, signal, { scanner: scanner || {}, offline, marketPause });
  const live = paused ? null : currentWatchSignal(item, signal);
  const observedPrevClose = signal.levels?.quotePrevClose;
  const prevClose = signal.referenceQuoteCurrent && Number.isFinite(observedPrevClose) && observedPrevClose > 0
    ? observedPrevClose : null;
  if (live) {
    return {
      price: live.price,
      pctChange: live.pctChange ?? null,
      prevClose,
      unverified: false
    };
  }
  const levels = signal.levels || {};
  if (levels.watchId !== item.id || levels.decisionRevision !== item.decisionRevision || !signal.referenceQuoteCurrent) return null;
  return {
    price: signal.price,
    pctChange: signal.pctChange ?? null,
    prevClose,
    unverified: true
  };
}

/** 汇总账户持仓总市值、今日盈亏、累计浮盈亏与单票集中度。 */
export function summarizePortfolio(watchlist = [], resolveQuote = () => null) {
  let holdingCount = 0;
  let valuedCount = 0;
  let totalMarketValue = 0;
  let totalCost = 0;
  let todayPnlYuan = 0;
  let dailyPnlCount = 0;
  let hasMissingCost = false;
  let hasUnverifiedPrice = false;
  let pendingBasisCount = 0;
  const values = [];

  for (const item of watchlist) {
    if (item.positionStatus !== 'holding' || item.holdingShares === 0) continue;
    holdingCount++;
    const shares = Number(item.holdingShares) || 0;
    const q = resolveQuote(item);
    if (item.valuationBasisPending) pendingBasisCount++;
    const mv = !item.valuationBasisPending && q?.price > 0 && shares > 0 ? q.price * shares : null;
    if (mv != null) {
      if (q.unverified) hasUnverifiedPrice = true;
      valuedCount++;
      totalMarketValue += mv;
      values.push({ item, mv });
    }
    if (!item.valuationBasisPending && item.costPrice > 0 && shares > 0) {
      totalCost += item.costPrice * shares;
    } else {
      hasMissingCost = true;
    }
    if (mv != null && q.prevClose > 0) {
      todayPnlYuan += (q.price - q.prevClose) * shares;
      dailyPnlCount++;
    }
  }

  const weightsById = new Map();
  const completeValuation = holdingCount > 0 && valuedCount === holdingCount;
  let maxWeightPct = null;
  let maxWeightName = '';
  for (const { item, mv } of values) {
    const w = completeValuation ? +((mv / totalMarketValue) * 100).toFixed(1) : null;
    weightsById.set(item.id, { marketValue: Math.round(mv), weightPct: w });
    if (w != null && (maxWeightPct == null || w > maxWeightPct)) {
      maxWeightPct = w;
      maxWeightName = item.name;
    }
  }

  const canPnl = !hasMissingCost && totalCost > 0 && completeValuation;
  const totalPnlYuan = canPnl ? Math.round(totalMarketValue - totalCost) : null;
  const totalPnlPct = canPnl ? +(((totalMarketValue - totalCost) / totalCost) * 100).toFixed(2) : null;

  return {
    holdingCount,
    valuedCount,
    totalMarketValue: Math.round(totalMarketValue),
    totalCost: !hasMissingCost && totalCost > 0 ? Math.round(totalCost) : null,
    totalPnlYuan,
    totalPnlPct,
    todayPnlYuan: holdingCount > 0 && dailyPnlCount === holdingCount ? Math.round(todayPnlYuan) : null,
    hasMissingCost,
    hasUnverifiedPrice,
    pendingBasisCount,
    maxWeightPct,
    maxWeightName,
    weightsById
  };
}

/** 根据真实暂停/异常根因映射精准快捷处理动作（不放无效万能按钮）。 */
export function resolvePauseQuickAction(item, pausedReason = '', { scanner, offline, midLong = false } = {}) {
  if (!item?.enabled || offline || pausedReason === OFFLINE_QUOTE_REASON) return null;
  const reason = String(pausedReason || '');
  if (item.positionStatus === 'holding' && (item.stopStage === 'needs_review' || item.peakNeedsReview || item.valuationBasisPending)) {
    return { type: 'confirm_basis', label: '确认持仓基准' };
  }
  if (!reason) return null;
  if (scanner?.verificationRequired && /验证|风控页/.test(reason)) {
    return { type: 'verify', label: '打开行情验证' };
  }
  if (reason === scanner?.marketDataError || reason === scanner?.marketDecisionError ||
      /^(?:大盘|无法核验当日大盘)|请重新扫盘/.test(reason)) {
    return { type: 'scan_market', label: '重新扫盘' };
  }
  if (/两家独立行情源|双源核验|定稿日\s*K|报价已过期|请重新扫描|尚未采集|无法核验当日|成交证据冲突|日\s*K\s*缺行/.test(reason)) {
    return { type: 'rescan', label: '重新核验' };
  }
  if (/无法核验成交量|参考前收|断点|口径/.test(reason)) {
    return midLong ? { type: 'detail_chart', label: '查看行情详情' } : { type: 'inspect', label: '查看回测诊断' };
  }
  return null;
}

/** 看板和自选页共用同一套暂停处理入口。 */
export function runPauseQuickAction(type, item, button, { openPositionDialog, openBacktest, openDetail, promptMarketVerification, runAction }) {
  if (type === 'confirm_basis') return openPositionDialog(item, 'holding', null, { focusBasis: true });
  if (type === 'verify') return promptMarketVerification();
  if (type === 'scan_market') return runAction('scanNow', {}, '全量扫盘完成', { button, busyText: '扫盘中…' });
  if (type === 'rescan') return runAction('scanTarget', { id: item.id }, '单标重新核验完成', { button, busyText: '核验中…' });
  if (type === 'detail_chart') return openDetail?.(item, null, true);
  if (type === 'inspect') return openBacktest(item, { autoRun: false });
}

/** 零依赖、100% XSS 免疫的安全 Markdown 渲染器（零原始 HTML、零内联样式）。 */
export function renderSafeMarkdown(markdown = '') {
  const inline = text => esc(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');

  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const isTableStart = index => {
    const separator = lines[index + 1]?.trim() ?? '';
    return lines[index].trim().startsWith('|') && separator.includes('-') && /^\|[\s:|-]+\|?$/.test(separator);
  };
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) { i++; continue; }
    if (/^---+$/.test(trimmed)) {
      out.push('<hr>');
      i++;
      continue;
    }
    const h = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (h) {
      const level = Math.min(4, h[1].length + 2);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      i++;
      continue;
    }
    if (trimmed.startsWith('> ')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        quoteLines.push(inline(lines[i].trim().slice(2)));
        i++;
      }
      out.push(`<blockquote>${quoteLines.join('<br>')}</blockquote>`);
      continue;
    }
    if (isTableStart(i)) {
      const parseCells = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => inline(c.trim()));
      const headers = parseCells(trimmed);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        bodyRows.push(parseCells(lines[i]));
        i++;
      }
      out.push(`<div class="table-scroll"><table><thead><tr>${headers.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${bodyRows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inline(lines[i].trim().replace(/^[-*•]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${inline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    const para = [inline(trimmed)];
    i++;
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t || /^(#{1,3})\s+/.test(t) || t.startsWith('> ') || /^[-*•]\s+/.test(t) || /^\d+\.\s+/.test(t) || /^---+$/.test(t) || isTableStart(i)) break;
      para.push(inline(t));
      i++;
    }
    out.push(`<p>${para.join('<br>')}</p>`);
  }
  return out.join('');
}

/** 图表和安全垫标尺共用同一条生效防线。 */
export function activeStopPrice(item, sig) {
  if (item?.positionStatus !== 'holding' || item.valuationBasisPending || !(Number.isFinite(sig?.price) && sig.price > 0)) return null;
  const def = sig.levels?.effectiveDefense;
  const usableRule = rule => rule && rule.type !== 'reference_only' && rule.status !== 'paused' && rule.status !== 'pending' && Number.isFinite(rule.price) && rule.price > 0;
  const stopRule = usableRule(def) ? def : usableRule(def?.close) ? def.close : usableRule(def?.immediate) ? def.immediate : null;
  const chandelierStop = sig.levels?.chandelierStop;
  const chandelierOk = !def && item.chandelierProtection?.status === 'active' &&
    !['needs_review', 'paused_review', 'unavailable', 'pending_init'].includes(chandelierStop?.status);
  const fallbackStop = chandelierOk && Number.isFinite(chandelierStop?.stopEffectivePrice) && chandelierStop.stopEffectivePrice > 0
    ? chandelierStop.stopEffectivePrice : null;
  return stopRule ? stopRule.price : fallbackStop;
}

/** 纯 SVG 持仓价位安全垫标尺（零内联 style，严格满足 CSP）。 */
export function renderPriceSafetyRuler(item, sig) {
  if (item?.positionStatus !== 'holding' || item.valuationBasisPending || !(Number.isFinite(sig?.price) && sig.price > 0)) return '';
  const stop = activeStopPrice(item, sig);
  const cost = Number.isFinite(item.costPrice) && item.costPrice > 0 ? item.costPrice : null;
  const target = Number.isFinite(item.targetSellPrice) && item.targetSellPrice > 0 ? item.targetSellPrice
    : (Number.isFinite(sig.levels?.suggestedTakeProfit) && sig.levels.suggestedTakeProfit > 0 ? sig.levels.suggestedTakeProfit : null);
  const now = sig.price;
  const anchors = [
    stop && { key: 'stop', label: '防线', value: stop, cls: 'ruler-stop' },
    cost && { key: 'cost', label: '成本', value: cost, cls: 'ruler-cost' },
    { key: 'now', label: '现价', value: now, cls: 'ruler-now' },
    target && { key: 'target', label: '目标', value: target, cls: 'ruler-target' }
  ].filter(Boolean);
  if (anchors.length < 2) return '';
  const values = anchors.map(a => a.value);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = Math.max(maxVal - minVal, now * 0.04);
  const lo = minVal - span * 0.12;
  const hi = maxVal + span * 0.12;
  const toX = v => +(24 + ((v - lo) / (hi - lo)) * 372).toFixed(1);
  const nowX = toX(now);
  const stopX = stop ? toX(stop) : null;
  const cushionPct = stop ? +(((now - stop) / now) * 100).toFixed(2) : null;
  const cushionBadge = cushionPct == null ? ''
    : cushionPct < 0 ? `<span class="badge error">低于防线 ${Math.abs(cushionPct).toFixed(2)}%</span>`
    : cushionPct === 0 ? '<span class="badge error">已触及防线</span>'
    : cushionPct <= 3 ? `<span class="badge warn">安全垫 ${cushionPct.toFixed(2)}%</span>`
    : `<span class="badge ok">安全垫 +${cushionPct.toFixed(2)}%</span>`;
  const placed = anchors.map(a => ({ ...a, x: toX(a.value) })).sort((a, b) => a.x - b.x);
  let lastTopX = -100;
  let lastBotX = -100;
  const marks = placed.map(a => {
    const preferTop = a.key === 'now' || a.key === 'target';
    let top = preferTop;
    if (top && a.x - lastTopX < 54 && a.x - lastBotX >= 54) top = false;
    else if (!top && a.x - lastBotX < 54 && a.x - lastTopX >= 54) top = true;
    if (top) lastTopX = a.x; else lastBotX = a.x;
    const textY = top ? 14 : 49;
    const r = a.key === 'now' ? 5 : 3.5;
    return `<g class="${a.cls}">
      <line class="ruler-tick" x1="${a.x}" y1="${top ? 18 : 28}" x2="${a.x}" y2="${top ? 28 : 38}"></line>
      <circle class="ruler-dot" cx="${a.x}" cy="28" r="${r}"></circle>
      <text class="ruler-label" x="${a.x}" y="${textY}" text-anchor="middle">${esc(a.label)}</text>
    </g>`;
  }).join('');
  const cushionLine = stopX != null
    ? `<line class="${now > stop ? 'ruler-cushion-safe' : 'ruler-cushion-breach'}" x1="${Math.min(stopX, nowX)}" y1="28" x2="${Math.max(stopX, nowX)}" y2="28"></line>`
    : '';
  const summary = anchors.map(a => `${a.label} ${fmtPrice(a.value)}`).join(' · ');
  return `<div class="price-ruler">
    <div class="price-ruler-head"><span class="hint">${esc(summary)}</span>${cushionBadge}</div>
    <svg class="price-ruler-svg" viewBox="0 0 420 56" role="img" aria-label="持仓价位标尺：${esc(summary)}">
      <line class="ruler-rail" x1="24" y1="28" x2="396" y2="28"></line>
      ${cushionLine}
      ${marks}
    </svg>
  </div>`;
}

/** 服务端负责交易资格，页面只呈现已核验观察条件。 */
export function renderIntradayObservation(status) {
  if (!status) return '';
  if (status.status === 'off') return '';
  if (!status.available) return `<div class="hint">日内观察 · ${esc(status.filterReason || status.pauseReason)}</div>`;
  const r = status.levels;
  return `<div class="detail-band">${status.riskConflict ? `<p class="badge warn">${esc(status.conflictLabel)}</p>` : ''}<strong>${esc(status.label)}</strong> · 可卖 ${status.sellableShares ?? '—'} 股
    <p>${esc(status.reason)}</p>${status.alignedWithWave ? '<span class="hint">与主策略同向</span>' : ''}
    ${r ? `<div class="hint">上方观察位 ${fmtPrice(r.sellSetup)} · 回落确认位 ${fmtPrice(r.sellReversal)}<br>
      下方观察位 ${fmtPrice(r.buySetup)} · 反抽确认位 ${fmtPrice(r.buyReversal)}</div>` : ''}</div>`;
}

/** 按完整证券身份（market+code / secid / tencentCode）定位已有自选或持仓标的；裸 6 位仅在唯一匹配时返回。 */
export function matchExistingWatchItem(watchlist = [], rawCode = '') {
  const raw = String(rawCode || '').trim().toLowerCase();
  if (!raw || !watchlist?.length) return null;
  const secidMatch = /^([01])\.(\d{6})$/.exec(raw);
  if (secidMatch) {
    const targetSecid = `${secidMatch[1]}.${secidMatch[2]}`;
    return watchlist.find(w => String(w.secid || '').toLowerCase() === targetSecid) || null;
  }
  const prefixed = /^(sh|sz|bj)[.\s-]?(\d{6})$/.exec(raw) || /^(\d{6})\.(sh|sz|bj)$/.exec(raw);
  if (prefixed) {
    const market = /^(sh|sz|bj)$/.test(prefixed[1]) ? prefixed[1] : prefixed[2];
    const code = /^(sh|sz|bj)$/.test(prefixed[1]) ? prefixed[2] : prefixed[1];
    const tencent = `${market}${code}`;
    return watchlist.find(w =>
      String(w.tencentCode || `${w.market || ''}${w.code || ''}`).toLowerCase() === tencent
    ) || null;
  }
  if (/^\d{6}$/.test(raw)) {
    const matches = watchlist.filter(w => String(w.code || '') === raw);
    return matches.length === 1 ? matches[0] : null;
  }
  return null;
}

export function rBreakerStateLabel(code) {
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

export function dualThrustStateLabel(code) {
  const map = { break_up: '上破通道', break_down: '下破通道', inside: '通道内' };
  return map[code] || '--';
}

/** 短线 8 项数学因子纯渲染器：仅在有效实时信号下渲染 8 张卡片，离线/暂停/无信号时清晰说明原因。 */
export function renderShortTermFactors(sig, { pauseReason = '', offline = false, disabled = false } = {}) {
  if (offline) return `<p class="hint">${esc(OFFLINE_QUOTE_REASON)}，短线数学因子暂不可用。</p>`;
  if (disabled) return '<p class="hint">该标的已停用监控，短线数学因子暂不更新。</p>';
  if (pauseReason) return `<p class="hint">实时判断已暂停（${esc(pauseReason)}），暂不展示短线数学因子。</p>`;
  const st = sig?.shortTerm;
  if (!st || !st.regime) return '<p class="hint">尚未采集到该标的的有效短线因子，完成扫盘核验后在此展示。</p>';
  const alg = st.algorithms || {};
  const probs = st.regime.probabilities || {};
  return `
    <div class="regime-box ${esc(st.regime.state)}">
      短线自适应评分 <strong>${st.score}/100</strong> <span class="badge ${esc(st.action)}">${esc(st.actionLabel)}</span> ·
      HMM：<strong>${esc(st.regime.label)}</strong>（涨 ${((probs.trend_up ?? 0) * 100).toFixed(0)}% / 震 ${((probs.range ?? 0) * 100).toFixed(0)}% / 跌 ${((probs.downtrend ?? 0) * 100).toFixed(0)}%）
      ${st.regime.strategyAdvice ? `<div class="hint mt-4">${esc(st.regime.strategyAdvice)}</div>` : ''}
    </div>
    <div class="factor-grid mt-8">
      <div class="algo-card">
        <header><h4>RSRS 阻力支撑强度 ${infoTip('rsrs', 'RSRS 阻力支撑强度')}</h4><span class="badge ${alg.rsrs?.signal === 'bullish' ? 'buy' : alg.rsrs?.signal === 'bearish' ? 'sell' : 'hold'}">${alg.rsrs ? `右偏 ${alg.rsrs.rightSkewScore}` : '--'}</span></header>
        <div class="algo-metric">${alg.rsrs ? `β = ${alg.rsrs.beta} · R² = ${alg.rsrs.r2}` : '数据不足'}</div>
        <div class="algo-desc">${esc(alg.rsrs?.label || '需至少 23 根日K')}</div>
      </div>
      <div class="algo-card">
        <header><h4>R-Breaker 日内六价位 ${infoTip('rBreaker', 'R-Breaker 日内六价位')}</h4><span class="badge ${alg.rBreaker?.state?.includes('buy') ? 'buy' : alg.rBreaker?.state?.includes('sell') ? 'sell' : 'hold'}">${esc(rBreakerStateLabel(alg.rBreaker?.state))}</span></header>
        ${alg.rBreaker ? `
          <div class="rb-levels">
            <span>突破买: <strong>${alg.rBreaker.bBreak}</strong></span><span>观察卖: <strong>${alg.rBreaker.sSetup}</strong></span>
            <span>反转卖: <strong>${alg.rBreaker.sEnter}</strong></span><span>反转买: <strong>${alg.rBreaker.bEnter}</strong></span>
            <span>观察买: <strong>${alg.rBreaker.bSetup}</strong></span><span>突破卖: <strong>${alg.rBreaker.sBreak}</strong></span>
          </div>` : '<div class="algo-metric">--</div>'}
        <div class="algo-desc">${esc(alg.rBreaker?.label || '等待行情数据')}</div>
      </div>
      <div class="algo-card">
        <header><h4>Dual Thrust 通道 ${infoTip('dualThrust', 'Dual Thrust 通道')}</h4><span class="badge ${alg.dualThrust?.state === 'break_up' ? 'buy' : alg.dualThrust?.state === 'break_down' ? 'sell' : 'hold'}">${esc(dualThrustStateLabel(alg.dualThrust?.state))}</span></header>
        <div class="algo-metric">${alg.dualThrust ? `${alg.dualThrust.lower} ~ ${alg.dualThrust.upper}` : '--'}</div>
        <div class="algo-desc">${esc(alg.dualThrust?.label || '前5个已收盘交易日的动态上下轨')}</div>
      </div>
      <div class="algo-card">
        <header><h4>隔夜 vs 日内拆分 (T+1) ${infoTip('overnight', '隔夜 vs 日内拆分')}</h4><span class="badge ${alg.overnight?.signal === 'weak_to_strong' || alg.overnight?.signal === 'oversold_rebound' ? 'buy' : alg.overnight?.signal === 'gap_fade_risk' || alg.overnight?.signal === 'short_reversal_sell' ? 'sell' : 'hold'}">${alg.overnight ? `5日 ${fmtPct(alg.overnight.ret5d)}` : '--'}</span></header>
        <div class="algo-metric">${alg.overnight ? `隔夜 ${fmtPct(alg.overnight.rOvernight)} / 日内 ${fmtPct(alg.overnight.rIntraday)}` : '--'}</div>
        <div class="algo-desc">${esc(alg.overnight?.label || '分析跳空缺口与日内承接')}</div>
      </div>
      <div class="algo-card">
        <header><h4>卡尔曼滤波趋势 (Kalman) ${infoTip('kalman', '卡尔曼滤波趋势')}</h4><span class="badge ${alg.kalman?.direction === 'up' ? 'buy' : alg.kalman?.direction === 'down' ? 'sell' : 'hold'}">${alg.kalman ? `${alg.kalman.velocityPct >= 0 ? '+' : ''}${alg.kalman.velocityPct}%/日` : '--'}</span></header>
        <div class="algo-metric">${alg.kalman ? `滤波价 ${fmtPrice(alg.kalman.filteredPrice)}` : '--'}</div>
        <div class="algo-desc">${esc(alg.kalman?.label || '对数空间常速度去噪斜率')}</div>
      </div>
      <div class="algo-card">
        <header><h4>DTW 历史相似形态 ${infoTip('dtw', 'DTW 历史相似形态')}</h4><span class="badge ${alg.dtw?.signal === 'bullish' ? 'buy' : alg.dtw?.signal === 'bearish' ? 'sell' : 'hold'}">${alg.dtw ? `3日胜率 ${alg.dtw.next3d.winRate}%` : '--'}</span></header>
        <div class="algo-metric">${alg.dtw ? `1日 ${fmtPct(alg.dtw.next1d.avgReturn)} · 3日 ${fmtPct(alg.dtw.next3d.avgReturn)} · 5日 ${fmtPct(alg.dtw.next5d.avgReturn)}` : '样本不足'}</div>
        <div class="algo-desc">${esc(alg.dtw?.label || '搜索历史最相似 K 线走势统计胜率')}</div>
      </div>
      <div class="algo-card">
        <header><h4>协整配对价差 (vs上证) ${infoTip('pairs', '协整配对价差')}</h4><span class="badge ${alg.pairs?.signal === 'undervalued_rebound' ? 'buy' : alg.pairs?.signal === 'overextended_fade' ? 'sell' : 'hold'}">${alg.pairs ? `Z = ${alg.pairs.zScore}` : '--'}</span></header>
        <div class="algo-metric">${alg.pairs ? `β = ${alg.pairs.beta}${alg.pairs.halfLife ? ` · 半衰期 ${alg.pairs.halfLife}日` : ''}` : '--'}</div>
        <div class="algo-desc">${esc(alg.pairs?.label || '对数价差 OLS 回归与 AR(1) 回归速度')}</div>
      </div>
      <div class="algo-card">
        <header><h4>HMM 状态转移概率 ${infoTip('hmm', 'HMM 状态转移概率')}</h4><span class="badge busy">置信 ${st.regime.confidence}%</span></header>
        <div class="algo-metric">${esc(st.regime.label)}</div>
        <div class="algo-desc">拉升 ${((probs.trend_up ?? 0) * 100).toFixed(1)}% · 震荡 ${((probs.range ?? 0) * 100).toFixed(1)}% · 下跌 ${((probs.downtrend ?? 0) * 100).toFixed(1)}%</div>
      </div>
    </div>`;
}

const INTEL_ERROR_MAP = {
  invalid_input: '参数格式或范围无效，请检查后重试',
  ai_not_configured: '尚未配置 AI 接口，请先在「系统设置」填写地址、模型与 API Key',
  ai_busy: '当前已有其他 AI 研判任务运行中，请稍候重试',
  ai_context_changed: '市场资料、配置或生成批次已变化，旧结果已作废，请重新生成',
  hithink_config_changed: '同花顺配置已变更，旧结果已作废，请刷新重试',
  screener_result_expired: '当前选股结果已过期，请重新筛选后再发起 AI 点评',
  screener_not_verified: '仅支持对本次已双源核验区标的发起 AI 点评',
  news_cooldown: '刷新过于频繁，请在 30 秒冷却结束后重试',
  ai_cooldown: '强制重新生成受 30 秒冷却保护，请稍后再试',
  ai_invalid_output: '模型输出未通过结构与证据核验（已拦截防幻觉），请稍后重试',
  ai_unavailable: '模型服务暂不可用，请检查网络或接口配额',
  intel_unavailable: '本地研判派生库暂不可用（不影响主扫盘与持仓保护）',
  ai_timeout: '模型响应超时，请稍后重试'
};

export function formatIntelError(error) {
  if (!error) return '';
  if (error.code && INTEL_ERROR_MAP[error.code]) return INTEL_ERROR_MAP[error.code];
  return error.message || '操作失败，请稍后重试';
}

export function formatNewsMissingReason(reason) {
  const map = {
    not_synced: '尚未同步，点击右上角「刷新」按需获取',
    not_configured: '尚未配置同花顺 API Key，可在「系统设置」中开启',
    page_cap: '已达单次分页上限（8 页 160 条），较早快讯可能未完全覆盖',
    cursor_stalled: '分页游标停止推进，仅保留已获取部分',
    invalid_rows: '已过滤格式异常记录',
    timeout: '上游请求超时，已保留本地缓存',
    rate_limited: '触发接口限频，请稍后再试',
    sync_failed: '同步失败，已保留最近成功缓存'
  };
  return map[reason] || '';
}

export function formatAiNoMaterialReason(reason) {
  const map = {
    no_public_facts: '当前窗口暂无已核验的公开市场事实、行业趋势或快讯材料，暂不生成研判（不代表中性或无风险）。',
    no_notices: '近 30 日暂无已同步的该股公告，未访问财务接口或大模型（不代表无基本面风险）。',
    no_verified_stocks: '当前无可点评的已双源核验标的（单源参考票不参与点评）。'
  };
  return map[reason] || '当前缺少可核验材料，未调用大模型（不代表无风险）。';
}

export function formatFinancialStatus(status) {
  const map = {
    ok: '已附授权财务指标（原始口径）',
    unauthorized: '财务接口未授权（仅依据公告，不等于无基本面风险）',
    unavailable: '财务指标暂不可用（仅依据公告，不等于无基本面风险）',
    not_configured: '未配置同花顺 Key，未读取财务指标（仅依据公告）'
  };
  return map[status] || '未读取财务指标';
}

/** 纯 SVG 涨跌平三段广度条（零内联样式，严守 CSP）。 */
export function renderBreadthBarSvg(breadth) {
  const up = Number(breadth?.upCount);
  const down = Number(breadth?.downCount);
  const flat = Math.max(0, Number(breadth?.flatCount) || 0);
  if (!Number.isFinite(up) || !Number.isFinite(down) || up + down + flat <= 0) return '';
  const total = up + down + flat;
  const w = 300;
  const upW = +((up / total) * w).toFixed(1);
  const flatW = +((flat / total) * w).toFixed(1);
  const downW = +(Math.max(0, w - upW - flatW)).toFixed(1);
  return `<svg class="breadth-svg" viewBox="0 0 ${w} 10" preserveAspectRatio="none" role="img" aria-label="上涨 ${up} 家，平盘 ${flat} 家，下跌 ${down} 家">
    <rect class="breadth-up" x="0" y="0" width="${upW}" height="10" rx="2"></rect>
    ${flatW > 0 ? `<rect class="breadth-flat" x="${upW}" y="0" width="${flatW}" height="10"></rect>` : ''}
    <rect class="breadth-down" x="${+(upW + flatW).toFixed(1)}" y="0" width="${downW}" height="10" rx="2"></rect>
  </svg>`;
}

/** 纯 SVG 近 10 日已收盘量能柱 + 大盘情绪分折线图（零内联样式，严守 CSP）。 */
export function renderPulseTrendSvg(pulseSeries = [], intradayPulse = null) {
  const series = Array.isArray(pulseSeries) ? pulseSeries.slice(-10) : [];
  if (!series.length && !intradayPulse) {
    return '<div class="empty">历史盘后脉搏积累中 · 完成盘后扫盘自动沉淀（最多保留 365 天）</div>';
  }
  const items = intradayPulse ? [...series, { ...intradayPulse, _live: true }] : series;
  const width = 340;
  const height = 128;
  const padL = 26;
  const padR = 10;
  const padT = 12;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const amounts = items.map(p => (Number.isFinite(p.totalAmountYi) && p.totalAmountYi > 0 ? p.totalAmountYi : 0));
  const maxAmt = Math.max(...amounts, 1);
  const step = plotW / Math.max(items.length, 1);
  const barW = Math.max(6, Math.min(20, +(step * 0.55).toFixed(1)));
  const bars = [];
  const points = [];
  const dots = [];
  const labels = [];

  items.forEach((p, idx) => {
    const cx = +(padL + step * (idx + 0.5)).toFixed(1);
    const amt = amounts[idx];
    if (amt > 0) {
      const bh = Math.max(3, +((amt / maxAmt) * (plotH * 0.72)).toFixed(1));
      const by = +(padT + plotH - bh).toFixed(1);
      const bx = +(cx - barW / 2).toFixed(1);
      bars.push(`<rect class="${p._live ? 'pulse-bar-live' : 'pulse-bar'}" x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="2"><title>${esc(p.tradeDate)}${p._live ? '（盘中）' : ''} 成交额 ${Math.round(amt)} 亿 · 评分 ${p.marketScore ?? '--'}</title></rect>`);
    }
    if (Number.isFinite(p.marketScore)) {
      const score = Math.max(0, Math.min(100, p.marketScore));
      const sy = +(padT + plotH - (score / 100) * plotH).toFixed(1);
      points.push(`${cx},${sy}`);
      dots.push(`<circle class="${p._live ? 'pulse-dot-live' : 'pulse-dot'}" cx="${cx}" cy="${sy}" r="3"><title>${esc(p.tradeDate)}${p._live ? '（盘中）' : ''} 大盘评分 ${score} 分</title></circle>`);
    }
    if (idx === 0 || idx === items.length - 1 || (items.length <= 6) || idx === Math.floor(items.length / 2)) {
      const shortDate = String(p.tradeDate || '').slice(5);
      labels.push(`<text class="pulse-label" x="${cx}" y="${height - 5}" text-anchor="middle">${esc(p._live ? `${shortDate}*` : shortDate)}</text>`);
    }
  });

  const midY = +(padT + plotH / 2).toFixed(1);
  return `<svg class="pulse-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="近 ${series.length} 日已收盘成交额与大盘情绪评分走势">
    <line class="pulse-axis" x1="${padL}" y1="${padT}" x2="${width - padR}" y2="${padT}"></line>
    <line class="pulse-axis" x1="${padL}" y1="${midY}" x2="${width - padR}" y2="${midY}"></line>
    <line class="pulse-axis" x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}"></line>
    <text class="pulse-label" x="${padL - 4}" y="${padT + 4}" text-anchor="end">100</text>
    <text class="pulse-label" x="${padL - 4}" y="${midY + 3}" text-anchor="end">50</text>
    <text class="pulse-label" x="${padL - 4}" y="${padT + plotH}" text-anchor="end">0</text>
    ${bars.join('')}
    ${points.length >= 2 ? `<polyline class="pulse-line" fill="none" points="${points.join(' ')}"></polyline>` : ''}
    ${dots.join('')}
    ${labels.join('')}
  </svg>`;
}

const SECTOR_SRC_LABEL = { hithink: '同花顺行业', eastmoney: '东方财富行业' };

/** 渲染行业板块连续强弱双榜（严格按后端返回正负分组，不凑满 8 个、不填 0）。 */
export function renderSectorTrendsTable(trends, { clickable = true } = {}) {
  if (!trends) return '<div class="empty">正在读取本地行业趋势数据…</div>';
  const sourceLabel = trends.source ? (SECTOR_SRC_LABEL[trends.source] || trends.source) : '暂无有效来源';
  const hasVendorClose = [...(trends.strong || []), ...(trends.weak || [])].some(s => s.evidenceTier === 'vendor_close');
  const metaParts = [
    `截至 ${trends.tradeDate || '--'}`,
    `${sourceLabel}${hasVendorClose ? '（单源研究收盘，非交易双源定稿）' : ''}`,
    `连续覆盖 ${trends.coverageDays ?? 0} 日`,
    `窗口达标 ${trends.comparableCount ?? 0} / 当日有效 ${trends.validCount ?? 0}${trends.expectedCount != null ? ` / 目录 ${trends.expectedCount}` : ''}`
  ];
  if (Number.isFinite(trends.benchmarkPct)) {
    metaParts.push(`同期上证 ${fmtPct(trends.benchmarkPct)}`);
  }
  const missingNotice = trends.missingReason === 'insufficient_history'
    ? `当前仅累计 ${trends.coverageDays ?? 0} 个连续交易日，满 ${trends.window} 日后呈现完整多日趋势（盘后自动采集沉淀）。`
    : trends.missingReason === 'partial'
      ? '当日行业收盘快照覆盖不完整，部分行业因缺日未参与排序。'
      : trends.missingReason === 'rank_sample'
        ? '当前为东财榜单采样数据，仅覆盖当日榜内行业。'
        : '';

  const renderColumn = (title, tone, list) => {
    const isStrong = tone === 'strong';
    if (!list?.length) {
      return `<div class="sector-col">
        <h3 class="sector-col-title ${isStrong ? 'up' : 'down'}">${title}</h3>
        <div class="empty">${trends.coverageDays < trends.window ? `历史覆盖不足 ${trends.window} 日` : '本窗口暂无符合方向条件的行业'}</div>
      </div>`;
    }
    const showExcess = Number.isFinite(trends.benchmarkPct);
    const showFlow = trends.window === 5 && list.some(s => s.mainNetInflow5 != null);
    return `<div class="sector-col">
      <h3 class="sector-col-title ${isStrong ? 'up' : 'down'}">${title} <span class="muted">(${list.length})</span></h3>
      <div class="table-scroll">
        <table class="sector-trend-table">
          <thead><tr>
            <th>行业</th>
            <th>${trends.window === 1 ? '今日' : `${trends.window}日累计`}</th>
            ${showExcess ? '<th>超额(pp)</th>' : ''}
            <th>连涨/跌</th>
            ${showFlow ? '<th>5日净流</th>' : ''}
          </tr></thead>
          <tbody>${list.map(s => {
            const streakText = s.streak > 0 ? `连涨${s.streak}日` : s.streak < 0 ? `连跌${Math.abs(s.streak)}日` : '—';
            const streakCls = s.streak > 0 ? 'streak-up' : s.streak < 0 ? 'streak-down' : 'muted';
            const excessText = s.excessPctPoints == null ? '—' : `${s.excessPctPoints >= 0 ? '+' : ''}${s.excessPctPoints.toFixed(1)}`;
            const nameCell = clickable
              ? `<button type="button" class="sector-row-btn" data-intel-sector-code="${esc(s.code)}" data-intel-sector-source="${esc(s.source)}" data-intel-sector-type="${esc(s.boardType || 'industry')}" data-intel-sector-name="${esc(s.name)}">${esc(s.name)}</button>`
              : esc(s.name);
            return `<tr>
              <td>${nameCell}<div class="hint">${esc(s.code)}</div></td>
              <td class="num ${pctClass(s.returnPct)}"><strong>${fmtPct(s.returnPct)}</strong></td>
              ${showExcess ? `<td class="num ${pctClass(s.excessPctPoints)}">${excessText}</td>` : ''}
              <td class="num"><span class="${streakCls}">${streakText}</span></td>
              ${showFlow ? `<td class="num ${pctClass(s.mainNetInflow5)}">${s.mainNetInflow5 == null ? '—' : fmtMoney(s.mainNetInflow5)}</td>` : ''}
            </tr>`;
          }).join('')}</tbody>
        </table>
      </div>
    </div>`;
  };

  return `<p class="hint">${esc(metaParts.join(' · '))}</p>
    ${missingNotice ? `<p class="badge warn mt-6">${esc(missingNotice)}</p>` : ''}
    <div class="sector-dual-grid mt-8">
      ${renderColumn('▲ 连续强势行业（最多 8）', 'strong', trends.strong)}
      ${renderColumn('▼ 连续走弱行业（最多 8）', 'weak', trends.weak)}
    </div>`;
}

/** 格式化服务端按证据编号回填的真实事实文本（绝不猜测未提供单位）。 */
export function formatEvidenceText(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const id = String(ev.id || '');
  const prefix = id[0];
  if (prefix === 'M') {
    const parts = [`${id} ${ev.date}${ev.finalized === false ? '(盘中)' : ''}`];
    if (Number.isFinite(ev.shClose)) parts.push(`上证 ${fmtPrice(ev.shClose)}${ev.shPctChange != null ? ` (${fmtPct(ev.shPctChange)})` : ''}`);
    if (Number.isFinite(ev.marketScore)) parts.push(`评分 ${ev.marketScore}`);
    if (Number.isFinite(ev.totalAmountYi)) parts.push(`成交 ${Math.round(ev.totalAmountYi)}亿`);
    if (ev.upRatio != null) parts.push(`上涨占比 ${ev.upRatio}%`);
    return parts.join(' · ');
  }
  if (prefix === 'S') {
    const streak = ev.streak > 0 ? `连涨${ev.streak}日` : ev.streak < 0 ? `连跌${Math.abs(ev.streak)}日` : '';
    const excess = ev.excessPctPoints != null ? `超额 ${ev.excessPctPoints >= 0 ? '+' : ''}${ev.excessPctPoints.toFixed(1)}pp` : '';
    return [`${id} ${ev.name || ev.code}`, fmtPct(ev.returnPct), excess, streak].filter(Boolean).join(' · ');
  }
  if (prefix === 'R') {
    const parts = [`${id} ${ev.name || ev.code || ''}${ev.code ? `(${ev.code})` : ''}${ev.date ? ` ${ev.date}${ev.finalized === false ? '(盘中)' : ''}` : ''}`];
    if (ev.midLongLabel) parts.push(ev.midLongLabel);
    if (Number.isFinite(ev.pricePercentile)) {
      const win = ev.percentileWindow === '2y' ? '近2年' : ev.percentileWindow === '1y' ? '近1年' : '';
      parts.push(`位置 ${ev.pricePercentile.toFixed(1)}%${win ? `(${win})` : ''}`);
    }
    if (Number.isFinite(ev.bias20Pct)) parts.push(`MA20 ${ev.bias20Pct >= 0 ? '+' : ''}${ev.bias20Pct.toFixed(2)}%`);
    return parts.filter(Boolean).join(' · ');
  }
  if (prefix === 'N') {
    return `${id} ${ev.date} ${ev.title || ''}`.trim();
  }
  if (prefix === 'F') {
    const vals = Object.entries(ev.values || {}).slice(0, 6).map(([k, v]) => `${k}=${v}`).join('，');
    return `${id} 报告期 ${ev.report || '--'}${vals ? `（原始值：${vals}）` : ''}`;
  }
  if (prefix === 'Q') {
    return `${id} ${ev.name || ''}(${ev.code || ''}) ${fmtPrice(ev.price)} ${fmtPct(ev.pctChange)} · 评分 ${Number.isFinite(ev.uptrendScore) ? ev.uptrendScore.toFixed(1) : '--'}`;
  }
  return `${id} ${ev.date || ''}`.trim();
}

const OBS_KIND = {
  risk: { label: '风险提示', cls: 'sell' },
  opportunity: { label: '条件机会', cls: 'buy' },
  watch: { label: '条件观察', cls: 'ai' }
};

/** 渲染服务端核验后的 AI 结构化观察与真实证据引用（纯文本转义，不作为交易动作）。 */
export function renderAiObservations(insight, { filterCode = null, compact = false } = {}) {
  if (!insight) return '';
  if (insight.status === 'no_material') {
    return `<p class="hint ai-empty-note">${esc(formatAiNoMaterialReason(insight.reason))}</p>`;
  }
  const list = (insight.observations || []).filter(o => !filterCode || o.code === filterCode);
  if (!list.length) {
    return '<p class="hint">本次未返回通过证据核验的条件观察。</p>';
  }
  return `<ul class="ai-obs-list ${compact ? 'compact' : ''}">
    ${list.map(obs => {
      const meta = OBS_KIND[obs.kind] || OBS_KIND.watch;
      const cites = Array.isArray(obs.citations) ? obs.citations : [];
      return `<li class="ai-obs-item">
        <div class="ai-obs-head">
          <span class="badge ${meta.cls}">${meta.label}</span>
          ${obs.code && !filterCode ? `<span class="badge">${esc(obs.code)}</span>` : ''}
          <span class="ai-obs-text">${esc(obs.condition)}</span>
        </div>
        ${cites.length ? `<div class="ai-citations">${cites.map(ev => `<span class="ai-cite-chip" title="${esc(formatEvidenceText(ev))}">${esc(formatEvidenceText(ev))}</span>`).join('')}</div>` : ''}
      </li>`;
    }).join('')}
  </ul>`;
}
