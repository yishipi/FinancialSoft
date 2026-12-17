import { dailyTradeState, hasValidDailyVolume, hasValidOhlc, isBarDate, isTradableSymbol, normalizeTradableSymbol } from '../input.js';
import { filterCompletedDailyBars, getShanghaiTime, isMarketObservationCurrent, isMarketQuoteCurrent, isQuoteTradePending, tradingDateEvidence, tradingDateState } from '../tradingClock.js';
import { hasConsistentAdjustedOhlc, priceTick } from '../priceBasis.js';
import { alignLatestDailyBar } from '../marketData.js';
import { getExchangeLimitPrices } from './exchangeRules.js';
import { dailyContinuity } from './replay.js';
import { quotePricesConsistent } from './quote.js';
import { dailySources, eastmoneySecurityId, EM_HEADERS, nativeGet, QQ_HEADERS, readApiResponse, toNum } from './sources.js';

const STOCK_FIELDS = 'f12,f13,f14,f2,f3,f5,f6,f8,f10,f15,f16,f17,f18,f20,f24,f25,f62,f100,f124';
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
    type, code, name, source: qq ? 'tencent' : 'eastmoney', drilldownSupported: !qq,
    quoteObservedAt: qq ? null : timestamp(row.f124),
    pctChange: toNum(qq ? row.zdf : row.f3), mainNetInflow: flow == null ? null : flow * (qq ? 10000 : 1),
    upRatio: up != null && down != null && up >= 0 && down >= 0 && up + down > 0 ? up * 100 / (up + down) : null,
    leaderName: label(qq ? row.lzg?.name : row.f128), leaderPctChange: toNum(qq ? row.lzg?.zdf : row.f136)
  };
}

export function currentBoard(board, ctx) {
  if (board.source === 'tencent') return true; // 腾讯榜没有逐板块时戳，仅作分类参考。
  const quoteDate = getShanghaiTime(board.quoteObservedAt).dateStr;
  return isMarketObservationCurrent({ quoteDate, quoteObservedAt: board.quoteObservedAt }, ctx.now, ctx.holidays);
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
  if (sym.market === 'BJ' || !isTradableSymbol({ ...sym, name })) return null;
  const quoteObservedAt = timestamp(row.f124);
  if (!quoteObservedAt) return null;
  const q = {
    ...sym, name, quoteObservedAt, quoteDate: getShanghaiTime(quoteObservedAt).dateStr, tradable: true,
    price: toNum(row.f2), open: toNum(row.f17), high: toNum(row.f15), low: toNum(row.f16), prevClose: toNum(row.f18),
    pctChange: toNum(row.f3), volume: toNum(row.f5), amount: toNum(row.f6), turnoverRate: toNum(row.f8),
    volumeRatio: toNum(row.f10), marketCap: toNum(row.f20), ret60d: toNum(row.f24),
    mainNetInflow: toNum(row.f62), industry: label(row.f100)
  };
  if (!(q.prevClose > 0 && q.volume > 0 && q.open > 0 && q.high > 0 && q.low > 0 && q.amount > 0) ||
      q.pctChange == null || !eligibleQuote(q, ctx) || !quotePricesConsistent(q, sym)) return null;
  const limits = getExchangeLimitPrices(q.prevClose, sym.code, sym.kind, q.quoteDate);
  return Number.isFinite(limits?.limitUp) ? { ...q, limitUp: limits.limitUp } : null;
}

