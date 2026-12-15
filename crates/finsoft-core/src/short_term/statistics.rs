use super::{round, signed};
use crate::{
    calendar::TradingCalendar,
    exchange::DailyBar,
    indicators::{mean, regression},
};
use serde_json::{Value, json};

fn deviation(values: &[f64], average: f64) -> f64 {
    if values.len() < 2 {
        return 0.0;
    }
    (values.iter().map(|v| (v - average).powi(2)).sum::<f64>() / values.len() as f64).sqrt()
}

/// 历史候选的完整收益区间必须在当前形态开始前结束。
pub(super) fn analogues(bars: &[DailyBar]) -> Value {
    const WINDOW: usize = 12;
    if bars.len() < WINDOW * 2 + 15 {
        return Value::Null;
    }
    let closes: Vec<_> = bars.iter().map(|bar| bar.close).collect();
    let query_start = closes.len() - WINDOW;
    let Some(query) = normalize(&closes[query_start..]) else {
        return Value::Null;
    };
    let max_start = query_start - WINDOW - 5;
    let mut candidates = Vec::new();
    for first in 0..=max_start {
        let Some(candidate) = normalize(&closes[first..first + WINDOW]) else {
            continue;
        };
        let distance = dtw(&query, &candidate);
        if distance <= 1.25 {
            candidates.push((first, distance));
        }
    }
    candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    let min_gap = WINDOW / 2;
    let max_pool = ((max_start + 1) / min_gap).max(5);
    let take = (max_pool * 3 / 10).clamp(5, 15);
    let mut picked: Vec<(usize, f64)> = Vec::new();
    for candidate in candidates {
        if picked
            .iter()
            .all(|prior| prior.0.abs_diff(candidate.0) >= min_gap)
        {
            picked.push(candidate);
            if picked.len() >= take {
                break;
            }
        }
    }
    if picked.len() < 5 {
        return Value::Null;
    }
    let stats = |period| {
        let values: Vec<_> = picked
            .iter()
            .map(|&(first, _)| {
                let end = first + WINDOW - 1;
                (closes[end + period] / closes[end] - 1.0) * 100.0
            })
            .collect();
        let wins: Vec<_> = values.iter().copied().filter(|&v| v > 0.0).collect();
        let losses: Vec<_> = values.iter().copied().filter(|&v| v < 0.0).collect();
        let win = if wins.is_empty() { 0.0 } else { mean(&wins) };
        let ratio = (!losses.is_empty()).then(|| round(win / mean(&losses).abs(), 2));
        json!({"winRate":round(wins.len() as f64 / values.len() as f64 * 100.0,1),
            "avgReturn":round(mean(&values),2),"profitLossRatio":ratio})
    };
    let d3 = stats(3);
    let rate = d3["winRate"].as_f64().unwrap();
    let ret = d3["avgReturn"].as_f64().unwrap();
    let signal = if rate >= 62.0 && ret > 0.5 {
        "bullish"
    } else if rate <= 38.0 && ret < -0.5 {
        "bearish"
    } else {
        "neutral"
    };
    let distances = picked.iter().map(|(_, distance)| distance).sum::<f64>() / picked.len() as f64;
    let payout = d3["profitLossRatio"]
        .as_f64()
        .map_or_else(|| "无亏损样本".into(), |ratio| format!("盈亏比 {ratio}"));
    json!({"sampleCount":picked.len(),"window":WINDOW,"avgDistance":round(distances,3),"next1d":stats(1),
        "next3d":d3,"next5d":stats(5),"signal":signal,
        "label":format!("精选 {} 次高相似 DTW 形态：3日胜率 {rate}%，均收益 {}%，{payout}",picked.len(),signed(ret))})
}

fn normalize(window: &[f64]) -> Option<Vec<f64>> {
    let avg = mean(window);
    let sd = deviation(window, avg);
    (sd >= 1e-8).then(|| window.iter().map(|x| (x - avg) / sd).collect())
}

