import { createHash } from 'node:crypto';
import { BACKTEST_WARMUP, compareAllStrategies } from './backtester.js';
import { isTradableSymbol, hasValidOhlc } from './input.js';
import { coversBacktestDates, prepareDailyReplay } from './market/replay.js';
import { marketHistoryVersion, historyCalendarKey, backtestInputVersion } from './market/history.js';
import { resolveStyleBenchmarkSpec, styleHistoryVersionKey } from './market/styleBenchmark.js';
import { expectedTradingDates, latestCompletedTradingDate, parseHolidays } from './tradingClock.js';
import { resolveTradingCosts } from './tradingCosts.js';

const CAPITAL = 100_000;
const BENCHMARK = 'sh000001';

/** 手动回测绑定和自动体检都只承认覆盖最新定稿日的连续段。 */
export function latestReplayStart(history, benchmark, holidays) {
  const rawBars = history.raw;
  if (!rawBars?.length || history.adjusted?.length !== rawBars.length ||
      rawBars.some((bar, i) => bar.date !== history.adjusted[i]?.date || !hasValidOhlc(bar) ||
        !hasValidOhlc(history.adjusted[i]) || (i > 0 && bar.date <= rawBars[i - 1].date))) return -1;
  const replay = prepareDailyReplay({ rawBars, adjustedBars: history.adjusted, marketDailyBars: benchmark.raw,
    holidays, kind: history.kind, allowCorporateActions: true, unverifiedBoundaryDates: history.unverifiedBoundaryDates });
  return replay.days.get(rawBars.at(-1).date)?.start ?? -1;
}

const pending = reason => ({ status: 'pending_history', reason });

/** 纯计算，只有已配对的定稿输入可到达策略引擎，输出不含绑定许可、交易或曲线。 */
export function computeStudy(item, history, benchmark, style, holidays, costs, day) {
  const start = latestReplayStart(history, benchmark, holidays);
  if (start < 0 || history.raw.at(-1).date !== day) return pending('日线口径不完整，请核验历史');
  const rawBars = history.raw.slice(Math.max(start, history.raw.length - 300 - BACKTEST_WARMUP));
  if (rawBars.length < 90 + BACKTEST_WARMUP) {
    return pending(`连续日线 ${rawBars.length}/${90 + BACKTEST_WARMUP} 根，请主动补齐历史`);
  }
  const required = expectedTradingDates(rawBars[0].date, day, holidays);
  if (!coversBacktestDates(benchmark.raw, required)) return pending('上证日线未覆盖回测区间');
  const readyStyle = style && coversBacktestDates(style.raw, required);
  const result = compareAllStrategies({ symbol: item, name: item.name, initialCapital: CAPITAL, ...costs,
    bars: history.adjusted.slice(-rawBars.length), rawBars,
    historyEvidence: { holidays, marketDailyBars: benchmark.raw, styleMarketDailyBars: readyStyle ? style.raw : null } });
  if (result.period.endDate !== day || result.period.tradingDays < 90) return pending('最新连续样本不足');
  const strategies = result.results.map(({ strategyId, strategyName, totalReturnPct, excessReturnPct, winRatePct,
    maxDrawdownPct, tradeCount, comparisonUnavailableReason, inSampleUnavailableReason, inSampleRankScore }) => ({
    strategyId, strategyName, totalReturnPct, excessReturnPct, winRatePct, maxDrawdownPct, tradeCount,
    comparisonUnavailableReason, inSampleUnavailableReason, inSampleRankScore
  }));
  return summarizeStudy({ period: result.period, costs: result.costs, strategies, canCompare: result.historyCoverage.canCompare }, !readyStyle);
}

function summarizeStudy(result, omitAtr) {
  const strategies = result.strategies.map(s => omitAtr && s.strategyId === 'atr_vol_trend'
    ? { strategyId: s.strategyId, strategyName: s.strategyName, comparisonUnavailableReason: '风格基准未就绪' } : s);
  const valid = strategies.filter(s => !s.comparisonUnavailableReason && !s.inSampleUnavailableReason && Number.isFinite(s.inSampleRankScore))
    .sort((a,b) => b.inSampleRankScore - a.inSampleRankScore);
  const winner = result.canCompare && valid.length > 1 && valid[0].inSampleRankScore > valid[1].inSampleRankScore;
  return { ...result, strategies, status: valid.length === strategies.length ? 'ready' : 'partial',
    comparableCount: valid.length, bestStrategyId: winner ? valid[0].strategyId : null };
}

