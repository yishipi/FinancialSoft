import { AppError, hasValidDailyVolume, hasValidOhlc, isBarDate, normalizeSymbol } from '../input.js';
import { sanitizeErrorMessage } from '../llm.js';
import { getShanghaiTime } from '../tradingClock.js';
import { toNum } from './sources.js';

export const DEFAULT_HITHINK_BASE_URL = 'https://fuyao.aicubes.cn';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_NEWS_BODY_BYTES = 1024 * 1024;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_CONCURRENCY = 4;
const MAX_HOLDING_NOTICE_SYMBOLS = 6;
const MAX_FLASH_ITEMS = 12;
const MAX_NEWS_ITEMS = 20;
const DAY_MS = 86_400_000;
const BATCH_CHUNK_SIZE = 10;
const BATCH_CACHE_TTL_MS = 60_000;
const BATCH_CACHE_MAX_ENTRIES = 120;

/** 仅允许 HTTPS，或用于离线回环测试的本机 HTTP（127.0.0.1 / localhost / [::1]）。 */
export function isLoopbackHttpUrl(url) {
  const parsed = typeof url === 'string' ? URL.parse(url) : null;
  if (!parsed || parsed.protocol !== 'http:') return false;
  return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]' || parsed.hostname === '::1';
}

/** 规范化并校验同花顺 API 基础地址（与 Rust `validate_hithink_base_url` 同口径）。 */
export function validateHithinkBaseUrl(raw) {
  const normalized = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!normalized) return DEFAULT_HITHINK_BASE_URL;
  if (Array.from(normalized).length > 300 || /[\s\x00-\x1f\x7f]/.test(normalized)) {
    throw new AppError('同花顺 API 地址格式无效或过长');
  }
  if (/[?#]/.test(normalized)) {
    throw new AppError('同花顺 API 地址不能包含查询参数或片段');
  }
  const parsed = URL.parse(normalized);
  if (!parsed || !parsed.hostname || parsed.username || parsed.password) {
    throw new AppError('同花顺 API 地址须为有效的 HTTPS 地址');
  }
  if (parsed.protocol !== 'https:' && !isLoopbackHttpUrl(normalized)) {
    throw new AppError('同花顺 API 地址须使用 HTTPS（仅允许本机回环 HTTP 用于测试）');
  }
  return normalized;
}

/** 仅在显式启用、非空 Key 且地址合法时返回运行时配置，否则返回 null。 */
export function activeHithinkConfig(settings) {
  const ht = settings?.hithink;
  if (!ht || ht.enabled !== true) return null;
  const apiKey = typeof ht.apiKey === 'string' ? ht.apiKey.trim() : '';
  if (!apiKey || /[\x00-\x1f\x7f]/.test(apiKey)) return null;
  try {
    const baseUrl = validateHithinkBaseUrl(ht.baseUrl);
    const secs = Number.isFinite(Number(ht.timeoutSeconds))
      ? Math.min(30, Math.max(5, Math.trunc(Number(ht.timeoutSeconds))))
      : 10;
    return { baseUrl, apiKey, timeoutMs: secs * 1000 };
  } catch {
    return null;
  }
}

/** 统一转换为同花顺带交易所后缀的大写 thscode（例如 600519.SH / 000001.SZ）。 */
export function toThscode(symbol) {
  if (!symbol) return '';
  if (typeof symbol === 'string') {
    const parsed = normalizeSymbol(symbol);
    return `${parsed.code}.${parsed.market}`;
  }
  if (symbol.code && symbol.market) {
    return `${String(symbol.code).trim()}.${String(symbol.market).trim().toUpperCase()}`;
  }
  if (symbol.tencentCode) {
    const parsed = normalizeSymbol(symbol.tencentCode);
    return `${parsed.code}.${parsed.market}`;
  }
  return '';
}

