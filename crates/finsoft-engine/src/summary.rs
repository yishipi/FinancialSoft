use crate::{
    position::PositionSettings,
    prefill::{HistoryDependencies, signal_quote_current},
};
use finsoft_core::exchange::Kind;
use finsoft_market::Instrument;
use finsoft_storage::{
    LedgerRow, LedgerWriteError, LedgerWriter, SHADOW_HISTORY_DOMAIN, SnapshotVersion, SummaryPlan,
};
use serde_json::Value;
use std::{collections::BTreeSet, future::Future};

#[derive(Debug)]
pub struct SummarySignal {
    pub version: SnapshotVersion,
    pub signal: LedgerRow,
    pub levels: Value,
}

impl SummarySignal {
    pub(crate) fn independent_exit(&self) -> bool {
        self.levels["decisionBasis"] == "chandelier_exit"
            && matches!(self.signal["action"].as_str(), Some("sell" | "strong_sell"))
    }
}

#[derive(Debug)]
pub struct SummaryBatch {
    pub market: Option<Value>,
    pub signals: Vec<SummarySignal>,
    pub radar: Vec<Value>,
}

/// 本轮静默扫盘、雷达与评分卡的结果。局部任务失败可以降级为部分成功的简报。
#[derive(Default)]
pub struct SummaryWork {
    pub targets: Vec<String>,
    pub radar: Vec<Value>,
    pub issues: Vec<String>,
}

impl From<Vec<String>> for SummaryWork {
    fn from(targets: Vec<String>) -> Self {
        Self {
            targets,
            ..Self::default()
        }
    }
}

/// 摘要通道报告实际覆盖的信号 ID。限长截断的退出另走逐条推送。
#[derive(Debug)]
pub enum SummaryMessage<'a> {
    Digest {
        label: &'a str,
        batch: &'a SummaryBatch,
    },
    Exit(&'a SummarySignal),
}

pub trait SummaryTransport {
    fn send(
        &mut self,
        channel: &str,
        message: SummaryMessage<'_>,
    ) -> impl Future<Output = Result<Vec<String>, String>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum SummaryOutcome {
    Superseded,
    Skipped,
    Failed,
    Partial,
    Succeeded,
}

/// 领取后静默扫盘，逐通道复验当下快照。传输层由调用方接入，本地可使用捕获通道。
pub async fn run_summary_plan<R: Into<SummaryWork>>(
    ledger: &mut LedgerWriter,
    execution: SummaryExecution<'_>,
    clock: impl Fn() -> i64,
    scan: impl AsyncFnOnce(&mut LedgerWriter) -> Result<R, String>,
    transport: &mut impl SummaryTransport,
) -> Result<SummaryOutcome, LedgerWriteError> {
    let SummaryExecution {
        plan,
        next_at,
        settings,
        ..
    } = execution;
    if settings.source_domain != SHADOW_HISTORY_DOMAIN || settings.decision_key.is_empty() {
        return Err(LedgerWriteError::Invalid("仅允许在原生影子账本运行简报"));
    }
    let Some(run) = ledger.claim_summary_plan(plan, clock(), next_at)? else {
        return Ok(SummaryOutcome::Superseded);
    };
    let scanned = match scan(ledger).await {
        Ok(work) => work.into(),
        Err(error) => {
            ledger.finish_summary_plan(plan.id, &run, "failed", &error)?;
            return Ok(SummaryOutcome::Failed);
        }
    };
    if !ledger.summary_plan_active(plan.id, &run)? {
        return Ok(SummaryOutcome::Superseded);
    }
    let result = deliver(ledger, execution, &run, scanned, &clock, transport).await;
    let (outcome, status, message) = match result {
        Ok(result) => result,
        Err(error) => {
            ledger.finish_summary_plan(plan.id, &run, "failed", &error.to_string())?;
            return Err(error);
        }
    };
    ledger.finish_summary_plan(plan.id, &run, status, &message)?;
    Ok(outcome)
}

#[derive(Clone, Copy)]
pub struct SummaryExecution<'a> {
    pub plan: &'a SummaryPlan<'a>,
    pub next_at: Option<i64>,
    pub channels: &'a [&'a str],
    pub settings: &'a PositionSettings<'a>,
    pub alerts: ExitAlertPolicy,
}

impl<'a> SummaryExecution<'a> {
    /// 只承接已到期的启用计划，到期校验后按本轮时钟计算下次触发点。
    pub fn due(
        plan: &'a SummaryPlan<'a>,
        channels: &'a [&'a str],
        settings: &'a PositionSettings<'a>,
        alerts: ExitAlertPolicy,
        now: i64,
    ) -> Result<Option<Self>, LedgerWriteError> {
        if !plan.enabled || !plan.next_at.is_some_and(|next| next <= now) {
            return Ok(None);
        }
        let next =
            crate::cron::next_cron_time(plan.expression, now).map_err(LedgerWriteError::Invalid)?;
        Ok(Some(Self {
            plan,
            next_at: Some(next),
            channels,
            settings,
            alerts,
        }))
    }
}

