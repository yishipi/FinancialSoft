// Stage 0 单次现场探测。仅读公开接口和可选会话 Key，无应用、账本、持久缓存或任务注册。
import { ScreenerService } from '../src/screener.js';
import { rankBy } from '../src/screenerFactors.js';
import { dailyTradeState, normalizeTradableSymbol } from '../src/input.js';
import { expectedTradingDates, getShanghaiTime, latestCompletedTradingDate } from '../src/tradingClock.js';
import { STYLE_BENCHMARKS } from '../src/market/styleBenchmark.js';
import { historyCalendarKey } from '../src/market/history.js';
import { DEFAULT_HITHINK_BASE_URL, HithinkClient, activeHithinkConfig } from '../src/market/hithink.js';
import { completedWindow, currentBoard, eligibleQuote } from '../src/market/screenerSources.js';
import { dailySources, nativeGet } from '../src/market/sources.js';
import { matchesFinalClose, priceTick } from '../src/priceBasis.js';

const action = process.argv[2];
const vendors = ['tencent', 'sina'];
const start = Date.now();
const clock = getShanghaiTime(start);
const target = latestCompletedTradingDate(start, []);
const dates = expectedTradingDates(new Date(start - 60 * 86400000).toISOString().slice(0, 10), target);
const officialWindow = time => time.dateStr === target && time.minutesOfDay >= 915 && time.minutesOfDay < 1430;
const traded = bar => dailyTradeState(bar) === 'traded';
const errorType = e => /^[a-z_]{1,60}$/.test(e?.code) ? e.code : 'request_failed';
const elapsed = time => Math.ceil(performance.now() - time);

/** 独立读取一个厂商的原价窗口。允许报告落后日期，绝不把旧柱当成当天。 */
async function vendorWindow(sym, vendor) {
  const before = performance.now();
  const context = { request: { get: (url, { headers }) => nativeGet(url, {
    headers, redirect: 'error', timeout: 5000
  }) } };
  let bars = [], error = null;
  try {
    const rows = await dailySources.find(s => s.id === vendor).bars(context, sym, { mode: 'raw', limit: 32 });
    if (rows.length) bars = completedWindow(rows, { now: Date.now(), holidays: [], requiredDate: rows.at(-1).date });
    if (!bars.length) error = 'invalid_or_empty';
  } catch (e) {
    error = errorType(e);
  }
  return { bars, summary: { at: getShanghaiTime().label, ms: elapsed(before), last: bars.at(-1)?.date ?? null,
    targetTraded: traded(bars.find(b => b.date === target)), error } };
}

/** 逐日查验同一标的的腾讯与新浪四价。历史回查只用于覆盖诊断。 */
export async function observe(sym) {
  const pair = await Promise.all(vendors.map(v => vendorWindow(sym, v)));
  const status = date => {
    const [a, b] = pair.map(p => p.bars.find(bar => bar.date === date));
    if (!traded(a) || !traded(b)) return 'missing';
    return ['open','high','low','close'].every(k => matchesFinalClose(a[k], b[k], priceTick(sym.kind)))
      ? 'matched' : 'conflict';
  };
  const latest = dates.slice(-21);
  const raw = latest.map(d => pair[0].bars.find(b => b.date === d));
  const windowReady = latest.length === 21 && raw.every(traded) && status(target) === 'matched'
    && latest.every(d => status(d) !== 'conflict');
  const report = { code: sym.tencentCode, tencent: pair[0].summary, sina: pair[1].summary,
    recentRawChecks: Object.fromEntries(dates.slice(-5).map(d => [d, status(d)])) };
  // 只有真实通过双源的当日上证可作为本次筛选的临时基准，版本只在进程内有效。
  const snapshot = sym.kind === 'index' && windowReady ? {
    kind: 'index', valid: true, sourceDomain: 'stage0', proofCalendar: historyCalendarKey([]),
    raw, finalizedDate: target, finalizedVendors: vendors, priceRevision: 1
  } : null;
  return { report, snapshot };
}

/** 仅限探针。首次撤权或限流即中止整组，避免上层降级或冷却到期吞掉终止原因。 */
export class ObservedHithink extends HithinkClient {
  calls = [];
  #stop = new AbortController();

  constructor({ read, fetchImpl = fetch, evidence } = {}) {
    super({ fetchImpl });
    this.read = read;
    this.evidence = evidence;
  }

  get signal() { return this.#stop.signal; }

  #cancel(code) {
    this.#stop.abort(Object.assign(new Error(code), { code }));
  }

