import { IntradayLegs } from './intradayLegs.js';
import { HoldingAlertService } from './holdingAlerts.js';
import { evaluateIntradayT0Status, intradayEvidence } from './intradayT0.js';
import { randomUUID } from 'node:crypto';
import { analyzeMarket, analyzeTarget, targetDataPauseReason } from './analyzer.js';
import { AppError, busyError, isSupportedTradingCode, isTradableSymbol, normalizeSymbol, requireTradableSymbol, MARKET_VERIFICATION_REQUIRED } from './input.js';
import { nextCronTime } from './cron.js';
import { marketDecisionDependencies, marketSnapshotDependencies, quoteDependenciesCurrent } from './market/snapshot.js';
import { reviewSignalWithLLM } from './llm.js';
import { shouldSendSignalAlert } from './mailer.js';
import { alignLatestDailyBar } from './marketData.js';
import { enabledNotificationChannels } from './notificationChannels.js';
import { evaluateHoldingRisk, evaluateLiveChandelierState, positionBasisTimestamp, toShanghaiDateStr } from './positionRisk.js';
import { evaluateSignalScorecard } from './scorecard.js';
import { scanSectorRotationRadar } from './sectorRadar.js';
import { decisionSettingsKey, isChandelierExitSignal } from './signalActions.js';
import { getShanghaiTime, getMarketSession, isMarketQuoteCurrent, isQuoteTradePending, parseHolidays, tradingDateEvidence } from './tradingClock.js';
export { parseHolidays } from './tradingClock.js';
export { computeHoldingPeakCandidate } from './positionRisk.js';
const ADMITTED_CRON = Symbol('admitted cron');
const NO_ALERT_DELIVERY = { delivered: [], failed: [], deferred: [] };

/**
 * 实时扫描与定时调度引擎：
 * - 交易时段按设定秒数（默认30秒 ±15% 随机抖动）通过常驻浏览器沙盒高效扫盘
 * - 单次批量拉取全部自选实时行情，降低请求频次与反爬风险
 * - 持仓标的自动刷新真实最高价 peakPrice，驱动移动追踪止盈与卖后双路径回接雷达
 * - 信号触发时按状态机去重 + 失败退避 + 可选 LLM 二次复核 + 多通道推送（Bark / 微信 / SMTP）
 */
export class MarketScanner {
  #alertRuns = new Map();
  intradayLegs = new IntradayLegs();
  #intradayEvents = new Map();
  #intradayDelivery = new Map();
  lastScorecardRun = null;

  #intradayBudget = new Map();

  /** 偏好或监控状态变化终止本次连续命中，保留当天已消耗额度与渠道冷却。 */
  invalidateIntradayNotifications(watchId) {
    this.#archive(db => db.endEvents(watchId, this.collector.now?.() ?? Date.now()));
    for (const event of this.#intradayEvents.values()) {
      if (!watchId || event.watchId === watchId) event.active = false;
    }
  }

  /** 按连续命中预占一次日预算，部分成功只允许原事件的失败渠道补发。 */
  async notifyIntraday(signal, { suppressPerSignalAlert = false, wave, observedEvent } = {}) {
    if (this.midLongAlerts) return false;
    const aligned = observedEvent?.action === 't_sell' ? ['sell','strong_sell'] : ['buy','strong_buy'];
    if (wave?.delivered.length && observedEvent && aligned.includes(signal?.action)) {
      this.#archive(db => db.markDelivery(observedEvent.archiveId, true));
      observedEvent.sent = true;
      observedEvent.retry = [];
    }
    if (suppressPerSignalAlert || this.#stopping || this.#modeSwitching || !signal ||
        wave?.delivered.length || wave?.failed.length || wave?.deferred.length) return false;
    const settings = this.store.settings();
    const now = this.collector.now?.() ?? Date.now();
    const item = this.store.findWatchBySecid(signal.targetKey);
    if (!item?.positionOpenedAt) return false;
    const status = this.currentIntraday(signal, now);
    if (observedEvent && (!observedEvent.active || !this.store.isCurrentSignal(signal))) return false;
    const event = observedEvent ?? this.#observeIntraday(item, signal, now, status);
    if (event && event.action !== status.action) event.active = false;
    if (!event || !event.active || !status.pushEligible ||
        !settings.alertOnIntradayT0 || !settings.alertOnWatchlistSignal) {
      if (event) event.retry = [];
      return false;
    }
    if (status.alignedWithWave && settings.alertMinLevel === 'strong' && !signal.action.startsWith('strong_')) return false;
    if (event.sending || (event.sent && !event.retry.length)) return false;
    const day = signal.levels.quoteDate;
    const deliveries = this.#intradayDelivery;
    for (const [key, value] of deliveries) if (value.day !== day) deliveries.delete(key);
    const budget = settings.intradayT0AlertBudget;
    const limit = status.action === 't_buy' ? budget.maxBuyAlertsPerDay : budget.maxSellAlertsPerDay;
    const budgetKey = JSON.stringify([day, item.secid, status.action]);
    for (const [key, entry] of this.#intradayBudget) if (entry.day !== day) this.#intradayBudget.delete(key);
    const usage = this.#intradayBudget.get(budgetKey) ?? { day, used: 0, pending: 0 };
    const retry = event.sent;
    if (!limit || (!retry && usage.used + usage.pending >= limit)) return false;
    const keys = new Map();
    for (const channel of enabledNotificationChannels(settings)) {
      if (retry && !event.retry.includes(channel)) continue;
      const key = JSON.stringify([item.id, item.positionOpenedAt, day, status.action, channel]);
      if (deliveries.get(key)?.next > now) continue;
      keys.set(channel, key);
      deliveries.set(key, { day, next: Infinity });
    }
    if (!keys.size) return false;
    this.#intradayBudget.set(budgetKey, usage);
    if (!retry) usage.pending++;
    event.sending = true;
    let sent = [];
    try {
      const result = await this.notifier.sendSignal(signal, null, '', { channels: [...keys.keys()], intraday: status });
      sent = (result.channels ?? []).filter(ch => keys.has(ch));
    } catch {
      // 发送异常按全部渠道失败退避，不影响主策略。
    } finally {
      const done = this.collector.now?.() ?? Date.now();
      // 迟到回执只归属原事件，切域后不更新新会话的预算、冷却及重试队列。
      if (sent.length) this.#archive(db => db.markDelivery(event.archiveId, false));
      if (deliveries === this.#intradayDelivery && getShanghaiTime(done).dateStr === day) {
        event.sending = false;
        if (!retry) {
          usage.pending--;
          if (sent.length) usage.used++;
        }
        event.sent ||= sent.length > 0;
        event.retry = !retry && event.active && event.sent ? [...keys.keys()].filter(ch => !sent.includes(ch)) : [];
        for (const [channel, key] of keys) {
          const minutes = sent.includes(channel) ? Math.max(60, settings.alertCooldownMinutes, budget.sameDirectionCooldownMinutes) : 5;
          deliveries.set(key, { day, next: done + minutes * 60_000 });
        }
      }
    }
    return sent.length > 0;
  }

  /** 只记录本进程真正完成的验准任务，计划执行与消息发送另行统计。 */
  async evaluateScorecard({ forceRecalc = false, nowMs = this.collector.now?.() ?? Date.now() } = {}) {
    let status = 'failed';
    let reason;
    try {
      const result = await evaluateSignalScorecard(this.store, this.collector, { nowMs, forceRecalc });
      if (result.errors.length) {
        status = result.checkedTargets ? 'partial' : 'failed';
        reason = result.errors.some(e => e.verificationRequired) ? '行情源要求验证' :
          result.errors.some(e => e.code === 'scorecard_history_changed') ? '历史行情或交易日历已更新' :
          '标的日线未能完整核验';
      } else status = result.pendingCount ? 'success' : 'empty';
      return result;
    } catch (error) {
      reason = error.code === MARKET_VERIFICATION_REQUIRED ? '行情源要求验证' : '基准行情或验准流程不可用';
      throw error;
    } finally {
      this.lastScorecardRun = { status, ...(reason && { reason }), trigger: forceRecalc ? 'manual' : 'plan',
        completedAt: new Date(this.collector.now?.() ?? Date.now()).toISOString() };
    }
  }

  /** 保留当日同一持仓的观察事件，价差只使用原始、已核验且未暂停的行情。 */
  intradayEvents(watchlist, signals, now, holidays, status = this.status(signals, now)) {
    const marketPaused = status.marketDataError || status.marketDecisionError;
    const day = getShanghaiTime(now).dateStr;
    const result = [];
    const byId = new Map(watchlist.map(item => [item.id, item]));
    for (const [key, event] of this.#intradayEvents) {
      const item = byId.get(event.watchId);
      if (event.quoteDate !== day || item?.positionStatus !== 'holding' || item.positionOpenedAt !== event.positionOpenedAt) {
        this.#intradayEvents.delete(key);
        continue;
      }
      if (item.intradayT0?.status === 'off') continue;
      const signal = signals[item.secid];
      const levels = signal?.levels;
      const observed = levels?.quoteObservedAt;
      const comparable = !marketPaused && item.enabled && !status.targetDataErrors[item.secid] &&
        levels?.watchId === item.id && this.store.acceptsSignalQuote(signal, now, holidays) && levels.decisionRevision === item.decisionRevision && levels.quoteDate === day &&
        observed >= event.quoteObservedAt && signal.price > 0 && !item.valuationBasisPending &&
        (getShanghaiTime(now).minutesOfDay < 900 || levels.marketHistoryLastDate === day);
      const { retry, sending, sent, archiveId, ...publicEvent } = event;
      result.push({ ...publicEvent, comparedAt: comparable ? observed : null,
        changePct: comparable ? +((signal.price / event.triggerPrice - 1) * 100).toFixed(2) : null });
    }
    return result;
  }

  /** 派生库故障不能中断主扫描或通知。 */
  #archive(write) {
    if (!this.intradayStore) return;
    try { return write(this.intradayStore); }
    catch (error) { this.intradayArchiveError = error.code ?? 'sqlite_error'; }
  }

