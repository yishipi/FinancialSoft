use crate::{
    prefill::signal_quote_current,
    scan::{
        ScanSettings, ScanTrigger,
        evidence::select_archive,
        observed::{change_pct, save_disputes, verified_window},
    },
};
use chrono::{DateTime, SecondsFormat};
use finsoft_core::{
    exchange::core_index_secids,
    market_factors::{MarketFactors, score_market},
    short_term::{ShortQuote, analyze_market},
};
use finsoft_market::{MarketBreadth, MarketOverview, Observation, Pause, Quote, QuoteStatus};
use finsoft_storage::{
    LedgerWriteError, LedgerWriter, MarketSnapshotWrite, PositionEvidence, SHADOW_HISTORY_DOMAIN,
    SignalWrite, TargetScanPause,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

/// 一轮大盘发布携带上证的双源定稿与实际参与评分的独立观测。
pub struct MarketScan<'a> {
    pub id: &'a str,
    pub session: &'a str,
    pub phase: &'a str,
    pub decision_key: &'a str,
    pub observation: &'a Observation,
    pub overview: &'a MarketOverview,
    pub trigger: ScanTrigger,
}

#[derive(Debug, PartialEq)]
pub enum MarketScanOutcome {
    Published,
    Paused,
    Retained,
}

/// 按 Node 的决策维度与行情顺序发布同一份大盘信号和快照。
pub fn publish_market_scan(
    ledger: &mut LedgerWriter,
    scan: MarketScan<'_>,
    settings: &ScanSettings<'_>,
    clock: impl Fn() -> i64,
) -> Result<MarketScanOutcome, LedgerWriteError> {
    if scan.observation.instrument.provider_code() != "sh000001"
        || settings.inputs.source_domain != SHADOW_HISTORY_DOMAIN
        || scan.decision_key.is_empty()
        || scan.decision_key != settings.inputs.decision_key
        || !settings.thresholds.valid()
    {
        return Err(LedgerWriteError::Invalid("大盘扫描缺少有效基准或设置凭证"));
    }
    ledger.record_market_scan(|evidence| evaluate_market(evidence, &scan, settings, &clock))
}

fn evaluate_market(
    evidence: &PositionEvidence<'_, '_>,
    scan: &MarketScan<'_>,
    settings: &ScanSettings<'_>,
    clock: &impl Fn() -> i64,
) -> Result<(MarketScanOutcome, MarketSnapshotWrite), LedgerWriteError> {
    let now = clock();
    let pause = |reason: &str| {
        (
            MarketScanOutcome::Paused,
            MarketSnapshotWrite::Pause(TargetScanPause {
                reason: reason.into(),
                verification_required: scan.observation.pause == Some(Pause::VerificationRequired),
                started_at: scan.observation.started_at as f64,
            }),
        )
    };
    let Some((window, bars)) =
        verified_window(scan.observation, "sh000001", "MARKET", settings, now)
    else {
        save_disputes(evidence, scan.observation, "sh000001")?;
        return Ok(pause("上证报价或定稿日 K 未通过核验"));
    };
    let Some((mut signal, mut payload)) = build_signal(scan, settings, &window, &bars, now) else {
        return Ok(pause("大盘评分依赖的行情已过期或未核验，请重新扫盘"));
    };
    let previous = evidence.scan_snapshot("MARKET")?;
    let market = evidence.latest_market_payload()?;
    let old = previous.as_ref().and_then(|row| row["levels"].as_str());
    let old = old
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|_| LedgerWriteError::Invalid("大盘快照凭证无效"))?;
    if old
        .iter()
        .chain(market.iter().map(|payload| &payload["signal"]["levels"]))
        .any(|old| older_observation(&signal.levels, old))
    {
        return Ok((MarketScanOutcome::Retained, MarketSnapshotWrite::Retain));
    }
    let recorded = clock();
    if !signal_quote_current(
        &Value::Object(signal.levels.clone()),
        signal.price,
        recorded,
        settings.inputs.calendar,
    ) || settings.inputs.calendar.latest_completed_date(recorded)
        != window.raw.last().map(|bar| bar.date)
    {
        return Ok(pause("大盘评分依赖的行情已过期或定稿日期已更新"));
    }
    if !evidence.publish_shadow_benchmark(&window)? {
        return Ok(pause("上证日 K 版本有待核验的争议"));
    }
    let archive = select_archive(
        evidence,
        scan.trigger,
        previous.as_ref(),
        &mut signal,
        scan.overview.captured_at,
    )?;
    let summary = format!(
        "上证 {}（{:+.2}%），综合评分 {}（{}）",
        signal.price.unwrap(),
        signal.pct_change.unwrap(),
        signal.score,
        signal.action_label
    );
    payload["signal"] = market_payload_signal(&signal, &summary);
    Ok((
        MarketScanOutcome::Published,
        MarketSnapshotWrite::Publish {
            id: scan.id.into(),
            signal: Box::new(signal),
            archive,
            phase: scan.phase.into(),
            summary,
            payload,
        },
    ))
}

