import { createHash, randomUUID } from 'node:crypto';
import { ScreenerBoards } from './market/screenerBoards.js';
import { AppError, busyError, decimal, integer } from './input.js';
import { getShanghaiTime, latestCompletedTradingDate, parseHolidays, tradingDateEvidence, tradingDateState } from './tradingClock.js';
import { historyCalendarKey, marketHistoryVersion } from './market/history.js';
import { activeHithinkConfig, prefetchHithinkDailyBatch, toThscode } from './market/hithink.js';
import { currentBoard, eligibleQuote, inspectFinalizedCandidate, scoringWindow, screenerSources, tencentBoardCode } from './market/screenerSources.js';
import { evaluateUptrendCandidate, identifySectorLeaders, rankBy, shortlist } from './screenerFactors.js';

function paramsFor(route, input) {
  const { force = route === 'uptrend' ? false : '' } = input;
  if (route === 'uptrend') {
    const {
      minMarketCapYi = 50, minAmountYi = 3, maxBias20Pct = 15, limit = 20, onlyBollV2 = false,
      excludeLossMaking = false, maxPe = null, maxPb = null
    } = input;
    if (typeof force !== 'boolean' || typeof onlyBollV2 !== 'boolean' || typeof excludeLossMaking !== 'boolean') {
      throw new AppError('筛选开关必须是布尔值');
    }
    const optionalLimit = (value, label, range) =>
      value === null || value === undefined || value === '' ? null : decimal(value, label, range);
    return {
      force, onlyBollV2, excludeLossMaking,
      maxPe: optionalLimit(maxPe, '最高 PE', { min: 5, max: 500 }),
      maxPb: optionalLimit(maxPb, '最高 PB', { min: 0.5, max: 50 }),
      limit: integer(limit, '条数', 5, 40),
      minMarketCapYi: decimal(minMarketCapYi, '市值', { min: 0, max: 5000 }),
      minAmountYi: decimal(minAmountYi, '成交额', { min: 0.5, max: 500 }),
      maxBias20Pct: decimal(maxBias20Pct, '最大乖离率', { min: 3, max: 35 })
    };
  }
  if (!['', '0', '1'].includes(force)) throw new AppError('刷新参数无效');
  if (route === 'sectors') {
    const { type = 'industry', sort = 'strength', source = 'auto' } = input;
    if (!['auto', 'eastmoney', 'hithink', 'tencent'].includes(source)) throw new AppError('板块来源无效');
    if (!['industry', 'concept'].includes(type) || !['strength', 'pctChange', 'mainNetInflow', 'upRatio'].includes(sort)) {
      throw new AppError('板块类型或排序无效');
    }
    return { type, sort, source, force: force === '1' };
  }
  const { code = '', limit = '30', source = '' } = input;
  const validCode = source === 'hithink' ? /^\d{6}\.TI$/i.test(code)
    : source === 'tencent' ? tencentBoardCode.test(code)
    : ['', 'eastmoney'].includes(source) && /^BK\d{4,6}$/i.test(code);
  if (typeof code !== 'string' || !validCode || !/^\d+$/.test(limit)) throw new AppError('板块来源、代码或条数无效');
  return { source: source || 'eastmoney', code: code.toUpperCase(), limit: integer(Number(limit), '条数', 5, 60), force: force === '1' };
}

function unavailable(quoteDiagnostics) {
  const reason = !quoteDiagnostics?.requested ? '选股数据暂不可用，请稍后重试'
    : quoteDiagnostics.verification ? '腾讯行情需要验证，暂无可用实时报价'
    : quoteDiagnostics.timeout ? '腾讯批量报价超时，请稍后重试'
    : quoteDiagnostics.network ? '腾讯批量报价请求失败，请稍后重试'
    : quoteDiagnostics.skipped ? '实盘占用或采集超时，未完成报价核验' : '逐股报价失效或未通过核验';
  const error = new AppError(reason, { status: 502, code: 'data_unavailable' });
  if (quoteDiagnostics) error.quoteDiagnostics = quoteDiagnostics;
  throw error;
}

const boundaries = [555, 565, 570, 897, 900, 905, 1440];
function phase(m) {
  return boundaries.find(start => start > m);
}

/** 休市日无盘中阶段切换，统一有效至当日午夜，确保 stamp、validUntil 与 verifiedResult 同源一致。 */
function screenerPhase(clock, holidays) {
  const isClosedDay = tradingDateState(clock.dateStr, tradingDateEvidence([], holidays)) === 'closed';
  return { isClosedDay, nextMinuteOfDay: isClosedDay ? 1440 : phase(clock.minutesOfDay) };
}

