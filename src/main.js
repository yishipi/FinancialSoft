import { weightedTradeCost } from '../public/format.js';
import { holdingSaleAvailability } from './positionRisk.js';
import { ScreenerService } from './screener.js';
import { MarketIntelService, intelWindow, intelUnavailable } from './marketIntelService.js';
import { AiInsights } from './aiInsights.js';
import { IntradayArchive } from './intradayArchive.js';
import { intradayChart, ReadOnlyChartService, readOnlyChart } from './intradayChart.js';
import { intradayReplayQuery } from './intradayReplayService.js';
import { evaluateT0Suitability, T0SuitabilityHistoryCache } from './intradaySuitability.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createPipeServer } from 'node:net';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { BACKTEST_BOUND_IDS, BACKTEST_STRATEGIES, BACKTEST_WARMUP, MIN_BACKTEST_BARS, compareAllStrategies, summarizeStrategies } from './backtester.js';
import { nextCronTime, parseCron, previewCron } from './cron.js';
import { AppError, busyError, decimal, integer, isBarDate, isTradableSymbol, MARKET_VERIFICATION_REQUIRED, normalizeTradableSymbol, record, requireListedSymbolName, requireTradableSymbol, text } from './input.js';
import { MailService } from './mailer.js';
import { backtestInputVersion, historyCalendarKey, marketHistoryVersion } from './market/history.js';
import { ALLOWED_BENCHMARK_CODES, currentStyleBenchmark, STYLE_BENCHMARK_LABELS, styleHistoryVersionKey } from './market/styleBenchmark.js';
import { ATR_STYLE_STRATEGIES } from './strategyFactors.js';
import { resolveTradingCosts } from './tradingCosts.js';
import { MarketGatewayManager } from './market/gatewayManager.js';
import { DEFAULT_HITHINK_BASE_URL, validateHithinkBaseUrl } from './market/hithink.js';
import { currentMarketSnapshot } from './market/snapshot.js';
import { AutoBacktest, latestReplayStart } from './autoBacktest.js';
import { SandboxMarketCollector, requireLegacyMarketEngine } from './marketData.js';
import { httpEndpoint, NOTIFICATION_CHANNELS, restoreBoundSecret, restoreNotificationConfig, restoreNotificationSecret, SECRET_MASK } from './notificationChannels.js';
import { NotificationService } from './notifier.js';
import { BrowserSandboxRuntime } from './sandbox.js';
import { checkPolicy, intradayPolicy, intradaySettings } from './intradayT0.js';
import { MarketScanner, evaluateIntradayT0Status } from './scanner.js';
import { summarizeScorecard } from './scorecard.js';
import { isChandelierExitSignal } from './signalActions.js';
import { currentRadarSnapshot, RADAR_ETF_POOL, scanSectorRotationRadar } from './sectorRadar.js';
import { runRotationBacktest } from './rotationBacktester.js';
import { DailyReviewService } from './dailyReview.js';
import { resolveAiEndpointConfig } from './llm.js';
import { DATA_ENGINES, FinancialStore } from './store.js';
import { LEGACY_STRATEGY_LABELS } from './legacyStrategies.js';
import { DEFAULT_REVIEW_TIME, getMarketSession, filterCompletedDailyBars, getShanghaiTime, isMarketQuoteCurrent, latestCompletedTradingDate, parseHolidays, reviewScheduleMinutes } from './tradingClock.js';
export { filterCompletedDailyBars };

const GLOBAL_STRATEGY_LABELS = {
  balanced: '综合平衡模式',
  short_term: '短线自适应主导',
  asymmetric_reentry: '宽卖严买 + 卖后回接 V3',
  swing: '传统五维波段'
};
const ALLOWED_GLOBAL_STRATEGIES = Object.keys(GLOBAL_STRATEGY_LABELS);
const ALLOWED_TARGET_STRATEGIES = [...new Set(['auto', ...ALLOWED_GLOBAL_STRATEGIES, ...BACKTEST_BOUND_IDS])];
const STRATEGY_LABELS = {
  ...LEGACY_STRATEGY_LABELS,
  ...Object.fromEntries(BACKTEST_STRATEGIES.map(({ id, name }) => [id, name])),
  ...GLOBAL_STRATEGY_LABELS,
  auto: '跟随全局策略'
};
const ALLOWED_POSITIONS = ['flat', 'holding', 'sold_watch'];
const ALLOWED_MARKET_MODES = ['direct', 'sandbox', 'hybrid', 'gateway'];

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/vendor/lightweight-charts.standalone.production.mjs': ['vendor/lightweight-charts.standalone.production.mjs', 'text/javascript; charset=utf-8'],
  '/vendor/LICENSE': ['vendor/LICENSE', 'text/plain; charset=utf-8'],
  '/vendor/NOTICE': ['vendor/NOTICE', 'text/plain; charset=utf-8'],
  ...Object.fromEntries([
    'app.js', 'api.js', 'dialogs.js', 'format.js', 'components/klineChart.js', 'views/shared.js',
    'views/screener.js', 'views/dashboard.js', 'views/watchlist.js', 'views/backtest.js',
    'views/signals.js', 'views/sandboxes.js', 'views/settings.js'
  ].map(file => [`/${file}`, [file, 'text/javascript; charset=utf-8']]))
};

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/** 启动仅本机 127.0.0.1 可达的 A 股分析服务、浏览器沙盒运行时与实时扫描调度器。 */
export async function startApp({
  root,
  port = 43228,
  autoSchedule = true,
  autoDailyReview = autoSchedule,
  sandboxOptions,
  collectorFactory, screenerFetch, intradayFetch,
  dataEngine,
  marketMode,
  compatLegacy,
  gatewayOptions,
  mailOptions,
  notifyOptions,
  llmReviewer,
  dailyReviewOptions
} = {}) {
  const requested = resolve(root || process.env.FINSOFT_DATA?.trim() || join(process.env.LOCALAPPDATA ?? homedir(), 'FinancialSoft'));
  await mkdir(requested, { recursive: true });
  const directory = await realpath(requested);
  const releaseLock = await lockDirectory(directory);

  try {
    return await startLocalServer(directory, {
      port,
      autoSchedule,
      autoDailyReview,
      sandboxOptions,
      collectorFactory, screenerFetch, intradayFetch,
      dataEngine,
      marketMode,
      compatLegacy,
      gatewayOptions,
      mailOptions,
      notifyOptions,
      llmReviewer,
      dailyReviewOptions,
      releaseLock
    });
  } catch (error) {
    await releaseLock();
    throw error;
  }
}

/** Windows 命名管道随宿主退出自动释放，同一数据目录仅允许一个实例。 */
async function lockDirectory(directory) {
  const key = createHash('sha256').update(directory.toLowerCase()).digest('hex');
  const lock = createPipeServer(socket => socket.destroy());
  try {
    await new Promise((ready, error) => lock.once('error', error).listen(`\\\\.\\pipe\\finsoft-${key}`, ready));
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new AppError('此数据目录正在由另一个 FinancialSoft 实例使用', { code: 'data_directory_in_use', status: 409 });
  }
  return () => new Promise(done => lock.close(done));
}

/** 清理启动过程中已经取得的资源，包括未完成监听时的失败。 */
async function startLocalServer(directory, options) {
  const runtime = { requests: new Set() };
  try {
    return await initializeLocalServer(directory, options, runtime);
  } catch (error) {
    await closeLocalRuntime(runtime).catch(() => {});
    throw error;
  }
}

