//! 组装 `/api/state`（全量与 `?health=1`）及评分卡汇总，字段契约对齐 `docs/api-contract.md`。

use crate::review_api::review_status_summary;
use chrono::{Datelike, Timelike, Weekday};
use finsoft_ai::SECRET_MASK;
use finsoft_core::calendar::{TradingCalendar, shanghai_time};
use finsoft_engine::{config::Config, prefill::stored_quote_current};
use finsoft_storage::{ConsoleStateData, LedgerRow};
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, path::Path};

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_console_state(
    data: ConsoleStateData,
    cfg: &Config,
    reviews_dir: &Path,
    scheduling_enabled: bool,
    scanning: bool,
    review_running: bool,
    review_running_date: Option<&str>,
    health_only: bool,
    review_date: &str,
    now_ms: i64,
) -> Value {
    let calendar = cfg.scan_settings("rust-shadow").inputs.calendar;
    let today = shanghai_time(now_ms)
        .map(|dt| dt.date_naive().to_string())
        .unwrap_or_default();

    let mut latest_signals = Map::new();
    for row in &data.latest_signals {
        let key = row["targetKey"].as_str().unwrap_or_default().to_owned();
        let mut parsed = decode_signal_row(row);
        let price = parsed["price"].as_f64();
        let quote_current = stored_quote_current(&parsed["levels"], price, now_ms, calendar);
        let ref_current = parsed["levels"]["quoteDate"].as_str() == Some(today.as_str()) && quote_current;
        if let Some(obj) = parsed.as_object_mut() {
            obj.insert("quoteCurrent".into(), json!(quote_current));
            obj.insert("referenceQuoteCurrent".into(), json!(ref_current));
        }
        latest_signals.insert(key, parsed);
    }

    let mut market_data_error = String::new();
    let mut target_data_errors = Map::new();
    let mut verification_required = data.market_verification_url.is_some();
    for pause in &data.scan_pauses {
        let key = pause["targetKey"].as_str().unwrap_or_default();
        let reason = pause["reason"].as_str().unwrap_or_default();
        if pause["verificationRequired"].as_i64().unwrap_or(0) != 0 {
            verification_required = true;
        }
        if key == "MARKET" {
            market_data_error = reason.to_owned();
        } else {
            target_data_errors.insert(key.to_owned(), json!(reason));
        }
    }

    let last_scan_at = data
        .market_snapshot
        .as_ref()
        .and_then(|row| row.get("capturedAt").cloned())
        .unwrap_or(Value::Null);
    let scanner = json!({
        "enabled": scheduling_enabled,
        "scanning": scanning,
        "session": market_session(now_ms, calendar),
        "lastScanAt": last_scan_at,
        "errorCount": 0,
        "lastError": "",
        "marketDataError": market_data_error,
        "marketDecisionError": "",
        "targetDataErrors": target_data_errors,
        "verificationRequired": verification_required,
        "verificationUrl": data.market_verification_url
    });
    let mut view = serde_json::to_value(cfg.public_view()).unwrap_or_default();
    attach_ui_settings(&mut view, cfg);
    let market_gateway = json!({
        "mode": "native",
        "configuredMode": view["configuredMarketMode"],
        "envOverride": view["envOverride"],
        "managed": false,
        "ready": true,
        "running": true,
        "baseUrl": "",
        "circuitOpen": false,
        "lastError": "",
        "providers": Value::Null
    });

    if health_only {
        return json!({
            "scanner": scanner,
            "watchlist": data.watchlist,
            "latestSignals": latest_signals,
            "marketGateway": market_gateway
        });
    }

    let current_market_signal = latest_signals.get("MARKET").cloned().unwrap_or(Value::Null);
    let market_snapshot = data.market_snapshot.as_ref().map(decode_market_snapshot);
    let radar = data
        .radar
        .as_ref()
        .and_then(|r| r["payload"].as_str())
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    let recent_signals: Vec<Value> = data
        .recent_signals
        .iter()
        .map(|row| {
            let mut item = decode_signal_row(row);
            let available = item["price"].as_f64().is_some_and(|p| p > 0.0);
            if let Some(obj) = item.as_object_mut() {
                obj.insert("reviewAvailable".into(), json!(available));
            }
            item
        })
        .collect();
    let sandbox_states: Vec<Value> = data
        .sandboxes
        .iter()
        .map(|s| json!({"id": s["id"], "state": "idle", "label": "原生直连模式（无需浏览器沙盒）", "lastError": ""}))
        .collect();

    json!({
        "scanner": scanner,
        "marketGateway": market_gateway,
        "currentMarketSignal": current_market_signal,
        "marketSnapshot": market_snapshot,
        "watchlist": data.watchlist,
        "latestSignals": latest_signals,
        "recentSignals": recent_signals,
        "radar": radar,
        "scorecard": summarize_scorecard(&data.evaluated_signals),
        "sandboxes": data.sandboxes,
        "sandboxStates": sandbox_states,
        "plans": data.plans,
        "emailLogs": data.email_logs,
        "settings": view,
        "enabledChannels": view["enabledChannels"],
        "dailyReview": review_status_summary(
            reviews_dir,
            cfg,
            review_date,
            review_running,
            review_running_date,
            now_ms,
        ),
        "strategies": {
            "global": ["balanced", "short_term", "asymmetric_reentry", "swing"],
            "target": ["auto", "balanced", "short_term", "swing", "atr_vol_trend", "vp_mean_reversion", "asymmetric_reentry"],
            "labels": {
                "auto": "跟随全局策略",
                "balanced": "综合平衡模式",
                "short_term": "短线自适应主导",
                "swing": "传统五维波段",
                "atr_vol_trend": "ATR 波动率定仓 + 吊灯止盈",
                "vp_mean_reversion": "量价确认均值回归",
                "asymmetric_reentry": "宽卖严买 + 卖后回接 V3",
                "market_vp_trend": "大盘量价闸门 + 个股量价共振（已归档）",
                "adaptive_short": "HMM 自适应短线组合 V2（已归档）",
                "rsrs": "RSRS 右偏修正斜率（已归档）",
                "dual_thrust": "Dual Thrust T+1 改良版（已归档）",
                "kalman_dtw": "卡尔曼滤波 + DTW 形态（已归档）",
                "mean_reversion": "布林/RSI 短线均值回归（已归档）"
            }
        },
        "styleBenchmarks": {
            "codes": ["auto", "sh000001", "sh000300", "sz399006", "sh000688", "sh000852"],
            "labels": {
                "auto": "自动按板块匹配风格基准",
                "sh000001": "上证指数",
                "sh000300": "沪深300",
                "sz399006": "创业板指",
                "sh000688": "科创50",
                "sh000852": "中证1000"
            }
        }
    })
}

