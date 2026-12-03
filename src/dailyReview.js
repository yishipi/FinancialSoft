import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AppError, busyError, hasValidOhlc, isBarDate, normalizeSymbol } from './input.js';
import { DEFAULT_REVIEW_TIME, reviewScheduleMinutes, validateAgyCliPath } from './dailyReviewConfig.js';
import { hasHistoryGap } from './market/history.js';
import { currentMarketSnapshot } from './market/snapshot.js';
import { holdingValuationStatus, toShanghaiDateStr } from './positionRisk.js';
import { matchesFinalClose, matchesFinalQuote, priceTick } from './priceBasis.js';
import { currentRadarSnapshot, RADAR_ETF_POOL, scanSectorRotationRadar } from './sectorRadar.js';
import { getShanghaiTime, latestCompletedTradingDate, parseHolidays, tradingDateEvidence, tradingDateState } from './tradingClock.js';

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['title', 'brief', 'markdown'],
  properties: {
    title: { type: 'string' },
    brief: { type: 'string' },
    markdown: { type: 'string' }
  }
};

const SCHEDULE_WINDOW_MINUTES = 15;
const SNAPSHOT_VERSION = 4;
const MAX_CLI_OUTPUT = 512 * 1024;

/** 判断北京时间是否落入交易日定时触发窗口（如 15:30~15:45），且当日尚未完成。 */
export function shouldTriggerScheduledReview(nowMs, cfg, holidays, existingMeta, lastAttempt) {
  if (!cfg?.enabled) return false;
  const evidence = tradingDateEvidence([], Array.isArray(holidays) ? holidays : [...(holidays || [])]);
  const parts = getShanghaiTime(nowMs);
  if (tradingDateState(parts.dateStr, evidence) === 'closed') return false;
  const targetMinutes = reviewScheduleMinutes(cfg.scheduleTime ?? DEFAULT_REVIEW_TIME);
  if (targetMinutes == null || parts.minutesOfDay < targetMinutes || parts.minutesOfDay > targetMinutes + SCHEDULE_WINDOW_MINUTES) return false;
  if (existingMeta?.status === 'done' || existingMeta?.status === 'running') return false;
  if (lastAttempt?.scheduledAt || lastAttempt?.trigger === 'scheduled') return false;
  return true;
}

/** 从 agy --output-format json 的 stdout 中稳健提取 { title, brief, markdown }。 */
export function extractAgyStructuredOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('agy CLI 未返回任何输出');
  const envelope = extractJsonFromText(raw);
  if (envelope && typeof envelope === 'object') {
    if (envelope.status && envelope.status !== 'SUCCESS') {
      throw new Error(envelope.error || `agy CLI 执行状态异常: ${envelope.status}`);
    }
    const structured = envelope.structured_output;
    if (isValidReviewPayload(structured)) return normalizeReviewPayload(structured);
    if (typeof envelope.response === 'string') {
      const parsed = extractJsonFromText(envelope.response);
      if (isValidReviewPayload(parsed)) return normalizeReviewPayload(parsed);
    }
    if (isValidReviewPayload(envelope)) return normalizeReviewPayload(envelope);
  }
  throw new Error('agy CLI 未返回符合结构要求的复盘 JSON');
}

function isValidReviewPayload(obj) {
  return Boolean(
    obj && typeof obj === 'object' &&
    typeof obj.title === 'string' && obj.title.trim() &&
    typeof obj.brief === 'string' && obj.brief.trim() &&
    typeof obj.markdown === 'string' && obj.markdown.trim()
  );
}

function normalizeReviewPayload(obj) {
  return {
    title: obj.title.trim().slice(0, 80),
    brief: obj.brief.trim().slice(0, 650),
    markdown: obj.markdown.trim()
  };
}

function tryParseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function extractJsonFromText(raw) {
  const cleaned = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const direct = tryParseJson(cleaned);
  if (direct) return direct;
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const embedded = tryParseJson(cleaned.slice(start, end + 1));
    if (embedded) return embedded;
    const lines = cleaned.split('\n');
    for (const line of lines.reverse()) {
      const value = tryParseJson(line.trim());
      if (value?.structured_output || value?.response || value?.status || isValidReviewPayload(value)) return value;
    }
    const objectLine = cleaned.search(/^\s*\{/m);
    if (objectLine >= 0 && objectLine < end) return tryParseJson(cleaned.slice(objectLine, end + 1));
  }
  return null;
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
function finalizedHistory(store, symbol, date, now, holidays, calendar) {
  const history = store.readMarketHistory(symbol);
  const raw = history?.raw ?? [];
  const bar = raw.at(-1);
  if (!history?.valid || bar?.date !== date || !hasValidOhlc(bar) ||
      !store.acceptsMarketHistoryRevision(symbol, history.priceRevision, date, now, holidays)) return null;
  const prior = raw.at(-2);
  const prevClose = bar.referencePrevClose > 0 ? bar.referencePrevClose :
    prior && !hasHistoryGap(prior.date, date, calendar) ? prior.close : null;
  return { bar, prevClose, history, technicalBars: history.adjusted?.at(-1)?.date === date ? history.adjusted : raw };
}

function closeChange(close, prevClose) {
  return close > 0 && prevClose > 0 ? +((close / prevClose - 1) * 100).toFixed(2) : null;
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
  const calendar = tradingDateEvidence(benchmark?.valid ? benchmark.raw : [], holidays);
  const marketClose = finalizedHistory(store, 'sh000001', reviewDate, nowMs, holidays, calendar);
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
    const finalized = finalizedHistory(store, tc, reviewDate, nowMs, holidays, calendar);
    const observed = radarByCode.get(meta.code);
    const ranked = finalized && matchesFinalClose(observed?.price, finalized.bar.close, priceTick('etf')) ? observed : null;
    const close = finalized?.bar.close ?? null;
    const technicalBars = finalized?.technicalBars ?? [];
    const adjustedClose = technicalBars.at(-1)?.close;
    const ma20 = computeTechnicalAnchor(technicalBars)?.ma20;
    return {
      code: meta.code, name: ranked?.name || meta.label, sector: meta.sector,
      close, pctChange: closeChange(close, finalized?.prevClose), lastDate: finalized?.bar.date ?? null,
      ret5d: ranked?.ret5d ?? closeChange(adjustedClose, technicalBars.at(-6)?.close),
      ret20d: closeChange(adjustedClose, technicalBars.at(-21)?.close), vsMa20Pct: closeChange(adjustedClose, ma20),
      rsrs: ranked?.rsrs ?? null,
      radarScore: ranked?.radarScore ?? null, regimeLabel: ranked?.regimeLabel ?? null
    };
  }).sort((a, b) => (b.radarScore ?? -1) - (a.radarScore ?? -1));
  const radarCoverage = { poolSize: etfRadar.length, valuedCount: etfRadar.filter(i => i.close != null).length,
    rankedCount: etfRadar.filter(i => i.radarScore != null).length };

  let totalMarketValue = 0;
  let totalCost = 0;
  let hasMissingCost = false;
  const holdings = [];
  const watchlistNonHolding = [];

  for (const item of watchlist) {
    const finalized = finalizedHistory(store, item.tencentCode, reviewDate, nowMs, holidays, calendar);
    const observed = targetSignals.get(item.secid);
    const sig = finalized && matchesFinalClose(observed?.price, finalized.bar.close, priceTick(item.kind)) ? observed : null;
    const latestPrice = finalized?.bar.close ?? null;
    const prevClose = finalized?.prevClose;
    const { valuationBasisPending, valuationPauseReason } = holdingValuationStatus(
      item, finalized?.history ?? store.readMarketHistory(item.tencentCode), reviewDate);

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
      pausedReason: valuationPauseReason || (finalized ? '' : '缺少当日已核验定稿日 K'),
      stopStage: item.stopStage || null,
      stopEffectivePrice: item.stopEffectivePrice ?? null,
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
      watchlistNonHolding.push({
        ...base,
        lastSellPrice: item.lastSellPrice ?? null
      });
    }
  }

  const activeHoldings = holdings.filter(h => h.shares > 0 || h.shares === null);
  const valuedCount = activeHoldings.filter(h => h.marketValue != null).length;
  const completeValuation = activeHoldings.length > 0 && valuedCount === activeHoldings.length;
  const canPnl = completeValuation && !hasMissingCost && totalCost > 0;
  const completeDailyPnl = completeValuation && activeHoldings.every(h => h.todayPnlYuan != null);
  for (const h of holdings) {
    h.weightPct = completeValuation && totalMarketValue > 0 && h.marketValue != null
      ? +((h.shares * h.close / totalMarketValue) * 100).toFixed(1) : null;
  }

  const todaySignals = store.recentSignals({ limit: 40 })
    .filter(s => s.levels?.quoteDate === reviewDate && s.capturedAt && toShanghaiDateStr(s.capturedAt) === reviewDate &&
      Date.parse(s.capturedAt) <= nowMs && store.acceptsSignalQuote(s, Date.parse(s.capturedAt), holidays))
    .slice(0, 20)
    .map(s => ({
      capturedAt: s.capturedAt,
      targetName: s.targetName,
      price: s.price,
      pctChange: s.pctChange,
      score: s.score,
      actionLabel: s.actionLabel,
      reasons: (s.reasons || []).slice(0, 2),
      risks: (s.risks || []).slice(0, 2)
    }));

  return {
    schemaVersion: SNAPSHOT_VERSION,
    reviewDate,
    generatedAt: new Date(nowMs).toISOString(),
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
      breadth: hasFinalMarket ? marketPayload.breadth : null,
      indices,
      topSectors: hasFinalMarket && marketPayload.sectorQuoteVerified ? (marketPayload.topSectors || []).slice(0, 8) : [],
      bottomSectors: hasFinalMarket && marketPayload.sectorQuoteVerified ? (marketPayload.bottomSectors || []).slice(0, 8) : [],
      support: hasFinalMarket ? marketSig.levels?.support ?? null : null,
      resistance: hasFinalMarket ? marketSig.levels?.resistance ?? null : null,
      ma20: hasFinalMarket ? marketSig.levels?.ma20 ?? null : null
    },
    etfRadar,
    radarCoverage,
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
    todaySignals
  };
}

