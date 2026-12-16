use finsoft_engine::config::Config;
use finsoft_server::{ShadowConsole, prepare_shadow};
use finsoft_storage::SHADOW_HISTORY_DOMAIN;
use reqwest::{Client, Response, header};
use serde_json::{Value, json};
use std::{path::Path, process::Command, time::Duration};

#[test]
fn config_resolves_node_modes_and_costs_without_changing_the_decision_key() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = node("seed", temp.path());
    for case in fixture["cases"].as_array().unwrap() {
        let config = Config::parse(&case["input"], None, None).unwrap();
        assert_eq!(
            config
                .scan_settings(SHADOW_HISTORY_DOMAIN)
                .inputs
                .decision_key,
            case["key"].as_str().unwrap()
        );
        let view = serde_json::to_value(config.public_view()).unwrap();
        for field in ["commissionRate", "minCommission", "slippageRate"] {
            assert_eq!(
                view["tradingCosts"][field].as_f64(),
                case["costs"][field].as_f64()
            );
        }
    }
    let src = &fixture["cases"][0]["input"];
    let config = Config::parse(src, Some(" SANDBOX "), Some(" GATEWAY ")).unwrap();
    let view = serde_json::to_value(config.public_view()).unwrap();
    assert_eq!(view["marketMode"], "sandbox");
    assert_eq!(view["envOverride"], false);
    assert_eq!(view["configuredMarketMode"], "hybrid");
    let config = Config::parse(src, None, Some(" GATEWAY ")).unwrap();
    let view = serde_json::to_value(config.public_view()).unwrap();
    assert_eq!(view["marketMode"], "gateway");
    assert_eq!(view["envOverride"], true);
    assert_eq!(view["enabledChannels"], json!(["smtp", "bark"]));
    assert!(
        !config
            .scan_settings(SHADOW_HISTORY_DOMAIN)
            .inputs
            .calendar
            .is_open_day("2027-01-06".parse().unwrap())
    );
    assert_eq!(config.scan_cadence().interval_seconds, 17);
    assert!(!view.to_string().contains("fixture-"));
    assert_eq!(config.into_notification_transport().unwrap().enabled_channels(), ["smtp", "bark"]);
    assert!(
        Config::parse(
            &json!({"strategyMode":"swing","strongSellThreshold":45}),
            None,
            None
        )
        .is_err()
    );
    assert!(Config::parse(&json!({"holidays":null}), None, None).is_err());
}

