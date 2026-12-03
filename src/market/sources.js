import { AppError, hasValidDailyVolume, hasValidOhlc, isBarDate, MARKET_VERIFICATION_REQUIRED } from '../input.js';
import { isIntradayCloseTime } from '../intradayKlines.js';

export const EM_HEADERS = {
  Referer: 'https://quote.eastmoney.com/',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9'
};
export const QQ_HEADERS = { ...EM_HEADERS, Referer: 'https://gu.qq.com/' };
const SINA_HEADERS = { ...EM_HEADERS, Referer: 'https://finance.sina.com.cn/' };
const TENCENT_MARKET_HOSTS = new Set(['qt.gtimg.cn', 'ifzq.gtimg.cn', 'web.ifzq.gtimg.cn', 'proxy.finance.qq.com']);

/** 报价和 K 线端点使用同一份验证地址范围。 */
export function isTencentMarketUrl(url) {
  const parsed = URL.parse(url);
  return parsed?.protocol === 'https:' && TENCENT_MARKET_HOSTS.has(parsed.host) && !parsed.username && !parsed.password;
}

/** 脱离 Playwright 沙盒时使用 Node 24 原生 fetch 读取上游 HTTP 响应。 */
async function nativeGet(url, { headers, timeout = 10_000 }) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', ...headers }, signal: AbortSignal.timeout(timeout) });
  const headerMap = Object.fromEntries([...res.headers.entries()].map(([k, v]) => [k.toLowerCase(), v]));
  let cachedBuffer = null;
  const readBuffer = async () => {
    if (!cachedBuffer) cachedBuffer = Buffer.from(await res.arrayBuffer());
    return cachedBuffer;
  };
  return {
    status: () => res.status,
    ok: () => res.ok,
    headers: () => headerMap,
    body: readBuffer,
    text: async () => (await readBuffer()).toString('utf8'),
    json: async () => JSON.parse((await readBuffer()).toString('utf8')),
    dispose: async () => { if (!res.bodyUsed) await res.body?.cancel(); }
  };
}

