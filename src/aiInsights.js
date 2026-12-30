import { AppError, busyError, isBarDate, normalizeTradableSymbol } from './input.js';
import { activeHithinkConfig, toThscode } from './market/hithink.js';
import { financialEvidence } from './market/research.js';
import { generateInsight, resolveAiEndpointConfig } from './llm.js';
import { compareMidLongRadarItems, MID_LONG_STAGE_META, TREND_STATES } from './midLongTrend.js';
import { RADAR_ETF_POOL } from './sectorRadar.js';
import { cleanNewsText, sanitizeNewsContext } from './reviewPayload.js';
import { hashFacts } from './marketIntelStore.js';
import { intelWindow, intelUnavailable } from './marketIntelService.js';
import { getShanghaiTime, parseHolidays } from './tradingClock.js';

const changed = () => busyError('资料或配置已改变，请重新生成','ai_context_changed');
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key,object[key] ?? null]));
const round = (v, digits) => Number.isFinite(v) ? +v.toFixed(digits) : null;
const PROMPT_VERSIONS = Object.freeze({ market: 2, notice: 1, screener: 2 });
const SCHEMA_VERSION = 1;
const VALUATION_SOURCES = new Set(['eastmoney', 'tencent']);
const WEEKLY_TRENDS = new Set(TREND_STATES);
const RADAR_POOL_BY_CODE = new Map(RADAR_ETF_POOL.map(item => [item.code, item]));
const RADAR_VALID_STAGES = new Set(Object.keys(MID_LONG_STAGE_META).filter(stage => stage !== 'insufficient_history'));
const RADAR_WINDOWS = new Set(['1y', '2y']);

function credentials(settings) {
  try {
    const config = resolveAiEndpointConfig({},settings.llm);
    return config.baseUrl && config.apiKey && config.effectiveModel ? config : null;
  } catch { return null; }
}

function newsEvidence(items) {
  const evidence = [];
  for (const item of items) {
    const date = getShanghaiTime(item.publishedAt).dateStr;
    const clean = sanitizeNewsContext({ status:'ok', items:[{ ...item,date }] }).items[0];
    if (!clean) continue;
    evidence.push({ id:'N'+(evidence.length+1), category:item.category, date,source:clean.source,
      title:clean.title,summary:clean.summary ?? '',publishedAt:item.publishedAt });
    if (evidence.length === 20) break;
  }
  return evidence;
}

