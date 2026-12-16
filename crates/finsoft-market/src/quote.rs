use crate::sources::{Failure, Vendor};
use crate::symbol::Instrument;
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, Timelike};
use finsoft_core::calendar::{TradingCalendar, shanghai_time};
use finsoft_core::exchange::{Kind, exchange_limits};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteStatus {
    Current,
    AwaitingTrade,
    Stale,
    InvalidTime,
    Restricted,
    UnverifiedName,
}

/// 已解析的盘口证据保留上游原始观测时间，日期由该时间推导。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub instrument: Instrument,
    pub vendor: Vendor,
    pub name: Option<String>,
    pub observed_at: Option<i64>,
    pub quote_date: Option<NaiveDate>,
    pub price: f64,
    pub prev_close: f64,
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub limit_down: Option<f64>,
    pub limit_up: Option<f64>,
    pub volume: Option<f64>,
    pub volume_ratio: Option<f64>,
    pub amount: Option<f64>,
}

pub(crate) fn minute(time: DateTime<FixedOffset>) -> u32 {
    time.hour() * 60 + time.minute()
}

pub(crate) fn elapsed(minutes: u32) -> u32 {
    minutes.saturating_sub(570).min(120) + minutes.saturating_sub(780).min(120)
}

/// 检查独立行情时间是否覆盖当前交易阶段，午间暂停累计交易分钟。
pub(crate) fn current_time(observed_at: i64, now_ms: i64, calendar: &TradingCalendar) -> bool {
    let Some(now) = shanghai_time(now_ms) else {
        return false;
    };
    let Some(observed) =
        shanghai_time(observed_at).filter(|_| observed_at <= now_ms.saturating_add(60_000))
    else {
        return false;
    };
    let date = now.date_naive();
    let (current, when) = (minute(now), minute(observed));
    if current < 555 || !calendar.is_open_day(date) {
        return calendar.latest_completed_date(now_ms) == Some(observed.date_naive())
            && when >= 900;
    }
    if observed.date_naive() != date {
        return false;
    }
    match current {
        ..565 => when >= 555 && current.saturating_sub(when) <= 5,
        565..570 => when >= 565,
        570..900 => when >= 565 && elapsed(current).saturating_sub(elapsed(when)) <= 5,
        _ => when >= 900,
    }
}

/// 复验来自已存快照的价格、归属日期及观测时间。
pub fn quote_observation_current(
    price: f64,
    date: NaiveDate,
    observed_at: i64,
    now_ms: i64,
    calendar: &TradingCalendar,
) -> bool {
    price.is_finite()
        && price > 0.0
        && shanghai_time(observed_at).is_some_and(|time| time.date_naive() == date)
        && current_time(observed_at, now_ms, calendar)
}

impl Quote {
    /// 盘口和名称资格在采集完成时按上海交易时间重新核验。
    pub fn status(&self, now_ms: i64, calendar: &TradingCalendar) -> QuoteStatus {
        let Some(observed) = self
            .observed_at
            .filter(|&at| at <= now_ms.saturating_add(60_000))
            .and_then(shanghai_time)
        else {
            return QuoteStatus::InvalidTime;
        };
        let when = minute(observed);
        if !current_time(observed.timestamp_millis(), now_ms, calendar) {
            return QuoteStatus::Stale;
        }
        if !self.instrument.trade_supported()
            || self
                .name
                .as_ref()
                .is_some_and(|name| self.instrument.restricted(name))
        {
            return QuoteStatus::Restricted;
        }
        if self.instrument.kind() != Kind::Index && self.name.is_none() {
            return QuoteStatus::UnverifiedName;
        }
        if self.volume == Some(0.0) || (555..565).contains(&when) || (897..900).contains(&when) {
            return QuoteStatus::AwaitingTrade;
        }
        QuoteStatus::Current
    }

    /// 验证一组定稿价格没有超出盘口已报告或交易所限价。
    pub(crate) fn permits_prices(&self, values: &[f64]) -> bool {
        let (computed_lower, computed_upper) =
            self.quote_date.map_or((0.0, f64::INFINITY), |day| {
                if self
                    .name
                    .as_ref()
                    .is_some_and(|name| self.instrument.restricted(name))
                {
                    (0.0, f64::INFINITY)
                } else {
                    exchange_limits(self.prev_close, &self.instrument.exchange_symbol(), day)
                }
            });
        let (lower, upper) = (
            self.limit_down.unwrap_or(computed_lower),
            self.limit_up.unwrap_or(computed_upper),
        );
        lower <= upper
            && lower >= computed_lower - 1e-8
            && upper <= computed_upper + 1e-8
            && values
                .iter()
                .all(|&value| value >= lower - 1e-8 && value <= upper + 1e-8)
    }

