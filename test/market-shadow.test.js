import assert from 'node:assert/strict';
import test from 'node:test';
import { carryCheckpoints, compareAuxiliary, compareObservation, summarizeReports } from '../scripts/check-market-shadow.js';
import { CORE_INDEX_SECIDS } from '../src/marketData.js';

test('影子报告保留原窗口及待确认日期，收到新定稿后替换锚点', () => {
  const instrument = { market: 'SH', code: '600000' };
  const version = { instrument: 'sh600000', priceRevision: 0 };
  const raw = [{ date: '2026-12-14', close: 10 }];
  const finalProof = ['tencent', 'sina'];
  const clean = { rawDates: [], adjustedDates: [] };
  const old = carryCheckpoints({}, [{ instrument, historyVersion: version, historyDisputes: clean,
    history: { raw, adjusted: raw, finalProof } }]);
  assert.deepEqual(old.sh600000, { version, raw, adjusted: raw, finalProof, pending: clean });

  const pending = { rawDates: ['2026-12-14'], adjustedDates: [] };
  const paused = carryCheckpoints(old, [{ instrument, historyVersion: null, historyDisputes: pending }]);
  assert.deepEqual(paused.sh600000, { ...old.sh600000, pending });
  assert.deepEqual(old.sh600000.pending, clean);

  const revised = [{ date: '2026-12-14', close: 10.01 }];
  const resumed = carryCheckpoints(paused, [{ instrument, historyVersion: { ...version, priceRevision: 1 },
    historyDisputes: clean, history: { raw: revised, adjusted: revised, finalProof } }]);
  assert.deepEqual(resumed.sh600000.raw, revised);
  assert.equal(resumed.sh600000.version.priceRevision, 1);
  assert.deepEqual(resumed.sh600000.pending, clean);
});

test('影子对照允许异步盘口采样，定稿四价冲突使本轮失去验收资格', () => {
  const symbol = { kind: 'stock' };
  const final = { date: '2026-12-15', open: 10, high: 11, low: 9, close: 10, volume: 50 };
  const quote = { market: 'SH', code: '600000', date: final.date, status: 'current', price: 10, observedAt: 1 };
  const old = { aligned: true, final, adjusted: final, quote, finalProof: ['tencent', 'sina'] };
  const native = { ...old, quote: { ...quote, price: 10.02, observedAt: 2 }, finalProof: ['tencent', 'sina'] };
  assert.equal(compareObservation(symbol, old, native).comparable, true);
  assert.equal(compareObservation(symbol, { ...old, finalProof: ['tencent', 'tencent'] }, native).comparable, false);
  native.final = { ...final, high: 11.01 };
  const result = compareObservation(symbol, old, native);
  assert.equal(result.comparable, false);
  assert.ok(result.differences.some(row => row.important && row.field === 'final.high'));
  const prior = { ...final, date: '2026-12-14' };
  const windows = { raw: [prior, final], adjusted: [prior, final] };
  const altered = { ...windows, raw: [{ ...prior, close: 10.01 }, final] };
  const earlier = compareObservation(symbol, { ...old, windows }, { ...old, windows: altered });
  assert.deepEqual(earlier.differences[0].changed, ['2026-12-14']);
  assert.equal(earlier.comparable, false);
  const halted = { ...windows, raw: [{ ...prior, volume: 0 }, final] };
  const tradeState = compareObservation(symbol, { ...old, windows }, { ...old, windows: halted });
  assert.equal(tradeState.comparable, false);
  assert.deepEqual(tradeState.differences[0], { field: 'history.rawTradeState', important: true,
    changed: [{ date: prior.date, legacy: 'traded', rust: 'halted' }] });
  const now = Date.parse(`${final.date}T13:11:00+08:00`);
  const a = { ...old, quote: { ...quote, observedAt: Date.parse(`${final.date}T13:05:59+08:00`) } };
  const b = { ...old, quote: { ...quote, observedAt: now } };
  assert.equal(compareObservation(symbol, a, b, { now, holidays: [] }).comparable, false);
});