  /** 每个事件对象对应一次连续命中，旧回执只能更新原对象。 */
  #observeIntraday(item, signal, now, status = this.currentIntraday(signal, now)) {
    const { quoteDate, quoteObservedAt } = signal.levels;
    const episode = this.#archive(db => db.observeEvent(item, signal, status, this.store.activeSourceDomain, now));
    let observed = null;
    for (const action of ['t_sell', 't_buy']) {
      const key = JSON.stringify([item.id, item.positionOpenedAt, quoteDate, action]);
      const event = this.#intradayEvents.get(key);
      if (status.action !== action || status.status !== 'eligible') {
        if (event) event.active = false;
        continue;
      }
      if (event?.active && event.revision === item.decisionRevision && (!episode || !event.archiveId || event.archiveId === episode.id)) {
        event.archiveId ??= episode?.id;
        if (!status.pushEligible) event.retry = [];
        observed = event;
        continue;
      }
      const count = episode?.hitSeq ?? (event?.count ?? 0) + 1;
      observed = { watchId: item.id, positionOpenedAt: item.positionOpenedAt, revision: item.decisionRevision,
        quoteDate, action, triggerPrice: episode?.price ?? signal.price, quoteObservedAt: episode?.quoteObservedAt ?? quoteObservedAt,
        detectedAt: episode?.createdAt ? Date.parse(episode.createdAt) : now, reason: episode?.reason ?? status.reason,
        active: true, count, archiveId: episode?.id, sent: Boolean(episode?.pushed || episode?.waveCovered), sending: false, retry: [] };
      this.#intradayEvents.set(key, observed);
    }
    return observed;
  }

  currentIntraday(signal, now = this.collector.now?.() ?? Date.now()) {
    const settings = this.store.settings();
    const holidays = parseHolidays(settings.holidays);
    const market = this.marketDecision(undefined, settings, now);
    const item = this.store.findWatchBySecid(signal.targetKey);
    const watchItem = item && { ...item, ...this.store.holdingRiskStatus(item, now, holidays) };
    return evaluateIntradayT0Status({ settings, marketSignal: market.currentMarketSignal,
      marketPause: market.marketDataError || market.marketDecisionError, watchItem, signal, now, holidays,
      targetPause: this.#targetSignalPauseReason(signal, settings, now, holidays) || !this.store.isCurrentSignal(signal) });
  }

  #planRuns = new Map();
  #singleRuns = new Set();
  #ticks = new Set();
  #scanSession = randomUUID();
  #stopping = false;
  #modeSwitching = false;

  constructor(store, sandboxRuntime, collector, notifier, { llmReviewer = reviewSignalWithLLM, midLongAlerts = false } = {}) {
    this.store = store;
    this.sandboxRuntime = sandboxRuntime;
    this.collector = collector;
    this.notifier = notifier;
    this.llmReviewer = llmReviewer;
    this.midLongAlerts = Boolean(midLongAlerts);
    this.holdingAlerts = new HoldingAlertService(store, notifier, { now: () => this.collector.now?.() ?? Date.now() });
    this.timer = null;
    this.scanning = false;
    this.currentRun = null;
    this.lastScanAt = null;
    this.lastError = '';
    this.lastTrigger = '';
    this.nextScanAt = 0;
    this.consecutiveFailures = 0;
    this.detectedHolidayDate = '';
    this.holidayProbeUntil = 0;
    this.staleDateStreak = 0;
    this.staleDateDay = '';
    // 恢复暂停原因。扫描先后只由本进程的新检查决定，墙钟回拨也可复验。
    this.scanPauses = new Map(store.marketScanPauses().map(pause => [pause.targetKey, { ...pause, startedAt: 0 }]));
    this.marketDataError = this.scanPauses.get('MARKET')?.reason ?? '';
    this.targetDataErrors = new Map([...this.scanPauses.values()].filter(pause => pause.watchId)
      .map(pause => [pause.targetKey, pause.reason]));
  }

  get enabled() {
    return Boolean(this.timer);
  }

  effectiveHolidays(settings, nowMs = Date.now()) {
    const list = parseHolidays(settings.holidays);
    // 疑似休市仅在定期探活退避窗口内生效，窗口到期后自动放行一次探活扫盘，上游恢复即可自动切回正常交易扫盘
    if (this.detectedHolidayDate && nowMs < this.holidayProbeUntil && !list.includes(this.detectedHolidayDate)) {
      list.push(this.detectedHolidayDate);
    }
    return list;
  }

  /** 从同一时点计算大盘、标的和决策状态。 */
  status(targets = {}, now = this.collector.now?.() ?? Date.now()) {
    const settings = this.store.settings();
    const session = getMarketSession(now, this.effectiveHolidays(settings, now));
    const holidays = parseHolidays(settings.holidays);
    const enabledTargets = new Set(this.store.listWatchlist().filter(item => item.enabled).map(item => item.secid));
    const targetDataErrors = Object.fromEntries([...this.targetDataErrors].filter(([key]) => enabledTargets.has(key)));
    for (const signal of Object.values(targets)) {
      if (signal.targetKey === 'MARKET' || targetDataErrors[signal.targetKey] ||
          !enabledTargets.has(signal.targetKey)) continue;
      const reason = this.#signalPauseReason(signal, settings, now, holidays);
      if (reason) targetDataErrors[signal.targetKey] = reason;
    }
    const market = this.store.latestMarketSnapshot()?.payload?.signal ?? targets.MARKET;
    const radarFailure = this.store.radarFailure();
    const requiresVerification = [...this.scanPauses.values()].some(pause => {
      if (!pause.verificationRequired) return false;
      if (!pause.watchId) return true;
      const item = this.store.findWatchBySecid(pause.targetKey);
      return item?.id === pause.watchId && item.enabled;
    });
    return {
      enabled: this.enabled,
      scanning: this.scanning,
      lastScanAt: this.lastScanAt,
      lastError: this.lastError,
      ...this.marketDecision(market, settings, now),
      radarError: radarFailure?.message ?? '',
      verificationRequired: Boolean(this.collector.hasPendingMarketVerification &&
        (requiresVerification || radarFailure?.code === MARKET_VERIFICATION_REQUIRED ||
          Object.values(targets).some(signal => (signal.targetKey === 'MARKET' || enabledTargets.has(signal.targetKey)) &&
            signal.levels?.verificationRequired))),
      targetDataErrors,
      lastTrigger: this.lastTrigger,
      nextScanAt: this.enabled ? this.nextScanAt : null,
      session
    };
  }

  /** 实时页面和手动推送只使用当前口径的大盘判断。 */
  marketDecision(signal = this.store.latestMarketSnapshot()?.payload?.signal, settings = this.store.settings(), now = this.collector.now?.() ?? Date.now()) {
    const marketDataError = this.#marketPauseReason(settings, now);
    const marketDecisionError = signal ? this.#signalPauseReason(signal, settings, now, parseHolidays(settings.holidays)) : '';
    return { marketDataError, marketDecisionError, currentMarketSignal: marketDataError || marketDecisionError ? null : signal ?? null };
  }

  /** 大盘行情的暂停状态在展示、实时分析和发送时按同一规则重验。 */
  #marketPauseReason(settings = this.store.settings(), now = this.collector.now?.() ?? Date.now()) {
    return this.marketDataError || this.#marketSnapshotPauseReason(settings, now);
  }

  #marketSnapshotPauseReason(settings, now) {
    const payload = this.store.latestMarketSnapshot()?.payload;
    const signal = payload?.signal;
    if (signal?.levels?.dataPausedReason) return signal.levels.dataPausedReason;
    const holidays = parseHolidays(settings.holidays);
    if (signal && !this.store.acceptsMarketSnapshotQuote(payload, now, holidays)) {
      return '大盘评分依赖的行情已过期或未核验，请重新扫盘';
    }
    if (signal && !this.store.acceptsSignalHistory(signal, 'sh000001', now, holidays)) return '大盘日 K 已更新或失效，请重新扫盘';
    return '';
  }

  /** 只用本轮已核验的结果解除暂停，保护较新扫描的失败原因。 */
  #setScanPause(targetKey, reason, startedAt, { item, verificationRequired = false } = {}) {
    const currentItem = item && this.store.findWatchBySecid(targetKey);
    if (item && (currentItem?.id !== item.id || !currentItem.enabled)) return;
    const previous = this.scanPauses.get(targetKey);
    if (previous?.watchId === (item?.id ?? null) && previous.startedAt > startedAt) return;
    const latest = item && this.store.getLatestSnapshot(targetKey)?.levels;
    if (latest?.scanSession === this.#scanSession && latest.scanStartedAt > startedAt) return;
    const pause = { targetKey, watchId: item?.id ?? null, reason, verificationRequired, startedAt };
    if (reason || previous) this.store.saveMarketScanPause(targetKey, pause);
    if (reason) this.invalidateIntradayNotifications(item?.id);
    if (reason) this.scanPauses.set(targetKey, pause);
    else this.scanPauses.delete(targetKey);
    if (!item) this.marketDataError = reason;
    else if (reason) this.targetDataErrors.set(targetKey, reason);
    else this.targetDataErrors.delete(targetKey);
  }

  /** 自选删除时同步移除内存状态，重新添加同代码可以重新核验。 */
  forgetTarget(secid) {
    this.scanPauses.delete(secid);
    this.targetDataErrors.delete(secid);
    this.store.saveMarketScanPause(secid, { reason: '' });
  }

  start() {
    if (this.#stopping) return;
    if (this.timer) return;
    this.nextScanAt = Date.now();
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    void this.tick();
  }

  pause() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async stop() {
    this.#stopping = true;
    this.pause();
    await Promise.allSettled([this.currentRun, ...this.#ticks, ...this.#singleRuns, ...this.#planRuns.values(), ...this.#alertRuns.values()]);
  }

  isBusy() {
    return Boolean(this.scanning || this.#singleRuns.size || this.#planRuns.size);
  }

  /** 热切换行情通道前排空空闲定时器并拒绝新扫描任务。 */
  async beginModeSwitch() {
    if (this.#stopping) throw busyError('扫描服务正在退出');
    if (this.#modeSwitching || this.isBusy()) {
      throw busyError('当前有扫盘或定时任务正在进行，请稍候完成后再切换行情通道');
    }
    this.#modeSwitching = true;
    await Promise.allSettled([...this.#ticks]);
    if (this.isBusy()) {
      this.#modeSwitching = false;
      throw busyError('当前有扫盘或定时任务正在进行，请稍候完成后再切换行情通道');
    }
  }

  /** 新通道重新按日历调度，当前行情仍须经过正常扫描后才能解除暂停。 */
  endModeSwitch(changed = false) {
    if (changed) {
      this.invalidateIntradayNotifications();
      this.#intradayEvents.clear();
      this.intradayLegs.clear();
      // 换表隔离已发出的旧请求，迟到的回执不能覆盖新通道的发送锁。
      this.#intradayDelivery = new Map();
      for (const usage of this.#intradayBudget.values()) usage.pending = 0;
      this.lastScorecardRun = null;
      this.nextScanAt = Date.now();
      this.consecutiveFailures = 0;
      this.detectedHolidayDate = '';
      this.holidayProbeUntil = 0;
      this.staleDateStreak = 0;
      this.staleDateDay = '';
      this.lastError = '';
    }
    this.#modeSwitching = false;
  }

  /** 跟踪定时器已经发起的工作，退出时等待其完成。 */
  tick() {
    if (this.#stopping || this.#modeSwitching) return Promise.resolve();
    if (this.#ticks.size) return this.#ticks.values().next().value;
    const run = Promise.resolve().then(() => this.#executeTick()).finally(() => this.#ticks.delete(run));
    this.#ticks.add(run);
    return run;
  }

  async #executeTick() {
    if (this.#stopping || this.#modeSwitching || this.scanning || this.#planRuns.size) return;
    try {
      const now = Date.now();
      const settings = this.store.settings();
      const session = getMarketSession(now, this.effectiveHolidays(settings, now));

      // 1. 先检查 Cron 汇总任务（中长周期模式下切断旧盘面/轮动自动汇总，保留旧计划行供回退）
      if (!this.midLongAlerts) {
        const duePlan = this.store.duePlans(now)[0];
        if (duePlan) {
          await this.runCronPlan(duePlan, now);
          return;
        }
      }

      // 2. 非交易时段自动休眠沙盒释放 Chrome 内存（绝不关闭正在执行回测/雷达/单标扫描的活跃沙盒）
      const shouldScan = session.isTrading || settings.scanOutsideTradingHours;
      if (!shouldScan) {
        const isBusy = this.sandboxRuntime?.isBusy?.('eastmoney');
        if (this.sandboxRuntime && settings.autoSleepSandbox && !session.shouldKeepWarm && !this.sandboxRuntime.isManualOpen('eastmoney') && !isBusy) {
          await this.sandboxRuntime.sleepResident('eastmoney', { automatic: true });
        }
        return;
      }

      // 3. 若用户正在手动使用主沙盒 Chrome 登录，跳过本轮定时扫盘，不报错也不中断调度
      if (this.sandboxRuntime?.isManualOpen('eastmoney') && this.collector.marketMode !== 'gateway' &&
          this.collector.marketMode !== 'direct' && this.collector.gatewayReady !== true) {
        this.lastError = '主沙盒手动浏览器打开中，已暂停自动扫盘，关闭窗口后自动恢复';
        return;
      }

      // 4. 到达轮询间隔后执行盘中扫盘（加入 ±15% 随机抖动，消除机械周期指纹）
      if (now >= this.nextScanAt) {
        const baseMs = Math.max(10, Number(settings.scanIntervalSeconds || 30)) * 1000;
        const jitterFactor = 0.85 + Math.random() * 0.30;
        this.nextScanAt = now + Math.round(baseMs * jitterFactor);
        try {
          await this.scanNow({ trigger: 'scheduled' });
          this.consecutiveFailures = 0;
        } catch (error) {
          this.consecutiveFailures++;
          const backoffMs = Math.min(300_000, baseMs * (2 ** Math.min(this.consecutiveFailures, 4)));
          this.nextScanAt = Date.now() + backoffMs;
          const noticePart = this.lastError?.split('；').find(part => part.startsWith('持仓公告:'));
          this.lastError = `定时扫盘失败（${Math.round(backoffMs / 1000)}秒后重试）：${error?.message || error}${noticePart ? `；${noticePart}` : ''}`;
        }
      }
    } catch (error) {
      this.lastError = `调度循环异常：${error?.message || error}`;
    }
  }

  /** 手动和自动触发共用同一项正在运行的计划。 */
  runCronPlan(plan, nowMs = Date.now()) {
    const existing = this.#planRuns.get(plan.id);
    if (existing) return existing;
    if (this.#stopping) return Promise.reject(busyError('扫描服务正在退出'));
    if (this.#modeSwitching) return Promise.reject(busyError('正在切换行情通道，请稍后再试'));
    const run = Promise.resolve().then(() => this.#executeCronPlan(plan, nowMs))
      .finally(() => this.#planRuns.delete(plan.id));
    this.#planRuns.set(plan.id, run);
    return run;
  }

  /** 简报未覆盖的独立吊灯退出由逐条推送补齐。 */
  async #executeCronPlan(plan, nowMs) {
    const nextAt = plan.enabled ? nextCronTime(plan.cronExpression, nowMs) : null;
    if (!this.store.startPlanRun(plan, nextAt)) return this.store.plan(plan.id, { optional: true });
    const issues = [];
    const finish = (status, message) => this.store.markPlanRun(plan.id, { status, message: [message, ...issues].join('；') });
    try {
      const scan = await this.scanNow({ trigger: `cron:${plan.id}`, suppressPerSignalAlert: true }, ADMITTED_CRON);
      if (scan?.errors?.length) issues.push(planDataIssues('扫盘', scan.errors));
      const radar = await scanSectorRotationRadar(this.collector, this.store).catch(error => {
        issues.push(`轮动雷达未完成（${error.message}）`);
        return null;
      });
      const scorecard = await this.evaluateScorecard({ nowMs: this.collector.now?.() ?? nowMs })
        .catch(error => {
          issues.push(`复盘未完成（${error.message}）`);
          return null;
        });
      if (scorecard?.errors.length) issues.push(planDataIssues('复盘', scorecard.errors));
      if (!this.store.plan(plan.id, { optional: true })) return null;
      const channels = this.notifier.enabledChannels(this.store.settings());
      if (channels.length) {
        const { summary, sent, fallback, summaryError } = await this.#deliverPlanSummary(plan.label, scan?.targets ?? [], radar);
        if (fallback.failed.length) issues.push(`吊灯退出补发失败（${fallback.failed.join('；')}）`);
        if (fallback.deferred.length) issues.push(`吊灯退出补发等待重试（${fallback.deferred.join('；')}）`);
        if (summaryError) {
          finish(fallback.count ? 'partial' : 'failed', fallback.count
            ? `${summaryError}；已单独推送 ${fallback.count} 条吊灯退出` : summaryError);
        } else {
          if (radar && (summary.radar?.rankedCount ?? 0) < radar.poolSize) {
            issues.push(`轮动雷达仅核验 ${summary.radar?.rankedCount ?? 0}/${radar.poolSize} 只 ETF`);
          }
          if (sent.failed?.length) issues.push(`部分通道推送失败（${sent.failed.join('；')}）`);
          const recovery = fallback.count ? `；已单独推送 ${fallback.count} 条吊灯退出` : '';
          finish(issues.length ? 'partial' : 'succeeded', `已推送至 ${sent.channels.join('/')}${recovery}`);
        }
      } else {
        if (radar && radar.rankedCount < radar.poolSize) issues.push(`轮动雷达仅核验 ${radar.rankedCount}/${radar.poolSize} 只 ETF`);
        finish(issues.length ? 'partial' : 'skipped', '未启用任何推送通道');
      }
    } catch (error) {
      finish('failed', error.message);
    }
    return this.store.plan(plan.id, { optional: true });
  }

  /** 按通道实际发送的简报内容补发，仍经逐条信号的时效、版本及去重校验。 */
  async #deliverPlanSummary(label, scanned, radar) {
    let summary, sent;
    try {
      summary = this.summarySnapshots({ scanned, radar });
      sent = await this.#sendTrackedSummary(summary, label);
    } catch (error) {
      if (error.code !== 'summary_market_unavailable' && error.code !== 'notify_failed') throw error;
      const fallback = await this.#sendUncoveredExits(scanned, summary);
      return { fallback, summaryError: error.message };
    }
    return { summary, sent, fallback: await this.#fillSummaryCoverage(sent, summary, scanned) };
  }

  /** 即时简报和定时计划共用按实际送达内容补发的规则。 */
  async sendCurrentSummary(label) {
    const summary = this.summarySnapshots();
    const sent = await this.#sendTrackedSummary(summary, label);
    const { count, failed, deferred } = await this.#fillSummaryCoverage(sent, summary, []);
    return { ...sent, fallbackCount: count, fallbackFailed: failed, fallbackDeferred: deferred };
  }

  /** 发出简报前固化吊灯退出，避免在渠道回执返回前复用实时快照 ID。 */
  #sendTrackedSummary(summary, label) {
    for (const signal of summary.signals.filter(isChandelierExitSignal)) this.store.pinSignalToHistory(signal);
    return this.notifier.sendSummary(summary.market, summary.signals, label, summary.radar);
  }

  async #fillSummaryCoverage(sent, summary, scanned) {
    if (!sent.signalIdsByChannel) return { count: 0, failed: [], deferred: [] };
    const coverage = Object.entries(sent.signalIdsByChannel);
    const deliveredAt = Date.now();
    for (const signal of summary.signals.filter(isChandelierExitSignal)) {
      const deliveredChannels = coverage.filter(([, ids]) => ids.includes(signal.id)).map(([channel]) => channel);
      if (!deliveredChannels.length) continue;
      this.store.updateSignalEmail(signal.id, { emailed: true, deliveredChannels, deliveredAt,
        emailStatus: `已通过简报推送(${deliveredChannels.join('/')})` });
      if (!this.#isCurrentAutomaticSignal(signal)) continue;
      const positionKey = this.#alertPositionKey(signal.targetKey);
      for (const channel of deliveredChannels) this.#saveAlertDelivery(signal, channel, positionKey, deliveredAt);
    }
    return await this.#sendUncoveredExits(scanned, summary, coverage);
  }

  /** 同一标的优先用简报生成时重新核验的信号，补发只走尚未覆盖的通道。 */
  async #sendUncoveredExits(scanned, summary, coverage) {
    const latest = new Map([...scanned, ...(summary?.signals ?? [])].filter(Boolean).map(signal => [signal.targetKey, signal]));
    const fallback = { count: 0, failed: [], deferred: [] };
    for (const signal of [...latest.values()].filter(isChandelierExitSignal)) {
      const channels = coverage?.filter(([, ids]) => !ids.includes(signal.id)).map(([channel]) => channel);
      if (channels?.length === 0) continue;
      const delivery = await this.#queueAlert(signal, null, { channels });
      if (delivery.delivered.length) fallback.count++;
      fallback.failed.push(...delivery.failed.map(error => `${signal.targetName} ${error}`));
      fallback.deferred.push(...delivery.deferred.map(channel => `${signal.targetName} ${channel}`));
    }
    return fallback;
  }

  /** 执行完整扫描。手动复核可等待定时扫描结束，并与其他手动请求合用一轮。 */
  async scanNow({ trigger = 'manual', suppressPerSignalAlert = false } = {}, admitted) {
    const manual = trigger === 'manual' || trigger === 'tray';
    for (;;) {
      if (this.#stopping && admitted !== ADMITTED_CRON) throw busyError('扫描服务正在退出');
      if (this.#modeSwitching) throw busyError('正在切换行情通道，请稍后再试');
      if (!this.currentRun) break;
      const needsArchiveRetry = manual && this.lastTrigger === 'scheduled';
      const needsQuietScan = suppressPerSignalAlert && !this.currentRunSuppressesAlerts;
      if (!needsArchiveRetry && !needsQuietScan) return await this.currentRun;
      await this.currentRun.catch(() => {});
    }
    this.scanning = true;
    this.lastTrigger = trigger;
    this.currentRunSuppressesAlerts = suppressPerSignalAlert;
    const run = this._executeScan({ trigger, suppressPerSignalAlert });
    this.currentRun = run;
    try {
      return await run;
    } finally {
      this.scanning = false;
      this.currentRun = null;
    }
  }

  /** 已暂停的标的不会从旧快照回流到本次简报。 */
  summarySnapshots(options) {
    const now = this.collector.now?.() ?? Date.now();
    const pause = this.#marketPauseReason(this.store.settings(), now);
    if (pause) {
      throw new AppError(`大盘行情未核验，已暂停简报。${pause}`, { status: 409, code: 'summary_market_unavailable' });
    }
    return this.store.summarySnapshots({ now, ...options, requireMarket: true, pausedTargets: this.targetDataErrors });
  }

  /** 大盘和个股分别处理采集失败，个股保护线仍按自身的已核验行情运行。 */
  async _executeScan({ trigger, suppressPerSignalAlert }) {
    const scanStartedAt = performance.timeOrigin + performance.now();
    const settings = this.store.settings();
    const forceHistory = trigger === 'manual' || trigger === 'tray';
    const results = { market: null, targets: [], alertsSent: 0, errors: [] };
    let marketFailure = null;
    let staleMarketDate;

    try {
      staleMarketDate = await this.#scanMarket(results, settings, { trigger, scanStartedAt, forceHistory, suppressPerSignalAlert });
    } catch (error) {
      marketFailure = error;
      const verificationRequired = error.code === MARKET_VERIFICATION_REQUIRED;
      if (!results.market) {
        this.#setScanPause('MARKET', `大盘行情不可用：${error.message}`, scanStartedAt, { verificationRequired });
      }
      results.errors.push({ target: '大盘', error: error.message, verificationRequired });
      if (this.collector.marketMode !== 'simple') {
        this.store.updateSandboxStatus('eastmoney', `error: ${error.message.slice(0, 60)}`);
      }
    }

    const usableTargets = await this.#scanTargets(results, settings, {
      forceHistory, suppressPerSignalAlert, independentOnly: Boolean(marketFailure && !results.market),
      deferArchiveRetry: trigger === 'scheduled'
    });
    if (this.midLongAlerts && !suppressPerSignalAlert && typeof this.collector.collectAnnouncements === 'function') {
      const noticeRes = await this.holdingAlerts.checkHoldingAnnouncements(
        item => this.collector.collectAnnouncements(item),
        { settings, now: this.collector.now?.() ?? Date.now() }
      );
      results.alertsSent += noticeRes.delivered;
      if (noticeRes.errors.length) {
        const sample = noticeRes.errors.slice(0, 2).map(e => `${e.target}: ${e.error}`).join('；');
        const suffix = noticeRes.errors.length > 2 ? ` 等 ${noticeRes.errors.length} 只` : '';
        results.errors.push({ target: '持仓公告', error: `公告采集异常（${sample}${suffix}）` });
      }
    }
    if (staleMarketDate) await this.#checkSuspectedHoliday(staleMarketDate, results, settings);
    this.lastScanAt = new Date().toISOString();
    this.lastError = results.errors.map(({ target, error }) => `${target}: ${error}`).join('；');
    // 两个采集阶段都没有可用决策时，交回调度器按整轮失败退避。
    if (marketFailure && !usableTargets) throw marketFailure;
    return results;
  }

  /** 发布通过核验的大盘观测，维护陈旧数据退避和看板暂停状态。 */
  async #scanMarket(results, settings, { trigger, scanStartedAt, forceHistory, suppressPerSignalAlert }) {
    const started = this.collector.now?.() ?? Date.now();
    const session = getMarketSession(started, this.effectiveHolidays(settings, started));
    const overview = await this.collector.collectMarketOverview();
    if (overview.marketDateSource === 'live_quote' && overview.marketDate === session.time.dateStr && !overview.quoteUnverified) {
      this.staleDateStreak = 0;
      this.staleDateDay = session.time.dateStr;
      if (this.detectedHolidayDate && this.nextScanAt === this.holidayProbeUntil) this.nextScanAt = Date.now();
      this.detectedHolidayDate = '';
      this.holidayProbeUntil = 0;
    }

    // 记录大盘日期落后，是否进入疑似休市探活由本轮个股结果共同决定。
    if (
      trigger === 'scheduled' &&
      session.isTrading &&
      !session.isPreOpen &&
      session.time.minutesOfDay >= 576 &&
      overview.marketDateSource === 'live_quote' &&
      overview.marketDate
    ) {
      if (overview.marketDate < session.time.dateStr) {
        if (this.staleDateDay !== session.time.dateStr) {
          this.staleDateDay = session.time.dateStr;
          this.staleDateStreak = 1;
        } else {
          this.staleDateStreak++;
        }
        this.#setScanPause('MARKET', '大盘报价日期落后，已暂停实时决策', scanStartedAt);
        results.errors.push({ target: '大盘', error: this.marketDataError });
        return session.time.dateStr;
      }
      this.staleDateStreak = 0;
      this.staleDateDay = session.time.dateStr;
      this.detectedHolidayDate = '';
      this.holidayProbeUntil = 0;
    }

    const now = this.collector.now?.() ?? Date.now();
    const holidays = parseHolidays(settings.holidays);
    if (!overview.marketDataError && !this.store.acceptsMarketHistoryRevision('sh000001', overview.marketHistoryRevision,
      overview.marketHistoryLastDate, now, holidays)) {
      overview.marketDataError = '大盘日 K 已更新或失效，请重新扫盘';
    }
    const dependencies = marketDecisionDependencies(overview);
    if (!overview.marketDataError && !quoteDependenciesCurrent(dependencies, now, holidays)) {
      overview.marketDataError = '大盘评分依赖的行情已过期或未核验，请重新扫盘';
    }
    const candidate = analyzeMarket(overview, settings);
    candidate.levels.marketRegimeBars = overview.shKline?.length ?? 0;
    candidate.levels.scanSession = this.#scanSession;
    candidate.levels.scanStartedAt = scanStartedAt;
    candidate.levels.quoteDependencies = dependencies;
    candidate.levels.decisionSettingsKey = this.#currentDecisionKey(settings);
    const { accepted, signal: marketSignal } = this.store.recordMarketObservation({
      capturedAt: overview.capturedAt,
      sessionPhase: session.phase,
      score: candidate.score,
      action: candidate.action,
      summary: candidate.summary,
      payload: {
        marketDate: overview.marketDate,
        quoteUnverified: Boolean(overview.quoteUnverified),
        indices: overview.indices,
        breadth: overview.breadth,
        totalAmount: overview.totalAmount,
        sectorQuoteVerified: overview.sectorQuoteVerified === true,
        topSectors: overview.topSectors,
        bottomSectors: overview.bottomSectors,
        signal: candidate
      }
    }, { forceHistory, now, holidays });

    const marketPause = candidate.levels.dataPausedReason ||
      this.#marketSnapshotPauseReason(settings, this.collector.now?.() ?? Date.now()) || (marketSignal ? '' : '暂无可核验的大盘快照');
    this.#setScanPause('MARKET', marketPause, scanStartedAt);
    if (this.marketDataError) results.errors.push({ target: '大盘', error: this.marketDataError });
    results.market = marketSignal;
    if (accepted && !marketPause && !this.marketDataError) this.marketIntel?.observe(overview, marketSignal);
    if (accepted && await this.maybeAlert(marketSignal, marketSignal, { suppressPerSignalAlert })) results.alertsSent++;
  }

  /** 连续大盘报价落后且个股也没有当日成交证据时，才进入疑似休市退避。 */
  async #checkSuspectedHoliday(date, results, settings) {
    const now = this.collector.now?.() ?? Date.now();
    const holidays = parseHolidays(settings.holidays);
    if (results.targets.some(({ levels, price }) => levels.quoteDate === date &&
        !levels.quoteTradePending && isMarketQuoteCurrent({ ...levels, price }, now, holidays))) {
      this.staleDateStreak = 0;
      this.detectedHolidayDate = '';
      this.holidayProbeUntil = 0;
      return;
    }
    if (this.staleDateStreak < 3) return;
    this.detectedHolidayDate = date;
    this.holidayProbeUntil = Date.now() + 15 * 60_000;
    this.nextScanAt = this.holidayProbeUntil;
    results.errors[0].error += '，连续 3 次未核验到当日成交，疑似休市，将于 15 分钟后复核';
    if (this.sandboxRuntime && settings.autoSleepSandbox && !this.sandboxRuntime.isManualOpen('eastmoney') && !this.sandboxRuntime.isBusy?.('eastmoney')) {
      await this.sandboxRuntime.sleepResident('eastmoney', { automatic: true });
    }
  }

  /** 大盘采集整体失败时只执行能独立工作的持仓风控，自动扫盘的远端重试由行情层控制。 */
  async #scanTargets(results, settings, { forceHistory, suppressPerSignalAlert, independentOnly, deferArchiveRetry }) {
    const activeTargets = this.store.listWatchlist().filter(w => w.enabled && isSupportedTradingCode(w) &&
      (!independentOnly || (w.positionStatus === 'holding' && (
        w.preferredStrategy === 'atr_vol_trend' ||
        (this.midLongAlerts && (w.stopLossPrice > 0 || w.targetSellPrice > 0))
      ))));
    if (!activeTargets.length) return 0;
    let usableTargets = 0;
    const batchStartedAt = performance.timeOrigin + performance.now();
    const [quoteMap] = await Promise.all([
      typeof this.collector.collectBatchQuotes === 'function'
        ? this.collector.collectBatchQuotes(activeTargets).catch(() => new Map())
        : Promise.resolve(new Map()),
      typeof this.collector.prefetchDailyHistory === 'function'
        ? this.collector.prefetchDailyHistory(activeTargets, { limit: 262 }).catch(() => 0)
        : Promise.resolve(0)
    ]);

    for (const target of activeTargets) {
      const prefetchedQuote = quoteMap.get(target.tencentCode) || null;
      const scanStartedAt = prefetchedQuote ? batchStartedAt : performance.timeOrigin + performance.now();
      try {
        const item = isTradableSymbol(target) ? target : await this.#refreshTargetEligibility(target, prefetchedQuote, settings);
        const bundle = await this.collector.collectTargetBundle(item, prefetchedQuote, { deferArchiveRetry });
        const { signal, sent, pausedReason } = await this.#evaluateAndRecordTarget(item, { ...bundle, scanStartedAt }, results.market, settings, {
          forceHistory, suppressPerSignalAlert
        });
        if (pausedReason) results.errors.push({ target: `${item.name}(${item.code})`,
          error: bundle.dailyKlineError ? `日K采集失败：${bundle.dailyKlineError}` : pausedReason,
          verificationRequired: Boolean(bundle.verificationRequired) });
        else usableTargets++;
        if (sent) results.alertsSent++;
        results.targets.push(signal);
      } catch (err) {
        const verificationRequired = err.code === MARKET_VERIFICATION_REQUIRED;
        if (err.code === 'data_unavailable' || verificationRequired) {
          this.#setScanPause(target.secid, err.message, scanStartedAt, { item: target, verificationRequired });
        }
        results.errors.push({ target: `${target.name}(${target.code})`, error: err.message, verificationRequired });
      }
    }
    return usableTargets;
  }

  /** 单独扫描指定自选标的。 */
  async scanSingleTarget(watchId) {
    if (this.#stopping) throw busyError('扫描服务正在退出');
    if (this.#modeSwitching) throw busyError('正在切换行情通道，请稍后再试');
    const run = this.#scanSingleTarget(watchId);
    this.#singleRuns.add(run);
    try {
      return await run;
    } finally {
      this.#singleRuns.delete(run);
    }
  }

  /** 对名称受限的标的先核验最新名称，持仓或监控状态并发更新时丢弃本次观察。 */
  async #refreshTargetEligibility(item, prefetchedQuote, settings) {
    if (!isSupportedTradingCode(item)) requireTradableSymbol(item);
    const quote = await this.collector.collectTargetName(item, prefetchedQuote);
    const now = this.collector.now?.() ?? Date.now();
    if (!quote?.name?.trim() || !isMarketQuoteCurrent(quote, now, parseHolidays(settings.holidays))) {
      throw new AppError('暂无已核验的最新证券名称，标的继续暂停', { code: 'data_unavailable', status: 409 });
    }
    const current = this.store.watchItem(item.id);
    if (current.decisionRevision !== item.decisionRevision) {
      throw busyError('核验名称期间持仓或监控状态已变更，请再次扫描');
    }
    this.#archive(db => db.observeName(current, this.store.activeSourceDomain, quote));
    this.store.updateWatchName(item.secid, quote.name);
    const refreshed = this.store.watchItem(item.id);
    if (!isTradableSymbol(refreshed)) {
      throw new AppError('标的仍为 ST 或退市股票，已暂停扫描与推送', { code: 'data_unavailable', status: 409 });
    }
    return refreshed;
  }

  /** 手动单标与全量扫描使用相同的资格门禁和快照核验。 */
  async #scanSingleTarget(watchId) {
    const scanStartedAt = performance.timeOrigin + performance.now();
    const target = this.store.watchItem(watchId);
    const settings = this.store.settings();
    let item = target;
    let bundle;
    try {
      if (!isTradableSymbol(item)) item = await this.#refreshTargetEligibility(item, null, settings);
      if (!item.enabled) throw busyError('标的已停用，请先启用监控');
      bundle = await this.collector.collectTargetBundle(item);
    } catch (error) {
      const verificationRequired = error.code === MARKET_VERIFICATION_REQUIRED;
      if (error.code === 'data_unavailable' || verificationRequired) {
        this.#setScanPause(target.secid, error.message, scanStartedAt, { item: target, verificationRequired });
      }
      throw error;
    }
    const market = this.store.latestMarketSnapshot()?.payload;
    const marketSignal = market?.signal && {
      ...market.signal, levels: { ...market.signal.levels, quoteDependencies: marketSnapshotDependencies(market) }
    };
    const { signal } = await this.#evaluateAndRecordTarget(item, { ...bundle, scanStartedAt }, marketSignal, settings, {
      forceHistory: true
    });
    return signal;
  }

  /** 共享自选扫描流程。个股保护线和综合评分分别使用各自已核验的行情。 */
  async #evaluateAndRecordTarget(item, bundle, marketSignal, settings, {
    forceHistory, suppressPerSignalAlert
  }) {
    if (bundle.hithinkEpoch != null) this.collector.hithinkClient.assertEpoch(bundle.hithinkEpoch);
    const settingsKey = this.#currentDecisionKey(settings);
    const holidays = parseHolidays(settings.holidays);
    const now = this.collector.now?.() ?? Date.now();
    const benchmark = this.store.readMarketHistory('sh000001');
    const calendar = tradingDateEvidence(benchmark?.valid ? benchmark.raw : [], holidays);
    const current = this.store.watchItem(item.id);
    if (!current?.enabled || current.decisionRevision !== item.decisionRevision) {
      throw busyError('采集期间持仓或监控状态已变更，请再次扫描');
    }
    const positionStartedAt = positionBasisTimestamp(current);
    const quote = bundle.quote;
    // 午休、收盘和周末允许展示最近报价，登记前报价不推进新持仓风控。
    const positionQuotePending = Boolean(positionStartedAt && (
      (quote?.quoteObservedAt != null && quote.quoteObservedAt < Date.parse(positionStartedAt)) ||
      (quote?.quoteDate && quote.quoteDate < toShanghaiDateStr(positionStartedAt))
    ));
    const latest = this.store.getLatestSnapshot(current.secid);
    const quoteUnverified = Boolean(bundle.quoteUnverified);
    const quoteTradePending = isQuoteTradePending(quote);
    const checkedBundle = { ...bundle, quoteUnverified, quoteTradePending, positionQuotePending };
    checkedBundle.chandelierDisputeDate = this.store.chandelierUnverifiedDate(current, quote?.quoteDate, holidays, bundle.marketHistorySourceDomain);
    const auxiliaryQuotes = bundle.quoteDependencies ?? [];
    const auxiliaryPause = quoteDependenciesCurrent(auxiliaryQuotes, now, holidays) ? '' : '个股评分依赖的行情已过期，请重新扫描';
    const isAtrStyle = current.preferredStrategy === 'atr_vol_trend';
    const style = bundle.styleBenchmark;
    const styleLevels = {
      effectiveStyleBenchmarkCode: style?.effectiveCode, styleBenchmarkHistoryRevision: style?.priceRevision,
      styleBenchmarkLastDate: style?.lastDate
    };
    if (isAtrStyle && (!style?.available || !this.store.acceptsStyleSignalHistory(current.secid, styleLevels, now, holidays))) {
      checkedBundle.styleBenchmark = null;
      checkedBundle.styleDataError = '风格基准日 K 未通过双源核验，已暂停依赖风格的决策';
    }
    const localPause = targetDataPauseReason(checkedBundle);
    // 最近定稿柱的成交事实是所有当下策略的共同输入，价格通过核验也不能越过未决成交冲突。
    const finalized = this.store.readMarketHistory(current.tencentCode)?.raw.at(-1);
    const tradeConflictDate = finalized?.volumeConflict && finalized.date === bundle.marketHistoryLastDate ? finalized.date : null;
    checkedBundle.marketDataError = this.#marketPauseReason(settings, now) || auxiliaryPause;
    const observation = { targetKey: current.secid, price: quote?.price, capturedAt: bundle.capturedAt,
      levels: { quoteDate: quote?.quoteDate, quoteObservedAt: quote?.quoteObservedAt, scanStartedAt: bundle.scanStartedAt,
        scanSession: this.#scanSession, quoteUnverified, dataPausedReason: localPause,
        marketHistoryRevision: bundle.marketHistoryRevision, marketHistoryLastDate: bundle.marketHistoryLastDate } };
    const pause = this.scanPauses.get(item.secid);
    if (pause?.watchId === item.id && pause.startedAt > bundle.scanStartedAt) {
      throw busyError('已有更新的行情检查结果，请再次扫描');
    }
    if (!this.store.acceptsSignalObservation(observation, latest, { now, holidays })) {
      if (localPause) {
        this.#setScanPause(item.secid, localPause, bundle.scanStartedAt, { item, verificationRequired: bundle.verificationRequired });
      }
      const pausedReason = localPause || this.#targetSignalPauseReason(latest, settings, now, holidays);
      const diagnostic = { ...observation, targetName: item.name, targetKind: item.kind };
      return { signal: pausedReason ? pausedTargetSignal(diagnostic, pausedReason, bundle.verificationRequired) : latest,
        sent: false, pausedReason };
    }
    // 已被采集层暂停的快照可记录诊断。拟用于决策的报价必须在每个写入点仍有效。
    const requireCurrentQuote = () => {
      const checkedAt = this.collector.now?.() ?? Date.now();
      if (quoteUnverified || isMarketQuoteCurrent(quote, checkedAt, holidays)) return checkedAt;
      const message = '报价已过期或缺少观测时间，请重新扫描';
      this.#setScanPause(item.secid, message, bundle.scanStartedAt, { item });
      throw new AppError(message, { code: 'data_unavailable', status: 409 });
    };
    requireCurrentQuote();
    if (!quoteUnverified) this.#archive(db => db.observeName(current, this.store.activeSourceDomain, quote));
    if (!quoteUnverified && quote.name && quote.name !== current.name) this.store.updateWatchName(current.secid, quote.name);
    const watchItem = this.store.watchItem(current.id);
    if (!isTradableSymbol(watchItem)) {
      const message = '标的已变为 ST 或退市股票，已暂停扫描与推送';
      this.#setScanPause(item.secid, message, bundle.scanStartedAt, { item });
      throw new AppError(message, { code: 'data_unavailable', status: 409 });
    }
    if (!localPause && !this.store.acceptsSignalHistory(observation, current.tencentCode, now, holidays)) {
      throw busyError('采集期间历史行情已更新，请再次扫描');
    }
    let riskItem = watchItem;
    let holdingRisk = null;
    let chandelierState = null;
    if (watchItem.positionStatus === 'holding' && !localPause && (isAtrStyle || !checkedBundle.marketDataError)) {
      requireCurrentQuote();
      if (!tradeConflictDate) {
        riskItem = this.store.restoreWatchPeakPrice(watchItem, bundle.holdingPeakEvidence);
        holdingRisk = evaluateHoldingRisk(riskItem, quote);
      }
      if (isAtrStyle) {
        const isEntryDay = toShanghaiDateStr(positionStartedAt) === quote.quoteDate && !positionQuotePending;
        const chandelierItem = isEntryDay
          ? { ...riskItem, entryDayPeak: Math.max(riskItem.entryDayPeak ?? 0, holdingRisk?.peakAtEntryBasis ?? 0) }
          : riskItem;
        const currentHistoryRevision = bundle.marketHistoryRevision != null
          ? `${bundle.marketHistorySourceDomain ?? 'sandbox'}:${bundle.marketHistoryRevision}`
          : null;
        chandelierState = evaluateLiveChandelierState({
          item: chandelierItem,
          verifiedBars: bundle.chandelierDailyKline ?? [],
          calendarDates: (benchmark?.valid ? benchmark.raw : []).map(bar => bar.date),
          holidays,
          tradingCosts: settings.tradingCosts,
          currentHistoryRevision,
          nowMs: now
        });
      }
    }
    const currentMarket = !checkedBundle.marketDataError && marketSignal &&
      this.store.acceptsSignalQuote(marketSignal, now, holidays) &&
      this.store.acceptsSignalHistory(marketSignal, 'sh000001', now, holidays)
      ? marketSignalForTarget(marketSignal, bundle, settings, holidays) : null;
    const benchmarkQuote = this.store.latestMarketSnapshot()?.payload.indices?.find(index => index.secid === '1.000001');
    const benchmarkView = currentMarket && benchmarkQuote && alignLatestDailyBar(benchmark.raw, benchmarkQuote, { kind: 'index' });
    const signal = analyzeTarget({ ...checkedBundle, tradeConflictDate, watchItem: riskItem, holdingRisk, chandelierState, positionCalendar: calendar },
      currentMarket, settings, benchmarkView?.aligned ? {
        shKline: benchmarkView.bars,
        finalizedDailyBars: benchmark.raw.at(-1)?.date === benchmarkQuote.quoteDate ? benchmark.raw : []
      } : null);
    const independentExit = isChandelierExitSignal(signal);
    const decisionMarket = independentExit ? null : currentMarket;
    // 复核可能发生在之后的交易日，量化输入随信号一同归档。
    signal.levels.reviewEvidence = {
      volumeRatio: signal.metrics.volumeRatio,
      turnoverRate: signal.metrics.turnoverRate,
      market: decisionMarket ? { action: decisionMarket.action, score: decisionMarket.score,
        quoteObservedAt: decisionMarket.levels.quoteObservedAt } : null
    };
    if (current.positionStatus === 'holding' && !signal.levels.dataPausedReason && !independentExit)
      signal.levels.intradayEvidence = intradayEvidence(current, checkedBundle, signal);
    signal.levels.watchId = watchItem.id;
    signal.levels.scanSession = this.#scanSession;
    signal.levels.decisionRevision = watchItem.decisionRevision;
    signal.levels.marketHistoryRevision = bundle.marketHistoryRevision;
    signal.levels.marketHistoryLastDate = bundle.marketHistoryLastDate;
    signal.levels.quoteDependencies = independentExit ? [] : auxiliaryQuotes.concat(decisionMarket?.levels.quoteDependencies ?? []);
    if (decisionMarket) {
      signal.levels.benchmarkHistoryRevision = decisionMarket.levels.marketHistoryRevision;
      signal.levels.benchmarkHistoryLastDate = decisionMarket.levels.marketHistoryLastDate;
    }
    signal.levels.verificationRequired = Boolean(bundle.verificationRequired);
    signal.levels.quoteUnverified = quoteUnverified;
    signal.levels.quoteTradePending = quoteTradePending;
    signal.levels.positionQuotePending = positionQuotePending;
    signal.levels.decisionSettingsKey = settingsKey;
    const recordedAt = requireCurrentQuote();
    const decisionPause = signal.levels.dataPausedReason;
    if (!decisionPause && !this.store.acceptsSignalHistory(signal, current.tencentCode, recordedAt, holidays)) {
      throw busyError('落库前历史行情已更新，请再次扫描');
    }
    if (chandelierState?.persist) this.store.updateWatchChandelierState(current.id, chandelierState.persist);
    if (holdingRisk && !positionQuotePending) {
      this.store.updateWatchPeakPrice(current.id, holdingRisk.peakAtEntryBasis, toShanghaiDateStr(positionStartedAt) === quote.quoteDate);
    }
    const saved = this.store.recordSignal(signal, { forceHistory, now: recordedAt, holidays });
    const targetPause = localPause || ((tradeConflictDate || chandelierState?.gapReason) ? decisionPause : '') || (!independentExit &&
      (auxiliaryPause || (decisionPause === checkedBundle.styleDataError ? decisionPause : '')));
    this.#setScanPause(item.secid, targetPause, bundle.scanStartedAt, { item, verificationRequired: bundle.verificationRequired });
    if (!quoteUnverified) this.#archive(db => db.observeOpen(current.tencentCode, this.store.activeSourceDomain, quote, recordedAt));
    if (decisionPause) {
      this.invalidateIntradayNotifications(current.id);
      let riskSent = false;
      // 大盘/风格暂停或仅存在吊灯长窗争议时，只要个股具备有效报价、无除权待核与最近定稿日线，手设止损/目标卖价与吊灯定稿安全侧复位仍独立评估。
      const holdingAlertReady = !quoteUnverified && !quoteTradePending && !positionQuotePending &&
        !bundle.dailyKlineError && !bundle.marketHistoryInvalidated && bundle.dailyKlineAligned !== false &&
        !bundle.valuationPauseReason && !watchItem.pendingValuationRebaseDate && !tradeConflictDate;
      if (this.midLongAlerts && holdingAlertReady && current.positionStatus === 'holding') {
        const riskRes = await this.holdingAlerts.evaluateAndDispatchPriceAlerts({
          item: watchItem, quote, signal: saved ?? signal, bundle: { ...checkedBundle, tradeConflictDate }, settings, holidays,
          now: recordedAt, suppress: suppressPerSignalAlert
        });
        riskSent = riskRes.delivered.length > 0;
      }
      const recorded = saved?.levels?.scanSession === this.#scanSession && saved.levels.scanStartedAt === bundle.scanStartedAt;
      return { signal: pausedTargetSignal(recorded ? saved : signal, decisionPause, bundle.verificationRequired),
        sent: riskSent, pausedReason: decisionPause };
    }
    if (this.midLongAlerts) {
      const riskRes = await this.holdingAlerts.evaluateAndDispatchPriceAlerts({
        item: watchItem, quote, signal: saved, bundle: { ...checkedBundle, tradeConflictDate }, settings, holidays,
        now: recordedAt, suppress: suppressPerSignalAlert
      });
      return { signal: this.store.getSignal(saved.id) ?? saved, sent: riskRes.delivered.length > 0, pausedReason: '' };
    }
    const observedEvent = saved && current.positionStatus === 'holding'
      ? this.#observeIntraday(current, saved, this.collector.now?.() ?? Date.now()) : null;
    const wave = await this.#queueAlert(saved, decisionMarket, { suppressPerSignalAlert });
    const independentSent = observedEvent && await this.notifyIntraday(saved, { suppressPerSignalAlert, wave, observedEvent });
    const sent = wave.delivered.length > 0 || Boolean(independentSent);
    return { signal: this.store.getSignal(saved.id) ?? saved, sent, pausedReason: '' };
  }

  /** 行情等待期间配置变更时，本轮旧判断不落库。 */
  #currentDecisionKey(settings) {
    const key = decisionSettingsKey(settings);
    if (!key || key !== decisionSettingsKey(this.store.settings())) {
      throw busyError('采集期间决策设置已变更，请再次扫描');
    }
    return key;
  }

  /**
   * 对已有信号手动触发一次 AI 大模型二次复核：
   * - 发起复核前先将该信号版本固化到不可变历史表 signals，确保复核结果严格绑定发起时的信号版本（原价/原动作）；
   * - 即使复核耗时期间该标的切出了反向新信号（如买→卖），也绝不把旧买单复核写到新卖单上，更不覆盖新卖单的推送状态。
   */
  async reviewSignalNow(signalId) {
    const signal = this.store.getSignal(signalId);
    if (!signal) throw new AppError('信号记录不存在', { status: 404, code: 'not_found' });
    const settings = this.store.settings();
    if (!settings.llm?.enabled || !settings.llm.apiKey) throw new AppError('请先在系统设置中启用并配置大模型 API Key');
    const requireReviewable = holidays => {
      if (this.canReviewSignal(signal, parseHolidays(holidays))) return;
      throw new AppError('该信号的行情未核验、已暂停或已更新，无法进行 AI 复核', { status: 409, code: 'signal_review_unavailable' });
    };
    requireReviewable(settings.holidays);
    this.store.pinSignalToHistory(signal);
    const review = await this.#reviewOriginalSignal(signal, settings.llm);
    if (!review) throw new AppError('请先在系统设置中配置大模型接口及模型');
    if (review.failed) throw new AppError(review.summary, { status: 502, code: 'llm_review_failed' });
    requireReviewable(this.store.settings().holidays);
    const updated = this.store.attachSignalReview(signal.id, review, signal.action);
    if (!updated) throw new Error('AI 复核结果写入失败，请刷新后重试');
    return updated;
  }

  /** 历史复核核对生成时点的报价及仍有效的日 K 版本。没有日 K 凭证的旧记录沿用报价门禁。 */
  canReviewSignal(signal, holidays) {
    const capturedAt = Date.parse(signal.capturedAt);
    if (!Number.isFinite(capturedAt) ||
        !this.store.acceptsSignalQuote(signal, capturedAt, holidays, { allowLegacyObservation: true })) return false;
    const levels = signal.levels ?? {};
    if ([levels.marketHistoryRevision, levels.marketHistoryLastDate, levels.benchmarkHistoryRevision,
      levels.styleBenchmarkHistoryRevision].every(value => value == null)) return true;
    const key = signal.targetKey;
    const symbol = key === 'MARKET' ? 'sh000001' : /^[01]\.\d{6}$/.test(key) ? normalizeSymbol(key).tencentCode : null;
    return Boolean(symbol && this.store.acceptsSignalHistory(signal, symbol, capturedAt, holidays, { allowAdvancedLastDate: true }));
  }

  /** 只使用生成该信号时保存的大盘评分，旧信号缺少证据时省略大盘上下文。 */
  #reviewOriginalSignal(signal, llmSettings) {
    return this.llmReviewer(signal, signal.levels?.reviewEvidence?.market ?? null, llmSettings);
  }

  /** 普通扫盘只统计送达，简报补发使用同一队列的逐通道结果。 */
  async maybeAlert(signal, marketSignal, options) {
    return (await this.#queueAlert(signal, marketSignal, options)).delivered.length > 0;
  }

  /** 同一标的按到达顺序观察信号并提交推送结果。 */
  async #queueAlert(signal, marketSignal, { suppressPerSignalAlert = false, channels } = {}) {
    if (this.midLongAlerts) return NO_ALERT_DELIVERY;
    const key = signal.targetKey;
    const previous = this.#alertRuns.get(key);
    const execute = () => {
      if (!this.#isCurrentAutomaticSignal(signal)) return NO_ALERT_DELIVERY;
      const positionKey = this.#alertPositionKey(key);
      if (!suppressPerSignalAlert) return this.#sendAlert(signal, marketSignal, channels, positionKey);
      for (const channel of enabledNotificationChannels(this.store.settings())) {
        this.store.recordObservedAction(key, signal.action, signal.score, channel, positionKey);
      }
      return NO_ALERT_DELIVERY;
    };
    const run = previous ? previous.catch(() => {}).then(execute) : Promise.resolve(execute());
    this.#alertRuns.set(key, run);
    try {
      return await run;
    } finally {
      if (this.#alertRuns.get(key) === run) this.#alertRuns.delete(key);
    }
  }

  /** 发送历史列表中的信号前也核对当前实时状态。 */
  assertSignalAvailable(signal) {
    const now = this.collector.now?.() ?? Date.now();
    const settings = this.store.settings();
    const holidays = parseHolidays(settings.holidays);
    const reason = this.#targetSignalPauseReason(signal, settings, now, holidays) ||
      (signal.levels?.quoteObservedAt == null ? '信号缺少可核验的报价时间，请重新扫描' : '') ||
      (!this.store.isCurrentSignal(signal) ? '已有更新的信号，请重新扫描' : '');
    if (reason) throw new AppError(`行情判断已暂停推送。${reason}`, { status: 409, code: 'data_unavailable' });
  }

  /** 账本写入前，用服务端时钟核对自动填入的那一条实时报价。 */
  assertPositionPrefillAvailable(item, { signalId, quoteObservedAt, price }, now = this.collector.now?.() ?? Date.now()) {
    const signal = this.store.getLatestSnapshot(item.secid);
    const settings = this.store.settings();
    const holidays = parseHolidays(settings.holidays);
    if (!signal || signal.id !== signalId || signal.levels?.watchId !== item.id ||
        signal.levels.quoteObservedAt !== quoteObservedAt || !(price > 0) || signal.price !== price ||
        this.targetDataErrors.has(item.secid) || this.#marketPauseReason(settings, now) ||
        this.#signalPauseReason(signal, settings, now, holidays)) {
      throw new AppError('参考行情已更新、过期或暂停，请填写实际成交价。', { status: 409, code: 'position_prefill_expired' });
    }
  }

  /** 展示和推送都从报价、持仓及设置的实际版本判定信号是否有效。 */
  #signalPauseReason(signal, settings, now, holidays) {
    const levels = signal.levels;
    if (levels?.dataPausedReason) return levels.dataPausedReason;
    if (!this.store.acceptsSignalQuote(signal, now, holidays)) return '报价已过期或未核验，请重新扫描';
    if (!this.store.acceptsDecisionSettings(signal, decisionSettingsKey(settings))) return '决策设置已变更，请重新扫描';
    if (signal.targetKey === 'MARKET') return this.store.acceptsSignalHistory(signal, 'sh000001', now, holidays)
      ? '' : '大盘日 K 已更新或失效，请重新扫盘';
    if (!levels?.watchId) return '信号缺少自选版本，请重新扫描';
    const item = this.store.findWatchBySecid(signal.targetKey);
    if (item?.id !== levels.watchId || !item.enabled || !isTradableSymbol(item) || item.decisionRevision !== levels.decisionRevision) {
      return '持仓或监控状态已变更，请重新扫描';
    }
    if (!this.store.acceptsSignalHistory(signal, item.tencentCode, now, holidays)) {
      return '历史行情已更新或失效，请重新扫描';
    }
    if (!isChandelierExitSignal(signal) && item.preferredStrategy === 'atr_vol_trend' &&
        (levels.styleBenchmarkConfig ?? 'auto') !== (item.benchmarkCode ?? 'auto')) {
      return '风格基准配置已变更，请重新扫描';
    }
    return '';
  }

  /** 大盘暂停只影响依赖大盘评分的信号，个股报价、持仓和日线版本仍对所有退出生效。 */
  #targetSignalPauseReason(signal, settings, now, holidays) {
    return this.targetDataErrors.get(signal.targetKey) ||
      (!isChandelierExitSignal(signal) && this.#marketPauseReason(settings, now)) ||
      this.#signalPauseReason(signal, settings, now, holidays);
  }

  /** 排队及 AI 复核期间，旧观察也不能覆盖更新的信号。 */
  #isCurrentAutomaticSignal(signal) {
    const now = this.collector.now?.() ?? Date.now();
    const settings = this.store.settings();
    const holidays = parseHolidays(settings.holidays);
    return !this.#targetSignalPauseReason(signal, settings, now, holidays) &&
      this.store.isCurrentSignal(signal);
  }

  /** 建仓时间在同一持仓内保持稳定，自选 ID 区分删除后重新添加的标的。 */
  #alertPositionKey(targetKey) {
    const item = this.store.findWatchBySecid(targetKey);
    if (!item) return '';
    return item.positionStatus === 'holding' ? `${item.id}:holding:${item.positionOpenedAt ?? ''}` : item.id;
  }

  /** 资格、冷却和退避按持仓及实际通道计算，迟到回执只更新原信号的历史。 */
  async #sendAlert(signal, marketSignal, requestedChannels, positionKey) {
    const failureRevision = this.store.alertFailureRevision;
    const settings = this.store.settings();
    const settingsKey = decisionSettingsKey(settings);
    const { eligible: initial, deferred: initialDeferred } = this.#eligibleAlertChannels(signal, requestedChannels, settings, positionKey);
    if (!initial.length) return { ...NO_ALERT_DELIVERY, deferred: initialDeferred };

    // 推送与 AI 复核前先将当前信号版本固化写入不可变历史表 signals，
    // 确保即便发送期间实时快照被后续新信号（如 11 元买 → 9 元卖）替换，原信号的复核意见与推送状态仍能准确落盘且不污染新快照！
    this.store.pinSignalToHistory(signal);

    // 若配置了 LLM 触发复核，在发信前执行一次 AI 二次交叉验证
    let enriched = signal;
    if (settings.llm?.enabled && settings.llm?.triggerOnAlert) {
      const review = await this.#reviewOriginalSignal(signal, settings.llm);
      if (review && !review.failed && this.canReviewSignal(signal, parseHolidays(this.store.settings().holidays))) {
        enriched = this.store.attachSignalReview(signal.id, review, signal.action) || { ...signal, llmReview: review };
      }
    }

    if (!this.#isCurrentAutomaticSignal(signal)) return NO_ALERT_DELIVERY;
    const latestSettings = this.store.settings();
    if (!settingsKey || settingsKey !== decisionSettingsKey(latestSettings)) return NO_ALERT_DELIVERY;
    const { eligible, deferred } = this.#eligibleAlertChannels(signal, requestedChannels, latestSettings, positionKey);
    if (!eligible.length) return { ...NO_ALERT_DELIVERY, deferred };
    const channels = eligible.map(entry => entry.channel);
    const reasons = new Set(eligible.map(entry => entry.reason));
    const reason = reasons.size === 1 ? eligible[0].reason : '当前信号符合推送条件';
    const sent = await this.notifier.sendSignal(enriched, marketSignal, reason, { channels });
    const delivered = new Set(sent.channels ?? (sent.sent ? channels : []));
    const confirmed = this.store.signalDeliveryChannels(signal.id);
    const previouslyDelivered = new Set(channels.filter(channel => !delivered.has(channel) && confirmed.includes(channel)));
    const attemptedAt = Date.now();
    const backoffs = [];
    const stillCurrent = this.store.isCurrentSignal(signal);
    if (positionKey === this.#alertPositionKey(signal.targetKey)) {
      for (const { channel, state } of eligible) {
        const current = this.store.getAlertState(signal.targetKey, channel, positionKey);
        // 简报可与逐条通知并发。迟到的回执不能覆盖等待期间已提交的送达记录。
        if (current?.lastAlertSignalId === signal.id) {
          if (!delivered.has(channel)) previouslyDelivered.add(channel);
          continue;
        }
        if (current?.lastAlertSignalId !== state?.lastAlertSignalId || current?.lastAlertedAt !== state?.lastAlertedAt) continue;
        if (delivered.has(channel)) {
          this.#saveAlertDelivery(enriched, channel, positionKey, attemptedAt);
        } else if (stillCurrent && !previouslyDelivered.has(channel) && failureRevision === this.store.alertFailureRevision) {
          backoffs.push(this.#saveAlertFailure(enriched, channel, positionKey, current, attemptedAt));
        }
      }
    }
    const failed = channels.filter(channel => !delivered.has(channel) && !previouslyDelivered.has(channel))
      .map(channel => sent.failed?.find(message => message.startsWith(`${channel}:`)) ||
        `${channel}:${sent.failed?.length ? '推送未送达' : sent.error || '推送未送达'}`);
    if (delivered.size || previouslyDelivered.size) {
      const summary = delivered.size ? sent.summary || '已推送' : this.store.getSignal(enriched.id)?.emailStatus || '已推送';
      if (delivered.size || failed.length) this.store.updateSignalEmail(enriched.id, { emailed: true,
        deliveredAt: attemptedAt, deliveredChannels: [...delivered], emailStatus: failed.length
          ? `${summary}，部分通道失败：${failed.join('；')}` : summary });
    } else if (failed.length) {
      const emailed = Boolean(this.store.getSignal(enriched.id)?.emailed);
      const retry = backoffs.length ? `(${Math.min(...backoffs)}分钟后重试)` : '';
      this.store.updateSignalEmail(enriched.id, {
        emailed,
        emailStatus: `${emailed ? '补发失败' : '推送失败'}${retry}: ${failed.join('；')}`
      });
    }
    return { delivered: [...delivered], failed, deferred };
  }

  /** 记录本次观察，以便各通道分别识别回落至观望后重新触发的动作。 */
  #eligibleAlertChannels(signal, requested, settings, positionKey) {
    const now = Date.now();
    const eligible = [];
    const deferred = [];
    for (const channel of enabledNotificationChannels(settings)) {
      if (requested && !requested.includes(channel)) continue;
      const state = this.store.getAlertState(signal.targetKey, channel, positionKey);
      const decision = shouldSendSignalAlert(signal, state, settings, now);
      if (decision.send) eligible.push({ channel, state, reason: decision.reason });
      else {
        if (decision.retryPending) deferred.push(channel);
        this.store.recordObservedAction(signal.targetKey, signal.action, signal.score, channel, positionKey);
      }
    }
    return { eligible, deferred };
  }

  #saveAlertDelivery(signal, channel, positionKey, deliveredAt) {
    this.store.saveAlertState({
      targetKey: signal.targetKey, channel, positionKey, lastAction: signal.action, lastScore: signal.score,
      lastAlertedAt: deliveredAt, lastAlertAction: signal.action, lastAlertSignalId: signal.id
    });
  }

  /** 失败只延后该通道的重试，其他已经送达的通道保有各自的去重时间。 */
  #saveAlertFailure(signal, channel, positionKey, prevState, attemptedAt) {
    const failCount = (prevState?.failCount ?? 0) + 1;
    const backoffMinutes = Math.min(60, 5 * (2 ** Math.min(failCount - 1, 4)));
    this.store.saveAlertState({
      targetKey: signal.targetKey,
      channel,
      positionKey,
      lastAction: signal.action,
      lastScore: prevState?.lastScore ?? signal.score,
      lastSeenScore: signal.score,
      lastAlertedAt: prevState?.lastAlertedAt ?? 0,
      lastAlertAction: prevState?.lastAlertAction ?? '',
      lastAlertSignalId: prevState?.lastAlertSignalId ?? '',
      failCount,
      retryAfter: attemptedAt + backoffMinutes * 60_000,
      seenHoldSinceAlert: prevState?.seenHoldSinceAlert ? 1 : 0
    });
    return backoffMinutes;
  }
}

