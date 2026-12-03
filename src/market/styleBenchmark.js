import { marketHistoryVersion } from './history.js';

/**
 * 风格分基准大盘闸门注册表与映射规则（专供第 9 套策略 atr_vol_trend 使用，
 * 原有 8 套日 K 策略保持 sh000001 输入不变）。
 */

export const STYLE_BENCHMARKS = {
  sh000300: { code: '000300', market: 'SH', secid: '1.000300', tencentCode: 'sh000300', name: '沪深300', kind: 'index' },
  sz399006: { code: '399006', market: 'SZ', secid: '0.399006', tencentCode: 'sz399006', name: '创业板指', kind: 'index' },
  sh000688: { code: '000688', market: 'SH', secid: '1.000688', tencentCode: 'sh000688', name: '科创50', kind: 'index', fallbackCode: 'sh000852' },
  sh000852: { code: '000852', market: 'SH', secid: '1.000852', tencentCode: 'sh000852', name: '中证1000', kind: 'index' },
  sh000001: { code: '000001', market: 'SH', secid: '1.000001', tencentCode: 'sh000001', name: '上证指数', kind: 'index' }
};

export const ALLOWED_BENCHMARK_CODES = ['auto', ...Object.keys(STYLE_BENCHMARKS)];

export const STYLE_BENCHMARK_LABELS = {
  auto: '自动按板块匹配',
  ...Object.fromEntries(Object.entries(STYLE_BENCHMARKS).map(([key, item]) => [key, `${item.name} (${key})`]))
};

/** 校验并规范化 benchmarkCode 配置值。 */
export function normalizeBenchmarkCode(value) {
  const normalized = String(value ?? 'auto').trim().toLowerCase() || 'auto';
  return ALLOWED_BENCHMARK_CODES.includes(normalized) ? normalized : 'auto';
}

const ETF_BENCHMARKS = {
  sh000300: ['510300', '510880', '512800', '512880', '159928', '512010', '515220'],
  sz399006: ['159915', '515030', '515790'],
  sh000688: ['588000', '512480'],
  sh000852: ['512100', '512720', '515050', '159869', '512660']
};

/** 按 A 股板块或轮动池 ETF 的实际投资风格匹配基准。 */
export function autoStyleBenchmarkCode(symbol) {
  if (!symbol || symbol.kind === 'index') return 'sh000001';
  const code = String(symbol.code ?? '').trim();
  if (symbol.kind === 'etf') {
    return Object.keys(ETF_BENCHMARKS).find(key => ETF_BENCHMARKS[key].includes(code)) ?? 'sh000001';
  }
  if (symbol.market === 'BJ' || /^(?:[48]|92)/.test(code)) return 'sh000852';
  if (/^(300|301)\d{3}$/.test(code)) return 'sz399006';
  if (/^(688|689)\d{3}$/.test(code)) return 'sh000688';
  if (/^(002|003)\d{3}$/.test(code)) return 'sh000852';
  if (/^(60\d{4}|000\d{3}|001\d{3})$/.test(code)) return 'sh000300';
  return 'sh000001';
}

/** 解析标的的风格基准配置、主基准规格及可选回退基准规格（科创50 → 中证1000）。 */
export function resolveStyleBenchmarkSpec(symbol, rawConfig = 'auto') {
  const benchmarkConfig = normalizeBenchmarkCode(rawConfig);
  const requestedCode = benchmarkConfig === 'auto' ? autoStyleBenchmarkCode(symbol) : benchmarkConfig;
  const spec = STYLE_BENCHMARKS[requestedCode] ?? STYLE_BENCHMARKS.sh000001;
  const fallbackSpec = spec.fallbackCode ? STYLE_BENCHMARKS[spec.fallbackCode] ?? null : null;
  return { benchmarkConfig, requestedCode: spec.tencentCode, spec, fallbackSpec };
}

/** 版本查询、绑定和信号消费以同一优先级选择当前有双源证明的基准。 */
export function currentStyleBenchmark(symbol, config, requiredDate, readHistory) {
  const { benchmarkConfig, spec, fallbackSpec } = resolveStyleBenchmarkSpec(symbol, config);
  for (const candidate of [spec, fallbackSpec].filter(Boolean)) {
    const code = candidate.tencentCode;
    const version = marketHistoryVersion(readHistory(code), requiredDate, { requireDualSource: true });
    if (version) return { benchmarkConfig, effectiveStyleBenchmarkCode: code, styleBenchmarkVersion: version };
  }
  return null;
}

/**
 * 组合第 9 套策略专属风格版本串。
 * 必须携带 benchmarkConfig 与实际生效风格基准代码，彻底避免 sh000688 与 sh000852 版本碰撞。
 */
export function styleHistoryVersionKey(baseHistoryVersion, {
  benchmarkConfig = 'auto',
  effectiveStyleBenchmarkCode = null,
  styleBenchmarkVersion = null
} = {}) {
  if (!baseHistoryVersion || !effectiveStyleBenchmarkCode || !styleBenchmarkVersion) return null;
  return JSON.stringify([
    baseHistoryVersion,
    normalizeBenchmarkCode(benchmarkConfig),
    effectiveStyleBenchmarkCode,
    styleBenchmarkVersion
  ]);
}