test('影子验收要求跨周末连续五个交易日的双窗口成功且无未核查差异', () => {
  const symbols = ['sh600000'];
  const days = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21'];
  const reports = days.flatMap(date => ['intraday', 'finalized'].map(window => ({
    schemaVersion: 2, date, window, symbols, limit: 90, holidays: [], rustBuild: 'build-a',
    legacyBuild: 'legacy-a', reviewBuild: 'review-a',
    rows: [{ symbol: symbols[0], comparable: true, differences: [] }]
  })));
  assert.deepEqual(summarizeReports(reports, []).longest, days);
  assert.equal(summarizeReports(reports, []).passed, true);
  assert.equal(summarizeReports(reports.filter((_, index) => index !== 3), []).passed, false);
  assert.equal(summarizeReports(reports.map((report, i) => i === 3 ? { ...report, rustBuild: 'build-b' } : report), []).passed, false);
  for (const version of ['legacyBuild', 'reviewBuild']) {
    const mixed = reports.map((report, i) => i < 6 ? report : { ...report, [version]: 'build-b' });
    assert.equal(summarizeReports(mixed, []).passed, false);
  }
  const lacksProof = reports.map(report => ({ ...report, auxiliary: { comparable: true } }));
  assert.equal(summarizeReports(lacksProof, []).passed, false);
  assert.equal(summarizeReports(lacksProof.map(report => ({ ...report, schemaVersion: 1 })), []).passed, false);
  const withProof = reports.map(report => ({ ...report, auxiliary: { comparable: true, breadthEvidenceVerified: true } }));
  const missed = { ...withProof[0], auxiliary: { comparable: false, differences: [
    { field: 'breadth.sh.evidence', kind: 'unavailable', important: true }
  ] } };
  assert.equal(summarizeReports([...withProof, missed], []).passed, true);
  assert.equal(summarizeReports([...withProof, missed], []).unqualified.length, 1);
  assert.equal(summarizeReports(reports, ['2026-12-17']).passed, false);
  reports.push({ ...reports[0], rows: [{ symbol: symbols[0], comparable: false, differences: [{ important: true }] }] });
  const summary = summarizeReports(reports, []);
  assert.equal(summary.passed, false);
  assert.equal(summary.unresolved.length, 1);
});

test('影子辅助行情记录不可用供应商，并识别同时间的资金流差异', () => {
  const date = '2026-12-15';
  const now = Date.parse(`${date}T13:10:30+08:00`);
  const observedAt = Date.parse(`${date}T13:10:00+08:00`);
  const symbols = [{ tencentCode: 'sz000001', kind: 'stock' }];
  const legacy = { overview: { error: 'data_unavailable' }, fundFlows: {
    sz000001: { quoteObservedAt: observedAt, quoteDate: date, mainNetInflow: 100 }
  } };
  const rust = { overview: { benchmarkReady: false }, fundFlows: {
    sz000001: { flow: { observedAt, quoteDate: date, mainNetInflow: 110 } }
  } };
  const result = compareAuxiliary(legacy, rust, symbols, now, []);
  assert.equal(result.comparable, false);
  assert.deepEqual(result.differences.find(row => row.field === 'fundFlow.sz000001.amount'),
    { field: 'fundFlow.sz000001.amount', legacy: 100, rust: 110, important: true });
});

test('相同分钟资金流只有两条原始记录都与结果吻合才标记为上游差异', () => {
  const now = Date.parse('2026-12-15T14:01:30+08:00');
  const time = Date.parse('2026-12-15T14:03:00+08:00') - 60_000;
  const sample = amount => ({ quoteDate:'2026-12-15', observedAt:time, mainNetInflow:amount,
    evidence:{ secid:'1.510300', receivedAt:now-1000, row:`2026-12-15 14:02,${amount},0,0,0,0` } });
  const old = sample(32856567);
  const current = sample(32644719);
  const symbols = [{ kind:'etf', tencentCode:'sh510300', secid:'1.510300' }];
  const rust = { fundFlows:{ sh510300:{flow:current} } };
  const legacy = { fundFlows:{ sh510300:old } };
  const difference = () => compareAuxiliary(legacy, rust, symbols, now, []).differences.find(row => row.field === 'fundFlow.sh510300.amount');
  assert.equal(difference()?.kind, 'different_upstream_rows');
  assert.equal(difference()?.important, true);
  current.evidence.row = old.evidence.row;
  assert.equal(difference()?.kind, undefined);
  assert.equal(difference()?.important, true);
});

