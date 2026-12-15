use crate::decimal_round;
use crate::exchange::{DailyBar, Kind, price_tick};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

const DISTRIBUTION_SCALE: u64 = 1_000_000;
const DISTRIBUTION_SHARES: u64 = 10 * DISTRIBUTION_SCALE;

/// 已核验的除权权益，以事件生效日标识。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CorporateAction {
    pub date: NaiveDate,
    #[serde(rename = "type")]
    pub event_type: String,
    pub dividend: f64,
    pub split_ratio: f64,
    pub extra_share_units: u64,
    pub ex_right_prev_close: f64,
}

/// 只有披露前日与原始日线相同，并且前收和复权四价支持披露权益时才接受除权。
pub fn verify_distribution(
    previous: &DailyBar,
    previous_adjusted: &DailyBar,
    current: &DailyBar,
    current_adjusted: &DailyBar,
    disclosed_previous_date: NaiveDate,
    description: &str,
    kind: Kind,
) -> Option<CorporateAction> {
    if disclosed_previous_date != previous.date
        || previous_adjusted.date != previous.date
        || current_adjusted.date != current.date
        || current.date <= previous.date
        || description.chars().count() > 120
    {
        return None;
    }
    let (dividend, extra_share_units) = parse_distribution(description)?;
    let split_ratio = 1.0 + extra_share_units as f64 / DISTRIBUTION_SHARES as f64;
    let rebased = prices(previous).map(|price| (price - dividend) / split_ratio);
    let tick = price_tick(kind);
    let reported = current.reference_prev_close.filter(|&price| price > 0.0);
    if reported.is_some_and(|price| (price - rebased[2]).abs() > tick / 2.0 + 1e-8) {
        return None;
    }
    let mut evidence = [(0.0, 0.0); 8];
    for (i, (x, y)) in prices(previous_adjusted)
        .into_iter()
        .zip(rebased)
        .chain(prices(current_adjusted).into_iter().zip(prices(current)))
        .enumerate()
    {
        if !(x.is_finite() && y.is_finite() && x > 0.0 && y > 0.0) {
            return None;
        }
        evidence[i] = (x, y);
    }
    if basis_factor_range(&mut evidence, tick).is_none() {
        return None;
    }
    let reference =
        reported.unwrap_or_else(|| decimal_round((rebased[2] / tick).round() * tick, 3));
    if reference <= 0.0 {
        return None;
    }
    let event = match (extra_share_units > 0, dividend > 0.0) {
        (true, true) => "distribution",
        (true, false) => "split",
        _ => "cash_dividend",
    };
    Some(CorporateAction {
        date: current.date,
        event_type: event.into(),
        dividend,
        split_ratio,
        extra_share_units,
        ex_right_prev_close: reference,
    })
}

fn prices(bar: &DailyBar) -> [f64; 4] {
    [bar.low, bar.open, bar.close, bar.high]
}

fn parse_distribution(description: &str) -> Option<(f64, u64)> {
    let mut rest = description.strip_prefix("10")?;
    let mut cash = 0;
    let mut bonus = 0;
    let mut transfer = 0;
    if let Some(after) = rest.strip_prefix('派') {
        let (value, tail) = after.split_once('元')?;
        cash = to_units(value)?;
        rest = tail;
    }
    if let Some(after) = rest.strip_prefix('送') {
        let (value, tail) = after.split_once('股')?;
        bonus = to_units(value)?;
        rest = tail;
    }
    if let Some(after) = rest.strip_prefix('转') {
        let (value, tail) = after.strip_prefix('增').unwrap_or(after).split_once('股')?;
        transfer = to_units(value)?;
        rest = tail;
    }
    let shares = bonus.checked_add(transfer)?;
    if !rest.is_empty() || (shares == 0 && cash == 0) || shares > 19 * DISTRIBUTION_SHARES {
        return None;
    }
    Some((cash as f64 / DISTRIBUTION_SHARES as f64, shares))
}

fn to_units(text: &str) -> Option<u64> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty() || !whole.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let base = whole.parse::<u64>().ok()?.checked_mul(DISTRIBUTION_SCALE)?;
    if text.contains('.') {
        let places = fraction.len();
        if !(1..=6).contains(&places) || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        base.checked_add(fraction.parse::<u64>().ok()? * 10_u64.pow((6 - places) as u32))
    } else {
        Some(base)
    }
}

/// 复权四价应可由同一可行斜率解释，允许报价单位造成的小数舍入差异。
pub(crate) fn basis_factor_range(samples: &mut [(f64, f64)], tick: f64) -> Option<(f64, f64)> {
    samples.sort_by(|left, right| left.0.total_cmp(&right.0));
    let mut lower: f64 = 0.05;
    let mut upper: f64 = 50.0;
    for (i, &(x, y)) in samples.iter().enumerate() {
        for &(other_x, other_y) in &samples[i + 1..] {
            let dx = other_x - x;
            let dy = other_y - y;
            if dy > tick {
                lower = lower.max((dy - tick) / (dx + tick));
            }
            if dx > tick {
                upper = upper.min((dy + tick) / (dx - tick));
            } else if dy < -tick {
                if dx >= tick {
                    return None;
                }
                lower = lower.max((-dy - tick) / (tick - dx));
            }
            if lower > upper {
                return None;
            }
        }
    }
    Some((lower, upper))
}
