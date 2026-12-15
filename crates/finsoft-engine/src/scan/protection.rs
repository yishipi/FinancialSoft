use super::{ScanQuote, ScanSettings, TargetScan};
use crate::position::{parse_ledger_time, truthy};
use chrono::NaiveDate;
use finsoft_core::{
    calendar::shanghai_time,
    exchange::{DailyBar, Symbol, exchange_limits, price_tick},
    holding_protection::{
        ChandelierCheckpoint, HoldingPeak, HoldingRisk, LiveChandelier, LiveProtectionInput,
        PeakEvidence, evaluate_live_chandelier, protection_bars,
    },
};
use finsoft_storage::{HoldingScanWrite, LedgerRow, LedgerWriteError, PositionEvidence};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;

/// 从已发布日线取原价及复权证据，两者用途由保护层固定。
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct HoldingHistory {
    raw: Vec<DailyBar>,
    adjusted: Vec<DailyBar>,
    last_stock_rebase_date: Option<NaiveDate>,
    last_price_basis_break: Option<BasisBreak>,
    verified_suspended_dates: BTreeSet<NaiveDate>,
    unverified_boundary_dates: BTreeSet<NaiveDate>,
}

#[derive(Deserialize)]
struct BasisBreak {
    date: NaiveDate,
    key: String,
}

/// 分别承载展示结果和本轮可原子提交的字段。
#[derive(Default)]
pub(super) struct Protection {
    pub risk: Option<HoldingRisk>,
    pub chandelier: Option<LiveChandelier>,
    pub pause: Option<String>,
    pub write: HoldingScanWrite,
}

