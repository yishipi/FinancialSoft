import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AppError, busyError, hasValidOhlc, isBarDate, isTradableSymbol, normalizeSymbol, record } from './input.js';
import { generateDailyReviewWithAI, isDailyReviewAiConfigured, probeDailyReviewAi, resolveAiEndpointConfig, sanitizeErrorMessage } from './llm.js';
import { hasHistoryGap, marketHistoryVersion } from './market/history.js';
import { activeHithinkConfig, createHithinkNewsProvider } from './market/hithink.js';
import { currentMarketSnapshot } from './market/snapshot.js';
import { continuousDailyWindow } from './marketData.js';
import { analyzeMidLongTrend, analyzeWeeklyTrend, compareMidLongRadarItems } from './midLongTrend.js';
import { frozenReplaySummary } from './intradayReplayService.js';
import { toShanghaiDateStr } from './positionRisk.js';
import { matchesFinalClose, matchesFinalQuote, priceTick } from './priceBasis.js';
import { DISABLED_NEWS_PROVIDER, sanitizeNewsContext } from './reviewPayload.js';
import { currentRadarSnapshot, RADAR_ETF_POOL, scanSectorRotationRadar } from './sectorRadar.js';
import { isChandelierExitSignal } from './signalActions.js';
import { DEFAULT_REVIEW_TIME, getShanghaiTime, latestCompletedTradingDate, parseHolidays, reviewScheduleMinutes, tradingDateEvidence, tradingDateState } from './tradingClock.js';

const SCHEDULE_WINDOW_MINUTES = 15;
const SNAPSHOT_VERSION = 5;
const NO_NEWS = Object.freeze({ status: 'disabled', provider: 'none', items: [] });

/** 判断北京时间是否落入交易日定时触发窗口（如 15:30~15:45），且当日尚未完成。 */
export function shouldTriggerScheduledReview(nowMs, cfg, holidays, existingMeta, lastAttempt) {
  if (!cfg?.enabled || cfg.aiConfigured !== true) return false;
  const evidence = tradingDateEvidence([], Array.isArray(holidays) ? holidays : [...(holidays || [])]);
  const parts = getShanghaiTime(nowMs);
  if (tradingDateState(parts.dateStr, evidence) === 'closed') return false;
  const targetMinutes = reviewScheduleMinutes(cfg.scheduleTime ?? DEFAULT_REVIEW_TIME);
  if (targetMinutes == null || parts.minutesOfDay < targetMinutes || parts.minutesOfDay > targetMinutes + SCHEDULE_WINDOW_MINUTES) return false;
  if (existingMeta?.status === 'done' || existingMeta?.status === 'running') return false;
  if (lastAttempt?.scheduledAt || lastAttempt?.trigger === 'scheduled') return false;
  return true;
}

/** 列出已归档复盘日期（降序）。 */
export function listReviewDates(reviewsDir) {
  return readReviewCatalog(reviewsDir).records.map(record => record.reviewDate);
}

/** 根目录不可读由调用方处理，单个日期失效只影响该日期。 */
function readReviewCatalog(reviewsDir) {
  const records = [];
  const unreadableDates = [];
  if (!reviewsDir) return { records, unreadableDates };
  const entries = readArchiveEntry(() => readdirSync(reviewsDir, { withFileTypes: true })) ?? [];
  const dates = entries.filter(d => d.isDirectory() && isBarDate(d.name))
    .map(d => d.name)
    .sort((a, b) => b.localeCompare(a));
  for (const date of dates) {
    try {
      const record = readReviewRecord(reviewsDir, date, { includeMarkdown: false });
      if (record) records.push(record);
    } catch (error) {
      if (error.code !== 'review_archive_unavailable') throw error;
      unreadableDates.push(date);
    }
  }
  return { records, unreadableDates };
}

/** 缺少归档条目是正常状态，存储故障交给复盘调用方处理。 */
function readArchiveEntry(read) {
  try {
    return read();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!error.syscall) throw error;
    throw new AppError(`无法读取盘后复盘归档（${error.code}）`, {
      status: 503, code: 'review_archive_unavailable'
    });
  }
}

function readJson(path) {
  const contents = readArchiveEntry(() => readFileSync(path, 'utf8'));
  if (contents == null) return null;
  try {
    return JSON.parse(contents);
  } catch {
    throw new AppError('盘后复盘归档 JSON 格式无效', { status: 503, code: 'review_archive_unavailable' });
  }
}

function writeJsonAtomic(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** 摘要和详情都要求非空白正文，摘要只读至首个有效字符。 */
function readReviewBody(path, includeMarkdown) {
  const hasText = text => /\S/u.test(text);
  return readArchiveEntry(() => {
    const fd = openSync(path, 'r');
    try {
      if (includeMarkdown) {
        const markdown = readFileSync(fd, 'utf8');
        return hasText(markdown) ? { markdown } : null;
      }
      const chunk = Buffer.alloc(1024);
      const decoder = new StringDecoder('utf8');
      let count;
      while ((count = readSync(fd, chunk)) > 0) {
        if (hasText(decoder.write(chunk.subarray(0, count)))) return { markdown: '' };
      }
      return hasText(decoder.end()) ? { markdown: '' } : null;
    } finally {
      closeSync(fd);
    }
  });
}

/** 读取已发布的报告，并独立返回该日期最近一次运行的状态。 */
export function readReviewRecord(reviewsDir, reviewDate, { includeMarkdown = true } = {}) {
  if (!reviewsDir || !isBarDate(String(reviewDate || ''))) return null;
  const dayDir = join(reviewsDir, reviewDate);
  const pointer = readJson(join(dayDir, 'report.json'));
  const version = /^[0-9a-f-]{36}$/.test(pointer?.version || '') ? pointer.version : '';
  const dir = version ? join(dayDir, 'runs', version) : dayDir;
  const storedMeta = readJson(join(dir, 'meta.json'));
  const mdPath = join(dir, 'review.md');
  const body = readReviewBody(mdPath, includeMarkdown);
  const lastAttempt = readJson(join(dayDir, 'attempt.json')) ?? (storedMeta?.status === 'done' ? null : storedMeta);
  const meta = body ? (storedMeta?.status === 'done' ? storedMeta : { reviewDate, status: 'done' }) : null;
  const bodyError = !body && (version || storedMeta?.status === 'done') ? '复盘正文缺失或为空' : '';
  if (!meta && !lastAttempt && !bodyError) return null;
  return { reviewDate, dir, reviewPath: mdPath, reportVersion: version, meta, lastAttempt, bodyError, markdown: body?.markdown ?? '' };
}

/** 计算近 60 日均线/区间/ATR14，用于给复盘提供客观技术锚点。 */
function computeTechnicalAnchor(list) {
  if (!list.length) return null;
  const closes = list.map(b => b.close);
  const ma = n => closes.length >= n ? +(closes.slice(-n).reduce((s, v) => s + v, 0) / n).toFixed(3) : null;
  const recent20 = list.slice(-20);
  const recent60 = list.slice(-60);
  const trs = [];
  for (let i = Math.max(1, list.length - 14); i < list.length; i++) {
    const cur = list[i];
    const prev = list[i - 1];
    trs.push(Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)));
  }
  return {
    lastBarDate: list.at(-1).date,
    ma5: ma(5),
    ma10: ma(10),
    ma20: ma(20),
    ma60: ma(60),
    low20: recent20.length ? Math.min(...recent20.map(b => b.low)) : null,
    high20: recent20.length ? Math.max(...recent20.map(b => b.high)) : null,
    low60: recent60.length ? Math.min(...recent60.map(b => b.low)) : null,
    high60: recent60.length ? Math.max(...recent60.map(b => b.high)) : null,
    atr14: trs.length ? +(trs.reduce((s, v) => s + v, 0) / trs.length).toFixed(4) : null
  };
}

