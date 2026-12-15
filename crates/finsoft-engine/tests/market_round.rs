use chrono::{DateTime, SecondsFormat};
use finsoft_core::{calendar::TradingCalendar, exchange::DailyBar};
use finsoft_engine::{
    market_scan::{MarketScan, MarketScanOutcome, publish_market_scan},
    position::PositionSettings,
    runtime::{Dispatch, RadarResult, RuntimeJobs, ScanPurpose, ScanRuntime},
    scan::{ScanSettings, ScanTrigger},
    scheduler::{RuntimeInputs, ScanCadence, SchedulerState},
    scoring::Thresholds,
    summary::{
        SummaryExecution, SummaryMessage, SummaryOutcome, SummaryTransport, SummaryWork,
        run_summary_plan,
    },
};
use finsoft_market::{
    AlignedPrices, Breadth, History, IndexObservation, Instrument, MarketOverview, Observation,
    Phase, Quote, QuoteStatus, Vendor, replay_market_breadth,
};
use finsoft_storage::{
    LedgerReader, LedgerWriter, SHADOW_HISTORY_DOMAIN, SignalExpectation, SignalWrite, SummaryPlan,
    WatchVersion,
};
use serde_json::{Value, json};
use std::{path::Path, process::Command};

#[tokio::test]
#[ignore = "使用真实行情源，写入临时影子账本"]
async fn live_runtime_collects_market_and_watchlist_into_the_shadow_copy() {
    use finsoft_engine::{
        native_jobs::NativeMarketJobs,
        push::{NotificationTransport, PushSettings, SmtpSettings},
    };
    use finsoft_market::{Collector, HttpSources};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("baseline.sqlite");
    let shadow = tmp.path().join("runtime.sqlite");
    let fixture = oracle(&source);
    // 独立验收只跑一轮普通行情。临时计划不会输出任何真实通知。
    rusqlite::Connection::open(&source)
        .unwrap()
        .execute("UPDATE plans SET enabled=0", [])
        .unwrap();
    let mut writer = LedgerWriter::create_shadow_copy(&source, &shadow).unwrap();
    let calendar = TradingCalendar::default();
    let settings = settings(&fixture, &calendar);
    let collector = Collector::new(
        HttpSources::new(Duration::from_secs(6)).unwrap(),
        TradingCalendar::default(),
    );
    let mut jobs = NativeMarketJobs::new(collector, "runtime-acceptance".into());
    let mut transport =
        NotificationTransport::new(PushSettings::default(), SmtpSettings::default()).unwrap();
    let mut runtime = ScanRuntime::new(
        &mut writer,
        &settings,
        &mut jobs,
        &mut transport,
        &[],
        Default::default(),
    )
    .unwrap();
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
    let clock = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    };
    let dispatched = runtime.tick(state, clock, || 0.5).await.unwrap();
    let Dispatch::Scan { issues } = dispatched else {
        panic!("真实扫描未交付：{dispatched:?}");
    };
    let snapshot = LedgerReader::open(&shadow).unwrap().snapshot().unwrap();
    assert!(
        snapshot
            .latest_signals
            .iter()
            .any(|row| row["targetKey"] == "MARKET"),
        "{issues:?}"
    );
    assert!(
        snapshot
            .latest_signals
            .iter()
            .any(|row| row["targetKey"] == "1.600000"),
        "{issues:?}"
    );
    assert!(snapshot.signal_deliveries.is_empty());
    println!("isolated market and watchlist published, issues={issues:?}");
}

