use crate::decimal_round;
use crate::exchange::{Kind, Symbol, order_quantity};
use serde::Deserialize;

/// 成交费率以小数表示，最低佣金以元表示。
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TradingCosts {
    pub commission_rate: f64,
    pub min_commission: f64,
    pub slippage_rate: f64,
}

impl Default for TradingCosts {
    fn default() -> Self {
        Self {
            commission_rate: 0.00025,
            min_commission: 5.0,
            slippage_rate: 0.001,
        }
    }
}

pub fn stamp_duty(kind: Kind) -> f64 {
    if kind == Kind::Stock { 0.0005 } else { 0.0 }
}

impl TradingCosts {
    /// 返回每笔的实际佣金和印花税。
    pub fn fee(self, gross: f64, tax: f64) -> f64 {
        if gross <= 0.0 {
            return 0.0;
        }
        self.min_commission.max(gross * self.commission_rate) + gross * tax
    }

    /// 卖出费用最多扣除本次卖出所得与账上已有现金。
    pub fn sale_fee(self, cash: f64, gross: f64, kind: Kind) -> f64 {
        (cash + gross).min(self.fee(gross, stamp_duty(kind)))
    }

    /// 同时满足比例佣金和最低佣金两个约束，并按申报单位向下取整。
    pub fn affordable_shares(self, cash: f64, price: f64, symbol: &Symbol) -> f64 {
        let proportional = cash / (price * (1.0 + self.commission_rate));
        let quantity = ((cash - self.min_commission) / price)
            .min(proportional)
            .max(0.0);
        if symbol.kind == Kind::Index {
            return quantity;
        }
        let (minimum, step) = order_quantity(symbol);
        let quantity = (quantity / step + 1e-10).floor() * step;
        if quantity >= minimum { quantity } else { 0.0 }
    }

    /// 对比比例佣金与最低佣金两个保本条件，向上取整到报价单位。
    pub fn breakeven(self, entry_cost: f64, shares: f64, tax: f64, tick: f64) -> Option<f64> {
        let proportional = shares * (1.0 - self.commission_rate - tax);
        let minimum = shares * (1.0 - tax);
        if !(entry_cost > 0.0 && proportional > 0.0 && minimum > 0.0) {
            return None;
        }
        let raw = (entry_cost / proportional).max((entry_cost + self.min_commission) / minimum);
        Some(round_breakeven(raw, tick))
    }
}

pub(crate) fn round_breakeven(price: f64, tick: f64) -> f64 {
    let rounded = ((price - 1e-12) / tick).ceil() * tick;
    decimal_round(rounded, if tick < 0.01 { 3 } else { 2 })
}

pub(crate) fn half_sale(shares: f64, symbol: &Symbol) -> f64 {
    if symbol.kind == Kind::Index {
        return shares / 2.0;
    }
    let (minimum, step) = order_quantity(symbol);
    let quantity = (shares / 2.0 / step).floor() * step;
    if quantity >= minimum { quantity } else { 0.0 }
}
