use finsoft_core::{calendar::TradingCalendar, exchange::DailyBar};
use finsoft_engine::{
    position::PositionSettings,
    scan::{
        ObservedTarget, PreparedTarget, ScanOutcome, ScanSettings, ScanTrigger,
        collect_shadow_observation, record_observed_target,
    },
    scheduler::{ScanCadence, ScanScheduler, SchedulerState, publish_periodic_observations},
    scoring::Thresholds,
};
use finsoft_market::{
    AlignedPrices, Collector, History, HistoryDisputes, HttpSources, Instrument, Observation,
    Pause, Phase, Quote, QuoteStatus, Vendor,
};
use finsoft_storage::{
    LedgerReader, LedgerWriteError, LedgerWriter, SHADOW_HISTORY_DOMAIN, WatchVersion,
};
use serde_json::Value;
use std::{future::ready, path::Path, process::Command, time::Duration};

#[tokio::test]
async fn scheduled_observations_publish_verified_history_and_match_node_signals() {
    let tmp = tempfile::tempdir().unwrap();
    let oracle = reference_ledger(tmp.path());
    let path = tmp.path().join("shadow.sqlite");
    let mut writer = LedgerWriter::open_existing(&path).unwrap();
    let mut reader = LedgerReader::open(&path).unwrap();
    let calendar = TradingCalendar::default();
    let settings = ScanSettings {
        inputs: PositionSettings {
            costs: serde_json::from_value(oracle["costs"].clone()).unwrap(),
            calendar: &calendar,
            decision_key: oracle["key"].as_str().unwrap(),
            source_domain: SHADOW_HISTORY_DOMAIN,
        },
        global_strategy: "balanced",
        thresholds: Thresholds::default(),
    };
    let watch = WatchVersion {
        id: oracle["watch"]["id"].as_str().unwrap().into(),
        revision: oracle["watch"]["decisionRevision"].as_i64().unwrap(),
    };
    let state = SchedulerState {
        cadence: ScanCadence {
            allow_outside_hours: true,
            ..Default::default()
        },
        ledger_writer_active: true,
        busy: false,
        switching_mode: false,
        cron_due: false,
    };
    let mut scheduler = ScanScheduler::default();
    let mut slot: Option<Value> = None;
    for (i, expected) in oracle["samples"].as_array().unwrap().iter().enumerate() {
        let mut observation = sample(expected);
        let now = observation.captured_at;
        let id = format!("shadow-{i}");
        // A genuine collector fault can have good-looking OHLC. The identified pause takes precedence.
        if i == 1 {
            observation.pause = Some(Pause::VerificationRequired);
        }
        if i == 3 {
            let before = writer.shadow_market_snapshot("sh600000").unwrap();
            let crossed_close = sample(&oracle["samples"][2]);
            let expired = record_observed_target(
                &mut writer,
                observed_target(&settings, &watch, &crossed_close, "finalizing"),
                &settings,
                || now,
            )
            .unwrap();
            assert!(matches!(
                expired,
                ScanOutcome::Paused {
                    archived: false,
                    ..
                }
            ));
            let duplicate = record_observed_target(
                &mut writer,
                observed_target(&settings, &watch, &observation, "shadow-0"),
                &settings,
                || now,
            );
            assert!(matches!(duplicate, Err(LedgerWriteError::SnapshotChanged)));
            assert_eq!(
                before,
                writer.shadow_market_snapshot("sh600000").unwrap(),
                "定稿发布与信号写入必须一起回滚"
            );
        }
        let result = tick(
            &mut scheduler,
            &mut writer,
            &state,
            &settings,
            observed_target(&settings, &watch, &observation, &id),
            now,
        )
        .await;
        let snapshot = reader.snapshot().unwrap();
        let persisted: Value =
            serde_json::from_str(&writer.shadow_market_snapshot("sh600000").unwrap().unwrap())
                .unwrap();
        let signal = &snapshot.latest_signals[0];
        if i == 1 {
            assert!(matches!(
                result,
                ScanOutcome::Paused {
                    archived: false,
                    ..
                }
            ));
            assert_eq!(&signal["capturedAt"], slot.as_ref().unwrap());
            let db = rusqlite::Connection::open(&path).unwrap();
            let verification: i64 = db.query_row("SELECT verificationRequired FROM market_scan_pauses WHERE targetKey='1.600000'", [], |row| row.get(0)).unwrap();
            assert_eq!(verification, 1);
            continue;
        }
        assert!(matches!(result, ScanOutcome::Published(_)), "{result:?}");
        assert_eq!(signal["price"], expected["price"]);
        assert_eq!(signal["score"], expected["score"]);
        assert_eq!(signal["action"], expected["action"]);
        assert_eq!(
            persisted["finalizedDate"],
            observation.required_through.to_string()
        );
        assert_eq!(persisted["priceRevision"], 0);
        assert_eq!(persisted["raw"].as_array().unwrap().len(), 3);
        assert_eq!(persisted["finalizedVendors"].as_array().unwrap().len(), 2);
        assert_eq!(snapshot.signal_history.len(), if i == 3 { 2 } else { 1 });
        let db = rusqlite::Connection::open(&path).unwrap();
        let pauses: u32 = db
            .query_row("SELECT count(*) FROM market_scan_pauses", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(pauses, 0);
        slot = Some(signal["capturedAt"].clone());
    }

    let expected = oracle["samples"].as_array().unwrap().last().unwrap();
    let before = writer.shadow_market_snapshot("sh600000").unwrap();
    let mut conflicting = sample(expected);
    conflicting.history.as_mut().unwrap().raw[0].high += 0.01;
    let mut same_source = sample(expected);
    same_source.history.as_mut().unwrap().final_proof = vec![Vendor::Tencent, Vendor::Tencent];
    for invalid in [&conflicting, &same_source] {
        let rejected = tick(
            &mut ScanScheduler::default(),
            &mut writer,
            &state,
            &settings,
            observed_target(&settings, &watch, invalid, "conflict"),
            invalid.captured_at + 60_000,
        )
        .await;
        assert!(matches!(
            rejected,
            ScanOutcome::Paused {
                archived: false,
                ..
            }
        ));
    }
    assert_eq!(before, writer.shadow_market_snapshot("sh600000").unwrap());
    assert_eq!(reader.snapshot().unwrap().signal_history.len(), 2);
}

/// 需要真实上游。只建临时 SQLite，完成一轮外部取数和次轮检查点恢复。
#[tokio::test]
#[ignore = "使用真实上游行情，单独运行"]
async fn live_collector_scheduler_and_shadow_ledger_round_trip() {
    let tmp = tempfile::tempdir().unwrap();
    let oracle = reference_ledger(tmp.path());
    let path = tmp.path().join("shadow.sqlite");
    let calendar = TradingCalendar::default();
    let settings = ScanSettings {
        inputs: PositionSettings {
            costs: serde_json::from_value(oracle["costs"].clone()).unwrap(),
            calendar: &calendar,
            decision_key: oracle["key"].as_str().unwrap(),
            source_domain: SHADOW_HISTORY_DOMAIN,
        },
        global_strategy: "balanced",
        thresholds: Thresholds::default(),
    };
    let watch = WatchVersion {
        id: oracle["watch"]["id"].as_str().unwrap().into(),
        revision: oracle["watch"]["decisionRevision"].as_i64().unwrap(),
    };
    let state = SchedulerState {
        cadence: ScanCadence {
            allow_outside_hours: true,
            ..Default::default()
        },
        ledger_writer_active: true,
        busy: false,
        switching_mode: false,
        cron_due: false,
    };
    let collector = Collector::new(
        HttpSources::new(Duration::from_secs(6)).unwrap(),
        TradingCalendar::default(),
    );
    for i in 0..2 {
        let mut writer = LedgerWriter::open_existing(&path).unwrap();
        let observation =
            collect_shadow_observation(&writer, &collector, "sh600000".parse().unwrap(), 260)
                .await
                .unwrap();
        assert!(
            observation.pause.is_none(),
            "{:?} {:?}",
            observation.pause,
            observation.source_issues
        );
        let last = observation.required_through;
        let expected = observation.aligned_prices.as_ref().unwrap().close;
        let now = observation.captured_at;
        let outcome = tick(
            &mut ScanScheduler::default(),
            &mut writer,
            &state,
            &settings,
            observed_target(&settings, &watch, &observation, &format!("live-shadow-{i}")),
            now,
        )
        .await;
        assert!(matches!(outcome, ScanOutcome::Published(_)), "{outcome:?}");
        let stored: Value =
            serde_json::from_str(&writer.shadow_market_snapshot("sh600000").unwrap().unwrap())
                .unwrap();
        assert_eq!(stored["finalizedDate"], last.to_string());
        let snapshot = LedgerReader::open(&path).unwrap().snapshot().unwrap();
        assert_eq!(snapshot.latest_signals[0]["price"], expected);
        println!(
            "round {} finalized {last}, sources {}",
            i + 1,
            stored["finalizedVendors"]
        );
    }
}

fn reference_ledger(root: &Path) -> Value {
    let output = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .arg("crates/finsoft-engine/tests/market_pipeline_reference.mjs")
        .arg(root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

async fn tick(
    scheduler: &mut ScanScheduler,
    writer: &mut LedgerWriter,
    state: &SchedulerState,
    settings: &ScanSettings<'_>,
    target: ObservedTarget<'_>,
    now: i64,
) -> ScanOutcome {
    scheduler
        .tick(
            state,
            settings.inputs.calendar,
            || now,
            || 0.5,
            |_| {
                let mut outcomes =
                    publish_periodic_observations(writer, [target], settings, || now);
                ready(outcomes.pop().unwrap().1)
            },
        )
        .await
        .unwrap()
        .unwrap()
}

fn observed_target<'a>(
    settings: &ScanSettings<'a>,
    watch: &'a WatchVersion,
    observation: &'a Observation,
    id: &'a str,
) -> ObservedTarget<'a> {
    ObservedTarget {
        watch,
        id,
        session: "shadow",
        decision_key: settings.inputs.decision_key,
        trigger: ScanTrigger::Manual,
        observation,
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
        quote_dependencies: Vec::new(),
        fund_flow: None,
    }
}

fn sample(source: &Value) -> Observation {
    let instrument: Instrument = "sh600000".parse().unwrap();
    let quote = &source["quote"];
    let date = quote["quoteDate"].as_str().unwrap().parse().unwrap();
    let finalized = source["finalized"].as_bool().unwrap();
    let raw: Vec<DailyBar> = serde_json::from_value(source["raw"].clone()).unwrap();
    let as_of = raw.last().unwrap().date;
    let history = History {
        adjusted: raw.clone(),
        raw,
        raw_vendor: Vendor::Tencent,
        adjusted_vendor: Vendor::Tencent,
        final_proof: vec![Vendor::Tencent, Vendor::Sina],
        adjusted_from_raw: false,
        price_revision: 0,
        revision: Default::default(),
    };
    let at = source["now"].as_i64().unwrap();
    Observation {
        verified_disputes: Default::default(),
        history_base: None,
        history_version: Some(history.version(&instrument)),
        instrument: instrument.clone(),
        started_at: at - 5,
        captured_at: at,
        market_date: date,
        phase: if finalized {
            Phase::Finalized
        } else {
            Phase::Intraday
        },
        required_through: as_of,
        quote: Some(Quote {
            instrument,
            vendor: Vendor::Tencent,
            name: Some("浦发银行".into()),
            observed_at: quote["quoteObservedAt"].as_i64(),
            quote_date: Some(date),
            price: quote["price"].as_f64().unwrap(),
            prev_close: 10.0,
            open: quote["open"].as_f64(),
            high: quote["high"].as_f64(),
            low: quote["low"].as_f64(),
            limit_down: None,
            limit_up: None,
            volume: quote["volume"].as_f64(),
            volume_ratio: None,
            amount: None,
        }),
        quote_status: Some(QuoteStatus::Current),
        history: Some(history),
        aligned_prices: Some(AlignedPrices {
            date,
            open: 10.0,
            high: 10.1,
            low: 10.0,
            close: 10.1,
            finalized,
        }),
        pause: None,
        verification_url: None,
        source_issues: Vec::new(),
        history_disputes: HistoryDisputes::default(),
    }
}