/// 使用事务内的已发布日线和真实账本计算保护线，盘中报价不能直接触发吊灯退出。
pub(super) fn evaluate(
    evidence: &PositionEvidence<'_, '_>,
    scan: &TargetScan<'_>,
    settings: &ScanSettings<'_>,
    symbol: &Symbol,
    atr_strategy: bool,
    volume_conflict: bool,
    now: i64,
) -> Result<Protection, LedgerWriteError> {
    let watch = evidence.watch;
    let snapshot =
        evidence.history_snapshot(super::text(watch, "tencentCode")?, scan.history.domain)?;
    let history: HoldingHistory = snapshot
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| LedgerWriteError::HistoryChanged)?
        .unwrap_or_default();
    let basis = watch["positionBasisAt"]
        .as_str()
        .or(watch["positionOpenedAt"].as_str())
        .and_then(|time| parse_ledger_time(time).map(|parsed| (time, parsed.timestamp_millis())));
    let basis_date = basis
        .and_then(|(_, time)| shanghai_time(time))
        .map(|time| time.date_naive());
    if let Some(pause) = valuation_pause(watch, &history, &scan.quote, basis_date) {
        return Ok(Protection {
            pause: Some(pause.into()),
            ..Default::default()
        });
    }
    let checkpoint: ChandelierCheckpoint = serde_json::from_value(Value::Object(watch.clone()))
        .map_err(|_| LedgerWriteError::Invalid("吊灯检查点无法解析"))?;
    let revision = scan
        .history
        .revision
        .map(|revision| format!("{}:{revision}", scan.history.domain));
    let original_peak = HoldingPeak {
        price: watch["peakPrice"].as_f64(),
        entry_day: watch["entryDayPeak"].as_f64(),
        manual: watch["manualPeakPrice"].as_f64(),
        needs_review: truthy(&watch["peakNeedsReview"]),
    };
    let mut updated_peak = original_peak;
    let cost = watch["costPrice"].as_f64();
    if let Some(since) = basis_date.filter(|_| !volume_conflict) {
        let resuming = atr_strategy
            && basis.is_some_and(|(anchor, _)| checkpoint.is_current(anchor, revision.as_deref()))
            && history.raw.first().is_some_and(|first| {
                since < first.date
                    && checkpoint
                        .stop_last_finalized_date
                        .is_some_and(|date| date >= first.date)
            })
            && history
                .last_stock_rebase_date
                .is_none_or(|date| date <= since);
        let start = if resuming {
            checkpoint.stop_last_finalized_date.unwrap_or(since)
        } else {
            since
        };
        let peak = match verified_peaks(
            &history.raw,
            start,
            &scan.quote,
            symbol,
            settings.inputs.calendar,
        ) {
            Ok(value) => value,
            Err(day) => {
                return Ok(Protection {
                    pause: Some(format!("{day} 定稿日 K 价格超出核验范围，已暂停该标的判断")),
                    ..Default::default()
                });
            }
        };
        if let Some(mut peak) = peak {
            peak.complete &= !resuming;
            updated_peak.restore(cost, &peak);
        }
    }
    let price = scan.quote.price.unwrap_or_default();
    if !valid_price_bounds(
        symbol,
        scan.quote.date,
        scan.quote.previous_close,
        scan.quote.limit_down,
        scan.quote.limit_up,
        &[price],
    ) {
        return Ok(Protection {
            pause: Some("报价价格超出核验范围，已暂停该标的判断".into()),
            ..Default::default()
        });
    }
    let peak_candidate = if basis_date.is_some_and(|entry| entry < scan.quote.date) {
        admissible_high(&scan.quote, &history.raw, symbol).max(price)
    } else {
        price
    };
    let risk =
        (!volume_conflict && price > 0.0).then(|| updated_peak.risk(cost, price, peak_candidate));
    let entry_day = basis_date == Some(scan.quote.date);
    let entry_peak_for_stop = if entry_day {
        let price = if volume_conflict || updated_peak.needs_review {
            0.0
        } else {
            peak_candidate
        };
        Some(updated_peak.entry_day.unwrap_or_default().max(price))
    } else {
        updated_peak.entry_day
    };
    if !volume_conflict {
        updated_peak.observe(cost, peak_candidate, entry_day);
    }
    let chandelier = if atr_strategy {
        let calendar = settings.inputs.calendar;
        let market_dates = scan.analysis.position_calendar;
        let adjusted_latest = history.raw.last().zip(history.adjusted.last());
        let pending_basis = adjusted_latest.is_some_and(|(raw, adjusted)| {
            raw.date == adjusted.date
                && raw.date < scan.quote.date
                && (raw.close - adjusted.close).abs() > price_tick(symbol.kind) / 2.0 + 1e-8
        });
        let bars = if pending_basis {
            Vec::new()
        } else {
            protection_bars(
                &history.raw,
                &history.adjusted,
                market_dates,
                calendar,
                &history.verified_suspended_dates,
                &history.unverified_boundary_dates,
                symbol.kind,
            )
        };
        let input_mutated_at = checkpoint
            .stop_input_snapshot
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|snapshot| {
                parse_ledger_time(snapshot["mutatedAt"].as_str()?)
                    .map(|time| time.timestamp_millis())
            });
        evaluate_live_chandelier(LiveProtectionInput {
            cost: cost.unwrap_or_default(),
            shares: watch["holdingShares"].as_f64(),
            kind: symbol.kind,
            entry_day_peak: entry_peak_for_stop,
            peak_needs_review: updated_peak.needs_review,
            trimmed_once: truthy(&watch["trimmedOnce"]),
            basis,
            checkpoint: &checkpoint,
            input_mutated_at,
            history_revision: revision.as_deref(),
            bars: &bars,
            market_dates,
            calendar,
            costs: settings.inputs.costs,
            now,
        })
    } else {
        None
    };
    let write = HoldingScanWrite {
        peak: (original_peak != updated_peak).then_some(updated_peak),
        checkpoint: chandelier.as_ref().and_then(|state| state.persist.clone()),
    };
    Ok(Protection {
        chandelier,
        risk,
        write,
        pause: None,
    })
}

fn valuation_pause(
    watch: &LedgerRow,
    history: &HoldingHistory,
    quote: &ScanQuote<'_>,
    basis: Option<NaiveDate>,
) -> Option<&'static str> {
    if !watch["pendingValuationRebaseDate"].is_null()
        || history
            .last_stock_rebase_date
            .is_some_and(|date| date <= quote.date && basis.is_none_or(|basis| basis < date))
    {
        return Some("除权后待确认实际持仓股数与成本");
    }
    let opened = watch["positionOpenedAt"]
        .as_str()
        .and_then(parse_ledger_time)
        .and_then(|time| shanghai_time(time.timestamp_millis()))
        .map(|time| time.date_naive());
    history
        .last_price_basis_break
        .as_ref()
        .filter(|event| {
            event.date <= quote.date
                && opened.is_none_or(|date| date < event.date)
                && watch["positionBasisBreakKey"].as_str() != Some(&event.key)
        })
        .map(|_| "持仓后价格口径不连续，估值暂不可核验")
}

