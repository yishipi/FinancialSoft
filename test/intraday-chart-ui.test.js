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
    if (stock.kind === 'index') return [date + ' ' + time,3616,3616,3616,3616,1000,1599000].join(',');
    const price = m === 900 ? 10 : 10 + Math.round(10 * Math.sin(i / 10)) / 100;
    return [date + ' ' + time,10,price,10.1,9.9,100,price * 10000].join(',');
  });
  return { rc: 0, data: { name: '中芯国际', market: 1, code: stock.code, preClose: stock.kind === 'index' ? 3622.14 : 10, trends: rows } };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-chart-'));
  const clock = { now: at('10:30'), count: 60, name: '中芯国际' }, calls = [];
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: true,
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
  app.intel.store.sync('flash', 'all', [{
    vendorId: 'chart-seed', source: 'hithink', publishedAt: at('09:00'), effectiveTradeDate: day,
    title: '行情图联调测试快讯', summary: '', symbols: ['000001.SH', '688981.SH', '600789.SH']
  }], at('09:00'));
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
  assert.equal(idx.prevClose,3622.14);
  assert.equal(idx.timeline[0].close,3616);
  assert.ok(idx.timeline.every(b => b.vwap === null));
  assert.equal(idx.vwapEstimated,false);
  assert.equal(app.store.findWatchBySecid(sym.secid),null);
  assert.equal(app.store.readMarketHistory(code),null);
  clock.now += 60000;
  clock.count++;
  assert.equal((await fetchChart('code=688981&timeframe=1m&refresh=1')).bars.length,61);
});

test('日 K 窗口失败后手动刷新可以立即恢复，成功间隔从返回时计算',async t => {
  const { app, clock, calls } = await fixture(t);
  const get = await client(app);
  const load = () => get('code=688981&timeframe=1d&refresh=1');
  clock.suspend = () => new Response('',{status:502});
  assert.equal((await load()).status,502);
  const failed = calls.length;
  clock.suspend = () => {
    clock.now += 7000;
    return Response.json({code:0,data:{[code]:{qfqday:[[prior,10,10,10,10,1000]]}}});
  };
  assert.equal((await load()).status,200);
  clock.now += 5000;
  assert.equal((await load()).status,200);
  assert.equal(calls.length,failed+1);
});

test('切周期复用新鲜分钟数据，跨日冷查独立取数，过收柱点不得继续画线',async t => {
  const { app, calls, clock } = await fixture(t);
  const raw = [{date:prior,open:10,close:10,high:10.1,low:9.9,volume:24000}];
  app.store.publishMarketHistory(sym,{kind:sym.kind,raw,adjusted:raw,sources:['sina','sina'],priceRevision:1,
    proofCalendar:'[]',finalizedVendors:['tencent','sina'],finalizedDate:prior,revisionDates:[]});
  const get = await client(app);
  const load = async (params='') => {
    const response = await get('code=688981'+params);
    assert.equal(response.status,200);
    return response.json();
  };
  clock.now = at('10:31') - 1000;
  const first = await load();
  assert.equal(first.rBreaker.pivot,10);
  assert.equal((await load('&timeframe=1m')).cached,false);
  const again = await load('&refresh=1');
  assert.equal(again.cached,false);
  assert.equal(again.rBreaker.pivot,10);
  assert.equal(calls.length,1);
  const older = '2026-12-15';
  clock.suspend = () => Response.json(trends(older,240));
  assert.equal((await load('&date='+older)).timeline.length,240);
  assert.ok(calls.length > 1);
  clock.now += 2000;
  const stale = await load();
  assert.equal(stale.behind,true);
  assert.equal(stale.cached,true);
  assert.equal(stale.rBreaker,undefined);
});

