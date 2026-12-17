import { hasValidOhlc, isBarDate } from '../input.js';
import { getShanghaiTime, tradingDateEvidence, tradingDateState } from '../tradingClock.js';
import { priceTick } from '../priceBasis.js';
import { SLOTS } from '../intradayResample.js';
import { dailySources, EM_HEADERS, matchesEastmoneySecurity, nativeGet, QQ_HEADERS, SINA_HEADERS, toNum } from './sources.js';

const vendors = ['eastmoney', 'sina', 'tencent'];
const supported = (id, sym) => !(id === 'sina' && sym.market === 'SZ' && sym.kind === 'index') &&
  !(id === 'tencent' && sym.market === 'BJ');

/** 腾讯科创板原始量为股，不能凭日线和残缺分钟的比值猜单位。新浪日线适配器已换算为手。 */
export function rawDailyLots(sym, vendor, volume) {
  if (!Number.isFinite(volume) || volume < 0) return null;
  return vendor === 'tencent' && sym.kind === 'stock' && sym.code.startsWith('688') ? volume / 100 : volume;
}

function endpoint(id, sym, multi) {
  if (id === 'eastmoney') return [EM_HEADERS, 'https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=' +
    sym.secid + '&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=' + (multi ? 5 : 1) + '&iscr=0'];
  if (id === 'sina') return [SINA_HEADERS, 'https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_x=/CN_MarketDataService.getKLineData?symbol=' +
    sym.tencentCode + '&scale=1&ma=no&datalen=' + (multi ? 1024 : 250)];
  return [QQ_HEADERS, 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/kline/mkline?param=' + sym.tencentCode + ',m1,,320'];
}

function decodeRows(id, sym, body) {
  if (id === 'sina') {
    const match = body.match(/(?:^|\n)\s*var\s+_x\s*=\s*\(([\s\S]*?)\)\s*;?\s*$/);
    const data = match && JSON.parse(match[1]);
    return { rows: data?.map(b => [b.day, b.open, b.close, b.high, b.low, b.volume, b.amount]) };
  }
  const { data, code, rc } = JSON.parse(body);
  if (id === 'eastmoney') {
    if (rc !== 0 || !matchesEastmoneySecurity(data, sym.secid)) return {};
    return { rows: data.trends?.map(row => row.split(',')), preClose: toNum(data.preClose) };
  }
  if (code !== 0) return {};
  return { rows: data?.[sym.tencentCode]?.m1 };
}

/** 单个坏日不影响相邻交易日。重复、越界、残缺字段整日退回下一源。 */
export function parseMinuteDays(id, sym, body, now, holidays = []) {
  const { rows, preClose } = decodeRows(id, sym, body);
  const result = new Map();
  if (!Array.isArray(rows)) return result;
  const clock = getShanghaiTime(now);
  const calendar = tradingDateEvidence([], holidays);
  const grouped = new Map(), rejected = new Set();
  for (const row of rows) {
    if (!Array.isArray(row)) return new Map();
    const [time, o, c, h, l, v, amt] = row;
    const key = id === 'tencent' ? String(time).replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3 $4:$5') : time;
    const parts = /^(\d{4}-\d\d-\d\d) (\d\d):([0-5]\d)(?::00)?$/.exec(key);
    if (!parts || !isBarDate(parts[1])) return new Map();
    const date = parts[1], minute = Number(parts[2]) * 60 + Number(parts[3]);
    if (date > clock.dateStr || tradingDateState(date, calendar) === 'closed') continue;
    if (minute >= 555 && minute < 570) continue;
    const day = grouped.get(date) ?? new Map();
    grouped.set(date, day);
    const amount = id === 'tencent' ? null : toNum(amt);
    const volume = toNum(v);
    const prices = { open: toNum(o), high: toNum(h), low: toNum(l), close: toNum(c) };
    if ((!SLOTS.includes(minute) && (minute !== 570 || id === 'sina')) || day.has(minute) ||
        !hasValidOhlc(prices) || volume == null || volume < 0 || (id !== 'tencent' && (amount == null || amount < 0))) {
      rejected.add(date);
      continue;
    }
    const volumeLots = id === 'sina' ? volume / 100 : rawDailyLots(sym, id, volume);
    day.set(minute, { tradeDate: date, minute, ...prices, volumeLots, amount, source: id });
  }
  const latest = [...grouped.keys()].sort().at(-1);
  for (const [date, day] of grouped) {
    if (rejected.has(date)) continue;
    const opening = day.get(570);
    if (opening) {
      const first = day.get(571);
      day.delete(570);
      if (first) {
        first.open = opening.open;
        first.high = Math.max(first.high, opening.high);
        first.low = Math.min(first.low, opening.low);
        first.volumeLots += opening.volumeLots;
        if (first.amount != null) first.amount += opening.amount;
      } else if (date === clock.dateStr && clock.minutesOfDay === 570) {
        day.set(571, { ...opening, minute: 571, forming: true });
      } else continue;
    }
    const bars = [...day.values()].sort((a, b) => a.minute - b.minute);
    const end = bars.at(-1);
    if (!end) continue;
    if (date === clock.dateStr && end.minute > clock.minutesOfDay) {
      if (end.minute !== clock.minutesOfDay + 1) continue;
      end.forming = true;
    }
    result.set(date, { source: id, bars, capturedAt: now, prevClose: date === latest && preClose > 0 ? preClose : null });
  }
  return result;
}

/** 只读直连。按标的和请求窗口合并上游请求，最后一位订阅者离开后才中止。 */
export class IntradaySources {
  #pending = new Map();
  #refresh = new Map();

  constructor({ fetchImpl = fetch, now = Date.now } = {}) {
    this.now = now;
    this.get = (url, options) => nativeGet(url, { ...options, timeout: 8000, redirect: 'manual', fetchImpl });
  }

  async #shared(key, load, signal) {
    signal?.throwIfAborted();
    let task = this.#pending.get(key);
    if (!task || task.controller.signal.aborted) {
      task = { controller: new AbortController(), clients: 0 };
      task.promise = load(task.controller.signal).finally(() => {
        if (this.#pending.get(key) === task) this.#pending.delete(key);
      });
      this.#pending.set(key, task);
    }
    task.clients++;
    let abort;
    try {
      if (!signal) return await task.promise;
      const detached = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      return await Promise.race([task.promise, detached]);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (--task.clients === 0) task.controller.abort();
    }
  }

  /** 逐日挑选整份候选，校验不通过时继续找备源，不拼接不同来源。 */
  async collect(sym, { dates, holidays = [], signal, refresh = false, accept = () => true }) {
    const multi = dates.length > 1 || dates[0] !== getShanghaiTime(this.now()).dateStr;
    const key = [sym.tencentCode, multi, dates.join(), holidays.join()].join('|');
    if (refresh && !this.#pending.has(key)) {
      const now = this.now();
      for (const [code, until] of this.#refresh) if (until <= now) this.#refresh.delete(code);
      if (this.#refresh.has(sym.tencentCode)) return new Map();
      this.#refresh.set(sym.tencentCode, now + 10_000);
    }
    return this.#shared(key, async shared => {
      const selected = new Map();
      const done = new Set();
      for (const id of vendors) {
        if (!supported(id, sym)) continue;
        const [headers, url] = endpoint(id, sym, multi);
        let days;
        const started = this.now();
        try {
          const response = await this.get(url, { headers, signal: shared });
          try {
            if (!response.ok()) continue;
            days = parseMinuteDays(id, sym, await response.text(), started, holidays);
          } finally { await response.dispose(); }
        } catch {
          shared.throwIfAborted();
          continue;
        }
        for (const date of dates) {
          const day = days.get(date);
          if (!day || done.has(date)) continue;
          const rank = accept(day, date);
          if (rank === true) done.add(date);
          if (rank && (!selected.has(date) || rank === true || rank > selected.get(date).rank)) {
            selected.set(date, { day, rank });
          }
        }
        if (done.size === dates.length) break;
      }
      return new Map([...selected].map(([date, value]) => [date, value.day]));
    }, signal);
  }

  /** 主库只证明最后一个收盘日。更早的日期一次取原价窗口，逐日核对两家独立供应商。 */
  async proveHistory(sym, bars, signal) {
    const proof = new Map(bars.map(bar => [bar.date, new Set()]));
    const ctx = { request: { get: (url, options) => this.get(url, { ...options, signal }) } };
    const day = getShanghaiTime(this.now()).dateStr;
    const tol = priceTick(sym.kind) / 2 + 1e-8;
    for (const id of ['tencent', 'sina', 'eastmoney', 'sohu']) {
      if (!supported(id, sym) || [...proof.values()].every(ids => ids.size >= 2)) continue;
      signal?.throwIfAborted();
      const source = dailySources.find(s => s.id === id);
      const rows = await source.bars(ctx, sym, { mode: 'raw', limit: 12, day }).catch(() => []);
      for (const bar of bars) {
        const row = rows.find(b => b.date === bar.date);
        if (row && ['open', 'high', 'low', 'close'].every(k => Math.abs(bar[k] - row[k]) <= tol)) {
          proof.get(bar.date).add(id);
        }
      }
    }
    return proof;
  }

  async close() {
    const pending = [...this.#pending.values()];
    for (const task of pending) task.controller.abort();
    await Promise.allSettled(pending.map(task => task.promise));
  }
}
