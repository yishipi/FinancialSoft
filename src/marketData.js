import { AppError, busyError, hasValidOhlc, isBarDate, isTradableSymbol, MARKET_VERIFICATION_REQUIRED, normalizeSymbol, requireListedSymbolName } from './input.js';
import { matchesFinalQuote, priceTick } from './priceBasis.js';
import { amplitudeWindow } from './intradayT0.js';
import { expectedTradingDates, getShanghaiTime, latestCompletedTradingDate, isMarketQuoteCurrent, quoteTradePendingReason, parseHolidays, tradingDateEvidence } from './tradingClock.js';
import { CHANDELIER_ATR_LOOKBACK, chandelierHistoryStart, hasChandelierCheckpoint, holdingValuationStatus, positionBasisTimestamp, toShanghaiDateStr } from './positionRisk.js';
import { MarketHistory, extractSegmentedHistory, isPositionHistoryUsable, marketBasisBreaks, marketHistoryVersion } from './market/history.js';
import { resolveStyleBenchmarkSpec } from './market/styleBenchmark.js';
import { quotePricesConsistent, withFinalBarPrices } from './market/quote.js';
import { coversBacktestDates, dailyContinuity, prepareDailyReplay } from './market/replay.js';
import { hasBreadthCounts, marketCoverage, quoteDependency } from './market/snapshot.js';
import { createGatewayDailySources, normalizeGatewayQuote } from './market/gatewaySources.js';
import { activeHithinkConfig, createHithinkDailySource, fetchHithinkAnnouncements, fetchHithinkQuote, HITHINK_CONFIG_CHANGED, HithinkClient, prefetchHithinkDailyBatch } from './market/hithink.js';
import { EM_HEADERS, QQ_HEADERS, dailySources, eastmoneySecurityId, fetchSinaQuote, isTencentMarketUrl, matchesEastmoneySecurity, readApiResponse, toNum } from './market/sources.js';

const BENCHMARK = { code: '000001', market: 'SH', secid: '1.000001', tencentCode: 'sh000001', kind: 'index' };
const LIVE_HISTORY_BARS = 260;

export const CORE_INDEX_SECIDS = Object.freeze([
  '1.000001', // 上证指数
  '0.399001', // 深证成指
  '0.399006', // 创业板指
  '1.000300', // 沪深300
  '1.000852'  // 中证1000
]);
const CORE_INDEX_CODES = CORE_INDEX_SECIDS.map(secid => (secid[0] === '1' ? 'sh' : 'sz') + secid.slice(2));

const EM_COOLDOWN_MS = 3 * 60_000;

/** 网关与浏览器操作使用同一引擎门禁。 */
export function requireLegacyMarketEngine(marketMode) {
  if (marketMode === 'simple') {
    throw new AppError('极简行情引擎使用直连数据源。请保存传统引擎并重启后再管理网关或沙盒',
      { status: 409, code: 'market_engine_conflict' });
  }
}

/** 多源行情服务。采集、校验和缓存通过同一接口向业务提供标准行情。 */
export class SandboxMarketCollector {
  #verificationUrl = '';
  #verificationFallbackEnabled = false;