#[tokio::test]
async fn shared_timer_claims_due_summary_after_close_once_and_keeps_the_source_ledger_read_only() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("node.sqlite");
    let shadow = tmp.path().join("runtime.sqlite");
    let fixture = oracle(&source);
    let now = fixture["now"].as_i64().unwrap();
    let plan = fixture["plan"]["id"].as_str().unwrap();
    let source_db = rusqlite::Connection::open(&source).unwrap();
    source_db.execute("UPDATE plans SET enabled=0", []).unwrap();
    source_db
        .execute(
            "UPDATE plans SET enabled=1,nextAt=?1 WHERE id=?2",
            rusqlite::params![now, plan],
        )
        .unwrap();
    let mut writer = LedgerWriter::create_shadow_copy(&source, &shadow).unwrap();
    assert!(LedgerWriter::create_shadow_copy(&source, &shadow).is_err());
    let calendar = TradingCalendar::default();
    let settings = settings(&fixture, &calendar);
    let mut jobs = PlannedJobs {
        fixture: &fixture,
        now,
        calls: Vec::new(),
    };
    let mut channel = RuntimeDelivery::default();
    let mut source_writer = LedgerWriter::open_existing(&source).unwrap();
    assert!(
        ScanRuntime::new(
            &mut source_writer,
            &settings,
            &mut jobs,
            &mut channel,
            &["smtp"],
            Default::default()
        )
        .is_err()
    );
    let state = SchedulerState {
        cadence: ScanCadence::default(),
        ledger_writer_active: true,
        busy: false,
        switching_mode: false,
        cron_due: false,
    };
    let mut runtime = ScanRuntime::new(
        &mut writer,
        &settings,
        &mut jobs,
        &mut channel,
        &["smtp"],
        Default::default(),
    )
    .unwrap();
    let mut busy = state;
    busy.busy = true;
    assert_eq!(
        runtime.tick(busy, || now, || 0.5).await.unwrap(),
        Dispatch::Idle
    );
    let (shutdown, stop) = tokio::sync::watch::channel(false);
    let mut events = Vec::new();
    runtime
        .run(
            stop,
            RuntimeInputs {
                state: || state,
                clock: || now,
                jitter: || 0.5,
            },
            |dispatch| {
                events.push(dispatch.unwrap());
                shutdown.send_replace(true);
            },
        )
        .await;
    assert_eq!(
        events,
        [Dispatch::Summary {
            id: plan.into(),
            outcome: SummaryOutcome::Partial
        }]
    );
    assert_eq!(
        runtime.tick(state, || now, || 0.5).await.unwrap(),
        Dispatch::Idle
    );
    assert_eq!(jobs.calls, ["summary", "radar", "scorecard"]);
    assert_eq!(channel.calls, 1);
    let shadow_db = rusqlite::Connection::open(&shadow).unwrap();
    let plan_status = |db: &rusqlite::Connection| {
        db.query_row(
            "SELECT lastStatus,nextAt FROM plans WHERE id=?",
            [plan],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .unwrap()
    };
    assert_eq!(plan_status(&source_db), (String::new(), now));
    assert_eq!(
        plan_status(&shadow_db),
        (
            "partial".into(),
            finsoft_engine::cron::next_cron_time("10 15 * * 1-5", now).unwrap()
        )
    );
}

struct PlannedJobs<'a> {
    fixture: &'a Value,
    now: i64,
    calls: Vec<&'static str>,
}

impl RuntimeJobs for PlannedJobs<'_> {
    async fn scan(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
        purpose: ScanPurpose,
    ) -> Result<SummaryWork, String> {
        assert_eq!(purpose, ScanPurpose::Summary);
        self.calls.push("summary");
        assert_eq!(
            publish(
                ledger,
                self.fixture,
                &observation(self.fixture),
                settings,
                "runtime-market",
                self.now
            ),
            MarketScanOutcome::Published
        );
        Ok(SummaryWork::default())
    }
    async fn radar(
        &mut self,
        _ledger: &mut LedgerWriter,
        _settings: &ScanSettings<'_>,
    ) -> Result<RadarResult, String> {
        self.calls.push("radar");
        Ok(RadarResult {
            ranked: vec![
                json!({"code":"510300","tencentCode":"sh510300","quoteDate":self.fixture["date"],"price":4.0,
            "quoteObservedAt":self.fixture["sh"]["quoteObservedAt"],"dailyKlineAligned":true,"marketHistoryRevision":0,"marketHistoryLastDate":self.fixture["date"]}),
            ],
            pool_size: 18,
        })
    }
    async fn scorecard(
        &mut self,
        _ledger: &mut LedgerWriter,
        _settings: &ScanSettings<'_>,
    ) -> Result<Vec<String>, String> {
        self.calls.push("scorecard");
        Err("受控的评分卡来源故障".into())
    }
}

