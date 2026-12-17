import { AppError, busyError, isTradableSymbol, normalizeTradableSymbol } from '../input.js';
import { identifySectorLeaders, rankBy, scoreSectors } from '../screenerFactors.js';
import { fetchHithinkBoardCatalog, fetchHithinkConstituents, fetchHithinkIndexSnapshots, HITHINK_CONFIG_CHANGED } from './hithink.js';
import { currentBoard } from './screenerSources.js';

const boardCode = /^\d{6}\.TI$/;
const memberCode = /^\d{6}\.[A-Z]{2}$/;
const batchSize = 100;
const codeOf = row => typeof row?.thscode === 'string' ? row.thscode.trim().toUpperCase() : '';

function unavailable(message) {
  throw new AppError(message, { code: 'data_unavailable', status: 502 });
}

/** 目录只提供身份。成分名称不参与报价补全，也不能用作实时交易资格证明。 */
function parseDirectory(data, members) {
  if (!Array.isArray(data?.item) || !data.item.length) unavailable('同花顺目录暂无数据');
  const seen = new Set();
  return data.item.map(row => {
    const code = codeOf(row);
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    if (!(members ? memberCode : boardCode).test(code) || seen.has(code) || !name || name === '-' || name.includes('�')) {
      unavailable('同花顺目录存在重复或无效记录');
    }
    seen.add(code);
    return { code, name };
  });
}

/** 逐批按代码关联，重复项全部弃用，批次时戳只校验板块涨幅榜。 */
function snapshotRows(data, batch, type, ctx) {
  const observation = { source: 'hithink', quoteObservedAt: null, batchObservedAt: data?.timestamp };
  if (!Array.isArray(data?.item) || !currentBoard(observation, ctx)) return [];
  const requested = new Map(batch.map(b => [b.code, b]));
  const matched = new Map();
  for (const row of data.item) {
    const code = codeOf(row);
    if (!requested.has(code)) continue;
    const pctChange = row.price_change_ratio_pct;
    if (matched.has(code) || !Number.isFinite(pctChange)) {
      matched.set(code, null);
      continue;
    }
    matched.set(code, { ...observation, ...requested.get(code), type, pctChange,
      capturedAt: new Date(ctx.now).toISOString(), drilldownSupported: true, strengthScore: null,
      upRatio: null, mainNetInflow: null, leaderName: '', leaderPctChange: null });
  }
  return [...matched.values()].filter(Boolean);
}

function rankedBoards(boards, sort) {
  const { items, source } = boards;
  if (!items.length) unavailable(source === 'eastmoney' ? '东财板块榜暂不可用' : '腾讯分类榜暂不可用');
  const factorCoverage = {};
  for (const field of ['pctChange', 'upRatio', 'mainNetInflow', 'leaderPctChange']) {
    factorCoverage[field] = items.filter(b => Number.isFinite(b[field])).length;
  }
  const eastmoneyScope = boards.degraded ? 'eastmoney_partial' : 'eastmoney_dual_rank';
  return { quotes: items, result: { ...boards, items: scoreSectors(items, sort), factorCoverage,
    candidateScope: source === 'tencent' ? 'tencent_classification' : eastmoneyScope,
    rankingMode: 'weighted', requestedSort: sort, effectiveSort: sort } };
}

/** 只缓存当日目录，报价及排名由选股服务按交易时钟独立管理。 */
export class ScreenerBoards {
  #directories = new Map();

  constructor({ hithinkClient, isLiveScanBusy, now }) {
    this.client = hithinkClient;
    this.busy = isLiveScanBusy;
    this.now = now;
  }

