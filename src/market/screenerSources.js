import { AppError, MARKET_VERIFICATION_REQUIRED, dailyTradeState, hasValidDailyVolume, hasValidOhlc, isBarDate, isTradableSymbol, normalizeTradableSymbol } from '../input.js';
import { elapsedTradingMinutes, filterCompletedDailyBars, getShanghaiTime, isMarketObservationCurrent, isMarketQuoteCurrent, isQuoteTradePending, tradingDateEvidence, tradingDateState } from '../tradingClock.js';
import { hasConsistentAdjustedOhlc, priceTick } from '../priceBasis.js';
import { alignLatestDailyBar, parseTencentQuotePayload } from '../marketData.js';
import { getExchangeLimitPrices } from './exchangeRules.js';
import { dailyContinuity } from './replay.js';
import { quotePricesConsistent } from './quote.js';
import { dailySources, eastmoneySecurityId, EM_HEADERS, nativeGet, QQ_HEADERS, readApiResponse, SINA_HEADERS, toNum } from './sources.js';

export const tencentBoardCode = /^PT\d{6,10}$/i;
const STOCK_FIELDS = 'f12,f13,f14,f2,f3,f5,f6,f8,f9,f10,f15,f16,f17,f18,f20,f23,f24,f25,f62,f100,f124';
const BOARD_FIELDS = 'f12,f14,f3,f62,f104,f105,f128,f136,f140,f141,f124';
const label = x => typeof x === 'string' && !/^(?:-+|n\/a|null|\d+)$|�/i.test(x.trim()) ? x.trim() : '';
const timestamp = value => {
  const n = toNum(value);
  return Number.isInteger(n) && n > 0 && n < 1e10 ? n * 1000 : null;
};

/** 板块分类与个股身份分开解析，缺失的广度和资金流不参与打分。 */
function board(row, type, qq) {
  const name = label(qq ? row?.name : row?.f14);
  const code = String((qq ? row?.code : row?.f12) ?? '').toUpperCase();
  if (!name || !(qq ? /^[A-Z0-9_]+$/ : /^BK\d{4,6}$/).test(code)) return null;
  const [up, total] = qq ? String(row.zgb).split('/').map(toNum) : [toNum(row.f104)];
  const down = qq ? (total != null && up != null ? total - up : null) : toNum(row.f105);
  const flow = toNum(qq ? row.zljlr : row.f62);
  return {
    type, code, name, source: qq ? 'tencent' : 'eastmoney', drilldownSupported: !qq || tencentBoardCode.test(code),
    quoteObservedAt: qq ? null : timestamp(row.f124),
    pctChange: toNum(qq ? row.zdf : row.f3), mainNetInflow: flow == null ? null : flow * (qq ? 10000 : 1),
    upRatio: up != null && down != null && up >= 0 && down >= 0 && up + down > 0 ? up * 100 / (up + down) : null,
    leaderName: label(qq ? row.lzg?.name : row.f128), leaderPctChange: toNum(qq ? row.lzg?.zdf : row.f136)
  };
}

export function currentBoard(board, ctx) {
  if (board.source === 'tencent') return true; // 腾讯榜没有逐板块时戳，仅作分类参考。
  if (!['eastmoney', 'hithink'].includes(board.source)) return false;
  const quoteObservedAt = board.source === 'hithink' ? board.batchObservedAt : board.quoteObservedAt;
  if (!Number.isSafeInteger(quoteObservedAt) || quoteObservedAt <= 0 || quoteObservedAt > ctx.now + 60000) return false;
  const quoteDate = getShanghaiTime(quoteObservedAt).dateStr;
  return isMarketObservationCurrent({ quoteDate, quoteObservedAt }, ctx.now, ctx.holidays);
}

