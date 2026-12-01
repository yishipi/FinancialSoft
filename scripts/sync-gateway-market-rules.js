import { readFileSync, writeFileSync } from 'node:fs';
import { EXCHANGE_PRICE_LIMITS } from '../src/market/exchangeRules.js';
import { priceTick } from '../src/priceBasis.js';
import { builtInExchangeHolidays } from '../src/tradingClock.js';
import { CORE_INDEX_SECIDS } from '../src/marketData.js';

/** 把 Node 侧维护的交易规则同步到可独立安装的 Python 行情网关。 */
const target = new URL('../services/market-gateway/app/market_rules.json', import.meta.url);
const rules = JSON.stringify({
  holidays: builtInExchangeHolidays(),
  coreIndexSecids: CORE_INDEX_SECIDS,
  ticks: { stock: priceTick('stock'), etf: priceTick('etf'), index: priceTick('index') },
  limits: EXCHANGE_PRICE_LIMITS
}, null, 2) + '\n';

if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== rules) {
    throw new Error('行情网关交易规则需要同步。请运行 node scripts/sync-gateway-market-rules.js');
  }
} else {
  writeFileSync(target, rules);
}
