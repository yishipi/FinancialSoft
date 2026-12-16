//! 配置保存、密钥绑定还原与多通道测试（与 Node `/api/settings/save` / `/api/push/test` / `/api/mail/test` 同规则）。

use finsoft_ai::{
    DEFAULT_REVIEW_TIME, SECRET_MASK, resolve_ai_endpoint_config, review_schedule_minutes,
};
use finsoft_engine::{
    config::Config,
    push::{NotificationTransport, PushSettings, SmtpSettings},
};
use finsoft_market::{DEFAULT_HITHINK_BASE_URL, validate_hithink_base_url};
use serde_json::{Map, Value, json};
use std::{fs, path::Path};

const ALLOWED_GLOBAL_STRATEGIES: &[&str] = &["balanced", "short_term", "asymmetric_reentry", "swing"];
const ALLOWED_CHANNELS: &[&str] = &["smtp", "bark", "wxpusher", "pushplus", "serverchan"];

#[derive(Debug)]
pub(crate) struct SettingsError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl SettingsError {
    fn invalid(msg: impl Into<String>) -> Self {
        Self {
            status: 400,
            code: "invalid_input",
            message: msg.into(),
        }
    }
    fn conflict(msg: impl Into<String>) -> Self {
        Self {
            status: 409,
            code: "invalid_config_file",
            message: msg.into(),
        }
    }
    fn failed(msg: impl Into<String>) -> Self {
        Self {
            status: 502,
            code: "notify_failed",
            message: msg.into(),
        }
    }
}

