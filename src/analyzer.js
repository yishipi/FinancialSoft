import { BACKTEST_BOUND_IDS, BACKTEST_WARMUP, evaluateStrategySignal } from './backtester.js';
import { calcATR, computeTechnicalSnapshot } from './indicators.js';
import { isBarDate } from './input.js';
import { canSellOnPurchaseDay } from './market/exchangeRules.js';
import { atrStopThreshold, evaluateHoldingRisk, evaluatePostSaleReentry, holdingSaleAvailability, REENTRY_DIP_DISCOUNT, REENTRY_WINDOW_DAYS, STOP_LOSS_COOLDOWN_DAYS, toShanghaiDateStr } from './positionRisk.js';
import { ACTION_LABELS, ACTION_RANK, CHANDELIER_EXIT_BASIS, clampScore as clamp, mapScoreToAction } from './signalActions.js';
import { ATR_STYLE_STRATEGIES, BOLL_V2_HARD_STOP_PCT, FIXED_HARD_STOP_STRATEGIES, prepareDailyStrategyFactors, VOLUME_PRICE_STRATEGIES } from './strategyFactors.js';
import { analyzeMarketShortTerm, analyzeTargetShortTerm } from './shortTermEngine.js';
import { elapsedTradingMinutes, getShanghaiTime, isQuoteTradePending } from './tradingClock.js';

const NEGATIVE_ANN_KEYWORDS = ['减持', '立案', '处罚', '退市', '风险警示', 'ST', '问询函', '监管函', '业绩预亏', '业绩预减', '亏损', '质押违约', '诉讼'];
const POSITIVE_ANN_KEYWORDS = ['回购', '增持', '业绩预增', '预盈', '扭亏', '中标', '重大合同', '分红'];

/**
 * 大盘全景多维度分析：
 * 1) 趋势技术面 (30%)  2) 市场广度情绪 (30%)  3) 成交量能 (20%)  4) 板块资金结构 (20%)
 */
export function analyzeMarket(overview, settings = {}) {
  const reasons = [];
  const risks = [];
  const sh = overview.indices.find(i => i.code === '000001') || overview.indices[0];
  const shTech = computeTechnicalSnapshot(overview.shKline || []);

  // 1. 趋势与技术面
  let trendScore = 50;
  if (sh?.pctChange != null) {
    if (sh.pctChange >= 1.5) { trendScore += 18; reasons.push(`上证指数强势拉升 ${fmtPct(sh.pctChange)}`); }
    else if (sh.pctChange >= 0.4) { trendScore += 8; reasons.push(`上证指数偏强运行 ${fmtPct(sh.pctChange)}`); }
    else if (sh.pctChange <= -1.5) { trendScore -= 20; risks.push(`上证指数大幅下挫 ${fmtPct(sh.pctChange)}`); }
    else if (sh.pctChange <= -0.5) { trendScore -= 10; risks.push(`上证指数偏弱回调 ${fmtPct(sh.pctChange)}`); }
  }
  if (shTech) {
    const p = shTech.lastClose;
    if (shTech.ma5 && shTech.ma10 && shTech.ma20) {
      if (p > shTech.ma5 && shTech.ma5 > shTech.ma10 && shTech.ma10 > shTech.ma20) {
        trendScore += 18;
        reasons.push('上证均线多头排列（站上 MA5/10/20）');
      } else if (p < shTech.ma5 && shTech.ma5 < shTech.ma10 && shTech.ma10 < shTech.ma20) {
        trendScore -= 18;
        risks.push('上证均线空头排列（承压于 MA5/10/20 下方）');
      } else if (p > shTech.ma20) {
        trendScore += 6;
      } else {
        trendScore -= 6;
      }
    }
    if (shTech.macd) {
      if (shTech.macd.goldenCross) { trendScore += 12; reasons.push('上证日线 MACD 金叉形成'); }
      else if (shTech.macd.deathCross) { trendScore -= 12; risks.push('上证日线 MACD 死叉形成'); }
      else if (shTech.macd.hist > 0 && shTech.macd.histTurningUp) trendScore += 6;
      else if (shTech.macd.hist < 0 && !shTech.macd.histTurningUp) trendScore -= 6;
    }
    if (shTech.rsi14 != null) {
      if (shTech.rsi14 >= 78) { trendScore -= 8; risks.push(`大盘 RSI14=${shTech.rsi14} 处于短期超买区`); }
      else if (shTech.rsi14 <= 26) { trendScore += 10; reasons.push(`大盘 RSI14=${shTech.rsi14} 处于超卖反弹区`); }
    }
  }
  trendScore = clamp(trendScore);

  // 2. 市场广度与指数共振
  let breadthScore = 50;
  const breadth = overview.breadth;
  const upRatio = breadth?.coverage?.sh && breadth.coverage.sz ? breadth.upRatio : null;
  const currentIndices = overview.indices.filter(index => !index.quoteUnverified && index.pctChange != null);
  const positiveIndices = currentIndices.filter(i => i.pctChange > 0).length;
  const negativeIndices = currentIndices.filter(i => i.pctChange < 0).length;
  const totalIndices = currentIndices.length;
  if (upRatio >= 72) { breadthScore += 28; reasons.push(`全市场普涨，上涨占比 ${upRatio}% (${overview.breadth.upCount}涨/${overview.breadth.downCount}跌)`); }
  else if (upRatio >= 58) { breadthScore += 14; reasons.push(`赚钱效应较好，上涨家数占 ${upRatio}%`); }
  else if (upRatio != null && upRatio <= 28) { breadthScore -= 28; risks.push(`全市场普跌，上涨占比仅 ${upRatio}% (${breadth.upCount}涨/${breadth.downCount}跌)`); }
  else if (upRatio != null && upRatio <= 42) { breadthScore -= 14; risks.push(`市场分化偏弱，下跌家数占优（上涨 ${upRatio}%）`); }

  if (totalIndices > 1) {
    if (positiveIndices === totalIndices) { breadthScore += 14; reasons.push('核心宽基指数全线飘红共振'); }
    else if (negativeIndices === totalIndices) { breadthScore -= 14; risks.push('核心宽基指数全线收绿共振走弱'); }
    else if (positiveIndices >= Math.ceil(totalIndices * 0.6)) breadthScore += 6;
    else if (negativeIndices >= Math.ceil(totalIndices * 0.6)) breadthScore -= 6;
  }
  breadthScore = clamp(breadthScore);

  // 3. 成交量能（盘中按已交易分钟进度折算全天预估量能，避免上午被误判为缩量清淡）
  let volumeScore = 50;
  const amountYi = (overview.totalAmount || 0) / 1e8;
  const progress = getIntradayProgress(overview.capturedAt, overview.marketDate);
  const projectedAmountYi = amountYi > 0 ? amountYi / progress : 0;
  const isIntraday = progress < 0.99;
  if (projectedAmountYi > 0) {
    const amountLabel = isIntraday
      ? `当前 ${amountYi.toFixed(0)} 亿，折合全天约 ${projectedAmountYi.toFixed(0)} 亿元`
      : `约 ${amountYi.toFixed(0)} 亿元`;
    if (projectedAmountYi >= 15000 && (sh?.pctChange ?? 0) > 0) {
      volumeScore += 24;
      reasons.push(`两市放量活跃，成交额${amountLabel}`);
    } else if (projectedAmountYi >= 10000 && (sh?.pctChange ?? 0) >= 0) {
      volumeScore += 14;
      reasons.push(`两市成交额充沛（${amountLabel}）`);
    } else if (projectedAmountYi >= 15000 && (sh?.pctChange ?? 0) < -0.8) {
      volumeScore -= 20;
      risks.push(`两市放量下挫（${amountLabel}），抛压较重`);
    } else if (projectedAmountYi < 6500) {
      volumeScore -= 10;
      risks.push(`两市成交偏清淡（${amountLabel}），持续性存疑`);
    }
  }
  if (shTech?.volRatio5 != null) {
    const adjustedVolRatio = isIntraday ? shTech.volRatio5 / progress : shTech.volRatio5;
    if (adjustedVolRatio >= 1.25 && (sh?.pctChange ?? 0) > 0) volumeScore += 10;
    else if (adjustedVolRatio >= 1.25 && (sh?.pctChange ?? 0) < -0.5) volumeScore -= 12;
  }
  volumeScore = clamp(volumeScore);

  // 4. 板块资金结构。只有已核验行情时间的行业榜可以影响评分。
  let sectorScore = 50;
  const top = overview.sectorQuoteVerified === true ? overview.topSectors || [] : [];
  const bottom = overview.sectorQuoteVerified === true ? overview.bottomSectors || [] : [];
  const topInflowCount = top.filter(s => (s.mainNetInflow ?? 0) > 0).length;
  const strongLead = top.filter(s => (s.pctChange ?? 0) >= 2).length;
  const heavyDrop = bottom.filter(s => (s.pctChange ?? 0) <= -2).length;
  if (strongLead >= 3 && topInflowCount >= 4) {
    sectorScore += 22;
    reasons.push(`主线板块领涨且主力净流入（领涨：${top.slice(0, 3).map(s => s.name).join('、')}）`);
  } else if (strongLead >= 1 && topInflowCount >= 2) {
    sectorScore += 10;
  }
  if (heavyDrop >= 4) {
    sectorScore -= 22;
    risks.push(`多个行业板块跌幅超 2%（领跌：${bottom.slice(0, 3).map(s => s.name).join('、')}）`);
  } else if (heavyDrop >= 2) {
    sectorScore -= 10;
  }
  sectorScore = clamp(sectorScore);

  const score = clamp(
    trendScore * 0.30 +
    breadthScore * 0.30 +
    volumeScore * 0.20 +
    sectorScore * 0.20
  );
  const quoteTradePending = isQuoteTradePending(sh);
  const dataPausedReason = overview.quoteUnverified ? '无法核验当日大盘报价' : quoteTradePending ? '大盘报价等待成交确认' : overview.marketDataError;
  const action = dataPausedReason ? 'hold' : mapScoreToAction(score, settings);
  if (overview.marketDataError) risks.unshift(`${overview.marketDataError}，已暂停实时决策`);
  if (overview.quoteUnverified) risks.unshift('上证基准报价尚未核验，当前数据仅供查看');

  const dimValues = [trendScore, breadthScore, volumeScore, sectorScore];
  const confidence = computeConfidence(dimValues, Boolean(shTech) && top.length > 0);
  const shortTerm = analyzeMarketShortTerm(overview);

  return {
    targetKey: 'MARKET',
    targetName: 'A股大盘全景',
    targetKind: 'market',
    capturedAt: overview.capturedAt,
    price: sh?.price ?? null,
    pctChange: sh?.pctChange ?? null,
    score,
    action,
    actionLabel: ACTION_LABELS[action],
    confidence,
    dimensions: [
      { key: 'trend', label: '指数趋势技术面', weight: 30, score: trendScore },
      { key: 'breadth', label: '市场广度与情绪', weight: 30, score: breadthScore },
      { key: 'volume', label: '两市成交量能', weight: 20, score: volumeScore },
      { key: 'sector', label: '行业板块资金', weight: 20, score: sectorScore }
    ],
    reasons: reasons.length ? reasons : ['大盘处于均衡震荡区间，暂无极端单边信号'],
    risks,
    levels: {
      support: shTech?.support20,
      resistance: shTech?.resistance20,
      ma20: shTech?.ma20,
      quoteDate: sh?.quoteDate,
      quoteObservedAt: sh?.quoteObservedAt,
      marketHistoryRevision: overview.marketHistoryRevision,
      marketHistoryLastDate: overview.marketHistoryLastDate,
      quoteUnverified: overview.quoteUnverified,
      quoteTradePending, dataPausedReason
    },
    shortTerm,
    summary: `上证 ${sh?.price ?? '--'} (${fmtPct(sh?.pctChange)})，${upRatio == null ? '暂无两市上涨占比' : `上涨占比 ${upRatio}%`}，综合评分 ${score}（${ACTION_LABELS[action]}），HMM状态：${shortTerm.regime.label}`
  };
}

