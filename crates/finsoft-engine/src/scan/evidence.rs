use super::{ScanSettings, ScanTrigger, TargetScan, require_history, text};
use crate::position::parse_ledger_time;
use crate::prefill::{
    HistoryDependencies, legacy_market_dependencies, legacy_market_dependencies_current,
    signal_quote_current, stored_quote_current,
};
use finsoft_market::quote_observation_current;
use finsoft_storage::{LedgerRow, LedgerWriteError, PositionEvidence, SignalWrite};
use serde_json::Value;

const MARKET_QUOTE_PAUSED: &str = "大盘评分依赖的行情已过期或未核验，请重新扫盘";
const MARKET_HISTORY_PAUSED: &str = "大盘日 K 已更新或失效，请重新扫盘";

/// 自动扫描只在动作、决策版本变化或距归档满半小时时新增历史。
pub(crate) fn select_archive(
    evidence: &PositionEvidence<'_, '_>,
    trigger: ScanTrigger,
    previous: Option<&LedgerRow>,
    signal: &mut SignalWrite,
    captured_at: i64,
) -> Result<bool, LedgerWriteError> {
    let Some(previous) = previous.filter(|_| trigger == ScanTrigger::Periodic) else {
        return Ok(true);
    };
    let observed: Value = serde_json::from_str(previous["levels"].as_str().unwrap_or("{}"))
        .map_err(|_| LedgerWriteError::Invalid("实时快照凭证无效"))?;
    if previous["action"] != signal.action
        || ["watchId", "decisionRevision", "decisionSettingsKey"]
            .into_iter()
            .any(|field| observed.get(field) != signal.levels.get(field))
    {
        return Ok(true);
    }
    let slot = text(previous, "signalId")?;
    let (last_archive, slot_in_archive) = evidence.archive_evidence(&signal.target_key, slot)?;
    let Some(last_archive) = last_archive.as_deref().and_then(parse_ledger_time) else {
        return Ok(true);
    };
    if captured_at.saturating_sub(last_archive.timestamp_millis()) >= 30 * 60_000 {
        return Ok(true);
    }
    if !slot_in_archive {
        signal.id = slot.into();
    }
    Ok(false)
}

pub(super) fn dependencies_current(
    quotes: &[Value],
    now: i64,
    settings: &ScanSettings<'_>,
) -> bool {
    quotes.iter().all(|quote| {
        stored_quote_current(
            quote,
            quote["price"].as_f64(),
            now,
            settings.inputs.calendar,
        )
    })
}

pub(super) struct MarketInput {
    pub(super) score: Option<u8>,
    pub(super) change: Option<f64>,
    pub(super) action: Option<String>,
    pub(super) price: Option<f64>,
    pub(super) levels: Value,
    pub(super) quotes: Vec<Value>,
}

pub(super) fn market_input(
    deps: &HistoryDependencies<'_, '_, '_>,
    scan: &TargetScan<'_>,
    now: i64,
) -> Result<Result<Option<MarketInput>, String>, LedgerWriteError> {
    if let Some(reason) = deps.evidence.scan_pause("MARKET")? {
        return Ok(Err(reason));
    }
    let Some(payload) = deps.evidence.latest_market_payload()? else {
        return Ok(Ok(None));
    };
    let signal = &payload["signal"];
    if signal.is_null() {
        return Ok(Ok(None));
    }
    let levels = &signal["levels"];
    if let Some(reason) = levels["dataPausedReason"]
        .as_str()
        .filter(|reason| !reason.is_empty())
    {
        return Ok(Err(reason.into()));
    }
    let calendar = deps.settings.calendar;
    let price = signal["price"].as_f64();
    if !signal_quote_current(levels, price, now, calendar)
        || (levels["quoteDependencies"].is_null()
            && !legacy_market_dependencies_current(&payload, now, calendar))
    {
        return Ok(Err(MARKET_QUOTE_PAUSED.into()));
    }
    match deps.accept_signal("sh000001", levels) {
        Ok(()) => {}
        Err(LedgerWriteError::PrefillExpired) => return Ok(Err(MARKET_HISTORY_PAUSED.into())),
        Err(error) => return Err(error),
    }
    if levels["decisionSettingsKey"] != scan.decision_key
        || levels["quoteDate"] != scan.quote.date.to_string()
        || !stored_quote_current(levels, price, scan.captured_at, calendar)
    {
        return Ok(Ok(None));
    }
    let quotes = levels["quoteDependencies"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| legacy_market_dependencies(&payload));
    Ok(Ok(Some(MarketInput {
        score: signal["score"]
            .as_u64()
            .and_then(|score| u8::try_from(score).ok())
            .filter(|&score| score <= 100),
        change: signal["pctChange"].as_f64(),
        action: signal["action"].as_str().map(str::to_owned),
        price,
        levels: levels.clone(),
        quotes,
    })))
}

