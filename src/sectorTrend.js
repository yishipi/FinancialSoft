import { expectedTradingDates } from './tradingClock.js';

export const shiftDay = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);

// 始终按应开市日期取样，缺行时不能用更早的数据替代。
export function recentDates(end, count, holidays = []) {
  return expectedTradingDates(shiftDay(end, -count * 2 - 32), end, holidays).slice(-count);
}

function compound(changes) {
  if (!changes.length || !changes.every(n => Number.isFinite(n) && n > -100)) return null;
  return +((changes.reduce((v, n) => v * (1 + n / 100), 1) - 1) * 100).toFixed(8);
}

/** 只对连续、完整的两市成交额计算今日与前五日的比值。 */
export function volumeRatio(pulses, end, holidays) {
  const byDate = new Map(pulses.filter(p => p.finalized && p.sourceVerified).map(p => [p.tradeDate, p.totalAmountYi]));
  const amounts = recentDates(end, 6, holidays).map(date => byDate.get(date));
  if (amounts.length !== 6 || !amounts.every(n => Number.isFinite(n) && n > 0)) return null;
  return amounts.pop() * 5 / amounts.reduce((sum, n) => sum + n, 0);
}

/** 一个榜单只用同一来源、同一类型的连续收盘。正负连涨天数由最近五个交易日决定。 */
export function sectorTrend({ rows, pulses, run, end, window, holidays }) {
  if (![1, 3, 5].includes(window)) throw new RangeError('行业窗口无效');
  const dates = recentDates(end, 6, holidays).reverse();
  const base = new Map(pulses.filter(p => p.finalized && p.sourceVerified).map(p => [p.tradeDate, p.shPctChange]));
  const benchmarkPct = compound(dates.slice(0, window).map(day => base.get(day)));
  const groups = new Map();
  for (const row of rows) {
    if (row.source !== run?.source || row.boardType !== run.boardType ||
        !['dual_verified', 'vendor_close'].includes(row.evidenceTier)) continue;
    if (!groups.has(row.code)) groups.set(row.code, new Map());
    groups.get(row.code).set(row.tradeDate, row);
  }
  const items = [];
  let coverageDays = 0;
  for (const group of groups.values()) {
    const series = dates.map(date => group.get(date));
    const changes = [];
    for (const [i, row] of series.slice(0, 5).entries()) {
      if (!row) break;
      const prior = series[i + 1];
      // 同花顺涨幅依赖两日收盘，任一侧修订后都要以当前相邻两柱重新计算。
      const derived = row.revisionBasis === 'ths_1d';
      const adjacent = prior?.close > 0 && row.close > 0 && (!derived || prior.revisionBasis === 'ths_1d');
      const pct = (derived ? null : row.pctChange) ?? (adjacent ? (row.close / prior.close - 1) * 100 : null);
      if (!Number.isFinite(pct) || pct <= -100) break;
      changes.push(pct);
    }
    coverageDays = Math.max(coverageDays, changes.length);
    if (changes.length < window) continue;
    let streak = 0;
    for (const change of changes) {
      if (!change || change * changes[0] <= 0) break;
      streak += Math.sign(change);
    }
    const flow = series.slice(0, 5).map(r => r?.mainNetInflow);
    const returnPct = compound(changes.slice(0, window));
    const { source, boardType, code, name, evidenceTier, upRatio } = series[0];
    items.push({ source, boardType, code, name, evidenceTier, upRatio, returnPct, streak,
      coverageDays: changes.length, excessPctPoints: benchmarkPct == null ? null : returnPct - benchmarkPct,
      mainNetInflow5: flow.length === 5 && flow.every(Number.isFinite) ? flow.reduce((a, b) => a + b, 0) : null });
  }
  const rank = sign => items.filter(item => sign * item.returnPct > 0)
    .sort((a,b) => sign * (b.returnPct - a.returnPct) || a.code.localeCompare(b.code)).slice(0, 8);
  return { tradeDate: end, window, source: run?.source ?? null, boardType: 'industry', coverageDays,
    expectedCount: run?.expectedCount ?? null, validCount: run?.validCount ?? 0, comparableCount: items.length,
    missingReason: run?.missingReason || (items.length ? null : 'insufficient_history'),
    benchmarkPct, strong: rank(1), weak: rank(-1) };
}