fn mask_secret(raw: &str) -> &'static str {
    if raw.trim().is_empty() { "" } else { SECRET_MASK }
}

pub(crate) fn attach_ui_settings(view: &mut Value, cfg: &Config) {
    let Some(obj) = view.as_object_mut() else {
        return;
    };
    obj.entry("alertCooldownMinutes").or_insert_with(|| json!(30));
    obj.entry("alertMinLevel").or_insert_with(|| json!("actionable"));
    obj.entry("alertOnMarketSignal").or_insert_with(|| json!(true));
    obj.entry("alertOnWatchlistSignal").or_insert_with(|| json!(true));
    obj.entry("autoSleepSandbox").or_insert_with(|| json!(true));
    obj.entry("hideAutomation").or_insert_with(|| json!(true));

    let smtp = cfg.smtp_settings();
    obj.insert(
        "smtp".into(),
        json!({
            "enabled": smtp.enabled,
            "host": smtp.host,
            "port": smtp.port.unwrap_or(465),
            "secure": smtp.secure,
            "user": smtp.user,
            "pass": mask_secret(&smtp.pass),
            "from": smtp.from,
            "to": smtp.to
        }),
    );
    let push = cfg.push_settings();
    obj.insert(
        "push".into(),
        json!({
            "bark": {
                "enabled": push.bark.enabled,
                "deviceKey": mask_secret(&push.bark.device_key),
                "serverUrl": if push.bark.server_url.is_empty() { "https://api.day.app" } else { &push.bark.server_url },
                "sound": if push.bark.sound.is_empty() { "bell" } else { &push.bark.sound },
                "level": if push.bark.level.is_empty() { "timeSensitive" } else { &push.bark.level }
            },
            "wxpusher": {
                "enabled": push.wxpusher.enabled,
                "appToken": mask_secret(&push.wxpusher.app_token),
                "uids": push.wxpusher.uids
            },
            "pushplus": {
                "enabled": push.pushplus.enabled,
                "token": mask_secret(&push.pushplus.token)
            },
            "serverchan": {
                "enabled": push.serverchan.enabled,
                "sendKey": mask_secret(&push.serverchan.send_key)
            }
        }),
    );
}

