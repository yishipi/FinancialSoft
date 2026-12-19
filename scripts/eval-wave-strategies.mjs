/** 路线 3 固定横截面检验。只在临时目录采集，实验门禁不进入生产交易路径。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync, existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { normalizeSymbol, requireListedSymbolName } from '../src/input.js';
import { FinancialStore } from '../src/store.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { latestCompletedTradingDate, filterCompletedDailyBars, parseHolidays } from '../src/tradingClock.js';
import { BACKTEST_STRATEGIES, prepareDailyMarket, runBacktest, rankScore, selectInSampleWinner } from '../src/backtester.js';
import { classifyOosStatus } from '../src/backtestMetrics.js';

export const POOL = Object.freeze(('sh510300 sh510880 sh512880 sz159915 sh515790 sh588000 sh512480 sh512100 ' +
  'sh600519 sh600036 sh601318 sh600900 sh601899 sz000333 sz000858 sz300750 sz300059 sz300760 sz300308 ' +
  'sh688981 sh688111 sz002594 sz002475 sz002371').split(' '));
const BOLL = 'boll_top_bottom_v2';
const COSTS = { initialCapital: 100000, commissionRate: 0.00025, minCommission: 5, slippageRate: 0.001 };
const total = a => a.reduce((sum, x) => sum + x, 0);
const mean = a => a.length ? total(a) / a.length : null;
const median = a => {
  const sorted = a.toSorted((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return !a.length ? null : a.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const round = n => n == null ? null : +n.toFixed(4);
const units = n => Math.round(n * 100);

/** 克隆入场信号，保持 SELL、止损、冷却、成交及全部原始因子不变。 */
export function variantMarket(prepared, arm) {
  assert.ok(['base', 'A', 'B'].includes(arm));
  const factors = prepared.factors.map(factor => {
    if (!factor) return factor;
    const bollV2 = { ...factor.bollV2 };
    if (arm !== 'base' && factor.marketGate?.available && factor.marketGate.state === 'bear_weak') {
      bollV2.buy1 = bollV2.buy2 = false;
    }
    if (arm === 'B' && factor.ma60 != null && factor.subBars.at(-1).close < factor.ma60 * .95) bollV2.buy1 = false;
    return { ...factor, bollV2 };
  });
  return { ...prepared, factors };
}

/** 固定分母、按标的配对，交易日不能按标的重复计数。收益与回撤以百分数的百分之一比较。 */
export function evaluateStep3Gate(pairs, arm) {
  const describe = key => {
    const rows = pairs.map(p => p[key]);
    return { symbolsWithTrades: rows.filter(r => r.oosTradeCount > 0 || r.entries > 0).length,
      activeSymbols: rows.filter(r => r.oosTradeCount > 0).length, sales: total(rows.map(r => r.oosTradeCount)),
      meanHoldingDays: round(mean(rows.map(r => r.oosHoldingDays))), meanCashPct: round(mean(rows.map(r => r.cashPct))),
      stops: total(rows.map(r => r.stops)) };
  };
  const base = describe('base'), variant = describe(arm);
  const bearDays = new Set(pairs.flatMap(p => p.bearDates)).size;
  const dd = median(pairs.map(p => units(p.base.oosMaxDrawdownPct) - units(p[arm].oosMaxDrawdownPct)));
  const ret = median(pairs.map(p => units(p[arm].oosReturnPct) - units(p.base.oosReturnPct)));
  const insufficient = pairs.length < 18 || base.activeSymbols < 10 || bearDays < 15;
  return { status: insufficient ? 'insufficient_evidence' : dd >= 300 && ret >= 0 && variant.sales * 2 >= base.sales ? 'pass' : 'fail',
    pairedSymbols: pairs.length, bearDays, base, variant, medianDrawdownImprovementPp: dd == null ? null : dd / 100,
    medianReturnChangePp: ret == null ? null : ret / 100, salesRetention: base.sales ? round(variant.sales / base.sales) : null };
}

