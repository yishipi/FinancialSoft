import { AppError } from '../input.js';

// 分钟 K、分时均价和分钟回测统一暂停。恢复前须核验盘中缺柱及价格范围，并将分钟修订版本绑定到实盘信号。
export const MINUTE_PRICES_ENABLED = false;

export function requireMinutePrices(enabled = MINUTE_PRICES_ENABLED) {
  if (!enabled) throw new AppError('分钟行情功能已暂停，请使用日线', { status: 409, code: 'minute_prices_disabled' });
}
