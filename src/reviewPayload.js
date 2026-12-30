import { isBarDate } from './input.js';
import { MID_LONG_STAGE_META, PERCENTILE_WINDOWS, TREND_STATES } from './midLongTrend.js';

/**
 * 新闻上下文是可选的外部数据。默认提供器不发起网络请求。
 * @typedef {{ date: string, source: string, title: string, summary?: string, symbols?: string[] }} NewsContextItem
 * @typedef {{ status: 'disabled'|'ok'|'unavailable', provider: string, items: NewsContextItem[] }} NewsContext
 */
export const DISABLED_NEWS_PROVIDER = Object.freeze({
  id: 'none',
  async fetchNewsContext() {
    return { status: 'disabled', provider: 'none', items: [] };
  }
});

const FIELDS = {
  market: ['finalized', 'score', 'actionLabel', 'hmmState', 'totalAmountYi', 'support', 'resistance', 'ma20'],
  index: ['code', 'name', 'close', 'prevClose', 'open', 'high', 'low', 'pctChange', 'amountYi', 'volumeRatio', 'amplitude', 'quoteDate'],
  breadth: ['upCount', 'downCount', 'flatCount', 'totalCount', 'upRatio'],
  sector: ['code', 'name', 'pctChange', 'mainNetInflow', 'upCount', 'downCount', 'leaderName'],
  etf: ['code', 'name', 'sector', 'close', 'pctChange', 'ret5d', 'ret20d', 'ret60d', 'vsMa20Pct', 'bias20Pct', 'pricePercentile', 'rsrs', 'radarScore', 'regimeLabel'],
  radarCoverage: ['poolSize', 'valuedCount', 'rankedCount'],
  portfolio: ['holdingCount', 'valuedCount', 'totalPnlPct', 'hasMissingCost'],
  portfolioAmounts: ['valuedMarketValue', 'totalMarketValue', 'totalCost', 'totalPnlYuan', 'todayPnlYuan'],
  holding: ['code', 'name', 'kind', 'strategy', 'weightPct', 'costPrice', 'close', 'pctChange', 'pnlPct',
    'chandelierProtectionStatus', 'valuationBasisPending'],
  holdingAmounts: ['shares', 'marketValue', 'pnlYuan', 'todayPnlYuan'],
  watch: ['code', 'name', 'kind', 'enabled', 'strategy', 'positionStatus', 'close', 'pctChange', 'quoteDate', 'unverifiedClose', 'signalAction', 'distToMa20Pct'],
  technical: ['lastBarDate', 'ma5', 'ma10', 'ma20', 'ma60', 'low20', 'high20', 'low60', 'high60', 'atr14'],
  signal: ['capturedAt', 'targetName', 'price', 'pctChange', 'score', 'actionLabel']
};

const TREND_ENUM = new Set(TREND_STATES);
const WINDOW_ENUM = new Set(PERCENTILE_WINDOWS);
const STAGE_ENUM = new Set(Object.keys(MID_LONG_STAGE_META));
const TRIGGER_ENUM = new Set(['near_target_buy', 'weekly_bull_near_ma20']);
const KIND_ENUM = new Set(['stock', 'etf']);
const POSITION_ENUM = new Set(['flat', 'sold_watch', 'holding']);
const SIX_DIGIT_CODE = /^\d{6}$/;

const TEXT_FIELDS = new Set(['code', 'name', 'quoteDate', 'hmmState', 'actionLabel', 'leaderName', 'sector', 'regimeLabel', 'kind',
  'strategy', 'stopStage', 'chandelierProtectionStatus', 'positionStatus', 'signalAction', 'lastBarDate', 'capturedAt', 'targetName', 'reviewDate']);
const BOOL_FIELDS = new Set(['sh', 'sz', 'finalized', 'hasMissingCost', 'valuationBasisPending', 'enabled', 'unverifiedClose', 'hasUnverifiedClose']);

/** 读取白名单内的标量，拒绝嵌入对象和未声明的字段。 */
function pick(source, fields) {
  const result = {};
  for (const field of fields) {
    const value = source?.[field];
    const valid = TEXT_FIELDS.has(field) ? typeof value === 'string'
      : BOOL_FIELDS.has(field) ? typeof value === 'boolean' : Number.isFinite(value);
    if (value === null || valid) {
      result[field] = value;
    }
  }
  return result;
}

function rows(source, project) {
  return Array.isArray(source) ? source.filter(row => row && typeof row === 'object' && !Array.isArray(row)).map(project) : [];
}

export function cleanNewsText(value, limit) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi,'').replace(/<[^>]*>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?:https?:\/\/|www\.)[^\s<>"']+/gi, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (/ignore (?:all |any )?(?:previous|prior|above)|system\s*(?:prompt|:)|(?:忽略|无视|覆盖).{0,15}(?:指令|提示词|规则)|系统提示词/i.test(cleaned)) return '';
  return Array.from(cleaned).slice(0, limit).join('');
}