/** 将来源响应限制在采集边界，释放常驻请求上下文中的响应；context 为空时回退原生 fetch。 */
export async function readApiResponse(context, url, headers, parse = res => res.json()) {
  if (context?.withRequestContext) return context.withRequestContext(active => readApiResponse(active, url, headers, parse));
  const response = context?.request?.get
    ? await context.request.get(url, { headers, timeout: 10_000 })
    : await nativeGet(url, { headers, timeout: 10_000 });
  try {
    const status = response.status?.();
    const html = response.headers?.()['content-type']?.includes('text/html');
    if (isTencentMarketUrl(url) && (html || [403, 429, 501].includes(status))) {
      const page = await response.text?.().catch(() => '');
      if (page && (/waf\.tencent\./i.test(page) || /^\s*</.test(page) && html && status === 200)) {
        const error = new AppError('腾讯行情要求浏览器验证，请在主沙盒完成后重试', { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
        error.verificationUrl = url;
        throw error;
      }
    }
    if (!response.ok()) return { ok: false, status };
    return { ok: true, data: await parse(response) };
  } finally {
    try { await response.dispose?.(); } catch { /* 响应上下文可能已关闭。 */ }
  }
}

export function toNum(value) {
  if (value == null || (typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 东财各端点的行情身份统一使用市场 ID 和六位代码。 */
export function eastmoneySecurityId(market, code) {
  return /^[01]$/.test(String(market)) && typeof code === 'string' && /^\d{6}$/.test(code) ? `${market}.${code}` : null;
}

/** 东财历史端点必须返回请求证券的交易所和六位代码。 */
export function matchesEastmoneySecurity(data, secid) {
  const received = eastmoneySecurityId(data?.market, data?.code);
  return received !== null && received === secid;
}

function volumeInLots(value, scale = 1) {
  const volume = toNum(value);
  return volume != null && volume >= 0 ? volume / scale : null;
}

function parseDailyRow([date, open, close, high, low, volume, event], scale, keepExRightDate = false) {
  if (!isBarDate(date)) return null;
  const bar = { date, open: toNum(open), close: toNum(close), high: toNum(high), low: toNum(low), volume: volumeInLots(volume, scale) };
  if (volume != null && String(volume).trim() !== '' && bar.volume == null) return null;
  if (keepExRightDate && event?.cqr === date && isBarDate(event.djr) && event.djr < date) {
    bar.exRightPreviousDate = event.djr;
    if (typeof event.FHcontent === 'string' && event.FHcontent.length <= 120) {
      bar.exRightDistribution = event.FHcontent.trim();
    }
  }
  return hasValidOhlc(bar) ? bar : null;
}

/** 仅接受 A 股分钟结束时间，统一为上海时区的无偏移时间字符串。 */
export function parseIntradayBarRow(row, period, scale = 1) {
  if (!Array.isArray(row) || row.length < 5) return null;
  const stamp = String(row[0] ?? '').trim().match(/^(\d{4})-?(\d{2})-?(\d{2})[ T]?(\d{2}):?(\d{2})(?::?00)?$/);
  if (!stamp) return null;
  const [, y, m, d, hour, minute] = stamp;
  const time = `${hour}:${minute}`;
  const bar = parseDailyRow([`${y}-${m}-${d}`, ...row.slice(1, 6)], scale);
  return bar && isIntradayCloseTime(time, period) ? { ...bar, ts: `${bar.date} ${time}`, time } : null;
}

/** 不接受截去坏行后的价格序列。重复时间也交由下一来源重试。 */
function parseSeries(rows, period, limit, scale = 1, keepExRightDate = false) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const parsed = rows.map(row => Array.isArray(row)
    ? period ? parseIntradayBarRow(row, period, scale) : parseDailyRow(row, scale, keepExRightDate)
    : null);
  if (parsed.some(bar => !bar || (!period && !hasValidDailyVolume(bar)))) return [];
  const key = period ? 'ts' : 'date';
  if (new Set(parsed.map(bar => bar[key])).size !== parsed.length) return [];
  return parsed.sort((a, b) => a[key].localeCompare(b[key])).slice(-limit);
}

async function get(context, url, headers, parse) {
  return (await readApiResponse(context, url, headers, parse)).data;
}

const tencent = (endpoint, dailyRoute = 'fqkline/get') => ({
  id: 'tencent',
  supportsHistoricalThrough: true,
  async bars(context, { tencentCode }, { period, mode, limit, adjustedDates, through = '' }) {
    // 日线接口要求保留复权参数的槽位，不复权时提交空值。
    const route = period ? `kline/mkline?param=${tencentCode},${period},,${limit}`
      : `${dailyRoute}?param=${tencentCode},day,,${through},${limit},${mode === 'qfq' ? 'qfq' : ''}`;
    const data = await get(context, `${endpoint}/${route}`, QQ_HEADERS);
    if (data?.code !== 0) return [];
    const node = data?.data?.[tencentCode];
    // 隐式 day 回退不能覆盖重叠交易日已有的复权证据。
    const fallback = Array.isArray(node?.day) && !node.day.some(row => adjustedDates?.has(row?.[0])) ? node.day : undefined;
    const rows = period ? node?.[period] : mode === 'qfq' ? node?.qfqday ?? fallback : node?.day;
    const bars = parseSeries(rows, period, limit, 1, mode === 'qfq' && Array.isArray(node?.qfqday));
    return !through || bars.at(-1)?.date === through ? bars : [];
  }
});

const eastmoney = {
  id: 'eastmoney',
  supportsHistoricalThrough: true,
  async bars(context, { secid }, { period, mode, limit, through }) {
    if (!secid) return [];
    const end = through?.replaceAll('-', '') ?? '20500101';
    const data = await get(context, `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56&klt=${period ? Number(period.slice(1)) : 101}&fqt=${mode === 'qfq' ? 1 : 0}&lmt=${limit}&end=${end}`, EM_HEADERS);
    const payload = data?.data;
    if (!matchesEastmoneySecurity(payload, secid) || !Array.isArray(payload.klines)) return [];
    return parseSeries(payload.klines.map(line => typeof line === 'string' ? line.split(',') : null), period, limit);
  }
};

const sina = {
  id: 'sina',
  async bars(context, { tencentCode }, { period, mode, limit }) {
    if (mode === 'qfq' || tencentCode.startsWith('bj')) return [];
    const data = await get(context, `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${tencentCode}&scale=${period ? Number(period.slice(1)) : 240}&ma=no&datalen=${limit}`, SINA_HEADERS);
    const rows = Array.isArray(data) ? data.map(row => row && [row.day, row.open, row.close, row.high, row.low, row.volume]) : [];
    return parseSeries(rows, period, limit, 100);
  }
};

const sohu = {
  id: 'sohu',
  async bars(context, { tencentCode, kind }, { period, mode, limit, day }) {
    if (period || mode === 'qfq' || kind !== 'stock' || tencentCode.startsWith('bj')) return [];
    const start = new Date(Date.parse(day) - (limit * 2 + 45) * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
    const code = 'cn_' + tencentCode.slice(2);
    const data = await get(context, `https://q.stock.sohu.com/hisHq?code=${code}&start=${start}&end=${day.replaceAll('-', '')}&stat=0&order=A&period=d&rt=json`, SINA_HEADERS,
      async res => JSON.parse(new TextDecoder('gbk').decode(await res.body())));
    const result = Array.isArray(data) && data.find(item => item?.status === 0 && item.code === code);
    const rows = result?.hq?.map(row => Array.isArray(row) ? [row[0], row[1], row[2], row[6], row[5], row[7]] : null);
    return parseSeries(rows, null, limit);
  }
};

// 腾讯行情的多个入口共用来源 ID，核验时只算一个供应商。
const tencentFinance = tencent('https://proxy.finance.qq.com/ifzqgtimg/appstock/app', 'newfqkline/get');
const tencentLegacy = tencent('https://ifzq.gtimg.cn/appstock/app');
export const dailySources = [tencentFinance, tencent('https://web.ifzq.gtimg.cn/appstock/app'), tencentLegacy, eastmoney, sina, sohu];
export const minuteSources = [tencentFinance, tencentLegacy, eastmoney, sina];

/** 新浪仅提供有标的身份且带日期的报价，用于独立回退。 */
export async function fetchSinaQuote(context, code, name) {
  if (code.startsWith('bj')) return null;
  const body = await get(context, `https://hq.sinajs.cn/list=${code}`, SINA_HEADERS,
    async res => new TextDecoder('gbk').decode(await res.body()));
  if (!body?.startsWith(`var hq_str_${code}="`)) return null;
  const [label, openText, prevText, current, highText, lowText, , , vol, amount, ...rest] = body.split('"')[1].split(',');
  const [quoteDate, time] = rest.slice(20, 22);
  const price = toNum(current);
  const prevClose = toNum(prevText);
  const quoteObservedAt = Date.parse(`${quoteDate}T${time}+08:00`);
  if (!(price > 0 && prevClose > 0) || !Number.isFinite(quoteObservedAt) || !isBarDate(quoteDate)) return null;
  const open = toNum(openText), high = toNum(highText), low = toNum(lowText);
  if (open > 0 && !hasValidOhlc({ open, close: price, high, low })) return null;
  return {
    source: 'sina-sandbox', code: code.slice(2), name: label || name, quoteDate, quoteObservedAt, price, prevClose,
    open, high, low, volume: volumeInLots(vol, 100), amount: toNum(amount),
    change: price - prevClose, pctChange: (price / prevClose - 1) * 100
  };
}
