use crate::calendar::shanghai_time;
use crate::costs::{TradingCosts, round_breakeven};
use crate::decimal_round;
use crate::exchange::{Symbol, can_sell_on_purchase_day};
use chrono::{DateTime, FixedOffset, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const STOP_LOSS_COOLDOWN_DAYS: usize = 5;

/// 冷却只累计止损成交日之后、截至最新定稿日的已核验交易日。
pub fn chandelier_stop_cooling(
    executed_at: Option<DateTime<FixedOffset>>,
    finalized_date: Option<NaiveDate>,
    verified_dates: impl IntoIterator<Item = NaiveDate>,
) -> bool {
    let stop_date = executed_at
        .and_then(|time| shanghai_time(time.timestamp_millis()))
        .map(|time| time.date_naive());
    let Some((stop_date, finalized_date)) = stop_date.zip(finalized_date) else {
        return false;
    };
    verified_dates
        .into_iter()
        .filter(|&date| stop_date < date && date <= finalized_date)
        .collect::<BTreeSet<_>>()
        .len()
        < STOP_LOSS_COOLDOWN_DAYS
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    #[serde(flatten)]
    pub symbol: Symbol,
    pub position_status: String,
    pub position_opened_at: Option<DateTime<FixedOffset>>,
    pub holding_shares: Option<u64>,
    pub locked_shares: Option<u64>,
    pub locked_shares_date: Option<NaiveDate>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SaleAvailability {
    pub blocked: bool,
    pub limited: bool,
    pub shares: Option<u64>,
}

impl SaleAvailability {
    fn unrestricted(shares: Option<u64>) -> Self {
        Self {
            blocked: false,
            limited: false,
            shares,
        }
    }
}

/// 当日新开仓不可卖，底仓与当日加仓分开判定。
pub fn holding_sale_availability(position: &Position, date: NaiveDate) -> SaleAvailability {
    if position.position_status != "holding" {
        return SaleAvailability::unrestricted(None);
    }
    let total = position.holding_shares;
    if total == Some(0) {
        return SaleAvailability {
            blocked: true,
            limited: false,
            shares: total,
        };
    }
    if can_sell_on_purchase_day(&position.symbol, date) {
        return SaleAvailability::unrestricted(total);
    }
    let opened = position
        .position_opened_at
        .and_then(|time| shanghai_time(time.timestamp_millis()))
        .map(|time| time.date_naive());
    if opened == Some(date) {
        return SaleAvailability {
            blocked: true,
            limited: false,
            shares: Some(0),
        };
    }
    if position.locked_shares_date != Some(date) || position.locked_shares == Some(0) {
        return SaleAvailability::unrestricted(total);
    }
    let shares = total
        .zip(position.locked_shares)
        .map_or(0, |(total, locked)| total.saturating_sub(locked));
    SaleAvailability {
        blocked: shares == 0,
        limited: shares > 0,
        shares: Some(shares),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopStage {
    Init,
    Breakeven,
    Chandelier,
}

impl StopStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Init => "init",
            Self::Breakeven => "breakeven",
            Self::Chandelier => "chandelier",
        }
    }
}

pub struct ChandelierInput {
    pub entry_price: f64,
    pub initial_stop: Option<f64>,
    pub total_cost: f64,
    pub shares: f64,
    pub entry_atr: f64,
    pub current_atr: f64,
    pub peak: f64,
    pub previous_stop: Option<(f64, StopStage)>,
    pub close: Option<f64>,
    pub costs: TradingCosts,
    pub tax: f64,
    pub tick: f64,
}

#[derive(Debug)]
pub struct ChandelierExit {
    pub initial_stop: f64,
    pub breakeven: Option<f64>,
    pub trailing_stop: Option<f64>,
    pub effective_stop: f64,
    pub stage: StopStage,
    pub triggered: bool,
    pub is_stop_loss: bool,
}

/// 根据建仓锚、真实含费成本和已核验高点推进保护价。
pub fn chandelier_exit(input: ChandelierInput) -> Option<ChandelierExit> {
    let price = input.entry_price;
    if !(price > 0.0 && input.entry_atr > 0.0) {
        return None;
    }
    let distance = (2.0 * input.entry_atr).max(price * 0.04).min(price * 0.10);
    let initial_stop = input
        .initial_stop
        .unwrap_or_else(|| decimal_round(price - distance, 4));
    let breakeven = if input.shares > 0.0 {
        let gross = price * input.shares;
        let cost = if input.total_cost > 0.0 {
            input.total_cost
        } else {
            gross + input.costs.fee(gross, 0.0)
        };
        input
            .costs
            .breakeven(cost, input.shares, input.tax, input.tick)
    } else {
        let raw = price * (1.0 + input.costs.commission_rate)
            / (1.0 - input.costs.commission_rate - input.tax).max(1e-6);
        Some(round_breakeven(raw, input.tick))
    };
    let peak = input.peak.max(price);
    let gain_atr = (peak - price) / input.entry_atr;
    let multiplier = if gain_atr + 1e-9 >= 4.5 { 1.7 } else { 2.2 };
    let trailing_stop = (input.current_atr > 0.0 && gain_atr + 1e-9 >= 2.2)
        .then(|| decimal_round((peak - multiplier * input.current_atr).max(input.tick), 4));
    let mut stop = initial_stop;
    let mut stage = StopStage::Init;
    if let Some(breakeven) =
        breakeven.filter(|&level| gain_atr + 1e-9 >= 1.5 && peak > level && level > stop)
    {
        stop = breakeven;
        stage = StopStage::Breakeven;
    }
    if let Some(trailing) = trailing_stop.filter(|&level| level > stop) {
        stop = trailing;
        stage = StopStage::Chandelier;
    }
    if let Some((previous, previous_stage)) =
        input.previous_stop.filter(|&(price, _)| price.is_finite())
    {
        if stop <= previous + 1e-9 {
            if previous_stage >= stage || (stop - previous).abs() > 1e-9 {
                stage = previous_stage;
            }
            stop = previous;
        }
    }
    let triggered = input
        .close
        .is_some_and(|close| close > 0.0 && close <= stop + 1e-9);
    let is_stop_loss = triggered
        && (stage == StopStage::Init || input.close.unwrap_or_default() <= initial_stop + 1e-9);
    Some(ChandelierExit {
        initial_stop,
        breakeven,
        trailing_stop,
        effective_stop: decimal_round(stop, 4),
        stage,
        triggered,
        is_stop_loss,
    })
}

/// 权益以每十股百万份存储，只对不足一股的真实余数折现。
pub fn distribute_whole_shares(shares: u64, extra_units: u64) -> (u128, f64) {
    const DIVISOR: u128 = 10_000_000;
    let added = u128::from(shares) * u128::from(extra_units);
    (
        u128::from(shares) + added / DIVISOR,
        (added % DIVISOR) as f64 / DIVISOR as f64,
    )
}