    pub(crate) fn checked(self) -> Result<Self, Failure> {
        let open = self.open.unwrap_or(self.price);
        if self.high.is_some_and(|value| value < self.price.max(open))
            || self.low.is_some_and(|value| value > self.price.min(open))
        {
            return Err(Failure::InvalidData);
        }
        let values: Vec<_> = [
            Some(self.price),
            Some(self.prev_close),
            self.open,
            self.high,
            self.low,
        ]
        .into_iter()
        .flatten()
        .collect();
        if !self.permits_prices(&values) {
            return Err(Failure::InvalidData);
        }
        Ok(self)
    }
}

pub(crate) fn numeric(text: &str) -> Result<Option<f64>, Failure> {
    let text = text.trim();
    if matches!(text, "" | "-" | "--") {
        return Ok(None);
    }
    text.parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .map(Some)
        .ok_or(Failure::InvalidData)
}

pub(crate) fn number(value: &Value) -> Result<Option<f64>, Failure> {
    match value {
        Value::Null => Ok(None),
        Value::Number(number) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .map(Some)
            .ok_or(Failure::InvalidData),
        Value::String(value) => numeric(value),
        _ => Err(Failure::InvalidData),
    }
}

pub(crate) fn positive(value: Option<f64>) -> Result<Option<f64>, Failure> {
    // 保证价格转成最细报价单位后仍可用精确的整数刻度表示。
    if value.is_some_and(|price| price > (1_u64 << 53) as f64 / 1000.0) {
        return Err(Failure::InvalidData);
    }
    nonnegative(value).map(|v| v.filter(|&n| n > 0.0))
}

pub(crate) fn nonnegative(value: Option<f64>) -> Result<Option<f64>, Failure> {
    if value.is_some_and(|v| v < 0.0) {
        Err(Failure::InvalidData)
    } else {
        Ok(value)
    }
}

pub(crate) fn name(value: &str, symbol: &Instrument) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value != symbol.code() && !value.contains('\u{fffd}'))
        .then(|| value.to_owned())
}

pub(crate) fn local_time(value: &str, format: &str) -> Option<i64> {
    NaiveDateTime::parse_from_str(value, format)
        .ok()?
        .and_local_timezone(FixedOffset::east_opt(8 * 3600)?)
        .single()
        .map(|time| time.timestamp_millis())
}

/// 腾讯报文必须同时匹配带市场行名及列内证券代码，重复记录一律拒收。
pub(crate) fn tencent_quote(contents: &str, symbol: &Instrument) -> Result<Quote, Failure> {
    let prefix = format!("v_{}=\"", symbol.provider_code());
    let mut lines = contents
        .lines()
        .filter_map(|line| line.trim().strip_prefix(&prefix));
    let Some(line) = lines.next() else {
        return Err(if contents.contains("v_pv_none_match=\"1\"") {
            Failure::Missing
        } else {
            Failure::IdentityMismatch
        });
    };
    if lines.next().is_some() {
        return Err(Failure::InvalidData);
    }
    let payload = line.strip_suffix("\";").ok_or(Failure::InvalidData)?;
    if payload.is_empty() {
        return Err(Failure::Missing);
    }
    let fields: Vec<_> = payload.split('~').collect();
    if fields.len() < 35 {
        return Err(Failure::InvalidData);
    }
    if fields[2] != symbol.code() {
        return Err(Failure::IdentityMismatch);
    }
    let read = |index| numeric(fields.get(index).copied().unwrap_or_default());
    let price = positive(read(3)?)?.ok_or(Failure::Missing)?;
    let previous = positive(read(4)?)?.ok_or(Failure::InvalidData)?;
    let observed_at = (fields[30].len() == 14 && fields[30].bytes().all(|b| b.is_ascii_digit()))
        .then(|| local_time(fields[30], "%Y%m%d%H%M%S"))
        .flatten();
    let limit = |i| {
        let value = read(i)?;
        if symbol.kind() == Kind::Index && value == Some(-1.0) {
            Ok(None)
        } else {
            positive(value)
        }
    };
    Quote {
        instrument: symbol.clone(),
        vendor: Vendor::Tencent,
        name: name(fields[1], symbol),
        observed_at,
        quote_date: observed_at
            .and_then(shanghai_time)
            .map(|time| time.date_naive()),
        price,
        prev_close: previous,
        open: positive(read(5)?)?,
        high: positive(read(33)?)?,
        low: positive(read(34)?)?,
        limit_up: limit(47)?,
        limit_down: limit(48)?,
        volume: nonnegative(read(6)?)?,
        volume_ratio: nonnegative(read(49)?)?,
        amount: nonnegative(read(37)?)?
            .map(|v| v * 10_000.0)
            .filter(|v| v.is_finite()),
    }
    .checked()
}

