import { AppError, MARKET_VERIFICATION_REQUIRED, normalizeSymbol } from './input.js';
import { marketHistoryVersion } from './market/history.js';
import { analyzeMidLongTrend, compareMidLongRadarItems } from './midLongTrend.js';
import { calcKalmanTrend, detectMarketRegimeHMM, precomputeRSRSSeries } from './shortTermMath.js';
import { getMarketSession, isCallAuctionMinute, isMarketQuoteCurrent, parseHolidays } from './tradingClock.js';

const RADAR_HISTORY_LIMIT = 500;
const RADAR_HISTORY_FALLBACK_LIMIT = 260;
const RADAR_PREFETCH_LIMIT = 502;
const RADAR_LEGACY_WINDOW = 160;

/** 主流高流动性宽基 + 行业赛道 ETF 轮动观察池（18 只，附交易所已核验上市日期） */
export const RADAR_ETF_POOL = [
  { code: '510300', label: '沪深300ETF', sector: '大盘蓝筹', listedDate: '2012-05-28' },
  { code: '159915', label: '创业板ETF', sector: '成长宽基', listedDate: '2011-12-09' },
  { code: '588000', label: '科创50ETF', sector: '硬科技宽基', listedDate: '2020-11-16' },
  { code: '512100', label: '中证1000ETF', sector: '中小盘成长', listedDate: '2016-11-04' },
  { code: '515050', label: '通信ETF', sector: '通信/5G', listedDate: '2019-10-16' },
  { code: '512480', label: '半导体ETF', sector: '半导体芯片', listedDate: '2019-06-12' },
  { code: '512720', label: '计算机ETF', sector: '信创/软件', listedDate: '2019-08-16' },
  { code: '159869', label: '游戏ETF', sector: '传媒游戏', listedDate: '2021-03-05' },
  { code: '515030', label: '新能源车ETF', sector: '新能源车', listedDate: '2020-03-04' },
  { code: '515790', label: '光伏ETF', sector: '光伏新能源', listedDate: '2020-12-18' },
  { code: '512660', label: '军工ETF', sector: '国防军工', listedDate: '2016-08-08' },
  { code: '512010', label: '医药ETF', sector: '医疗医药', listedDate: '2013-10-28' },
  { code: '159928', label: '消费ETF', sector: '大消费', listedDate: '2013-09-16' },
  { code: '512880', label: '证券ETF', sector: '非银券商', listedDate: '2016-08-08' },
  { code: '512800', label: '银行ETF', sector: '国有/股份行', listedDate: '2017-08-03' },
  { code: '510880', label: '红利ETF', sector: '高股息红利', listedDate: '2007-01-18' },
  { code: '518880', label: '黄金ETF(T+0)', sector: '贵金属避险', listedDate: '2013-07-29' },
  { code: '515220', label: '煤炭ETF', sector: '周期资源', listedDate: '2020-03-02' }
];

const pendingRadarScans = new WeakMap();

/** 手动和简报共用当前扫描，同一个榜单只提交一次成功或失败。 */
export function scanSectorRotationRadar(collector, store = collector?.store) {
  if (!store || typeof store !== 'object') {
    return Promise.reject(new AppError('轮动雷达需要行情存储来核验日 K 版本', { status: 400 }));
  }
  const pending = pendingRadarScans.get(store);
  if (pending) return pending;
  const run = Promise.resolve().then(() => collectSectorRotationRadar(collector, store))
    .finally(() => pendingRadarScans.delete(store));
  pendingRadarScans.set(store, run);
  return run;
}

/**
 * 扫描主流 18 只 ETF 轮动强度：
 * - 单次批量拉取全部 18 只实时报价（1 次 HTTP）+ 复用 60 分钟日K缓存
 * - 综合 HMM 状态、RSRS 右偏斜率、卡尔曼速度与 5 日动量计算「主线轮动分」
 * - 输出最强主线榜（leaders）与刚由弱转强异动榜（turnaround）
 */