#[tokio::test]
async fn rust_console_matches_node_access_and_rolls_back_to_node_with_the_new_ledger_edit() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node");
    let fixture = node("seed", &source);
    let shadow = temp.path().join("shadow");
    let copied = prepare_shadow(&source, &shadow).unwrap();
    assert!(prepare_shadow(&source, &shadow).is_err());
    assert!(prepare_shadow(&source, &source.join("bad-copy")).is_err());
    assert!(ShadowConsole::start(&source, 0).await.is_err());
    let config_path = copied.join("config.json");
    let original = std::fs::read(source.join("config.json")).unwrap();
    assert_eq!(std::fs::read(&config_path).unwrap(), original);
    let app = ShadowConsole::start(&copied, 0).await.unwrap();
    let origin = app.origin().to_owned();
    assert!(origin.starts_with("http://127.0.0.1:"));
    assert!(ShadowConsole::start(&copied, 0).await.is_err());
    let blocked = temp.path().join("copy-while-writing");
    assert!(prepare_shadow(&copied, &blocked).is_err());
    assert!(!blocked.exists());
    #[cfg(windows)]
    {
        let lock = node("try-lock", &copied);
        assert_eq!(
            lock,
            json!({"acquired":false,"code":"data_directory_in_use"})
        );
    }
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(6))
        .build()
        .unwrap();
    let no_session = client
        .get(format!("{origin}/api/shadow/state"))
        .send()
        .await
        .unwrap();
    assert_eq!(no_session.headers()[header::CACHE_CONTROL], "no-store");
    assert!(
        no_session
            .headers()
            .contains_key(header::CONTENT_SECURITY_POLICY)
    );
    assert_eq!(
        no_session.headers()[header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
    let issued = launch_token(&app);
    let good = json!({"token":issued}).to_string();
    let origin_denied = client
        .post(format!("{origin}/api/session"))
        .header(header::ORIGIN, "http://127.0.0.1:1")
        .header(header::CONTENT_TYPE, "application/json")
        .body(good.clone())
        .send()
        .await
        .unwrap();
    let type_denied = client
        .post(format!("{origin}/api/session"))
        .header(header::ORIGIN, &origin)
        .header(header::CONTENT_TYPE, "text/plain")
        .body("{}")
        .send()
        .await
        .unwrap();
    let invalid = post(&client, &origin, "/api/session", None, "[]").await;
    let [
        expected_no_session,
        expected_origin,
        expected_type,
        expected_invalid,
        expected_reused,
        expected_cron,
    ]: [Value; 6] = serde_json::from_value(fixture["apiStatuses"].clone()).unwrap();
    assert_eq!(status(no_session).await, expected_no_session);
    assert_eq!(status(origin_denied).await, expected_origin);
    assert_eq!(status(type_denied).await, expected_type);
    assert_eq!(status(invalid).await, expected_invalid);
    let (a, b) = tokio::join!(
        post(&client, &origin, "/api/session", None, &good),
        post(&client, &origin, "/api/session", None, &good)
    );
    let (valid, reused) = if a.status().is_success() {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(status(reused).await, expected_reused);
    let bearer = valid.json::<Value>().await.unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();
    let forbidden = client
        .get(format!("{origin}/api/shadow/state"))
        .header(header::HOST, "localhost:1")
        .bearer_auth(&bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), 403);
    let cron = post(
        &client,
        &origin,
        "/api/cron/preview",
        Some(&bearer),
        r#"{"expression":"10 15 * * 1-5","count":2}"#,
    )
    .await;
    assert_eq!(
        cron.status().as_u16(),
        expected_cron["status"].as_u64().unwrap() as u16
    );
    assert_eq!(
        cron.json::<Value>().await.unwrap()["times"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let limited = post(
        &client,
        &origin,
        "/api/cron/preview",
        Some(&bearer),
        &" ".repeat(128 * 1024 + 1),
    )
    .await;
    assert_eq!(limited.status(), 413);
    let _new_url = app.issue_launch_url().unwrap();
    let settings = client
        .get(format!("{origin}/api/shadow/settings"))
        .bearer_auth(&bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(settings.status(), 200);
    let view = settings.text().await.unwrap();
    for credential in [
        "fixture-smtp-secret",
        "fixture-bark-secret",
        "fixture-ai-secret",
        "fixture-future-secret",
    ] {
        assert!(!view.contains(credential));
    }

    let watch = &fixture["watch"];
    let edit=json!({"id":watch["id"],"decisionRevision":watch["decisionRevision"],"positionStatus":"holding","holdingShares":200,"trimmedOnce":true}).to_string();
    std::fs::write(&config_path, b"{\n").unwrap();
    let unavailable = post(
        &client,
        &origin,
        "/api/watchlist/position",
        Some(&bearer),
        &edit,
    )
    .await;
    assert_eq!(
        status(unavailable).await,
        json!({"status":409,"code":"invalid_config_file"})
    );
    let state = client
        .get(format!("{origin}/api/shadow/state"))
        .bearer_auth(&bearer)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(state["configReady"], false);
    assert_eq!(state["watchlist"][0]["holdingShares"].as_f64(), Some(300.0));
    std::fs::write(&config_path, &original).unwrap();
    let updated = post(
        &client,
        &origin,
        "/api/watchlist/position",
        Some(&bearer),
        &edit,
    )
    .await;
    let status_code = updated.status();
    let row = updated.json::<Value>().await.unwrap();
    assert_eq!(status_code, 200, "{row:?}");
    assert_eq!(row["holdingShares"].as_f64(), Some(200.0));
    let stale = post(
        &client,
        &origin,
        "/api/watchlist/position",
        Some(&bearer),
        &edit,
    )
    .await;
    assert_eq!(
        status(stale).await,
        json!({"status":409,"code":"watch_revision_changed"})
    );
    app.close().await.unwrap();

    let reserved = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let occupied = reserved.local_addr().unwrap().port();
    assert!(ShadowConsole::start(&copied, occupied).await.is_err());
    let restarted = ShadowConsole::start(&copied, 0).await.unwrap();
    let outdated = client
        .get(format!("{}/api/shadow/state", restarted.origin()))
        .bearer_auth(&bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(
        status(outdated).await,
        json!({"status":401,"code":"session_required"})
    );
    restarted.close().await.unwrap();

    let node_shadow = node("inspect", &copied);
    assert_eq!(node_shadow["watch"]["holdingShares"], 200);
    assert_eq!(
        node_shadow["watch"]["decisionRevision"],
        row["decisionRevision"]
    );
    assert_eq!(node_shadow["key"], fixture["key"]);
    assert_eq!(
        node_shadow["receipts"],
        json!([{"channel":"smtp","signalId":fixture["signalId"]}])
    );
    assert_eq!(
        node_shadow["review"]["version"],
        "12345678-1234-1234-1234-123456789012"
    );
    assert!(
        node_shadow["review"]["body"]
            .as_str()
            .unwrap()
            .contains("保留这份归档")
    );
    let original_node = node("inspect", &source);
    assert_eq!(original_node["watch"]["holdingShares"], 300);
    assert_eq!(std::fs::read(source.join("config.json")).unwrap(), original);
}

fn launch_token(app: &ShadowConsole) -> String {
    app.issue_launch_url()
        .unwrap()
        .split_once("#session=")
        .unwrap()
        .1
        .to_owned()
}

fn node(mode: &str, root: &Path) -> Value {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new("node")
        .current_dir(repository)
        .arg("apps/server/tests/node-console.mjs")
        .arg(mode)
        .arg(root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "Node fixture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

async fn post(
    client: &Client,
    origin: &str,
    path: &str,
    session: Option<&str>,
    body: &str,
) -> Response {
    let request = client
        .post(format!("{origin}{path}"))
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(body.to_owned());
    let request = if let Some(session) = session {
        request.bearer_auth(session)
    } else {
        request
    };
    request.send().await.unwrap()
}

async fn status(response: Response) -> Value {
    let status = response.status().as_u16();
    let payload: Value = response.json().await.unwrap();
    json!({"status":status,"code":payload["code"]})
}

#[tokio::test]
async fn full_console_serves_public_assets_crud_settings_ai_review_and_auth_throttle() {
    use finsoft_server::ServerOptions;
    use std::net::{IpAddr, Ipv4Addr};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node");
    let _ = node("seed", &source);
    let shadow = temp.path().join("shadow");
    let copied = prepare_shadow(&source, &shadow).unwrap();

    // 1. 禁止无认证绑定 0.0.0.0
    assert!(
        ShadowConsole::start_with_options(
            &copied,
            0,
            ServerOptions {
                bind_ip: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
                remote_token: None,
                ..Default::default()
            }
        )
        .await
        .is_err()
    );

    let app = ShadowConsole::start(&copied, 0).await.unwrap();
    let origin = app.origin().to_owned();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();

    // 2. 静态前端托管 + CSP 响应头
    let index_resp = client.get(format!("{origin}/")).send().await.unwrap();
    assert_eq!(index_resp.status(), 200);
    assert!(
        index_resp.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .contains("text/html")
    );
    assert!(index_resp.headers().contains_key(header::CONTENT_SECURITY_POLICY));
    assert!(index_resp.text().await.unwrap().contains("A股脉搏"));

    let api_js = client.get(format!("{origin}/api.js")).send().await.unwrap();
    assert_eq!(api_js.status(), 200);
    assert!(api_js.text().await.unwrap().contains("createLocalHttpTransport"));

    // 3. 登录失败指数退避限速（连续 3 次错令牌后触发 429）
    let good_tok = launch_token(&app);
    for _ in 0..3 {
        let bad = post(&client, &origin, "/api/session", None, r#"{"token":"wrong"}"#).await;
        assert_eq!(bad.status(), 401);
    }
    let throttled = post(&client, &origin, "/api/session", None, &json!({"token": good_tok}).to_string()).await;
    assert_eq!(throttled.status(), 429);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let ok_login = post(&client, &origin, "/api/session", None, &json!({"token": good_tok}).to_string()).await;
    assert_eq!(ok_login.status(), 200);
    let session = ok_login.json::<Value>().await.unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();

    // 4. 完整 /api/state 与 ?health=1 轻量读取
    let full_state: Value = client
        .get(format!("{origin}/api/state"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(full_state["marketGateway"]["mode"], "native");
    assert!(full_state["watchlist"].is_array());
    assert!(full_state["strategies"]["global"].is_array());
    assert!(full_state["styleBenchmarks"]["codes"].is_array());
    assert!(full_state["scorecard"]["evaluatedTotal"].is_number());

    let health_state: Value = client
        .get(format!("{origin}/api/state?health=1"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(health_state["scanner"].is_object());
    assert!(health_state["watchlist"].is_array());

    // 5. 自选增改删 + 计划增删 + 调度启停
    let toggled: Value = post(&client, &origin, "/api/scan/toggle", Some(&session), r#"{"enabled":true}"#)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(toggled["enabled"], true);
    let _ = post(&client, &origin, "/api/scan/toggle", Some(&session), r#"{"enabled":false}"#).await;

    let added: Value = post(
        &client,
        &origin,
        "/api/watchlist/save",
        Some(&session),
        r#"{"code":"SH600519","name":"贵州茅台","preferredStrategy":"vp_mean_reversion","note":"测试"}"#,
    )
    .await
    .json()
    .await
    .unwrap();
    let watch_id = added["id"].as_str().unwrap().to_owned();
    let rev0 = added["decisionRevision"].as_i64().unwrap();
    let strat_updated: Value = post(
        &client,
        &origin,
        "/api/watchlist/strategy",
        Some(&session),
        &json!({"id": watch_id, "decisionRevision": rev0, "strategy": "asymmetric_reentry"}).to_string(),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(strat_updated["preferredStrategy"], "asymmetric_reentry");
    let rev1 = strat_updated["decisionRevision"].as_i64().unwrap();
    let deleted = post(
        &client,
        &origin,
        "/api/watchlist/delete",
        Some(&session),
        &json!({"id": watch_id, "decisionRevision": rev1}).to_string(),
    )
    .await;
    assert_eq!(deleted.status(), 200);

    let saved_plan: Value = post(
        &client,
        &origin,
        "/api/plans/save",
        Some(&session),
        r#"{"label":"收盘简报","cronExpression":"15 15 * * 1-5","enabled":true}"#,
    )
    .await
    .json()
    .await
    .unwrap();
    let plan_id = saved_plan["id"].as_str().unwrap().to_owned();
    let del_plan = post(
        &client,
        &origin,
        "/api/plans/delete",
        Some(&session),
        &json!({"id": plan_id}).to_string(),
    )
    .await;
    assert_eq!(del_plan.status(), 200);

    // 6. 设置保存校验：严格递增阈值 + 端点绑定密钥 + 盘后 AI 复盘全流程（含回环 Mock OpenAI 与 Bark）
    let bad_thresh = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        r#"{"buyThreshold":60,"strongBuyThreshold":60}"#,
    )
    .await;
    assert_eq!(bad_thresh.status(), 400);

    // 启动回环 Mock AI + Mock Bark 服务
    let ai_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ai_addr = ai_listener.local_addr().unwrap();
    let ai_server = tokio::spawn(async move {
        for call in 0..2 {
            let (mut stream, _) = ai_listener.accept().await.unwrap();
            let mut buf = vec![0u8; 32768];
            let n = stream.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let body = if call == 0 {
                r#"{"choices":[{"message":{"content":"{\"ok\":true}"}}]}"#.to_owned()
            } else {
                // 默认脱敏不得泄露精确股数 300 或市值字段
                assert!(!req.contains("\"shares\":300"), "脱敏模式不得外发精确股数");
                let long_brief = "今日复盘要点测试内容。".repeat(160);
                json!({
                    "choices": [{
                        "message": {
                            "content": json!({
                                "title": "Rust盘后复盘测试",
                                "brief": long_brief,
                                "markdown": "# Rust 盘后复盘\n\n客观总结。"
                            }).to_string()
                        }
                    }]
                })
                .to_string()
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let bark_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bark_addr = bark_listener.local_addr().unwrap();
    let bark_server = tokio::spawn(async move {
        let (mut stream, _) = bark_listener.accept().await.unwrap();
        let mut buf = vec![0u8; 16384];
        let n = stream.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
        let json_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
        let parsed: Value = serde_json::from_str(json_part).unwrap();
        let sent_body = parsed["body"].as_str().unwrap();
        assert!(sent_body.len() <= 2800, "Bark 载荷必须截断在 2800B 内");
        let reply = r#"{"code":200,"message":"success"}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
            reply.len()
        );
        stream.write_all(resp.as_bytes()).await.unwrap();
    });

    let saved_settings = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "smtp": {"enabled": false},
            "push": {
                "bark": {
                    "enabled": true,
                    "serverUrl": format!("http://{bark_addr}"),
                    "deviceKey": "test-bark-key"
                }
            },
            "llm": {
                "enabled": true,
                "baseUrl": format!("http://{ai_addr}/v1"),
                "apiKey": "sk-mock-secret-987654321",
                "model": "mock-model"
            },
            "dailyReview": {
                "enabled": true,
                "scheduleTime": "15:30",
                "includeExactAmounts": false,
                "autoPush": false
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(saved_settings.status(), 200);
    let view: Value = saved_settings.json().await.unwrap();
    assert_eq!(view["llm"]["apiKey"], "********");
    assert_eq!(view["dailyReview"]["aiConfigured"], true);

    // 换 baseUrl 携带掩码拒绝复用旧 Key
    let hijack = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        r#"{"llm":{"baseUrl":"https://evil.example.com/v1","apiKey":"********"}}"#,
    )
    .await;
    assert_eq!(hijack.status(), 400);

    // 探测 AI + 执行复盘 + 读取归档 + 推送到 Bark
    let probed: Value = post(&client, &origin, "/api/review/daily/test", Some(&session), "{}")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(probed["ok"], true);

    let ran: Value = post(
        &client,
        &origin,
        "/api/review/daily/run",
        Some(&session),
        r#"{"date":"2026-12-16","force":true,"push":false}"#,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(ran["started"], true);
    assert_eq!(ran["title"], "Rust盘后复盘测试");

    let fetched: Value = client
        .get(format!("{origin}/api/review/daily?date=2026-12-16"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(fetched["review"]["markdown"].as_str().unwrap().contains("Rust 盘后复盘"));

    let pushed: Value = post(
        &client,
        &origin,
        "/api/review/daily/push",
        Some(&session),
        r#"{"date":"2026-12-16"}"#,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(pushed["ok"], true);
    assert_eq!(pushed["channels"], json!(["bark"]));

    ai_server.await.unwrap();
    bark_server.await.unwrap();
    app.close().await.unwrap();
}

#[tokio::test]
async fn backtest_run_issues_hmac_binding_token_and_rejects_tampering() {
    use chrono::NaiveDate;
    use finsoft_core::calendar::TradingCalendar;
    use rusqlite::{Connection, params};

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node");
    let _ = node("seed", &source);
    let shadow = temp.path().join("shadow");
    let copied = prepare_shadow(&source, &shadow).unwrap();

    // 生成覆盖至最新定稿交易日的 200 根双源定稿日 K，直接写入影子历史表以避免外网依赖
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let calendar = TradingCalendar::default();
    let required = calendar.latest_completed_date(now_ms).unwrap();
    let mut dates = Vec::new();
    let mut cursor = required;
    while dates.len() < 200 {
        if calendar.is_open_day(cursor) {
            dates.push(cursor);
        }
        cursor = cursor.pred_opt().unwrap_or(NaiveDate::MIN);
    }
    dates.reverse();

    let make_bars = |base: f64| -> Vec<Value> {
        dates
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let wave = ((i as f64) * 0.17).sin() * 0.6 + (i as f64) * 0.04;
                let close = ((base + wave) * 100.0).round() / 100.0;
                let open = ((close - 0.15) * 100.0).round() / 100.0;
                json!({
                    "date": d.to_string(),
                    "open": open.max(1.0),
                    "high": ((close + 0.35) * 100.0).round() / 100.0,
                    "low": (open - 0.25).max(0.5),
                    "close": close.max(1.0),
                    "volume": 120_000.0 + (i as f64) * 500.0
                })
            })
            .collect()
    };

    let conn = Connection::open(copied.join("finsoft.sqlite")).unwrap();
    for (sym, base) in [("sh600519", 1400.0), ("sh000001", 3200.0), ("sh000300", 3900.0)] {
        let bars = make_bars(base);
        let snap = json!({
            "priceRevision": 1,
            "raw": bars,
            "adjusted": bars,
            "finalizedVendors": ["tencent", "sina"]
        })
        .to_string();
        conn.execute(
            "INSERT OR REPLACE INTO market_daily_history (symbol, sourceDomain, valid, snapshot) VALUES (?, 'rust-shadow', 1, ?)",
            params![sym, snap],
        )
        .unwrap();
    }
    drop(conn);

    let app = ShadowConsole::start(&copied, 0).await.unwrap();
    let origin = app.origin().to_owned();
    let client = Client::builder().no_proxy().build().unwrap();
    let session = post(
        &client,
        &origin,
        "/api/session",
        None,
        &json!({"token": launch_token(&app)}).to_string(),
    )
    .await
    .json::<Value>()
    .await
    .unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();

    // 1. 历史版本查询接口（单标与批量）
    let ver: Value = client
        .get(format!("{origin}/api/backtest/version?code=SH600519&benchmarkCode=auto"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ver["historyVersion"].as_str().is_some());
    assert!(ver["styleHistoryVersion"].as_str().is_some());
    let ver_multi: Value = client
        .get(format!("{origin}/api/backtest/version?code=SH600519&code=SH000300"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ver_multi["versions"]["SH600519"], ver["historyVersion"]);
    assert!(ver_multi["versions"]["SH000300"].as_str().is_some());

    // 2. 日线回测返回三套策略、图表 K 线与有效 HMAC 绑定凭据
    let bt: Value = post(
        &client,
        &origin,
        "/api/backtest/run",
        Some(&session),
        r#"{"code":"SH600519","days":120,"includeChart":true}"#,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(bt["symbol"]["market"], "SH");
    assert_eq!(bt["canBind"], true);
    assert!(bt["chart"]["candles"].as_array().unwrap().len() >= 120);
    let results = bt["results"].as_array().unwrap();
    assert_eq!(results.len(), 3);
    let vp = results
        .iter()
        .find(|r| r["strategyId"] == "vp_mean_reversion")
        .unwrap();
    let tok = vp["bindingToken"].as_str().unwrap().to_owned();
    let run_id = bt["bindingRunId"].as_str().unwrap().to_owned();
    let hist_ver = bt["historyVersion"].as_str().unwrap().to_owned();

    // 3. 篡改绑定凭据必须被 409 拒绝
    let bad = post(
        &client,
        &origin,
        "/api/watchlist/strategy",
        Some(&session),
        &json!({
            "code": "SH600519",
            "kind": "stock",
            "name": "贵州茅台",
            "strategy": "vp_mean_reversion",
            "historyVersion": hist_ver,
            "bindingRunId": run_id,
            "bindingToken": format!("{tok}tampered")
        })
        .to_string(),
    )
    .await;
    assert_eq!(bad.status(), 409);

    // 4. 真实凭据自动新建并绑定该策略
    let bound: Value = post(
        &client,
        &origin,
        "/api/watchlist/strategy",
        Some(&session),
        &json!({
            "code": "SH600519",
            "kind": "stock",
            "name": "贵州茅台",
            "strategy": "vp_mean_reversion",
            "historyVersion": hist_ver,
            "bindingRunId": run_id,
            "bindingToken": tok
        })
        .to_string(),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(bound["code"], "600519");
    assert_eq!(bound["preferredStrategy"], "vp_mean_reversion");

    app.close().await.unwrap();
}

#[tokio::test]
async fn cutover_backup_and_rollback_guard_preserve_post_cutover_edits_for_node() {
    use finsoft_server::{
        RollbackPolicy, ServerOptions, create_cutover_backup, prepare_rollback,
        verify_data_directory,
    };

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node-prod");
    let fixture = node("seed", &source);

    // 1. 一致性打包备份原生产目录（SQLite VACUUM INTO + config.json + reviews/ + 清单）
    let backup = temp.path().join("cutover-backup");
    let manifest = create_cutover_backup(&source, &backup).unwrap();
    assert!(manifest.verification.sqlite_integrity_ok);
    assert!(!manifest.verification.is_shadow_copy);
    assert!(manifest.verification.watchlist_count >= 1);
    assert!(manifest.verification.holding_count >= 1);
    assert!(!manifest.verification.review_dates.is_empty());
    assert!(backup.join("cutover-manifest.json").is_file());

    // 2. 复制一份独立演练目录，先确认默认 ShadowConsole 拒绝打开非影子正式库
    let drill = temp.path().join("drill-prod");
    let _ = create_cutover_backup(&source, &drill).unwrap();
    assert!(ShadowConsole::start(&drill, 0).await.is_err());

    // 3. 显式允许生产账本在隔离演练目录启动，执行新增自选、配置修改与新增复盘归档
    let app = ShadowConsole::start_with_options(
        &drill,
        0,
        ServerOptions {
            allow_production_ledger: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let origin = app.origin().to_owned();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    let tok = launch_token(&app);
    let session = post(
        &client,
        &origin,
        "/api/session",
        None,
        &json!({"token": tok}).to_string(),
    )
    .await
    .json::<Value>()
    .await
    .unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();
    let added: Value = post(
        &client,
        &origin,
        "/api/watchlist/save",
        Some(&session),
        &json!({
            "code": "SH600519",
            "name": "贵州茅台",
            "preferredStrategy": "vp_mean_reversion",
            "note": "切换后新增标的"
        })
        .to_string(),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(added["code"], "600519");
    let saved_cfg: Value = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        r#"{"buyThreshold":72}"#,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(saved_cfg["buyThreshold"], 72);

    // 模拟切换后新增一篇盘后复盘归档
    let new_rev = drill.join("reviews").join("2026-12-16");
    std::fs::create_dir_all(&new_rev).unwrap();
    std::fs::write(
        new_rev.join("report.json"),
        json!({"version":"cutover-test-v1","reviewDate":"2026-12-16","title":"切换后复盘"}).to_string(),
    )
    .unwrap();
    std::fs::write(new_rev.join("review.md"), "# 切换后复盘\n新增内容").unwrap();

    app.close().await.unwrap();

    // 4. 严格覆盖模式必须拒绝静默丢弃切换后改动
    let strict_restore = temp.path().join("restore-strict");
    let strict_err = prepare_rollback(
        &backup,
        &drill,
        &strict_restore,
        RollbackPolicy::StrictRestoreRejectIfDirty,
    )
    .unwrap_err();
    assert_eq!(strict_err.kind(), std::io::ErrorKind::AlreadyExists);
    assert!(!strict_restore.exists());

    // 5. 保留切换后变更模式生成干净回退目录，确认旧版 Node 完整读取原持仓、原复盘及新增标的/配置/复盘
    let preserved = temp.path().join("restore-preserved");
    let report = prepare_rollback(
        &backup,
        &drill,
        &preserved,
        RollbackPolicy::PreservePostCutover,
    )
    .unwrap();
    assert!(report.preserved_post_cutover);
    assert!(report.diff.added_watch_secids.contains(&"1.600519".to_owned()));
    assert!(report.diff.config_changed);
    assert_eq!(report.diff.new_review_dates, vec!["2026-12-16".to_owned()]);
    assert!(!report.verification.is_shadow_copy);
    assert!(report.verification.review_dates.contains(&"2026-12-16".to_owned()));
    assert_eq!(
        verify_data_directory(&preserved).unwrap().watchlist_count,
        manifest.verification.watchlist_count + 1
    );

    // 6. 旧版 Node 启动检查恢复后的目录，原有持仓、送达回执、原复盘与新配置全部完好
    let node_view = node("inspect", &preserved);
    assert_eq!(node_view["watch"]["holdingShares"], 300);
    assert_eq!(
        node_view["receipts"],
        json!([{"channel":"smtp","signalId":fixture["signalId"]}])
    );
    assert!(
        node_view["review"]["body"]
            .as_str()
            .unwrap()
            .contains("保留这份归档")
    );
    assert!(preserved.join("reviews/2026-12-16/review.md").is_file());
    let cfg_json: Value =
        serde_json::from_slice(&std::fs::read(preserved.join("config.json")).unwrap()).unwrap();
    assert_eq!(cfg_json["buyThreshold"], 72);
}

#[tokio::test]
async fn production_ledger_migrates_legacy_cache_persists_scheduler_and_triggers_scheduled_review() {
    use chrono::NaiveDate;
    use finsoft_core::exchange::DailyBar;
    use finsoft_engine::{
        config::Config,
        push::NotificationTransport,
        runtime::{Dispatch, RadarResult, RuntimeJobs, ScanPurpose, ScanRuntime},
        scan::ScanSettings,
        scheduler::{ScanScheduler, SchedulerState},
        summary::SummaryWork,
    };
    use finsoft_server::{ServerOptions, create_cutover_backup};
    use finsoft_storage::{LedgerWriter, ShadowMarketWindow};
    use rusqlite::{Connection, params};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct CountingJobs {
        scans: usize,
    }
    impl RuntimeJobs for CountingJobs {
        async fn scan(
            &mut self,
            _ledger: &mut LedgerWriter,
            _settings: &ScanSettings<'_>,
            _purpose: ScanPurpose,
        ) -> Result<SummaryWork, String> {
            self.scans += 1;
            Ok(SummaryWork::default())
        }
        async fn radar(
            &mut self,
            _ledger: &mut LedgerWriter,
            _settings: &ScanSettings<'_>,
        ) -> Result<RadarResult, String> {
            Ok(RadarResult {
                ranked: Vec::new(),
                pool_size: 18,
            })
        }
        async fn scorecard(
            &mut self,
            _ledger: &mut LedgerWriter,
            _settings: &ScanSettings<'_>,
        ) -> Result<Vec<String>, String> {
            Ok(Vec::new())
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node-legacy");
    let _ = node("seed", &source);

    // 1. 在原生产库注入一条旧版 Node gateway 域的日线缓存行，模拟真实切库前状态
    {
        let conn = Connection::open(source.join("finsoft.sqlite")).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO market_daily_history (symbol, sourceDomain, valid, snapshot) VALUES ('sh000001', 'gateway', 1, '{}')",
            [],
        )
        .unwrap();
    }

    // 复制到隔离演练目录，验证默认影子模式拒收，显式生产模式自动迁移旧缓存并开放调度
    let prod = temp.path().join("prod-drill");
    let _ = create_cutover_backup(&source, &prod).unwrap();

    // 迁移前：ScanRuntime::new（影子模式）必须拒收正式账本
    {
        let cfg = Config::load(&prod.join("config.json"), None, None).unwrap();
        let settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
        let mut ledger = LedgerWriter::open_existing(prod.join("finsoft.sqlite")).unwrap();
        let mut jobs = CountingJobs { scans: 0 };
        let mut transport = NotificationTransport::new(
            cfg.push_settings().clone(),
            cfg.smtp_settings().clone(),
        )
        .unwrap();
        assert!(
            ScanRuntime::new(
                &mut ledger,
                &settings,
                &mut jobs,
                &mut transport,
                &[],
                cfg.exit_alerts(),
            )
            .is_err()
        );
    }

    // 显式生产模式启动：自动清理旧 gateway 缓存域，写入 rustNativeLedger，并保留全部自选/持仓
    let app = ShadowConsole::start_with_options(
        &prod,
        0,
        ServerOptions {
            allow_production_ledger: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let origin = app.origin().to_owned();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    let tok = launch_token(&app);
    let session = post(
        &client,
        &origin,
        "/api/session",
        None,
        &json!({"token": tok}).to_string(),
    )
    .await
    .json::<Value>()
    .await
    .unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();
    let st: Value = client
        .get(format!("{origin}/api/state"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!st["watchlist"].as_array().unwrap().is_empty());

    // 启动回环 mock OpenAI + mock Bark，验证定时盘后复盘（北京时间 15:30~15:45）精确触发与防重入
    let ai_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ai_addr = ai_listener.local_addr().unwrap();
    let ai_task = tokio::spawn(async move {
        if let Ok((mut stream, _)) = ai_listener.accept().await {
            let mut buf = [0u8; 8192];
            let _ = stream.read(&mut buf).await;
            let body = json!({
                "choices": [{
                    "message": {
                        "content": json!({
                            "title": "定时复盘自动触发测试",
                            "brief": "大盘震荡，持仓守位。",
                            "markdown": "# 定时复盘自动触发测试\n\n北京时间 15:35 自动归档成功。"
                        }).to_string()
                    }
                }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        }
    });

    let bark_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bark_addr = bark_listener.local_addr().unwrap();
    let bark_task = tokio::spawn(async move {
        if let Ok((mut stream, _)) = bark_listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let body = r#"{"code":200,"message":"success"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        }
    });

    let _ = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "llm": {
                "enabled": true,
                "baseUrl": format!("http://{ai_addr}/v1"),
                "apiKey": "sk-sched-test-1234",
                "model": "mock-sched"
            },
            "dailyReview": {
                "enabled": true,
                "scheduleTime": "15:30",
                "autoPush": true
            },
            "push": {
                "bark": {
                    "enabled": true,
                    "serverUrl": format!("http://{bark_addr}"),
                    "deviceKey": "dev-sched"
                }
            }
        })
        .to_string(),
    )
    .await;

    // 2026-12-16 为周三交易日：15:20 不触发；15:35 自动触发并推送；15:36 不重复触发
    let ts_1520 = chrono::DateTime::parse_from_rfc3339("2026-12-16T15:20:00+08:00")
        .unwrap()
        .timestamp_millis();
    let ts_1535 = chrono::DateTime::parse_from_rfc3339("2026-12-16T15:35:00+08:00")
        .unwrap()
        .timestamp_millis();
    let ts_1536 = chrono::DateTime::parse_from_rfc3339("2026-12-16T15:36:00+08:00")
        .unwrap()
        .timestamp_millis();

    assert!(app.tick_scheduled_review_at(ts_1520).await.is_none());
    let triggered = app
        .tick_scheduled_review_at(ts_1535)
        .await
        .expect("15:35 should trigger scheduled review")
        .unwrap();
    assert_eq!(triggered["title"], "定时复盘自动触发测试");
    assert!(app.tick_scheduled_review_at(ts_1536).await.is_none());
    ai_task.await.unwrap();
    bark_task.await.unwrap();
    app.close().await.unwrap();

    // 2. 停服后直接核验：生产库已清理旧 gateway 缓存行、支持 Rust 写入日线、且 ScanScheduler 跨轮保留下次时间
    {
        let cfg = Config::load(&prod.join("config.json"), None, None).unwrap();
        let settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
        let mut ledger = LedgerWriter::open_existing(prod.join("finsoft.sqlite")).unwrap();
        assert!(ledger.is_native_production().unwrap());
        assert!(!ledger.is_shadow_copy().unwrap());

        // 发布新的 Rust 原生日线窗口不会与旧 gateway 缓存冲突
        let d = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        let bars: Vec<DailyBar> = serde_json::from_value(json!([{
            "date": "2026-12-16",
            "open": 3200.0,
            "high": 3220.0,
            "low": 3190.0,
            "close": 3210.0,
            "volume": 100_000.0
        }]))
        .unwrap();
        let ok = ledger
            .publish_shadow_aux_history(&ShadowMarketWindow {
                symbol: "sh000001",
                target: "1.000001",
                revision: 0,
                raw: &bars,
                adjusted: &bars,
                vendors: vec!["tencent".into(), "sina".into()],
                base: None,
                revision_dates: Vec::new(),
                calendar_dates: &[d],
                resolved_raw: Vec::new(),
                resolved_adjusted: Vec::new(),
            })
            .unwrap();
        assert!(ok);

        // ScanRuntime::with_scheduler(allow_production = true) 执行一轮并归还持久化 ScanScheduler
        let mut jobs = CountingJobs { scans: 0 };
        let mut transport = NotificationTransport::new(
            cfg.push_settings().clone(),
            cfg.smtp_settings().clone(),
        )
        .unwrap();
        let t0 = chrono::DateTime::parse_from_rfc3339("2026-12-16T10:00:00+08:00")
            .unwrap()
            .timestamp_millis();
        let sched_state = SchedulerState {
            cadence: cfg.scan_cadence(),
            ledger_writer_active: true,
            busy: false,
            switching_mode: false,
            cron_due: false,
        };
        let mut runtime = ScanRuntime::with_scheduler(
            &mut ledger,
            &settings,
            &mut jobs,
            &mut transport,
            &[],
            cfg.exit_alerts(),
            ScanScheduler::default(),
            true,
        )
        .unwrap();
        let first = runtime.tick(sched_state, || t0, || 0.5).await.unwrap();
        assert!(matches!(first, Dispatch::Scan { .. }));
        let persisted = runtime.into_scheduler();
        assert_eq!(jobs.scans, 1);
        assert!(persisted.next_scan_at().is_some_and(|next| next > t0));

        // 5 秒后再次 tick（使用归还的持久化 scheduler）：未到 scanIntervalSeconds(17s) 必须为 Idle
        let mut runtime2 = ScanRuntime::with_scheduler(
            &mut ledger,
            &settings,
            &mut jobs,
            &mut transport,
            &[],
            cfg.exit_alerts(),
            persisted,
            true,
        )
        .unwrap();
        let second = runtime2
            .tick(sched_state, || t0 + 5_000, || 0.5)
            .await
            .unwrap();
        drop(runtime2);
        assert_eq!(second, Dispatch::Idle);
        assert_eq!(jobs.scans, 1);

        // 确认旧 gateway 行已彻底清除
        drop(ledger);
        let conn = Connection::open(prod.join("finsoft.sqlite")).unwrap();
        let legacy_left: i64 = conn
            .query_row(
                "SELECT COUNT(1) FROM market_daily_history WHERE sourceDomain = 'gateway'",
                params![],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(legacy_left, 0);
    }
}

#[tokio::test]
async fn ocr_fixes_enforce_session_exchange_persist_review_push_and_summary_contracts() {
    use finsoft_server::ServerOptions;
    use std::{
        net::{IpAddr, Ipv4Addr},
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node");
    let _ = node("seed", &source);
    let shadow = temp.path().join("shadow");
    let copied = prepare_shadow(&source, &shadow).unwrap();

    // 启动本机 Bark mock 服务统计真实推送次数
    let bark_hits = Arc::new(AtomicUsize::new(0));
    let bark_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let bark_addr = bark_listener.local_addr().unwrap();
    let bark_hits_srv = bark_hits.clone();
    let bark_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = bark_listener.accept().await else {
                break;
            };
            let hits = bark_hits_srv.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                hits.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"code":200,"message":"success"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let remote_secret = "remote-high-entropy-token-24chars-min";
    let app = ShadowConsole::start_with_options(
        &copied,
        0,
        ServerOptions {
            bind_ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            remote_token: Some(remote_secret.into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let origin = app.origin().to_owned();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // 1. 原始 remote_token 不得直接作为 Bearer 绕过 /api/session 限流
    let raw_bearer = client
        .get(format!("{origin}/api/state"))
        .bearer_auth(remote_secret)
        .send()
        .await
        .unwrap();
    assert_eq!(raw_bearer.status(), 401);

    // 经 /api/session 换取会话令牌后才可访问
    let session_resp = post(
        &client,
        &origin,
        "/api/session",
        None,
        &json!({"token": remote_secret}).to_string(),
    )
    .await;
    assert_eq!(session_resp.status(), 200);
    let session = session_resp.json::<Value>().await.unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();

    // 2. /api/state 返回 dailyReview.today（YYYY-MM-DD）
    let st: Value = client
        .get(format!("{origin}/api/state"))
        .bearer_auth(&session)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let today = st["dailyReview"]["today"].as_str().unwrap_or_default();
    assert_eq!(today.len(), 10);
    assert_eq!(st["dailyReview"]["running"], false);

    // 3. 保存配置：仅启用指向本机 mock 的 Bark 通道，确认返回完整 UI 字段
    let saved_settings = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "smtp": { "enabled": false },
            "push": {
                "bark": {
                    "enabled": true,
                    "deviceKey": "fixture-bark-secret",
                    "serverUrl": format!("http://{bark_addr}")
                }
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(saved_settings.status(), 200);
    let saved_json: Value = saved_settings.json().await.unwrap();
    assert!(saved_json["hideAutomation"].is_boolean());
    assert_eq!(saved_json["push"]["bark"]["enabled"], true);

    // 4. 补推已归档复盘：更新 meta.json，二次推送跳过重复通道（Bark 仅收到 1 次请求）
    let meta_path = copied
        .join("reviews")
        .join("2026-11-27")
        .join("runs")
        .join("12345678-1234-1234-1234-123456789012")
        .join("meta.json");
    let mut seed_meta: Value =
        serde_json::from_str(&std::fs::read_to_string(&meta_path).unwrap()).unwrap();
    seed_meta["brief"] = json!("盘后总结简报正文，用于检验持久化推送回执。");
    std::fs::write(&meta_path, serde_json::to_string_pretty(&seed_meta).unwrap()).unwrap();

    let push1 = post(
        &client,
        &origin,
        "/api/review/daily/push",
        Some(&session),
        r#"{"date":"2026-11-27"}"#,
    )
    .await;
    assert_eq!(push1.status(), 200);
    let push1_json: Value = push1.json().await.unwrap();
    assert_eq!(push1_json["alreadyDelivered"], false);
    assert_eq!(push1_json["channels"], json!(["bark"]));
    assert_eq!(bark_hits.load(Ordering::SeqCst), 1);

    let meta_on_disk: Value =
        serde_json::from_str(&std::fs::read_to_string(&meta_path).unwrap()).unwrap();
    assert_eq!(meta_on_disk["pushed"], true);
    assert_eq!(meta_on_disk["pushChannels"], json!(["bark"]));

    let push2 = post(
        &client,
        &origin,
        "/api/review/daily/push",
        Some(&session),
        r#"{"date":"2026-11-27"}"#,
    )
    .await;
    assert_eq!(push2.status(), 200);
    let push2_json: Value = push2.json().await.unwrap();
    assert_eq!(push2_json["alreadyDelivered"], true);
    assert_eq!(bark_hits.load(Ordering::SeqCst), 1);

    // 5. /api/mail/summary 无核验大盘时拒发（502 summary_market_unavailable），关闭全部通道后报 notify_failed
    let summary_unverified =
        post(&client, &origin, "/api/mail/summary", Some(&session), "{}").await;
    assert_eq!(summary_unverified.status(), 502);
    let summary_err: Value = summary_unverified.json().await.unwrap();
    assert_eq!(summary_err["code"], "summary_market_unavailable");

    let disable_all = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        r#"{"smtp":{"enabled":false},"push":{"bark":{"enabled":false}}}"#,
    )
    .await;
    assert_eq!(disable_all.status(), 200);
    let summary_no_channel =
        post(&client, &origin, "/api/mail/summary", Some(&session), "{}").await;
    assert_eq!(summary_no_channel.status(), 502);
    assert_eq!(
        summary_no_channel.json::<Value>().await.unwrap()["code"],
        "notify_failed"
    );

    // 6. /api/plans/run 参数与存在性校验（实网扫盘+推送另由 #[ignore] 及 market_round 覆盖）
    let empty_plan_id = post(&client, &origin, "/api/plans/run", Some(&session), r#"{"id":""}"#).await;
    assert_eq!(empty_plan_id.status(), 400);

    let missing_plan = post(
        &client,
        &origin,
        "/api/plans/run",
        Some(&session),
        r#"{"id":"non-existent-plan"}"#,
    )
    .await;
    assert_eq!(missing_plan.status(), 404);
    assert_eq!(missing_plan.json::<Value>().await.unwrap()["code"], "not_found");

    bark_task.abort();
    app.close().await.unwrap();
}

#[tokio::test]
async fn hithink_settings_secret_binding_and_daily_review_news_context() {
    use chrono::DateTime;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("node-source");
    let _ = node("seed", &source);
    let shadow = temp.path().join("shadow");
    prepare_shadow(&source, &shadow).unwrap();

    let app = ShadowConsole::start(&shadow, 0).await.unwrap();
    let origin = app.origin().to_owned();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let tok = launch_token(&app);
    let session = post(
        &client,
        &origin,
        "/api/session",
        None,
        &json!({"token": tok}).to_string(),
    )
    .await
    .json::<Value>()
    .await
    .unwrap()["session"]
        .as_str()
        .unwrap()
        .to_owned();

    // 1. Mock Hithink 新闻与公告服务 + Mock OpenAI 复盘服务
    let flash_ts = DateTime::parse_from_rfc3339("2026-12-15T14:30:00+08:00")
        .unwrap()
        .timestamp_millis();
    let ht_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ht_addr = ht_listener.local_addr().unwrap();
    let ht_seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let ht_seen_bg = ht_seen.clone();
    let ht_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = ht_listener.accept().await {
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let body = if req.contains("/api/news/notice/list") {
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "items": [{
                            "seq": "60233885",
                            "title": "平安银行：季度经营情况公告 https://evil.example/a",
                            "date": "2026-12-15",
                            "pc_url": "https://news.10jqka.com.cn/field/sn/20261215/60233885.shtml"
                        }]
                    }
                })
                .to_string()
            } else {
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "items": [{
                            "id": "5833519",
                            "seq": "682579071",
                            "title": "A股盘后流动性观察",
                            "summary": "两市成交平稳 <b>无标签残留</b>",
                            "create_time_ms": flash_ts
                        }]
                    }
                })
                .to_string()
            };
            ht_seen_bg.lock().unwrap().push(req);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.flush().await;
        }
    });

    let ai_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ai_addr = ai_listener.local_addr().unwrap();
    let ai_task = tokio::spawn(async move {
        let (mut stream, _) = ai_listener.accept().await.unwrap();
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let mut expected_total: Option<usize> = None;
        loop {
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&buf[..n]);
            if expected_total.is_none()
                && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
            {
                let headers = String::from_utf8_lossy(&raw[..pos]);
                let cl = headers
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                expected_total = Some(pos + 4 + cl);
            }
            if expected_total.is_some_and(|total| raw.len() >= total) {
                break;
            }
        }
        let captured = String::from_utf8_lossy(&raw).into_owned();
        let body = json!({
            "choices": [{
                "message": {
                    "content": json!({
                        "title": "含同花顺新闻上下文盘后复盘",
                        "brief": "结合同花顺公告与快讯完成复盘。",
                        "markdown": "# 含同花顺新闻上下文盘后复盘\n\n已完成归档。"
                    }).to_string()
                }
            }]
        })
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        let _ = stream.flush().await;
        captured
    });

    // 2. 拒绝非回环明文 http://
    let bad_http = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "hithink": {
                "enabled": true,
                "baseUrl": "http://fuyao.aicubes.cn",
                "apiKey": "ht-real-secret-999"
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(bad_http.status(), 400);

    // 3. 保存有效同花顺配置 + 回环 LLM 配置，检查响应脱敏
    let saved_res = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "hithink": {
                "enabled": true,
                "baseUrl": format!("http://{ht_addr}/"),
                "apiKey": "ht-real-secret-999",
                "timeoutSeconds": 8
            },
            "llm": {
                "enabled": true,
                "baseUrl": format!("http://{ai_addr}/v1"),
                "apiKey": "sk-mock-review-key",
                "model": "mock-model"
            },
            "dailyReview": {
                "enabled": true,
                "includeExactAmounts": false,
                "autoPush": false
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(saved_res.status(), 200);
    let saved_json: Value = saved_res.json().await.unwrap();
    assert_eq!(saved_json["hithink"]["enabled"], true);
    assert_eq!(saved_json["hithink"]["apiKey"], "********");
    assert_eq!(saved_json["hithink"]["hasKey"], true);
    assert_eq!(saved_json["hithink"]["timeoutSeconds"], 8);

    // 4. 端点绑定密钥校验：同地址带掩码允许保存，更换地址带掩码必须拒绝
    let same_endpoint = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "hithink": {
                "enabled": true,
                "baseUrl": format!("http://{ht_addr}"),
                "apiKey": "********",
                "timeoutSeconds": 9
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(same_endpoint.status(), 200);

    let changed_endpoint = post(
        &client,
        &origin,
        "/api/settings/save",
        Some(&session),
        &json!({
            "hithink": {
                "enabled": true,
                "baseUrl": "https://evil.example.com",
                "apiKey": "********"
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(changed_endpoint.status(), 400);

    // 5. 触发每日盘后复盘，验证同花顺持仓公告 + A 股快讯脱敏进入出站载荷，且不泄露 Key/URL/HTML
    let run_res = post(
        &client,
        &origin,
        "/api/review/daily/run",
        Some(&session),
        r#"{"date":"2026-12-15","force":true,"push":false}"#,
    )
    .await;
    assert_eq!(run_res.status(), 200);

    let ai_req = ai_task.await.unwrap();
    ht_task.abort();
    let ht_reqs = ht_seen.lock().unwrap().clone();
    assert!(!ht_reqs.is_empty());
    assert!(
        ht_reqs
            .iter()
            .all(|r| r.to_ascii_lowercase().contains("x-api-key: ht-real-secret-999"))
    );
    assert!(ai_req.contains("hithink"));
    assert!(ai_req.contains("A股盘后流动性观察"));
    assert!(!ai_req.contains("ht-real-secret-999"));
    assert!(!ai_req.contains("https://evil.example"));
    assert!(!ai_req.contains("<b>"));

    app.close().await.unwrap();
}
