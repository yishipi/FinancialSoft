import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { SLOTS } from '../src/intradayResample.js';
import { normalizeSymbol } from '../src/input.js';
import { parseMinuteDays } from '../src/market/intradaySources.js';

const day = '2026-12-17', prior = '2026-12-16';
const at = time => Date.parse(day + 'T' + time + ':00+08:00');
const code = 'sh688981';
const sym = normalizeSymbol(code);
function trends(date, count, stock = sym) {
  const rows = SLOTS.slice(0, count).map((m, i) => {
    const time = [Math.floor(m / 60), m % 60].map(n => String(n).padStart(2,'0')).join(':');
    const price = m === 900 ? 10 : 10 + Math.round(10 * Math.sin(i / 10)) / 100;
    return [date + ' ' + time,10,price,10.1,9.9,100,price * 10000].join(',');
  });
  return { rc: 0, data: { name: '中芯国际', market: 1, code: stock.code, preClose: 10, trends: rows } };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-chart-'));
  const clock = { now: at('10:30'), count: 60, name: '中芯国际' }, calls = [];
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false,
    collectorFactory: () => ({ now: () => clock.now, lookupSymbol: async () => ({ name: clock.name,
      price: 10, quoteDate: day, quoteObservedAt: clock.now }) }),
    intradayFetch: async (url, options) => {
      calls.push(url);
      if (clock.suspend) return clock.suspend(options.signal);
      if (url.includes('trends2')) {
        const stock = normalizeSymbol(new URL(url).searchParams.get('secid'));
        return Response.json(trends(day,clock.count,stock));
      }
      if (url.includes('fqkline')) {
        const rows = [prior,day].map(d => [d,10,10,10.2,9.9,10000]);
        return Response.json({ code: 0, data: { [code]: { qfqday: rows } } });
      }
      if (url.includes('sina')) {
        const rows = [prior + ' 10:30:00',prior + ' 11:30:00',day + ' 10:30:00'].map(d =>
          ({ day: d, open: 10, high: 11, low: 9, close: 10, volume: 500, amount: 5000 }));
        return new Response('var _x=(' + JSON.stringify(rows) + ');');
      }
      return new Response('', { status: 502 });
    }
  });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const old = parseMinuteDays('eastmoney',sym,JSON.stringify(trends(prior,240)),clock.now).get(prior);
  app.intraday.minutes.saveDayBars(sym,prior,old,app.intraday.context(sym));
  return { app, clock, calls };
}

async function client(app) {
  const session = await fetch(app.origin + '/api/session', { method:'POST',
    headers: { Origin:app.origin, 'Content-Type':'application/json' },
    body: JSON.stringify({ token:new URL(app.launchUrl).hash.split('=')[1] }) });
  const headers = { Authorization:'Bearer ' + (await session.json()).session };
  return query => fetch(app.origin + '/api/intraday/chart?' + query, { headers });
}