/// 逐条补发沿用自选推送开关、强度门槛和冷却周期。
#[derive(Clone, Copy)]
pub struct ExitAlertPolicy {
    pub enabled: bool,
    pub strong_only: bool,
    pub cooldown_minutes: u32,
}

impl Default for ExitAlertPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            strong_only: false,
            cooldown_minutes: 30,
        }
    }
}

/// 即时汇总简报与独立退出补发的发送结果。
#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImmediateSummaryOutcome {
    pub channels: Vec<String>,
    pub failed: Vec<String>,
    pub fallback_count: usize,
    pub fallback_failed: Vec<String>,
    pub fallback_deferred: Vec<String>,
    pub market_unavailable: bool,
}

#[derive(Default)]
struct DeliveryReport {
    sent_channels: Vec<String>,
    failed: Vec<String>,
    fallback_count: usize,
    fallback_failed: Vec<String>,
    fallback_deferred: Vec<String>,
    market_unavailable: bool,
    issues: Vec<String>,
    superseded: bool,
}

/// 在仅允许的原生账本内发送当下盘面即时汇总，不触发新一轮扫盘，并复用独立吊灯退出补发规则。
pub async fn send_current_summary(
    ledger: &mut LedgerWriter,
    label: &str,
    settings: &PositionSettings<'_>,
    channels: &[&str],
    alerts: ExitAlertPolicy,
    clock: impl Fn() -> i64,
    transport: &mut impl SummaryTransport,
) -> Result<ImmediateSummaryOutcome, LedgerWriteError> {
    if settings.source_domain != SHADOW_HISTORY_DOMAIN || settings.decision_key.is_empty() {
        return Err(LedgerWriteError::Invalid("仅允许在原生账本发送汇总简报"));
    }
    let keys: BTreeSet<String> = ledger
        .shadow_scan_targets()?
        .into_iter()
        .filter_map(|row| row["secid"].as_str().map(str::to_owned))
        .collect();
    let radar = ledger.latest_radar_ranked()?;
    let report = deliver_channels(
        ledger,
        label,
        settings,
        channels,
        alerts,
        &keys,
        &radar,
        Vec::new(),
        None,
        &clock,
        transport,
    )
    .await?;
    Ok(ImmediateSummaryOutcome {
        channels: report.sent_channels,
        failed: report.failed,
        fallback_count: report.fallback_count,
        fallback_failed: report.fallback_failed,
        fallback_deferred: report.fallback_deferred,
        market_unavailable: report.market_unavailable,
    })
}

async fn deliver(
    ledger: &mut LedgerWriter,
    execution: SummaryExecution<'_>,
    run: &str,
    work: SummaryWork,
    clock: &impl Fn() -> i64,
    transport: &mut impl SummaryTransport,
) -> Result<(SummaryOutcome, &'static str, String), LedgerWriteError> {
    let SummaryExecution {
        plan,
        settings,
        channels,
        alerts,
        ..
    } = execution;
    if channels.is_empty() {
        if !work.issues.is_empty() {
            return Ok((
                SummaryOutcome::Partial,
                "partial",
                format!("未启用任何推送通道；{}", work.issues.join("；")),
            ));
        }
        return Ok((
            SummaryOutcome::Skipped,
            "skipped",
            "未启用任何推送通道".into(),
        ));
    }
    let keys = work.targets.into_iter().collect::<BTreeSet<_>>();
    let report = deliver_channels(
        ledger,
        plan.label,
        settings,
        channels,
        alerts,
        &keys,
        &work.radar,
        work.issues,
        Some((plan.id, run)),
        clock,
        transport,
    )
    .await?;
    if report.superseded {
        return Ok((SummaryOutcome::Superseded, "skipped", String::new()));
    }
    let success = report.sent_channels.len();
    let fallback = report.fallback_count;
    let message = format!(
        "{success} 个通道送达简报，{fallback} 条吊灯退出单独送达{}",
        if report.issues.is_empty() {
            String::new()
        } else {
            format!("；{}", report.issues.join("；"))
        }
    );
    Ok(if report.issues.is_empty() {
        (SummaryOutcome::Succeeded, "succeeded", message)
    } else if success > 0 || fallback > 0 {
        (SummaryOutcome::Partial, "partial", message)
    } else {
        (SummaryOutcome::Failed, "failed", message)
    })
}

