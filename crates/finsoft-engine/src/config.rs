use crate::{
    position::{PositionSettings, trim},
    push::{NotificationTransport, PushSettings, SmtpSettings},
    scan::ScanSettings,
    scheduler::ScanCadence,
    scoring::Thresholds,
    summary::ExitAlertPolicy,
};
use finsoft_ai::{
    DailyReviewSettings, LlmSettings, SECRET_MASK, is_daily_review_ai_configured,
};
use finsoft_core::{calendar::TradingCalendar, costs::TradingCosts};
use finsoft_market::{DEFAULT_HITHINK_BASE_URL, HithinkConfig, validate_hithink_base_url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fmt, path::Path, time::Duration};

/// 同花顺金融数据开放平台（可选增强数据源）配置，默认禁用。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct HithinkSettings {
    pub enabled: bool,
    pub base_url: String,
    pub api_key: String,
    pub timeout_seconds: u32,
}

impl Default for HithinkSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            base_url: DEFAULT_HITHINK_BASE_URL.into(),
            api_key: String::new(),
            timeout_seconds: 10,
        }
    }
}

/// 兼容现有 config.json，保留交易配置与推送凭据的读取边界。
#[derive(Clone)]
pub struct Config {
    view: ConfigView,
    costs: TradingCosts,
    thresholds: Thresholds,
    calendar: TradingCalendar,
    decision_key: String,
    smtp: SmtpSettings,
    push: PushSettings,
    llm: LlmSettings,
    daily_review: DailyReviewSettings,
    hithink: HithinkSettings,
    exit_alerts: ExitAlertPolicy,
}

/// 本机接口只返回明确列出的运行参数，不传回原始配置对象。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigView {
    market_mode: &'static str,
    configured_market_mode: &'static str,
    env_override: bool,
    strategy_mode: &'static str,
    holidays: String,
    buy_threshold: u8,
    strong_buy_threshold: u8,
    sell_threshold: u8,
    strong_sell_threshold: u8,
    scan_interval_seconds: u32,
    scan_outside_trading_hours: bool,
    trading_costs: Value,
    enabled_channels: Vec<&'static str>,
    llm: Value,
    daily_review: Value,
    hithink: Value,
}

#[derive(Debug)]
pub struct InvalidConfig;

impl fmt::Display for InvalidConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("无法核验 config.json，交易判断已暂停，请修复配置后重试")
    }
}

impl std::error::Error for InvalidConfig {}

impl Config {
    /// 每次写事务重新读取配置，避免损坏或外部更新后沿用旧阈值与费率。
    pub fn load(
        path: &Path,
        explicit_mode: Option<&str>,
        env_mode: Option<&str>,
    ) -> Result<Self, InvalidConfig> {
        let content = std::fs::read(path).map_err(|_| InvalidConfig)?;
        let raw = serde_json::from_slice(&content).map_err(|_| InvalidConfig)?;
        Self::parse(&raw, explicit_mode, env_mode)
    }

