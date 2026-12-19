import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getShanghaiTime, tradingDateState } from '../src/tradingClock.js';
import { SampleEvidence, writeSample } from '../scripts/screener-stage0-samples.mjs';

const day = '2026-12-21';
const closeTime = Date.parse(day + 'T15:00:00+08:00');
const now = closeTime + 22 * 60000;
const settings = { hithink: { enabled: true, apiKey: 'not-for-output-test-secret' } };
const dates = [];
for (let stamp = closeTime; dates.length < 121; stamp -= 86400000) {
  const date = new Date(stamp).toISOString().slice(0, 10);
  if (tradingDateState(date) !== 'closed') dates.unshift(date);
}
const bars = dates.map((date, i) => {
  const close = (998 + 2 * i - (i >= 118 ? 22 : 0) + (i === 120 ? 41 : 0)) / 100;
  return { date, open: close, high: close + 0.05, low: close - 0.05, close, volume: 100 };
});
const last = bars.at(-1);
const row = { f13: 1, f14: '不应输出的名称', f2: last.close, f3: 3.54, f5: 100, f6: 4e8,
  f8: 3, f10: 1, f15: last.high, f16: last.low, f17: last.open, f18: bars.at(-2).close, f20: 1e10,
  f24: 12, f62: 500, f100: '测试行业', f124: closeTime / 1000 };

// 五只同分股票依次覆盖单源、价格冲突、正常、腾讯缺失、同花顺缺量。
function fixture(calls, changeBatch = () => {}) {
  return async url => {
    calls.push(url);
    const u = new URL(url), get = k => u.searchParams.get(k);
    if (u.hostname === 'push2.eastmoney.com') {
      const diff = Array.from({ length: 5 }, (_, i) => ({ ...row, f12: String(600100 + i) }));
      return Response.json({ data: { diff } });
    }
    if (u.hostname === 'fuyao.aicubes.cn') {
      if (get('adjust') !== 'none') return Response.json({ code: 0, data: { item: [] } });
      const item = [600102,600103,600104].map(code => ({ thscode: code + '.SH', item: [{ date_ms: closeTime,
        open_price: last.open, high_price: last.high, low_price: last.low, close_price: last.close,
        volume: code === 600104 ? null : 10000 }] }));
      changeBatch(item);
      return Response.json({ code: 0, data: { interval: '1d', adjust: 'none', item } });
    }
    if (u.hostname === 'proxy.finance.qq.com') {
      const [code, , , , limit, mode] = get('param').split(',');
      if (!mode && code === 'sh600103') return new Response(null, { status: 502 });
      const data = bars.slice(-Number(limit)).map(b => [b.date, b.open, b.close, b.high, b.low, b.volume]);
      return Response.json({ code: 0, data: { [code]: { [mode + 'day']: data } } });
    }
    assert.equal(u.hostname, 'quotes.sina.cn');
    const symbol = get('symbol');
    return Response.json(symbol === 'sh600100' ? [] : [{ ...last, day, volume: 10000,
      high: last.high + (symbol === 'sh600101' ? 0.02 : 0) }]);
  };
}

