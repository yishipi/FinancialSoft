use crate::collector::History;
use crate::sources::Vendor;
use crate::symbol::Instrument;
use chrono::NaiveDate;
use finsoft_core::{calendar::TradingCalendar, exchange::DailyBar};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// 已发布定稿窗口的身份、截止日和修订序号。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryVersion {
    pub instrument: String,
    pub first_date: NaiveDate,
    pub finalized_through: NaiveDate,
    pub price_revision: u64,
}

/// 历史价格或成交证据改动时，消费者应重算涉及的交易日。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRevision {
    pub raw_dates: Vec<NaiveDate>,
    pub adjusted_dates: Vec<NaiveDate>,
    pub removed_closed_dates: Vec<NaiveDate>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDisputes {
    pub raw_dates: BTreeSet<NaiveDate>,
    pub adjusted_dates: BTreeSet<NaiveDate>,
}

impl HistoryDisputes {
    pub(crate) fn is_empty(&self) -> bool {
        self.raw_dates.is_empty() && self.adjusted_dates.is_empty()
    }
}

/// 影子采集的历史锚点由调用方隔离保存，下一轮以此判断改价。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCheckpoint {
    pub version: HistoryVersion,
    pub raw: Vec<DailyBar>,
    pub adjusted: Vec<DailyBar>,
    pub final_proof: Vec<Vendor>,
    #[serde(default)]
    pub pending: HistoryDisputes,
}

impl HistoryCheckpoint {
    pub fn for_history(symbol: &Instrument, history: &History) -> Self {
        Self {
            version: history.version(symbol),
            raw: history.raw.clone(),
            adjusted: history.adjusted.clone(),
            final_proof: history.final_proof.clone(),
            pending: HistoryDisputes::default(),
        }
    }

    /// 确认磁盘锚点仍属于同一证券并具有完整的归档结构。
    pub(crate) fn validate(
        &self,
        symbol: &Instrument,
        limit: usize,
        required: NaiveDate,
    ) -> Result<(), &'static str> {
        let ordered = |bars: &[DailyBar]| bars.windows(2).all(|pair| pair[0].date < pair[1].date);
        if self.version.instrument != symbol.provider_code()
            || self.version.finalized_through > required
            || self.raw.len() != limit
            || self.adjusted.len() != limit
            || self.raw.len() < 2
            || !ordered(&self.raw)
            || !ordered(&self.adjusted)
            || self
                .raw
                .iter()
                .zip(&self.adjusted)
                .any(|(a, b)| a.date != b.date)
            || self.raw.first().map(|bar| bar.date) != Some(self.version.first_date)
            || self.raw.last().map(|bar| bar.date) != Some(self.version.finalized_through)
            || self.final_proof.iter().collect::<BTreeSet<_>>().len() < 2
            || self.raw.iter().chain(&self.adjusted).any(|bar| {
                ![bar.open, bar.high, bar.low, bar.close]
                    .into_iter()
                    .all(|price| price.is_finite() && price > 0.0)
                    || bar.high < bar.open.max(bar.close)
                    || bar.low > bar.open.min(bar.close)
            })
        {
            return Err("历史检查点的证券、日期、价格或来源证明无效");
        }
        Ok(())
    }
}

/// 允许窗口按容量向前滚动。尚应覆盖的交易日缺失时不能复用旧版本。
pub(crate) fn preserves_dates(
    old: &[DailyBar],
    next: &[DailyBar],
    calendar: &TradingCalendar,
) -> bool {
    let Some(last) = old.last() else {
        return true;
    };
    let added = next.iter().filter(|bar| bar.date > last.date).count();
    let retained: Vec<_> = old
        .iter()
        .filter(|bar| calendar.is_open_day(bar.date))
        .collect();
    let aged_out = (retained.len() + added).saturating_sub(next.len());
    retained
        .iter()
        .skip(aged_out)
        .all(|bar| next.binary_search_by_key(&bar.date, |bar| bar.date).is_ok())
}

/// 只登记旧窗口中被更正或补回的日期。单纯增加新柱由版本中的截止日表示。
pub(crate) fn changed_dates(
    old: &[DailyBar],
    next: &[DailyBar],
    include: impl Fn(&DailyBar, &DailyBar) -> bool,
) -> Vec<NaiveDate> {
    let Some(first) = old.first() else {
        return Vec::new();
    };
    let Some(last) = old.last() else {
        return Vec::new();
    };
    next.iter()
        .filter(|bar| {
            bar.date >= first.date
                && bar.date <= last.date
                && (old
                    .binary_search_by_key(&bar.date, |bar| bar.date)
                    .map_or(true, |i| include(&old[i], bar)))
        })
        .map(|bar| bar.date)
        .collect()
}

pub(crate) fn price_changed(a: &DailyBar, b: &DailyBar) -> bool {
    [a.open, a.high, a.low, a.close] != [b.open, b.high, b.low, b.close]
        || a.reference_prev_close != b.reference_prev_close
        || a.limit_down != b.limit_down
        || a.limit_up != b.limit_up
        || a.ex_right_previous_date != b.ex_right_previous_date
        || a.ex_right_distribution != b.ex_right_distribution
}
