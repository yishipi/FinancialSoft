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
