// 仅供五日探针。每组独享取证缓冲，正式选股、验收计时和统计均不读取探索结果。
import { linkSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dailyTradeState, normalizeTradableSymbol } from '../src/input.js';
import { HithinkClient, prefetchHithinkDailyBatch, toThscode } from '../src/market/hithink.js';
import { completedWindow, eligibleQuote, screenerSources } from '../src/market/screenerSources.js';
import { matchesFinalQuote, priceTick } from '../src/priceBasis.js';

const candidateChannels = new Set(['eastmoney', 'hithink', 'tencent_rank', 'sina']);
const rawLimit = 5;

/** 按原批次离线复用正式解析和身份校验。旧日缺量会分流到临时证据，目标日仍须有成交。 */
async function replayHithink(batches, day, selectedAt) {
  const priceEvidence = new Map();
  if (!batches.size) return priceEvidence;
  const now = () => selectedAt;
  // 共享预取入口要求启用配置。这里只使用离线标识，禁止回落到真实网络。
  const offline = { hithink: { enabled: true, apiKey: 'offline' } };
  const client = new HithinkClient({ now, fetchImpl: () => { throw new Error('offline_only'); } });
  client.getData = async (_cfg, _path, params) => batches.get(params.thscodes);
  for (const codes of batches.keys()) {
    const stocks = codes.split(',').map(code => normalizeTradableSymbol(code, 'stock'));
    await prefetchHithinkDailyBatch(stocks, offline, {
      client, now, day, requiredDate: day, modes: ['raw'], limit: rawLimit, priceEvidence
    });
    for (const stock of stocks) {
      const code = toThscode(stock);
      if (priceEvidence.has(code)) continue;
      const bars = client.getCachedDaily(code, 'raw', day, rawLimit, client.epoch, day, 1);
      if (bars) priceEvidence.set(code, bars);
    }
  }
  return priceEvidence;
}

/** 只留本次已读取的原价响应。离线解析按实际请求 URL 精确匹配，未命中绝不发网。 */
export class SampleEvidence {
  #raw = new Map();
  hithink = new Map();

  observe(fetchImpl) {
    return async (url, options) => {
      const res = await fetchImpl(url, options);
      if (!res.ok || typeof url !== 'string') return res;
      const rawDaily = url.startsWith('https://quotes.sina.cn/') ||
        (url.startsWith('https://proxy.finance.qq.com/') && /,day,,,\d+,$/.test(url));
      if (!rawDaily) return res;
      // nativeGet 只消费一次 arrayBuffer，旁路保留引用，避免预读、克隆或重复消费响应。
      const raw = this.#raw;
      return {
        status: res.status, ok: res.ok, headers: res.headers, body: res.body,
        get bodyUsed() { return res.bodyUsed; },
        async arrayBuffer() {
          const bytes = await res.arrayBuffer();
          raw.set(url, bytes);
          return bytes;
        }
      };
    };
  }

  /** 已核验区顺序即排名。短榜和超时组保留原状，不能用参考区或其他组补齐。 */
  async snapshot(day, enabled, arm) {
    const { picks, requiredDate, capturedAt, now } = this;
    if (!picks || requiredDate !== day || arm.error || arm.throttled) return null;
    const ctx = { now, requiredDate, holidays: [] };
    const hithink = await replayHithink(this.hithink, day, now);
    const offline = screenerSources(async url => {
      const bytes = this.#raw.get(url);
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    }, new AbortController().signal, ctx);
    const items = [];
    for (const [index, q] of picks.entries()) {
      if (q.verified !== true || q.quoteDate !== day || !eligibleQuote(q, ctx) ||
          !/^[01]\.\d{6}$/.test(q.secid) || q.secid.slice(2) !== q.code || !(q.price > 0)) continue;
      const rawSources = [];
      const record = (vendor, bars) => {
        const bar = completedWindow(bars, ctx).at(-1);
        if (bar && dailyTradeState(bar) === 'traded' && matchesFinalQuote(q, bar, priceTick('stock')))
          rawSources.push(vendor);
      };
      record('hithink', hithink.get(toThscode(q)));
      for (const vendor of ['tencent', 'sina']) record(vendor, await offline.daily(vendor, q, 'raw', rawLimit));
      if (rawSources.length < 2) continue;
      const candidateSources = q.candidateSources.filter(id => candidateChannels.has(id));
      const quoteSource = q.source === 'tencent' ? 'tencent' : candidateSources.find(id => id === 'eastmoney');
      items.push({ secid: q.secid, code: q.code, rank: index + 1, price: q.price,
        quoteObservedAt: q.quoteObservedAt, quoteSource: quoteSource ?? null,
        candidateSources, rawSources });
    }
    return { schema: 1, purpose: 'exploration_only', day, capturedAt, selectedAt: new Date(now).toISOString(),
      enabled, limit: arm.limit,
      withinBudget: arm.withinBudget, full: arm.full, verifiedCount: picks.length,
      evidenceMissing: picks.length - items.length, items };
  }
}

/** 独立目录、按组原子发布，只创建一次。正式记录先落盘，探索失败不回滚或重试正式组。 */
export function writeSample(root, sample) {
  const folder = join(root, 'exploration', sample.day);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, (sample.enabled ? 'on-' : 'off-') + sample.limit + '.json');
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(sample, null, 2) + '\n', { flag: 'wx' });
  try { linkSync(tmp, path); } finally { unlinkSync(tmp); }
}
