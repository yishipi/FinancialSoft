use finsoft_core::{
    calendar::TradingCalendar,
    exchange::DailyBar,
    short_term::{ShortQuote, analyze_market, analyze_target},
};
use serde_json::Value;
use std::{path::Path, process::Command};

#[test]
fn eight_native_models_and_market_diagnostics_match_node() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new("node")
        .current_dir(root)
        .arg("crates/finsoft-engine/tests/short_reference.mjs")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixtures: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    let calendar = TradingCalendar::default();
    for sample in fixtures {
        let label = sample["name"].as_str().unwrap();
        let bars: Vec<DailyBar> = serde_json::from_value(sample["bars"].clone()).unwrap();
        let benchmark: Vec<DailyBar> = serde_json::from_value(sample["benchmark"].clone()).unwrap();
        let quote = &sample["quote"];
        let quote = ShortQuote {
            date: quote["quoteDate"].as_str().unwrap().parse().unwrap(),
            price: quote["price"].as_f64(),
            open: quote["open"].as_f64(),
            high: quote["high"].as_f64(),
            low: quote["low"].as_f64(),
            previous: quote["prevClose"].as_f64(),
            pct_change: quote["pctChange"].as_f64(),
            volume_ratio: quote["volumeRatio"].as_f64(),
        };
        let result = analyze_target(&bars, &benchmark, &quote, &calendar);
        let (action, action_label) = match result.score {
            82..=100 => ("strong_buy", "强烈建议买入"),
            70..=81 => ("buy", "建议逢低买入"),
            0..=20 => ("strong_sell", "强烈建议卖出"),
            21..=32 => ("sell", "建议逢高减仓"),
            _ => ("hold", "观望 / 持有"),
        };
        compare(
            &result.into_signal(action, action_label),
            &sample["expected"],
            label,
        );
        compare(&analyze_market(&bars, &quote), &sample["market"], label);
    }
}

fn compare(actual: &Value, expected: &Value, path: &str) {
    match (actual, expected) {
        (Value::Number(_), Value::Number(_)) => {
            assert_eq!(actual.as_f64(), expected.as_f64(), "{path}")
        }
        (Value::Object(actual), Value::Object(expected)) => {
            assert_eq!(actual.len(), expected.len(), "{path}");
            for (key, value) in actual {
                compare(value, &expected[key], &format!("{path}.{key}"));
            }
        }
        _ => assert_eq!(actual, expected, "{path}"),
    }
}
