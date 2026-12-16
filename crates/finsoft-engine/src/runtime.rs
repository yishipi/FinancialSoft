use crate::{
    scan::{ScanSettings, ScanTrigger},
    scheduler::{RuntimeInputs, ScanScheduler, SchedulerState},
    summary::{
        ExitAlertPolicy, SummaryExecution, SummaryOutcome, SummaryTransport, SummaryWork,
        run_summary_plan,
    },
};
use finsoft_storage::{LedgerWriteError, LedgerWriter, SHADOW_HISTORY_DOMAIN};
use serde_json::Value;
use std::{future::Future, time::Duration};
use tokio::{
    sync::watch,
    time::{MissedTickBehavior, interval},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScanPurpose {
    Periodic,
    Summary,
}

/// 调度层共用自动与静默扫盘。雷达和评分卡失败可独立报告给简报。
pub trait RuntimeJobs {
    fn scan(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
        purpose: ScanPurpose,
    ) -> impl Future<Output = Result<SummaryWork, String>>;
    fn radar(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
    ) -> impl Future<Output = Result<RadarResult, String>>;
    fn scorecard(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
    ) -> impl Future<Output = Result<Vec<String>, String>>;
}

pub struct RadarResult {
    pub ranked: Vec<Value>,
    pub pool_size: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Dispatch {
    Idle,
    Summary { id: String, outcome: SummaryOutcome },
    Scan { issues: Vec<String> },
    ScanFailed(String),
}

/// 在同一事件循环读取到期计划和定时扫描状态。只处理已验证的影子账本。
pub struct ScanRuntime<'a, Jobs, Transport> {
    pub ledger: &'a mut LedgerWriter,
    pub settings: &'a ScanSettings<'a>,
    pub jobs: &'a mut Jobs,
    pub transport: &'a mut Transport,
    pub channels: &'a [&'a str],
    pub alerts: ExitAlertPolicy,
    scheduler: ScanScheduler,
}

impl<'a, Jobs: RuntimeJobs, Transport: SummaryTransport> ScanRuntime<'a, Jobs, Transport> {
    pub fn new(
        ledger: &'a mut LedgerWriter,
        settings: &'a ScanSettings<'a>,
        jobs: &'a mut Jobs,
        transport: &'a mut Transport,
        channels: &'a [&'a str],
        alerts: ExitAlertPolicy,
    ) -> Result<Self, LedgerWriteError> {
        Self::with_scheduler(
            ledger,
            settings,
            jobs,
            transport,
            channels,
            alerts,
            ScanScheduler::default(),
            false,
        )
    }

    /// 构造带持久化 `ScanScheduler` 状态的运行时。
    /// - `allow_production = false`：严格限定仅处理隔离影子副本（`is_shadow_copy()`）；
    /// - `allow_production = true`：同时允许已通过切换迁移的原生生产账本（`is_native_production()`）。
    #[allow(clippy::too_many_arguments)]
    pub fn with_scheduler(
        ledger: &'a mut LedgerWriter,
        settings: &'a ScanSettings<'a>,
        jobs: &'a mut Jobs,
        transport: &'a mut Transport,
        channels: &'a [&'a str],
        alerts: ExitAlertPolicy,
        scheduler: ScanScheduler,
        allow_production: bool,
    ) -> Result<Self, LedgerWriteError> {
        let ledger_allowed = ledger.is_shadow_copy()?
            || (allow_production && ledger.is_native_production()?);
        if settings.inputs.source_domain != SHADOW_HISTORY_DOMAIN
            || settings.inputs.decision_key.is_empty()
            || !ledger_allowed
        {
            return Err(LedgerWriteError::Invalid(
                "定时调度需要已授权的独立影子账本或完成迁移的生产账本与有效设置",
            ));
        }
        Ok(Self {
            ledger,
            settings,
            jobs,
            transport,
            channels,
            alerts,
            scheduler,
        })
    }

    /// 归还持久化调度器状态，便于外层事件循环在多轮之间保留下次扫盘时间与失败退避计数。
    pub fn into_scheduler(self) -> ScanScheduler {
        self.scheduler
    }

    /// 同一轮先领取一个到期计划，盘后也执行。只有无到期任务时才进入普通扫描。
    pub async fn tick(
        &mut self,
        state: SchedulerState,
        clock: impl Fn() -> i64,
        jitter: impl FnOnce() -> f64,
    ) -> Result<Dispatch, LedgerWriteError> {
        if !state.ledger_writer_active || state.busy || state.switching_mode {
            return Ok(Dispatch::Idle);
        }
        let now = clock();
        if let Some(due) = self.ledger.next_due_summary(now)? {
            let plan = due.plan();
            let Some(execution) = SummaryExecution::due(
                &plan,
                self.channels,
                &self.settings.inputs,
                self.alerts,
                now,
            )?
            else {
                return Ok(Dispatch::Idle);
            };
            let jobs = &mut *self.jobs;
            let settings = self.settings;
            let outcome = run_summary_plan(
                self.ledger,
                execution,
                &clock,
                async |ledger| run_summary_jobs(jobs, ledger, settings).await,
                self.transport,
            )
            .await?;
            return Ok(Dispatch::Summary {
                id: due.id,
                outcome,
            });
        }
        let ledger = &mut *self.ledger;
        let settings = self.settings;
        let jobs = &mut *self.jobs;
        Ok(
            match self
                .scheduler
                .tick(
                    &state,
                    settings.inputs.calendar,
                    &clock,
                    jitter,
                    |trigger| {
                        debug_assert_eq!(trigger, ScanTrigger::Periodic);
                        jobs.scan(ledger, settings, ScanPurpose::Periodic)
                    },
                )
                .await
            {
                None => Dispatch::Idle,
                Some(Ok(work)) => Dispatch::Scan {
                    issues: work.issues,
                },
                Some(Err(error)) => Dispatch::ScanFailed(error),
            },
        )
    }

    /// 每秒读取一次状态，关闭时等待当前工作完成并交还唯一写入者控制权。
    pub async fn run(
        &mut self,
        mut stop: watch::Receiver<bool>,
        inputs: RuntimeInputs<impl Fn() -> SchedulerState, impl Fn() -> i64, impl Fn() -> f64>,
        mut report: impl FnMut(Result<Dispatch, LedgerWriteError>),
    ) {
        let mut timer = interval(Duration::from_secs(1));
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        while !*stop.borrow_and_update() {
            tokio::select! {
                biased;
                changed=stop.changed()=>{if changed.is_err() {return;}},
                _=timer.tick()=>{report(self.tick((inputs.state)(),&inputs.clock,&inputs.jitter).await);}
            }
        }
    }
}

pub async fn run_summary_jobs(
    jobs: &mut impl RuntimeJobs,
    ledger: &mut LedgerWriter,
    settings: &ScanSettings<'_>,
) -> Result<SummaryWork, String> {
    let mut work = jobs.scan(ledger, settings, ScanPurpose::Summary).await?;
    match jobs.radar(ledger, settings).await {
        Ok(radar) => {
            if radar.ranked.len() < radar.pool_size {
                work.issues.push(format!(
                    "轮动雷达仅核验 {}/{} 只 ETF",
                    radar.ranked.len(),
                    radar.pool_size
                ));
            }
            work.radar = radar.ranked;
        }
        Err(error) => work.issues.push(format!("轮动雷达未完成（{error}）")),
    }
    match jobs.scorecard(ledger, settings).await {
        Ok(issues) => work.issues.extend(issues),
        Err(error) => work.issues.push(format!("复盘未完成（{error}）")),
    }
    Ok(work)
}
