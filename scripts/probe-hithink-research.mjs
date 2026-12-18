import { getShanghaiTime, expectedTradingDates, latestCompletedTradingDate } from '../src/tradingClock.js';
import { isBarDate, hasValidOhlc } from '../src/input.js';

// 只读探测。只访问固定官方地址，不加载应用、用户配置、持仓或数据库。
// 接口约定 https://fuyao.aicubes.cn/docs/api-reference/ （指数、快讯、公告、财务指标、估值）
const origin = 'https://fuyao.aicubes.cn';
const stock = '600519.SH';
const dayMs = 86400000;
const maxBytes = 4 * 1024 * 1024;
const pageLimit = 8;
const ti = value => typeof value === 'string' && /^\d{6}\.TI$/.test(value);
const fields = rows => [...new Set(rows.flatMap(row => Object.keys(row ?? {})))]
  .filter(key => /^[a-z][a-z0-9_]{0,47}$/i.test(key)).slice(0, 80);
const list = value => Array.isArray(value) ? value : [];
const day = ms => getShanghaiTime(ms).dateStr;

/** 限制响应大小，错误只返回分类。限流、凭据失效后结束本轮，单个接口无权限仍检查其他能力。 */
function sampler(apiKey, fetchImpl) {
  const requests = [];
  let stopped = null;
  async function get(path, params) {
    if (stopped) return { outcome: 'not_run' };
    const url = new URL('/api/' + path, origin);
    url.search = new URLSearchParams(params);
    const info = { path, parameters: Object.keys(params), bytes: 0 };
    requests.push(info);
    const start = performance.now();
    const signal = AbortSignal.timeout(6000);
    let data;
    try {
      const res = await fetchImpl(url, { headers: { 'X-api-key': apiKey }, redirect: 'error', signal });
      info.http = res.status;
      if (!res.ok) {
        await res.body?.cancel();
        info.outcome = 'http_error';
      } else {
        const chunks = [];
        for await (const chunk of res.body) {
          info.bytes += chunk.length;
          if (info.bytes > maxBytes) break;
          chunks.push(chunk);
        }
        if (info.bytes > maxBytes) info.outcome = 'oversized';
        else {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          info.code = Number.isInteger(body?.code) ? body.code : null;
          if (info.code === 0 && body.data && typeof body.data === 'object') {
            data = body.data;
            info.outcome = 'ok';
            info.fields = fields([data]);
          } else info.outcome = info.code ? 'provider_error' : 'invalid_response';
        }
      }
    } catch (error) {
      info.outcome = signal.aborted ? 'timeout' : error instanceof SyntaxError ? 'invalid_json' : 'request_failed';
    }
    info.elapsedMs = Math.round(performance.now() - start);
    if (info.http === 429 || info.code === 4001) stopped = info.outcome = 'rate_limited';
    else if (info.http === 401 || [2001, 2004].includes(info.code)) stopped = info.outcome = 'credential_error';
    else if (info.http === 403 || info.code === 2003) info.outcome = 'unauthorized';
    return { ...info, data };
  }
  return { get, requests, get stopped() { return stopped; } };
}

/** 用上海日历检查日期覆盖。时间到达收盘仅说明所属交易日结束，不替供应商作定稿证明。 */
function inspectGroup(group, calendar) {
  const rows = list(group?.item);
  const dates = rows.map(row => row?.date_ms).filter(ms =>
    Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000).map(day);
  const seen = new Set(dates);
  const sorted = dates.toSorted();
  const latest = sorted.at(-1) ?? null;
  return {
    thscode: ti(group?.thscode) ? group.thscode : null, count: rows.length,
    first: sorted[0] ?? null, latest,
    latestSessionClosed: latest && calendar.expected.includes(latest),
    latestCompletedPresent: seen.has(calendar.last),
    missing: calendar.expected.filter(date => !seen.has(date)),
    invalidDates: rows.length - dates.length, duplicateDates: dates.length - seen.size,
    unexpected: [...seen].filter(date => !calendar.allowed.includes(date)),
    invalidOhlc: rows.filter(row => !hasValidOhlc({ open: row?.open_price, high: row?.high_price,
      low: row?.low_price, close: row?.close_price })).length
  };
}