export function eligibleQuote(q, { now, holidays, requiredDate }) {
  if (!isMarketQuoteCurrent(q, now, holidays) || q.quoteDate < requiredDate || isQuoteTradePending(q)) return false;
  if (q.quoteDate === requiredDate) return true;
  const clock = getShanghaiTime(now);
  const observed = getShanghaiTime(q.quoteObservedAt).minutesOfDay;
  const trading = m => (m >= 570 && m < 897) || (m >= 900 && m < 905);
  return q.quoteDate === clock.dateStr && trading(clock.minutesOfDay) && trading(observed);
}

/** 入口先校验沪深市场、交易资格和限价，排行榜的防追板条件另行处理。 */
export function parseStock(row, ctx) {
  const name = label(row?.f14);
  if (!name || ![0, 1, '0', '1'].includes(row.f13)) return null;
  const id = eastmoneySecurityId(row.f13, row.f12);
  if (!id) return null;
  let sym;
  try { sym = normalizeTradableSymbol(id, 'stock'); } catch { return null; }
  const quoteObservedAt = timestamp(row.f124);
  if (!quoteObservedAt) return null;
  const q = {
    ...sym, name, quoteObservedAt, quoteDate: getShanghaiTime(quoteObservedAt).dateStr, tradable: true,
    price: toNum(row.f2), open: toNum(row.f17), high: toNum(row.f15), low: toNum(row.f16), prevClose: toNum(row.f18),
    pctChange: toNum(row.f3), volume: toNum(row.f5), amount: toNum(row.f6), turnoverRate: toNum(row.f8),
    peDynamic: toNum(row.f9), pb: toNum(row.f23), valuationSource: 'eastmoney', volumeUnit: 'lot',
    volumeRatio: toNum(row.f10), marketCap: toNum(row.f20), ret60d: toNum(row.f24),
    mainNetInflow: toNum(row.f62), industry: label(row.f100)
  };
  return checkedStock(q, sym, ctx);
}

function checkedStock(q, sym, ctx) {
  if (!q.name || !['SH', 'SZ'].includes(sym.market) || !isTradableSymbol(q)) return null;
  if (!(q.price > 0 && q.prevClose > 0 && q.volume > 0 && q.open > 0 && q.high > 0 && q.low > 0 && q.amount > 0) ||
      q.pctChange == null || !eligibleQuote(q, ctx) || !quotePricesConsistent(q, sym)) return null;
  const limits = getExchangeLimitPrices(q.prevClose, sym.code, sym.kind, q.quoteDate);
  if (!Number.isFinite(limits?.limitUp)) return null;
  return { ...q, limitUp: limits.limitUp, marketCap: q.marketCap > 0 ? q.marketCap : null,
    turnoverRate: q.turnoverRate != null && q.turnoverRate >= 0 ? q.turnoverRate : null,
    peDynamic: Number.isFinite(q.peDynamic) ? q.peDynamic : null,
    pb: Number.isFinite(q.pb) ? q.pb : null,
    valuationSource: q.valuationSource ?? (q.source === 'tencent' ? 'tencent' : 'eastmoney') };
}

export function mergeStocks(rows, ctx) {
  return mergeQuotes(rows.map(row => parseStock(row, ctx)).filter(Boolean));
}

function mergeQuotes(quotes) {
  const latest = new Map(), conflicts = new Set();
  for (const q of quotes) {
    const old = latest.get(q.secid);
    if (!old || old.quoteObservedAt < q.quoteObservedAt) {
      latest.set(q.secid, q);
      conflicts.delete(q.secid);
    } else if (old.quoteObservedAt === q.quoteObservedAt &&
        ['open', 'high', 'low', 'price', 'prevClose'].some(k => q[k] !== old[k])) conflicts.add(q.secid);
  }
  for (const id of conflicts) latest.delete(id);
  return { stocks: [...latest.values()], conflictCount: conflicts.size, conflicts };
}

