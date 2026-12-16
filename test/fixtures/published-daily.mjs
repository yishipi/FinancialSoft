import { normalizeSymbol } from '../../src/input.js';
import { historyCalendarKey } from '../../src/market/history.js';
import { decisionSettingsKey } from '../../src/signalActions.js';
import { latestCompletedTradingDate, parseHolidays } from '../../src/tradingClock.js';

/** 构造已由两家独立来源确认的日线快照，供消费层测试使用。 */
export function finalizedTestHistory(snapshot, holidays = []) {
  return {
    ...snapshot,
    finalizedDate: snapshot.raw.at(-1)?.date,
    finalizedVendors: ['tencent', 'sina'],
    proofCalendar: historyCalendarKey(holidays)
  };
}

export function publishTestHistory(store, code, date, priceRevision = 0) {
  const symbol = normalizeSymbol(code);
  const bars = [{ date, open: 10, high: 10, low: 10, close: 10, volume: 100 }];
  store.publishMarketHistory(symbol, finalizedTestHistory({ kind: symbol.kind, raw: bars, adjusted: bars, priceRevision,
    revisionDates: [], calendarRevisionDates: [], highRevisionDates: [] }, parseHolidays(store.settings().holidays)));
  return priceRevision;
}

export function testHistoryLevels(store, code, now) {
  const date = latestCompletedTradingDate(now, parseHolidays(store.settings().holidays));
  return { marketHistoryRevision: publishTestHistory(store, code, date), marketHistoryLastDate: date };
}

export function testSignalLevels(store, item, now, date) {
  return { watchId: item.id, decisionRevision: item.decisionRevision, quoteDate: date, quoteObservedAt: now,
    decisionSettingsKey: decisionSettingsKey(store.settings()), ...testHistoryLevels(store, item.tencentCode, now) };
}

// Synthetic one-feed fixtures for tests outside source selection. Supply a separate raw witness
// for the same controlled input. Tests for disagreements and fallback specify each feed directly.
export function withFixtureWitness(sources) {
  const rawByRequest = new Map();
  const requestKey = (symbol, { through = '', limit }) => JSON.stringify([symbol.tencentCode, through, limit]);
  return [...sources.map((primary, index) => ({
    ...primary,
    async bars(context, symbol, options) {
      if (options.mode !== 'raw') return primary.bars(context, symbol, options);
      const key = requestKey(symbol, options);
      if (!index) rawByRequest.delete(key);
      const bars = await primary.bars(context, symbol, options);
      if (bars.length && !rawByRequest.has(key)) rawByRequest.set(key, bars);
      return bars;
    }
  })), {
    id: 'fixture-raw-witness',
    async bars(_context, symbol, options) {
      return options.mode === 'raw' ? rawByRequest.get(requestKey(symbol, options)) ?? [] : [];
    }
  }];
}