/** 单标和全量扫描返回本轮暂停诊断，即使存储为防回退而保留了旧快照。 */
function pausedTargetSignal(signal, reason, verificationRequired) {
  return { ...signal, id: signal.id ?? null, action: 'hold', actionLabel: '行情判断已暂停', shortTerm: null,
    levels: { ...signal.levels, dataPausedReason: reason, verificationRequired: Boolean(verificationRequired) } };
}

/** 大盘因子须与标的报价同日，并在该次采集完成时仍有效。 */
/** 扫盘或复盘的部分失败同时记录标的和具体原因。 */
function planDataIssues(task, failures) {
  return `${task} ${failures.length} 项未完成（${failures.map(({ target, error }) => `${target} ${error}`).join('；')}）`;
}

function marketSignalForTarget(signal, bundle, settings, holidays) {
  const levels = signal?.levels;
  if (!levels?.quoteDate || levels.quoteDate !== bundle.quote?.quoteDate || levels.quoteUnverified || levels.quoteTradePending ||
      !levels.decisionSettingsKey || levels.decisionSettingsKey !== decisionSettingsKey(settings)) return null;
  const now = Date.parse(bundle.capturedAt);
  return Number.isFinite(now) && isMarketQuoteCurrent({ ...levels, price: signal.price }, now, holidays) ? signal : null;
}

export { evaluateIntradayT0Status };