/** 从固定 18 只公共 ETF 池中挑选最多 8 只代表性公开三周期证据，严守封闭枚举并跳过持仓争议降级项。 */
function radarEvidence(radar, readHistory) {
  if (!radar || radar.error || !Array.isArray(radar.all) || !radar.all.length) {
    return { items: [], revision: [] };
  }
  const seen = new Set();
  const eligible = [];
  for (const item of radar.all) {
    const poolMeta = RADAR_POOL_BY_CODE.get(item?.code);
    if (!poolMeta || seen.has(poolMeta.code)) continue;
    if (item.midLongStale || item.archiveLimited) continue;
    if (!RADAR_VALID_STAGES.has(item.midLongStage)) continue;
    if (!WEEKLY_TRENDS.has(item.dailyTrend) || !WEEKLY_TRENDS.has(item.weeklyTrend) || !WEEKLY_TRENDS.has(item.monthlyTrend)) continue;
    if (!RADAR_WINDOWS.has(item.percentileWindow)) continue;
    const obsDate = isBarDate(item.quoteDate) ? item.quoteDate : '';
    const endDate = isBarDate(item.historyEndDate) ? item.historyEndDate : '';
    if (!obsDate || !endDate || obsDate !== endDate) continue;
    const price = round(item.price, 3);
    const bias20Pct = round(item.bias20Pct, 2);
    const pricePercentile = round(item.pricePercentile, 1);
    if (!(price > 0) || bias20Pct == null || pricePercentile == null) continue;
    if (typeof readHistory === 'function' && item.tencentCode) {
      let saved = null;
      try { saved = readHistory(item.tencentCode); } catch { saved = null; }
      if (!saved?.valid) continue;
      if (saved.archiveLimited === true && (saved.raw?.length ?? 0) < 500) continue;
    }
    seen.add(poolMeta.code);
    const historyLastDate = isBarDate(item.marketHistoryLastDate) ? item.marketHistoryLastDate : null;
    const finalized = Boolean(historyLastDate && obsDate === historyLastDate);
    eligible.push({
      raw: item,
      poolMeta,
      obsDate,
      historyLastDate,
      finalized,
      price,
      pctChange: round(item.pctChange, 2),
      bias20Pct,
      pricePercentile,
      midLongRank: MID_LONG_STAGE_META[item.midLongStage].rank
    });
  }
  if (!eligible.length) return { items: [], revision: [] };
  eligible.sort((a, b) => compareMidLongRadarItems(
    { code: a.poolMeta.code, midLongRank: a.midLongRank, pricePercentile: a.pricePercentile, bias20Pct: a.bias20Pct },
    { code: b.poolMeta.code, midLongRank: b.midLongRank, pricePercentile: b.pricePercentile, bias20Pct: b.bias20Pct }
  ));
  const picked = [];
  const pickedCodes = new Set();
  const take = entry => {
    if (!entry || picked.length >= 8 || pickedCodes.has(entry.poolMeta.code)) return false;
    pickedCodes.add(entry.poolMeta.code);
    picked.push(entry);
    return true;
  };
  // 确定性配额：确有候选时预留至多 1 个高位过热代表与 1 个走弱赛道代表，再填至多 6 个共振/回踩优先项并补满 8 席。
  take(eligible.find(e => e.raw.midLongStage === 'overextended'));
  take(eligible.find(e => e.raw.midLongStage === 'downtrend'));
  let resonantTaken = 0;
  for (const e of eligible) {
    if (resonantTaken >= 6) break;
    if (['resonance_reasonable', 'pullback_watch'].includes(e.raw.midLongStage) && take(e)) resonantTaken++;
  }
  for (const e of eligible) {
    if (picked.length >= 8) break;
    take(e);
  }
  picked.sort((a, b) => compareMidLongRadarItems(
    { code: a.poolMeta.code, midLongRank: a.midLongRank, pricePercentile: a.pricePercentile, bias20Pct: a.bias20Pct },
    { code: b.poolMeta.code, midLongRank: b.midLongRank, pricePercentile: b.pricePercentile, bias20Pct: b.bias20Pct }
  ));
  const items = picked.map((entry, idx) => ({
    id: 'R' + (idx + 1),
    date: entry.obsDate,
    historyLastDate: entry.historyLastDate,
    finalized: entry.finalized,
    code: entry.poolMeta.code,
    name: cleanNewsText(entry.poolMeta.label, 48),
    sector: cleanNewsText(entry.poolMeta.sector, 32),
    price: entry.price,
    pctChange: entry.pctChange,
    dailyTrend: entry.raw.dailyTrend,
    weeklyTrend: entry.raw.weeklyTrend,
    monthlyTrend: entry.raw.monthlyTrend,
    bias20Pct: entry.bias20Pct,
    pricePercentile: entry.pricePercentile,
    percentileWindow: entry.raw.percentileWindow,
    midLongStage: entry.raw.midLongStage,
    midLongLabel: MID_LONG_STAGE_META[entry.raw.midLongStage].label
  }));
  const revision = picked.map(entry => [
    entry.poolMeta.code,
    entry.obsDate,
    entry.finalized,
    entry.price,
    entry.pctChange,
    entry.bias20Pct,
    entry.pricePercentile,
    entry.raw.dailyTrend,
    entry.raw.weeklyTrend,
    entry.raw.monthlyTrend,
    entry.raw.percentileWindow,
    entry.raw.midLongStage,
    entry.raw.marketHistoryVersion ?? null,
    entry.raw.marketHistoryRevision ?? null,
    entry.historyLastDate
  ]);
  return { items, revision };
}

