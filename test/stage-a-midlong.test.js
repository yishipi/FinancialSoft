import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startApp } from '../src/main.js';
import {
  HoldingAlertService,
  holdingNoticeEventKey,
  isFreshNoticeDate,
  matchHoldingNoticeRisk,
  normalizeNoticeTitle
} from '../src/holdingAlerts.js';
import { ReadOnlyChartService, readOnlyChart } from '../src/intradayChart.js';
import { FinancialStore } from '../src/store.js';
import { normalizeSymbol } from '../src/input.js';
import { SECRET_MASK } from '../src/notificationChannels.js';
import { CHANDELIER_EXIT_BASIS } from '../src/signalActions.js';
import { resolvePauseQuickAction } from '../public/views/shared.js';
import { finalizedTestHistory } from './fixtures/published-daily.mjs';

function makeTempDir(prefix = 'finsoft-stage-a-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function authSession(app) {
  const token = new URL(app.launchUrl).hash.replace('#session=', '');
  const res = await fetch(`${app.origin}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ token })
  });
  assert.equal(res.status, 200);
  const { session } = await res.json();
  return {
    Authorization: `Bearer ${session}`,
    Origin: app.origin,
    'Content-Type': 'application/json'
  };
}

test('阶段 A：正常启动升级旧 legacy/sandbox 目录时强制 simple，零沙盒/网关/分钟库，不改写旧 config.json', async () => {
  const dir = makeTempDir('finsoft-stage-a-upgrade-');
  try {
    // 人工构造带旧 legacy/sandbox + 旧通知开关 + 旧保留期的存量 config.json
    const oldConfig = {
      dataEngine: 'legacy',
      marketMode: 'sandbox',
      alertOnMarketSignal: true,
      alertOnWatchlistSignal: true,
      alertOnIntradayT0: true,
      intradayMinuteRetentionDays: 365,
      intradayRetentionConfirmed: true
    };
    writeFileSync(join(dir, 'config.json'), JSON.stringify(oldConfig, null, 2));

    const app = await startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false });
    try {
      assert.equal(app.sandbox, null, '正常模式不得构造 BrowserSandboxRuntime');
      assert.equal(app.gatewayManager, null, '正常模式不得构造 MarketGatewayManager');
      assert.equal(app.intraday, null, '正常模式不得实例化持久化 IntradayArchive');
      assert.equal(existsSync(join(dir, 'finsoft-intraday.sqlite')), false, '不得新建 finsoft-intraday.sqlite');
      assert.equal(existsSync(join(dir, 'finsoft-intraday.sqlite-wal')), false, '不得产生分钟库 WAL');

      const headers = await authSession(app);
      const stateRes = await fetch(`${app.origin}/api/state`, { headers });
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.dataEngine, 'simple');
      assert.equal(state.capabilities.midLongMode, true);
      assert.equal(state.capabilities.intradayCharts, true);
      assert.equal(state.capabilities.intradayChartReadOnly, true);
      assert.equal(state.capabilities.intradayReplay, false);
      assert.equal(state.capabilities.intradayT0, false);
      assert.equal(state.capabilities.intradayT0Suitability, false);
      assert.equal(state.capabilities.autoBacktest, false);
      assert.equal(state.capabilities.intradayRetentionDays, false);

      // 局部保存设置：不含 intradayT0Targets 与保留期字段，成功返回 200 且保留旧 config 中的隐藏策略模式
      const saveRes = await fetch(`${app.origin}/api/settings/save`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          scanIntervalSeconds: 45,
          scanOutsideTradingHours: false,
          holidays: ''
        })
      });
      assert.equal(saveRes.status, 200);
      const saved = await saveRes.json();
      assert.equal(saved.scanIntervalSeconds, 45);
      // 验证仍未新建分钟库
      assert.equal(existsSync(join(dir, 'finsoft-intraday.sqlite')), false);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 A：设置局部保存与密钥端点绑定（同端点掩码保留 Key，换端点带掩码 400）', async () => {
  const dir = makeTempDir('finsoft-stage-a-settings-');
  try {
    const app = await startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false });
    try {
      const headers = await authSession(app);
      // 首次写入同花顺 Key
      let res = await fetch(`${app.origin}/api/settings/save`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hithink: { enabled: true, baseUrl: 'https://fuyao.aicubes.cn', apiKey: 'ht-secret-1234', timeoutSeconds: 10 }
        })
      });
      assert.equal(res.status, 200);
      let pub = await res.json();
      assert.equal(pub.hithink.apiKey, SECRET_MASK);

      // 同端点回传 SECRET_MASK 正常保留原 Key
      res = await fetch(`${app.origin}/api/settings/save`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hithink: { enabled: true, baseUrl: 'https://fuyao.aicubes.cn', apiKey: SECRET_MASK, timeoutSeconds: 12 }
        })
      });
      assert.equal(res.status, 200);
      assert.equal(app.store.settings().hithink.apiKey, 'ht-secret-1234');

      // 更换端点仍传 SECRET_MASK 必须拒收 400
      res = await fetch(`${app.origin}/api/settings/save`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          hithink: { enabled: true, baseUrl: 'https://other.example.com', apiKey: SECRET_MASK, timeoutSeconds: 12 }
        })
      });
      assert.equal(res.status, 400);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 A：只读简单分时盘前/周末返回空态、不写分钟库、拒绝非当日与历史分钟档', async () => {
  const dir = makeTempDir('finsoft-stage-a-chart-');
  try {
    const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    store.syncDataEngine('simple', 'simple');
    try {
      let currentNow = Date.parse('2026-12-29T09:15:00+08:00'); // 盘前
      let upstreamCalls = 0;
      const fakeSources = {
        async collect() {
          upstreamCalls++;
          return new Map();
        },
        async chartWindow() {
          return null;
        }
      };
      const service = new ReadOnlyChartService(store, {
        now: () => currentNow,
        holidays: () => [],
        sources: fakeSources
      });

      const controller = new AbortController();
      // 1. 盘前返回清晰空态，零上游请求
      const preOpen = await readOnlyChart(service, { code: 'sh600519', timeframe: 'timeline' }, controller.signal);
      assert.equal(preOpen.readOnly, true);
      assert.equal(preOpen.emptyState, true);
      assert.match(preOpen.emptyReason, /盘前|09:30/);
      assert.equal(upstreamCalls, 0);

      // 2. 周末非交易日返回空态
      currentNow = Date.parse('2026-12-27T11:00:00+08:00');
      const weekend = await readOnlyChart(service, { code: 'sh600519', timeframe: 'timeline' }, controller.signal);
      assert.equal(weekend.emptyState, true);
      assert.match(weekend.emptyReason, /非交易日/);
      assert.equal(upstreamCalls, 0);

      // 3. 拒绝 5m/15m 等历史分钟档与非当日分时
      currentNow = Date.parse('2026-12-29T10:30:00+08:00');
      await assert.rejects(
        () => readOnlyChart(service, { code: 'sh600519', timeframe: '5m' }, controller.signal),
        /当日简单分时与日 K/
      );
      await assert.rejects(
        () => readOnlyChart(service, { code: 'sh600519', timeframe: 'timeline', date: '2026-12-28' }, controller.signal),
        /仅展示当日分时/
      );

      // 4. 盘中返回只读分时（缺昨收仍可展示原价线，且短缓存命中不重复打上游）
      fakeSources.collect = async () => {
        upstreamCalls++;
        return new Map([['2026-12-29', {
          source: 'sina',
          capturedAt: currentNow,
          prevClose: null,
          bars: [
            { minute: 571, open: 1500, high: 1505, low: 1498, close: 1502, volume: 100, amount: 15010000 },
            { minute: 572, open: 1502, high: 1508, low: 1501, close: 1506, volume: 120, amount: 18060000 }
          ]
        }]]);
      };
      const live1 = await readOnlyChart(service, { code: 'sh600519', timeframe: 'timeline' }, controller.signal);
      assert.equal(live1.readOnly, true);
      assert.equal(live1.emptyState, false);
      assert.equal(live1.finalized, false);
      assert.equal(live1.prevClose, null);
      assert.equal(live1.bars.length, 2);
      assert.equal(upstreamCalls, 1);

      // 3 秒内同槽再次查询命中短内存缓存
      currentNow += 1000;
      const live2 = await readOnlyChart(service, { code: 'sh600519', timeframe: 'timeline' }, controller.signal);
      assert.equal(live2.bars.length, 2);
      assert.equal(upstreamCalls, 1);

      // 5. H4 回归：15:05 收盘日线定稿后，即使腾讯抽样源且非自选，仍保留有效昨收基线
      currentNow = Date.parse('2026-12-29T15:30:00+08:00');
      fakeSources.collect = async () => {
        upstreamCalls++;
        return new Map([['2026-12-29', {
          source: 'tencent',
          capturedAt: currentNow,
          prevClose: 10.0,
          bars: [
            { minute: 571, open: 10.0, high: 10.2, low: 9.95, close: 10.1, volumeLots: 100, amount: null }
          ]
        }]]);
      };
      const afterClose = await readOnlyChart(service, { code: 'sh601398', timeframe: 'timeline', refresh: '1' }, controller.signal);
      assert.equal(afterClose.referenceReady, true, '15:05 后同日有效昨收不得丢失');
      assert.equal(afterClose.prevClose, 10.0);

      // 6. M2 回归：宽基指数日 K 直接读取主库已核验日线，无需加入自选也不打上游
      const idxSym = normalizeSymbol('sh000001');
      const idxBars = [{ date: '2026-12-29', open: 3300, high: 3320, low: 3290, close: 3310, volume: 100000 }];
      store.publishMarketHistory(idxSym, finalizedTestHistory({
        kind: idxSym.kind, raw: idxBars, adjusted: idxBars, priceRevision: 1,
        revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
      }, []), { sourceDomain: 'simple' });
      let windowCalls = 0;
      fakeSources.chartWindow = async () => { windowCalls++; return null; };
      const idxDaily = await readOnlyChart(service, { code: 'sh000001', timeframe: '1d' }, controller.signal);
      assert.equal(idxDaily.source, 'local');
      assert.equal(idxDaily.basis, 'raw');
      assert.ok(idxDaily.bars.length > 0);
      assert.equal(windowCalls, 0);
      assert.equal(existsSync(join(dir, 'finsoft-intraday.sqlite')), false);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 A：A 类持仓价位风控同侧仅发一次、回安全侧重穿再发，并跳过陈旧价与 T+1 锁仓', async () => {
  const dir = makeTempDir('finsoft-stage-a-risk-');
  try {
    const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    store.syncDataEngine('simple', 'simple');
    try {
      store.saveSettings({
        push: { bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKey: 'dk-test', sound: 'bell', level: 'timeSensitive' } }
      });
      const item = store.saveWatchItem({
        ...normalizeSymbol('sh601398'),
        name: '工商银行',
        enabled: true,
        positionStatus: 'holding',
        costPrice: 1500,
        holdingShares: 100,
        stopLossPrice: 1400,
        targetSellPrice: 1700,
        positionOpenedAt: '2026-12-20T10:00:00+08:00'
      });
      // 模拟主库已发布有效日线版本
      const histRev = 1;
      store.acceptsMarketHistoryRevision = () => true;

      const sentLog = [];
      const fakeNotifier = {
        async sendHoldingAlert(payload) {
          sentLog.push(payload);
          return { sent: true, channels: payload.channels, failed: [] };
        }
      };
      const nowMs = Date.parse('2026-12-29T10:30:00+08:00');
      const alerts = new HoldingAlertService(store, fakeNotifier, { now: () => nowMs });
      const settings = store.settings();
      const baseBundle = {
        quoteUnverified: false,
        quoteTradePending: false,
        positionQuotePending: false,
        marketHistoryRevision: histRev,
        marketHistoryLastDate: '2026-12-28'
      };

      // 1. 陈旧报价不得误报
      await alerts.evaluateAndDispatchPriceAlerts({
        item,
        quote: { price: 1380, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 3600_000 },
        signal: null,
        bundle: baseBundle,
        settings,
        holidays: [],
        now: nowMs
      });
      assert.equal(sentLog.length, 0);

      // 2. 有效报价首次跌破止损价 → 发送 1 次
      const liveQuote = { price: 1390, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 1000 };
      const r1 = await alerts.evaluateAndDispatchPriceAlerts({
        item, quote: liveQuote, signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      assert.deepEqual(r1.delivered, ['bark']);
      assert.equal(sentLog.length, 1);
      assert.equal(sentLog[0].kind, 'holding_risk');

      // 3. 持续处于止损价下方 → 不重复发送
      const r2 = await alerts.evaluateAndDispatchPriceAlerts({
        item, quote: { ...liveQuote, price: 1385 }, signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      assert.equal(r2.delivered.length, 0);
      assert.equal(sentLog.length, 1);

      // 4. 价格回升到安全侧，随后再次跌破 → 重新发送 1 次
      await alerts.evaluateAndDispatchPriceAlerts({
        item, quote: { ...liveQuote, price: 1420 }, signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      const r3 = await alerts.evaluateAndDispatchPriceAlerts({
        item, quote: { ...liveQuote, price: 1395 }, signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      assert.deepEqual(r3.delivered, ['bark']);
      assert.equal(sentLog.length, 2);

      // 5. 当日新建仓（T+1 锁仓）触及止损价不得发可操作提醒
      const lockedItem = { ...item, id: 'locked-1', positionOpenedAt: '2026-12-29T09:35:00+08:00' };
      const r4 = await alerts.evaluateAndDispatchPriceAlerts({
        item: lockedItem, quote: { ...liveQuote, price: 1350 }, signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      assert.equal(r4.delivered.length, 0);
      assert.equal(sentLog.length, 2);

      // 6. H1 回归：吊灯退出读取 levels.chandelierStop.stopEffectivePrice，且连续多日同侧不重复推送、回安全侧再重穿才推
      const atrItem = store.saveWatchItem({
        ...normalizeSymbol('sz000001'),
        name: '平安银行',
        enabled: true,
        preferredStrategy: 'atr_vol_trend',
        positionStatus: 'holding',
        costPrice: 12,
        holdingShares: 200,
        stopLossPrice: 10.5,
        positionOpenedAt: '2026-12-10T10:00:00+08:00'
      });
      const exitSignal = {
        action: 'strong_sell',
        reasons: ['定稿收盘跌破吊灯保护线'],
        levels: {
          decisionBasis: CHANDELIER_EXIT_BASIS,
          chandelierStop: { status: 'active', stopEffectivePrice: 11.42, stopLastFinalizedDate: '2026-12-28' }
        }
      };
      const ch1 = await alerts.evaluateAndDispatchPriceAlerts({
        item: atrItem,
        quote: { price: 11.2, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 1000 },
        signal: exitSignal,
        bundle: baseBundle,
        settings,
        holidays: [],
        now: nowMs
      });
      assert.deepEqual(ch1.delivered, ['bark']);
      assert.match(sentLog.at(-1).body, /吊灯保护线：11\.42/);
      assert.doesNotMatch(sentLog.at(-1).body, /吊灯保护线：2026-12-29/);

      // 次日仍处于同侧退出态：不重复推送
      const nextDayNow = Date.parse('2026-12-30T10:30:00+08:00');
      const ch2 = await alerts.evaluateAndDispatchPriceAlerts({
        item: atrItem,
        quote: { price: 11.1, quoteDate: '2026-12-30', quoteObservedAt: nextDayNow - 1000 },
        signal: exitSignal,
        bundle: baseBundle,
        settings,
        holidays: [],
        now: nextDayNow
      });
      assert.equal(ch2.delivered.length, 0, '同侧连续收盘不得每日重复推送吊灯提醒');

      // 定稿收盘回到安全侧（status: active 且非 exit），再跌破才重新推送
      await alerts.evaluateAndDispatchPriceAlerts({
        item: atrItem,
        quote: { price: 11.8, quoteDate: '2026-12-31', quoteObservedAt: Date.parse('2026-12-31T10:30:00+08:00') - 1000 },
        signal: { action: 'hold', levels: { chandelierStop: { status: 'active', stopEffectivePrice: 11.42 } } },
        bundle: baseBundle,
        settings,
        holidays: [],
        now: Date.parse('2026-12-31T10:30:00+08:00')
      });
      const ch3 = await alerts.evaluateAndDispatchPriceAlerts({
        item: atrItem,
        quote: { price: 11.2, quoteDate: '2026-12-31', quoteObservedAt: Date.parse('2026-12-31T10:35:00+08:00') - 1000 },
        signal: exitSignal,
        bundle: baseBundle,
        settings,
        holidays: [],
        now: Date.parse('2026-12-31T10:35:00+08:00')
      });
      assert.deepEqual(ch3.delivered, ['bark']);

      // 7. H2 回归：chandelierDisputeDate 仅阻断吊灯退出，不得阻断手设止损价
      const chManual = await alerts.evaluateAndDispatchPriceAlerts({
        item: atrItem,
        quote: { price: 10.2, quoteDate: '2026-12-31', quoteObservedAt: Date.parse('2026-12-31T10:40:00+08:00') - 1000 },
        signal: exitSignal,
        bundle: { ...baseBundle, chandelierDisputeDate: '2026-12-20' },
        settings,
        holidays: [],
        now: Date.parse('2026-12-31T10:40:00+08:00')
      });
      assert.deepEqual(chManual.delivered, ['bark']);
      assert.match(sentLog.at(-1).title, /持仓止损触发/);

      // 8. H2 回归：并发在途时先回安全侧再跌破，迟到回执不得吞掉第二次真实穿越
      const raceItem = store.saveWatchItem({
        ...normalizeSymbol('sh600036'),
        name: '招商银行',
        enabled: true,
        positionStatus: 'holding',
        costPrice: 40,
        holdingShares: 100,
        stopLossPrice: 38,
        positionOpenedAt: '2026-12-10T10:00:00+08:00'
      });
      const firstEntered = Promise.withResolvers();
      const firstGate = Promise.withResolvers();
      let raceSent = 0;
      const slowAlerts = new HoldingAlertService(store, {
        async sendHoldingAlert(payload) {
          raceSent++;
          if (raceSent === 1) {
            firstEntered.resolve();
            await firstGate.promise;
          }
          return { sent: true, channels: payload.channels, failed: [] };
        }
      }, { now: () => nowMs });
      const firstRun = slowAlerts.evaluateAndDispatchPriceAlerts({
        item: raceItem, quote: { price: 37.5, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 1000 },
        signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      await firstEntered.promise;
      const holdRun = slowAlerts.evaluateAndDispatchPriceAlerts({
        item: raceItem, quote: { price: 39.0, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 500 },
        signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      const secondRun = slowAlerts.evaluateAndDispatchPriceAlerts({
        item: raceItem, quote: { price: 37.2, quoteDate: '2026-12-29', quoteObservedAt: nowMs },
        signal: null, bundle: baseBundle, settings, holidays: [], now: nowMs
      });
      firstGate.resolve();
      await Promise.all([firstRun, holdRun, secondRun]);
      assert.equal(raceSent, 2, '安全侧观察排在同一队列，不得被首条迟到回执吞掉重穿提醒');

      // 9. R2-H3 回归：真实 DB 行 pendingValuationRebaseDate 拦截除权待核；等待期间改绑策略不发旧吊灯退出
      const rebaseItem = store.saveWatchItem({
        ...normalizeSymbol('sh600000'),
        name: '浦发银行',
        enabled: true,
        positionStatus: 'holding',
        costPrice: 10,
        holdingShares: 100,
        stopLossPrice: 9.5,
        positionOpenedAt: '2026-12-10T10:00:00+08:00'
      });
      store.db.prepare('UPDATE watchlist SET pendingValuationRebaseDate=? WHERE id=?').run('2026-12-28', rebaseItem.id);
      const rawDbItem = store.findWatchBySecid(rebaseItem.secid);
      const rebaseRes = await alerts.evaluateAndDispatchPriceAlerts({
        item: rawDbItem,
        quote: { price: 9.0, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 1000 },
        signal: null,
        bundle: baseBundle,
        settings,
        holidays: [],
        now: nowMs
      });
      assert.equal(rebaseRes.delivered.length, 0, '原始 DB 行 pendingValuationRebaseDate 必须阻断风控提醒');

      // 10. R2-H3 回归：策略改绑后排队中的旧吊灯退出不得发出
      const stratSwitchItem = store.saveWatchItem({
        ...normalizeSymbol('sz000002'),
        name: '万科A',
        enabled: true,
        preferredStrategy: 'atr_vol_trend',
        positionStatus: 'holding',
        costPrice: 10,
        holdingShares: 100,
        stopLossPrice: 9.5,
        positionOpenedAt: '2026-12-10T10:00:00+08:00'
      });
      const switchSent = [];
      const switchAlerts = new HoldingAlertService(store, {
        async sendHoldingAlert(payload) {
          switchSent.push(payload.targetKey);
          if (payload.targetKey.includes(':stop_loss:')) {
            store.setWatchPreferredStrategy(stratSwitchItem.id, 'auto', stratSwitchItem.decisionRevision);
          }
          return { sent: true, channels: payload.channels, failed: [] };
        }
      }, { now: () => nowMs });
      await switchAlerts.evaluateAndDispatchPriceAlerts({
        item: stratSwitchItem,
        quote: { price: 9.2, quoteDate: '2026-12-29', quoteObservedAt: nowMs - 1000 },
        signal: exitSignal,
        bundle: baseBundle,
        settings,
        holidays: [],
        now: nowMs
      });
      assert.equal(switchSent.length, 1, '等待首条通知期间改绑策略后不得发出旧吊灯退出');
      assert.match(switchSent[0], /:stop_loss:/);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 A：B 类持仓高危公告挡住旧/未来公告、超过 50 条日志仍跨重启去重、部分通道失败仅重试失败通道', async () => {
  const dir = makeTempDir('finsoft-stage-a-notice-');
  try {
    // 验证归一化与日期窗口辅助函数
    assert.equal(isFreshNoticeDate('2026-12-28', '2026-12-29'), true);
    assert.equal(isFreshNoticeDate('2026-12-10', '2026-12-29'), false, '15 天前旧公告必须挡住');
    assert.equal(isFreshNoticeDate('2026-12-30', '2026-12-29'), false, '未来日期必须挡住');
    assert.deepEqual(matchHoldingNoticeRisk('贵州茅台：关于控股股东减持股份计划的公告', '贵州茅台'), ['减持']);
    assert.deepEqual(matchHoldingNoticeRisk('FIRST季度经营数据自愿性公告', '某公司'), [], '不含裸 ST 误命中');
    assert.equal(
      normalizeNoticeTitle('贵州茅台：关于股东减持的公告', '贵州茅台'),
      normalizeNoticeTitle('关于股东减持的公告', '贵州茅台')
    );
    // M4 回归：URL 仅 query 不同的两条公告绝不碰撞；同花顺与东财跨源同一公告生成相同事件键
    assert.notEqual(
      holdingNoticeEventKey('1.601398', { date: '2026-12-28', title: '关于控股股东减持计划的公告', url: 'https://example.com/detail?id=11' }, '工商银行'),
      holdingNoticeEventKey('1.601398', { date: '2026-12-28', title: '关于收到监管问询函的公告', url: 'https://example.com/detail?id=12' }, '工商银行')
    );
    assert.equal(
      holdingNoticeEventKey('1.601398', { id: 'ht-9988', date: '2026-12-28', title: '工商银行：关于收到监管问询函的公告' }, '工商银行'),
      holdingNoticeEventKey('1.601398', { id: 'AN202612280001', date: '2026-12-28', title: '关于收到监管问询函的公告' }, '工商银行'),
      '同花顺回退东财时同一公告须产出相同事件键以跨源去重'
    );

    const store = new FinancialStore(join(dir, 'finsoft.sqlite'));
    store.syncDataEngine('simple', 'simple');
    try {
      store.saveSettings({
        push: {
          bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKey: 'dk-test', sound: 'bell', level: 'timeSensitive' },
          pushplus: { enabled: true, token: 'pp-test' }
        }
      });
      const holding = store.saveWatchItem({
        ...normalizeSymbol('sh601398'),
        name: '工商银行',
        enabled: true,
        positionStatus: 'holding',
        costPrice: 1500,
        holdingShares: 100
      });
      // 空仓自选不应触发 B 类持仓公告检查
      store.saveWatchItem({
        ...normalizeSymbol('sz000858'),
        name: '五粮液',
        enabled: true,
        positionStatus: 'flat'
      });

      let nowMs = Date.parse('2026-12-29T11:00:00+08:00');
      let failPushplus = true;
      const calls = [];
      const fakeNotifier = {
        async sendHoldingAlert({ kind, targetKey, title, channels }) {
          calls.push({ kind, targetKey, channels });
          const ok = [];
          const failed = [];
          for (const ch of channels) {
            if (ch === 'pushplus' && failPushplus) {
              store.logEmail({ kind, channel: ch, targetKey, recipient: ch, subject: title, status: 'failed', error: 'timeout' });
              failed.push('pushplus:timeout');
            } else {
              store.logEmail({ kind, channel: ch, targetKey, recipient: ch, subject: title, status: 'sent' });
              ok.push(ch);
            }
          }
          return { sent: ok.length > 0, channels: ok, failed };
        }
      };

      const notices = [
        { id: 'ann-old', date: '2026-12-10', title: '关于股东减持股份的公告' },
        { id: 'ann-future', date: '2026-12-30', title: '关于立案调查的公告' },
        { id: 'ann-fresh', date: '2026-12-28', title: '工商银行：关于收到监管问询函的公告' }
      ];
      const alerts = new HoldingAlertService(store, fakeNotifier, { now: () => nowMs });
      const fetchedFor = [];
      const fetcher = async item => {
        fetchedFor.push(item.code);
        return notices;
      };

      // 第 1 次：bark 成功、pushplus 失败
      const res1 = await alerts.checkHoldingAnnouncements(fetcher, { now: nowMs });
      assert.deepEqual(fetchedFor, ['601398'], '仅检查真实持仓 A 股');
      assert.equal(res1.delivered, 1);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].channels.sort(), ['bark', 'pushplus']);

      // 冷却期内再次扫描：bark 已成功不重发，pushplus 退避中暂不重发
      await alerts.checkHoldingAnnouncements(fetcher, { now: nowMs + 60_000 });
      assert.equal(calls.length, 1);

      // 超过退避期后 pushplus 恢复：仅补发 pushplus，绝不重发 bark
      failPushplus = false;
      nowMs += 6 * 60_000;
      await alerts.checkHoldingAnnouncements(fetcher, { now: nowMs });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1].channels, ['pushplus']);

      // 写入 60 条无关日志冲出 recentEmailLogs(50) 窗口，并模拟进程重启（新实例）
      for (let i = 0; i < 60; i++) {
        store.logEmail({ kind: 'test', channel: 'bark', targetKey: `dummy-${i}`, recipient: 'Bark', subject: `t-${i}`, status: 'sent' });
      }
      const restartedAlerts = new HoldingAlertService(store, fakeNotifier, { now: () => nowMs + 60_000 });
      const eventKey = holdingNoticeEventKey(holding.secid, notices[2], holding.name);
      assert.equal(store.hasDeliveredEmailLog({ kind: 'holding_notice', targetKey: eventKey, channel: 'bark' }), true);
      await restartedAlerts.checkHoldingAnnouncements(fetcher, { now: nowMs + 60_000 });
      assert.equal(calls.length, 2, '重启且超过 50 条日志后不得重发已送达通道');

      // M3 回归：公告抓取期间持仓被停用，派发前重验资格不得发出推送
      const callsBeforeDisable = calls.length;
      await alerts.checkHoldingAnnouncements(async target => {
        store.saveWatchItem({ ...target, enabled: false, expectedRevision: target.decisionRevision });
        return [{ date: '2026-12-29', title: '关于立案调查的新公告' }];
      }, { now: nowMs + 120_000 });
      assert.equal(calls.length, callsBeforeDisable, '抓取期间标的被停用时不得发出公告提醒');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 A：正常模式下定时 tick 不触发旧 plan-close 自动汇总推送，且手动 /api/plans/run 与冲突启动参数被拦截', async () => {
  const dir = makeTempDir('finsoft-stage-a-cron-');
  try {
    // M6 & R2-M4 回归：显式 compatLegacy: false 与 dataEngine: 'legacy'（含首尾空格）冲突必须拒绝
    await assert.rejects(
      () => startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: false, dataEngine: 'legacy' }),
      /不可同时指定传统引擎/
    );
    await assert.rejects(
      () => startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false, compatLegacy: false, dataEngine: ' legacy ' }),
      /不可同时指定传统引擎/
    );
    // R2-M5 回归：正常模式下口径/断点快捷操作指向详情图表而非回测页
    const qaMidLong = resolvePauseQuickAction({ enabled: true, positionStatus: 'holding' }, '2026-12-20 除权参考前收待核验', { midLong: true });
    assert.deepEqual(qaMidLong, { type: 'detail_chart', label: '查看行情详情' });
    const qaLegacy = resolvePauseQuickAction({ enabled: true, positionStatus: 'holding' }, '2026-12-20 除权参考前收待核验', { midLong: false });
    assert.deepEqual(qaLegacy, { type: 'inspect', label: '查看回测诊断' });

    const app = await startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false });
    try {
      // 强制把默认 plan-close 设为已到期
      app.store.db.prepare('UPDATE plans SET enabled = 1, nextAt = ?').run(Date.now() - 60_000);
      let summaryCalled = false;
      app.scanner.runCronPlan = async () => { summaryCalled = true; };
      app.scanner.scanNow = async () => ({ market: null, targets: [], alertsSent: 0, errors: [] });
      await app.scanner.tick();
      assert.equal(summaryCalled, false, '中长周期正常模式下不得自动执行旧 Cron 汇总');

      // M6 回归：正常模式下手动触发 /api/plans/run 返回 409
      const headers = await authSession(app);
      const planId = app.store.listPlans()[0]?.id;
      assert.ok(planId);
      const planRes = await fetch(`${app.origin}/api/plans/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: planId })
      });
      assert.equal(planRes.status, 409);

      // M5 回归：公告拉取异常须汇总进扫盘 errors，不得静默丢失
      app.store.saveSettings({
        push: { bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKey: 'dk-test', sound: 'bell', level: 'timeSensitive' } }
      });
      app.store.saveWatchItem({
        ...normalizeSymbol('sh601398'),
        name: '工商银行',
        enabled: true,
        positionStatus: 'holding',
        costPrice: 6.0,
        holdingShares: 100
      });
      const scanErrs = [];
      app.scanner.holdingAlerts.checkHoldingAnnouncements = async () => ({
        checked: 1, delivered: 0, errors: [{ target: '工商银行(601398)', error: '网络超时' }]
      });
      app.scanner.collector.collectMarketOverview = async () => { throw new Error('mock_market'); };
      app.scanner.collector.collectBatchQuotes = async () => new Map();
      app.scanner.collector.prefetchDailyHistory = async () => 0;
      app.scanner.collector.collectTargetBundle = async () => { throw new Error('mock_target'); };
      await app.scanner._executeScan({ trigger: 'manual', suppressPerSignalAlert: false }).catch(e => scanErrs.push(e));
      assert.match(app.scanner.lastError, /持仓公告: 公告采集异常（工商银行\(601398\): 网络超时）/);

      // R2-M3 回归：tick() 捕获整轮大盘失败时仍保留本轮公告采集异常摘要
      delete app.scanner.scanNow;
      app.store.saveSettings({ scanOutsideTradingHours: true });
      app.scanner.nextScanAt = 0;
      await app.scanner.tick();
      assert.match(app.scanner.lastError, /定时扫盘失败.*持仓公告: 公告采集异常/);

      // R2-H1 回归：真实 scanSingleTarget 入口下，即使存在吊灯长窗争议（chandelierDisputeDate），手设止损价仍独立派发
      const disputeNow = Date.parse('2026-12-29T10:30:00+08:00');
      const dispSym = normalizeSymbol('sz000333');
      const dispBars = Array.from({ length: 30 }, (_, i) => {
        const d = new Date(Date.parse('2026-11-18T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10);
        return { date: d, open: 10, high: 10.2, low: 9.8, close: 10, volume: 10000 };
      });
      dispBars[dispBars.length - 1].date = '2026-12-28';
      app.store.publishMarketHistory(normalizeSymbol('sh000001'), finalizedTestHistory({
        kind: 'index', raw: dispBars, adjusted: dispBars, priceRevision: 1,
        revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
      }, []), { sourceDomain: 'simple' });
      app.store.publishMarketHistory(dispSym, finalizedTestHistory({
        kind: 'stock', raw: dispBars, adjusted: dispBars, priceRevision: 1,
        revisionDates: [], calendarRevisionDates: [], highRevisionDates: []
      }, []), { sourceDomain: 'simple' });
      app.store.db.prepare('INSERT OR IGNORE INTO market_daily_price_conflicts (symbol, sourceDomain, date, mode) VALUES (?, ?, ?, ?)')
        .run(dispSym.tencentCode, 'simple', '2026-12-01', 'raw');
      const dispItem = app.store.saveWatchItem({
        ...dispSym,
        name: '美的集团',
        enabled: true,
        preferredStrategy: 'atr_vol_trend',
        positionStatus: 'holding',
        costPrice: 10,
        holdingShares: 100,
        stopLossPrice: 9.5,
        positionOpenedAt: '2026-12-10T10:00:00+08:00'
      });
      const sentDispute = [];
      app.scanner.holdingAlerts.notifier = {
        async sendHoldingAlert(payload) {
          sentDispute.push(payload);
          return { sent: true, channels: payload.channels, failed: [] };
        }
      };
      app.scanner.collector.now = () => disputeNow;
      app.scanner.collector.collectTargetBundle = async watchItem => ({
        capturedAt: new Date(disputeNow).toISOString(),
        source: 'tencent',
        watchItem,
        quote: {
          price: 9.2, prevClose: 10, open: 9.9, high: 9.9, low: 9.2, volume: 5000, amount: 4600000,
          quoteDate: '2026-12-29', quoteObservedAt: disputeNow - 1000, name: '美的集团'
        },
        quoteUnverified: false,
        dailyKline: dispBars,
        dailyKlineAligned: true,
        marketHistoryRevision: 1,
        marketHistorySourceDomain: 'simple',
        marketHistoryLastDate: '2026-12-28',
        chandelierDisputeDate: '2026-12-01',
        positionBasisUnverified: true,
        announcements: []
      });
      await app.scanner.scanSingleTarget(dispItem.id);
      assert.equal(sentDispute.length, 1, '存在吊灯长窗争议时，真实单标扫描仍须派发手设止损提醒');
      assert.match(sentDispute[0].title, /持仓止损触发/);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阶段 A Chrome E2E：四页导航、只读简单分时抽屉与设置局部保存零报错', { skip: process.env.FINSOFT_BROWSER_TESTS !== '1' && '设置 FINSOFT_BROWSER_TESTS=1 后运行浏览器验收' }, async () => {
  const dir = makeTempDir('finsoft-stage-a-browser-');
  const chromePaths = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ];
  let browser;
  for (const executablePath of chromePaths) {
    if (!existsSync(executablePath)) continue;
    try { browser = await chromium.launch({ executablePath, headless: true }); break; } catch {}
  }
  assert.ok(browser, '未找到本机 Chrome/Edge 用于浏览器 E2E');
  const app = await startApp({ root: dir, port: 0, autoSchedule: false, autoDailyReview: false });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

    await page.goto(app.launchUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1');
    assert.equal((await page.textContent('h1')).trim(), '市场与复盘');
    const navLabels = await page.$$eval('nav button:not([hidden]) .nav-label', els => els.map(e => e.textContent.trim()));
    assert.deepEqual(navLabels, ['市场与复盘', '行业与选股', '持仓与自选', '系统设置']);
    assert.equal(await page.$('#btn-send-summary'), null, '正常模式移除即时汇总按钮');
    assert.equal(await page.$('#dashboard-sector-trends'), null, '正常模式移除 1/3/5 日短线行业强弱榜');
    assert.equal(await page.$('[data-dash-bt]'), null, 'M7：市场页快照区不得残留回测按钮');

    await page.click('nav button[data-view="screener"]');
    await page.waitForSelector('#screen-form');
    assert.equal((await page.textContent('h1')).trim(), '行业与选股');
    await page.click('[data-screen-tab="radar"]');
    assert.equal(await page.$('[data-radar-bt]'), null, 'M7：雷达表不得残留回测按钮');

    await page.click('nav button[data-view="positions"]');
    await page.waitForSelector('#ledger-tables-root');
    const subTabs = await page.$$eval('[data-subview]', els => els.map(e => e.textContent.trim()));
    assert.deepEqual(subTabs, ['我的持仓', '全部自选']);

    await page.click('[data-subview="watchlist"]');
    await page.waitForSelector('button[data-detail-watch]');
    await page.click('button[data-detail-watch]');
    await page.waitForSelector('dialog#editor[open]');
    const drawerTabs = await page.$$eval('[data-detail-tab]', els => els.map(e => e.textContent.trim()));
    assert.deepEqual(drawerTabs, ['持仓与公告排雷', '日 K 与当日分时']);
    const periodLabels = await page.$$eval('[data-period]', els => els.map(e => e.textContent.trim()));
    assert.deepEqual(periodLabels, ['当日分时', '日 K']);
    assert.equal(await page.$('[data-full-backtest]'), null);
    assert.equal(await page.$('[data-t0-panel]'), null);
    // 真实切入图表 Tab 触发只读 /api/intraday/chart 请求（拦截响应避免外网抖动）
    let chartRequested = false;
    await page.route('**/api/intraday/chart*', route => {
      chartRequested = true;
      return route.fulfill({
        status: 200,
        json: {
          readOnly: true, emptyState: true, emptyReason: '盘前尚未开市，09:30 后显示当日简单分时',
          symbol: 'sh600519', code: '600519', secid: '1.600519', kind: 'stock', name: '贵州茅台',
          date: '2026-12-29', timeframe: 'timeline', archivedMinuteDates: [], bars: [], timeline: [], basis: 'raw'
        }
      });
    });
    await page.click('[data-detail-tab="chart"]');
    await page.waitForFunction(() => (document.querySelector('[data-market-status]')?.textContent || '').includes('09:30'));
    assert.equal(chartRequested, true);
    await page.click('dialog#editor .close');

    await page.click('nav button[data-view="settings"]');
    await page.waitForSelector('#settings-form');
    assert.equal(await page.$('input[name="buyThreshold"]'), null);
    assert.equal(await page.$('select[name="dataEngine"]'), null);
    await page.fill('input[name="scanIntervalSeconds"]', '60');
    await page.click('#btn-save-settings');
    await page.waitForFunction(() => !document.querySelector('#btn-save-settings')?.disabled);
    assert.equal(app.store.settings().scanIntervalSeconds, 60);
    assert.equal(existsSync(join(dir, 'finsoft-intraday.sqlite')), false);
    assert.deepEqual(errors, [], `浏览器控制台或页面报错：${errors.join(' | ')}`);
  } finally {
    await browser.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