async function inspectIndices(client, now) {
  const base = 'a-share-index/';
  const catalog = await client.get(base + 'catalog/ths-index-list', { tag: 'industry' });
  const rows = list(catalog.data?.item);
  const codes = [...new Set(rows.map(row => row?.thscode).filter(ti))];
  const startDate = day(now - 14 * dayMs);
  const last = latestCompletedTradingDate(now);
  const calendar = { last, expected: expectedTradingDates(startDate, last), allowed: expectedTradingDates(startDate, day(now)) };
  const params = { interval: '1d', start: Date.parse(startDate + 'T00:00:00+08:00'), end: now };
  const samples = [];
  const sizes = [1, 3, 10, 11];
  for (const size of sizes) {
    if (codes.length < size || client.stopped) break;
    const requested = codes.slice(0, size);
    const single = size === 1;
    const response = await client.get(base + 'prices/' + (single ? 'historical' : 'historical-batch'),
      { ...params, ...(single ? { thscode: codes[0] } : { thscodes: requested.join(',') }) });
    const { data, outcome, code } = response;
    const groups = single ? (data ? [data] : []) : list(data?.item);
    const details = groups.map(group => inspectGroup(group, calendar));
    const echoed = details.map(g => g.thscode);
    const missing = requested.filter(id => !echoed.includes(id));
    const unexpected = echoed.filter(id => !requested.includes(id));
    const complete = outcome === 'ok' && data.interval === '1d' && data.adjust == null &&
      !missing.length && !unexpected.length && groups.length === size &&
      details.every(g => !g.missing.length && !g.unexpected.length && !g.invalidDates && !g.duplicateDates && !g.invalidOhlc);
    samples.push({ size, outcome, code, requested, echoed, complete, missing, unexpected,
      possibleTruncation: outcome === 'ok' && (missing.length > 0 || details.some(g => g.missing.length > 0)),
      fields: fields(groups.flatMap(group => list(group?.item))), details });
  }
  const atLimit = samples.find(s => s.size === 10);
  const over = samples.find(s => s.size === 11);
  return {
    catalogCount: rows.length, distinctIndustries: codes.length, catalogFields: fields(rows),
    dateField: 'date_ms', units: { date_ms: 'Unix ms / Asia/Shanghai', prices: '指数点', volume: '股（接口约定）', turnover: '原始货币（接口约定）' },
    latestCompletedDate: last, vendorFinality: 'unverified', samples,
    largestCompleteBatch: samples.filter(s => s.size > 1 && s.complete).at(-1)?.size ?? null,
    confirmedBatchLimit: atLimit?.complete && over?.code === 1003 ? 10 : null
  };
}

function newsTime(row, flash) {
  if (flash) return Number.isSafeInteger(row?.create_time_ms) ? row.create_time_ms : NaN;
  const date = typeof row?.date === 'string' ? row.date.slice(0, 10) : '';
  return isBarDate(date) ? Date.parse(date + 'T00:00:00+08:00') : NaN;
}

/** 原样转发不透明游标。只汇总字段及覆盖情况，不输出标题、正文、链接、游标或原始 ID 值。 */
async function inspectNews(client, now, flash) {
  const path = flash ? 'news/flash/list' : 'news/notice/list';
  const cutoff = flash ? now - 2 * dayMs : Date.parse(day(now - 29 * dayMs) + 'T00:00:00+08:00');
  const cursorKey = flash ? 'seq' : 'ctime';
  const pages = [], cursors = new Set(), ids = new Set(), columns = new Set();
  let cursor = '0', oldest = null, newest = null, duplicates = 0, invalid = 0, missingId = 0;
  let reordered = false, corrections = 0, previous = Infinity, reason = 'page_cap';
  const correctionFields = new Set();
  for (let page = 0; page < pageLimit; page++) {
    cursors.add(cursor);
    const response = await client.get(path, flash ? { tag_id: 21103, seq: cursor } :
      { thscode: stock, classify: 'all', ctime: cursor });
    const rows = response.data?.items;
    if (!Array.isArray(rows)) { reason = response.outcome === 'ok' ? 'invalid_response' : response.outcome; break; }
    pages.push(rows.length);
    if (!rows.length) { reason = 'empty_page'; break; }
    for (const key of fields(rows)) columns.add(key);
    for (const row of rows) {
      const time = newsTime(row, flash);
      if (!(time > 0 && time <= now)) invalid++;
      else {
        if (time > previous) reordered = true;
        previous = time;
        oldest = Math.min(time, oldest ?? time);
        newest = Math.max(time, newest ?? time);
      }
      const id = flash ? row?.id ?? row?.seq : row?.guid ?? row?.seq;
      if (typeof id !== 'string' || !id) missingId++;
      else if (ids.has(id)) duplicates++;
      else ids.add(id);
      if (!flash && /更正|修订|修正|勘误|补充公告/.test(String(row?.title ?? ''))) {
        corrections++;
        for (const key of fields([row])) correctionFields.add(key);
      }
    }
    // 完整取到边界之前才停止，避免同日公告在下一页还有剩余。
    if (page > 0 && oldest != null && oldest < cutoff) { reason = 'past_cutoff'; break; }
    cursor = flash ? rows.at(-1)?.seq : response.data.next_ctime;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 256) { reason = 'no_cursor'; break; }
    if (cursors.has(cursor)) { reason = 'repeated_cursor'; break; }
  }
  const keys = [...columns];
  const display = ms => ms == null ? null : flash ? new Date(ms).toISOString() : day(ms);
  return {
    window: flash ? '48h' : '30 Shanghai calendar days', cursorKey,
    nextFrom: flash ? 'items[-1].seq' : 'next_ctime', defaultCount: pages[0] ?? null, pages,
    fields: keys, idFields: keys.filter(k => /^(id|seq|guid|news_id|notice_id)$/.test(k)),
    symbolFields: keys.filter(k => /stock|ticker|symbol|code|securit/.test(k)),
    correctionCandidates: flash ? undefined : { count: corrections, fields: [...correctionFields] },
    earliest: display(oldest), latest: display(newest), cutoff: display(cutoff),
    duplicates, invalid, missingId, reordered, reason, truncated: reason === 'page_cap',
    paginationAdvanced: pages.length >= 2 && pages[1] > 0 && ids.size > pages[0],
    observedWindowCovered: oldest != null && !invalid && !missingId && !duplicates && !reordered &&
      (!flash || newest >= cutoff) &&
      (reason === 'past_cutoff' || (!flash && reason === 'empty_page'))
  };
}