/** 只接收约定的新闻字段，对长度、链接和不可见字符统一设限。 */
export function sanitizeNewsContext(raw) {
  const status = ['disabled', 'ok', 'unavailable'].includes(raw?.status) ? raw.status : 'unavailable';
  const provider = cleanNewsText(raw?.provider, 48) || 'none';
  const items = [];
  let budget = 2998;
  for (const row of status === 'ok' && Array.isArray(raw.items) ? raw.items : []) {
    if (items.length === 20) break;
    if (!isBarDate(row?.date)) continue;
    const source = cleanNewsText(row.source, 50);
    const title = cleanNewsText(row.title, 80);
    if (!source || !title) continue;
    const summary = cleanNewsText(row.summary, 100);
    const symbols = Array.isArray(row.symbols)
      ? row.symbols.filter(value => typeof value === 'string' &&
        /^(?:CN\.(?:SZ|SH|BJ)\.|sz|sh|bj)?\d{6}$/i.test(value)).slice(0, 10) : [];
    const item = { date: row.date, source, title, ...(summary ? { summary } : {}), ...(symbols.length ? { symbols } : {}) };
    const length = JSON.stringify(item).length + (items.length ? 1 : 0);
    if (length > budget) break;
    items.push(item);
    budget -= length;
  }
  return { status, provider, items };
}

/** 复盘只投影冻结的行业榜和模拟汇总，不发送分钟明细或自选备注。 */
function researchFields(snapshot) {
  const trend = snapshot.sectorTrends, replay = snapshot.intradayT0ReplaySummary;
  const project = list => rows(list, row => ({
    ...pick(row,['code','returnPct','excessPctPoints','streak','mainNetInflow5']),
    name:cleanNewsText(row.name,48)
  })).slice(0,5);
  const sectorTrends = trend?.tradeDate === snapshot.reviewDate && trend.window === 5 ? {
    tradeDate:snapshot.reviewDate,window:5,source:cleanNewsText(trend.source,24),
    ...pick(trend,['coverageDays','validCount','expectedCount']),
    strong:project(trend.strong),weak:project(trend.weak)
  } : null;
  const intradayT0ReplaySummary = replay?.through === snapshot.reviewDate && replay.policy === 'core_t0' ? {
    label:'近 60 个交易日历史模拟（非实际成交胜率）', through:snapshot.reviewDate,policy:'core_t0',
    ...pick(replay,['targetSpreadPct','requestedDays','replayedDays','coveragePct','pairCount','winCount',
      'limitLockedCount','unresolvedCount','sampleSize','winRatePct']),
    smallSample:replay.smallSample === true,
    fees:pick(replay.fees,['commissionRate','minCommission','slippageRate','stockStampDutyRate','etfStampDutyRate']),
    skipReasons:Object.fromEntries(Object.entries(replay.skipReasons ?? {}).filter(([key,n]) =>
      key.length <= 50 && cleanNewsText(key,50) === key && Number.isSafeInteger(n) && n>0))
  } : null;
  return { sectorTrends,intradayT0ReplaySummary };
}

/** 按封闭枚举投影可选中长周期字段；旧快照缺字段时省略，确保旧档出站字节等价。 */
function projectEtfMidLong(row) {
  const extra = {};
  for (const key of ['dailyTrend', 'weeklyTrend', 'monthlyTrend']) {
    if (TREND_ENUM.has(row?.[key])) extra[key] = row[key];
  }
  if (WINDOW_ENUM.has(row?.percentileWindow)) extra.percentileWindow = row.percentileWindow;
  if (STAGE_ENUM.has(row?.midLongStage)) {
    extra.midLongStage = row.midLongStage;
    extra.midLongLabel = MID_LONG_STAGE_META[row.midLongStage].label;
  }
  return extra;
}