/// 原子更新 `config.json`：校验严格递增阈值、端点绑定的占位密钥还原及复盘时间窗口。
pub(crate) fn save_settings_file(
    config_path: &Path,
    input: &Value,
    env_mode: Option<&str>,
) -> Result<Value, SettingsError> {
    let raw_bytes = fs::read(config_path)
        .map_err(|_| SettingsError::conflict("无法核验 config.json，请修复配置后重试"))?;
    let mut current_json: Value = serde_json::from_slice(&raw_bytes)
        .map_err(|_| SettingsError::conflict("无法核验 config.json，请修复配置后重试"))?;
    let current_cfg = Config::parse(&current_json, None, env_mode)
        .map_err(|err| SettingsError::conflict(err.to_string()))?;
    let Some(obj) = input.as_object() else {
        return Err(SettingsError::invalid("设置参数须为 JSON 对象"));
    };
    let Some(dest) = current_json.as_object_mut() else {
        return Err(SettingsError::conflict("config.json 格式无效"));
    };

    if let Some(v) = obj.get("strategyMode").filter(|v| !v.is_null()) {
        let mode = req_str(v, "策略模式", 40)?;
        if !ALLOWED_GLOBAL_STRATEGIES.contains(&mode.as_str()) {
            return Err(SettingsError::invalid("策略模式无效"));
        }
        dest.insert("strategyMode".into(), Value::String(mode));
    }
    if let Some(v) = obj.get("scanIntervalSeconds").filter(|v| !v.is_null()) {
        dest.insert(
            "scanIntervalSeconds".into(),
            json!(req_int(v, "扫描间隔(秒)", 10, 3600)?),
        );
    }
    for (key, _) in [
        ("scanOutsideTradingHours", "非交易时段扫描"),
        ("autoSleepSandbox", "自动休眠沙盒"),
        ("hideAutomation", "隐藏自动化特征"),
        ("alertOnMarketSignal", "大盘信号提醒"),
        ("alertOnWatchlistSignal", "自选信号提醒"),
    ] {
        if let Some(v) = obj.get(key).filter(|v| !v.is_null()) {
            dest.insert(key.into(), Value::Bool(v.as_bool().unwrap_or(false)));
        }
    }

    let read_th = |key: &str, label: &str, min: i64, max: i64, fallback: u8| -> Result<i64, SettingsError> {
        match obj.get(key).filter(|v| !v.is_null()) {
            Some(v) => req_int(v, label, min, max),
            None => Ok(i64::from(fallback)),
        }
    };
    let cur_view = serde_json::to_value(current_cfg.public_view()).unwrap_or_default();
    let eff_ss = read_th(
        "strongSellThreshold",
        "强卖阈值",
        1,
        40,
        cur_view["strongSellThreshold"].as_u64().unwrap_or(28) as u8,
    )?;
    let eff_s = read_th(
        "sellThreshold",
        "卖出阈值",
        5,
        49,
        cur_view["sellThreshold"].as_u64().unwrap_or(40) as u8,
    )?;
    let eff_b = read_th(
        "buyThreshold",
        "买入阈值",
        51,
        95,
        cur_view["buyThreshold"].as_u64().unwrap_or(68) as u8,
    )?;
    let eff_sb = read_th(
        "strongBuyThreshold",
        "强买阈值",
        60,
        99,
        cur_view["strongBuyThreshold"].as_u64().unwrap_or(80) as u8,
    )?;
    if !(eff_ss < eff_s && eff_s < eff_b && eff_b < eff_sb) {
        return Err(SettingsError::invalid(format!(
            "买卖阈值须满足严格递增：强卖({eff_ss}) < 卖出({eff_s}) < 买入({eff_b}) < 强买({eff_sb})"
        )));
    }
    dest.insert("strongSellThreshold".into(), json!(eff_ss));
    dest.insert("sellThreshold".into(), json!(eff_s));
    dest.insert("buyThreshold".into(), json!(eff_b));
    dest.insert("strongBuyThreshold".into(), json!(eff_sb));

    if let Some(v) = obj.get("alertCooldownMinutes").filter(|v| !v.is_null()) {
        dest.insert(
            "alertCooldownMinutes".into(),
            json!(req_int(v, "提醒冷却分钟数", 1, 1440)?),
        );
    }
    if let Some(v) = obj.get("alertMinLevel").filter(|v| !v.is_null()) {
        let lv = req_str(v, "提醒级别", 20)?;
        if !matches!(lv.as_str(), "strong" | "actionable" | "all") {
            return Err(SettingsError::invalid("提醒级别无效"));
        }
        dest.insert("alertMinLevel".into(), Value::String(lv));
    }
    if let Some(v) = obj.get("holidays").filter(|v| !v.is_null()) {
        dest.insert(
            "holidays".into(),
            Value::String(opt_str(v, "节假日列表", 2000)?),
        );
    }
    if let Some(tc) = obj.get("tradingCosts").filter(|v| !v.is_null()) {
        let m = tc
            .as_object()
            .ok_or_else(|| SettingsError::invalid("默认交易费用配置须为对象"))?;
        let mut cur_tc = dest
            .get("tradingCosts")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (k, max) in [
            ("commissionRate", 0.01),
            ("minCommission", 50.0),
            ("slippageRate", 0.03),
        ] {
            if let Some(v) = m.get(k) {
                let num = v
                    .as_f64()
                    .filter(|n| n.is_finite() && (0.0..=max).contains(n))
                    .ok_or_else(|| SettingsError::invalid("交易费用数值超出允许范围"))?;
                cur_tc.insert(k.into(), json!(num));
            }
        }
        dest.insert("tradingCosts".into(), Value::Object(cur_tc));
    }
    if let Some(s) = obj.get("smtp").filter(|v| !v.is_null()) {
        let next_smtp = merge_smtp(s, current_cfg.smtp_settings())?;
        dest.insert("smtp".into(), serde_json::to_value(next_smtp).unwrap());
    }
    if let Some(p) = obj.get("push").filter(|v| !v.is_null()) {
        let next_push = merge_push(p, current_cfg.push_settings())?;
        dest.insert("push".into(), serde_json::to_value(next_push).unwrap());
    }
    if let Some(l) = obj.get("llm").filter(|v| !v.is_null()) {
        let lm = l
            .as_object()
            .ok_or_else(|| SettingsError::invalid("大模型配置须为对象"))?;
        let cur_llm = current_cfg.llm_settings();
        let resolved =
            resolve_ai_endpoint_config(Some(l), cur_llm, None).map_err(SettingsError::invalid)?;
        let enabled = lm
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(cur_llm.enabled);
        let trigger_on_alert = lm
            .get("triggerOnAlert")
            .and_then(Value::as_bool)
            .unwrap_or(cur_llm.trigger_on_alert);
        let timeout_seconds = match lm.get("timeoutSeconds") {
            Some(v) => req_int(v, "AI 超时秒数", 5, 120)? as u32,
            None => cur_llm.timeout_seconds,
        };
        dest.insert(
            "llm".into(),
            json!({
                "enabled": enabled,
                "triggerOnAlert": trigger_on_alert,
                "baseUrl": resolved.base_url,
                "apiKey": resolved.api_key,
                "model": resolved.model,
                "timeoutSeconds": timeout_seconds
            }),
        );
    }
    if let Some(dr) = obj.get("dailyReview").filter(|v| !v.is_null()) {
        let drm = dr
            .as_object()
            .ok_or_else(|| SettingsError::invalid("每日盘后复盘配置须为对象"))?;
        let cur_dr = current_cfg.daily_review_settings();
        let schedule_time = match drm.get("scheduleTime").filter(|v| !v.is_null()) {
            Some(v) => {
                let s = opt_str(v, "复盘时间", 10)?;
                if s.is_empty() {
                    DEFAULT_REVIEW_TIME.to_owned()
                } else {
                    s
                }
            }
            None => cur_dr.schedule_time.clone(),
        };
        if review_schedule_minutes(&schedule_time).is_none() {
            return Err(SettingsError::invalid("复盘时间须为 15:05～23:59，格式为 HH:MM"));
        }
        let enabled = drm
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(cur_dr.enabled);
        let model = match drm.get("model") {
            Some(v) => opt_str(v, "复盘模型名称", 100)?,
            None => cur_dr.model.clone(),
        };
        let timeout_seconds = match drm.get("timeoutSeconds") {
            Some(v) => req_int(v, "复盘超时秒数", 30, 300)? as u32,
            None => cur_dr.timeout_seconds,
        };
        let include_exact_amounts = drm
            .get("includeExactAmounts")
            .and_then(Value::as_bool)
            .unwrap_or(cur_dr.include_exact_amounts);
        let auto_push = drm
            .get("autoPush")
            .and_then(Value::as_bool)
            .unwrap_or(cur_dr.auto_push);
        dest.insert(
            "dailyReview".into(),
            json!({
                "enabled": enabled,
                "scheduleTime": schedule_time,
                "model": model,
                "timeoutSeconds": timeout_seconds,
                "includeExactAmounts": include_exact_amounts,
                "autoPush": auto_push
            }),
        );
    }
    if let Some(ht) = obj.get("hithink").filter(|v| !v.is_null()) {
        let hm = ht
            .as_object()
            .ok_or_else(|| SettingsError::invalid("同花顺 API 配置须为对象"))?;
        let cur_ht = current_cfg.hithink_settings();
        let old_base_url = cur_ht.base_url.trim().trim_end_matches('/');
        let old_base_url = if old_base_url.is_empty() {
            DEFAULT_HITHINK_BASE_URL
        } else {
            old_base_url
        };
        let raw_base = match hm.get("baseUrl") {
            Some(Value::Null) | None => old_base_url.to_owned(),
            Some(v) => opt_str(v, "同花顺 API 地址", 300)?,
        };
        let base_url = validate_hithink_base_url(&raw_base).map_err(SettingsError::invalid)?;
        let api_key = restore_secret(
            hm.get("apiKey"),
            &cur_ht.api_key,
            base_url != old_base_url,
        )?;
        if api_key.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(SettingsError::invalid("同花顺 API Key 含无效字符"));
        }
        let enabled = hm
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(cur_ht.enabled);
        let timeout_seconds = match hm.get("timeoutSeconds") {
            Some(v) if !v.is_null() => req_int(v, "同花顺 API 超时秒数", 5, 30)? as u32,
            _ => cur_ht.timeout_seconds,
        };
        dest.insert(
            "hithink".into(),
            json!({
                "enabled": enabled,
                "baseUrl": base_url,
                "apiKey": api_key,
                "timeoutSeconds": timeout_seconds
            }),
        );
    }

    let validated = Config::parse(&current_json, None, env_mode)
        .map_err(|err| SettingsError::invalid(err.to_string()))?;
    write_json_atomic(config_path, &current_json)
        .map_err(|_| SettingsError::failed("写入 config.json 失败"))?;
    let mut view = serde_json::to_value(validated.public_view()).unwrap_or_default();
    crate::state_view::attach_ui_settings(&mut view, &validated);
    Ok(view)
}

