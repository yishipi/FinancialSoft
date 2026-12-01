import { randomUUID } from 'node:crypto';
import { analyzeMarket, analyzeTarget, targetDataPauseReason } from './analyzer.js';
import { AppError, busyError, isSupportedTradingCode, isTradableSymbol, requireTradableSymbol, MARKET_VERIFICATION_REQUIRED } from './input.js';
import { nextCronTime } from './cron.js';
import { marketDecisionDependencies, marketSnapshotDependencies, quoteDependenciesCurrent } from './market/snapshot.js';
import { reviewSignalWithLLM } from './llm.js';
import { shouldSendSignalAlert } from './mailer.js';
import { alignLatestDailyBar } from './marketData.js';
import { evaluateHoldingRisk, positionBasisTimestamp, toShanghaiDateStr } from './positionRisk.js';
import { evaluateSignalScorecard } from './scorecard.js';
import { scanSectorRotationRadar } from './sectorRadar.js';
import { decisionSettingsKey } from './signalActions.js';
import { getMarketSession, isMarketQuoteCurrent, isQuoteTradePending, parseHolidays, tradingDateEvidence } from './tradingClock.js';
export { parseHolidays } from './tradingClock.js';
export { computeHoldingPeakCandidate } from './positionRisk.js';
const ADMITTED_CRON = Symbol('admitted cron');

/**
 * 实时扫描与定时调度引擎：
 * - 交易时段按设定秒数（默认30秒 ±15% 随机抖动）通过常驻浏览器沙盒高效扫盘
 * - 单次批量拉取全部自选实时行情，降低请求频次与反爬风险
 * - 持仓标的自动刷新真实最高价 peakPrice，驱动移动追踪止盈与卖后双路径回接雷达
 * - 信号触发时按状态机去重 + 失败退避 + 可选 LLM 二次复核 + 多通道推送（Bark / 微信 / SMTP）
 */
export class MarketScanner {
  #alertRuns = new Map();
  #planRuns = new Map();
  #singleRuns = new Set();
  #ticks = new Set();
  #scanSession = randomUUID();
  #stopping = false;
  #modeSwitching = false;

  constructor(store, sandboxRuntime, collector, notifier, { llmReviewer = reviewSignalWithLLM } = {}) {
    this.store = store;
    this.sandboxRuntime = sandboxRuntime;
    this.collector = collector;
    this.notifier = notifier;
    this.llmReviewer = llmReviewer;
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

  /** 实时页面、手动推送和复核只使用当前口径的大盘判断。 */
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

      // 1. 先检查 Cron 汇总任务（即使在收盘后 15:10 也要正常触发）
      const duePlan = this.store.duePlans(now)[0];
      if (duePlan) {
        await this.runCronPlan(duePlan, now);
        return;
      }

      // 2. 非交易时段自动休眠沙盒释放 Chrome 内存（绝不关闭正在执行回测/雷达/单标扫描的活跃沙盒）
      const shouldScan = session.isTrading || settings.scanOutsideTradingHours;
      if (!shouldScan) {
        const isBusy = typeof this.sandboxRuntime.isBusy === 'function' && this.sandboxRuntime.isBusy('eastmoney');
        if (settings.autoSleepSandbox && !session.shouldKeepWarm && !this.sandboxRuntime.isManualOpen('eastmoney') && !isBusy) {
          await this.sandboxRuntime.sleepResident('eastmoney', { automatic: true });
        }
        return;
      }

      // 3. 若用户正在手动使用主沙盒 Chrome 登录，跳过本轮定时扫盘，不报错也不中断调度
      if (this.sandboxRuntime.isManualOpen('eastmoney') && this.collector.marketMode !== 'gateway' &&
          this.collector.gatewayReady !== true) {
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
          this.lastError = `定时扫盘失败（${Math.round(backoffMs / 1000)}秒后重试）：${error?.message || error}`;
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
      const scorecard = await evaluateSignalScorecard(this.store, this.collector, { nowMs: this.collector.now?.() ?? nowMs })
        .catch(error => {
          issues.push(`复盘未完成（${error.message}）`);
          return null;
        });
      if (scorecard?.errors.length) issues.push(planDataIssues('复盘', scorecard.errors));
      if (!this.store.plan(plan.id, { optional: true })) return null;
      const settings = this.store.settings();
      const channels = this.notifier.enabledChannels(settings);
      const summary = channels.length ? this.summarySnapshots({ scanned: scan?.targets ?? [], radar }) : null;
      if (radar) {
        const rankedCount = summary ? summary.radar?.rankedCount ?? 0 : radar.rankedCount;
        if (rankedCount < radar.poolSize) issues.push(`轮动雷达仅核验 ${rankedCount}/${radar.poolSize} 只 ETF`);
      }
      if (summary) {
        const sent = await this.notifier.sendSummary(summary.market, summary.signals, plan.label, summary.radar);
        if (sent.failed?.length) issues.push(`部分通道推送失败（${sent.failed.join('；')}）`);
        finish(issues.length ? 'partial' : 'succeeded', `已推送至 ${sent.channels.join('/')}`);
      } else {
        finish(issues.length ? 'partial' : 'skipped', '未启用任何推送通道');
      }
    } catch (error) {
      finish('failed', error.message);
    }
    return this.store.plan(plan.id, { optional: true });
  }

