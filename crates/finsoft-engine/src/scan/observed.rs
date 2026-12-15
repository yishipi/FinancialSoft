use super::{
    PreparedTarget, ScanHistory, ScanOutcome, ScanQuote, ScanSettings, ScanTrigger, TargetScan,
    evaluate, no_signal,
};
use finsoft_core::exchange::DailyBar;
use finsoft_market::{
    Collector, FundFlow, HistoryCheckpoint, HistoryDisputes, HistoryVersion, Instrument,
    Observation, Pause, QuoteStatus, Vendor,
};
use finsoft_storage::{
    LedgerWriteError, LedgerWriter, SHADOW_HISTORY_DOMAIN, ShadowHistoryBase, ShadowMarketWindow,
    WatchVersion,
};
use serde_json::Value;

/// 同步读取本账本已发布的定稿窗口与历史争议检查点。
pub fn load_shadow_checkpoint(
    ledger: &LedgerWriter,
    symbol: &Instrument,
    limit: usize,
) -> Result<Option<HistoryCheckpoint>, LedgerWriteError> {
    let code = symbol.provider_code();
    let mut checkpoint = ledger
        .shadow_market_snapshot(&code)?
        .map(|raw| load_checkpoint(&raw, &code, limit))
        .transpose()?;
    if let Some(checkpoint) = checkpoint.as_mut() {
        for (date, mode) in ledger.shadow_market_disputes(&code)? {
            let date = date
                .parse()
                .map_err(|_| LedgerWriteError::Invalid("历史争议日期无效"))?;
            if mode == "raw" {
                checkpoint.pending.raw_dates.insert(date);
            } else if mode == "qfq" {
                checkpoint.pending.adjusted_dates.insert(date);
            }
        }
    }
    Ok(checkpoint)
}

/// 通过真实原生行情模块采集，沿用本账本已核验的定稿窗口处理下一次采集。
pub fn collect_shadow_observation<'a>(
    ledger: &LedgerWriter,
    collector: &'a Collector,
    symbol: Instrument,
    limit: usize,
) -> impl std::future::Future<Output = Result<Observation, LedgerWriteError>> + Send + 'a {
    let checkpoint = load_shadow_checkpoint(ledger, &symbol, limit);
    async move {
        let checkpoint = checkpoint?;
        collector
            .observe_since(symbol, limit, checkpoint.as_ref())
            .await
            .map_err(LedgerWriteError::Invalid)
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishedHistory {
    price_revision: u64,
    raw: Vec<DailyBar>,
    adjusted: Vec<DailyBar>,
    finalized_vendors: Vec<Vendor>,
}

fn load_checkpoint(
    raw: &str,
    code: &str,
    limit: usize,
) -> Result<HistoryCheckpoint, LedgerWriteError> {
    let invalid = LedgerWriteError::Invalid("影子历史检查点无效或采集窗口长度已变更");
    let history: PublishedHistory = serde_json::from_str(raw).map_err(|_| invalid)?;
    let (first, last) = history
        .raw
        .first()
        .zip(history.raw.last())
        .filter(|_| history.raw.len() == limit)
        .ok_or(LedgerWriteError::Invalid("影子行情窗口长度已变更"))?;
    Ok(HistoryCheckpoint {
        version: HistoryVersion {
            instrument: code.to_owned(),
            first_date: first.date,
            finalized_through: last.date,
            price_revision: history.price_revision,
        },
        raw: history.raw,
        adjusted: history.adjusted,
        final_proof: history.finalized_vendors,
        pending: HistoryDisputes::default(),
    })
}

/// 定时任务的自选凭证与独立采集的辅助证据。个股盘口及日 K 由行情观测提供。
pub struct ObservedTarget<'a> {
    pub watch: &'a WatchVersion,
    pub id: &'a str,
    pub session: &'a str,
    pub decision_key: &'a str,
    pub trigger: ScanTrigger,
    pub observation: &'a Observation,
    pub analysis: PreparedTarget<'a>,
    pub quote_dependencies: Vec<Value>,
    pub fund_flow: Option<&'a FundFlow>,
}