function buildReviewPrompt({ reviewDate, hasPrevReview, allowWebSearch }) {
  const parts = [
    `请基于当前工作目录中的 snapshot.json，完成 ${reviewDate} A 股盘后复盘。`,
    hasPrevReview ? '当前目录同时提供上一交易日复盘 prev_review.md，请顺带对照昨日提示的关键支撑/风险今日是否兑现。' : '',
    allowWebSearch
      ? '允许联网搜索今日 A 股板块涨跌催化、核心新闻与机构观点，用于解释盘面驱动与潜在消息面风险。'
      : '禁止联网，只基于当前目录的本地数据进行客观分析。',
    '硬性要求：1) 所有指数点位、成交额、ETF 涨跌幅和用户持仓盈亏/成本/均线一律以 snapshot.json 为唯一事实源，严禁被网页二手数据覆盖或编造数字。空值表示数据缺失，部分估值不能算全仓占比或总盈亏。todaySignals 仅用于回顾当日信号；2) 禁止修改或删除当前目录任何文件；3) 严格返回符合 JSON Schema 的三个字段：title（<=40字）、brief（300~450字精简简报，含大盘定调+机会+风险+持仓核心提醒，适合手机推送）、markdown（结构化完整盘后复盘正文，含大盘全景、热点与ETF轮动、机会、风险、逐只持仓与仓位集中度诊断，末尾附简短客观免责声明）。'
  ];
  return parts.filter(Boolean).join(' ');
}

/** 先回收整棵进程树，再在系统工具失败时回收直接子进程。 */
async function killProcessTree(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  if (process.platform === 'win32') {
    try {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      const killed = await new Promise(done => {
        killer.once('error', () => done(false));
        killer.once('close', code => done(code === 0));
      });
      if (killed) return;
    } catch {}
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
}

/** 探测和复盘共用本机可执行文件边界、输出上限和退出机制。 */
function captureAgy(cliPath, args, { cwd, signal, timeoutMs, spawnImpl = spawn }) {
  const executable = validateAgyCliPath(cliPath);
  signal?.throwIfAborted();
  return new Promise((done, reject) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawnImpl(executable, args, { cwd, shell: false, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return reject(new AppError(`无法启动 ${executable}：${error.message}`, { status: 502, code: 'cli_unavailable' }));
    }
    let stopError;
    let stopped;
    const stop = error => {
      if (stopError) return;
      stopError = error;
      stopped = killProcessTree(child);
    };
    const abort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(new AppError('agy CLI 执行超时', { status: 504, code: 'cli_timeout' })), timeoutMs);
    timer.unref?.();
    const append = (current, chunk) => {
      if (stopError) return current;
      if (stdout.length + stderr.length + chunk.length <= MAX_CLI_OUTPUT) return current + chunk;
      stop(new AppError('agy CLI 输出超过允许大小', { status: 502, code: 'cli_output_too_large' }));
      return current;
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = append(stderr, chunk); });
    child.once('error', error => {
      stopError ??= new AppError(error.code === 'ENOENT' ? `未找到 ${executable}，请确认已安装 agy 或填写本机绝对路径` : error.message,
        { status: 502, code: 'cli_unavailable' });
    });
    child.once('close', async code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      await stopped;
      if (stopError) reject(stopError);
      else done({ code, stdout, stderr });
    });
    if (signal?.aborted) abort();
  });
}

