import { getShanghaiTime, expectedTradingDates } from '../tradingClock.js';
import { hasValidOhlc, isBarDate } from '../input.js';
import { sanitizeNewsContext } from '../reviewPayload.js';
import { shiftDay } from '../sectorTrend.js';
import { fetchHithinkBoardCatalog } from './hithink.js';

/** 单源研究目录，不把 .TI 注册为可交易证券。仅接受当前批次的独立行业身份。 */
export async function industryHistory(context, dates, busy) {
  const { client, cfg, epoch, signal } = context;
  const catalog = await fetchHithinkBoardCatalog(context, 'industry');
  const names = new Map();
  for (const row of catalog.item) {
    if (!/^\d{6}\.TI$/.test(row?.thscode) || names.has(row.thscode) ||
        typeof row.name !== 'string' || !row.name.trim()) throw new Error('行业目录无效');
    names.set(row.thscode, row.name.trim());
  }
  const codes = [...names.keys()];
  if (!codes.length) throw new Error('行业目录为空');
  const rows = [];
  for (let i = 0; i < codes.length; i += 10) {
    signal.throwIfAborted();
    if (busy()) throw new Error('主扫描优先');
    const batch = codes.slice(i, i + 10);
    const data = await client.getData(cfg, '/api/a-share-index/prices/historical-batch', {
      interval:'1d', start:Date.parse(dates[0]+'T00:00:00+08:00'),
      end:Math.min(context.now,Date.parse(dates.at(-1)+'T23:59:59+08:00')), thscodes:batch.join(',')
    }, { signal, epoch, priority:'low' });
    const groups = data.item;
    for (const group of groups) {
      const code = group?.thscode;
      if (!batch.includes(code) || groups.filter(g => g?.thscode === code).length !== 1 || !Array.isArray(group.item)) continue;
      const seen = new Map();
      for (const bar of group.item) {
        if (!Number.isSafeInteger(bar?.date_ms) || !Number.isFinite(new Date(bar.date_ms).getTime())) continue;
        const date = getShanghaiTime(bar.date_ms).dateStr;
        if (!dates.includes(date)) continue;
        const valid = hasValidOhlc({ open:bar.open_price, high:bar.high_price, low:bar.low_price, close:bar.close_price });
        seen.set(date, valid && !seen.has(date) ? bar.close_price : null);
      }
      for (const [j, tradeDate] of dates.entries()) {
        const close = seen.get(tradeDate), prior = seen.get(dates[j-1]);
        if (close > 0) rows.push({ tradeDate, code, name:names.get(code), close,
          pctChange:prior > 0 ? (close/prior-1)*100 : null, evidenceTier:'vendor_close',
          revisionBasis:'ths_1d', dataObservedAt:Date.parse(tradeDate+'T15:00:00+08:00') });
      }
    }
  }
  return { source:'hithink', rows, expectedCount:codes.length, dates };
}

function noticeTime(row) {
  const date = row?.date?.slice?.(0,10);
  if (!isBarDate(date)) return NaN;
  const clock = String(row.time ?? '').match(/(?:^|[ T])(\d\d:\d\d(?::\d\d)?)$/)?.[1];
  // 仅有日期时按收盘后归属，避免把未知发布时间的公告带入盘中。
  return Date.parse(date+'T'+(clock || '15:00')+'+08:00');
}

/** 将新闻转为有限、可追溯字段。不从任意 URL 或标题数字推断证券身份。 */
function newsRow(row, flash, scope, publishedAt, holidays) {
  const { dateStr:date, minutesOfDay } = getShanghaiTime(publishedAt);
  const [effectiveTradeDate] = expectedTradingDates(minutesOfDay >= 900 ? shiftDay(date,1) : date, shiftDay(date,40), holidays);
  const source = 'hithink';
  const clean = sanitizeNewsContext({ status:'ok', items:[{ ...row, source, date }] }).items[0];
  if (!clean || !effectiveTradeDate) return null;
  const vendorId = (flash ? row.id : row.guid) || row.seq;
  const symbols = flash ? [...new Set((Array.isArray(row.symbols) ? row.symbols : [])
    .filter(v => typeof v === 'string' && /^\d{6}\.(SH|SZ|BJ)$/.test(v)))] : [scope];
  return { publishedAt, effectiveTradeDate, source, title:clean.title, summary:clean.summary ?? '', symbols,
    vendorId: typeof vendorId === 'string' || Number.isSafeInteger(vendorId) ? String(vendorId) : null };
}

/** 限页查询，快讯最多八页；碰到停滞游标、坏行或截断不得宣称完整覆盖。 */
export async function researchNews({ client,cfg,epoch,signal,now,holidays }, category, scope) {
  const flash = category === 'flash';
  const floor = flash ? now - 48*3600000 : Date.parse(shiftDay(getShanghaiTime(now).dateStr,-29)+'T00:00:00+08:00');
  const items = [], seen = new Set();
  let cursor = '0', invalid = false;
  for (let page = 0; page < 8; page++) {
    seen.add(cursor);
    const data = await client.getData(cfg, '/api/news/'+category+'/list',
      flash ? { tag_id:21103, seq:cursor } : { thscode:scope, classify:'all', ctime:cursor },
      { priority:'low', signal, epoch });
    if (!Array.isArray(data.items)) throw new Error('新闻响应无效');
    let older = false;
    for (const row of data.items) {
      const publishedAt = flash ? row?.create_time_ms : noticeTime(row);
      if (!Number.isSafeInteger(publishedAt) || publishedAt <= 0 || publishedAt > now) { invalid = true; continue; }
      if (publishedAt < floor) { older = true; continue; }
      const item = newsRow(row, flash, scope, publishedAt, holidays);
      if (item) items.push(item);
      else invalid = true;
    }
    if (!data.items.length || older) return { items, reason: invalid ? 'invalid_rows' : null };
    cursor = String((flash ? data.items.at(-1)?.seq : data.next_ctime) ?? '');
    if (!cursor || seen.has(cursor)) return { items, reason:'cursor_stalled' };
  }
  return { items, reason:'page_cap' };
}

/** 探针确认的财务指标白名单。报告号沿用探针的上一年度 -1，原始值不推测单位。 */
export async function financialEvidence(client, cfg, scope, now, signal) {
  if (!cfg || !client) return { status:'not_configured' };
  const epoch = client.bindConfig(cfg);
  const report = (Number(getShanghaiTime(now).dateStr.slice(0,4))-1)+'-1';
  try {
    const data = await client.getData(cfg,'/api/a-share/financials/indicators',{ thscode:scope,report },
      { epoch,priority:'low',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]) });
    if (data.thscode !== scope || data.report !== report) return { status:'unavailable' };
    const fields = new Set(['calculate_operating_income_yoy_growth_ratio','calculate_parent_holder_net_profit_yoy_growth_ratio',
      'assets_debt_ratio','current_ratio','index_weighted_avg_roe','net_profit_cash_content']);
    const values = {};
    for (const group of data.abilities) for (const row of group.indicators ?? []) {
      if (!fields.has(row.index_id)) continue;
      const n = typeof row.value === 'string' && row.value.trim() ? Number(row.value) : row.value;
      if (Number.isFinite(n)) values[row.index_id] = n;
    }
    return Object.keys(values).length ? { status:'ok',report,values } : { status:'unavailable' };
  } catch (error) {
    client.assertEpoch(epoch);
    signal.throwIfAborted();
    return { status:/HTTP 403|code=2003\b/.test(error.message) ? 'unauthorized' : 'unavailable' };
  }
}