/** 一次交付内共享上证与行业基准检查。每次重读当前资格，覆盖尚未落库的价格争议。 */
function studyContext(store, now, settings) {
  const holidays = parseHolidays(settings.holidays);
  const day = latestCompletedTradingDate(now, holidays);
  const costs = resolveTradingCosts({}, settings);
  const proofs = new Map();
  const disputes = new Set();
  function proof(code) {
    if (!proofs.has(code)) proofs.set(code, store.currentHistoryProof(code, now, holidays, false, disputes));
    return proofs.get(code);
  }
  const market = proof(BENCHMARK);
  return item => {
    const target = proof(item.tencentCode);
    if (target?.kind !== item.kind || !Number.isInteger(target.revision)) return pending('标的日线待双源核验，请扫盘或主动回测');
    if (market?.kind !== 'index' || market.sourceDomain !== target.sourceDomain) return pending('上证基准待核验');
    const { spec, fallbackSpec, benchmarkConfig } = resolveStyleBenchmarkSpec(item, item.benchmarkCode);
    // 主基准在途争议只暂停显示，不用备选基准覆盖尚可恢复的计算缓存。
    let styleCode;
    for (const candidate of [spec, fallbackSpec].filter(Boolean)) {
      const code = candidate.tencentCode;
      const index = proof(code);
      if (disputes.has(code)) break;
      if (index?.kind === 'index' && index.sourceDomain === target.sourceDomain) {
        styleCode = code;
        break;
      }
    }
    const style = styleCode && proof(styleCode);
    const historyVersion = backtestInputVersion(target.version, market.version, holidays);
    const base = JSON.stringify([item.secid, item.kind, target.sourceDomain, day, historyVersion,
      historyCalendarKey(holidays), CAPITAL, costs, 300]);
    const styleVersion = style ? styleHistoryVersionKey(historyVersion, {
      benchmarkConfig, effectiveStyleBenchmarkCode: styleCode, styleBenchmarkVersion: style.version
    }) : null;
    return { base, key: JSON.stringify([base, benchmarkConfig, styleVersion]), day, costs, holidays,
      target, market, styleCode, style, historyVersion, styleVersion };
  };
}

/** 单进程只读体检，忙时合并变更；每个事件循环至多计算一个标的。 */
export class AutoBacktest {
  #cache = new Map();
  #queue = new Set();
  #timer;
  #delayed = false;
  #dirty = false;
  #closed = false;

  constructor(store, { now = Date.now, busy = () => false } = {}) {
    this.store = store;
    this.now = now;
    this.busy = busy;
    store.onStudyChange = () => this.schedule();
    this.schedule();
  }

  close() {
    this.#closed = true;
    this.store.onStudyChange = null;
    this.#delayed ? clearTimeout(this.#timer) : clearImmediate(this.#timer);
    this.#queue.clear();
    this.#cache.clear();
  }

  schedule() {
    this.#dirty = true;
    this.#wake();
  }

  #wake(delay = 0) {
    if (this.#timer || this.#closed) return;
    this.#delayed = delay > 0;
    const consume = () => {
      this.#timer = null;
      if (this.busy()) return this.#wake(250);
      try {
        if (this.#dirty) {
          this.#dirty = false;
          this.snapshot(this.store.listWatchlist(), this.now(), true);
        }
        const id = this.#queue.values().next().value;
        if (id) {
          this.#queue.delete(id);
          this.#compute(id);
        }
      } catch (error) {
        console.warn('本地体检暂不可用', error.code || error.name);
      }
      if (this.#queue.size || this.#dirty) this.#wake();
    };
    this.#timer = delay ? setTimeout(consume, delay) : setImmediate(consume);
    this.#timer.unref();
  }

  #compute(id) {
    const store = this.store;
    const item = store.listWatchlist().find(w => w.id === id);
    if (!item?.enabled || !isTradableSymbol(item)) return;
    const inputs = () => studyContext(store, this.now(), store.settings({ strict: true }))(item);
    const ctx = inputs();
    if (!ctx.key || this.#cache.get(id)?.key === ctx.key) return;
    const read = (code, proof) => {
      const history = store.readMarketHistory(code);
      if (marketHistoryVersion(history, ctx.day) !== proof.version) throw new Error('history_changed');
      return history;
    };
    let result;
    try {
      result = computeStudy(item, read(item.tencentCode, ctx.target), read(BENCHMARK, ctx.market),
        ctx.style && read(ctx.styleCode, ctx.style), ctx.holidays, ctx.costs, ctx.day);
    } catch {
      result = { status: 'failed', reason: '本地日线计算失败，请核验后重试' };
    }
    if (inputs().key !== ctx.key) return this.schedule();
    this.#cache.set(id, { base: ctx.base, key: ctx.key, result, evaluatedAt: this.now() });
  }

  snapshot(watchlist, now, light = false, studyId = null) {
    const settings = this.store.settings({ strict: true });
    const context = studyContext(this.store, now, settings);
    const entries = {};
    const generation = {};
    const enabled = watchlist.filter(item => item.enabled && isTradableSymbol(item));
    const ids = new Set(enabled.map(item => item.id));
    for (const id of this.#cache.keys()) if (!ids.has(id)) this.#cache.delete(id);
    for (const item of enabled) {
      const ctx = context(item);
      const cached = this.#cache.get(item.id);
      let data = ctx.status ? ctx : { status: 'queued', reason: '正在准备本地体检' };
      if (ctx.key && cached?.key === ctx.key) data = cached.result;
      else if (ctx.key) {
        const partial = cached?.base === ctx.base && cached.result.strategies;
        if (partial) data = summarizeStudy(cached.result, true);
        // 临时争议不覆盖完整缓存，恢复同版本后立即复用。
        if (!partial || ctx.style) this.#queue.add(item.id);
      }
      const activeStrategy = item.preferredStrategy === 'auto' ? settings.strategyMode : item.preferredStrategy;
      const version = createHash('sha256').update(JSON.stringify([ctx.key, item.id, item.decisionRevision, activeStrategy,
        data.status, cached?.evaluatedAt])).digest('base64url');
      generation[item.secid] = version;
      if (!light || item.id === studyId) entries[item.secid] = { ...data, generation: version, watchId: item.id, activeStrategy,
        evaluatedAt: data.strategies ? cached.evaluatedAt : null };
    }
    if (this.#queue.size) this.#wake();
    return { autoBacktestGeneration: generation, ...((!light || studyId) && { autoBacktests: entries }) };
  }
}
