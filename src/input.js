import { SH_SAME_DAY_FUNDS } from './market/fundSettlement.js';

export const MARKET_VERIFICATION_REQUIRED = 'market_verification_required';

/** 明确的状态码和面向用户的可显示错误。 */
export class AppError extends Error {
  constructor(message, { code = 'invalid_input', status = 400 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function record(value, name = '参数') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(`${name}格式无效`);
  }
  return value;
}

export function text(value, name, { max = 200, optional = false } = {}) {
  if (typeof value === 'string') {
    const result = value.trim();
    if (result.length <= max && (result || optional) && !result.includes('\0')) return result;
  }
  if (optional && value == null) return '';
  throw new AppError(`${name}须${optional ? '' : '填写且'}不超过 ${max} 个字符`);
}

export function integer(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AppError(`${name}须为 ${min}–${max} 的整数`);
  }
  return value;
}

export function decimal(value, name, { min = -1e12, max = 1e12, optional = false } = {}) {
  if (optional && (value == null || value === '')) return null;
  const num = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new AppError(`${name}须为 ${min}–${max} 的有效数字`);
  }
  return num;
}

export function mustFind(value, name) {
  if (!value) throw new AppError(`${name}不存在`, { status: 404, code: 'not_found' });
  return value;
}

export function busyError(message, code = 'busy') {
  return new AppError(message, { code, status: 409 });
}

/** 校验行情日历日期及价格关系，供采集与历史归档复用。 */
export function isBarDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

export function hasValidOhlc({ open, close, high, low }) {
  return [open, close, high, low].every(price => Number.isFinite(price) && price > 0) &&
    low <= Math.min(open, close) && high >= Math.max(open, close);
}

/** 缺量保留为未知，零成交的停牌占位柱只能保留单一价格。 */
export function hasValidDailyVolume({ volume, high, low }) {
  return volume == null || (Number.isFinite(volume) && volume >= 0 && (volume > 0 || high === low));
}

/** 成交证据分三态。缺量或未决冲突不能证明发生过交易或停牌。 */
export function dailyTradeState(bar) {
  if (bar?.volume == null || bar.volumeConflict || !hasValidDailyVolume(bar)) return 'unknown';
  return bar.volume === 0 ? 'no_trade' : 'traded';
}

const BEIJING_CODE = /^(?:[48]|92)/;
// 上交所证券代码段分配指南、深交所证券代码区间表、北交所存量代码切换公告。
const SH_ETF_CODE = /^(?:51[0-35-8]|520[5-9]|526|530|551|56[0-35-7]|58[1789])/;
const SZ_ETF_CODE = /^15[89]/;

function tradableKind(market, code) {
  if (market === 'SH') {
    if (SH_ETF_CODE.test(code)) return 'etf';
    if (/^(?:60[0135]|688)/.test(code)) return 'stock';
  } else if (market === 'SZ') {
    if (SZ_ETF_CODE.test(code) && code !== '159900') return 'etf';
    if (/^(?:00[0-3]|30[01])/.test(code)) return 'stock';
  } else if (market === 'BJ' && code.startsWith('920')) {
    return 'stock';
  }
  return null;
}

/** 用户交易标的按交易所和代码归类，指数由内部行情调用继续解析。 */
export function normalizeTradableSymbol(raw, explicitKind) {
  const symbol = normalizeSymbol(raw);
  const kind = tradableKind(symbol.market, symbol.code);
  if (!kind) throw new AppError('只支持沪深北 A 股和沪深场内 ETF');
  if (explicitKind && explicitKind !== kind) throw new AppError(`证券类型与代码不符，${symbol.code} 应为${kind === 'stock' ? '股票' : 'ETF'}`);
  return { ...symbol, kind };
}

/** 已存的非交易标的保留账本，排除在扫描和策略绑定之外。 */
export function isTradableSymbol(symbol) {
  if (!isSupportedTradingCode(symbol)) return false;
  const name = String(symbol?.name ?? '').normalize('NFKC').replace(/\s/g, '');
  return !(symbol.kind === 'stock' && /^(?:(?:XD|XR|DR))*S?\*?ST|退市|退$/i.test(name));
}