#[allow(clippy::too_many_arguments)]
async fn deliver_channels(
    ledger: &mut LedgerWriter,
    label: &str,
    settings: &PositionSettings<'_>,
    channels: &[&str],
    alerts: ExitAlertPolicy,
    keys: &BTreeSet<String>,
    radar: &[Value],
    initial_issues: Vec<String>,
    active_run: Option<(&str, &str)>,
    clock: &impl Fn() -> i64,
    transport: &mut impl SummaryTransport,
) -> Result<DeliveryReport, LedgerWriteError> {
    let mut report = DeliveryReport {
        issues: initial_issues,
        ..DeliveryReport::default()
    };
    for channel in channels.iter().copied().collect::<BTreeSet<_>>() {
        if let Some((plan_id, run)) = active_run
            && !ledger.summary_plan_active(plan_id, run)?
        {
            report.superseded = true;
            return Ok(report);
        }
        let batch = prepare_batch(ledger, settings, keys, radar, clock())?;
        if batch.market.is_some() {
            match transport
                .send(
                    channel,
                    SummaryMessage::Digest {
                        label,
                        batch: &batch,
                    },
                )
                .await
            {
                Ok(ids) => {
                    report.sent_channels.push(channel.to_owned());
                    for exit in batch.signals.iter().filter(|signal| {
                        signal.independent_exit() && ids.contains(&signal.version.id)
                    }) {
                        ledger.record_delivery(
                            &exit.version,
                            &format!("已通过简报推送({channel})"),
                            &[channel],
                            clock(),
                        )?;
                    }
                }
                Err(error) => {
                    report.failed.push(format!("{channel}: {error}"));
                    report.issues.push(format!("{channel} 简报失败（{error}）"));
                }
            }
        } else {
            report.market_unavailable = true;
            report.failed.push(format!("{channel}: 大盘未核验"));
            report
                .issues
                .push(format!("{channel} 大盘未核验，已暂停简报"));
        }
        let candidates = prepare_batch(ledger, settings, keys, &[], clock())?;
        for candidate in candidates
            .signals
            .iter()
            .filter(|signal| signal.independent_exit())
        {
            if let Some((plan_id, run)) = active_run
                && !ledger.summary_plan_active(plan_id, run)?
            {
                report.superseded = true;
                return Ok(report);
            }
            let current = prepare_batch(ledger, settings, keys, &[], clock())?;
            let Some(exit) = current
                .signals
                .iter()
                .find(|signal| signal.version == candidate.version && signal.independent_exit())
            else {
                continue;
            };
            if ledger.has_signal_delivery(&exit.version.id, channel)? {
                continue;
            }
            let attempt = clock();
            match exit_alert_allowed(ledger, exit, channel, alerts, attempt)? {
                Some(true) => (),
                Some(false) => continue,
                None => {
                    report.fallback_deferred.push(channel.to_owned());
                    report
                        .issues
                        .push(format!("{channel} 吊灯退出补发等待重试"));
                    continue;
                }
            }
            match transport.send(channel, SummaryMessage::Exit(exit)).await {
                Ok(_) => {
                    ledger.record_delivery(
                        &exit.version,
                        &format!("已单独推送({channel})"),
                        &[channel],
                        clock(),
                    )?;
                    report.fallback_count += 1;
                }
                Err(error) => {
                    ledger.defer_exit_alert(&exit.version, channel, attempt)?;
                    report.fallback_failed.push(format!("{channel}: {error}"));
                    report
                        .issues
                        .push(format!("{channel} 吊灯退出补发失败（{error}）"));
                }
            }
        }
    }
    Ok(report)
}

fn exit_alert_allowed(
    ledger: &LedgerWriter,
    exit: &SummarySignal,
    channel: &str,
    policy: ExitAlertPolicy,
    now: i64,
) -> Result<Option<bool>, LedgerWriteError> {
    if !policy.enabled || (policy.strong_only && exit.signal["action"] != "strong_sell") {
        return Ok(Some(false));
    }
    let (Some(target), Some(watch)) = (
        exit.signal["targetKey"].as_str(),
        exit.signal["watchId"].as_str(),
    ) else {
        return Ok(Some(false));
    };
    let position = format!(
        "{watch}:holding:{}",
        exit.signal["positionOpenedAt"].as_str().unwrap_or_default()
    );
    let Some((action, score, delivered, retry, seen_hold)) =
        ledger.exit_alert_state(target, channel, &position)?
    else {
        return Ok(Some(true));
    };
    if now < retry {
        return Ok(None);
    }
    if action.is_empty()
        || matches!(action.as_str(), "buy" | "strong_buy" | "hold")
        || (action == "sell" && exit.signal["action"] == "strong_sell")
    {
        return Ok(Some(true));
    }
    let cooldown = i64::from(policy.cooldown_minutes.max(1)) * 60_000;
    Ok(Some(
        now.saturating_sub(delivered) >= cooldown
            && (seen_hold || (exit.signal["score"].as_i64().unwrap_or(50) - score).abs() >= 5),
    ))
}

