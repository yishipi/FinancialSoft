use chrono::{DateTime, Datelike, NaiveDate, SecondsFormat, Timelike, Weekday};
use finsoft_core::{
    calendar::{TradingCalendar, shanghai_time},
    exchange::{DailyBar, Kind},
    live_factors::original_price_breaks,
};
use finsoft_market::Instrument;
use finsoft_storage::{
    LedgerRow, LedgerWriteError, LedgerWriter, PositionEvidence, SHADOW_HISTORY_DOMAIN,
    ScorecardWrite,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const HORIZONS: [(usize, &str); 3] = [(1, "evalRet1d"), (3, "evalRet3d"), (5, "evalRet5d")];
const SCORECARD_BASE_BARS: usize = 260;
const SCORECARD_MAX_BARS: usize = 660;

/// 识别待评信号中缺少当前双源日 K 或信号基准日早于本地缓存起点的标的及所需窗口长度。
pub fn pending_scorecard_fetches(
    ledger: &mut LedgerWriter,
    calendar: &TradingCalendar,
    now: i64,
) -> Result<Vec<(Instrument, usize)>, LedgerWriteError> {
    let local = shanghai_time(now).ok_or(LedgerWriteError::Invalid("复盘时钟无效"))?;
    let after = local.hour() * 60 + local.minute() >= 905;
    let due = local
        .date_naive()
        .checked_sub_days(chrono::Days::new(if after { 1 } else { 2 }))
        .ok_or(LedgerWriteError::Invalid("复盘日期无效"))?;
    let through = calendar
        .latest_completed_date(now)
        .ok_or(LedgerWriteError::Invalid("定稿日期无效"))?;
    ledger.inspect_scorecard_pending(&due.to_string(), |evidence, pending| {
        if pending.is_empty() {
            return Ok(Vec::new());
        }
        let mut earliest_by_code: BTreeMap<String, (Instrument, NaiveDate)> = BTreeMap::new();
        let mut benchmark_earliest: Option<NaiveDate> = None;
        for row in &pending {
            let Some(base) = approx_signal_date(row) else {
                continue;
            };
            benchmark_earliest = Some(benchmark_earliest.map_or(base, |prev| prev.min(base)));
            let target = row["targetKey"].as_str().unwrap_or_default();
            let parsed = if target == "MARKET" {
                "sh000001".parse::<Instrument>()
            } else {
                target.parse::<Instrument>()
            };
            let Ok(instrument) = parsed else {
                continue;
            };
            let code = instrument.provider_code();
            earliest_by_code
                .entry(code)
                .and_modify(|(_, prev)| *prev = (*prev).min(base))
                .or_insert((instrument, base));
        }
        let mut needed = Vec::new();
        if let Some(earliest) = benchmark_earliest {
            let sh: Instrument = "sh000001".parse().expect("valid sh benchmark");
            if let Some(limit) = missing_window_limit(evidence, "sh000001", earliest, through, calendar)? {
                needed.push((sh, limit));
            }
        }
        for (code, (instrument, earliest)) in earliest_by_code {
            if code == "sh000001" {
                continue;
            }
            if let Some(limit) = missing_window_limit(evidence, &code, earliest, through, calendar)? {
                needed.push((instrument, limit));
            }
        }
        Ok(needed)
    })
}

fn missing_window_limit(
    evidence: &PositionEvidence<'_, '_>,
    code: &str,
    earliest: NaiveDate,
    through: NaiveDate,
    calendar: &TradingCalendar,
) -> Result<Option<usize>, LedgerWriteError> {
    if let Some(window) = load_window(evidence, code, through)?
        && window.raw.first().is_some_and(|first| first.date <= earliest)
    {
        return Ok(None);
    }
    let span = calendar.expected_dates(earliest, through).len() + 10;
    Ok(Some(span.clamp(SCORECARD_BASE_BARS, SCORECARD_MAX_BARS)))
}

fn approx_signal_date(row: &LedgerRow) -> Option<NaiveDate> {
    if let Some(levels) = parse_json(&row["levels"])
        && let Some(date) = levels["quoteDate"].as_str().and_then(|s| s.parse().ok())
    {
        return Some(date);
    }
    let recorded = DateTime::parse_from_rfc3339(row["capturedAt"].as_str()?).ok()?;
    let market_time = shanghai_time(recorded.timestamp_millis())?;
    let day = market_time.date_naive();
    if !matches!(market_time.weekday(), Weekday::Sat | Weekday::Sun)
        && market_time.hour() * 60 + market_time.minute() < 570
    {
        day.checked_sub_days(chrono::Days::new(1))
    } else {
        Some(day)
    }
}

/// 只使用已发布且覆盖到最新收盘日的双源历史评估原价收益，缺柱或跨口径保留待核验标志。
pub fn evaluate_cached_scorecard(
    ledger: &mut LedgerWriter,
    calendar: &TradingCalendar,
    now: i64,
) -> Result<Vec<String>, LedgerWriteError> {
    let local = shanghai_time(now).ok_or(LedgerWriteError::Invalid("复盘时钟无效"))?;
    let after = local.hour() * 60 + local.minute() >= 905;
    let due = local
        .date_naive()
        .checked_sub_days(chrono::Days::new(if after { 1 } else { 2 }))
        .ok_or(LedgerWriteError::Invalid("复盘日期无效"))?;
    let through = calendar
        .latest_completed_date(now)
        .ok_or(LedgerWriteError::Invalid("定稿日期无效"))?;
    let time = local.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true);
    ledger.evaluate_scorecard(&due.to_string(), &time, |evidence, pending| {
        if pending.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        let Some(benchmark) = load_window(evidence, "sh000001", through)? else {
            return Ok((vec!["缺少已核验的上证日 K，复盘暂缓".into()], Vec::new()));
        };
        let index_dates: Vec<_> = benchmark.raw.iter().map(|bar| bar.date).collect();
        let mut issues = Vec::new();
        let mut updates = Vec::new();
        let mut missing = BTreeSet::new();
        let mut windows = BTreeMap::new();
        for row in pending {
            let target = row["targetKey"].as_str().unwrap_or_default();
            let symbol = if target == "MARKET" {
                "sh000001".parse::<Instrument>()
            } else {
                target.parse::<Instrument>()
            };
            let Ok(symbol) = symbol else {
                continue;
            };
            let code = symbol.provider_code();
            if !windows.contains_key(&code) {
                let loaded = if code == "sh000001" {
                    Some(benchmark.clone())
                } else {
                    load_window(evidence, &code, through)?
                };
                let available = loaded.map(|window| {
                    let breaks = original_price_breaks(
                        &window.raw,
                        &window.adjusted,
                        calendar,
                        symbol.kind(),
                    );
                    (window, breaks)
                });
                windows.insert(code.clone(), available);
            }
            let Some((window, breaks)) = windows[&code].as_ref() else {
                if missing.insert(code) {
                    issues.push(format!(
                        "{} 缺少当前双源日 K，复盘暂缓",
                        row["targetName"].as_str().unwrap_or(target)
                    ));
                }
                continue;
            };
            if let Some(update) =
                evaluate_signal(&row, window, breaks, &index_dates, calendar, symbol.kind())
            {
                updates.push(update);
            }
        }
        Ok((issues, updates))
    })
}