test('图表接口受授权保护，快查不写主库，分时与上游长周期不混拼', async t => {
  const {app,calls,clock} = await fixture(t);
  const url = app.origin + '/api/intraday/chart?code=' + code;
  assert.equal((await fetch(url)).status,401);
  const get = await client(app);
  for (const q of ['code=no','code=600519&date=2026-02-30','code=600519&date=2026-12-20',
    'code=600519&timeframe=8m','code=600519&refresh=2']) assert.equal((await get(q)).status,400);
  assert.equal(calls.length,0);
  const fetchChart = async query => {
    const res = await get(query);
    const data = await res.json();
    assert.equal(res.status,200,JSON.stringify(data).slice(0,120));
    return data;
  };
  const first = await fetchChart('code=688981');
  assert.equal(first.timeline.length,60);
  assert.equal(first.timeline[0].minute,571);
  assert.equal(first.timeline[0].vwap,10);
  assert.equal(first.finalized,false);
  await fetchChart('code=688981&refresh=1');
  assert.equal(calls.length,1);
  const high = await fetchChart('code=688981&timeframe=60m');
  assert.equal(high.historicalUpstreamOnly,true);
  assert.equal(high.bars.length,3);
  assert.ok(high.bars.every(b => b.source === 'sina' && b.volumeLots === 5));
  assert.equal(app.intraday.minutes.readDay(sym,day,app.intraday.context(sym)).bars.length,60);
  const daily = await fetchChart('code=688981&timeframe=1d');
  assert.deepEqual(daily.archivedMinuteDates,[prior,day]);
  assert.equal(daily.bars.length,2);
  assert.equal(daily.finalized,false);
  const old = await fetchChart('code=688981&date=' + prior);
  assert.equal(old.timeline.length,240);
  assert.equal(old.bars.at(-1).minute,900);
  const idx = await fetchChart('code=sh000001');
  assert.equal(idx.kind,'index');
  assert.equal(idx.secid,'1.000001');
  assert.equal(app.store.findWatchBySecid(sym.secid),null);
  assert.equal(app.store.readMarketHistory(code),null);
  clock.now += 60000;
  clock.count++;
  assert.equal((await fetchChart('code=688981&timeframe=1m&refresh=1')).bars.length,61);
});

test('盘中五分钟图按核验昨收衔接已归档日，除权前收有差异时截断',async t => {
  const { app, clock } = await fixture(t);
  const get = await client(app);
  const raw = [{ date:prior, open:10, close:10, high:10.1, low:9.9, volume:24000 }];
  app.store.saveWatchItem({ ...sym, name:'中芯国际' });
  app.store.publishMarketHistory(sym, { kind:sym.kind, raw, adjusted:raw, sources:['sina','sina'], priceRevision:1,
    proofCalendar:'[]', finalizedVendors:['tencent','sina'], finalizedDate:prior, revisionDates:[] });
  await Promise.resolve();
  const load = async () => (await get('code=688981&timeframe=5m&refresh=1')).json();
  const joined = await load();
  assert.equal(joined.bars.length,60);
  assert.equal(joined.bars[0].tradeDate,prior);
  assert.equal(joined.bars.at(-1).tradeDate,day);
  clock.now += 60000;
  clock.suspend = () => {
    const payload = trends(day,61);
    payload.data.preClose = 9.8;
    return Response.json(payload);
  };
  const cut = await load();
  assert.equal(cut.exRightTruncatedAt,day);
  assert.equal(cut.bars.length,13);
  assert.equal(cut.bars[0].tradeDate,day);
});

const chrome = { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' };

test('OCR 今日快翻选完整备源，无前收证据不画旧刻度，拒写短窗标明滞后',async t => {
  const { app, clock } = await fixture(t);
  const raw = [{date:prior,open:10,close:10,high:10.1,low:9.9,volume:24000}];
  app.store.publishMarketHistory(sym,{kind:sym.kind,raw,adjusted:raw,sources:['sina','sina'],priceRevision:1,
    proofCalendar:'[]',finalizedVendors:['tencent','sina'],finalizedDate:prior,revisionDates:[]});
  const get = await client(app);
  const request = async () => (await get('code=688981&date='+day)).json();
  let count = 60;
  app.intraday.sources.get = async url => ({
    ok:()=>true,dispose:async()=>{},
    text:async()=> {
      if (url.includes('trends2')) return JSON.stringify(trends(day,2));
      if (!url.includes('sina')) return '{}';
      return 'var _x=(' + JSON.stringify(trends(day,count).data.trends.map(row => ({
        day:row.split(',')[0],open:5,close:5,high:5,low:5,volume:10000,amount:50000
      }))) + ');';
    }
  });
  const first = await request();
  assert.equal(first.source,'sina');
  assert.equal(first.bars.length,60);
  assert.equal(first.prevClose,null);
  assert.equal(first.rBreaker,undefined);
  clock.now = at('11:30');
  count = 20;
  const late = await request();
  assert.equal(late.bars.length,60);
  assert.equal(late.cached,true);
  assert.equal(late.behind,true);
  assert.equal(late.timeline.at(-1).missing,true);
  clock.now = at('13:20');
  count = 140;
  const fresh = await request();
  assert.equal(fresh.bars.at(-1).minute,800);
  assert.equal(fresh.cached,false);
});

test('OCR 盘前发出的最新图表请求跨开盘后须重选日期',async t => {
  const { app, clock } = await fixture(t);
  clock.now = at('09:29');
  clock.suspend = () => {
    clock.now = at('09:31');
    return Response.json({ code:0,data:{[code]:{qfqday:[[prior,10,10,10.1,9.9,10000]]}} });
  };
  const get = await client(app);
  assert.equal((await get('code=688981&timeframe=1d')).status,409);
});
async function openPage(t,app) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless:true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:1360,height:850}, timezoneId:'UTC' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    window.__cspViolations = [];
    window.__ticks = [];
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (label, ...args) {
      if (['09:31','0.00%','10.00','15:00'].includes(label)) window.__ticks.push(label);
      return draw.call(this,label,...args);
    };
    document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push(e.effectiveDirective));
  });
  await page.clock.install();
  return { page, errors };
}

