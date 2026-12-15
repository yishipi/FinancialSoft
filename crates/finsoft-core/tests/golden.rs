use chrono::NaiveDate;
use finsoft_core::backtest::{BacktestInput, run_prepared};
use finsoft_core::daily::{DailyInput, compare};
use finsoft_core::ex_right::verify_distribution;
use finsoft_core::exchange::{DailyBar, Kind};
use finsoft_core::risk::{Position, holding_sale_availability};
use finsoft_core::rotation::{EtfHistory, RotationInput, run as run_rotation};
use serde_json::{Value, json};

/// 比较逐日与逐笔输出。仅给跨语言浮点运算留舍入误差，字段和顺序必须一致。
fn assert_json(actual: &Value, expected: &Value, path: &str) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) if path.ends_with(".shares") => {
            assert_eq!(a.as_f64(), b.as_f64(), "{path}");
        }
        (Value::Number(a), Value::Number(b)) if !a.is_i64() || !b.is_i64() => {
            let a = a.as_f64().expect("actual numeric value");
            let b = b.as_f64().expect("expected numeric value");
            let tolerance = 1e-10 + 1e-13 * a.abs().max(b.abs());
            assert!((a - b).abs() <= tolerance, "{path}: {a} != {b}");
        }
        (Value::Object(a), Value::Object(b)) => {
            assert_eq!(a.len(), b.len(), "{path}: field count");
            for (key, expected) in b {
                let path = format!("{path}.{key}");
                let actual = a.get(key).unwrap_or_else(|| panic!("missing {path}"));
                assert_json(actual, expected, &path);
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path}: array length");
            for (index, (actual, expected)) in a.iter().zip(b).enumerate() {
                assert_json(actual, expected, &format!("{path}[{index}]"));
            }
        }
        _ => assert_eq!(actual, expected, "{path}"),
    }
}

fn check_execution_fixture(source: &str) {
    let fixture: Value = serde_json::from_str(source).expect("golden fixture JSON");
    assert_eq!(fixture["schemaVersion"], 1);
    assert_eq!(fixture["engine"], "runBacktest");
    let input: BacktestInput =
        serde_json::from_value(fixture["input"].clone()).expect("golden input");
    let trace = run_prepared(&input).expect("replay prepared OHLC and factors");
    let mut actual = serde_json::to_value(trace).expect("serialize replay trace");
    if let Some(settlement) = fixture["input"].get("settlement") {
        let position: Position =
            serde_json::from_value(settlement["item"].clone()).expect("position input");
        let dates: Vec<NaiveDate> =
            serde_json::from_value(settlement["dates"].clone()).expect("settlement dates");
        actual["saleAvailability"] = Value::Array(dates.into_iter().map(|date| {
            let availability = holding_sale_availability(&position, date);
            json!({"date": date, "blocked": availability.blocked, "limited": availability.limited, "shares": availability.shares})
        }).collect());
    }
    assert_json(&actual, &fixture["expected"], "expected");
}

#[test]
fn price_limits_and_minimum_commission() {
    check_execution_fixture(include_str!(
        "../../../fixtures/golden/execution-min-5.json"
    ));
}

#[test]
fn price_limits_without_minimum_commission() {
    check_execution_fixture(include_str!(
        "../../../fixtures/golden/execution-min-0.json"
    ));
}

#[test]
fn t_plus_one() {
    check_execution_fixture(include_str!("../../../fixtures/golden/t-plus-one.json"));
}

fn check_daily_fixture(source: &str) {
    let fixture: Value = serde_json::from_str(source).expect("daily fixture");
    assert_eq!(fixture["schemaVersion"], 1);
    assert_eq!(fixture["engine"], "compareAllStrategies");
    let input: DailyInput = serde_json::from_value(fixture["input"].clone()).expect("daily input");
    let actual = serde_json::to_value(compare(input).expect("daily replay")).unwrap();
    assert_json(&actual, &fixture["expected"], "expected");
}

#[test]
fn raw_price_volume_strategies() {
    check_daily_fixture(include_str!("../../../fixtures/golden/strategies.json"));
}

#[test]
fn corporate_actions_end_to_end() {
    check_daily_fixture(include_str!(
        "../../../fixtures/golden/corporate-actions.json"
    ));
}

fn rotation_fixture() -> (Value, RotationInput) {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/golden/etf-rotation.json")).unwrap();
    assert_eq!(fixture["schemaVersion"], 1);
    assert_eq!(fixture["engine"], "runRotationBacktest");
    let mut input: RotationInput = serde_json::from_value(fixture["input"].clone()).unwrap();
    for (code, bars) in fixture["input"]["etfBars"].as_object().unwrap() {
        input.etf_history_map.insert(
            code.clone(),
            EtfHistory {
                raw_bars: serde_json::from_value(bars.clone()).unwrap(),
                ..EtfHistory::default()
            },
        );
    }
    (fixture["expected"].clone(), input)
}