/** 摘要只接受公开事实，不接收自选、持仓、历史复盘或自由文本参数。 */
function marketMaterial(view, radar = null, readHistory = null) {
  const { sectorTrends, news, intradayPulse } = view;
  const pulses = [...view.pulseSeries.slice(-view.window),intradayPulse].filter(p => p?.sourceVerified);
  const market = pulses.map((p,i) => ({
    id:'M'+(i+1),date:p.tradeDate,finalized:p.finalized,
    ...pick(p,['shClose','shPctChange','totalAmountYi','marketScore','hmmState']),
    ...(p.coverageScope === 'sh_sz' && !p.breadthEstimated ? pick(p,['upCount','downCount','flatCount','upRatio']) : {})
  }));
  const sectors = [...sectorTrends.strong,...sectorTrends.weak].map((s,i) => ({
    id:'S'+(i+1), date:sectorTrends.tradeDate,
    ...pick(s,['source','boardType','code','evidenceTier','returnPct','excessPctPoints','streak','mainNetInflow5']),
    name:cleanNewsText(s.name,48)
  }));
  const radarEv = radarEvidence(radar, readHistory);
  const newsItems = newsEvidence(news.items);
  const obsDates = [
    intradayPulse?.tradeDate,
    ...market.map(m => m.date),
    ...sectors.map(s => s.date),
    ...radarEv.items.map(r => r.date),
    ...newsItems.map(n => n.date)
  ].filter(isBarDate).sort();
  const asOf = obsDates.at(-1) ?? view.asOf;
  return { asOf, window:view.window,
    evidence:[...market,...sectors,...radarEv.items,...newsItems],
    revision:hashFacts([pulses.map(p => [p.historyRevision,p.scoreConfigVersion]),
      news.items.slice(0,20).map(n => n.contentHash),sectorTrends.expectedCount,sectorTrends.validCount,radarEv.revision]) };
}

/** 服务端核验每个请求代码；只向模型投影已双源确认的公开量价、周线与单源估值参考信息（不含 secid 与布林 2.0）。 */
function screenerMaterial(screener, input) {
  if (typeof input.resultId !== 'string' || !input.resultId) throw new AppError('缺少有效的选股结果编号');
  const result = screener.verifiedResult(input.resultId);
  const rows = result.verifiedItems;
  let selected = rows.slice(0,10);
  if (input.codes !== undefined) {
    if (!Array.isArray(input.codes) || !input.codes.length || input.codes.length > 10) throw new AppError('点评需选择 1 至 10 只股票');
    const ids = new Set(input.codes.map(code => normalizeTradableSymbol(code,'stock').secid));
    selected = rows.filter(row => ids.has(row.secid));
    if (ids.size !== input.codes.length || selected.length !== ids.size)
      throw new AppError('仅可点评本次已双源核验的股票',{ status:409,code:'screener_not_verified' });
  }
  return { asOf:result.requiredDate,window:1,revision:hashFacts([result.screenerContextVersion,result.actualSource]),
    evidence:selected.map((row,i) => {
      const industry = cleanNewsText(row.industry, 32) || null;
      const inHotIndustry = typeof row.inHotIndustry === 'boolean' || row.inHotIndustry === null
        ? row.inHotIndustry
        : (row.hotIndustryCodes?.length > 0 ? true : result.hotSectorDegraded ? null : false);
      const amountYi = Number.isFinite(row.amount) && row.amount > 0 ? +(row.amount / 1e8).toFixed(2) : null;
      const r2 = Number.isFinite(row.r2) && row.r2 >= 0 && row.r2 <= 1 ? +row.r2.toFixed(2) : null;
      const intraday = typeof row.intraday === 'boolean' ? row.intraday : null;
      const peDynamic = round(row.peDynamic, 2);
      const pb = round(row.pb, 2);
      const valuationSource = VALUATION_SOURCES.has(row.valuationSource) ? row.valuationSource : null;
      const weeklyTrend = WEEKLY_TRENDS.has(row.weeklyTrend) ? row.weeklyTrend : null;
      const weeklyBarsCount = Number.isInteger(row.weeklyBarsCount) && row.weeklyBarsCount >= 0 ? row.weeklyBarsCount : null;
      return {
        id:'Q'+(i+1),date:row.quoteDate,name:cleanNewsText(row.name,48),
        ...pick(row,['code','price','pctChange','stageTag','bias20Pct','rs20Pct','volRatio20','uptrendScore']),
        industry,inHotIndustry,amountYi,r2,intraday,peDynamic,pb,valuationSource,weeklyTrend,weeklyBarsCount
      };
    }) };
}