fn dtw(a: &[f64], b: &[f64]) -> f64 {
    let mut rows = [vec![1e12_f64; b.len() + 1], vec![1e12_f64; b.len() + 1]];
    rows[0][0] = 0.0;
    for i in 1..=a.len() {
        let current = i % 2;
        let previous = 1 - current;
        rows[current].fill(1e12);
        for j in i.saturating_sub(2).max(1)..=(i + 2).min(b.len()) {
            rows[current][j] = (a[i - 1] - b[j - 1]).abs()
                + rows[previous][j]
                    .min(rows[current][j - 1])
                    .min(rows[previous][j - 1]);
        }
    }
    rows[a.len() % 2][b.len()] / a.len() as f64
}

/// 拟合截至当前日的连续共同尾段。历史过期的基准不能返回昨天的价差。
pub(super) fn pairs(
    target: &[DailyBar],
    benchmark: &[DailyBar],
    calendar: &TradingCalendar,
) -> Value {
    let mut aligned = Vec::new();
    let mut next = None;
    for (target, benchmark) in target.iter().rev().zip(benchmark.iter().rev()).take(45) {
        let date = target.date;
        if date != benchmark.date
            || target.close <= 0.0
            || benchmark.close <= 0.0
            || next.is_some_and(|next| {
                date >= next
                    || date
                        .iter_days()
                        .skip(1)
                        .take_while(|&day| day < next)
                        .any(|day| calendar.is_open_day(day))
            })
        {
            break;
        }
        aligned.push((benchmark.close.ln(), target.close.ln()));
        next = Some(date);
    }
    if aligned.len() < 25 {
        return Value::Null;
    }
    aligned.reverse();
    let (x, y): (Vec<_>, Vec<_>) = aligned.into_iter().unzip();
    let Some((alpha, beta, r2)) = regression(&x, &y) else {
        return Value::Null;
    };
    let errors: Vec<_> = y
        .iter()
        .zip(&x)
        .map(|(y, x)| y - (alpha + beta * x))
        .collect();
    let avg = mean(&errors);
    let sd = deviation(&errors, avg);
    let z = if sd > 1e-8 {
        round((errors.last().unwrap() - avg) / sd, 2)
    } else {
        0.0
    };
    let n = (errors.len() - 1) as f64;
    let sxx = errors[..errors.len() - 1]
        .iter()
        .map(|e| e * e)
        .sum::<f64>();
    let mut t = None;
    let mut half = None;
    if sxx > 1e-12 {
        let gamma = errors.windows(2).map(|e| e[0] * (e[1] - e[0])).sum::<f64>() / sxx;
        let rss = errors
            .windows(2)
            .map(|e| (e[1] - e[0] - gamma * e[0]).powi(2))
            .sum::<f64>();
        let stderr = ((rss / (n - 1.0)) / sxx).sqrt();
        if stderr > 1e-12 {
            t = Some(round(gamma / stderr, 3));
        }
        if gamma < -0.02 && gamma > -0.99 {
            half = Some(round(-2.0_f64.ln() / (1.0 + gamma).ln(), 1));
        }
    }
    let critical = round(-3.3377 - 5.967 / n - 8.98 / (n * n), 3);
    let reverts = half.is_some_and(|half| half <= 25.0) && t.is_some_and(|t| t <= critical);
    let (signal, label) = if reverts && z <= -1.8 {
        (
            "undervalued_rebound",
            format!(
                "相对基准超跌偏离（Z={z}，回归半衰期 {}日），存在补涨回归机会",
                half.unwrap()
            ),
        )
    } else if reverts && z >= 1.8 {
        (
            "overextended_fade",
            format!(
                "相对基准短期超涨（Z=+{z}，回归半衰期 {}日），谨防价差回吐",
                half.unwrap()
            ),
        )
    } else {
        let text = half
            .filter(|&half| half != 0.0)
            .map_or_else(String::new, |half| format!("（半衰期 {half}日）"));
        ("neutral", format!("相对大盘价差 Z={z}{text}"))
    };
    json!({"beta":round(beta,3),"r2":round(r2,3),"zScore":z,"halfLife":half,"adfTStat":t,"egCrit5":critical,
        "meanReverting":reverts,"signal":signal,"label":label})
}
