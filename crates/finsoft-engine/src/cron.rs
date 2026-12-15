use chrono::{Datelike, Timelike};
use finsoft_core::calendar::shanghai_time;

const MONTHS: &[&str] = &[
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const WEEK: &[&str] = &["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/// 延续 Node 的五字段 Cron 和北京时间规则，寻找严格晚于给定时刻的第一班。
pub fn next_cron_time(expression: &str, from: i64) -> Result<i64, &'static str> {
    let fields: Vec<_> = expression.split_whitespace().collect();
    let &[minute, hour, day, month, weekday] = fields.as_slice() else {
        return Err("Cron 表达式须包含 5 个字段");
    };
    let minutes = parse_field(minute, 0, 59, &[], false)?;
    let hours = parse_field(hour, 0, 23, &[], false)?;
    let dates = parse_field(day, 1, 31, &[], false)?;
    let months = parse_field(month, 1, 12, MONTHS, false)?;
    let weekdays = parse_field(weekday, 0, 7, WEEK, true)?;
    let first = from
        .div_euclid(60_000)
        .saturating_add(1)
        .saturating_mul(60_000);
    let first = shanghai_time(first).ok_or("计划时钟无效")?;
    let local = first.date_naive();
    let time_zone = first.offset();
    for date in local
        .iter_days()
        .take_while(|date| date.year() <= local.year() + 5)
    {
        if !months.has(date.month()) {
            continue;
        }
        let dom = dates.has(date.day());
        let dow = weekdays.has(date.weekday().num_days_from_sunday());
        if !(if dates.wildcard || weekdays.wildcard {
            dom && dow
        } else {
            dom || dow
        }) {
            continue;
        }
        let start_hour = if date == local { first.hour() } else { 0 };
        for hour in (start_hour..24).filter(|&hour| hours.has(hour)) {
            let start_minute = if date == local && hour == start_hour {
                first.minute()
            } else {
                0
            };
            if let Some(minute) = (start_minute..60).find(|&minute| minutes.has(minute)) {
                return date
                    .and_hms_opt(hour, minute, 0)
                    .and_then(|instant| instant.and_local_timezone(*time_zone).single())
                    .map(|instant| instant.timestamp_millis())
                    .ok_or("计划时钟无效");
            }
        }
    }
    Err("Cron 表达式在未来 5 年内没有可触发的时间")
}

struct Field {
    wildcard: bool,
    bits: u64,
}

impl Field {
    fn has(&self, value: u32) -> bool {
        self.bits & (1_u64 << value) != 0
    }
}

fn parse_field(
    text: &str,
    min: u32,
    max: u32,
    names: &[&str],
    week: bool,
) -> Result<Field, &'static str> {
    let invalid = "Cron 表达式字段无效";
    let numerical = |text: &str| {
        text.bytes()
            .all(|ch| ch.is_ascii_digit())
            .then(|| text.parse::<u32>().ok())
            .flatten()
    };
    let token = |text: &str| {
        numerical(text)
            .or_else(|| {
                names
                    .iter()
                    .position(|name| name.eq_ignore_ascii_case(text))
                    .map(|i| i as u32 + min)
            })
            .filter(|&number| (min..=max).contains(&number))
            .ok_or(invalid)
    };
    let mut bits = 0_u64;
    for segment in text.split(',') {
        let (range, step) = match segment.split_once('/') {
            Some((range, step)) => (
                range,
                numerical(step)
                    .filter(|&value| (1..=max - min + 1).contains(&value))
                    .ok_or(invalid)?,
            ),
            None => (segment, 1),
        };
        let (start, end) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            (token(a)?, token(b)?)
        } else {
            let start = token(range)?;
            (start, if segment.contains('/') { max } else { start })
        };
        if start > end {
            return Err(invalid);
        }
        for value in (start..=end).step_by(step as usize) {
            bits |= 1_u64 << if week && value == 7 { 0 } else { value };
        }
    }
    Ok(Field {
        wildcard: text.starts_with('*'),
        bits,
    })
}
