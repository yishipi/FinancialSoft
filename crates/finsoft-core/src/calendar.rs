use crate::exchange::rules;
use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, Timelike, Utc, Weekday};
use std::collections::HashSet;

/// 统一从 UTC 时间戳换算交易所时钟。
pub fn shanghai_time(unix_millis: i64) -> Option<DateTime<FixedOffset>> {
    let offset = FixedOffset::east_opt(8 * 3_600).expect("valid Shanghai offset");
    DateTime::<Utc>::from_timestamp_millis(unix_millis).map(|utc| utc.with_timezone(&offset))
}

/// 日历合并交易所公告及调用方配置的休市日期。
#[derive(Clone, Default)]
pub struct TradingCalendar {
    holidays: HashSet<NaiveDate>,
}

impl TradingCalendar {
    pub fn new(holidays: impl IntoIterator<Item = NaiveDate>) -> Self {
        Self {
            holidays: holidays.into_iter().collect(),
        }
    }

    pub fn is_open_day(&self, date: NaiveDate) -> bool {
        !matches!(date.weekday(), Weekday::Sat | Weekday::Sun)
            && !rules().holidays.contains(&date)
            && !self.holidays.contains(&date)
    }

    /// 返回显式配置的附加休市日，供重用交易日历规则。
    pub fn configured_holidays(&self) -> impl Iterator<Item = NaiveDate> + '_ {
        self.holidays.iter().copied()
    }

    /// 返回闭区间内应有交易的日期，支持使用核验记录另行识别停牌。
    pub fn expected_dates(&self, start: NaiveDate, end: NaiveDate) -> Vec<NaiveDate> {
        start
            .iter_days()
            .take_while(|&date| date <= end)
            .filter(|&date| self.is_open_day(date))
            .collect()
    }

    /// 北京时间 15:05 后才要求有当天的定稿日 K。
    pub fn latest_completed_date(&self, now_millis: i64) -> Option<NaiveDate> {
        let time = shanghai_time(now_millis)?;
        let today = time.date_naive();
        let mut date = if time.hour() * 60 + time.minute() >= 905 {
            today
        } else {
            today.pred_opt()?
        };
        while !self.is_open_day(date) {
            date = date.pred_opt()?;
        }
        Some(date)
    }
}