test('Chrome 快查、定时更新、上海时标、日 K 钻取和历史快翻、加自选与移动布局',chrome,async t => {
  const {app,clock,calls} = await fixture(t);
  const {page,errors} = await openPage(t,app);
  await page.goto(app.launchUrl);
  const search = page.locator('#quick-chart input');
  await search.fill('688981');
  await search.press('Enter');
  const panel = page.locator('[data-market-panel]');
  const canvas = panel.locator('canvas').first();
  const read = panel.locator('.kline-readout');
  await canvas.waitFor();
  await read.filter({hasText:'10:30'}).waitFor();
  await page.waitForFunction(() => ['0.00%','10.00','15:00'].every(s => window.__ticks.includes(s)));
  assert.equal(await page.locator('[data-detail-body]').isVisible(),false);
  await canvas.evaluate(el => { window.chartCanvas = el; });
  const healthy = page.waitForResponse(r => r.url().includes('/api/state?health=1'));
  await page.clock.fastForward(11000);
  await healthy;
  assert.ok(await canvas.evaluate(el => window.chartCanvas === el));
  clock.count++;
  clock.now += 60000;
  await page.clock.fastForward(10000);
  await read.filter({hasText:'10:31'}).waitFor();
  assert.ok(await canvas.evaluate(el => window.chartCanvas === el));
  await panel.locator('[data-market-wide]').click();
  assert.ok(await page.locator('#editor').evaluate(el => el.clientWidth > 1000));
  await panel.locator('[data-period="60m"]').click();
  await panel.locator('[data-market-summary]').filter({hasText:'上游只读'}).waitFor();
  await panel.locator('[data-period="1d"]').click();
  await read.filter({hasText:'点击查看分时'}).waitFor();
  const plot = panel.locator('.kline-canvas');
  const box = await plot.boundingBox();
  await page.mouse.move(box.x + box.width * 0.24, box.y + 140);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.34, box.y + 140, { steps: 5 });
  await page.mouse.up();
  assert.equal(await panel.locator('[data-market-dates]').isVisible(),false);
  await page.mouse.click(box.x + box.width * 0.24,box.y + 140);
  await panel.locator('[data-market-dates]').waitFor();
  assert.equal(await panel.locator('[data-market-dates]').inputValue(),prior);
  await panel.locator('[data-market-next]').click();
  await read.filter({hasText:'10:31'}).waitFor();
  await panel.locator('[data-market-prev]').click();
  await read.filter({hasText:'15:00'}).waitFor();
  await page.evaluate(() => { window.__ticks = []; });
  await page.setViewportSize({width:390,height:820});
  await page.waitForFunction(() => window.__ticks.includes('09:31'));
  await page.waitForFunction(() => document.querySelector('#editor-fields').scrollWidth <= document.querySelector('#editor-fields').clientWidth);
  assert.equal(await panel.locator('[data-market-wide]').isVisible(),false);
  await panel.locator('[data-market-join]').click();
  await page.locator('[data-detail-tab="watch"]').waitFor();
  assert.ok(app.store.findWatchBySecid(sym.secid));
  await page.locator('[data-detail-tab="watch"]').click();
  await page.locator('[data-live] .drawer-hero').waitFor();
  await page.locator('#editor .close').click();
  const count = calls.length;
  await page.clock.fastForward(25000);
  assert.equal(calls.length,count);
  assert.deepEqual(errors,[]);
  assert.deepEqual(await page.evaluate(() => window.__cspViolations),[]);
});

