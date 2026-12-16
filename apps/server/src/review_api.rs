//! 每日 AI 盘后复盘读取、AI 探测、异步/同步生成归档与补推接口。

use crate::session::token;
use chrono::{DateTime, SecondsFormat};
use finsoft_ai::{
    AiClient, DisabledNewsProvider, HithinkNewsProvider, NewsContextProvider,
    is_daily_review_ai_configured, list_review_dates, publish_review_atomic, read_review_record,
    resolve_ai_endpoint_config, sanitize_error_message, should_trigger_scheduled_review,
    update_review_meta_atomic, write_attempt_atomic,
};
use finsoft_core::calendar::shanghai_time;
use finsoft_engine::{config::Config, push::DailyReviewPushOutcome};
use finsoft_storage::{LedgerReader, SHADOW_HISTORY_DOMAIN};
use serde_json::{Value, json};
use std::path::Path;

pub(crate) fn review_status_summary(
    reviews_dir: &Path,
    cfg: &Config,
    date_hint: &str,
    running: bool,
    running_date: Option<&str>,
    now_ms: i64,
) -> Value {
    let today = shanghai_time(now_ms)
        .map(|dt| dt.date_naive().to_string())
        .unwrap_or_default();
    let dates = list_review_dates(reviews_dir);
    let target_date = if !date_hint.is_empty() {
        date_hint.to_owned()
    } else {
        dates.first().cloned().unwrap_or_default()
    };
    let latest = if target_date.is_empty() {
        None
    } else {
        read_review_record(reviews_dir, &target_date, false)
            .ok()
            .flatten()
    };
    let dr = cfg.daily_review_settings();
    json!({
        "today": today,
        "running": running,
        "runningDate": running_date,
        "enabled": dr.enabled,
        "scheduleTime": dr.schedule_time,
        "aiConfigured": is_daily_review_ai_configured(cfg.llm_settings(), dr),
        "dates": dates,
        "latest": latest
    })
}

pub(crate) fn get_daily_review(
    reviews_dir: &Path,
    cfg: &Config,
    requested_date: &str,
    running: bool,
    running_date: Option<&str>,
) -> Value {
    let dates = list_review_dates(reviews_dir);
    let target = if !requested_date.is_empty() {
        requested_date.to_owned()
    } else {
        dates.first().cloned().unwrap_or_default()
    };
    let review = if target.is_empty() {
        None
    } else {
        read_review_record(reviews_dir, &target, true)
            .ok()
            .flatten()
    };
    let dr = cfg.daily_review_settings();
    json!({
        "running": running,
        "runningDate": running_date,
        "aiConfigured": is_daily_review_ai_configured(cfg.llm_settings(), dr),
        "dates": dates,
        "review": review
    })
}

pub(crate) async fn test_review_ai(
    cfg: &Config,
    input: &Value,
) -> Result<Value, (u16, &'static str, String)> {
    let draft_llm = input.get("llm");
    let model_override = input
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(&cfg.daily_review_settings().model);
    let endpoint = resolve_ai_endpoint_config(draft_llm, cfg.llm_settings(), Some(model_override))
        .map_err(|msg| (400, "invalid_input", msg))?;
    let client = AiClient::new().map_err(|e| (e.status, e.code, e.message))?;
    client
        .probe(&endpoint)
        .await
        .map_err(|e| (e.status, e.code, e.message))
}

