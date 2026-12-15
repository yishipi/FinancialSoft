use crate::calendar::TradingCalendar;
use crate::decimal_round as round;
use crate::ex_right::{CorporateAction, basis_factor_range, verify_distribution};
use crate::exchange::{DailyBar, Kind, price_tick};
use chrono::NaiveDate;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ReplayEvidence {
    pub market_daily_bars: Vec<DailyBar>,
    pub style_market_daily_bars: Option<Vec<DailyBar>>,
    pub holidays: Vec<NaiveDate>,
    pub verified_suspended_dates: BTreeSet<NaiveDate>,
    pub unverified_boundary_dates: BTreeSet<NaiveDate>,
}

/// Each segment starts after the latest unexplained gap or price-basis break.
pub(crate) struct Replay {
    pub starts: Vec<usize>,
    pub unexplained: BTreeSet<NaiveDate>,
    pub actions: BTreeMap<NaiveDate, CorporateAction>,
}

fn points(raw: &DailyBar, adjusted: &DailyBar) -> Vec<(f64, f64)> {
    [adjusted.low, adjusted.open, adjusted.close, adjusted.high]
        .into_iter()
        .zip([raw.low, raw.open, raw.close, raw.high])
        .filter(|&(x, y)| x > 0.0 && y > 0.0 && x.is_finite() && y.is_finite())
        .collect()
}

/// Check that recent matched candles support the same affine adjustment on the new date.
fn same_basis(
    previous: &[(f64, f64)],
    current: &[(f64, f64)],
    recent: impl Iterator<Item = Vec<(f64, f64)>>,
    tick: f64,
) -> bool {
    let mut known = previous.to_vec();
    for older in recent {
        if older.is_empty() {
            break;
        }
        let mut combined = known.clone();
        combined.extend(older);
        if basis_factor_range(&mut combined, tick).is_none() {
            break;
        }
        known = combined;
    }
    let mut combined = known.clone();
    combined.extend_from_slice(current);
    if basis_factor_range(&mut combined, tick).is_none() {
        return false;
    }
    if current.iter().all(|&(x, y)| {
        known
            .iter()
            .any(|&(p, q)| (x - p).abs() <= tick / 2.0 + 1e-8 && (y - q).abs() <= tick / 2.0 + 1e-8)
    }) {
        return true;
    }
    if let Some(&(x, y)) = previous.first() {
        let offset = y - x;
        if offset >= 2.0 * tick - 1e-8
            && previous.iter().all(|&(x, y)| (y - x - offset).abs() < 1e-8)
            && !current.is_empty()
            && current.iter().all(|&(x, y)| (y - x).abs() < 1e-8)
        {
            return false;
        }
    }
    let Some((min_factor, max_factor)) = basis_factor_range(&mut known, tick) else {
        return false;
    };
    let (Some(&(left, left_raw)), Some(&(right, right_raw))) = (known.first(), known.last()) else {
        return false;
    };
    let slope = (right_raw - left_raw) / (right - left);
    let affine = right - left >= 2.0 * tick - 1e-8
        && slope > 0.0
        && combined.iter().all(|&(x, y)| {
            (y - left_raw - slope * (x - left)).abs() <= tick * (1.0 + slope) / 2.0 + 1e-8
        });
    let extension = current
        .iter()
        .map(|&(x, _)| (left - x).max(x - right))
        .fold(0.0, f64::max);
    let (mut low_shift, mut high_shift, mut min_ratio, mut max_ratio) =
        (f64::INFINITY, f64::NEG_INFINITY, 0.0_f64, f64::INFINITY);
    for (x, y) in combined {
        low_shift = low_shift.min(y - x);
        high_shift = high_shift.max(y - x);
        min_ratio = min_ratio.max((y - tick) / (x + tick));
        max_ratio = max_ratio.min((y + tick) / (x - tick).max(f64::EPSILON));
    }
    !(extension * (max_factor - min_factor) > 4.0 * tick
        && high_shift - low_shift > 2.0 * tick + 1e-8
        && min_ratio > max_ratio
        && !affine)
}

