use chrono::{DateTime, NaiveDate};
use finsoft_core::calendar::TradingCalendar;
use finsoft_core::costs::TradingCosts;
use finsoft_core::exchange::{
    Kind, Symbol, can_sell_on_purchase_day, exchange_limits, order_quantity,
};
use finsoft_core::risk::{
    ChandelierInput, StopStage, chandelier_exit, chandelier_stop_cooling, distribute_whole_shares,
};
use finsoft_core::strategy::chandelier_atr;

fn date(value: &str) -> NaiveDate {
    value.parse().unwrap()
}

fn timestamp(value: &str) -> i64 {
    DateTime::parse_from_rfc3339(value)
        .unwrap()
        .timestamp_millis()
}

fn symbol(code: &str, market: &str, kind: Kind) -> Symbol {
    Symbol {
        code: code.to_owned(),
        market: market.to_owned(),
        kind,
    }
}

#[test]
fn chandelier_cooldown_counts_only_distinct_finalized_dates_after_the_shanghai_sale_date() {
    let sold = DateTime::parse_from_rfc3339("2026-12-14T16:05:00Z").unwrap();
    let verified = [
        "2026-12-15",
        "2026-12-16",
        "2026-12-17",
        "2026-12-18",
        "2026-12-18",
        "2026-12-21",
        "2026-12-22",
    ]
    .map(date);
    assert!(chandelier_stop_cooling(
        Some(sold),
        Some(date("2026-12-14")),
        verified
    ));
    assert!(chandelier_stop_cooling(
        Some(sold),
        Some(date("2026-12-21")),
        verified
    ));
    assert!(!chandelier_stop_cooling(
        Some(sold),
        Some(date("2026-12-22")),
        verified
    ));
    assert!(!chandelier_stop_cooling(
        None,
        Some(date("2026-12-22")),
        verified
    ));
    assert!(!chandelier_stop_cooling(Some(sold), None, verified));
}

#[test]
fn beijing_time_and_final_bar_boundary() {
    let calendar = TradingCalendar::default();
    assert_eq!(
        calendar.latest_completed_date(timestamp("2026-10-08T07:04:59Z")),
        Some(date("2026-09-30"))
    );
    assert_eq!(
        calendar.latest_completed_date(timestamp("2026-10-08T07:05:00Z")),
        Some(date("2026-10-08"))
    );
    assert_eq!(
        calendar.expected_dates(date("2026-09-30"), date("2026-10-08")),
        [date("2026-09-30"), date("2026-10-08")]
    );
    let configured = TradingCalendar::new([date("2026-10-08")]);
    assert_eq!(
        configured.latest_completed_date(timestamp("2026-10-08T07:05:00Z")),
        Some(date("2026-09-30"))
    );
}

#[test]
fn exchange_rules_keep_integer_rounding_and_board_constraints() {
    let session = date("2026-06-01");
    assert_eq!(
        exchange_limits(1.15, &symbol("600000", "SH", Kind::Stock), session),
        (1.04, 1.27)
    );
    assert_eq!(
        exchange_limits(1.155, &symbol("588000", "SH", Kind::Etf), session),
        (0.924, 1.386)
    );
    assert_eq!(
        order_quantity(&symbol("688001", "SH", Kind::Stock)),
        (200.0, 1.0)
    );
    assert_eq!(
        order_quantity(&symbol("920799", "BJ", Kind::Stock)),
        (100.0, 1.0)
    );
    assert!(can_sell_on_purchase_day(
        &symbol("518880", "SH", Kind::Etf),
        session
    ));
    assert!(!can_sell_on_purchase_day(
        &symbol("510300", "SH", Kind::Etf),
        session
    ));
    assert_eq!(distribute_whole_shares(101, 3_000_000), (131, 0.3));
}

#[test]
fn chandelier_stages_are_monotonic_within_one_price_basis() {
    let check = |peak, previous_stop| {
        chandelier_exit(ChandelierInput {
            entry_price: 10.0,
            initial_stop: None,
            entry_atr: 0.5,
            current_atr: 0.5,
            peak,
            total_cost: 10_005.0,
            shares: 1000.0,
            previous_stop,
            close: Some(12.0),
            costs: TradingCosts::default(),
            tax: 0.0005,
            tick: 0.01,
        })
        .unwrap()
    };
    let init = check(10.0, None);
    assert_eq!((init.stage, init.effective_stop), (StopStage::Init, 9.0));
    let breakeven = check(10.75, Some((init.effective_stop, init.stage)));
    assert_eq!(
        (breakeven.stage, breakeven.effective_stop),
        (StopStage::Breakeven, 10.02)
    );
    let chandelier = check(12.0, Some((breakeven.effective_stop, breakeven.stage)));
    assert_eq!(
        (chandelier.stage, chandelier.effective_stop),
        (StopStage::Chandelier, 10.9)
    );
    let after_pullback = check(10.75, Some((chandelier.effective_stop, chandelier.stage)));
    assert_eq!(
        (after_pullback.stage, after_pullback.effective_stop),
        (StopStage::Chandelier, 10.9)
    );
}

#[test]
fn chandelier_atr_distinguishes_halted_from_invalid_volume() {
    let traded: finsoft_core::exchange::DailyBar = serde_json::from_value(serde_json::json!({
        "date": "2026-06-01", "open": 10, "close": 10, "high": 11, "low": 9, "volume": 100
    }))
    .unwrap();
    let mut bars = vec![traded; 18];
    bars[8].volume = Some(0.0);
    assert_eq!(chandelier_atr(&bars), 0.0);
    bars[8].high = 10.0;
    bars[8].low = 10.0;
    assert_eq!(chandelier_atr(&bars), 2.0);
}