// 新浪仅给出候选代码及排序，不将其盘中价格或名称带入腾讯快照。
async function sinaCandidates(context, ctx) {
  const url = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=100&sort=amount&asc=0&node=hs_a';
  const { data } = await readApiResponse(context, url, SINA_HEADERS,
    async res => JSON.parse(new TextDecoder('gbk').decode(await res.body())));
  if (!Array.isArray(data) || !data.length || data.length > 100) return [];
  const clock = getShanghaiTime(ctx.now);
  const trading = clock.minutesOfDay >= 555 && tradingDateState(clock.dateStr, tradingDateEvidence([], ctx.holidays)) !== 'closed';
  const expectedDate = trading ? clock.dateStr : ctx.requiredDate;
  const symbols = new Map();
  let lastAmount = Infinity, latestMinute = null;
  for (const row of data) {
    const amount = toNum(row?.amount);
    if (!(amount > 0 && amount <= lastAmount) || !/^(sh|sz)\d{6}$/.test(row?.symbol) ||
        (row.code != null && row.code !== row.symbol.slice(2)) || symbols.has(row.symbol)) return [];
    // ticktime 通常只有时分秒，不能补上今天作为名单日期。
    const stamp = row.ticktime;
    if (row.date != null && row.date !== expectedDate) return [];
    if (stamp != null && !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(stamp)) return [];
    if (stamp != null) {
      const [hour, minute] = stamp.split(':').map(Number);
      latestMinute = Math.max(latestMinute ?? 0, hour * 60 + minute);
    }
    const sym = normalizeTradableSymbol(row.symbol, 'stock');
    if (sym.tencentCode !== row.symbol) return [];
    symbols.set(row.symbol, sym);
    lastAmount = amount;
  }
  // 名单时间只用于排除明显滞后的整榜，逐股时效仍由腾讯独立核验。
  if (latestMinute != null) {
    const expectedMinute = trading ? clock.minutesOfDay : 900;
    if (latestMinute > expectedMinute + 1 || elapsedTradingMinutes(expectedMinute) - elapsedTradingMinutes(latestMinute) > 5) return [];
  }
  return [...symbols.values()];
}

/** 腾讯排名只提供身份与百分数参考。前 60 名不代表全板块，资金字段单位不明时不采用。 */
function rankSymbol(row) {
  const code = String(row?.code ?? '').toLowerCase();
  if (!/^(sh|sz)\d{6}$/.test(code)) return null;
  try {
    const sym = normalizeTradableSymbol(code, 'stock');
    if (sym.tencentCode !== code) return null;
    return { ...sym, ret60d: toNum(row.zdf_d60), mainNetInflow: null };
  } catch { return null; }
}

/** 每批仅接受本批请求的键。腾讯验证或网络异常只影响本批，绝不修改主行情状态。 */
async function fetchTencentBatchStocks(context, symbols, ctx, signal, canContinue = () => true) {
  const quotes = [];
  const failures = { verification: 0, timeout: 0, network: 0, invalid: 0 };
  let batches = 0, attempted = 0;
  for (let i = 0; i < symbols.length && !signal.aborted; i += 40) {
    if (!canContinue()) break;
    const chunk = new Map(symbols.slice(i, i + 40).map(sym => [sym.tencentCode, sym]));
    const url = 'https://qt.gtimg.cn/q=' + [...chunk.keys()].join(',');
    batches++;
    attempted += chunk.size;
    const res = await readApiResponse(context, url, QQ_HEADERS, async response => {
      const text = new TextDecoder('gbk').decode(await response.body());
      if (/^\s*<|waf\.tencent\./i.test(text)) {
        throw new AppError('腾讯行情需要验证', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
      }
      return text;
    }).catch(error => {
      if (error.code === MARKET_VERIFICATION_REQUIRED) failures.verification++;
      else if (signal.aborted || error.name === 'TimeoutError') failures.timeout++;
      else failures.network++;
      return null;
    });
    if (!res) continue;
    if (!res.ok) { failures.network++; continue; }
    const valid = new Set();
    for (const [, key, payload] of res.data.matchAll(/(?:^|[;\s])v_((?:sh|sz)\d{6})="([^"]*)"/g)) {
      const sym = chunk.get(key);
      if (!sym) continue;
      const q = parseTencentQuotePayload(payload, '', sym.code, 'stock');
      if (!q || !(q.prevClose > 0)) continue;
      const stock = checkedStock({
        ...sym, ...q, source: 'tencent', valuationSource: 'tencent', name: label(q.name), tradable: true,
        pctChange: (q.price / q.prevClose - 1) * 100, industry: '', ret60d: sym.ret60d ?? null,
        marketCap: q.totalMarketCap
      }, sym, ctx);
      if (stock) { quotes.push(stock); valid.add(key); }
    }
    failures.invalid += chunk.size - valid.size;
  }
  const result = mergeQuotes(quotes);
  const quoteDiagnostics = { requested: symbols.length, batches, attempted, valid: result.stocks.length,
    skipped: symbols.length - attempted, ...failures };
  return { ...result, quoteDiagnostics };
}

