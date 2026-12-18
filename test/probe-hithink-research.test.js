import test from 'node:test';
import assert from 'node:assert/strict';
import { probeResearch } from '../scripts/probe-hithink-research.mjs';

const key = 'fakeProbeKey123456';
const now = Date.parse('2026-12-18T10:00:00+08:00');
const codes = Array.from({ length: 11 }, (_, i) => ({ thscode: (881001 + i) + '.TI' }));
const group = thscode => ({ thscode, item: [4,7,8,9,10,11,14,15,16,17,18].map(date => ({
  date_ms: Date.UTC(2026, 11, date) - 8 * 3600000, open_price: 100, high_price: 102, low_price: 99,
  close_price: 101, volume: 123400, turnover: 12345678
})) });
const ok = data => Response.json({ code: 0, data, message: key, request_id: 'privateRequest' });

function upstream(url) {
  const p = url.searchParams;
  if (url.pathname.endsWith('/ths-index-list')) return ok({ item: codes });
  if (url.pathname.endsWith('/historical')) return ok({ interval: '1d', ...group(p.get('thscode')) });
  if (url.pathname.endsWith('/historical-batch')) {
    const batch = p.get('thscodes').split(',');
    return batch.length > 10 ? Response.json({ code: 1003 }) : ok({ interval: '1d', item: batch.map(group) });
  }
  if (url.pathname.endsWith('/indicators')) return ok({ thscode: p.get('thscode'), report: p.get('report'),
    abilities: [{ indicators: [{ index_id: 'growth_ratio', value: '12' }] }] });
  if (url.pathname.endsWith('/valuations')) return new Response(null, { status: 404 });
  if (url.pathname.endsWith('/snapshot')) return ok({ item: [{ thscode: p.get('thscodes'), pe_ttm: 12 }] });
  if (url.pathname.endsWith('/flash/list')) {
    const first = p.get('seq') === '0';
    return ok({ items: [{ seq: first ? '9007199254740993' : '8', id: first ? 'privateId1' : 'privateId2',
      title: 'privateText', summary: key, stocks: [], create_time_ms: now - (first ? 1 : 49) * 3600000 }] });
  }
  if (url.pathname.endsWith('/notice/list')) {
    const first = p.get('ctime') === '0';
    return ok({ items: [{ date: first ? '2026-12-18' : '2026-11-18', seq: first ? '7' : '6',
      title: first ? '更正公告 privateText' : 'privateText' }], next_ctime: '1.788797014689449E9' });
  }
  throw new Error('unexpected request');
}

async function run(override = () => null, clock = now) {
  const calls = [];
  let output;
  const complete = await probeResearch({ apiKey: key, now: clock, log: value => { output = value; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return override(url) ?? upstream(url);
    } });
  for (const { url, options } of calls) {
    assert.equal(url.origin, 'https://fuyao.aicubes.cn');
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['X-api-key'], key);
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(!url.href.includes(key));
  }
  assert.doesNotMatch(output, /fakeProbeKey|private|9007199254740993|1\.788797014689449/);
  return { complete, report: JSON.parse(output), urls: calls.map(c => c.url) };
}

test('行业批次上下界、上海盘中最新行、两个不透明分页游标与估值路径分离', async () => {
  const { complete, report: r, urls } = await run();
  assert.equal(complete, true);
  assert.deepEqual(r.indices.samples.map(s => s.size), [1,3,10,11]);
  assert.equal(r.indices.confirmedBatchLimit, 10);
  const first = r.indices.samples[0].details[0];
  assert.equal(first.latest, '2026-12-18');
  assert.equal(first.latestSessionClosed, false);
  assert.equal(first.latestCompletedPresent, true);
  assert.equal(r.indices.latestCompletedDate, '2026-12-17');
  assert.equal(r.flash.defaultCount, 1);
  assert.deepEqual(r.flash.pages, [1,1]);
  assert.deepEqual(r.notice.pages, [1,1]);
  assert.equal(r.notice.correctionCandidates.count, 1);
  assert.deepEqual(r.flash.symbolFields, ['stocks']);
  assert.equal(urls.filter(u => u.pathname.endsWith('/flash/list'))[1].searchParams.get('seq'), '9007199254740993');
  assert.equal(urls.at(-1).searchParams.get('ctime'), '1.788797014689449E9');
  assert.equal(urls.at(-1).searchParams.has('limit'), false);
  assert.equal(urls.find(u => u.pathname.endsWith('/indicators')).searchParams.get('report'), '2025-1');
  assert.equal(r.finance.valuations.access, 'unknown');
  assert.equal(r.finance.snapshot.access, 'authorized');
  assert.deepEqual(r.finance.indicators.indicatorIds, ['growth_ratio']);
});