function isClosingObservation(quote, date) {
  if (quote?.quoteDate !== date || !Number.isFinite(quote.quoteObservedAt)) return false;
  const time = getShanghaiTime(quote.quoteObservedAt);
  return time.dateStr === date && time.minutesOfDay >= 900;
}

/** 价格只能来自该报告日、当前数据域的已核验定稿窗口。 */
function finalizedHistory(store, symbol, date, now, holidays, calendar, benchmarkBars = []) {
  const history = store.readMarketHistory(symbol);
  const raw = history?.raw ?? [];
  const bar = raw.at(-1);
  if (!history?.valid || bar?.date !== date || !hasValidOhlc(bar) ||
      !store.acceptsMarketHistoryRevision(symbol, history.priceRevision, date, now, holidays)) return null;
  const prior = raw.at(-2);
  const prevClose = bar.referencePrevClose > 0 ? bar.referencePrevClose :
    prior && !hasHistoryGap(prior.date, date, calendar) ? prior.close : null;
  const hasFinalAdjusted = history.adjusted?.at(-1)?.date === date;
  const adjustedContinuousBars = hasFinalAdjusted
    ? continuousDailyWindow(history.adjusted, benchmarkBars, holidays).bars
    : [];
  return {
    bar, prevClose, history,
    technicalBars: hasFinalAdjusted ? history.adjusted : raw,
    adjustedContinuousBars
  };
}

function closeChange(close, prevClose) {
  return close > 0 && prevClose > 0 ? +((close / prevClose - 1) * 100).toFixed(2) : null;
}

/** 固定报告所用日 K 的数据域、价格版本、已核验覆盖和长窗缺口。 */
function reportHistoryVersion(history) {
  const version = marketHistoryVersion(history);
  return version && JSON.stringify([history.sourceDomain, version, history.archiveUnavailableThrough ?? null,
    new Set(history.finalizedVendors).size >= 2]);
}