test('Chrome 旧端隐藏、隐藏页面和离线暂停、拒绝 ST、切页和关闭取消在途请求',chrome,async t => {
  const {app,clock,calls} = await fixture(t);
  const {page,errors} = await openPage(t,app);
  const stateUrl = '**/api/state*';
  await page.route(stateUrl, async route => {
    const response = await route.fetch();
    const data = await response.json();
    delete data.capabilities;
    await route.fulfill({ response, json:data });
  });
  await page.goto(app.launchUrl);
  await page.locator('#dashboard-todos').waitFor();
  assert.equal(await page.locator('#quick-chart').isVisible(),false);
  assert.equal(calls.length,0);
  await page.unroute(stateUrl);
  await page.reload();
  const search = page.locator('#quick-chart input');
  await search.fill('sh688981');
  await search.press('Enter');
  const panel = page.locator('[data-market-panel]');
  const canvas = panel.locator('canvas').first();
  await canvas.waitFor();
  clock.name = '*ST测试';
  const save = page.waitForResponse(r => r.url().endsWith('/api/watchlist/save'));
  await panel.locator('[data-market-join]').click();
  assert.equal((await save).status(),400);
  assert.equal(app.store.findWatchBySecid(sym.secid),null);
  const count = calls.length;
  const hidden = value => page.evaluate(v => {
    Object.defineProperty(document,'hidden',{configurable:true,value:v});
    document.dispatchEvent(new Event('visibilitychange'));
  },value);
  await hidden(true);
  await canvas.waitFor({state:'detached'});
  await page.clock.fastForward(25000);
  assert.equal(calls.length,count);
  await hidden(false);
  await canvas.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await canvas.waitFor({state:'detached'});
  await panel.locator('[data-market-status]').filter({hasText:'离线'}).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.clock.fastForward(2000);
  await canvas.waitFor();

  for (const close of [false,true]) {
    clock.now += 60000;
    const {promise, resolve} = Promise.withResolvers();
    clock.suspend = signal => new Promise((_,reject) => {
      resolve(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once:true });
    });
    await panel.locator('[data-market-refresh]').click();
    const signal = await Promise.race([promise,requestTimeout(6000)]);
    assert.equal(signal.aborted,false);
    clock.suspend = null;
    if (close) await page.locator('#editor .close').click();
    else await panel.locator('[data-period="1d"]').click();
    if (!signal.aborted) await Promise.race([new Promise(done => signal.addEventListener('abort',done)),requestTimeout(6000)]);
    assert.equal(signal.aborted,true);
    if (!close) {
      await panel.locator('[data-market-summary]').filter({hasText:'前复权'}).waitFor();
      await panel.locator('[data-period="timeline"]').click();
      await panel.locator('[data-market-summary]').filter({hasText:'原价'}).waitFor();
    }
  }
  assert.deepEqual(errors,[]);
});

function requestTimeout(ms) {
  return new Promise((_,reject) => setTimeout(() => reject(new Error('图表请求或取消超时')),ms).unref());
}
