import { MINUTE_PRICES_ENABLED } from './market/features.js';

/** 综合分析和短线引擎共用的信号动作与分数阈值。 */
export const ACTION_LABELS = {
  strong_buy: '强烈建议买入',
  buy: '建议逢低买入',
  hold: '观望 / 持有',
  sell: '建议逢高减仓',
  strong_sell: '强烈建议卖出'
};

export const ACTION_RANK = {
  strong_sell: -2,
  sell: -1,
  hold: 0,
  buy: 1,
  strong_buy: 2
};

/** 同步综合分析与短线因子的整数评分边界。 */
export function clampScore(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** 记录参与信号决策的全局设置，异步推送前核对同一版本。 */
export function decisionSettingsKey(settings) {
  if (!settings?.strategyMode || typeof settings.strategyMode !== 'string' || typeof settings.holidays !== 'string') return null;
  const thresholds = [settings.strongSellThreshold, settings.sellThreshold, settings.buyThreshold, settings.strongBuyThreshold];
  if (!thresholds.every((value, i) => Number.isInteger(value) && value > (thresholds[i - 1] ?? 0) && value < 100)) return null;
  return JSON.stringify([settings.strategyMode, settings.buyThreshold, settings.strongBuyThreshold,
    settings.sellThreshold, settings.strongSellThreshold, settings.holidays, MINUTE_PRICES_ENABLED]);
}

export function mapScoreToAction(score, settings = {}) {
  const strongBuy = settings.strongBuyThreshold ?? 82;
  const buy = settings.buyThreshold ?? 70;
  const sell = settings.sellThreshold ?? 32;
  const strongSell = settings.strongSellThreshold ?? 20;
  if (score >= strongBuy) return 'strong_buy';
  if (score >= buy) return 'buy';
  if (score <= strongSell) return 'strong_sell';
  if (score <= sell) return 'sell';
  return 'hold';
}
