import { readFileSync, writeFileSync } from 'node:fs';
import { EXCHANGE_PRICE_LIMITS } from '../src/market/exchangeRules.js';
import { SH_SAME_DAY_FUNDS, SZ_SAME_DAY_FUNDS } from '../src/market/fundSettlement.js';
import { priceTick } from '../src/priceBasis.js';
import { builtInExchangeHolidays } from '../src/tradingClock.js';
import { CORE_INDEX_SECIDS } from '../src/marketData.js';

/** 同步 Python 网关和 Rust 核心引用的交易规则。 */
const target = new URL('../services/market-gateway/app/market_rules.json', import.meta.url);
const rules = JSON.stringify({
  holidays: builtInExchangeHolidays(),
  coreIndexSecids: CORE_INDEX_SECIDS,
  ticks: { stock: priceTick('stock'), etf: priceTick('etf'), index: priceTick('index') },
  limits: EXCHANGE_PRICE_LIMITS,
  sameDayFunds: { SH: SH_SAME_DAY_FUNDS, SZ: SZ_SAME_DAY_FUNDS }
}, null, 2) + '\n';

if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== rules) {
    throw new Error('行情网关交易规则需要同步。请运行 node scripts/sync-gateway-market-rules.js');
  }
} else {
  writeFileSync(target, rules);
}