test('上海 15:05 切换应收盘日期，单源样本不充当定稿证明', async () => {
  for (const [time, closed] of [['15:04:59', false], ['15:05:00', true]]) {
    const { report: r } = await run(undefined, Date.parse('2026-12-18T' + time + '+08:00'));
    assert.equal(r.indices.latestCompletedDate, closed ? '2026-12-18' : '2026-12-17');
    assert.equal(r.indices.samples[1].details[0].latestSessionClosed, closed);
    assert.equal(r.indices.vendorFinality, 'unverified');
  }
});

test('分页有重复 ID 或只返回过期快讯时不宣称覆盖完整', async () => {
  const { report: r } = await run(url => {
    if (url.pathname.endsWith('/notice/list')) return ok({ next_ctime: '9', items: [
      { seq: '2', date: url.searchParams.get('ctime') === '0' ? '2026-12-16' : '2026-11-01' }
    ] });
    if (url.pathname.endsWith('/flash/list')) {
      const first = url.searchParams.get('seq') === '0';
      return ok({ items: [{ seq: first ? '9' : '8', create_time_ms: now - (first ? 50 : 51) * 3600000 }] });
    }
  });
  assert.equal(r.notice.duplicates, 1);
  assert.equal(r.notice.observedWindowCovered, false);
  assert.equal(r.flash.paginationAdvanced, true);
  assert.equal(r.flash.observedWindowCovered, false);
});

test('成功信封里丢代码、缺交易日、静默截断均不得宣称已测出上限', async () => {
  const { report: r, complete } = await run(url => {
    if (!url.pathname.endsWith('historical-batch')) return;
    const item = url.searchParams.get('thscodes').split(',').slice(0, 9).map(group);
    item[0].item.splice(9, 1);
    return ok({ interval: '1d', item });
  });
  assert.equal(complete, false);
  assert.equal(r.indices.confirmedBatchLimit, null);
  assert.equal(r.indices.samples[2].possibleTruncation, true);
  assert.deepEqual(r.indices.samples[2].missing, [codes[9].thscode]);
  assert.deepEqual(r.indices.samples[2].details[0].missing, ['2026-12-17']);
});

test('权限拒绝保留为能力降级，公告翻页不前进与快讯页数封顶不报完整', async () => {
  const { report: r, complete } = await run(url => {
    if (url.pathname.endsWith('/indicators')) return Response.json({ code: 2003, message: key });
    if (url.pathname.endsWith('/snapshot')) return new Response(key, { status: 403 });
    if (url.pathname.endsWith('/notice/list')) return ok({ items: [{ date: '2026-12-16', seq: '2' }], next_ctime: '0' });
    if (url.pathname.endsWith('/flash/list')) return ok({ items: [{ seq: String(+url.searchParams.get('seq') + 1), create_time_ms: now }] });
  });
  assert.equal(complete, false);
  assert.equal(r.finance.indicators.access, 'unauthorized');
  assert.equal(r.finance.snapshot.access, 'unauthorized');
  assert.match(r.finance.fallback, /财务接口未授权/);
  assert.equal(r.notice.reason, 'repeated_cursor');
  assert.equal(r.flash.truncated, true);
  assert.equal(r.flash.observedWindowCovered, false);
});

test('缺密钥零请求，限流立即停止，异常与超限体仅输出脱敏分类', async () => {
  let calls = 0;
  await assert.rejects(probeResearch({ apiKey: '  ', fetchImpl: () => calls++ }), /HITHINK_FINANCE_API_KEY/);
  assert.equal(calls, 0);
  for (const fail of [() => new Response(key, { status: 429 }), () => Response.json({ code: 4001 })]) {
    const { report, urls, complete } = await run(fail);
    assert.equal(complete, false);
    assert.equal(report.stopped, 'rate_limited');
    assert.equal(urls.length, 1);
  }
  const { report } = await run(url => {
    if (url.pathname.endsWith('/historical')) throw new Error(key);
    if (url.pathname.endsWith('/notice/list')) return new Response('x'.repeat(4 * 1024 * 1024 + 1));
    if (url.pathname.endsWith('/flash/list')) return new Response(key);
  });
  assert.equal(report.indices.samples[0].outcome, 'request_failed');
  assert.equal(report.flash.reason, 'invalid_json');
  assert.equal(report.notice.reason, 'oversized');
});
