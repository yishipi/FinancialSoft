use chrono::NaiveDate;
use finsoft_core::{calendar::TradingCalendar, exchange::DailyBar};
use finsoft_engine::{
    position::PositionSettings,
    scan::{
        PreparedTarget, ScanHistory, ScanOutcome, ScanQuote, ScanSettings, ScanTrigger, TargetScan,
        record_single_target,
    },
    scoring::Thresholds,
};
use finsoft_storage::{LedgerReader, LedgerWriteError, LedgerWriter, WatchVersion};
use rusqlite::Connection;
use serde_json::Value;
use std::{cell::Cell, path::Path, process::Command};

#[test]
fn replays_node_single_target_endpoint_and_compares_archived_decisions() {
    compare_node_scans("scan_reference.mjs");
}

#[test]
fn replays_node_peak_and_chandelier_and_compares_the_committed_checkpoint() {
    compare_node_scans("protection_reference.mjs");
}

fn compare_node_scans(script: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let copies = tempfile::tempdir().unwrap();
    let output = Command::new("node")
        .current_dir(root)
        .arg(format!("crates/finsoft-engine/tests/{script}"))
        .arg(copies.path())
        .output()
        .expect("启动 Node 单标扫描接口");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let oracle: Value = serde_json::from_slice(&output.stdout).unwrap();
    let calendar = TradingCalendar::default();
    let settings = ScanSettings {
        inputs: PositionSettings {
            costs: serde_json::from_value(oracle["costs"].clone()).unwrap(),
            calendar: &calendar,
            decision_key: oracle["key"].as_str().unwrap(),
            source_domain: "sandbox",
        },
        global_strategy: "balanced",
        thresholds: Thresholds::default(),
    };
    for sample in oracle["samples"].as_array().unwrap() {
        let file = copies.path().join(sample["filename"].as_str().unwrap());
        compare_scan(&file, sample, &settings);
    }
}