test('10 秒内复用分钟时重新匹配报价前收、限价和证据有效性，不重复请求',async t => {
  const {app,clock,calls} = await fixture(t);
  const raw = [{date:prior,open:10,close:10,high:10.1,low:9.9,volume:24000}];
  app.store.publishMarketHistory(sym,{kind:sym.kind,raw,adjusted:raw,sources:['sina','sina'],priceRevision:1,
    proofCalendar:'[]',finalizedVendors:['tencent','sina'],finalizedDate:prior,revisionDates:[]});
  const get = await client(app);
  const load = async () => (await get('code=688981')).json();
  const quote = (prevClose,valid=true) => app.store.upsertLatestSnapshot({
    targetKey:sym.secid,targetName:'测试股份',targetKind:'stock',capturedAt:new Date(clock.now).toISOString(),
    id:'quote',price:10,pctChange:0,score:50,action:'hold',actionLabel:'持有',confidence:70,
    dimensions:[],reasons:[],risks:[],llmReview:null,emailed:false,emailStatus:'',shortTerm:null,
    levels:{quoteObservedAt:clock.now,quoteDate:day,quoteUnverified:!valid,
      intradayEvidence:{quote:{prevClose,limitDown:7.84,limitUp:11.76}}}
  });
  assert.equal((await load()).rBreaker.pivot,10);
  clock.now += 1000;
  quote(9.8);
  const corrected = await load();
  assert.equal(corrected.prevClose,9.8);
  assert.equal(corrected.limitDown,7.84);
  assert.equal(corrected.limitUp,11.76);
  assert.equal(corrected.rBreaker,undefined);
  quote(9.8,false);
  assert.equal((await load()).prevClose,10);
  assert.equal(calls.length,1);
  clock.now += 11000;
  const original = trends(day,60);
  delete original.data.preClose;
  clock.suspend = () => Response.json(original);
  quote(9.8);
  assert.equal((await load()).prevClose,9.8);
  quote(9.8,false);
  const unverified = await load();
  assert.equal(unverified.referenceReady,false);
  assert.equal(unverified.prevClose,null);
  assert.equal(unverified.rBreaker,undefined);
  assert.equal(calls.length,2);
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

test('Chrome 指数分时忽略旧接口中量纲错误的均价与估算标记',chrome,async t => {
  const { app } = await fixture(t);
  const { page } = await openPage(t,app);
  await page.route('**/api/intraday/chart?*',async r => {
    const response = await r.fetch();
    const json = await response.json();
    for (const row of json.timeline) row.vwap = 15.99;
    await r.fulfill({response,json:{...json,vwapEstimated:true}});
  });
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh000001"]').click();
  const read = page.locator('[data-market-panel] .kline-readout');
  await read.filter({hasText:'3616.00'}).waitFor();
  assert.doesNotMatch(await read.innerText(),/均|15\.99/);
  assert.equal(await page.locator('[data-market-vwap]').isVisible(),false);
  assert.doesNotMatch(await page.locator('[data-market-summary]').innerText(),/均价/);
});

test('Chrome OCR R3 另一窗口缩短保留期后，历史图重新核验并清除过期日期',chrome,async t => {
  const {app} = await fixture(t);
  const {page,errors} = await openPage(t,app);
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh688981"]').click();
  const panel = page.locator('[data-market-panel]');
  const dates = panel.locator('[data-market-dates]');
  await dates.selectOption(prior);
  await panel.locator('[data-market-summary]').filter({hasText:prior}).waitFor();
  app.intraday.minutes.cutoff = day;
  const expired = page.waitForResponse(r=>r.url().includes('/api/intraday/chart?') && r.status()===410);
  await page.clock.fastForward(11000);
  await expired;
  await panel.locator('[data-expired-events]').waitFor();
  assert.equal(await dates.locator('option[value="'+prior+'"]').count(),0);
  assert.equal(await panel.locator('canvas').count(),0);
  await panel.locator('[data-expired-latest]').click();
  await panel.locator('[data-market-summary]').filter({hasText:day}).waitFor();
  assert.deepEqual(errors,[]);
});

test('Chrome 最新长周期首柱延迟时退避重查，恢复后回到正常频率，指定历史日不自动刷新',chrome,async t => {
  const {app,clock} = await fixture(t);
  const {page,errors} = await openPage(t,app);
  let attempts = 0;
  const windowDays = [prior,prior,day,day];
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh688981"]').click();
  const panel = page.locator('[data-market-panel]');
  const summary = panel.locator('[data-market-summary]');
  await summary.filter({hasText:day}).waitFor();
  clock.suspend = () => {
    const d = windowDays[attempts++];
    return new Response('var _x=('+JSON.stringify([{day:d+' 10:30:00',open:10,high:11,low:9,close:10,volume:500,amount:5000}])+');');
  };
  await panel.locator('[data-period="60m"]').click();
  await summary.filter({hasText:'尚无当日柱'}).waitFor();
  const advance = async (seconds, expectRequest) => {
    const response = expectRequest && page.waitForResponse(r=>r.url().includes('/api/intraday/chart?'));
    const health = page.waitForResponse(r=>r.url().includes('/api/state?health'));
    clock.now += seconds*1000;
    await page.clock.fastForward(seconds*1000);
    await (await health).finished();
    if (response) {
      await (await response).finished();
      await panel.locator('[data-market-status]').filter({hasText:'正在刷新'}).waitFor({state:'hidden'});
    }
  };
  await advance(21,true);
  assert.equal(attempts,2);
  await advance(21,false);
  assert.equal(attempts,2);
  await advance(21,true);
  await summary.filter({hasText:day}).waitFor();
  assert.doesNotMatch(await summary.innerText(),/尚无当日柱/);
  await advance(21,true);
  assert.equal(attempts,4);
  clock.suspend = null;
  await panel.locator('[data-market-dates]').selectOption(prior);
  await summary.filter({hasText:prior}).waitFor();
  let reloads = 0;
  page.on('request',r=>{ if (r.url().includes('/api/intraday/chart?')) reloads++; });
  await advance(125,false);
  assert.equal(reloads,0);
  assert.deepEqual(errors,[]);
});

test('Chrome 开盘跨界 409 自动重选最新日期，连续跨界只重试一次',chrome,async t => {
  const {app,clock} = await fixture(t);
  clock.now = at('09:29');
  clock.suspend = () => {
    clock.now = at('09:31');
    clock.suspend = null;
    clock.count = 1;
    return Response.json(trends(prior,240));
  };
  const {page,errors} = await openPage(t,app);
  const statuses = [];
  page.on('response',r=>{ if (r.url().includes('/api/intraday/chart?')) statuses.push(r.status()); });
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh600789"]').click();
  const panel = page.locator('[data-market-panel]');
  await panel.locator('[data-market-summary]').filter({hasText:day}).waitFor();
  assert.deepEqual(statuses,[409,200]);
  await page.route('**/api/intraday/chart?*',r=>r.fulfill({status:409,json:{code:'chart_changed',error:'再次跨界'}}));
  await panel.locator('[data-market-refresh]').click();
  await panel.locator('[data-market-status]').filter({hasText:'再次跨界'}).waitFor();
  const health = page.waitForResponse(r=>r.url().includes('/api/state?health'));
  await page.clock.fastForward(45000);
  await (await health).finished();
  assert.deepEqual(statuses,[409,200,409,409]);
  assert.deepEqual(errors,[]);
});

test('Chrome 最新图表定稿、加载失败及盘后停止请求，午后恢复长周期刷新',chrome,async t => {
  const {app,clock} = await fixture(t);
  const {page,errors} = await openPage(t,app);
  let requests = 0, fail = false;
  await page.route('**/api/intraday/chart?*', async route => {
    requests++;
    if (fail) return route.fulfill({status:502,json:{error:'不可用'}});
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({response,json:{...json,finalized:json.timeframe === 'timeline'}});
  });
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh688981"]').click();
  const panel = page.locator('[data-market-panel]');
  const summary = panel.locator('[data-market-summary]');
  await summary.filter({hasText:'已核验'}).waitFor();
  const tick = async ms => {
    const health = page.waitForResponse(r => r.url().includes('/api/state?health=1'));
    await page.clock.fastForward(ms);
    await (await health).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  };
  await tick(22000);
  assert.equal(requests,1);
  fail = true;
  await panel.locator('[data-market-refresh]').click();
  await panel.locator('[data-market-status]').filter({hasNotText:'加载'}).waitFor();
  await summary.waitFor({state:'hidden'});
  await tick(22000);
  await tick(22000);
  assert.equal(requests,2);
  clock.now = at('12:30');
  await tick(9000);
  fail = false;
  await panel.locator('[data-period="60m"]').click();
  await summary.filter({hasText:'上游只读'}).waitFor();
  await tick(22000);
  assert.equal(requests,3);
  clock.now = at('13:01');
  const resumed = page.waitForResponse(r => r.url().includes('/api/intraday/chart?'));
  await tick(9000);
  await (await resumed).finished();
  await panel.locator('[data-market-status]').filter({hasText:'正在刷新'}).waitFor({state:'hidden'});
  assert.equal(requests,4);
  for (const [index,time] of ['15:00','15:05','15:12'].entries()) {
    clock.now = at(time);
    const once = page.waitForResponse(r => r.url().includes('/api/intraday/chart?'));
    await tick(9000);
    await (await once).finished();
    await panel.locator('[data-market-status]').filter({hasText:'正在刷新'}).waitFor({state:'hidden'});
    await tick(22000);
    assert.equal(requests,5+index);
  }
  clock.now = at('17:00');
  await tick(9000);
  await tick(22000);
  assert.equal(requests,7);
  assert.deepEqual(errors,[]);
});

test('Chrome 快查、定时更新、上海时标、日 K 钻取和历史快翻、加自选与移动布局',chrome,async t => {
  const {app,clock,calls} = await fixture(t);
  const {page,errors} = await openPage(t,app);
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh688981"]').click();
  const panel = page.locator('[data-market-panel]');
  const canvas = panel.locator('canvas').first();
  const read = panel.locator('.kline-readout');
  await canvas.waitFor();
  await read.filter({hasText:'10:30'}).waitFor();
  await panel.locator('[data-market-vwap]').uncheck();
  assert.doesNotMatch(await read.innerText(),/均/);
  await panel.locator('[data-market-vwap]').check();
  assert.match(await read.innerText(),/均/);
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
  await page.locator('#btn-scan-now').waitFor();
  assert.equal(await page.locator('[data-news-chart]').count(),0);
  assert.equal(calls.length,0);
  await page.unroute(stateUrl);
  await page.reload();
  await page.locator('[data-news-chart="sh688981"]').click();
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

test('午休与跨槽补刷：#recentCharts 跨新分钟槽立刻穿透、同槽 forming 复用不风暴、behind 缩至 3 秒冷却', async t => {
  const { app, clock, calls } = await fixture(t);
  const get = await client(app);
  clock.now = Date.parse(day + 'T11:29:55+08:00');
  clock.count = 120; // 11:29:55 时 11:30 柱标记为 forming=true
  const first = await (await get('code=688981')).json();
  assert.equal(first.bars.at(-1).minute, 690);
  assert.equal(first.bars.at(-1).forming, true);
  const c1 = calls.length;

  // 同分钟槽（11:29:57）即使末柱 forming=true 仍复用 10 秒短缓存，禁止 0ms 风暴
  clock.now = Date.parse(day + 'T11:29:57+08:00');
  await get('code=688981&refresh=1');
  assert.equal(calls.length, c1);

  // 跨过 11:30:01（应有末槽 689 -> 690）即使在 10 秒内也立刻穿透拉取已收柱的 11:30
  clock.now = Date.parse(day + 'T11:30:01+08:00');
  const settled = await (await get('code=688981&refresh=1')).json();
  assert.ok(calls.length > c1);
  assert.equal(settled.bars.at(-1).minute, 690);
  assert.equal(settled.bars.at(-1).forming, undefined);
  assert.equal(settled.behind, false);

  // 午休 11:31 落盘滞后（119 根）时启用 3 秒短冷却：+1s 复用防三源风暴，+4s 穿透补齐 120 根
  clock.now = Date.parse(day + 'T11:31:00+08:00');
  const other = '600789';
  clock.count = 119;
  const lag = await (await get('code=' + other)).json();
  assert.equal(lag.behind, true);
  assert.equal(lag.bars.length, 119);
  const cLag = calls.length;

  clock.now = Date.parse(day + 'T11:31:01+08:00');
  await get('code=' + other + '&refresh=1');
  assert.equal(calls.length, cLag);

  clock.now = Date.parse(day + 'T11:31:04+08:00');
  clock.count = 120;
  const fixed = await (await get('code=' + other + '&refresh=1')).json();
  assert.ok(calls.length > cLag);
  assert.equal(fixed.behind, false);
  assert.equal(fixed.bars.length, 120);
});

test('午休质量不降级保护：saveDayBars 拒绝腾讯抽样覆盖非抽样 forming，拒绝新浪同跨度抹掉东财前收', async t => {
  const { app, clock } = await fixture(t);
  clock.now = Date.parse(day + 'T11:29:55+08:00');
  const emForming = parseMinuteDays('eastmoney', sym, JSON.stringify(trends(day, 120)), clock.now).get(day);
  assert.equal(emForming.bars.at(-1).forming, true);
  assert.equal(app.intraday.minutes.saveDayBars(sym, day, emForming, app.intraday.context(sym)), true);

  // 11:30:10 腾讯抽样源尝试以同跨度 120 根（forming=false）覆盖东财非抽样 forming -> 必须拒绝
  clock.now = Date.parse(day + 'T11:30:10+08:00');
  const qqRows = SLOTS.slice(0, 120).map(m => [
    day.replace(/-/g, '') + String(Math.floor(m / 60)).padStart(2, '0') + String(m % 60).padStart(2, '0'),
    '10', '10', '10.1', '9.9', '100'
  ]);
  const qqSettled = parseMinuteDays('tencent', sym, JSON.stringify({ code: 0, data: { [code]: { m1: qqRows } } }), clock.now).get(day);
  assert.equal(qqSettled.bars.length, 120);
  assert.equal(app.intraday.minutes.saveDayBars(sym, day, qqSettled, app.intraday.context(sym)), false);
  assert.equal(app.intraday.minutes.readDay(sym, day, app.intraday.context(sym)).meta.source, 'eastmoney');

  // 东财自身 11:30:20 已收柱（含 preClose=10）可正常升级覆盖 forming
  clock.now = Date.parse(day + 'T11:30:20+08:00');
  const emSettled = parseMinuteDays('eastmoney', sym, JSON.stringify(trends(day, 120)), clock.now).get(day);
  assert.equal(emSettled.bars.at(-1).forming, undefined);
  assert.equal(app.intraday.minutes.saveDayBars(sym, day, emSettled, app.intraday.context(sym)), true);

  // 11:31:05 东财断连降级到新浪（无 preClose，同跨度 120 根）-> 拒绝降级覆写，保住东财昨收与百分比轴
  clock.now = Date.parse(day + 'T11:31:05+08:00');
  const sinaRows = SLOTS.slice(0, 120).map(m => ({
    day: `${day} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`,
    open: 10, high: 10.1, low: 9.9, close: 10, volume: 10000, amount: 100000
  }));
  const sinaSame = parseMinuteDays('sina', sym, 'var _x=(' + JSON.stringify(sinaRows) + ');', clock.now).get(day);
  assert.equal(app.intraday.minutes.saveDayBars(sym, day, sinaSame, app.intraday.context(sym)), false);
  const kept = app.intraday.minutes.readDay(sym, day, app.intraday.context(sym));
  assert.equal(kept.meta.source, 'eastmoney');
  assert.equal(kept.meta.referenceObserved, true);
  assert.equal(kept.meta.prevClose, 10);
});

test('东财快速 UND_ERR_SOCKET 断连重试 1 次恢复，HTTP 502 不重试东财', async t => {
  const { app, clock } = await fixture(t);
  const get = await client(app);
  clock.now = at('12:30');
  clock.count = 120;
  let emCalls = 0, sinaCalls = 0, mode = 'socket_once';
  clock.suspend = url => {
    // clock.suspend 仅收 signal，改用 app.intraday.sources.get 包装更精确，见下方直接验证
    return Response.json(trends(day, 120));
  };
  clock.suspend = null;
  const origGet = app.intraday.sources.get;
  app.intraday.sources.get = async (url, opts) => {
    if (url.includes('trends2')) {
      emCalls++;
      if (mode === 'socket_once' && emCalls === 1) {
        const err = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
        throw err;
      }
      if (mode === 'http_502') return { ok: () => false, status: () => 502, text: async () => '', dispose: async () => {} };
    }
    if (url.includes('sina')) sinaCalls++;
    return origGet(url, opts);
  };
  const okRes = await (await get('code=688981&refresh=1')).json();
  assert.equal(emCalls, 2);
  assert.equal(sinaCalls, 0);
  assert.equal(okRes.source, 'eastmoney');
  assert.equal(okRes.prevClose, 10);
  assert.equal(okRes.bars.length, 120);

  // HTTP 502 不对东财重试，直接走下一源
  mode = 'http_502';
  emCalls = 0;
  sinaCalls = 0;
  await get('code=600789&refresh=1');
  assert.equal(emCalls, 1);
  assert.equal(sinaCalls, 1);
});

test('Chrome 午休 11:31 自动收口补刷、有界 2 次退避后停刷，且在途请求不吞阶段切换', chrome, async t => {
  const { app, clock } = await fixture(t);
  clock.now = Date.parse(day + 'T11:29:50+08:00');
  clock.count = 119;
  const { page, errors } = await openPage(t, app);
  const requests = [];
  let holdFirst;
  let blockOnce = false;
  await page.route('**/api/intraday/chart?*', async route => {
    requests.push(clock.now);
    if (blockOnce) {
      blockOnce = false;
      await new Promise(resolve => { holdFirst = resolve; });
    }
    await route.continue();
  });
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh688981"]').click();
  const panel = page.locator('[data-market-panel]');
  const summary = panel.locator('[data-market-summary]');
  await summary.filter({ hasText: '未定稿' }).waitFor();
  assert.equal(requests.length, 1);

  const tick = async ms => {
    const health = page.waitForResponse(r => r.url().includes('/api/state?health=1'));
    await page.clock.fastForward(ms);
    await (await health).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  };

  // 11:30:55 发起在途请求，期间 11:31:05 进入 midday_break -> 不可吞掉 midday_close 收口补刷
  blockOnce = true;
  clock.now = Date.parse(day + 'T11:30:55+08:00');
  const inflightClick = panel.locator('[data-market-refresh]').click();
  await page.waitForFunction(() => document.querySelector('[data-market-status]')?.textContent?.includes('正在刷新'));
  await inflightClick;
  clock.now = Date.parse(day + 'T11:31:05+08:00');
  await tick(9000);
  // 释放旧在途请求（返回 119 根滞后），应自动补发 midday_close 收口复查
  const afterClose = page.waitForResponse(r => r.url().includes('/api/intraday/chart?'));
  holdFirst();
  await (await afterClose).finished();
  await panel.locator('[data-market-status]').filter({ hasText: '正在刷新' }).waitFor({ state: 'hidden' });
  assert.equal(requests.length, 3); // 初始1 + 手动在途1 + midday_close 收口补刷1

  // 仍返回 119 根滞后：有界重试 2 次（+15s、+30s），之后彻底停止（再过 60s 零请求）
  const r1 = page.waitForResponse(r => r.url().includes('/api/intraday/chart?'));
  clock.now += 16000;
  await page.clock.fastForward(16000);
  await (await r1).finished();
  assert.equal(requests.length, 4);

  const r2 = page.waitForResponse(r => r.url().includes('/api/intraday/chart?'));
  clock.now += 31000;
  await page.clock.fastForward(31000);
  await (await r2).finished();
  assert.equal(requests.length, 5);

  clock.now += 65000;
  await page.clock.fastForward(65000);
  assert.equal(requests.length, 5, '午休有界重试耗尽后应停止轮询');

  // 模拟补齐 120 根：点刷新重置计数后，拿到 11:30（behind=false）不再触发重试
  clock.count = 120;
  const manual = page.waitForResponse(r => r.url().includes('/api/intraday/chart?'));
  await panel.locator('[data-market-refresh]').click();
  await (await manual).finished();
  await panel.locator('.kline-readout').filter({ hasText: '11:30' }).waitFor();
  clock.now += 40000;
  await page.clock.fastForward(40000);
  assert.equal(requests.length, 6);
  assert.deepEqual(errors, []);
});

test('自选未持仓股 quotePrevClose 与腾讯 mkline 同日 qt[4] 可补齐盘中昨收并严守校验', async t => {
  const { app, clock } = await fixture(t);
  clock.now = at('11:30');
  const get = await client(app);
  // 模拟东财断连、新浪返回完整 120 根但无 preClose
  app.intraday.sources.get = async url => ({
    ok: () => true, dispose: async () => {},
    text: async () => {
      if (url.includes('trends2')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
      if (!url.includes('sina')) return '{}';
      return 'var _x=(' + JSON.stringify(trends(day, 120).data.trends.map(row => {
        const [d, o, c, h, l, v, a] = row.split(',');
        return { day: d, open: +o, close: +c, high: +h, low: +l, volume: +v * 100, amount: +a };
      })) + ');';
    }
  });
  // 非持仓自选股快照只有 quotePrevClose（无 intradayEvidence）
  const putSnap = (overrides = {}) => app.store.upsertLatestSnapshot({
    targetKey: sym.secid, targetName: '中芯国际', targetKind: 'stock', capturedAt: new Date(clock.now).toISOString(),
    id: 'flat-snap', price: 10, pctChange: 0, score: 50, action: 'watch', actionLabel: '观望', confidence: 60,
    dimensions: [], reasons: [], risks: [], llmReview: null, emailed: false, emailStatus: '', shortTerm: null,
    levels: { quoteObservedAt: clock.now, quoteDate: day, quotePrevClose: 9.85, quoteUnverified: false, ...overrides }
  });
  putSnap();
  const ok = await (await get('code=688981')).json();
  assert.equal(ok.source, 'sina');
  assert.equal(ok.referenceReady, true);
  assert.equal(ok.prevClose, 9.85);
  // 未核验或已暂停快照不得放行 quotePrevClose
  putSnap({ quoteUnverified: true });
  assert.equal((await (await get('code=688981')).json()).prevClose, null);
  putSnap({ dataPausedReason: '数据待核验' });
  assert.equal((await (await get('code=688981')).json()).prevClose, null);

  // 腾讯 mkline 仅在 qt[2] 代码匹配且 qt[30] 日期匹配时提取 qt[4] 昨收
  const tSym = normalizeSymbol('601319');
  const makeQq = (qt) => JSON.stringify({
    code: 0,
    data: {
      sh601319: {
        m1: [['202612180931', '6.95', '6.95', '6.96', '6.94', '100']],
        qt: { sh601319: qt }
      }
    }
  });
  const qtOk = Array(35).fill('');
  qtOk[1] = '中国人保'; qtOk[2] = '601319'; qtOk[4] = '6.96'; qtOk[30] = '20261218113000';
  const parsedOk = parseMinuteDays('tencent', tSym, makeQq(qtOk), Date.parse('2026-12-18T11:30:00+08:00'), [], 1);
  assert.equal(parsedOk.get('2026-12-18')?.prevClose, 6.96);
  const qtWrongDate = [...qtOk]; qtWrongDate[30] = '20261217150000';
  assert.equal(parseMinuteDays('tencent', tSym, makeQq(qtWrongDate), Date.parse('2026-12-18T11:30:00+08:00'), [], 1).get('2026-12-18')?.prevClose, null);
  const qtWrongCode = [...qtOk]; qtWrongCode[2] = '600519';
  assert.equal(parseMinuteDays('tencent', tSym, makeQq(qtWrongCode), Date.parse('2026-12-18T11:30:00+08:00'), [], 1).get('2026-12-18')?.prevClose, null);
});

test('Chrome 午盘无昨收分时仍固定左半屏 09:31-11:30 且下跌量柱显示绿色', chrome, async t => {
  const { app, clock } = await fixture(t);
  clock.now = at('12:10');
  clock.count = 120;
  // 东财断连退回新浪（无 prevClose），价格从 6.98 一路跌至 6.91
  app.intraday.sources.get = async url => ({
    ok: () => true, dispose: async () => {},
    text: async () => {
      if (url.includes('trends2')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
      if (!url.includes('sina')) return '{}';
      const rows = SLOTS.slice(0, 120).map((m, i) => {
        const hh = String(Math.floor(m / 60)).padStart(2, '0');
        const mm = String(m % 60).padStart(2, '0');
        const close = +(6.98 - i * 0.0006).toFixed(2);
        return { day: `${day} ${hh}:${mm}:00`, open: +(close + 0.01).toFixed(2), high: +(close + 0.01).toFixed(2),
          low: close, close, volume: 80000, amount: close * 80000 };
      });
      return 'var _x=(' + JSON.stringify(rows) + ');';
    }
  });
  const { page, errors } = await openPage(t, app);
  await page.goto(app.launchUrl);
  await page.locator('[data-news-chart="sh688981"]').click();
  const panel = page.locator('[data-market-panel]');
  await panel.locator('.kline-readout').filter({ hasText: '11:30' }).waitFor();
  await page.waitForFunction(() => window.__ticks.includes('15:00'));

  const metrics = await page.evaluate(() => {
    const canvases = [...document.querySelectorAll('[data-market-panel] canvas')];
    const main = canvases.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    const w = main.width, h = main.height;
    const img = main.getContext('2d').getImageData(0, 0, w, h).data;
    let minX = Infinity, maxX = -1, redVol = 0, greenVol = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = img[i], g = img[i + 1], b = img[i + 2], a = img[i + 3];
        if (a > 100 && b > 200 && r < 110 && g > 100 && g < 160) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
        if (y > h * 0.85 && a > 100) {
          if (r - g > 35 && r - b > 35) redVol++;
          if (g - r > 25 && b - r > 15) greenVol++;
        }
      }
    }
    return { w, minPct: minX / w * 100, maxPct: maxX / w * 100, redVol, greenVol };
  });
  assert.ok(metrics.minPct < 10, `09:31 应从最左侧起步，实际 ${metrics.minPct.toFixed(1)}%`);
  assert.ok(metrics.maxPct > 42 && metrics.maxPct < 56, `11:30 应停在中轴附近，实际 ${metrics.maxPct.toFixed(1)}%`);
  assert.ok(metrics.greenVol > 0, `持续下跌分时量柱应出现绿色，实际 greenVol=${metrics.greenVol}`);
  assert.equal(metrics.redVol, 0, `单边下跌不应出现红色量柱，实际 redVol=${metrics.redVol}`);
  assert.deepEqual(errors, []);
});
