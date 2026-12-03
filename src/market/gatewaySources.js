import { hasValidDailyVolume, hasValidOhlc, isBarDate, MARKET_VERIFICATION_REQUIRED } from '../input.js';
import { isIntradayCloseTime } from '../intradayKlines.js';

/** 将 Python 行情网关批量报价条目转换为 Node 侧标准报价对象。 */
export function normalizeGatewayQuote(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    source: item.source || `gateway-${item.upstreamVendor || 'unknown'}`,
    upstreamVendor: item.upstreamVendor || '',
    code: String(item.code || ''),
    name: item.name || '',
    nameVerified: item.nameVerified,
    quoteDate: item.quoteDate || '',
    quoteObservedAt: Number.isFinite(item.quoteObservedAt) ? item.quoteObservedAt : null,
    quoteUnverified: Boolean(item.quoteUnverified),
    quoteTradePending: Boolean(item.quoteTradePending),
    price: item.price ?? null,
    prevClose: item.prevClose ?? null,
    open: item.open ?? null,
    high: item.high ?? null,
    low: item.low ?? null,
    limitUp: item.limitUp ?? null,
    limitDown: item.limitDown ?? null,
    volume: item.volume ?? null,
    volumeRatio: item.volumeRatio ?? null,
    amount: item.amount ?? null,
    change: item.change ?? null,
    pctChange: item.pctChange ?? null,
    turnoverRate: item.turnoverRate ?? null,
    peDynamic: item.peDynamic ?? null,
    pb: item.pb ?? null,
    mainNetInflow: null,
    mainNetRatio: null
  };
}

/**
 * 为 MarketHistory 构造经由网关的日 K 候选源。
 * 腾讯提供前复权，优先用新浪原始日 K 确认沪深收盘；东财补足前复权或北交所覆盖。
 * source.id 使用真实供应商，网关和直连结果只计一次。
 */
export function createGatewayDailySources(client) {
  if (!client) return [];
  const makeSource = (vendor, supports) => ({
    id: vendor,
    via: 'gateway',
    supportsHistoricalThrough: true,
    async bars(_context, symbol, { period, mode, limit, through }) {
      if (period || !supports(symbol, mode) || client.isCircuitOpen()) return [];
      try {
        const res = await client.dailyKline(symbol.tencentCode, { mode, limit, provider: vendor, through });
        if (res.tencentCode !== symbol.tencentCode || res.mode !== mode || res.upstreamVendor !== vendor) return [];
        return validSeries(res.bars, 'date', bar => isBarDate(bar.date) && hasValidDailyVolume(bar));
      } catch (error) {
        if (error?.code === MARKET_VERIFICATION_REQUIRED) throw error;
        return [];
      }
    }
  });

  const shenzhenOrShanghai = symbol => ['SH', 'SZ'].includes(symbol.market ?? symbol.tencentCode?.slice(0, 2).toUpperCase());
  return [
    makeSource('tencent', (symbol, mode) => !(symbol.kind === 'index' && mode === 'qfq')),
    makeSource('sina', (symbol, mode) => mode === 'raw' && shenzhenOrShanghai(symbol)),
    makeSource('eastmoney', (symbol, mode) => !(symbol.kind === 'index' && mode === 'qfq')),
    makeSource('sohu', (symbol, mode) => mode === 'raw' && symbol.kind === 'stock' && shenzhenOrShanghai(symbol))
  ];
}

/** 为分钟行情归档提供与 Node 收盘栅格一致的候选源。 */
export function createGatewayMinuteSources(client) {
  if (!client) return [];
  const periodMap = { m15: '15m', m30: '30m', m60: '60m' };
  return ['eastmoney', 'sina'].map(vendor => ({
    id: vendor,
    via: 'gateway',
    async bars(_context, symbol, { period, limit }) {
      const mapped = periodMap[period];
      if (!mapped || client.isCircuitOpen() || (vendor === 'sina' && symbol.market === 'BJ')) return [];
      try {
        const res = await client.intradayKline(symbol.tencentCode, { period: mapped, limit, provider: vendor });
        if (res.tencentCode !== symbol.tencentCode || res.period !== mapped || res.upstreamVendor !== vendor) return [];
        return validSeries(res.bars, 'ts', bar => isBarDate(bar.date) && isIntradayCloseTime(bar.time, period) &&
          bar.ts === `${bar.date} ${bar.time}` && hasValidDailyVolume(bar));
      } catch (error) {
        if (error?.code === MARKET_VERIFICATION_REQUIRED) throw error;
        return [];
      }
    }
  }));
}

function validSeries(bars, key, validate) {
  if (!Array.isArray(bars) || !bars.every((bar, i) => bar && hasValidOhlc(bar) && validate(bar) &&
      (!i || bar[key] > bars[i - 1][key]))) return [];
  return bars;
}