/// 仅供隔离账本使用。拿到写锁后同时复验报价、发布定稿和提交本轮信号。
pub fn record_observed_target(
    ledger: &mut LedgerWriter,
    target: ObservedTarget<'_>,
    settings: &ScanSettings<'_>,
    clock: impl Fn() -> i64,
) -> Result<ScanOutcome, LedgerWriteError> {
    if settings.inputs.source_domain != SHADOW_HISTORY_DOMAIN {
        return Err(LedgerWriteError::Invalid("此入口只用于 Rust 影子账本"));
    }
    if target.decision_key.is_empty() || target.decision_key != settings.inputs.decision_key {
        return Err(LedgerWriteError::WatchChanged);
    }
    if !settings.thresholds.valid() {
        return Err(LedgerWriteError::Invalid("评分阈值无效"));
    }
    let observation = target.observation;
    let symbol = observation.instrument.provider_code();
    let secid = observation.instrument.secid();
    ledger.record_target_scan(target.watch, |evidence| {
        if evidence.watch["secid"] != observation.instrument.secid()
            || evidence.watch["tencentCode"] != symbol
        {
            return Err(LedgerWriteError::Invalid("原生行情与自选标的身份不一致"));
        }
        let now = clock();
        let mut scan = TargetScan {
            watch: target.watch,
            id: target.id,
            session: target.session,
            started_at: observation.started_at as f64,
            captured_at: observation.captured_at,
            decision_key: target.decision_key,
            trigger: target.trigger,
            quote: scan_quote(observation),
            history: ScanHistory {
                revision: None,
                last: None,
                domain: SHADOW_HISTORY_DOMAIN,
                aligned: false,
                daily_error: None,
                valuation_pause: None,
                position_basis_unverified: false,
            },
            quote_dependencies: target.quote_dependencies,
            verification_required: observation.pause == Some(Pause::VerificationRequired),
            analysis: target.analysis,
        };
        let Some((window, mut daily)) =
            verified_window(observation, &symbol, &secid, settings, now)
        else {
            save_disputes(evidence, observation, &symbol)?;
            return Ok(pause_scan(&scan, pause_reason(observation.pause)));
        };
        if !evidence.publish_shadow_window(&window)? {
            return Ok(pause_scan(
                &scan,
                "影子日 K 有历史更正或未解决的争议，暂停扫盘",
            ));
        }
        let last = window.raw.last().unwrap();
        scan.history.revision = Some(window.revision);
        scan.history.last = Some(last.date);
        scan.history.aligned = true;
        if last.date == scan.quote.date {
            scan.quote.open = Some(last.open);
            scan.quote.high = Some(last.high);
            scan.quote.low = Some(last.low);
            scan.quote.price = Some(last.close);
            scan.quote.volume = last.volume;
            scan.quote.change = change_pct(scan.quote.price, scan.quote.previous_close);
        }
        if let Some((flow, price)) =
            target
                .fund_flow
                .zip(scan.quote.price)
                .filter(|(flow, price)| {
                    flow.instrument == observation.instrument
                        && flow.quote_date == scan.quote.date
                        && flow.main_net_inflow.is_finite()
                        && finsoft_market::quote_observation_current(
                            *price,
                            flow.quote_date,
                            flow.observed_at,
                            now,
                            settings.inputs.calendar,
                        )
                })
        {
            scan.quote.main_inflow = Some(flow.main_net_inflow);
            scan.quote.main_ratio = observation
                .quote
                .as_ref()
                .and_then(|quote| quote.amount)
                .filter(|&amount| amount > 0.0)
                .map(|amount| (flow.main_net_inflow / amount * 10_000.0).round() / 100.0);
            scan.quote_dependencies.push(
                serde_json::json!({"price":price,"quoteDate":flow.quote_date,
                "quoteObservedAt":flow.observed_at,"quoteUnverified":false}),
            );
        }
        let start = contiguous_start(&daily, settings);
        daily.drain(..start);
        scan.analysis.daily_bars = &daily;
        evidence.with_refreshed_watch(|refreshed| evaluate(refreshed, scan, settings, &clock))
    })
}

pub(crate) fn verified_window<'a>(
    observation: &'a Observation,
    symbol: &'a str,
    target: &'a str,
    settings: &ScanSettings<'_>,
    now: i64,
) -> Option<(ShadowMarketWindow<'a>, Vec<DailyBar>)> {
    let calendar = settings.inputs.calendar;
    let aligned = observation.prices_current(now, calendar)?;
    let quote = observation.quote.as_ref()?;
    let history = observation.history.as_ref()?;
    if !observation.history_disputes.raw_dates.is_empty()
        || !observation.history_disputes.adjusted_dates.is_empty()
        || history.raw.len() != history.adjusted.len()
        || history
            .raw
            .windows(2)
            .any(|bars| bars[0].date >= bars[1].date)
        || history
            .raw
            .iter()
            .zip(&history.adjusted)
            .any(|(a, b)| a.date != b.date || !calendar.is_open_day(a.date))
        || observation.history_version.as_ref()? != &history.version(&observation.instrument)
    {
        return None;
    }
    let vendors = serde_json::to_value(&history.final_proof).ok()?;
    let mut names: Vec<String> = serde_json::from_value(vendors).ok()?;
    names.sort_unstable();
    names.dedup();
    if names.len() < 2 {
        return None;
    }
    // 保留行情层的量价核验证据，临时柱只交给当轮计算。
    let mut daily = history.adjusted.clone();
    if !aligned.finalized {
        daily.push(DailyBar {
            date: aligned.date,
            open: aligned.open,
            high: aligned.high,
            low: aligned.low,
            close: aligned.close,
            volume: quote.volume,
            volume_conflict: false,
            reference_prev_close: Some(quote.prev_close),
            limit_up: quote.limit_up,
            limit_down: quote.limit_down,
            ex_right_previous_date: None,
            ex_right_distribution: None,
        });
    }
    Some((
        ShadowMarketWindow {
            symbol,
            target,
            revision: i64::try_from(history.price_revision).ok()?,
            raw: &history.raw,
            adjusted: &history.adjusted,
            vendors: names,
            base: observation.history_base.as_ref().and_then(|base| {
                (base.instrument == symbol).then_some(ShadowHistoryBase {
                    revision: i64::try_from(base.price_revision).ok()?,
                    first: base.first_date,
                    last: base.finalized_through,
                })
            }),
            revision_dates: history
                .revision
                .raw_dates
                .iter()
                .chain(&history.revision.adjusted_dates)
                .chain(&history.revision.removed_closed_dates)
                .copied()
                .collect(),
            calendar_dates: &history.revision.removed_closed_dates,
            resolved_raw: observation
                .verified_disputes
                .raw_dates
                .iter()
                .copied()
                .collect(),
            resolved_adjusted: observation
                .verified_disputes
                .adjusted_dates
                .iter()
                .copied()
                .collect(),
        },
        daily,
    ))
}