pub(crate) async fn test_push_channel(
    current: &Config,
    channel: &str,
    override_cfg: Option<&Value>,
) -> Result<Value, SettingsError> {
    if !ALLOWED_CHANNELS.contains(&channel) {
        return Err(SettingsError::invalid("不支持的推送通道"));
    }
    let mut smtp = current.smtp_settings().clone();
    let mut push = current.push_settings().clone();
    if let Some(cfg) = override_cfg.filter(|v| !v.is_null()) {
        if channel == "smtp" {
            smtp = merge_smtp(cfg, &smtp)?;
            smtp.enabled = true;
        } else {
            let wrapper = json!({ channel: cfg });
            push = merge_push(&wrapper, &push)?;
            match channel {
                "bark" => push.bark.enabled = true,
                "wxpusher" => push.wxpusher.enabled = true,
                "pushplus" => push.pushplus.enabled = true,
                "serverchan" => push.serverchan.enabled = true,
                _ => {}
            }
        }
    }
    let transport = NotificationTransport::new(push, smtp).map_err(SettingsError::failed)?;
    transport
        .send_raw(
            channel,
            "【A股脉搏】通道连通性测试",
            "这是一条来自 FinancialSoft Rust 服务的测试通知，说明当前推送通道配置正常。",
        )
        .await
        .map_err(SettingsError::failed)?;
    Ok(json!({"ok": true, "channel": channel}))
}

