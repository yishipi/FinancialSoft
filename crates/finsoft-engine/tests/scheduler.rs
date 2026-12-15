use finsoft_core::calendar::TradingCalendar;
use finsoft_engine::{
    position::PositionSettings,
    scan::{PreparedTarget, ScanHistory, ScanQuote, ScanSettings, ScanTrigger, TargetScan},
    scheduler::{
        RuntimeInputs, ScanCadence, ScanScheduler, SchedulerState, publish_periodic_targets,
        run_periodic,
    },
    scoring::Thresholds,
};
use finsoft_storage::{LedgerReader, LedgerWriter, WatchVersion};
use serde_json::Value;
use std::{cell::Cell, future::ready, path::Path, process::Command, time::Duration};

#[tokio::test]
async fn node_trading_sessions_and_periodic_archive_policy_match_native_tick() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("node-scheduled.sqlite");
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new("node")
        .current_dir(root)
        .arg("crates/finsoft-engine/tests/schedule_reference.mjs")
        .arg(source)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let path = tmp.path().join("rust-scheduled.sqlite");
    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let mut reader = LedgerReader::open(&path).unwrap();
    let calendar = TradingCalendar::default();
    let state = SchedulerState {
        cadence: ScanCadence::default(),
        ledger_writer_active: true,
        busy: false,
        switching_mode: false,
        cron_due: false,
    };
    let mut schedule = ScanScheduler::default();
    for session in reference["sessions"].as_array().unwrap() {
        schedule.reset();
        let now = session["now"].as_i64().unwrap();
        let ran = schedule
            .tick(
                &state,
                &calendar,
                || now,
                || 0.5,
                |_| ready(Ok::<_, ()>(())),
            )
            .await
            .is_some();
        assert_eq!(ran, session["runs"].as_bool().unwrap(), "{now}");
    }
    schedule.reset();
    let watch = WatchVersion {
        id: reference["watch"]["id"].as_str().unwrap().into(),
        revision: reference["watch"]["decisionRevision"].as_i64().unwrap(),
    };
    let settings = ScanSettings {
        inputs: PositionSettings {
            costs: serde_json::from_value(reference["costs"].clone()).unwrap(),
            calendar: &calendar,
            decision_key: reference["key"].as_str().unwrap(),
            source_domain: "sandbox",
        },
        global_strategy: "balanced",
        thresholds: Thresholds::default(),
    };
    let quote_day = "2026-11-27".parse().unwrap();
    let last_day = "2026-11-26".parse().unwrap();
    let mut prior_slot = None;
    for (index, oracle) in reference["samples"].as_array().unwrap().iter().enumerate() {
        let now = oracle["now"].as_i64().unwrap();
        let id = format!("rust-tick-{index}");
        let target = TargetScan {
            watch: &watch,
            id: &id,
            session: "rust-tick",
            started_at: now as f64,
            captured_at: now,
            decision_key: settings.inputs.decision_key,
            trigger: ScanTrigger::Manual,
            quote: ScanQuote {
                name: Some("浦发银行"),
                date: quote_day,
                observed_at: Some(now),
                price: Some(10.0),
                previous_close: Some(10.0),
                open: Some(10.0),
                high: Some(10.0),
                low: Some(10.0),
                limit_down: None,
                limit_up: None,
                change: Some(0.0),
                volume: Some(1_000.0),
                volume_ratio: None,
                main_inflow: None,
                main_ratio: None,
                dynamic_pe: None,
                turnover_rate: None,
                unverified: false,
            },
            history: ScanHistory {
                revision: reference["revision"].as_i64(),
                last: Some(last_day),
                domain: "sandbox",
                aligned: true,
                daily_error: None,
                valuation_pause: None,
                position_basis_unverified: false,
            },
            quote_dependencies: Vec::new(),
            verification_required: false,
            analysis: PreparedTarget {
                daily_bars: &[],
                announcements: &[],
                strategy_bars: &[],
                benchmark_bars: &[],
                style_bars: None,
                position_calendar: &[],
                style_benchmark: None,
                style_revision: None,
                style_last: None,
                reasons: Vec::new(),
                risks: Vec::new(),
            },
        };
        let mut target = Some(target);
        let run = |trigger| {
            assert_eq!(trigger, ScanTrigger::Periodic);
            ready(Ok::<_, ()>(publish_periodic_targets(
                &mut writer,
                [target.take().unwrap()],
                &settings,
                || now,
            )))
        };
        let result = if index == 0 {
            let (stop, shutdown) = tokio::sync::watch::channel(false);
            let mut reported = None;
            tokio::time::timeout(
                Duration::from_secs(2),
                run_periodic(
                    &mut schedule,
                    &calendar,
                    shutdown,
                    RuntimeInputs {
                        state: || state,
                        clock: || now,
                        jitter: || 0.5,
                    },
                    run,
                    |result| {
                        reported = Some(result);
                        stop.send(true).unwrap();
                    },
                ),
            )
            .await
            .unwrap();
            reported.unwrap().unwrap()
        } else {
            schedule
                .tick(&state, &calendar, || now, || 0.5, run)
                .await
                .unwrap()
                .unwrap()
        };
        assert!(result[0].1.is_ok(), "{:?}", result[0].1);
        let snapshot = reader.snapshot().unwrap();
        let row = &snapshot.latest_signals[0];
        let slot = row["signalId"].as_str().unwrap();
        assert_eq!(
            Some(slot) == prior_slot.as_deref(),
            oracle["sameSlot"].as_bool().unwrap()
        );
        assert_eq!(row["action"], oracle["action"]);
        assert_eq!(row["score"], oracle["score"]);
        assert_eq!(
            snapshot.signal_history.len() as u64,
            oracle["count"].as_u64().unwrap()
        );
        prior_slot = Some(slot.to_owned());
    }
}