pub(crate) fn save_disputes(
    evidence: &finsoft_storage::PositionEvidence<'_, '_>,
    observation: &Observation,
    symbol: &str,
) -> Result<(), LedgerWriteError> {
    let disputes = &observation.history_disputes;
    if disputes.raw_dates.is_empty() && disputes.adjusted_dates.is_empty() {
        return Ok(());
    }
    let Some(base) = observation.history_base.as_ref() else {
        return Ok(());
    };
    let Some(current) = evidence.history(symbol)? else {
        return Ok(());
    };
    if base.instrument != symbol
        || current.domain != SHADOW_HISTORY_DOMAIN
        || current
            .revision
            .and_then(|revision| u64::try_from(revision).ok())
            != Some(base.price_revision)
        || current.first_date.as_deref() != Some(&base.first_date.to_string())
        || current.last_date.as_deref() != Some(&base.finalized_through.to_string())
    {
        return Ok(());
    }
    evidence.mark_shadow_disputes(
        symbol,
        disputes
            .raw_dates
            .iter()
            .map(|&date| (date, "raw"))
            .chain(disputes.adjusted_dates.iter().map(|&date| (date, "qfq"))),
    )
}

fn scan_quote(observation: &Observation) -> ScanQuote<'_> {
    let quote = observation.quote.as_ref();
    let previous_close = quote.map(|q| q.prev_close);
    let price = quote.map(|q| q.price);
    ScanQuote {
        name: quote.and_then(|q| q.name.as_deref()),
        date: quote
            .and_then(|q| q.quote_date)
            .unwrap_or(observation.market_date),
        observed_at: quote.and_then(|q| q.observed_at),
        price,
        previous_close,
        open: quote.and_then(|q| q.open),
        high: quote.and_then(|q| q.high),
        low: quote.and_then(|q| q.low),
        limit_up: quote.and_then(|q| q.limit_up),
        limit_down: quote.and_then(|q| q.limit_down),
        change: change_pct(price, previous_close),
        volume: quote.and_then(|q| q.volume),
        volume_ratio: quote.and_then(|q| q.volume_ratio),
        main_inflow: None,
        main_ratio: None,
        dynamic_pe: None,
        turnover_rate: None,
        unverified: observation.quote_status != Some(QuoteStatus::Current),
    }
}

pub(crate) fn change_pct(price: Option<f64>, previous_close: Option<f64>) -> Option<f64> {
    price
        .zip(previous_close.filter(|&price| price > 0.0))
        .map(|(price, previous)| ((price - previous) / previous * 10_000.0).round() / 100.0)
}

pub(crate) fn contiguous_start(daily: &[DailyBar], settings: &ScanSettings<'_>) -> usize {
    let (first, last) = daily.first().zip(daily.last()).unwrap();
    let dates = settings
        .inputs
        .calendar
        .expected_dates(first.date, last.date);
    let mut start = daily.len() - 1;
    for ((index, bar), date) in daily.iter().enumerate().rev().zip(dates.iter().rev()) {
        if bar.date != *date {
            break;
        }
        start = index;
    }
    start
}

fn pause_scan(
    scan: &TargetScan<'_>,
    reason: &str,
) -> (ScanOutcome, finsoft_storage::TargetScanWrite) {
    no_signal(
        scan,
        ScanOutcome::Paused {
            reason: reason.into(),
            archived: false,
        },
        reason.into(),
    )
}

fn pause_reason(pause: Option<Pause>) -> &'static str {
    match pause {
        Some(Pause::VerificationRequired) => "行情源需要人工验证，暂停扫盘",
        Some(Pause::RestrictedInstrument) => "标的已变为 ST 或退市股票，已暂停扫描与推送",
        Some(Pause::HistoryRevisionUnconfirmed) => "日 K 价格更正等待双源核验，暂停扫盘",
        Some(Pause::QuoteStale | Pause::QuoteUnavailable) => "行情报价过期或不可用，暂停扫盘",
        _ => "当前行情与定稿日 K 未通过联合复验，暂停扫盘",
    }
}