/** 从 SQLite 导出当日完整复盘数据包 snapshot.json。 */
export function buildDailyReviewSnapshot(store, { reviewDate, nowMs = Date.now(), scanSummary = null, marketPause = '', pausedTargets } = {}) {
  const settings = store.settings({ strict: false });
  const holidays = parseHolidays(settings.holidays);
  if (latestCompletedTradingDate(nowMs, holidays) !== reviewDate || getShanghaiTime(nowMs).dateStr !== reviewDate) {
    throw new AppError('仅可从实时库导出今日已定稿的复盘数据', { status: 409, code: 'review_date_unavailable' });
  }
  const checked = store.summarySnapshots({ now: nowMs, pausedTargets });
  const marketSnap = !marketPause && checked.market?.payload?.marketDate === reviewDate &&
    isClosingObservation(checked.market.payload.signal?.levels, reviewDate)
    ? currentMarketSnapshot(checked.market, nowMs, holidays) : null;
  const marketPayload = marketSnap?.payload || null;
  const marketSig = marketPayload?.signal;
  const benchmark = store.readMarketHistory('sh000001');
  const benchmarkBars = benchmark?.valid ? benchmark.raw : [];
  const calendar = tradingDateEvidence(benchmarkBars, holidays);
  const marketVersions = new Map();
  const rememberHistory = (symbol, history) => {
    if (!marketVersions.has(symbol)) marketVersions.set(symbol, reportHistoryVersion(history ?? store.readMarketHistory(symbol)));
  };
  const closingHistory = symbol => {
    const finalized = finalizedHistory(store, symbol, reviewDate, nowMs, holidays, calendar, benchmarkBars);
    if (finalized) rememberHistory(symbol, finalized.history);
    return finalized;
  };
  const rememberSignal = (signal, symbol) => {
    rememberHistory(symbol);
    if (signal.levels?.activeStrategy === 'atr_vol_trend' && !isChandelierExitSignal(signal)) {
      rememberHistory(signal.levels.effectiveStyleBenchmarkCode);
    }
  };
  const marketClose = closingHistory('sh000001');
  const sh = marketPayload?.indices.find(i => i.code === '000001');
  const hasFinalMarket = Boolean(marketClose && marketSig && isClosingObservation(sh, reviewDate) &&
    matchesFinalQuote(sh, marketClose.bar, priceTick('index')) && matchesFinalClose(marketSig.price, sh.price, priceTick('index')));
  const targetSignals = new Map(checked.signals.filter(s => isClosingObservation(s.levels, reviewDate)).map(s => [s.targetKey, s]));
  const radar = currentRadarSnapshot(store.latestRadarSnapshot(), store, nowMs, holidays);
  const radarByCode = new Map((radar?.all ?? []).filter(item => !item.quoteUnverified && isClosingObservation(item, reviewDate))
    .map(item => [item.code, item]));
  const watchlist = store.listWatchlist();

  const indices = (hasFinalMarket ? marketPayload.indices : []).filter(idx => isClosingObservation(idx, reviewDate)).map(idx => ({
    code: idx.code,
    name: idx.name,
    close: idx.price,
    prevClose: idx.prevClose,
    open: idx.open,
    high: idx.high,
    low: idx.low,
    pctChange: idx.pctChange,
    amountYi: idx.amount ? +(idx.amount / 1e8).toFixed(1) : null,
    volumeRatio: idx.volumeRatio,
    amplitude: idx.amplitude,
    quoteDate: idx.quoteDate
  }));

  const etfRadar = RADAR_ETF_POOL.map(meta => {
    const tc = normalizeSymbol(meta.code, 'etf').tencentCode;
    const finalized = closingHistory(tc);
    const observed = radarByCode.get(meta.code);
    const ranked = finalized && matchesFinalClose(observed?.price, finalized.bar.close, priceTick('etf')) ? observed : null;
    const close = finalized?.bar.close ?? null;
    const technicalBars = finalized?.technicalBars ?? [];
    const adjustedClose = technicalBars.at(-1)?.close;
    const ma20 = computeTechnicalAnchor(technicalBars)?.ma20;
    const midLong = analyzeMidLongTrend(finalized?.adjustedContinuousBars ?? []);
    return {
      code: meta.code, name: ranked?.name || meta.label, sector: meta.sector,
      close, pctChange: closeChange(close, finalized?.prevClose), lastDate: finalized?.bar.date ?? null,
      ret5d: ranked?.ret5d ?? closeChange(adjustedClose, technicalBars.at(-6)?.close),
      ret20d: closeChange(adjustedClose, technicalBars.at(-21)?.close), vsMa20Pct: closeChange(adjustedClose, ma20),
      rsrs: ranked?.rsrs ?? null,
      radarScore: ranked?.radarScore ?? null, regimeLabel: ranked?.regimeLabel ?? null,
      ret60d: midLong.ret60d,
      bias20Pct: midLong.bias20Pct,
      dailyTrend: midLong.dailyTrend,
      weeklyTrend: midLong.weeklyTrend,
      monthlyTrend: midLong.monthlyTrend,
      pricePercentile: midLong.pricePercentile,
      percentileWindow: midLong.percentileWindow,
      dailyBarsCount: midLong.dailyBarsCount,
      midLongStage: midLong.midLongStage,
      midLongLabel: midLong.midLongLabel,
      midLongRank: midLong.midLongRank
    };
  }).sort((a, b) => (b.radarScore ?? -1) - (a.radarScore ?? -1));
  const radarCoverage = { poolSize: etfRadar.length, valuedCount: etfRadar.filter(i => i.close != null).length,
    rankedCount: etfRadar.filter(i => i.radarScore != null).length };

  let totalMarketValue = 0;
  let totalCost = 0;
  let hasMissingCost = false;
  const holdings = [];
  const watchlistNonHolding = [];
  const rawWatchMetrics = new Map();

  for (const item of watchlist) {
    const finalized = closingHistory(item.tencentCode);
    const observed = targetSignals.get(item.secid);
    const sig = finalized && matchesFinalClose(observed?.price, finalized.bar.close, priceTick(item.kind)) ? observed : null;
    if (sig) rememberSignal(sig, item.tencentCode);
    const latestPrice = finalized?.bar.close ?? null;
    const prevClose = finalized?.prevClose;
    const { valuationBasisPending, valuationPauseReason, chandelierProtection } = store.holdingRiskStatus(item, nowMs, holidays, finalized?.history);
    const rawTargetPause = pausedTargets instanceof Map ? pausedTargets.get(item.secid) : pausedTargets?.[item.secid];
    const targetPauseReason = typeof rawTargetPause === 'string' ? rawTargetPause.trim() : '';

    const base = {
      code: item.code,
      name: item.name,
      kind: item.kind,
      enabled: Boolean(item.enabled),
      strategy: item.preferredStrategy,
      positionStatus: item.positionStatus,
      close: latestPrice,
      pctChange: closeChange(latestPrice, prevClose),
      quoteDate: finalized?.bar.date ?? null,
      unverifiedClose: !finalized,
      signalAction: sig?.actionLabel || null,
      signalScore: sig?.score ?? null,
      reasons: sig?.reasons || [],
      risks: sig?.risks || [],
      pausedReason: valuationPauseReason || targetPauseReason || (finalized ? '' : '缺少当日已核验定稿日 K'),
      chandelierProtectionStatus: chandelierProtection?.status ?? null,
      stopStage: chandelierProtection?.stopStage ?? null,
      stopEffectivePrice: chandelierProtection?.stopEffectivePrice ?? null,
      technical: finalized ? computeTechnicalAnchor(finalized.technicalBars) : null
    };

    if (item.positionStatus === 'holding') {
      const shares = item.holdingShares ?? null;
      const mv = !valuationBasisPending && latestPrice > 0 && shares > 0 ? +(latestPrice * shares).toFixed(2) : null;
      const costTotal = !valuationBasisPending && item.costPrice > 0 && shares > 0 ? +(item.costPrice * shares).toFixed(2) : null;
      if (mv != null) totalMarketValue += mv;
      if (costTotal != null) totalCost += costTotal;
      else if (item.holdingShares !== 0) hasMissingCost = true;
      const pnlPct = mv != null && costTotal != null ? closeChange(latestPrice, item.costPrice) : null;
      const pnlYuan = mv != null && costTotal != null ? +(mv - costTotal).toFixed(0) : null;
      const todayPnlYuan = mv != null && prevClose > 0 ? +((latestPrice - prevClose) * shares).toFixed(0) : null;
      holdings.push({
        ...base,
        shares: valuationBasisPending ? null : shares,
        costPrice: valuationBasisPending ? null : item.costPrice ?? null,
        valuationBasisPending,
        marketValue: mv != null ? Math.round(mv) : null,
        pnlPct,
        pnlYuan,
        todayPnlYuan
      });
    } else {
      const adjBars = finalized?.adjustedContinuousBars ?? [];
      const adjClose = adjBars.at(-1)?.close ?? null;
      const rawQfqMa20 = adjBars.length >= 20
        ? adjBars.slice(-20).reduce((sum, b) => sum + b.close, 0) / 20
        : null;
      const qfqMa20 = rawQfqMa20 != null ? +rawQfqMa20.toFixed(3) : null;
      const rawDistToMa20Pct = adjClose > 0 && rawQfqMa20 > 0 ? (adjClose / rawQfqMa20 - 1) * 100 : null;
      const distToMa20Pct = rawDistToMa20Pct != null ? +rawDistToMa20Pct.toFixed(2) : null;
      const weekly = analyzeWeeklyTrend(adjBars);
      const targetBuyPrice = item.targetBuyPrice > 0 ? item.targetBuyPrice : null;
      const rawDistToTargetBuyPct = latestPrice > 0 && targetBuyPrice > 0 ? (latestPrice / targetBuyPrice - 1) * 100 : null;
      const distToTargetBuyPct = rawDistToTargetBuyPct != null ? +rawDistToTargetBuyPct.toFixed(2) : null;
      const entry = {
        ...base,
        lastSellPrice: item.lastSellPrice ?? null,
        targetBuyPrice,
        distToTargetBuyPct,
        qfqMa20,
        distToMa20Pct,
        weeklyTrend: weekly.weeklyTrend,
        weeklyBarsCount: weekly.weeklyBarsCount
      };
      rawWatchMetrics.set(entry, { rawDistToTargetBuyPct, rawDistToMa20Pct });
      watchlistNonHolding.push(entry);
    }
  }

  const resonantEtfs = etfRadar
    .filter(e => e.close != null && ['resonance_reasonable', 'pullback_watch'].includes(e.midLongStage))
    .slice()
    .sort(compareMidLongRadarItems)
    .slice(0, 6)
    .map(e => ({
      code: e.code,
      name: e.name,
      sector: e.sector,
      close: e.close,
      pctChange: e.pctChange,
      bias20Pct: e.bias20Pct,
      pricePercentile: e.pricePercentile,
      percentileWindow: e.percentileWindow,
      midLongStage: e.midLongStage,
      midLongLabel: e.midLongLabel
    }));
  const etfEvaluatedCount = etfRadar.filter(e => e.close != null && e.midLongStage && e.midLongStage !== 'insufficient_history').length;
  const tradableKeys = new Set(watchlist.filter(isTradableSymbol).map(w => `${w.kind}:${w.code}`));
  const enabledNonHolding = watchlistNonHolding.filter(w => w.enabled === true);
  const eligibleNonHolding = enabledNonHolding.filter(w =>
    !w.unverifiedClose && !w.pausedReason && w.close > 0 && tradableKeys.has(`${w.kind}:${w.code}`));
  const watchCandidates = eligibleNonHolding
    .map(w => {
      const raw = rawWatchMetrics.get(w) ?? {};
      const triggers = [];
      const FLOAT_EPS = 1e-9;
      if (w.targetBuyPrice > 0 && raw.rawDistToTargetBuyPct != null && raw.rawDistToTargetBuyPct <= 3 + FLOAT_EPS) triggers.push('near_target_buy');
      if (w.weeklyTrend === 'bull' && raw.rawDistToMa20Pct != null &&
          raw.rawDistToMa20Pct >= -3 - FLOAT_EPS && raw.rawDistToMa20Pct <= 3 + FLOAT_EPS) {
        triggers.push('weekly_bull_near_ma20');
      }
      if (!triggers.length) return null;
      return {
        code: w.code,
        name: w.name,
        kind: w.kind,
        positionStatus: w.positionStatus,
        close: w.close,
        targetBuyPrice: w.targetBuyPrice,
        distToTargetBuyPct: w.distToTargetBuyPct,
        qfqMa20: w.qfqMa20,
        distToMa20Pct: w.distToMa20Pct,
        weeklyTrend: w.weeklyTrend,
        triggers
      };
    })
    .filter(Boolean)
    .sort((a, b) =>
      (b.triggers.length - a.triggers.length) ||
      (Number(b.triggers.includes('near_target_buy')) - Number(a.triggers.includes('near_target_buy'))) ||
      (Math.abs(a.distToMa20Pct ?? 999) - Math.abs(b.distToMa20Pct ?? 999)) ||
      a.code.localeCompare(b.code))
    .slice(0, 8);
  const opportunityWatch = {
    coverage: {
      etfEvaluatedCount,
      etfPoolSize: etfRadar.length,
      watchEvaluatedCount: eligibleNonHolding.length,
      watchEnabledNonHoldingCount: enabledNonHolding.length
    },
    resonantEtfs,
    watchCandidates
  };

  const activeHoldings = holdings.filter(h => h.shares > 0 || h.shares === null);
  const valuedCount = activeHoldings.filter(h => h.marketValue != null).length;
  const completeValuation = activeHoldings.length > 0 && valuedCount === activeHoldings.length;
  const canPnl = completeValuation && !hasMissingCost && totalCost > 0;
  const completeDailyPnl = completeValuation && activeHoldings.every(h => h.todayPnlYuan != null);
  for (const h of holdings) {
    h.weightPct = completeValuation && totalMarketValue > 0 && h.marketValue != null
      ? +((h.shares * h.close / totalMarketValue) * 100).toFixed(1) : null;
  }

  const watchSymbols = new Map(watchlist.map(item => [item.secid, item.tencentCode]));
  const todaySignals = store.recentSignals({ limit: 40 })
    .filter(signal => {
      const capturedAt = Date.parse(signal.capturedAt);
      const symbol = signal.targetKey === 'MARKET' ? 'sh000001' : watchSymbols.get(signal.targetKey);
      return Boolean(symbol && signal.levels?.quoteDate === reviewDate && toShanghaiDateStr(signal.capturedAt) === reviewDate &&
        capturedAt <= nowMs && store.acceptsSignalQuote(signal, capturedAt, holidays) &&
        store.acceptsSignalHistory(signal, symbol, capturedAt, holidays, { allowAdvancedLastDate: true }));
    })
    .slice(0, 20)
    .map(s => {
      rememberSignal(s, s.targetKey === 'MARKET' ? 'sh000001' : watchSymbols.get(s.targetKey));
      return {
        capturedAt: s.capturedAt,
        targetName: s.targetName,
        price: s.price,
        pctChange: s.pctChange,
        score: s.score,
        actionLabel: s.actionLabel,
        reasons: (s.reasons || []).slice(0, 2),
        risks: (s.risks || []).slice(0, 2)
      };
    });

  return {
    schemaVersion: SNAPSHOT_VERSION,
    reviewDate,
    generatedAt: new Date(nowMs).toISOString(),
    marketEvidence: { histories: Object.fromEntries(marketVersions), holidays: [...new Set(holidays)].sort() },
    scanSummary,
    hasUnverifiedClose: activeHoldings.some(h => h.unverifiedClose),
    market: {
      finalized: hasFinalMarket,
      capturedAt: hasFinalMarket ? marketSnap.capturedAt : null,
      score: hasFinalMarket ? marketSnap.score : null,
      actionLabel: hasFinalMarket ? marketSig.actionLabel : null,
      summary: hasFinalMarket ? marketSnap.summary : null,
      hmmState: hasFinalMarket ? marketSig.shortTerm?.regime?.label ?? null : null,
      totalAmountYi: hasFinalMarket && marketPayload.totalAmount ? +(marketPayload.totalAmount / 1e8).toFixed(1) : null,
      breadth: !hasFinalMarket ? null
        : (marketPayload.breadth?.estimated !== true &&
           marketPayload.breadth?.coverage?.sh === true && marketPayload.breadth?.coverage?.sz === true)
          ? marketPayload.breadth
          : {
              coverage: {
                sh: Boolean(marketPayload.breadth?.coverage?.sh),
                sz: Boolean(marketPayload.breadth?.coverage?.sz)
              },
              upCount: null, downCount: null, flatCount: null, totalCount: null, upRatio: null
            },
      indices,
      topSectors: hasFinalMarket && marketPayload.sectorQuoteVerified ? (marketPayload.topSectors || []).slice(0, 8) : [],
      bottomSectors: hasFinalMarket && marketPayload.sectorQuoteVerified ? (marketPayload.bottomSectors || []).slice(0, 8) : [],
      support: hasFinalMarket ? marketSig.levels?.support ?? null : null,
      resistance: hasFinalMarket ? marketSig.levels?.resistance ?? null : null,
      ma20: hasFinalMarket ? marketSig.levels?.ma20 ?? null : null
    },
    etfRadar,
    radarCoverage,
    opportunityWatch,
    portfolio: {
      holdingCount: activeHoldings.length,
      valuedCount,
      valuedMarketValue: valuedCount ? Math.round(totalMarketValue) : null,
      totalMarketValue: completeValuation ? Math.round(totalMarketValue) : null,
      totalCost: hasMissingCost || !activeHoldings.length ? null : Math.round(totalCost),
      totalPnlYuan: canPnl ? Math.round(totalMarketValue - totalCost) : null,
      totalPnlPct: canPnl ? +(((totalMarketValue - totalCost) / totalCost) * 100).toFixed(2) : null,
      todayPnlYuan: completeDailyPnl ? activeHoldings.reduce((sum, h) => sum + h.todayPnlYuan, 0) : null,
      hasMissingCost,
      holdings,
      watchlistNonHolding
    },
    todaySignalsVerified: true,
    todaySignals,
    newsContext: NO_NEWS
  };
}
/** 判断复盘锁的持有进程是否存活。无访问权限时保留锁。 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLockPid(contents) {
  try { return Number(JSON.parse(contents)?.pid); } catch { return NaN; }
}

/** 管理盘后行情刷新、AI 请求、报告发布和简报送达。 */
export class DailyReviewService {
  #lifetime = new AbortController();
  #pushes = new Map();