  #check(ctx, signal) {
    this.client?.assertEpoch(ctx.epoch);
    if (!this.client || !ctx.cfg) throw new AppError('请先配置并启用同花顺 API', { code: 'hithink_missing' });
    if (signal.aborted) unavailable('同花顺板块查询超时');
    if (this.busy()) throw busyError('实盘扫描中，请稍后查询同花顺板块', 'screener_busy');
    if (this.client.throttledUntil > this.now()) {
      throw new AppError('同花顺 API 限流冷却中', { status: 429, code: 'hithink_rate_limited' });
    }
    return { cfg: ctx.cfg, client: this.client, epoch: ctx.epoch, signal };
  }

  async #directory(ctx, signal, id, members) {
    const request = this.#check(ctx, signal);
    const key = JSON.stringify([members ? 'constituents' : 'catalog', 'hithink', id, ctx.epoch, ctx.day, ctx.calendar]);
    if (this.#directories.has(key)) return this.#directories.get(key);
    const data = await (members ? fetchHithinkConstituents(request, id) : fetchHithinkBoardCatalog(request, id));
    const rows = parseDirectory(data, members);
    this.#check(ctx, signal);
    if (this.#directories.size >= 40) this.#directories.delete(this.#directories.keys().next().value);
    this.#directories.set(key, rows);
    return rows;
  }

  async #hithink({ type, sort }, ctx, signal) {
    const catalog = await this.#directory(ctx, signal, type === 'industry' ? 'industry' : 'cn_concept', false);
    const items = [];
    for (let i = 0; i < catalog.length; i += batchSize) {
      const batch = catalog.slice(i, i + batchSize);
      const request = this.#check(ctx, signal);
      const data = await fetchHithinkIndexSnapshots(request, batch.map(b => b.code));
      this.client.assertEpoch(ctx.epoch);
      items.push(...snapshotRows(data, batch, type, { ...ctx, now: this.now() }));
    }
    if (!items.length) unavailable('同花顺板块快照缺失或已过期');
    items.sort((a, b) => b.pctChange - a.pctChange || a.code.localeCompare(b.code));
    return { quotes: items, result: { source: 'hithink', items, candidateScope: 'hithink_catalog',
      rankingMode: 'pct_only', requestedSort: sort, effectiveSort: 'pctChange',
      catalogCount: catalog.length, degraded: items.length < catalog.length } };
  }

  /** 只有自动模式可以切换供应商。显式选择失败保留原来源与错误原因。 */
  async sectors(params, sources, ctx, signal) {
    const { type, source, sort } = params;
    if (source === 'eastmoney' || source === 'auto') {
      const primary = await sources.eastmoneyBoards(type);
      if (primary.items.length || source === 'eastmoney') return rankedBoards(primary, sort);
    }
    if (source === 'hithink' || source === 'auto' && ctx.useHithink) {
      try {
        // 自动模式给腾讯末级回退留出预算，显式选源可以用完整轮次。
        const budget = source === 'auto' ? AbortSignal.any([signal, AbortSignal.timeout(6500)]) : signal;
        return await this.#hithink(params, ctx, budget);
      } catch (error) {
        this.client?.assertEpoch(ctx.epoch);
        if (source !== 'auto' || error.code === HITHINK_CONFIG_CHANGED || signal.aborted) throw error;
      }
    }
    return rankedBoards(await sources.tencentBoards(type), sort);
  }

  /** 全目录单独保留供查看，代表股和估算广度只使用腾讯实时报价通过核验的沪深股票。 */
  async members({ code, limit }, sources, ctx, signal) {
    const constituents = await this.#directory(ctx, signal, code, true);
    const shsz = constituents.filter(row => /\.(SH|SZ)$/.test(row.code));
    const symbols = [];
    for (const member of shsz) {
      try {
        const sym = normalizeTradableSymbol(member.code, 'stock');
        if (isTradableSymbol({ ...sym, name: member.name })) symbols.push(sym);
      } catch { /* 目录可能包含其他证券品种。 */ }
    }
    let pausedForScan = false;
    const { stocks, conflictCount } = await sources.memberQuotes(symbols, () => {
      this.client.assertEpoch(ctx.epoch);
      pausedForScan = this.busy();
      return !pausedForScan;
    });
    this.client.assertEpoch(ctx.epoch);
    const up = stocks.filter(s => s.pctChange > 0).length;
    const down = stocks.filter(s => s.pctChange < 0).length;
    return { quotes: stocks, result: { source: 'hithink', constituents, pausedForScan,
      coverage: { constituentTotal: constituents.length, shszCount: shsz.length,
        tradableCount: symbols.length, validQuoteCount: stocks.length },
      estimatedUpRatio: up + down ? 100 * up / (up + down) : null,
      missingFields: ['mainNetInflow', 'ret60d'], conflictCount, degraded: stocks.length < constituents.length,
      ...identifySectorLeaders(stocks), items: stocks.sort(rankBy('pctChange')).slice(0, limit) } };
  }
}