/** 运行结构化复盘，等待实际进程退出后再完成归档或清理。 */
export async function runAgyCli({ cliPath = 'agy', cwd, schemaPath, prompt, model = '', effort = 'medium', timeoutSeconds = 180, signal, spawnImpl }) {
  const args = ['--output-format', 'json', '--json-schema', schemaPath, '--disable-slash-commands',
    '--effort', effort || 'medium', '--print-timeout', `${timeoutSeconds}s`];
  if (model) args.push('--model', model);
  args.push(`--print=${prompt}`);
  const { code, stdout, stderr } = await captureAgy(cliPath, args, { cwd, signal, timeoutMs: timeoutSeconds * 1000, spawnImpl });
  if (code !== 0) {
    const detail = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 500) || `退出码 ${code}`;
    throw new Error(`agy CLI 执行失败：${detail}`);
  }
  return extractAgyStructuredOutput(stdout);
}

/** 探测本地 CLI 可执行性（--help 轻量检查，不消耗模型额度）。 */
export async function probeAgyCli(cliPath = 'agy', timeoutMs = 8000, { signal, spawnImpl } = {}) {
  const { stdout, stderr, code } = await captureAgy(cliPath, ['--help'], { signal, spawnImpl, timeoutMs });
  const flags = new Set(`${stdout}\n${stderr}`.match(/--[\w-]+/g));
  const required = ['--print', '--json-schema', '--output-format', '--disable-slash-commands', '--effort', '--print-timeout'];
  const missing = required.filter(flag => !flags.has(flag));
  if (code !== 0 || missing.length) {
    const reason = code !== 0 ? `帮助命令退出码 ${code}` : `缺少 ${missing.join(' / ')} 参数`;
    throw new AppError(`"${cliPath}" 不是受支持的 agy CLI（${reason}）`, { status: 400, code: 'cli_invalid' });
  }
  return { ok: true, cliPath, supportsJsonSchema: true };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 极简本地 AI 盘后复盘服务：
 * - 按 reviews/YYYY-MM-DD/ 隔离落盘；
 * - 交易日 15:30 独立触发（先全量扫盘与雷达，再调 agy CLI，复盘完毕推简报）；
 * - 单次触发、跨进程文件锁、超时强杀，与主扫盘/回测彻底隔离。
 */
export class DailyReviewService {
  #lifetime = new AbortController();
  #pushes = new Map();

  constructor({ store, scanner, collector, notifier, reviewsDir, now = () => Date.now(),
    withMarketOp = fn => fn(), cliRunner = runAgyCli, cliProber = probeAgyCli }) {
    this.store = store;
    this.scanner = scanner;
    this.collector = collector;
    this.notifier = notifier;
    this.reviewsDir = reviewsDir;
    this.now = now;
    this.cliRunner = cliRunner;
    this.cliProber = cliProber;
    this.withMarketOp = withMarketOp;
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
      const cfg = settings.dailyReview;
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
      reviewsDir: this.reviewsDir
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

  /** 同步等待一次复盘完成（测试或独立 CLI 脚本调用）。 */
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
    const { reviewDate } = options;
    const settings = this.store.settings({ strict: true });
    if (settings.dailyReview.cliPathError) throw new AppError(settings.dailyReview.cliPathError, { status: 400, code: 'cli_invalid' });
    const historical = this.#validateGenerationDate(reviewDate, settings);
    const release = this.#acquireCrossProcessLock();
    this.running = true;
    this.runningDate = reviewDate;
    this.runningTrigger = options.trigger || 'manual';
    this.runningStartedAt = new Date(this.now()).toISOString();
    const task = this.#execute(options, settings.dailyReview, historical).finally(() => {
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

  /** 原地补推指定日期已落盘的简报（不重跑 CLI）。 */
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
    if (!pushRes.sent) {
      throw new AppError(`复盘简报推送失败：${pushRes.error || '未启用任何推送通道'}`, { status: 502, code: 'notify_failed' });
    }
    return { ok: true, reviewDate, channels: pushRes.channels, failed: pushRes.failed || [], error: pushRes.error || '', meta };
  }

  async #pushReport(rec) {
    const pending = this.#pushes.get(rec.dir);
    if (pending) return await pending;
    const task = this.#sendReport(rec).finally(() => this.#pushes.delete(rec.dir));
    this.#pushes.set(rec.dir, task);
    return await task;
  }

  async #sendReport(rec) {
    let pushRes;
    try {
      pushRes = await this.notifier.sendDailyReview({
        reviewDate: rec.reviewDate,
        title: rec.meta.title,
        brief: rec.meta.brief,
        reviewPath: rec.reviewPath
      });
    } catch (error) {
      pushRes = { sent: false, channels: [], failed: [], error: error.message };
    }
    const metaPath = join(rec.dir, 'meta.json');
    const latest = readJson(metaPath) ?? rec.meta;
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

  async testCli(overridePath = '') {
    this.#lifetime.signal.throwIfAborted();
    const cfg = this.store.settings({ strict: true }).dailyReview;
    if (overridePath === '' && cfg.cliPathError) throw new AppError(cfg.cliPathError, { status: 400, code: 'cli_invalid' });
    const cliPath = validateAgyCliPath(overridePath === '' ? cfg.cliPath : overridePath);
    return await this.cliProber(cliPath, undefined, { signal: this.#lifetime.signal });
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
      if (snapshot?.schemaVersion === SNAPSHOT_VERSION && snapshot.reviewDate === date && snapshot.market?.finalized) return snapshot;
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
          if (attempt === 0 && !isProcessAlive(Number(tryParseJson(prior)?.pid))) {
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

  async #execute({ reviewDate, trigger = 'manual', skipScan = false, push }, cfg, historical) {
    const signal = this.#lifetime.signal;
    const shouldPush = push !== undefined ? Boolean(push) : cfg.autoPush !== false;
    const timeoutSeconds = cfg.timeoutSeconds || 180;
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
      }
      signal.throwIfAborted();
      if (!snapshot.market.finalized) {
        const reason = this.scanner?.marketDataError || scanSummary.warnings[0];
        throw new AppError(`缺少 ${reviewDate} 已核验的大盘收盘行情，复盘已暂停${reason ? `（${reason}）` : ''}`,
          { status: 409, code: 'review_market_unavailable' });
      }
      mkdirSync(dir, { recursive: true });
      writeJsonAtomic(join(dir, 'snapshot.json'), snapshot);

      // 携带上一交易日复盘（供连续复盘对照）
      const previous = readReviewCatalog(this.reviewsDir).records.find(record => record.reviewDate < reviewDate && record.meta);
      let hasPrevReview = false;
      if (previous) {
        try {
          copyFileSync(previous.reviewPath, join(dir, 'prev_review.md'));
          hasPrevReview = true;
        } catch {}
      }

      const schemaPath = join(dir, 'schema.json');
      writeFileSync(schemaPath, JSON.stringify(REVIEW_SCHEMA), 'utf8');
      const prompt = buildReviewPrompt({ reviewDate, hasPrevReview, allowWebSearch: cfg.allowWebSearch !== false });

      const result = await this.cliRunner({
        cliPath: validateAgyCliPath(cfg.cliPath),
        cwd: dir,
        schemaPath,
        prompt,
        model: cfg.model || '',
        effort: cfg.effort || 'medium',
        timeoutSeconds,
        signal
      });
      signal.throwIfAborted();
      if (!isValidReviewPayload(result)) throw new Error('CLI 未返回完整复盘内容');

      writeFileSync(reviewPath, `${result.markdown}\n`, 'utf8');
      const finishedMs = this.now();
      const meta = {
        reviewDate,
        status: 'done',
        trigger,
        startedAt,
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        cliPath: cfg.cliPath || 'agy',
        model: cfg.model || '',
        allowWebSearch: cfg.allowWebSearch !== false,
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
      if (shouldPush && this.notifier?.sendDailyReview) record.meta = (await this.#pushReport(record)).meta;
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
        cliPath: cfg.cliPath || 'agy',
        model: cfg.model || '',
        pushed: false,
        pushError: '',
        error: error?.message || String(error)
      };
      writeJsonAtomic(attemptPath, failMeta);
      throw error;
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