function validate(purpose, input) {
  const keys = { market:['window','force'],notice:['code','force'],screener:['resultId','codes'] }[purpose];
  if (!keys || Object.keys(input).some(k => !keys.includes(k)) ||
      (input.force !== undefined && typeof input.force !== 'boolean')) throw new AppError('研判参数无效');
}

/** 每位调用方独立取消；最后一个订阅者离开后终止上游。 */
async function subscribe(job,signal) {
  job.users++;
  const leave = () => { if (!--job.users) job.controller.abort(); };
  signal?.addEventListener('abort',leave,{ once:true });
  try {
    const response = await job.promise;
    signal?.throwIfAborted();
    return response;
  } finally {
    signal?.removeEventListener('abort',leave);
  }
}

/** 所有用途共用同一份版本化缓存，不允许异步返回覆盖新资料。 */
export class AiInsights {
  #pending = new Map();
  #generation = new Map();
  #sequence = 0;
  #last = new Map();
  #financial = new Map();
  #epoch = 0;
  #getRadar = null;
  #readHistory = null;
  constructor(intel,screener,fetchImpl,{ getRadar = null, readHistory = null } = {}) {
    this.intel = intel;
    this.screener = screener;
    this.fetchImpl = fetchImpl;
    this.#getRadar = typeof getRadar === 'function' ? getRadar : null;
    this.#readHistory = typeof readHistory === 'function' ? readHistory : null;
  }

  #safeRadar(nowMs, holidays) {
    if (!this.#getRadar) return null;
    try {
      return this.#getRadar(nowMs, holidays);
    } catch (error) {
      console.warn('[ai-insight] radar skipped:', error?.message || 'unavailable');
      return null;
    }
  }

  status() {
    const configured = !!credentials(this.intel.settings());
    return { configured,ready:configured,running:this.#pending.size,
      reason:configured ? null : 'ai_not_configured' };
  }

