use crate::{
    calendar::shanghai_time,
    decimal_round,
    exchange::{DailyBar, Kind},
    indicators::{bollinger, rsi6, sma},
};
use chrono::{Datelike, NaiveDate, Timelike, Weekday};
use std::collections::BTreeSet;

/// 日线策略用连续证据窗口，已确认公司行为只在量价策略中做时点调整。
pub fn verified_strategy_series(
    raw: &[DailyBar],
    adjusted: &[DailyBar],
    calendar: &crate::calendar::TradingCalendar,
    kind: Kind,
    include_actions: bool,
) -> Vec<DailyBar> {
    let replay = live_replay(raw, adjusted, calendar, kind);
    let Some(&start) = replay.starts.last() else {
        return Vec::new();
    };
    if include_actions {
        let window = &raw[start..];
        let eligible = window.len().saturating_sub(120);
        crate::replay::adjusted_window(&window[eligible..], &replay.actions)
    } else {
        let rebased = replay.actions.last_key_value().map_or(start, |(date, _)| {
            raw.partition_point(|bar| bar.date < *date).max(start)
        });
        raw[rebased.max(raw.len().saturating_sub(120))..].to_vec()
    }
}

/// 评分卡以当时原价为本金，明确识别跨公司行为或价格断点的窗口。
pub fn original_price_breaks(
    raw: &[DailyBar],
    adjusted: &[DailyBar],
    calendar: &crate::calendar::TradingCalendar,
    kind: Kind,
) -> BTreeSet<NaiveDate> {
    let replay = live_replay(raw, adjusted, calendar, kind);
    replay
        .unexplained
        .into_iter()
        .chain(replay.actions.into_keys())
        .collect()
}

fn live_replay(
    raw: &[DailyBar],
    adjusted: &[DailyBar],
    calendar: &crate::calendar::TradingCalendar,
    kind: Kind,
) -> crate::replay::Replay {
    let holidays = calendar.configured_holidays().collect::<Vec<_>>();
    crate::replay::prepare(
        raw,
        adjusted,
        raw.iter().map(|bar| bar.date),
        &holidays,
        &BTreeSet::new(),
        &BTreeSet::new(),
        kind,
    )
}

/// 已核验的实盘技术面和报价输入。缺字段保持未知。
pub struct FactorInput<'a> {
    pub bars: &'a [DailyBar],
    pub kind: Kind,
    pub price: Option<f64>,
    pub change_pct: Option<f64>,
    pub main_inflow: Option<f64>,
    pub main_ratio: Option<f64>,
    pub reported_volume_ratio: Option<f64>,
    pub dynamic_pe: Option<f64>,
    pub announcement_titles: &'a [&'a str],
    pub captured_at: i64,
    pub quote_date: NaiveDate,
    pub short_term: u8,
}

/// 综合评分使用的指标分。市场分和用户成交价位规则由扫描时的真实状态叠加。
#[derive(Debug, Clone, Copy)]
pub struct FactorScores {
    pub trend: u8,
    pub momentum: u8,
    pub capital: u8,
    pub risk_value: u8,
    pub short_term: u8,
    pub full_data: bool,
    pub volume_ratio: Option<f64>,
}

/// 用已核验日 K 和报价重算基础分，沿用 Node 实盘的权重、窗口与中性值。
pub fn target_factors(input: FactorInput<'_>) -> FactorScores {
    let closes: Vec<_> = input.bars.iter().map(|bar| bar.close).collect();
    let price = input.price.unwrap_or_default();
    let pct = input.change_pct.unwrap_or_default();
    let (capital, volume_ratio) = capital(&input, pct);
    FactorScores {
        trend: trend(&closes, price).clamp(0, 100) as u8,
        momentum: momentum(&closes, input.bars, pct).clamp(0, 100) as u8,
        capital: capital.clamp(0, 100) as u8,
        risk_value: valuation(&input).clamp(0, 100) as u8,
        short_term: input.short_term,
        full_data: !closes.is_empty() && input.main_inflow.is_some(),
        volume_ratio,
    }
}

fn trend(closes: &[f64], price: f64) -> i32 {
    let mut value = 50;
    if let Some(((ma5, ma10), ma20)) = sma(closes, 5).zip(sma(closes, 10)).zip(sma(closes, 20)) {
        if price > ma5 && ma5 > ma10 && ma10 > ma20 {
            value += 20;
        } else if price < ma5 && ma5 < ma10 && ma10 < ma20 {
            value -= 20;
        } else if price > ma20 && price >= ma5 {
            value += 10;
        } else if price < ma20 {
            value -= 10;
        }
    }
    if let Some(ma60) = sma(closes, 60) {
        value += if price > ma60 { 5 } else { -5 };
    }
    if let Some((prior, current)) = macd_histograms(closes) {
        let rounded = decimal_round(current, 4);
        if prior <= 0.0 && current > 0.0 {
            value += 16;
        } else if prior >= 0.0 && current < 0.0 {
            value -= 18;
        } else if rounded > 0.0 && current > prior {
            value += 7;
        } else if rounded < 0.0 && current <= prior {
            value -= 7;
        }
    }
    if let Some(boll) = bollinger(closes) {
        if boll.percent_b <= 0.12 {
            value += 8;
        } else if boll.percent_b >= 0.96 {
            value -= 10;
        }
    }
    value
}