/// 从隔离账本导出快照 -> 正向白名单脱敏调用 AI -> 原子落盘 `reviews/YYYY-MM-DD/` -> 可选自动推送。
pub(crate) async fn run_daily_review(
    ledger_path: &Path,
    reviews_dir: &Path,
    cfg: &Config,
    body: &Value,
    now_ms: i64,
) -> Result<Value, (u16, &'static str, String)> {
    let dr = cfg.daily_review_settings();
    let endpoint =
        resolve_ai_endpoint_config(None, cfg.llm_settings(), Some(&dr.model)).map_err(|msg| {
            (400, "invalid_input", msg)
        })?;
    if !endpoint.is_usable() {
        return Err((
            409,
            "ai_not_configured",
            "尚未配置 AI API，请先在系统设置填写接口地址、模型与 API Key".into(),
        ));
    }
    let today = shanghai_time(now_ms)
        .map(|dt| dt.date_naive().to_string())
        .unwrap_or_else(|| "1970-01-01".into());
    let review_date = body
        .get("date")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&today)
        .to_owned();
    let force = body.get("force").and_then(Value::as_bool) == Some(true);
    if !force
        && let Ok(Some(existing)) = read_review_record(reviews_dir, &review_date, false)
        && existing
            .meta
            .as_ref()
            .and_then(|m| m.get("status"))
            .and_then(Value::as_str)
            == Some("done")
    {
        return Ok(json!({
            "started": false,
            "alreadyExists": true,
            "reviewDate": review_date,
            "reportVersion": existing.report_version
        }));
    }

    let snapshot = build_snapshot_from_ledger(ledger_path, cfg, &review_date, now_ms)
        .await
        .map_err(|msg| (500, "internal", msg))?;
    let previous_md = if dr.include_exact_amounts {
        list_review_dates(reviews_dir)
            .into_iter()
            .find(|d| d.as_str() < review_date.as_str())
            .and_then(|prev| read_review_record(reviews_dir, &prev, true).ok().flatten())
            .map(|rec| rec.markdown)
            .unwrap_or_default()
    } else {
        String::new()
    };

    let trigger = body
        .get("trigger")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "manual" | "scheduled"))
        .unwrap_or("manual");
    let scheduled_at = if trigger == "scheduled" {
        Value::String(iso_time(now_ms))
    } else {
        Value::Null
    };
    let run_id = new_uuid_v4();
    let client = AiClient::new().map_err(|e| (e.status, e.code, e.message))?;
    let generated = match client
        .generate_daily_review(
            &endpoint,
            &snapshot,
            dr.include_exact_amounts,
            &previous_md,
            dr.timeout_seconds,
        )
        .await
    {
        Ok(out) => out,
        Err(err) => {
            let safe_err = sanitize_error_message(&err.message, &endpoint.api_key);
            let _ = write_attempt_atomic(
                reviews_dir,
                &review_date,
                &json!({
                    "version": run_id,
                    "status": "failed",
                    "trigger": trigger,
                    "scheduledAt": scheduled_at,
                    "error": safe_err,
                    "finishedAt": iso_time(now_ms)
                }),
            );
            return Err((err.status, err.code, safe_err));
        }
    };

    let mut meta = json!({
        "reviewDate": review_date,
        "status": "done",
        "trigger": trigger,
        "scheduledAt": scheduled_at,
        "title": generated.title,
        "brief": generated.brief,
        "model": endpoint.effective_model,
        "amountsRedacted": !dr.include_exact_amounts,
        "generatedAt": iso_time(now_ms),
        "pushed": false,
        "pushChannels": []
    });
    let review_path = publish_review_atomic(
        reviews_dir,
        &review_date,
        &run_id,
        &snapshot,
        &meta,
        &generated.markdown,
    )
    .map_err(|err| (500, "internal", format!("复盘归档写入失败：{err}")))?;

    let should_push = body
        .get("push")
        .and_then(Value::as_bool)
        .unwrap_or(dr.auto_push);
    let mut push_outcome = Value::Null;
    if should_push
        && let Ok(transport) =
            finsoft_engine::push::NotificationTransport::new(cfg.push_settings().clone(), cfg.smtp_settings().clone())
    {
        let out = transport
            .send_daily_review(
                &review_date,
                &generated.title,
                &generated.brief,
                review_path.to_str(),
                &[],
            )
            .await;
        persist_push_meta(reviews_dir, &review_date, &run_id, &mut meta, &out, now_ms);
        push_outcome = serde_json::to_value(&out).unwrap_or_default();
    }

    Ok(json!({
        "started": true,
        "running": false,
        "reviewDate": review_date,
        "reportVersion": run_id,
        "title": generated.title,
        "brief": generated.brief,
        "push": push_outcome
    }))
}

/// 检查当前北京时间是否命中交易日定时复盘窗口（默认 15:30~15:45）且当日尚未完成/尝试；命中时执行并按配置自动推送。
pub(crate) async fn maybe_run_scheduled_daily_review(
    ledger_path: &Path,
    reviews_dir: &Path,
    cfg: &Config,
    now_ms: i64,
) -> Option<Result<Value, (u16, &'static str, String)>> {
    let dr = cfg.daily_review_settings();
    let ai_configured = is_daily_review_ai_configured(cfg.llm_settings(), dr);
    let calendar = cfg.scan_settings(SHADOW_HISTORY_DOMAIN).inputs.calendar;
    let today = shanghai_time(now_ms)?.date_naive().to_string();
    let existing = read_review_record(reviews_dir, &today, false).ok().flatten();
    let existing_meta = existing.as_ref().and_then(|r| r.meta.as_ref());
    let last_attempt = existing.as_ref().and_then(|r| r.last_attempt.as_ref());
    if !should_trigger_scheduled_review(now_ms, dr, ai_configured, calendar, existing_meta, last_attempt)
    {
        return None;
    }
    let payload = json!({
        "date": today,
        "force": false,
        "push": dr.auto_push,
        "trigger": "scheduled"
    });
    Some(run_daily_review(ledger_path, reviews_dir, cfg, &payload, now_ms).await)
}