#[tokio::test]
async fn polling_retries_without_overlap_and_respects_writer_and_calendar_gates() {
    let calendar = TradingCalendar::default();
    let mut state = SchedulerState {
        cadence: ScanCadence::default(),
        busy: false,
        ledger_writer_active: false,
        switching_mode: false,
        cron_due: false,
    };
    let mut scheduler = ScanScheduler::default();
    let now = Cell::new(1_795_744_800_000_i64);
    let clock = || now.get();
    let run = |_| ready(Err::<(), _>("网关断连"));
    assert!(
        scheduler
            .tick(&state, &calendar, clock, || 0.5, run)
            .await
            .is_none()
    );
    state.ledger_writer_active = true;
    state.cadence.allow_outside_hours = true;
    state.cron_due = true;
    assert!(
        scheduler
            .tick(&state, &calendar, clock, || 0.5, run)
            .await
            .is_none()
    );
    state.cron_due = false;
    for delay in [60_000, 120_000, 240_000, 300_000, 300_000] {
        assert_eq!(
            scheduler.tick(&state, &calendar, clock, || 0.5, run).await,
            Some(Err("网关断连"))
        );
        let next = now.get() + delay;
        assert_eq!(scheduler.next_scan_at(), Some(next));
        now.set(next - 1);
        assert!(
            scheduler
                .tick(&state, &calendar, clock, || 0.5, run)
                .await
                .is_none()
        );
        now.set(next);
    }
    assert_eq!(scheduler.consecutive_failures(), 5);
    assert_eq!(
        scheduler
            .tick(&state, &calendar, clock, || 0.0, |_| ready(Ok::<_, ()>(())))
            .await,
        Some(Ok(()))
    );
    assert_eq!(scheduler.consecutive_failures(), 0);
    assert_eq!(scheduler.next_scan_at(), Some(now.get() + 25_500));
    scheduler.reset();
    assert_eq!(scheduler.next_scan_at(), None);
}

#[tokio::test]
async fn stopping_periodic_loop_waits_for_its_inflight_scan() {
    let calendar = TradingCalendar::default();
    let mut scheduler = ScanScheduler::default();
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    let (start, started) = tokio::sync::oneshot::channel();
    let (finish, finished) = tokio::sync::oneshot::channel();
    let (mut start, mut finished) = (Some(start), Some(finished));
    let completed = Cell::new(false);
    let runtime = RuntimeInputs {
        state: || SchedulerState {
            cadence: ScanCadence {
                allow_outside_hours: true,
                ..Default::default()
            },
            ledger_writer_active: true,
            busy: false,
            switching_mode: false,
            cron_due: false,
        },
        clock: || 1_795_744_800_000,
        jitter: || 0.5,
    };
    let run = run_periodic(
        &mut scheduler,
        &calendar,
        shutdown,
        runtime,
        |_| {
            let start = start.take().unwrap();
            let finished = finished.take().unwrap();
            async move {
                start.send(()).unwrap();
                finished.await.unwrap();
                Ok::<_, ()>(())
            }
        },
        |result| {
            result.unwrap();
            completed.set(true);
        },
    );
    let control = async {
        started.await.unwrap();
        stop.send(true).unwrap();
        assert!(!completed.get());
        finish.send(()).unwrap();
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(run, control);
    })
    .await
    .unwrap();
    assert!(completed.get());
}
