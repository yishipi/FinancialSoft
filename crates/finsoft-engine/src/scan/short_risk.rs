use crate::{
    live::Action,
    position::parse_ledger_time,
    scoring::{ProfitAdvice, Reentry, Thresholds},
};
use chrono::NaiveDate;
use finsoft_core::{
    calendar::shanghai_time,
    exchange::{DailyBar, Symbol, can_sell_on_purchase_day},
    holding_protection::HoldingRisk,
    risk::SaleAvailability,
    short_term::ShortAnalysis,
    strategy::Regime,
};
use finsoft_storage::LedgerRow;
use serde_json::{Value, json};

/// 下单限制同步到短线建议与做 T 提示，缺可卖底仓时保留等待提示。
pub(super) fn into_signal(
    mut short: ShortAnalysis,
    symbol: &Symbol,
    availability: &SaleAvailability,
    date: NaiveDate,
    thresholds: Thresholds,
) -> Value {
    let mut action = thresholds.action(short.score);
    if availability.blocked && action.sells() {
        action = Action::Hold;
    }
    let hint = &short.t0_hint["action"];
    if (availability.blocked || availability.shares.unwrap_or_default() == 0)
        && (hint == "t_sell" || (hint == "t_buy" && !can_sell_on_purchase_day(symbol, date)))
    {
        let reason = if availability.blocked {
            "当日买入份额受 T+1 锁定或可卖数量未核验"
        } else {
            "暂无已核验的可卖底仓"
        };
        short.t0_hint = json!({"action":"wait","label":"等待可卖","reason":reason});
    }
    short.into_signal(action.name(), action.label())
}

pub(super) fn profit_advice(risk: &HoldingRisk, short: &ShortAnalysis) -> ProfitAdvice {
    let overheated = short.r_breaker["state"] == "reversal_sell"
        || matches!(
            short.overnight["signal"].as_str(),
            Some("gap_fade_risk" | "short_reversal_sell")
        )
        || short.daily_rsi6.is_some_and(|rsi| rsi >= 72.0);
    if overheated
        && risk
            .unrealized
            .is_some_and(|ratio| finsoft_core::holding_protection::percent(ratio) >= 2.5)
    {
        if short.regime == Regime::TrendUp {
            ProfitAdvice::Trim
        } else {
            ProfitAdvice::Sell
        }
    } else {
        ProfitAdvice::None
    }
}

pub(super) fn reentry(
    watch: &LedgerRow,
    short: &ShortAnalysis,
    bars: &[DailyBar],
    price: Option<f64>,
) -> Reentry {
    let Some((price, sold)) = price
        .zip(watch["lastSellPrice"].as_f64())
        .filter(|&(price, sold)| price > 0.0 && sold > 0.0)
    else {
        return Reentry::None;
    };
    let sold_date = watch["lastSellAt"]
        .as_str()
        .and_then(parse_ledger_time)
        .and_then(|time| shanghai_time(time.timestamp_millis()))
        .map(|time| time.date_naive());
    let days = sold_date.map_or(1, |sold| bars.iter().filter(|bar| bar.date > sold).count());
    if bars.len() < 25 || !(1..=25).contains(&days) || short.regime == Regime::Downtrend {
        return Reentry::None;
    }
    let relative = price / sold - 1.0;
    let rsrs = short.rsrs["rightSkewScore"].as_f64();
    let stabilized = short.daily_boll.is_some_and(|boll| boll <= 0.30)
        || short.daily_rsi6.is_some_and(|rsi| rsi <= 38.0)
        || rsrs.is_some_and(|score| score > -0.2)
        || short.r_breaker["state"] == "reversal_buy";
    if relative <= -0.032 + 1e-12
        && short.daily_ma60.is_none_or(|ma| price >= ma * 0.985)
        && stabilized
    {
        return Reentry::Dip;
    }
    let previous = bars[bars.len() - 2].close;
    let day_return = if previous > 0.0 {
        price / previous - 1.0
    } else {
        0.0
    };
    if relative >= 0.03 - 1e-12
        && short.regime == Regime::TrendUp
        && rsrs.is_some_and(|score| score >= 0.8)
        && short.kalman["velocityPct"]
            .as_f64()
            .is_some_and(|velocity| velocity >= 0.2)
        && day_return < 0.06
    {
        Reentry::Breakout
    } else {
        Reentry::None
    }
}