pub(crate) async fn push_saved_review(
    reviews_dir: &Path,
    cfg: &Config,
    requested_date: &str,
    now_ms: i64,
) -> Result<Value, (u16, &'static str, String)> {
    let dates = list_review_dates(reviews_dir);
    let review_date = if !requested_date.is_empty() {
        requested_date.to_owned()
    } else {
        dates.first().cloned().ok_or((
            404,
            "not_found",
            "暂无可推送的本地复盘记录".into(),
        ))?
    };
    let rec = read_review_record(reviews_dir, &review_date, false)
        .map_err(|e| (503, "review_archive_unavailable", e.to_string()))?
        .ok_or((404, "not_found", format!("{review_date} 尚无复盘记录")))?;
    let mut updated_meta = rec.meta.clone().ok_or((
        404,
        "not_found",
        format!("{review_date} 尚无已完成的复盘简报可推送"),
    ))?;
    let title = updated_meta["title"].as_str().unwrap_or("").to_owned();
    let brief = updated_meta["brief"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or((
            404,
            "not_found",
            format!("{review_date} 尚无已完成的复盘简报可推送"),
        ))?
        .to_owned();
    let delivered: Vec<String> = updated_meta["pushChannels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let transport = finsoft_engine::push::NotificationTransport::new(
        cfg.push_settings().clone(),
        cfg.smtp_settings().clone(),
    )
    .map_err(|msg| (502, "notify_failed", msg))?;
    let out = transport
        .send_daily_review(
            &review_date,
            &title,
            &brief,
            rec.review_path.to_str(),
            &delivered,
        )
        .await;
    if !out.already_delivered {
        persist_push_meta(
            reviews_dir,
            &review_date,
            &rec.report_version,
            &mut updated_meta,
            &out,
            now_ms,
        );
    }
    if !out.sent && !out.already_delivered {
        return Err((
            502,
            "notify_failed",
            format!("复盘简报推送失败：{}", out.error),
        ));
    }
    Ok(json!({
        "ok": true,
        "reviewDate": review_date,
        "channels": out.channels,
        "alreadyDelivered": out.already_delivered,
        "failed": out.failed,
        "error": out.error
    }))
}

fn persist_push_meta(
    reviews_dir: &Path,
    review_date: &str,
    run_id: &str,
    meta: &mut Value,
    out: &DailyReviewPushOutcome,
    now_ms: i64,
) {
    let Some(obj) = meta.as_object_mut() else {
        return;
    };
    let mut channels: Vec<String> = obj
        .get("pushChannels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    for ch in &out.channels {
        if !channels.iter().any(|existing| existing == ch) {
            channels.push(ch.clone());
        }
    }
    let was_pushed = obj.get("pushed").and_then(Value::as_bool).unwrap_or(false);
    obj.insert("pushed".into(), json!(was_pushed || out.sent));
    obj.insert("pushChannels".into(), json!(channels));
    if !out.error.is_empty() {
        obj.insert("pushError".into(), json!(out.error));
    } else if out.sent {
        obj.remove("pushError");
    }
    if out.sent {
        obj.insert("pushedAt".into(), json!(iso_time(now_ms)));
    }
    let _ = update_review_meta_atomic(reviews_dir, review_date, run_id, meta);
}

async fn build_snapshot_from_ledger(
    ledger_path: &Path,
    cfg: &Config,
    review_date: &str,
    now_ms: i64,
) -> Result<Value, String> {
    let path = ledger_path.to_owned();
    let state = tokio::task::spawn_blocking(move || LedgerReader::open(path)?.console_state())
        .await
        .map_err(|_| "无法读取复盘账本".to_string())?
        .map_err(|e| format!("无法读取复盘账本：{e}"))?;
    let date = review_date
        .parse()
        .unwrap_or_else(|_| chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap());
    let holding_stock_thscodes: Vec<String> = state
        .watchlist
        .iter()
        .filter(|item| {
            item["positionStatus"].as_str() == Some("holding")
                && item["kind"].as_str() == Some("stock")
        })
        .filter_map(|item| {
            let code = item["code"].as_str()?.trim();
            let market = item["market"].as_str()?.trim().to_ascii_uppercase();
            if code.len() == 6 && matches!(market.as_str(), "SH" | "SZ" | "BJ") {
                Some(format!("{code}.{market}"))
            } else {
                None
            }
        })
        .collect();
    let news = if let Some(ht) = cfg.active_hithink_config() {
        let provider =
            HithinkNewsProvider::new(ht.base_url, ht.api_key, ht.timeout, holding_stock_thscodes);
        provider
            .fetch_news_context(date)
            .await
            .unwrap_or_else(|_| finsoft_ai::NewsContext {
                status: "unavailable".into(),
                provider: provider.id().into(),
                items: Vec::new(),
            })
    } else {
        let provider = DisabledNewsProvider;
        provider
            .fetch_news_context(date)
            .await
            .unwrap_or_else(|_| finsoft_ai::NewsContext {
                status: "unavailable".into(),
                provider: provider.id().into(),
                items: Vec::new(),
            })
    };

    let market_payload: Option<Value> = state
        .market_snapshot
        .as_ref()
        .and_then(|row| row["payload"].as_str())
        .and_then(|s| serde_json::from_str(s).ok());
    let market_finalized = market_payload
        .as_ref()
        .and_then(|p| p["marketDate"].as_str())
        == Some(review_date);
    let market = json!({
        "finalized": market_finalized,
        "score": market_payload.as_ref().map(|p| p["signal"]["score"].clone()).unwrap_or(Value::Null),
        "actionLabel": market_payload.as_ref().map(|p| p["signal"]["actionLabel"].clone()).unwrap_or(Value::Null),
        "hmmState": market_payload.as_ref().map(|p| p["signal"]["shortTerm"]["regime"]["state"].clone()).unwrap_or(Value::Null),
        "totalAmountYi": market_payload.as_ref().and_then(|p| p["totalAmount"].as_f64()).map(|a| (a / 1e7).round() / 10.0),
        "breadth": market_payload.as_ref().and_then(|p| p.get("breadth").cloned()).unwrap_or(Value::Null),
        "indices": market_payload.as_ref().and_then(|p| p.get("indices").cloned()).unwrap_or_else(|| json!([])),
        "topSectors": market_payload.as_ref().and_then(|p| p.get("topSectors").cloned()).unwrap_or_else(|| json!([])),
        "bottomSectors": market_payload.as_ref().and_then(|p| p.get("bottomSectors").cloned()).unwrap_or_else(|| json!([]))
    });
    let mut holdings = Vec::new();
    let mut non_holdings = Vec::new();
    for item in &state.watchlist {
        let base = json!({
            "code": item["code"],
            "name": item["name"],
            "kind": item["kind"],
            "enabled": item["enabled"].as_i64().unwrap_or(0) != 0,
            "strategy": item["preferredStrategy"],
            "positionStatus": item["positionStatus"],
            "costPrice": item["costPrice"],
            "shares": item["holdingShares"],
            "stopStage": item["stopStage"],
            "stopEffectivePrice": item["stopEffectivePrice"]
        });
        if item["positionStatus"].as_str() == Some("holding") {
            holdings.push(base);
        } else {
            non_holdings.push(base);
        }
    }
    let radar_items = state
        .radar
        .as_ref()
        .and_then(|r| r["payload"].as_str())
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.get("all").cloned())
        .unwrap_or_else(|| json!([]));
    Ok(json!({
        "schemaVersion": 5,
        "reviewDate": review_date,
        "generatedAt": iso_time(now_ms),
        "hasUnverifiedClose": !market_finalized,
        "market": market,
        "etfRadar": radar_items,
        "radarCoverage": { "poolSize": 18, "valuedCount": 0, "rankedCount": 0 },
        "portfolio": {
            "holdingCount": holdings.len(),
            "valuedCount": 0,
            "totalPnlPct": Value::Null,
            "hasMissingCost": false,
            "holdings": holdings,
            "watchlistNonHolding": non_holdings
        },
        "todaySignalsVerified": false,
        "todaySignals": [],
        "newsContext": news
    }))
}

fn iso_time(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn new_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        let fallback = token().unwrap_or_default();
        for (dst, src) in bytes.iter_mut().zip(fallback.as_bytes()) {
            *dst = *src;
        }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    )
}
