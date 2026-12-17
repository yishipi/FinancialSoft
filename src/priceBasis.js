/** 按行情日期配对并保留单边缺行，供各引擎决定所需数据口径。 */
export function pairDailyBars(rawBars = [], qfqBars = []) {
  const pairs = new Map();
  for (const raw of Array.isArray(rawBars) ? rawBars : []) pairs.set(raw.date, { date: raw.date, raw });
  for (const qfq of Array.isArray(qfqBars) ? qfqBars : []) {
    const pair = pairs.get(qfq.date);
    if (pair) pair.qfq = qfq;
    else pairs.set(qfq.date, { date: qfq.date, qfq });
  }
  return pairs;
}

export function priceTick(kind) {
  return kind === 'etf' ? 0.001 : 0.01;
}

/** 定稿价格允许来源的小数舍入误差，整整一个报价单位的偏差视为冲突。 */
export function matchesFinalClose(price, close, tick) {
  return price > 0 && close > 0 && Math.abs(price - close) <= tick / 2 + 1e-8;
}

/** 定稿报价已提供的成交区间必须与当日 K 线一致。 */
export function matchesFinalQuote(quote, bar, tick) {
  return matchesFinalClose(quote.price, bar.close, tick) &&
    ['open', 'high', 'low'].every(key => !(quote[key] > 0) || matchesFinalClose(quote[key], bar[key], tick));
}

function pricePoints(raw, qfq) {
  return ['low', 'open', 'close', 'high']
    .map(key => [qfq[key], raw[key]])
    .filter(([x, y]) => x > 0 && y > 0 && Number.isFinite(x) && Number.isFinite(y));
}

function basisFactorRange(samples, tick) {
  const points = samples.toSorted((a, b) => a[0] - b[0]);
  let minFactor = 0.05;
  let maxFactor = 50;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const dx = points[j][0] - points[i][0];
      const dy = points[j][1] - points[i][1];
      if (dy > tick) minFactor = Math.max(minFactor, (dy - tick) / (dx + tick));
      if (dx > tick) maxFactor = Math.min(maxFactor, (dy + tick) / (dx - tick));
      else if (dy < -tick) {
        if (dx >= tick) return null;
        minFactor = Math.max(minFactor, (-dy - tick) / (tick - dx));
      }
      if (minFactor > maxFactor) return null;
    }
  }
  return [minFactor, maxFactor];
}

/** 单日四价至少要能由同一组复权参数映射。 */
export function hasConsistentAdjustedOhlc(raw, adjusted, tick) {
  const points = pricePoints(raw, adjusted);
  return points.length === 4 && basisFactorRange(points, tick) !== null;
}

/** 在最近已收盘的稳定区间约束映射，保留舍入后两种解释都成立的情况。 */
export function comparePriceBasis(rawPrev, qfqPrev, rawCur, qfqCur, { tick, history = [] }) {
  const previous = pricePoints(rawPrev, qfqPrev);
  const current = pricePoints(rawCur, qfqCur);
  let known = previous;
  for (const { raw, qfq } of history.slice(-4).reverse()) {
    if (!raw || !qfq) break;
    const combined = [...known, ...pricePoints(raw, qfq)];
    if (!basisFactorRange(combined, tick)) break;
    known = combined;
  }
  const combined = [...known, ...current];
  if (!basisFactorRange(combined, tick)) return 'changed';
  const offset = previous.length ? previous[0][1] - previous[0][0] : 0;
  const looksLikeCashReset = offset >= 2 * tick - 1e-8 &&
    previous.every(([x, y]) => Math.abs(y - x - offset) < 1e-8) &&
    current.length && current.every(([x, y]) => Math.abs(y - x) < 1e-8);
  const alreadyObserved = current.every(([x, y]) => known.some(([before, raw]) =>
    Math.abs(x - before) <= tick / 2 + 1e-8 && Math.abs(y - raw) <= tick / 2 + 1e-8));
  if (alreadyObserved) return 'same';
  if (looksLikeCashReset) return 'ambiguous';
  // 窄幅历史无法约束仿射斜率时，不能仅凭新价格能拟合就沿用旧口径。
  // 检查历史允许的斜率区间对新区间外推的影响，并保留已获支持的等差或等比口径。
  const [minFactor, maxFactor] = basisFactorRange(known, tick);
  const anchors = known.toSorted((a, b) => a[0] - b[0]);
  const [left, leftRaw] = anchors[0];
  const [right, rightRaw] = anchors.at(-1);
  const slope = (rightRaw - leftRaw) / (right - left);
  const witnessedAffine = right - left >= 2 * tick - 1e-8 && slope > 0 && combined.every(([x, y]) =>
    Math.abs(y - leftRaw - slope * (x - left)) <= tick * (1 + slope) / 2 + 1e-8);
  const extension = Math.max(0, ...current.map(([x]) => Math.max(left - x, x - right)));
  const shift = combined.map(([x, y]) => y - x);
  const constantOffset = Math.max(...shift) - Math.min(...shift) <= 2 * tick + 1e-8;
  const [minRatio, maxRatio] = combined.reduce(([low, high], [x, y]) =>
    [Math.max(low, (y - tick) / (x + tick)), Math.min(high, (y + tick) / Math.max(x - tick, Number.EPSILON))], [0, Infinity]);
  return extension * (maxFactor - minFactor) > 4 * tick && !constantOffset && minRatio > maxRatio && !witnessedAffine
    ? 'ambiguous' : 'same';
}