  constructor({ store, scanner, collector, notifier, reviewsDir, now = () => Date.now(),
    withMarketOp = fn => fn(), assertMarketAvailable = () => {}, reviewGenerator = generateDailyReviewWithAI,
    aiFetch, newsFetch, newsProvider, getIntel, getArchive }) {
    this.getIntel = getIntel;
    this.getArchive = getArchive;
    this.store = store;
    this.scanner = scanner;
    this.collector = collector;
    this.notifier = notifier;
    this.reviewsDir = reviewsDir;
    this.now = now;
    this.reviewGenerator = reviewGenerator;
    this.aiFetch = aiFetch;
    this.newsProvider = newsProvider ?? (store
      ? createHithinkNewsProvider(() => store.settings({ strict: false }), () => store.listWatchlist(),
        { client: collector?.hithinkClient, now, fetchImpl: newsFetch })
      : DISABLED_NEWS_PROVIDER);
    this.withMarketOp = withMarketOp;
    this.assertMarketAvailable = assertMarketAvailable;
    this.timer = null;
    this.running = false;
    this.runningDate = null;
    this.runningTrigger = null;
    this.runningStartedAt = null;
    this.activePromise = null;
  }

  get lockFile() {
    return join(this.reviewsDir, '.lock');
  }

  start() {
    if (this.timer || this.#lifetime.signal.aborted) return;
    this.timer = setInterval(() => { void this.checkSchedule(); }, 30_000);
    this.timer.unref?.();
    void this.checkSchedule();
  }

  async stop() {
    this.#lifetime.abort(busyError('复盘服务正在退出，已中止生成'));
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activePromise) {
      await this.activePromise.catch(() => {});
    }
  }