async function collectSectorRotationRadar(collector, store) {
  const entries = RADAR_ETF_POOL.map(item => ({ ...item, sym: normalizeSymbol(item.code, 'etf') }));
  let verification;
  const noteFailure = error => {
    if (error.code === MARKET_VERIFICATION_REQUIRED) verification ??= error;
  };
  const [quoteMap] = await Promise.all([
    typeof collector.collectBatchQuotes === 'function'
      ? collector.collectBatchQuotes(entries.map(e => e.sym)).catch(error => { noteFailure(error); return new Map(); })
      : Promise.resolve(new Map()),
    typeof collector.prefetchDailyHistory === 'function'
      ? collector.prefetchDailyHistory(entries.map(e => e.sym), { limit: RADAR_PREFETCH_LIMIT, modes: ['qfq'] }).catch(() => 0)
      : Promise.resolve(0)
  ]);

  const items = [];
  const observations = [];
  for (const e of entries) {
    try {
      const { bars, aligned, name, quote: alignedQuote, marketHistoryRevision, marketHistoryLastDate,
        marketHistoryVersion: historyVersion, skipReason, error } =
        await collector.collectDailyView(e.sym, RADAR_HISTORY_LIMIT, quoteMap.get(e.sym.tencentCode), {
          fallbackLimit: RADAR_HISTORY_FALLBACK_LIMIT, deferArchiveRetry: true
        });
      if (error) noteFailure(error);
      if (skipReason !== 'fetch_failed' && skipReason !== 'quote_unverified') observations.push(skipReason);
      if (skipReason || bars.length < 30 || !aligned || !alignedQuote) continue;

      const shortBars = bars.slice(-RADAR_LEGACY_WINDOW);
      const closes = shortBars.map(b => b.close);
      const lastClose = alignedQuote?.price ?? closes.at(-1);
      const pctChange = alignedQuote?.pctChange ?? +((closes.at(-1) / closes.at(-2) - 1) * 100).toFixed(2);
      const ret5d = closes.length >= 6 ? +((lastClose / closes[closes.length - 6] - 1) * 100).toFixed(2) : 0;

      const hmm = detectMarketRegimeHMM(shortBars);
      const rsrsSeries = precomputeRSRSSeries(shortBars, 18, 60);
      const rsrs = rsrsSeries[shortBars.length - 1] || null;
      const prevRsrs = shortBars.length >= 2 ? (rsrsSeries[shortBars.length - 2] || null) : null;
      const kf = calcKalmanTrend(closes);
      const midLong = analyzeMidLongTrend(bars);

      let radarScore = 50;
      if (hmm.state === 'trend_up') radarScore += 18;
      else if (hmm.state === 'downtrend') radarScore -= 18;
      if (rsrs) radarScore += Math.max(-22, Math.min(22, rsrs.rightSkewScore * 16));
      if (kf) radarScore += Math.max(-14, Math.min(14, kf.velocityPct * 15));
      radarScore += Math.max(-10, Math.min(10, ret5d * 1.2));
      radarScore = Math.max(0, Math.min(100, Math.round(radarScore)));

      // 真正的「刚由弱转强」：前一日 RSRS < 0.55 且今日首次上穿 >= 0.55（且当日收红、尚未切入趋势拉升态）
      const turningStrong = aligned !== false && hmm.state !== 'trend_up' &&
        (rsrs?.rightSkewScore ?? -99) >= 0.55 &&
        prevRsrs != null && prevRsrs.rightSkewScore < 0.55 &&
        pctChange > 0;
      items.push({
        code: e.code,
        secid: e.sym.secid,
        tencentCode: e.sym.tencentCode,
        marketHistoryRevision,
        marketHistoryLastDate,
        marketHistoryVersion: historyVersion ?? null,
        name: name || e.label,
        sector: e.sector,
        price: lastClose,
        quoteDate: alignedQuote?.quoteDate ?? bars.at(-1).date,
        quoteObservedAt: alignedQuote?.quoteObservedAt ?? null,
        dailyKlineAligned: aligned,
        pctChange,
        ret5d,
        regime: hmm.state,
        regimeLabel: hmm.label,
        regimeConf: hmm.confidence,
        rsrs: rsrs?.rightSkewScore ?? null,
        kalmanVel: kf?.velocityPct ?? null,
        radarScore,
        turningStrong,
        ...midLong
      });
    } catch (error) {
      noteFailure(error);
    }
  }

  items.sort((a, b) => b.radarScore - a.radarScore);
  const now = collector.now?.() ?? Date.now();
  const holidays = parseHolidays(store.settings().holidays);
  const snapshot = currentRadarSnapshot({ capturedAt: new Date(now).toISOString(), all: items, poolSize: entries.length },
    store, now, holidays, null);
  if (!snapshot.rankedCount) {
    const session = getMarketSession(now, holidays);
    const auction = session.isTrading && isCallAuctionMinute(session.time.minutesOfDay) &&
      observations.length > 0 && observations.every(reason => reason === 'call_auction');
    const message = auction ? '当前处于集合竞价未撮合时段，请撮合完成后再扫描'
      : '轮动雷达未取得可核验的 ETF 行情，请稍后重新扫描';
    const error = verification ?? new AppError(message, { status: 502, code: 'data_unavailable' });
    store.setRadarFailure(error);
    throw error;
  }
  store.saveRadarSnapshot(snapshot);
  return snapshot;
}

/** 按当前时点生成有效榜单。最近一次全失败时仅保留上次成功的时间。 */
export function currentRadarSnapshot(snapshot, store, now = Date.now(), holidays = parseHolidays(store.settings().holidays), failure = store.radarFailure()) {
  if (failure) return { capturedAt: snapshot?.capturedAt ?? null, error: failure.message, rankedCount: 0,
    poolSize: RADAR_ETF_POOL.length, all: [], leaders: [], turnaround: [], weakest: [], resonanceWatch: [] };
  if (!snapshot) return null;
  const observed = snapshot.all ?? snapshot.leaders ?? [];
  const current = observed.filter(item =>
    item.dailyKlineAligned === true && isMarketQuoteCurrent(item, now, holidays) &&
    store.acceptsMarketHistoryRevision(item.tencentCode, item.marketHistoryRevision, item.marketHistoryLastDate, now, holidays))
    .map(item => {
      if (!item.midLongStage) return item;
      const saved = typeof store.readMarketHistory === 'function' ? store.readMarketHistory(item.tencentCode) : null;
      const liveVersion = saved ? marketHistoryVersion(saved) : null;
      const stale = Boolean(liveVersion && item.marketHistoryVersion && item.marketHistoryVersion !== liveVersion) ||
        Boolean(liveVersion && !item.marketHistoryVersion);
      return stale ? { ...item, midLongStale: true, ret20d: null, ret60d: null } : item;
    });
  const resonanceWatch = current
    .filter(item => !item.midLongStale && ['resonance_reasonable', 'pullback_watch'].includes(item.midLongStage))
    .slice()
    .sort(compareMidLongRadarItems)
    .slice(0, 6);
  return {
    ...snapshot, all: current, scannedCount: snapshot.scannedCount ?? observed.length, rankedCount: current.length,
    leaders: current.slice(0, 5),
    turnaround: current.filter(item => item.turningStrong).slice(0, 4),
    weakest: current.slice(-4).reverse(),
    resonanceWatch
  };
}