export function mergeStocks(rows, ctx) {
  const latest = new Map(), conflicts = new Set();
  for (const row of rows) {
    const q = parseStock(row, ctx);
    if (!q) continue;
    const old = latest.get(q.secid);
    if (!old || old.quoteObservedAt < q.quoteObservedAt) {
      latest.set(q.secid, q);
      conflicts.delete(q.secid);
    } else if (old.quoteObservedAt === q.quoteObservedAt &&
        ['open', 'high', 'low', 'price', 'prevClose'].some(k => q[k] !== old[k])) conflicts.add(q.secid);
  }
  for (const id of conflicts) latest.delete(id);
  return { stocks: [...latest.values()], conflictCount: conflicts.size };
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
  async function union(jobs) {
    const lists = await Promise.all(jobs.map(job => job.catch(() => [])));
    return { rows: lists.flat(), degraded: lists.some(a => !a.length) };
  }
  return {
    async boards(type) {
      const fs = 'm:90 t:' + (type === 'industry' ? 2 : 3) + ' f:!50';
      const { rows, degraded } = await union(['f3', 'f62'].map(fid => list(fs, fid, 100, 1, BOARD_FIELDS)));
      const items = new Map();
      for (const row of rows) {
        const b = board(row, type, false);
        if (!b || b.pctChange == null || !b.quoteObservedAt || !currentBoard(b, ctx)) continue;
        if (!items.has(b.code) || b.quoteObservedAt > items.get(b.code).quoteObservedAt) items.set(b.code, b);
      }
      if (items.size) return { items: [...items.values()], degraded, source: 'eastmoney' };
      const params = new URLSearchParams({ board_type: type === 'industry' ? 'hy' : 'gn', sort_type: 'priceRatio', direct: 'down', offset: 0, count: 100 });
      const res = await readApiResponse(context, 'https://proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank?' + params, QQ_HEADERS).catch(() => null);
      const qq = res?.data?.data?.rank_list;
      if (Array.isArray(qq)) for (const row of qq) {
        const b = board(row, type, true);
        if (b && b.pctChange != null) items.set(b.code, b);
      }
      return { items: [...items.values()], degraded: true, source: 'tencent' };
    },
    stocks(code) {
      const fs = code ? 'b:' + code : 'm:0 t:6,m:0 t:80,m:1 t:2,m:1 t:23';
      return union(code ? [list(fs, 'f3', 60), list(fs, 'f6', 20), list(fs, 'f62', 20)]
        : [list(fs, 'f24', 100), list(fs, 'f24', 100, 2), list(fs, 'f6', 100)]);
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
  const result = alignLatestDailyBar(completed, quote, { kind: quote.kind, finalized });
  if (!result.aligned) return { status: 'conflict' };
  const start = dailyContinuity(result.bars, tradingDateEvidence(ctx.benchmarkBars, ctx.holidays)).at(-1);
  const bars = result.bars.slice(start).slice(-120);
  if (bars.length < 65 || bars.slice(-30).some(b => dailyTradeState(b) === 'unknown') ||
      dailyTradeState(bars.at(-1)) !== 'traded') return { status: 'missing' };
  return { status: 'ready', bars, finalized };
}

/** 两个独立 raw 生产者投票。前复权只用于口径核对，不能补足原价票数。 */
export function verifyFinalizedCandidate({ symbol, rawReports, qfqBars, liveQuote, kind = 'stock', ...ctx }) {
  const adjusted = completedWindow(qfqBars, ctx).at(-1);
  const same = (a, b) => Math.abs(a - b) <= priceTick(kind) / 2 + 1e-8;
  const matches = (a, b) => ['open', 'high', 'low', 'close'].every(k => same(a[k], b[k]));
  const sameDay = liveQuote.quoteDate === ctx.requiredDate;
  if (!adjusted || !symbol.secid || liveQuote.secid !== symbol.secid || liveQuote.quoteDate < ctx.requiredDate) return 'missing';
  if (sameDay ? !matches(adjusted, { ...liveQuote, close: liveQuote.price }) :
      !same(adjusted.close, liveQuote.prevClose)) return 'conflict';
  const state = dailyTradeState(adjusted);
  const quoteState = liveQuote.volume === 0 ? 'no_trade' : dailyTradeState(liveQuote);
  if (sameDay && quoteState !== 'unknown' && state !== 'unknown' && state !== quoteState) return 'conflict';
  if (quoteState !== 'traded') return 'missing';
  const window = scoringWindow(qfqBars, liveQuote, ctx);
  if (!window.bars) return window.status;
  const votes = new Set();
  let knownState;
  let first;
  for (const report of rawReports) {
    if (!['hithink', 'tencent', 'sina'].includes(report.vendorId) || report.mode !== 'raw' || report.secid !== symbol.secid) continue;
    const bar = completedWindow(report.bars, ctx).at(-1);
    if (!bar) continue;
    if (first && !matches(first, bar)) return 'conflict';
    if (sameDay && !matches(bar, { ...liveQuote, close: liveQuote.price })) return 'conflict';
    // 盘中除权时前复权 D 与原始 D 允许不同，但四价必须能由同一口径映射。
    if (!matches(adjusted, bar) && (sameDay || same(bar.close, liveQuote.prevClose) ||
        !hasConsistentAdjustedOhlc(bar, adjusted, priceTick(kind)))) return 'conflict';
    first = bar;
    const trade = dailyTradeState(bar);
    if (trade === 'unknown') continue;
    if ((state !== 'unknown' && trade !== state) || (knownState && knownState !== trade)) return 'conflict';
    knownState = trade;
    votes.add(report.vendorId);
  }
  return votes.size >= 2 && state !== 'unknown' ? 'verified' : 'missing';
}