  /** 执行完整扫描：大盘全景 + 所有启用的自选标的。 */
  async scanNow({ trigger = 'manual', suppressPerSignalAlert = false } = {}, admitted) {
    if (this.#stopping && admitted !== ADMITTED_CRON) throw busyError('扫描服务正在退出');
    if (this.#modeSwitching) throw busyError('正在切换行情通道，请稍后再试');
    while (this.currentRun) {
      if (!suppressPerSignalAlert || this.currentRunSuppressesAlerts) return await this.currentRun;
      // 简报需要自己的静默扫描，普通扫描的逐条推送行为已确定。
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

  async _executeScan({ trigger, suppressPerSignalAlert }) {
    const now = Date.now();
    const scanStartedAt = performance.timeOrigin + performance.now();
    const settings = this.store.settings();
    const session = getMarketSession(now, this.effectiveHolidays(settings, now));
    const forceHistory = trigger === 'manual' || trigger === 'tray';
    const results = { market: null, targets: [], alertsSent: 0, errors: [] };
    let marketChecked = false;

    try {
      const overview = await this.collector.collectMarketOverview();
      if (overview.marketDateSource === 'live_quote' && overview.marketDate === session.time.dateStr && !overview.quoteUnverified) {
        this.staleDateStreak = 0;
        this.staleDateDay = session.time.dateStr;
        if (this.detectedHolidayDate && this.nextScanAt === this.holidayProbeUntil) this.nextScanAt = Date.now();
        this.detectedHolidayDate = '';
        this.holidayProbeUntil = 0;
      }

      // 工作日 09:36 之后仅当「连续 3 次」实时报价源均明确返回早于今日的日期，才进入 15 分钟休市探活退避；
      // 15 分钟后自动再探活一次，只要上游恢复今日日期立即清除休市状态并恢复正常盘中扫盘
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
          this.lastScanAt = new Date().toISOString();
          this.#setScanPause('MARKET', '大盘报价日期落后，已暂停实时决策', scanStartedAt);
          if (this.staleDateStreak >= 3) {
            this.detectedHolidayDate = session.time.dateStr;
            this.holidayProbeUntil = Date.now() + 15 * 60_000;
            this.nextScanAt = this.holidayProbeUntil;
            this.lastError = `连续 ${this.staleDateStreak} 次检测到实时行情日期为 ${overview.marketDate}（早于今日 ${session.time.dateStr}），疑似休市，将于 15 分钟后自动探活复核`;
            const isBusy = typeof this.sandboxRuntime.isBusy === 'function' && this.sandboxRuntime.isBusy('eastmoney');
            if (settings.autoSleepSandbox && !this.sandboxRuntime.isManualOpen('eastmoney') && !isBusy) {
              await this.sandboxRuntime.sleepResident('eastmoney', { automatic: true });
            }
          } else {
            this.lastError = `第 ${this.staleDateStreak}/3 次检测到陈旧行情日期 (${overview.marketDate})，等待下次扫盘复核`;
          }
          results.errors.push({ target: '大盘', error: this.marketDataError });
          return results;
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
      marketChecked = true;
      if (this.marketDataError) results.errors.push({ target: '大盘', error: this.marketDataError });
      results.market = marketSignal;
      if (accepted && await this.maybeAlert(marketSignal, marketSignal, { suppressPerSignalAlert })) results.alertsSent++;

      const activeTargets = this.store.listWatchlist().filter(w => w.enabled && isSupportedTradingCode(w));
      const batchStartedAt = performance.timeOrigin + performance.now();
      const quoteMap = typeof this.collector.collectBatchQuotes === 'function'
        ? await this.collector.collectBatchQuotes(activeTargets).catch(() => new Map())
        : new Map();

      for (const target of activeTargets) {
        const prefetchedQuote = quoteMap.get(target.tencentCode) || null;
        const scanStartedAt = prefetchedQuote ? batchStartedAt : performance.timeOrigin + performance.now();
        try {
          const item = isTradableSymbol(target) ? target : await this.#refreshTargetEligibility(target, prefetchedQuote, settings);
          const bundle = await this.collector.collectTargetBundle(item, prefetchedQuote);
          const { signal, sent, pausedReason } = await this.#evaluateAndRecordTarget(item, { ...bundle, scanStartedAt }, marketSignal, settings, {
            forceHistory, suppressPerSignalAlert
          });
          if (pausedReason) results.errors.push({ target: `${item.name}(${item.code})`,
            error: bundle.dailyKlineError ? `日K采集失败：${bundle.dailyKlineError}` : pausedReason,
            verificationRequired: Boolean(bundle.verificationRequired) });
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

      this.lastScanAt = new Date().toISOString();
      this.lastError = results.errors.length ? results.errors.map(e => `${e.target}: ${e.error}`).join('；') : '';
      return results;
    } catch (error) {
      if (!marketChecked) {
        this.#setScanPause('MARKET', `大盘行情不可用：${error.message}`, scanStartedAt,
          { verificationRequired: error.code === MARKET_VERIFICATION_REQUIRED });
      }
      this.lastError = error.message;
      this.store.updateSandboxStatus('eastmoney', `error: ${error.message.slice(0, 60)}`);
      throw error;
    }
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
    const { signal, pausedReason } = await this.#evaluateAndRecordTarget(item, { ...bundle, scanStartedAt }, marketSignal, settings, {
      forceHistory: true
    });
    return pausedReason && (!signal.levels.dataPausedReason || bundle.verificationRequired)
      ? { ...signal, action: 'hold', actionLabel: '行情判断已暂停', shortTerm: null,
        levels: { ...signal.levels, dataPausedReason: pausedReason, verificationRequired: Boolean(bundle.verificationRequired) } }
      : signal;
  }

  /** 共享自选标的的状态刷新、分析、归档与通知流程。 */
  async #evaluateAndRecordTarget(item, bundle, marketSignal, settings, {
    forceHistory, suppressPerSignalAlert
  }) {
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
    const auxiliaryQuotes = bundle.quoteDependencies ?? [];
    const auxiliaryPause = quoteDependenciesCurrent(auxiliaryQuotes, now, holidays) ? '' : '个股评分依赖的行情已过期，请重新扫描';
    const localPause = targetDataPauseReason(checkedBundle) || auxiliaryPause;
    checkedBundle.marketDataError = this.#marketPauseReason(settings, now) || auxiliaryPause;
    const pausedReason = localPause || checkedBundle.marketDataError;
    const observation = { targetKey: current.secid, price: quote?.price, capturedAt: bundle.capturedAt,
      levels: { quoteDate: quote?.quoteDate, quoteObservedAt: quote?.quoteObservedAt, scanStartedAt: bundle.scanStartedAt,
        scanSession: this.#scanSession, quoteUnverified, dataPausedReason: pausedReason, quoteDependencies: auxiliaryQuotes,
        marketHistoryRevision: bundle.marketHistoryRevision, marketHistoryLastDate: bundle.marketHistoryLastDate } };
    const pause = this.scanPauses.get(item.secid);
    if (pause?.watchId === item.id && pause.startedAt > bundle.scanStartedAt) {
      throw busyError('已有更新的行情检查结果，请再次扫描');
    }
    if (!this.store.acceptsSignalObservation(observation, latest, { now, holidays })) {
      if (localPause) {
        this.#setScanPause(item.secid, localPause, bundle.scanStartedAt, { item, verificationRequired: bundle.verificationRequired });
      }
      return { signal: latest, sent: false, pausedReason: this.targetDataErrors.get(item.secid) || checkedBundle.marketDataError ||
        this.#signalPauseReason(latest, settings, now, holidays) };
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
    if (watchItem.positionStatus === 'holding' && !pausedReason) {
      requireCurrentQuote();
      riskItem = this.store.restoreWatchPeakPrice(watchItem, bundle.holdingPeakEvidence);
      holdingRisk = evaluateHoldingRisk(riskItem, quote);
    }
    const currentMarket = !checkedBundle.marketDataError && marketSignal &&
      this.store.acceptsSignalQuote(marketSignal, now, holidays) &&
      this.store.acceptsSignalHistory(marketSignal, 'sh000001', now, holidays)
      ? marketSignalForTarget(marketSignal, bundle, settings, holidays) : null;
    const benchmarkQuote = this.store.latestMarketSnapshot()?.payload.indices?.find(index => index.secid === '1.000001');
    const benchmarkView = currentMarket && benchmarkQuote && alignLatestDailyBar(benchmark.raw, benchmarkQuote, { kind: 'index' });
    const signal = analyzeTarget({ ...checkedBundle, watchItem: riskItem, holdingRisk, positionCalendar: calendar },
      currentMarket, settings, benchmarkView?.aligned ? { shKline: benchmarkView.bars } : null);
    signal.levels.watchId = watchItem.id;
    signal.levels.scanSession = this.#scanSession;
    signal.levels.decisionRevision = watchItem.decisionRevision;
    signal.levels.marketHistoryRevision = bundle.marketHistoryRevision;
    signal.levels.marketHistoryLastDate = bundle.marketHistoryLastDate;
    signal.levels.quoteDependencies = auxiliaryQuotes.concat(currentMarket?.levels.quoteDependencies ?? []);
    if (currentMarket) {
      signal.levels.benchmarkHistoryRevision = currentMarket.levels.marketHistoryRevision;
      signal.levels.benchmarkHistoryLastDate = currentMarket.levels.marketHistoryLastDate;
    }
    signal.levels.verificationRequired = Boolean(bundle.verificationRequired);
    signal.levels.quoteUnverified = quoteUnverified;
    signal.levels.quoteTradePending = quoteTradePending;
    signal.levels.positionQuotePending = positionQuotePending;
    signal.levels.decisionSettingsKey = settingsKey;
    if (holdingRisk) {
      requireCurrentQuote();
      this.store.updateWatchPeakPrice(current.id, holdingRisk.peakAtEntryBasis, toShanghaiDateStr(positionStartedAt) === quote.quoteDate);
    }
    const saved = this.store.recordSignal(signal, { forceHistory, now: requireCurrentQuote(), holidays });
    this.#setScanPause(item.secid, localPause, bundle.scanStartedAt, { item, verificationRequired: bundle.verificationRequired });
    const sent = !pausedReason && await this.maybeAlert(saved, currentMarket, { suppressPerSignalAlert });
    return { signal: this.store.getSignal(saved.id) ?? saved, sent, pausedReason };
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
    this.store.pinSignalToHistory(signal);
    const { currentMarketSignal: latestMarket } = this.marketDecision();
    const review = await this.llmReviewer(signal, latestMarket, settings.llm);
    if (!review) throw new AppError('请先在系统设置中配置大模型接口及模型');
    if (review.failed) throw new AppError(review.summary, { status: 502, code: 'llm_review_failed' });
    const updated = this.store.attachSignalReview(signal.id, review, signal.action);
    if (!updated) throw new Error('AI 复核结果写入失败，请刷新后重试');
    return updated;
  }

  /** 同一标的按到达顺序观察信号并提交推送结果。 */
  async maybeAlert(signal, marketSignal, { suppressPerSignalAlert = false } = {}) {
    const key = signal.targetKey;
    const previous = this.#alertRuns.get(key);
    const execute = () => {
      if (!this.#isCurrentAutomaticSignal(signal)) return false;
      if (!suppressPerSignalAlert) return this.#sendAlert(signal, marketSignal);
      this.store.recordObservedAction(key, signal.action, signal.score);
      return false;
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
    const reason = this.#marketPauseReason(settings, now) || this.targetDataErrors.get(signal.targetKey) ||
      this.#signalPauseReason(signal, settings, now, holidays) ||
      (signal.levels?.quoteObservedAt == null ? '信号缺少可核验的报价时间，请重新扫描' : '') ||
      (!this.store.isCurrentSignal(signal) ? '已有更新的信号，请重新扫描' : '');
    if (reason) throw new AppError(`行情判断已暂停推送。${reason}`, { status: 409, code: 'data_unavailable' });
  }

  /** 账本写入前，用服务端时钟核对自动填入的那一条实时报价。 */
  assertPositionPrefillAvailable(item, { signalId, quoteObservedAt, price }) {
    const signal = this.store.getLatestSnapshot(item.secid);
    const settings = this.store.settings();
    const now = this.collector.now?.() ?? Date.now();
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
    return this.store.acceptsSignalHistory(signal, item.tencentCode, now, holidays) ? '' : '历史行情已更新或失效，请重新扫描';
  }

  /** 排队及 AI 复核期间，旧观察也不能覆盖更新的信号。 */
  #isCurrentAutomaticSignal(signal) {
    const now = this.collector.now?.() ?? Date.now();
    const settings = this.store.settings();
    const holidays = parseHolidays(settings.holidays);
    return !(this.#marketPauseReason(settings, now) || this.targetDataErrors.has(signal.targetKey) ||
      this.#signalPauseReason(signal, settings, now, holidays)) &&
      this.store.isCurrentSignal(signal);
  }

  async #sendAlert(signal, marketSignal) {
    const now = Date.now();
    const prevState = this.store.getAlertState(signal.targetKey);
    const failureRevision = this.store.alertFailureRevision;
    const settings = this.store.settings();
    const settingsKey = decisionSettingsKey(settings);
    const decision = shouldSendSignalAlert(signal, prevState, settings, now);
    if (!decision.send) {
      // 始终记录本次观测到的 action（包括回落至 hold），使「买→观望→再买」跃迁能被正确感知
      this.store.recordObservedAction(signal.targetKey, signal.action, signal.score);
      return false;
    }

    // 推送与 AI 复核前先将当前信号版本固化写入不可变历史表 signals，
    // 确保即便发送期间实时快照被后续新信号（如 11 元买 → 9 元卖）替换，原信号的复核意见与推送状态仍能准确落盘且不污染新快照！
    this.store.pinSignalToHistory(signal);

    // 若配置了 LLM 触发复核，在发信前执行一次 AI 二次交叉验证
    let enriched = signal;
    if (settings.llm?.enabled && settings.llm?.triggerOnAlert) {
      const review = await this.llmReviewer(signal, marketSignal, settings.llm);
      if (review && !review.failed) {
        enriched = this.store.attachSignalReview(signal.id, review, signal.action) || { ...signal, llmReview: review };
      }
    }

    if (!this.#isCurrentAutomaticSignal(signal)) return false;
    const latestSettings = this.store.settings();
    if (!settingsKey || settingsKey !== decisionSettingsKey(latestSettings)) return false;
    const latestDecision = shouldSendSignalAlert(signal, this.store.getAlertState(signal.targetKey), latestSettings);
    if (!latestDecision.send) return false;
    const sent = await this.notifier.sendSignal(enriched, marketSignal, latestDecision.reason);
    if (sent.sent) {
      this.store.updateSignalEmail(enriched.id, { emailed: true, emailStatus: sent.summary || '已推送' });
      this.store.saveAlertState({
        targetKey: enriched.targetKey,
        lastAction: enriched.action,
        lastScore: enriched.score,
        lastSeenScore: enriched.score,
        lastAlertedAt: Date.now(),
        lastAlertAction: enriched.action,
        failCount: 0,
        retryAfter: 0,
        seenHoldSinceAlert: 0
      });
      return true;
    }

    // 推送失败写入指数退避（5m -> 10m -> 20m -> 40m -> 60m），避免每 30 秒重试和重复消耗 LLM Token
    if (failureRevision !== this.store.alertFailureRevision) return false;
    const failCount = (prevState?.failCount || 0) + 1;
    const backoffMinutes = Math.min(60, 5 * (2 ** (failCount - 1)));
    const retryAfter = Date.now() + backoffMinutes * 60_000;
    this.store.updateSignalEmail(enriched.id, {
      emailed: false,
      emailStatus: `推送失败(${backoffMinutes}分钟后重试): ${sent.error}`
    });
    this.store.saveAlertState({
      targetKey: enriched.targetKey,
      lastAction: enriched.action,
      lastScore: prevState ? prevState.lastScore : enriched.score,
      lastSeenScore: enriched.score,
      lastAlertedAt: prevState ? prevState.lastAlertedAt : 0,
      lastAlertAction: prevState ? prevState.lastAlertAction : '',
      failCount,
      retryAfter,
      seenHoldSinceAlert: prevState?.seenHoldSinceAlert ? 1 : 0
    });
    return false;
  }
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