/** 每个服务实例只有一个在途任务。仅持有只读回调，调用方断开不会取消共享任务。 */
export class ScreenerService {
  #cache = new Map();
  #pending;
  #boards;

  constructor({ getSettings, getBenchmarkHistory, getSourceDomain, hithinkClient, isLiveScanBusy, now = Date.now, fetchImpl = fetch }) {
    this.#boards = new ScreenerBoards({ hithinkClient, isLiveScanBusy, now });
    Object.assign(this, { getSettings, getBenchmarkHistory, getSourceDomain, hithinkClient, isLiveScanBusy, now, fetchImpl });
  }

  #context() {
    const now = this.now();
    const clock = getShanghaiTime(now);
    const settings = this.getSettings();
    const holidays = parseHolidays(settings.holidays);
    const requiredDate = latestCompletedTradingDate(now, holidays);
    const domain = this.getSourceDomain();
    const calendar = historyCalendarKey(holidays);
    const snapshot = this.getBenchmarkHistory();
    const version = snapshot?.valid && snapshot.sourceDomain === domain && snapshot.proofCalendar === calendar
      ? marketHistoryVersion(snapshot, requiredDate) : null;
    const cfg = activeHithinkConfig(settings);
    const client = this.hithinkClient;
    const epoch = cfg && client ? client.bindConfig(cfg) : client?.epoch;
    const { isClosedDay, nextMinuteOfDay } = screenerPhase(clock, holidays);
    const stamp = JSON.stringify([domain, version, requiredDate, clock.dateStr, nextMinuteOfDay, calendar, epoch, Boolean(cfg)]);
    return { now, settings, cfg, calendar, holidays, requiredDate, stamp, epoch, day: clock.dateStr,
      isClosedDay, nextMinuteOfDay, benchmarkBars: version ? snapshot.raw : [],
      useHithink: Boolean(cfg && client && client.throttledUntil <= now && !this.isLiveScanBusy()) };
  }

  /** 对浏览器仅暴露可比较的上下文，不包含配置或密钥。 */
  contextVersion(stamp = this.#context().stamp) {
    return createHash('sha256').update(stamp).digest('base64url');
  }

  /** 凭证只引用原查询的服务端缓存，强刷、淘汰、换域或报价过期均立即撤销。 */
  verifiedResult(resultId) {
    const entry = [...this.#cache.values()].find(row => row.result.resultId === resultId);
    const ctx = this.#context();
    if (!resultId || !entry || entry.until <= ctx.now || entry.result.screenerContextVersion !== this.contextVersion(ctx.stamp) ||
        !entry.quotes.every(q => q.tradable ? eligibleQuote(q,ctx) : currentBoard(q,ctx))) {
      throw busyError('筛选结果已失效，请重新筛选','screener_result_expired');
    }
    return entry.result;
  }

  /** 仅在最后一个订阅者取消时终止上游请求，其他窗口仍可共享相同查询。 */
  async #subscribe(pending, signal) {
    pending.users++;
    const cancel = () => {
      if (--pending.users || this.#pending !== pending) return;
      this.#pending = null;
      pending.controller.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await pending.task;
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async run(route, input, clientSignal) {
    clientSignal?.throwIfAborted();
    const { force, ...params } = paramsFor(route, input);
    const ctx = this.#context();
    const key = JSON.stringify([route, params, ctx.stamp]);
    if (this.#pending?.key === key) return this.#subscribe(this.#pending, clientSignal);
    const hit = this.#cache.get(key);
    const currentQuotes = (quotes, current) => quotes.every(q => q.tradable ? eligibleQuote(q, current) : currentBoard(q, current));
    if (!force && hit?.until > ctx.now && currentQuotes(hit.quotes, ctx)) return hit.result;
    if (this.#pending) throw busyError('其他选股任务正在运行，请稍后重试', 'screener_busy');
    this.#cache.delete(key);
    const controller = new AbortController();
    const budget = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    const epochSignal = this.hithinkClient?.epochSignal;
    const signal = epochSignal ? AbortSignal.any([budget, epochSignal]) : budget;
    const task = this.#collect(route, params, ctx, signal).then(({ result, quotes }) => {
      const current = this.#context();
      this.hithinkClient?.assertEpoch(ctx.epoch);
      if (current.stamp !== ctx.stamp || !currentQuotes(quotes, current)) {
        throw busyError('行情时段或基准已变化，请重新筛选', 'screener_changed');
      }
      result.actualSource ??= result.source;
      result.missingChannels ??= [];
      result.screenerContextVersion = this.contextVersion(ctx.stamp);
      result.requiredDate = ctx.requiredDate;
      result.capturedAt = new Date(ctx.now).toISOString();
      result.partialBudgetExceeded = signal.aborted;
      const clock = getShanghaiTime(ctx.now);
      const nextPhase = Date.parse(ctx.day + 'T00:00:00+08:00') + ctx.nextMinuteOfDay * 60000;
      let until;
      if (route !== 'uptrend') {
        until = Math.min(nextPhase, ctx.now + 30000);
      } else if (ctx.isClosedDay || clock.minutesOfDay < 555 || clock.minutesOfDay >= 905) {
        // 休市日、盘前、盘后收盘价已固定，有效至下一交易阶段边界（盘前 09:15，盘后/休市当日 24:00）。
        until = nextPhase;
      } else if (clock.minutesOfDay >= 690 && clock.minutesOfDay < 780) {
        // 午休时段（11:30–13:00）报价冻结，有效至下午开盘 13:00。
        until = Math.min(nextPhase, Date.parse(ctx.day + 'T13:00:00+08:00'));
      } else {
        // 交易时段放宽至 5 分钟（与报价新鲜度上限对齐，并受下一阶段边界约束）。
        until = Math.min(nextPhase, ctx.now + 300000);
      }
      // 仅在交易年龄会递增的活跃时段按分钟步进截断；午休（11:30–13:00）交易分钟冻结，免去无效同步循环。
      const isMiddayBreak = clock.minutesOfDay >= 690 && clock.minutesOfDay < 780;
      if (!ctx.isClosedDay && !isMiddayBreak && clock.minutesOfDay >= 555 && clock.minutesOfDay < 900) {
        const firstMinute = (Math.floor(ctx.now / 60000) + 1) * 60000;
        for (let m = firstMinute; m < until; m += 60000) {
          if (!currentQuotes(quotes, { ...ctx, now: m })) {
            until = m;
            break;
          }
        }
      }
      if (until <= current.now) throw busyError('行情已过期，请重新筛选', 'screener_changed');
      result.validUntil = new Date(until).toISOString();
      if (!signal.aborted && !result.candidateBudgetExceeded && !result.pausedForScan && !(result.constituents && !result.items.length)) {
        if (route === 'uptrend') result.resultId = randomUUID();
        if (this.#cache.size >= 40) this.#cache.delete(this.#cache.keys().next().value);
        this.#cache.set(key, { quotes, result, until });
      }
      return result;
    }).catch(error => {
      this.hithinkClient?.assertEpoch(ctx.epoch);
      throw error;
    }).finally(() => {
      if (this.#pending?.task === task) this.#pending = null;
    });
    this.#pending = { key, task, users: 0, controller };
    return this.#subscribe(this.#pending, clientSignal);
  }

  async #collect(route, params, ctx, signal) {
    const sources = screenerSources(this.fetchImpl, signal, ctx);
    if (route === 'sectors') return this.#boards.sectors(params, sources, ctx, signal);
    if (params.source === 'hithink') return this.#boards.members(params, sources, ctx, signal);
    const tencent = params.source === 'tencent';
    const { lists, industry } = params.code
      ? { lists: tencent ? await sources.tencentBoardMembers(params.code) : await sources.stocks(params.code) }
      : await this.#candidates(signal, ctx);
    const { stocks, conflictCount, received = lists.quoteDiagnostics?.requested, conflicts, ...coverage } = lists;
    if (!stocks.length && !conflictCount) unavailable(lists.quoteDiagnostics);
    const stats = { received, unique: stocks.length, conflictCount, missingCount: 0, timeoutCount: 0 };
    if (params.code) {
      return { quotes: stocks, result: { source: params.source, stats, ...coverage, ...identifySectorLeaders(stocks),
        ...(tencent ? { upRatio: null, estimatedUpRatio: null, sampleLabel: '涨幅榜样本中的代表股',
          degraded: true, missingChannels: received > stocks.length ? ['tencent_quotes'] : [] } : {}),
        items: stocks.sort(rankBy('pctChange')).slice(0, params.limit) } };
    }
    const pool = shortlist(stocks, params, stats);
    stats.shortlisted = pool.length;
    const hotSectorDegraded = !industry?.membership.size || !!industry.degraded;
    const ranked = [];
    let completed = 0, receivedWindows = 0;
    await this.#batches(pool, 'qfq', 120, ctx, signal, async (stock, cached) => {
      let qfqBars = cached;
      let window = scoringWindow(qfqBars, stock, ctx);
      if (window.status === 'missing' && !signal.aborted) {
        qfqBars = await sources.daily('tencent', stock, 'qfq', 120);
        window = scoringWindow(qfqBars, stock, ctx);
      }
      if (signal.aborted && !window.bars) return;
      completed++;
      if (qfqBars?.length) receivedWindows++;
      if (window.status === 'conflict') stats.conflictCount++;
      else if (!window.bars) stats.missingCount++;
      else {
        const score = evaluateUptrendCandidate(stock, window.bars, { ...ctx, ...params, hotSectorDegraded });
        if (score && (!params.onlyBollV2 || score.rawBollV2)) ranked.push({ ...score, qfqBars });
      }
    });
    if (pool.length && !receivedWindows && !signal.aborted) unavailable();
    ranked.sort(rankBy('uptrendScore'));
    stats.qualified = ranked.length;
    const verifiedItems = [], referenceItems = [];
    const statuses = new Map();
    // 以排名为序提交核验结果，不按网络完成顺序抢占名额。
    await this.#batches(ranked, 'raw', 5, ctx, signal, async (stock, cached) => {
      const reports = [];
      const add = (vendorId, bars) => reports.push({ vendorId, mode: 'raw', secid: stock.secid, bars });
      if (cached) add('hithink', cached);
      add('tencent', await sources.daily('tencent', stock, 'raw', 5));
      const inspect = () => inspectFinalizedCandidate({ ...ctx, symbol: stock, rawReports: reports,
        qfqBars: stock.qfqBars, liveQuote: stock });
      let verdict = inspect();
      if (verdict.status === 'missing' && verdict.dependencyReady && verdict.validVotes === 1 && !signal.aborted) {
        this.hithinkClient?.assertEpoch(ctx.epoch);
        add('sina', await sources.daily('sina', stock, 'raw', 5));
        verdict = inspect();
      }
      const { status } = verdict;
      statuses.set(stock.secid, status === 'missing' && signal.aborted ? 'budget_skipped' : status);
    }, () => [...statuses.values()].filter(s => s === 'verified').length >= params.limit);
    for (const { rawBollV2, qfqBars, ...stock } of ranked) {
      if (verifiedItems.length >= params.limit) break;
      const status = statuses.get(stock.secid) ?? 'budget_skipped';
      if (status === 'conflict') stats.conflictCount++;
      else if (status === 'verified') verifiedItems.push({ ...stock, verified: true, bollV2Signal: rawBollV2 });
      else {
        if (status === 'missing') stats.missingCount++;
        if (!params.onlyBollV2 && referenceItems.length < params.limit) referenceItems.push({
          ...stock, verified: false, bollV2Signal: null, status: status === 'missing' ? 'unverified_missing_source' : status
        });
      }
    }
    stats.verified = verifiedItems.length;
    stats.timeoutCount = signal.aborted ? pool.length - completed + ranked.filter(s =>
      !statuses.has(s.secid) || statuses.get(s.secid) === 'budget_skipped').length : 0;
    return { quotes: stocks.concat(industry?.quotes ?? []), result: { ...coverage, stats, verifiedItems, referenceItems,
      verifiedCount: verifiedItems.length, referenceOnlyCount: referenceItems.length, conflictCount: stats.conflictCount,
      degraded: lists.degraded || industry?.degraded || stats.missingHardFields > 0,
      missingIndustryLists: industry?.missing ?? [],
      benchmarkDegraded: ctx.benchmarkBars.length < 21 || ranked.some(s => s.rs20Pct == null), hotSectorDegraded: !industry?.membership.size || !!industry.degraded } };
  }

  /** 同一 6.5 秒预算内并发组建行业和市场样本，仅为缺少东财有效报价的身份补价。 */
  async #candidates(signal, ctx) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(6500)]);
    const within = ms => AbortSignal.any([deadline, AbortSignal.timeout(ms)]);
    const sources = screenerSources(this.fetchImpl, deadline, ctx);
    const hot = ctx.useHithink ? this.#boards.hotMembers(ctx, within(4800)).catch(() => null) : null;
    const em = await screenerSources(this.fetchImpl, within(3500), ctx).stocks();
    const check = () => {
      this.hithinkClient?.assertEpoch(ctx.epoch);
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
    };
    check();
    const missingChannels = [];
    const hasEm = !!(em.stocks.length || em.conflictCount);
    let rank, sina = [];
    if (!hasEm) {
      missingChannels.push('eastmoney');
      rank = await screenerSources(this.fetchImpl, within(1500), ctx).tencentRankCandidates();
      check();
      if (!rank.rows.length) {
        missingChannels.push('tencent_rank');
        sina = await screenerSources(this.fetchImpl, within(750), ctx).sinaCodes();
        if (!sina.length) missingChannels.push('sina');
      }
    }
    const industry = await hot;
    check();
    const hasHot = !!industry?.samples.size;
    if (!hasHot) missingChannels.push('hithink');
    const byId = new Map(em.stocks.map(stock => [stock.secid, stock]));
    const market = hasEm ? em.stocks : rank.rows.length ? rank.rows : sina;
    const ids = new Set(market.map(stock => stock.secid));
    const pending = new Map(industry?.samples);
    for (const stock of market) pending.set(stock.secid, stock);
    for (const id of byId.keys()) pending.delete(id);
    for (const id of em.conflicts) pending.delete(id);
    const supplementary = await sources.memberQuotes([...pending.values()], () => !this.isLiveScanBusy());
    check();
    const { quoteDiagnostics } = supplementary;
    if (quoteDiagnostics.valid < quoteDiagnostics.requested) missingChannels.push('tencent_quotes');
    const marketSource = hasEm ? 'eastmoney' : rank.rows.length ? 'tencent_rank' : 'sina';
    const stocks = em.stocks.concat(supplementary.stocks);
    for (const stock of stocks) {
      stock.hotIndustryCodes = industry?.membership.get(stock.secid) ?? [];
      stock.candidateSources = ids.has(stock.secid) ? [marketSource] : [];
      if (industry?.samples.has(stock.secid)) stock.candidateSources.push('hithink');
    }
    const count = (received, unique) => ({ received, unique, selected: unique, truncated: 0 });
    const channelStats = {
      hithink: industry?.stats ?? count(0, 0),
      eastmoney: count(em.rankPages.reduce((n, p) => n + p.validCount, 0), em.stocks.length),
      tencent_rank: count(rank?.rankPages.reduce((n, p) => n + p.validCount, 0) ?? 0, rank?.rows.length ?? 0),
      sina: count(sina.length, sina.length),
      union: count(market.length + (industry?.samples.size ?? 0), pending.size + byId.size)
    };
    const candidateScope = hasEm ? (hasHot ? 'hithink_eastmoney_union' : em.degraded ? 'eastmoney_partial' : 'eastmoney_dual_rank')
      : rank.rows.length ? (hasHot ? 'hithink_hot_sectors_tencent' : 'tencent_rank_fallback')
        : sina.length ? 'sina_amount_top100_degraded' : 'hithink_hot_sectors';
    const actualSource = [hasHot && 'hithink', ids.size && marketSource].filter(Boolean).join('+');
    return { industry, lists: { stocks, candidateScope, channelStats, actualSource, missingChannels,
      quoteDiagnostics, candidateBudgetExceeded: deadline.aborted,
      received: (hasEm ? em.received : channelStats[marketSource].received) + channelStats.hithink.received,
      conflictCount: em.conflictCount + supplementary.conflictCount, sinaCount: sina.length,
      tencentValidCount: quoteDiagnostics.valid, rankPages: hasEm || sina.length ? em.rankPages : rank.rankPages,
      missingRankLists: hasEm ? em.missingRankLists : sina.length ? ['ret60d_top200'] : rank.missingRankLists,
      degraded: !hasEm || em.degraded || (ctx.useHithink && !hasHot) || quoteDiagnostics.valid < quoteDiagnostics.requested
    } };
  }

  /** 每次最多预取两批，直连补齐并发不超过六。每组重新检查实盘占用及配置版本。 */
  async #batches(items, mode, limit, ctx, signal, visit, done = () => false) {
    const client = this.hithinkClient;
    for (let i = 0; i < items.length && !signal.aborted && !done(); i += 20) {
      const group = items.slice(i, i + 20);
      client?.assertEpoch(ctx.epoch);
      const use = ctx.useHithink && !this.isLiveScanBusy() && client.throttledUntil <= this.now();
      const priceEvidence = mode === 'raw' ? new Map() : null;
      if (use) await prefetchHithinkDailyBatch(group, ctx.settings, {
        client, signal, priceEvidence, requiredDate: ctx.requiredDate, priority: 'low', day: ctx.day, now: this.now, modes: [mode], limit
      }).catch(error => { if (!signal.aborted) throw error; });
      for (let j = 0; j < group.length && !signal.aborted && !done(); j += 6) {
        client?.assertEpoch(ctx.epoch);
        await Promise.all(group.slice(j, j + 6).map(stock => visit(stock, use
          ? priceEvidence?.get(toThscode(stock)) ?? client.getCachedDaily(toThscode(stock), mode, ctx.day, limit, ctx.epoch, ctx.requiredDate, mode === 'qfq' ? 65 : 1) : null)));
      }
    }
    client?.assertEpoch(ctx.epoch);
  }
}