    pub fn parse(
        raw: &Value,
        explicit_mode: Option<&str>,
        env_mode: Option<&str>,
    ) -> Result<Self, InvalidConfig> {
        let obj = raw.as_object().ok_or(InvalidConfig)?;
        let configured = market_mode(
            obj.get("marketMode")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        let env_mode = env_mode.map(trim).filter(|value| !value.is_empty());
        let effective = explicit_mode
            .or(env_mode)
            .map(|mode| market_mode(&trim(mode).to_ascii_lowercase()))
            .unwrap_or(configured);
        let strategy = match obj
            .get("strategyMode")
            .map(Value::as_str)
            .unwrap_or(Some("balanced"))
        {
            Some("balanced") => "balanced",
            Some("short_term") => "short_term",
            Some("swing") => "swing",
            Some("asymmetric_reentry") => "asymmetric_reentry",
            _ => return Err(InvalidConfig),
        };
        let holidays = obj
            .get("holidays")
            .map(Value::as_str)
            .unwrap_or(Some(""))
            .ok_or(InvalidConfig)?;
        let defaults = Thresholds::default();
        let threshold = |key, default| {
            obj.get(key).map_or(Ok(default), |value| {
                value
                    .as_f64()
                    .filter(|&num| num.fract() == 0.0 && (1.0..100.0).contains(&num))
                    .map(|num| num as u8)
                    .ok_or(InvalidConfig)
            })
        };
        let thresholds = Thresholds {
            buy: threshold("buyThreshold", defaults.buy)?,
            strong_buy: threshold("strongBuyThreshold", defaults.strong_buy)?,
            sell: threshold("sellThreshold", defaults.sell)?,
            strong_sell: threshold("strongSellThreshold", defaults.strong_sell)?,
        };
        if !thresholds.valid() {
            return Err(InvalidConfig);
        }
        let calendar = TradingCalendar::new(
            holidays
                .split(|ch: char| {
                    ch.is_whitespace() || matches!(ch, ',' | ';' | '，' | '；' | '\u{feff}')
                })
                .filter(|text| text.len() == 10)
                .filter_map(|text| text.parse::<chrono::NaiveDate>().ok()),
        );
        let defaults = TradingCosts::default();
        let raw_costs = &raw["tradingCosts"];
        let cost = |key, upper, default| {
            numeric(&raw_costs[key])
                .filter(|&number| (0.0..=upper).contains(&number))
                .unwrap_or(default)
        };
        let costs = TradingCosts {
            commission_rate: cost("commissionRate", 0.01, defaults.commission_rate),
            min_commission: cost("minCommission", 50.0, defaults.min_commission),
            slippage_rate: cost("slippageRate", 0.03, defaults.slippage_rate),
        };
        let decision_key = serialize_decisions(strategy, holidays, thresholds, costs);
        let scan_interval_seconds = optional_count(&raw["scanIntervalSeconds"], 30).max(10);
        let smtp = read_smtp(&raw["smtp"])?;
        let push = if raw["push"].is_null() {
            PushSettings::default()
        } else {
            serde_json::from_value(raw["push"].clone()).map_err(|_| InvalidConfig)?
        };
        let mut enabled_channels = push.enabled_channels();
        if smtp.enabled {
            enabled_channels.insert(0, "smtp");
        }
        let exit_alerts = ExitAlertPolicy {
            enabled: bool_setting(raw, "alertOnWatchlistSignal", true)?,
            strong_only: raw["alertMinLevel"] == "strong",
            cooldown_minutes: optional_count(&raw["alertCooldownMinutes"], 30).max(1),
        };
        let llm = read_llm(&raw["llm"])?;
        let daily_review = read_daily_review(&raw["dailyReview"])?;
        let hithink = read_hithink(&raw["hithink"])?;
        let ai_configured = is_daily_review_ai_configured(&llm, &daily_review);
        let llm_view = json!({
            "enabled": llm.enabled,
            "triggerOnAlert": llm.trigger_on_alert,
            "baseUrl": llm.base_url,
            "apiKey": if llm.api_key.is_empty() { "" } else { SECRET_MASK },
            "hasKey": !llm.api_key.is_empty(),
            "model": llm.model,
            "timeoutSeconds": llm.timeout_seconds,
        });
        let daily_review_view = json!({
            "enabled": daily_review.enabled,
            "scheduleTime": daily_review.schedule_time,
            "model": daily_review.model,
            "timeoutSeconds": daily_review.timeout_seconds,
            "includeExactAmounts": daily_review.include_exact_amounts,
            "autoPush": daily_review.auto_push,
            "aiConfigured": ai_configured,
        });
        let hithink_view = json!({
            "enabled": hithink.enabled,
            "baseUrl": hithink.base_url,
            "apiKey": if hithink.api_key.is_empty() { "" } else { SECRET_MASK },
            "hasKey": !hithink.api_key.is_empty(),
            "timeoutSeconds": hithink.timeout_seconds,
        });
        let view = ConfigView {
            market_mode: effective,
            configured_market_mode: configured,
            env_override: explicit_mode.is_none() && env_mode.is_some(),
            strategy_mode: strategy,
            holidays: holidays.into(),
            buy_threshold: thresholds.buy,
            strong_buy_threshold: thresholds.strong_buy,
            sell_threshold: thresholds.sell,
            strong_sell_threshold: thresholds.strong_sell,
            scan_interval_seconds,
            scan_outside_trading_hours: bool_setting(raw, "scanOutsideTradingHours", false)?,
            trading_costs: json!({"commissionRate":costs.commission_rate,"minCommission":costs.min_commission,"slippageRate":costs.slippage_rate}),
            enabled_channels,
            llm: llm_view,
            daily_review: daily_review_view,
            hithink: hithink_view,
        };
        Ok(Self {
            view,
            costs,
            thresholds,
            calendar,
            decision_key,
            smtp,
            push,
            llm,
            daily_review,
            hithink,
            exit_alerts,
        })
    }

    pub fn public_view(&self) -> &ConfigView {
        &self.view
    }

    /// 行情域只从运行时传入，不使用文件中的旧采集模式推断。
    pub fn scan_settings<'a>(&'a self, source_domain: &'a str) -> ScanSettings<'a> {
        ScanSettings {
            inputs: PositionSettings {
                costs: self.costs,
                calendar: &self.calendar,
                decision_key: &self.decision_key,
                source_domain,
            },
            global_strategy: self.view.strategy_mode,
            thresholds: self.thresholds,
        }
    }

    pub fn scan_cadence(&self) -> ScanCadence {
        ScanCadence {
            enabled: true,
            allow_outside_hours: self.view.scan_outside_trading_hours,
            interval_seconds: self.view.scan_interval_seconds,
        }
    }

    pub fn exit_alerts(&self) -> ExitAlertPolicy {
        self.exit_alerts
    }

    pub fn llm_settings(&self) -> &LlmSettings {
        &self.llm
    }

    pub fn daily_review_settings(&self) -> &DailyReviewSettings {
        &self.daily_review
    }

    pub fn hithink_settings(&self) -> &HithinkSettings {
        &self.hithink
    }

    /// 仅在显式启用、非空 Key 且通过 HTTPS/回环地址校验时返回运行时同花顺配置。
    pub fn active_hithink_config(&self) -> Option<HithinkConfig> {
        if !self.hithink.enabled || self.hithink.api_key.trim().is_empty() {
            return None;
        }
        let base_url = validate_hithink_base_url(&self.hithink.base_url).ok()?;
        Some(HithinkConfig {
            base_url,
            api_key: self.hithink.api_key.clone(),
            timeout: Duration::from_secs(u64::from(self.hithink.timeout_seconds.clamp(5, 30))),
        })
    }

    pub fn smtp_settings(&self) -> &SmtpSettings {
        &self.smtp
    }

    pub fn push_settings(&self) -> &PushSettings {
        &self.push
    }

    pub fn into_notification_transport(self) -> Result<NotificationTransport, String> {
        NotificationTransport::new(self.push, self.smtp)
    }
}

fn market_mode(value: &str) -> &'static str {
    match value {
        "hybrid" => "hybrid",
        "gateway" => "gateway",
        _ => "sandbox",
    }
}