/**
 * 具体标的（个股 / ETF / 指数）五维综合分析 + 一二梯队短线自适应数学算法融合
 */
export function analyzeTarget(bundle, marketResult, settings = {}, marketOverview = null) {
  const { watchItem, quote, announcements = [] } = bundle;
  const posStatus = watchItem.positionStatus || 'flat';
  const openedDateStr = toShanghaiDateStr(watchItem.positionOpenedAt);
  const availability = holdingSaleAvailability(watchItem, quote.quoteDate);
  const sellLocked = availability.blocked;
  const targetPause = targetDataPauseReason(bundle);
  const priceBasisAligned = bundle.dailyKlineAligned !== false;
  const dailyKline = priceBasisAligned ? (bundle.dailyKline || []) : [];
  const reasons = [];
  const risks = [];
  const price = quote.price;
  const pct = quote.pctChange ?? 0;
  const daily = computeTechnicalSnapshot(dailyKline || []);

  // 1. 日线趋势技术 (30%)
  let trendScore = 50;
  if (daily) {
    const { ma5, ma10, ma20, ma60, macd, boll } = daily;
    if (ma5 && ma10 && ma20) {
      if (price > ma5 && ma5 > ma10 && ma10 > ma20) {
        trendScore += 20;
        reasons.push(`日线多头排列，股价站稳 MA5(${fmtNum(ma5)}) / MA20(${fmtNum(ma20)})`);
      } else if (price < ma5 && ma5 < ma10 && ma10 < ma20) {
        trendScore -= 20;
        risks.push(`日线空头排列，承压于均线下方（MA20=${fmtNum(ma20)}）`);
      } else if (price > ma20 && price >= ma5) {
        trendScore += 10;
        reasons.push(`站上 20 日生命线(${fmtNum(ma20)})上方`);
      } else if (price < ma20) {
        trendScore -= 10;
        risks.push(`跌破 20 日均线(${fmtNum(ma20)})`);
      }
    }
    if (ma60) {
      if (price > ma60) trendScore += 5;
      else trendScore -= 5;
    }
    if (macd) {
      if (macd.goldenCross) {
        trendScore += 16;
        reasons.push(macd.aboveZero ? '日线 MACD 零轴上方强势金叉' : '日线 MACD 低位金叉启动');
      } else if (macd.deathCross) {
        trendScore -= 18;
        risks.push('日线 MACD 出现死叉卖出信号');
      } else if (macd.hist > 0 && macd.histTurningUp) {
        trendScore += 7;
      } else if (macd.hist < 0 && !macd.histTurningUp) {
        trendScore -= 7;
      }
    }
    if (boll) {
      if (boll.percentB <= 0.12) {
        trendScore += 8;
        reasons.push(`回踩布林下轨支撑区(%B=${boll.percentB})`);
      } else if (boll.percentB >= 0.96) {
        trendScore -= 10;
        risks.push(`触及或突破布林上轨压力区(%B=${boll.percentB})，防短线回撤`);
      }
    }
  }
  trendScore = clamp(trendScore);

  // 2. 超买超卖与动量 (15%)
  let momentumScore = 50;
  if (daily) {
    if (daily.rsi6 != null) {
      if (daily.rsi6 <= 22) { momentumScore += 22; reasons.push(`RSI6=${daily.rsi6} 深度超卖，存在反弹窗口`); }
      else if (daily.rsi6 <= 35) { momentumScore += 10; }
      else if (daily.rsi6 >= 82) { momentumScore -= 24; risks.push(`RSI6=${daily.rsi6} 严重超买，警惕获利回吐`); }
      else if (daily.rsi6 >= 72) { momentumScore -= 10; }
    }
    if (daily.kdj) {
      if (daily.kdj.goldenCross && daily.kdj.j < 45) {
        momentumScore += 18;
        reasons.push(`KDJ 低位金叉 (K=${daily.kdj.k}, D=${daily.kdj.d}, J=${daily.kdj.j})`);
      } else if (daily.kdj.deathCross && daily.kdj.j > 70) {
        momentumScore -= 20;
        risks.push(`KDJ 高位死叉 (K=${daily.kdj.k}, D=${daily.kdj.d})`);
      } else if (daily.kdj.j < 10) {
        momentumScore += 10;
      } else if (daily.kdj.j > 100) {
        momentumScore -= 12;
        risks.push(`KDJ J值=${daily.kdj.j} 高位钝化`);
      }
    }
  }
  if (pct >= 8.5) {
    momentumScore -= 8;
    risks.push(`日内涨幅已达 ${fmtPct(pct)}，追高盈亏比下降`);
  } else if (pct <= -7.5) {
    momentumScore -= 12;
    risks.push(`日内大跌 ${fmtPct(pct)}，谨防恐慌杀跌延续`);
  }
  momentumScore = clamp(momentumScore);

  // 3. 量价与资金面 (25%)
  let capitalScore = 50;
  if (quote.mainNetInflow != null && quote.mainNetRatio != null) {
    const netWan = quote.mainNetInflow / 1e4;
    if (quote.mainNetRatio >= 8) {
      capitalScore += 24;
      reasons.push(`主力大单大幅净流入 ${fmtMoney(quote.mainNetInflow)}（净占比 ${quote.mainNetRatio}%）`);
    } else if (quote.mainNetRatio >= 3) {
      capitalScore += 12;
      reasons.push(`主力资金净流入 ${fmtMoney(quote.mainNetInflow)}（净占比 ${quote.mainNetRatio}%）`);
    } else if (quote.mainNetRatio <= -8) {
      capitalScore -= 24;
      risks.push(`主力资金大幅净流出 ${fmtMoney(Math.abs(quote.mainNetInflow))}（净占比 ${quote.mainNetRatio}%）`);
    } else if (quote.mainNetRatio <= -3) {
      capitalScore -= 12;
      risks.push(`主力资金净流出 ${fmtMoney(Math.abs(quote.mainNetInflow))}（净占比 ${quote.mainNetRatio}%）`);
    } else if (netWan > 0) {
      capitalScore += 3;
    }
  }

  const progress = getIntradayProgress(bundle.capturedAt, quote.quoteDate);
  const volRatio = quote.volumeRatio ?? (daily?.volRatio5 == null || !progress ? null : +(daily.volRatio5 / progress).toFixed(2));
  if (volRatio != null) {
    if (volRatio >= 1.5 && pct > 0.8 && pct < 7) {
      capitalScore += 14;
      reasons.push(`放量上攻（量比 ${volRatio}，涨幅 ${fmtPct(pct)}）`);
    } else if (volRatio >= 1.5 && pct < -1.5) {
      capitalScore -= 16;
      risks.push(`放量下跌（量比 ${volRatio}，跌幅 ${fmtPct(pct)}），出货信号需警惕`);
    } else if (volRatio < 0.65 && pct < -0.5) {
      capitalScore += 5; // 缩量回踩惜售
    }
  }

  capitalScore = clamp(capitalScore);

  // 4. 大盘共振维度 (15%)
  let marketScore = marketResult?.score ?? 50;
  const shPct = marketResult?.pctChange;
  const canCompareMarket = Number.isFinite(shPct) && Number.isFinite(quote.pctChange);
  if (canCompareMarket && pct > shPct + 1.5 && pct > 0) {
    marketScore = clamp(marketScore + 12);
    reasons.push(`相对大盘明显走强（跑赢上证 ${(pct - shPct).toFixed(2)}%）`);
  } else if (canCompareMarket && pct < shPct - 2.0 && pct < 0) {
    marketScore = clamp(marketScore - 12);
    risks.push(`明显弱于大盘（跑输上证 ${(shPct - pct).toFixed(2)}%）`);
  }
  if (marketResult && marketResult.score < 35) {
    risks.push(`大盘环境偏弱（大盘评分 ${marketResult.score}），买点需严格控仓`);
  }

  // 5. 估值、公告与自定义价位规则 (15%)
  let riskValueScore = 55;
  if (watchItem.kind === 'stock') {
    if (quote.peDynamic != null) {
      if (quote.peDynamic > 0 && quote.peDynamic <= 25) riskValueScore += 10;
      else if (quote.peDynamic < 0) { riskValueScore -= 10; risks.push(`动态市盈率为负(${quote.peDynamic})，注意基本面亏损风险`); }
      else if (quote.peDynamic > 100) { riskValueScore -= 8; risks.push(`动态估值偏高（PE=${quote.peDynamic}）`); }
    }
    const capturedAt = Date.parse(bundle.capturedAt);
    const maxAnnDate = isBarDate(quote.quoteDate) ? quote.quoteDate
      : getShanghaiTime(Number.isFinite(capturedAt) ? capturedAt : Date.now()).dateStr;
    for (const ann of announcements.filter(item => isBarDate(item?.date) && item.date <= maxAnnDate && typeof item.title === 'string').slice(0, 5)) {
      const hitNeg = NEGATIVE_ANN_KEYWORDS.find(k => ann.title.includes(k));
      if (hitNeg) {
        riskValueScore -= 16;
        risks.push(`近期公告涉「${hitNeg}」：${ann.title.slice(0, 34)}`);
        break;
      }
      const hitPos = POSITIVE_ANN_KEYWORDS.find(k => ann.title.includes(k));
      if (hitPos) {
        riskValueScore += 10;
        reasons.push(`近期公告利好「${hitPos}」：${ann.title.slice(0, 34)}`);
        break;
      }
    }
  }

  // 用户自定义目标买入价 / 卖出价 / 止损价硬规则覆盖
  const defenses = [];
  function addDefense(type, label, threshold, triggered = false) {
    if (threshold > 0 && Number.isFinite(threshold)) defenses.push({ type, label, threshold, triggered: !sellLocked && triggered });
  }
  let overrideAction = null;
  if (price != null && !bundle.positionQuotePending) {
    const canApplySellPrices = posStatus === 'holding' && watchItem.holdingShares !== 0;
    if (canApplySellPrices) addDefense('manual_stop', '手设止损', watchItem.stopLossPrice, price <= watchItem.stopLossPrice);
    if (canApplySellPrices && watchItem.stopLossPrice != null && price <= watchItem.stopLossPrice) {
      riskValueScore = 5;
      overrideAction = 'strong_sell';
      risks.unshift(`【触发止损线】现价 ${fmtNum(price)} 已跌破设定止损价 ${fmtNum(watchItem.stopLossPrice)}`);
    } else if (canApplySellPrices && watchItem.targetSellPrice != null && price >= watchItem.targetSellPrice) {
      riskValueScore = Math.min(riskValueScore, 18);
      overrideAction = 'sell';
      reasons.unshift(`【触达止盈目标】现价 ${fmtNum(price)} 已达到目标卖出价 ${fmtNum(watchItem.targetSellPrice)}`);
    } else if (watchItem.targetBuyPrice != null && price <= watchItem.targetBuyPrice) {
      riskValueScore = Math.max(riskValueScore, 85);
      reasons.unshift(`【触达目标买区】现价 ${fmtNum(price)} 进入设定买入价 ${fmtNum(watchItem.targetBuyPrice)} 以内`);
    }
  }
  riskValueScore = clamp(riskValueScore);

  let baseScore = clamp(
    trendScore * 0.30 +
    momentumScore * 0.15 +
    capitalScore * 0.25 +
    marketScore * 0.15 +
    riskValueScore * 0.15
  );

  // 运行第一+第二梯队短线数学算法包，并按「单标的专属策略 / 全局模式」计算最终评分
  const marketDailyBars = marketOverview?.shKline || [];
  const strategyFactors = prepareDailyStrategyFactors(dailyKline, marketDailyBars);
  const shortTerm = analyzeTargetShortTerm({ ...bundle, dailyKline, strategyFactors }, marketOverview, settings);
  if (sellLocked && ACTION_RANK[shortTerm.action] < 0) {
    shortTerm.action = 'hold';
    shortTerm.actionLabel = ACTION_LABELS.hold;
  }
  const tAction = shortTerm.t0Hint.action;
  if ((sellLocked || !(availability.shares > 0)) &&
      (tAction === 't_sell' || (tAction === 't_buy' && !canSellOnPurchaseDay(watchItem, quote.quoteDate)))) {
    const reason = sellLocked ? '当日买入份额受 T+1 锁定或可卖数量未核验' : '暂无已核验的可卖底仓';
    shortTerm.t0Hint = { action: 'wait', label: '等待可卖', reason };
  }
  const activeStrategy = (watchItem.preferredStrategy && watchItem.preferredStrategy !== 'auto')
    ? watchItem.preferredStrategy
    : (settings.strategyMode || 'balanced');

  const positionBasisReady = priceBasisAligned && !targetPause;
  const holdingRisk = posStatus === 'holding' && positionBasisReady ? bundle.holdingRisk ?? evaluateHoldingRisk(watchItem, quote) : null;
  const profitPct = holdingRisk?.unrealized == null ? null : +(holdingRisk.unrealized * 100).toFixed(2);
  const maxGainPct = holdingRisk?.maxGain == null ? null : +(holdingRisk.maxGain * 100).toFixed(2);
  const trailingStopPrice = holdingRisk?.trailingStopPrice ?? null;
  const sellDateStr = toShanghaiDateStr(watchItem.lastSellAt);
  const barsSinceSell = sellDateStr ? dailyKline.filter(bar => bar.date > sellDateStr).length : 1;
  const lastSellPrice = positionBasisReady ? watchItem.lastSellPrice ?? 0 : 0;

  // 指标窗口由行情模块核验，持仓和回接仍需真实成交基准有效。
  const hasBoundStrategy = BACKTEST_BOUND_IDS.has(activeStrategy);
  const isAtrStyle = ATR_STYLE_STRATEGIES.has(activeStrategy);
  const isFixedHardStop = FIXED_HARD_STOP_STRATEGIES.has(activeStrategy);
  const chandelier = isAtrStyle ? bundle.chandelierState : null;
  const chandelierExit = posStatus === 'holding' && !sellLocked && positionBasisReady &&
    chandelier?.status === 'active' && chandelier.triggered === true;
  const stylePause = isAtrStyle ? bundle.styleDataError || '' : '';
  const scoringPause = bundle.marketDataError || stylePause;
  const chandelierPause = chandelier?.gapReason ? `${chandelier.gapDetectedAt} ${chandelier.gapReason}` : '';
  const dataPausedReason = targetPause || chandelierPause || (!chandelierExit ? scoringPause : '');
  const volumePriceStrategy = VOLUME_PRICE_STRATEGIES.has(activeStrategy) || isAtrStyle;
  const strategyBars = volumePriceStrategy ? bundle.volumePriceDailyKline ?? [] : bundle.strategyDailyKline ?? dailyKline;
  const closedStopDate = isAtrStyle && posStatus !== 'holding' ? toShanghaiDateStr(watchItem.lastStopLossAt) : '';
  let stopCooling = false;
  const finalizedDate = strategyBars.at(-1)?.date ?? bundle.marketHistoryLastDate;
  if (closedStopDate && finalizedDate) {
    const verifiedDates = new Set(bundle.positionCalendar?.dates ?? []);
    for (const bar of bundle.dailyKlineAligned ? dailyKline : strategyBars) verifiedDates.add(bar.date);
    if (bundle.marketHistoryLastDate === finalizedDate) verifiedDates.add(finalizedDate);
    const elapsedDays = [...verifiedDates].filter(date => date > closedStopDate && date <= finalizedDate).length;
    stopCooling = elapsedDays < STOP_LOSS_COOLDOWN_DAYS;
  }
  const canRunBoundSignal = !stopCooling && !chandelierExit && !scoringPause && hasBoundStrategy &&
    positionBasisReady && strategyBars.length > BACKTEST_WARMUP;
  let boundStrategySignal = null;
  let score = baseScore;

  if (canRunBoundSignal) {
    const styleBars = isAtrStyle && bundle.styleBenchmark?.available ? bundle.styleBenchmark.bars : null;
    const factors = volumePriceStrategy
      ? prepareDailyStrategyFactors(strategyBars, marketOverview?.finalizedDailyBars, styleBars)
      : strategyBars === dailyKline ? strategyFactors : prepareDailyStrategyFactors(strategyBars, marketDailyBars);
    const { subBars, subCloses } = factors;
    const isHolding = posStatus === 'holding';
    if (isAtrStyle && !isHolding && (!factors.styleGate?.available || !factors.styleVp?.volReady)) {
      risks.unshift('风格基准或个股定稿量价尚未完成核验，已暂停第 9 套策略开仓');
    } else if (VOLUME_PRICE_STRATEGIES.has(activeStrategy) && !isHolding && (!factors.marketGate.available || !factors.vp.volReady)) {
      risks.unshift('大盘与个股的定稿量价尚未完成核验，已暂停策略开仓');
    }
    const holdDays = (isHolding && openedDateStr)
      ? subBars.filter(b => b.date > openedDateStr).length
      : (isHolding ? 2 : 0);

    boundStrategySignal = evaluateStrategySignal(
      activeStrategy,
      subBars,
      subCloses,
      isHolding,
      factors.rsrs,
      holdDays,
      {
        preparedFactors: factors,
        unrealized: holdingRisk?.unrealized ?? 0,
        trimmedOnce: Boolean(watchItem.trimmedOnce),
        lastSellPrice,
        barsSinceSell: posStatus === 'sold_watch' ? barsSinceSell : 999
      }
    );
    const buyTh = settings.buyThreshold ?? 70;
    const sellTh = settings.sellThreshold ?? 32;
    if (boundStrategySignal.action === 'buy') {
      score = Math.max(buyTh + 3, clamp(baseScore * 0.4 + shortTerm.score * 0.6));
      reasons.unshift(`【绑定策略买点(${activeStrategy})】${boundStrategySignal.reason}`);
      if (isFixedHardStop && bundle.marketHistoryLastDate !== quote.quoteDate) {
        risks.unshift('当前信号基于盘中实时价与累计成交量计算，尾盘回落可能变化');
      }
    } else if (!sellLocked && (boundStrategySignal.action === 'sell' || boundStrategySignal.action === 'sell_half')) {
      score = Math.min(sellTh - 2, clamp(baseScore * 0.4 + shortTerm.score * 0.6));
      reasons.unshift(`【绑定策略卖点(${activeStrategy})】${boundStrategySignal.reason}`);
      if (isFixedHardStop && bundle.marketHistoryLastDate !== quote.quoteDate) {
        risks.unshift('当前信号基于盘中实时价与累计成交量计算，尾盘回落可能变化');
      }
    } else {
      // 同源规则未触发时，将综合分严格约束在观望区间内，绝不被后续通用逻辑覆盖成反向买卖信号
      score = clamp(Math.min(buyTh - 1, Math.max(sellTh + 1, Math.round(baseScore * 0.5 + shortTerm.score * 0.5))));
    }
  } else if (hasBoundStrategy) {
    if (stopCooling) risks.unshift('第 9 套止损卖出后处于 5 个交易日冷却期，暂停策略买入');
    // 数据窗口未完成预热时，保留已核验的持仓风控与人工价位防线。
    const buyTh = settings.buyThreshold ?? 70;
    const sellTh = settings.sellThreshold ?? 32;
    score = clamp(Math.min(buyTh - 1, Math.max(sellTh + 1, 50)));
    if (priceBasisAligned && volumePriceStrategy && bundle.marketHistoryLastDate !== quote.quoteDate) {
      risks.unshift('量价策略等待当日定稿日K，盘中沿用持仓风控');
    } else if (priceBasisAligned && strategyBars.length <= BACKTEST_WARMUP) {
      const historyBreak = bundle.strategyHistoryBreak;
      const detail = historyBreak ? `${historyBreak.date} ${historyBreak.type === 'missing_day' ? '日 K 缺行' : '原始价格口径不连续或未核验'}，` : '';
      risks.unshift(`${detail}连续日K预热不足（${strategyBars.length}/${BACKTEST_WARMUP + 1} 根），已暂停绑定策略「${activeStrategy}」信号`);
    }
  } else if (activeStrategy === 'short_term') {
    score = clamp(baseScore * 0.45 + shortTerm.score * 0.55);
  } else if (activeStrategy === 'balanced') {
    score = clamp(baseScore * 0.78 + shortTerm.score * 0.22);
  }

  if (bundle.quoteUnverified) {
    risks.unshift('报价时间缺失或已过期，等待有效报价后恢复自动判断');
  } else if (bundle.quoteTradePending) {
    risks.unshift('当前报价尚无成交确认，仅供查看');
  } else if (bundle.positionQuotePending) {
    risks.unshift('当前行情早于持仓登记，仅供查看，等待登记后的报价');
  } else if (!priceBasisAligned) {
    risks.unshift('实时报价与日K口径未对齐，已暂停日K策略和自动持仓风控');
  } else if (bundle.positionBasisUnverified) {
    risks.unshift('持仓起点之后的历史价格口径不连续或缺少行情，已暂停自动持仓风控和卖后回接');
  } else if (bundle.dailyKlineError) {
    risks.unshift(`日K采集失败（${bundle.dailyKlineError}），技术指标与绑定策略信号已降级保护`);
  }
  if (posStatus === 'holding' && watchItem.peakNeedsReview) {
    risks.unshift(chandelier?.status === 'active' ? '账本最高价待复核，吊灯保护线按有效检查点继续推进'
      : '持仓期间的历史最高价已更正，移动止盈暂停，确认持仓基准后恢复追踪');
  }

  if (shortTerm.highlights.length && !shortTerm.highlights[0].includes('表现中性')) {
    reasons.push(`短线模型(${shortTerm.regime.label})：${shortTerm.highlights[0]}`);
  }

  let positionAdvice = '';
  let reentryHint = null;

  // 保护价由策略决定。T+1 只限制卖出执行，锁仓时仍需显示真实保护价。
  const unrealizedRatio = holdingRisk?.unrealized;
  const strategyAtr = holdingRisk && hasBoundStrategy && strategyBars !== dailyKline ? calcATR(strategyBars) : daily?.atr14;
  const atrStopPct = atrStopThreshold(strategyAtr, holdingRisk?.atrCost);
  if (holdingRisk && price != null && watchItem.holdingShares !== 0) {
    if (isFixedHardStop && unrealizedRatio != null) {
      addDefense('fixed_stop', '布林固定止损 6.5%', holdingRisk.atrCost * (1 - BOLL_V2_HARD_STOP_PCT),
        !overrideAction && unrealizedRatio <= -BOLL_V2_HARD_STOP_PCT);
    } else if (!isAtrStyle && !isFixedHardStop) {
      const dynamicHit = hasBoundStrategy && unrealizedRatio != null && unrealizedRatio <= -atrStopPct;
      if (hasBoundStrategy && unrealizedRatio != null) {
        addDefense('dynamic_atr_stop', '动态 ATR 止损', holdingRisk.atrCost * (1 - atrStopPct), !overrideAction && dynamicHit);
      }
      addDefense('trailing_stop', '移动止盈', trailingStopPrice, !overrideAction && !dynamicHit && price <= trailingStopPrice);
    }
  }
  if (sellLocked) {
    positionAdvice = watchItem.holdingShares === 0 ? '账本当前持有 0 股，无可卖份额'
      : '当日买入份额受 T+1 锁定或可卖数量未核验，请以券商账本为准';
  } else if (posStatus === 'holding' && price != null) {
    if (isAtrStyle) {
      if (chandelier?.status === 'needs_review' || chandelier?.status === 'pending_init' || chandelier?.status === 'paused_review') {
        if (chandelier.reason) risks.unshift(`【吊灯保护线已暂停】${chandelier.reason}`);
      } else if (chandelier?.status === 'active') {
        if (chandelier.gapDetectedAt) {
          risks.unshift(`【吊灯推进暂停】${chandelier.gapDetectedAt} ${chandelier.gapReason || '缺少连续已核验日K'}，保护线暂维持在 ${fmtNum(chandelier.stopEffectivePrice)}（截至 ${chandelier.stopLastFinalizedDate}）`);
        }
        if (chandelierExit) {
          overrideAction ??= 'sell';
          const stageLabel = chandelier.stopStage === 'init' ? 'ATR初始硬止损' : chandelier.stopStage === 'breakeven' ? '成本保护线' : '吊灯移动止盈';
          positionAdvice = `定稿收盘触发第9套${stageLabel}（有效保护价 ${fmtNum(chandelier.stopEffectivePrice)}，${chandelier.estimatedNote}）`;
          reasons.unshift(`【触发${stageLabel}】${positionAdvice}`);
        } else if (price <= chandelier.stopEffectivePrice) {
          risks.unshift(`【盘中风控提示】当前价 ${fmtNum(price)} 低于第9套吊灯保护线 ${fmtNum(chandelier.stopEffectivePrice)}（${chandelier.estimatedNote}），算法保护线将于收盘定稿后判定`);
        }
      }
      if (!overrideAction && canRunBoundSignal && (boundStrategySignal?.action === 'sell' || boundStrategySignal?.action === 'sell_half')) {
        positionAdvice = boundStrategySignal.reason;
      }
    } else if (isFixedHardStop) {
      if (!overrideAction && unrealizedRatio != null && unrealizedRatio <= -BOLL_V2_HARD_STOP_PCT) {
        overrideAction = 'sell';
        positionAdvice = `触发布林顶底 2.0 兜底硬止损（当前浮亏 ${(unrealizedRatio * 100).toFixed(1)}%，止损阈值 -${(BOLL_V2_HARD_STOP_PCT * 100).toFixed(1)}%）`;
        reasons.unshift(`【触发兜底硬止损】${positionAdvice}`);
      } else if (canRunBoundSignal && (boundStrategySignal?.action === 'sell' || boundStrategySignal?.action === 'sell_half')) {
        positionAdvice = boundStrategySignal.reason;
      }
    } else if (hasBoundStrategy && !overrideAction && unrealizedRatio != null && unrealizedRatio <= -atrStopPct) {
      overrideAction = 'sell';
      positionAdvice = `触发绑定策略自动动态止损（当前浮亏 ${(unrealizedRatio * 100).toFixed(1)}%，止损阈值 -${(atrStopPct * 100).toFixed(1)}%）`;
      reasons.unshift(`【触发绑定策略动态止损】${positionAdvice}`);
    } else if (trailingStopPrice && price <= trailingStopPrice && !overrideAction) {
      overrideAction = 'sell';
      const ddPct = +(holdingRisk.drawdown * 100).toFixed(2);
      positionAdvice = `已触发移动追踪止盈（最高浮盈+${maxGainPct}%，自高点${fmtNum(holdingRisk.peakPrice)}回撤${ddPct}%），建议锁定利润`;
      reasons.unshift(`【触发移动追踪止盈】${positionAdvice}`);
    } else if (canRunBoundSignal) {
      if (boundStrategySignal?.action === 'sell_half') {
        positionAdvice = boundStrategySignal.reason;
      } else if (boundStrategySignal?.action === 'sell') {
        positionAdvice = boundStrategySignal.reason;
      }
    } else if (hasBoundStrategy) {
      // 日K缺失时已绑定策略绝不退回通用过热宽卖逻辑，仅保留上方动态止损与移动止盈
    } else if (profitPct != null && profitPct >= 2.5) {
      const rbState = shortTerm.algorithms.rBreaker?.state;
      const ovSig = shortTerm.algorithms.overnight?.signal;
      const shortOverheated = rbState === 'reversal_sell' ||
        ovSig === 'gap_fade_risk' || ovSig === 'short_reversal_sell' || (daily?.rsi6 != null && daily.rsi6 >= 72);
      if (shortOverheated) {
        if (shortTerm.regime.state === 'trend_up') {
          positionAdvice = `趋势态浮盈+${profitPct}%遇短线冲高：建议先高抛一半机动仓，留底仓交给移动止盈防卖飞`;
          reasons.unshift(`【分批止盈提示】${positionAdvice}`);
          score = Math.min(score, (settings.sellThreshold ?? 32) + 4);
        } else {
          positionAdvice = `震荡态浮盈+${profitPct}%遇冲高回落：建议先重减/止盈落袋，卖后挂接回雷达低吸`;
          reasons.unshift(`【宽卖止盈提示】${positionAdvice}`);
          score = Math.min(score, settings.sellThreshold ?? 32);
        }
      }
    }
  } else if (posStatus === 'sold_watch' && lastSellPrice > 0 && price != null) {
    const vsSellPct = +(((price - lastSellPrice) / lastSellPrice) * 100).toFixed(2);
    // 已绑定单标策略时，卖后回接沿用该策略的回测规则。
    if (canRunBoundSignal) {
      if (activeStrategy === 'asymmetric_reentry' && boundStrategySignal?.reentryType) {
        const isDip = boundStrategySignal.reentryType === 'dip_reentry';
        reentryHint = {
          type: isDip ? 'dip_reentry' : 'breakout_reentry',
          label: isDip ? '低位折价企稳 · 适合接回' : '右侧强势突破 · 防踏空接回',
          vsSellPct,
          lastSellPrice,
          reason: boundStrategySignal.reason
        };
      } else {
        reentryHint = {
          type: 'waiting',
          label: `已绑定「${activeStrategy}」同源规则，遵循该策略独立判断`,
          vsSellPct,
          lastSellPrice,
          reason: `现价较上次卖价(${fmtNum(lastSellPrice)}) ${vsSellPct >= 0 ? '+' : ''}${vsSellPct}%；当前由绑定策略「${activeStrategy}」统一决策`
        };
      }
    } else if (hasBoundStrategy) {
      reentryHint = { type: 'waiting', label: '等待绑定策略完成预热', vsSellPct, lastSellPrice,
        reason: '连续日线完成核验和预热后，恢复绑定策略的回接判断' };
    } else {
      const hasDailyHistory = Boolean(daily && dailyKline.length >= 25);
      const withinReentryWindow = barsSinceSell <= REENTRY_WINDOW_DAYS;

      if (!hasDailyHistory) {
        reentryHint = {
          type: 'waiting',
          label: '缺少足够日K历史，暂不触发回接',
          vsSellPct,
          lastSellPrice,
          reason: `当前缺少完整日K历史数据，暂不凭价格折价(${vsSellPct >= 0 ? '+' : ''}${vsSellPct}%)直接触发回接信号`
        };
      } else if (barsSinceSell === 0) {
        reentryHint = { type: 'waiting', label: '下一交易日起观察回接', vsSellPct, lastSellPrice, reason: '卖出当天尚未进入回接观察窗口' };
      } else if (!withinReentryWindow) {
        reentryHint = {
          type: 'waiting',
          label: `已超出 ${REENTRY_WINDOW_DAYS} 日回接观察窗口`,
          vsSellPct,
          lastSellPrice,
          reason: `距上次卖出已超过 ${REENTRY_WINDOW_DAYS} 个交易日，回接雷达自动休眠（可清空状态转为常规策略观察）`
        };
      } else {
        const rsrsScore = shortTerm.algorithms.rsrs?.rightSkewScore ?? null;
        const reentry = evaluatePostSaleReentry({
          price, lastSellPrice, barsSinceSell, regime: shortTerm.regime.state, ma60: daily?.ma60,
          bollB: daily?.boll?.percentB, rsi6: daily?.rsi6, rsrsScore,
          kalmanVelocity: shortTerm.algorithms.kalman?.velocityPct,
          dayReturn: dailyKline.at(-2)?.close > 0 ? price / dailyKline.at(-2).close - 1 : 0,
          additionalDipSignal: shortTerm.algorithms.rBreaker?.state === 'reversal_buy'
        });
        if (reentry === 'dip_reentry') {
          reentryHint = {
            type: 'dip_reentry',
            label: '低位折价企稳 · 适合接回',
            vsSellPct,
            lastSellPrice,
            reason: `较上次卖价(${fmtNum(lastSellPrice)})折价 ${vsSellPct}% 且处于「${shortTerm.regime.label}」支撑企稳，符合低吸接回条件`
          };
          reasons.unshift(`【卖后低吸接回】${reentryHint.reason}`);
          score = Math.max(score, settings.buyThreshold ?? 70);
        } else if (reentry === 'breakout_reentry') {
          reentryHint = {
            type: 'breakout_reentry',
            label: '右侧强势突破 · 防踏空接回',
            vsSellPct,
            lastSellPrice,
            reason: `较上次卖价反涨 +${vsSellPct}% 且 HMM 趋势拉升 + RSRS(${rsrsScore}) 强势，防主升浪踏空可考虑右侧接回`
          };
          reasons.unshift(`【右侧纠错接回】${reentryHint.reason}`);
          score = Math.max(score, settings.buyThreshold ?? 70);
        } else {
          reentryHint = {
            type: 'waiting',
            label: shortTerm.regime.state === 'downtrend' ? '下跌态暂不接飞刀' : '卖后回接观察中',
            vsSellPct,
            lastSellPrice,
            reason: `现价较上次卖价(${fmtNum(lastSellPrice)}) ${vsSellPct >= 0 ? '+' : ''}${vsSellPct}%，等待折价 ≥${REENTRY_DIP_DISCOUNT * 100}% 企稳或右侧强突破`
          };
        }
      }
    }
  } else if (posStatus === 'sold_watch' && bundle.positionBasisUnverified) {
    reentryHint = { type: 'waiting', label: '等待确认卖出基准', reason: '历史价格口径不连续，请以当前口径确认卖出观察基准' };
  }

  // 触发硬止损时压低总分确保一致
  if (chandelierExit) {
    // 硬退出的档位由保护线和显式止损规则决定，独立于风格或动量评分。
    score = overrideAction === 'strong_sell' ? settings.strongSellThreshold ?? 20 : settings.sellThreshold ?? 32;
  } else {
    if (overrideAction === 'strong_sell') score = Math.min(score, settings.strongSellThreshold ?? 20);
    if (overrideAction === 'sell') score = Math.min(score, settings.sellThreshold ?? 32);
  }

  // 大盘极弱滤网：仅当现价真正触达目标买价或触发低位回接时允许放行，避免「仅填写目标价」就绕过风控
  const hitTargetBuy = price != null && watchItem.targetBuyPrice != null && price <= watchItem.targetBuyPrice;
  const hitDipReentry = reentryHint?.type === 'dip_reentry';
  if (marketResult && marketResult.score < 30 && !hitTargetBuy && !hitDipReentry && score >= (settings.strongBuyThreshold ?? 82)) {
    score = Math.min(score, (settings.strongBuyThreshold ?? 82) - 1);
  }

  const decisionPaused = Boolean(dataPausedReason);
  if (decisionPaused) {
    shortTerm.action = 'hold';
    shortTerm.actionLabel = ACTION_LABELS.hold;
    shortTerm.t0Hint = { action: 'wait', label: '已暂停做 T 判断', reason: dataPausedReason };
    if (!risks.some(risk => risk.includes(dataPausedReason))) risks.unshift(`${dataPausedReason}，已暂停实时决策`);
  }
  if (decisionPaused || stopCooling || (sellLocked && ACTION_RANK[overrideAction || mapScoreToAction(score, settings)] < 0)) overrideAction = 'hold';
  if (decisionPaused || overrideAction === 'hold' || (!overrideAction && !priceBasisAligned && !hitTargetBuy)) {
    score = Math.min((settings.buyThreshold ?? 70) - 1, Math.max((settings.sellThreshold ?? 32) + 1, score));
  }
  // 卖出规则降低评分上限，最终动作保留评分已经达到的更高风险档位。
  const action = overrideAction === 'hold' ? 'hold' : mapScoreToAction(score, settings);
  if (availability.limited && ACTION_RANK[action] < 0) {
    const notice = `当日加仓受 T+1 锁定，本次最多可卖 ${availability.shares} 股`;
    positionAdvice = [notice, positionAdvice].filter(Boolean).join('。');
    risks.unshift(notice);
  }

  // 计算参考支撑/压力与建议止损/目标位
  const atr = daily?.atr14;
  const support = daily?.support20 ?? null;
  const resistance = daily?.resistance20 ?? null;
  const suggestedStopLoss = watchItem.stopLossPrice ?? (
    isFixedHardStop && posStatus === 'holding' && holdingRisk?.atrCost > 0
      ? +(Math.max(0.01, holdingRisk.atrCost * (1 - BOLL_V2_HARD_STOP_PCT))).toFixed(3)
      : (price && atr ? +(Math.max(0.01, price - atr * 2.2)).toFixed(3) : support)
  );
  const effectiveDefense = posStatus === 'holding' ? resolveDefense(defenses, {
    price, date: quote.quoteDate, reference: suggestedStopLoss, sellLocked, paused: dataPausedReason, chandelier, chandelierExit
  }) : null;
  const suggestedTakeProfit = watchItem.targetSellPrice ?? (price && atr ? +(price + atr * 3.0).toFixed(3) : resistance);

  const dims = [trendScore, momentumScore, capitalScore, marketScore, riskValueScore];
  const confidence = computeConfidence(dims, Boolean(daily) && quote.mainNetInflow != null);

  return {
    targetKey: watchItem.secid,
    targetName: `${quote.name || watchItem.name} (${watchItem.code})`,
    targetKind: watchItem.kind,
    capturedAt: bundle.capturedAt,
    price,
    pctChange: pct,
    score,
    action,
    actionLabel: chandelierExit ? '吊灯保护线触发卖出' : ACTION_LABELS[action],
    confidence: chandelierExit ? 0 : confidence,
    dimensions: chandelierExit ? [] : [
      { key: 'trend', label: '日线趋势技术', weight: 30, score: trendScore },
      { key: 'momentum', label: '超买超卖与动量', weight: 15, score: momentumScore },
      { key: 'capital', label: '量价与主力资金', weight: 25, score: capitalScore },
      { key: 'market', label: '大盘强弱共振', weight: 15, score: marketScore },
      { key: 'riskValue', label: '估值公告与价位', weight: 15, score: riskValueScore }
    ],
    reasons: chandelierExit ? [positionAdvice] : reasons.length ? reasons : ['各维度指标表现中性，建议耐心等待明确突破或回踩信号'],
    risks: chandelierExit ? [] : risks,
    levels: {
      support,
      resistance,
      ma5: daily?.ma5 ?? null,
      ma20: daily?.ma20 ?? null,
      effectiveDefense,
      announcementTitles: announcements.filter(a => isBarDate(a?.date) && a.date <= quote.quoteDate && typeof a.title === 'string')
        .slice(0, 5).map(a => a.title.slice(0, 100)),
      suggestedStopLoss: chandelierExit ? chandelier.stopEffectivePrice : suggestedStopLoss,
      suggestedTakeProfit,
      trailingStopPrice: isAtrStyle || isFixedHardStop ? null : trailingStopPrice,
      chandelierStop: isAtrStyle && bundle.chandelierState ? {
        status: bundle.chandelierState.status,
        isStopLoss: Boolean(bundle.chandelierState.triggered && bundle.chandelierState.isStopLoss),
        stopInitPrice: bundle.chandelierState.stopInitPrice ?? null,
        stopEffectivePrice: bundle.chandelierState.stopEffectivePrice ?? null,
        stopStage: bundle.chandelierState.stopStage ?? null,
        breakevenPrice: bundle.chandelierState.breakevenPrice ?? null,
        chandelierPrice: bundle.chandelierState.chandelierPrice ?? null,
        stopLastFinalizedDate: bundle.chandelierState.stopLastFinalizedDate ?? null,
        gapDetectedAt: bundle.chandelierState.gapDetectedAt ?? null,
        gapReason: bundle.chandelierState.gapReason ?? null,
        estimatedNote: bundle.chandelierState.estimatedNote ?? ''
      } : null,
      styleBenchmarkConfig: isAtrStyle ? (watchItem.benchmarkCode ?? 'auto') : null,
      effectiveStyleBenchmarkCode: isAtrStyle ? (bundle.styleBenchmark?.effectiveCode ?? null) : null,
      styleBenchmarkName: isAtrStyle ? (bundle.styleBenchmark?.name ?? null) : null,
      styleBenchmarkVersion: isAtrStyle ? (bundle.styleBenchmark?.version ?? null) : null,
      styleBenchmarkHistoryRevision: isAtrStyle ? (bundle.styleBenchmark?.priceRevision ?? null) : null,
      styleBenchmarkLastDate: isAtrStyle ? (bundle.styleBenchmark?.lastDate ?? null) : null,
      peakPrice: holdingRisk?.peakPrice ?? null,
      maxGainPct,
      costPrice: watchItem.costPrice ?? null,
      profitPct,
      sellableShares: availability.shares,
      positionStatus: posStatus,
      lastSellPrice: watchItem.lastSellPrice ?? null,
      symbol: watchItem.market ? { market: watchItem.market.toUpperCase(), code: watchItem.code } : undefined,
      quoteDate: isBarDate(quote.quoteDate) ? quote.quoteDate : null,
      quotePrevClose: Number.isFinite(quote.prevClose) && quote.prevClose > 0 ? quote.prevClose : null,
      quoteObservedAt: quote.quoteObservedAt ?? null,
      scanStartedAt: bundle.scanStartedAt,
      activeStrategy,
      ...(chandelierExit ? { decisionBasis: CHANDELIER_EXIT_BASIS } : {}),
      positionAdvice: decisionPaused ? dataPausedReason : positionAdvice,
      dataPausedReason,
      reentryHint
    },
    shortTerm: chandelierExit ? null : shortTerm,
    metrics: chandelierExit ? {} : {
      volumeRatio: volRatio,
      turnoverRate: quote.turnoverRate,
      mainNetInflow: quote.mainNetInflow,
      mainNetRatio: quote.mainNetRatio,
      peDynamic: quote.peDynamic,
      pb: quote.pb,
      rsi14: daily?.rsi14 ?? null,
      macdHist: daily?.macd?.hist ?? null
    }
  };
}

