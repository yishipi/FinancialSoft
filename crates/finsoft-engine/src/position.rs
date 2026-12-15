use crate::prefill;
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime};
use finsoft_core::{calendar::TradingCalendar, costs::TradingCosts};
use finsoft_storage::{
    LedgerRow, LedgerWriteError, LedgerWriter, PositionField, PositionStatus, PositionUpdate,
    WatchVersion,
};
use serde_json::{Map, Value};

const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// 可信应用层提供的当前决策配置和数据域。表单不能指定这些值。
pub struct PositionSettings<'a> {
    pub costs: TradingCosts,
    pub calendar: &'a TradingCalendar,
    pub decision_key: &'a str,
    pub source_domain: &'a str,
}

/// 账户入口保留 Node 的状态码和业务错误码，供 HTTP 或桌面命令统一序列化。
#[derive(Debug)]
pub struct PositionError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl From<LedgerWriteError> for PositionError {
    fn from(error: LedgerWriteError) -> Self {
        let (status, code) = match &error {
            LedgerWriteError::Invalid(_) => (400, "invalid_input"),
            LedgerWriteError::WatchMissing => (404, "not_found"),
            LedgerWriteError::WatchChanged | LedgerWriteError::HistoryChanged => {
                (409, "watch_revision_changed")
            }
            LedgerWriteError::PrefillExpired => (409, "position_prefill_expired"),
            _ => {
                return Self {
                    status: 500,
                    code: "internal_error",
                    message: "持仓写入失败".into(),
                };
            }
        };
        Self {
            status,
            code,
            message: error.to_string(),
        }
    }
}

pub(crate) struct PrefillReceipt {
    pub signal_id: String,
    pub observed_at: i64,
}

/// 执行 Node `/api/watchlist/position` 对应的业务入口。行情凭证在实际写事务内重验。
pub fn update_position(
    ledger: &mut LedgerWriter,
    body: &Value,
    settings: &PositionSettings<'_>,
    clock: impl FnOnce() -> i64,
) -> Result<LedgerRow, PositionError> {
    let input = body
        .as_object()
        .ok_or(LedgerWriteError::Invalid("参数格式无效"))?;
    let watch = WatchVersion {
        id: required_text(&body["id"], 200, "标的ID须填写且不超过 200 个字符")?.into(),
        revision: integer(&body["decisionRevision"], 0, SAFE_INTEGER)
            .ok_or(LedgerWriteError::Invalid("持仓与自选版本无效"))?,
    };
    let mut patch = parse_position(input)?;
    let has_prefill =
        input.contains_key("prefilledSignalId") || input.contains_key("prefilledQuoteObservedAt");
    let stop_loss_valid = input.get("stopLossSale").is_none_or(Value::is_boolean);
    if !has_prefill && !stop_loss_valid {
        return Err(LedgerWriteError::Invalid("止损卖出标记无效").into());
    }
    patch.stop_loss_sale = body["stopLossSale"] == true;
    Ok(
        ledger.update_checked_position(
            &watch,
            &patch,
            settings.costs,
            clock,
            |evidence, now| {
                if has_prefill {
                    let receipt = PrefillReceipt {
                        signal_id: required_text(
                            &body["prefilledSignalId"],
                            80,
                            "参考信号 ID 无效",
                        )?
                        .into(),
                        observed_at: integer(&body["prefilledQuoteObservedAt"], 1, SAFE_INTEGER)
                            .ok_or(LedgerWriteError::Invalid("参考报价时间无效"))?,
                    };
                    let price = match patch.position_status {
                        PositionStatus::Holding => &patch.cost_price,
                        PositionStatus::SoldWatch => &patch.last_sell_price,
                        PositionStatus::Flat => &PositionField::Omitted,
                    };
                    let PositionField::Set(price) = price else {
                        return Err(LedgerWriteError::PrefillExpired);
                    };
                    prefill::check(evidence, &receipt, *price, settings, now)?;
                }
                if !stop_loss_valid {
                    return Err(LedgerWriteError::Invalid("止损卖出标记无效"));
                }
                Ok(())
            },
        )?,
    )
}