fn bool_setting(raw: &Value, key: &str, default: bool) -> Result<bool, InvalidConfig> {
    raw.get(key)
        .map_or(Ok(default), |value| value.as_bool().ok_or(InvalidConfig))
}

fn numeric(value: &Value) -> Option<f64> {
    if let Some(value) = value.as_f64() {
        return Some(value);
    }
    let text = trim(value.as_str()?);
    if let Some((radix, digits)) = [(16, ["0x", "0X"]), (8, ["0o", "0O"]), (2, ["0b", "0B"])]
        .into_iter()
        .find_map(|(radix, prefixes)| {
            prefixes
                .into_iter()
                .find_map(|prefix| text.strip_prefix(prefix).map(|digits| (radix, digits)))
        })
    {
        if digits.is_empty()
            || !digits
                .bytes()
                .all(|digit| char::from(digit).is_digit(radix))
        {
            return None;
        }
        return u64::from_str_radix(digits, radix)
            .ok()
            .map(|value| value as f64);
    }
    text.parse::<f64>().ok().filter(|value| value.is_finite())
}

fn optional_count(value: &Value, default: u32) -> u32 {
    numeric(value)
        .filter(|number| (0.0..=f64::from(u32::MAX)).contains(number))
        .map_or(default, |number| number as u32)
}