/** 按上一收盘分组，状态切换时回撤峰值重启。布林只全仓进出，用入场前到退出后的账户净值计整笔收益。 */
export function riskBreakdown(run, regimes) {
  const { days, executions } = run.trace;
  const groups = Object.fromEntries(['bull_expand', 'range_shrink', 'bear_weak'].map(state =>
    [state, { days: 0, lossSumPct: 0, worstSegmentDrawdownPct: 0, entries: 0, closed: 0, wins: 0, returns: [] }]));
  const fills = new Map(executions.map(e => [e.date, e.side]));
  const oos = days.slice(run.isTradingDays);
  let state, peak, entry;
  for (const [i, day] of oos.entries()) {
    const previous = days[run.isTradingDays + i - 1].equity;
    if (state !== regimes[i]) peak = previous;
    state = regimes[i];
    const group = groups[state];
    group.days++;
    group.lossSumPct += Math.max(0, 1 - day.equity / previous) * 100;
    peak = Math.max(peak, day.equity);
    group.worstSegmentDrawdownPct = Math.max(group.worstSegmentDrawdownPct, (1 - day.equity / peak) * 100);
    if (fills.get(day.date) === 'buy') {
      group.entries++;
      entry = { group, equity: previous };
    } else if (entry && fills.get(day.date) === 'sell') {
      entry.group.closed++;
      if (day.equity > entry.equity) entry.group.wins++;
      entry.group.returns.push((day.equity / entry.equity - 1) * 100);
      entry = null;
    }
  }
  for (const group of Object.values(groups)) {
    group.meanClosedReturnPct = round(mean(group.returns));
    delete group.returns;
    group.lossSumPct = round(group.lossSumPct);
    group.worstSegmentDrawdownPct = group.days ? round(group.worstSegmentDrawdownPct) : null;
  }
  return { entries: total(Object.values(groups).map(group => group.entries)), oosReturnPct: run.oosReturnPct, oosMaxDrawdownPct: run.oosMaxDrawdownPct, oosTradeCount: run.oosTradeCount,
    oosHoldingDays: run.oosHoldingDays, cashPct: round(mean(oos.map(d => 100 * d.cash / d.equity))),
    stops: run.markers.filter(m => m.time > run.inSampleEnd && m.type === 'stop').length, groups };
}

function migration(runs, styleReady) {
  const ranked = runs.map(r => ({ strategyId: r.strategyId, inSampleUnavailableReason: r.inSampleUnavailableReason, inSampleRankScore: rankScore(r) }));
  const { bestStrategyId, comparableCount } = selectInSampleWinner(ranked, true);
  const best = runs.find(r => r.strategyId === bestStrategyId);
  const ready = styleReady && comparableCount === 4 && runs.every(r => !r.comparisonUnavailableReason);
  const info = { bestStrategyId, comparableCount, complete: ready,
    strategies: runs.map(r => ({ strategyId: r.strategyId, rankScore: r.inSampleUnavailableReason ? null : rankScore(r),
      oosReturnPct: r.comparisonUnavailableReason ? null : r.oosReturnPct })) };
  if (best?.comparisonUnavailableReason && !best.inSampleUnavailableReason) return { ...info, status: 'unverifiable_oos' };
  if (!ready) return { ...info, status: 'incomplete' };
  if (!best) return { ...info, status: 'no_unique_winner' };
  const equal = mean(runs.map(r => units(r.oosReturnPct)));
  return { ...info, status: 'verified', oosReturnPct: best.oosReturnPct, oosExcessReturnPct: best.oosExcessReturnPct,
    oosStatus: classifyOosStatus(best, { isBest: true }), equalReturnPct: equal / 100, beatEqual: units(best.oosReturnPct) > equal };
}