  // 必须在底层并发队列授予槽位之后检查，排队时的授权不能沿用到发送时。
  async #send(url, options) {
    this.signal.throwIfAborted();
    const key = options.headers['X-api-key'];
    if (new URL(url).origin !== DEFAULT_HITHINK_BASE_URL ||
        (this.read && this.read()?.hithink?.apiKey !== key)) {
      this.#cancel('config_changed');
      this.signal.throwIfAborted();
    }
    const response = await this.fetchImpl(url, options);
    if (response.status === 429) this.#cancel('hithink_rate_limited');
    return response;
  }

  async getData(cfg, path, params, options = {}) {
    const before = performance.now();
    const kind = { 'ths-index-list': 'catalog', snapshot: 'snapshot', 'ths-stock-list': 'members' }[path.split('/').at(-1)] ?? 'daily';
    const log = { kind };
    this.calls.push(log);
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, this.signal]) : this.signal;
      const data = await super.getData(cfg, path, params, { ...options, signal, fetchImpl: this.#send.bind(this) });
      // 在缓存和临时 priceEvidence 分流前只留原价批次，凭据与请求头均不传入。
      if (this.evidence && params?.adjust === 'none' && params.interval === '1d' && params.thscodes)
        this.evidence.hithink.set(params.thscodes, data);
      log.ok = true;
      if (Array.isArray(data?.item)) log.count = data.item.length;
      if (kind === 'snapshot') {
        log.current = currentBoard({ source: 'hithink', batchObservedAt: data?.timestamp }, { now: Date.now(), holidays: [] });
        if (Number.isSafeInteger(data?.timestamp) && data.timestamp > 0 && data.timestamp < 8640000000000000)
          log.time = getShanghaiTime(data.timestamp).label;
      }
      return data;
    } catch (e) {
      // 业务码 4001 由共用客户端识别，HTTP 429 在响应头到达时已终止。
      if (e.code === 'hithink_rate_limited') this.#cancel(e.code);
      log.error = this.signal.reason?.code ?? (options.signal?.aborted ? 'cancelled' : errorType(e));
      throw e;
    } finally {
      log.ms = elapsed(before);
    }
  }
}

/** 每臂使用全新服务。统计真实核验人数，不把榜单截短当作第二次计时。 */
export async function runArm(limit, snapshot, settings, { read, fetchImpl = fetch, evidence } = {}) {
  const client = settings.hithink ? new ObservedHithink({ read, fetchImpl, evidence }) : undefined;
  const service = new ScreenerService({ getSettings: () => settings, getBenchmarkHistory: () => snapshot,
    getSourceDomain: () => 'stage0', isLiveScanBusy: () => false, hithinkClient: client,
    fetchImpl: evidence ? evidence.observe(fetchImpl) : fetchImpl });
  const at = getShanghaiTime().label;
  const before = performance.now();
  try {
    const r = await service.run('uptrend', { limit, force: true }, client?.signal);
    const ms = elapsed(before);
    const now = Date.now();
    const picks = r.verifiedItems;
    if (evidence) Object.assign(evidence, { picks, requiredDate: r.requiredDate, capturedAt: r.capturedAt, now });
    const sameDay = r.requiredDate === target && latestCompletedTradingDate(now, []) === target &&
      picks.every(q => q.verified === true && q.quoteDate === target && eligibleQuote(q, { now, requiredDate: target, holidays: [] }));
    const withinBudget = ms <= 15000 && sameDay && !r.partialBudgetExceeded && !r.candidateBudgetExceeded && !r.pausedForScan;
    // 冲突票可能已被丢弃，无法可靠复原原始前 K 名。禁止把后排递补当成原始通过。
    const top = [...picks, ...r.referenceItems].sort(rankBy('uptrendScore')).slice(0, limit);
    const originalTop = withinBudget && !r.stats.conflictCount && top.length === Math.min(limit, r.stats.qualified)
      ? { available: top.length, verified: top.filter(q => q.verified === true).length } : null;
    return { at, limit, ms, withinBudget, full: withinBudget && picks.length === limit, hithinkCalls: client?.calls,
      candidateScope: r.candidateScope, source: r.actualSource, degraded: r.degraded, benchmarkDegraded: r.benchmarkDegraded,
      rankPages: r.rankPages, missingRankLists: r.missingRankLists, missingChannels: r.missingChannels,
      // 合并候选、报价有效、评分合格和双源定稿分别计数。行业目录总数不作全市场分母。
      channelStats: r.channelStats, quoteDiagnostics: r.quoteDiagnostics, validCandidates: r.stats.unique,
      missingIndustries: r.missingIndustryLists.length, hotSectorDegraded: r.hotSectorDegraded,
      hardChecked: r.stats.hardChecked, hardRejected: r.stats.hardRejected,
      verifiedSources: picks.map(q => ({ secid: q.secid, sources: q.candidateSources })),
      partial: r.partialBudgetExceeded, candidateTimeout: r.candidateBudgetExceeded,
      shortlisted: r.stats.shortlisted, qualified: r.stats.qualified, verified: picks.length, originalTop,
      references: r.referenceOnlyCount, timeoutCount: r.stats.timeoutCount, missingHardFields: r.stats.missingHardFields,
      conflicts: r.stats.conflictCount, missing: r.stats.missingCount,
      codes: picks.map(q => q.secid), throttled: (client?.throttledUntil ?? 0) > now };
  } catch (e) {
    const error = client?.signal.reason?.code ?? errorType(e);
    return { at, limit, ms: elapsed(before), withinBudget: false, full: false, error,
      hithinkCalls: client?.calls, quoteDiagnostics: e.quoteDiagnostics,
      throttled: error === 'hithink_rate_limited' || (client?.throttledUntil ?? 0) > Date.now() };
  }
}

