import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  buildDailyReviewSnapshot,
  DailyReviewService,
  extractAgyStructuredOutput,
  listReviewDates,
  probeAgyCli,
  readReviewRecord,
  runAgyCli,
  shouldTriggerScheduledReview
} from '../src/dailyReview.js';
import { MailService } from '../src/mailer.js';
import { startApp } from '../src/main.js';
import { NotificationService } from '../src/notifier.js';
import { normalizeSymbol } from '../src/input.js';
import { RADAR_ETF_POOL } from '../src/sectorRadar.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { FinancialStore } from '../src/store.js';
import { expectedTradingDates } from '../src/tradingClock.js';
import {
  referenceQuoteForDisplay,
  renderSafeMarkdown,
  resolvePauseQuickAction,
  summarizePortfolio
} from '../public/views/shared.js';

function tempDir(prefix = 'finsoft-p3-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

const reviewDate = '2026-12-02';
const at = (date, time) => Date.parse(`${date}T${time}:00+08:00`);

function publishClose(store, code, date, close, prevClose = close) {
  const symbol = normalizeSymbol(code);
  const bar = { date, open: close, high: close, low: close, close, volume: 100, referencePrevClose: prevClose };
  store.publishMarketHistory(symbol, { kind: symbol.kind, raw: [bar], adjusted: [bar], priceRevision: 0,
    revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
}

function saveReviewMarket(store, date, { observedTime = '15:00', capturedTime = '15:10' } = {}) {
  const index = { code: '000001', name: '上证指数', price: 3300, pctChange: 0, quoteDate: date, quoteObservedAt: at(date, observedTime) };
  const capturedAt = new Date(at(date, capturedTime)).toISOString();
  const signal = { targetKey: 'MARKET', price: index.price, actionLabel: '观望', action: 'hold', confidence: 60,
    reasons: [], dimensions: [], risks: [], levels: {
    quoteDate: date, quoteObservedAt: index.quoteObservedAt, marketHistoryRevision: 0, marketHistoryLastDate: date,
    decisionSettingsKey: decisionSettingsKey(store.settings())
  } };
  store.saveMarketSnapshot({ capturedAt, sessionPhase: 'closed', score: 50, action: 'hold', summary: '已定稿',
    payload: { marketDate: date, indices: [index], signal } });
  return signal;
}

test('P3-1: shouldTriggerScheduledReview 仅在交易日 15:30~15:45 触发，错过不补跑且休市/已完成跳过', () => {
  const cfg = { enabled: true, scheduleTime: '15:30' };
  const at = iso => Date.parse(iso);
  // 2026-12-02 是周三（交易日）
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:29:00+08:00'), cfg, [], null), false);
  assert.equal(shouldTriggerScheduledReview(at('2026-12-02T15:30:00+08:00'), cfg, [], null), true);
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

test('P3-2: extractAgyStructuredOutput 兼容 agy JSON 封包与文本回退，并拒绝非法响应', () => {
  const env = JSON.stringify({
    status: 'SUCCESS',
    structured_output: { title: '今日复盘', brief: '简报正文', markdown: '# 复盘\n内容' }
  });
  assert.deepEqual(extractAgyStructuredOutput(env), { title: '今日复盘', brief: '简报正文', markdown: '# 复盘\n内容' });

  const fenced = JSON.stringify({
    status: 'SUCCESS',
    response: '```json\n{"title":"回退标题","brief":"回退简报","markdown":"## 正文"}\n```'
  });
  assert.equal(extractAgyStructuredOutput(fenced).title, '回退标题');
  assert.equal(extractAgyStructuredOutput(`agent log {startup}\n${env}\ncomplete`).title, '今日复盘');

  assert.throws(() => extractAgyStructuredOutput(''), /未返回任何输出/);
  assert.throws(() => extractAgyStructuredOutput(JSON.stringify({ status: 'ERROR', error: 'quota' })), /quota/);
});

test('P3-3: DailyReviewService 完整链路（先全量扫 + 日期落盘 + 昨日对照 + 简报推送 + 补推 + 跨进程锁与失败隔离）', async () => {
  const dir = tempDir();
  const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
  try {
    store.saveSettings({
      push: { bark: { enabled: true, deviceKey: 'test-bark-key', serverUrl: 'https://api.day.app' } },
      dailyReview: { enabled: true, scheduleTime: '15:30', cliPath: 'agy', allowWebSearch: true, autoPush: true }
    });
    const item = store.saveWatchItem({
      code: '600000', market: 'SH', secid: '1.600000', tencentCode: 'sh600000',
      name: '示例银行', kind: 'stock', enabled: true, preferredStrategy: 'dual_thrust',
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
    let observedCwd = '';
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
      cliRunner: async ({ cwd, schemaPath, prompt }) => {
        cliCalls++;
        observedCwd = cwd;
        // schema.json 不能含 UTF-8 BOM
        const schemaRaw = readFileSync(schemaPath, 'utf8');
        assert.equal(schemaRaw.startsWith('\ufeff'), false);
        assert.ok(existsSync(join(cwd, 'snapshot.json')));
        assert.ok(existsSync(join(cwd, 'prev_review.md')));
        assert.match(prompt, /prev_review\.md/);
        assert.match(prompt, /允许联网搜索/);
        const snap = JSON.parse(readFileSync(join(cwd, 'snapshot.json'), 'utf8'));
        assert.equal(snap.portfolio.holdings.length, 1);
        assert.equal(snap.portfolio.holdings[0].weightPct, 100);
        assert.equal(snap.portfolio.holdings[0].close, 10.20);
        assert.equal(snap.portfolio.holdings[0].signalAction, null);
        assert.equal(snap.portfolio.totalPnlYuan, Math.round((10.20 - 10.50) * 1000));
        assert.equal(snap.etfRadar.find(e => e.code === '510300').close, null);
        assert.equal(snap.etfRadar.find(e => e.code === '510300').name, '沪深300ETF');
        assert.equal(snap.scanSummary.scanOk, false);
        assert.deepEqual(snap.scanSummary.warnings, ['另一标的：日 K 缺失']);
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
    assert.equal(observedCwd, out.dir);
    assert.equal(out.dir, join(reviewsDir, reviewDate, 'runs', out.reportVersion));
    assert.equal(out.meta.status, 'done');
    assert.equal(out.meta.pushed, true);
    assert.equal(pushedPayloads.length, 1);
    assert.match(pushedPayloads[0].body.title, /【复盘完毕】2026-12-02 收盘复盘/);
    assert.match(pushedPayloads[0].body.body, /完整复盘已保存/);
    assert.deepEqual(listReviewDates(reviewsDir), ['2026-12-02', '2026-12-01']);

    // 原地补推不重跑 CLI
    await service.pushSavedReview('2026-12-02');
    assert.equal(cliCalls, 1);
    assert.equal(pushedPayloads.length, 2);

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
      cliRunner: async () => { throw new Error('agy timeout'); }
    });
    await assert.rejects(() => failing.runNow({ date: reviewDate, skipScan: true, force: true }), /agy timeout/);
    assert.equal(existsSync(join(reviewsDir, '.lock')), false, '失败后必须释放跨进程锁');
    const failedRec = readReviewRecord(reviewsDir, reviewDate);
    assert.equal(failedRec.meta.status, 'done');
    assert.equal(failedRec.reportVersion, out.reportVersion);
    assert.match(failedRec.markdown, /硬科技/);
    assert.equal(failedRec.lastAttempt.status, 'failed');
    assert.match(failedRec.lastAttempt.error, /agy timeout/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-4: 盘后复盘 HTTP 路由与配置校验（不影响原有 API）', async () => {
  const dir = tempDir();
  const mails = [];
  const app = await startApp({
    root: dir,
    port: 0,
    autoSchedule: false,
    mailOptions: { createTransport: () => ({ sendMail: async mail => mails.push(mail) }) },
    dailyReviewOptions: {
      now: () => at(reviewDate, '15:30'),
      cliRunner: async () => ({ title: 'HTTP测试复盘', brief: '简报内容', markdown: '## 复盘结论' }),
      cliProber: async cliPath => ({ ok: true, cliPath, supportsJsonSchema: true })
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

    const badCli = await fetch(`${app.origin}/api/settings/save`, {
      method: 'POST', headers, body: JSON.stringify({ dailyReview: { cliPath: '--danger' } })
    });
    assert.equal(badCli.status, 400);
    for (const cliPath of ['powershell.exe', '\\\\host\\share\\agy.exe', '.\\agy.exe', 'C:\\tools\\other.exe']) {
      const invalid = await fetch(`${app.origin}/api/review/daily/test`, {
        method: 'POST', headers, body: JSON.stringify({ cliPath })
      });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).code, 'cli_invalid');
    }

    // 合法保存与测试接口
    const saveRes = await fetch(`${app.origin}/api/settings/save`, {
      method: 'POST', headers, body: JSON.stringify({ dailyReview: { enabled: true, scheduleTime: '15:30', cliPath: 'agy', allowWebSearch: true } })
    });
    assert.equal(saveRes.status, 200);
    const savedCfg = await saveRes.json();
    assert.equal(savedCfg.dailyReview.enabled, true);
    assert.equal(savedCfg.dailyReview.scheduleTime, '15:30');

    const probeRes = await fetch(`${app.origin}/api/review/daily/test`, {
      method: 'POST', headers, body: JSON.stringify({ cliPath: 'agy' })
    });
    assert.equal(probeRes.status, 200);
    assert.equal((await probeRes.json()).ok, true);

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
  assert.equal(resolvePauseQuickAction(itemA, '30 分钟 K 缺少已核验行情', { minutePricesEnabled: true }).type, 'rebuild');
  assert.equal(resolvePauseQuickAction(itemA, '30 分钟 K 缺少已核验行情').type, 'inspect');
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
  const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
  let now = at(reviewDate, '15:04');
  try {
    store.saveSettings({ dailyReview: { enabled: true, scheduleTime: '15:30' } });
    const service = new DailyReviewService({ store, reviewsDir: dir, now: () => now,
      scanner: { async scanNow() { return { market: null, errors: [{ target: '大盘', error: '定稿失败' }] }; } },
      notifier: { sendDailyReview: () => assert.fail('缺少定稿大盘时不可推送') },
      cliRunner: () => assert.fail('缺少定稿大盘时不可启动 CLI') });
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
  const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
  const later = '2026-12-03';
  let now = at(reviewDate, '15:30');
  let attempts = 0;
  const snapshots = [];
  try {
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    const service = new DailyReviewService({ store, reviewsDir: dir, now: () => now,
      notifier: { async sendDailyReview() {
        attempts++;
        return attempts === 1
          ? { sent: true, channels: ['bark'], failed: ['smtp:超时'], error: 'smtp:超时' }
          : { sent: false, channels: [], failed: ['smtp:失败'], error: 'smtp:失败' };
      } },
      cliRunner: async ({ cwd }) => {
        snapshots.push(JSON.parse(readFileSync(join(cwd, 'snapshot.json'), 'utf8')));
        return { title: '盘后', brief: '简报', markdown: '# 收盘' };
      } });
    const first = await service.runNow({ skipScan: true });
    assert.equal(first.meta.pushed, true);
    assert.deepEqual(first.meta.pushChannels, ['bark']);
    assert.equal(first.meta.pushError, 'smtp:超时');
    await assert.rejects(() => service.pushSavedReview(reviewDate), { code: 'notify_failed' });
    assert.deepEqual(service.getReview().review.meta.pushChannels, ['bark']);
    assert.equal(service.getReview().review.meta.pushError, 'smtp:失败');
    now = at(later, '15:30');
    publishClose(store, 'sh000001', later, 3500);
    assert.throws(() => service.startAsync({ date: '2026-12-01', force: true }), { code: 'review_snapshot_missing' });
    const rebuilt = await service.runNow({ date: reviewDate, force: true, push: false });
    assert.notEqual(rebuilt.reportVersion, first.reportVersion);
    assert.deepEqual(snapshots[1], snapshots[0]);
    assert.equal(service.statusSummary(reviewDate).selected.reportVersion, rebuilt.reportVersion);
    assert.equal(attempts, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 健康检测拒绝只有 --print 的 Node 可执行文件和同步启动异常', async () => {
  await assert.rejects(() => probeAgyCli(process.execPath), { code: 'cli_invalid' });
  await assert.rejects(() => probeAgyCli('bad\0path'), { code: 'cli_invalid' });
  await assert.rejects(() => probeAgyCli('agy', 8000, { spawnImpl() { throw new Error('启动失败'); } }), { code: 'cli_unavailable' });
});

test('同日旧基准不验证除权后的账本，确认已知除权后恢复盈亏；ETF 补齐 20 日指标', t => {
  t.mock.timers.enable({ apis: ['Date'], now: at(reviewDate, '08:30') });
  const root = tempDir();
  const store = new FinancialStore(join(root, 'finsoft.sqlite'));
  try {
    const stock = normalizeSymbol('600000');
    const item = store.saveWatchItem({ ...stock, name: '测试股票', positionStatus: 'holding', positionOpenedAt: '2026-12-01T02:00:00.000Z', costPrice: 10, holdingShares: 100 });
    const reset = { positionStatus: 'holding', confirmCurrentBasis: true };
    assert.ok(store.updateWatchPosition(item.id, { ...reset, holdingShares: 100, costPrice: 10 }).positionBasisAt);
    t.mock.timers.setTime(at(reviewDate, '15:10'));
    const raw = [{ date: reviewDate, open: 5, high: 5, low: 5, close: 5, referencePrevClose: 5, volume: 100 }];
    store.publishMarketHistory(stock, { kind: 'stock', raw, adjusted: raw, priceRevision: 1, stockRebaseDate: reviewDate,
      lastStockRebaseDate: reviewDate, revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
    const etf = normalizeSymbol('510300');
    const bars = expectedTradingDates('2026-11-02', reviewDate).map((date, index) => {
      const price = 2 + index * 0.01;
      return { date, open: price, high: price, low: price, close: price, volume: 100 };
    });
    store.publishMarketHistory(etf, { kind: 'etf', raw: bars, adjusted: bars, priceRevision: 1,
      revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
    const result = buildDailyReviewSnapshot(store, { reviewDate, nowMs: at(reviewDate, '15:30') });
    assert.equal(result.portfolio.holdings[0].close, 5);
    assert.equal(result.portfolio.holdings[0].shares, null);
    assert.equal(result.portfolio.totalMarketValue, null);
    assert.equal(result.portfolio.totalPnlYuan, null);
    const radar = result.etfRadar.find(row => row.code === etf.code);
    assert.ok(radar.ret20d > 0 && radar.vsMa20Pct > 0);
    store.syncMarketMode('gateway');
    store.publishMarketHistory(stock, { kind: 'stock', raw, adjusted: raw, priceRevision: 2,
      finalizedDate: reviewDate, finalizedVendors: ['tencent', 'sina'], revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
    }, [], { sourceDomain: 'gateway' });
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

test('定时复盘独立于盘中自动扫描，并发补推同一报告只发送一次', async () => {
  const root = tempDir();
  const delivery = Promise.withResolvers();
  let pushes = 0;
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: true, dailyReviewOptions: {
    cliRunner: async () => ({ title: '本地复盘', brief: '本地简报', markdown: '# 正文' }),
    now: () => at(reviewDate, '15:30'), notifier: { sendDailyReview() { pushes++; return delivery.promise; } }
  } });
  try {
    assert.equal(app.scanner.enabled, false);
    assert.ok(app.dailyReview.timer);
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
  const store = new FinancialStore(join(root, 'finsoft.sqlite'));
  let fail = false;
  let calls = 0;
  const service = new DailyReviewService({ store, reviewsDir: join(root, 'reviews'), now: () => at(reviewDate, '15:30'),
    cliRunner: async () => {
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
  const store = new FinancialStore(join(root, 'finsoft.sqlite'));
  const watch = normalizeSymbol('600000');
  let scans = 0;
  const service = new DailyReviewService({ store, reviewsDir: join(root, 'reviews'), now: () => at(reviewDate, '15:30'),
    scanner: { async scanNow() { scans++; publishClose(store, watch.tencentCode, reviewDate, 10); return { market: {} }; } },
    cliRunner: async () => ({ title: '复盘', brief: '简报', markdown: '# 复盘' }) });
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
  } finally {
    await service.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 超时与服务退出均回收真实替身进程树，并清理未归档目录', { timeout: 15_000 }, async () => {
  const root = tempDir();
  const store = new FinancialStore(join(root, 'finsoft.sqlite'));
  const timeoutPids = join(root, 'timeout-pids.json');
  const shutdownPids = join(root, 'shutdown-pids.json');
  const spawnTree = pidsFile => (_exe, _args, options) => {
    const script = `
      const { spawn } = require('node:child_process');
      const { renameSync, writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio:'ignore' });
      const temporary = process.argv[1] + '.tmp';
      writeFileSync(temporary, JSON.stringify([process.pid, child.pid]));
      renameSync(temporary, process.argv[1]);
      setInterval(() => {}, 1000);
    `;
    return spawn(process.execPath, ['-e', script, pidsFile], options);
  };
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const pids = async pidsFile => {
    for (let retry = 0; retry < 100; retry++) {
      if (existsSync(pidsFile)) return JSON.parse(readFileSync(pidsFile, 'utf8'));
      await delay(20);
    }
    assert.fail('替身进程树没有启动');
  };
  const assertExited = async tree => {
    for (let retry = 0; retry < 50 && tree.some(alive); retry++) await delay(20);
    assert.ok(tree.every(pid => !alive(pid)), `进程未退出 ${tree.join(', ')}`);
  };
  const service = new DailyReviewService({ store, reviewsDir: join(root, 'reviews'), now: () => at(reviewDate, '15:30'),
    cliRunner: options => runAgyCli({ ...options, spawnImpl: spawnTree(shutdownPids) }) });
  try {
    await assert.rejects(() => runAgyCli({ schemaPath: 'schema.json', prompt: 'fixture', timeoutSeconds: 2, spawnImpl: spawnTree(timeoutPids) }), { code: 'cli_timeout' });
    await assertExited(await pids(timeoutPids));
    publishClose(store, 'sh000001', reviewDate, 3300);
    saveReviewMarket(store, reviewDate);
    service.startAsync({ skipScan: true, push: false });
    const active = service.activePromise;
    const runningPids = await pids(shutdownPids);
    await service.stop();
    await assert.rejects(active, { code: 'busy' });
    await assertExited(runningPids);
    const record = service.getReview().review;
    assert.equal(record.lastAttempt.status, 'failed');
    assert.equal(existsSync(join(root, 'reviews', reviewDate, 'runs', record.lastAttempt.version)), false);
    assert.throws(() => service.startAsync(), { code: 'busy' });
  } finally {
    await service.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Chrome 在同日报告重新发布后更新展开的正文，并显示部分送达', {
  skip: process.env.FINSOFT_BROWSER_TESTS !== '1'
}, async () => {
  const dir = tempDir();
  let versions = 0;
  const app = await startApp({ root: dir, port: 0, autoSchedule: false, dailyReviewOptions: {
    now: () => at(reviewDate, '16:00'),
    notifier: { async sendDailyReview() {
      return { sent: true, channels: ['bark'], failed: ['smtp:通道超时'], error: 'smtp:通道超时' };
    } },
    cliRunner: async () => {
      const version = ++versions;
      return { title: `复盘标题 ${version}`, brief: '简报', markdown: `## 完整报告版本 ${version}` };
    }
  } });
  let browser;
  try {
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
    await page.clock.fastForward(8000);
    await page.getByText('复盘标题 2', { exact: true }).waitFor();
    await page.getByRole('heading', { name: '完整报告版本 2' }).waitFor();
    await page.locator('#daily-review-date').selectOption(priorDate);
    await page.getByText('较早复盘', { exact: true }).waitFor();
    await page.locator('nav [data-view="watchlist"]').click();
    const polling = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
    await page.clock.fastForward(8000);
    assert.equal(new URL((await polling).url()).searchParams.get('reviewDate'), priorDate);
    await page.locator('nav [data-view="dashboard"]').click();
    assert.equal(await page.getByText('较早复盘', { exact: true }).isVisible(), true);
    const archive = app.dailyReview.reviewsDir;
    renameSync(archive, `${archive}.saved`);
    writeFileSync(archive, '非目录测试夹具');
    await page.clock.fastForward(8000);
    await page.getByText(/无法读取盘后复盘归档/).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').isDisabled(), true);
    assert.equal(await page.locator('#btn-scan-now').isEnabled(), true);
    rmSync(archive);
    renameSync(`${archive}.saved`, archive);
    await page.clock.fastForward(8000);
    await page.getByText('较早复盘', { exact: true }).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').isEnabled(), true);
    writeFileSync(join(priorDir, 'review.md'), '');
    await page.clock.fastForward(8000);
    await page.getByText(/复盘正文缺失或为空/).waitFor();
    assert.equal(await page.locator('#daily-review-details').count(), 0);
    assert.equal(await page.locator('#btn-run-daily-review').isEnabled(), true);
    writeFileSync(join(priorDir, 'meta.json'), '{bad json');
    await page.clock.fastForward(8000);
    await page.getByText(/1 个日期的复盘归档无法读取/).waitFor();
    await page.getByText('复盘标题 2', { exact: true }).waitFor();
    assert.equal(await page.locator('#btn-run-daily-review').isEnabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
