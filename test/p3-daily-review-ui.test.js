import { finalizedTestHistory } from './fixtures/published-daily.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildDailyReviewSnapshot,
  DailyReviewService,
  listReviewDates,
  readReviewRecord,
  shouldTriggerScheduledReview
} from '../src/dailyReview.js';
import { generateDailyReviewWithAI, parseReviewJsonResponse, reviewSignalWithLLM } from '../src/llm.js';
import { buildOutboundReviewPayload, sanitizeNewsContext } from '../src/reviewPayload.js';
import { MailService } from '../src/mailer.js';
import { startApp } from '../src/main.js';
import { NotificationService } from '../src/notifier.js';
import { normalizeSymbol } from '../src/input.js';
import { MarketScanner } from '../src/scanner.js';
import { RADAR_ETF_POOL } from '../src/sectorRadar.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { expectedTradingDates } from '../src/tradingClock.js';
import { createDialogs } from '../public/dialogs.js';
import {
  referenceQuoteForDisplay,
  renderChandelierRisk,
  renderSafeMarkdown,
  resolvePauseQuickAction,
  summarizePortfolio
} from '../public/views/shared.js';

function tempDir(prefix = 'finsoft-p3-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

const AI_FIXTURE = { baseUrl: 'https://ai.example.test/v1', apiKey: 'fixture-api-token', model: 'fixture-model', enabled: false };

function openReviewStore(dir) {
  const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
  store.saveSettings({ llm: AI_FIXTURE });
  return store;
}

function jsonCompletion(value) {
  return Response.json({ choices: [{ message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }] });
}

const reviewDate = '2026-12-02';
const at = (date, time) => Date.parse(`${date}T${time}:00+08:00`);

function publishClose(store, code, date, close, prevClose = close) {
  const symbol = normalizeSymbol(code);
  const bar = { date, open: close, high: close, low: close, close, volume: 100, referencePrevClose: prevClose };
  store.publishMarketHistory(symbol, finalizedTestHistory({ kind: symbol.kind, raw: [bar], adjusted: [bar], priceRevision: 0,
    revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] }));
}

function saveReviewMarket(store, date, { observedTime = '15:00', capturedTime = '15:10', marketHistoryRevision = 0 } = {}) {
  const index = { code: '000001', name: '上证指数', price: 3300, pctChange: 0, quoteDate: date, quoteObservedAt: at(date, observedTime) };
  const capturedAt = new Date(at(date, capturedTime)).toISOString();
  const signal = { targetKey: 'MARKET', price: index.price, actionLabel: '观望', action: 'hold', confidence: 60,
    reasons: [], dimensions: [], risks: [], levels: {
    quoteDate: date, quoteObservedAt: index.quoteObservedAt, marketHistoryRevision, marketHistoryLastDate: date,
    decisionSettingsKey: decisionSettingsKey(store.settings())
  } };
  store.saveMarketSnapshot({ capturedAt, sessionPhase: 'closed', score: 50, action: 'hold', summary: '已定稿',
    payload: { marketDate: date, indices: [index], signal } });
  return signal;
}

test('P3-1: shouldTriggerScheduledReview 仅在交易日 15:30~15:45 触发，错过不补跑且休市/已完成跳过', () => {
  const cfg = { enabled: true, aiConfigured: true, scheduleTime: '15:30' };
  const at = iso => Date.parse(iso);
  // 2026-12-02 是周三（交易日）
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:29:00+08:00'), cfg, [], null), false);
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:30:00+08:00'), cfg, [], null), true);
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:30:00+08:00'), { ...cfg, aiConfigured: false }, [], null), false);
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:45:00+08:00'), cfg, [], null), true);
  // Q1-A：18:00 错过窗口不自动补跑
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T18:00:00+08:00'), cfg, [], null), false);
  // 周末休市不触发
  assert.equal(shouldTriggerScheduledReview(at('2026-12-05T15:30:00+08:00'), cfg, [], null), false);
  // 自定义节假日不触发
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:30:00+08:00'), cfg, ['2026-12-02'], null), false);
  // 已完成或运行中幂等跳过
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:32:00+08:00'), cfg, [], { status: 'done' }), false);
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:32:00+08:00'), cfg, [], { status: 'running' }), false);
  // 未启用不触发
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:30:00+08:00'), { ...cfg, enabled: false }, [], null), false);
});