pub(crate) fn macd_histograms(closes: &[f64]) -> Option<(f64, f64)> {
    if closes.len() < 35 {
        return None;
    }
    let mut short = closes[0];
    let mut long = short;
    let mut signal = 0.0;
    let mut previous = 0.0;
    let mut histogram = 0.0;
    let ema = |value, prior, period| {
        let weight = 2.0 / (period + 1.0);
        value * weight + prior * (1.0 - weight)
    };
    for &price in &closes[1..] {
        short = ema(price, short, 12.0);
        long = ema(price, long, 26.0);
        let difference = short - long;
        signal = ema(difference, signal, 9.0);
        previous = histogram;
        histogram = (difference - signal) * 2.0;
    }
    Some((previous, histogram))
}

fn momentum(closes: &[f64], bars: &[DailyBar], pct: f64) -> i32 {
    let mut value = 50;
    if let Some(rsi) = rsi6(closes) {
        value += if rsi <= 22.0 {
            22
        } else if rsi <= 35.0 {
            10
        } else if rsi >= 82.0 {
            -24
        } else if rsi >= 72.0 {
            -10
        } else {
            0
        };
    }
    if let Some((j, previous, current)) = kdj(bars) {
        value += if previous <= 0.0 && current > 0.0 && j < 45.0 {
            18
        } else if previous >= 0.0 && current < 0.0 && j > 70.0 {
            -20
        } else if j < 10.0 {
            10
        } else if j > 100.0 {
            -12
        } else {
            0
        };
    }
    value
        + if pct >= 8.5 {
            -8
        } else if pct <= -7.5 {
            -12
        } else {
            0
        }
}

fn kdj(bars: &[DailyBar]) -> Option<(f64, f64, f64)> {
    if bars.len() < 9 {
        return None;
    }
    let mut k = 50.0;
    let mut d = 50.0;
    let mut previous = 0.0;
    for window in bars.windows(9) {
        let (low, high) = window
            .iter()
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(low, high), bar| {
                (low.min(bar.low), high.max(bar.high))
            });
        let rsv = if high == low {
            50.0
        } else {
            (window[8].close - low) / (high - low) * 100.0
        };
        previous = k - d;
        k = (2.0 / 3.0) * k + (1.0 / 3.0) * rsv;
        d = (2.0 / 3.0) * d + (1.0 / 3.0) * k;
    }
    Some((decimal_round(3.0 * k - 2.0 * d, 2), previous, k - d))
}

fn capital(input: &FactorInput<'_>, pct: f64) -> (i32, Option<f64>) {
    let mut value = 50;
    if let Some((amount, ratio)) = input.main_inflow.zip(input.main_ratio) {
        value += if ratio >= 8.0 {
            24
        } else if ratio >= 3.0 {
            12
        } else if ratio <= -8.0 {
            -24
        } else if ratio <= -3.0 {
            -12
        } else if amount > 0.0 {
            3
        } else {
            0
        };
    }
    let volume_ratio = input.reported_volume_ratio.or_else(|| {
        volume_ratio5(input.bars)
            .map(|ratio| decimal_round(ratio / progress(input.captured_at, input.quote_date), 2))
    });
    if let Some(volume) = volume_ratio {
        value += if volume >= 1.5 && pct > 0.8 && pct < 7.0 {
            14
        } else if volume >= 1.5 && pct < -1.5 {
            -16
        } else if volume < 0.65 && pct < -0.5 {
            5
        } else {
            0
        };
    }
    (value, volume_ratio)
}

pub(crate) fn volume_ratio5(bars: &[DailyBar]) -> Option<f64> {
    let (last, prior) = bars.split_last()?;
    let last = last.volume?;
    let base = prior
        .get(prior.len().checked_sub(5)?..)?
        .iter()
        .map(|bar| bar.volume)
        .sum::<Option<f64>>()?
        / 5.0;
    (base > 0.0).then(|| decimal_round(last / base, 2))
}

pub(crate) fn progress(captured_at: i64, quote_date: NaiveDate) -> f64 {
    let Some(now) = shanghai_time(captured_at) else {
        return 1.0;
    };
    let minute = now.hour() * 60 + now.minute();
    if now.date_naive() != quote_date
        || matches!(now.weekday(), Weekday::Sat | Weekday::Sun)
        || !(565..900).contains(&minute)
    {
        return 1.0;
    }
    let elapsed = minute.saturating_sub(570).min(120) + minute.saturating_sub(780).min(120);
    (f64::from(elapsed) / 240.0).max(0.12)
}

fn valuation(input: &FactorInput<'_>) -> i32 {
    const NEGATIVE: &[&str] = &[
        "减持",
        "立案",
        "处罚",
        "退市",
        "风险警示",
        "ST",
        "问询函",
        "监管函",
        "业绩预亏",
        "业绩预减",
        "亏损",
        "质押违约",
        "诉讼",
    ];
    const POSITIVE: &[&str] = &[
        "回购",
        "增持",
        "业绩预增",
        "预盈",
        "扭亏",
        "中标",
        "重大合同",
        "分红",
    ];
    if input.kind != Kind::Stock {
        return 55;
    }
    let mut score = 55;
    if let Some(pe) = input.dynamic_pe {
        score += if pe > 0.0 && pe <= 25.0 {
            10
        } else if pe < 0.0 {
            -10
        } else if pe > 100.0 {
            -8
        } else {
            0
        };
    }
    for title in input.announcement_titles.iter().take(5) {
        if NEGATIVE.iter().any(|keyword| title.contains(keyword)) {
            return score - 16;
        }
        if POSITIVE.iter().any(|keyword| title.contains(keyword)) {
            return score + 10;
        }
    }
    score
}
