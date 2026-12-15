use chrono::NaiveDate;
use finsoft_core::{
    calendar::TradingCalendar,
    strategy::{Action as StrategyAction, DayFactors, PositionContext, Strategy},
};
use finsoft_engine::{
    live::{Action, LiveTargetInput, decide_target},
    position::{PositionSettings, update_position},
};
use finsoft_storage::{LedgerReader, LedgerWriter};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::Value;
use std::{
    path::Path,
    process::Command,
    sync::{
        atomic::{AtomicI64, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

#[test]
fn node_endpoint_and_native_entry_accept_and_reject_the_same_position_requests() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let directory = tempfile::tempdir().unwrap();
    let output = Command::new("node")
        .current_dir(root)
        .arg("crates/finsoft-engine/tests/position_reference.mjs")
        .arg(directory.path())
        .output()
        .expect("启动 Node 持仓接口对照");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
    let costs = serde_json::from_value(expected["costs"].clone()).unwrap();
    let calendar = TradingCalendar::default();
    for sample in expected["samples"].as_array().unwrap() {
        let path = directory.path().join(sample["filename"].as_str().unwrap());
        let settings = PositionSettings {
            costs,
            calendar: &calendar,
            decision_key: expected["decisionKey"].as_str().unwrap(),
            source_domain: sample["domain"].as_str().unwrap(),
        };
        let mut ledger = LedgerWriter::open_existing(&path).unwrap();
        let mut reader = LedgerReader::open(&path).unwrap();
        let now = sample["now"].as_i64().unwrap();
        if sample["label"] == "有效预填价可以过账" {
            let before = reader.snapshot().unwrap().watchlist;
            reject_expired_after_write_lock(&path, &sample["input"], &settings, now);
            assert_eq!(reader.snapshot().unwrap().watchlist, before);
        }
        let result = update_position(&mut ledger, &sample["input"], &settings, || now);
        let actual_book = reader
            .snapshot()
            .unwrap()
            .watchlist
            .into_iter()
            .find(|row| row["id"] == sample["input"]["id"])
            .unwrap();
        let label = &sample["label"];
        match result {
            Ok(row) => {
                assert_eq!(sample["status"], 200, "{label}");
                assert_eq!(row, actual_book, "{label}");
            }
            Err(error) => {
                assert_eq!(sample["status"], error.status, "{label}: {error:?}");
                assert_eq!(sample["code"], error.code, "{label}");
            }
        }
        compare_row(&Value::Object(actual_book), &sample["row"], label);
    }
    for sample in expected["live"].as_array().unwrap() {
        compare_live_decision(sample);
    }
}

/// 在真实 SQLite 写锁后模拟换分钟，断言预填价按实际取得写锁的时间判断。
fn reject_expired_after_write_lock(
    path: &Path,
    body: &Value,
    settings: &PositionSettings<'_>,
    now: i64,
) {
    let mut blocker = Connection::open(path).unwrap();
    let lock = blocker
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let time = AtomicI64::new(now);
    let (start, started) = mpsc::channel();
    let (sample, sampled) = mpsc::channel();
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let mut ledger = LedgerWriter::open_existing(path).unwrap();
            start.send(()).unwrap();
            update_position(&mut ledger, body, settings, || {
                let now = time.load(Ordering::SeqCst);
                sample.send(now).unwrap();
                now
            })
        });
        started.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(
            sampled.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        time.store(now + 60_000, Ordering::SeqCst);
        lock.commit().unwrap();
        let error = worker.join().unwrap().unwrap_err();
        assert_eq!(sampled.try_recv().unwrap(), now + 60_000);
        assert_eq!(
            (error.status, error.code),
            (409, "position_prefill_expired")
        );
    });
}

fn compare_live_decision(sample: &Value) {
    let as_date = |value: &Value| value.as_str().unwrap().parse::<NaiveDate>().unwrap();
    let dates: Vec<_> = sample["verified"]
        .as_array()
        .unwrap()
        .iter()
        .map(as_date)
        .collect();
    let finalized = as_date(&sample["finalized"]);
    let watch = sample["watch"].as_object().unwrap();
    let factors: Option<DayFactors> = serde_json::from_value(sample["factors"].clone()).unwrap();
    let action = |key: &Value| match key.as_str().unwrap() {
        "buy" => Action::Buy,
        "strong_buy" => Action::StrongBuy,
        "hold" => Action::Hold,
        other => panic!("意外的 Node 动作 {other}"),
    };
    let cooling = sample["cooling"].as_bool().unwrap();
    let result = decide_target(
        LiveTargetInput {
            watch,
            strategy: Some(Strategy::AtrVolTrend),
            factors: factors.as_ref(),
            position: PositionContext::default(),
            strategy_dates: factors.as_ref().map_or(&[], |_| dates.as_slice()),
            aligned_daily_dates: Some(&dates),
            position_calendar: &dates,
            market_history_through: Some(finalized),
        },
        |signal| {
            if cooling {
                assert!(signal.is_none(), "冷却期间不运行第 9 套策略");
            } else {
                assert_eq!(
                    signal.unwrap().action,
                    StrategyAction::Buy,
                    "解禁后恢复真实策略买点"
                );
            }
            action(&sample["candidate"])
        },
    );
    assert_eq!(result.action, action(&sample["action"]), "{finalized}");
    assert_eq!(result.risk.is_some(), cooling, "{finalized}");
}

fn compare_row(actual: &Value, expected: &Value, label: &Value) {
    let row = actual.as_object().unwrap();
    assert_eq!(row.len(), expected.as_object().unwrap().len(), "{label}");
    for (key, value) in row {
        let expected = &expected[key];
        if value.is_number() && expected.is_number() {
            assert_eq!(value.as_f64(), expected.as_f64(), "{label}: {key}");
        } else {
            assert_eq!(value, expected, "{label}: {key}");
        }
    }
}