  async checkSchedule() {
    if (this.running || this.#lifetime.signal.aborted) return false;
    try {
      const settings = this.store.settings({ strict: true });
      const cfg = { ...settings.dailyReview, aiConfigured: isDailyReviewAiConfigured(settings) };
      const holidays = parseHolidays(settings.holidays);
      const nowMs = this.now();
      const today = getShanghaiTime(nowMs).dateStr;
      const existing = this.#readRecord(today, { includeMarkdown: false });
      const attempt = existing?.lastAttempt;
      // 已发布正文损坏时可在窗口内修复一次，修复失败仍受当日调度去重保护。
      const publishedBodyLost = existing?.bodyError && (attempt?.status === 'done' ||
        (existing.reportVersion && attempt?.version === existing.reportVersion));
      if (!shouldTriggerScheduledReview(nowMs, cfg, holidays, existing?.meta, publishedBodyLost ? null : attempt)) return false;
      this.startAsync({ date: today, trigger: 'scheduled', force: false, push: cfg.autoPush !== false });
      return true;
    } catch {
      return false;
    }
  }

  /** 控制台的归档摘要失败时仍保留复盘运行状态，让其他功能继续读取状态。 */
  statusSummary(selectedDate = '') {
    const summarize = record => {
      if (!record) return null;
      const { markdown, dir, ...summary } = record;
      return summary;
    };
    const status = {
      today: getShanghaiTime(this.now()).dateStr,
      running: this.running,
      runningDate: this.runningDate,
      runningTrigger: this.runningTrigger,
      runningStartedAt: this.runningStartedAt,
      reviewsDir: this.reviewsDir,
      aiConfigured: isDailyReviewAiConfigured(this.store.settings({ strict: false }))
    };
    try {
      const { records, unreadableDates } = readReviewCatalog(this.reviewsDir);
      const dates = records.slice(0, 30).map(record => record.reviewDate);
      const latest = summarize(this.#normalizeRecord(records[0]));
      const selected = selectedDate === latest?.reviewDate ? latest
        : summarize(this.#normalizeRecord(records.find(record => record.reviewDate === selectedDate)));
      return { ...status, dates, latest, selected, unreadableDates };
    } catch (error) {
      if (error.code !== 'review_archive_unavailable') throw error;
      return { ...status, dates: [], latest: null, selected: null, archiveError: error.message };
    }
  }

  getReview(date = '') {
    const dates = listReviewDates(this.reviewsDir);
    const targetDate = date ? this.#resolveDate(date) : dates[0];
    const record = targetDate ? this.#readRecord(targetDate) : null;
    return {
      running: this.running,
      runningDate: this.runningDate,
      runningStartedAt: this.runningStartedAt,
      reviewsDir: this.reviewsDir,
      dates: dates.slice(0, 60),
      review: record
    };
  }

  /** 异步启动单次复盘并立即返回（不阻塞 HTTP 请求）。 */
  startAsync(options = {}) {
    this.#lifetime.signal.throwIfAborted();
    if (this.running) {
      return { started: false, running: true, reviewDate: this.runningDate, message: `正在执行 ${this.runningDate} 盘后复盘，请稍候` };
    }
    const reviewDate = this.#resolveDate(options.date);
    const existing = readReviewRecord(this.reviewsDir, reviewDate)?.meta;
    if (!options.force && existing?.status === 'done') {
      return { started: false, running: false, reviewDate, alreadyDone: true, message: `${reviewDate} 复盘已存在（如需覆盖请选择重新生成）` };
    }
    this.#startRun({ ...options, reviewDate }).catch(() => {});
    return { started: true, running: true, reviewDate, message: `已启动 ${reviewDate} 盘后复盘（后台独立执行）` };
  }

  /** 等待一次复盘完成，供独立命令或测试调用。 */
  async runNow(options = {}) {
    if (this.running) {
      throw new AppError(`正在执行 ${this.runningDate} 盘后复盘，请稍候`, { status: 409, code: 'review_running' });
    }
    const reviewDate = this.#resolveDate(options.date);
    if (!options.force) {
      const existing = readReviewRecord(this.reviewsDir, reviewDate);
      if (existing?.meta?.status === 'done') return existing;
    }
    return await this.#startRun({ ...options, reviewDate });
  }

  #startRun(options) {
    this.#lifetime.signal.throwIfAborted();
    this.assertMarketAvailable();
    const { reviewDate } = options;
    const settings = this.store.settings({ strict: true });
    const config = resolveAiEndpointConfig({}, settings.llm, settings.dailyReview.model);
    if (!config.baseUrl || !config.apiKey || !config.effectiveModel) {
      throw new AppError('尚未配置 AI API，请先在系统设置填写接口地址、模型与 API Key', { status: 409, code: 'ai_not_configured' });
    }
    const historical = this.#validateGenerationDate(reviewDate, settings);
    const release = this.#acquireCrossProcessLock();
    this.running = true;
    this.runningDate = reviewDate;
    this.runningTrigger = options.trigger || 'manual';
    this.runningStartedAt = new Date(this.now()).toISOString();
    const task = this.#execute(options, settings.dailyReview, config, historical).finally(() => {
      try { release(); } finally {
        this.running = false;
        this.runningDate = null;
        this.runningTrigger = null;
        this.runningStartedAt = null;
        if (this.activePromise === task) this.activePromise = null;
      }
    });
    this.activePromise = task;
    return task;
  }