test('P3-3: DailyReviewService 完整链路（先全量扫 + 日期落盘 + 昨日对照 + 简报推送 + 补推 + 跨进程锁与失败隔离）', async () => {
  const dir = tempDir();
  const store = openReviewStore(dir);
  try {
    store.saveSettings({
      push: { bark: { enabled: true, deviceKey: 'test-bark-key', serverUrl: 'https://api.day.app' } },
      dailyReview: { enabled: true, scheduleTime: '15:30', autoPush: true }
    });
    const item = store.saveWatchItem({
      code: '600000', market: 'SH', secid: '1.600000', tencentCode: 'sh600000',
      name: '示例银行', kind: 'stock', enabled: true, preferredStrategy: 'vp_mean_reversion',
      positionStatus: 'holding', costPrice: 10.50, holdingShares: 1000
    });
    store.recordSignal({
      targetKey: item.secid, targetName: `${item.name} (${item.code})`, targetKind: 'stock',
      capturedAt: '2026-12-02T06:00:00.000Z', price: 10.60, pctChange: 0.6, score: 50,
      action: 'hold', actionLabel: '观望 / 持有', confidence: 60,
      dimensions: [], reasons: ['测试'], risks: [],
      levels: { watchId: item.id, decisionRevision: item.decisionRevision, quoteUnverified: true, quoteDate: reviewDate, quoteObservedAt: at(reviewDate, '14:00') }
    });
    publishClose(store, item.tencentCode, reviewDate, 10.20, 10.30);
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate, { observedTime: '14:50' });
    publishClose(store, 'sh510300', '2026-12-01', 3.2);
    store.saveRadarSnapshot({ capturedAt: new Date(at(reviewDate, '15:10')).toISOString(), all: [
      { code: '510300', name: '滞后 ETF', tencentCode: 'sh510300', price: 3.2, radarScore: 99, dailyKlineAligned: true,
        quoteDate: '2026-12-01', quoteObservedAt: at('2026-12-01', '15:00'), marketHistoryRevision: 0, marketHistoryLastDate: '2026-12-01' }
    ] });

    const reviewsDir = join(dir, 'reviews');
    mkdirSync(join(reviewsDir, '2026-12-01'), { recursive: true });
    writeFileSync(join(reviewsDir, '2026-12-01', 'review.md'), '# 昨日复盘\n关键支撑 7.24\n', 'utf8');

    const pushedPayloads = [];
    const notifier = new NotificationService(store, new MailService(store), {
      fetchImpl: async (url, init) => {
        pushedPayloads.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, async json() { return { code: 200, message: 'success' }; } };
      }
    });

    let scanCalls = 0;
    let cliCalls = 0;
    const service = new DailyReviewService({
      store,
      scanner: { async scanNow(options) {
        scanCalls++;
        assert.equal(options.trigger, 'daily_review');
        const market = saveReviewMarket(store, reviewDate, { capturedTime: '15:25' });
        return { market, errors: [{ target: '另一标的', error: '日 K 缺失' }] };
      } },
      collector: null,
      notifier,
      reviewsDir,
      now: () => Date.parse('2026-12-02T15:30:05+08:00'),
      reviewGenerator: async ({ snapshot, includeExactAmounts, previousReview }) => {
        cliCalls++;
        const snap = buildOutboundReviewPayload(snapshot, { includeExactAmounts });
        const exactAmounts = cliCalls > 1;
        assert.equal(previousReview, undefined);
        assert.equal(snap.portfolio.holdings.length, 1);
        assert.equal(snap.portfolio.holdings[0].weightPct, 100);
        assert.equal(snap.portfolio.holdings[0].close, 10.20);
        assert.equal(snap.portfolio.holdings[0].shares, exactAmounts ? 1000 : undefined);
        assert.equal(snap.portfolio.totalPnlYuan, exactAmounts ? -300 : undefined);
        assert.equal(snap.etfRadar.find(e => e.code === '510300').close, null);
        assert.equal(snap.etfRadar.find(e => e.code === '510300').name, '沪深300ETF');
        assert.equal(snap.scanSummary, undefined);
        return {
          title: '2026-12-02 收盘复盘',
          brief: '上证震荡走强，示例银行回踩均线需注意仓位集中度。',
          markdown: '# 2026-12-02 盘后复盘\n\n- 机会：硬科技回踩低吸\n- 风险：单票集中度偏高'
        };
      }
    });

    const out = await service.runNow({ date: '2026-12-02', trigger: 'scheduled' });
    assert.equal(scanCalls, 1, 'Q2: 缺少 15:00 后收盘快照时应先全量扫盘');
    assert.equal(cliCalls, 1);
    assert.equal(out.dir, join(reviewsDir, reviewDate, 'runs', out.reportVersion));
    assert.equal(out.meta.status, 'done');
    assert.equal(out.meta.pushed, true);
    assert.equal(out.meta.amountsRedacted, true);
    const local = JSON.parse(readFileSync(join(out.dir, 'snapshot.json'), 'utf8'));
    assert.equal(local.portfolio.holdings[0].shares, 1000);
    assert.equal(local.portfolio.totalPnlYuan, -300);
    assert.equal(local.scanSummary.scanOk, false);
    assert.deepEqual(local.scanSummary.warnings, ['另一标的：日 K 缺失']);
    assert.equal(pushedPayloads.length, 1);
    assert.match(pushedPayloads[0].body.title, /【复盘完毕】2026-12-02 收盘复盘/);
    assert.match(pushedPayloads[0].body.body, /完整复盘已保存/);
    assert.deepEqual(listReviewDates(reviewsDir), ['2026-12-02', '2026-12-01']);

    // 原地补推不重跑 CLI
    assert.equal((await service.pushSavedReview('2026-12-02')).alreadyDelivered, true);
    assert.equal(cliCalls, 1);
    assert.equal(pushedPayloads.length, 1);

    // 跨进程活锁拦截并发执行
    writeFileSync(join(reviewsDir, '.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.parse('2026-12-02T15:30:05+08:00') }), 'utf8');
    await assert.rejects(() => service.runNow({ date: '2026-12-02', skipScan: true, force: true }), /已有其他进程正在执行盘后复盘/);
    rmSync(join(reviewsDir, '.lock'), { force: true });

    // 陈旧死进程锁与运行元数据均可回收，并且重跑失败后旧报告仍然可读
    writeFileSync(join(reviewsDir, '.lock'), JSON.stringify({ pid: 99999999, startedAt: 1 }), 'utf8');
    const failing = new DailyReviewService({
      store,
      scanner: null,
      collector: null,
      notifier,
      reviewsDir,
      now: () => Date.parse('2026-12-02T15:30:05+08:00'),
      reviewGenerator: async () => { throw new Error('复盘接口超时'); }
    });
    await assert.rejects(() => failing.runNow({ date: reviewDate, skipScan: true, force: true }), /复盘接口超时/);
    assert.equal(existsSync(join(reviewsDir, '.lock')), false, '失败后必须释放跨进程锁');
    const failedRec = readReviewRecord(reviewsDir, reviewDate);
    assert.equal(failedRec.meta.status, 'done');
    assert.equal(failedRec.reportVersion, out.reportVersion);
    assert.match(failedRec.markdown, /硬科技/);
    assert.equal(failedRec.lastAttempt.status, 'failed');
    assert.match(failedRec.lastAttempt.error, /复盘接口超时/);
    store.saveSettings({ dailyReview: { includeExactAmounts: true } });
    const optedIn = await service.runNow({ date: reviewDate, skipScan: true, force: true, push: false });
    assert.equal(optedIn.meta.amountsRedacted, false);
    assert.equal(cliCalls, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-4: 盘后复盘 HTTP 路由与配置校验（不影响原有 API）', async () => {
  const dir = tempDir();
  const mails = [];
  const probes = [];
  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    compatLegacy: true,
    mailOptions: { createTransport: () => ({ sendMail: async mail => mails.push(mail) }) },
    dailyReviewOptions: {
      now: () => at(reviewDate, '15:30'),
      reviewGenerator: async () => ({ title: 'HTTP测试复盘', brief: '简报内容', markdown: '## 复盘结论' }),
      aiFetch: async (url, init) => {
        const model = JSON.parse(init.body).model;
        probes.push({ url, model, authorization: init.headers.Authorization });
        if (model === 'fixture-fail') return new Response(JSON.stringify({ error: {
          message: 'Bearer sk-fixture-secret https://fixture.test/?key=AIzaabcdefghijk saved fixture-only'
        } }), { status: 401 });
        return jsonCompletion({ ok: true });
      }
    }
  });
  try {
    const launchToken = new URL(app.launchUrl).hash.replace('#session=', '');
    const sessionRes = await fetch(`${app.origin}/api/session`, {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launchToken })
    });
    const { session } = await sessionRes.json();
    const headers = { Origin: app.origin, Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' };

    // 校验非法参数
    const badTime = await fetch(`${app.origin}/api/settings/save`, {
      method: 'POST', headers, body: JSON.stringify({ dailyReview: { scheduleTime: '99:99' } })
    });
    assert.equal(badTime.status, 400);
    const beforeClose = await fetch(`${app.origin}/api/settings/save`, {
      method: 'POST', headers, body: JSON.stringify({ dailyReview: { scheduleTime: '14:55' } })
    });
    assert.equal(beforeClose.status, 400);

    const post = (path, input) => fetch(`${app.origin}${path}`, { method: 'POST', headers, body: JSON.stringify(input) });

    // 合法保存与测试接口
    const saveRes = await fetch(`${app.origin}/api/settings/save`, {
      method: 'POST', headers, body: JSON.stringify({ dailyReview: { enabled: true, scheduleTime: '15:30' } })
    });
    assert.equal(saveRes.status, 200);
    const savedCfg = await saveRes.json();
    assert.equal(savedCfg.dailyReview.enabled, true);
    assert.equal(savedCfg.dailyReview.scheduleTime, '15:30');
    assert.equal((await (await fetch(`${app.origin}/api/state`, { headers })).json()).dailyReview.aiConfigured, false);
    assert.equal((await post('/api/review/daily/test', {})).status, 409);
    assert.equal((await post('/api/review/daily/run', { skipScan: true })).status, 409);
    assert.equal(await app.dailyReview.checkSchedule(), false);
    const save = input => post('/api/settings/save', input);
    const original = { enabled: true, baseUrl: 'https://example.test/v1', apiKey: 'fixture-only', model: 'fixture', triggerOnAlert: false };
    assert.equal((await save({ llm: original, dailyReview: { includeExactAmounts: true, autoPush: false } })).status, 200);
    const partialSave = await (await save({ llm: { timeoutSeconds: 40 }, dailyReview: { timeoutSeconds: 90 } })).json();
    assert.deepEqual(partialSave.llm, { ...original, apiKey: '********', timeoutSeconds: 40, hasApiKey: true });
    assert.equal(partialSave.dailyReview.enabled, true);
    assert.equal(partialSave.dailyReview.includeExactAmounts, true);
    assert.equal(partialSave.dailyReview.autoPush, false);
    assert.equal((await save({ llm: { baseUrl: 'https://example.test/v1/', apiKey: '********' } })).status, 200);
    assert.equal((await save({ llm: { baseUrl: 'https://other.test/v1', apiKey: '********' } })).status, 400);
    assert.equal(app.store.settings().llm.apiKey, original.apiKey);
    assert.equal((await post('/api/review/daily/test', { llm: { baseUrl: 'https://other.test/v1', apiKey: '********' } })).status, 400);
    assert.deepEqual(probes, []);
    const probe = await post('/api/review/daily/test', { llm: { baseUrl: original.baseUrl + '/', apiKey: '********' }, model: 'draft-review' });
    assert.deepEqual(await probe.json(), { ok: true, model: 'draft-review' });
    assert.deepEqual(probes, [{ url: original.baseUrl + '/chat/completions', model: 'draft-review', authorization: 'Bearer fixture-only' }]);
    assert.equal(app.store.settings().dailyReview.model, '');
    const rejected = await post('/api/review/daily/test', { model: 'fixture-fail' });
    assert.equal(rejected.status, 502);
    const redacted = (await rejected.json()).error;
    assert.match(redacted, /\[REDACTED\]/);
    assert.doesNotMatch(redacted, /sk-fixture-secret|AIzaabcdefghijk|fixture-only/);
    assert.equal((await save({ llm: { baseUrl: 'https://other.test/v1' } })).status, 200);
    assert.equal(app.store.settings().llm.apiKey, '');
    assert.equal((await save({ llm: { ...original, enabled: false }, dailyReview: { model: 'saved-review' } })).status, 200);

    publishClose(app.store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(app.store, reviewDate);

    const runRes = await fetch(`${app.origin}/api/review/daily/run`, {
      method: 'POST', headers, body: JSON.stringify({ date: '2026-12-02', skipScan: true, push: false, force: true })
    });
    assert.equal(runRes.status, 200);
    assert.equal((await runRes.json()).started, true);
    await app.dailyReview.activePromise;

    const getRes = await fetch(`${app.origin}/api/review/daily?date=2026-12-02`, { headers });
    assert.equal(getRes.status, 200);
    const detail = await getRes.json();
    assert.equal(detail.review.meta.title, 'HTTP测试复盘');
    assert.equal(detail.review.meta.model, 'saved-review');
    assert.match(detail.review.markdown, /复盘结论/);

    app.store.saveSettings({ smtp: { enabled: true, host: 'smtp.example.test', user: 'from@example.test', pass: 'fixture', to: 'to@example.test' } });
    const pushed = await fetch(`${app.origin}/api/review/daily/push`, {
      method: 'POST', headers, body: JSON.stringify({ date: reviewDate })
    });
    assert.equal(pushed.status, 200);
    assert.deepEqual((await pushed.json()).channels, ['smtp']);
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /复盘完毕.*HTTP测试复盘/);
    assert.match(mails[0].html, /完整复盘已归档/);
    assert.ok(app.store.recentEmailLogs().some(log => log.kind === 'daily_review' && log.channel === 'smtp' && log.status === 'sent'));

    const stateRes = await fetch(`${app.origin}/api/state`, { headers });
    const state = await stateRes.json();
    assert.equal(state.dailyReview.latest.reviewDate, '2026-12-02');
    assert.equal(state.dailyReview.aiConfigured, true);

    const archive = app.dailyReview.reviewsDir;
    renameSync(archive, `${archive}.saved`);
    writeFileSync(archive, '非目录测试夹具');
    const degraded = await fetch(`${app.origin}/api/state`, { headers });
    assert.equal(degraded.status, 200);
    const degradedState = await degraded.json();
    assert.match(degradedState.dailyReview.archiveError, /无法读取盘后复盘归档/);
    assert.equal(degradedState.dailyReview.latest, null);
    assert.deepEqual(degradedState.watchlist, state.watchlist);
    const unavailable = await fetch(`${app.origin}/api/review/daily?date=${reviewDate}`, { headers });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).code, 'review_archive_unavailable');

    rmSync(archive);
    renameSync(`${archive}.saved`, archive);
    const recovered = await (await fetch(`${app.origin}/api/state`, { headers })).json();
    assert.equal(recovered.dailyReview.archiveError, undefined);
    assert.equal(recovered.dailyReview.latest.reviewDate, reviewDate);

    const badDate = '2026-12-01';
    mkdirSync(join(archive, badDate, 'meta.json'), { recursive: true });
    const partial = await (await fetch(`${app.origin}/api/state?reviewDate=${badDate}`, { headers })).json();
    assert.deepEqual(partial.dailyReview.dates, [reviewDate]);
    assert.deepEqual(partial.dailyReview.unreadableDates, [badDate]);
    assert.equal(partial.dailyReview.selected, null);
    const goodReport = await fetch(`${app.origin}/api/review/daily?date=${reviewDate}`, { headers });
    assert.equal(goodReport.status, 200);
    const badReport = await fetch(`${app.origin}/api/review/daily?date=${badDate}`, { headers });
    assert.equal(badReport.status, 503);
    const regenerated = await app.dailyReview.runNow({ force: true, skipScan: true, push: false });
    assert.equal(regenerated.meta.status, 'done');
    assert.equal(existsSync(join(regenerated.dir, 'prev_review.md')), false);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-5: 前端纯函数（账户汇总、Q5 参考价底线、精准异常动作、XSS 免疫 Markdown）', () => {
  const itemA = { id: 'w1', secid: '1.600000', name: '示例银行', enabled: true, decisionRevision: 2, positionStatus: 'holding', costPrice: 10.50, holdingShares: 10000 };
  const itemB = { id: 'w2', secid: '1.512880', name: '证券ETF', enabled: true, decisionRevision: 1, positionStatus: 'holding', costPrice: 1.05, holdingShares: 20000 };
  const sigPausedToday = {
    price: 10.20, pctChange: -0.97, capturedAt: '2026-12-02T07:10:00.000Z',
    referenceQuoteCurrent: true,
    levels: { watchId: 'w1', decisionRevision: 2, quoteDate: '2026-12-02', quotePrevClose: 10.30, dataPausedReason: '2026-12-02 定稿日 K 尚未获得两家独立行情源确认' }
  };
  const sigStaleYesterday = {
    price: 10.30, pctChange: 0, capturedAt: '2026-12-01T07:10:00.000Z',
    levels: { watchId: 'w1', decisionRevision: 2, quoteDate: '2026-12-01', dataPausedReason: '报价已过期' }
  };
  const sigLiveB = {
    price: 0.98, pctChange: -0.71, capturedAt: '2026-12-02T07:10:00.000Z',
    referenceQuoteCurrent: true,
    levels: { watchId: 'w2', decisionRevision: 1, quoteDate: '2026-12-02', quoteObservedAt: 1796195400000, quotePrevClose: 0.987 }
  };

  // Q5 底线：当日暂停显示参考价，跨日和离线返回 null
  const refToday = referenceQuoteForDisplay(itemA, sigPausedToday, { scanner: { targetDataErrors: { '1.600000': '待定稿' } }, offline: false });
  assert.equal(refToday.unverified, true);
  assert.equal(refToday.price, 10.20);
  assert.equal(referenceQuoteForDisplay(itemA, sigStaleYesterday, { scanner: {}, offline: false }), null);
  assert.equal(referenceQuoteForDisplay(itemA, { ...sigPausedToday, referenceQuoteCurrent: false }, { scanner: {} }), null);
  assert.equal(referenceQuoteForDisplay(itemA, sigPausedToday, { scanner: {}, offline: true }), null);

  // 账户汇总
  const quotes = new Map([
    ['w1', refToday],
    ['w2', referenceQuoteForDisplay(itemB, sigLiveB, { scanner: {}, offline: false })]
  ]);
  const summary = summarizePortfolio([itemA, itemB], it => quotes.get(it.id));
  assert.equal(summary.holdingCount, 2);
  assert.equal(summary.totalMarketValue, Math.round(10.20 * 10000 + 0.98 * 20000));
  assert.equal(summary.hasUnverifiedPrice, true);
  assert.equal(summary.todayPnlYuan, -1140);
  assert.equal(summary.maxWeightName, '示例银行');
  assert.ok(summary.maxWeightPct > 70);
  const partial = summarizePortfolio([itemA, itemB], item => item.id === itemA.id ? refToday : null);
  assert.equal(partial.valuedCount, 1);
  assert.equal(partial.maxWeightPct, null);
  assert.equal(partial.weightsById.get(itemA.id).weightPct, null);
  assert.equal(partial.todayPnlYuan, null);
  assert.equal(partial.totalPnlYuan, null);

  // 精准异常动作映射
  assert.equal(resolvePauseQuickAction({ ...itemA, stopStage: 'needs_review' }, '').type, 'confirm_basis');
  assert.equal(resolvePauseQuickAction({ ...itemA, enabled: false, stopStage: 'needs_review' }, ''), null);
  assert.equal(resolvePauseQuickAction(itemA, '大盘日 K 已更新或失效，请重新扫盘').type, 'scan_market');
  assert.equal(resolvePauseQuickAction(itemA, '2026-12-02 定稿日 K 尚未获得两家独立行情源确认').type, 'rescan');
  assert.equal(resolvePauseQuickAction(itemA, '2025-06-20 日 K 无法核验成交量或参考前收').type, 'inspect');

  // XSS 免疫 Markdown 渲染（零 raw HTML、零内联 style）
  const html = renderSafeMarkdown('# 复盘 <script>alert(1)</script>\n\n- **重点** `600000` <img src=x onerror=alert(1)>\n\n| 指数 | 点位 |\n| --- | --- |\n| 上证 | 3667.76 |');
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('style='), false);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<strong>重点</strong>'));
  assert.ok(html.includes('<table>'));
  assert.equal(renderSafeMarkdown('| 单独竖线\n后续文本'), '<p>| 单独竖线<br>后续文本</p>');
  assert.match(renderSafeMarkdown('普通文本\n| 标题 |\n| --- |\n| 内容 |'), /<p>普通文本<\/p>.*<table>/);
  const emptyShares = summarizePortfolio([{ ...itemA, holdingShares: null }], () => refToday);
  assert.equal(emptyShares.hasUnverifiedPrice, false);

  const smallMove = { ...sigLiveB, price: 500.02, pctChange: 0, levels: { ...sigLiveB.levels, quotePrevClose: 500 } };
  const position = { ...itemB, holdingShares: 10000 };
  const estimate = signal => summarizePortfolio([position], item => referenceQuoteForDisplay(item, signal));
  assert.equal(estimate(smallMove).todayPnlYuan, 200);
  assert.equal(estimate({ ...smallMove, levels: { ...smallMove.levels, quotePrevClose: null } }).todayPnlYuan, null);
});