fn merge_smtp(raw: &Value, current: &SmtpSettings) -> Result<SmtpSettings, SettingsError> {
    let m = raw
        .as_object()
        .ok_or_else(|| SettingsError::invalid("SMTP 配置须为对象"))?;
    let host = opt_str_field(m, "host", &current.host, "SMTP 服务器", 150)?;
    let port = match m.get("port") {
        Some(v) if !v.is_null() => Some(req_int(v, "SMTP 端口", 1, 65535)? as u16),
        _ => current.port.or(Some(465)),
    };
    let secure = m.get("secure").and_then(Value::as_bool).unwrap_or(current.secure);
    let user = opt_str_field(m, "user", &current.user, "发件邮箱", 150)?;
    let from = opt_str_field(m, "from", &current.from, "发件显示名", 150)?;
    let to = opt_str_field(m, "to", &current.to, "收件邮箱", 300)?;
    let endpoint_changed =
        host != current.host || port != current.port || secure != current.secure || user != current.user;
    let pass = restore_secret(m.get("pass"), &current.pass, endpoint_changed)?;
    Ok(SmtpSettings {
        enabled: m
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(current.enabled),
        host,
        port,
        secure,
        user,
        pass,
        from,
        to,
    })
}

fn merge_push(raw: &Value, current: &PushSettings) -> Result<PushSettings, SettingsError> {
    let m = raw
        .as_object()
        .ok_or_else(|| SettingsError::invalid("推送配置须为对象"))?;
    let mut out = current.clone();
    if let Some(b) = m.get("bark").and_then(Value::as_object) {
        let server_url = opt_str_field(b, "serverUrl", &current.bark.server_url, "Bark 服务地址", 200)?;
        let server_url = if server_url.is_empty() {
            "https://api.day.app".to_owned()
        } else {
            validate_http_url(&server_url, "Bark 服务地址")?
        };
        let old_url = if current.bark.server_url.is_empty() {
            "https://api.day.app"
        } else {
            current.bark.server_url.as_str()
        };
        out.bark.enabled = b.get("enabled").and_then(Value::as_bool).unwrap_or(current.bark.enabled);
        out.bark.device_key = restore_secret(
            b.get("deviceKey"),
            &current.bark.device_key,
            server_url != old_url,
        )?;
        out.bark.server_url = server_url;
        out.bark.sound = opt_str_field(b, "sound", &current.bark.sound, "Bark 提示音", 60)?;
        let lv = opt_str_field(b, "level", &current.bark.level, "Bark 级别", 40)?;
        out.bark.level = if matches!(lv.as_str(), "active" | "timeSensitive" | "passive") {
            lv
        } else {
            "timeSensitive".into()
        };
    }
    if let Some(w) = m.get("wxpusher").and_then(Value::as_object) {
        out.wxpusher.enabled = w
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(current.wxpusher.enabled);
        out.wxpusher.app_token = restore_secret(w.get("appToken"), &current.wxpusher.app_token, false)?;
        out.wxpusher.uids = opt_str_field(w, "uids", &current.wxpusher.uids, "WxPusher UIDs", 400)?;
    }
    if let Some(p) = m.get("pushplus").and_then(Value::as_object) {
        out.pushplus.enabled = p
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(current.pushplus.enabled);
        out.pushplus.token = restore_secret(p.get("token"), &current.pushplus.token, false)?;
    }
    if let Some(s) = m.get("serverchan").and_then(Value::as_object) {
        out.serverchan.enabled = s
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(current.serverchan.enabled);
        out.serverchan.send_key =
            restore_secret(s.get("sendKey"), &current.serverchan.send_key, false)?;
    }
    Ok(out)
}

