use crate::market_scan::{MarketScan, MarketScanOutcome, publish_market_scan};
use crate::scan::{
    ObservedTarget, ScanOutcome, ScanSettings, ScanTrigger, TargetScan, record_observed_target,
    record_single_target,
};
use chrono::Timelike;
use finsoft_core::calendar::{TradingCalendar, shanghai_time};
use finsoft_storage::{LedgerWriteError, LedgerWriter};
use std::{future::Future, time::Duration};
use tokio::sync::watch;
use tokio::time::{MissedTickBehavior, interval};

/// 调度采用 Node 的默认轮询间隔、交易时段和完成后的退避规则。
#[derive(Clone, Copy)]
pub struct ScanCadence {
    pub enabled: bool,
    pub allow_outside_hours: bool,
    pub interval_seconds: u32,
}

impl Default for ScanCadence {
    fn default() -> Self {
        Self {
            enabled: true,
            allow_outside_hours: false,
            interval_seconds: 30,
        }
    }
}

/// 当前服务拥有唯一写权限时才能启动实际定时任务。
#[derive(Clone, Copy)]
pub struct SchedulerState {
    pub cadence: ScanCadence,
    pub ledger_writer_active: bool,
    pub busy: bool,
    pub switching_mode: bool,
    pub cron_due: bool,
}

/// 用一个独占调度器状态推进下一次扫盘，同一轮事件不会重入。
#[derive(Default, Clone, Debug)]
pub struct ScanScheduler {
    next: Option<i64>,
    consecutive_failures: u32,
}

impl ScanScheduler {
    pub fn next_scan_at(&self) -> Option<i64> {
        self.next
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    /// 切换行情模式完成后重新按交易时钟判断，清除旧通道的退避。
    pub fn reset(&mut self) {
        self.next = None;
        self.consecutive_failures = 0;
    }

    /// 到期才允许执行。调度器占用状态可等待正在进行的扫盘结束，关闭后不再发起新扫描。
    pub async fn tick<T, E, Run, Outcome>(
        &mut self,
        state: &SchedulerState,
        calendar: &TradingCalendar,
        clock: impl Fn() -> i64,
        jitter: impl FnOnce() -> f64,
        run: Run,
    ) -> Option<Result<T, E>>
    where
        Run: FnOnce(ScanTrigger) -> Outcome,
        Outcome: Future<Output = Result<T, E>>,
    {
        if !state.ledger_writer_active
            || !state.cadence.enabled
            || state.busy
            || state.switching_mode
            || state.cron_due
        {
            return None;
        }
        let now = clock();
        if self.next.is_some_and(|due| now < due)
            || (!state.cadence.allow_outside_hours && !trading_now(calendar, now))
        {
            return None;
        }
        let interval = i64::from(match state.cadence.interval_seconds {
            0 => 30,
            seconds => seconds.max(10),
        }) * 1_000;
        let fraction = jitter();
        let multiplier = if fraction.is_finite() {
            0.85 + fraction.clamp(0.0, 1.0) * 0.30
        } else {
            1.0
        };
        self.next = Some(now.saturating_add((interval as f64 * multiplier).round() as i64));
        let outcome = run(ScanTrigger::Periodic).await;
        if outcome.is_ok() {
            self.consecutive_failures = 0;
        } else {
            self.consecutive_failures = self.consecutive_failures.saturating_add(1);
            let backoff = (interval * (1 << self.consecutive_failures.min(4))).min(300_000);
            self.next = Some(clock().saturating_add(backoff));
        }
        Some(outcome)
    }
}

/// Rust 运行时可驻留此循环。每秒读取一次服务状态，已发起的任务会在退出前完成。
pub async fn run_periodic<T, E, Run, Outcome>(
    scheduler: &mut ScanScheduler,
    calendar: &TradingCalendar,
    mut shutdown: watch::Receiver<bool>,
    runtime: RuntimeInputs<impl Fn() -> SchedulerState, impl Fn() -> i64, impl Fn() -> f64>,
    mut run: Run,
    mut report: impl FnMut(Result<T, E>),
) where
    Run: FnMut(ScanTrigger) -> Outcome,
    Outcome: Future<Output = Result<T, E>>,
{
    let mut timer = interval(Duration::from_secs(1));
    timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    while !*shutdown.borrow() {
        tokio::select! {
            biased;
            changed = shutdown.changed() => { if changed.is_err() { return; } }
            _ = timer.tick() => {
                if let Some(outcome) = scheduler.tick(&(runtime.state)(), calendar, &runtime.clock, &runtime.jitter, &mut run).await {
                    report(outcome);
                }
            }
        }
    }
}

/// 调用方提供可替换的运行状态与交易时钟，便于隔离验证。
pub struct RuntimeInputs<State, Clock, Jitter> {
    pub state: State,
    pub clock: Clock,
    pub jitter: Jitter,
}

/// 对定时采集的自选逐条复验并发布。某一标的暂停或过期，其余标的继续执行。
pub fn publish_periodic_targets<'a>(
    ledger: &mut LedgerWriter,
    targets: impl IntoIterator<Item = TargetScan<'a>>,
    settings: &ScanSettings<'_>,
    clock: impl Fn() -> i64,
) -> Vec<(String, Result<ScanOutcome, LedgerWriteError>)> {
    targets
        .into_iter()
        .map(|mut scan| {
            scan.trigger = ScanTrigger::Periodic;
            let id = scan.watch.id.clone();
            (id, record_single_target(ledger, scan, settings, &clock))
        })
        .collect()
}

/// 定时扫描用本轮原生行情直接发布，逐标的区分暂停和写入失败。
pub fn publish_periodic_observations<'a>(
    ledger: &mut LedgerWriter,
    targets: impl IntoIterator<Item = ObservedTarget<'a>>,
    settings: &ScanSettings<'_>,
    clock: impl Fn() -> i64,
) -> Vec<(String, Result<ScanOutcome, LedgerWriteError>)> {
    targets
        .into_iter()
        .map(|mut target| {
            target.trigger = ScanTrigger::Periodic;
            let id = target.watch.id.clone();
            (id, record_observed_target(ledger, target, settings, &clock))
        })
        .collect()
}

fn trading_now(calendar: &TradingCalendar, now: i64) -> bool {
    shanghai_time(now).is_some_and(|time| {
        let minute = time.hour() * 60 + time.minute();
        calendar.is_open_day(time.date_naive())
            && ((555..=690).contains(&minute) || (780..=900).contains(&minute))
    })
}

pub struct MarketRound {
    pub market: MarketScanOutcome,
    pub targets: Vec<(String, Result<ScanOutcome, LedgerWriteError>)>,
}

/// 按 Node 顺序先发布大盘，再逐标的评分。大盘暂停仍保留个股独立吊灯退出。
pub fn publish_periodic_market_round<'a>(
    ledger: &mut LedgerWriter,
    mut market: MarketScan<'_>,
    targets: impl IntoIterator<Item = ObservedTarget<'a>>,
    settings: &ScanSettings<'_>,
    clock: impl Fn() -> i64,
) -> Result<MarketRound, LedgerWriteError> {
    market.trigger = ScanTrigger::Periodic;
    let market = publish_market_scan(ledger, market, settings, &clock)?;
    let targets = publish_periodic_observations(ledger, targets, settings, &clock);
    Ok(MarketRound { market, targets })
}