fn prepare_batch(
    ledger: &mut LedgerWriter,
    settings: &PositionSettings<'_>,
    keys: &BTreeSet<String>,
    radar: &[Value],
    now: i64,
) -> Result<SummaryBatch, LedgerWriteError> {
    ledger.prepare_summary(|evidence| {
        let through = settings
            .calendar
            .latest_completed_date(now)
            .ok_or(LedgerWriteError::Invalid("简报时间无效"))?;
        let deps = HistoryDependencies {
            evidence,
            settings,
            through,
        };
        let payload = evidence.latest_market_payload()?;
        let market = if evidence.scan_pause("MARKET")?.is_none() {
            if let Some(payload) = payload.filter(|payload| {
                payload["signal"]["levels"]["quoteDate"] == payload["marketDate"]
                    && payload["quoteUnverified"] == false
                    && current(
                        &payload["signal"]["levels"],
                        payload["signal"]["price"].as_f64(),
                        settings,
                        now,
                    )
            }) {
                let levels = &payload["signal"]["levels"];
                accepts(&deps, "sh000001", levels)?.then_some(payload)
            } else {
                None
            }
        } else {
            None
        };
        let mut signals = Vec::new();
        for signal in evidence.enabled_summary_rows()? {
            if let Some(signal) = checked_signal(&deps, settings, signal, keys, now)? {
                if market
                    .as_ref()
                    .is_some_and(|payload| signal.levels["quoteDate"] == payload["marketDate"])
                    || signal.independent_exit()
                {
                    signals.push(signal);
                }
            }
        }
        let pins = signals
            .iter()
            .filter(|signal| signal.independent_exit())
            .map(|signal| signal.version.clone())
            .collect();
        let mut leaders = Vec::new();
        if let Some(market) = market.as_ref() {
            for entry in radar {
                let Some(code) = entry["tencentCode"].as_str() else {
                    continue;
                };
                if entry["quoteDate"] == market["marketDate"]
                    && entry["dailyKlineAligned"] == true
                    && crate::prefill::stored_quote_current(
                        entry,
                        entry["price"].as_f64(),
                        now,
                        settings.calendar,
                    )
                    && accepts(&deps, code, entry)?
                {
                    leaders.push(entry.clone());
                    if leaders.len() == 5 {
                        break;
                    }
                }
            }
        }
        Ok((
            SummaryBatch {
                market,
                signals,
                radar: leaders,
            },
            pins,
        ))
    })
}

fn checked_signal(
    deps: &HistoryDependencies<'_, '_, '_>,
    settings: &PositionSettings<'_>,
    signal: LedgerRow,
    keys: &BTreeSet<String>,
    now: i64,
) -> Result<Option<SummarySignal>, LedgerWriteError> {
    let instrument = signal["tencentCode"]
        .as_str()
        .and_then(|code| code.parse::<Instrument>().ok());
    let Some(instrument) = instrument else {
        return Ok(None);
    };
    let level = signal["levels"]
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let Some(levels) = level else {
        return Ok(None);
    };
    let kind = if signal["watchKind"] == "stock" {
        Kind::Stock
    } else {
        Kind::Etf
    };
    if !keys.contains(&instrument.secid())
        || !instrument.tradable_as(kind, signal["watchName"].as_str().unwrap_or_default())
        || levels["watchId"] != signal["watchId"]
        || levels["decisionRevision"] != signal["watchRevision"]
        || !current(&levels, signal["price"].as_f64(), settings, now)
        || !accepts(deps, &instrument.provider_code(), &levels)?
    {
        return Ok(None);
    }
    let (Some(id), Some(at)) = (signal["signalId"].as_str(), signal["capturedAt"].as_str()) else {
        return Ok(None);
    };
    let signal = SummarySignal {
        version: SnapshotVersion {
            id: id.into(),
            captured_at: at.into(),
        },
        signal,
        levels,
    };
    if signal.independent_exit()
        && (signal.signal["positionStatus"] != "holding"
            || signal.levels["marketHistoryLastDate"] != signal.levels["quoteDate"]
            || signal.levels["quoteDate"] != deps.through.to_string())
    {
        return Ok(None);
    }
    Ok(Some(signal))
}

fn current(levels: &Value, price: Option<f64>, settings: &PositionSettings<'_>, now: i64) -> bool {
    levels["decisionSettingsKey"] == settings.decision_key
        && signal_quote_current(levels, price, now, settings.calendar)
}

fn accepts(
    deps: &HistoryDependencies<'_, '_, '_>,
    symbol: &str,
    levels: &Value,
) -> Result<bool, LedgerWriteError> {
    match deps.accept_signal(symbol, levels) {
        Ok(()) => Ok(true),
        Err(LedgerWriteError::PrefillExpired) => Ok(false),
        Err(error) => Err(error),
    }
}