fn market_payload_signal(signal: &SignalWrite, summary: &str) -> Value {
    json!({
        "id": signal.id, "targetKey": "MARKET", "targetName": signal.target_name,
        "capturedAt": signal.captured_at, "price": signal.price, "pctChange": signal.pct_change,
        "score": signal.score, "action": signal.action, "actionLabel": signal.action_label,
        "confidence": signal.confidence, "dimensions": signal.dimensions, "levels": signal.levels,
        "shortTerm": signal.short_term, "reasons": signal.reasons, "risks": signal.risks, "summary": summary,
    })
}

fn older_observation(new: &Map<String, Value>, prior: &Value) -> bool {
    let Some(old_date) = prior["quoteDate"].as_str() else {
        return false;
    };
    let date = new["quoteDate"].as_str().unwrap();
    if date != old_date {
        return date < old_date;
    }
    let (old_final, new_final) = (
        prior["marketHistoryLastDate"] == date,
        new["marketHistoryLastDate"] == date,
    );
    if old_final != new_final {
        return old_final;
    }
    let (old_revision, new_revision) = (
        prior["marketHistoryRevision"].as_i64(),
        new["marketHistoryRevision"].as_i64(),
    );
    if old_revision
        .zip(new_revision)
        .is_some_and(|(old, new)| old != new)
    {
        return new_revision < old_revision;
    }
    let new_stamp = new["quoteObservedAt"].as_i64();
    let old_stamp = prior["quoteObservedAt"].as_i64();
    new_stamp < old_stamp
        || (new_stamp == old_stamp
            && new["scanSession"] == prior["scanSession"]
            && new["scanStartedAt"].as_f64() < prior["scanStartedAt"].as_f64())
}

