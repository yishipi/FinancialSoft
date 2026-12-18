import { AppError, busyError, normalizeTradableSymbol } from './input.js';
import { activeHithinkConfig, toThscode } from './market/hithink.js';
import { financialEvidence } from './market/research.js';
import { generateInsight, resolveAiEndpointConfig } from './llm.js';
import { cleanNewsText, sanitizeNewsContext } from './reviewPayload.js';
import { hashFacts } from './marketIntelStore.js';
import { intelWindow, intelUnavailable } from './marketIntelService.js';
import { getShanghaiTime } from './tradingClock.js';

const changed = () => busyError('资料或配置已改变，请重新生成','ai_context_changed');
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key,object[key] ?? null]));
const versions = { prompt:1, schema:1 };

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

/** 摘要只接受公开事实，不接收自选、持仓、历史复盘或自由文本参数。 */
function marketMaterial(view) {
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
  return { asOf:intradayPulse?.tradeDate ?? view.asOf, window:view.window,
    evidence:[...market,...sectors,...newsEvidence(news.items)],
    revision:hashFacts([pulses.map(p => [p.historyRevision,p.scoreConfigVersion]),
      news.items.slice(0,20).map(n => n.contentHash),sectorTrends.expectedCount,sectorTrends.validCount]) };
}

/** 服务端核验每个请求代码；只向模型投影已双源确认的量价信息。 */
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
    evidence:selected.map((row,i) => ({ id:'Q'+(i+1),date:row.quoteDate,name:cleanNewsText(row.name,48),
      ...pick(row,['secid','code','price','pctChange','stageTag','bias20Pct','rs20Pct','volRatio20','uptrendScore']) })) };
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
  constructor(intel,screener,fetchImpl) {
    this.intel = intel;
    this.screener = screener;
    this.fetchImpl = fetchImpl;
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
      facts = marketMaterial(view ?? intel.read(window));
    } else if (purpose === 'notice') {
      scope = toThscode(normalizeTradableSymbol(input.code,'stock'));
      const { items } = intel.news('notice',scope);
      facts = { asOf:getShanghaiTime(intel.now()).dateStr,code:scope,window:30,evidence:newsEvidence(items),
        revision:hashFacts(items.map(item => [item.id,item.contentHash])) };
    } else {
      scope = input.resultId;
      facts = screenerMaterial(this.screener,input);
    }
    const fingerprint = hashFacts([versions,purpose,domain,configVersion,facts]);
    return { scope,config,ht,facts,fingerprint,domain,timeoutSeconds:settings.llm.timeoutSeconds };
  }

  latest(view) {
    const ctx = this.#context('market',{window:view.window},view);
    if (!ctx.config || !ctx.facts.evidence.length) return null;
    const hit = this.intel.store.insight(ctx.fingerprint);
    return hit ? { ...hit,cached:true } : null;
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