/** 校验个股自身的报价、日线及持仓价格口径。评分所需的辅助行情由各决策单独校验。 */
export function targetDataPauseReason(bundle) {
  if (bundle.quoteUnverified) return '无法核验当日标的报价';
  if (bundle.tradeConflictDate) return `${bundle.tradeConflictDate} 日 K 成交证据冲突，待核验`;
  if (bundle.quoteTradePending) return '当前报价等待成交确认';
  if (bundle.positionQuotePending) return '等待持仓登记后的有效报价';
  if (bundle.dailyKlineError || bundle.marketHistoryInvalidated || bundle.dailyKlineAligned === false) {
    return bundle.dailyKlineError || '日 K 暂无可核验的数据';
  }
  if (bundle.valuationPauseReason) return bundle.valuationPauseReason;
  if (bundle.chandelierDisputeDate) return `${bundle.chandelierDisputeDate} 日 K 价格待核验，已暂停吊灯保护线`;
  if (bundle.positionBasisUnverified) return '持仓起点之后的历史价格口径不连续或缺少行情';
  const dailyCount = bundle.dailyKline?.length ?? 0;
  if (bundle.dailyHistoryGap && dailyCount <= BACKTEST_WARMUP) {
    if (bundle.dailyHistoryGap.type === 'unverified_ex_right') {
      return `${bundle.dailyHistoryGap.date} 除权参考前收待核验，后续连续日 K 仅 ${dailyCount} 根`;
    }
    return `${bundle.dailyHistoryGap.date} 前日 K 缺行，当前连续窗口仅 ${dailyCount} 根`;
  }
  return '';
}