fn build_signal(
    scan: &MarketScan<'_>,
    settings: &ScanSettings<'_>,
    window: &finsoft_storage::ShadowMarketWindow<'_>,
    bars: &[finsoft_core::exchange::DailyBar],
    now: i64,
) -> Option<(SignalWrite, Value)> {
    let overview = scan.overview;
    let calendar = settings.inputs.calendar;
    let sh = scan.observation.quote.as_ref()?;
    let aligned = scan.observation.aligned_prices.as_ref()?;
    let date = aligned.date;
    if !overview.benchmark_ready
        || overview.captured_at < scan.observation.captured_at
        || overview.captured_at > now.saturating_add(60_000)
    {
        return None;
    }
    let mut index_ids = BTreeSet::new();
    let mut indices = Vec::new();
    let mut dependencies = Vec::new();
    let mut changes = Vec::new();
    let mut sh_change = None;
    for index in &overview.indices {
        let quote = &index.quote;
        let secid = quote.instrument.secid();
        if !core_index_secids().contains(&secid)
            || !index_ids.insert(secid.clone())
            || !index.aligned
            || index.quote_status != QuoteStatus::Current
            || quote.status(now, calendar) != QuoteStatus::Current
            || quote.quote_date != Some(date)
        {
            return None;
        }
        let price = if secid == "1.000001" {
            if quote.observed_at != sh.observed_at
                || quote.prev_close != sh.prev_close
                || quote.price != sh.price
            {
                return None;
            }
            aligned.close
        } else {
            quote.price
        };
        let pct = change_pct(Some(price), Some(quote.prev_close))?;
        if secid == "1.000001" {
            sh_change = Some(pct);
        }
        changes.push(pct);
        dependencies.push(quote_credential(quote, price));
        indices.push(json!({"secid":secid,"code":quote.instrument.code(),"name":quote.name,"price":price,
            "pctChange":pct,"amount":quote.amount,"quoteDate":date,"quoteObservedAt":quote.observed_at,"quoteUnverified":false}));
    }
    let sh_change = sh_change?;
    let breadth = |value: &Option<MarketBreadth>| -> Option<Option<Value>> {
        let Some(value) = value else {
            return Some(None);
        };
        if value.quote_date != date
            || !finsoft_market::quote_observation_current(
                value.price,
                value.quote_date,
                value.observed_at,
                now,
                calendar,
            )
        {
            return None;
        }
        Some(Some(
            json!({"price":value.price,"quoteDate":date,"quoteObservedAt":value.observed_at,
            "upCount":value.up_count,"downCount":value.down_count,"flatCount":value.flat_count}),
        ))
    };
    let (breadth_sh, breadth_sz) = (
        breadth(&overview.breadth.sh)?,
        breadth(&overview.breadth.sz)?,
    );
    let (up, down, flat) = match (&overview.breadth.sh, &overview.breadth.sz) {
        (Some(sh), Some(sz)) => (
            Some(sh.up_count.checked_add(sz.up_count)?),
            Some(sh.down_count.checked_add(sz.down_count)?),
            Some(sh.flat_count.checked_add(sz.flat_count)?),
        ),
        _ => (None, None, None),
    };
    let up_ratio = up.zip(down).and_then(|(up, down)| {
        let sum = up.checked_add(down)?;
        (sum > 0).then(|| (up as f64 / sum as f64 * 10_000.0).round() / 100.0)
    });
    if up_ratio.is_some() {
        dependencies.extend(breadth_sh.iter().chain(&breadth_sz).cloned());
    }
    for index in &mut indices {
        index["breadthQuote"] = match index["secid"].as_str() {
            Some("1.000001") => breadth_sh.clone(),
            Some("0.399001") => breadth_sz.clone(),
            _ => None,
        }
        .unwrap_or(Value::Null);
    }
    let amount = |secid: &str| {
        indices
            .iter()
            .find(|idx| idx["secid"] == secid)?
            .get("amount")?
            .as_f64()
            .filter(|&value| value > 0.0)
    };
    let total = amount("1.000001")
        .zip(amount("0.399001"))
        .map(|(sh, sz)| sh + sz)
        .filter(|x| x.is_finite());
    let sectors_top: Vec<(f64, f64)> = overview
        .top_sectors
        .iter()
        .map(|s| (s.pct_change.unwrap_or(0.0), s.main_net_inflow))
        .collect();
    let sectors_bottom: Vec<f64> = overview
        .bottom_sectors
        .iter()
        .map(|s| s.pct_change.unwrap_or(0.0))
        .collect();
    let scored = score_market(MarketFactors {
        bars,
        index_changes: &changes,
        sh_change,
        breadth_up_ratio: up_ratio,
        total_amount: total,
        sectors_top: &sectors_top,
        sectors_bottom: &sectors_bottom,
        captured_at: overview.captured_at,
        date,
    });
    let short = analyze_market(
        bars,
        &ShortQuote {
            date,
            price: Some(aligned.close),
            open: Some(aligned.open),
            high: Some(aligned.high),
            low: Some(aligned.low),
            previous: Some(sh.prev_close),
            pct_change: Some(sh_change),
            volume_ratio: sh.volume_ratio,
        },
    );
    let action = settings.thresholds.action(scored.score);
    let dimensions:Vec<_>=[("trend","指数趋势技术面",30),("breadth","市场广度与情绪",30),
        ("volume","两市成交量能",20),("sector","行业板块资金",20)].into_iter().zip(scored.dimensions)
        .map(|((key,label,weight),score)|json!({"key":key,"label":label,"weight":weight,"score":score})).collect();
    let levels = json!({"quoteDate":date,"quoteObservedAt":sh.observed_at,"quoteUnverified":false,
        "marketHistoryRevision": window.revision,"marketHistoryLastDate":window.raw.last()?.date,
        "quoteDependencies":dependencies,"decisionSettingsKey":scan.decision_key,"scanSession":scan.session,
        "scanStartedAt":scan.observation.started_at,"ma20":scored.ma20});
    let signal = SignalWrite {
        id: scan.id.into(),
        target_key: "MARKET".into(),
        target_name: "A股大盘全景".into(),
        target_kind: "market".into(),
        captured_at: DateTime::from_timestamp_millis(overview.captured_at)?
            .to_rfc3339_opts(SecondsFormat::Millis, true),
        price: Some(aligned.close),
        pct_change: Some(sh_change),
        score: scored.score,
        action: action.name().into(),
        action_label: action.label().into(),
        confidence: scored.confidence,
        dimensions: Value::Array(dimensions),
        reasons: Vec::new(),
        risks: Vec::new(),
        levels: levels.as_object()?.clone(),
        short_term: Some(short),
    };
    Some((
        signal,
        json!({"marketDate":date,"quoteUnverified":false,"indices":indices,"totalAmount":total,"sectorQuoteVerified":false,
        "topSectors":overview.top_sectors,"bottomSectors":overview.bottom_sectors,
        "breadth":{"coverage":{"sh":breadth_sh.is_some(),"sz":breadth_sz.is_some()},"upCount":up,"downCount":down,
            "flatCount":flat,"totalCount":up.zip(down).zip(flat).and_then(|((up,down),flat)| up.checked_add(down)?.checked_add(flat)),"upRatio":up_ratio}}),
    ))
}

fn quote_credential(quote: &Quote, price: f64) -> Value {
    json!({"price":price,"quoteDate":quote.quote_date,"quoteObservedAt":quote.observed_at,"quoteUnverified":false})
}