/** 名称临时受限的证券仍可按交易所和代码核验最新名称。 */
export function isSupportedTradingCode(symbol) {
  const kind = symbol && tradableKind(symbol.market, symbol.code);
  return Boolean(kind && kind === symbol.kind);
}

export function requireTradableSymbol(symbol) {
  if (!isTradableSymbol(symbol)) throw new AppError('仅支持沪深北 A 股和沪深场内 ETF，ST 和退市股票已暂停');
}

/** 回测和回测绑定必须取得证券名称才能核验股票是否受限。 */
export function requireListedSymbolName(symbol, value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name === symbol.code) {
    throw new AppError('暂未取得可核验的证券名称，请刷新行情后重试', { code: 'data_unavailable', status: 502 });
  }
  requireTradableSymbol({ ...symbol, name });
  return name;
}

/**
 * 规范化 A 股代码（支持 600519 / sh600519 / 1.600519 / 000001.SZ / 510300 / 000001指数等）。
 * 返回 { code, market: 'SH'|'SZ'|'BJ', secid: '1.600519', tencentCode: 'sh600519', kind: 'index'|'etf'|'stock' }
 */
export function normalizeSymbol(raw, explicitKind) {
  const cleaned = text(raw, '标的代码', { max: 32 }).toUpperCase();
  let market = null;
  let code = null;

  const dotPrefix = cleaned.match(/^([01])\.(\d{6})$/);
  if (dotPrefix) {
    code = dotPrefix[2];
    market = dotPrefix[1] === '1' ? 'SH' : BEIJING_CODE.test(code) ? 'BJ' : 'SZ';
  } else {
    const prefixMatch = cleaned.match(/^(SH|SZ|BJ)[.\-_:]?(\d{6})$/);
    const suffixMatch = cleaned.match(/^(\d{6})[.\-_:]?(SH|SZ|BJ)$/);
    const bareMatch = cleaned.match(/^(\d{6})$/);
    if (prefixMatch) {
      market = prefixMatch[1];
      code = prefixMatch[2];
    } else if (suffixMatch) {
      code = suffixMatch[1];
      market = suffixMatch[2];
    } else if (bareMatch) {
      code = bareMatch[1];
    } else {
      throw new AppError('标的代码格式无效，请输入 6 位 A 股/ETF/指数代码，如 600519、000858、510300 或 SH000001');
    }
  }

  let kind = explicitKind;
  const listedShanghaiFund = Object.hasOwn(SH_SAME_DAY_FUNDS, code);
  if (!market) {
    if (explicitKind === 'index') {
      market = code.startsWith('399') ? 'SZ' : 'SH';
    } else if (listedShanghaiFund || SH_ETF_CODE.test(code) || /^(60|68|51|56|58|90|50)/.test(code)) {
      market = 'SH';
    } else if (/^(00|30|15|16|12|39)/.test(code)) {
      market = 'SZ';
    } else if (BEIJING_CODE.test(code)) {
      market = 'BJ';
    } else {
      throw new AppError(`无法自动识别代码 ${code} 的交易所，请加 SH/SZ/BJ 前缀`);
    }
  }

  if (!kind) {
    if ((market === 'SH' && (code.startsWith('000') || code.startsWith('880'))) || (market === 'SZ' && code.startsWith('399'))) {
      kind = 'index';
    } else if (tradableKind(market, code) === 'etf' ||
        (market === 'SH' && (listedShanghaiFund || /^(51|56|58|50)/.test(code))) || (market === 'SZ' && /^(15|16)/.test(code))) {
      kind = 'etf';
    } else {
      kind = 'stock';
    }
  }

  if (!['stock', 'etf', 'index'].includes(kind)) {
    throw new AppError('标的类型须为 stock、etf 或 index');
  }

  const emMarket = market === 'SH' ? '1' : '0';
  const secid = `${emMarket}.${code}`;
  const tencentCode = `${market.toLowerCase()}${code}`;
  return { code, market, secid, tencentCode, kind };
}
