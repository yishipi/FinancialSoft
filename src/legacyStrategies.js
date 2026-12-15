/** 停用的策略仅保留历史显示名称，不能用于新的策略绑定。 */
export const LEGACY_STRATEGY_LABELS = Object.freeze({
  market_vp_trend: '大盘量价闸门 + 个股量价共振（已归档）',
  adaptive_short: 'HMM 自适应短线组合 V2（已归档）',
  rsrs: 'RSRS 右偏修正斜率（已归档）',
  dual_thrust: 'Dual Thrust T+1 改良版（已归档）',
  kalman_dtw: '卡尔曼滤波 + DTW 形态（已归档）',
  mean_reversion: '布林/RSI 短线均值回归（已归档）'
});

export const RETIRED_STRATEGY_IDS = Object.freeze(Object.keys(LEGACY_STRATEGY_LABELS));