/** 各页先验时效和身份，再合并，避免 HTTP 成功掩盖整页过期。 */
async function union(jobs, parse) {
  const pages = await Promise.all(jobs.map(async ([id, job]) => {
    const rows = await job.catch(() => []);
    const items = rows.map(parse).filter(Boolean);
    return { id, rawCount: rows.length, validCount: items.length, items };
  }));
  const missingRankLists = pages.filter(p => !p.validCount).map(p => p.id);
  return { rows: pages.flatMap(p => p.items), rankPages: pages.map(({ items, ...counts }) => counts),
    missingRankLists, degraded: missingRankLists.length > 0 };
}

/** 请求上下文无浏览器、账本和行情引擎状态，仅复用供应商的协议解析。 */
export function screenerSources(fetchImpl, signal, ctx) {
  const context = { request: { get(url, { headers }) {
    signal.throwIfAborted();
    return nativeGet(url, { headers, timeout: 5000, redirect: 'error', signal, fetchImpl });
  } } };
  async function list(fs, fid, pz, pn = 1, fields = STOCK_FIELDS) {
    const params = new URLSearchParams({ fs, fid, pn, pz, fields, po: 1, np: 1, fltt: 2, invt: 2 });
    const res = await readApiResponse(context, 'https://push2.eastmoney.com/api/qt/clist/get?' + params, EM_HEADERS);
    const rows = res.data?.data?.diff;
    return Array.isArray(rows) ? rows : [];
  }
  async function rank(boardCode, sort, count) {
    const params = new URLSearchParams({ board_code: boardCode, sort_type: sort, direct: 'down', offset: 0, count });
    const res = await readApiResponse(context, 'https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList?' + params, QQ_HEADERS);
    const rows = res.data?.data?.rank_list;
    if ((res.data?.code ?? 0) !== 0 || !Array.isArray(rows) || rows.length > count) return [];
    return rows;
  }
  return {
    async tencentBoardMembers(code) {
      if (!tencentBoardCode.test(code)) throw new AppError('腾讯板块代码无效');
      const rows = await rank(code.toLowerCase(), 'priceRatio', 60).catch(() => []);
      const symbols = new Map();
      for (const row of rows) {
        const sym = rankSymbol(row);
        if (sym) symbols.set(sym.secid, sym);
      }
      if (!symbols.size) throw new AppError('腾讯板块成分榜暂不可用', { status: 502, code: 'data_unavailable' });
      return fetchTencentBatchStocks(context, [...symbols.values()], ctx, signal);
    },
    async tencentRankCandidates() {
      const ranks = await union(['turnover','priceRatio'].map(sort => [sort, rank('aStock', sort, 100)]), rankSymbol);
      return { ...ranks, rows: [...new Map(ranks.rows.map(sym => [sym.secid, sym])).values()] };
    },
    sinaCodes() {
      return sinaCandidates(context, ctx).catch(() => []);
    },
    async eastmoneyBoards(type) {
      const fs = 'm:90 t:' + (type === 'industry' ? 2 : 3) + ' f:!50';
      const { rows, ...coverage } = await union([
        ['pct_page1', list(fs, 'f3', 100, 1, BOARD_FIELDS)], ['flow_page1', list(fs, 'f62', 100, 1, BOARD_FIELDS)]
      ], row => {
        const b = board(row, type, false);
        return b?.pctChange != null && b.quoteObservedAt && currentBoard(b, ctx) ? b : null;
      });
      const items = new Map();
      for (const b of rows) {
        if (!items.has(b.code) || b.quoteObservedAt > items.get(b.code).quoteObservedAt) items.set(b.code, b);
      }
      return { ...coverage, items: [...items.values()], source: 'eastmoney' };
    },
    async tencentBoards(type) {
      const items = new Map();
      const params = new URLSearchParams({ board_type: type === 'industry' ? 'hy' : 'gn', sort_type: 'priceRatio', direct: 'down', offset: 0, count: 100 });
      const res = await readApiResponse(context, 'https://proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank?' + params, QQ_HEADERS).catch(() => null);
      const qq = res?.data?.data?.rank_list;
      if (Array.isArray(qq)) for (const row of qq) {
        const b = board(row, type, true);
        if (b && b.pctChange != null) items.set(b.code, b);
      }
      return { items: [...items.values()], source: 'tencent', degraded: true };
    },
    memberQuotes(symbols, canContinue) {
      return fetchTencentBatchStocks(context, symbols, ctx, signal, canContinue);
    },
    async stocks(code) {
      const fs = code ? 'b:' + code : 'm:0 t:6,m:0 t:80,m:1 t:2,m:1 t:23';
      const { rows, ...coverage } = await union(code ? [
        ['pct_page1', list(fs, 'f3', 60)], ['amount_page1', list(fs, 'f6', 20)], ['flow_page1', list(fs, 'f62', 20)]
      ] : [
        ['ret60d_page1', list(fs, 'f24', 100)], ['ret60d_page2', list(fs, 'f24', 100, 2)], ['amount_page1', list(fs, 'f6', 100)]
      ], row => parseStock(row, ctx));
      return { ...coverage, ...mergeQuotes(rows), received: coverage.rankPages.reduce((n, p) => n + p.rawCount, 0) };
    },
    async sinaSample() {
      const symbols = await sinaCandidates(context, ctx).catch(() => []);
      const result = await fetchTencentBatchStocks(context, symbols, ctx, signal);
      return { ...result, received: symbols.length, degraded: true, candidateScope: 'sina_amount_top100_degraded',
        missingRankLists: ['ret60d_top200'], sinaCount: symbols.length, tencentValidCount: result.stocks.length };
    },
    async daily(vendor, symbol, mode, limit) {
      signal.throwIfAborted();
      const source = dailySources.find(s => s.id === vendor);
      return source.bars(context, symbol, { mode, limit }).catch(() => []);
    }
  };
}

