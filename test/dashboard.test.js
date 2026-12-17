import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDashboardTodos, decisionReason, showReviewFirst } from '../public/views/shared.js';
import { getMarketSession, latestCompletedTradingDate } from '../src/tradingClock.js';
import { SandboxMarketCollector } from '../src/marketData.js';
import { scanSectorRotationRadar } from '../src/sectorRadar.js';
import { MARKET_VERIFICATION_REQUIRED, normalizeSymbol } from '../src/input.js';
import { FinancialStore } from '../src/store.js';

const day = '2026-12-17';
const at = time => Date.parse(`${day}T${time}:00+08:00`);
const watch = (id, positionStatus, extra = {}) => ({ id, secid: id, enabled: true, decisionRevision: 1, positionStatus, ...extra });
const signal = (id, action, levels = {}) => ({ action, quoteCurrent: true, price: 12, reasons: [],
  levels: { watchId: id, decisionRevision: 1, quoteObservedAt: at('09:31'), ...levels } });

test('驾驶舱按最终动作分派待办，回接、持仓异常及重复行不重复计数', () => {
  const exit = watch('exit', 'holding', { peakNeedsReview: true, legacyStrategyMigrated: 'rsrs' });
  const items = [watch('bad', 'flat'), watch('dip', 'sold_watch'), exit, exit,
    watch('risk', 'holding', { legacyStrategyMigrated: 'rsrs' }),
    watch('bound', 'sold_watch', { preferredStrategy: 'boll_top_bottom_v2' }),
    watch('wait', 'sold_watch'), watch('breakout', 'sold_watch'), watch('buy', 'flat')];
  const waiting = { reentryHint: { type: 'waiting' } };
  const latest = {
    exit: signal('exit', 'strong_sell'),
    dip: signal('dip', 'strong_buy', { reentryHint: { type: 'dip_reentry' } }),
    bound: { ...signal('bound', 'buy', waiting), reasons: ['【绑定策略买点(boll_top_bottom_v2)】低位回升'] },
    wait: signal('wait', 'buy', waiting), buy: signal('buy', 'buy'),
    breakout: signal('breakout', 'buy', { reentryHint: { type: 'breakout_reentry' } })
  };
  const result = buildDashboardTodos(items, latest, { scanner: { targetDataErrors: { bad: '缺日线' } } });
  assert.deepEqual(result.counts, { P1: 1, P2: 1, P3: 5, P4: 1 });
  assert.equal(result.total, Object.values(result.counts).reduce((a, b) => a + b));
  assert.deepEqual(result.todos.map(row => row.label), ['持仓卖点', '持仓待处理', '折价接回', '绑定策略买点',
    '待接回买点', '右侧突破接回', '观察买点', '行情待处理']);
  assert.equal(result.todos[0].secondaryNotices.length, 2);
  assert.equal(decisionReason(latest.bound), '绑定策略买点 · 低位回升');
});

test('过期信号、冷却、离线和停用不误报买点或已核验状态', () => {
  const item = watch('x', 'sold_watch', { preferredStrategy: 'atr_vol_trend' });
  const result = (x, options) => buildDashboardTodos([item], { x }, options);
  const buy = signal('x', 'buy');
  const hold = signal('x', 'hold', { reentryHint: { type: 'dip_reentry' } });
  const pending = '尚未完成扫描或暂无启用标的';
  for (const data of [buildDashboardTodos([], {}), buildDashboardTodos([{ ...item, enabled: false }], { x: buy }),
    result(null), result({ ...buy, quoteCurrent: false }), result(signal('x', 'buy', { decisionRevision: 0 }))]) {
    assert.equal(data.total, 0);
    assert.equal(data.status, pending);
  }
  assert.equal(result(hold).status, '已核验，暂无待办');
  assert.equal(result(hold).total, 0);
  assert.equal(result(buy, { offline: true }).status, '本机服务离线');
  assert.equal(result(buy, { offline: true }).rows[0].quote, null);
  assert.equal(result(buy, { marketPause: '大盘无效' }).status, '部分行情暂停或异常');
  assert.equal(decisionReason({ reasons: ['HMM 状态', 'RSRS 回落', '协整异常', '放量突破。卡尔曼'] }), '放量突破');
});

test('大盘暂停只保留独立吊灯退出，标的本身暂停仍阻断退出', () => {
  const item = watch('h', 'holding');
  const exit = signal('h', 'sell', { decisionBasis: 'chandelier_exit' });
  const evaluate = (h, scanner) => buildDashboardTodos([item], { h }, { marketPause: '大盘暂停', scanner }).todos[0];
  assert.equal(evaluate(exit).priority, 'P1');
  assert.equal(evaluate(signal('h', 'sell')).priority, 'P2');
  assert.equal(evaluate(exit, { targetDataErrors: { h: '行情过期' } }).priority, 'P2');
});