/** 仅保留可比窗口的交集数，区分无可比样本与真实的零重合。 */
export function listOverlap(left, right, size) {
  const members = arm => arm?.withinBudget && !arm.throttled && arm.codes?.length
    ? new Set(arm.codes.slice(0, size)) : null;
  const a = members(left);
  const b = members(right);
  const comparable = Boolean(a && b);
  return { comparable, leftCount: a?.size ?? null, rightCount: b?.size ?? null,
    intersection: comparable ? [...a].filter(code => b.has(code)).length : null };
}

/** --eod 只测落地，--pair 只在当天收盘窗口测两臂，--diagnostic 永不进入准入分母。 */
export async function probe(mode = action) {
  if (!['--eod','--pair','--diagnostic'].includes(mode)) {
    throw new Error('usage');
  }
  const result = { mode, at: clock.label, timezone: 'Asia/Shanghai', target, eligiblePair: false };
  if (mode === '--pair' && !officialWindow(clock)) return { ...result, reason: 'outside_window' };
  if (mode === '--eod' && clock.dateStr !== target) return { ...result, reason: 'not_completed_today' };
  const { snapshot, report } = await observe(STYLE_BENCHMARKS.sh000001);
  result.benchmarkMs = Date.now() - start;
  result.benchmarkReady = !!snapshot;
  result.observations = [report];
  if (mode !== '--pair') {
    for (const code of ['sh600519', 'sz000001']) {
      result.observations.push((await observe(normalizeTradableSymbol(code, 'stock'))).report);
    }
  }
  if (mode === '--eod') return result;
  const apiKey = process.env.HITHINK_FINANCE_API_KEY?.trim();
  const settings = apiKey ? { hithink: { enabled: true, apiKey, baseUrl: DEFAULT_HITHINK_BASE_URL } } : {};
  result.hithinkConfigured = !!activeHithinkConfig(settings);
  if (apiKey && !result.hithinkConfigured) return { ...result, reason: 'invalid_configuration' };
  if (!snapshot) return { ...result, reason: 'no_benchmark' };
  // 固定顺序由日历日期决定，同日重跑不能挑顺序。
  const order = Number(target.slice(-2)) % 2 ? [10, 5] : [5, 10];
  result.arms = [];
  for (const k of order) {
    if (mode === '--pair' && !officialWindow(getShanghaiTime())) return { ...result, reason: 'crossed_window' };
    const arm = await runArm(k, snapshot, settings);
    result.arms.push(arm);
    if (arm.throttled) return { ...result, reason: 'hithink_throttled' };
  }
  result.overlap = listOverlap(result.arms[0], result.arms[1], 5).intersection;
  result.eligiblePair = mode === '--pair' && officialWindow(getShanghaiTime());
  return result;
}

if (import.meta.main) try {
  if (process.argv.length !== 3) throw new Error('usage');
  const report = await probe();
  console.log(JSON.stringify({ ...report, finishedAt: getShanghaiTime().label, elapsedMs: Date.now() - start }, null, 2));
} catch (e) {
  console.error(e.message === 'usage' ? 'node scripts/probe-screener-stage0.mjs --eod | --pair | --diagnostic' : errorType(e));
  process.exitCode = 1;
}