/** 同一份日历、同一次因子计算。跨期比较和布林实验的证据分别验收。 */
export function evaluateWindow(symbol, history, now, holidays) {
  const cutoff = latestCompletedTradingDate(now, holidays);
  const completed = rows => filterCompletedDailyBars(rows, now).slice(-560);
  const bars = completed(history.bars), raw = completed(history.rawBars);
  const style = history.styleBenchmark;
  const evidence = { ...history.historyEvidence, holidays };
  const info = { code: symbol.tencentCode, cutoff, requestedStyle: style?.requestedCode, effectiveStyle: style?.effectiveCode ?? null,
    fallbackUsed: style?.fallbackUsed ?? false, fingerprint: createHash('sha256').update(JSON.stringify([symbol.tencentCode, raw, bars, evidence, style, COSTS])).digest('hex') };
  if (bars.length < 560 || raw.length < 560) return { ...info, status: 'insufficient_days' };
  if (raw.at(-1).date !== cutoff || raw.some((bar, i) => bar.date !== bars[i].date)) return { ...info, status: 'date_mismatch' };
  const prepared = prepareDailyMarket(bars, raw, evidence, symbol.kind);
  const { factors, series, warmup } = prepared;
  if (series.length - warmup !== 500) return { ...info, status: 'insufficient_days' };
  const execute = (strategyId, preparedMarket) => runBacktest({ symbol, preparedMarket, strategyId, ...COSTS, includeTrace: true, includeChart: true });
  const runs = BACKTEST_STRATEGIES.map(s => execute(s.id, prepared));
  const production = runs.find(r => r.strategyId === BOLL);
  assert.deepEqual([production.isTradingDays, production.oosTradingDays], [350, 150]);
  const decisions = factors.slice(warmup, -1);
  const missingGateDays = decisions.filter(f => !f.marketGate?.available).length;
  const missingObvDays = decisions.filter(f => !f.bollV2?.obvReady).length;
  const result = { ...info, status: 'evaluated', start: production.startDate, oosStart: production.oosStart,
    isTradingDays: 350, oosTradingDays: 150, missingGateDays, missingObvDays,
    migration: migration(runs, style?.available && !style.archiveLimited && !evidence.benchmarkArchiveLimited) };
  if (missingGateDays || missingObvDays || evidence.benchmarkArchiveLimited) return result;
  const regimes = decisions.slice(-150).map(f => f.marketGate.state);
  const bearDates = series.slice(-150).filter((_, i) => regimes[i] === 'bear_weak').map(b => b.date);
  result.pair = { bearDates };
  for (const arm of ['base', 'A', 'B']) {
    const run = execute(BOLL, variantMarket(prepared, arm));
    if (arm === 'base') {
      assert.deepEqual(run.trace, production.trace);
      assert.deepEqual(run.markers, production.markers);
    }
    result.pair[arm] = riskBreakdown(run, regimes);
  }
  return result;
}

export function summarizeEvaluation(rows) {
  const all = rows.flatMap(r => r.migration ? [r.migration] : []);
  const verified = all.filter(r => r.status === 'verified');
  const pairs = rows.flatMap(r => r.pair ? [r.pair] : []);
  const share = test => verified.length ? round(100 * verified.filter(test).length / verified.length) : null;
  return {
    migration: { complete: all.filter(r => r.complete).length, verified: verified.length,
      noUniqueWinner: all.filter(r => r.status === 'no_unique_winner').length,
      unverifiableOos: all.filter(r => r.status === 'unverifiable_oos').length,
      medianReturnPct: round(median(verified.map(r => r.oosReturnPct))), meanReturnPct: round(mean(verified.map(r => r.oosReturnPct))),
      medianExcessPct: round(median(verified.map(r => r.oosExcessReturnPct))),
      beatEqualPct: share(r => r.beatEqual), weakPct: share(r => r.oosStatus === 'weak') },
    A: evaluateStep3Gate(pairs, 'A'), B: evaluateStep3Gate(pairs, 'B')
  };
}