fn compare_scan(path: &Path, sample: &Value, settings: &ScanSettings<'_>) {
    let input = &sample["input"];
    let label = sample["label"].as_str().unwrap();
    let observation = &input["quote"];
    let date = |value: &Value| {
        value
            .as_str()
            .map(|date| date.parse::<NaiveDate>().unwrap())
    };
    let bars: Vec<DailyBar> = serde_json::from_value(input["dailyKline"].clone()).unwrap();
    let strategy_bars: Vec<DailyBar> =
        serde_json::from_value(input["strategyBars"].clone()).unwrap();
    let index_bars: Vec<DailyBar> = serde_json::from_value(input["indexBars"].clone()).unwrap();
    let style_bars: Option<Vec<DailyBar>> =
        serde_json::from_value(input["styleBars"].clone()).unwrap();
    let calendar: Vec<NaiveDate> = input["positionCalendar"]
        .as_array()
        .map_or_else(Vec::new, |days| {
            days.iter().map(|day| date(day).unwrap()).collect()
        });
    let titles: Vec<_> = input["announcements"]
        .as_array()
        .unwrap()
        .iter()
        .map(|title| title.as_str().unwrap())
        .collect();
    let watch = WatchVersion {
        id: sample["watch"]["id"].as_str().unwrap().into(),
        revision: sample["watch"]["decisionRevision"].as_i64().unwrap(),
    };
    let mut ledger = LedgerWriter::open_existing(path).unwrap();
    let mut reader = LedgerReader::open(path).unwrap();
    let captured = input["capturedAt"].as_i64().unwrap();
    let now = sample["now"].as_i64().unwrap();
    let publish = sample["publishAt"].as_i64().unwrap();
    let ticks = Cell::new(0);
    let actual = record_single_target(
        &mut ledger,
        TargetScan {
            watch: &watch,
            id: "rust-scan-sample",
            session: "rust-test-session",
            started_at: captured as f64,
            captured_at: captured,
            decision_key: settings.inputs.decision_key,
            trigger: ScanTrigger::Manual,
            quote: ScanQuote {
                name: observation["name"].as_str(),
                date: date(&observation["quoteDate"]).unwrap(),
                observed_at: observation["quoteObservedAt"].as_i64(),
                price: observation["price"].as_f64(),
                previous_close: observation["prevClose"].as_f64(),
                open: observation["open"].as_f64(),
                high: observation["high"].as_f64(),
                low: observation["low"].as_f64(),
                limit_down: observation["limitDown"].as_f64(),
                limit_up: observation["limitUp"].as_f64(),
                change: observation["pctChange"].as_f64(),
                volume: observation["volume"].as_f64(),
                volume_ratio: observation["volumeRatio"].as_f64(),
                main_inflow: observation["mainNetInflow"].as_f64(),
                main_ratio: observation["mainNetRatio"].as_f64(),
                dynamic_pe: observation["peDynamic"].as_f64(),
                turnover_rate: observation["turnoverRate"].as_f64(),
                unverified: input["unverified"] == true,
            },
            history: ScanHistory {
                revision: input["revision"].as_i64(),
                last: date(&input["last"]),
                domain: "sandbox",
                aligned: input["aligned"] == true,
                daily_error: None,
                valuation_pause: None,
                position_basis_unverified: false,
            },
            quote_dependencies: input["auxiliary"].as_array().unwrap().clone(),
            verification_required: input["verificationRequired"] == true,
            analysis: PreparedTarget {
                daily_bars: &bars,
                announcements: &titles,
                strategy_bars: &strategy_bars,
                benchmark_bars: &index_bars,
                style_bars: style_bars.as_deref(),
                position_calendar: &calendar,
                style_benchmark: style_bars.as_ref().map(|_| "sh000300"),
                style_revision: style_bars.as_ref().map(|_| 2),
                style_last: style_bars
                    .as_ref()
                    .and_then(|bars| bars.last().map(|bar| bar.date)),
                reasons: Vec::new(),
                risks: Vec::new(),
            },
        },
        settings,
        || {
            let index = ticks.get();
            ticks.set(index + 1);
            if index == 0 { now } else { publish }
        },
    );
    let snapshot = reader.snapshot().unwrap();
    let target = &sample["watch"]["secid"];
    let latest = snapshot
        .latest_signals
        .iter()
        .find(|row| row["targetKey"] == *target);
    let archive: Vec<_> = snapshot
        .signal_history
        .iter()
        .filter(|row| row["targetKey"] == *target)
        .collect();
    if sample["protection"] == true {
        let saved = snapshot
            .watchlist
            .iter()
            .find(|row| row["id"] == watch.id)
            .unwrap();
        compare_protection(saved, &sample["after"], label);
    }
    assert_eq!(
        archive.len() as u64,
        sample["history"].as_u64().unwrap(),
        "{label}: {actual:?}"
    );
    match actual {
        Ok(ScanOutcome::Published(signal)) => {
            assert_eq!(sample["status"], 200, "{label}");
            assert_eq!(signal.action, sample["result"]["action"], "{label}");
            assert_eq!(
                signal.score,
                sample["result"]["score"].as_u64().unwrap() as u8,
                "{label}"
            );
        }
        Ok(ScanOutcome::Paused { reason, archived }) => {
            assert_eq!(sample["status"], 200, "{label}");
            assert_eq!(
                reason, sample["result"]["levels"]["dataPausedReason"],
                "{label}"
            );
            assert!(archived, "{label}");
        }
        Ok(ScanOutcome::Retained(row)) => {
            assert_eq!(sample["retained"], true, "{label}");
            assert_eq!(row["signalId"], sample["result"]["id"], "{label}");
        }
        Ok(ScanOutcome::Expired) => {
            assert_eq!(sample["expire"], true, "{label}");
            assert_eq!(sample["result"]["code"], "data_unavailable", "{label}");
        }
        Err(LedgerWriteError::HistoryChanged) => {
            assert_eq!(sample["status"], 409, "{label}");
            assert_eq!(sample["result"]["code"], "busy", "{label}");
        }
        other => panic!("{label}: {other:?}"),
    }
    let connection = Connection::open(path).unwrap();
    let persisted_pause: String = connection
        .query_row(
            "SELECT coalesce((SELECT reason FROM market_scan_pauses WHERE watchId=?), '')",
            [&watch.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(persisted_pause, sample["persistedPause"], "{label}");
    if let Some(latest) = latest {
        let expected = &sample["latest"];
        assert!(!expected.is_null(), "{label}");
        compare_signal(latest, expected, label);
        if sample["retained"] != true {
            let short = latest["shortTerm"]
                .as_str()
                .map_or(Value::Null, |raw| serde_json::from_str(raw).unwrap());
            compare_json(
                &short,
                &expected["shortTerm"],
                &format!("{label}.shortTerm"),
            );
        }
        if sample["protection"] == true {
            let levels: Value = serde_json::from_str(latest["levels"].as_str().unwrap()).unwrap();
            for field in [
                "peakPrice",
                "maxGainPct",
                "profitPct",
                "trailingStopPrice",
                "chandelierStop",
                "decisionBasis",
            ] {
                compare_json(
                    &levels[field],
                    &expected["levels"][field],
                    &format!("{label}.{field}"),
                );
            }
        }
        let current_archived = archive
            .iter()
            .find(|row| row["id"] == latest["signalId"])
            .unwrap();
        compare_signal(current_archived, expected, label);
    } else {
        assert!(sample["latest"].is_null(), "{label}");
    }
}

fn compare_protection(actual: &finsoft_storage::LedgerRow, expected: &Value, label: &str) {
    for field in [
        "peakPrice",
        "entryDayPeak",
        "manualPeakPrice",
        "peakNeedsReview",
        "stopInitPrice",
        "stopEffectivePrice",
        "decisionRevision",
    ] {
        assert_eq!(
            actual[field].as_f64(),
            expected[field].as_f64(),
            "{label}: {field}"
        );
    }
    for field in [
        "stopStage",
        "stopAnchorBasisAt",
        "stopLastFinalizedDate",
        "stopHistoryRevision",
    ] {
        assert_eq!(actual[field], expected[field], "{label}: {field}");
    }
    let snapshot = |value: &Value| {
        value
            .as_str()
            .map_or(Value::Null, |raw| serde_json::from_str(raw).unwrap())
    };
    compare_json(
        &snapshot(&actual["stopInputSnapshot"]),
        &snapshot(&expected["stopInputSnapshot"]),
        label,
    );
}

fn compare_json(actual: &Value, expected: &Value, field: &str) {
    match (actual, expected) {
        (Value::Number(_), Value::Number(_)) => {
            assert_eq!(actual.as_f64(), expected.as_f64(), "{field}")
        }
        (Value::Object(actual), Value::Object(expected)) => {
            assert_eq!(actual.len(), expected.len(), "{field}");
            for (key, value) in actual {
                compare_json(value, &expected[key], &format!("{field}.{key}"));
            }
        }
        _ => assert_eq!(actual, expected, "{field}"),
    }
}

fn compare_signal(actual: &finsoft_storage::LedgerRow, expected: &Value, label: &str) {
    for field in ["score", "confidence", "price", "pctChange"] {
        assert_eq!(
            actual[field].as_f64(),
            expected[field].as_f64(),
            "{label}: {field}"
        );
    }
    for field in [
        "action",
        "actionLabel",
        "capturedAt",
        "targetName",
        "targetKind",
    ] {
        assert_eq!(actual[field], expected[field], "{label}: {field}");
    }
    let dims: Value = serde_json::from_str(actual["dimensions"].as_str().unwrap()).unwrap();
    assert_eq!(dims, expected["dimensions"], "{label}");
    let levels: Value = serde_json::from_str(actual["levels"].as_str().unwrap()).unwrap();
    for field in [
        "quoteDate",
        "quoteObservedAt",
        "quoteUnverified",
        "quoteTradePending",
        "positionQuotePending",
        "decisionRevision",
        "watchId",
        "decisionSettingsKey",
        "marketHistoryRevision",
        "marketHistoryLastDate",
        "benchmarkHistoryRevision",
        "benchmarkHistoryLastDate",
        "dataPausedReason",
        "verificationRequired",
        "sellableShares",
        "quoteDependencies",
        "reviewEvidence",
    ] {
        assert_eq!(levels[field], expected["levels"][field], "{label}: {field}");
    }
}