  constructor(sandboxRuntime, store, {
    now = Date.now,
    marketMode = 'sandbox',
    gatewayClient = null,
    gatewayAvailable = () => true,
    captureShadowEvidence = false,
    hithinkFetch
  } = {}) {
    this.sandboxRuntime = sandboxRuntime;
    this.store = store;
    const verificationUrl = marketMode === 'simple' ? '' : store.marketVerificationUrl();
    if (isTencentMarketUrl(verificationUrl)) this.#verificationUrl = verificationUrl;
    this.now = now;
    this.captureShadowEvidence = captureShadowEvidence;
    this.annCache = new Map();   // code -> { fetchedAt, items }
    this.emCooldownUntil = 0;
    this.hithinkClient = new HithinkClient({ now, fetchImpl: hithinkFetch });
    this.hithinkDailySource = createHithinkDailySource(() => this.store.settings({ strict: false }), { client: this.hithinkClient, now });
    this.history = new MarketHistory(store, now, this.#directDailySources(), {
      onArchiveVerification: error => this.#recordVerification(error),
      configEpoch: () => this.hithinkClient.epoch,
      sourceDomain: 'sandbox'
    });
    this.setMarketMode({ marketMode, gatewayClient, gatewayAvailable });
  }

  #directDailySources() {
    // 优先同花顺官方 REST（启用时 0 阻塞命中批量缓存），其次腾讯与新浪，东财与搜狐移至末位兜底减少断连延迟。
    const tencent = dailySources.filter(source => source.id === 'tencent');
    const sina = dailySources.filter(source => source.id === 'sina');
    const fallback = dailySources.filter(source => source.id !== 'tencent' && source.id !== 'sina');
    return [this.hithinkDailySource, ...tencent, ...sina, ...fallback];
  }

  /** 配置修改地址/密钥或禁用同花顺时，立即清理日线预取缓存并解除旧密钥触发的限流冷却。 */
  resetHithinkClient() {
    this.hithinkClient.reset();
    this.annCache.clear();
  }

  /** 按品种批量预取同花顺历史日 K（单轮 18-ETF / 5 指数 / 自选可在 1 秒内完成）。 */
  async prefetchDailyHistory(symbols, { limit = 262, modes = ['raw', 'qfq'] } = {}) {
    const settings = this.store.settings({ strict: false });
    if (!activeHithinkConfig(settings) || !Array.isArray(symbols) || !symbols.length) return 0;
    return await prefetchHithinkDailyBatch(symbols, settings, {
      modes, limit, client: this.hithinkClient, now: this.now
    }).catch(() => 0);
  }

  /** 运行期实时切换行情采集模式、网关客户端与历史来源域。 */
  setMarketMode({ marketMode = 'sandbox', gatewayClient = null, gatewayAvailable = () => true } = {}) {
    if (this.marketMode && marketMode !== this.marketMode) {
      requireLegacyMarketEngine(this.marketMode);
      requireLegacyMarketEngine(marketMode);
    }
    const normalized = ['simple', 'direct', 'sandbox', 'hybrid', 'gateway'].includes(marketMode) ? marketMode : 'sandbox';
    const nextDomain = normalized === 'hybrid' || normalized === 'gateway' ? 'gateway' : normalized;
    const domainChanged = this.sourceDomain !== undefined && this.sourceDomain !== nextDomain;
    if (this.marketMode !== normalized) this.#verificationFallbackEnabled = false;
    this.marketMode = normalized;
    this.sourceDomain = nextDomain;
    this.gatewayClient = gatewayClient;
    this.gatewayAvailable = gatewayAvailable;
    const direct = this.#directDailySources();
    const usesGateway = this.marketMode === 'hybrid' || this.marketMode === 'gateway';
    const historySources = !usesGateway || !this.gatewayClient
      ? direct
      : [...createGatewayDailySources(this.gatewayClient).map(source => this.#whenGatewayReady(source)), ...direct];
    this.history.configure({ sources: historySources, sourceDomain: this.sourceDomain });
    this.emCooldownUntil = 0;
    if (domainChanged) {
      this.annCache.clear();
      this.hithinkClient.clearDailyCache();
    }
  }

  /** direct 模式全程原生 HTTP 直连（零 Chrome、零网关）；混合模式仅在必要时打开沙盒。 */
  async #withPrimarySandbox(fn) {
    const resident = task => this.sandboxRuntime.withResident(this.store.sandbox('eastmoney'), task);
    try {
      if (this.marketMode === 'sandbox') return await resident(fn);
      const browserRequest = request => resident(({ context: active }) => request(active));
      const context = this.marketMode === 'hybrid' ? { withRequestContext: browserRequest }
        : this.#verificationFallbackEnabled ? { withRequestContext: async request => {
          try {
            return await request(null);
          } catch (error) {
            if (!this.#recordVerification(error)) throw error;
            return browserRequest(request);
          }
        } } : null;
      return await fn({ context });
    } catch (error) {
      this.#recordVerification(error);
      throw error;
    }
  }

  get gatewayReady() {
    return Boolean(this.gatewayClient && (this.marketMode === 'hybrid' || this.marketMode === 'gateway') &&
      this.gatewayAvailable() && !this.gatewayClient.isCircuitOpen());
  }

  /** 网关不可用时异步交付空候选，采集器继续核验后续来源。 */
  #whenGatewayReady(source) {
    return { ...source, bars: async (...args) => this.gatewayReady ? source.bars(...args) : [] };
  }

  async #fetchGatewayQuotes(codes) {
    if (!this.gatewayReady) return null;
    const quotes = new Map();
    for (let i = 0; i < codes.length; i += 80) {
      const chunk = codes.slice(i, i + 80);
      const res = await this.gatewayClient.batchQuotes(chunk);
      for (const raw of res.items) {
        if (!raw || typeof raw.tencentCode !== 'string' || !chunk.includes(raw.tencentCode) ||
            raw.code !== raw.tencentCode.slice(2) || (raw.market != null && String(raw.market).toLowerCase() !== raw.tencentCode.slice(0, 2))) continue;
        const quote = normalizeGatewayQuote(raw);
        if (quote) quotes.set(raw.tencentCode, quote);
      }
    }
    return quotes;
  }

  #recordVerification(error) {
    if (this.marketMode === 'simple' || error?.code !== MARKET_VERIFICATION_REQUIRED || !isTencentMarketUrl(error.verificationUrl)) return false;
    if (this.#verificationUrl !== error.verificationUrl) this.store.saveMarketVerificationUrl(error.verificationUrl);
    this.#verificationUrl = error.verificationUrl;
    return true;
  }

  get hasPendingMarketVerification() {
    return Boolean(this.#verificationUrl);
  }

  /** 用主沙盒资料打开供应商要求验证的地址，用户在 Chrome 中完成验证。 */
  async openMarketVerification() {
    requireLegacyMarketEngine(this.marketMode);
    if (!this.#verificationUrl) throw new AppError('当前没有待处理的行情验证');
    const result = await this.sandboxRuntime.openManual({ ...this.store.sandbox('eastmoney'), homeUrl: this.#verificationUrl });
    this.#verificationFallbackEnabled = true;
    return result;
  }

  /** 采集大盘全景数据（核心指数、涨跌家数、两市成交额、行业板块与主力资金、上证日K与真实行情交易日）。 */
  async collectMarketOverview() {
    return await this.#withPrimarySandbox(async ({ context }) => {
      const [eastmoney, tencentIndices, topSectors, bottomSectors] = await Promise.all([
        this.#fetchEastmoneyIndexQuotes(context, CORE_INDEX_SECIDS).catch(() => new Map()),
        this.fetchTencentBatchIndices(context).catch(() => []),
        this.fetchSectors(context, 'down', 8).catch(() => []),
        this.fetchSectors(context, 'up', 8).catch(() => [])
      ]);

      const holidays = parseHolidays(this.store.settings().holidays);
      const tencent = new Map(tencentIndices.map(item => [item.code, item]));
      const shEm = eastmoney.get(BENCHMARK.secid), shQq = tencent.get('000001');
      const benchmark = await this.#collectBenchmarkView(context, shEm, shQq, holidays);
      const shKline = benchmark.snapshot.raw;
      const candidates = await Promise.all(CORE_INDEX_SECIDS.map(async (secid, i) => {
        if (secid === BENCHMARK.secid) return benchmark.quote ? { ...benchmark.quote, secid } : null;
        const key = CORE_INDEX_CODES[i];
        const code = key.slice(2);
        const em = eastmoney.get(secid), qq = tencent.get(code);
        let best = selectQuote([em, qq], this.now(), holidays);
        if (!isMarketQuoteCurrent(best, this.now(), holidays)) {
          const sina = await fetchSinaQuote(context, key, '').catch(() => null);
          best = selectQuote([best, sina], this.now(), holidays);
        }
        // 同花顺快照无交易所成交时间戳，仅在腾讯/东财/新浪均无返回时提供未核验参考展示，绝不参与有效新鲜度判定。
        if (!best && activeHithinkConfig(this.store.settings({ strict: false }))) {
          const ht = await fetchHithinkQuote(key, this.store.settings({ strict: false }), { client: this.hithinkClient }).catch(() => null);
          best = selectQuote([best, ht], this.now(), holidays);
        }
        return best ? { ...best, secid } : null;
      }));
      const observedAt = this.now();
      const indices = candidates.filter(Boolean).map(index => {
        const quoteUnverified = !isMarketQuoteCurrent(index, observedAt, holidays) ||
          (index.secid === BENCHMARK.secid && !benchmark.daily.aligned);
        const em = eastmoney.get(index.secid);
        const usableBreadth = quotePricesConsistent(em) && isMarketQuoteCurrent(em, observedAt, holidays) &&
          (index.secid !== BENCHMARK.secid || benchmark.daily.aligned && alignLatestDailyBar(shKline, em, BENCHMARK).aligned === true);
        const breadthQuote = usableBreadth ? { price: em.price, quoteDate: em.quoteDate, quoteObservedAt: em.quoteObservedAt,
          upCount: em.upCount, downCount: em.downCount, flatCount: em.flatCount } : null;
        if (breadthQuote && this.captureShadowEvidence) breadthQuote.evidence = em.breadthEvidence;
        return { ...index, quoteUnverified, breadthQuote };
      });
      if (!indices.length) throw new AppError('大盘指数返回为空，请检查网络或打开沙盒核验', { code: 'data_unavailable', status: 502 });
      const benchmarkQuote = indices.find(index => index.secid === BENCHMARK.secid);
      const hasLiveQuoteDate = Boolean(benchmarkQuote?.quoteDate);
      const marketDate = benchmarkQuote?.quoteDate || shKline.at(-1)?.date || '';
      const marketDateSource = hasLiveQuoteDate ? 'live_quote' : 'kline_cache';
      const shDaily = benchmark.daily;
      const shContinuous = continuousDailyWindow(shDaily.bars, [], holidays);
      const coverage = marketCoverage(indices, observedAt, holidays);
      // 东财广度不可用或熔断时，优先拉取全量腾讯行业板块做软降级估算（保持 coverage=false，不参与量化评分与 AI 复盘）。
      if (this.marketMode !== 'simple' && !(coverage.breadth.coverage.sh && coverage.breadth.coverage.sz)) {
        const allSectors = await this.fetchSectors(context, 'down', 120).catch(() => []);
        const estimated = estimateBreadthFromSectors(allSectors.length ? allSectors : [...topSectors, ...bottomSectors]);
        if (estimated) coverage.breadth = { ...coverage.breadth, ...estimated };
      }
      if (this.marketMode !== 'simple') this.store.updateSandboxStatus('eastmoney', 'ok');
      return {
        capturedAt: new Date(observedAt).toISOString(),
        marketDate,
        marketDateSource,
        marketHistoryRevision: benchmark.snapshot.priceRevision,
        marketHistoryLastDate: shKline.at(-1)?.date,
        quoteUnverified: !benchmarkQuote || benchmarkQuote.quoteUnverified,
        marketDataError: !shDaily.aligned || shContinuous.bars.length < 20 ? '大盘日 K 缺失、断档或与实时报价不一致' : '',
        source: [...new Set(indices.map(index => index.source).filter(Boolean))].join('+'),
        indices,
        ...coverage,
        // 腾讯行业榜响应没有行情采样时间，榜单只供查看。
        sectorQuoteVerified: false,
        topSectors,
        bottomSectors,
        shKline: shDaily.aligned === false ? [] : shContinuous.bars
      };
    });
  }

  /** 上证报价与日 K 联合选源，任一端冲突时继续尝试可以核验的组合。 */
  async #collectBenchmarkView(context, eastmoney, tencent, holidays) {
    let quote = selectQuote([eastmoney, tencent], this.now(), holidays);
    if (!isMarketQuoteCurrent(quote, this.now(), holidays)) {
      quote = await this.fetchQuoteWithFallback(context, BENCHMARK.secid, BENCHMARK.tencentCode, '上证指数', quote).catch(error => {
        if (error.code === MARKET_VERIFICATION_REQUIRED) throw error;
        return quote;
      });
    }
    if (isMarketQuoteCurrent(quote, this.now(), holidays)) {
      const pair = await this.#collectTargetHistory(context, BENCHMARK, quote, tencent, holidays,
        { quoteCandidates: [eastmoney, tencent] });
      if (pair.error?.code === MARKET_VERIFICATION_REQUIRED) throw pair.error;
      return pair;
    }
    const snapshot = await this.history.read(context, BENCHMARK, LIVE_HISTORY_BARS, { requireCurrent: true, recent: true }).catch(error => {
      if (error.code === MARKET_VERIFICATION_REQUIRED) throw error;
      return { raw: [] };
    });
    return { quote, snapshot, daily: { bars: [], aligned: false } };
  }

  /** 一次性批量拉取全部自选标的实时报价（优先行情网关，失败回退腾讯 HTTP 批量请求）。 */
  async collectBatchQuotes(watchItems = []) {
    if (!watchItems.length) return new Map();
    const codes = [...new Set(watchItems.map(w => w.tencentCode).filter(Boolean))];
    if (!codes.length) return new Map();
    return await this.#withPrimarySandbox(({ context }) => this.#collectTencentQuotes(context, codes, { partial: true }));
  }

  /** 暂停标的只读取有时间和身份凭证的最新名称，用于确认是否恢复资格。 */
  async collectTargetName(item, prefetchedQuote) {
    return await this.#withPrimarySandbox(async ({ context }) => {
      const quote = await this.fetchQuoteWithFallback(context, item.secid, item.tencentCode, '', prefetchedQuote,
        candidate => hasObservedName(candidate, item.code));
      if (!isMarketQuoteCurrent(quote, this.now(), parseHolidays(this.store.settings().holidays))) {
        throw new AppError('暂无已核验的最新证券名称，标的继续暂停', { code: 'data_unavailable', status: 409 });
      }
      return quote;
    });
  }

  /** 获取已校验日线，并把当前有效报价附加到分析窗口。 */
  async collectTargetBundle(watchItem, prefetchedQuote = null, { deferArchiveRetry = false } = {}) {
    const hithinkEpoch = this.hithinkClient.epoch;
    const bundle = await this.#withPrimarySandbox(async ({ context }) => {
      const { secid, code, tencentCode, kind } = watchItem;
      const holidays = parseHolidays(this.store.settings().holidays);
      const compatible = kind === 'stock' ? quote => hasObservedName(quote, code) : undefined;
      const initialQuote = await this.fetchQuoteWithFallback(context, secid, tencentCode, compatible ? '' : watchItem.name, prefetchedQuote, compatible);
      // 即使日 K 失败，也等辅助采集结束再释放扫盘锁，避免旧请求在切换后写入缓存。
      const [flowResult, historyResult, announcementsResult, benchmarkResult] = await Promise.allSettled([
        this.fetchMainFlow(context, secid),
        this.#collectTargetHistory(context, watchItem, initialQuote, prefetchedQuote, holidays, { compatible, deferArchiveRetry }),
        kind === 'stock' ? this.fetchAnnouncementsCached(context, code, 1800_000, tencentCode) : [],
        this.history.read(context, BENCHMARK, LIVE_HISTORY_BARS, { requireCurrent: true, recent: true })
      ]);
      this.hithinkClient.assertEpoch(hithinkEpoch);
      if (historyResult.status === 'rejected') throw historyResult.reason;
      const fflow = flowResult.value ?? null;
      const history = historyResult.value;
      const announcements = announcementsResult.value ?? [];
      const benchmarkSnapshot = benchmarkResult.value ?? null;
      const benchmark = benchmarkSnapshot?.raw ?? [];
      const styleBenchmark = watchItem.preferredStrategy === 'atr_vol_trend'
        ? await this.#readStyleBenchmark(context, watchItem, watchItem.benchmarkCode ?? 'auto', LIVE_HISTORY_BARS, benchmarkSnapshot, { recent: true })
        : null;
      // 行情发布可能已在 SQLite 推进或撤销止损版本，使用同一账本决策版本下的提交结果。
      if (watchItem.id) {
        const savedItem = this.store.findWatchBySecid(secid);
        if (savedItem?.id !== watchItem.id || savedItem.decisionRevision !== watchItem.decisionRevision) {
          throw busyError('采集期间持仓或监控状态已变更，请再次扫描', 'watch_revision_changed');
        }
        watchItem = savedItem;
      }
      const positionTimestamp = positionBasisTimestamp(watchItem);
      const { snapshot, daily, dailyKlineError, verificationRequired } = history;
      const quote = { ...history.quote };
      const finalizedBar = snapshot.raw.at(-1);
      if (daily.aligned && finalizedBar?.date === quote.quoteDate) {
        Object.assign(quote, withPriceChange(withFinalBarPrices(quote, finalizedBar)));
        if (!quotePricesConsistent(quote, watchItem)) throw invalidFinalBar(finalizedBar.date);
      }
      const observedAt = this.now();
      const quoteUnverified = !isMarketQuoteCurrent(quote, observedAt, holidays);
      const quoteDependencies = [];
      const flowQuote = fflow && { ...fflow, price: quote.price };
      const currentFlow = !quoteUnverified && !flowQuote?.quoteUnverified && fflow?.quoteDate === quote.quoteDate &&
        isMarketQuoteCurrent(flowQuote, observedAt, holidays);
      if (currentFlow && fflow.mainNetInflow != null && quote.mainNetInflow == null) {
        quote.mainNetInflow = fflow.mainNetInflow;
        if (quote.amount > 0) quote.mainNetRatio = +((fflow.mainNetInflow / quote.amount) * 100).toFixed(2);
        quoteDependencies.push(quoteDependency(flowQuote));
      }
      const continuous = continuousDailyWindow(daily.bars, benchmark, holidays);
      const strategyHistory = !quoteUnverified && daily.aligned
        ? latestStrategyWindow(snapshot.raw, continuous, quote, kind, benchmark, holidays) : { bars: [] };
      // 量价策略与回放共用已定稿的时点复权窗口，盘中累计量不进入日线信号。
      const finalizedReplay = snapshot.raw.length
        ? prepareDailyReplay({ rawBars: snapshot.raw, adjustedBars: snapshot.adjusted,
          marketDailyBars: benchmark, holidays, kind, allowCorporateActions: true })
        : null;
      const lastFinalizedIndex = snapshot.raw.length - 1;
      const volumePriceHistory = !quoteUnverified && daily.aligned && finalizedBar?.date === quote.quoteDate
        ? finalizedReplay?.windowAt(lastFinalizedIndex) ?? [] : [];
      // 除权盘口已换口径而最后定稿柱仍是旧原价时，先等当日收盘，不以旧价锚定新持仓。
      const adjustedFinal = snapshot.adjusted?.at(-1);
      const chandelierBasisPending = finalizedBar && adjustedFinal?.date === finalizedBar.date &&
        finalizedBar.date < quote.quoteDate && Math.abs(finalizedBar.close - adjustedFinal.close) > priceTick(kind) / 2 + 1e-8;
      const historyDomain = snapshot.sourceDomain ?? this.history.sourceDomain;
      const chandelierDisputeDate = this.store.chandelierUnverifiedDate(watchItem, quote.quoteDate, holidays, historyDomain);
      const chandelierDailyKline = watchItem.preferredStrategy === 'atr_vol_trend' && !chandelierBasisPending && !chandelierDisputeDate
        ? finalizedReplay?.windowAt(lastFinalizedIndex, Infinity) ?? [] : [];
      const positionSince = toShanghaiDateStr(positionTimestamp);
      const tracksPosition = watchItem.positionStatus === 'holding' || watchItem.positionStatus === 'sold_watch';
      const historyRevision = `${historyDomain}:${snapshot.priceRevision}`;
      const canResumeChandelier = watchItem.positionStatus === 'holding' && watchItem.preferredStrategy === 'atr_vol_trend' &&
        !chandelierDisputeDate && hasChandelierCheckpoint(watchItem, positionTimestamp, historyRevision) &&
        watchItem.stopLastFinalizedDate >= snapshot.raw[0]?.date && positionSince < snapshot.raw[0]?.date &&
        !(snapshot.lastStockRebaseDate > positionSince);
      const verificationStart = canResumeChandelier ? watchItem.stopLastFinalizedDate : positionSince;
      const { valuationBasisPending, valuationPauseReason } = holdingValuationStatus(watchItem, snapshot, quote.quoteDate);
      const positionBasisUnverified = tracksPosition && (Boolean(chandelierDisputeDate) || valuationBasisPending || !daily.aligned || !isPositionHistoryUsable(
        snapshot, verificationStart, quote, kind, benchmark, holidays
      ));
      const holdingPeakEvidence = watchItem.positionStatus === 'holding' && !positionBasisUnverified && !quoteUnverified
        ? checkedHoldingPeaks(snapshot, verificationStart, quote, watchItem, { complete: !canResumeChandelier }) : null;
      if (this.marketMode !== 'simple') this.store.updateSandboxStatus('eastmoney', 'ok');
      return {
        capturedAt: new Date(observedAt).toISOString(), source: quote.source, watchItem, quote, hithinkEpoch,
        quoteUnverified, verificationRequired, quoteDependencies,
        dailyKline: continuous.bars, dailyKlineAligned: daily.aligned === true, dailyKlineError,
        rawAmplitude: watchItem.positionStatus === 'holding' && daily.aligned && !quoteUnverified
          ? amplitudeWindow(snapshot, kind, holidays, quote.quoteDate) : null,
        dailyHistoryGap: continuous.break ?? (snapshot.historicalExcludedThrough &&
          { date: snapshot.historicalExcludedThrough, type: 'unverified_ex_right' }),
        marketHistoryInvalidated: snapshot.invalidated,
        strategyDailyKline: strategyHistory.bars, strategyHistoryBreak: strategyHistory.break,
        volumePriceDailyKline: volumePriceHistory,
        chandelierDailyKline,
        chandelierDisputeDate,
        styleBenchmark,
        marketHistoryRevision: snapshot.priceRevision,
        marketHistorySourceDomain: snapshot.sourceDomain ?? this.history.sourceDomain,
        marketHistoryLastDate: finalizedBar?.date,
        positionBasisUnverified,
        valuationPauseReason,
        holdingPeakEvidence,
        announcements
      };
    });
    // 公告可能先于资金流和风格基准返回，交付组合前再次核验。
    this.hithinkClient.assertEpoch(hithinkEpoch);
    return bundle;
  }

  /** 报价和日 K 作为一组核验，遇到口径冲突再尝试其它报价源。 */
  async #collectTargetHistory(context, symbol, first, prefetched, holidays, {
    limit = LIVE_HISTORY_BARS, fallbackLimit = 0, quoteCandidates = [], compatible, deferArchiveRetry = false
  } = {}) {
    const required = this.#liveHistoryRequirements(this.store.findWatchBySecid(symbol.secid) ?? symbol, holidays);
    const targetLimit = Math.max(limit, required.limit);
    const savedHistory = this.store.readMarketHistory(symbol.tencentCode);
    const hasSavedLongWindow = Boolean(savedHistory?.valid && savedHistory.raw?.length >= required.limit);
    // 持仓存在吊灯远端争议，或底库尚无达标持仓长窗时，保留调用方公共近窗回退（不缩减已有有效长窗）。
    const holdingFloor = required.fallbackLimit > 0
      ? required.fallbackLimit
      : (hasSavedLongWindow ? required.limit : Math.min(limit, required.limit));
    const requestedFallback = fallbackLimit > 0
      ? Math.max(holdingFloor, fallbackLimit)
      : (required.fallbackLimit || 0);
    const effectiveFallback = requestedFallback > 0 && requestedFallback < targetLimit ? requestedFallback : 0;
    const read = async quote => {
      const now = this.now();
      const current = isMarketQuoteCurrent(quote, now, holidays);
      if (compatible && current && !isTradableSymbol({ ...symbol, name: quote.name })) {
        return { quote, snapshot: { raw: [] }, daily: { bars: [], aligned: false },
          dailyKlineError: '标的已变为 ST 或退市股票，已暂停扫描与推送' };
      }
      return this.history.read(context, symbol, targetLimit, {
        quote: current ? quote : null, requireCurrent: current, recent: true, volumeFrom: required.volumeFrom,
        fallbackLimit: effectiveFallback, deferArchiveRetry,
        useSnapshot: snapshot => {
          const daily = alignLatestDailyBar(snapshot.adjusted, quote, symbol);
          if (current && daily.aligned !== true) {
            const error = new AppError('实时报价与日 K 尚未对齐', { code: 'data_unavailable', status: 502 });
            error.skipReason = 'unaligned';
            throw error;
          }
          return { quote, snapshot, daily, dailyKlineError: '' };
        }
      });
    };
    try {
      return await read(first);
    } catch (error) {
      if (!['data_unavailable', MARKET_VERIFICATION_REQUIRED].includes(error.code)) throw error;
      let verification = error.code === MARKET_VERIFICATION_REQUIRED ? error : null;
      const fields = ['upstreamVendor', 'source', 'quoteDate', 'quoteObservedAt', 'price', 'prevClose', 'open', 'high', 'low', 'limitDown', 'limitUp'];
      const tried = [first];
      const tryQuotes = async candidates => {
        for (const quote of candidates) {
          if (!usableQuotePrices(quote, symbol) || !isMarketQuoteCurrent(quote, this.now(), holidays) || (compatible && !compatible(quote)) ||
              tried.some(prior => fields.every(field => prior[field] === quote[field]))) continue;
          tried.push(quote);
          try { return await read(withPriceChange(quote)); } catch (backupError) {
            if (backupError.code === MARKET_VERIFICATION_REQUIRED) verification ??= backupError;
            else if (backupError.code !== 'data_unavailable') throw backupError;
          }
        }
      };
      const known = await tryQuotes(quoteCandidates);
      if (known) return known;
      if (first.quoteObservedAt) {
        const { secid, tencentCode, name } = symbol;
        const fallbackName = compatible ? '' : name;
        const backups = await this.#fetchBackupQuotes(context, secid, tencentCode, fallbackName, backupError => {
          if (backupError.code === MARKET_VERIFICATION_REQUIRED) verification ??= backupError;
          return null;
        });
        if (first.source?.startsWith('gateway-') ||
            (prefetched && first.quoteObservedAt === prefetched.quoteObservedAt && first.price === prefetched.price)) {
          backups.unshift(await this.fetchTencentQuote(context, tencentCode, fallbackName, { skipGateway: true }).catch(() => null));
        }
        const fallback = await tryQuotes(backups);
        if (fallback) return fallback;
      }
      const verificationRequired = this.#recordVerification(verification);
      return { quote: first, snapshot: { raw: [], invalidated: Boolean(this.store.readMarketHistory(symbol.tencentCode)) },
        daily: { bars: [], aligned: false }, error: verification ?? error, verificationRequired, dailyKlineError: (verification ?? error).message };
    }
  }

  /** 有效的吊灯检查点可续算。持仓争议要重抓依赖窗口，核验失败时仍保留独立验证的近窗。 */
  #liveHistoryRequirements(item, holidays, { force = false } = {}) {
    if (!item) return { limit: LIVE_HISTORY_BARS };
    const basis = positionBasisTimestamp(item);
    const usesChandelier = item.positionStatus === 'holding' && item.preferredStrategy === 'atr_vol_trend';
    const lastDate = latestCompletedTradingDate(this.now(), holidays);
    const dispute = usesChandelier && this.store.chandelierUnverifiedDate(item, lastDate, holidays, this.sourceDomain);
    const saved = usesChandelier ? this.store.readMarketHistory(item.tencentCode, { sourceDomain: this.sourceDomain }) : null;
    const revision = !force && !dispute && saved?.valid ? `${saved.sourceDomain}:${saved.priceRevision}` : null;
    const volumeFrom = holdingVolumeStart(item, holidays, revision);
    const basisDate = toShanghaiDateStr(basis);
    const resume = usesChandelier && !item.pendingValuationRebaseDate && !(saved?.lastStockRebaseDate > basisDate) &&
      hasChandelierCheckpoint(item, basis, revision);
    const opened = item.positionStatus === 'holding' ? toShanghaiDateStr(item.positionOpenedAt) : '';
    const since = resume ? item.stopLastFinalizedDate : [opened, volumeFrom || basisDate].filter(Boolean).sort()[0];
    const positionBars = since ? expectedTradingDates(since, lastDate, holidays).length + 1 : 0;
    const atrWarmup = resume ? CHANDELIER_ATR_LOOKBACK : 0;
    return { limit: Math.max(LIVE_HISTORY_BARS, positionBars + atrWarmup), volumeFrom,
      fallbackLimit: dispute ? LIVE_HISTORY_BARS : 0 };
  }

  /** 读取第 9 套风格基准并保留验证状态，科创50 缺双源时回退中证1000。 */
  async #readStyleBenchmark(context, symbol, rawBenchmarkConfig = 'auto', limit = 360, shSnapshot = null, { recent = false } = {}) {
    const { benchmarkConfig, requestedCode, spec, fallbackSpec } = resolveStyleBenchmarkSpec(symbol, rawBenchmarkConfig);
    const holidays = parseHolidays(this.store.settings().holidays);
    const versionOf = snapshot => marketHistoryVersion(snapshot, latestCompletedTradingDate(this.now(), holidays));
    let verificationRequired = false;
    for (const candidate of [spec, fallbackSpec].filter(Boolean)) {
      const reusable = candidate.tencentCode === BENCHMARK.tencentCode && versionOf(shSnapshot);
      const snapshot = reusable ? shSnapshot : await this.history.read(context, candidate, limit, {
        requireCurrent: true, recent, fallbackLimit: recent ? 0 : LIVE_HISTORY_BARS
      }).catch(error => {
        if (this.#recordVerification(error)) verificationRequired = true;
        return null;
      });
      verificationRequired ||= snapshot?.archiveVerificationRequired === true;
      const version = versionOf(snapshot);
      if (version) return {
        benchmarkConfig, requestedCode, effectiveCode: candidate.tencentCode, name: candidate.name, version,
        priceRevision: snapshot.priceRevision, lastDate: snapshot.raw.at(-1).date,
        available: true, fallbackUsed: candidate === fallbackSpec, bars: snapshot.raw, verificationRequired
      };
    }
    return {
      benchmarkConfig, requestedCode, effectiveCode: null, name: spec.name, version: null,
      priceRevision: null, lastDate: null, available: false, fallbackUsed: false, bars: null, verificationRequired
    };
  }

  /** 为回测收集标的和两个基准的定稿日 K，并标记影响结果的行情验证。 */
  async collectBacktestHistory(sym, barsLimit = 360, { benchmarkConfig = 'auto', requiredBars } = {}) {
    const limit = Math.max(120, Math.min(660, Number(barsLimit) || 360));
    const needed = requiredBars ?? limit;
    return await this.#withPrimarySandbox(async ({ context }) => {
      const { quote, name } = await this.#fetchBacktestIdentity(context, sym);
      const holidays = parseHolidays(this.store.settings().holidays);
      const live = this.#liveHistoryRequirements(this.store.findWatchBySecid(sym.secid), holidays);
      let benchmarkVerificationRequired = false;
      const [snapshot, benchmark] = await Promise.all([
        this.history.read(context, sym, limit, { quote, requireCurrent: true, fallbackLimit: live.fallbackLimit || live.limit, volumeFrom: live.volumeFrom }),
        this.history.read(context, BENCHMARK, limit, { requireCurrent: true, fallbackLimit: LIVE_HISTORY_BARS }).catch(error => {
          benchmarkVerificationRequired = this.#recordVerification(error);
          return null;
        })
      ]);
      const styleBench = await this.#readStyleBenchmark(context, sym, benchmarkConfig, limit, benchmark);
      const finalizedBenchmark = styleBench.effectiveCode === BENCHMARK.tencentCode
        ? this.store.readMarketHistory(BENCHMARK.tencentCode) : benchmark;
      const firstDate = snapshot.raw.at(-needed)?.date ?? snapshot.raw[0].date;
      const archiveLimited = snapshot.raw.length < needed;
      const benchmarkBars = finalizedBenchmark?.valid ? finalizedBenchmark.raw : [];
      const requiredDates = expectedTradingDates(firstDate, snapshot.raw.at(-1).date, holidays);
      const benchmarkArchiveLimited = !coversBacktestDates(benchmarkBars, requiredDates);
      const styleArchiveLimited = styleBench.available && !coversBacktestDates(styleBench.bars, requiredDates);
      const verificationRequired = (archiveLimited && snapshot.archiveVerificationRequired) ||
        (benchmarkArchiveLimited && (benchmarkVerificationRequired || finalizedBenchmark?.archiveVerificationRequired)) ||
        ((!styleBench.available || styleArchiveLimited) && styleBench.verificationRequired);
      return {
        symbol: sym,
        name,
        verificationRequired: Boolean(verificationRequired && this.hasPendingMarketVerification),
        bars: snapshot.adjusted.slice(-limit),
        rawBars: snapshot.raw.slice(-limit),
        historyEvidence: {
          marketDailyBars: benchmarkBars,
          styleMarketDailyBars: styleBench.available ? styleBench.bars : null,
          historicalExcludedThrough: snapshot.historicalExcludedThrough,
          archiveLimited, benchmarkArchiveLimited,
          archiveUnavailableThrough: archiveLimited ? snapshot.archiveUnavailableThrough : undefined
        },
        historyVersion: marketHistoryVersion(snapshot),
        benchmarkVersion: marketHistoryVersion(finalizedBenchmark),
        styleBenchmark: {
          benchmarkConfig: styleBench.benchmarkConfig,
          requestedCode: styleBench.requestedCode,
          effectiveCode: styleBench.effectiveCode,
          name: styleBench.name,
          version: styleBench.version,
          available: styleBench.available,
          fallbackUsed: styleBench.fallbackUsed,
          archiveLimited: styleArchiveLimited
        }
      };
    });
  }

  /** 在标的写入锁内核验并发布重建的日 K。 */
  async rebuildTargetKlines(sym) {
    return await this.#withPrimarySandbox(({ context }) => this.history.withSymbolWrite(sym, async () => {
      const quote = await this.#fetchCurrentQuote(context, sym);
      const holidays = parseHolidays(this.store.settings().holidays);
      const holding = this.store.findWatchBySecid(sym.secid);
      const required = this.#liveHistoryRequirements(holding, holidays, { force: true });
      const daily = await this.history.stage(context, sym, Math.max(360, required.limit), {
        quote, requireCurrent: true, force: true, volumeFrom: required.volumeFrom, fallbackLimit: LIVE_HISTORY_BARS
      });
      const result = this.history.publish(sym, daily);
      const unresolvedHoldingDisputeDate = this.store.chandelierUnverifiedDate(holding, daily.raw.at(-1).date, holidays, this.sourceDomain);
      return { symbol: sym, ...result, dailyQfqCount: daily.adjusted.length,
        dailyRawCount: daily.raw.length, unresolvedHoldingDisputeDate, archiveLimited: Boolean(daily.archiveLimited),
        archiveUnavailableThrough: daily.archiveUnavailableThrough, archiveVerificationRequired: Boolean(daily.archiveVerificationRequired) };
    }));
  }

  /** 轮动回测专用：读取分段已核验历史与上市/停牌/断层证据（不破坏默认单标接口语义）。 */
  async collectSegmentedBacktestHistory(sym, limit = 560, { listedDate = null } = {}) {
    return await this.#withPrimarySandbox(async ({ context }) => {
      const snapshot = await this.history.readRotation(context, sym, limit);
      return extractSegmentedHistory(snapshot, { listedDate, requireDailyProof: true });
    });
  }

  /** Scorecard 和轮动使用与扫描、回测相同的有效版本。 */
  async collectDailyKline(sym, limit = 260, { adjust = 'qfq' } = {}) {
    const snapshot = await this.collectDailyHistory(sym, limit);
    return adjust === 'raw' ? snapshot.raw : snapshot.adjusted;
  }

  async collectDailyHistory(sym, limit = 260, { requireCurrent = false } = {}) {
    return await this.#withPrimarySandbox(async ({ context }) => {
      const quote = sym.kind === 'index' ? null
        : await this.#fetchCurrentQuote(context, sym);
      const snapshot = await this.history.read(context, sym, limit, {
        quote, requireCurrent, recent: limit <= LIVE_HISTORY_BARS, fallbackLimit: LIVE_HISTORY_BARS
      });
      return { raw: snapshot.raw.slice(-limit), adjusted: snapshot.adjusted.slice(-limit), historyVersion: marketHistoryVersion(snapshot) };
    });
  }

  /** 轮动等实时消费者读取已对齐的日期与报价。 */
  async collectDailyView(sym, limit, prefetchedQuote = null, { fallbackLimit = 0, deferArchiveRetry = false } = {}) {
    const skipped = (skipReason, error) => ({ bars: [], aligned: false, quote: null, skipReason, error });
    try {
      return await this.#withPrimarySandbox(async ({ context }) => {
        const holidays = parseHolidays(this.store.settings().holidays);
        const checkQuote = quote => isMarketQuoteCurrent(quote, this.now(), holidays)
          ? quoteTradePendingReason(quote) : 'quote_unverified';
        const quote = await this.fetchQuoteWithFallback(context, sym.secid, sym.tencentCode, sym.code, prefetchedQuote);
        const pending = checkQuote(quote);
        if (pending) return skipped(pending);
        const pair = await this.#collectTargetHistory(context, sym, quote, prefetchedQuote, holidays, {
          limit, fallbackLimit, deferArchiveRetry
        });
        if (pair.error) throw pair.error;
        const afterRead = checkQuote(pair.quote);
        if (afterRead || !pair.daily.aligned) return skipped(afterRead || 'unaligned');
        const bars = continuousDailyWindow(pair.daily.bars.slice(-limit), [], holidays).bars;
        return { bars, aligned: true, name: pair.quote.name, quote: pair.quote,
          skipReason: bars.length < 30 ? 'insufficient_bars' : '',
          marketHistoryRevision: pair.snapshot.priceRevision, marketHistoryLastDate: pair.snapshot.raw.at(-1)?.date,
          marketHistoryVersion: marketHistoryVersion(pair.snapshot) };
      });
    } catch (error) {
      return skipped(error.skipReason || 'fetch_failed', error);
    }
  }

  /** 历史日线与实时组合只使用新鲜报价锚点，上游过期报价不否决已收盘日线。 */
  async #fetchCurrentQuote(context, symbol, prefetched) {
    const quote = await this.fetchQuoteWithFallback(context, symbol.secid, symbol.tencentCode, symbol.code, prefetched).catch(() => null);
    return isMarketQuoteCurrent(quote, this.now(), parseHolidays(this.store.settings().holidays)) ? quote : null;
  }

  /** 名称决定是否可回测，成交时间只决定该报价能否约束日 K。 */
  async #fetchBacktestIdentity(context, symbol) {
    const observed = await this.fetchQuoteWithFallback(context, symbol.secid, symbol.tencentCode, '', null,
      quote => hasObservedName(quote, symbol.code));
    const name = symbol.kind === 'index' ? observed?.name || symbol.code : requireListedSymbolName(symbol, observed?.name);
    const holidays = parseHolidays(this.store.settings().holidays);
    return { name, quote: isMarketQuoteCurrent(observed, this.now(), holidays) ? observed : null };
  }

  async collectBenchmarkKline(limit = 260) {
    return this.collectDailyKline(BENCHMARK, limit, { adjust: 'raw' });
  }

  /** 评分卡使用与基准日期同时取得的历史版本。 */
  async collectBenchmarkHistory(limit = 260, options) {
    return this.collectDailyHistory(BENCHMARK, limit, options);
  }

  /** 探测成功后保留用户主动启动的主沙盒。 */
  async probeSandbox(sandboxId) {
    requireLegacyMarketEngine(this.marketMode);
    const sandbox = this.store.sandbox(sandboxId);
    const started = performance.now();
    return await this.sandboxRuntime.withResident(sandbox, async ({ context, page }) => {
      let detail = '';
      if (sandbox.provider === 'eastmoney') {
        let sh = null;
        try {
          const quotes = await this.#fetchEastmoneyIndexQuotes(context, [BENCHMARK.secid], { skipGateway: true });
          const quote = quotes.get(BENCHMARK.secid);
          if (quote) sh = { ...quote, source: '东方财富' };
        } catch {
          // fallback to Tencent quote inside same sandbox
        }
        if (!sh) {
          const qq = await this.fetchTencentQuote(context, 'sh000001', '上证指数', { skipGateway: true });
          sh = { price: qq.price, pctChange: qq.pctChange, source: '腾讯备用源' };
        }
        detail = `上证指数 ${sh.price} (${sh.pctChange >= 0 ? '+' : ''}${sh.pctChange}%) · ${sh.source}`;
      } else {
        let navRes = null;
        try {
          navRes = await page.goto(sandbox.homeUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        } catch (err) {
          this.store.updateSandboxStatus(sandboxId, `error: ${err.message.slice(0, 60)}`);
          throw new AppError(`站点连通失败 (${sandbox.homeUrl})：${err.message}`, { code: 'probe_failed', status: 502 });
        }
        const status = navRes?.status?.() ?? 0;
        const currentUrl = page.url();
        const title = await page.title().catch(() => '');
        await page.goto('about:blank', { waitUntil: 'load', timeout: 5_000 }).catch(() => {});
        if (!navRes || status >= 400 || !currentUrl || currentUrl === 'about:blank' || currentUrl.startsWith('chrome-error://')) {
          this.store.updateSandboxStatus(sandboxId, `error: HTTP ${status || 'unreachable'}`);
          throw new AppError(`站点未能正常加载 (${sandbox.homeUrl}，状态 ${status || '不可达'})`, { code: 'probe_failed', status: 502 });
        }
        detail = title ? `已访问：${title} (HTTP ${status})` : `页面已加载 (${currentUrl}, HTTP ${status})`;
      }
      this.store.updateSandboxStatus(sandboxId, 'ok');
      return {
        id: sandboxId,
        ok: true,
        elapsedMs: Math.round(performance.now() - started),
        detail
      };
    }, { keepAwake: sandboxId === 'eastmoney' });
  }

  /** 一次请求获取五大核心宽基指数（优先行情网关，失败回退腾讯直连）。 */
  async fetchTencentBatchIndices(context) {
    return [...(await this.#collectTencentQuotes(context, CORE_INDEX_CODES, { partial: true })).values()];
  }

  /** 只保留可用网关报价，逐个补采缺失、陈旧或存在盘口异常的代码。 */
  async #collectTencentQuotes(context, codes, { skipGateway = false, compatible, ...options } = {}) {
    let verification;
    const accepted = new Map();
    let nameEvidence;
    const holidays = parseHolidays(this.store.settings().holidays);
    try {
      const fromGateway = skipGateway ? null : await this.#fetchGatewayQuotes(codes);
      const now = this.now();
      for (const [code, quote] of fromGateway ?? []) {
        if (!usableQuotePrices(quote, normalizeSymbol(code))) continue;
        if (isMarketQuoteCurrent(quote, now, holidays) &&
            (!compatible || compatible(quote))) accepted.set(code, quote);
        else if (codes.length === 1 && hasObservedName(quote, code.slice(2))) nameEvidence = quote;
      }
    } catch (error) {
      if (error?.code === MARKET_VERIFICATION_REQUIRED) verification = error;
    }
    const missing = codes.filter(code => !accepted.has(code));
    if (!missing.length) return accepted;
    try {
      for (const [code, quote] of await this.#fetchTencentQuotesRaw(context, missing, options)) accepted.set(code, quote);
    } catch (error) {
      if (error?.code === MARKET_VERIFICATION_REQUIRED) verification = error;
      if (!options.partial && !verification && !nameEvidence) throw error;
    }
    if (verification && !missing.some(code => isMarketQuoteCurrent(accepted.get(code), this.now(), holidays))) {
      this.#recordVerification(verification);
      if (!options.partial) throw verification;
    }
    if (!accepted.size && nameEvidence) accepted.set(codes[0], nameEvidence);
    return accepted;
  }

  /** 按请求代码校验腾讯报文，批量自选采集可保留其他成功批次。 */
  async #fetchTencentQuotesRaw(context, codes, { partial = false, fallbackName = '' } = {}) {
    const quotes = new Map();
    for (let i = 0; i < codes.length; i += 40) {
      const chunk = codes.slice(i, i + 40).map(code => code.toLowerCase());
      const url = `https://qt.gtimg.cn/q=${chunk.join(',')}`;
      const { ok, status, data } = await readApiResponse(context, url, QQ_HEADERS, res => res.body());
      if (!ok) {
        if (partial) continue;
        throw new AppError(`行情抓取失败 (${status})`, { code: 'data_unavailable', status: 502 });
      }
      const text = new TextDecoder('gbk').decode(data);
      for (const match of text.matchAll(/v_([a-z0-9]+)="([^"]+)"/gi)) {
        const key = match[1].toLowerCase();
        if (!chunk.includes(key)) continue;
        const symbol = normalizeSymbol(key);
        const quote = parseTencentQuotePayload(match[2], fallbackName, symbol.code, symbol.kind);
        if (quote) quotes.set(key, quote);
      }
    }
    return quotes;
  }

  async lookupSymbol(secid, tencentCode) {
    return await this.#withPrimarySandbox(async ({ context }) => {
      return await this.fetchQuoteWithFallback(context, secid, tencentCode, '', null,
        quote => hasObservedName(quote, secid.slice(2)));
    });
  }

  /** 批量报价过期时先刷新腾讯单标，再比较有时效证据的备用报价。 */
  async fetchQuoteWithFallback(context, secid, tencentCode, fallbackName, prefetched = null, compatible) {
    const holidays = parseHolidays(this.store.settings().holidays);
    const symbol = normalizeSymbol(tencentCode);
    const usable = quote => usableQuotePrices(quote, symbol) && isMarketQuoteCurrent(quote, this.now(), holidays) && (!compatible || compatible(quote));
    if (usable(prefetched)) return withPriceChange(prefetched);
    let verification;
    const onFailure = error => {
      if (error.code === MARKET_VERIFICATION_REQUIRED) verification ??= error;
      return null;
    };
    const primary = await this.fetchTencentQuote(context, tencentCode, fallbackName, { compatible }).catch(onFailure);
    if (usable(primary)) return withPriceChange(primary);
    const backups = await this.#fetchBackupQuotes(context, secid, tencentCode, fallbackName, onFailure);
    const best = selectQuote([primary, prefetched, ...backups], this.now(), holidays, symbol, compatible);
    if (verification && !isMarketQuoteCurrent(best, this.now(), holidays)) throw verification;
    if (!best) {
      throw new AppError('各行情来源暂未返回有效报价', { code: 'data_unavailable', status: 502 });
    }
    return best;
  }

  #fetchBackupQuotes(context, secid, tencentCode, fallbackName, onFailure = () => null) {
    const tasks = [
      fetchSinaQuote(context, tencentCode, fallbackName).catch(onFailure),
      this.fetchEastmoneyQuote(context, secid, fallbackName).catch(onFailure)
    ];
    // 同花顺快照不含中文简称，仅对无名称核验要求的指数作为独立报价回退源。
    const settings = this.store.settings({ strict: false });
    if (normalizeSymbol(tencentCode).kind === 'index' && activeHithinkConfig(settings)) {
      tasks.push(fetchHithinkQuote(tencentCode, settings, { client: this.hithinkClient }).catch(onFailure));
    }
    return Promise.all(tasks);
  }

  async fetchTencentQuote(context, tencentCode, fallbackName, { skipGateway = false, compatible } = {}) {
    const code = tencentCode.toLowerCase();
    const quotes = await this.#collectTencentQuotes(context, [code], { fallbackName, skipGateway, compatible });
    const quote = quotes.get(code);
    if (!quote) throw new AppError('腾讯行情返回无效或不匹配数据，自动回退东方财富', { code: 'data_unavailable', status: 502 });
    return quote;
  }

  /** 指数列表和连通探测只采用同一行提供的价格、时间与完整证券身份。 */
  async #fetchEastmoneyIndexQuotes(context, secids, { skipGateway = false } = {}) {
    const quotes = new Map();
    if (!skipGateway && this.gatewayReady) {
      try {
        const ov = await this.gatewayClient.marketOverview();
        const now = this.now();
        const holidays = parseHolidays(this.store.settings().holidays);
        for (const item of ov.indices) {
          if (secids.includes(item.secid) && quotePricesConsistent(item) && isMarketQuoteCurrent(item, now, holidays)) quotes.set(item.secid, item);
        }
        const { breadth } = marketCoverage([...quotes.values()].map(quote => ({ ...quote, breadthQuote: quote })), now, holidays);
        if (quotes.size === secids.length && breadth.coverage.sh && breadth.coverage.sz) return quotes;
      } catch {
        // 网关大盘接口异常时自动回退现有直连源
      }
    }
    const fields = 'f2,f3,f4,f5,f6,f12,f13,f14,f15,f16,f17,f18,f104,f105,f106,f124';
    const response = await this.emGet(context, `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&secids=${secids.join(',')}&fields=${fields}`, { bypassCooldown: skipGateway })
      .catch(error => { if (!quotes.size) throw error; return null; });
    const rows = response?.data?.diff;
    if (!Array.isArray(rows)) return quotes;
    const receivedAt = this.captureShadowEvidence ? this.now() : null;
    for (const row of rows) {
      const secid = eastmoneySecurityId(row?.f13, row?.f12);
      if (!secids.includes(secid) || !(toNum(row.f2) > 0)) continue;
      const candidate = parseEastmoneyIndex(row);
      const current = quotes.get(secid);
      const now = this.now(), holidays = parseHolidays(this.store.settings().holidays);
      const hasBreadth = hasBreadthCounts(candidate), currentHasBreadth = hasBreadthCounts(current);
      if (!current || (quotePricesConsistent(candidate) && isMarketQuoteCurrent(candidate, now, holidays) &&
          (hasBreadth !== currentHasBreadth ? hasBreadth : candidate.quoteObservedAt >= current.quoteObservedAt))) {
        if (this.captureShadowEvidence) candidate.breadthEvidence = { provider: 'eastmoney', receivedAt, row };
        quotes.set(secid, candidate);
      }
    }
    return quotes;
  }

  /** 单股备用源以 f107/f57 核对身份，以本条响应的 f86 核对报价时间。 */
  async fetchEastmoneyQuote(context, secid, fallbackName) {
    const fields = 'f43,f44,f45,f46,f47,f48,f50,f51,f52,f57,f58,f59,f60,f86,f107,f116,f117,f124,f137,f162,f167,f168,f169,f170,f171,f193';
    const raw = await this.emGet(context, `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=${fields}`);
    const d = raw?.data;
    if (!d?.f58 || eastmoneySecurityId(d.f107, d.f57) !== secid) {
      throw new AppError('东方财富单股行情为空或标的不符', { code: 'data_unavailable', status: 502 });
    }
    const scale = 10 ** (Number.isInteger(d.f59) ? d.f59 : 2);
    const price = scaleNum(d.f43, scale);
    const prevClose = scaleNum(d.f60, scale);
    const quoteObservedAt = eastmoneyQuoteTime(d.f86) ?? eastmoneyQuoteTime(d.f124);
    return {
      source: 'eastmoney-sandbox',
      code: String(d.f57 ?? ''),
      name: String(d.f58 ?? fallbackName),
      quoteObservedAt,
      quoteDate: quoteObservedAt ? getShanghaiTime(quoteObservedAt).dateStr : '',
      price,
      high: scaleNum(d.f44, scale),
      low: scaleNum(d.f45, scale),
      open: scaleNum(d.f46, scale),
      prevClose,
      limitUp: scaleNum(d.f51, scale),
      limitDown: scaleNum(d.f52, scale),
      volume: toNum(d.f47),
      amount: toNum(d.f48),
      volumeRatio: scaleNum(d.f50, 100),
      change: scaleNum(d.f169, scale),
      pctChange: scaleNum(d.f170, 100),
      amplitude: scaleNum(d.f171, 100),
      turnoverRate: scaleNum(d.f168, 100),
      peDynamic: scaleNum(d.f162, 100),
      pb: scaleNum(d.f167, 100),
      totalMarketCap: toNum(d.f116),
      floatMarketCap: toNum(d.f117),
      mainNetInflow: toNum(d.f137),
      mainNetRatio: scaleNum(d.f193, 100)
    };
  }

  /** 东方财富实时分钟级主力资金流（优先经由网关统一缓存与质检）。 */
  async fetchMainFlow(context, secid) {
    if (this.gatewayReady) {
      try {
        const flow = await this.gatewayClient.fundFlow(secid);
        const holidays = parseHolidays(this.store.settings().holidays);
        if (flow?.secid === secid && Number.isFinite(flow.mainNetInflow) && isMarketQuoteCurrent({ ...flow, price: 1 }, this.now(), holidays)) {
          return {
            quoteDate: flow.quoteDate,
            quoteObservedAt: flow.quoteObservedAt,
            quoteUnverified: Boolean(flow.quoteUnverified),
            mainNetInflow: flow.mainNetInflow,
            ...(this.captureShadowEvidence && flow.evidence ? { evidence: flow.evidence } : {})
          };
        }
      } catch {
        // 网关资金流异常时回退现有直连源
      }
    }
    const url = `https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=2&klt=1&secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56`;
    const raw = await this.emGet(context, url);
    const payload = raw?.data;
    if (!matchesEastmoneySecurity(payload, secid) || !Array.isArray(payload.klines)) return null;
    const lines = payload.klines;
    const line = lines.at(-1);
    if (typeof line !== 'string') return null;
    const cols = line.split(',');
    const time = /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(cols[0]);
    if (!time || !isBarDate(time[1])) return null;
    return {
      quoteDate: time[1],
      quoteObservedAt: Date.parse(`${time[1]}T${time[2]}:00+08:00`),
      mainNetInflow: toNum(cols[1]),
      ...(this.captureShadowEvidence ? { evidence: { secid, receivedAt: this.now(), row: line } } : {})
    };
  }

  /** 实时行业板块强弱榜（含主力净流入与涨跌家数）。 */
  async fetchSectors(context, direct = 'down', count = 8) {
    const url = `https://proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank?board_type=hy&sort_type=priceRatio&direct=${direct}&offset=0&count=${count}`;
    const { ok, status, data: json } = await readApiResponse(context, url, QQ_HEADERS);
    if (!ok) throw new AppError(`板块榜响应 ${status}`);
    const list = json?.data?.rank_list || [];
    return list.map(s => {
      const [upStr, totalStr] = String(s.zgb || '0/0').split('/');
      const upCount = Number(upStr) || 0;
      const total = Number(totalStr) || 0;
      return {
        code: String(s.code ?? ''),
        name: String(s.name ?? ''),
        pctChange: toNum(s.zdf),
        mainNetInflow: (toNum(s.zljlr) ?? 0) * 10_000,
        upCount,
        downCount: Math.max(0, total - upCount),
        leaderName: s.lzg?.name || ''
      };
    });
  }

  /** 独立拉取单只股票近期公告（复用同花顺优先、东财回退与 30 分钟缓存，不依赖报价或大盘状态）。 */
  async collectAnnouncements(symbol, ttlMs = 30 * 60_000) {
    return this.fetchAnnouncementsCached(null, symbol.code, ttlMs, symbol.tencentCode);
  }

  /** 缓存仅保留已核验证券身份和日期的公告，网关与直连共用完整证券键。 */
  async fetchAnnouncementsCached(context, code, ttlMs, tencentCode = '') {
    const symbol = normalizeSymbol(tencentCode || code);
    const key = symbol.tencentCode;
    const epoch = this.hithinkClient.epoch;
    const cached = this.annCache.get(key);
    if (cached?.epoch === epoch && this.now() - cached.fetchedAt < ttlMs) return cached.items;
    const cacheAnnouncements = items => {
      this.hithinkClient.assertEpoch(epoch);
      this.annCache.set(key, { epoch, fetchedAt: this.now(), items });
      return items;
    };
    const settings = this.store.settings({ strict: false });
    if (symbol.kind === 'stock' && activeHithinkConfig(settings)) {
      try {
        const items = await fetchHithinkAnnouncements(symbol, settings, { limit: 6, client: this.hithinkClient, now: this.now });
        if (Array.isArray(items)) return cacheAnnouncements(items);
      } catch (error) {
        if (error.code === HITHINK_CONFIG_CHANGED) throw error;
        // 同花顺公告接口异常或限流时无感回退网关 / 东财
      }
    }
    if (this.gatewayReady) {
      try {
        const res = await this.gatewayClient.announcements(key, { limit: 6 });
        if (res.tencentCode === key && Array.isArray(res.items)) {
          return cacheAnnouncements(checkedAnnouncements(res.items, 'date'));
        }
      } catch (error) {
        if (error.code === HITHINK_CONFIG_CHANGED) throw error;
        // 网关公告接口异常时回退现有直连源
      }
    }
    const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=6&page_index=1&ann_type=A&stock_list=${symbol.code}`;
    const raw = await this.emGet(context, url);
    const list = raw?.data?.list;
    if (!Array.isArray(list) || list.some(item => !Array.isArray(item?.codes) ||
        !item.codes.some(member => eastmoneySecurityId(member?.market_code, member?.stock_code) === symbol.secid))) {
      throw new AppError('东财公告返回的证券身份缺失或不匹配', { status: 502, code: 'data_unavailable' });
    }
    return cacheAnnouncements(checkedAnnouncements(list, 'notice_date'));
  }

  async emGet(context, url, { bypassCooldown = false } = {}) {
    if (!bypassCooldown && this.now() < this.emCooldownUntil) {
      throw new AppError('东方财富网关熔断冷却中，已自动切换腾讯源', { code: 'em_cooldown', status: 503 });
    }
    try {
      const { ok, status, data: body } = await readApiResponse(context, url, EM_HEADERS, res => res.text());
      if (!ok) {
        if (status >= 500 || status === 429 || status === 403) {
          this.emCooldownUntil = this.now() + EM_COOLDOWN_MS;
        }
        throw new AppError(`数据源响应异常 (${status})`, { code: 'data_unavailable', status: 502 });
      }
      try {
        return JSON.parse(body);
      } catch {
        this.emCooldownUntil = this.now() + EM_COOLDOWN_MS;
        throw new AppError('数据源返回非 JSON 内容，已暂缓东财请求', { code: 'data_unavailable', status: 502 });
      }
    } catch (error) {
      if (!(error instanceof AppError)) {
        this.emCooldownUntil = this.now() + EM_COOLDOWN_MS;
      }
      throw error;
    }
  }
}

/** 空列表表示没有公告，带标题的公告必须提供有效日期，以不可枚举属性保留可选稳定 ID/URL 供去重。 */
function checkedAnnouncements(items, dateField) {
  return items.flatMap(item => {
    const title = String(item?.title ?? '').trim();
    if (!title) return [];
    const date = String(item[dateField] ?? '').slice(0, 10);
    if (!isBarDate(date)) throw new AppError('公告日期缺失或无效', { status: 502, code: 'data_unavailable' });
    const row = { title, date };
    const id = String(item?.art_code ?? item?.id ?? item?.notice_id ?? '').trim();
    const url = String(item?.url ?? '').trim();
    if (id) Object.defineProperty(row, 'id', { value: id, enumerable: false });
    if (url) Object.defineProperty(row, 'url', { value: url, enumerable: false });
    return [row];
  });
}

/** 腾讯明细额独立核量与比对，不改变资金净占比等既有消费者的万元口径。 */
function tencentAmountEvidence(fields, amount) {
  const parts = (fields[35] ?? '').split('/');
  if (parts.length < 3) return { exactAmount: null, amountPrecision: 'wan', amountConflict: false };
  const volume = toNum(parts[1]), exact = toNum(parts[2]);
  const diff = Math.abs(exact - amount);
  const valid = volume > 0 && volume === toNum(fields[6]) && exact > 0 &&
    (amount > 10000 ? diff <= 10000 && diff <= amount * 0.05 : exact <= 15000);
  return { exactAmount: valid ? exact : null, amountPrecision: valid ? 'exact' : 'conflict', amountConflict: !valid };
}

/** 解析腾讯盘口并保留独立均价诊断证据。 */
export function parseTencentQuotePayload(rawStr, fallbackName = '', expectedCode = '', kind) {
  const p = String(rawStr || '').split('~');
  const code = String(p[2] || '').trim();
  const price = toNum(p[3]);
  const prevClose = toNum(p[4]);
  const quoteDate = parseTencentQuoteDate(p[30]);
  const amount = (toNum(p[37]) || 0) * 10_000;
  // 严格校验：必须包含正数当前价 price、合法交易日期 quoteDate，且代码与请求代码一致（防止空壳或错位报价阻断东财回退）
  if (!code || price == null || price <= 0 || !quoteDate) return null;
  if (expectedCode && code !== expectedCode) return null;
  const time = p[30]?.trim().match(/^\d{8}([01]\d|2[0-3])([0-5]\d)([0-5]\d)$/);
  const quoteObservedAt = time ? Date.parse(quoteDate + 'T' + time.slice(1).join(':') + '+08:00') : null;
  return {
    source: 'tencent-sandbox',
    code,
    name: p[1] || fallbackName,
    quoteDate,
    quoteObservedAt: Number.isFinite(quoteObservedAt) ? quoteObservedAt : null,
    price,
    prevClose,
    open: toNum(p[5]),
    high: toNum(p[33]),
    low: toNum(p[34]),
    limitUp: kind === 'index' && toNum(p[47]) === -1 ? null : toNum(p[47]),
    limitDown: kind === 'index' && toNum(p[48]) === -1 ? null : toNum(p[48]),
    volume: toNum(p[6]),
    amount, ...tencentAmountEvidence(p, amount),
    volumeUnit: kind === 'stock' && code.startsWith('688') ? 'share' : 'lot',
    volumeRatio: toNum(p[49]),
    change: toNum(p[31]),
    pctChange: toNum(p[32]),
    amplitude: toNum(p[43]),
    turnoverRate: toNum(p[38]),
    peDynamic: toNum(p[39]),
    pb: toNum(p[46]),
    totalMarketCap: (toNum(p[45]) || 0) * 1e8,
    floatMarketCap: (toNum(p[44]) || 0) * 1e8,
    mainNetInflow: null,
    mainNetRatio: null
  };
}

export function parseTencentQuoteDate(raw) {
  if (typeof raw !== 'string') return '';
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return '';
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  return Number(m[1]) >= 2000 && Number(m[1]) <= 2100 && isBarDate(date) ? date : '';
}

/**
 * 使用开盘价或参考前收对齐实时行情与日 K，核验后再更新完整价格柱。
 */
export function syncLatestBar(bars, quote) {
  return alignLatestDailyBar(bars, quote, { finalized: false }).bars;
}

/** 日线仓库只提供定稿柱。同日收盘价须吻合，盘中报价只追加到上一交易日之后。 */
export function alignLatestDailyBar(bars, quote, { kind, finalized = true } = {}) {
  if (!bars.length || !(quote?.price > 0)) return { bars, aligned: null };
  const unmatched = { bars, aligned: false };
  const barDate = quote.quoteDate;
  const last = bars.at(-1);
  if (!isBarDate(barDate) || barDate < last.date) return unmatched;
  const sameDate = last.date === barDate;
  const samePrice = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= priceTick(kind) + 1e-8;
  if (sameDate) {
    const priorClose = bars.at(-2)?.close;
    const hasPreviousPair = quote.prevClose > 0 && priorClose > 0;
    if (hasPreviousPair && !samePrice(quote.prevClose, priorClose)) return unmatched;
    const aligned = quote.open > 0 ? samePrice(quote.open, last.open)
      : hasPreviousPair ||
        samePrice(quote.low, last.low) || samePrice(quote.high, last.high);
    if (!aligned) return unmatched;
    if (finalized) return matchesFinalQuote(quote, last, priceTick(kind)) ? { bars, aligned: true } : unmatched;
  } else if (!samePrice(quote.prevClose, last.close)) {
    return unmatched;
  }
  const open = quote.open > 0 ? quote.open : sameDate ? last.open : null;
  const high = quote.high > 0 ? quote.high : sameDate ? last.high : null;
  const low = quote.low > 0 ? quote.low : sameDate ? last.low : null;
  const updated = {
    ...(sameDate ? last : {}),
    date: barDate, open, high, low, close: quote.price,
    volume: quote.volume ?? (sameDate ? last.volume : null)
  };
  if (!hasValidOhlc(updated)) return unmatched;
  return { bars: sameDate ? [...bars.slice(0, -1), updated] : [...bars, updated], aligned: true };
}

/** 只使用该指数自己的报价时间，逐标的比较主备数据。 */
function parseEastmoneyIndex(item) {
  const quoteObservedAt = eastmoneyQuoteTime(item.f124);
  return {
    source: 'eastmoney-sandbox',
    code: String(item.f12),
    name: String(item.f14 ?? ''),
    price: toNum(item.f2),
    pctChange: toNum(item.f3),
    change: toNum(item.f4),
    volume: toNum(item.f5),
    amount: toNum(item.f6),
    high: toNum(item.f15),
    low: toNum(item.f16),
    open: toNum(item.f17),
    prevClose: toNum(item.f18),
    upCount: toNum(item.f104),
    downCount: toNum(item.f105),
    flatCount: toNum(item.f106),
    quoteObservedAt,
    quoteDate: quoteObservedAt ? getShanghaiTime(quoteObservedAt).dateStr : ''
  };
}

function eastmoneyQuoteTime(seconds) {
  const timestamp = toNum(seconds) * 1000;
  return timestamp > 0 && Number.isFinite(new Date(timestamp).getTime()) ? timestamp : null;
}

/** 首次锚定需补齐建仓前 ATR 窗口，已有检查点优先补齐持仓期。 */
function holdingVolumeStart(item, holidays, historyRevision) {
  if (item?.positionStatus !== 'holding' || item.preferredStrategy !== 'atr_vol_trend') return undefined;
  const basis = positionBasisTimestamp(item);
  if (hasChandelierCheckpoint(item, basis, historyRevision)) return toShanghaiDateStr(basis);
  return chandelierHistoryStart(basis, holidays);
}

/** 只从同一价格口径的前收推导持仓日线限价。 */
function checkedHoldingPeaks({ raw, adjusted }, since, quote, symbol, { complete }) {
  let entryDayHigh;
  let highAfterEntry = 0;
  for (const [index, bar] of raw.entries()) {
    if (bar.date < since || bar.date > quote.quoteDate || !(bar.volume > 0)) continue;
    const prior = raw[index - 1];
    const sameBasis = prior && (bar.date > since || !marketBasisBreaks([prior, bar], adjusted, symbol.kind).has(bar.date));
    const reference = bar.date === quote.quoteDate ? quote : { quoteDate: bar.date, name: quote.name };
    const finalized = withFinalBarPrices(reference, bar);
    if (!(finalized.prevClose > 0) && sameBasis) finalized.prevClose = prior.close;
    if (!(finalized.prevClose > 0 || finalized.limitUp > 0)) {
      if (bar.date === since && bar.date < quote.quoteDate) continue;
      throw invalidFinalBar(bar.date);
    }
    if (!quotePricesConsistent(finalized, symbol)) throw invalidFinalBar(bar.date);
    if (bar.date === since) entryDayHigh = bar.high;
    else highAfterEntry = Math.max(highAfterEntry, bar.high);
  }
  return { entryDayHigh, highAfterEntry, complete };
}

function invalidFinalBar(date) {
  return new AppError(`${date} 定稿日 K 价格超出核验范围，已暂停该标的判断`, { code: 'data_unavailable', status: 502 });
}

/** 涨跌额和幅度由同一份报价的现价及参考前收派生。缺少分母时不采用供应商的百分比。 */
function withPriceChange(quote) {
  const hasReference = Number.isFinite(quote.prevClose) && quote.prevClose > 0;
  const change = hasReference ? +(quote.price - quote.prevClose).toFixed(6) : null;
  const pctChange = hasReference ? +((quote.price / quote.prevClose - 1) * 100).toFixed(2) : null;
  return { ...quote, change, pctChange };
}

/** 核验可交易证券的供应商报价时，前收缺失无法建立交易所限价。 */
function usableQuotePrices(quote, symbol) {
  return (!symbol || symbol.kind === 'index' || quote?.prevClose > 0) && quotePricesConsistent(quote, symbol);
}

/** 只有来源实际提供的简称才可用于股票资格判断。 */
function hasObservedName(quote, code) {
  const name = typeof quote?.name === 'string' ? quote.name.trim() : '';
  return Boolean(quote?.nameVerified !== false && name && name !== code && !name.includes('\uFFFD'));
}

function selectQuote(quotes, now, holidays, symbol, compatible) {
  const day = getShanghaiTime(now).dateStr;
  const candidates = quotes.filter(quote => usableQuotePrices(quote, symbol) &&
    (!quote.quoteDate || quote.quoteDate <= day) && !(quote.quoteObservedAt > now + 60_000) && (!compatible || compatible(quote)));
  const current = candidates.filter(quote => isMarketQuoteCurrent(quote, now, holidays));
  const best = (current.length ? current : candidates).sort((a, b) =>
    (b.quoteDate || '').localeCompare(a.quoteDate || '') || (b.quoteObservedAt ?? 0) - (a.quoteObservedAt ?? 0)
  )[0];
  return best ? withPriceChange(best) : null;
}

/** 技术指标使用最后一段日期连续的行情，缺行位置随数据一起传给调用方。 */
export function continuousDailyWindow(bars, marketDailyBars, holidays) {
  const start = dailyContinuity(bars, tradingDateEvidence(marketDailyBars, holidays)).at(-1) ?? 0;
  return { bars: bars.slice(start), break: start ? { date: bars[start].date, type: 'missing_day' } : null };
}

/** 股票绑定策略共享连续前复权窗口，ETF 额外核验原始价格口径。 */
function latestStrategyWindow(rawBars, continuous, quote, kind, marketDailyBars, holidays) {
  if (kind === 'stock') return { ...continuous, bars: continuous.bars.slice(-120) };
  const raw = alignLatestDailyBar(rawBars, quote, { kind });
  if (!raw.aligned) return { bars: [], break: rawBars.length ? { date: quote.quoteDate, type: 'price_basis' } : null };
  const latest = raw.bars.at(-1);
  const shared = raw.bars.filter(bar => bar.date >= continuous.bars[0]?.date);
  if (!shared.length) return { bars: [], break: continuous.break };
  const evidenced = quote.prevClose > 0 ? shared.with(-1, { ...latest, referencePrevClose: quote.prevClose }) : shared;
  const replay = prepareDailyReplay({ rawBars: evidenced, adjustedBars: continuous.bars, marketDailyBars, holidays, kind });
  const start = replay.days.get(latest.date).start;
  const startDate = evidenced[start].date;
  const boundary = replay.days.get(startDate);
  const type = boundary.unexplained ? 'price_basis' : boundary.dateGap ? 'missing_day' : null;
  return { bars: replay.windowAt(evidenced.length - 1), break: type ? { date: startDate, type } : continuous.break };
}

function scaleNum(v, scale) {
  const n = toNum(v);
  return n == null ? null : +(n / scale).toFixed(4);
}

/** 东财广度接口熔断或断连时，汇总腾讯行业板块榜去重后的涨跌家数提供软降级展示。 */
export function estimateBreadthFromSectors(sectors = []) {
  if (!Array.isArray(sectors) || !sectors.length) return null;
  const seen = new Set();
  let upCount = 0;
  let downCount = 0;
  for (const sector of sectors) {
    const key = String(sector?.code || sector?.name || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (Number.isInteger(sector.upCount) && sector.upCount >= 0) upCount += sector.upCount;
    if (Number.isInteger(sector.downCount) && sector.downCount >= 0) downCount += sector.downCount;
  }
  const totalCount = upCount + downCount;
  if (totalCount <= 0) return null;
  return {
    estimated: true,
    source: 'tencent-sectors',
    upCount,
    downCount,
    flatCount: 0,
    totalCount,
    upRatio: +(100 * upCount / totalCount).toFixed(2)
  };
}