pub(crate) fn eastmoney_quote(payload: Value, symbol: &Instrument) -> Result<Quote, Failure> {
    let data = payload.get("data").ok_or(Failure::InvalidData)?;
    if data.is_null() {
        return Err(Failure::Missing);
    }
    if data["f107"].as_u64() != Some(u64::from(symbol.market().eastmoney_id()))
        || data["f57"].as_str() != Some(symbol.code())
    {
        return Err(Failure::IdentityMismatch);
    }
    let decimals = data["f59"].as_i64().unwrap_or(2);
    if !(0..=6).contains(&decimals) {
        return Err(Failure::InvalidData);
    }
    let scale = 10_f64.powi(decimals as i32);
    let price =
        |key: &str| -> Result<_, Failure> { Ok(positive(number(&data[key])?)?.map(|v| v / scale)) };
    let parse_time = |key: &str| {
        number(&data[key])
            .ok()
            .flatten()
            .filter(|&v| v > 0.0)
            .and_then(|v| {
                let stamp = (v * 1000.0) as i64;
                shanghai_time(stamp).map(|_| stamp)
            })
    };
    let observed_at = parse_time("f86").or_else(|| parse_time("f124"));
    Quote {
        instrument: symbol.clone(),
        vendor: Vendor::Eastmoney,
        name: data["f58"].as_str().and_then(|v| name(v, symbol)),
        observed_at,
        quote_date: observed_at
            .and_then(shanghai_time)
            .map(|time| time.date_naive()),
        price: price("f43")?.ok_or(Failure::Missing)?,
        prev_close: price("f60")?.ok_or(Failure::InvalidData)?,
        open: price("f46")?,
        high: price("f44")?,
        low: price("f45")?,
        limit_up: price("f51")?,
        limit_down: price("f52")?,
        volume: nonnegative(number(&data["f47"])?)?,
        volume_ratio: nonnegative(number(&data["f50"])?)?.map(|v| v / 100.0),
        amount: nonnegative(number(&data["f48"])?)?,
    }
    .checked()
}

pub(crate) fn sina_quote(contents: &str, symbol: &Instrument) -> Result<Quote, Failure> {
    let prefix = format!("var hq_str_{}=\"", symbol.provider_code());
    let line = contents
        .trim()
        .strip_prefix(&prefix)
        .and_then(|line| line.strip_suffix("\";"))
        .ok_or(Failure::IdentityMismatch)?;
    if line.is_empty() {
        return Err(Failure::Missing);
    }
    let fields: Vec<_> = line.split(',').collect();
    if fields.len() < 32 {
        return Err(Failure::InvalidData);
    }
    let read = |index: usize| numeric(fields[index]);
    let observed_at = local_time(
        &format!("{} {}", fields[30], fields[31]),
        "%Y-%m-%d %H:%M:%S",
    );
    Quote {
        instrument: symbol.clone(),
        vendor: Vendor::Sina,
        name: name(fields[0], symbol),
        observed_at,
        quote_date: observed_at
            .and_then(shanghai_time)
            .map(|time| time.date_naive()),
        price: positive(read(3)?)?.ok_or(Failure::Missing)?,
        prev_close: positive(read(2)?)?.ok_or(Failure::InvalidData)?,
        open: positive(read(1)?)?,
        high: positive(read(4)?)?,
        low: positive(read(5)?)?,
        limit_up: None,
        limit_down: None,
        volume: nonnegative(read(8)?)?.map(|value| value / 100.0),
        volume_ratio: None,
        amount: nonnegative(read(9)?)?,
    }
    .checked()
}