async function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const { compare, runScheduled } = await import('../scripts/run-screener-stage0-five-days.mjs');
  const root = mkdtempSync(join(tmpdir(), 'stage0-samples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'FinancialSoft'));
  writeFileSync(join(root, 'FinancialSoft', 'config.json'), JSON.stringify(settings));
  const simulate = (calls, extra) => (date, read, save, deps) => compare(date, read, save, {
    ...deps, pause: async () => {}, getBaseline: async () => ({ snapshot: { finalizedDate: day } }),
    fetchImpl: fixture(calls), ...extra
  });
  const run = (calls, extra, store, clock = () => now) =>
    runScheduled(root, clock, simulate(calls, extra), root, store);
  return { run, simulate, root, dir: join(root, 'exploration', day) };
}

test('实跑四组筛选，已核验区排名及收盘价与真实原价投票来源吻合，正式统计和请求不变', async t => {
  const { run, simulate, root, dir } = await setup(t);
  const requests = [], control = [];
  const baseline = await simulate(control)(day, () => settings, () => {});
  assert.equal(await run(requests), 'done');
  assert.deepEqual(requests, control);
  const formalText = readFileSync(join(root, 'results', day, 'compare.json'), 'utf8');
  const formal = JSON.parse(formalText);
  assert.ok(!formalText.includes('600102') && !formalText.includes('rawSources'));
  assert.deepEqual(formal.overlaps, baseline.overlaps);
  const counts = r => r.arms.map(({ limit, enabled, verified, qualified, references, conflicts, withinBudget, full }) =>
    [limit, enabled, verified, qualified, references, conflicts, withinBudget, full]);
  assert.deepEqual(counts(formal), counts(baseline));
  assert.ok(formal.arms.every(a => a.withinBudget && !a.full && a.conflicts > 0 && a.references > 0));
  assert.deepEqual(readdirSync(dir).sort(), ['off-10.json','off-5.json','on-10.json','on-5.json']);
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    const sample = JSON.parse(text);
    assert.equal(sample.purpose, 'exploration_only');
    assert.equal(sample.day, day);
    assert.equal(sample.evidenceMissing, 0);
    assert.equal(sample.enabled, file.startsWith('on'));
    assert.equal(sample.limit, file.endsWith('-5.json') ? 5 : 10);
    const codes = sample.enabled ? ['600102', '600103', '600104'] : ['600102', '600104'];
    assert.deepEqual(sample.items.map(q => q.code), codes);
    for (const [i, q] of sample.items.entries()) {
      assert.equal(q.rank, i + 1);
      assert.equal(q.secid, '1.' + q.code);
      assert.equal(q.price, last.close);
      assert.equal(q.quoteObservedAt, closeTime);
      assert.equal(q.quoteSource, 'eastmoney');
      assert.deepEqual(q.candidateSources, ['eastmoney']);
      let expected = ['tencent', 'sina'];
      if (sample.enabled && q.code === '600102') expected = ['hithink', 'tencent'];
      if (sample.enabled && q.code === '600103') expected = ['hithink', 'sina'];
      assert.deepEqual(q.rawSources, expected);
    }
    assert.ok(!text.includes(settings.hithink.apiKey) && !/不应输出|https:|600100|600101/.test(text));
    assert.throws(() => writeSample(root, { ...sample, items: [] }), { code: 'EEXIST' });
    assert.equal(readFileSync(join(dir, file), 'utf8'), text);
  }
  assert.equal(await run([]), 'already_recorded');
});

test('探索写入失败不影响正式四组及后续样本，已限流或撤权的组不留样', async t => {
  const { run, simulate, dir, root } = await setup(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'on-10.json'), 'previous');
  assert.equal(await run([]), 'done');
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(readFileSync(join(dir, 'on-10.json'), 'utf8'), 'previous');
  assert.ok(existsSync(join(dir, 'off-5.json')));
  assert.equal(JSON.parse(readFileSync(join(root, 'results', day, 'compare.json'))).complete, true);
  for (const reason of ['config_changed', 'rate_limited']) {
    const pendingSamples = [];
    const result = await simulate([], { run: async () => ({ error: reason, throttled: reason === 'rate_limited' }) })(
      day, () => settings, () => {}, { pendingSamples });
    assert.equal(result.reason, reason);
    assert.equal(pendingSamples.length, 0);
  }
  assert.equal(warnings.mock.callCount(), 1);
});

test('缺失原价凭据不推断来源、不改后排排名，过期或参考票不可保存', async t => {
  const { run: schedule } = await setup(t);
  const { runArm } = await import('../scripts/probe-screener-stage0.mjs');
  const samples = [];
  const run = async (limit, snapshot, cfg, options) => {
    const arm = await runArm(limit, snapshot, cfg, options);
    const evidence = options.evidence;
    if (cfg.hithink) {
      evidence.hithink.clear();
      evidence.picks[1].verified = false;
    } else {
      evidence.picks[0].quoteDate = '2026-12-18';
    }
    return arm;
  };
  await schedule([], { run }, s => samples.push(s));
  assert.equal(samples.length, 4);
  for (const sample of samples) {
    assert.equal(sample.evidenceMissing, sample.enabled ? 2 : 1);
    assert.deepEqual(sample.items.map(q => [q.code, q.rank]), [['600104', sample.enabled ? 3 : 2]]);
  }
});