#[derive(Default)]
struct RuntimeDelivery {
    calls: usize,
}

impl SummaryTransport for RuntimeDelivery {
    async fn send(
        &mut self,
        channel: &str,
        message: SummaryMessage<'_>,
    ) -> Result<Vec<String>, String> {
        self.calls += 1;
        assert_eq!(channel, "smtp");
        let SummaryMessage::Digest { batch, .. } = message else {
            panic!("预期收到汇总简报");
        };
        assert!(batch.market.is_some());
        assert!(batch.radar.is_empty(), "没有日 K 版本证据的排行不能推送");
        Ok(Vec::new())
    }
}

#[test]
fn cached_scorecard_and_radar_math_match_node_with_verified_bars() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("scorecard.sqlite");
    let fixture = oracle(&db);
    let calendar = TradingCalendar::default();
    let settings = settings(&fixture, &calendar);
    let now = fixture["now"].as_i64().unwrap();
    let mut writer = LedgerWriter::open_existing(&db).unwrap();
    let observation = observation(&fixture);
    let price = fixture["scorecard"]["price"].as_f64().unwrap();
    let base = fixture["scorecard"]["base"].as_str().unwrap();
    let levels = json!({"quoteDate":base});
    let signal = SignalWrite {
        id: "evaluate".into(),
        target_key: "MARKET".into(),
        target_name: "大盘".into(),
        target_kind: "market".into(),
        captured_at: format!("{base}T07:05:00.000Z"),
        price: Some(price),
        pct_change: Some(0.0),
        score: 77,
        action: "buy".into(),
        action_label: "建议买入".into(),
        confidence: 70,
        dimensions: json!([]),
        reasons: vec![],
        risks: vec![],
        levels: levels.as_object().unwrap().clone(),
        short_term: None,
    };
    writer
        .save_signal(
            &signal,
            SignalExpectation {
                watch: None,
                snapshot: None,
            },
            true,
        )
        .unwrap();
    assert_eq!(
        publish(
            &mut writer,
            &fixture,
            &observation,
            &settings,
            "benchmark",
            now
        ),
        MarketScanOutcome::Published
    );
    assert!(
        finsoft_engine::scorecard::evaluate_cached_scorecard(&mut writer, &calendar, now)
            .unwrap()
            .is_empty()
    );
    let ledger = LedgerReader::open(&db).unwrap().snapshot().unwrap();
    let result = ledger
        .signal_history
        .iter()
        .find(|row| row["id"] == "evaluate")
        .unwrap();
    for (index, key) in ["evalRet1d", "evalRet3d", "evalRet5d"]
        .into_iter()
        .enumerate()
    {
        assert_eq!(
            result[key].as_f64(),
            fixture["scorecard"]["returns"][index].as_f64()
        );
        assert!(result[key].is_number());
    }
    let evidence: Value =
        serde_json::from_str(result["evaluationEvidence"].as_str().unwrap()).unwrap();
    assert_eq!(evidence, fixture["scorecard"]["evidence"]);
    let radar = finsoft_core::short_term::radar_strength(
        &observation.history.unwrap().adjusted,
        fixture["sh"]["price"].as_f64().unwrap(),
        fixture["sh"]["pctChange"].as_f64().unwrap(),
    )
    .unwrap();
    for key in ["radarScore", "regime", "regimeConf", "turningStrong"] {
        assert_eq!(radar[key], fixture["radar"][key], "{key}");
    }
    for key in ["ret5d", "rsrs", "kalmanVel"] {
        assert_eq!(radar[key].as_f64(), fixture["radar"][key].as_f64(), "{key}");
    }
}