/// 解析同花顺官方快照响应（`data` 对象）：强制核对 `thscode`、保留空 `timestamp`（不伪造 0）与股/手单位换算。
/// 官方快照接口不返回中文简称 `name`，因此 `name` 恒为 `None`。
pub(crate) fn hithink_quote(data: &Value, symbol: &Instrument) -> Result<Quote, Failure> {
    let items = data
        .get("item")
        .and_then(Value::as_array)
        .ok_or(Failure::InvalidData)?;
    if items.is_empty() {
        return Err(Failure::Missing);
    }
    let expected = symbol.thscode();
    let mut matched = items.iter().filter(|entry| {
        entry
            .get("thscode")
            .and_then(Value::as_str)
            .is_some_and(|code| code.trim().eq_ignore_ascii_case(&expected))
    });
    let item = matched.next().ok_or(Failure::IdentityMismatch)?;
    if matched.next().is_some() {
        return Err(Failure::InvalidData);
    }
    let observed_at = match data.get("timestamp") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let stamp = v.as_i64().ok_or(Failure::InvalidData)?;
            shanghai_time(stamp).map(|_| stamp)
        }
    };
    let volume_divisor = if symbol.kind() == Kind::Index {
        1.0
    } else {
        100.0
    };
    Quote {
        instrument: symbol.clone(),
        vendor: Vendor::Hithink,
        name: None,
        observed_at,
        quote_date: observed_at
            .and_then(shanghai_time)
            .map(|time| time.date_naive()),
        price: positive(number(&item["last_price"])?)?.ok_or(Failure::Missing)?,
        prev_close: positive(number(&item["prev_price"])?)?.ok_or(Failure::InvalidData)?,
        open: positive(number(&item["open_price"])?)?,
        high: positive(number(&item["high_price"])?)?,
        low: positive(number(&item["low_price"])?)?,
        limit_up: None,
        limit_down: None,
        volume: nonnegative(number(&item["volume"])?)?.map(|value| value / volume_divisor),
        volume_ratio: None,
        amount: nonnegative(number(&item["turnover"])?)?,
    }
    .checked()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_auction_quote_keeps_price_without_fabricating_ohlc() {
        let symbol = "SZ000001".parse().unwrap();
        let mut fields = [""; 50];
        for (index, value) in [
            (1, "平安银行"),
            (2, "000001"),
            (3, "10.01"),
            (4, "10"),
            (5, "0"),
            (6, "0"),
            (30, "20261215091600"),
            (33, "0"),
            (34, "0"),
            (47, "11"),
            (48, "9"),
        ] {
            fields[index] = value;
        }
        let body = format!("v_sz000001=\"{}\";", fields.join("~"));
        let quote = tencent_quote(&body, &symbol).unwrap();
        let clock = DateTime::parse_from_rfc3339("2026-12-15T09:17:00+08:00")
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            quote.status(clock, &TradingCalendar::default()),
            QuoteStatus::AwaitingTrade
        );
        assert_eq!(quote.price, 10.01);
        assert_eq!((quote.open, quote.high, quote.low), (None, None, None));
        fields[48] = "-1";
        assert_eq!(
            tencent_quote(&format!("v_sz000001=\"{}\";", fields.join("~")), &symbol).unwrap_err(),
            Failure::InvalidData
        );
        assert_eq!(
            tencent_quote(&format!("{body}\n{body}"), &symbol).unwrap_err(),
            Failure::InvalidData
        );
    }

    #[test]
    fn invalid_future_and_stale_observations_cannot_be_reused() {
        let clock = DateTime::parse_from_rfc3339("2026-12-15T10:10:00+08:00")
            .unwrap()
            .timestamp_millis();
        let symbol = "SH000001".parse().unwrap();
        let calendar = TradingCalendar::default();
        let input = |stamp| {
            sina_quote(&format!("var hq_str_sh000001=\"上证指数,3200,3200,3200,3210,3190,0,0,1000,30000,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2026-12-15,{stamp}\";"),&symbol).unwrap()
        };
        assert_eq!(
            input("10:11:01").status(clock, &calendar),
            QuoteStatus::InvalidTime
        );
        assert_eq!(
            input("10:04:00").status(clock, &calendar),
            QuoteStatus::Stale
        );
        assert_eq!(
            input("10:07:00").status(clock, &calendar),
            QuoteStatus::Current
        );
    }
}
