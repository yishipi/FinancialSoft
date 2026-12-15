//! FinancialSoft 的可重放交易规则与计算核心。

pub mod backtest;
pub mod calendar;
pub mod costs;
pub mod daily;
pub mod ex_right;
pub mod exchange;
pub mod holding_protection;
mod indicators;
pub mod live_factors;
pub mod market_factors;
mod metrics;
pub mod replay;
pub mod risk;
pub mod rotation;
pub mod short_term;
pub mod strategy;

/// 对浮点原值按 JavaScript toFixed 规则舍入，正好处于中点时远离零。
pub fn decimal_round(value: f64, decimals: u32) -> f64 {
    if !value.is_finite() || value.abs() >= 1e21 {
        return value;
    }
    let scale = 10_u128.pow(decimals);
    let bits = value.abs().to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32;
    if exponent == 0 {
        return 0.0_f64.copysign(value);
    }
    let numerator = u128::from((bits & ((1_u64 << 52) - 1)) | (1_u64 << 52)) * scale;
    let shift = 1075 - exponent;
    let rounded = match shift {
        128.. => 0,
        1..=127 => {
            let denominator = 1_u128 << shift;
            numerator / denominator + u128::from(numerator % denominator >= denominator / 2)
        }
        _ => numerator << (-shift),
    };
    (rounded as f64 / scale as f64).copysign(value)
}