  /** 原地补推已落盘的简报。 */
  async pushSavedReview(date = '') {
    this.#lifetime.signal.throwIfAborted();
    const dates = listReviewDates(this.reviewsDir);
    const reviewDate = date ? this.#resolveDate(date) : dates[0];
    if (!reviewDate) throw new AppError('暂无可推送的本地复盘记录', { status: 404, code: 'not_found' });
    const rec = readReviewRecord(this.reviewsDir, reviewDate);
    if (!rec || rec.meta?.status !== 'done' || !rec.meta?.brief) {
      throw new AppError(`${reviewDate} 尚无已完成的复盘简报可推送`, { status: 404, code: 'not_found' });
    }
    if (this.running && this.runningDate === reviewDate) {
      throw new AppError('当日复盘正在执行，请完成后再推送', { status: 409, code: 'review_running' });
    }
    const { pushRes, meta } = await this.#pushReport(rec);
    if (!pushRes.sent && !pushRes.alreadyDelivered) {
      throw new AppError(`复盘简报推送失败：${pushRes.error || '未启用任何推送通道'}`, { status: 502, code: 'notify_failed' });
    }
    return { ok: true, reviewDate, channels: pushRes.channels, alreadyDelivered: pushRes.alreadyDelivered === true,
      failed: pushRes.failed || [], error: pushRes.error || '', meta };
  }

