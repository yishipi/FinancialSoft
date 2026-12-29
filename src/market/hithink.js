import { AppError, hasValidDailyVolume, hasValidOhlc, isBarDate, normalizeSymbol } from '../input.js';
import { sanitizeErrorMessage } from '../llm.js';
import { filterCompletedDailyBars, getShanghaiTime } from '../tradingClock.js';
import { toNum } from './sources.js';

export const DEFAULT_HITHINK_BASE_URL = 'https://fuyao.aicubes.cn';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_NEWS_BODY_BYTES = 1024 * 1024;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_CONCURRENCY = 4;
const LOW_MAX_INFLIGHT = 2;
const MAX_HOLDING_NOTICE_SYMBOLS = 6;
const MAX_FLASH_ITEMS = 12;
const MAX_NEWS_ITEMS = 20;
const DAY_MS = 86_400_000;
const BATCH_CHUNK_SIZE = 10;
const BATCH_CACHE_TTL_MS = 60_000;
const BATCH_CACHE_MAX_ENTRIES = 120;
const DAILY_BATCH_PATHS = {
  stock: '/api/a-share/prices/historical-batch',
  etf: '/api/fund/market/historical-batch',
  index: '/api/a-share-index/prices/historical-batch'
};

export const HITHINK_CONFIG_CHANGED = 'hithink_config_changed';