fn market_session(now_ms: i64, calendar: &TradingCalendar) -> Value {
    let Some(dt) = shanghai_time(now_ms) else {
        return json!({
            "phase": "closed",
            "label": "已收盘",
            "isTrading": false,
            "isPreOpen": false,
            "shouldKeepWarm": false,
            "time": { "dateStr": "", "weekday": 0, "hour": 0, "minute": 0, "second": 0, "minutesOfDay": 0, "label": "" }
        });
    };
    let date = dt.date_naive();
    let date_str = date.to_string();
    let weekday = match dt.weekday() {
        Weekday::Sun => 0,
        Weekday::Mon => 1,
        Weekday::Tue => 2,
        Weekday::Wed => 3,
        Weekday::Thu => 4,
        Weekday::Fri => 5,
        Weekday::Sat => 6,
    };
    let hour = dt.hour();
    let minute = dt.minute();
    let second = dt.second();
    let m = hour * 60 + minute;
    let time_obj = json!({
        "dateStr": date_str,
        "weekday": weekday,
        "hour": hour,
        "minute": minute,
        "second": second,
        "minutesOfDay": m,
        "label": format!("{date_str} {hour:02}:{minute:02}:{second:02}")
    });
    if matches!(weekday, 0 | 6) {
        return json!({"phase": "weekend", "label": "周末休市", "isTrading": false, "isPreOpen": false, "shouldKeepWarm": false, "time": time_obj});
    }
    if !calendar.is_open_day(date) {
        return json!({"phase": "holiday", "label": "节假日休市", "isTrading": false, "isPreOpen": false, "shouldKeepWarm": false, "time": time_obj});
    }
    if (555..570).contains(&m) {
        return json!({"phase": "pre_open", "label": "集合竞价", "isTrading": true, "isPreOpen": true, "shouldKeepWarm": true, "time": time_obj});
    }
    if (570..=690).contains(&m) {
        return json!({"phase": "morning", "label": "早盘交易中", "isTrading": true, "isPreOpen": false, "shouldKeepWarm": true, "time": time_obj});
    }
    if (691..780).contains(&m) {
        return json!({"phase": "midday_break", "label": "午间休市", "isTrading": false, "isPreOpen": false, "shouldKeepWarm": m >= 775, "time": time_obj});
    }
    if (780..=900).contains(&m) {
        return json!({"phase": "afternoon", "label": "午盘交易中", "isTrading": true, "isPreOpen": false, "shouldKeepWarm": true, "time": time_obj});
    }
    json!({
        "phase": "closed",
        "label": if m < 555 { "盘前未开市" } else { "已收盘" },
        "isTrading": false,
        "isPreOpen": false,
        "shouldKeepWarm": (550..555).contains(&m),
        "time": time_obj
    })
}

