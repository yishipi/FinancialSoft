import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeHithinkConfig, DEFAULT_HITHINK_BASE_URL } from '../src/market/hithink.js';
import { ObservedHithink } from '../scripts/probe-screener-stage0.mjs';
import { compare, plannedSlot, readSettings, runScheduled } from '../scripts/run-screener-stage0-five-days.mjs';

const day = '2026-12-21';
const point = (date, time = '15:22:05') => Date.parse(date + 'T' + time + '+08:00');
const key = 'fixture-only-not-a-real-key';
const settings = () => ({ hithink: { enabled: true, apiKey: key } });
const deps = date => ({
  now: () => point(date), pause: async () => {},
  getBaseline: async () => ({ snapshot: { finalizedDate: date } })
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stage0-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Stage 0 停用、改端点或配置读失败后不再发送，整组作废', async t => {
  const file = join(temp(t), 'fixture.json');
  for (const change of ['disabled', 'endpoint', 'broken']) {
    writeFileSync(file, JSON.stringify(settings()));
    let count = 0;
    const fetchImpl = async (url, options) => {
      if (new URL(url).origin !== DEFAULT_HITHINK_BASE_URL) return Response.json({});
      count++;
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers['X-api-key'], key);
      const updated = settings();
      if (change === 'disabled') updated.hithink.enabled = false;
      if (change === 'endpoint') updated.hithink.baseUrl = 'https://example.org';
      writeFileSync(file, change === 'broken' ? '{' : JSON.stringify(updated));
      return Response.json({ code: 0, data: { item: [{ thscode: '123456.TI', name: 'fixture' }] } });
    };
    const result = await compare(day, () => readSettings(file), () => assert.fail('撤权后不得保存本组'),
      { ...deps(day), fetchImpl });
    assert.equal(count, 1);
    assert.equal(result.reason, 'config_changed');
    assert.equal(result.arms.length, 0);
    assert.ok(!JSON.stringify(result).includes(key));
  }
});

test('Stage 0 低优先队列出队后才校验，换回旧 Key 也不能复活已撤销的组', async () => {
  let current = settings(), sent = 0;
  const gate = Promise.withResolvers();
  const client = new ObservedHithink({ read: () => current, fetchImpl: async () => {
    sent++;
    await gate.promise;
    return Response.json({ code: 0, data: { item: [] } });
  } });
  const cfg = activeHithinkConfig(current);
  const send = () => client.getData(cfg, '/fixture', {}, { priority: 'low' });
  const pending = Promise.allSettled([send(), send(), send(), send()]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent, 2);
  current = { hithink: { enabled: true, apiKey: 'replacement-fixture' } };
  gate.resolve();
  const results = await pending;
  assert.equal(results[2].reason.code, 'config_changed');
  assert.equal(results[3].reason.code, 'config_changed');
  current = settings();
  await assert.rejects(send(), { code: 'config_changed' });
  assert.equal(sent, 2);
});

for (const retry of [1, 3600, 'business']) {
  test('Stage 0 限流后不再进入下一组，保留脱敏证据 ' + retry, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: point(day) });
    let hits = 0;
    const saved = [];
    const fetchImpl = async url => {
      if (new URL(url).origin !== DEFAULT_HITHINK_BASE_URL) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(1200);
        return Response.json({});
      }
      hits++;
      return retry === 'business' ? Response.json({ code: 4001, message: key })
        : new Response('', { status: 429, headers: { 'Retry-After': String(retry) } });
    };
    const r = await compare(day, settings, data => saved.push(JSON.stringify(data)), { ...deps(day), fetchImpl });
    assert.equal(hits, 1);
    assert.equal(r.reason, 'rate_limited');
    assert.equal(r.complete, false);
    assert.equal(r.arms.length, 1);
    assert.equal(r.arms[0].hithinkCalls[0].error, 'hithink_rate_limited');
    assert.equal(saved.length, 1);
    assert.ok(!saved[0].includes(key));
  });
}

test('Stage 0 开关组、两种 K 的交集与执行顺序无关，真实零、部分样本、不可比分开', async () => {
  for (const date of [day, '2026-12-22']) {
    const render = (on5, withinBudget = true) => compare(date, settings, () => {}, {
      ...deps(date), run: async (limit, _, cfg) => ({
        limit, withinBudget: !(cfg.hithink && limit === 5) || withinBudget,
        codes: cfg.hithink && limit === 5 ? on5 : Array.from({ length: limit }, (_, i) => 'ticker' + i)
      })
    });
    const same = await render(['ticker0', 'ticker1', 'ticker2', 'ticker3', 'ticker4']);
    assert.deepEqual(Object.values(same.overlaps).map(o => o.intersection), [5, 10, 5, 5]);
    const diff = await render(['ticker7', 'ticker8']);
    assert.deepEqual(diff.overlaps.offVsOn5, { comparable: true, leftCount: 5, rightCount: 2, intersection: 0 });
    assert.equal(diff.overlaps.onTop5.intersection, 0);
    assert.equal((await render([])).overlaps.offVsOn5.intersection, null);
    assert.equal((await render(['ticker1'], false)).overlaps.onTop5.comparable, false);
    assert.ok(!JSON.stringify(same).includes('ticker'));
  }
});

test('Stage 0 五日窗口与末日截止、同槽独占、缺组保留已测交集，文件不含凭据和名单', async t => {
  const dir = temp(t);
  for (let d = 20; d <= 26; d++) {
    const slots = ['15:05:05','15:10:40','15:15:05','15:20:05','15:22:00']
      .map(time => plannedSlot(point('2026-12-' + d, time)));
    assert.deepEqual(slots, d === 20 || d === 26 ? Array(5).fill(null)
      : ['eod-1505','eod-1510','eod-1515','eod-1520','compare']);
  }
  const execute = async (date, _, save) => compare(date, settings, save, {
    ...deps(date), run: async (limit, snapshot, cfg) => ({
      limit, withinBudget: true, codes: ['private-ticker'], throttled: !cfg.hithink,
      verifiedSources: [{ secid: 'private-ticker' }]
    })
  });
  const run = (date, time) => runScheduled(dir, () => point(date, time), execute, dir);
  assert.equal(await run('2026-12-25', '15:27:00'), 'outside_window');
  assert.equal(await run('2026-12-28'), 'outside_window');
  assert.equal(await run(day), 'rate_limited');
  assert.equal(await run(day), 'already_recorded');
  const text = readFileSync(join(dir, 'results', day, 'compare.json'), 'utf8');
  assert.ok(!text.includes(key) && !text.includes('private-ticker'));
  const result = JSON.parse(text);
  assert.equal(result.overlaps.onTop5.intersection, 1);
  assert.equal(result.overlaps.offVsOn10.intersection, null);
  assert.equal(result.arms.length, 3);
});