export function hithinkConfigChanged() {
  return new AppError('同花顺配置在采集期间已变更，请重试', { code: HITHINK_CONFIG_CHANGED, status: 409 });
}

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
  #lowInFlight = 0;
  #highQueue = [];
  #lowQueue = [];
  #throttledUntil = 0;
  #dailyCache = new Map();
  #lastBaseUrl = '';
  #lastApiKey = '';
  #epoch = 0;
  #epochAbort = new AbortController();

  get epochSignal() { return this.#epochAbort.signal; }

  constructor({ now = Date.now, fetchImpl = globalThis.fetch } = {}) {
    this.now = now;
    this.fetchImpl = fetchImpl;
  }

  get throttledUntil() {
    return this.#throttledUntil;
  }

  get epoch() {
    return this.#epoch;
  }

  assertEpoch(epoch) {
    if (epoch !== this.#epoch) throw hithinkConfigChanged();
  }

  /** 在读取缓存前绑定当前配置，旧端点的缓存不可成为新端点的结果。 */
  bindConfig(cfg) {
    if ((this.#lastBaseUrl && this.#lastBaseUrl !== cfg.baseUrl) || (this.#lastApiKey && this.#lastApiKey !== cfg.apiKey)) {
      this.reset();
    }
    this.#lastBaseUrl = cfg.baseUrl;
    this.#lastApiKey = cfg.apiKey;
    return this.#epoch;
  }

  /** 清空日线缓存并解除限流冷却（配置切换地址/密钥或禁用时调用）。 */
  reset() {
    const prior = this.#epochAbort;
    this.#epochAbort = new AbortController();
    this.#epoch++;
    this.#lastBaseUrl = '';
    this.#lastApiKey = '';
    this.#dailyCache.clear();
    this.#throttledUntil = 0;
    prior.abort(hithinkConfigChanged());
  }

  getCachedDaily(thscode, mode, endDate, limit, epoch = this.#epoch, requiredDate = '', minimum = limit) {
    this.assertEpoch(epoch);
    const key = `${thscode}:${mode}:${endDate}`;
    const entry = this.#dailyCache.get(key);
    if (!entry) return null;
    // 缓存只能在请求发起时的定稿阶段内复用，慢回包也不能把盘中柱升级为收盘证据。
    const now = this.now();
    const end = [{ date: endDate }];
    if (now - entry.startedAt > BATCH_CACHE_TTL_MS ||
        filterCompletedDailyBars(end, entry.startedAt).length !== filterCompletedDailyBars(end, now).length) {
      this.#dailyCache.delete(key);
      return null;
    }
    if (entry.bars.length < minimum || (requiredDate && !entry.bars.some(b => b.date === requiredDate))) return null;
    return entry.bars.slice(-limit);
  }

  setCachedDaily(thscode, mode, endDate, requestedLimit, bars, epoch, startedAt) {
    this.assertEpoch(epoch);
    if (!Array.isArray(bars) || !bars.length) return;
    const key = `${thscode}:${mode}:${endDate}`;
    const end = [{ date: endDate }];
    if (filterCompletedDailyBars(end, startedAt).length !== filterCompletedDailyBars(end, this.now()).length) return;
    const prior = this.#dailyCache.get(key);
    if (prior && this.getCachedDaily(thscode, mode, endDate, 1, epoch)) {
      const last = prior.bars.at(-1).date;
      if (last > bars.at(-1).date || (last === bars.at(-1).date &&
          (prior.bars.length > bars.length || (prior.bars.length === bars.length && prior.startedAt > startedAt)))) return;
    }
    this.#dailyCache.delete(key);
    this.#dailyCache.set(key, { bars, requestedLimit, startedAt });
    while (this.#dailyCache.size > BATCH_CACHE_MAX_ENTRIES) {
      const oldest = this.#dailyCache.keys().next().value;
      if (oldest === undefined) break;
      this.#dailyCache.delete(oldest);
    }
  }

  clearDailyCache() {
    this.#dailyCache.clear();
  }

  // 低优先级任务最多占两槽。授予槽位后由 getData 的 finally 独占释放责任。
  #drain() {
    while (this.#inFlight < MAX_CONCURRENCY) {
      const next = this.#highQueue.shift() ?? (this.#lowInFlight < LOW_MAX_INFLIGHT && this.#lowQueue.shift());
      if (!next) break;
      this.#inFlight++;
      if (next.low) this.#lowInFlight++;
      next.grant();
    }
  }

  #acquire(low, signal) {
    signal?.throwIfAborted();
    const queue = low ? this.#lowQueue : this.#highQueue;
    return new Promise((resolve, reject) => {
      const entry = { low, grant: () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      } };
      const cancel = () => {
        queue.splice(queue.indexOf(entry), 1);
        reject(signal.reason);
      };
      queue.push(entry);
      signal?.addEventListener('abort', cancel, { once: true });
      this.#drain();
    });
  }

  async getData(cfg, path, params = {}, { priority = 'high', signal, maxBytes = MAX_BODY_BYTES, epoch, fetchImpl = this.fetchImpl } = {}) {
    if (!cfg?.apiKey || !cfg?.baseUrl) {
      throw new AppError('同花顺 API 未配置', { code: 'hithink_missing', status: 400 });
    }
    epoch ??= this.bindConfig(cfg);
    this.assertEpoch(epoch);
    const checkRequest = () => {
      this.assertEpoch(epoch);
      signal?.throwIfAborted();
      if (this.now() < this.#throttledUntil) {
        throw new AppError('同花顺 API 限流冷却中', { code: 'hithink_rate_limited', status: 429 });
      }
    };

    checkRequest();
    const low = priority === 'low';
    await this.#acquire(low, signal);
    try {
      checkRequest();
      const url = new URL(path, `${cfg.baseUrl}/`);
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
      const timeout = AbortSignal.timeout(cfg.timeoutMs || 10_000);
      const reqSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
      let response;
      try {
        response = await fetchImpl(url.toString(), {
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
        this.assertEpoch(epoch);
        if (signal?.aborted) throw error;
        throw new AppError(
          `同花顺 API 请求失败：${sanitizeErrorMessage(error?.message || error, cfg.apiKey)}`,
          { code: timeout.aborted ? 'hithink_timeout' : 'hithink_unavailable', status: 502 }
        );
      }

      if (epoch !== this.#epoch || signal?.aborted) {
        await response.body?.cancel().catch(() => {});
        this.assertEpoch(epoch);
        signal?.throwIfAborted();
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

      const body = await readBoundedBody(response, maxBytes, cfg.apiKey).catch(error => {
        this.assertEpoch(epoch);
        throw error;
      });
      this.assertEpoch(epoch);
      signal?.throwIfAborted();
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
    } catch (error) {
      this.assertEpoch(epoch);
      throw error;
    } finally {
      this.#inFlight--;
      if (low) this.#lowInFlight--;
      this.#drain();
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

/** 板块查询仅占低优先级槽位，排队时间计入子请求预算。 */
async function boardData({ client, cfg, epoch, signal }, path, params, maxBytes) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  try {
    return await client.getData(cfg, '/api/a-share-index/' + path, params, {
      epoch, priority: 'low', maxBytes, signal: deadline
    });
  } catch (error) {
    client.assertEpoch(epoch);
    if (deadline.aborted) throw new AppError('同花顺板块查询超时', { status: 502, code: 'hithink_timeout' });
    throw error;
  }
}

// 实测行业及概念目录均不到 20 KiB，单独限制目录，不扩大全局响应上限。
export function fetchHithinkBoardCatalog(context, tag) {
  return boardData(context, 'catalog/ths-index-list', { tag }, 256 * 1024);
}

export function fetchHithinkIndexSnapshots(context, codes) {
  return boardData(context, 'prices/snapshot', { thscodes: codes.join(',') });
}

export function fetchHithinkConstituents(context, thscode) {
  return boardData(context, 'constituents/ths-stock-list', { thscode });
}

/** 解析同花顺历史日线响应为标准 DailyBar 列表（整窗校验 OHLC/成交量/日期去重）。 */
export function parseHithinkDaily(data, symbol, { limit, endDate, mode, allowMissingVolume = false }) {
  if (!hithinkSupportsDaily(symbol, mode)) return [];
  const expected = toThscode(symbol);
  if (Object.hasOwn(data ?? {}, 'thscode') && data.thscode !== expected) return [];
  if (Object.hasOwn(data ?? {}, 'interval') && data.interval !== '1d') return [];
  if (Object.hasOwn(data ?? {}, 'adjust') && data.adjust !== dailyAdjustment(symbol.kind, mode)) return [];
  const items = data?.item;
  if (!Array.isArray(items) || !items.length) return [];
  const bars = [];
  const seenDates = new Set();
  for (const row of items) {
    if (!row || typeof row !== 'object' || !Number.isInteger(row.date_ms) || !Number.isFinite(new Date(row.date_ms).getTime())) return [];
    const date = getShanghaiTime(row.date_ms).dateStr;
    if (!isBarDate(date) || seenDates.has(date)) return [];
    seenDates.add(date);
    const open = toNum(row.open_price);
    const high = toNum(row.high_price);
    const low = toNum(row.low_price);
    const close = toNum(row.close_price);
    const rawVol = toNum(row.volume);
    const absent = row.volume == null || (typeof row.volume === 'string' && !row.volume.trim());
    if (rawVol == null ? !(allowMissingVolume && absent) : rawVol < 0) return [];
    // 实网 660 根逐日对拍确认：股票、ETF 与指数日线成交量均为股/份，统一 /100 折算为手。
    const bar = { date, open, close, high, low, volume: rawVol == null ? null : rawVol / 100 };
    if (!hasValidOhlc(bar) || !hasValidDailyVolume(bar)) return [];
    bars.push(bar);
  }
  bars.sort((a, b) => a.date.localeCompare(b.date));
  const filtered = endDate ? bars.filter(b => b.date <= endDate) : bars;
  return filtered.slice(-limit);
}

function dailyAdjustment(kind, mode) {
  return kind !== 'stock' ? null : mode === 'qfq' ? 'forward' : 'none';
}

/** 批量端点每组必须回显身份，股票复权与指数、ETF 的固定口径分别校验。 */
function parseHithinkDailyBatch(data, byCode, { kind, limit, endDate, mode, allowMissingVolume }) {
  if (data?.interval !== '1d' || data.adjust !== dailyAdjustment(kind, mode) || !Array.isArray(data.item)) return new Map();
  const groups = new Map();
  for (const entry of data.item) {
    const code = entry?.thscode;
    if (!byCode.has(code) || groups.has(code) || !Array.isArray(entry.item)) return new Map();
    groups.set(code, parseHithinkDaily({
      thscode: code, interval: data.interval, adjust: data.adjust, item: entry.item
    }, byCode.get(code), { limit, endDate, mode, allowMissingVolume }));
  }
  return groups;
}

function batchDailyParams(kind, codes, mode, start, end) {
  return {
    thscodes: codes.join(','), interval: '1d', start, end,
    ...(kind === 'stock' ? { adjust: dailyAdjustment(kind, mode) } : {})
  };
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
 * 批量预取失败时，单标采集可重试单只标的的批量请求或改用其他数据源。
 */
export async function prefetchHithinkDailyBatch(
  symbols,
  settings,
  { requiredDate = '', priceEvidence, priority = 'high', modes = ['raw', 'qfq'], limit = 262, day = '', through = '', client, now = Date.now, fetchImpl = globalThis.fetch, signal } = {}
) {
  const cfg = activeHithinkConfig(settings);
  if (!cfg || !Array.isArray(symbols) || !symbols.length) return 0;
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  const epoch = cli.bindConfig(cfg);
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
    for (const mode of modes) {
      if (!hithinkSupportsDaily({ kind }, mode)) continue;
      const missing = group.filter(entry => !cli.getCachedDaily(entry.thscode, mode, endDate, limit, epoch, requiredDate || through));
      for (let i = 0; i < missing.length; i += BATCH_CHUNK_SIZE) {
        const chunk = missing.slice(i, i + BATCH_CHUNK_SIZE);
        const byCode = new Map(chunk.map(entry => [entry.thscode, entry.sym]));
        const params = batchDailyParams(kind, [...byCode.keys()], mode, startMs, endMs);
        jobs.push((async () => {
          const startedAt = cli.now();
          const data = await cli.getData(cfg, DAILY_BATCH_PATHS[kind], params, { signal, epoch, priority });
          signal?.throwIfAborted();
          const groups = parseHithinkDailyBatch(data, byCode, { kind, limit, endDate, mode,
            allowMissingVolume: mode === 'raw' && Boolean(priceEvidence) });
          let cached = 0;
          for (const [code, bars] of groups) {
            if (!bars.length) continue;
            // 缺量原价仅作本次选股的反证，不得写入正式日线缓存。
            if (bars.some(bar => bar.volume == null)) {
              priceEvidence.set(code, bars);
              continue;
            }
            cli.setCachedDaily(code, mode, endDate, limit, bars, epoch, startedAt);
            cached++;
          }
          return cached;
        })());
      }
    }
  }
  const results = await Promise.allSettled(jobs);
  cli.assertEpoch(epoch);
  signal?.throwIfAborted();
  return results.reduce((sum, r) => sum + (r.status === 'fulfilled' ? r.value : 0), 0);
}

/** 创建可挂载到 `MarketHistory` 的同花顺日线候选源（优先命中批量预取缓存，未启用时 0 耗时返回空数组）。 */
export function createHithinkDailySource(getSettings, { client, now = Date.now, fetchImpl = globalThis.fetch } = {}) {
  const cli = client ?? new HithinkClient({ now, fetchImpl });
  return {
    id: 'hithink',
    supportsHistoricalThrough: true,
    async bars(_context, symbol, { mode, limit, day, through = '', force = false }) {
      const cfg = activeHithinkConfig(getSettings());
      if (!cfg) return [];
      const sym = symbol?.code && symbol?.market && symbol?.kind ? symbol : normalizeSymbol(symbol?.tencentCode || symbol);
      if (!hithinkSupportsDaily(sym, mode)) return [];
      const { endDate, startMs, endMs } = computeHistoricalRange(sym.kind, { limit, day, through, now });
      if (startMs == null || endMs == null) return [];
      const thscode = toThscode(sym);
      const epoch = cli.bindConfig(cfg);
      const cached = !force && cli.getCachedDaily(thscode, mode, endDate, limit, epoch);
      if (cached && (!through || cached.at(-1)?.date === through)) return cached;

      const { kind } = sym;
      const params = batchDailyParams(kind, [thscode], mode, startMs, endMs);
      const startedAt = cli.now();
      const data = await cli.getData(cfg, DAILY_BATCH_PATHS[kind], params, { epoch });
      const bars = parseHithinkDailyBatch(data, new Map([[thscode, sym]]), { kind, limit, endDate, mode }).get(thscode) ?? [];
      cli.setCachedDaily(thscode, mode, endDate, limit, bars, epoch, startedAt);
      return !through || bars.at(-1)?.date === through ? bars : [];
    }
  };
}

/** 解析同花顺个股公告列表。 */
export function parseHithinkAnnouncements(data, limit = 6, { maxDate = getShanghaiTime().dateStr } = {}) {
  const list = data?.items;
  if (!Array.isArray(list)) {
    throw new AppError('同花顺公告响应格式无效', { code: 'hithink_invalid_data', status: 502 });
  }
  const out = [];
  for (const entry of list) {
    if (out.length >= limit) break;
    if (!entry || typeof entry !== 'object') {
      throw new AppError('同花顺公告条目格式无效', { code: 'hithink_invalid_data', status: 502 });
    }
    const title = String(entry.title ?? '').trim();
    if (!title) continue;
    const date = typeof entry.date === 'string' ? entry.date.slice(0, 10) : '';
    if (!isBarDate(date) || date > maxDate) continue;
    const row = { title, date };
    const id = String(entry.id ?? entry.notice_id ?? entry.seq ?? '').trim();
    const url = String(entry.url ?? entry.link ?? '').trim();
    if (id) Object.defineProperty(row, 'id', { value: id, enumerable: false });
    if (url) Object.defineProperty(row, 'url', { value: url, enumerable: false });
    out.push(row);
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
  return parseHithinkAnnouncements(data, limit, { maxDate: getShanghaiTime(now()).dateStr });
}

/**
 * 创建面向 `DailyReviewService` 的同花顺新闻上下文提供器（与 Rust `HithinkNewsProvider` 同口径）。
 * 未启用时自动回退为 `{ status: 'disabled', provider: 'none', items: [] }`；
 * 启用时优先拉取持仓 A 股近 3 日公告并补充复盘日及前一日 A 股快讯，任何异常均降级 `unavailable`。
 */
export function createHithinkNewsProvider(getSettings, getWatchlist, { client, now = Date.now, fetchImpl } = {}) {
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

      const epoch = cli.bindConfig(cfg);
      const noticeFloor = shiftDate(reviewDate, -3);
      const flashFloor = shiftDate(reviewDate, -1);
      let anyOk = false;

      const noticeResults = await Promise.allSettled(holdingThscodes.map(async thscode => {
        const data = await cli.getData(cfg, '/api/news/notice/list', {
          thscode, ctime: '0', limit: 5, classify: 'all'
        }, { signal, epoch, fetchImpl, maxBytes: MAX_NEWS_BODY_BYTES });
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

      cli.assertEpoch(epoch);
      const flashResult = await cli.getData(cfg, '/api/news/flash/list', {
        tag_id: 21103, seq: '0'
      }, { signal, epoch, fetchImpl, maxBytes: MAX_NEWS_BODY_BYTES })
        .then(data => ({ status: 'fulfilled', value: data }))
        .catch(reason => ({ status: 'rejected', reason }));
      cli.assertEpoch(epoch);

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