fn serialize_decisions(
    strategy: &str,
    holidays: &str,
    thresholds: Thresholds,
    costs: TradingCosts,
) -> String {
    let mut key = json!([
        strategy,
        thresholds.buy,
        thresholds.strong_buy,
        thresholds.sell,
        thresholds.strong_sell,
        holidays,
        false
    ])
    .to_string();
    key.pop();
    let mut number = ryu_js::Buffer::new();
    for value in [costs.commission_rate, costs.min_commission] {
        key.push(',');
        key.push_str(number.format_finite(value));
    }
    key.push(']');
    key
}

fn read_smtp(raw: &Value) -> Result<SmtpSettings, InvalidConfig> {
    let mut defaults = json!({"host":"smtp.qq.com","port":465,"secure":true});
    if let Some(config) = raw.as_object() {
        defaults.as_object_mut().unwrap().extend(config.clone());
    }
    serde_json::from_value(defaults).map_err(|_| InvalidConfig)
}

fn read_llm(raw: &Value) -> Result<LlmSettings, InvalidConfig> {
    let mut out = LlmSettings::default();
    let Some(obj) = raw.as_object() else {
        return Ok(out);
    };
    if let Some(v) = obj.get("enabled") {
        out.enabled = v.as_bool().ok_or(InvalidConfig)?;
    }
    if let Some(v) = obj.get("triggerOnAlert") {
        out.trigger_on_alert = v.as_bool().ok_or(InvalidConfig)?;
    }
    if let Some(v) = obj.get("baseUrl").and_then(Value::as_str) {
        out.base_url = v.trim().trim_end_matches('/').to_owned();
    }
    if let Some(v) = obj.get("apiKey").and_then(Value::as_str) {
        out.api_key = v.trim().to_owned();
    }
    if let Some(v) = obj.get("model").and_then(Value::as_str) {
        out.model = v.trim().to_owned();
    }
    if let Some(v) = obj.get("timeoutSeconds") {
        out.timeout_seconds = optional_count(v, out.timeout_seconds).clamp(5, 180);
    }
    Ok(out)
}

fn read_daily_review(raw: &Value) -> Result<DailyReviewSettings, InvalidConfig> {
    let mut out = DailyReviewSettings::default();
    let Some(obj) = raw.as_object() else {
        return Ok(out);
    };
    // 静默忽略旧配置残留 cliPath / cliPathError / effort / allowWebSearch
    if let Some(v) = obj.get("enabled") {
        out.enabled = v.as_bool().ok_or(InvalidConfig)?;
    }
    if let Some(v) = obj.get("scheduleTime").and_then(Value::as_str)
        && !v.trim().is_empty()
    {
        out.schedule_time = v.trim().to_owned();
    }
    if let Some(v) = obj.get("model").and_then(Value::as_str) {
        out.model = v.trim().to_owned();
    }
    if let Some(v) = obj.get("timeoutSeconds") {
        out.timeout_seconds = optional_count(v, out.timeout_seconds).clamp(30, 300);
    }
    if let Some(v) = obj.get("includeExactAmounts") {
        out.include_exact_amounts = v.as_bool().ok_or(InvalidConfig)?;
    }
    if let Some(v) = obj.get("autoPush") {
        out.auto_push = v.as_bool().ok_or(InvalidConfig)?;
    }
    Ok(out)
}

fn read_hithink(raw: &Value) -> Result<HithinkSettings, InvalidConfig> {
    let mut out = HithinkSettings::default();
    let Some(obj) = raw.as_object() else {
        return Ok(out);
    };
    if let Some(v) = obj.get("enabled") {
        out.enabled = v.as_bool().ok_or(InvalidConfig)?;
    }
    if let Some(v) = obj.get("baseUrl").and_then(Value::as_str) {
        let trimmed = v.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            out.base_url = trimmed.to_owned();
        }
    }
    if let Some(v) = obj.get("apiKey").and_then(Value::as_str) {
        out.api_key = v.trim().to_owned();
    }
    if let Some(v) = obj.get("timeoutSeconds") {
        out.timeout_seconds = optional_count(v, out.timeout_seconds).clamp(5, 30);
    }
    Ok(out)
}