fn restore_secret(
    input: Option<&Value>,
    current: &str,
    endpoint_changed: bool,
) -> Result<String, SettingsError> {
    let raw = match input {
        None => {
            return if !current.is_empty() && endpoint_changed {
                Err(SettingsError::invalid("服务地址或账户已更改，请重新输入密钥"))
            } else {
                Ok(current.to_owned())
            };
        }
        Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.trim().to_owned(),
        Some(_) => return Err(SettingsError::invalid("密钥格式无效")),
    };
    if raw == SECRET_MASK {
        if !current.is_empty() && endpoint_changed {
            return Err(SettingsError::invalid("服务地址或账户已更改，请重新输入密钥"));
        }
        return Ok(current.to_owned());
    }
    if raw.chars().count() > 200 {
        return Err(SettingsError::invalid("密钥长度超出限制"));
    }
    Ok(raw)
}

fn validate_http_url(raw: &str, label: &str) -> Result<String, SettingsError> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| SettingsError::invalid(format!("{label}须为 HTTP 或 HTTPS 地址")))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty()
        || authority.contains('@')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(SettingsError::invalid(format!("{label}须为 HTTP 或 HTTPS 地址")));
    }
    let host = if let Some(inner) = authority.strip_prefix('[') {
        inner.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err(SettingsError::invalid(format!("{label}须为 HTTP 或 HTTPS 地址")));
    }
    Ok(trimmed.to_owned())
}

fn req_str(v: &Value, label: &str, max: usize) -> Result<String, SettingsError> {
    let s = opt_str(v, label, max)?;
    if s.is_empty() {
        return Err(SettingsError::invalid(format!("{label}不能为空")));
    }
    Ok(s)
}

fn opt_str(v: &Value, label: &str, max: usize) -> Result<String, SettingsError> {
    let s = v
        .as_str()
        .ok_or_else(|| SettingsError::invalid(format!("{label}格式无效")))?
        .trim();
    if s.chars().count() > max {
        return Err(SettingsError::invalid(format!("{label}长度超出限制")));
    }
    Ok(s.to_owned())
}

fn opt_str_field(
    map: &Map<String, Value>,
    key: &str,
    default: &str,
    label: &str,
    max: usize,
) -> Result<String, SettingsError> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(default.to_owned()),
        Some(v) => opt_str(v, label, max),
    }
}

fn req_int(v: &Value, label: &str, min: i64, max: i64) -> Result<i64, SettingsError> {
    let n = v
        .as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite() && n.fract() == 0.0)
        .map(|n| n as i64)
        .ok_or_else(|| SettingsError::invalid(format!("{label}须为整数")))?;
    if n < min || n > max {
        return Err(SettingsError::invalid(format!(
            "{label}须在 {min} 至 {max} 之间"
        )));
    }
    Ok(n)
}

fn write_json_atomic(path: &Path, value: &Value) -> std::io::Result<()> {
    let content = format!(
        "{}\n",
        serde_json::to_string_pretty(value)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?
    );
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let tmp = path.with_extension(format!("json.{}.{nanos}.tmp", std::process::id()));
    fs::write(&tmp, content)?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(path);
        if let Err(err2) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(err2).or(Err(err));
        }
    }
    Ok(())
}