/** 投影观察清单：严禁外发用户个人 targetBuyPrice、distToTargetBuyPct 与自选备注 note。 */
function projectOpportunityWatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const coverage = pick(raw.coverage, ['etfEvaluatedCount', 'etfPoolSize', 'watchEvaluatedCount', 'watchEnabledNonHoldingCount']);
  const resonantEtfs = rows(raw.resonantEtfs, row => {
    const code = typeof row.code === 'string' && SIX_DIGIT_CODE.test(row.code) ? row.code : '';
    const name = cleanNewsText(row.name, 48);
    const sector = cleanNewsText(row.sector, 48);
    const stage = STAGE_ENUM.has(row.midLongStage) ? row.midLongStage : '';
    if (!code || !name || !stage) return null;
    return {
      code,
      name,
      ...(sector ? { sector } : {}),
      ...pick(row, ['close', 'pctChange', 'bias20Pct', 'pricePercentile']),
      ...(WINDOW_ENUM.has(row.percentileWindow) ? { percentileWindow: row.percentileWindow } : {}),
      midLongStage: stage,
      midLongLabel: MID_LONG_STAGE_META[stage].label
    };
  }).filter(Boolean).slice(0, 6);
  const watchCandidates = rows(raw.watchCandidates, row => {
    const code = typeof row.code === 'string' && SIX_DIGIT_CODE.test(row.code) ? row.code : '';
    const name = cleanNewsText(row.name, 48);
    const triggers = Array.isArray(row.triggers)
      ? [...new Set(row.triggers.filter(t => TRIGGER_ENUM.has(t)))]
      : [];
    if (!code || !name || !triggers.length) return null;
    return {
      code,
      name,
      ...(KIND_ENUM.has(row.kind) ? { kind: row.kind } : {}),
      ...(POSITION_ENUM.has(row.positionStatus) ? { positionStatus: row.positionStatus } : {}),
      ...pick(row, ['close', 'qfqMa20', 'distToMa20Pct']),
      ...(TREND_ENUM.has(row.weeklyTrend) ? { weeklyTrend: row.weeklyTrend } : {}),
      triggers
    };
  }).filter(Boolean).slice(0, 8);
  return { coverage, resonantEtfs, watchCandidates };
}

/** 从本地完整快照重建 AI 请求内容。旧快照中没有行情版本校验的信号仅供本地查阅。 */
export function buildOutboundReviewPayload(snapshot, { includeExactAmounts = false } = {}) {
  const market = snapshot.market;
  const portfolio = snapshot.portfolio;
  const opportunityWatch = projectOpportunityWatch(snapshot.opportunityWatch);
  return {
    ...pick(snapshot, ['reviewDate', 'hasUnverifiedClose']),
    ...researchFields(snapshot),
    ...(opportunityWatch ? { opportunityWatch } : {}),
    market: {
      ...pick(market, FIELDS.market),
      summary: market?.finalized === true
        ? `大盘已定稿${Number.isFinite(market.score) ? `，量化评分 ${market.score}` : ''}`
        : '缺少已核验的收盘行情',
      breadth: market?.breadth
        ? (market.breadth.estimated !== true &&
           market.breadth.coverage?.sh === true && market.breadth.coverage?.sz === true
            ? { ...pick(market.breadth, FIELDS.breadth), coverage: pick(market.breadth.coverage, ['sh', 'sz']) }
            : { upCount: null, downCount: null, flatCount: null, totalCount: null, upRatio: null,
                coverage: pick(market.breadth.coverage, ['sh', 'sz']) })
        : null,
      indices: rows(market?.indices, row => pick(row, FIELDS.index)),
      topSectors: rows(market?.topSectors, row => pick(row, FIELDS.sector)),
      bottomSectors: rows(market?.bottomSectors, row => pick(row, FIELDS.sector))
    },
    etfRadar: rows(snapshot.etfRadar, row => {
      const base = pick(row, FIELDS.etf);
      const midLong = projectEtfMidLong(row);
      if (opportunityWatch || Object.keys(midLong).length) {
        if (typeof base.name === 'string') base.name = cleanNewsText(base.name, 48);
        if (typeof base.sector === 'string') base.sector = cleanNewsText(base.sector, 48);
      }
      return { ...base, ...midLong };
    }),
    radarCoverage: pick(snapshot.radarCoverage, FIELDS.radarCoverage),
    portfolio: {
      ...pick(portfolio, FIELDS.portfolio),
      ...(includeExactAmounts === true ? pick(portfolio, FIELDS.portfolioAmounts) : {}),
      holdings: rows(portfolio?.holdings, row => ({
        ...pick(row, FIELDS.holding),
        ...(row.chandelierProtectionStatus === 'active' ? pick(row, ['stopStage', 'stopEffectivePrice']) : {}),
        ...(includeExactAmounts === true ? pick(row, FIELDS.holdingAmounts) : {}),
        technical: row.technical ? pick(row.technical, FIELDS.technical) : null,
        pausedReason: row.valuationBasisPending === true ? '持仓估值口径待确认' : row.unverifiedClose === true ? '缺少已核验定稿日 K' : ''
      })),
      watchlistNonHolding: rows(portfolio?.watchlistNonHolding, row => ({
        ...pick(row, FIELDS.watch),
        ...(TREND_ENUM.has(row?.weeklyTrend) ? { weeklyTrend: row.weeklyTrend } : {}),
        technical: row.technical ? pick(row.technical, FIELDS.technical) : null
      }))
    },
    todaySignals: snapshot.todaySignalsVerified === true ? rows(snapshot.todaySignals, row => pick(row, FIELDS.signal)) : [],
    newsContext: sanitizeNewsContext(snapshot.newsContext ?? { status: 'disabled', provider: 'none' })
  };
}