pub(crate) fn prepare(
    raw: &[DailyBar],
    adjusted: &[DailyBar],
    market_dates: impl IntoIterator<Item = NaiveDate>,
    holidays: &[NaiveDate],
    suspended: &BTreeSet<NaiveDate>,
    boundaries: &BTreeSet<NaiveDate>,
    kind: Kind,
) -> Replay {
    let calendar = TradingCalendar::new(holidays.iter().copied());
    let open: BTreeSet<_> = market_dates.into_iter().collect();
    let by_date: BTreeMap<_, _> = adjusted.iter().map(|bar| (bar.date, bar)).collect();
    let mut replay = Replay {
        starts: Vec::with_capacity(raw.len()),
        unexplained: BTreeSet::new(),
        actions: BTreeMap::new(),
    };
    let tick = price_tick(kind);
    let mut start = 0;
    for (i, day) in raw.iter().enumerate() {
        if i > 0 {
            let previous = &raw[i - 1];
            let boundary = boundaries
                .range((
                    std::ops::Bound::Excluded(previous.date),
                    std::ops::Bound::Excluded(day.date),
                ))
                .next()
                .is_some();
            let days = previous
                .date
                .iter_days()
                .skip(1)
                .take_while(|&date| date < day.date);
            let unknown = days
                .clone()
                .any(|date| calendar.is_open_day(date) && !open.contains(&date));
            let mut observed = open.range((
                std::ops::Bound::Excluded(previous.date),
                std::ops::Bound::Excluded(day.date),
            ));
            let has_hole = observed.clone().next().is_some();
            let explained = !unknown
                && has_hole
                && open.first().is_some_and(|date| *date <= previous.date)
                && open.last().is_some_and(|date| *date >= day.date)
                && observed.all(|date| suspended.contains(date));
            let gap = boundary || ((unknown || has_hole) && !explained);
            let corrected = by_date.get(&day.date).copied();
            let corrected_before = by_date.get(&previous.date).copied();
            let broke = kind != Kind::Index
                && !boundary
                && (corrected.is_some_and(|bar| bar.ex_right_previous_date.is_some())
                    || day.reference_prev_close.is_some_and(|v| {
                        v > 0.0 && (v - previous.close).abs() > tick / 2.0 + 1e-8
                    })
                    || (day.open - previous.close).abs() > 0.30 * previous.close + tick
                    || !corrected_before
                        .zip(corrected)
                        .is_some_and(|(before, current)| {
                            let history = raw[i.saturating_sub(5)..i - 1].iter().rev().map(|bar| {
                                by_date
                                    .get(&bar.date)
                                    .map_or_else(Vec::new, |adjusted| points(bar, adjusted))
                            });
                            same_basis(
                                &points(previous, before),
                                &points(day, current),
                                history,
                                tick,
                            )
                        }));
            if broke {
                let verified = (!gap)
                    .then_some(())
                    .and(corrected_before.zip(corrected))
                    .and_then(|(before, current)| {
                        verify_distribution(
                            previous,
                            before,
                            day,
                            current,
                            current.ex_right_previous_date?,
                            current.ex_right_distribution.as_deref()?,
                            kind,
                        )
                    });
                if let Some(event) = verified {
                    replay.actions.insert(day.date, event);
                } else {
                    replay.unexplained.insert(day.date);
                }
            }
            if gap || replay.unexplained.contains(&day.date) {
                start = i;
            }
        }
        replay.starts.push(start);
    }
    replay
}

/// Construct point-in-time history using only corporate actions effective on or before the window end.
pub(crate) fn adjusted_window(
    bars: &[DailyBar],
    actions: &BTreeMap<NaiveDate, CorporateAction>,
) -> Vec<DailyBar> {
    let mut dividend = 0.0;
    let mut split = 1.0;
    let mut window = Vec::with_capacity(bars.len());
    for raw in bars.iter().rev() {
        let mut bar = raw.clone();
        if dividend != 0.0 || split != 1.0 {
            let adjust = |price| round((price - dividend) / split, 4).max(0.001);
            bar.open = adjust(raw.open);
            bar.close = adjust(raw.close);
            bar.high = adjust(raw.high).max(bar.open).max(bar.close);
            bar.low = adjust(raw.low).min(bar.open).min(bar.close);
            bar.volume = raw.volume.map(|v| v * split);
        }
        window.push(bar);
        if let Some(event) = actions.get(&raw.date) {
            dividend = event.dividend + dividend * event.split_ratio;
            split *= event.split_ratio;
        }
    }
    window.reverse();
    window
}