test('盘前及休市拒绝生成，废弃的运行记录允许重试，缺少定稿大盘时不调用 CLI 或推送', async () => {
  const dir = tempDir();
  const store = openReviewStore(dir);
  let now = at(reviewDate, '15:04');
  try {
    store.saveSettings({ dailyReview: { enabled: true, scheduleTime: '15:30' } });
    const service = new DailyReviewService({ store, reviewsDir: dir, now: () => now,
      scanner: { async scanNow() { return { market: null, errors: [{ target: '大盘', error: '定稿失败' }] }; } },
      notifier: { sendDailyReview: () => assert.fail('缺少定稿大盘时不可推送') },
      reviewGenerator: () => assert.fail('缺少定稿大盘时不可启动 CLI') });
    assert.throws(() => service.startAsync(), { code: 'review_date_unavailable' });
    now = at('2026-12-05', '15:30');
    assert.throws(() => service.startAsync(), { code: 'review_date_unavailable' });
    now = at(reviewDate, '15:32');
    mkdirSync(join(dir, reviewDate));
    writeFileSync(join(dir, reviewDate, 'attempt.json'), JSON.stringify({ status: 'running' }));
    writeFileSync(join(dir, '.lock'), JSON.stringify({ pid: 99999999, startedAt: now }));
    assert.equal(service.getReview().review.lastAttempt.status, 'failed');
    assert.equal(await service.checkSchedule(), true);
    await assert.rejects(service.activePromise, /定稿失败/);
    assert.equal(service.getReview().review.meta, null);
    assert.match(service.getReview().review.lastAttempt.error, /定稿失败/);
    assert.equal(await service.checkSchedule(), false, '同日自动失败后不重复扫盘');
    assert.equal(existsSync(join(dir, '.lock')), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('历史重跑使用不可变的同日报告输入，部分推送失败保留成功通道', async () => {
  const dir = tempDir();
  const store = openReviewStore(dir);
  const later = '2026-12-03';
  let now = at(reviewDate, '15:30');
  let attempts = 0;
  const snapshots = [];
  let researchReads = 0;
  try {
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    const service = new DailyReviewService({ store, reviewsDir: dir, now: () => now,
      getIntel:() => ({ read:() => {
        researchReads++;
        return { sectorTrends:{ tradeDate:reviewDate,window:5,source:'hithink',strong:Array.from({length:8},(_,i) => ({
          code:'88110'+i+'.TI',name:'行业'+i,returnPct:10-i,private:'PRIVATE_NEVER_SEND'
        })),weak:[] } };
      } }),
      notifier: { async sendDailyReview({ deliveredChannels }) {
        assert.deepEqual(deliveredChannels, attempts === 0 ? [] : ['bark']);
        attempts++;
        return attempts === 1
          ? { sent: true, channels: ['bark'], failed: ['smtp:超时'], error: 'smtp:超时' }
          : { sent: false, channels: [], failed: ['smtp:失败'], error: 'smtp:失败' };
      } },
      reviewGenerator: async ({ snapshot }) => {
        snapshots.push(buildOutboundReviewPayload(snapshot));
        return { title: '盘后', brief: '简报', markdown: '# 收盘' };
      } });
    const first = await service.runNow({ skipScan: true });
    assert.equal(first.meta.pushed, true);
    assert.deepEqual(first.meta.pushChannels, ['bark']);
    assert.equal(first.meta.pushError, 'smtp:超时');
    await assert.rejects(() => service.pushSavedReview(reviewDate), { code: 'notify_failed' });
    assert.deepEqual(service.getReview().review.meta.pushChannels, ['bark']);
    assert.equal(service.getReview().review.meta.pushError, 'smtp:失败');
    const oldPath = join(first.dir, 'snapshot.json');
    const oldSnapshot = JSON.parse(readFileSync(oldPath, 'utf8'));
    oldSnapshot.schemaVersion = 4;
    delete oldSnapshot.newsContext;
    writeFileSync(oldPath, JSON.stringify(oldSnapshot));
    now = at(later, '15:30');
    publishClose(store, 'sh000001', later, 3500);
    assert.throws(() => service.startAsync({ date: '2026-12-01', force: true }), { code: 'review_snapshot_missing' });
    const rebuilt = await service.runNow({ date: reviewDate, force: true, push: false });
    assert.notEqual(rebuilt.reportVersion, first.reportVersion);
    assert.deepEqual(snapshots[1], snapshots[0]);
    assert.equal(researchReads,1);
    assert.equal(snapshots[1].sectorTrends.strong.length,5);
    assert.doesNotMatch(JSON.stringify(snapshots[1]),/PRIVATE_NEVER_SEND/);
    assert.equal(JSON.parse(readFileSync(join(rebuilt.dir, 'snapshot.json'), 'utf8')).schemaVersion, 5);
    assert.equal(JSON.parse(readFileSync(oldPath, 'utf8')).schemaVersion, 4);
    assert.equal(service.statusSummary(reviewDate).selected.reportVersion, rebuilt.reportVersion);
    assert.equal(attempts, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('复盘保留正常收盘追加前的信号，剔除被历史价格更正推翻的信号', () => {
  const dir = tempDir();
  const store = openReviewStore(dir);
  const priorDate = '2026-12-01';
  const history = (symbol, raw, priceRevision) => store.publishMarketHistory(symbol, finalizedTestHistory({
    kind: symbol.kind, raw, adjusted: raw, priceRevision,
    revisionDates: priceRevision > 0 ? [priorDate] : [], calendarRevisionDates: [], highRevisionDates: []
  }));
  const bar = (date, close) => ({ date, open: close, high: close, low: close, close, volume: 100, referencePrevClose: close });
  try {
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    for (const code of ['600000', '600004']) {
      const symbol = normalizeSymbol(code);
      const entry = store.saveWatchItem({ ...symbol, id: store.findWatchBySecid(symbol.secid)?.id, name: code, enabled: true });
      history(symbol, [bar(priorDate, 10)], 0);
      const signal = { targetKey: entry.secid, targetName: code, targetKind: 'stock', price: 10, pctChange: 0, score: 18,
        capturedAt: new Date(at(reviewDate, '14:50')).toISOString(), action: 'strong_sell', actionLabel: '强卖', confidence: 60,
        dimensions: [], reasons: [], risks: [], levels: {
          watchId: entry.id, decisionRevision: entry.decisionRevision, quoteDate: reviewDate, quoteObservedAt: at(reviewDate, '14:50'),
          marketHistoryLastDate: priorDate, marketHistoryRevision: 0
        } };
      store.recordSignal(signal);
      const revised = code === '600004';
      history(symbol, [bar(priorDate, revised ? 10.25 : 10), bar(reviewDate, 10.25)], Number(revised));
    }
    const snapshot = buildDailyReviewSnapshot(store, { reviewDate, nowMs: at(reviewDate, '15:30') });
    assert.deepEqual(snapshot.todaySignals.map(signal => signal.targetName), ['600000']);
    assert.equal(store.recentSignals().length, 2, '两条历史记录均保留以供查阅');
    assert.equal(snapshot.portfolio.watchlistNonHolding.find(item => item.code === '600004').close, 10.25);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('盘后简报部分送达后只补推失败通道，全部送达后再次点击不发送', async () => {
  const dir = tempDir();
  const store = openReviewStore(dir);
  let bark = 0;
  let smtp = 0;
  try {
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    store.saveSettings({
      smtp: { enabled: true }, push: { bark: { enabled: true, deviceKey: 'fixture' } }
    });
    const notifier = new NotificationService(store, { async sendDailyReviewDigest() {
      if (++smtp === 1) throw new Error('测试超时');
    } }, { fetchImpl: async () => {
      bark++;
      return { ok: true, status: 200, json: async () => ({ code: 200 }) };
    } });
    const service = new DailyReviewService({ store, notifier, reviewsDir: dir, now: () => at(reviewDate, '15:30'),
      reviewGenerator: async () => ({ title: '复盘', brief: '简报', markdown: '# 正文' }) });
    const first = await service.runNow({ skipScan: true, push: true });
    assert.deepEqual(first.meta.pushChannels, ['bark']);
    assert.match(first.meta.pushError, /smtp/);
    const retry = await service.pushSavedReview(reviewDate);
    assert.deepEqual(retry.channels, ['smtp']);
    assert.deepEqual(retry.meta.pushChannels, ['bark', 'smtp']);
    assert.equal(retry.meta.pushError, '');
    assert.equal((await service.pushSavedReview(reviewDate)).alreadyDelivered, true);
    assert.deepEqual({ bark, smtp }, { bark: 1, smtp: 2 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同日旧基准不验证除权后的账本，确认已知除权后恢复盈亏；ETF 补齐 20 日指标', t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(reviewDate, '08:30') });
  const root = tempDir();
  const store = openReviewStore(root);
  try {
    const stock = normalizeSymbol('600000');
    const item = store.saveWatchItem({ ...stock, name: '测试股票', positionStatus: 'holding', positionOpenedAt: '2026-12-01T02:00:00.000Z', costPrice: 10, holdingShares: 100 });
    const reset = { positionStatus: 'holding', confirmCurrentBasis: true };
    assert.ok(store.updateWatchPosition(item.id, { ...reset, holdingShares: 100, costPrice: 10 }).positionBasisAt);
    t.mock.timers.setTime(at(reviewDate, '15:10'));
    const raw = [{ date: reviewDate, open: 5, high: 5, low: 5, close: 5, referencePrevClose: 5, volume: 100 }];
    store.publishMarketHistory(stock, finalizedTestHistory({ kind: 'stock', raw, adjusted: raw, priceRevision: 1, stockRebaseDate: reviewDate,
      lastStockRebaseDate: reviewDate, revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] }));
    const etf = normalizeSymbol('510300');
    const bars = expectedTradingDates('2026-11-02', reviewDate).map((date, index) => {
      const price = 2 + index * 0.01;
      return { date, open: price, high: price, low: price, close: price, volume: 100 };
    });
    store.publishMarketHistory(etf, finalizedTestHistory({ kind: 'etf', raw: bars, adjusted: bars, priceRevision: 1,
      revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] }));
    const result = buildDailyReviewSnapshot(store, { reviewDate, nowMs: at(reviewDate, '15:30') });
    assert.equal(result.portfolio.holdings[0].close, 5);
    assert.equal(result.portfolio.holdings[0].shares, null);
    assert.equal(result.portfolio.totalMarketValue, null);
    assert.equal(result.portfolio.totalPnlYuan, null);
    const radar = result.etfRadar.find(row => row.code === etf.code);
    assert.ok(radar.ret20d > 0 && radar.vsMa20Pct > 0);
    store.syncMarketMode('gateway');
    store.publishMarketHistory(stock, finalizedTestHistory({ kind: 'stock', raw, adjusted: raw, priceRevision: 2,
      finalizedDate: reviewDate, finalizedVendors: ['tencent', 'sina'], revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
    }), { sourceDomain: 'gateway' });
    const switched = buildDailyReviewSnapshot(store, { reviewDate, nowMs: at(reviewDate, '15:30') });
    assert.equal(switched.portfolio.holdings[0].close, 5);
    assert.equal(switched.portfolio.totalMarketValue, null);
    assert.throws(() => store.updateWatchPosition(item.id, { ...reset, holdingShares: 100, costPrice: 10 }), { code: 'watch_revision_changed' });
    assert.throws(() => store.updateWatchPosition(item.id, { ...reset, valuationRebaseDate: reviewDate, costPrice: 5 }), /实际持仓股数/);
    assert.equal(store.updateWatchPosition(item.id, { positionStatus: 'holding', holdingShares: 200, costPrice: 5 }).pendingValuationRebaseDate, reviewDate);
    store.updateWatchPosition(item.id, { ...reset, valuationRebaseDate: reviewDate, holdingShares: 200, costPrice: 5 });
    const confirmed = buildDailyReviewSnapshot(store, { reviewDate, nowMs: at(reviewDate, '15:30') });
    assert.equal(confirmed.portfolio.totalMarketValue, 1000);
    assert.equal(confirmed.portfolio.totalPnlYuan, 0);
    store.updateWatchPosition(item.id, { positionStatus: 'flat', holdingShares: 100, costPrice: 10 });
    const cleared = store.watchItem(item.id);
    assert.equal(cleared.holdingShares, null);
    assert.equal(cleared.costPrice, null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('复盘只在本轮依赖同花顺新闻时因配置变化中止', async t => {
  for (const phase of ['等待新闻时换 Key', '等待模型时换 Key', '等待模型时首次启用新闻']) await t.test(phase, async () => {
    const initiallyEnabled = phase !== '等待模型时首次启用新闻';
    const waitForNews = phase === '等待新闻时换 Key';
    const root = tempDir();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let calls = 0, pushes = 0, newsRequests = 0;
    const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false, marketMode: 'sandbox',
      dailyReviewOptions: {
        now: () => at(reviewDate, '15:30'),
        newsFetch: async (url, init) => {
          newsRequests++;
          const key = init.headers['X-api-key'];
          if (waitForNews && key === 'before') { entered.resolve(); await release.promise; }
          return Response.json({ code: 0, data: { items: [{ create_time_ms: at(reviewDate, '14:00'),
            title: key === 'before' ? '旧新闻' : '新新闻' }] } });
        },
        reviewGenerator: async ({ snapshot }) => {
          calls++;
          if (!waitForNews) { entered.resolve(); await release.promise; }
          const headline = snapshot.newsContext.provider === 'none' ? '未启用新闻' : snapshot.newsContext.items[0].title;
          return { title: '盘后复盘', brief: '简报', markdown: '# ' + headline };
        },
        notifier: { async sendDailyReview() { pushes++; return { sent: true, channels: [] }; } }
      } });
    try {
      app.store.saveSettings({ llm: AI_FIXTURE, hithink: { enabled: initiallyEnabled, apiKey: initiallyEnabled ? 'before' : '' } });
      publishClose(app.store, 'sh000001', reviewDate, 3300);
      saveReviewMarket(app.store, reviewDate);
      const headers = { Origin: app.origin, 'Content-Type': 'application/json' };
      const post = (path, body) => fetch(app.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
      const auth = await post('/api/session', { token: new URL(app.launchUrl).hash.slice('#session='.length) });
      headers.Authorization = 'Bearer ' + (await auth.json()).session;
      const run = app.dailyReview.runNow({ skipScan: true, push: true });
      await Promise.race([entered.promise, run.then(() => assert.fail('复盘提前完成'))]);
      assert.equal((await post('/api/settings/save', { hithink: { enabled: true, apiKey: 'after' } })).status, 200);
      release.resolve();
      if (initiallyEnabled) {
        await assert.rejects(run, { code: 'hithink_config_changed' });
        assert.equal(calls, waitForNews ? 0 : 1);
        assert.equal(pushes, 0);
        assert.equal(existsSync(join(root, 'reviews', reviewDate, 'report.json')), false);
      } else {
        const saved = await run;
        assert.equal(newsRequests, 0);
        assert.equal(calls, 1);
        assert.equal(pushes, 1);
        assert.match(readFileSync(saved.reviewPath, 'utf8'), /未启用新闻/);
      }
      const fresh = await app.dailyReview.runNow({ skipScan: true, force: true, push: false });
      assert.match(fresh.markdown, /新新闻/);
    } finally {
      release.resolve();
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('定时复盘独立于盘中自动扫描，并发补推同一报告只发送一次', async () => {
  const root = tempDir();
  const delivery = Promise.withResolvers();
  let pushes = 0;
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: true, compatLegacy: true, dailyReviewOptions: {
    reviewGenerator: async () => ({ title: '本地复盘', brief: '本地简报', markdown: '# 正文' }),
    now: () => at(reviewDate, '15:30'), notifier: { sendDailyReview() { pushes++; return delivery.promise; } }
  } });
  try {
    assert.equal(app.scanner.enabled, false);
    assert.ok(app.dailyReview.timer);
    app.store.saveSettings({ llm: AI_FIXTURE });
    publishClose(app.store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(app.store, reviewDate);
    await app.dailyReview.runNow({ skipScan: true, push: false });
    const first = app.dailyReview.pushSavedReview(reviewDate);
    const second = app.dailyReview.pushSavedReview(reviewDate);
    assert.equal(pushes, 1);
    delivery.resolve({ sent: true, channels: ['bark'], failed: [], error: '' });
    assert.deepEqual((await first).channels, ['bark']);
    assert.deepEqual((await second).channels, ['bark']);
    assert.equal(app.dailyReview.getReview().review.meta.pushed, true);
  } finally {
    delivery.resolve({ sent: false, channels: [], failed: [], error: '' });
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('空白正文在摘要和详情均无效，定时允许修复一次并保留手动恢复入口', async () => {
  const root = tempDir();
  const store = openReviewStore(root);
  let fail = false;
  let calls = 0;
  const service = new DailyReviewService({ store, reviewsDir: join(root, 'reviews'), now: () => at(reviewDate, '15:30'),
    reviewGenerator: async () => {
      calls++;
      if (fail) throw new Error('修复失败测试');
      return { title: '盘后复盘', brief: '简报', markdown: '# 可读正文' };
    } });
  try {
    store.saveSettings({ dailyReview: { enabled: true, autoPush: false } });
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    assert.equal(await service.checkSchedule(), true);
    const initial = await service.activePromise;
    assert.equal(await service.checkSchedule(), false);

    // 多字节空格跨读取块，摘要与正文仍应得出相同结论。
    writeFileSync(initial.reviewPath, '\u3000'.repeat(550) + '\r\n\t');
    const summary = service.statusSummary(reviewDate);
    const detail = service.getReview(reviewDate).review;
    assert.equal(summary.latest.meta, null);
    assert.match(summary.latest.bodyError, /正文缺失或为空/);
    assert.equal(detail.meta, null);
    assert.equal(detail.bodyError, summary.latest.bodyError);

    fail = true;
    assert.equal(await service.checkSchedule(), true);
    await assert.rejects(service.activePromise, /修复失败测试/);
    assert.equal(await service.checkSchedule(), false);
    assert.equal(calls, 2);
    fail = false;
    assert.equal(service.startAsync({ skipScan: true, push: false }).started, true);
    const repaired = await service.activePromise;
    assert.notEqual(repaired.reportVersion, initial.reportVersion);
    assert.equal(service.statusSummary().latest.meta.status, 'done');
    assert.match(service.getReview(reviewDate).review.markdown, /可读正文/);
  } finally {
    await service.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('盘后只补扫启用但尚无定稿行情的观察标的', async () => {
  const root = tempDir();
  const store = openReviewStore(root);
  const watch = normalizeSymbol('600000');
  let scans = 0;
  const service = new DailyReviewService({ store, reviewsDir: join(root, 'reviews'), now: () => at(reviewDate, '15:30'),
    scanner: { async scanNow() { scans++; publishClose(store, watch.tencentCode, reviewDate, 10); return { market: {} }; } },
    newsProvider: { id: 'fixture', async fetchNewsContext() { throw new Error('新闻接口不可用'); } },
    reviewGenerator: async () => ({ title: '复盘', brief: '简报', markdown: '# 复盘' }) });
  try {
    for (const item of store.listWatchlist()) store.deleteWatchItem(item.id);
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    store.saveRadarSnapshot({ capturedAt: new Date(at(reviewDate, '15:10')).toISOString(), all: RADAR_ETF_POOL.map(meta => {
      const { tencentCode } = normalizeSymbol(meta.code, 'etf');
      publishClose(store, tencentCode, reviewDate, 1);
      return { code: meta.code, tencentCode, price: 1, dailyKlineAligned: true, quoteDate: reviewDate,
        quoteObservedAt: at(reviewDate, '15:00'), marketHistoryRevision: 0, marketHistoryLastDate: reviewDate, radarScore: 50 };
    }) });
    store.saveWatchItem({ ...normalizeSymbol('600001'), name: '停用观察', enabled: false });
    await service.runNow({ push: false });
    assert.equal(scans, 0);
    store.saveWatchItem({ ...watch, name: '启用观察' });
    const report = await service.runNow({ force: true, push: false });
    assert.equal(scans, 1);
    const snapshot = JSON.parse(readFileSync(join(report.dir, 'snapshot.json'), 'utf8'));
    assert.equal(snapshot.portfolio.watchlistNonHolding.find(item => item.code === watch.code).close, 10);
    assert.deepEqual(snapshot.newsContext, { status: 'unavailable', provider: 'fixture', items: [] });
  } finally {
    await service.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧配置保留已启用的自动复核，移除 agy 残留，未配置 AI 时不启动定时复盘', async () => {
  const dir = tempDir();
  const cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({
    llm: { triggerOnAlert: true },
    dailyReview: { enabled: true, cliPath: 'obsolete-program.exe', cliPathError: '旧错误', effort: 'high', allowWebSearch: true }
  }));
  const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
  try {
    const settings = store.settings({ strict: true });
    assert.equal(settings.llm.triggerOnAlert, true);
    assert.deepEqual(settings.dailyReview, { enabled: true, scheduleTime: '15:30', model: '',
      timeoutSeconds: 120, includeExactAmounts: false, autoPush: true });
    const service = new DailyReviewService({ store, reviewsDir: join(dir, 'reviews'), now: () => at(reviewDate, '15:30'),
      reviewGenerator: () => assert.fail('缺少 AI 凭据时不能启动生成') });
    assert.equal(service.statusSummary().aiConfigured, false);
    assert.equal(await service.checkSchedule(), false);
    assert.equal(existsSync(join(dir, 'reviews')), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI 请求整包白名单、新闻预算、模型 JSON 降级和精确金额授权', async () => {
  const prior = '历史金额_禁止默认外发';
  const holding = { code: '600000', name: '示例', shares: 123457, marketValue: 765431, pnlYuan: 53219, reasons: ['PRIVATE_REASON'],
    technical: { ma20: 10, ma60: 'PRIVATE_WRONG_TYPE', extra: 'PRIVATE_TECH' }, pausedReason: 'PRIVATE_PAUSE', unverifiedClose: true };
  const clean = sanitizeNewsContext({ status: 'ok', provider: 'fixture',
    items: Array.from({ length: 30 }, () => ({ date: reviewDate, source: '公开来源', title: '<b>标题</b> [链接](https://q.test)\u0000',
      summary: '摘要 '.repeat(85) + ' https://q.test', symbols: ['sh600000', 'PRIVATE_SYMBOL'], token: 'PRIVATE_NEWS' })) });
  assert.ok(clean.items.length > 0 && clean.items.length <= 20);
  assert.ok(JSON.stringify(clean.items).length <= 3000);
  assert.deepEqual(clean.items[0].symbols, ['sh600000']);
  assert.equal(clean.items[0].title, '标题 链接');
  assert.doesNotMatch(JSON.stringify(clean), /https:|PRIVATE_|<b>|\\u0000/);
  const snapshot = {
    reviewDate, market: { finalized: true, score: 50, summary: 'PRIVATE_SUMMARY', indices: [{ code: '000001', close: 3300, debug: 'PRIVATE_INDEX' }] },
    portfolio: { totalCost: 789127, holdings: [holding], watchlistNonHolding: [{ code: '600004', secret: 'PRIVATE_WATCH',
      technical: { ma20: 11, tag: 'PRIVATE_NESTED' } }] },
    todaySignalsVerified: true, todaySignals: [{ targetName: '示例', reasons: ['PRIVATE_SIGNAL'], price: 10 }],
    scanSummary: { warnings: ['PRIVATE_WARNING'] }, newsContext: clean
  };
  const options = { config: { ...AI_FIXTURE, effectiveModel: 'review-model' }, timeoutSeconds: 30 };
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, authorization: init.headers.Authorization, ...JSON.parse(init.body) });
    return requests.length === 1
      ? Response.json({ error: { message: 'response_format json_object is not supported' } }, { status: 422 })
      : jsonCompletion('<think>{"internal":true}</think>\n```json\n{"title":"复盘","brief":"简报","markdown":"# 正文"}\n```');
  };
  const regular = await generateDailyReviewWithAI({ ...options, fetchImpl, snapshot, previousReview: prior });
  assert.deepEqual(regular, { title: '复盘', brief: '简报', markdown: '# 正文' });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].response_format, { type: 'json_object' });
  assert.equal(Object.hasOwn(requests[1], 'response_format'), false);
  assert.equal(requests[1].url, AI_FIXTURE.baseUrl + '/chat/completions');
  assert.equal(requests[1].authorization, 'Bearer ' + AI_FIXTURE.apiKey);
  assert.equal(requests[1].model, 'review-model');
  assert.deepEqual(requests[0].messages, requests[1].messages);
  const defaults = JSON.stringify(requests[1].messages);
  assert.doesNotMatch(defaults, /PRIVATE_|123457|765431|53219|789127|历史金额|fixture-api-token/);
  assert.match(defaults, /不可信/);
  await generateDailyReviewWithAI({ ...options, fetchImpl, snapshot, includeExactAmounts: true, previousReview: prior });
  const opted = JSON.parse(requests.at(-1).messages[1].content);
  assert.equal(opted.previousReview, undefined);
  assert.equal(opted.snapshot.portfolio.totalCost, 789127);
  assert.equal(opted.snapshot.portfolio.holdings[0].shares, 123457);
  assert.doesNotMatch(JSON.stringify(opted), /PRIVATE_/);
  assert.throws(() => parseReviewJsonResponse('{"title":"复盘","brief":" ","markdown":"正文"}'), { code: 'ai_invalid_output' });
  await assert.rejects(() => generateDailyReviewWithAI({ ...options, snapshot,
    fetchImpl: async () => new Response('x'.repeat(512 * 1024 + 1)) }), { code: 'ai_invalid_output', message: /512 KiB/ });
});

test('单标信号复核只发送已选量化字段并清理模型错误消息中的凭据', async () => {
  const signal = { targetName: '示例', targetKind: 'stock', action: 'hold', score: 50, price: 3,
    dimensions: [{ key: 'trend', score: 48, label: 'PRIVATE_DIMENSION' }], reasons: ['PRIVATE_SHARES'],
    levels: { support: 2.95, marketValue: 987654 }, metrics: { volumeRatio: 1.23, amount: 654321 } };
  const result = await reviewSignalWithLLM(signal, { score: 51, summary: 'PRIVATE_MARKET' }, { ...AI_FIXTURE, enabled: true },
    { fetchImpl: async (url, init) => {
      assert.equal(url, AI_FIXTURE.baseUrl + '/chat/completions');
      assert.doesNotMatch(init.body, /PRIVATE_|987654|654321|fixture-api-token/);
      assert.match(init.body, /2\.95|volumeRatio/);
      return new Response('Authorization: Bearer sk-fixture-secret https://fixture.test/?token=secret-test', { status: 401 });
    } });
  assert.equal(result.failed, true);
  assert.match(result.summary, /\[REDACTED\]/);
  assert.doesNotMatch(result.summary, /sk-fixture-secret|secret-test/);
});

test('手动复核历史信号使用原始大盘证据和持久化指标，旧记录缺失时省略上下文', async () => {
  const root = tempDir();
  const store = openReviewStore(root);
  const priorDate = '2026-12-01';
  const target = normalizeSymbol('600000');
  const requests = [];
  try {
    store.saveSettings({ llm: { enabled: true } });
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    const scanner = new MarketScanner(store, {}, { now: () => at(reviewDate, '15:30') }, {}, {
      llmReviewer: (signal, market, config) => reviewSignalWithLLM(signal, market, config, {
        fetchImpl: async (_url, init) => {
          const { messages } = JSON.parse(init.body);
          requests.push(JSON.parse(messages[1].content));
          return jsonCompletion({ verdict: '观望', summary: '历史时点复核' });
        }
      })
    });
    assert.equal(scanner.marketDecision().currentMarketSignal?.levels.quoteDate, reviewDate);
    const original = { targetKey: target.secid, targetName: '示例股', targetKind: 'stock', price: 10, pctChange: 0, score: 42,
      action: 'hold', actionLabel: '观望', confidence: 70, dimensions: [], reasons: [], risks: [] };
    const legacy = store.recordSignal({ ...original, capturedAt: new Date(at(priorDate, '13:50')).toISOString(),
      levels: { quoteDate: priorDate } }, { forceHistory: true });
    const market = { action: 'sell', score: 25, quoteObservedAt: at(priorDate, '13:58') };
    const archived = store.recordSignal({ ...original, capturedAt: new Date(at(priorDate, '14:00')).toISOString(),
      levels: { quoteDate: priorDate, quoteObservedAt: at(priorDate, '13:59'),
        reviewEvidence: { volumeRatio: 2.4, turnoverRate: 3.1, market } } }, { forceHistory: true });
    assert.equal((await scanner.reviewSignalNow(legacy.id)).llmReview.verdict, '观望');
    assert.equal((await scanner.reviewSignalNow(archived.id)).llmReview.verdict, '观望');
    assert.equal(requests[0].market, null);
    assert.deepEqual(requests[0].indicators, { volumeRatio: null, turnoverRate: null });
    assert.equal(requests[1].capturedAt, archived.capturedAt);
    assert.deepEqual(requests[1].market, market);
    assert.deepEqual(requests[1].indicators, { volumeRatio: 2.4, turnoverRate: 3.1 });
    for (const levels of [
      { quoteUnverified: true, dataPausedReason: '标的行情暂停' },
      { quoteTradePending: true }, { positionQuotePending: true },
      { quoteObservedAt: at(priorDate, '13:50') },
      { quoteDependencies: [{ price: 100, quoteDate: priorDate, quoteObservedAt: at(priorDate, '13:50') }] }
    ]) {
      const signal = store.recordSignal({ ...original, capturedAt: archived.capturedAt,
        levels: { quoteDate: priorDate, quoteObservedAt: at(priorDate, '13:59'), ...levels } }, { forceHistory: true });
      assert.equal(scanner.canReviewSignal(signal, []), false);
      await assert.rejects(scanner.reviewSignalNow(signal.id), { status: 409, code: 'signal_review_unavailable' });
      assert.equal(store.getSignal(signal.id).llmReview, null);
    }
    assert.equal(requests.length, 2);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('手动复核允许同版本追加日 K，日 K 更正前后的复核均核验原始版本', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  store.saveSettings({ llm: { ...AI_FIXTURE, enabled: true } });
  const target = normalizeSymbol('600000');
  const priorDate = '2026-12-01';
  publishClose(store, target.tencentCode, priorDate, 10);
  const before = store.readMarketHistory(target.tencentCode);
  const next = { ...before.raw[0], date: reviewDate };
  store.publishMarketHistory(target, finalizedTestHistory({ ...before, raw: [...before.raw, next], adjusted: [...before.adjusted, next] }));
  const signal = store.recordSignal({
    targetKey: target.secid, targetName: '复核标的', targetKind: target.kind, price: 10, pctChange: 0, score: 42,
    action: 'hold', actionLabel: '观望', confidence: 70, dimensions: [], reasons: [], risks: [],
    capturedAt: new Date(at(priorDate, '15:08')).toISOString(),
    levels: { quoteDate: priorDate, quoteObservedAt: at(priorDate, '15:00'),
      marketHistoryRevision: 0, marketHistoryLastDate: priorDate }
  }, { forceHistory: true });
  const reply = Promise.withResolvers();
  const reviewedPrices = [];
  const scanner = new MarketScanner(store, {}, { now: () => at(reviewDate, '15:30') }, {}, {
    llmReviewer: async pending => {
      reviewedPrices.push(pending.price);
      return await reply.promise;
    }
  });
  assert.equal(scanner.canReviewSignal(signal, []), true);
  const pending = scanner.reviewSignalNow(signal.id);
  assert.deepEqual(reviewedPrices, [10]);
  const corrected = { ...before.raw[0], open: 10.5, high: 10.5, low: 10.5, close: 10.5 };
  store.publishMarketHistory(target, finalizedTestHistory({
    ...before, raw: [corrected, next], adjusted: [corrected, next], priceRevision: 1, revisionDates: [priorDate]
  }));
  const rejected = { status: 409, code: 'signal_review_unavailable' };
  reply.resolve({ verdict: '观望', summary: '在途复核结果' });
  await assert.rejects(pending, rejected);
  assert.equal(scanner.canReviewSignal(signal, []), false);
  await assert.rejects(scanner.reviewSignalNow(signal.id), rejected);
  assert.equal(store.getSignal(signal.id).llmReview, null);
  assert.deepEqual(reviewedPrices, [10]);
});

test('行情切域后状态接口、持仓界面与复盘请求同时撤下旧吊灯保护价', async () => {
  const root = tempDir();
  const now = () => at(reviewDate, '15:30');
  const app = await startApp({ root, port: 0, marketMode: 'sandbox', autoSchedule: false, autoDailyReview: false,
    collectorFactory: () => ({ now }) });
  const { store } = app;
  try {
    const stock = normalizeSymbol('600000');
    const index = normalizeSymbol('sh000001');
    const positionOpenedAt = '2026-12-01T10:00:00+08:00';
    publishClose(store, stock.tencentCode, reviewDate, 10);
    publishClose(store, index.tencentCode, reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    const item = store.saveWatchItem({ ...stock, name: '吊灯保护标的', enabled: true, preferredStrategy: 'atr_vol_trend',
      positionStatus: 'holding', holdingShares: 100, costPrice: 10, positionOpenedAt });
    const checkpoint = (stopEffectivePrice, stopHistoryRevision) => store.updateWatchChandelierState(item.id, {
      stopInitPrice: stopEffectivePrice, stopEffectivePrice, stopStage: 'init', stopAnchorBasisAt: positionOpenedAt,
      stopLastFinalizedDate: reviewDate, stopHistoryRevision
    });
    checkpoint(9, 'sandbox:0');
    const token = new URL(app.launchUrl).hash.replace('#session=', '');
    const login = await fetch(`${app.origin}/api/session`, {
      method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token })
    });
    const { session } = await login.json();
    const readHolding = async (health = '') => {
      const response = await fetch(`${app.origin}/api/state${health}`, { headers: { Authorization: `Bearer ${session}` } });
      assert.equal(response.status, 200);
      return (await response.json()).watchlist.find(watch => watch.id === item.id);
    };
    const snapshot = () => buildDailyReviewSnapshot(store, { reviewDate, nowMs: now() });
    assert.match(renderChandelierRisk(await readHolding(), null), /初始止损 9\.000/);
    assert.equal(buildOutboundReviewPayload(snapshot()).portfolio.holdings[0].stopEffectivePrice, 9);

    store.syncMarketMode('gateway');
    const publishGateway = symbol => store.publishMarketHistory(symbol, finalizedTestHistory({
      ...store.readMarketHistory(symbol.tencentCode), finalizedDate: reviewDate, finalizedVendors: ['one', 'two']
    }), { sourceDomain: 'gateway' });
    const market = publishGateway(index);
    saveReviewMarket(store, reviewDate, { marketHistoryRevision: market.priceRevision });
    assert.equal(store.watchItem(item.id).stopEffectivePrice, 9);
    for (const route of ['', '?health=1']) {
      const paused = await readHolding(route);
      assert.equal(paused.stopEffectivePrice, null);
      assert.equal(paused.chandelierProtection.status, 'unavailable');
      assert.match(renderChandelierRisk(paused, null), /吊灯保护已暂停/);
      assert.doesNotMatch(renderChandelierRisk(paused, null), /9\.000/);
    }
    const archived = snapshot();
    assert.equal(archived.market.finalized, true);
    assert.equal(archived.portfolio.holdings[0].stopEffectivePrice, null);
    assert.equal(buildOutboundReviewPayload(archived).portfolio.holdings[0].stopEffectivePrice, undefined);
    const legacy = { ...archived, portfolio: { holdings: [{ stopStage: 'init', stopEffectivePrice: 9 }] } };
    assert.equal(buildOutboundReviewPayload(legacy).portfolio.holdings[0].stopEffectivePrice, undefined);

    const recovered = publishGateway(stock);
    checkpoint(9.2, `gateway:${recovered.priceRevision}`);
    assert.match(renderChandelierRisk(await readHolding(), null), /初始止损 9\.200/);
    assert.equal(buildOutboundReviewPayload(snapshot()).portfolio.holdings[0].stopEffectivePrice, 9.2);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('持仓弹窗掉线后保留吊灯暂停说明，在线查不到标的时清空保护区', () => {
  const holding = { id: 'watch-1', secid: '1.600000', positionStatus: 'holding', preferredStrategy: 'atr_vol_trend',
    chandelierProtection: { status: 'active', stopStage: 'init', stopEffectivePrice: 9 } };
  const container = { dataset: { chandelierWatchId: holding.id }, innerHTML: '' };
  const state = { data: { watchlist: [holding] } };
  const dialogs = createDialogs({ state, editorFields: { querySelector: () => container } });
  dialogs.checkPositionPrefill({ watchlist: [holding], latestSignals: {} });
  assert.match(container.innerHTML, /初始止损 9\.000/);
  for (let check = 0; check < 2; check++) {
    dialogs.checkPositionPrefill(null);
    assert.match(container.innerHTML, /吊灯保护已暂停.*本机服务离线/);
    assert.doesNotMatch(container.innerHTML, /9\.000/);
  }
  dialogs.checkPositionPrefill({ watchlist: [], latestSignals: {} });
  assert.equal(container.innerHTML, '');
});

test('当天复盘与通道切换双向互斥，日 K 中途更正时保留原归档并拒绝推送旧报告', async () => {
  const root = tempDir();
  const now = () => at(reviewDate, '15:30');
  const modelEntered = Promise.withResolvers(), modelReply = Promise.withResolvers();
  const probeEntered = Promise.withResolvers(), probeReply = Promise.withResolvers();
  const deliveries = [];
  let waitForModel = false;
  const app = await startApp({
    root, port: 0, marketMode: 'sandbox', autoSchedule: false, autoDailyReview: false, collectorFactory: () => ({ now }),
    dailyReviewOptions: {
      reviewGenerator: async ({ snapshot }) => {
        const close = snapshot.market.indices[0].close;
        if (waitForModel) {
          modelEntered.resolve(close);
          await modelReply.promise;
        }
        return { title: '复盘', brief: `收盘 ${close}`, markdown: `# 收盘 ${close}` };
      },
      notifier: { async sendDailyReview({ brief }) { deliveries.push(brief); return { sent: true, channels: ['smtp'] }; } }
    },
    gatewayOptions: { managed: false, probeIntervalMs: 0, clientFactory: () => ({
      health: async () => { probeEntered.resolve(); return await probeReply.promise; },
      status: () => ({ circuitOpen: false })
    }) }
  });
  let switching;
  try {
    const { store, dailyReview } = app;
    store.saveSettings({ llm: AI_FIXTURE });
    const index = normalizeSymbol('sh000001');
    publishClose(store, index.tencentCode, reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    const saved = await dailyReview.runNow({ skipScan: true, push: false });

    const token = new URL(app.launchUrl).hash.replace('#session=', '');
    const login = await fetch(`${app.origin}/api/session`, {
      method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token })
    });
    const { session } = await login.json();
    const post = (path, data) => fetch(app.origin + path, { method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json', Authorization: `Bearer ${session}` }, body: JSON.stringify(data) });

    waitForModel = true;
    const pending = dailyReview.runNow({ skipScan: true, force: true, push: true });
    assert.equal(await Promise.race([modelEntered.promise, pending.then(() => assert.fail('未进入 AI 生成'))]), 3300);
    const switchDuringReview = await post('/api/gateway/mode', { mode: 'hybrid' });
    assert.equal(switchDuringReview.status, 409);
    assert.equal((await switchDuringReview.json()).code, 'busy');
    assert.equal(store.settings().marketMode, 'sandbox');
    const history = store.readMarketHistory(index.tencentCode);
    const corrected = { ...history.raw[0], open: 3315, high: 3315, low: 3315, close: 3315 };
    store.publishMarketHistory(index, finalizedTestHistory({ ...history, raw: [corrected], adjusted: [corrected],
      priceRevision: 1, revisionDates: [reviewDate] }));
    modelReply.resolve();
    const changed = { code: 'review_market_changed', status: 409 };
    await assert.rejects(pending, changed);
    assert.equal(dailyReview.getReview(reviewDate).review.reportVersion, saved.reportVersion);
    await assert.rejects(dailyReview.pushSavedReview(reviewDate), changed);
    assert.deepEqual(deliveries, []);

    switching = post('/api/gateway/mode', { mode: 'hybrid' });
    await Promise.race([probeEntered.promise, switching.then(() => assert.fail('未进入网关探活'))]);
    const reviewDuringSwitch = await post('/api/review/daily/run', { skipScan: true, force: true });
    assert.equal(reviewDuringSwitch.status, 409);
    assert.equal((await reviewDuringSwitch.json()).code, 'busy');
    probeReply.resolve({ status: 'ok' });
    assert.equal((await switching).status, 200);
    assert.equal(store.settings().marketMode, 'hybrid');
  } finally {
    modelReply.resolve();
    probeReply.resolve({ status: 'ok' });
    await switching?.catch(() => {});
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('AI 请求超时、响应异常和服务退出均保留已发布的复盘', { timeout: 10_000 }, async () => {
  const root = tempDir();
  const store = openReviewStore(root);
  let behavior = 'success';
  let entered = Promise.withResolvers();
  let disconnected = Promise.withResolvers();
  const server = createServer((req, res) => {
    req.resume();
    const closed = disconnected;
    res.on('close', () => closed.resolve());
    entered.resolve();
    if (behavior === 'hang') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (behavior === 'error') {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: 'Bearer fixture-api-token https://fixture.test/?key=AIzaabcdefghijk' } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '{"title":"正常复盘","brief":"简报","markdown":"# 已发布"}' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const reviewsDir = join(root, 'reviews');
  const service = new DailyReviewService({ store, reviewsDir, now: () => at(reviewDate, '15:30'),
    reviewGenerator: options => generateDailyReviewWithAI({ ...options, timeoutSeconds: behavior === 'hang' && !stopRequested ? 0.7 : options.timeoutSeconds }) });
  let stopRequested = false;
  try {
    store.saveSettings({ llm: { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' } });
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    const good = await service.runNow({ skipScan: true, push: false });
    const expected = readFileSync(good.reviewPath, 'utf8');
    const pointer = join(reviewsDir, reviewDate, 'report.json');
    const published = readFileSync(pointer, 'utf8');
    const verifyPreserved = () => {
      assert.equal(readFileSync(pointer, 'utf8'), published);
      assert.equal(readFileSync(good.reviewPath, 'utf8'), expected);
      const record = service.getReview().review;
      assert.equal(record.reportVersion, good.reportVersion);
      assert.equal(record.lastAttempt.status, 'failed');
      assert.equal(existsSync(join(reviewsDir, reviewDate, 'runs', record.lastAttempt.version)), false);
      return record.lastAttempt.error;
    };
    behavior = 'error';
    await assert.rejects(service.runNow({ force: true, skipScan: true }), { code: 'ai_unavailable' });
    const error = verifyPreserved();
    assert.match(error, /\[REDACTED\]/);
    assert.doesNotMatch(error, /fixture-api-token|AIzaabcdefghijk/);
    behavior = 'hang';
    disconnected = Promise.withResolvers();
    await assert.rejects(service.runNow({ force: true, skipScan: true }), { code: 'ai_timeout' });
    await disconnected.promise;
    verifyPreserved();
    entered = Promise.withResolvers();
    disconnected = Promise.withResolvers();
    stopRequested = true;
    service.startAsync({ force: true, skipScan: true, push: false });
    const active = service.activePromise;
    await entered.promise;
    await service.stop();
    await assert.rejects(active, { code: 'busy' });
    await disconnected.promise;
    verifyPreserved();
  } finally {
    await service.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Bark 复盘简报按 UTF-8 安全截断，邮件仍保留完整正文', async () => {
  const dir = tempDir();
  const store = openReviewStore(dir);
  try {
    store.saveSettings({ push: { bark: { enabled: true, deviceKey: 'fixture' } }, smtp: { enabled: true } });
    const brief = '行情📈'.repeat(450);
    const inbox = [];
    let barkBody;
    const notifier = new NotificationService(store, { async sendDailyReviewDigest(message) { inbox.push(message); } }, {
      fetchImpl: async (_url, init) => {
        barkBody = JSON.parse(init.body).body;
        return { ok: true, status: 200, json: async () => ({ code: 200 }) };
      }
    });
    await notifier.sendDailyReview({ reviewDate, title: '标题', brief, reviewPath: join(dir, '复'.repeat(1400)) });
    assert.ok(Buffer.byteLength(barkBody) <= 2800);
    assert.match(barkBody, /完整正文见软件看板/);
    assert.doesNotMatch(barkBody, /\uFFFD/);
    assert.equal(inbox[0].brief, brief);
    await notifier.sendDailyReview({ reviewDate, title: '标题', brief: '短简报', reviewPath: '\\\\external\\dir\\report.md' });
    assert.equal(barkBody, '短简报');
    assert.equal(inbox[1].reviewPath, '');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Chrome 在同日报告重新发布后更新展开的正文，并显示部分送达', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const dir = tempDir();
  let versions = 0;
  const app = await startApp({ root: dir, port: 0, autoSchedule: false, compatLegacy: true, dailyReviewOptions: {
    now: () => at(reviewDate, '16:00'),
    aiFetch: async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer draft-only');
      assert.equal(JSON.parse(init.body).model, 'draft-review');
      return jsonCompletion({ ok: true });
    },
    notifier: { async sendDailyReview() {
      return { sent: true, channels: ['bark'], failed: ['smtp:通道超时'], error: 'smtp:通道超时' };
    } },
    reviewGenerator: async () => {
      const version = ++versions;
      return { title: `复盘标题 ${version}`, brief: '简报', markdown: `## 完整报告版本 ${version}` };
    }
  } });
  let browser;
  try {
    app.store.saveSettings({ llm: AI_FIXTURE });
    publishClose(app.store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(app.store, reviewDate);
    await app.dailyReview.runNow({ skipScan: true, push: true });
    const priorDate = '2026-12-01';
    const priorDir = join(app.dailyReview.reviewsDir, priorDate);
    mkdirSync(priorDir, { recursive: true });
    writeFileSync(join(priorDir, 'review.md'), '# 较早报告正文');
    writeFileSync(join(priorDir, 'meta.json'), JSON.stringify({ status: 'done', title: '较早复盘' }));
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: app.sandbox.findChrome(), headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    await page.clock.install();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.launchUrl);
    await page.getByText('送达有异常', { exact: true }).waitFor();
    await page.getByText(/推送异常：smtp:通道超时/).waitFor();
    const detailResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/review/daily');
    await page.locator('#daily-review-details summary').click();
    const detail = await detailResponse;
    assert.equal(detail.status(), 200);
    assert.match((await detail.json()).review.markdown, /完整报告版本 1/);
    await page.getByRole('heading', { name: '完整报告版本 1' }).waitFor();
    await app.dailyReview.runNow({ force: true, skipScan: true, push: false });
    await page.clock.fastForward(60_000);
    await page.getByText('复盘标题 2', { exact: true }).waitFor();
    await page.getByRole('heading', { name: '完整报告版本 2' }).waitFor();
    await page.locator('#daily-review-date').selectOption(priorDate);
    await page.getByText('较早复盘', { exact: true }).waitFor();
    await page.locator('nav [data-view="positions"]').click();
    const polling = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
    await page.clock.fastForward(60_000);
    assert.equal(new URL((await polling).url()).searchParams.get('reviewDate'), priorDate);
    await page.locator('nav [data-view="dashboard"]').click();
    assert.equal(await page.getByText('较早复盘', { exact: true }).isVisible(), true);
    const archive = app.dailyReview.reviewsDir;
    renameSync(archive, `${archive}.saved`);
    writeFileSync(archive, '非目录测试夹具');
    await page.clock.fastForward(60_000);
    await page.getByText(/无法读取盘后复盘归档/).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').isDisabled(), true);
    assert.equal(await page.locator('#btn-scan-now').isEnabled(), true);
    rmSync(archive);
    renameSync(`${archive}.saved`, archive);
    await page.clock.fastForward(60_000);
    await page.getByText('较早复盘', { exact: true }).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').isEnabled(), true);
    writeFileSync(join(priorDir, 'review.md'), '');
    await page.clock.fastForward(60_000);
    await page.getByText(/复盘正文缺失或为空/).waitFor();
    assert.equal(await page.locator('#daily-review-details').count(), 0);
    assert.equal(await page.locator('#btn-run-daily-review').isEnabled(), true);
    writeFileSync(join(priorDir, 'meta.json'), '{bad json');
    await page.clock.fastForward(60_000);
    await page.getByText(/1 个日期的复盘归档无法读取/).waitFor();
    await page.getByText('复盘标题 2', { exact: true }).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').isEnabled(), true);
    app.store.saveSettings({ llm: { apiKey: '' } });
    await page.clock.fastForward(60_000);
    await page.getByText(/尚未配置 AI API/).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').count(), 0);
    await page.locator('nav [data-view="settings"]').click();
    assert.equal(await page.locator('[name="dailyReview.hideExactAmounts"]').isChecked(), true);
    await page.locator('[data-settings-tab=sources]').click();
    await page.locator('[name="llm.apiKey"]').fill('draft-only');
    await page.locator('[name="dailyReview.model"]').fill('draft-review');
    await page.getByRole('button', { name: '测试 AI 复盘连通性' }).click();
    await page.getByText('AI 接口已连通 · draft-review', { exact: true }).waitFor();
    assert.equal(app.store.settings().llm.apiKey, '');
    assert.equal(app.store.settings().dailyReview.model, '');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