pub(super) fn accept_observation(
    scan: &TargetScan<'_>,
    levels: &Value,
    previous: &LedgerRow,
    deps: &HistoryDependencies<'_, '_, '_>,
    now: i64,
    local_pause: &str,
) -> Result<bool, LedgerWriteError> {
    let prior: Value = serde_json::from_str(previous["levels"].as_str().unwrap_or(""))
        .map_err(|_| LedgerWriteError::Invalid("实时快照凭证无效"))?;
    let date = levels["quoteDate"].as_str().unwrap();
    let old_date = prior["quoteDate"].as_str();
    if let Some(old) = old_date.filter(|&old| old != date) {
        return Ok(date > old);
    }
    let observed = scan.quote.observed_at;
    let old_observed = prior["quoteObservedAt"].as_i64();
    if old_observed.is_some() && observed.is_none() {
        return Ok(false);
    }
    if old_date == Some(date) && scan.history.last.is_some() {
        let finalized = levels["marketHistoryLastDate"] == date;
        let old_finalized = prior["marketHistoryLastDate"] == date;
        if old_finalized && !finalized {
            return Ok(false);
        }
        if let Some((new, old)) = scan
            .history
            .revision
            .zip(prior["marketHistoryRevision"].as_i64())
        {
            if new != old {
                let quote = &scan.quote;
                let current = !quote.unverified
                    && quote.price.zip(observed).is_some_and(|(price, time)| {
                        quote_observation_current(
                            price,
                            quote.date,
                            time,
                            now,
                            deps.settings.calendar,
                        )
                    });
                if new < old
                    || !local_pause.is_empty()
                    || !current
                    || !scan.quote_dependencies.iter().all(|quote| {
                        stored_quote_current(
                            quote,
                            quote["price"].as_f64(),
                            now,
                            deps.settings.calendar,
                        )
                    })
                {
                    return Ok(false);
                }
                return match require_history(
                    scan,
                    deps,
                    text(deps.evidence.watch, "tencentCode")?,
                    levels,
                ) {
                    Ok(()) => Ok(true),
                    Err(LedgerWriteError::HistoryChanged) => Ok(false),
                    Err(error) => Err(error),
                };
            }
        }
        if finalized != old_finalized {
            return Ok(finalized);
        }
    }
    if let Some((new, old)) = observed.zip(old_observed) {
        if new != old {
            return Ok(new > old);
        }
    }
    if !scan.session.is_empty() && prior["scanSession"] != scan.session {
        return Ok(true);
    }
    let old_order = prior["scanStartedAt"].as_f64().or_else(|| {
        previous["capturedAt"]
            .as_str()
            .and_then(parse_ledger_time)
            .map(|time| time.timestamp_millis() as f64)
    });
    let order = if scan.session.is_empty() && scan.started_at == 0.0 {
        scan.captured_at as f64
    } else {
        scan.started_at
    };
    Ok(old_order.is_none_or(|old| order >= old))
}
