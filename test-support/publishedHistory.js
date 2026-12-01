import { normalizeSymbol } from '../src/input.js';
import { decisionSettingsKey } from '../src/signalActions.js';
import { latestCompletedTradingDate } from '../src/tradingClock.js';

/** 为依赖已发布日线版本的测试建立真实 SQLite 记录。 */
export function publishTestHistory(store, code, date, priceRevision = 0) {
  const symbol = normalizeSymbol(code);
  const bars = [{ date, open: 10, high: 10, low: 10, close: 10, volume: 100 }];
  store.publishMarketHistory(symbol, { kind: symbol.kind, raw: bars, adjusted: bars, priceRevision,
    revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] });
  return priceRevision;
}

/** 扫描和推送测试共享与生产快照相同的时间、历史及设置凭证。 */
export function testHistoryLevels(store, code, now) {
  const date = latestCompletedTradingDate(now);
  return { marketHistoryRevision: publishTestHistory(store, code, date), marketHistoryLastDate: date };
}

export function testSignalLevels(store, item, now, date) {
  return { watchId: item.id, decisionRevision: item.decisionRevision, quoteDate: date, quoteObservedAt: now,
    decisionSettingsKey: decisionSettingsKey(store.settings()), ...testHistoryLevels(store, item.tencentCode, now) };
}