async function initializeLocalServer(directory, { port, autoSchedule, autoDailyReview, sandboxOptions, collectorFactory, screenerFetch, intradayFetch, dataEngine, marketMode, compatLegacy: compatLegacyOpt, gatewayOptions, mailOptions, notifyOptions, llmReviewer, dailyReviewOptions, releaseLock }, runtime) {
  const store = runtime.store = new FinancialStore(join(directory, 'finsoft.sqlite'));
  const savedSettings = store.settings({ strict: false });
  const envEngineRaw = process.env.FINSOFT_DATA_ENGINE?.trim().toLowerCase() || '';
  const envEngine = DATA_ENGINES.includes(envEngineRaw) ? envEngineRaw : '';
  const envCompat = process.env.FINSOFT_COMPAT_LEGACY === '1';
  const normalizedDataEngine = dataEngine != null ? readDataEngine(dataEngine) : '';
  const explicitLegacy = normalizedDataEngine === 'legacy' || envEngine === 'legacy' || envCompat
    || marketMode != null || Boolean(sandboxOptions) || Boolean(gatewayOptions);
  if (compatLegacyOpt === false && (normalizedDataEngine === 'legacy' || marketMode != null || sandboxOptions || gatewayOptions)) {
    throw new AppError('中长周期默认模式（compatLegacy: false）不可同时指定传统引擎、沙盒或网关参数', { code: 'invalid_request' });
  }
  const compatLegacy = Boolean(compatLegacyOpt ?? explicitLegacy);
  const effectiveEngine = normalizedDataEngine
    || (compatLegacy ? (envEngine || savedSettings.dataEngine || 'legacy') : 'simple');
  const simple = effectiveEngine === 'simple';
  const dataEngineStatus = configuredDataEngine => ({
    dataEngine: effectiveEngine,
    configuredDataEngine: compatLegacy ? configuredDataEngine : 'simple',
    nextDataEngine: compatLegacy ? (envEngine || configuredDataEngine) : 'simple',
    dataEngineEnvOverride: Boolean(envEngine)
  });
  const envModeRaw = process.env.FINSOFT_MARKET_MODE?.trim() || '';
  const envModeOverride = Boolean(marketMode == null && envModeRaw);
  const persistedMode = savedSettings.marketMode;
  const rawMode = String(marketMode ?? (envModeRaw || persistedMode) ?? 'sandbox').trim().toLowerCase();
  const effectiveMode = ALLOWED_MARKET_MODES.includes(rawMode) ? rawMode : 'sandbox';
  runtime.marketMode = simple ? 'simple' : effectiveMode;
  runtime.compatLegacy = compatLegacy;
  store.syncDataEngine(effectiveEngine, effectiveMode);

  const usesGateway = mode => mode === 'hybrid' || mode === 'gateway';
  const resolveGatewayManaged = mode => {
    const managedEnv = process.env.FINSOFT_GATEWAY_MANAGED;
    return gatewayOptions?.managed ?? (managedEnv === undefined ? usesGateway(mode) : managedEnv !== '0' && managedEnv !== 'false');
  };
  const createGatewayManager = mode => new MarketGatewayManager({
    mode,
    managed: resolveGatewayManaged(mode),
    holidaysProvider: () => {
      try { return store.settings({ strict: false }).holidays || ''; } catch { return ''; }
    },
    ...gatewayOptions
  });

  runtime.gatewayManager = !simple && usesGateway(effectiveMode) ? createGatewayManager(effectiveMode) : null;
  if (runtime.gatewayManager) {
    await runtime.gatewayManager.start().catch(() => false);
  }
  const gatewayStatus = (configuredMode = store.settings({ strict: false }).marketMode) => {
    // 进程内直连引擎无需启动 Python。就绪表示引擎可运行，行情质量由扫盘状态报告。
    const inProcess = simple || runtime.marketMode === 'direct';
    const base = runtime.gatewayManager?.status() ?? {
      managed: false, ready: inProcess, running: inProcess, baseUrl: '', circuitOpen: false, lastError: '', providers: null
    };
    return { ...base, mode: runtime.marketMode, configuredMode, envOverride: envModeOverride };
  };

  const sandbox = runtime.sandbox = simple ? null : new BrowserSandboxRuntime(join(directory, 'profiles'), {
    ...sandboxOptions,
    getSettings: () => store.settings()
  });
  const gatewayAvailable = () => runtime.gatewayManager?.available === true;
  const collectorOptions = { marketMode: runtime.marketMode, gatewayClient: runtime.gatewayManager?.client ?? null, gatewayAvailable };
  const collector = collectorFactory
    ? collectorFactory(sandbox, store, collectorOptions)
    : new SandboxMarketCollector(sandbox, store, collectorOptions);
  const mail = new MailService(store, mailOptions);
  const notifier = new NotificationService(store, mail, notifyOptions);
  const scanner = runtime.scanner = new MarketScanner(store, sandbox, collector, notifier, {
    ...(llmReviewer ? { llmReviewer } : {}),
    midLongAlerts: !compatLegacy
  });
  let onSchedulingChanged;
  const setScheduling = enabled => {
    if (enabled) scanner.start();
    else scanner.pause();
    if (scanner.enabled) runtime.intraday?.start();
    else runtime.intraday?.pause();
    onSchedulingChanged?.(scanner.enabled);
    return scanner.enabled;
  };

  let activeMarketOps = 0;
  const assertRunning = () => {
    if (runtime.closing) throw busyError('服务正在退出');
  };
  const assertMarketAvailable = () => {
    assertRunning();
    if (runtime.modeChange) throw busyError('正在切换行情通道，请稍后再试');
  };
  const assertMarketIdle = () => {
    if (activeMarketOps > 0 || collector.history?.pending?.size > 0 || runtime.dailyReview?.running) {
      throw busyError('当前有扫盘、回测、复盘或行情采集正在进行，请稍候完成后再切换行情通道');
    }
  };
  const withMarketOp = async fn => {
    assertMarketAvailable();
    activeMarketOps++;
    try {
      return await fn();
    } finally {
      activeMarketOps--;
    }
  };
  const dailyReview = runtime.dailyReview = new DailyReviewService({
    getIntel:() => runtime.intel, getArchive:() => runtime.intraday,
    store,
    scanner,
    collector,
    notifier,
    reviewsDir: join(directory, 'reviews'),
    now: () => collector.now?.() ?? Date.now(),
    withMarketOp,
    assertMarketAvailable,
    ...dailyReviewOptions
  });

  /** 候选网关在提交切换前归本次操作所有，服务退出也能中止它。 */
  const prepareGateway = async mode => {
    let candidate;
    try {
      candidate = createGatewayManager(mode);
      let stopping;
      runtime.cancelGatewayStart = () => stopping ??= candidate.stop();
      if (await candidate.start() && candidate.ready) return candidate;
    } catch (error) {
      throw gatewayStartFailure(candidate?.lastError || error.message);
    }
    throw gatewayStartFailure(candidate.lastError);
  };

  /** 提交配置和数据域后，才接管候选网关并恢复调度。 */
  const changeMarketMode = async nextMode => {
    await scanner.beginModeSwitch();
    let changed = false;
    try {
      assertRunning();
      assertMarketIdle();
      const currentSettings = store.settings({ strict: true });
      if (nextMode === runtime.marketMode) {
        if (currentSettings.marketMode !== nextMode) store.saveSettings({ marketMode: nextMode });
        return gatewayStatus(nextMode);
      }

      const previousManager = runtime.gatewayManager;
      let nextManager = null;
      if (usesGateway(nextMode)) nextManager = previousManager ?? await prepareGateway(nextMode);
      assertRunning();
      if (nextMode === 'gateway' && previousManager && !previousManager.status().ready) {
        throw new AppError('行情网关尚未就绪，已保留混合模式。请探测网关健康后重试', {
          status: 503, code: 'gateway_not_ready'
        });
      }
      store.syncMarketMode(nextMode, { persist: true });
      runtime.insights?.invalidate();
      runtime.intraday?.invalidate();
      collector.setMarketMode?.({ marketMode: nextMode, gatewayClient: nextManager?.client ?? null, gatewayAvailable });
      if (nextManager) nextManager.mode = nextMode;
      runtime.gatewayManager = nextManager;
      runtime.marketMode = nextMode;
      runtime.cancelGatewayStart = null;
      changed = true;

      if (previousManager && !nextManager) await previousManager.stop();
      if (nextMode === 'gateway' || nextMode === 'direct') await sandbox.sleepAllResidents();
      return gatewayStatus(nextMode);
    } catch (error) {
      await runtime.cancelGatewayStart?.().catch(() => {});
      assertRunning();
      throw error;
    } finally {
      runtime.cancelGatewayStart = null;
      scanner.endModeSwitch(changed);
    }
  };

  /** 同时隔离网页、调度器和退出流程发起的行情操作。 */
  const setMarketMode = async rawNextMode => {
    requireLegacyMarketEngine(runtime.marketMode);
    const nextMode = String(rawNextMode ?? '').trim().toLowerCase();
    if (!ALLOWED_MARKET_MODES.includes(nextMode)) {
      throw new AppError('行情模式仅支持 direct / sandbox / hybrid / gateway');
    }
    assertRunning();
    if (runtime.modeChange) throw busyError('正在切换行情通道，请稍后再试');
    assertMarketIdle();
    runtime.modeChange = changeMarketMode(nextMode);
    try {
      return await runtime.modeChange;
    } finally {
      runtime.modeChange = null;
    }
  };

  if (compatLegacy) {
    try {
      runtime.intraday = new IntradayArchive(join(directory, 'finsoft-intraday.sqlite'), store, {
        now: () => collector.now?.() ?? Date.now(), fetchImpl: intradayFetch,
        holidays: now => scanner.effectiveHolidays(store.settings({ strict: true }), now),
        busy: () => scanner.isBusy() || dailyReview.running || runtime.modeChange || runtime.closing
      });
      scanner.intradayStore = runtime.intraday.minutes;
      runtime.intraday.startMaintenance();
    } catch (error) {
      console.warn('分钟归档不可用，主扫描继续运行', error.code ?? 'sqlite_error');
    }
  } else {
    runtime.intraday = null;
    runtime.chartService = new ReadOnlyChartService(store, {
      now: () => collector.now?.() ?? Date.now(),
      fetchImpl: intradayFetch,
      holidays: now => scanner.effectiveHolidays(store.settings({ strict: true }), now)
    });
  }
  const suitability = runtime.suitability = compatLegacy ? new T0SuitabilityHistoryCache() : null;
  const studies = runtime.studies = compatLegacy ? new AutoBacktest(store, {
    now: () => collector.now?.() ?? Date.now(),
    busy: () => scanner.isBusy() || activeMarketOps > 0 || dailyReview.running || runtime.modeChange || collector.history?.pending?.size
  }) : null;
  const screener = new ScreenerService({
    getSettings: () => store.settings({ strict: true }),
    getBenchmarkHistory: () => store.readMarketHistory('sh000001'),
    getSourceDomain: () => collector.sourceDomain ?? store.activeSourceDomain,
    isLiveScanBusy: () => scanner.isBusy(), now: () => collector.now?.() ?? Date.now(),
    hithinkClient: collector.hithinkClient, fetchImpl: screenerFetch
  });

  try {
    runtime.intel = new MarketIntelService(join(directory,'finsoft-intel.sqlite'), {
      client:collector.hithinkClient, now:() => collector.now?.() ?? Date.now(),
      settings:() => store.settings({ strict:true }), domain:() => store.activeSourceDomain ?? collector.sourceDomain,
      holidays:now => scanner.effectiveHolidays(store.settings(),now), fetchImpl:screenerFetch,
      busy:() => scanner.isBusy() || activeMarketOps > 0 || dailyReview.running || !!runtime.modeChange || !!runtime.closing
    });
    scanner.marketIntel = runtime.intel;
    runtime.insights = new AiInsights(runtime.intel,screener,dailyReview.aiFetch,{
      getRadar: (nowMs, holidays) => currentRadarSnapshot(store.latestRadarSnapshot(), store, nowMs, holidays),
      readHistory: code => store.readMarketHistory(code)
    });
  } catch { console.warn('市场研判库不可用，主扫描继续运行'); }

  const api = createApiRoutes({
    insights:runtime.insights,
    intraday: runtime.intraday,
    compatLegacy,
    store, sandbox, collector, mail, notifier, scanner, dailyReview, setScheduling,
    getGatewayManager: () => runtime.gatewayManager,
    gatewayStatus, setMarketMode, withMarketOp,
    withLegacyMarket: fn => input => {
      requireLegacyMarketEngine(runtime.marketMode);
      return fn(input);
    }
  });

  const insightRoutes = new Map([['/api/ai/market-brief','market'],['/api/ai/notice-audit','notice'],
    ['/api/ai/screener-comment','screener']]);
  let launchToken = randomBytes(32).toString('base64url');
  const session = randomBytes(32).toString('base64url');
  let origin = '';

  const handleRequest = async (request, response) => {
    response.setHeader('Content-Security-Policy', CSP);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    try {
      const urlPath = (request.url || '/').split('?')[0];
      if (`http://${request.headers.host}` !== origin) {
        throw new AppError('只允许通过本机地址访问', { status: 403 });
      }
      if (request.method === 'GET' && Object.hasOwn(STATIC_FILES, urlPath)) {
        const [file, mime] = STATIC_FILES[urlPath];
        const data = await readFile(new URL(`../public/${file}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': mime });
        return response.end(data);
      }
      if (request.method === 'POST' && urlPath === '/api/session') {
        requireConsoleOrigin(request, origin);
        const { token } = await readJsonObject(request);
        if (!launchToken || !matchesToken(token, launchToken)) throw sessionRequired();
        launchToken = null;
        return sendJson(response, 200, { session });
      }
      if (!matchesToken(request.headers.authorization, `Bearer ${session}`)) throw sessionRequired();

      const aiPurpose = insightRoutes.get(urlPath);
      if (request.method === 'POST' && aiPurpose) {
        requireConsoleOrigin(request,origin);
        if (!runtime.insights) throw intelUnavailable();
        const cancel = new AbortController();
        response.once('close',() => cancel.abort());
        const input = await readJsonObject(request);
        try {
          const result = await runtime.insights.run(aiPurpose,input,cancel.signal);
          return sendJson(response,200,result);
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw intelUnavailable();
        }
      }
      if ((request.method === 'GET' && urlPath === '/api/market/intel') ||
          (request.method === 'POST' && urlPath === '/api/market/news/refresh')) {
        if (request.method === 'POST') requireConsoleOrigin(request,origin);
        if (!runtime.intel) throw intelUnavailable();
        const windows = new URL(request.url,origin).searchParams.getAll('window');
        if (windows.length > 1 || windows.length && !/^[135]$/.test(windows[0])) throw new AppError('研判窗口无效');
        try {
          const result = request.method === 'GET' ? runtime.intel.read(intelWindow(Number(windows[0] ?? 5)))
            : await runtime.intel.refresh(await readJsonObject(request));
          if (request.method === 'GET') {
            const snap = runtime.insights?.marketSnapshot(result);
            result.latestBrief = snap?.latestBrief ?? null;
            result.briefRevision = snap?.briefRevision ?? null;
          }
          return sendJson(response,200,result);
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw intelUnavailable();
        }
      }
      if (request.method === 'GET' && urlPath === '/api/intraday/retention-preview') {
        const params = new URL(request.url, origin).searchParams;
        const days = params.getAll('days');
        if (days.length !== 1 || !/^\d+$/.test(days[0])) throw new AppError('请指定分钟保留天数');
        return sendJson(response, 200, await retentionPreview(runtime.intraday, readInteger(days[0], '分钟保留天数', 30, 1095)));
      }
      if (request.method === 'GET' && ['/api/intraday/replay', '/api/intraday/stats'].includes(urlPath)) {
        if (!runtime.intraday) throw new AppError('分钟归档不可用', { status: 503 });
        assertMarketAvailable();
        const params = Object.fromEntries(new URL(request.url, origin).searchParams);
        return sendJson(response, 200, intradayReplayQuery(runtime.intraday, params, urlPath.endsWith('/stats')));
      }
      if (request.method === 'GET' && urlPath === '/api/intraday/chart') {
        if (!runtime.intraday && !runtime.chartService) throw new AppError('图表服务不可用', { status: 503 });
        assertMarketAvailable();
        const cancel = new AbortController();
        response.once('close', () => cancel.abort());
        const params = Object.fromEntries(new URL(request.url, origin).searchParams);
        const chart = runtime.intraday
          ? await intradayChart(runtime.intraday, params, cancel.signal)
          : await readOnlyChart(runtime.chartService, params, cancel.signal);
        return sendJson(response, 200, chart);
      }
      const uptrend = request.method === 'POST' && urlPath === '/api/screener/uptrend';
      if (uptrend || (request.method === 'GET' && ['/api/screener/sectors', '/api/screener/sector-stocks'].includes(urlPath))) {
        if (uptrend) requireConsoleOrigin(request, origin);
        const cancel = new AbortController();
        response.once('close', () => cancel.abort());
        const input = uptrend ? await readJsonObject(request) : Object.fromEntries(new URL(request.url, origin).searchParams);
        const result = await screener.run(urlPath.split('/').at(-1), input, cancel.signal);
        return sendJson(response, 200, result);
      }
      if (request.method === 'GET' && urlPath === '/api/backtest/version') {
        const params = new URL(request.url, origin).searchParams;
        requireDailyTimeframe(params.get('timeframe'));
        const codes = params.getAll('code');
        const benchmarkParam = params.get('benchmarkCode');
        const now = collector.now?.() ?? Date.now();
        const version = code => currentBacktestVersion(store, normalizeTradableSymbol(code), now);
        const styleVersion = code => {
          const sym = normalizeTradableSymbol(code);
          const watched = store.findWatchBySecid(sym.secid);
          const cfg = benchmarkParam !== null ? readBenchmarkConfig(benchmarkParam) : (watched?.benchmarkCode ?? 'auto');
          return currentStyleBacktestVersion(store, sym, now, cfg);
        };
        if (codes.length > 1) {
          return sendJson(response, 200, {
            versions: Object.fromEntries(codes.map(code => [code, version(code)])),
            styleVersions: Object.fromEntries(codes.map(code => [code, styleVersion(code)]))
          });
        }
        return sendJson(response, 200, {
          historyVersion: version(codes[0]),
          styleHistoryVersion: styleVersion(codes[0])
        });
      }

      if (request.method === 'GET' && urlPath === '/api/review/daily') {
        const params = new URL(request.url, origin).searchParams;
        return sendJson(response, 200, dailyReview.getReview(params.get('date') || ''));
      }

      if (request.method === 'GET' && urlPath === '/api/state') {
        const now = collector.now?.() ?? Date.now();
        const settings = store.publicSettings();
        const holidays = parseHolidays(settings.holidays);
        const latestSignals = store.latestSignalsByTarget(now, holidays);
        const { currentMarketSignal, ...status } = scanner.status(latestSignals, now);
        const watchlist = store.listWatchlist().map(item => {
          if (item.positionStatus !== 'holding') return item;
          const risk = store.holdingRiskStatus(item, now, holidays);
          return { ...item, ...risk, stopEffectivePrice: risk.chandelierProtection?.stopEffectivePrice ?? null };
        });
        const marketGateway = gatewayStatus(settings.marketMode);
        const engine = dataEngineStatus(settings.dataEngine);
        const params = new URL(request.url, origin).searchParams;
        const features = {
          marketIntel:runtime.intel?.status() ?? { ready:false,hithinkConfigured:false,capturing:false,lastError:'intel_unavailable' },
          aiInsights:runtime.insights?.status() ?? { configured:false,ready:false,running:0,reason:'intel_unavailable' },
          intradayRetention: runtime.intraday?.retentionStatus(settings) ?? null,
          ...(studies ? studies.snapshot(watchlist, now, params.get('health') === '1', params.get('studyId')) : { studyStatus: null, studies: {} }),
          capabilities: {
            intradayCharts: Boolean(runtime.intraday || runtime.chartService),
            intradayChartReadOnly: !runtime.intraday && Boolean(runtime.chartService),
            intradayReplay: Boolean(runtime.intraday),
            intradayT0Suitability: compatLegacy,
            intradayReplayVwap: Boolean(runtime.intraday),
            marketIntel:true, marketNewsRefresh:true,
            aiMarketBrief:true, aiNoticeAudit:true, aiScreenerComment:true, reviewResearchSummary:true,
            intradayRetentionDays: Boolean(runtime.intraday),
            screenerContextVersion: true, screenerTencentMembers: true, screenerChannelStats: true,
            positionTrades: true, effectiveDefense: true,
            intradayT0: compatLegacy, coreIntradayT0: compatLegacy,
            autoBacktest: Boolean(studies),
            midLongMode: !compatLegacy,
            backtestOosBreakdown: true, scorecardAttribution: true
          },
          screenerContextVersion: screener.contextVersion(),
          serverDate: getShanghaiTime(now).dateStr
        };
        const today = getShanghaiTime(now).dateStr;
        const displaySignals = Object.fromEntries(Object.entries(latestSignals).map(([key, signal]) => [key, {
          ...signal,
          quoteCurrent: store.acceptsSignalQuote(signal, now, holidays),
          referenceQuoteCurrent: signal.levels?.quoteDate === today && isMarketQuoteCurrent({
            ...signal.levels, price: signal.price, quoteUnverified: false
          }, now, holidays)
        }]));
        for (const item of watchlist) {
          const signal = displaySignals[item.secid];
          const targetPause = status.targetDataErrors?.[item.secid];
          const marketPause = status.marketDataError || status.marketDecisionError;
          if (compatLegacy) {
            item.t0Suitability = evaluateT0Suitability({ symbol: item, watchItem: item, settings, now, holidays, signal,
              marketPaused: marketPause, targetPaused: targetPause,
              historicalStats: item.enabled && suitability ? suitability.get(store, item, now, holidays) : null });
            const context = { watchItem: item, signal, settings, now, holidays, marketPause, targetPause, marketSignal: currentMarketSignal };
            const observation = evaluateIntradayT0Status(context);
            if (item.positionStatus === 'holding') item.intradayT0 = observation;
            item.intradayT0Leg = scanner.intradayLegs.status(context, today);
            if (signal) signal.intradayT0 = observation;
          }
          if (!signal) continue;
          if (signal.quoteCurrent && !targetPause && (!marketPause || isChandelierExitSignal(signal)) &&
              signal.levels.watchId === item.id && signal.levels.decisionRevision === item.decisionRevision) {
            item.effectiveDefense = signal.levels.effectiveDefense;
          }
        }
        if (params.get('health') === '1') {
          return sendJson(response, 200, { ...features, scanner: status, watchlist, latestSignals: displaySignals, marketGateway, ...engine });
        }
        const sandboxes = simple ? [] : store.listSandboxes();
        const marketSnapshot = currentMarketSnapshot(store.latestMarketSnapshot(), now, holidays);
        return sendJson(response, 200, {
          ...features,
          scanner: status,
          marketGateway,
          ...engine,
          currentMarketSignal,
          intradayT0PolicySummary: compatLegacy ? { overridden: watchlist.filter(w => w.enabled && w.intradayT0?.policySource === 'target').length } : { overridden: 0 },
          intradayT0Events: compatLegacy ? scanner.intradayEvents(watchlist, latestSignals, now, holidays, status) : [],
          marketSnapshot,
          watchlist,
          latestSignals: displaySignals,
          recentSignals: store.recentSignals({ limit: 80 }).map(signal => ({
            ...signal, reviewAvailable: scanner.canReviewSignal(signal, holidays)
          })),
          radar: currentRadarSnapshot(store.latestRadarSnapshot(), store, now, holidays),
          scorecard: summarizeScorecard(store),
          scorecardRun: scanner.lastScorecardRun,
          sandboxes,
          sandboxStates: sandbox?.statusList(sandboxes.map(s => s.id)) ?? [],
          plans: store.listPlans(),
          emailLogs: store.recentEmailLogs(50),
          settings,
          enabledChannels: notifier.enabledChannels(settings),
          dailyReview: dailyReview.statusSummary(params.get('reviewDate') || ''),
          strategies: { global: ALLOWED_GLOBAL_STRATEGIES, target: ALLOWED_TARGET_STRATEGIES, labels: STRATEGY_LABELS },
          styleBenchmarks: { codes: ALLOWED_BENCHMARK_CODES, labels: STYLE_BENCHMARK_LABELS }
        });
      }

      if (request.method !== 'POST' || !api.has(urlPath)) {
        throw new AppError('请求入口不存在', { status: 404 });
      }
      requireConsoleOrigin(request, origin);
      const body = await readJsonObject(request);
      return sendJson(response, 200, await api.get(urlPath)(body));
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof AppError) {
        return sendJson(response, error.status, { error: error.message, code: error.code,
          ...(error.quoteDiagnostics ? { quoteDiagnostics: error.quoteDiagnostics } : {}),
          ...(error.code === 'watch_already_exists' && ALLOWED_POSITIONS.includes(error.existingStatus) ? { existingStatus: error.existingStatus } : {}) });
      }
      console.error(`请求处理失败: ${error?.message || error}`);
      return sendJson(response, 500, { error: error?.message || '本地操作失败', code: 'internal' });
    }
  };
  const server = runtime.server = createServer((request, response) => {
    const task = handleRequest(request, response).catch(() => response.destroy())
      .finally(() => runtime.requests.delete(task));
    runtime.requests.add(task);
  });

  await new Promise((ready, error) => {
    server.once('error', error);
    server.listen(port, '127.0.0.1', ready);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  if (autoSchedule) setScheduling(true);
  if (autoSchedule || autoDailyReview) runtime.intel?.start();
  if (autoDailyReview) dailyReview.start();

  return {
    origin,
    store,
    intraday: runtime.intraday,
    intel:runtime.intel,
    scanner,
    sandbox,
    dailyReview,
    get gatewayManager() { return runtime.gatewayManager; },
    setMarketMode,
    launchUrl: `${origin}/#session=${launchToken}`,
    issueLaunchUrl() {
      launchToken = randomBytes(32).toString('base64url');
      return `${origin}/#session=${launchToken}`;
    },
    setScheduling,
    onSchedulingChanged(listener) { onSchedulingChanged = listener; },
    close() {
      runtime.closing ??= closeLocalRuntime(runtime).finally(releaseLock);
      return runtime.closing;
    }
  };
}

function gatewayStartFailure(reason) {
  return new AppError(`无法启动 Python 行情网关：${reason || '探活超时，请确认 Python 行情网关可用'}`, {
    status: 502, code: 'gateway_start_failed'
  });
}

/** 停止接收请求并取消候选网关，排空任务后回收当前已接管的运行时。 */
async function closeLocalRuntime(runtime) {
  runtime.insights?.invalidate();
  runtime.studies?.close();
  const { server, requests, scanner, sandbox, store } = runtime;
  let forceClose;
  const serverClosed = new Promise(done => {
    if (!server) return done();
    server.close(() => {
      clearTimeout(forceClose);
      done();
    });
    server.closeIdleConnections();
    forceClose = setTimeout(() => server.closeAllConnections(), 3_000);
    forceClose.unref();
  });
  try {
    runtime.intraday?.pause();
    const stopped = await Promise.allSettled([
      serverClosed, scanner?.stop(), runtime.dailyReview?.stop(), runtime.cancelGatewayStart?.(), runtime.modeChange?.catch(() => {}), ...requests
    ]);
    const released = await Promise.allSettled([runtime.intel?.close(),runtime.intraday?.close(), runtime.gatewayManager?.stop(), sandbox?.closeAll()]);
    const failure = [...stopped, ...released].find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  } finally {
    store?.close();
  }
}

function matchesToken(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  const received = Buffer.from(actual);
  const token = Buffer.from(expected);
  return received.length === token.length && timingSafeEqual(received, token);
}

function readInteger(value, name, min, max) {
  return integer(typeof value === 'string' && value.trim() ? Number(value) : value, name, min, max);
}

/** 清理预览失败只影响该次配置变更。 */
async function retentionPreview(intraday, days) {
  if (intraday) {
    try { return await intraday.previewRetention(days); }
    catch { /* 不暴露数据库路径和供应商信息。 */ }
  }
  throw new AppError('分钟归档预览不可用，请稍后重试', { status: 503, code: 'retention_unavailable' });
}

function createApiRoutes({ store, intraday, compatLegacy = false, insights, sandbox, collector, mail, notifier, scanner, dailyReview, setScheduling, getGatewayManager, gatewayStatus, setMarketMode, withMarketOp, withLegacyMarket }) {
  const backtestBindingKey = randomBytes(32);
  // 行情版本用于判断是否失效，绑定凭据另行证明该策略通过了本次回测的全区间核验。
  const backtestBindingToken = (symbol, version, runId, strategy, identity) => createHmac('sha256', backtestBindingKey)
    .update(JSON.stringify([symbol.secid, symbol.kind, version, runId, strategy, identity])).digest('base64url');

  // 详情绑定仅可使用本次回测开始时的同一自选和同一决策版本。
  function expectedWatch(input, sym, { allowDisabled = false } = {}) {
    if (!Object.hasOwn(input, 'expectedWatchId') && !Object.hasOwn(input, 'expectedDecisionRevision')) return null;
    const id = text(input.expectedWatchId, '原自选 ID', { max: 80 });
    const revision = integer(input.expectedDecisionRevision, '原自选版本', 0, Number.MAX_SAFE_INTEGER);
    const current = store.findWatchBySecid(sym.secid);
    if (!current || (!allowDisabled && !current.enabled) || current.id !== id || current.kind !== sym.kind || current.decisionRevision !== revision) {
      throw busyError('自选身份或策略已变化，请重新回测', 'watch_revision_changed');
    }
    return [id, revision];
  }
  const readSymbol = input => normalizeTradableSymbol(input.code, text(input.kind, '类型', { optional: true }));
  const verifiedWatchQuote = async symbol => {
    const quote = await collector.lookupSymbol(symbol.secid, symbol.tencentCode);
    const name = requireListedSymbolName(symbol, quote?.name);
    const now = collector.now?.() ?? Date.now();
    if (!isMarketQuoteCurrent(quote, now, parseHolidays(store.settings().holidays))) {
      throw new AppError('证券报价已过期，暂无法核验名称', { status: 502, code: 'data_unavailable' });
    }
    return { ...quote, name };
  };
  return new Map([
    ['/api/scan/now', () => scanner.scanNow({ trigger: 'manual' })],
    ['/api/scan/target', input => scanner.scanSingleTarget(text(input.id, '标的ID'))],
    ['/api/scan/toggle', input => {
      setScheduling(Boolean(input.enabled));
      return scanner.status();
    }],
    ['/api/gateway/probe', withLegacyMarket(() => withMarketOp(async () => {
      const gatewayManager = getGatewayManager();
      if (gatewayManager) await gatewayManager.probe();
      return gatewayStatus();
    }))],
    ['/api/gateway/mode', withLegacyMarket(input => setMarketMode(text(input.mode, '行情模式')))],
    ['/api/watchlist/lookup', input => withMarketOp(async () => {
      const sym = readSymbol(input);
      const quote = await verifiedWatchQuote(sym);
      return { ...sym, name: quote.name, price: quote.price, pctChange: quote.pctChange };
    })],
    ['/api/watchlist/save', input => withMarketOp(async () => {
      const id = text(input.id, '标识', { optional: true, max: 80 }) || undefined;
      const existing = id ? store.watchItem(id) : null;
      const expectedRevision = id ? readWatchRevision(input) : undefined;
      if (input.createOnly !== undefined && typeof input.createOnly !== 'boolean') throw new AppError('仅新增标记无效');
      if (input.createOnly && input.id !== undefined) throw new AppError('仅新增时不能指定标识');
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new AppError('监控开关必须是布尔值');
      if (input.note === null || (input.benchmarkCode !== undefined && !String(input.benchmarkCode ?? '').trim())) throw new AppError('备注或风格基准无效');
      const enabled = input.enabled ?? (existing ? Boolean(existing.enabled) : true);
      const sym = readSymbol({ ...input, code: input.code === undefined ? existing?.secid : input.code });
      const checkDuplicate = () => {
        const duplicate = input.createOnly && store.findWatchBySecid(sym.secid);
        if (!duplicate) return;
        const error = busyError('标的已在账本中', 'watch_already_exists');
        error.existingStatus = duplicate.positionStatus;
        throw error;
      };
      checkDuplicate();
      const readPrice = (key, label) => input[key] === undefined ? existing?.[key] ?? null
        : input[key] === null ? null : decimal(input[key], label, { min: 0.001, max: 100000 });
      let name = existing?.name;
      const preferredStrategy = input.preferredStrategy !== undefined
        ? text(input.preferredStrategy, '专属策略')
        : (existing?.preferredStrategy || 'auto');
      if (!ALLOWED_TARGET_STRATEGIES.includes(preferredStrategy)) throw new AppError('专属策略无效');

      const benchmarkCode = input.benchmarkCode === undefined ? existing?.benchmarkCode ?? 'auto' : readBenchmarkConfig(input.benchmarkCode);

      const positionStatus = input.positionStatus !== undefined
        ? text(input.positionStatus, '持仓状态')
        : (existing?.positionStatus || 'flat');
      if (!ALLOWED_POSITIONS.includes(positionStatus)) throw new AppError('持仓状态无效');
      const details = readPositionDetails(input);
      if ((!existing && !store.findWatchBySecid(sym.secid)) ||
          (existing && enabled && (!existing.enabled || !isTradableSymbol(existing)))) {
        name = (await verifiedWatchQuote(sym)).name;
      }

      checkDuplicate();
      const saved = store.saveWatchItem({
        id,
        expectedRevision,
        ...sym,
        name: name || existing?.name || sym.code,
        enabled,
        targetBuyPrice: readPrice('targetBuyPrice', '目标买入价'),
        targetSellPrice: readPrice('targetSellPrice', '目标卖出价'),
        stopLossPrice: readPrice('stopLossPrice', '止损价'),
        preferredStrategy,
        benchmarkCode,
        positionStatus,
        ...details,
        note: input.note === undefined ? existing?.note ?? '' : text(input.note, '备注', { optional: true, max: 200 })
      });
      if (!saved.enabled) scanner.forgetTarget(saved.secid);
      return saved;
    })],
    ['/api/watchlist/ack-migration', input => store.acknowledgeWatchStrategyMigration(
      text(input.id, '标的ID', { max: 80 }), readWatchRevision(input)
    )],
    ['/api/watchlist/open-position', input => store.openInitialStockPosition(text(input.id, '标的ID'), {
      expectedRevision: readWatchRevision(input),
      costPrice: decimal(input.costPrice, '建仓成交价', { min: 0.001, max: 100000 }),
      holdingShares: integer(input.holdingShares, '建仓股数', 1, 1e9)
    })],
    ['/api/watchlist/position', input => {
      if (Object.hasOwn(input, 'operation')) {
        return recordTrade(input, store, scanner, collector.now?.() ?? Date.now());
      }
      if (['executionPrice', 'executionShares', 'expectedTradeDate'].some(key => Object.hasOwn(input, key))) {
        throw new AppError('成交登记必须指定操作类型');
      }
      const id = text(input.id, '标的ID');
      const expectedRevision = readWatchRevision(input);
      const positionStatus = text(input.positionStatus, '持仓状态');
      if (!ALLOWED_POSITIONS.includes(positionStatus)) throw new AppError('持仓状态无效');
      const details = readPositionDetails(input);
      const valuationRebaseDate = input.valuationRebaseDate;
      const valuationBreakKey = input.valuationBreakKey === undefined ? undefined
        : text(input.valuationBreakKey, '价格口径断点凭证', { max: 80 });
      if (input.confirmCurrentBasis === true) {
        if (positionStatus === 'holding' && !(details.costPrice > 0)) throw new AppError('请填写当前价格口径的持仓成本');
        if (positionStatus === 'sold_watch' && !(details.lastSellPrice > 0)) throw new AppError('请填写当前价格口径的卖出观察基准');
        if (positionStatus === 'flat') throw new AppError('请先选择持仓或卖后观察状态');
        if (valuationRebaseDate !== undefined && !isBarDate(valuationRebaseDate)) throw new AppError('除权日期无效');
      }
      if (input.prefilledSignalId !== undefined || input.prefilledQuoteObservedAt !== undefined) {
        scanner.assertPositionPrefillAvailable(store.watchItem(id), {
          signalId: text(input.prefilledSignalId, '参考信号 ID', { max: 80 }),
          quoteObservedAt: integer(input.prefilledQuoteObservedAt, '参考报价时间', 1, Number.MAX_SAFE_INTEGER),
          price: positionStatus === 'holding' ? details.costPrice : positionStatus === 'sold_watch' ? details.lastSellPrice : null
        });
      }
      if (input.stopLossSale !== undefined && typeof input.stopLossSale !== 'boolean') throw new AppError('止损卖出标记无效');
      return store.updateWatchPosition(id, { positionStatus, ...details, stopLossSale: input.stopLossSale === true,
        confirmCurrentBasis: input.confirmCurrentBasis === true, valuationRebaseDate, valuationBreakKey, expectedRevision });
    }],
    ['/api/watchlist/strategy', input => withMarketOp(async () => {
      const strategy = text(input.strategy, '专属策略');
      if (!ALLOWED_TARGET_STRATEGIES.includes(strategy)) throw new AppError('专属策略无效');
      const id = text(input.id, '标的ID', { optional: true, max: 80 });
      const sym = id ? store.watchItem(id) : readSymbol(input);
      requireTradableSymbol(sym);
      const existing = id ? sym : store.findWatchBySecid(sym.secid);
      const expectedRevision = id && input.decisionRevision !== undefined ? readWatchRevision(input) : existing?.decisionRevision;
      if (existing && existing.kind !== sym.kind) throw new AppError('自选标的类型与回测类型不一致，请先核对自选中的证券类型', {
        status: 409, code: 'watch_kind_mismatch'
      });
      const fromBacktest = ['historyVersion', 'styleHistoryVersion', 'bindingRunId', 'bindingToken'].some(key => Object.hasOwn(input, key));
      const identity = expectedWatch(input, sym);
      if (identity && (!fromBacktest || id !== identity[0] || input.decisionRevision !== identity[1])) {
        throw new AppError('请使用原自选和原版本绑定');
      }
      const isAtrStyle = ATR_STYLE_STRATEGIES.has(strategy);
      const requestedBenchmark = input.benchmarkCode === undefined ? null : readBenchmarkConfig(input.benchmarkCode);
      const submittedVersion = isAtrStyle ? (input.styleHistoryVersion ?? input.historyVersion) : input.historyVersion;
      const validateVersion = () => {
        if (!fromBacktest) return;
        const current = store.findWatchBySecid(sym.secid);
        if (existing?.id !== current?.id || (current && !current.enabled)) {
          throw busyError('自选或启停状态已变更，请刷新后重试', 'watch_revision_changed');
        }
        const benchmarkConfig = current?.benchmarkCode ?? requestedBenchmark ?? 'auto';
        const now = collector.now?.() ?? Date.now();
        const version = isAtrStyle
          ? currentStyleBacktestVersion(store, sym, now, benchmarkConfig)
          : currentBacktestVersion(store, sym, now);
        if (!version || submittedVersion !== version) throw new AppError(
          isAtrStyle ? '风格基准配置或行情已更新/失效，请重新运行回测后绑定第 9 套策略' : '行情已更新或失效，请重新运行回测后绑定',
          { status: 409, code: 'backtest_history_changed' }
        );
      };
      validateVersion();
      const { name } = await verifiedWatchQuote(sym);
      validateVersion();
      if (fromBacktest && (typeof input.bindingRunId !== 'string' ||
          !matchesToken(input.bindingToken, backtestBindingToken(sym, submittedVersion, input.bindingRunId, strategy, identity)))) {
        throw busyError('该策略未通过本次回测的绑定核验，请使用可绑定的回测结果', 'backtest_strategy_unavailable');
      }
      if (existing) {
        const current = store.watchItem(existing.id);
        requireTradableSymbol(current);
        return store.setWatchPreferredStrategy(current.id, strategy, expectedRevision);
      }
      return store.saveWatchItem({ ...sym, name, enabled: true, preferredStrategy: strategy,
        benchmarkCode: requestedBenchmark ?? 'auto' });
    })],
    ['/api/intraday-t0/leg', input => {
      const now = collector.now?.() ?? Date.now();
      const settings = store.settings();
      const item = store.watchItem(text(input.watchId, '持仓ID'));
      const risk = store.holdingRiskStatus(item, now, parseHolidays(settings.holidays));
      return scanner.intradayLegs.save({ ...item, ...risk }, input, scanner, settings, now);
    }],
    ['/api/intraday-t0/leg/clear', input => {
      const item = store.watchItem(text(input.watchId, '持仓ID'));
      return scanner.intradayLegs.remove(item, getShanghaiTime(collector.now?.() ?? Date.now()).dateStr, input.legId);
    }],
    ['/api/intraday-t0/policy', input => {
      const item = store.watchItem(text(input.watchId, '持仓ID'));
      const settings = store.settings();
      const targets = settings.intradayT0Targets;
      if (!Object.hasOwn(input, 'expectedPolicy')) throw new AppError('缺少原做 T 模式', { code: 'invalid_request' });
      if (readWatchRevision(input) !== item.decisionRevision || item.positionStatus !== 'holding' ||
          (targets[item.secid] ?? null) !== input.expectedPolicy) throw busyError('持仓或做 T 模式已变更，请刷新');
      if (input.policy === null) delete targets[item.secid];
      else targets[item.secid] = checkPolicy(input.policy);
      store.saveSettings({ intradayT0Targets: targets });
      if (input.policy !== input.expectedPolicy) scanner.invalidateIntradayNotifications(item.id);
      return intradayPolicy(item, settings);
    }],
    ['/api/watchlist/delete', input => {
      const item = store.deleteWatchItem(text(input.id, '标的ID'), readWatchRevision(input));
      scanner.intradayLegs.discard(item.id);
      scanner.invalidateIntradayNotifications(item.id);
      scanner.forgetTarget(item.secid);
      return item;
    }],
    ['/api/radar/scan', () => withMarketOp(() => scanSectorRotationRadar(collector, store))],
    ['/api/rotation/backtest', input => withMarketOp(async () => {
      const settings = store.settings();
      const days = readInteger(input.days ?? 300, '轮动回测周期(交易日)', 90, 550);
      const initialCapital = decimal(input.initialCapital ?? 100_000, '初始资金', { min: 10000, max: 1e8 });
      const { commissionRate, minCommission, slippageRate } = resolveTradingCosts(input, settings);
      const holidays = parseHolidays(settings.holidays);
      const limit = Math.min(660, days + 80);
      const now = collector.now?.() ?? Date.now();
      const benchmarkHist = await collector.collectBenchmarkHistory(limit, { requireCurrent: true });
      const completedSh = filterCompletedDailyBars(benchmarkHist?.raw ?? [], now);
      requireBacktestThroughLatestClose(completedSh, now, holidays);
      const etfHistoryMap = {};
      for (let offset = 0; offset < RADAR_ETF_POOL.length; offset += 3) {
        await Promise.all(RADAR_ETF_POOL.slice(offset, offset + 3).map(async meta => {
          const sym = normalizeTradableSymbol(meta.code, 'etf');
          try {
            const seg = await collector.collectSegmentedBacktestHistory(sym, limit, { listedDate: meta.listedDate });
            etfHistoryMap[meta.code] = {
              ...seg,
              verifiedSegments: (seg.verifiedSegments || []).map(s => ({
                raw: filterCompletedDailyBars(s.raw, now),
                adjusted: filterCompletedDailyBars(s.adjusted, now)
              })).filter(s => s.raw.length)
            };
          } catch (error) {
            if (error.code !== 'data_unavailable') return error; // 验证要求与非行情异常由接口原样返回
            etfHistoryMap[meta.code] = { ok: false, listedDate: meta.listedDate };
          }
          return null;
        })).then(errors => {
          const error = errors.find(Boolean);
          if (error) throw error;
        });
      }
      const deliveredAt = collector.now?.() ?? Date.now();
      requireBacktestThroughLatestClose(completedSh, deliveredAt, holidays);
      verifyBacktestInput(store, { tencentCode: 'sh000001' }, { historyVersion: benchmarkHist.historyVersion }, holidays);
      for (const meta of RADAR_ETF_POOL) {
        const input = etfHistoryMap[meta.code];
        const symbol = normalizeTradableSymbol(meta.code, 'etf');
        if (input?.rotationVersion) {
          const snapshot = store.readRotationHistory(symbol.tencentCode);
          const calendarKey = JSON.stringify([...new Set(parseHolidays(store.settings().holidays))].sort());
          if (snapshot?.rotationVersion !== input.rotationVersion || snapshot.calendarKey !== calendarKey) {
            throw new AppError('轮动回测期间已核验日 K 或交易日历发生变化，请重试',
              { status: 409, code: 'backtest_history_changed' });
          }
        } else if (input?.historyVersion) {
          verifyBacktestInput(store, symbol, { historyVersion: input.historyVersion }, holidays);
        }
      }
      return runRotationBacktest({
        pool: RADAR_ETF_POOL,
        etfHistoryMap,
        marketDailyBars: completedSh,
        holidays,
        days,
        initialCapital,
        commissionRate,
        minCommission,
        slippageRate
      });
    })],
    ['/api/scorecard/evaluate', () => withMarketOp(async () => {
      const result = await scanner.evaluateScorecard({ forceRecalc: true });
      if (!result.checkedTargets && result.errors.length) {
        const issue = result.errors.find(item => item.verificationRequired) ?? result.errors[0];
        throw new AppError(`复盘未完成：${issue.target} ${issue.error}`,
          { status: issue.code === 'scorecard_history_changed' ? 409 : 502, code: issue.code });
      }
      return result;
    })],
    ['/api/signals/review', input => scanner.reviewSignalNow(text(input.id, '信号ID'))],
    ['/api/signals/email', async input => {
      const signal = store.getSignal(text(input.id, '信号ID'));
      if (!signal) throw new AppError('信号记录不存在', { status: 404 });
      scanner.assertSignalAvailable(signal);
      store.pinSignalToHistory(signal);
      const latestMarket = isChandelierExitSignal(signal) ? null : scanner.marketDecision().currentMarketSignal;
      const result = await notifier.sendSignal(signal, latestMarket, '手动推送');
      if (!result.sent) throw new AppError(`推送失败：${result.error}`, { status: 502 });
      store.updateSignalEmail(signal.id, { emailed: true, emailStatus: `手动${result.summary || '已推送'}` });
      return result;
    }],
    ['/api/sandboxes/open', withLegacyMarket(input => sandbox.openManual(store.sandbox(text(input.id, '沙盒ID'))))],
    ['/api/sandboxes/close', withLegacyMarket(input => sandbox.closeManual(store.sandbox(text(input.id, '沙盒ID')).id))],
    ['/api/sandboxes/probe', withLegacyMarket(input => withMarketOp(() => collector.probeSandbox(text(input.id, '沙盒ID'))))],
    ['/api/sandboxes/verify', withLegacyMarket(() => withMarketOp(() => collector.openMarketVerification()))],
    ['/api/sandboxes/sleep', withLegacyMarket(async input => ({
      slept: await sandbox.sleepResident(store.sandbox(text(input.id, '沙盒ID')).id)
    }))],
    ['/api/sandboxes/reset', withLegacyMarket(input => sandbox.resetProfile(store.sandbox(text(input.id, '沙盒ID')).id))],
    ['/api/plans/save', input => {
      const id = text(input.id, '任务ID', { optional: true, max: 80 }) || undefined;
      const label = text(input.label, '任务名称', { max: 80 });
      const cronExpression = parseCron(text(input.cronExpression, 'Cron 表达式', { max: 100 })).expression;
      nextCronTime(cronExpression, Date.now());
      return store.savePlan({ id, label, jobType: 'summary_email', cronExpression, enabled: input.enabled !== false });
    }],
    ['/api/plans/delete', input => store.deletePlan(text(input.id, '任务ID'))],
    ['/api/plans/run', async input => {
      if (!compatLegacy) {
        throw new AppError('当前为中长周期模式，旧盘面定时汇总任务已停用', { status: 409, code: 'legacy_feature_disabled' });
      }
      const plan = store.plan(text(input.id, '任务ID'));
      return await scanner.runCronPlan(plan, Date.now());
    }],
    ['/api/cron/preview', input => previewCron(
      text(input.expression, 'Cron 表达式', { max: 100 }),
      integer(input.count ?? 5, '预览次数', 1, 10)
    )],
    ['/api/kline/rebuild', input => withMarketOp(async () => {
      const sym = readSymbol(input);
      // 旧客户端的 all 请求同样重建当前支持的日 K。
      if (input.period !== 'all') requireDailyTimeframe(input.period);
      return await collector.rebuildTargetKlines(sym);
    })],
    ['/api/backtest/run', input => withMarketOp(async () => {
      const sym = readSymbol(input);
      const identity = expectedWatch(input, sym, { allowDisabled: true });
      const watched = store.findWatchBySecid(sym.secid);
      if (watched && watched.kind === sym.kind) requireTradableSymbol(watched);
      requireDailyTimeframe(input.timeframe);
      const settings = store.settings();
      const initialCapital = decimal(input.initialCapital ?? 100_000, '初始资金', { min: 10000, max: 1e8 });
      const { commissionRate, minCommission, slippageRate } = resolveTradingCosts(input, settings);
      const holidays = parseHolidays(settings.holidays);

      const days = readInteger(input.days ?? 300, '回测周期(交易日)', 90, 550);
      const includeChart = input.includeChart === true;
      const benchmarkConfig = input.benchmarkCode === undefined ? watched?.benchmarkCode ?? 'auto' : readBenchmarkConfig(input.benchmarkCode);
      const targetLen = days + BACKTEST_WARMUP;
      // 多拉 2 根用于补偿盘中未收盘 K 线剔除，过滤后再精确截回 targetLen，确保请求 180 日即精确回测 180 日
      const hist = await collector.collectBacktestHistory(sym, targetLen + 2, { benchmarkConfig, requiredBars: targetLen });
      requireListedSymbolName(sym, hist.name);
      const now = collector.now?.() ?? Date.now();
      const completedBars = filterCompletedDailyBars(hist.bars, now).slice(-targetLen);
      const firstDate = completedBars[0]?.date || '';
      const completedRaw = hist.rawBars
        ? filterCompletedDailyBars(hist.rawBars, now).filter(b => !firstDate || b.date >= firstDate)
        : null;
      requireBacktestThroughLatestClose(completedBars, now, holidays);
      if (completedRaw) requireBacktestThroughLatestClose(completedRaw, now, holidays);
      const styleBench = hist.styleBenchmark ?? null;
      const styleBenchAtStart = styleBench?.effectiveCode
        ? verifiedStyleHistoryVersion(store, styleBench.effectiveCode, latestCompletedTradingDate(now, holidays), holidays) : null;
      const styleDataChanged = Boolean(styleBench?.available && styleBench.version !== styleBenchAtStart);
      const historyEvidence = hist.historyEvidence ? { ...hist.historyEvidence, holidays } : null;
      // 风格证据失效时只撤掉第 9 套输入，排名从仍有有效证据的策略重新产生。
      if (styleDataChanged && historyEvidence) historyEvidence.styleMarketDailyBars = null;
      const result = compareAllStrategies({
        bars: completedBars,
        rawBars: completedRaw,
        historyEvidence,
        symbol: sym,
        name: hist.name,
        initialCapital,
        commissionRate,
        minCommission,
        slippageRate,
        includeChart
      });
      const deliveredAt = collector.now?.() ?? Date.now();
      requireBacktestThroughLatestClose(completedBars, deliveredAt, holidays);
      if (completedRaw) requireBacktestThroughLatestClose(completedRaw, deliveredAt, holidays);
      const historyVersion = verifyBacktestInput(store, sym, hist, holidays);
      const latestClose = latestCompletedTradingDate(deliveredAt, holidays);
      const currentWatch = store.findWatchBySecid(sym.secid);
      const originalWatch = identity ? watched.enabled && currentWatch?.enabled && currentWatch.id === identity[0] &&
        currentWatch.decisionRevision === identity[1] && currentWatch.kind === sym.kind :
        (!watched || watched.enabled) && (!currentWatch || currentWatch.enabled);
      const canBind = Boolean(originalWatch && historyVersion && !hist.historyEvidence?.archiveLimited && !hist.historyEvidence?.benchmarkArchiveLimited &&
        result.period.tradingDays === days && result.period.endDate === latestClose && result.historyCoverage.canCompare &&
        currentBacktestVersion(store, sym, deliveredAt) === historyVersion);
      const collectedStyleVersion = styleBench?.effectiveCode
        ? styleHistoryVersionKey(historyVersion, {
          benchmarkConfig, effectiveStyleBenchmarkCode: styleBench.effectiveCode, styleBenchmarkVersion: styleBench.version
        }) : null;
      const styleBenchStable = Boolean(styleBench?.available && !styleBench.archiveLimited && !styleDataChanged &&
        collectedStyleVersion && currentStyleBacktestVersion(store, sym, deliveredAt, benchmarkConfig) === collectedStyleVersion);
      const styleHistoryVersion = canBind && styleBenchStable ? collectedStyleVersion : null;
      const snapshotVersion = createHash('sha256').update(JSON.stringify([
        days, result.period.startDate, result.period.endDate, sym.secid,
        hist.historyVersion ?? completedRaw ?? completedBars,
        hist.benchmarkVersion ?? hist.historyEvidence?.marketDailyBars ?? null,
        benchmarkConfig, styleBench?.effectiveCode ?? null, styleDataChanged ? null : styleBench?.version ?? null,
        [...new Set(holidays)].sort(), [initialCapital, commissionRate, minCommission, slippageRate]
      ])).digest('base64url');
      const bindingRunId = canBind ? randomBytes(16).toString('base64url') : null;
      const finalResults = result.results.map(strategy => {
        const isAtr = ATR_STYLE_STRATEGIES.has(strategy.strategyId);
        if (isAtr) {
          if (canBind && styleHistoryVersion && !strategy.comparisonUnavailableReason) {
            return {
              ...strategy,
              styleHistoryVersion,
              bindingToken: backtestBindingToken(sym, styleHistoryVersion, bindingRunId, strategy.strategyId, identity)
            };
          }
          if (styleDataChanged) {
            const reason = '风格基准日 K 已更新，第 9 套需重新回测';
            return { ...strategy, styleHistoryVersion: null, inSampleRankScore: null, inSampleUnavailableReason: reason, comparisonUnavailableReason: reason };
          }
          return {
            ...strategy,
            styleHistoryVersion: null,
            comparisonUnavailableReason: styleBench?.archiveLimited
              ? '风格基准日 K 未覆盖本次回测区间，第 9 套暂不可绑定'
              : strategy.comparisonUnavailableReason || (canBind && !styleBenchStable ? '风格基准日 K 未就绪或已更新，第 9 套暂不可绑定' : '')
          };
        }
        return canBind && !strategy.comparisonUnavailableReason
          ? { ...strategy, bindingToken: backtestBindingToken(sym, historyVersion, bindingRunId, strategy.strategyId, identity) }
          : strategy;
      });
      const final = summarizeStrategies(finalResults, result.historyCoverage.canCompare);
      return {
        timeframe: 'day',
        timeframeLabel: '日K（长期宏观）',
        historyVersion: canBind ? historyVersion : null,
        styleHistoryVersion,
        styleBenchmark: styleDataChanged ? { ...styleBench, available: false, version: null } : styleBench,
        snapshotVersion,
        ...result,
        canBind,
        verificationRequired: hist.verificationRequired === true,
        bindingRunId,
        bestStrategyId: final.bestStrategyId,
        historyCoverage: { ...result.historyCoverage, canRank: final.bestStrategyId !== null },
        diagnosis: final.bestStrategyId === result.bestStrategyId ? result.diagnosis : '风格基准已更新，样本内排名已重新核验。',
        results: final.strategies
      };
    })],
    ['/api/settings/save', async input => {
      const patch = {};
      if (Object.hasOwn(input, 'intradayMinuteRetentionDays')) {
        const days = integer(input.intradayMinuteRetentionDays, '分钟保留天数', 30, 1095);
        const previous = store.settings();
        if (!previous.intradayRetentionConfirmed || days < previous.intradayMinuteRetentionDays) {
          if (!input.intradayRetentionPreviewToken) throw busyError('请先预览并确认，调大天数无法找回已删归档', 'retention_confirmation_required');
          const preview = await retentionPreview(intraday, days);
          const latest = store.settings();
          if (preview.previewToken !== input.intradayRetentionPreviewToken ||
              preview.today !== getShanghaiTime(intraday.now()).dateStr ||
              preview.currentDays !== latest.intradayMinuteRetentionDays || preview.enabled !== latest.intradayRetentionConfirmed)
            throw busyError('清理范围已变化，请重新预览确认', 'retention_preview_changed');
        }
        patch.intradayMinuteRetentionDays = days;
        patch.intradayRetentionConfirmed = true;
      }
      const current = store.settings({ strict: true });
      if (Object.hasOwn(input, 'dataEngine')) patch.dataEngine = readDataEngine(input.dataEngine);
      if (input.strategyMode != null) {
        const mode = text(input.strategyMode, '策略模式');
        if (!ALLOWED_GLOBAL_STRATEGIES.includes(mode)) throw new AppError('策略模式无效');
        patch.strategyMode = mode;
      }
      if (input.scanIntervalSeconds != null) patch.scanIntervalSeconds = readInteger(input.scanIntervalSeconds, '扫描间隔(秒)', 10, 3600);
      if (input.scanOutsideTradingHours != null) patch.scanOutsideTradingHours = Boolean(input.scanOutsideTradingHours);
      if (input.autoSleepSandbox != null) patch.autoSleepSandbox = Boolean(input.autoSleepSandbox);
      if (input.hideAutomation != null) patch.hideAutomation = Boolean(input.hideAutomation);
      if (input.buyThreshold != null) patch.buyThreshold = readInteger(input.buyThreshold, '买入阈值', 51, 95);
      if (input.strongBuyThreshold != null) patch.strongBuyThreshold = readInteger(input.strongBuyThreshold, '强买阈值', 60, 99);
      if (input.sellThreshold != null) patch.sellThreshold = readInteger(input.sellThreshold, '卖出阈值', 5, 49);
      if (input.strongSellThreshold != null) patch.strongSellThreshold = readInteger(input.strongSellThreshold, '强卖阈值', 1, 40);
      // 强校验买卖阈值严格递增，防止保存成强买 <= 买入或强卖 >= 卖出导致档位互相覆盖
      const effStrongSell = patch.strongSellThreshold ?? current.strongSellThreshold;
      const effSell = patch.sellThreshold ?? current.sellThreshold;
      const effBuy = patch.buyThreshold ?? current.buyThreshold;
      const effStrongBuy = patch.strongBuyThreshold ?? current.strongBuyThreshold;
      if (!(effStrongSell < effSell && effSell < effBuy && effBuy < effStrongBuy)) {
        throw new AppError(`买卖阈值须满足严格递增：强卖(${effStrongSell}) < 卖出(${effSell}) < 买入(${effBuy}) < 强买(${effStrongBuy})`);
      }
      if (input.alertCooldownMinutes != null) patch.alertCooldownMinutes = readInteger(input.alertCooldownMinutes, '提醒冷却分钟数', 1, 1440);
      if (input.alertOnMarketSignal != null) patch.alertOnMarketSignal = Boolean(input.alertOnMarketSignal);
      if (Object.hasOwn(input, 'intradayT0Targets')) throw new AppError('请在单标的详情修改做 T 模式', { code: 'invalid_request' });
      if ('intradayT0DefaultPolicy' in input || 'intradayT0AlertBudget' in input) {
        const next = intradaySettings(input, current);
        patch.intradayT0DefaultPolicy = next.intradayT0DefaultPolicy;
        patch.intradayT0AlertBudget = next.intradayT0AlertBudget;
      }
      if (Object.hasOwn(input, 'alertOnIntradayT0')) {
        if (typeof input.alertOnIntradayT0 !== 'boolean') throw new AppError('日内做 T 通知开关必须是布尔值');
        patch.alertOnIntradayT0 = input.alertOnIntradayT0;
      }
      if (input.alertOnWatchlistSignal != null) patch.alertOnWatchlistSignal = Boolean(input.alertOnWatchlistSignal);
      if (input.alertMinLevel != null) {
        const lv = text(input.alertMinLevel, '提醒级别');
        if (!['strong', 'actionable', 'all'].includes(lv)) throw new AppError('提醒级别无效');
        patch.alertMinLevel = lv;
      }
      if (input.holidays != null) patch.holidays = text(input.holidays, '节假日列表', { optional: true, max: 2000 });

      if (input.tradingCosts != null) {
        const tc = record(input.tradingCosts, '默认交易费用配置');
        patch.tradingCosts = resolveTradingCosts(tc, current);
      }

      if (input.smtp != null) {
        const s = record(input.smtp, 'SMTP 配置');
        const passInput = text(s.pass ?? '', 'SMTP 授权码', { optional: true, max: 200 });
        patch.smtp = {
          enabled: Boolean(s.enabled),
          host: text(s.host ?? '', 'SMTP 服务器', { optional: true, max: 150 }),
          port: readInteger(s.port ?? 465, 'SMTP 端口', 1, 65535),
          secure: Boolean(s.secure),
          user: text(s.user ?? '', '发件邮箱', { optional: true, max: 150 }),
          from: text(s.from ?? current.smtp.from ?? '', '发件显示名', { optional: true, max: 150 }),
          to: text(s.to ?? '', '收件邮箱', { optional: true, max: 300 })
        };
        patch.smtp.pass = restoreNotificationSecret('smtp', passInput, current, patch.smtp);
      }

      if (input.push != null) {
        const p = record(input.push, '推送配置');
        patch.push = {};
        if (p.bark && typeof p.bark === 'object') {
          const dk = text(p.bark.deviceKey ?? '', 'Bark Device Key', { optional: true, max: 200 });
          const lv = text(p.bark.level ?? 'timeSensitive', 'Bark 提醒级别', { optional: true, max: 40 }) || 'timeSensitive';
          patch.push.bark = {
            enabled: Boolean(p.bark.enabled),
            serverUrl: httpEndpoint(text(p.bark.serverUrl ?? 'https://api.day.app', 'Bark 服务地址', { optional: true, max: 200 }) ||
              'https://api.day.app', 'Bark 服务地址'),
            sound: text(p.bark.sound ?? 'bell', 'Bark 提示音', { optional: true, max: 60 }) || 'bell',
            level: ['active', 'timeSensitive', 'passive'].includes(lv) ? lv : 'timeSensitive'
          };
          patch.push.bark.deviceKey = restoreNotificationSecret('bark', dk, current, patch.push.bark);
        }
        if (p.wxpusher && typeof p.wxpusher === 'object') {
          const tk = text(p.wxpusher.appToken ?? '', 'WxPusher appToken', { optional: true, max: 200 });
          patch.push.wxpusher = {
            enabled: Boolean(p.wxpusher.enabled),
            appToken: restoreNotificationSecret('wxpusher', tk, current),
            uids: text(p.wxpusher.uids ?? '', 'WxPusher UIDs', { optional: true, max: 400 })
          };
        }
        if (p.pushplus && typeof p.pushplus === 'object') {
          const tk = text(p.pushplus.token ?? '', 'PushPlus Token', { optional: true, max: 200 });
          patch.push.pushplus = {
            enabled: Boolean(p.pushplus.enabled),
            token: restoreNotificationSecret('pushplus', tk, current)
          };
        }
        if (p.serverchan && typeof p.serverchan === 'object') {
          const sk = text(p.serverchan.sendKey ?? '', 'Server酱 SendKey', { optional: true, max: 200 });
          patch.push.serverchan = {
            enabled: Boolean(p.serverchan.enabled),
            sendKey: restoreNotificationSecret('serverchan', sk, current)
          };
        }
      }

      if (input.llm != null) {
        const l = record(input.llm, '大模型配置');
        const { baseUrl, apiKey, model } = resolveAiEndpointConfig(l, current.llm);
        patch.llm = {
          enabled: Boolean(l.enabled ?? current.llm.enabled),
          baseUrl, apiKey, model,
          triggerOnAlert: Boolean(l.triggerOnAlert ?? current.llm.triggerOnAlert),
          timeoutSeconds: readInteger(l.timeoutSeconds ?? current.llm.timeoutSeconds, 'AI 超时秒数', 5, 120)
        };
      }

      if (input.dailyReview != null) {
        const dr = record(input.dailyReview, '每日盘后复盘配置');
        const scheduleTime = text(dr.scheduleTime ?? current.dailyReview?.scheduleTime ?? DEFAULT_REVIEW_TIME, '复盘时间', { optional: true, max: 10 }) || DEFAULT_REVIEW_TIME;
        if (reviewScheduleMinutes(scheduleTime) == null) throw new AppError('复盘时间须为 15:05～23:59，格式为 HH:MM');
        patch.dailyReview = {
          enabled: Boolean(dr.enabled ?? current.dailyReview.enabled),
          scheduleTime,
          model: text(dr.model ?? current.dailyReview.model, '复盘模型名称', { optional: true, max: 100 }),
          timeoutSeconds: readInteger(dr.timeoutSeconds ?? current.dailyReview.timeoutSeconds, '复盘超时秒数', 30, 300),
          includeExactAmounts: (dr.includeExactAmounts ?? current.dailyReview.includeExactAmounts) === true,
          autoPush: (dr.autoPush ?? current.dailyReview.autoPush) !== false
        };
      }

      if (input.hithink != null) {
        const ht = record(input.hithink, '同花顺 API 配置');
        const oldBase = (current.hithink?.baseUrl || DEFAULT_HITHINK_BASE_URL).trim().replace(/\/+$/, '');
        const rawBaseInput = text(ht.baseUrl ?? oldBase, '同花顺 API 地址', { optional: true, max: 300 });
        const rawBase = validateHithinkBaseUrl(rawBaseInput);
        const rawKey = Object.hasOwn(ht, 'apiKey')
          ? text(ht.apiKey ?? '', '同花顺 API Key', { optional: true, max: 200 })
          : (current.hithink?.apiKey ? SECRET_MASK : '');
        const apiKey = restoreBoundSecret(rawKey, { baseUrl: oldBase, apiKey: current.hithink?.apiKey || '' }, { baseUrl: rawBase }, 'apiKey', ['baseUrl']);
        if (apiKey && /[\x00-\x1f\x7f]/.test(apiKey)) throw new AppError('同花顺 API Key 含无效字符');
        patch.hithink = {
          enabled: Boolean(ht.enabled ?? current.hithink?.enabled),
          baseUrl: rawBase,
          apiKey,
          timeoutSeconds: readInteger(ht.timeoutSeconds ?? current.hithink?.timeoutSeconds ?? 10, '同花顺 API 超时秒数', 5, 30)
        };
      }

      store.saveSettings(patch);
      if (['llm','hithink'].some(key => patch[key] && Object.entries(patch[key]).some(([k,v]) => current[key]?.[k] !== v)) ||
          patch.holidays !== undefined && patch.holidays !== current.holidays) insights?.invalidate();
      if (patch.intradayRetentionConfirmed) void intraday?.maintainRetention();
      if (patch.alertOnIntradayT0 === false && current.alertOnIntradayT0 ||
          patch.alertOnWatchlistSignal === false && current.alertOnWatchlistSignal ||
          patch.intradayT0DefaultPolicy !== undefined && patch.intradayT0DefaultPolicy !== current.intradayT0DefaultPolicy)
        scanner.invalidateIntradayNotifications();
      if (patch.hithink && (
        patch.hithink.enabled !== current.hithink?.enabled ||
        patch.hithink.baseUrl !== current.hithink?.baseUrl ||
        patch.hithink.apiKey !== current.hithink?.apiKey
      )) {
        collector.resetHithinkClient?.();
      }
      if (patch.holidays !== undefined && patch.holidays !== current.holidays) await getGatewayManager()?.syncCalendar();
      return store.publicSettings();
    }],
    ['/api/push/test', async input => {
      const channel = text(input.channel, '推送通道');
      if (!NOTIFICATION_CHANNELS.includes(channel)) throw new AppError('不支持的推送通道');
      const current = store.settings();
      const override = restoreNotificationConfig(channel, input.config, current);
      return await notifier.testChannel(channel, override);
    }],
    ['/api/mail/test', input => {
      const current = store.settings();
      return mail.sendTestEmail(restoreNotificationConfig('smtp', input.smtp, current));
    }],
    ['/api/mail/summary', () => scanner.sendCurrentSummary('A股盘面即时汇总')],
    ['/api/review/daily/run', input => dailyReview.startAsync({
      date: text(input.date ?? '', '复盘日期', { optional: true, max: 20 }) || undefined,
      force: Boolean(input.force),
      skipScan: Boolean(input.skipScan),
      push: input.push === undefined ? undefined : Boolean(input.push),
      trigger: 'manual'
    })],
    ['/api/review/daily/push', input => dailyReview.pushSavedReview(
      text(input.date ?? '', '复盘日期', { optional: true, max: 20 }) || ''
    )],
    ['/api/review/daily/test', input => dailyReview.testAi(input)]
  ]);
}

function requireDailyTimeframe(input) {
  if (input == null || input === 'day') return;
  throw new AppError('当前版本仅支持日 K 回测', { code: 'invalid_request' });
}

/** 采集结束时复核完整收盘窗口，跨过 15:05 后必须包含当天日 K。 */
function requireBacktestThroughLatestClose(bars, now, holidays) {
  const latest = latestCompletedTradingDate(now, holidays);
  if (!bars.length || bars.at(-1).date < latest) {
    throw new AppError(`回测缺少 ${latest} 的已核验收盘日 K，请刷新行情后重试`, { status: 502, code: 'data_unavailable' });
  }
}

/** 回测交付前核对本次使用的日历、标的和基准日线版本。 */
function verifyBacktestInput(store, symbol, input, holidays) {
  const holidayChanged = historyCalendarKey(holidays) !== historyCalendarKey(parseHolidays(store.settings().holidays));
  const dailyChanged = input.historyVersion !== undefined &&
    input.historyVersion !== marketHistoryVersion(store.readMarketHistory(symbol.tencentCode));
  const benchmarkChanged = input.benchmarkVersion !== undefined &&
    input.benchmarkVersion !== marketHistoryVersion(store.readMarketHistory('sh000001'));
  if (holidayChanged || dailyChanged || benchmarkChanged) {
    throw new AppError('回测期间交易日历或行情已更新，请重新运行回测', { status: 409, code: 'backtest_history_changed' });
  }
  return backtestInputVersion(input.historyVersion, input.benchmarkVersion ?? null, holidays);
}

/** 回测版本和策略绑定依赖覆盖最近收盘的连续日线。 */
function currentBacktestVersion(store, symbol, now) {
  const history = store.readMarketHistory(symbol.tencentCode);
  if (history?.kind !== symbol.kind) return null;
  const holidays = parseHolidays(store.settings().holidays);
  const requiredDate = latestCompletedTradingDate(now, holidays);
  const benchmark = store.readMarketHistory('sh000001');
  const historyVersion = marketHistoryVersion(history, requiredDate);
  if (!historyVersion) return null;
  if (!store.acceptsMarketHistoryRevision(symbol.tencentCode, history.priceRevision, history.raw.at(-1).date, now, holidays)) return null;
  const benchmarkVersion = marketHistoryVersion(benchmark, requiredDate);
  if (!benchmarkVersion || !store.acceptsMarketHistoryRevision('sh000001', benchmark.priceRevision, requiredDate, now, holidays)) return null;
  const start = latestReplayStart(history, benchmark, holidays);
  if (start < 0 || history.raw.length - start < MIN_BACKTEST_BARS) return null;
  return backtestInputVersion(historyVersion, benchmarkVersion, holidays);
}

/** 第 9 套 atr_vol_trend 专属风格版本核验：在顶层版本之外额外覆盖风格基准配置、实际生效代码与版本。 */
function currentStyleBacktestVersion(store, symbol, now, rawBenchmarkConfig = 'auto') {
  const baseVersion = currentBacktestVersion(store, symbol, now);
  if (!baseVersion) return null;
  const holidays = parseHolidays(store.settings().holidays);
  const requiredDate = latestCompletedTradingDate(now, holidays);
  const calendarKey = historyCalendarKey(holidays);
  const benchmark = currentStyleBenchmark(symbol, rawBenchmarkConfig, requiredDate, code => {
    const history = store.readMarketHistory(code);
    return history?.proofCalendar === calendarKey ? history : null;
  });
  return benchmark ? styleHistoryVersionKey(baseVersion, benchmark) : null;
}

function verifiedStyleHistoryVersion(store, code, requiredDate, holidays) {
  const history = store.readMarketHistory(code);
  return history?.proofCalendar === historyCalendarKey(holidays) ? marketHistoryVersion(history, requiredDate) : null;
}

function readDataEngine(input) {
  const engine = text(input, '行情引擎');
  if (!DATA_ENGINES.includes(engine)) throw new AppError('行情引擎仅支持 legacy 或 simple');
  return engine;
}

function readBenchmarkConfig(input) {
  const value = (text(input, '风格基准', { optional: true, max: 20 }) || 'auto').toLowerCase();
  if (!ALLOWED_BENCHMARK_CODES.includes(value)) throw new AppError('风格基准配置无效');
  return value;
}

/** 只登记当前上海交易日已发生成交，旧账本校正仍走独立分支。 */
function recordTrade(input, store, scanner, now) {
  const { operation, expectedTradeDate } = input;
  const fields = ['id', 'operation', 'decisionRevision', 'executionShares', 'executionPrice', 'expectedTradeDate',
    'prefilledSignalId', 'prefilledQuoteObservedAt'];
  if (operation === 'close') fields.push('stopLossSale');
  if (operation === 'reduce') fields.push('trimmedOnce');
  if (!['add', 'reduce', 'close'].includes(operation) || Object.keys(input).some(k => !fields.includes(k)) ||
      ['stopLossSale', 'trimmedOnce'].some(k => k in input && typeof input[k] !== 'boolean')) {
    throw new AppError('成交操作或字段无效，不可混用账本校正');
  }
  const id = text(input.id, '标的ID');
  const expectedRevision = readWatchRevision(input);
  const item = store.watchItem(id);
  if (item.decisionRevision !== expectedRevision) throw busyError('持仓已变化，请重新核对', 'watch_revision_changed');
  const qty = integer(input.executionShares, '成交股数', 1, 1e9);
  const price = decimal(input.executionPrice, '成交价', { min: 0.001, max: 100000 });
  if (!/^\d+(?:\.\d{1,3})?$/.test(String(input.executionPrice))) throw new AppError('成交价最多三位小数');
  const holidays = parseHolidays(store.settings({ strict: true }).holidays);
  const session = getMarketSession(now, holidays);
  const date = session.time.dateStr;
  if (!isBarDate(expectedTradeDate)) throw new AppError('请核对成交日期');
  if (date !== expectedTradeDate || ['weekend', 'holiday'].includes(session.phase) || session.time.minutesOfDay < 570) {
    throw busyError('仅可在交易日 09:30 后登记当日成交。跨日请重新核对或修正账本', 'trade_date_changed');
  }
  const total = item.holdingShares;
  if (item.positionStatus !== 'holding' || !(total > 0) || (operation !== 'close' && !(item.costPrice > 0)) ||
      !store.tradeBasisReady(item, now, holidays)) {
    throw busyError('请先扫盘核验最近双源定稿日 K，再核对股数、成本与持仓基准', 'trade_basis_pending');
  }
  if ('prefilledSignalId' in input || 'prefilledQuoteObservedAt' in input) {
    scanner.assertPositionPrefillAvailable(item, {
      signalId: text(input.prefilledSignalId, '参考信号 ID', { max: 80 }),
      quoteObservedAt: integer(input.prefilledQuoteObservedAt, '报价时间', 1, Number.MAX_SAFE_INTEGER), price
    }, now);
  }
  const patch = { expectedRevision, positionStatus: 'holding' };
  if (operation === 'add') {
    patch.holdingShares = integer(total + qty, '总股数', 1, 1e9);
    patch.costPrice = weightedTradeCost(item.costPrice, total, price, qty);
    if (!(patch.costPrice > 0)) throw new AppError('原持仓成本无效，请先修正');
  } else {
    const available = holdingSaleAvailability(item, date).shares;
    if (!(available >= qty) || (operation === 'reduce' ? qty >= total : qty !== total)) {
      throw new AppError('请核对成交类型和可卖股数，锁定份额不可卖出');
    }
    if (operation === 'close') Object.assign(patch, { positionStatus: 'sold_watch', lastSellPrice: price, stopLossSale: input.stopLossSale });
    else Object.assign(patch, { holdingShares: total - qty, trimmedOnce: input.trimmedOnce });
  }
  return store.updateWatchPosition(id, patch, now);
}

function readWatchRevision(input) {
  return integer(input.decisionRevision, '持仓与自选版本', 0, Number.MAX_SAFE_INTEGER);
}

/** 校验 API 提交的持仓字段，保留显式清空和未填写的区别。 */
function readPositionDetails(input) {
  const price = (value, label) => value === undefined ? undefined
    : decimal(value, label, { min: 0.001, max: 100000, optional: true });
  const lastSellAt = input.lastSellAt === undefined ? undefined
    : text(input.lastSellAt, '上次卖出时间', { optional: true, max: 60 }) || null;
  if (lastSellAt && (!isBarDate(lastSellAt.slice(0, 10)) || !Number.isFinite(Date.parse(lastSellAt)))) {
    throw new AppError('上次卖出时间格式无效');
  }
  return {
    costPrice: price(input.costPrice, '持仓成本价'),
    peakPrice: price(input.peakPrice, '持仓最高价'),
    lastSellPrice: price(input.lastSellPrice, '上次卖出价'),
    holdingShares: input.holdingShares == null ? input.holdingShares
      : integer(input.holdingShares, '持仓股数', 0, 1e9),
    lastSellAt,
    trimmedOnce: input.trimmedOnce === undefined ? undefined : Boolean(input.trimmedOnce)
  };
}

function requireConsoleOrigin(request, origin) {
  if (request.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new AppError('请从本机控制台提交请求', { status: 403 });
  }
}

function sessionRequired() {
  return new AppError('控制台授权已失效：在运行 FinancialSoft 的终端输入 open 回车获取新链接（托盘版点击「打开控制台」）', { status: 401, code: 'session_required' });
}

async function readJsonObject(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 128 * 1024) throw new AppError('请求内容过大', { status: 413 });
    chunks.push(chunk);
  }
  try {
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
  } catch {
    throw new AppError('请求须提供有效的 JSON 对象');
  }
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

/** 托盘将采集失败和需验证的结果作为告警，部分成功也说明暂停范围。 */
export function trayScanMessage(result) {
  const errors = result.errors ?? [];
  const problem = errors[0];
  const paused = result.market?.levels?.dataPausedReason;
  if (problem || !result.market || paused) {
    const detail = problem ? `${problem.target} ${problem.error}` : paused || '暂无可核验的大盘行情';
    const more = errors.length > 1 ? `（另有 ${errors.length - 1} 项）` : '';
    const verify = errors.some(error => error.verificationRequired) ? '。请打开控制台完成行情验证' : '';
    return { type: 'scan_error', message: `扫盘有异常，相关判断已暂停。${detail}${more}${verify}` };
  }
  return { type: 'scan_done', summary: result.market.summary || '扫盘完成', alertsSent: result.alertsSent };
}

export const TERMINAL_OPEN_HINT = '控制台链接失效时，在本窗口输入 open 回车获取新链接；Ctrl+C 退出';

/** npm start 终端命令：open 重签一次性控制台链接（旧链接随之作废，已打开的页面不受影响）。 */
export function handleTerminalCommand(app, line, print = console.log) {
  const command = String(line ?? '').trim().toLowerCase();
  if (command === 'open') {
    print(`新的控制台链接：${app.issueLaunchUrl()}`);
    return true;
  }
  if (command) print(`未知命令「${command}」。${TERMINAL_OPEN_HINT}`);
  return false;
}

async function main() {
  const port = Number(process.env.FINSOFT_PORT ?? 43228);
  const desktop = process.argv.includes('--desktop');
  const autoSchedule = !desktop || process.env.FINSOFT_AUTO_SCHEDULE === '1';
  const app = await startApp({ port: integer(port, '本机端口', 0, 65535), autoSchedule, autoDailyReview: true });
  const input = desktop ? createInterface({ input: process.stdin }) : null;
  const terminal = !desktop && process.stdin.isTTY ? createInterface({ input: process.stdin }) : null;
  const send = msg => console.log(JSON.stringify(msg));
  let closing = false;

  function shutdown() {
    if (closing) return;
    closing = true;
    input?.close();
    terminal?.close();
    if (desktop) process.stdin.destroy();
    if (!desktop) console.log('正在退出 FinancialSoft，等待沙盒与任务收尾…');
    app.close().catch(() => { process.exitCode = 1; });
  }

  if (input) {
    app.onSchedulingChanged(enabled => send({ type: 'scheduling', enabled }));
    input.on('line', command => {
      if (closing) return;
      if (command === 'open') send({ type: 'console', url: app.issueLaunchUrl() });
      if (command === 'start' || command === 'pause') {
        app.setScheduling(command === 'start');
      }
      if (command === 'scan') {
        app.scanner.scanNow({ trigger: 'tray' })
          .then(result => send(trayScanMessage(result)))
          .catch(err => {
            const message = err?.message?.trim() || '扫盘失败，请查看控制台';
            send({ type: 'scan_error', message: err?.code === MARKET_VERIFICATION_REQUIRED
              ? `${message}。请打开控制台完成行情验证` : message });
          });
      }
      if (command === 'exit') shutdown();
    });
    input.on('close', shutdown);
    send({ type: 'ready', scheduling: autoSchedule });
  } else {
    console.log(`FinancialSoft (A股脉搏) ${app.launchUrl}`);
    if (terminal) {
      console.log(TERMINAL_OPEN_HINT);
      terminal.on('line', line => { if (!closing) handleTerminalCommand(app, line); });
    }
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${process.env.FINSOFT_PORT ?? 43228} 已被占用，请查看已有实例或设置 FINSOFT_PORT` : error.message);
    process.exitCode = 1;
  });
}
