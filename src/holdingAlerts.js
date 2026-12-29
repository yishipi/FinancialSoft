import { createHash } from 'node:crypto';
import { isBarDate, isTradableSymbol } from './input.js';
import { enabledNotificationChannels } from './notificationChannels.js';
import { holdingSaleAvailability } from './positionRisk.js';
import { isChandelierExitSignal } from './signalActions.js';
import { getShanghaiTime, isMarketQuoteCurrent, parseHolidays } from './tradingClock.js';

/** 中长周期持仓高危公告关键词（剔除宽泛单字与裸 ST，避免证券名或英文片段误命中）。 */
export const HOLDING_NOTICE_RISK_KEYWORDS = [
  '减持', '立案', '处罚', '退市', '终止上市', '风险警示',
  '问询函', '监管函', '业绩预亏', '业绩预减', '亏损', '质押违约', '诉讼', '被调查'
];

const NOTICE_FRESH_WINDOW_DAYS = 3;
const NOTICE_FETCH_CONCURRENCY = 3;

/** 移动 YYYY-MM-DD 自然日（纯日期算术，不依赖宿主本地时区）。 */
export function shiftCalendarDate(dateStr, deltaDays) {
  if (!isBarDate(dateStr)) return '';
  const ms = Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** 清理证券名前缀、标点与多余空白，避免标题前缀干扰关键词匹配或去重。 */
export function normalizeNoticeTitle(title, stockName = '') {
  let clean = String(title ?? '').trim().replace(/\u3000/g, ' ');
  const name = String(stockName ?? '').trim();
  if (name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(`^[*＊]?\\s*${escaped}(?=$|[:：\\-—·\\s]|关于)\\s*[:：\\-—·\\s]*`, 'i'), '');
  }
  clean = clean.replace(/^[*＊]?(?:ST|S\*ST)\s*[^\s:：\-—]{1,8}[:：\-—·\s]+/i, '');
  return clean
    .replace(/[《》【】\[\]（）()「」『』“”"'`·•,，.。!！?？;；:：、\-—_]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 仅接受落在 [today - 3, today] 闭区间内的有效公告发布日（含当日共 4 自然日，覆盖周五晚公告至周一早盘），挡住旧公告和未来日期。 */
export function isFreshNoticeDate(date, todayShanghai, windowDays = NOTICE_FRESH_WINDOW_DAYS) {
  if (!isBarDate(date) || !isBarDate(todayShanghai)) return false;
  if (date > todayShanghai) return false;
  const floor = shiftCalendarDate(todayShanghai, -Math.max(0, windowDays));
  return Boolean(floor) && date >= floor;
}

/** 匹配高危关键词（剥离证券名前缀后检查），返回命中词列表。 */
export function matchHoldingNoticeRisk(title, stockName = '') {
  const clean = normalizeNoticeTitle(title, stockName);
  if (!clean) return [];
  return HOLDING_NOTICE_RISK_KEYWORDS.filter(keyword => clean.includes(keyword.toLowerCase()));
}

/** 生成跨来源一致的稳定公告事件键：统一优先使用 标的+发布日+规范标题，避免 URL 去参碰撞及同花顺/东财切换重复推送。 */
export function holdingNoticeEventKey(secid, notice, stockName = '') {
  const normalizedTitle = normalizeNoticeTitle(notice?.title, stockName);
  let basis = '';
  if (normalizedTitle) {
    basis = `title|${notice?.date ?? ''}|${normalizedTitle}`;
  } else {
    const stableId = String(notice?.id ?? '').trim();
    const rawUrl = String(notice?.url ?? '').trim();
    basis = stableId
      ? `id|${stableId}`
      : rawUrl
        ? `url|${rawUrl.split('#')[0]}`
        : `date|${notice?.date ?? ''}`;
  }
  const digest = createHash('sha256').update(`${secid}|${basis}`).digest('hex').slice(0, 16);
  return `notice:${secid}:${digest}`;
}

function holdingPositionKey(item) {
  return `${item.id}:holding:${item.positionOpenedAt ?? ''}`;
}

function holdingRiskKey(item, ruleType, threshold) {
  return `holding_risk:${item.id}:${ruleType}:${threshold}`;
}

/** 构造中长周期 A 类（持仓价位风控）与 B 类（持仓高危公告）独立推送编排器。 */
export class HoldingAlertService {
  #inFlightRisk = new Map();
  #inFlightNotice = new Map();
  #noticeBackoff = new Map();

  constructor(store, notifier, { now = Date.now } = {}) {
    this.store = store;
    this.notifier = notifier;
    this.now = now;
  }

  /**
   * 评估并派发单个持仓的 A 类价位风控提醒：
   * 仅覆盖手设止损价、目标卖出价、以及已定稿确认的吊灯移动止盈退出；
   * 严格校验持仓有效、实时报价有效、非除权待核、非 T+1 锁仓；同侧持续仅提醒一次，回安全侧后重穿再提醒。
   */
  async evaluateAndDispatchPriceAlerts({ item, quote, signal, bundle, settings, holidays, now = this.now(), suppress = false }) {
    if (suppress || !item || !item.enabled || item.positionStatus !== 'holding' ||
        item.valuationBasisPending || item.pendingValuationRebaseDate) {
      return { delivered: [], failed: [] };
    }
    if (item.holdingShares === 0 || !isTradableSymbol(item)) return { delivered: [], failed: [] };
    if (!quote || !(quote.price > 0) || bundle?.quoteUnverified || bundle?.quoteTradePending || bundle?.positionQuotePending) {
      return { delivered: [], failed: [] };
    }
    if (!isMarketQuoteCurrent(quote, now, holidays)) return { delivered: [], failed: [] };
    if (bundle?.tradeConflictDate) return { delivered: [], failed: [] };
    if (!this.store.acceptsMarketHistoryRevision(item.tencentCode, bundle?.marketHistoryRevision, bundle?.marketHistoryLastDate, now, holidays)) {
      return { delivered: [], failed: [] };
    }

    const channels = enabledNotificationChannels(settings);
    if (!channels.length) return { delivered: [], failed: [] };
    const sale = holdingSaleAvailability(item, quote.quoteDate);
    const positionKey = holdingPositionKey(item);
    const rules = [];

    if (item.stopLossPrice > 0) {
      const breached = quote.price <= item.stopLossPrice;
      const threshold = Number(item.stopLossPrice).toFixed(4);
      rules.push({
        ruleType: 'stop_loss',
        thresholdValue: item.stopLossPrice,
        key: holdingRiskKey(item, 'stop_loss', threshold),
        breached,
        actionable: breached && !sale.blocked,
        title: `【持仓止损触发】${item.name} 现价 ${quote.price} ≤ 止损价 ${item.stopLossPrice}`,
        body: [
          `标的：${item.name} (${item.code})`,
          `现价：${quote.price} | 手设止损价：${item.stopLossPrice}`,
          item.costPrice > 0 ? `持仓成本：${item.costPrice}（浮盈 ${((quote.price / item.costPrice - 1) * 100).toFixed(2)}%）` : '',
          `触发日期：${quote.quoteDate}（价格回升至止损价上方前不重复推送）`
        ].filter(Boolean).join('\n')
      });
    }

    if (item.targetSellPrice > 0) {
      const breached = quote.price >= item.targetSellPrice;
      const threshold = Number(item.targetSellPrice).toFixed(4);
      rules.push({
        ruleType: 'target_sell',
        thresholdValue: item.targetSellPrice,
        key: holdingRiskKey(item, 'target_sell', threshold),
        breached,
        actionable: breached && !sale.blocked,
        title: `【目标卖价触发】${item.name} 现价 ${quote.price} ≥ 目标卖价 ${item.targetSellPrice}`,
        body: [
          `标的：${item.name} (${item.code})`,
          `现价：${quote.price} | 目标卖出价：${item.targetSellPrice}`,
          item.costPrice > 0 ? `持仓成本：${item.costPrice}（浮盈 ${((quote.price / item.costPrice - 1) * 100).toFixed(2)}%）` : '',
          `触发日期：${quote.quoteDate}（价格回落至目标卖价下方前不重复推送）`
        ].filter(Boolean).join('\n')
      });
    }

    if (!bundle?.chandelierDisputeDate && signal) {
      const chandelierKey = holdingRiskKey(item, 'chandelier', 'exit');
      if (isChandelierExitSignal(signal)) {
        const stopLine = signal.levels?.chandelierStop?.stopEffectivePrice ?? signal.levels?.suggestedStopLoss ?? null;
        if (Number.isFinite(stopLine) && stopLine > 0) {
          const finalizedDate = signal.levels?.chandelierStop?.stopLastFinalizedDate || quote.quoteDate;
          rules.push({
            ruleType: 'chandelier',
            key: chandelierKey,
            breached: true,
            actionable: !sale.blocked,
            title: `【移动止盈触发】${item.name} 定稿收盘跌破吊灯保护线 ${stopLine}`,
            body: [
              `标的：${item.name} (${item.code})`,
              `现价：${quote.price} | 吊灯保护线：${stopLine}`,
              signal.reasons?.[0] ? `依据：${signal.reasons[0]}` : '',
              `定稿日期：${finalizedDate}（定稿收盘回到保护线上方前不重复推送）`
            ].filter(Boolean).join('\n')
          });
        }
      } else if (item.preferredStrategy === 'atr_vol_trend' && signal.levels?.chandelierStop?.status === 'active') {
        rules.push({
          ruleType: 'chandelier',
          key: chandelierKey,
          breached: false,
          actionable: false
        });
      }
    }

    const delivered = [];
    const failed = [];
    for (const rule of rules) {
      if (!rule.breached) {
        await this.#enqueueRiskRule(rule.key, async () => {
          for (const channel of channels) {
            this.store.recordObservedAction(rule.key, 'hold', 50, channel, positionKey);
          }
          return { delivered: [], failed: [] };
        });
        continue;
      }
      if (!rule.actionable) continue;
      const res = await this.#dispatchPriceRule(rule, { item, quote, bundle, holidays, positionKey, channels, now });
      delivered.push(...res.delivered);
      failed.push(...res.failed);
    }
    return { delivered, failed };
  }

  #enqueueRiskRule(ruleKey, task) {
    const prevRun = this.#inFlightRisk.get(ruleKey) ?? Promise.resolve();
    const run = prevRun.catch(() => {}).then(task);
    const tracked = run.finally(() => {
      if (this.#inFlightRisk.get(ruleKey) === tracked) this.#inFlightRisk.delete(ruleKey);
    });
    this.#inFlightRisk.set(ruleKey, tracked);
    return tracked;
  }

  async #dispatchPriceRule(rule, { item, quote, bundle, holidays, positionKey, channels, now }) {
    return this.#enqueueRiskRule(rule.key, async () => {
      // 发送前重验持仓当前有效状态、除权标记、吊灯策略版本及日线/报价时效，防止等待队列期间状态变化后误发
      const latestItem = this.store.findWatchBySecid(item.secid);
      if (!latestItem || latestItem.id !== item.id || !latestItem.enabled || latestItem.positionStatus !== 'holding' ||
          latestItem.valuationBasisPending || latestItem.pendingValuationRebaseDate || latestItem.holdingShares === 0 ||
          !isTradableSymbol(latestItem) || holdingPositionKey(latestItem) !== positionKey ||
          holdingSaleAvailability(latestItem, quote.quoteDate).blocked) {
        return { delivered: [], failed: [] };
      }
      if (rule.ruleType === 'stop_loss' && latestItem.stopLossPrice !== rule.thresholdValue) {
        return { delivered: [], failed: [] };
      }
      if (rule.ruleType === 'target_sell' && latestItem.targetSellPrice !== rule.thresholdValue) {
        return { delivered: [], failed: [] };
      }
      if (rule.ruleType === 'chandelier' && (
        latestItem.preferredStrategy !== 'atr_vol_trend' ||
        (item.decisionRevision != null && latestItem.decisionRevision !== item.decisionRevision)
      )) {
        return { delivered: [], failed: [] };
      }
      const checkNow = Math.max(now, this.now());
      if (!isMarketQuoteCurrent(quote, checkNow, holidays) ||
          !this.store.acceptsMarketHistoryRevision(latestItem.tencentCode, bundle?.marketHistoryRevision, bundle?.marketHistoryLastDate, checkNow, holidays)) {
        return { delivered: [], failed: [] };
      }

      const eligible = [];
      for (const channel of channels) {
        const state = this.store.getAlertState(rule.key, channel, positionKey);
        if (now < (state?.retryAfter ?? 0)) continue;
        if (state?.lastAlertAction === 'breached' && !state?.seenHoldSinceAlert) continue;
        eligible.push({ channel, state });
      }
      if (!eligible.length) return { delivered: [], failed: [] };

      const targetChannels = eligible.map(e => e.channel);
      const sent = await this.notifier.sendHoldingAlert({
        kind: 'holding_risk',
        targetKey: rule.key,
        title: rule.title,
        body: rule.body,
        channels: targetChannels
      });
      const okSet = new Set(sent.channels ?? []);
      const attemptedAt = this.now();
      for (const { channel, state } of eligible) {
        if (okSet.has(channel)) {
          this.store.saveAlertState({
            targetKey: rule.key,
            channel,
            positionKey,
            lastAction: 'breached',
            lastScore: 0,
            lastAlertedAt: attemptedAt,
            lastAlertAction: 'breached',
            lastAlertSignalId: rule.key,
            failCount: 0,
            retryAfter: 0,
            seenHoldSinceAlert: 0
          });
        } else {
          const failCount = (state?.failCount ?? 0) + 1;
          const backoffMin = Math.min(60, 5 * (2 ** Math.min(failCount - 1, 4)));
          this.store.saveAlertState({
            targetKey: rule.key,
            channel,
            positionKey,
            lastAction: 'breached',
            lastScore: 0,
            lastAlertedAt: state?.lastAlertedAt ?? 0,
            lastAlertAction: state?.lastAlertAction ?? '',
            lastAlertSignalId: state?.lastAlertSignalId ?? '',
            failCount,
            retryAfter: attemptedAt + backoffMin * 60_000,
            seenHoldSinceAlert: state?.seenHoldSinceAlert ? 1 : 0
          });
        }
      }
      return { delivered: [...okSet], failed: sent.failed ?? [] };
    });
  }

  /**
   * 独立检查所有已启用真实持仓 A 股的近期高危公告（B 类）：
   * 与大盘评分、个股报价解耦，有限并发拉取，按发布日近 3 个自然日窗口过滤，
   * 并在 email_logs 全表按 (kind, eventKey, channel) 幂等去重、失败通道独立退避重试。
   */
  async checkHoldingAnnouncements(fetchAnnouncements, { settings = this.store.settings(), now = this.now(), suppress = false } = {}) {
    if (suppress || typeof fetchAnnouncements !== 'function') return { checked: 0, delivered: 0, errors: [] };
    const channels = enabledNotificationChannels(settings);
    if (!channels.length) return { checked: 0, delivered: 0, errors: [] };

    const holdings = this.store.listWatchlist().filter(item =>
      item.enabled && item.positionStatus === 'holding' &&
      (item.holdingShares == null || item.holdingShares > 0) &&
      item.kind === 'stock' && isTradableSymbol(item)
    );
    if (!holdings.length) return { checked: 0, delivered: 0, errors: [] };

    const today = getShanghaiTime(now).dateStr;
    const errors = [];
    let delivered = 0;
    let cursor = 0;

    const worker = async () => {
      while (cursor < holdings.length) {
        const item = holdings[cursor++];
        try {
          const notices = await fetchAnnouncements(item);
          if (!Array.isArray(notices) || !notices.length) continue;
          for (const notice of notices) {
            if (!isFreshNoticeDate(notice?.date, today)) continue;
            const keywords = matchHoldingNoticeRisk(notice.title, item.name);
            if (!keywords.length) continue;
            const eventKey = holdingNoticeEventKey(item.secid, notice, item.name);
            const sent = await this.#dispatchNoticeEvent({ item, notice, keywords, eventKey, channels, now });
            if (sent.delivered.length) delivered++;
          }
        } catch (error) {
          errors.push({ target: `${item.name}(${item.code})`, error: error?.message || String(error) });
        }
      }
    };

    const workers = Array.from({ length: Math.min(NOTICE_FETCH_CONCURRENCY, holdings.length) }, () => worker());
    await Promise.all(workers);
    return { checked: holdings.length, delivered, errors };
  }

  async #dispatchNoticeEvent({ item, notice, keywords, eventKey, channels, now }) {
    const prevRun = this.#inFlightNotice.get(eventKey) ?? Promise.resolve();
    const run = prevRun.catch(() => {}).then(async () => {
      // 派发前重验当前持仓启用状态、上海日期窗口与启用通道，防止抓取期间停用/清仓或跨日后误发
      const latestItem = this.store.findWatchBySecid(item.secid);
      if (!latestItem || latestItem.id !== item.id || !latestItem.enabled || latestItem.positionStatus !== 'holding' ||
          latestItem.holdingShares === 0 || latestItem.kind !== 'stock' || !isTradableSymbol(latestItem)) {
        return { delivered: [], failed: [] };
      }
      const checkNow = Math.max(now, this.now());
      if (!isFreshNoticeDate(notice?.date, getShanghaiTime(checkNow).dateStr)) {
        return { delivered: [], failed: [] };
      }
      const activeChannels = new Set(enabledNotificationChannels(this.store.settings()));
      const pendingChannels = [];
      for (const channel of channels) {
        if (!activeChannels.has(channel)) continue;
        if (this.store.hasDeliveredEmailLog({ kind: 'holding_notice', targetKey: eventKey, channel })) continue;
        const backoff = this.#noticeBackoff.get(`${eventKey}|${channel}`);
        if (backoff && checkNow < backoff.retryAfter) continue;
        pendingChannels.push(channel);
      }
      if (!pendingChannels.length) return { delivered: [], failed: [] };

      const title = `【持仓高危公告】${item.name}（${keywords.slice(0, 3).join('/')}）`;
      const body = [
        `标的：${item.name} (${item.code})`,
        `公告日期：${notice.date}`,
        `标题：${notice.title}`,
        `命中风险词：${keywords.join('、')}（仅作风险提示，请查阅原文核实）`
      ].join('\n');

      const sent = await this.notifier.sendHoldingAlert({
        kind: 'holding_notice',
        targetKey: eventKey,
        title,
        body,
        channels: pendingChannels
      });
      const okSet = new Set(sent.channels ?? []);
      const attemptedAt = this.now();
      for (const channel of pendingChannels) {
        const bKey = `${eventKey}|${channel}`;
        if (okSet.has(channel)) {
          this.#noticeBackoff.delete(bKey);
        } else {
          const prev = this.#noticeBackoff.get(bKey);
          const failCount = (prev?.failCount ?? 0) + 1;
          const backoffMin = Math.min(60, 5 * (2 ** Math.min(failCount - 1, 4)));
          this.#noticeBackoff.set(bKey, { failCount, retryAfter: attemptedAt + backoffMin * 60_000 });
        }
      }
      return { delivered: [...okSet], failed: sent.failed ?? [] };
    });
    const tracked = run.finally(() => {
      if (this.#inFlightNotice.get(eventKey) === tracked) this.#inFlightNotice.delete(eventKey);
    });
    this.#inFlightNotice.set(eventKey, tracked);
    return tracked;
  }
}