/** v2 指定的估值路径与当前文档中的快照接口分开报告，404 和参数错误均不能证明未授权。 */
async function inspectFinance(client, now) {
  const report = (Number(day(now).slice(0, 4)) - 1) + '-1';
  const indicators = await client.get('a-share/financials/indicators', { thscode: stock, report });
  const valuations = await client.get('a-share/valuations', { thscode: stock });
  const snapshot = await client.get('a-share/valuations/snapshot', { thscodes: stock });
  function describe(response, financial = false) {
    const { data, outcome } = response;
    const rows = financial ? list(data?.abilities).flatMap(a => list(a?.indicators)) : list(data?.item);
    const matches = financial ? data?.thscode === stock && data?.report === report :
      (data?.thscode === stock || rows.some(row => row?.thscode === stock));
    const access = outcome === 'unauthorized' ? 'unauthorized' :
      outcome === 'ok' && matches ? 'authorized' : 'unknown';
    return { access, outcome, rowFields: fields(rows), records: rows.length,
      indicatorIds: financial ? [...new Set(rows.map(r => r?.index_id)
        .filter(id => typeof id === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(id)))].slice(0, 60) : undefined };
  }
  const result = { stock, report, indicators: describe(indicators, true),
    valuations: describe(valuations), snapshot: describe(snapshot) };
  result.fallback = result.indicators.access === 'unauthorized' ? '仅公告 + 技术面，财务接口未授权' : null;
  return result;
}

/** 固定样本、串行、有限页数。仅向标准输出发送脱敏报告，未证实的能力保留未知。 */
export async function probeResearch({ apiKey, fetchImpl = fetch, now = Date.now(), log = console.log }) {
  const key = apiKey?.trim();
  if (!key || /[\x00-\x1f\x7f]/.test(key)) throw new Error('缺少有效的 HITHINK_FINANCE_API_KEY');
  const client = sampler(key, fetchImpl);
  const indices = await inspectIndices(client, now);
  const finance = await inspectFinance(client, now);
  const flash = await inspectNews(client, now, true);
  const notice = await inspectNews(client, now, false);
  const complete = !client.stopped && indices.confirmedBatchLimit === 10 &&
    indices.samples.slice(0, 3).every(s => s.complete) &&
    finance.indicators.access !== 'unknown' &&
    (finance.snapshot.access !== 'unknown' || finance.valuations.access !== 'unknown') &&
    flash.observedWindowCovered && notice.observedWindowCovered;
  const report = { asOf: new Date(now).toISOString(), indices, finance, flash, notice,
    requests: client.requests, stopped: client.stopped, complete };
  log(JSON.stringify(report, null, 2).replaceAll(key, '[MASKED]'));
  return complete;
}

if (import.meta.main) {
  const apiKey = process.env.HITHINK_FINANCE_API_KEY?.trim();
  if (!apiKey || /[\x00-\x1f\x7f]/.test(apiKey)) {
    console.error('当前会话缺少有效的 HITHINK_FINANCE_API_KEY，未发送请求。');
    process.exitCode = 2;
  } else {
    try {
      if (!await probeResearch({ apiKey })) {
        console.error('探测未覆盖全部契约，请检查脱敏报告。');
        process.exitCode = 1;
      }
    } catch {
      console.error('探测异常终止，未输出上游原文。');
      process.exitCode = 1;
    }
  }
}
