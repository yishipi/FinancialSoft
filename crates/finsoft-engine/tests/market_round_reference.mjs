import { FinancialStore } from '../../../src/store.js';
import { normalizeSymbol } from '../../../src/input.js';
import { analyzeMarket } from '../../../src/analyzer.js';
import { decisionSettingsKey } from '../../../src/signalActions.js';
import { builtInExchangeHolidays } from '../../../src/tradingClock.js';
import { previewCron } from '../../../src/cron.js';
import { scanSectorRotationRadar } from '../../../src/sectorRadar.js';
import { evaluateSignalScorecard } from '../../../src/scorecard.js';

const store = new FinancialStore(process.argv[2]);
const date = '2026-11-27';
const now = Date.parse(`${date}T15:06:00+08:00`);
const quoteObservedAt = Date.parse(`${date}T15:00:00+08:00`);
try {
  store.db.exec('DELETE FROM watchlist');
  const watch = store.saveWatchItem({ ...normalizeSymbol('SH600000'), name: '浦发银行', positionStatus: 'holding',
    holdingShares: 100, costPrice: 10, positionOpenedAt: '2026-11-23T02:00:00.000Z' });
  const plan = store.savePlan({ label: '收盘测试', cronExpression: '10 15 * * 1-5' });
  const settings = store.settings();
  const key = decisionSettingsKey(settings);
  const closed = new Set(builtInExchangeHolidays());
  const dates = [];
  const day = new Date(`${date}T00:00:00Z`);
  while (dates.length < 80) {
    const key = day.toISOString().slice(0, 10);
    if (day.getUTCDay() && day.getUTCDay() !== 6 && !closed.has(key)) dates.unshift(key);
    day.setUTCDate(day.getUTCDate() - 1);
  }
  const bars = dates.map((date, i) => {
    const close = 3200 + 2 * i + Math.round(32 * Math.sin(i / 4));
    return { date, open: close - 2, high: close + 6 + i % 11, low: close - 4 - i % 5, close, volume: i === 79 ? 1500 : 1000 };
  });
  const bar = bars.at(-1);
  const prevClose = bars.at(-2).close;
  const sh = { ...bar, code: '000001', name: '上证指数', secid: '1.000001', price: bar.close, prevClose,
    amount: 620e9, pctChange: +((bar.close - prevClose) / prevClose * 100).toFixed(2), quoteDate: date, quoteObservedAt };
  const sz = { code: '399001', name: '深证成指', secid: '0.399001', price: 10100, prevClose: 10000,
    open: 10010, high: 10105, low: 10005, volume: 1200, amount: 680e9, pctChange: 1, quoteDate: date, quoteObservedAt };
  const breadth = { coverage: { sh: true, sz: true }, upCount: 155, downCount: 45, flatCount: 3, upRatio: 77.5 };
  const market = analyzeMarket({ indices: [sh, sz], breadth, totalAmount: sh.amount + sz.amount, shKline: bars,
    capturedAt: new Date(now).toISOString(), marketDate: date }, settings);
  const schedules = ['10 15 * * mon-fri', '5 */2 * * *', '0 8 1 jan,dec fri', '20 9 * * 0,7', '0 12 29 feb *', '7/11 9,15 * * *']
    .map(expression => previewCron(expression, 5, now));
  const baseBar = bars.at(-6);
  const evalPrice = +(baseBar.close * 1.003).toFixed(2);
  const comparisonStore = new FinancialStore(':memory:');
  let radar;
  let scorecard;
  try {
    const sameHistory = { raw: bars, adjusted: bars, priceRevision: 0, finalizedDate: date, finalizedVendors: ['tencent','sina'],
      revisionDates: [], highRevisionDates: [], calendarRevisionDates: [] };
    comparisonStore.publishMarketHistory(normalizeSymbol('SH510300'), sameHistory);
    comparisonStore.publishMarketHistory(normalizeSymbol('SH000001'), sameHistory);
    const quote = { ...sh, price: bar.close, quoteDate: date, quoteObservedAt };
    const ranked = await scanSectorRotationRadar({ now: () => now, collectDailyView: async symbol => symbol.tencentCode === 'sh510300'
      ? { bars, aligned: true, quote, marketHistoryRevision: 0, marketHistoryLastDate: date }
      : { bars: [], aligned: false } }, comparisonStore);
    radar = ranked.all[0];
    const stored = comparisonStore.recordSignal({ ...market, action: 'buy', price: evalPrice,
      capturedAt: new Date(`${baseBar.date}T07:05:00Z`).toISOString(), levels: { ...market.levels, quoteDate: baseBar.date } }, { forceHistory: true });
    await evaluateSignalScorecard(comparisonStore, { collectBenchmarkHistory: async () => sameHistory }, { nowMs: now });
    const row = comparisonStore.getSignalForEvaluation(stored.id);
    scorecard = { base: baseBar.date, price: evalPrice, returns: [row.evalRet1d, row.evalRet3d, row.evalRet5d], evidence: row.evaluationEvidence };
  } finally { comparisonStore.close(); }
  process.stdout.write(JSON.stringify({ watch, plan, now, date, key, costs: settings.tradingCosts, bars, sh, sz, market, schedules, radar, scorecard }));
} finally { store.close(); }