#[derive(Clone, Deserialize)]
struct Window {
    raw: Vec<DailyBar>,
    adjusted: Vec<DailyBar>,
}

fn load_window(
    evidence: &PositionEvidence<'_, '_>,
    code: &str,
    through: NaiveDate,
) -> Result<Option<Window>, LedgerWriteError> {
    let Some(history) = evidence.history(code)? else {
        return Ok(None);
    };
    if history.price_dispute
        || !history.valid
        || history.domain != SHADOW_HISTORY_DOMAIN
        || history.finalized_sources < 2
        || history.last_date.as_deref() != Some(&through.to_string())
        || history.finalized_date != history.last_date
    {
        return Ok(None);
    }
    evidence
        .history_snapshot(code, SHADOW_HISTORY_DOMAIN)?
        .map(|raw| {
            serde_json::from_str(&raw)
                .map_err(|_| LedgerWriteError::Invalid("复盘定稿日 K 无法读取"))
        })
        .transpose()
}

fn evaluate_signal(
    row: &LedgerRow,
    window: &Window,
    breaks: &BTreeSet<NaiveDate>,
    index_dates: &[NaiveDate],
    calendar: &TradingCalendar,
    kind: Kind,
) -> Option<ScorecardWrite> {
    let price = row["price"]
        .as_f64()
        .filter(|value| value.is_finite() && *value > 0.0)?;
    let levels = parse_json(&row["levels"]);
    let base = levels
        .as_ref()
        .and_then(|value| value["quoteDate"].as_str()?.parse().ok())
        .or_else(|| {
            let recorded = DateTime::parse_from_rfc3339(row["capturedAt"].as_str()?).ok()?;
            let market_time = shanghai_time(recorded.timestamp_millis())?;
            let recorded_day = market_time.date_naive();
            let before_open = !matches!(market_time.weekday(), Weekday::Sat | Weekday::Sun)
                && market_time.hour() * 60 + market_time.minute() < 570;
            index_dates
                .iter()
                .copied()
                .take_while(|&day| day < recorded_day || (!before_open && day == recorded_day))
                .last()
        })?;
    let start = index_dates.binary_search(&base).ok()?;
    if base < window.raw.first()?.date || base > window.raw.last()?.date {
        return None;
    }
    let before = parse_json(&row["evaluationEvidence"]);
    let mut proof = before
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let prior = HORIZONS.map(|(_, key)| row[key].as_f64());
    let mut returns = prior;
    for (i, (offset, key)) in HORIZONS.into_iter().enumerate() {
        let Some(dates) = index_dates.get(start..=start + offset) else {
            continue;
        };
        let end = *dates.last()?;
        let issue = calendar.expected_dates(base, end) != dates
            || breaks
                .range((
                    std::ops::Bound::Excluded(base),
                    std::ops::Bound::Included(end),
                ))
                .next()
                .is_some();
        let paired = dates.iter().all(|date| {
            find(&window.raw, *date).is_some()
                && (kind == Kind::Index || find(&window.adjusted, *date).is_some())
        });
        if !issue && paired {
            let value = (find(&window.raw, end)?.close / price - 1.0) * 100.0;
            returns[i] = value
                .is_finite()
                .then(|| finsoft_core::decimal_round(value, 2));
            proof.insert(key.into(), json!({"baseDate":base,"endDate":end}));
        } else {
            returns[i] = None;
            proof.insert(
                key.into(),
                json!({"baseDate":base,"endDate":end,"pending":true}),
            );
        }
    }
    let evidence = (!proof.is_empty()).then_some(Value::Object(proof));
    if returns == prior && evidence == before {
        return None;
    }
    Some(ScorecardWrite {
        signal_id: row["id"].as_str()?.to_owned(),
        returns,
        evidence,
    })
}

fn find(bars: &[DailyBar], date: NaiveDate) -> Option<&DailyBar> {
    bars.binary_search_by_key(&date, |bar| bar.date)
        .ok()
        .map(|i| &bars[i])
}
fn parse_json(value: &Value) -> Option<Value> {
    value
        .as_str()
        .and_then(|text| serde_json::from_str(text).ok())
}