fn verified_peaks(
    bars: &[DailyBar],
    start: NaiveDate,
    quote: &ScanQuote<'_>,
    symbol: &Symbol,
    calendar: &finsoft_core::calendar::TradingCalendar,
) -> Result<Option<PeakEvidence>, NaiveDate> {
    let Some(first) = bars.first() else {
        return Ok(None);
    };
    let end = bars.last().unwrap().date;
    let complete = first.date <= start
        && end >= start
        && calendar
            .expected_dates(start, end)
            .into_iter()
            .all(|date| bars.binary_search_by_key(&date, |bar| bar.date).is_ok());
    let mut evidence = PeakEvidence {
        entry_day_high: None,
        high_after_entry: 0.0,
        complete,
    };
    for (index, bar) in bars.iter().enumerate() {
        if bar.date < start
            || bar.date > quote.date
            || bar.volume.is_none_or(|volume| volume <= 0.0)
            || bar.volume_conflict
        {
            continue;
        }
        let same_day = bar.date == quote.date;
        let mut previous = same_day
            .then_some(quote.previous_close)
            .flatten()
            .filter(|&value| value > 0.0)
            .or(bar.reference_prev_close);
        let lower = same_day
            .then_some(quote.limit_down)
            .flatten()
            .filter(|&value| value > 0.0)
            .or(bar.limit_down);
        let upper = same_day
            .then_some(quote.limit_up)
            .flatten()
            .filter(|&value| value > 0.0)
            .or(bar.limit_up);
        if previous.is_none() && (bar.date > start || bar.ex_right_previous_date.is_none()) {
            previous = index.checked_sub(1).map(|index| bars[index].close);
        }
        if previous.is_none_or(|v| v <= 0.0) && upper.is_none_or(|v| v <= 0.0) {
            if bar.date == start && !same_day {
                continue;
            }
            return Err(bar.date);
        }
        if !valid_price_bounds(
            symbol,
            bar.date,
            previous,
            lower,
            upper,
            &[bar.open, bar.close, bar.high, bar.low],
        ) || bar.high < bar.open.max(bar.close)
            || bar.low > bar.open.min(bar.close)
        {
            return Err(bar.date);
        }
        if same_day
            && quote.price.is_none_or(|price| {
                (price - bar.close).abs() > price_tick(symbol.kind) / 2.0 + 1e-8
            })
        {
            return Err(bar.date);
        }
        if bar.date == start {
            evidence.entry_day_high = Some(bar.high);
        } else {
            evidence.high_after_entry = evidence.high_after_entry.max(bar.high);
        }
    }
    Ok(Some(evidence))
}

fn admissible_high(quote: &ScanQuote<'_>, bars: &[DailyBar], symbol: &Symbol) -> f64 {
    if let Some(bar) = bars.last().filter(|bar| bar.date == quote.date) {
        return if bar
            .volume
            .is_some_and(|volume| volume > 0.0 && !bar.volume_conflict)
        {
            bar.high
        } else {
            0.0
        };
    }
    let current = quote.price.unwrap_or_default();
    quote
        .high
        .filter(|&high| {
            high >= current
                && (quote.previous_close.is_some_and(|close| close > 0.0)
                    || quote.limit_up.is_some_and(|price| price > 0.0))
                && valid_price_bounds(
                    symbol,
                    quote.date,
                    quote.previous_close,
                    quote.limit_down,
                    quote.limit_up,
                    &[current, high],
                )
        })
        .unwrap_or_default()
}

fn valid_price_bounds(
    symbol: &Symbol,
    date: NaiveDate,
    previous: Option<f64>,
    low: Option<f64>,
    high: Option<f64>,
    values: &[f64],
) -> bool {
    let epsilon = 1e-8;
    let (lower, upper) = exchange_limits(previous.unwrap_or_default(), symbol, date);
    let low = low.filter(|&price| price > 0.0).unwrap_or(lower);
    let high = high.filter(|&price| price > 0.0).unwrap_or(upper);
    low >= lower - epsilon
        && high <= upper + epsilon
        && low <= high
        && values.iter().copied().chain(previous).all(|value| {
            value.is_finite() && value > 0.0 && value >= low - epsilon && value <= high + epsilon
        })
}

pub(super) fn gap_reason(protection: &Protection) -> Option<String> {
    protection
        .chandelier
        .as_ref()
        .and_then(|state| state.gap_detected_at.zip(state.gap_reason))
        .map(|(date, reason)| format!("{date} {reason}"))
}

pub(super) fn exit_advice(state: &LiveChandelier) -> String {
    let stage = match state.stop_stage.as_deref() {
        Some("init") => "ATR初始硬止损",
        Some("breakeven") => "成本保护线",
        _ => "吊灯移动止盈",
    };
    let price = state.stop_effective_price.map_or_else(
        || "--".into(),
        |price| {
            if price < 10.0 {
                format!("{price:.3}")
            } else {
                format!("{price:.2}")
            }
        },
    );
    format!(
        "定稿收盘触发第9套{stage}（有效保护价 {price}，{}）",
        state.estimated_note
    )
}