/** 先整窗检查，再去掉当日临时柱。被检查的日期不能自行证明开市。 */
export function completedWindow(bars, ctx) {
  const evidence = tradingDateEvidence([], ctx.holidays);
  const today = getShanghaiTime(ctx.now).dateStr;
  if (!Array.isArray(bars) || bars.some((b, i) => !isBarDate(b?.date) || b.date > today ||
      tradingDateState(b.date, evidence) === 'closed' || (i && b.date <= bars[i - 1].date) ||
      !hasValidOhlc(b) || !hasValidDailyVolume(b))) return [];
  const completed = filterCompletedDailyBars(bars, ctx.now);
  return completed.at(-1)?.date === ctx.requiredDate ? completed : [];
}

export function scoringWindow(qfqBars, quote, ctx) {
  const completed = completedWindow(qfqBars, ctx);
  if (!completed.length || !eligibleQuote(quote, ctx)) return { status: 'missing' };
  const finalized = quote.quoteDate === ctx.requiredDate;
  // 历史日 K 成交量统一以手计量；腾讯科创板 688 盘中报价为股，需换算为手避免盘中量比放大 100 倍。
  const normalizedQuote = !finalized && quote.volumeUnit === 'share' && Number.isFinite(quote.volume) && quote.volume > 0
    ? { ...quote, volume: quote.volume / 100 }
    : quote;
  const result = alignLatestDailyBar(completed, normalizedQuote, { kind: quote.kind, finalized });
  if (!result.aligned) return { status: 'conflict' };
  const start = dailyContinuity(result.bars, tradingDateEvidence(ctx.benchmarkBars, ctx.holidays)).at(-1);
  const bars = result.bars.slice(start).slice(-120);
  if (bars.length < 65 || bars.slice(-30).some(b => dailyTradeState(b) === 'unknown') ||
      dailyTradeState(bars.at(-1)) !== 'traded') return { status: 'missing' };
  return { status: 'ready', bars, finalized };
}