  invalidate() {
    this.#epoch++;
    for (const job of this.#pending.values()) job.controller.abort(changed());
    this.#last.clear();
    this.#financial.clear();
    this.#generation.clear();
  }

  #context(purpose,input,view) {
    const intel = this.intel;
    const settings = intel.settings();
    const config = credentials(settings);
    const ht = activeHithinkConfig(settings);
    const domain = intel.domain();
    const configVersion = hashFacts([config,ht,settings.llm.timeoutSeconds,settings.holidays]);
    let scope, facts;
    if (purpose === 'market') {
      const window = intelWindow(input.window);
      scope = String(window);
      const nowMs = intel.now();
      const holidays = parseHolidays(settings.holidays);
      const radar = this.#safeRadar(nowMs, holidays);
      facts = marketMaterial(view ?? intel.read(window), radar, this.#readHistory);
    } else if (purpose === 'notice') {
      scope = toThscode(normalizeTradableSymbol(input.code,'stock'));
      const { items } = intel.news('notice',scope);
      facts = { asOf:getShanghaiTime(intel.now()).dateStr,code:scope,window:30,evidence:newsEvidence(items),
        revision:hashFacts(items.map(item => [item.id,item.contentHash])) };
    } else {
      scope = input.resultId;
      facts = screenerMaterial(this.screener,input);
    }
    // 保持 { prompt, schema } 属性顺序，确保 market 与 notice 存量缓存指纹逐字节等价。
    const version = { prompt: PROMPT_VERSIONS[purpose] ?? 1, schema: SCHEMA_VERSION };
    const fingerprint = hashFacts([version,purpose,domain,configVersion,facts]);
    return { scope,config,ht,facts,fingerprint,domain,timeoutSeconds:settings.llm.timeoutSeconds };
  }

  /** 单次采样同时产出最新命中缓存与公开资料版本，避免同次 GET 跨越分钟边界产生不一致。 */
  marketSnapshot(view) {
    const ctx = this.#context('market',{window:view.window},view);
    const hit = ctx.config && ctx.facts.evidence.length ? this.intel.store.insight(ctx.fingerprint) : null;
    return {
      briefRevision: ctx.facts.revision,
      latestBrief: hit ? { ...hit, cached: true, briefRevision: ctx.facts.revision } : null
    };
  }

  latest(view) {
    return this.marketSnapshot(view).latestBrief;
  }

  marketRevision(view) {
    return this.marketSnapshot(view).briefRevision;
  }

  async run(purpose,input,signal) {
    signal?.throwIfAborted();
    validate(purpose,input);
    const ctx = this.#context(purpose,input);
    const { facts,domain,scope,config,fingerprint } = ctx;
    if (!facts.evidence.length) return { status:'no_material',purpose,asOf:facts.asOf,
      reason:{market:'no_public_facts',notice:'no_notices',screener:'no_verified_stocks'}[purpose] };
    if (!config) throw busyError('请先配置 AI 地址、模型和密钥','ai_not_configured');
    const slot = purpose+'/'+scope;
    const epoch = this.#epoch;
    const taskKey = hashFacts([epoch,slot,fingerprint]);
    const same = this.#pending.get(taskKey);
    if (same && !same.controller.signal.aborted) return subscribe(same,signal);
    if (!input.force && purpose !== 'notice') {
      const hit = this.intel.store.insight(fingerprint);
      if (hit) return { ...hit,cached:true,...(purpose === 'screener' ? { resultId:scope } : {}) };
    }
    if (this.#pending.size >= 3) throw busyError('研判任务繁忙','ai_busy');
    const now = this.intel.now();
    for (const [key,at] of this.#last) if (now - at >= 30000) this.#last.delete(key);
    for (const [key,entry] of this.#financial) if (entry.until <= now) this.#financial.delete(key);
    if (input.force && now - this.#last.get(slot) < 30000)
      throw new AppError('请在 30 秒后重新生成',{status:429,code:'ai_cooldown'});
    this.#last.set(slot,now);
    const generation = ++this.#sequence;
    this.#generation.set(slot,generation);
    const controller = new AbortController();
    const job = { users:0,controller };
    const verify = () => {
      controller.signal.throwIfAborted();
      if (epoch !== this.#epoch || this.#generation.get(slot) !== generation ||
          this.#context(purpose,input).fingerprint !== fingerprint) throw changed();
    };
    job.promise = (async () => {
      let financial = null;
      if (purpose === 'notice') {
        const known = this.#financial.get(fingerprint);
        financial = !input.force && known?.until > now ? known.value :
          await financialEvidence(this.intel.client,ctx.ht,scope,now,controller.signal);
        verify();
        if (financial !== known?.value) this.#financial.set(fingerprint,{value:financial,until:now+300000});
      }
      const cacheKey = financial ? hashFacts([fingerprint,financial]) : fingerprint;
      verify();
      if (financial && !input.force) {
        const hit = this.intel.store.insight(cacheKey);
        if (hit) return { ...hit,cached:true };
      }
      const { revision,...payload } = facts;
      if (financial?.status === 'ok') payload.evidence = [...payload.evidence,
        { id:'F1',code:scope,date:facts.asOf,report:financial.report,values:financial.values }];
      const observations = await generateInsight({ purpose, facts:payload, config, signal:controller.signal,
        timeoutSeconds:ctx.timeoutSeconds,fetchImpl:this.fetchImpl });
      verify();
      const response = { status:'ok',purpose,domain,asOf:facts.asOf,window:facts.window,
        generatedAt:this.intel.now(),cached:false,observations,
        ...(purpose === 'market' ? { briefRevision:facts.revision } : {}),
        ...(financial ? { code:scope,financialStatus:financial.status,noticeCount:facts.evidence.length } : {}) };
      try { this.intel.store.saveInsight(cacheKey,response); }
      catch { throw intelUnavailable(); }
      verify();
      return purpose === 'screener' ? { ...response,resultId:scope } : response;
    })().finally(() => {
      if (this.#pending.get(taskKey) === job) this.#pending.delete(taskKey);
      if (this.#generation.get(slot) === generation) this.#generation.delete(slot);
    });
    this.#pending.set(taskKey,job);
    return subscribe(job,signal);
  }
}