#[test]
fn node_market_scores_match_and_confirmed_corrections_invalidate_only_affected_returns() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("market.sqlite");
    let fixture = oracle(&db);
    let calendar = TradingCalendar::default();
    let settings = settings(&fixture, &calendar);
    let now = fixture["now"].as_i64().unwrap();
    for schedule in fixture["schedules"].as_array().unwrap() {
        let mut at = now;
        for next in schedule["times"].as_array().unwrap() {
            at = finsoft_engine::cron::next_cron_time(schedule["expression"].as_str().unwrap(), at)
                .unwrap();
            assert_eq!(Some(at), next.as_i64(), "{}", schedule["expression"]);
        }
    }
    for invalid in [
        "* * * *",
        "*/0 * * * *",
        "0 9 32 * 2",
        "0 9 * * fri-mon",
        "0 9 * 1/2/3 *",
    ] {
        assert!(
            finsoft_engine::cron::next_cron_time(invalid, now).is_err(),
            "{invalid}"
        );
    }
    let mut observed = observation(&fixture);
    let mut writer = LedgerWriter::open_existing(&db).unwrap();
    assert_eq!(
        publish(&mut writer, &fixture, &observed, &settings, "initial", now),
        MarketScanOutcome::Published
    );
    let reader = rusqlite::Connection::open(&db).unwrap();
    let market: Value = serde_json::from_str(
        &reader
            .query_row("SELECT payload FROM market_snapshots", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
    )
    .unwrap();
    for field in ["price", "pctChange"] {
        assert_eq!(
            market["signal"][field].as_f64(),
            fixture["market"][field].as_f64(),
            "{field}"
        );
    }
    for field in ["score", "action", "confidence", "dimensions"] {
        assert_eq!(market["signal"][field], fixture["market"][field], "{field}");
    }
    assert_eq!(
        market["signal"]["levels"]["quoteDependencies"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    let mut old = observation(&fixture);
    old.started_at -= 1_000;
    assert_eq!(
        publish(&mut writer, &fixture, &old, &settings, "older", now),
        MarketScanOutcome::Retained
    );
    let base = observed.history_version.clone().unwrap();
    let history = observed.history.as_mut().unwrap();
    let i = history.raw.len() - 3;
    let revised = history.raw[i].date;
    history.raw[i].high += 0.1;
    history.adjusted[i].high += 0.1;
    history.price_revision = 1;
    history.revision.raw_dates.push(revised);
    history.revision.adjusted_dates.push(revised);
    observed.history_version = Some(history.version(&observed.instrument));
    observed.started_at += 1_000;
    observed.captured_at += 1_000;
    assert_eq!(
        publish(
            &mut writer,
            &fixture,
            &observed,
            &settings,
            "unknown-anchor",
            now + 1_000
        ),
        MarketScanOutcome::Paused
    );
    observed.history_base = Some(base.clone());
    let returns = json!({"evalRet1d":{"baseDate":revised,"endDate":fixture["date"]},
        "evalRet3d":{"baseDate":fixture["date"],"endDate":fixture["date"]}})
    .to_string();
    reader.execute("UPDATE signals SET evalRet1d=0.6,evalRet3d=0.8,evaluationEvidence=? WHERE id='initial'",[returns]).unwrap();
    reader
        .execute(
            "INSERT INTO market_rotation_history VALUES ('sh000001','rust-shadow','{}')",
            [],
        )
        .unwrap();
    let mut disputed = observation(&fixture);
    disputed.history_base = Some(base);
    disputed.history_disputes.raw_dates.insert(revised);
    disputed.pause = Some(finsoft_market::Pause::HistoryRevisionUnconfirmed);
    assert_eq!(
        publish(&mut writer, &fixture, &disputed, &settings, "disputed", now),
        MarketScanOutcome::Paused
    );
    assert_eq!(
        LedgerWriter::open_existing(&db)
            .unwrap()
            .shadow_market_disputes("sh000001")
            .unwrap(),
        [(revised.to_string(), "raw".into())]
    );
    observed.verified_disputes = disputed.history_disputes;
    assert_eq!(
        publish(
            &mut writer,
            &fixture,
            &observed,
            &settings,
            "corrected",
            now + 1_000
        ),
        MarketScanOutcome::Published
    );
    let result: (Option<f64>, Option<f64>) = reader
        .query_row(
            "SELECT evalRet1d,evalRet3d FROM signals WHERE id='initial'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(result, (None, Some(0.8)));
    let stale_cache: i64 = reader
        .query_row("SELECT count(*) FROM market_rotation_history", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(stale_cache, 0);
    assert!(
        writer
            .shadow_market_disputes("sh000001")
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn summary_captures_delivery_by_channel_retries_uncovered_exits_and_pauses_stale_market() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("summary.sqlite");
    let fixture = oracle(&db);
    let calendar = TradingCalendar::default();
    let settings = settings(&fixture, &calendar);
    let now = fixture["now"].as_i64().unwrap();
    let observed = observation(&fixture);
    let mut writer = LedgerWriter::open_existing(&db).unwrap();
    assert_eq!(
        publish(&mut writer, &fixture, &observed, &settings, "market", now),
        MarketScanOutcome::Published
    );
    seed_exit(&db, &fixture, &mut writer, now);
    let mut transport = Capture::default();
    let plan = SummaryPlan {
        id: fixture["plan"]["id"].as_str().unwrap(),
        label: "收盘测试",
        expression: "10 15 * * 1-5",
        enabled: true,
        next_at: fixture["plan"]["nextAt"].as_i64(),
    };
    let next = Some(now + 86_400_000);
    let run = run_summary_plan(
        &mut writer,
        SummaryExecution {
            plan: &plan,
            next_at: next,
            channels: &["smtp", "bark"],
            settings: &settings.inputs,
            alerts: Default::default(),
        },
        || now,
        async |_| Ok(vec!["1.600000".into()]),
        &mut transport,
    )
    .await
    .unwrap();
    assert_eq!(run, SummaryOutcome::Partial);
    assert_eq!(transport.calls, ["bark:digest", "bark:exit", "smtp:digest"]);
    let snapshot = LedgerReader::open(&db).unwrap().snapshot().unwrap();
    assert_eq!(snapshot.signal_deliveries.len(), 2);
    assert!(
        snapshot
            .signal_deliveries
            .iter()
            .all(|row| row["signalId"] == "exit")
    );

    transport.calls.clear();
    let duplicate = run_summary_plan(
        &mut writer,
        SummaryExecution {
            plan: &plan,
            next_at: next,
            channels: &["smtp"],
            settings: &settings.inputs,
            alerts: Default::default(),
        },
        || now,
        async |_| Ok(vec!["1.600000".into()]),
        &mut transport,
    )
    .await
    .unwrap();
    assert_eq!(duplicate, SummaryOutcome::Superseded);
    assert!(transport.calls.is_empty());

    let connection = rusqlite::Connection::open(&db).unwrap();
    connection
        .execute(
            "INSERT INTO market_scan_pauses VALUES ('MARKET',NULL,'行情过期',0,?)",
            [now],
        )
        .unwrap();
    let plan = SummaryPlan {
        next_at: next,
        ..plan
    };
    let run = run_summary_plan(
        &mut writer,
        SummaryExecution {
            plan: &plan,
            next_at: None,
            channels: &["smtp", "pushplus", "serverchan"],
            settings: &settings.inputs,
            alerts: Default::default(),
        },
        || now + 2_000,
        async |_| Ok(vec!["1.600000".into()]),
        &mut transport,
    )
    .await
    .unwrap();
    assert_eq!(run, SummaryOutcome::Partial);
    assert_eq!(transport.calls, ["pushplus:exit", "serverchan:exit"]);
    assert!(writer.has_signal_delivery("exit", "pushplus").unwrap());
    transport.calls.clear();
    let plan = SummaryPlan {
        next_at: None,
        ..plan
    };
    let run = run_summary_plan(
        &mut writer,
        SummaryExecution {
            plan: &plan,
            next_at: None,
            channels: &["serverchan"],
            settings: &settings.inputs,
            alerts: Default::default(),
        },
        || now + 3_000,
        async |_| Ok(vec!["1.600000".into()]),
        &mut transport,
    )
    .await
    .unwrap();
    assert_eq!(run, SummaryOutcome::Failed);
    assert!(
        transport.calls.is_empty(),
        "失败通道在退避窗口内不能立刻补发"
    );
}

#[derive(Default)]
struct Capture {
    calls: Vec<String>,
}

impl SummaryTransport for Capture {
    async fn send(
        &mut self,
        channel: &str,
        message: SummaryMessage<'_>,
    ) -> Result<Vec<String>, String> {
        match message {
            SummaryMessage::Digest { batch, .. } => {
                self.calls.push(format!("{channel}:digest"));
                assert_eq!(batch.signals.len(), 1);
                if channel == "bark" {
                    Err("受控的通道超时".into())
                } else {
                    Ok(vec!["exit".into()])
                }
            }
            SummaryMessage::Exit(exit) => {
                self.calls.push(format!("{channel}:exit"));
                assert_eq!(exit.version.id, "exit");
                if channel == "serverchan" {
                    Err("受控的逐条推送失败".into())
                } else {
                    Ok(Vec::new())
                }
            }
        }
    }
}

fn oracle(path: &Path) -> Value {
    let result = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .arg("crates/finsoft-engine/tests/market_round_reference.mjs")
        .arg(path)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

fn settings<'a>(fixture: &'a Value, calendar: &'a TradingCalendar) -> ScanSettings<'a> {
    ScanSettings {
        inputs: PositionSettings {
            calendar,
            source_domain: SHADOW_HISTORY_DOMAIN,
            decision_key: fixture["key"].as_str().unwrap(),
            costs: serde_json::from_value(fixture["costs"].clone()).unwrap(),
        },
        global_strategy: "balanced",
        thresholds: Thresholds::default(),
    }
}

fn observation(fixture: &Value) -> Observation {
    let raw: Vec<DailyBar> = serde_json::from_value(fixture["bars"].clone()).unwrap();
    let bar = raw.last().unwrap();
    let (date, align) = (
        bar.date,
        AlignedPrices {
            date: bar.date,
            open: bar.open,
            low: bar.low,
            high: bar.high,
            close: bar.close,
            finalized: true,
        },
    );
    let history = History {
        adjusted: raw.clone(),
        raw,
        adjusted_from_raw: true,
        raw_vendor: Vendor::Tencent,
        adjusted_vendor: Vendor::Tencent,
        final_proof: vec![Vendor::Tencent, Vendor::Sina],
        price_revision: 0,
        revision: Default::default(),
    };
    let instrument: Instrument = "sh000001".parse().unwrap();
    let now = fixture["now"].as_i64().unwrap();
    Observation {
        verified_disputes: Default::default(),
        history_version: Some(history.version(&instrument)),
        history_base: None,
        instrument,
        started_at: now - 1_000,
        captured_at: now,
        market_date: date,
        phase: Phase::Finalized,
        required_through: date,
        quote: Some(quote(&fixture["sh"])),
        quote_status: Some(QuoteStatus::Current),
        history: Some(history),
        aligned_prices: Some(align),
        pause: None,
        verification_url: None,
        source_issues: Vec::new(),
        history_disputes: Default::default(),
    }
}

fn quote(value: &Value) -> Quote {
    Quote {
        instrument: value["secid"].as_str().unwrap().parse().unwrap(),
        vendor: Vendor::Tencent,
        name: value["name"].as_str().map(str::to_owned),
        observed_at: value["quoteObservedAt"].as_i64(),
        quote_date: value["quoteDate"].as_str().unwrap().parse().ok(),
        price: value["price"].as_f64().unwrap(),
        prev_close: value["prevClose"].as_f64().unwrap(),
        open: value["open"].as_f64(),
        high: value["high"].as_f64(),
        low: value["low"].as_f64(),
        volume: value["volume"].as_f64(),
        amount: value["amount"].as_f64(),
        limit_down: None,
        limit_up: None,
        volume_ratio: None,
    }
}

fn publish(
    writer: &mut LedgerWriter,
    fixture: &Value,
    observed: &Observation,
    settings: &ScanSettings<'_>,
    id: &str,
    now: i64,
) -> MarketScanOutcome {
    let row = |value: &Value, market, up, down, flat| {
        json!({"f12":value["code"],"f13":market,"f14":value["name"],"f2":value["price"],
        "f18":value["prevClose"],"f17":value["open"],"f15":value["high"],"f16":value["low"],"f5":value["volume"],"f6":value["amount"],
        "f104":up,"f105":down,"f106":flat,"f124":value["quoteObservedAt"].as_i64().unwrap()/1000})
    };
    let breadth = Breadth {
        sh: replay_market_breadth(
            &row(&fixture["sh"], 1, 75, 25, 2),
            now,
            settings.inputs.calendar,
        ),
        sz: replay_market_breadth(
            &row(&fixture["sz"], 0, 80, 20, 1),
            now,
            settings.inputs.calendar,
        ),
        ..Default::default()
    };
    assert!(breadth.sh.is_some() && breadth.sz.is_some());
    let overview = MarketOverview {
        captured_at: now,
        indices: vec![observed.quote.clone().unwrap(), quote(&fixture["sz"])]
            .into_iter()
            .map(|quote| IndexObservation {
                quote,
                quote_status: QuoteStatus::Current,
                aligned: true,
            })
            .collect(),
        total_amount: Some(1.3e12),
        benchmark_ready: true,
        eastmoney_error: None,
        breadth,
        top_sectors: Vec::new(),
        bottom_sectors: Vec::new(),
    };
    publish_market_scan(
        writer,
        MarketScan {
            id,
            session: "test",
            phase: "after_close",
            decision_key: settings.inputs.decision_key,
            observation: observed,
            overview: &overview,
            trigger: ScanTrigger::Manual,
        },
        settings,
        || now,
    )
    .unwrap()
}

fn seed_exit(db: &Path, fixture: &Value, writer: &mut LedgerWriter, now: i64) {
    let connection = rusqlite::Connection::open(db).unwrap();
    let snapshot = json!({"priceRevision":0,"raw":[{"date":fixture["date"]}],"finalizedDate":fixture["date"],"finalizedVendors":["sina","tencent"]});
    connection.execute("INSERT INTO market_daily_history (symbol,valid,snapshot,sourceDomain) VALUES ('sh600000',1,?,'rust-shadow')",[snapshot.to_string()]).unwrap();
    let levels = json!({"quoteDate":fixture["date"],"quoteObservedAt":fixture["sh"]["quoteObservedAt"],"decisionSettingsKey":fixture["key"],
        "watchId":fixture["watch"]["id"],"decisionRevision":fixture["watch"]["decisionRevision"],"marketHistoryRevision":0,
        "marketHistoryLastDate":fixture["date"],"decisionBasis":"chandelier_exit"});
    let signal = SignalWrite {
        id: "exit".into(),
        target_key: "1.600000".into(),
        target_name: "浦发银行".into(),
        target_kind: "stock".into(),
        captured_at: DateTime::from_timestamp_millis(now)
            .unwrap()
            .to_rfc3339_opts(SecondsFormat::Millis, true),
        price: Some(10.0),
        pct_change: Some(-1.0),
        score: 20,
        action: "strong_sell".into(),
        action_label: "强烈建议卖出".into(),
        confidence: 66,
        dimensions: json!([]),
        reasons: Vec::new(),
        risks: Vec::new(),
        levels: levels.as_object().unwrap().clone(),
        short_term: None,
    };
    writer
        .save_signal(
            &signal,
            SignalExpectation {
                watch: Some(&WatchVersion {
                    id: fixture["watch"]["id"].as_str().unwrap().into(),
                    revision: fixture["watch"]["decisionRevision"].as_i64().unwrap(),
                }),
                snapshot: None,
            },
            false,
        )
        .unwrap();
}

#[test]
fn market_sectors_verification_url_and_scorecard_backfill_work_in_shadow_ledger() {
    use finsoft_engine::scorecard::pending_scorecard_fetches;
    use finsoft_market::SectorRank;

    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("node.sqlite");
    let shadow = tmp.path().join("shadow.sqlite");
    let fixture = oracle(&source);
    let mut writer = LedgerWriter::create_shadow_copy(&source, &shadow).unwrap();
    let calendar = TradingCalendar::default();
    let cfg = settings(&fixture, &calendar);
    let now = fixture["now"].as_i64().unwrap();

    // 1. 验证 URL 持久化与恢复清理
    assert_eq!(writer.market_verification_url().unwrap(), None);
    writer
        .save_market_verification_url("https://qt.gtimg.cn/q=sh000001")
        .unwrap();
    assert_eq!(
        writer.market_verification_url().unwrap().as_deref(),
        Some("https://qt.gtimg.cn/q=sh000001")
    );
    writer.clear_market_verification_url().unwrap();
    assert_eq!(writer.market_verification_url().unwrap(), None);

    // 2. 行业板块强弱榜进入大盘评分与快照载荷
    let sh_obs = observation(&fixture);
    let overview = MarketOverview {
        captured_at: now,
        indices: vec![sh_obs.quote.clone().unwrap(), quote(&fixture["sz"])]
            .into_iter()
            .map(|quote| IndexObservation {
                quote,
                quote_status: QuoteStatus::Current,
                aligned: true,
            })
            .collect(),
        total_amount: Some(1.3e12),
        benchmark_ready: true,
        eastmoney_error: None,
        breadth: Breadth::default(),
        top_sectors: vec![
            SectorRank {
                code: "pt01".into(),
                name: "半导体".into(),
                pct_change: Some(4.2),
                main_net_inflow: 5e9,
                up_count: 50,
                down_count: 5,
                leader_name: "中芯国际".into(),
            },
            SectorRank {
                code: "pt02".into(),
                name: "软件".into(),
                pct_change: Some(3.6),
                main_net_inflow: 3e9,
                up_count: 40,
                down_count: 8,
                leader_name: "金山办公".into(),
            },
            SectorRank {
                code: "pt03".into(),
                name: "通信".into(),
                pct_change: Some(2.9),
                main_net_inflow: 2e9,
                up_count: 35,
                down_count: 10,
                leader_name: "中际旭创".into(),
            },
        ],
        bottom_sectors: vec![SectorRank {
            code: "pt09".into(),
            name: "煤炭".into(),
            pct_change: Some(-0.4),
            main_net_inflow: -2e8,
            up_count: 8,
            down_count: 20,
            leader_name: "中国神华".into(),
        }],
    };
    let outcome = publish_market_scan(
        &mut writer,
        MarketScan {
            id: "mkt-sector-test",
            session: "test",
            phase: "after_close",
            decision_key: cfg.inputs.decision_key,
            observation: &sh_obs,
            overview: &overview,
            trigger: ScanTrigger::Manual,
        },
        &cfg,
        || now,
    )
    .unwrap();
    assert_eq!(outcome, MarketScanOutcome::Published);
    let snap = LedgerReader::open(&shadow).unwrap().snapshot().unwrap();
    let market_sig = snap
        .latest_signals
        .iter()
        .find(|row| row["targetKey"] == "MARKET")
        .unwrap();
    let dims: Value = serde_json::from_str(market_sig["dimensions"].as_str().unwrap()).unwrap();
    let sector_score = dims
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["key"] == "sector")
        .unwrap()["score"]
        .as_u64()
        .unwrap();
    assert!(sector_score > 50, "强势板块应拉升行业维度分：{sector_score}");

    // 3. 评分卡识别缓存缺失及历史起点不足标的，返回所需窗口长度
    let db = rusqlite::Connection::open(&shadow).unwrap();
    db.execute(
        "INSERT INTO signals (id,targetKey,targetName,targetKind,capturedAt,price,pctChange,score,action,actionLabel,confidence,dimensions,reasons,risks,levels)
         VALUES ('old-scorecard-sig','1.600519','贵州茅台','stock','2024-06-03T07:00:00.000Z',1500.0,1.2,76,'buy','建议买入',78,'[]','[]','[]','{\"quoteDate\":\"2024-06-03\"}')",
        [],
    )
    .unwrap();
    drop(db);
    let fetches = pending_scorecard_fetches(&mut writer, &calendar, now).unwrap();
    let moutai = fetches
        .iter()
        .find(|(inst, _)| inst.provider_code() == "sh600519")
        .expect("应识别出缺失缓存的贵州茅台");
    assert!(
        moutai.1 > 260 && moutai.1 <= 660,
        "2024-06-03 信号应触发超 260 根长窗补抓，实际={}",
        moutai.1
    );
}