/**
 * 计算 A 股当日已交易进度（0.12 ~ 1.0），用于盘中将累计成交额/成交量折算到全天口径。
 * 若行情日期早于今日（周末/节假日/盘前陈旧数据），说明是上一交易日完整收盘数据，直接返回 1.0。
 */
export function getIntradayProgress(capturedAt, marketDate) {
  const ts = capturedAt ? Date.parse(capturedAt) : Date.now();
  const t = getShanghaiTime(Number.isFinite(ts) ? ts : Date.now());
  if (marketDate && marketDate !== t.dateStr) return 1;
  if (t.weekday === 0 || t.weekday === 6) return 1;
  const m = t.minutesOfDay;
  if (m < 565) return 1;      // 集合竞价撮合前尚无当日成交量
  if (m >= 900) return 1;     // 15:00 后已收盘
  // 开盘首 15 分钟成交天然偏密集，设 0.12 下限防止刚开盘 1 分钟折算失真
  return Math.max(0.12, elapsedTradingMinutes(m) / 240);
}

function computeConfidence(scores, fullData) {
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const variance = scores.reduce((acc, s) => acc + (s - mean) ** 2, 0) / scores.length;
  const std = Math.sqrt(variance);
  // 各维度方向越一致（标准差越小）且数据越完整，置信度越高
  const base = fullData ? 88 : 72;
  return clamp(base - std * 0.75, 40, 96);
}