test('盘后卡片 15:00 前移，不提前放行 15:05 定稿，非交易日只认当日成功归档', () => {
  assert.equal(showReviewFirst(getMarketSession(at('14:59'))), false);
  assert.equal(showReviewFirst(getMarketSession(at('15:00'))), true);
  assert.equal(latestCompletedTradingDate(at('15:04')), '2026-12-16');
  assert.equal(latestCompletedTradingDate(at('15:05')), day);
  const closed = getMarketSession(at('16:00'), [day]);
  assert.equal(showReviewFirst(closed), false);
  const report = reviewDate => ({ latest: { reviewDate, meta: { status: 'done' } } });
  assert.equal(showReviewFirst(closed, report('2026-12-16')), false);
  assert.equal(showReviewFirst(closed, report(day)), true);
});

test('雷达根据可核验报价与扫描完成时间识别竞价，网络、验证、停牌和混合异常不误报', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  let time = '09:17';
  const collector = new SandboxMarketCollector(null, store, { marketMode: 'direct', now: () => at(time) });
  collector.collectBatchQuotes = async () => new Map();
  collector.prefetchDailyHistory = async () => 0;
  const etf = normalizeSymbol('510300', 'etf');
  const view = () => collector.collectDailyView(etf, 160);
  const scan = () => scanSectorRotationRadar(collector);
  const quote = () => ({ price: 1, quoteDate: day, quoteObservedAt: at(time), volume: 0 });
  collector.fetchQuoteWithFallback = async () => quote();
  for (time of ['09:15', '09:17', '14:57', '14:59']) {
    assert.equal((await view()).skipReason, 'call_auction');
    await assert.rejects(scan(), /集合竞价未撮合/);
  }
  for (time of ['09:25', '10:00', '15:00']) {
    assert.equal((await view()).skipReason, 'zero_volume');
    await assert.rejects(scan(), /未取得可核验/);
  }
  time = '09:17';
  collector.fetchQuoteWithFallback = async () => ({ ...quote(), quoteUnverified: true });
  assert.equal((await view()).skipReason, 'quote_unverified');
  await assert.rejects(scan(), /未取得可核验/);
  collector.fetchQuoteWithFallback = async () => { throw new Error('network'); };
  assert.equal((await view()).skipReason, 'fetch_failed');
  await assert.rejects(scan(), /未取得可核验/);
  let index = 0;
  collector.collectDailyView = async () => ({ bars: [], skipReason: index++ === 0 ? 'zero_volume' : 'call_auction' });
  await assert.rejects(scan(), /未取得可核验/);
  collector.collectDailyView = async () => ({ bars: [], skipReason: 'call_auction' });
  time = '09:25';
  await assert.rejects(scan(), /未取得可核验/);
  time = '09:17';
  collector.collectBatchQuotes = async () => { throw Object.assign(new Error('请验证'), { code: MARKET_VERIFICATION_REQUIRED }); };
  await assert.rejects(scan(), /请验证/);
});

test('雷达区分报价与日线冲突、连续样本不足以及读取时跨过报价有效期', async t => {
  const store = new FinancialStore(':memory:');
  t.after(() => store.close());
  let clock = at('10:00');
  const sandbox = { withResident: (_, run) => run({ context: { request: {
    get: async () => { throw new Error('备用报价不可用'); }
  } } }) };
  const collector = new SandboxMarketCollector(sandbox, store, { now: () => clock });
  const symbol = normalizeSymbol('510300', 'etf');
  const quote = { quoteObservedAt: clock, quoteDate: day, volume: 100, price: 10, open: 10, high: 10, low: 10, prevClose: 10 };
  collector.fetchQuoteWithFallback = async () => quote;
  collector.fetchEastmoneyQuote = async () => null;
  const prior = { date: '2026-12-16', open: 10, high: 10, low: 10, close: 10 };
  let lag = false;
  collector.history.read = async (_context, _symbol, _limit, { useSnapshot }) => {
    if (lag) clock = at('10:06');
    return useSnapshot({ adjusted: [prior], raw: [prior], priceRevision: 1 });
  };
  const view = () => collector.collectDailyView(symbol, 160);
  assert.equal((await view()).skipReason, 'insufficient_bars');
  quote.prevClose = 9;
  assert.equal((await view()).skipReason, 'unaligned');
  quote.prevClose = 10;
  lag = true;
  assert.equal((await view()).skipReason, 'quote_unverified');
});