  async #pushReport(rec, liveSnapshot = null) {
    const pending = this.#pushes.get(rec.dir);
    if (pending) return await pending;
    const task = this.#sendReport(rec, liveSnapshot).finally(() => this.#pushes.delete(rec.dir));
    this.#pushes.set(rec.dir, task);
    return await task;
  }

  async #sendReport(rec, liveSnapshot) {
    const metaPath = join(rec.dir, 'meta.json');
    const latest = readJson(metaPath) ?? rec.meta;
    if (liveSnapshot || rec.reviewDate === getShanghaiTime(this.now()).dateStr) {
      this.#assertCurrentMarketEvidence(liveSnapshot ?? readJson(join(rec.dir, 'snapshot.json')));
    }
    let pushRes;
    try {
      pushRes = await this.notifier.sendDailyReview({
        reviewDate: rec.reviewDate,
        title: rec.meta.title,
        brief: rec.meta.brief,
        reviewPath: rec.reviewPath,
        deliveredChannels: latest.pushChannels || []
      });
    } catch (error) {
      pushRes = { sent: false, channels: [], failed: [], error: error.message };
    }
    if (pushRes.alreadyDelivered) return { pushRes, meta: latest };
    const meta = {
      ...latest,
      pushed: Boolean(latest.pushed || pushRes.sent),
      pushedAt: pushRes.sent ? new Date(this.now()).toISOString() : latest.pushedAt || null,
      pushChannels: [...new Set([...(latest.pushChannels || []), ...(pushRes.channels || [])])],
      pushFailed: pushRes.failed || [],
      pushError: pushRes.error || ''
    };
    writeJsonAtomic(metaPath, meta);
    return { pushRes, meta };
  }

  /** 当天复盘进入异步处理后，交付前须再次核对同一批已核验行情。 */
  #assertCurrentMarketEvidence(snapshot) {
    const evidence = snapshot?.marketEvidence;
    const holidays = [...new Set(parseHolidays(this.store.settings().holidays))].sort();
    if (!evidence?.histories?.sh000001 || JSON.stringify(evidence.holidays) !== JSON.stringify(holidays) ||
        Object.entries(evidence.histories).some(([symbol, version]) =>
          !version || reportHistoryVersion(this.store.readMarketHistory(symbol)) !== version)) {
      throw new AppError('复盘所用日 K 已更新、失效或缺少版本凭证，请重新生成复盘', { status: 409, code: 'review_market_changed' });
    }
  }

  /** 测试未保存的 AI 设置，沿用保存接口的端点和密钥规则。 */
  async testAi(input = {}) {
    this.#lifetime.signal.throwIfAborted();
    const settings = this.store.settings({ strict: true });
    const draft = input.llm == null ? {} : record(input.llm, '大模型配置');
    const config = resolveAiEndpointConfig(draft, settings.llm, input.model ?? settings.dailyReview.model);
    return await probeDailyReviewAi({ config, signal: this.#lifetime.signal, fetchImpl: this.aiFetch });
  }

  #resolveDate(date) {
    if (!date) return getShanghaiTime(this.now()).dateStr;
    if (!isBarDate(date)) throw new AppError('复盘日期格式无效，请使用 YYYY-MM-DD');
    return date;
  }

  #readRecord(date, options) {
    return this.#normalizeRecord(readReviewRecord(this.reviewsDir, date, options));
  }

  #normalizeRecord(record) {
    if (record?.meta && record.lastAttempt?.version === record.reportVersion && record.lastAttempt.status === 'running') {
      record.lastAttempt = { ...record.lastAttempt, status: 'done' };
    }
    if (record?.lastAttempt?.status === 'running' && this.runningDate !== record.reviewDate && this.#isLockStale()) {
      record.lastAttempt = { ...record.lastAttempt, status: 'failed', error: '上次复盘中断，请重新生成' };
    }
    return record;
  }

  #validateGenerationDate(date, settings) {
    const now = this.now();
    const today = getShanghaiTime(now).dateStr;
    if (date < today) {
      const report = readReviewRecord(this.reviewsDir, date);
      const snapshot = report?.meta && readJson(join(report.dir, 'snapshot.json'));
      if (Number.isInteger(snapshot?.schemaVersion) && snapshot.schemaVersion >= 4 && snapshot.schemaVersion <= SNAPSHOT_VERSION &&
          snapshot.reviewDate === date && snapshot.market?.finalized) {
        return { ...snapshot, schemaVersion: SNAPSHOT_VERSION, newsContext: snapshot.newsContext ?? NO_NEWS };
      }
      throw new AppError('该日期没有已核验的复盘快照，无法重建当时的行情和持仓', { status: 409, code: 'review_snapshot_missing' });
    }
    if (date !== today || latestCompletedTradingDate(now, parseHolidays(settings.holidays)) !== today) {
      throw new AppError('请在交易日 15:05 后生成当天复盘', { status: 409, code: 'review_date_unavailable' });
    }
    return null;
  }

  #acquireCrossProcessLock() {
    mkdirSync(this.reviewsDir, { recursive: true });
    // 先写完整所有权凭证，再以硬链接排他发布。读者不会看见尚未写完的锁。
    const token = randomUUID();
    const prepared = `${this.lockFile}.${token}.tmp`;
    const contents = JSON.stringify({ pid: process.pid, startedAt: this.now(), token });
    writeFileSync(prepared, contents, { flag: 'wx', encoding: 'utf8' });
    const removeIfUnchanged = expected => {
      try {
        if (readFileSync(this.lockFile, 'utf8') === expected) unlinkSync(this.lockFile);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          linkSync(prepared, this.lockFile);
          return () => removeIfUnchanged(contents);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          let prior;
          try { prior = readFileSync(this.lockFile, 'utf8'); }
          catch (readError) { if (readError.code !== 'ENOENT') throw readError; }
          if (attempt === 0 && !isProcessAlive(readLockPid(prior))) {
            if (prior !== undefined) removeIfUnchanged(prior);
            continue;
          }
          throw new AppError('已有其他进程正在执行盘后复盘，请稍候', { status: 409, code: 'review_locked' });
        }
      }
    } finally {
      unlinkSync(prepared);
    }
    throw new AppError('无法获取盘后复盘执行锁', { status: 409, code: 'review_locked' });
  }

  #isLockStale() {
    try {
      const info = JSON.parse(readFileSync(this.lockFile, 'utf8'));
      return !isProcessAlive(Number(info.pid));
    } catch {
      return true;
    }
  }

  /** 重用行情采集入口，使复盘刷新和通道切换遵循相同互斥。 */
  async #refreshClosingData(scanSummary) {
    scanSummary.ran = true;
    if (this.scanner?.scanNow) {
      try {
        const scan = await this.scanner.scanNow({ trigger: 'daily_review' });
        const errors = scan?.errors ?? [];
        scanSummary.scanOk = Boolean(scan?.market && !scan.market.levels?.dataPausedReason && !errors.length);
        for (const issue of errors) scanSummary.warnings.push(`${issue.target || '扫盘'}：${issue.error}`);
      } catch (error) {
        scanSummary.scanOk = false;
        scanSummary.warnings.push(`全量扫盘部分异常：${error.message}`);
      }
    }
    this.#lifetime.signal.throwIfAborted();
    if (this.collector) {
      try {
        const radar = await scanSectorRotationRadar(this.collector, this.store);
        scanSummary.radarOk = radar.rankedCount === radar.poolSize;
        if (!scanSummary.radarOk) scanSummary.warnings.push(`收盘 ETF 榜单覆盖 ${radar.rankedCount}/${radar.poolSize}`);
      } catch (error) {
        scanSummary.radarOk = false;
        scanSummary.warnings.push(`ETF 雷达扫描异常：${error.message}`);
      }
    }
  }

  async #execute({ reviewDate, trigger = 'manual', skipScan = false, push }, cfg, config, historical) {
    const signal = this.#lifetime.signal;
    const shouldPush = push !== undefined ? Boolean(push) : cfg.autoPush !== false;
    const timeoutSeconds = cfg.timeoutSeconds;
    const dayDir = join(this.reviewsDir, reviewDate);
    const version = randomUUID();
    const dir = join(dayDir, 'runs', version);
    const reviewPath = join(dir, 'review.md');
    const attemptPath = join(dayDir, 'attempt.json');
    const startedMs = this.now();
    const startedAt = new Date(startedMs).toISOString();

    mkdirSync(dayDir, { recursive: true });
    const previousAttempt = readReviewRecord(this.reviewsDir, reviewDate, { includeMarkdown: false })?.lastAttempt;
    const scheduledAt = trigger === 'scheduled' ? startedAt : previousAttempt?.scheduledAt ??
      (previousAttempt?.trigger === 'scheduled' ? previousAttempt.startedAt : null);
    const attempt = { reviewDate, trigger, startedAt, version, scheduledAt };
    writeJsonAtomic(attemptPath, { ...attempt, status: 'running' });

    let published = false;
    try {
      const scanSummary = historical?.scanSummary ?? { ran: false, scanOk: null, radarOk: null, warnings: [] };
      const buildSnapshot = () => buildDailyReviewSnapshot(this.store, {
        reviewDate, nowMs: this.now(), scanSummary, marketPause: this.scanner?.marketDataError,
        pausedTargets: this.scanner?.targetDataErrors
      });
      let snapshot = historical ?? buildSnapshot();
      const watches = [...snapshot.portfolio.holdings, ...snapshot.portfolio.watchlistNonHolding];
      if (!historical && !skipScan && (!snapshot.market.finalized || watches.some(item => item.enabled && item.unverifiedClose) ||
          snapshot.radarCoverage.rankedCount < snapshot.radarCoverage.poolSize)) {
        snapshot = await this.withMarketOp(async () => {
          await this.#refreshClosingData(scanSummary);
          return buildSnapshot();
        });
      } else if (!historical && !skipScan && this.collector && snapshot.opportunityWatch?.coverage &&
          snapshot.opportunityWatch.coverage.etfEvaluatedCount < snapshot.opportunityWatch.coverage.etfPoolSize) {
        // 升级首日或仅有旧短窗满榜时，至多补扫一次 18 只 ETF 长窗，不重复扫全量持仓。
        snapshot = await this.withMarketOp(async () => {
          try {
            const radar = await scanSectorRotationRadar(this.collector, this.store);
            scanSummary.radarOk = radar.rankedCount === radar.poolSize;
            if (!scanSummary.radarOk) scanSummary.warnings.push(`收盘 ETF 榜单覆盖 ${radar.rankedCount}/${radar.poolSize}`);
          } catch (error) {
            scanSummary.radarOk = false;
            scanSummary.warnings.push(`ETF 长窗补充异常：${error.message}`);
          }
          return buildSnapshot();
        });
      }
      signal.throwIfAborted();
      if (!snapshot.market.finalized) {
        const reason = this.scanner?.marketDataError || scanSummary.warnings[0];
        throw new AppError(`缺少 ${reviewDate} 已核验的大盘收盘行情，复盘已暂停${reason ? `（${reason}）` : ''}`,
          { status: 409, code: 'review_market_unavailable' });
      }
      const includeExactAmounts = cfg.includeExactAmounts === true;
      // 按采集开始时的新闻来源绑定版本，避免中途启用新闻误伤无新闻复盘。
      const newsClient = !historical && this.newsProvider.id === 'hithink' ? this.collector?.hithinkClient : null;
      const newsEpoch = newsClient?.epoch;
      if (!historical) snapshot = { ...snapshot, ...await this.#research(reviewDate,signal),
        newsContext: await this.#collectNewsContext(reviewDate, signal) };
      signal.throwIfAborted();
      if (newsClient) newsClient.assertEpoch(newsEpoch);
      if (!historical) this.#assertCurrentMarketEvidence(snapshot);
      mkdirSync(dir, { recursive: true });
      writeJsonAtomic(join(dir, 'snapshot.json'), snapshot);
      const result = await this.reviewGenerator({
        config, snapshot, includeExactAmounts,
        timeoutSeconds, signal, fetchImpl: this.aiFetch
      });
      signal.throwIfAborted();
      if (newsClient) newsClient.assertEpoch(newsEpoch);
      if (!historical) this.#assertCurrentMarketEvidence(snapshot);

      writeFileSync(reviewPath, `${result.markdown}\n`, 'utf8');
      const finishedMs = this.now();
      const meta = {
        reviewDate,
        status: 'done',
        trigger,
        startedAt,
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        model: config.effectiveModel,
        amountsRedacted: !includeExactAmounts,
        title: result.title,
        brief: result.brief,
        scanSummary,
        pushed: false,
        pushedAt: null,
        pushChannels: [],
        pushError: '',
        error: ''
      };
      writeJsonAtomic(join(dir, 'meta.json'), meta);
      writeJsonAtomic(join(dayDir, 'report.json'), { version });
      published = true;
      writeJsonAtomic(attemptPath, { ...attempt, status: 'done', finishedAt: meta.finishedAt });
      const record = { reviewDate, dir, reviewPath, reportVersion: version, meta, markdown: result.markdown };
      if (shouldPush && this.notifier?.sendDailyReview) {
        record.meta = (await this.#pushReport(record, historical ? null : snapshot)).meta;
      }
      return record;
    } catch (error) {
      if (published) throw error;
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      const finishedMs = this.now();
      const failMeta = {
        ...attempt,
        status: 'failed',
        trigger,
        startedAt,
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        model: config.effectiveModel,
        pushed: false,
        pushError: '',
        error: sanitizeErrorMessage(error?.message || error, config.apiKey)
      };
      writeJsonAtomic(attemptPath, failMeta);
      if (failMeta.error === error?.message) throw error;
      throw new AppError(failMeta.error, { status: error?.status ?? 500, code: error?.code ?? 'review_failed' });
    }
  }

  /** 可选派生库各自降级。历史重建只沿用冻结文件，禁止补取今天的行业或仓位。 */
  async #research(date,signal) {
    let sectorTrends = null, intradayT0ReplaySummary = null;
    try {
      const trends = this.getIntel?.()?.read(5).sectorTrends;
      if (trends?.tradeDate === date) sectorTrends = { ...trends,
        strong:trends.strong.slice(0,5),weak:trends.weak.slice(0,5) };
    } catch { /* 研判库不可用 */ }
    try {
      const archive = this.getArchive?.();
      if (archive) intradayT0ReplaySummary = await frozenReplaySummary(archive,date,signal);
    } catch { signal.throwIfAborted(); }
    return { sectorTrends,intradayT0ReplaySummary };
  }

  /** 给可选新闻提供器独立的时间预算。提供器忽略取消时复盘仍可继续。 */
  async #collectNewsContext(reviewDate, signal) {
    const htCfg = activeHithinkConfig(this.store?.settings?.({ strict: false }));
    const budgetMs = htCfg ? Math.min(15_000, Math.max(5000, htCfg.timeoutMs)) : 5000;
    const newsSignal = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
    const stop = Promise.withResolvers();
    const onAbort = () => stop.resolve();
    newsSignal.addEventListener('abort', onAbort, { once: true });
    try {
      newsSignal.throwIfAborted();
      const news = await Promise.race([this.newsProvider.fetchNewsContext({ reviewDate, signal: newsSignal }), stop.promise]);
      return sanitizeNewsContext(news ?? { status: 'unavailable', provider: this.newsProvider.id });
    } catch {
      return sanitizeNewsContext({ status: 'unavailable', provider: this.newsProvider.id });
    } finally {
      newsSignal.removeEventListener('abort', onAbort);
    }
  }
}

/** 独立执行仍使用主服务的配置、行情边界和数据目录互斥。 */
async function runDailyReviewCommand() {
  const { values } = parseArgs({ options: {
    date: { type: 'string' }, force: { type: 'boolean' }, 'no-push': { type: 'boolean' }, help: { type: 'boolean' }
  } });
  if (values.help) {
    console.log('node src/dailyReview.js [--date YYYY-MM-DD] [--force] [--no-push]');
    return;
  }
  const { startApp } = await import('./main.js');
  const app = await startApp({ port: 0, autoSchedule: false, autoDailyReview: false });
  const shutdown = () => { void app.close().catch(error => console.error(error.message)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    const record = await app.dailyReview.runNow({ date: values.date, force: values.force, push: values['no-push'] ? false : undefined });
    console.log(record.reviewPath);
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    await app.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDailyReviewCommand().catch(error => { console.error(error.message); process.exitCode = 1; });
}