fn decode_signal_row(row: &LedgerRow) -> Value {
    let mut obj = row.clone();
    if let Some(sig_id) = obj.get("signalId").cloned()
        && !obj.contains_key("id")
    {
        obj.insert("id".into(), sig_id);
    }
    for key in [
        "dimensions",
        "reasons",
        "risks",
        "levels",
        "llmReview",
        "shortTerm",
        "evaluationEvidence",
    ] {
        if let Some(Value::String(text)) = obj.get(key)
            && let Ok(parsed) = serde_json::from_str::<Value>(text)
        {
            obj.insert(key.into(), parsed);
        }
    }
    Value::Object(obj)
}

fn decode_market_snapshot(row: &LedgerRow) -> Value {
    let mut obj = row.clone();
    if let Some(Value::String(text)) = obj.get("payload")
        && let Ok(parsed) = serde_json::from_str::<Value>(text)
    {
        obj.insert("payload".into(), parsed);
    }
    Value::Object(obj)
}

fn summarize_scorecard(rows: &[LedgerRow]) -> Value {
    let mut buys = Vec::new();
    let mut sells = Vec::new();
    for row in rows {
        match row["action"].as_str() {
            Some("buy" | "strong_buy") => buys.push(row),
            Some("sell" | "strong_sell") => sells.push(row),
            _ => {}
        }
    }
    let calc_stats = |list: &[&LedgerRow], is_buy: bool| {
        let stat_for = |field: &str| {
            let vals: Vec<f64> = list.iter().filter_map(|r| r[field].as_f64()).collect();
            if vals.is_empty() {
                return json!({"count": 0, "winRate": Value::Null, "avgReturn": Value::Null});
            }
            let wins = vals
                .iter()
                .filter(|&&v| if is_buy { v > 0.0 } else { v < 0.0 })
                .count();
            let avg = vals.iter().sum::<f64>() / vals.len() as f64;
            json!({
                "count": vals.len(),
                "winRate": ((wins as f64 / vals.len() as f64) * 1000.0).round() / 10.0,
                "avgReturn": (avg * 100.0).round() / 100.0
            })
        };
        json!({
            "total": list.len(),
            "d1": stat_for("evalRet1d"),
            "d3": stat_for("evalRet3d"),
            "d5": stat_for("evalRet5d")
        })
    };
    let mut per_map: BTreeMap<String, (String, usize, usize, f64)> = BTreeMap::new();
    for row in rows {
        let Some(val) = row["evalRet3d"].as_f64().or_else(|| row["evalRet1d"].as_f64()) else {
            continue;
        };
        let is_buy = matches!(row["action"].as_str(), Some("buy" | "strong_buy"));
        let win = if is_buy { val > 0.0 } else { val < 0.0 };
        let key = row["targetKey"].as_str().unwrap_or_default().to_owned();
        let name = row["targetName"].as_str().unwrap_or_default().to_owned();
        let entry = per_map.entry(key).or_insert((name, 0, 0, 0.0));
        entry.1 += 1;
        if win {
            entry.2 += 1;
        }
        entry.3 += if is_buy { val } else { -val };
    }
    let mut per_target: Vec<Value> = per_map
        .into_iter()
        .map(|(k, (name, count, wins, edge))| {
            let win_rate = ((wins as f64 / count as f64) * 1000.0).round() / 10.0;
            let avg_edge = ((edge / count as f64) * 100.0).round() / 100.0;
            json!({
                "targetKey": k,
                "targetName": name,
                "count": count,
                "winRate": win_rate,
                "avgEdgePct": avg_edge
            })
        })
        .collect();
    per_target.sort_by(|a, b| {
        b["winRate"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&a["winRate"].as_f64().unwrap_or(0.0))
            .then_with(|| b["count"].as_u64().cmp(&a["count"].as_u64()))
    });
    per_target.truncate(12);
    json!({
        "evaluatedTotal": rows.len(),
        "buyStats": calc_stats(&buys, true),
        "sellStats": calc_stats(&sells, false),
        "perTarget": per_target
    })
}