fn parse_position(input: &Map<String, Value>) -> Result<PositionUpdate, LedgerWriteError> {
    let status = required_text(
        input.get("positionStatus").unwrap_or(&Value::Null),
        200,
        "持仓状态须填写",
    )?;
    let mut patch = PositionUpdate::new(match status {
        "flat" => PositionStatus::Flat,
        "holding" => PositionStatus::Holding,
        "sold_watch" => PositionStatus::SoldWatch,
        _ => return Err(LedgerWriteError::Invalid("持仓状态无效")),
    });
    patch.cost_price = price(input.get("costPrice"), "持仓成本价无效")?;
    patch.peak_price = price(input.get("peakPrice"), "持仓最高价无效")?;
    patch.last_sell_price = price(input.get("lastSellPrice"), "上次卖出价无效")?;
    patch.holding_shares = match input.get("holdingShares") {
        None => PositionField::Omitted,
        Some(Value::Null) => PositionField::Clear,
        Some(value) => PositionField::Set(
            integer(value, 0, 1_000_000_000).ok_or(LedgerWriteError::Invalid("持仓股数无效"))?
                as u32,
        ),
    };
    patch.last_sell_at = sale_time(input.get("lastSellAt"))?;
    patch.trimmed_once = input.get("trimmedOnce").map(truthy);
    patch.confirm_current_basis = input
        .get("confirmCurrentBasis")
        .is_some_and(|value| value == true);
    patch.valuation_break_key = input
        .get("valuationBreakKey")
        .map(|value| required_text(value, 80, "价格口径断点凭证无效").map(str::to_owned))
        .transpose()?;
    let rebase = input.get("valuationRebaseDate");
    if patch.confirm_current_basis {
        match patch.position_status {
            PositionStatus::Holding if !matches!(patch.cost_price, PositionField::Set(_)) => {
                return Err(LedgerWriteError::Invalid("请填写当前价格口径的持仓成本"));
            }
            PositionStatus::SoldWatch
                if !matches!(patch.last_sell_price, PositionField::Set(_)) =>
            {
                return Err(LedgerWriteError::Invalid(
                    "请填写当前价格口径的卖出观察基准",
                ));
            }
            PositionStatus::Flat => {
                return Err(LedgerWriteError::Invalid("请先选择持仓或卖后观察状态"));
            }
            _ => {}
        }
        if rebase.is_some_and(|value| value.as_str().and_then(bar_date).is_none()) {
            return Err(LedgerWriteError::Invalid("除权日期无效"));
        }
    }
    patch.valuation_rebase_date = rebase.and_then(Value::as_str).map(str::to_owned);
    Ok(patch)
}

pub(crate) fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

fn required_text<'a>(
    value: &'a Value,
    max: usize,
    message: &'static str,
) -> Result<&'a str, LedgerWriteError> {
    value
        .as_str()
        .map(trim)
        .filter(|text| {
            !text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= max
        })
        .ok_or(LedgerWriteError::Invalid(message))
}

pub(crate) fn integer(value: &Value, min: i64, max: i64) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number >= min as f64 && number <= max as f64).then_some(number as i64)
}

fn price(
    value: Option<&Value>,
    label: &'static str,
) -> Result<PositionField<f64>, LedgerWriteError> {
    let Some(value) = value else {
        return Ok(PositionField::Omitted);
    };
    if value.is_null() || value == "" {
        return Ok(PositionField::Clear);
    }
    let number = if let Some(text) = value.as_str() {
        number_text(trim(text))
    } else {
        value.as_f64()
    };
    number
        .filter(|value| (0.001..=100_000.0).contains(value))
        .map(PositionField::Set)
        .ok_or(LedgerWriteError::Invalid(label))
}

fn number_text(text: &str) -> Option<f64> {
    let radix = match text.as_bytes().get(..2) {
        Some(b"0x" | b"0X") => 16,
        Some(b"0b" | b"0B") => 2,
        Some(b"0o" | b"0O") => 8,
        _ => return text.parse().ok(),
    };
    let digits = &text[2..];
    if digits.is_empty() {
        return None;
    }
    digits.chars().try_fold(0.0, |number, digit| {
        Some(number * f64::from(radix) + f64::from(digit.to_digit(radix)?))
    })
}

pub(crate) fn bar_date(text: &str) -> Option<NaiveDate> {
    let date = NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
    (date.format("%Y-%m-%d").to_string() == text).then_some(date)
}

fn sale_time(value: Option<&Value>) -> Result<PositionField<String>, LedgerWriteError> {
    let Some(value) = value else {
        return Ok(PositionField::Omitted);
    };
    if value.is_null() || value.as_str().is_some_and(|value| trim(value).is_empty()) {
        return Ok(PositionField::Clear);
    }
    let time = required_text(value, 60, "上次卖出时间格式无效")?;
    if parse_ledger_time(time).is_none() {
        return Err(LedgerWriteError::Invalid("上次卖出时间格式无效"));
    }
    Ok(PositionField::Set(time.into()))
}

/// 日期本身按 ISO 的 UTC 规则读取，无时区的界面时间按上海时间解释。
pub(crate) fn parse_ledger_time(text: &str) -> Option<DateTime<FixedOffset>> {
    let day = text.get(..10).and_then(bar_date)?;
    if text.len() == 10 {
        return Some(day.and_hms_opt(0, 0, 0)?.and_utc().fixed_offset());
    }
    if let Ok(date) = DateTime::parse_from_rfc3339(text) {
        return Some(date);
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f%#z",
        "%Y-%m-%dT%H:%M%#z",
        "%Y-%m-%d %H:%M:%S%.f%#z",
        "%Y-%m-%d %H:%M%#z",
    ] {
        if let Ok(date) = DateTime::parse_from_str(text, format) {
            return Some(date);
        }
    }
    let wall_clock = [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M",
    ]
    .iter()
    .find_map(|format| NaiveDateTime::parse_from_str(text, format).ok())?;
    wall_clock
        .and_local_timezone(FixedOffset::east_opt(28_800)?)
        .single()
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        _ => true,
    }
}