/** 先排除生产路径，再检查已存在的父目录是否为指向生产目录的链接。 */
export function isolatedPath(value, local = process.env.LOCALAPPDATA) {
  const path = resolve(value);
  if (!local) return path;
  const protectedDir = resolve(local, 'FinancialSoft').toLowerCase();
  function guard(candidate) {
    const lower = candidate.toLowerCase();
    if (lower === protectedDir || lower.startsWith(protectedDir + sep)) throw Error('禁止使用生产目录');
  }
  guard(path);
  let parent = path;
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  guard(resolve(realpathSync(parent), path.slice(parent.length).replace(/^[/\\]+/, '')));
  return path;
}

async function collectOne(collector, store, code, cutoff, holidays) {
  const symbol = normalizeSymbol(code);
  let history;
  try {
    history = await collector.collectBacktestHistory(symbol, 562, { benchmarkConfig: 'auto', requiredBars: 560 });
    requireListedSymbolName(symbol, history.name);
  } catch (error) {
    const known = ['insufficient_history', 'data_unavailable', 'market_verification_required', 'market_history_unavailable', 'invalid_symbol'];
    return { code, status: error.code === 'insufficient_history' ? 'insufficient_days' : 'collection_failed',
      reason: known.includes(error.code) ? error.code : 'provider_or_validation' };
  }
  const now = Date.now();
  if (latestCompletedTradingDate(now, holidays) !== cutoff) return { code, status: 'cutoff_changed' };
  function proof(key, version) {
    const check = store.currentHistoryProof(key, now, holidays);
    if (!check || check.version !== version || check.sourceDomain !== collector.sourceDomain) return null;
    return { date: check.finalizedDate, vendors: store.readMarketHistory(key).finalizedVendors };
  }
  const latestProof = proof(code, history.historyVersion);
  const shProof = proof('sh000001', history.benchmarkVersion);
  const style = history.styleBenchmark;
  const styleProof = style?.available ? proof(style.effectiveCode, style.version) : null;
  if (!latestProof || !shProof) return { code, status: 'missing_proof', latestProof, shProof };
  if (!styleProof) {
    history.styleBenchmark = { ...style, available: false, effectiveCode: null };
    history.historyEvidence.styleMarketDailyBars = null;
  }
  try {
    return { ...evaluateWindow(symbol, history, now, holidays), latestProof, shProof, styleProof };
  } catch (error) {
    if (error.code === 'insufficient_history') return { code, status: 'insufficient_days', latestProof, shProof, styleProof };
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, 'cache-dir': { type: 'string' } } });
  const out = values.out && isolatedPath(values.out);
  const parent = isolatedPath(values['cache-dir'] || tmpdir());
  if (out && existsSync(out)) throw Error('输出已存在，需另选文件名');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'finsoft-wave-eval-'));
  let store;
  try {
    store = new FinancialStore(join(root, 'sample.sqlite'));
    store.syncMarketMode('direct');
    const collector = new SandboxMarketCollector(null, store, { marketMode: 'direct' });
    const holidays = parseHolidays(store.settings().holidays);
    const cutoff = latestCompletedTradingDate(Date.now(), holidays);
    const rows = [];
    for (const code of POOL) {
      const row = await collectOne(collector, store, code, cutoff, holidays);
      rows.push(row);
      console.error(rows.length, code, row.status);
    }
    const summary = summarizeEvaluation(rows);
    const json = JSON.stringify({ cutoff, domain: collector.sourceDomain, costs: COSTS,
      scope: '单次跨期横截面，双源证明仅对应最新定稿日。A/B 仅用于判断是否立项独立复核。', summary, rows }, null, 2);
    if (out) await writeFile(out, json + '\n', { flag: 'wx' });
    console.log(out ? JSON.stringify(summary) : json);
  } finally {
    store?.close();
    if (!values['cache-dir']) await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main().catch(error => {
  // 上游异常可能携带 URL。命令行仅输出固定错误类别。
  console.error(['禁止使用生产目录', '输出已存在，需另选文件名'].includes(error.message) ? error.message
    : error.code === 'ERR_ASSERTION' ? '对照一致性断言失败，已停止评估' : '评估失败，请检查参数、目录和采集环境');
  process.exitCode = 1;
});
