/** 用保留的趋势策略制造指定信号，隔离验证撮合、整手和涨跌停。 */
export function prepareExecutionFixture(series, warmup, signalIndex) {
  return {
    series,
    warmup,
    benchmark: Array(series.length - warmup).fill(1),
    factors: series.map((bar, index) => ({
      subBars: series.slice(0, index + 1), subCloses: [], atr: 0.1, ma60: bar.close,
      hmm: { state: 'trend_up' }, kf: { velocityPct: index === signalIndex ? 0.4 : 0 },
      rsrs: { rightSkewScore: index === signalIndex ? 0.8 : 0 }, boll: null, rsi6: 50
    }))
  };
}