function breadthFixture() {
  const date = '2026-12-15';
  const at = time => Date.parse(`${date}T${time}+08:00`);
  const now = at('13:11:00');
  const base = { price: 3500, quoteDate: date, observedAt: at('13:10:59') };
  const fromRaw = (secid, [upCount, downCount, flatCount]) => ({ ...base, upCount, downCount, flatCount,
    evidence: { provider: 'eastmoney', receivedAt: base.observedAt, row: {
      f13: Number(secid[0]), f12: secid.slice(2), f124: base.observedAt / 1000,
      f2: base.price, f104: upCount, f105: downCount, f106: flatCount
    } }
  });
  const sh = fromRaw('1.000001', [100, 150, 20]);
  const sz = fromRaw('0.399001', [200, 250, 30]);
  const total = { upCount: 300, downCount: 400, flatCount: 50 };
  const legacy = { overview: { quoteUnverified: false, totalAmount: 1000,
    breadth: { coverage: { sh: true, sz: true }, ...total },
    indices: CORE_INDEX_SECIDS.map(secid => ({ ...base, secid, breadthQuote: { '1.000001': sh, '0.399001': sz }[secid] })) } };
  const rust = { overview: { benchmarkReady: true, totalAmount: 1000, breadth: { sh, sz, ...total },
    indices: CORE_INDEX_SECIDS.map(secid => ({ quote: { ...base, instrument: {
      market: secid.startsWith('1.') ? 'SH' : 'SZ', code: secid.slice(2)
    } } })) } };
  const proof = sample => ({ python: { ...sample }, rust: { ...sample } });
  const replays = { sh: { legacy: proof(sh), rust: proof(sh) }, sz: { legacy: proof(sz), rust: proof(sz) } };
  return { at, now, legacy, rust, fromRaw, proof, replays };
}

test('两份广度原始值确实不同且独立回放准确时，只有盘中可归为采样差异', () => {
  const { now, legacy, rust, fromRaw, proof, replays } = breadthFixture();
  assert.equal(compareAuxiliary(legacy, rust, [], now, [], replays).comparable, true);

  const different = fromRaw('0.399001', [202, 249, 29]);
  Object.assign(rust.overview.breadth, { sz: different, upCount: 302, downCount: 399, flatCount: 49 });
  replays.sz.rust = proof(different);
  const intraday = compareAuxiliary(legacy, rust, [], now, [], replays);
  assert.equal(intraday.comparable, true);
  assert.ok(intraday.differences.some(row => row.field === 'breadth.sz.upCount' && !row.important));
  assert.equal(compareAuxiliary(legacy, rust, [], now, [], replays, 'finalized').comparable, false);

  rust.overview.breadth.sz = { ...different, upCount: 203 };
  assert.equal(compareAuxiliary(legacy, rust, [], now, [], replays).comparable, false);
  rust.overview.breadth.sz = different;
  rust.overview.breadth.upCount = 303;
  assert.equal(compareAuxiliary(legacy, rust, [], now, [], replays).comparable, false);
  rust.overview.breadth.upCount = 302;
  delete replays.sz.rust;
  assert.equal(compareAuxiliary(legacy, rust, [], now, [], replays).comparable, false);
});

test('两端均缺同一指数或广度同时过期，也不能通过验收', () => {
  const { now, at, legacy, rust, replays, proof } = breadthFixture();
  const lastLegacy = legacy.overview.indices.pop();
  const lastRust = rust.overview.indices.pop();
  const missing = compareAuxiliary(legacy, rust, [], now, [], replays);
  assert.equal(missing.comparable, false);
  assert.ok(missing.differences.some(row => row.field === 'overview.1.000852.missing'));
  legacy.overview.indices.push(lastLegacy);
  rust.overview.indices.push(lastRust);
  const sample = rust.overview.breadth.sh;
  sample.observedAt = at('13:05:59');
  sample.evidence.row.f124 = sample.observedAt / 1000;
  replays.sh = { legacy: proof(sample), rust: proof(sample) };
  const expired = compareAuxiliary(legacy, rust, [], now, [], replays);
  assert.equal(expired.comparable, false);
  assert.deepEqual(expired.differences.find(row => row.field === 'breadth.sh.evidence'),
    { field: 'breadth.sh.evidence', legacy: false, rust: false, important: true });
});