#[test]
fn etf_rotation_end_to_end() {
    let (expected, input) = rotation_fixture();
    let result = run_rotation(input).unwrap();
    assert_eq!(result.coverage.usable_etf_count, 18);
    assert_eq!(result.holding_basis_break, None);
    assert_json(
        &serde_json::to_value(result.trace).unwrap(),
        &expected,
        "expected",
    );
}

#[test]
fn future_holding_basis_break_does_not_change_earlier_rotation() {
    let (expected, mut input) = rotation_fixture();
    let days = expected["days"].as_array().unwrap();
    let last = days.last().unwrap();
    let date: NaiveDate = serde_json::from_value(last["date"].clone()).unwrap();
    let held_code = last["holdingCode"].as_str().unwrap();
    input
        .etf_history_map
        .get_mut(held_code)
        .unwrap()
        .unverified_boundary_dates
        .insert(date);
    let result = run_rotation(input).unwrap();
    assert_eq!(
        result.holding_basis_break,
        Some((date, held_code.to_owned()))
    );
    let actual = serde_json::to_value(result.trace).unwrap();
    assert_json(
        &actual["days"],
        &Value::Array(days[..days.len() - 1].to_vec()),
        "prefix.days",
    );
    for key in ["executions", "rebalances"] {
        let before: Vec<_> = expected[key]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| serde_json::from_value::<NaiveDate>(row["date"].clone()).unwrap() < date)
            .cloned()
            .collect();
        assert!(!before.is_empty());
        assert_json(&actual[key], &Value::Array(before), key);
    }
}

#[test]
fn incomplete_rotation_pool_pauses_selection_without_selling_held_etf() {
    let (expected, mut input) = rotation_fixture();
    let rebalance_date: NaiveDate =
        serde_json::from_value(expected["rebalances"][1]["date"].clone()).unwrap();
    let held_code = expected["rebalances"][1]["from"].as_str().unwrap();
    let unavailable = input
        .etf_history_map
        .keys()
        .find(|code| code.as_str() != held_code)
        .unwrap()
        .clone();
    input
        .etf_history_map
        .get_mut(&unavailable)
        .unwrap()
        .unverified_boundary_dates
        .insert(rebalance_date);
    let result = run_rotation(input).unwrap();
    assert_eq!(result.holding_basis_break, None);
    assert!(result.coverage.selection_paused_days > 0);
    let actual = serde_json::to_value(result.trace).unwrap();
    let row = &actual["rebalances"][1];
    assert_eq!(row["date"], rebalance_date.to_string());
    assert_eq!(row["action"], "paused_coverage");
    assert_eq!(row["from"], held_code);
    assert_eq!(row["to"], held_code);
    assert_eq!(row["dataUnavailableCodes"], json!([unavailable]));
    let following = actual["days"]
        .as_array()
        .unwrap()
        .iter()
        .find(|day| {
            serde_json::from_value::<NaiveDate>(day["date"].clone()).unwrap() > rebalance_date
        })
        .unwrap();
    assert_eq!(following["holdingCode"], held_code);
}

#[test]
fn disclosed_distributions_match_node_events() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/golden/corporate-actions.json"
    ))
    .unwrap();
    let input = &fixture["input"];
    let raw: Vec<DailyBar> = serde_json::from_value(input["rawBars"].clone()).unwrap();
    let adjusted: Vec<DailyBar> = serde_json::from_value(input["bars"].clone()).unwrap();
    let expected: Vec<_> = fixture["expected"]["strategies"][0]["days"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|day| {
            day["corporateAction"]
                .as_object()
                .map(|_| day["corporateAction"].clone())
        })
        .collect();
    assert_eq!(expected.len(), 2);
    for node_event in expected {
        let date: NaiveDate = serde_json::from_value(node_event["date"].clone()).unwrap();
        let index = raw.iter().position(|bar| bar.date == date).unwrap();
        let day = &input["bars"][index];
        let previous_date = serde_json::from_value(day["exRightPreviousDate"].clone()).unwrap();
        let description = day["exRightDistribution"].as_str().unwrap();
        let event = verify_distribution(
            &raw[index - 1],
            &adjusted[index - 1],
            &raw[index],
            &adjusted[index],
            previous_date,
            description,
            Kind::Stock,
        )
        .unwrap();
        assert_json(
            &serde_json::to_value(event).unwrap(),
            &node_event,
            "corporateAction",
        );

        let mut bad = raw[index].clone();
        bad.reference_prev_close = Some(1.0);
        assert!(
            verify_distribution(
                &raw[index - 1],
                &adjusted[index - 1],
                &bad,
                &adjusted[index],
                previous_date,
                description,
                Kind::Stock
            )
            .is_none()
        );
    }
}