function fmtPct(v) {
  if (v == null) return '--';
  return `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}%`;
}

function fmtNum(v) {
  if (v == null) return '--';
  return Number(v).toFixed(v < 10 ? 3 : 2);
}

function fmtMoney(yuan) {
  if (yuan == null) return '--';
  const abs = Math.abs(yuan);
  const sign = yuan < 0 ? '-' : '';
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(0)}万`;
  return `${sign}${Math.round(abs)}元`;
}

/** 只描述已计算的风险规则，区分即时保护与定稿收盘退出。 */
function resolveDefense(defenses, { price, date, reference, sellLocked, paused, chandelier, chandelierExit }) {
  const primary = defenses.find(d => d.triggered) || defenses.sort((a,b) => b.threshold - a.threshold)[0];
  function describe(rule, closeOnly = false) {
    const usable = rule.threshold > 0 && price > 0;
    const needsReview = closeOnly && ['needs_review', 'paused_review'].includes(chandelier.status);
    const pauseReason = paused || (needsReview ? chandelier.reason || '吊灯保护线待复核' : '');
    const status = pauseReason ? 'paused' : sellLocked ? 'locked' : !usable ? 'pending' : rule.triggered ? 'triggered'
      : closeOnly && price <= rule.threshold ? 'intraday_breached' : 'active';
    return {
      type: rule.type, label: rule.label, status, price: rule.threshold ?? null, requiresCloseConfirm: closeOnly,
      basisDate: (closeOnly ? chandelier?.stopLastFinalizedDate : date) ?? null, pauseReason,
      active: rule.type !== 'reference_only' && ['active', 'triggered', 'intraday_breached'].includes(status),
      distancePct: usable && !pauseReason ? +((price - rule.threshold) / price * 100).toFixed(3) : null
    };
  }
  const close = chandelier ? describe({ type: 'chandelier', label: 'ATR 波动吊灯',
    threshold: chandelier.status === 'active' ? chandelier.stopEffectivePrice : null, triggered: chandelierExit }, true) : null;
  if (!primary && close) return close;
  if (close?.status === 'triggered' && !primary.triggered) return { ...close, immediate: describe(primary) };
  return { ...describe(primary || { type: 'reference_only', label: '建议参考价（非生效止损）', threshold: reference }), close };
}
