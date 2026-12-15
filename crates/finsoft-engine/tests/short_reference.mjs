import assert from 'node:assert/strict';
import { analyzeMarketShortTerm, analyzeTargetShortTerm } from '../../../src/shortTermEngine.js';
import { prepareDailyStrategyFactors } from '../../../src/strategyFactors.js';
import { builtInExchangeHolidays } from '../../../src/tradingClock.js';

const holiday = new Set(builtInExchangeHolidays());
const dates = [];
const cursor = new Date('2026-01-05T00:00:00.000Z');
while (dates.length < 175) {
  const date = cursor.toISOString().slice(0, 10);
  if (![0, 6].includes(cursor.getUTCDay()) && !holiday.has(date)) dates.push(date);
  cursor.setUTCDate(cursor.getUTCDate() + 1);
}
const benchmark = series(i => 3000 + i * 3 + Math.sin(i * 0.19) * 15);
const correlated = series(i => 10 + i * 0.008 + Math.sin(i * 0.55) * 0.27 + Math.sin(i * 1.3) * 0.10);
const advancing = series(i => 8 * 1.008 ** i * (1 + Math.sin(i*0.50) * 0.008));
const falling = series(i => 20 * 0.995 ** i * (1 + Math.cos(i*0.24) * 0.015));
const frozen = series(() => 10).map(bar => ({ ...bar, open: 10, high: 10, low: 10 }));
const cases = [
  { name: '配对残差及历史样本', bars: correlated, benchmark },
  { name: '基准落后一日不使用昨日价差', bars: correlated, benchmark: benchmark.slice(0, -1), lagged: true },
  { name: '上涨趋势与窄幅震荡模型', bars: advancing, benchmark },
  { name: '下跌趋势防守封顶', bars: falling, benchmark },
  { name: '恒值序列不存在有效斜率和形态', bars: frozen, benchmark },
  { name: '低开高走盘口分解', bars: correlated, benchmark, quote: { prevClose: 10, open: 9.8, price: 10.08, high: 10.2, low: 9.75 } },
  { name: '缩量高开冲高回落', bars: correlated, benchmark, quote: { prevClose: 10, open: 10.4, price: 10.22, high: 10.7, low: 10.18, volumeRatio: 1.1 } },
  { name: '未知量比不能产生缩量信号', bars: correlated, benchmark, quote: { prevClose: 10, open: 10.4, price: 10.22, high: 10.7, low: 10.18, volumeRatio: null } },
];
const samples = cases.map(sample => {
  const last = sample.bars.at(-1);
  const prior = sample.bars.at(-2);
  const quote = { quoteDate: last.date, price: last.close, prevClose: prior.close, open: last.open, high: last.high, low: last.low,
    volumeRatio: 1.2, ...sample.quote };
  quote.pctChange = (quote.price / quote.prevClose - 1) * 100;
  const factors = prepareDailyStrategyFactors(sample.bars);
  const expected = analyzeTargetShortTerm({ dailyKline: sample.bars, quote, strategyFactors: factors },
    { shKline: sample.benchmark });
  if (sample.lagged) assert.equal(expected.algorithms.pairs, null);
  if (sample.bars === frozen) {
    assert.equal(expected.algorithms.rsrs, null);
    assert.equal(expected.algorithms.dtw, null);
  }
  return { ...sample, quote, expected, market: analyzeMarketShortTerm({
    shKline: sample.bars, marketDate: quote.quoteDate, indices: [{ code: '000001', ...quote }]
  }) };
});
for (const name of ['hmm','rsrs','rBreaker','dualThrust','overnight','kalman','dtw','pairs']) {
  assert.ok(samples.some(sample => sample.expected.algorithms[name]), name);
}
assert.equal(samples[5].expected.algorithms.overnight.signal, 'weak_to_strong');
assert.equal(samples[6].expected.algorithms.overnight.signal, 'gap_fade_risk');
assert.notEqual(samples[7].expected.algorithms.overnight.signal, 'gap_fade_risk');
process.stdout.write(JSON.stringify(samples));

function series(prices) {
  return dates.map((date, i) => {
    const close = prices(i);
    const open = close * 0.996;
    const scale = 0.007 + (i % 7) * 0.001;
    return { date, open, high: close * (1 + scale), low: open * (1 - scale * 0.75), close,
      volume: 1_000_000 + (i % 9) * 100_000 };
  });
}