test('T-1 缺量而 T 有量时保留同花顺有效票，T 缺量仅能走腾讯和新浪', async t => {
  const { simulate, run } = await setup(t);
  const control = [], active = [], samples = [];
  const priorMissing = entries => {
    for (const entry of entries) {
      entry.item.unshift({ ...entry.item[0], date_ms: closeTime - 3 * 86400000, volume: null });
    }
  };
  const baseline = await simulate([], { fetchImpl: fixture(control, priorMissing) })(day, () => settings, () => {});
  assert.equal(await run([], { fetchImpl: fixture(active, priorMissing) }, s => samples.push(s)), 'done');
  assert.deepEqual(active, control);
  assert.equal(samples.length, 4);
  assert.deepEqual(samples.map(s => s.items.length), baseline.arms.map(a => a.verified));
  for (const s of samples.slice(0, 2)) {
    assert.ok(s.enabled);
    assert.equal(s.evidenceMissing, 0);
    assert.deepEqual(s.items.map(i => [i.code, i.rank, i.price, i.rawSources]), [
      ['600102', 1, last.close, ['hithink', 'tencent']],
      ['600103', 2, last.close, ['hithink', 'sina']],
      ['600104', 3, last.close, ['tencent', 'sina']]
    ]);
  }
});

test('同花顺整批身份异常时不补伪票，临时证据价格冲突时不留样', async t => {
  const { simulate } = await setup(t);
  for (const [scenario, change] of [
    ['duplicate', entries => entries.push(entries[0])],
    ['unexpected', entries => entries.push({ ...entries[0], thscode: '600999.SH' })],
    ['conflict', entries => {
      entries[0].item.unshift({ ...entries[0].item[0], date_ms: closeTime - 3 * 86400000, volume: null });
      entries[0].item[1].high_price += 0.02;
    }]
  ]) {
    const pendingSamples = [];
    const result = await simulate([], { fetchImpl: fixture([], change) })(day, () => settings, () => {}, { pendingSamples });
    assert.ok(result.complete);
    const first = await pendingSamples[0]();
    assert.equal(first.evidenceMissing, 0);
    assert.ok(first.items.length > 0);
    if (scenario === 'conflict') {
      assert.equal(result.arms[0].conflicts, 2);
      assert.deepEqual(first.items.map(q => q.code), ['600103', '600104']);
    } else {
      assert.deepEqual(first.items.map(q => q.code), ['600102', '600104']);
      assert.ok(first.items.every(q => !q.rawSources.includes('hithink')));
    }
  }
});

test('临近截止，慢解析与慢写均在正式结果落盘后，四组起始和结束时间与无留样一致', async t => {
  const { simulate, run, root } = await setup(t);
  const { runArm } = await import('../scripts/probe-screener-stage0.mjs');
  const start = Date.parse(day + 'T15:26:50.500+08:00');
  let clock = start;
  const options = starts => ({
    now: () => clock,
    pause: async ms => { clock += ms; },
    run: async (...args) => {
      starts.push(clock);
      clock += 1000;
      return runArm(...args);
    }
  });
  const control = [], active = [];
  const baseline = await simulate([], options(control))(day, () => settings, () => {});
  assert.equal(baseline.complete, true);
  const end = clock;
  clock = start;
  const file = join(root, 'results', day, 'compare.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const snapshot = SampleEvidence.prototype.snapshot;
  const atParse = [], atWrite = [];
  t.mock.method(SampleEvidence.prototype, 'snapshot', async function (...args) {
    atParse.push(read());
    clock += 200;
    return snapshot.apply(this, args);
  });
  const store = async () => { atWrite.push(read()); clock += 200; };
  assert.equal(await run([], options(active), store, () => clock), 'done');
  assert.deepEqual(active, control);
  assert.equal(active.length, 4);
  assert.equal(atParse.length, 4);
  assert.equal(atWrite.length, 4);
  const formal = read();
  assert.equal(formal.finishedAt, getShanghaiTime(end).label);
  assert.ok(formal.complete);
  for (const record of [...atParse, ...atWrite]) assert.deepEqual(record, formal);
});

for (const reason of ['rate_limited', 'config_changed', 'outside_window']) {
  test('提前结束仍保存此前的有效组，排除被中止组 ' + reason, async t => {
    const { run, root, dir } = await setup(t);
    const { runArm } = await import('../scripts/probe-screener-stage0.mjs');
    let calls = 0;
    const result = await run([], {
      now: () => calls && reason === 'outside_window' ? now + 300000 : now,
      run: async (...args) => {
        const arm = await runArm(...args);
        if (++calls === 1) return arm;
        return { ...arm, error: reason, throttled: reason === 'rate_limited' };
      }
    });
    assert.equal(result, reason);
    const formal = JSON.parse(readFileSync(join(root, 'results', day, 'compare.json')));
    assert.equal(formal.reason, reason);
    assert.equal(formal.complete, false);
    assert.deepEqual(readdirSync(dir), ['on-10.json']);
  });
}