/** 校验同花顺对某证券与复权模式的支持边界（与 Rust `Vendor::Hithink::supports` 一致）。 */
export function hithinkSupportsDaily(symbol, mode) {
  const kind = symbol?.kind;
  if (kind === 'stock') return mode === 'raw' || mode === 'qfq';
  if (kind === 'index') return mode === 'raw';
  // 官方文档明确 /api/fund/market/historical 固定返回前复权口径，严禁混入 raw 序列。
  if (kind === 'etf') return mode === 'qfq';
  return false;
}

function shanghaiDayMillis(dateStr, endOfDay = false) {
  if (!isBarDate(dateStr)) return null;
  const ms = Date.parse(`${dateStr}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

function shiftDate(dateStr, deltaDays) {
  const ms = shanghaiDayMillis(dateStr, false);
  if (ms == null) return dateStr;
  return getShanghaiTime(ms + deltaDays * DAY_MS).dateStr;
}

function thscodeToSymbolTag(thscode) {
  const match = /^(\d{6})\.(SH|SZ|BJ)$/.exec(String(thscode || '').trim().toUpperCase());
  return match ? `CN.${match[2]}.${match[1]}` : null;
}

/** 限制响应体体积，防止异常分块或超大报文耗尽内存。 */
async function readBoundedBody(response, maxBytes, apiKey) {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AppError('同花顺 API 响应体积超限', { code: 'hithink_invalid_data', status: 502 });
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new AppError('同花顺 API 响应体积超限', { code: 'hithink_invalid_data', status: 502 });
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AppError('同花顺 API 响应体积超限', { code: 'hithink_invalid_data', status: 502 });
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(sanitizeErrorMessage(error?.message || error, apiKey), { code: 'hithink_unavailable', status: 502 });
  } finally {
    reader.releaseLock();
  }
}

/**
 * 同花顺 REST 客户端：强制禁止重定向、4 并发限流、HTTP 429 与 code=4001 冷却退避及全错误脱敏。
 */
export class HithinkClient {
  #inFlight = 0;
  #queue = [];
  #throttledUntil = 0;
  #dailyCache = new Map();
  #lastBaseUrl = '';
  #lastApiKey = '';

  constructor({ now = Date.now, fetchImpl = globalThis.fetch } = {}) {
    this.now = now;
    this.fetchImpl = fetchImpl;
  }

  get throttledUntil() {
    return this.#throttledUntil;
  }

  /** 清空日线缓存并解除限流冷却（配置切换地址/密钥或禁用时调用）。 */
  reset() {
    this.#dailyCache.clear();
    this.#throttledUntil = 0;
  }

  getCachedDaily(thscode, mode, endDate, limit) {
    const key = `${thscode}:${mode}:${endDate}`;
    const entry = this.#dailyCache.get(key);
    if (!entry) return null;
    if (this.now() - entry.fetchedAt > BATCH_CACHE_TTL_MS) {
      this.#dailyCache.delete(key);
      return null;
    }
    if (entry.requestedLimit < limit) return null;
    return entry.bars.slice(-limit);
  }

  setCachedDaily(thscode, mode, endDate, requestedLimit, bars) {
    if (!Array.isArray(bars) || !bars.length) return;
    const key = `${thscode}:${mode}:${endDate}`;
    this.#dailyCache.delete(key);
    this.#dailyCache.set(key, { bars, requestedLimit, fetchedAt: this.now() });
    while (this.#dailyCache.size > BATCH_CACHE_MAX_ENTRIES) {
      const oldest = this.#dailyCache.keys().next().value;
      if (oldest === undefined) break;
      this.#dailyCache.delete(oldest);
    }
  }

  clearDailyCache() {
    this.#dailyCache.clear();
  }

  async #acquire() {
    if (this.#inFlight < MAX_CONCURRENCY) {
      this.#inFlight++;
      return;
    }
    await new Promise(resolve => this.#queue.push(resolve));
    this.#inFlight++;
  }

  #release() {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    const next = this.#queue.shift();
    if (next) next();
  }

  async getData(cfg, path, params = {}, { signal, maxBytes = MAX_BODY_BYTES } = {}) {
    if (!cfg?.apiKey || !cfg?.baseUrl) {
      throw new AppError('同花顺 API 未配置', { code: 'hithink_missing', status: 400 });
    }
    if ((this.#lastBaseUrl && this.#lastBaseUrl !== cfg.baseUrl) || (this.#lastApiKey && this.#lastApiKey !== cfg.apiKey)) {
      this.reset();
    }
    this.#lastBaseUrl = cfg.baseUrl;
    this.#lastApiKey = cfg.apiKey;
    if (this.now() < this.#throttledUntil) {
      throw new AppError('同花顺 API 限流冷却中', { code: 'hithink_rate_limited', status: 429 });
    }
    await this.#acquire();
    try {
      if (this.now() < this.#throttledUntil) {
        throw new AppError('同花顺 API 限流冷却中', { code: 'hithink_rate_limited', status: 429 });
      }
      const url = new URL(path, `${cfg.baseUrl}/`);
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
      const timeout = AbortSignal.timeout(cfg.timeoutMs || 10_000);
      const reqSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
      let response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'X-api-key': cfg.apiKey,
            Accept: 'application/json',
            'User-Agent': 'FinancialSoft/1.0'
          },
          signal: reqSignal
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new AppError(
          `同花顺 API 请求失败：${sanitizeErrorMessage(error?.message || error, cfg.apiKey)}`,
          { code: timeout.aborted ? 'hithink_timeout' : 'hithink_unavailable', status: 502 }
        );
      }

      const status = response.status;
      if (status >= 300 && status < 400) {
        throw new AppError('同花顺 API 响应异常重定向，已拒绝跟随', { code: 'hithink_unavailable', status: 502 });
      }
      if (status === 429) {
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        const cooldownMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(3600, Math.max(1, Math.trunc(retryAfter))) * 1000
          : DEFAULT_COOLDOWN_MS;
        this.#throttledUntil = this.now() + cooldownMs;
        throw new AppError('同花顺 API 触发限流 (HTTP 429)', { code: 'hithink_rate_limited', status: 429 });
      }
      if (status < 200 || status >= 300) {
        throw new AppError(`同花顺 API 返回 HTTP ${status}`, { code: 'hithink_unavailable', status: 502 });
      }

      const body = await readBoundedBody(response, maxBytes, cfg.apiKey);
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        throw new AppError('同花顺 API 返回无效 JSON', { code: 'hithink_invalid_data', status: 502 });
      }
      if (!payload || typeof payload !== 'object' || typeof payload.code !== 'number') {
        throw new AppError('同花顺 API 响应缺少 code 字段', { code: 'hithink_invalid_data', status: 502 });
      }
      if (payload.code === 4001) {
        this.#throttledUntil = this.now() + DEFAULT_COOLDOWN_MS;
        throw new AppError('同花顺 API 触发业务限流 (code=4001)', { code: 'hithink_rate_limited', status: 429 });
      }
      if (payload.code !== 0) {
        const detail = sanitizeErrorMessage(payload.message || 'upstream error', cfg.apiKey);
        const code = [3001, 3002, 3004].includes(payload.code) ? 'hithink_missing'
          : payload.code >= 1001 && payload.code <= 1003 ? 'hithink_invalid_data'
          : 'hithink_unavailable';
        throw new AppError(`同花顺 API 错误 code=${payload.code}: ${detail}`, { code, status: 502 });
      }
      if (payload.data == null) {
        throw new AppError('同花顺 API 返回空数据', { code: 'hithink_missing', status: 502 });
      }
      return payload.data;
    } finally {
      this.#release();
    }
  }
}

/**
 * 解析同花顺官方快照响应（股票/ETF/指数）：核对 thscode、换算股/手单位。
 * 实网探测确认（2026-12-16）：`data.timestamp` 为服务端响应时钟而非交易所撮合成交时间，
 * 因此保留在 `serverObservedAt` 仅供诊断，绝不伪造为 `quoteObservedAt` / `quoteDate` 通过实时新鲜度核验。
 */
export function parseHithinkQuote(data, symbol) {
  const items = data?.item;
  if (!Array.isArray(items) || !items.length) return null;
  const expected = toThscode(symbol);
  const matches = items.filter(entry =>
    typeof entry?.thscode === 'string' && entry.thscode.trim().toUpperCase() === expected);
  if (matches.length !== 1) return null;
  const item = matches[0];
  let serverObservedAt = null;
  if (data.timestamp !== undefined && data.timestamp !== null) {
    if (!Number.isInteger(data.timestamp) || !Number.isFinite(new Date(data.timestamp).getTime())) return null;
    serverObservedAt = data.timestamp;
  }
  const price = toNum(item.last_price);
  const prevClose = toNum(item.prev_price);
  if (!(price > 0) || !(prevClose > 0)) return null;
  const open = toNum(item.open_price);
  const high = toNum(item.high_price);
  const low = toNum(item.low_price);
  if (open > 0 && !hasValidOhlc({ open, close: price, high, low })) return null;
  const rawVol = toNum(item.volume);
  if (rawVol != null && rawVol < 0) return null;
  // 实网探测验证（2026-12-16）：股票、ETF 与指数的同花顺成交量均以「股/份」返回，统一 /100 折算为手。
  const volume = rawVol != null ? rawVol / 100 : null;
  const rawAmt = toNum(item.turnover);
  if (rawAmt != null && rawAmt < 0) return null;
  return {
    source: 'hithink',
    code: symbol.code,
    name: '',
    nameVerified: false,
    quoteDate: '',
    quoteObservedAt: null,
    quoteUnverified: true,
    serverObservedAt,
    price,
    prevClose,
    open: open > 0 ? open : null,
    high: high > 0 ? high : null,
    low: low > 0 ? low : null,
    limitUp: null,
    limitDown: null,
    volume,
    volumeRatio: null,
    amount: rawAmt ?? null,
    change: +(price - prevClose).toFixed(6),
    pctChange: +((price / prevClose - 1) * 100).toFixed(2)
  };
}

/** 获取单标同花顺快照（注意快照不含中文简称，主链路仅用于无名称校验要求的指数回退）。 */
export async function fetchHithinkQuote(symbol, settings, { client, now = Date.now, fetchImpl = globalThis.fetch, signal } = {}) {
  const cfg = activeHithinkConfig(settings);
  if (!cfg) return null;
  const sym = symbol?.code && symbol?.market && symbol?.kind ? symbol : normalizeSymbol(symbol?.tencentCode || symbol);
  const thscode = toThscode(sym);
  if (!thscode) return null;
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  const [path, params] = sym.kind === 'index'
    ? ['/api/a-share-index/prices/snapshot', { thscodes: thscode }]
    : sym.kind === 'etf'
      ? ['/api/fund/market/snapshot', { thscode }]
      : ['/api/a-share/prices/snapshot', { thscodes: thscode }];
  const data = await cli.getData(cfg, path, params, { signal });
  return parseHithinkQuote(data, sym);
}

/** 解析同花顺历史日线响应为标准 DailyBar 列表（整窗校验 OHLC/成交量/日期去重）。 */
export function parseHithinkDaily(data, symbol, { limit, endDate }) {
  if (typeof data?.thscode === 'string' && data.thscode.trim().toUpperCase() !== toThscode(symbol)) {
    return [];
  }
  if (typeof data?.interval === 'string' && data.interval !== '1d') {
    return [];
  }
  const items = data?.item;
  if (!Array.isArray(items) || !items.length) return [];
  const bars = [];
  const seenDates = new Set();
  for (const row of items) {
    if (!row || typeof row !== 'object' || !Number.isInteger(row.date_ms)) return [];
    const date = getShanghaiTime(row.date_ms).dateStr;
    if (!isBarDate(date) || seenDates.has(date)) return [];
    seenDates.add(date);
    const open = toNum(row.open_price);
    const high = toNum(row.high_price);
    const low = toNum(row.low_price);
    const close = toNum(row.close_price);
    const rawVol = toNum(row.volume);
    if (rawVol == null || rawVol < 0) return [];
    // 实网 660 根逐日对拍确认：股票、ETF 与指数日线成交量均为股/份，统一 /100 折算为手。
    const bar = { date, open, close, high, low, volume: rawVol / 100 };
    if (!hasValidOhlc(bar) || !hasValidDailyVolume(bar)) return [];
    bars.push(bar);
  }
  bars.sort((a, b) => a.date.localeCompare(b.date));
  const filtered = endDate ? bars.filter(b => b.date <= endDate) : bars;
  return filtered.slice(-limit);
}

function computeHistoricalRange(kind, { limit, day, through = '', now = Date.now }) {
  const today = isBarDate(day) ? day : getShanghaiTime(now()).dateStr;
  const endDate = isBarDate(through) ? through : today;
  const lookbackDays = Math.max(120, limit * 2 + 60);
  const maxSpanDays = kind === 'stock' ? 365 * 10 - 10 : 365 * 5 - 10;
  const floorDate = shiftDate(today, -maxSpanDays);
  let startDate = shiftDate(endDate, -lookbackDays);
  if (startDate < floorDate) startDate = floorDate;
  if (startDate > endDate) startDate = endDate;
  return {
    endDate,
    startMs: shanghaiDayMillis(startDate, false),
    endMs: shanghaiDayMillis(endDate, true)
  };
}

/**
 * 使用官方 `historical-batch` 接口按品种每 10 只一批并行预取日线并写入 60s 内存缓存。
 * 任意失败均吞错降级，单标采集会自动回退单标接口或其他数据源。
 */
export async function prefetchHithinkDailyBatch(
  symbols,
  settings,
  { modes = ['raw', 'qfq'], limit = 262, day = '', through = '', client, now = Date.now, fetchImpl = globalThis.fetch, signal } = {}
) {
  const cfg = activeHithinkConfig(settings);
  if (!cfg || !Array.isArray(symbols) || !symbols.length) return 0;
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  const normalized = [];
  const seen = new Set();
  for (const raw of symbols) {
    try {
      const sym = raw?.code && raw?.market && raw?.kind ? raw : normalizeSymbol(raw?.tencentCode || raw);
      const thscode = toThscode(sym);
      if (thscode && !seen.has(thscode)) {
        seen.add(thscode);
        normalized.push({ sym, thscode });
      }
    } catch {
      // 忽略无效代码
    }
  }
  if (!normalized.length) return 0;

  const jobs = [];
  for (const kind of ['stock', 'etf', 'index']) {
    const group = normalized.filter(entry => entry.sym.kind === kind);
    if (!group.length) continue;
    const { endDate, startMs, endMs } = computeHistoricalRange(kind, { limit, day, through, now });
    if (startMs == null || endMs == null) continue;
    const path = kind === 'stock'
      ? '/api/a-share/prices/historical-batch'
      : kind === 'etf'
        ? '/api/fund/market/historical-batch'
        : '/api/a-share-index/prices/historical-batch';
    for (const mode of modes) {
      if (!hithinkSupportsDaily({ kind }, mode)) continue;
      const missing = group.filter(entry => !cli.getCachedDaily(entry.thscode, mode, endDate, limit));
      for (let i = 0; i < missing.length; i += BATCH_CHUNK_SIZE) {
        const chunk = missing.slice(i, i + BATCH_CHUNK_SIZE);
        const byCode = new Map(chunk.map(entry => [entry.thscode, entry.sym]));
        const params = {
          thscodes: chunk.map(entry => entry.thscode).join(','),
          interval: '1d',
          start: startMs,
          end: endMs,
          ...(kind === 'stock' ? { adjust: mode === 'qfq' ? 'forward' : 'none' } : {})
        };
        jobs.push((async () => {
          const data = await cli.getData(cfg, path, params, { signal });
          const groups = Array.isArray(data?.item) ? data.item : [];
          let cached = 0;
          for (const itemGroup of groups) {
            const code = typeof itemGroup?.thscode === 'string' ? itemGroup.thscode.trim().toUpperCase() : '';
            const sym = byCode.get(code);
            if (!sym) continue;
            const bars = parseHithinkDaily(
              { thscode: code, interval: data?.interval ?? '1d', item: itemGroup.item },
              sym,
              { limit, endDate }
            );
            if (bars.length) {
              cli.setCachedDaily(code, mode, endDate, limit, bars);
              cached++;
            }
          }
          return cached;
        })());
      }
    }
  }
  const results = await Promise.allSettled(jobs);
  return results.reduce((sum, r) => sum + (r.status === 'fulfilled' ? r.value : 0), 0);
}

/** 创建可挂载到 `MarketHistory` 的同花顺日线候选源（优先命中批量预取缓存，未启用时 0 耗时返回空数组）。 */
export function createHithinkDailySource(getSettings, { client, now = Date.now, fetchImpl = globalThis.fetch } = {}) {
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  return {
    id: 'hithink',
    supportsHistoricalThrough: true,
    async bars(_context, symbol, { mode, limit, day, through = '' }) {
      const cfg = activeHithinkConfig(getSettings());
      if (!cfg) return [];
      const sym = symbol?.code && symbol?.market && symbol?.kind ? symbol : normalizeSymbol(symbol?.tencentCode || symbol);
      if (!hithinkSupportsDaily(sym, mode)) return [];
      const { endDate, startMs, endMs } = computeHistoricalRange(sym.kind, { limit, day, through, now });
      if (startMs == null || endMs == null) return [];
      const thscode = toThscode(sym);
      const cached = cli.getCachedDaily(thscode, mode, endDate, limit);
      if (cached) {
        return !through || cached.at(-1)?.date === through ? cached : [];
      }
      const [path, params] = sym.kind === 'stock'
        ? ['/api/a-share/prices/historical', {
            thscode, interval: '1d', start: startMs, end: endMs,
            adjust: mode === 'qfq' ? 'forward' : 'none'
          }]
        : sym.kind === 'index'
          ? ['/api/a-share-index/prices/historical', { thscode, interval: '1d', start: startMs, end: endMs }]
          : ['/api/fund/market/historical', { thscode, interval: '1d', start: startMs, end: endMs }];
      const data = await cli.getData(cfg, path, params);
      const bars = parseHithinkDaily(data, sym, { limit, endDate });
      if (bars.length) cli.setCachedDaily(thscode, mode, endDate, limit, bars);
      return !through || bars.at(-1)?.date === through ? bars : [];
    }
  };
}

/** 解析同花顺个股公告列表。 */
export function parseHithinkAnnouncements(data, limit = 6) {
  const list = data?.items;
  if (!Array.isArray(list)) {
    throw new AppError('同花顺公告响应格式无效', { code: 'hithink_invalid_data', status: 502 });
  }
  const out = [];
  for (const entry of list.slice(0, limit)) {
    if (!entry || typeof entry !== 'object') {
      throw new AppError('同花顺公告条目格式无效', { code: 'hithink_invalid_data', status: 502 });
    }
    const title = String(entry.title ?? '').trim();
    if (!title) continue;
    const date = typeof entry.date === 'string' ? entry.date.slice(0, 10) : '';
    if (!isBarDate(date)) continue;
    out.push({ title, date });
  }
  return out;
}

/** 获取同花顺个股近期公告（仅 A 股股票）。 */
export async function fetchHithinkAnnouncements(symbol, settings, { limit = 6, client, now = Date.now, fetchImpl = globalThis.fetch, signal } = {}) {
  const cfg = activeHithinkConfig(settings);
  if (!cfg) return null;
  const sym = symbol?.code && symbol?.market && symbol?.kind ? symbol : normalizeSymbol(symbol?.tencentCode || symbol);
  if (sym.kind !== 'stock') return [];
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  const data = await cli.getData(cfg, '/api/news/notice/list', {
    thscode: toThscode(sym),
    ctime: '0',
    limit: Math.min(20, Math.max(1, Math.trunc(limit))),
    classify: 'all'
  }, { signal });
  return parseHithinkAnnouncements(data, limit);
}

/**
 * 创建面向 `DailyReviewService` 的同花顺新闻上下文提供器（与 Rust `HithinkNewsProvider` 同口径）。
 * 未启用时自动回退为 `{ status: 'disabled', provider: 'none', items: [] }`；
 * 启用时优先拉取持仓 A 股近 3 日公告并补充复盘日及前一日 A 股快讯，任何异常均降级 `unavailable`。
 */
export function createHithinkNewsProvider(getSettings, getWatchlist, { client, now = Date.now, fetchImpl = globalThis.fetch } = {}) {
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  return {
    get id() {
      return activeHithinkConfig(getSettings()) ? 'hithink' : 'none';
    },
    async fetchNewsContext({ reviewDate, signal }) {
      const cfg = activeHithinkConfig(getSettings());
      if (!cfg) return { status: 'disabled', provider: 'none', items: [] };
      const watchlist = typeof getWatchlist === 'function' ? (getWatchlist() || []) : [];
      const holdingThscodes = [];
      for (const item of watchlist) {
        if (item?.positionStatus !== 'holding' || item?.kind !== 'stock') continue;
        const ths = toThscode(item);
        if (ths && !holdingThscodes.includes(ths)) {
          holdingThscodes.push(ths);
          if (holdingThscodes.length >= MAX_HOLDING_NOTICE_SYMBOLS) break;
        }
      }

      const noticeFloor = shiftDate(reviewDate, -3);
      const flashFloor = shiftDate(reviewDate, -1);
      let anyOk = false;

      const noticeResults = await Promise.allSettled(holdingThscodes.map(async thscode => {
        const data = await cli.getData(cfg, '/api/news/notice/list', {
          thscode, ctime: '0', limit: 5, classify: 'all'
        }, { signal, maxBytes: MAX_NEWS_BODY_BYTES });
        const rows = Array.isArray(data?.items) ? data.items : [];
        const tag = thscodeToSymbolTag(thscode);
        const items = [];
        for (const row of rows) {
          const date = typeof row?.date === 'string' ? row.date.slice(0, 10) : '';
          if (!isBarDate(date) || date < noticeFloor || date > reviewDate) continue;
          const title = String(row?.title ?? '').trim();
          if (!title) continue;
          items.push({
            date,
            source: '同花顺公告',
            title,
            ...(tag ? { symbols: [tag] } : {})
          });
        }
        return items;
      }));

      const flashResult = await cli.getData(cfg, '/api/news/flash/list', {
        tag_id: 21103, seq: '0'
      }, { signal, maxBytes: MAX_NEWS_BODY_BYTES })
        .then(data => ({ status: 'fulfilled', value: data }))
        .catch(reason => ({ status: 'rejected', reason }));

      const items = [];
      for (const res of noticeResults) {
        if (res.status !== 'fulfilled') continue;
        anyOk = true;
        for (const item of res.value) {
          if (items.length >= MAX_NEWS_ITEMS) break;
          items.push(item);
        }
      }

      if (flashResult.status === 'fulfilled') {
        anyOk = true;
        const rows = Array.isArray(flashResult.value?.items) ? flashResult.value.items : [];
        let flashCount = 0;
        for (const row of rows) {
          if (items.length >= MAX_NEWS_ITEMS || flashCount >= MAX_FLASH_ITEMS) break;
          if (!Number.isInteger(row?.create_time_ms)) continue;
          const date = getShanghaiTime(row.create_time_ms).dateStr;
          if (!isBarDate(date) || date < flashFloor || date > reviewDate) continue;
          const title = String(row?.title ?? '').trim();
          if (!title) continue;
          const summary = typeof row?.summary === 'string' && row.summary.trim() ? row.summary.trim() : undefined;
          items.push({
            date,
            source: '同花顺快讯',
            title,
            ...(summary ? { summary } : {})
          });
          flashCount++;
        }
      }

      if (!anyOk) {
        return { status: 'unavailable', provider: 'hithink', items: [] };
      }
      return { status: 'ok', provider: 'hithink', items };
    }
  };
}