/** 两个独立 raw 生产者投票。前复权只用于口径核对，不能补足原价票数。 */
export function inspectFinalizedCandidate({ symbol, rawReports, qfqBars, liveQuote, kind = 'stock', ...ctx }) {
  const votes = new Set();
  let dependencyReady = false;
  const verdict = status => ({ status, validVotes: votes.size, dependencyReady });
  const adjusted = completedWindow(qfqBars, ctx).at(-1);
  const same = (a, b) => Math.abs(a - b) <= priceTick(kind) / 2 + 1e-8;
  const matches = (a, b) => ['open', 'high', 'low', 'close'].every(k => same(a[k], b[k]));
  const sameDay = liveQuote.quoteDate === ctx.requiredDate;
  if (!adjusted || !symbol.secid || liveQuote.secid !== symbol.secid || liveQuote.quoteDate < ctx.requiredDate) return verdict('missing');
  if (sameDay ? !matches(adjusted, { ...liveQuote, close: liveQuote.price }) :
      !same(adjusted.close, liveQuote.prevClose)) return verdict('conflict');
  const state = dailyTradeState(adjusted);
  const quoteState = liveQuote.volume === 0 ? 'no_trade' : dailyTradeState(liveQuote);
  if (sameDay && quoteState !== 'unknown' && state !== 'unknown' && state !== quoteState) return verdict('conflict');
  if (quoteState !== 'traded') return verdict('missing');
  const window = scoringWindow(qfqBars, liveQuote, ctx);
  if (!window.bars) return verdict(window.status);
  dependencyReady = state !== 'unknown';
  let knownState;
  let first;
  for (const report of rawReports) {
    if (!['hithink', 'tencent', 'sina'].includes(report.vendorId) || report.mode !== 'raw' || report.secid !== symbol.secid) continue;
    const bar = completedWindow(report.bars, ctx).at(-1);
    if (!bar) continue;
    if (first && !matches(first, bar)) return verdict('conflict');
    if (sameDay && !matches(bar, { ...liveQuote, close: liveQuote.price })) return verdict('conflict');
    // 盘中除权时前复权 D 与原始 D 允许不同，但四价必须能由同一口径映射。
    if (!matches(adjusted, bar) && (sameDay || same(bar.close, liveQuote.prevClose) ||
        !hasConsistentAdjustedOhlc(bar, adjusted, priceTick(kind)))) return verdict('conflict');
    first = bar;
    const trade = dailyTradeState(bar);
    if (trade === 'unknown') continue;
    if ((state !== 'unknown' && trade !== state) || (knownState && knownState !== trade)) return verdict('conflict');
    knownState = trade;
    votes.add(report.vendorId);
  }
  return verdict(votes.size >= 2 && dependencyReady ? 'verified' : 'missing');
}

export function verifyFinalizedCandidate(input) {
  return inspectFinalizedCandidate(input).status;
}
